import { createHash, randomBytes } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import {
  basename,
  dirname,
  isAbsolute,
  join,
  normalize as normalizePath,
  posix,
  relative as relativePath,
  resolve as resolvePath,
} from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import {
  appendApprovalAuditRecordSync,
  loadRecentApprovalAuditRecordsSync,
  sanitizeApprovalAuditRecordForDisk,
} from '../adapters/approval-audit/fs-approval-audit-store.js';
import {
  extractSubagentKillSignal,
  type SubagentKillSignal,
} from '../adapters/antigravity/parser.js';
import {
  CODEX_APP_SESSION_PREFIX,
  CODEX_DESKTOP_TERMINAL_HINT,
  CodexAppServerBridge,
  readCodexDesktopThreads,
  type CodexDesktopThreadRecord,
} from '../adapters/codex/index.js';
import {
  FsAgentContextSync,
  FsAutoCompactAuditStore,
  FsAutoCompactStateStore,
  FsContextPolicyStore,
  FsHarnessWindowProbe,
  defaultAutoCompactStatePath,
} from '../adapters/context-policy/index.js';
import { backfillHeadlessAutoCompactAudit } from '../adapters/context-policy/auto-compact-backfill.js';
import type { ProjectRetrospectiveSnapshot } from '../domain/distillation/retrospective-types.js';
import { assembleFlightTimeline, buildFlightAnchorLabel } from '../domain/flight-recorder.js';
import type {
  ActivePeerMutation,
  ApprovalAuditRecord,
  ApprovalAuditSnapshot,
  ArtifactUninstallMode,
  ArtifactUninstallResult,
  AssetAiReview,
  AssetCandidate,
  AssetDecisionResult,
  AssetExportKind,
  AssetWorkbenchSnapshot,
  AutoCompactAuditOutcome,
  AutoCompactAuditRecord,
  AutoCompactAuditSnapshot,
  AutoCompactReceipt,
  CacheKeepaliveAuditSnapshot,
  ChecklistLedgerState,
  ChecklistSessionOverlay,
  CommandBaselineStats,
  CompactionFact,
  ContextCompactPresetId,
  ContextPolicySnapshot,
  ExternalTaskContext,
  ExternalTaskProviderParser,
  FactEvent,
  FlightAnchorFactRange,
  FlightAnchorKind,
  FlightAnchorTopologySummary,
  HarnessPlaybookId,
  ImmuneRuleModeMap,
  LegacyMigrationResult,
  LifecycleState,
  LocalHooksSnapshot,
  ManagedArtifactCategory,
  ManagedArtifactItem,
  ManagedArtifactsSnapshot,
  NotchPillState,
  PendingHeadlessSteeringSummary,
  PlanUpdatedFact,
  ProcessProbeResult,
  ProcessProbeSample,
  ResolvedContextBudget,
  SemanticAnnotation,
  SessionAutoCompactStatus,
  SessionProjection,
  WorkWave,
  WorkspacePolicyEvaluation,
  WorkspaceSummary,
} from '../domain/types.js';
import { isSyntheticKeepaliveFact } from '../domain/cache-warmth.js';
import {
  buildStalledCommandDiagnosis,
  evaluateCommandSlo,
  makeScopedCommandBaselineKey,
  normalizeCommandProjectKey,
} from '../domain/command-slo.js';
import { classifyExternalTaskTerminalStatus } from '../domain/lifecycle-fsm.js';
import { isNoiseFilePath } from '../domain/code-change-analyzer.js';
import {
  applyChecklistWaive,
  isChecklistItemResolved,
  mergeChecklistLedgers,
} from '../domain/checklist-ledger.js';
import {
  readChecklistLedgerFromGuardStateSync,
  syncChecklistLedgerToGuardStateSync,
  syncCodeRedlineStopViolationsSync,
  waiveChecklistInGuardStateSync,
} from './immune-shadow-hook.js';
import {
  deriveExternalTaskContextFromFacts,
  mergeExternalTaskContextPreservingHierarchy,
  extractExternalTaskProviderFromWorkspaceId,
  formatExternalTaskWorkspaceId,
  getExternalTaskProviderById,
  isExternalTaskWorkspaceId,
  isNoiseProjectSegment,
  parseExternalTaskWorkdirPath,
  resetExternalTaskProviders,
  resolveProjectNameFromCwd,
} from '../domain/external-task.js';
import {
  buildAutoCompactReceipt,
  clipAutoCompactErrorMessage,
  normalizeContextAgentSource,
  presetSpecForId,
  recordAutoCompactAttempt,
  resolveContextBudget,
} from '../domain/context-policy.js';
import {
  detectExecutionSurface,
  isHeadlessOrchestratedWorkdir,
  resolveWaveSteeringCapabilities,
} from '../domain/headless-control.js';
import { buildDeterministicTraceId } from '../domain/immune-trace.js';
import {
  buildNotchPillState,
  buildWorkspaceSummaries,
  isOrchestratorAgent,
} from '../domain/work-wave.js';
import {
  DEFAULT_REMOTE_NOTIFY_CONFIG,
  isUserAway,
  sanitizeRemoteNotifyConfig,
} from '../domain/remote-notify.js';
import {
  FileRemoteNotifyConfigStore,
  defaultNotifyConfigPath,
} from '../adapters/notifier/notify-config-store.js';
import { HygieneSnoozeStore } from '../adapters/hygiene/hygiene-snooze-store.js';
import { CommandSloOverridesStore } from '../adapters/smartflow/command-slo-overrides-store.js';
import type { WebSocketFactory } from '../adapters/notifier/dingtalk-stream-bridge.js';
import type {
  DingtalkCardDecisionAck,
  DingtalkCardDecisionEvent,
  DingtalkInboundMessageEvent,
  RemoteNotifyConfigStorePort,
} from '../ports/notifier.js';
import { createDefaultSessionFootprintProbe } from '../adapters/session-footprint/index.js';
import { GitWaveCheckpointAdapter } from '../adapters/git-ground-truth/wave-checkpoint.js';
import { GitWaveDiffFetcher } from '../adapters/git-ground-truth/wave-diff-fetcher.js';
import { GitWorktreeManager } from '../adapters/git-ground-truth/worktree-manager.js';
import type { FsPolicyEvaluator } from '../adapters/policy/fs-policy-loader.js';
import {
  listPersistedPolicyRulesSync,
  persistDenyCommandRuleSync,
} from '../adapters/policy/fs-policy-writer.js';
import {
  readPolicyHitCountsBestEffort,
  recordLiveCorrectionBestEffort,
} from '../adapters/smartflow/correction-recorder.js';
import { createImmuneTraceStore } from '../adapters/smartflow/immune-trace-store.js';
import { recordPolicyHitBestEffort } from '../adapters/smartflow/policy-hit-recorder.js';
import { FsArtifactRegistry } from '../adapters/managed-artifacts/fs-artifact-registry.js';
import { FsLocalHookRegistry } from '../adapters/local-hooks/fs-local-hook-registry.js';
import { createFsContextAblationAdapter } from '../adapters/managed-artifacts/fs-context-ablation.js';
import { FsHandbookStore } from '../adapters/managed-artifacts/fs-handbook-store.js';
import { ensurePrivateVigilDir, resolveVigilRoot } from '../adapters/managed-artifacts/paths.js';
import type { TrapMemoryPort } from '../adapters/smartflow/trap-memory.js';
import type { CostWorkshopService } from '../adapters/smartflow/cost-workshop.js';
import type {
  ProjectRetrospectiveService,
  SnapshotChangeMeta,
} from '../adapters/smartflow/project-retrospective-service.js';
import { createArtifactEffectivenessEnricher } from '../adapters/smartflow/artifact-effectiveness-evaluator.js';
import {
  clearHeadlessSteeringSync,
  defaultSteeringDir,
  enqueueHeadlessSteeringSync,
  isColdCacheAlertEnabledSync,
  isRuntimeGuardrailHintsEnabledSync,
  normalizeSessionId,
  peekHeadlessSteeringSync,
  persistGuardConfigFieldsSync,
  readSteeringAutonomyModeSync,
} from '../adapters/headless-steering/fs-steering-store.js';
import {
  LlmConfigManager,
  type ResolvedLlmEndpoint,
} from '../adapters/diagnoser/llm-config-manager.js';
import { BtwCoordinator, type BtwWaveContext } from './daemon/btw-coordinator.js';
import {
  createDefaultOrchestratorBridges,
  registerDefaultExternalTaskProviders,
} from './external-task-providers.js';
import type {
  AgentContextSyncPort,
  AgentSourceStatus,
  AgentSourceUsage,
  AssetReviewerPort,
  AssetWorkbenchPort,
  AutoCompactAuditStorePort,
  AutoCompactStateStorePort,
  BeaconCompactionPayload,
  BeaconEvent,
  ClientFocusState,
  CommandSloConfigSnapshot,
  CommandSloOverridesStorePort,
  CommandSloSuppressMode,
  CommandStallSensitivity,
  ContextAblationPort,
  ContextPolicyStorePort,
  CostAuditSnapshot,
  ExternalTaskLookupInput,
  ExternalTaskResolverPort,
  GitWorktreePort,
  GroundTruthPort,
  HandbookStorePort,
  HarnessWindowProbePort,
  HarnessWorkshopSnapshot,
  HeadlessControlActionResult,
  HygieneSnoozeMode,
  HygieneSnoozeStorePort,
  ImmuneTraceStorePort,
  InteractionRequest,
  InteractionResponse,
  IpcServerPort,
  LiveFactsBatch,
  LiveIngestionPort,
  LiveSessionSnapshot,
  LlmConfigSaveRequest,
  LlmConfigSaveResult,
  LlmConfigSnapshot,
  LlmConfigTestRequest,
  LlmConnectivityTestResult,
  LlmUsageAuditSnapshot,
  LlmUsageSummary,
  LocalHookRegistryPort,
  ManagedAgentSourceId,
  ManagedArtifactRegistryPort,
  OrchestratorBridgePort,
  OtlpReceiverPort,
  OtlpReceiverStatus,
  OtlpToolControlRequest,
  OtlpToolIntegrationPort,
  ProcessProbePort,
  ProjectRetrospectiveSynthesizerPort,
  RuntimeGuardrailHint,
  SemanticDiagnoserPort,
  SemanticJudgePort,
  SessionEnginePort,
  SessionFootprintProbePort,
  SourceControlAction,
  SourceControlResult,
  TerminalRoutingHint,
  TraceRecorderPort,
  UsageLedgerPort,
  WaveCheckpointPort,
  WaveDiffFetcherPort,
} from '../ports/index.js';
import { installAgyHook, isDangerousCommand } from './agy-hook.js';
import { evaluateFileHintPreToolGuard } from './file-hint-runtime-guard.js';
import { isFileMutationToolName } from './policy-pretool-guard.js';
import {
  writeActivePeerMutationsCacheSync,
  type ActivePeerMutationCacheEntry,
} from './worktree-clobber-pretool-guard.js';
import { installClaudeHook } from './claude-hook.js';
import { installCodexHook } from './codex-hook.js';
import { installDshHook } from './dsh-hook.js';
import { installCopilotHook } from './copilot-hook.js';
import {
  ALL_HARNESS_PLAYBOOK_IDS,
  installHarnessPack,
  setHarnessPlaybookEnabled,
} from './harness-pack.js';
import { defaultLaunchAgentPlistPath, installLaunchAgent } from './launch-agent.js';
import { installWorkBuddyHook } from './workbuddy-hook.js';
import {
  createDefaultPaneFocusProber,
  evaluateForegroundDeferral,
  type ActiveSessionRef,
  type PaneFocusProber,
} from './daemon/foreground-deferral.js';
import { GitWorkspaceTracker } from './daemon/git-tracker.js';
import { ImmuneTraceCoordinator } from './daemon/immune-trace-coordinator.js';
import { SessionFootprintTracker } from './daemon/footprint-tracker.js';
import { InteractionBroker } from './daemon/interaction-broker.js';
import { NotifyCoordinator } from './daemon/notify-coordinator.js';
import { L2Coordinator, type L2AutoMode } from './daemon/l2-coordinator.js';
import { PolicyWorkspaceTracker } from './daemon/policy-tracker.js';
import { SilentRiskTracker } from './daemon/silent-risk-tracker.js';
import { WaveCheckpointTracker } from './daemon/checkpoint-tracker.js';
import {
  RuntimeStateStore,
  type PersistedRuntimeSessionEntry,
  type RuntimeStateInput,
} from './daemon/runtime-state-store.js';
import {
  installPiBeaconFile,
  type SourceRegistry,
} from './daemon/source-registry.js';
import { TrapLookupTracker } from './daemon/trap-tracker.js';
import {
  createDistillIpcHandlers,
  type AssetWorkbenchSyncExtension,
  type DistillIpcHandlers,
} from './daemon/distill-ipc-handlers.js';
import {
  createLlmIpcHandlers,
  type LlmIpcHandlersController,
} from './daemon/llm-ipc-handlers.js';
import {
  CacheKeepaliveCoordinator,
  type KeepaliveSessionRecordView,
} from './daemon/cache-keepalive-coordinator.js';
import { createPolicyIpcHandlers } from './daemon/policy-ipc-handlers.js';
import {
  broadcastProjectRetrospectiveSnapshot as broadcastRetrospectiveSnapshotHelper,
  createRetrospectiveIpcHandlers,
  syncDisabledAssetsToRetrospectiveReports,
} from './daemon/retrospective-ipc-handlers.js';
import {
  activeToolCallKey,
  clearStaleProbeState,
  collapse,
  computeSessionHeadline,
  DEFAULT_MAX_L2_PER_SESSION,
  DEFAULT_MAX_TURNS_AUTO_DIAGNOSE,
  DEFAULT_STALL_TIMEOUT_MS,
  DEFAULT_THINKING_STALL_TIMEOUT_MS,
  deriveActiveToolFromFacts,
  DETERMINISTIC_SETTLE_GRACE_MS,
  EMPTY_SHELL_PRUNE_AFTER_MS,
  errorMessage,
  hasBusySibling,
  IDLE_INACTIVE_AFTER_MS,
  isBusyState,
  isDeterministicallySettled,
  lastLifecycleFact,
  LIVE_STATE_LABELS,
  MAX_SNAPSHOT_SESSIONS,
  nonEmpty,
  normalizeCwdKey,
  PHASE_TITLES,
  projectNameOf,
  resolveFullCommandDetail,
  settledLifecycleState,
  STALL_CHECK_INTERVAL_MS,
  toolDetailOf,
  trackPendingToolCalls,
  type SessionRecord,
} from './daemon/session-helpers.js';

export { LIVE_STATE_LABELS, PHASE_TITLES };
export type { L2AutoMode };

const COMMAND_TOOL_NAMES: ReadonlySet<string> = new Set([
  'bash',
  'run_command',
  'run_shell_command',
  'shell',
  'exec_command',
  'shell_command',
  'execute_command',
  'execute_bash',
  'terminal',
  'mcp_agy-fast_fast_run_checks',
  'mcp_agy_fast_fast_run_checks',
]);

const PROBE_RECHECK_INTERVAL_MS = 15_000;
const PROBE_VERIFY_DELAY_MS = 5_000;
const NETWORK_ESTABLISHED_STAGNANT_TIMEOUT_MS = 180_000;
const NETWORK_SYN_STAGNANT_TIMEOUT_MS = 15_000;
const STALLED_HEAL_RECHECK_INTERVAL_MS = 15_000;
const BYPASS_SANDBOX_PROBE_DELAY_MS = 2_500;
const BYPASS_SANDBOX_RECHECK_INTERVAL_MS = 6_000;
const BYPASS_SANDBOX_MAX_RECHECK_WINDOW_MS = 180_000;
const FILE_DEFAULT_APPROVAL_DELAY_MS = 3_600;
const COMMAND_DEFAULT_FIRST_PROBE_DELAY_MS = 2_800;
const COMMAND_CONFIRM_SECOND_PROBE_DELAY_MS = 1_500;
const NATIVE_CONFIRM_REPROBE_INTERVAL_MS = 2_500;
const EXTERNAL_TASK_REFRESH_TTL_MS = 90_000;
const EXTERNAL_TASK_RETRY_COOLDOWN_MS = 30_000;
const EXTERNAL_TASK_TERMINAL_SETTLE_GRACE_MS = 45_000;
const DEAD_HOST_PID_SETTLE_GRACE_MS = 30_000;
/** 无挂起交互请求且确定性投影非等待态时，waiting_user 超过 3 分钟即视作僵尸态并自动恢复/收口。 */
const WAITING_USER_ZOMBIE_TIMEOUT_MS = 3 * 60 * 1000;

function defaultIsPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 1 || pid === process.pid) {
    return true;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (error: unknown) {
    const code =
      typeof error === 'object' && error !== null && 'code' in error
        ? String((error as { code?: unknown }).code)
        : undefined;
    if (code === 'ESRCH') {
      return false;
    }
    return true;
  }
}

const INTERACTION_SYSTEM_ROOT_SEGMENTS: ReadonlySet<string> = new Set([
  'users',
  'home',
  'tmp',
  'var',
  'private',
  'volumes',
  'opt',
  'etc',
  'usr',
  'system',
  'library',
  'applications',
]);

function extractRepoNameFromCdCommand(command: string | undefined): string | undefined {
  if (typeof command !== 'string' || command.trim().length === 0) {
    return undefined;
  }
  const match = /^\s*cd\s+(?:"([^"]+)"|'([^']+)'|([^\s;&|]+))\s*(?:&&|;)/u.exec(command);
  const rawPath = match?.[1] ?? match?.[2] ?? match?.[3];
  if (rawPath === undefined) {
    return undefined;
  }
  const normalized = rawPath.replace(/\\/gu, '/').replace(/\/+$/u, '').trim();
  if (normalized.length === 0 || normalized === '~' || /^\/(?:Users|home)\/[^/]+$/u.test(normalized)) {
    return undefined;
  }
  const segments = normalized.split('/').filter((segment) => segment.length > 0);
  const tail = segments[segments.length - 1];
  if (
    tail === undefined ||
    isNoiseProjectSegment(tail) ||
    INTERACTION_SYSTEM_ROOT_SEGMENTS.has(tail.toLowerCase()) ||
    tail.toLowerCase() === 'workspace'
  ) {
    return undefined;
  }
  return tail;
}

function enrichInteractionRequest(
  request: InteractionRequest,
  record: SessionRecord | undefined,
): InteractionRequest {
  const repoFromCommand = extractRepoNameFromCdCommand(request.command);
  const issue = record?.externalTask;
  let nextProjectName = request.projectName;

  if (issue !== undefined) {
    const issueIdLabel =
      nonEmpty(issue.identifier) ??
      nonEmpty(issue.rootIdentifier) ??
      (nonEmpty(issue.issueId) !== undefined ? `Issue-${issue.issueId.slice(0, 6)}` : undefined);
    const issueTargetRepo =
      issue.targetRepo !== undefined && !isNoiseProjectSegment(issue.targetRepo)
        ? nonEmpty(issue.targetRepo)
        : undefined;
    const reqProjectName = !isNoiseProjectSegment(request.projectName)
      ? nonEmpty(request.projectName)
      : undefined;
    const repoName = repoFromCommand ?? issueTargetRepo ?? reqProjectName;

    if (issueIdLabel !== undefined) {
      nextProjectName =
        repoName !== undefined && repoName !== issueIdLabel
          ? `${issueIdLabel} · ${repoName}`
          : issueIdLabel;
    } else if (isNoiseProjectSegment(request.projectName)) {
      nextProjectName = repoFromCommand ?? resolveProjectNameFromCwd(request.cwd);
    }
  } else if (isNoiseProjectSegment(request.projectName)) {
    nextProjectName = repoFromCommand ?? resolveProjectNameFromCwd(request.cwd);
  }

  return nextProjectName === request.projectName
    ? request
    : { ...request, projectName: nextProjectName };
}

function formatInteractionDenyResponse(response: InteractionResponse): InteractionResponse {
  if (response.action !== 'deny') {
    return response;
  }
  const trimmed = nonEmpty(response.reason);
  if (trimmed === undefined || /请不要中止|不要中断/u.test(trimmed)) {
    return response;
  }
  return {
    ...response,
    reason: `用户在灵动岛退回了本次操作并给出修改意见：「${trimmed}」。请不要中止当前任务，直接按用户意见修改并重新验证后再继续。`,
  };
}

const SYNC_FILE_READ_TOOLS: ReadonlySet<string> = new Set([
  'read_file',
  'view_file',
  'list_dir',
]);
const SYNC_FILE_WRITE_TOOLS: ReadonlySet<string> = new Set([
  'edit_file',
  'write_file',
  'create_file',
  'delete_file',
]);
const SUBAGENT_TOOL_NAMES: ReadonlySet<string> = new Set([
  'subagent',
  'invoke_subagent',
  'task',
  'agent',
  'dispatch_subagent',
  'swarm',
  'run_workflow',
]);
const MUTATING_FILE_TOOL_NAMES: ReadonlySet<string> = new Set([
  'edit',
  'write',
  'multiedit',
  'notebookedit',
  'write_file',
  'edit_file',
  'apply_patch',
]);
const FILE_CONFLICT_WINDOW_MS = 120_000;
const ERROR_STREAK_WINDOW_MS = 300_000;
const TRAP_RECALL_COOLDOWN_MS = 300_000;
const HINT_COOLDOWN_TTL_MS = TRAP_RECALL_COOLDOWN_MS * 2;
const HINT_COOLDOWN_PRUNE_THRESHOLD = 256;
const MAX_RUNTIME_HINT_CHARS = 200;
const HOOK_VERIFY_INTERVAL_MS = 5 * 60 * 1000;
const CLIENT_FOCUS_MAX_AGE_MS = 10 * 60 * 1000;
const MOUNTED_AGY_EMPTY_DEBOUNCE_MS = 4_000;
const MAX_RETAINED_RECORD_FACTS = 600;
const RETAINED_RECORD_FACTS_TARGET = 400;
const DEFAULT_EVICT_IDLE_AFTER_MS = 45 * 60 * 1000;
const MAX_INACTIVE_RECORDS = 8;
const WORKBENCH_SNAPSHOT_FRESH_TTL_MS = 15_000;

function isAntigravityFocusState(state: ClientFocusState): boolean {
  const bundle = nonEmpty(state.frontmostBundleId)?.toLowerCase() ?? '';
  const app = nonEmpty(state.frontmostAppName)?.toLowerCase() ?? '';
  return bundle.includes('antigravity') || app.includes('antigravity');
}

function isMutatingFileTool(toolName: string | undefined): boolean {
  if (toolName === undefined) return false;
  return MUTATING_FILE_TOOL_NAMES.has(toolName.trim().toLowerCase());
}

function normalizePathKey(cwd: string, targetPath: string | undefined): string | undefined {
  const raw = nonEmpty(targetPath);
  if (raw === undefined) {
    return undefined;
  }
  const slashNormalized = raw.replace(/\\/gu, '/');
  const isAbsolute =
    slashNormalized.startsWith('/') ||
    /^[A-Za-z]:\//u.test(slashNormalized);
  let resolved: string;
  if (isAbsolute) {
    resolved = posix.normalize(slashNormalized);
  } else {
    const normCwd = normalizeCwdKey(cwd);
    if (normCwd.length > 0 && (normCwd.startsWith('/') || /^[A-Za-z]:\//u.test(normCwd))) {
      resolved = posix.resolve(normCwd, slashNormalized);
    } else if (normCwd.length > 0) {
      resolved = posix.normalize(`${normCwd}/${slashNormalized}`);
    } else {
      resolved = posix.normalize(slashNormalized);
    }
  }
  return resolved.length > 1 ? resolved.replace(/\/+$/u, '') : resolved;
}

function clipSingleLineHint(text: string, maxChars = MAX_RUNTIME_HINT_CHARS): string {
  const singleLine = collapse(text);
  if (singleLine.length <= maxChars) {
    return singleLine;
  }
  return `${singleLine.slice(0, Math.max(0, maxChars - 1)).trimEnd()}…`;
}

function normalizeManagedSourceId(agentType: string): ManagedAgentSourceId | undefined {
  const normalized = agentType.trim().toLowerCase();
  if (normalized === 'pi') return 'pi';
  if (normalized === 'antigravity') return 'antigravity';
  if (normalized === 'claude-code' || normalized === 'claude') return 'claude-code';
  if (normalized === 'codex') return 'codex';
  if (normalized === 'workbuddy' || normalized === 'codebuddy') return 'workbuddy';
  if (normalized === 'dsh' || normalized === 'deepseek-harness') return 'dsh';
  if (normalized === 'copilot' || normalized === 'github-copilot') return 'copilot';
  return undefined;
}

function isKnownAgentType(value: string | undefined): value is string {
  const clean = nonEmpty(value);
  return clean !== undefined && clean.toLowerCase() !== 'unknown';
}

function isOtlpSourcePath(sourcePath: string | undefined): boolean {
  return sourcePath !== undefined && sourcePath.startsWith('otlp://');
}

function resolveOtlpVirtualCwd(agentType: string): string {
  const clean = nonEmpty(agentType);
  const segment = clean !== undefined && clean.toLowerCase() !== 'unknown' ? clean : 'otlp';
  return `otlp://${segment}`;
}

function formatAgentLabel(agentType: string): string {
  const sourceId = normalizeManagedSourceId(agentType);
  switch (sourceId) {
    case 'antigravity':
      return 'Antigravity';
    case 'claude-code':
      return 'Claude Code';
    case 'codex':
      return 'Codex';
    case 'pi':
      return 'Pi';
    case 'copilot':
      return 'Copilot';
    case 'dsh':
      return 'DSH';
    case 'workbuddy':
      return 'WorkBuddy';
    default: {
      const trimmed = nonEmpty(agentType);
      return trimmed ?? 'Agent';
    }
  }
}

export function isExternalApprovalTargetPath(
  targetPath: string | undefined,
  workspaceCwd: string,
): boolean {
  if (targetPath === undefined) return false;
  const raw = targetPath.replace(/\\/gu, '/').trim();
  if (raw.length === 0) return false;
  const normTarget = raw.replace(/\/+$/u, '') || '/';

  if (
    normTarget.includes('/.gemini/antigravity/brain/') ||
    normTarget.endsWith('/.gemini/antigravity/brain') ||
    normTarget.includes('/.gemini/antigravity/builtin/') ||
    normTarget.endsWith('/.gemini/antigravity/builtin') ||
    normTarget.includes('/.gemini/config/plugins/') ||
    normTarget.endsWith('/.gemini/config/plugins') ||
    normTarget.includes('/.agents/skills/') ||
    normTarget.endsWith('/.agents/skills')
  ) {
    return false;
  }

  const isAbsolute =
    normTarget.startsWith('/') ||
    normTarget.startsWith('~') ||
    /^[A-Za-z]:\//u.test(normTarget);
  if (!isAbsolute) {
    const hasParentTraversal =
      normTarget === '..' ||
      normTarget.startsWith('../') ||
      normTarget.includes('/../') ||
      normTarget.endsWith('/..');
    return hasParentTraversal;
  }

  const normCwd = normalizeCwdKey(workspaceCwd);
  if (normCwd.length > 0) {
    if (normTarget === normCwd || normTarget.startsWith(`${normCwd}/`)) {
      return false;
    }
  }
  return true;
}

function resolvePendingTargetPath(record: SessionRecord): string | undefined {
  const activeTool = record.activeTool;
  if (activeTool === undefined) return undefined;
  if (activeTool.callId !== undefined) {
    const byCallId = record.pendingToolCalls.get(activeTool.callId);
    if (byCallId !== undefined) {
      return nonEmpty(byCallId.targetPath);
    }
  }
  const activeToolName = activeTool.toolName.trim().toLowerCase();
  let matchedFactTs = -Infinity;
  let matchedPath: string | undefined;
  for (const fact of record.pendingToolCalls.values()) {
    if (
      fact.tool.trim().toLowerCase() === activeToolName &&
      nonEmpty(fact.targetPath) !== undefined &&
      fact.ts >= matchedFactTs
    ) {
      matchedFactTs = fact.ts;
      matchedPath = nonEmpty(fact.targetPath);
    }
  }
  if (matchedPath !== undefined) return matchedPath;
  return record.pendingToolCalls.size === 0 ? nonEmpty(activeTool.detail) : undefined;
}

function isSyncFileApprovalTool(toolName: string): 'read' | 'write' | undefined {
  const lower = toolName.trim().toLowerCase();
  if (SYNC_FILE_READ_TOOLS.has(lower)) return 'read';
  if (SYNC_FILE_WRITE_TOOLS.has(lower)) return 'write';
  return undefined;
}

function hasConcurrentSubagent(record: SessionRecord): boolean {
  for (const fact of record.pendingToolCalls.values()) {
    const lower = fact.tool.trim().toLowerCase();
    if (SUBAGENT_TOOL_NAMES.has(lower)) {
      return true;
    }
  }
  return false;
}

function hasConcurrentCommandOrSubagent(record: SessionRecord): boolean {
  for (const fact of record.pendingToolCalls.values()) {
    const lower = fact.tool.trim().toLowerCase();
    if (COMMAND_TOOL_NAMES.has(lower) || SUBAGENT_TOOL_NAMES.has(lower)) {
      return true;
    }
  }
  return false;
}

interface PendingExternalFileApproval {
  readonly fileKind: 'read' | 'write';
  readonly targetPath: string;
  readonly requiresApprovalHint: boolean;
}

function resolvePendingExternalFileApproval(
  record: SessionRecord,
): PendingExternalFileApproval | undefined {
  const activeTool = record.activeTool;
  if (activeTool !== undefined) {
    const fileKind = isSyncFileApprovalTool(activeTool.toolName);
    if (fileKind !== undefined) {
      const targetPath = resolvePendingTargetPath(record);
      if (targetPath !== undefined && isExternalApprovalTargetPath(targetPath, record.cwd)) {
        return {
          fileKind,
          targetPath,
          requiresApprovalHint: activeTool.requiresApprovalHint === true,
        };
      }
    }
  }
  // 并行批次里即使 activeTool 落在普通命令上，只要同批次挂着显式越界文件审批，宿主也会卡住等待授权。
  for (const pending of record.pendingToolCalls.values()) {
    const fileKind = isSyncFileApprovalTool(pending.tool);
    if (fileKind === undefined || pending.requiresApprovalHint !== true) {
      continue;
    }
    const targetPath = nonEmpty(pending.targetPath);
    if (targetPath !== undefined && isExternalApprovalTargetPath(targetPath, record.cwd)) {
      return {
        fileKind,
        targetPath,
        requiresApprovalHint: true,
      };
    }
  }
  return undefined;
}

function terminalHintsEqual(
  left: TerminalRoutingHint | undefined,
  right: TerminalRoutingHint | undefined,
): boolean {
  if (left === right) return true;
  if (left === undefined || right === undefined) return false;
  return (
    left.termProgram === right.termProgram &&
    left.termBundleId === right.termBundleId &&
    left.tty === right.tty &&
    left.tmuxPane === right.tmuxPane &&
    left.tmuxClientTty === right.tmuxClientTty &&
    left.itermSessionId === right.itermSessionId &&
    left.weztermPane === right.weztermPane &&
    left.kittyWindowId === right.kittyWindowId &&
    left.zellijPaneId === right.zellijPaneId &&
    left.cmuxSurfaceId === right.cmuxSurfaceId &&
    left.hostPid === right.hostPid
  );
}

/**
 * Application orchestrator for the real-time, dual-track live monitor.
 *
 * Two independent signal sources feed the same session ledger:
 *
 *  - Track 1 (facts): the JSONL tailer emits `LiveFactsBatch` — the full,
 *    deterministic Layer 1 history. This is the evidence of record.
 *  - Track 2 (beacon): the Pi extension emits cheap `BeaconEvent`s that fill the
 *    gaps JSONL cannot see (thinking, long commands, permission prompts,
 *    `agent_settled`, sub-agent ownership).
 *
 * The daemon merges both into one `SessionRecord` per *file* (`sessionPath`), so
 * a beacon emitted by the extension and the JSONL facts for the same file never
 * show up as two different sessions. Layer 3 annotations are only ever attached
 * through `SessionEnginePort.attachAnnotation` — the kernel stays the guardrail.
 */

export interface CodexAppServerBridgeCallbacks {
  readonly onBeacon: (event: BeaconEvent) => void;
  readonly onInteractionRequest: (request: InteractionRequest) => Promise<InteractionResponse>;
  readonly onInteractionResolvedExternally: (requestId: string, sessionId: string) => void;
  readonly onLog: (message: string) => void;
}

export interface LiveDaemonOptions {
  readonly ingestion: LiveIngestionPort;
  readonly otlpReceiver?: OtlpReceiverPort;
  readonly otlpToolIntegrations?: OtlpToolIntegrationPort;
  readonly ipc: IpcServerPort;
  readonly diagnoser: SemanticDiagnoserPort;
  readonly createEngine: () => SessionEnginePort;
  /** Optional usage ledger for surfacing live LLM token & cache stats to clients. */
  readonly usageLedger?: UsageLedgerPort;
  /** Optional read-only Git workspace ground-truth inspector. */
  readonly groundTruth?: GroundTruthPort;
  /** Optional declarative repository policy evaluator (.agentpulse/rules.json). */
  readonly policyEvaluator?: FsPolicyEvaluator;
  /** Optional wave-scoped read-only diff fetcher (`false` disables; defaults to `GitWaveDiffFetcher`). */
  readonly waveDiffFetcher?: WaveDiffFetcherPort | false;
  /** Optional wave semantic Git checkpoint port (`false` disables; defaults to `GitWaveCheckpointAdapter` when `groundTruth` is set). */
  readonly waveCheckpoint?: WaveCheckpointPort | false;
  /** Optional isolated Git worktree manager (defaults to `GitWorktreeManager`). */
  readonly worktreeManager?: GitWorktreePort;
  /** Optional read-only historical trap memory adapter (SmartFlow trace.db). */
  readonly trapMemory?: TrapMemoryPort;
  /** Optional immune trace ledger store override (`~/.smartflow/trace.db`). */
  readonly immuneTraceStore?: ImmuneTraceStorePort;
  /** Optional context & skill ablation scanner/archiver override. */
  readonly contextAblation?: ContextAblationPort;
  /** Optional read-only session disk footprint probe (defaults to createDefaultSessionFootprintProbe). */
  readonly footprintProbe?: SessionFootprintProbePort;
  /** Optional SmartFlow asset workbench adapter for surfacing & promoting cold-start assets. */
  readonly assetWorkbench?: AssetWorkbenchPort;
  /** Optional on-demand Layer 3 AI reviewer & refiner for asset candidates. */
  readonly assetReviewer?: AssetReviewerPort;
  /** Optional callback invoked right before manual distill scan (e.g. sync SmartFlow trace.db). */
  readonly onBeforeDistillScan?: () => Promise<void>;
  /** Optional idle lightweight semantic judge for ambiguous correction atoms. */
  readonly semanticJudge?: SemanticJudgePort;
  /** Delay before one-time v1->v2 migration scan on startup (default 2000ms). */
  readonly v2MigrationDelayMs?: number;
  /** Optional read-only external task resolvers (multi-provider). */
  readonly externalTaskResolvers?: readonly ExternalTaskResolverPort[];
  /** Optional override for external task provider parsers (defaults to built-in providers). */
  readonly externalTaskProviders?: readonly ExternalTaskProviderParser[];
  /**
   * Optional zero-cost local cache lookup so previously requested narratives survive
   * daemon restarts without issuing any remote LLM calls.
   */
  readonly lookupCachedAnnotation?: (
    sessionId: string,
    turnId: string,
    contentHash: string,
  ) => SemanticAnnotation | undefined;
  /**
   * Automatic L2 policy:
   *  - `'manual_only'` (default): 0 background LLM tokens; L2 runs only when explicitly
   *    requested by the user (`requestDiagnose` / "AI 解读"), while local cache hydration remains active.
   *  - `'alerts_only'`: 0 remote tokens on normal runs; only unresolved red `error_loop`
   *    anomalies auto-invoke L2 (at most once per unresolved alert per turn).
   *  - `'all_turns'`: legacy eager auto-narrative for the latest N turns.
   */
  readonly l2AutoMode?: L2AutoMode;
  /** No new activity for this long while executing a non-command tool => `stalled`. */
  readonly stallTimeoutMs?: number;
  /** No new activity for this long while `thinking` (streaming / large generation) => `stalled`. */
  readonly thinkingStallTimeoutMs?: number;
  /** Idle unpinned records older than this are evicted during checkStalled (default 45 minutes). */
  readonly evictIdleAfterMs?: number;
  /** Hard cap on unpinned inactive records retained in memory (default 8, LRU evicted). */
  readonly maxInactiveRecords?: number;
  /** Optional trailing debounce window (ms) for coalescing high-frequency `session_update` IPC broadcasts (default 150ms, 0 in Vitest). */
  readonly broadcastDebounceMs?: number;
  /** Optional historical command duration baselines for dynamic SLO thresholds. */
  readonly commandBaselines?: ReadonlyMap<string, CommandBaselineStats>;
  /** Optional on-demand OS process probe invoked only when a command crosses its SLO. */
  readonly processProbe?: ProcessProbePort;
  /** Optional process liveness probe used to settle zombie beacon-driven sessions whose hostPid exited. */
  readonly isPidAlive?: (pid: number) => boolean;
  /** Grace window before auto-settling a busy session whose external task reached a terminal status (default 45_000 ms). */
  readonly externalTaskTerminalSettleGraceMs?: number;
  /** Grace window before auto-settling a busy beacon-driven session whose hostPid is dead (default 30_000 ms). */
  readonly deadHostPidSettleGraceMs?: number;
  /** Explicitly toggle dynamic command SLO; defaults to enabled unless custom stallTimeoutMs is set. */
  readonly enableCommandSlo?: boolean;
  /** Hard budget of remote L2 model calls per session for the life of the daemon. */
  readonly maxL2PerSession?: number;
  /** Maximum recent turns per session eligible for automatic L2 narrative generation. */
  readonly maxTurnsAutoDiagnose?: number;
  /** Ask the tailer to start watching a file the beacon just told us about. */
  readonly onWatchFile?: (filePath: string) => Promise<void> | void;
  readonly getAgentSources?: () => readonly AgentSourceStatus[];
  readonly onSourceControl?: (
    control: SourceControlAction,
  ) => Promise<SourceControlResult> | SourceControlResult;
  readonly getHarnessWorkshop?: () => HarnessWorkshopSnapshot | undefined;
  readonly onHarnessWorkshopRefresh?: (options?: { readonly days?: number }) => Promise<void> | void;
  readonly costWorkshop?: CostWorkshopService;
  readonly projectRetrospective?: ProjectRetrospectiveService;
  readonly onSessionSettled?: (sessionKey: string) => void;
  readonly runtimeGuardrailHintsEnabled?: boolean;
  readonly coldCacheAlertEnabled?: boolean;
  readonly cacheKeepaliveEnabled?: boolean;
  readonly cacheKeepaliveMaxPings?: number;
  readonly cacheKeepalivePauseOnBattery?: boolean;
  readonly cacheKeepaliveMinContextTokens?: number;
  readonly paneFocusProber?: PaneFocusProber;
  readonly isSourceMonitoringEnabled?: (sourceId: ManagedAgentSourceId) => boolean;
  /** Optional Codex Desktop app-server bridge (`null` disables; factory receives wired daemon callbacks). */
  readonly codexAppServerBridge?:
    | CodexAppServerBridge
    | ((callbacks: CodexAppServerBridgeCallbacks) => CodexAppServerBridge)
    | null;
  /** Enable default Codex Desktop app-server bridge when no custom bridge is injected. */
  readonly enableCodexAppServer?: boolean;
  /** Optional Codex root directory override for desktop thread metadata prewarming and bridge. */
  readonly codexRoot?: string;
  /** Optional runtime state store (`null` disables). */
  readonly runtimeStateStore?: RuntimeStateStore | null;
  /** Optional file path to create a RuntimeStateStore when `runtimeStateStore` is not passed. */
  readonly runtimeStateFilePath?: string;
  /** Optional persistent hygiene snooze/suppression store (`null` forces memory-only). */
  readonly hygieneSnoozeStore?: HygieneSnoozeStorePort | null;
  /** Optional file path for the hygiene snooze store when `hygieneSnoozeStore` is not passed. */
  readonly hygieneSnoozeFilePath?: string;
  /** Optional persistent command SLO overrides/sensitivity store (`null` forces memory-only). */
  readonly commandSloOverridesStore?: CommandSloOverridesStorePort | null;
  /** Optional file path for the command SLO overrides store when `commandSloOverridesStore` is not passed. */
  readonly commandSloOverridesFilePath?: string;
  /** Optional SourceRegistry for periodic `verifyAndRepairHooks()` checks and tailer wakes. */
  readonly sourceRegistry?: Pick<SourceRegistry, 'verifyAndRepairHooks'> & {
    readonly wakeTailer?: (sourceId: ManagedAgentSourceId) => void;
  };
  /** Optional wake hook invoked when a Beacon event (e.g. compact_end) needs immediate tailer refresh. */
  readonly onWakeTailer?: (agentType: string, sessionPath?: string) => void;
  readonly contextPolicyStore?: ContextPolicyStorePort;
  readonly harnessWindowProbe?: HarnessWindowProbePort;
  readonly agentContextSync?: AgentContextSyncPort;
  readonly autoCompactStateStore?: AutoCompactStateStorePort;
  readonly autoCompactAuditStore?: AutoCompactAuditStorePort;
  /** Optional override for periodic hook verification interval in ms (defaults to 5 minutes). */
  readonly verifyHooksIntervalMs?: number;
  readonly homeDir?: string;
  readonly vigilRoot?: string;
  readonly claudeRoot?: string;
  readonly workBuddyRoot?: string;
  readonly dshRoot?: string;
  readonly copilotRoot?: string;
  readonly piDir?: string;
  readonly antigravityRoot?: string;
  readonly agyHooksJsonPath?: string;
  readonly piBeaconTargetPath?: string;
  readonly guardConfigPath?: string;
  readonly steeringDir?: string;
  readonly orchestratorBridges?: readonly OrchestratorBridgePort[];
  readonly handbookStore?: HandbookStorePort;
  readonly artifactRegistry?: ManagedArtifactRegistryPort;
  readonly localHookRegistry?: LocalHookRegistryPort;
  readonly onSyncHarnessWorkshopFromDisk?: () => void;
  readonly getLlmConfig?: () => LlmConfigSnapshot | undefined;
  readonly onLlmConfigRefresh?: () => Promise<LlmConfigSnapshot> | LlmConfigSnapshot;
  readonly onLlmConfigSave?: (
    req: LlmConfigSaveRequest,
  ) => Promise<LlmConfigSaveResult> | LlmConfigSaveResult;
  readonly onLlmConfigTest?: (req: LlmConfigTestRequest) => Promise<LlmConnectivityTestResult>;
  readonly resolveBtwEndpoint?: () => ResolvedLlmEndpoint | undefined;
  readonly traceRecorder?: TraceRecorderPort;
  readonly notifyConfigPath?: string;
  readonly notifyConfigStore?: RemoteNotifyConfigStorePort;
  readonly dingtalkBridgeFetchFn?: typeof fetch;
  readonly dingtalkBridgeWebSocketFactory?: WebSocketFactory;
  readonly onLog?: (message: string) => void;
  readonly now?: () => number;
}

export interface ManagedArtifactServicesOptions {
  readonly homeDir?: string;
  readonly vigilRoot?: string;
  readonly claudeRoot?: string;
  readonly codexRoot?: string;
  readonly workBuddyRoot?: string;
  readonly dshRoot?: string;
  readonly copilotRoot?: string;
  readonly piDir?: string;
  readonly agyHooksJsonPath?: string;
  readonly piBeaconTargetPath?: string;
  readonly knownProjectDirs?: () => readonly string[];
  readonly onArtifactsUninstalled?: (
    items: readonly ManagedArtifactItem[],
    mode: ArtifactUninstallMode,
  ) => void;
  readonly rollbackContextPolicyAgent?: (
    sourceId: ManagedAgentSourceId,
  ) => Promise<{ readonly ok: boolean; readonly message: string }>;
  readonly snapshotEnricher?: (snapshot: ManagedArtifactsSnapshot) => ManagedArtifactsSnapshot;
}

export function extractUninstalledArtifactTargets(
  items: readonly ManagedArtifactItem[],
): { readonly assetIds: readonly string[]; readonly targetPaths: readonly string[] } {
  const assetIds: string[] = [];
  const targetPaths: string[] = [];

  for (const item of items) {
    if (item.id.startsWith('handbook-rule:')) {
      const ruleId = item.id.slice('handbook-rule:'.length).trim();
      if (ruleId.length > 0) {
        assetIds.push(ruleId);
      }
      continue;
    }
    if (item.id.startsWith('legacy-rule:')) {
      const rest = item.id.slice('legacy-rule:'.length);
      const colonIdx = rest.indexOf(':');
      if (colonIdx > 0 && colonIdx < rest.length - 1) {
        assetIds.push(rest.slice(colonIdx + 1));
      }
      continue;
    }
    if (item.id.startsWith('managed-skill:')) {
      if (item.assetId !== undefined && item.assetId.trim().length > 0) {
        assetIds.push(item.assetId.trim());
      }
      if (item.targetPath.trim().length > 0) {
        targetPaths.push(item.targetPath);
        targetPaths.push(join(dirname(dirname(item.targetPath)), 'SKILL.md'));
      }
      continue;
    }
    if (item.id === 'policy:global' || item.id.startsWith('policy:project:')) {
      if (item.targetPath.trim().length > 0) {
        targetPaths.push(item.targetPath);
      }
    }
  }

  return { assetIds, targetPaths };
}

export function archiveWorkbenchAssetsForUninstalledItems(
  assetWorkbench: AssetWorkbenchPort | undefined,
  items: readonly ManagedArtifactItem[],
  mode: ArtifactUninstallMode,
): number {
  if (assetWorkbench?.archiveAssetsForUninstalledArtifacts === undefined) {
    return 0;
  }
  const { assetIds, targetPaths } = extractUninstalledArtifactTargets(items);
  return assetWorkbench.archiveAssetsForUninstalledArtifacts({
    assetIds,
    targetPaths,
    purgeAllActive: mode === 'purge_local_data',
  });
}

export interface ManagedArtifactServices {
  readonly handbookStore: FsHandbookStore;
  readonly artifactRegistry: FsArtifactRegistry;
}

/**
 * 组合根工厂：组装 `FsHandbookStore` 与 `FsArtifactRegistry`，
 * 注入 Hook / LaunchAgent / 效率围栏的真实卸载与升级回调（支持沙盒 `homeDir` 隔离）。
 */
export function createManagedArtifactServices(
  options: ManagedArtifactServicesOptions = {},
): ManagedArtifactServices {
  const explicitHomeDir = nonEmpty(options.homeDir);
  const explicitVigilRoot = nonEmpty(options.vigilRoot);
  const effectiveHomeDir = explicitHomeDir ?? homedir();
  const isIsolatedHome = explicitHomeDir !== undefined;

  const claudeRoot =
    nonEmpty(options.claudeRoot) ??
    (!isIsolatedHome ? nonEmpty(process.env['CLAUDE_CONFIG_DIR']) : undefined) ??
    join(effectiveHomeDir, '.claude');
  const codexRoot =
    nonEmpty(options.codexRoot) ??
    (!isIsolatedHome ? nonEmpty(process.env['CODEX_HOME']) : undefined) ??
    join(effectiveHomeDir, '.codex');
  const workBuddyRoot =
    nonEmpty(options.workBuddyRoot) ??
    (!isIsolatedHome ? nonEmpty(process.env['WORKBUDDY_HOME']) : undefined) ??
    join(effectiveHomeDir, '.workbuddy');
  const dshRoot =
    nonEmpty(options.dshRoot) ??
    (!isIsolatedHome ? nonEmpty(process.env['DSH_HOME']) : undefined) ??
    join(effectiveHomeDir, '.dsh');
  const copilotRoot =
    nonEmpty(options.copilotRoot) ??
    (!isIsolatedHome ? nonEmpty(process.env['COPILOT_HOME']) : undefined) ??
    join(effectiveHomeDir, '.copilot');
  const piDir = nonEmpty(options.piDir) ?? join(effectiveHomeDir, '.pi');
  const agyHooksJsonPath =
    nonEmpty(options.agyHooksJsonPath) ?? join(effectiveHomeDir, '.gemini', 'config', 'hooks.json');
  const piBeaconTargetPath =
    nonEmpty(options.piBeaconTargetPath) ??
    join(piDir, 'agent', 'extensions', 'agent-pulse-beacon.ts');
  const effectiveVigilRoot =
    explicitVigilRoot ??
    (!isIsolatedHome ? nonEmpty(process.env['VIGIL_HOME']) : undefined) ??
    join(effectiveHomeDir, '.vigil');

  const handbookStore = new FsHandbookStore({
    ...(explicitHomeDir === undefined ? {} : { homeDir: explicitHomeDir }),
    ...(explicitVigilRoot === undefined ? {} : { vigilRoot: explicitVigilRoot }),
  });

  const packPathOpts = {
    homeDir: effectiveHomeDir,
    ...(explicitVigilRoot !== undefined || isIsolatedHome
      ? { vigilRoot: effectiveVigilRoot }
      : {}),
    claudeRoot,
    codexRoot,
    workBuddyRoot,
    piDir,
    dshRoot,
    copilotRoot,
  };

  const artifactRegistry = new FsArtifactRegistry({
    ...(explicitHomeDir === undefined ? {} : { homeDir: explicitHomeDir }),
    ...(explicitVigilRoot === undefined ? {} : { vigilRoot: explicitVigilRoot }),
    ...(options.copilotRoot === undefined ? {} : { copilotRoot }),
    handbookStore,
    ...(options.knownProjectDirs === undefined ? {} : { knownProjectDirs: options.knownProjectDirs }),
    ...(options.onArtifactsUninstalled === undefined
      ? {}
      : { onArtifactsUninstalled: options.onArtifactsUninstalled }),
    ...(options.rollbackContextPolicyAgent === undefined
      ? {}
      : { rollbackContextPolicyAgent: options.rollbackContextPolicyAgent }),
    snapshotEnricher: options.snapshotEnricher ?? createArtifactEffectivenessEnricher(),
    uninstallHook: async (sourceId, hookOptions) => {
      try {
        switch (sourceId) {
          case 'pi':
            await installPiBeaconFile({
              targetPath: piBeaconTargetPath,
              homeDir: effectiveHomeDir,
              uninstall: true,
            });
            return { ok: true, message: '已卸载 Pi 心跳扩展' };
          case 'antigravity':
            await installAgyHook({
              hooksJsonPath: agyHooksJsonPath,
              uninstall: true,
            });
            return { ok: true, message: '已卸载 Antigravity Hook' };
          case 'claude-code':
            await installClaudeHook({
              claudeRoot,
              uninstall: true,
            });
            return { ok: true, message: '已卸载 Claude Code Hook' };
          case 'codex':
            await installCodexHook({
              codexRoot,
              uninstall: true,
              ...(hookOptions?.rollbackFeaturesHooks === undefined
                ? {}
                : { rollbackFeaturesHooks: hookOptions.rollbackFeaturesHooks }),
            });
            return { ok: true, message: '已卸载 Codex Hook' };
          case 'workbuddy':
            await installWorkBuddyHook({
              workBuddyRoot,
              uninstall: true,
            });
            return { ok: true, message: '已卸载 WorkBuddy Hook' };
          case 'dsh':
            await installDshHook({
              dshRoot,
              uninstall: true,
            });
            return { ok: true, message: '已卸载 DeepSeek Harness Hook' };
          case 'copilot':
            await installCopilotHook({
              copilotRoot,
              uninstall: true,
            });
            return { ok: true, message: '已卸载 Copilot CLI Hook' };
        }
      } catch (error) {
        return { ok: false, message: errorMessage(error) };
      }
    },
    uninstallPiBeacon: async () => {
      try {
        await installPiBeaconFile({
          targetPath: piBeaconTargetPath,
          homeDir: effectiveHomeDir,
          uninstall: true,
        });
        return { ok: true, message: '已卸载 Pi 心跳扩展' };
      } catch (error) {
        return { ok: false, message: errorMessage(error) };
      }
    },
    uninstallLaunchAgent: async () => {
      try {
        // 仅当未覆盖 homeDir 且为真实用户主目录时才尝试 launchctl bootout，沙盒测试只清理 plist 文件
        const shouldUnloadLaunchd = explicitHomeDir === undefined && effectiveHomeDir === homedir();
        await installLaunchAgent({
          uninstall: true,
          plistPath: defaultLaunchAgentPlistPath(effectiveHomeDir),
          load: shouldUnloadLaunchd,
        });
        return { ok: true, message: '已卸载 LaunchAgent 自启配置' };
      } catch (error) {
        return { ok: false, message: errorMessage(error) };
      }
    },
    uninstallEfficiencyFence: async (sourceId) => {
      try {
        await installHarnessPack({
          ...packPathOpts,
          sourceId,
          uninstall: true,
        });
        return { ok: true, message: `已卸载 ${sourceId} 效率围栏` };
      } catch (error) {
        return { ok: false, message: errorMessage(error) };
      }
    },
    upgradeEfficiencyFence: async (sourceId, playbooks) => {
      try {
        const desiredSet = new Set<HarnessPlaybookId>(playbooks);
        if (desiredSet.size === 0) {
          await installHarnessPack({
            ...packPathOpts,
            sourceId,
            uninstall: true,
          });
          return { ok: true, message: `已清理空的 ${sourceId} 效率围栏` };
        }
        for (const playbookId of playbooks) {
          await setHarnessPlaybookEnabled({
            ...packPathOpts,
            sourceId,
            playbookId,
            enabled: true,
          });
        }
        for (const playbookId of ALL_HARNESS_PLAYBOOK_IDS) {
          if (!desiredSet.has(playbookId)) {
            await setHarnessPlaybookEnabled({
              ...packPathOpts,
              sourceId,
              playbookId,
              enabled: false,
            });
          }
        }
        return { ok: true, message: `已将 ${sourceId} 效率围栏升级至 v2` };
      } catch (error) {
        return { ok: false, message: errorMessage(error) };
      }
    },
  });

  return { handbookStore, artifactRegistry };
}

interface FocusFilterConfig {
  readonly focusMineOnly: boolean;
  readonly claimedKeys: readonly string[];
  readonly identityAliases: readonly string[];
}

const DEFAULT_FOCUS_FILTER: FocusFilterConfig = {
  focusMineOnly: true,
  claimedKeys: [],
  identityAliases: [],
};

const DINGTALK_EXPLICIT_ISSUE_COMMENT_RE = /^(?:回评|重跑|评论)?\s*([A-Z]{2,10}-\d+)\s+(.+)$/su;
const DINGTALK_QUICK_COMMENT_RE = /^(?:回评|重跑|评论)\s+(.+)$/su;
const PENDING_COUNTERFACTUAL_SWEEP_INTERVAL_MS = 60_000;

const PROBE_LONG_INTERVAL_DUTY_GATE_MS = 10_000;
const PROBE_MIN_LONG_INTERVAL_CPU_DUTY_CYCLE = 0.025;

type CommandProbePhase = 'normal' | 'verifying' | 'slow_active' | 'stalled';

interface CommandLivenessProbeState {
  callKey: string;
  probePreviousSample?: ProcessProbeSample;
  lastSampleIntervalMs?: number;
  probeVerifyCount: number;
  consecutiveStagnantProbes: number;
  consecutiveHighCpuStagnantProbes: number;
  probeStagnantSince?: number;
  probePhase: CommandProbePhase;
  probeVersion: number;
  evaluatedProbeVersion: number;
}

function buildProcessProbeSample(
  result: ProcessProbeResult,
  sampledAt: number,
): ProcessProbeSample {
  return {
    sampledAt,
    ...(result.pid === undefined ? {} : { pid: result.pid }),
    ...(result.cpuTimeMs === undefined ? {} : { cpuTimeMs: result.cpuTimeMs }),
    ...(result.subtreeFingerprint === undefined
      ? {}
      : { subtreeFingerprint: result.subtreeFingerprint }),
    ...(result.socketSignature === undefined ? {} : { socketSignature: result.socketSignature }),
    ...(result.stdoutFileBytes === undefined ? {} : { stdoutFileBytes: result.stdoutFileBytes }),
  };
}

function hasRichProbeTelemetry(result: ProcessProbeResult): boolean {
  return (
    result.blockingKind !== undefined ||
    result.cpuTimeMs !== undefined ||
    result.cpuTimeDeltaMs !== undefined ||
    result.subtreeFingerprint !== undefined ||
    result.socketSignature !== undefined ||
    result.stdoutFileBytes !== undefined ||
    result.pid !== undefined
  );
}

function isMultiCoreActiveProbe(probe: ProcessProbeResult | undefined): boolean {
  if (probe === undefined) {
    return false;
  }
  return (
    probe.verdict === 'multi_core_active' ||
    (probe.totalSubtreeCpuPercent ?? 0) >= 125 ||
    (probe.activeWorkersCount ?? 0) >= 2
  );
}

function isSingleCoreHighCpuProbe(probe: ProcessProbeResult | undefined): boolean {
  if (probe === undefined || isMultiCoreActiveProbe(probe)) {
    return false;
  }
  return (
    probe.verdict === 'single_core_high_cpu' ||
    (probe.verdict === 'cpu_spin_runaway' &&
      (probe.totalSubtreeCpuPercent ?? probe.cpuPercent ?? 0) <= 125)
  );
}

function hasObservableProbeProgress(probe: ProcessProbeResult | undefined): boolean {
  if (probe === undefined) {
    return false;
  }
  return (
    probe.pidChurn === true ||
    probe.socketChurn === true ||
    (probe.stdoutBytesDelta ?? 0) > 0
  );
}

function isIncrementalProbeProgress(
  probe: ProcessProbeResult | undefined,
  sampleIntervalMs?: number,
): boolean {
  if (probe === undefined || probe.verdict === 'not_found') {
    return false;
  }
  if (isMultiCoreActiveProbe(probe)) {
    return true;
  }
  if (hasObservableProbeProgress(probe)) {
    return true;
  }
  if (isSingleCoreHighCpuProbe(probe)) {
    return false;
  }
  const cpuDeltaMs = probe.cpuTimeDeltaMs ?? 0;
  if (
    probe.cpuPercent !== undefined &&
    probe.cpuPercent < 3 &&
    sampleIntervalMs !== undefined &&
    sampleIntervalMs >= PROBE_LONG_INTERVAL_DUTY_GATE_MS
  ) {
    return cpuDeltaMs >= Math.max(20, Math.round(sampleIntervalMs * PROBE_MIN_LONG_INTERVAL_CPU_DUTY_CYCLE));
  }
  return cpuDeltaMs >= 20;
}

function isHealProbeProgress(
  probe: ProcessProbeResult,
  sampleIntervalMs?: number,
  exceededHardCeiling = false,
): boolean {
  if (probe.verdict === 'not_found') {
    return false;
  }
  if (isMultiCoreActiveProbe(probe)) {
    return true;
  }
  if (probe.verdict === 'active_build_tree' || hasObservableProbeProgress(probe)) {
    return true;
  }
  if (isSingleCoreHighCpuProbe(probe)) {
    return false;
  }
  const cpuDeltaMs = probe.cpuTimeDeltaMs ?? 0;
  if (probe.verdict === 'waiting_io_or_input') {
    return (probe.cpuPercent ?? 0) >= 5 && cpuDeltaMs >= 50;
  }
  if (exceededHardCeiling) {
    if (probe.cpuPercent !== undefined && probe.cpuPercent < 5) {
      return false;
    }
    if (
      probe.cpuPercent === undefined &&
      sampleIntervalMs !== undefined &&
      sampleIntervalMs >= PROBE_LONG_INTERVAL_DUTY_GATE_MS
    ) {
      return cpuDeltaMs >= Math.max(50, Math.round(sampleIntervalMs * PROBE_MIN_LONG_INTERVAL_CPU_DUTY_CYCLE));
    }
    return cpuDeltaMs >= 50;
  }
  if (
    probe.cpuPercent !== undefined &&
    probe.cpuPercent < 3 &&
    sampleIntervalMs !== undefined &&
    sampleIntervalMs >= PROBE_LONG_INTERVAL_DUTY_GATE_MS
  ) {
    return cpuDeltaMs >= Math.max(50, Math.round(sampleIntervalMs * PROBE_MIN_LONG_INTERVAL_CPU_DUTY_CYCLE));
  }
  return cpuDeltaMs >= 50;
}

function resolveActionHintForForcedRequired(agentType: string, isSubagent: boolean): string {
  const lowerAgent = agentType.toLowerCase();
  const isIdeHost =
    lowerAgent.includes('antigravity') ||
    lowerAgent.includes('agy') ||
    lowerAgent.includes('cursor') ||
    lowerAgent.includes('windsurf') ||
    lowerAgent.includes('workbuddy') ||
    lowerAgent.includes('codebuddy');
  if (isIdeHost && isSubagent) {
    return '子任务疑似死挂 · 复制止损指令发给主控中止或重派';
  }
  if (isIdeHost) {
    return '疑似阻塞 · 切回宿主窗口停止该步，再粘纠偏';
  }
  return '不会自动恢复 · 切终端按 Esc 中断，再粘纠偏';
}

function sanitizeFocusStringList(raw: unknown): readonly string[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (const entry of raw) {
    if (typeof entry !== 'string') continue;
    const trimmed = entry.trim();
    if (trimmed.length === 0) continue;
    const key = trimmed.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      out.push(trimmed);
    }
  }
  return out;
}

export class LiveDaemon {
  private readonly options: LiveDaemonOptions;
  private readonly records = new Map<string, SessionRecord>();
  private readonly bySessionId = new Map<string, string>();
  private readonly bySourcePath = new Map<string, string>();
  private readonly unresolvedParentPathByRecordKey = new Map<string, string>();
  private readonly beaconFirstSeenAt = new Map<string, number>();
  private readonly stallTimeoutMs: number;
  private readonly thinkingStallTimeoutMs: number;
  private readonly isPidAlive: (pid: number) => boolean;
  private readonly externalTaskTerminalSettleGraceMs: number;
  private readonly deadHostPidSettleGraceMs: number;
  private readonly useCommandSlo: boolean;
  private readonly broadcastDebounceMs: number;
  private static readonly MAX_SESSION_ERROR_STREAKS = 512;
  private static readonly MAX_DISMISSED_WORKSPACES = 256;
  private static readonly DISMISSED_WORKSPACE_TTL_MS = 7 * 86_400_000;
  private static readonly WORKSPACES_MIN_INTERVAL_MS = 400;
  private readonly pendingBroadcastRecords = new Map<string, SessionRecord>();
  private readonly lastBroadcastLiveStateByKey = new Map<string, LifecycleState>();
  private readonly lastBroadcastAlertSignatureByKey = new Map<string, string>();
  private lastBroadcastWorkspacesJson: string | undefined;
  private lastBroadcastWorkspacesAt = 0;
  private pendingWorkspacesFlushTimer: ReturnType<typeof setTimeout> | undefined;
  private pendingWorkspacesRecord: SessionRecord | undefined;
  private lastBroadcastSnapshotBodyJson: string | undefined;
  private broadcastDebounceTimer: ReturnType<typeof setTimeout> | undefined;
  private readonly interactions: InteractionBroker;
  private readonly notifyCoordinator: NotifyCoordinator;
  private readonly btwCoordinator: BtwCoordinator;
  private fallbackBtwConfigManager: LlmConfigManager | undefined;
  private activeDiagnoser: SemanticDiagnoserPort;
  private activeAssetReviewer: AssetReviewerPort | undefined;
  private readonly l2: L2Coordinator;
  private readonly gitTracker: GitWorkspaceTracker | undefined;
  private readonly policyTracker: PolicyWorkspaceTracker | undefined;
  private readonly silentRiskTracker: SilentRiskTracker | undefined;
  private readonly waveCheckpointAdapter: WaveCheckpointPort | undefined;
  private readonly checkpointTracker: WaveCheckpointTracker | undefined;
  private readonly worktreeManager: GitWorktreePort;
  private readonly trapTracker: TrapLookupTracker | undefined;
  private readonly immuneTraceStore: ImmuneTraceStorePort;
  private readonly immuneTraceCoordinator: ImmuneTraceCoordinator;
  private readonly footprintTracker: SessionFootprintTracker;
  private readonly hygieneSnoozeStore: HygieneSnoozeStorePort;
  private readonly commandSloOverridesStore: CommandSloOverridesStorePort;
  private readonly contextPolicyStore: ContextPolicyStorePort;
  private readonly autoCompactStateStore: AutoCompactStateStorePort;
  private readonly autoCompactAuditStore: AutoCompactAuditStorePort;
  private readonly shouldBackfillAutoCompactAudit: boolean;
  private readonly harnessWindowProbe: HarnessWindowProbePort;
  private readonly agentContextSync: AgentContextSyncPort;
  private latestContextPolicySnapshot: ContextPolicySnapshot | undefined;
  private readonly pendingCompactionEnrichments = new Map<
    string,
    Array<{ readonly beaconTs: number; readonly compaction: BeaconCompactionPayload }>
  >();
  private readonly autoCompactReceiptsBySessionId = new Map<string, AutoCompactReceipt>();
  private readonly runtimeStateStore: RuntimeStateStore | undefined;
  private readonly restoredRuntimeSessions = new Map<string, PersistedRuntimeSessionEntry>();
  private readonly codexDesktopThreadsByKey = new Map<string, CodexDesktopThreadRecord>();
  private readonly sessionTitles = new Map<string, string>();
  readonly handbookStore: HandbookStorePort;
  readonly artifactRegistry: ManagedArtifactRegistryPort;
  private readonly localHookRegistry: LocalHookRegistryPort;
  private cachedLocalHooksSnapshot: LocalHooksSnapshot | undefined;
  private readonly seenProjectDirs = new Set<string>();
  private readonly contextAblationAdapter: ContextAblationPort;
  private contextAblationRefreshTimer: ReturnType<typeof setTimeout> | undefined;
  private latestManagedArtifacts: ManagedArtifactsSnapshot | undefined;
  private codexBridge: CodexAppServerBridge | undefined;
  private commandBaselines: ReadonlyMap<string, CommandBaselineStats> | undefined;
  private assetCandidatesCache: readonly AssetCandidate[] = [];
  private assetWorkbenchSnapshotCache: AssetWorkbenchSnapshot | undefined;
  private assetWorkbenchSnapshotCachedAt = 0;
  private lastBroadcastObservabilityRef: AssetWorkbenchSnapshot['observability'] = undefined;
  private lastBroadcastAgentSourcesJson: string | undefined;
  private lastBroadcastHarnessWorkshopRef: HarnessWorkshopSnapshot | undefined;
  private lastBroadcastHarnessWorkshopJson: string | undefined;
  private lastBroadcastManagedArtifactsRef: ManagedArtifactsSnapshot | undefined;
  private lastBroadcastLlmConfigJson: string | undefined;
  private lastBroadcastProjectRetrospectiveRef: ProjectRetrospectiveSnapshot | undefined;
  private lastBroadcastProjectRetrospectiveJson: string | undefined;
  private lastBroadcastContextPolicyRef: ContextPolicySnapshot | undefined;
  private lastBroadcastAutoCompactAuditJson: string | undefined;
  private lastBroadcastApprovalAuditJson: string | undefined;
  private lastBroadcastCommandSloConfigJson: string | undefined;
  private activeSemanticJudge: SemanticJudgePort | undefined;
  private v2MigrationTimer: ReturnType<typeof setTimeout> | undefined;
  private liveSemanticJudgeTimer: ReturnType<typeof setTimeout> | undefined;
  private semanticJudgeInFlight = false;
  private pendingLiveSemanticRetry = false;
  private reconcilingDiskTruth = false;
  private readonly llmIpc: LlmIpcHandlersController;
  private readonly distillIpc: DistillIpcHandlers;
  private clientFocusState: ClientFocusState | undefined;
  private diskPiBeaconFingerprintCache:
    | {
        readonly path: string;
        readonly mtimeMs: number;
        readonly size: number;
        readonly fingerprint: string | undefined;
      }
    | undefined;
  private lastNonEmptyMountedAgy: { readonly ids: readonly string[]; readonly at: number } | undefined;
  private readonly paneFocusProber: PaneFocusProber;
  private stallTimer: ReturnType<typeof setInterval> | undefined;
  private hookVerifyTimer: ReturnType<typeof setInterval> | undefined;
  private idleMemoryTrimTimer: ReturnType<typeof setTimeout> | undefined;
  private lastIdleMemoryTrimAt = 0;
  private lastPendingCounterfactualSweepAt: number | undefined;
  private costWorkshopUnsubscribe: (() => void) | undefined;
  private readonly bypassProbeTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly commandVerifyTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly commandLivenessByKey = new Map<string, CommandLivenessProbeState>();
  private readonly probeSeqByKey = new Map<string, number>();
  private readonly probeMetaByKey = new Map<
    string,
    {
      readonly callKey: string;
      readonly command: string;
      readonly requiresApprovalHint: boolean;
      readonly seq: number;
    }
  >();
  private started = false;
  private readonly recordedVerdicts = new Set<string>();
  private readonly recordedStopAttributions = new Set<string>();
  private readonly activeConflictFingerprints = new Map<string, string>();
  private readonly notifiedAlertFingerprints = new Set<string>();
  private readonly notifiedSettledWaveIds = new Set<string>();
  private readonly notifiedStalledSessionKeys = new Set<string>();
  private idleWorkspaceWindowMs = 2 * 60 * 60 * 1000;
  private maxWorkspaces = 0;
  private readonly dismissedCompletedWorkspaces = new Map<string, number>();
  private readonly pinnedWorkspaceIds = new Set<string>();
  private readonly pinnedWorkspaceSessionIds = new Set<string>();
  private runtimeGuardrailHintsEnabled: boolean;
  private coldCacheAlertEnabled: boolean;
  private readonly cacheKeepaliveCoordinator: CacheKeepaliveCoordinator;
  private lastActivePeersCacheSyncAt = 0;
  private lastActivePeersCacheDigest = '';
  private readonly recentFileTouches = new Map<
    string,
    { sessionId: string; agentType: string; ts: number }[]
  >();
  private readonly sessionErrorStreaks = new Map<string, { count: number; lastTs: number }>();
  private readonly hintCooldowns = new Map<string, number>();
  private readonly recordedSubagentKills = new Map<string, number>();
  private readonly recordedKillAllByParent = new Map<string, number>();
  private readonly recordedMergedSubagentIds = new Set<string>();
  private readonly recordedPreImmuneTraceIds = new Set<string>();
  private readonly autoSteeredRedlineKeys = new Set<string>();
  private readonly externalTaskResolvers: readonly ExternalTaskResolverPort[];
  private readonly orchestratorBridges: readonly OrchestratorBridgePort[];
  private readonly pendingSteeringByCwd = new Map<string, PendingHeadlessSteeringSummary>();
  private readonly pendingSteeringBySessionId = new Map<string, PendingHeadlessSteeringSummary>();
  private readonly pendingSteeringCwdBySessionId = new Map<string, string>();
  private readonly checklistOverlayBySessionId = new Map<string, ChecklistSessionOverlay>();
  private focusFilter: FocusFilterConfig = DEFAULT_FOCUS_FILTER;
  private static readonly MAX_RECORDED_VERDICTS = 256;
  private static readonly MAX_AUTO_STEERED_REDLINE_KEYS = 512;
  private static readonly MAX_SEEN_PROJECT_DIRS = 256;
  private static readonly PENDING_COMPACTION_ENRICHMENT_TTL_MS = 5 * 60_000;
  private static readonly MAX_BOUNDED_SESSION_MAP_ENTRIES = 512;
  private static readonly IDLE_MEMORY_TRIM_COOLDOWN_MS = 60_000;
  private static readonly IDLE_MEMORY_TRIM_HEAP_THRESHOLD_BYTES = 64 * 1024 * 1024;
  private static readonly HIGH_WATER_MEMORY_TRIM_COOLDOWN_MS = 3 * 60_000;
  private static readonly HIGH_WATER_MEMORY_TRIM_HEAP_THRESHOLD_BYTES = 160 * 1024 * 1024;
  private static readonly WIRE_MAX_TEXT_CHARS = 300;
  private static readonly WIRE_MAX_ALERT_DETAIL_CHARS = 240;
  private static readonly WIRE_MAX_TIMELINE_LABEL_CHARS = 120;
  private static readonly WIRE_MAX_TIMELINE_DETAIL_CHARS = 200;
  private static readonly WIRE_MAX_FILE_LIST = 20;
  private static readonly MIN_IDLE_RETENTION_MINUTES = 5;
  private static readonly MAX_IDLE_RETENTION_MINUTES = 720;
  private static readonly MIN_MAX_WORKSPACES = 2;
  private static readonly MAX_MAX_WORKSPACES = 32;

  constructor(options: LiveDaemonOptions) {
    this.options = options;
    if (options.externalTaskProviders !== undefined) {
      resetExternalTaskProviders(options.externalTaskProviders);
    } else {
      registerDefaultExternalTaskProviders();
    }
    this.focusFilter = this.loadFocusFilterSync();
    this.runtimeGuardrailHintsEnabled =
      options.runtimeGuardrailHintsEnabled ??
      isRuntimeGuardrailHintsEnabledSync(options.homeDir, options.guardConfigPath);
    this.coldCacheAlertEnabled =
      options.coldCacheAlertEnabled ??
      isColdCacheAlertEnabledSync(options.homeDir, options.guardConfigPath);
    const initialKeepalivePatch = {
      ...(options.cacheKeepaliveEnabled === undefined
        ? {}
        : { enabled: options.cacheKeepaliveEnabled }),
      ...(options.cacheKeepaliveMaxPings === undefined
        ? {}
        : { maxPingsPerIdleWindow: options.cacheKeepaliveMaxPings }),
      ...(options.cacheKeepalivePauseOnBattery === undefined
        ? {}
        : { pauseOnBattery: options.cacheKeepalivePauseOnBattery }),
      ...(options.cacheKeepaliveMinContextTokens === undefined
        ? {}
        : { minContextTokens: options.cacheKeepaliveMinContextTokens }),
    };
    this.cacheKeepaliveCoordinator = new CacheKeepaliveCoordinator({
      ...(options.homeDir === undefined ? {} : { homeDir: options.homeDir }),
      ...(options.guardConfigPath === undefined
        ? {}
        : { guardConfigPath: options.guardConfigPath }),
      ...(Object.keys(initialKeepalivePatch).length === 0
        ? {}
        : { initialConfig: initialKeepalivePatch }),
      getRecords: (): readonly KeepaliveSessionRecordView[] => {
        const list: KeepaliveSessionRecordView[] = [];
        for (const record of this.records.values()) {
          const telemetry = record.engine.getProjection().hygieneTelemetry;
          list.push({
            sessionId: record.sessionId,
            agentType: record.agentType,
            cwd: record.cwd,
            ...(record.sourcePath === undefined ? {} : { sourcePath: record.sourcePath }),
            ...(record.parentSessionId === undefined
              ? {}
              : { parentSessionId: record.parentSessionId }),
            isActive: record.isActive,
            isRunning: isBusyState(record.liveState),
            lastActivityAt: record.lastActivityAt,
            facts: record.facts,
            ...(telemetry === undefined ? {} : { hygieneTelemetry: telemetry }),
          });
        }
        return list;
      },
      hasPendingInteraction: (sessionId) => {
        const record = this.findBySessionId(sessionId);
        return record !== undefined && this.interactions.hasPendingForSession(record);
      },
      onStateChanged: () => {
        this.broadcastSnapshot();
      },
      onAuditChanged: (snapshot) => {
        this.broadcastCacheKeepaliveAudit(snapshot);
      },
      log: (message) => this.log(message),
      now: () => this.now(),
    });
    this.externalTaskResolvers = options.externalTaskResolvers ?? [];
    this.isPidAlive = options.isPidAlive ?? defaultIsPidAlive;
    this.externalTaskTerminalSettleGraceMs =
      options.externalTaskTerminalSettleGraceMs !== undefined &&
      Number.isFinite(options.externalTaskTerminalSettleGraceMs)
        ? Math.max(0, Math.floor(options.externalTaskTerminalSettleGraceMs))
        : EXTERNAL_TASK_TERMINAL_SETTLE_GRACE_MS;
    this.deadHostPidSettleGraceMs =
      options.deadHostPidSettleGraceMs !== undefined &&
      Number.isFinite(options.deadHostPidSettleGraceMs)
        ? Math.max(0, Math.floor(options.deadHostPidSettleGraceMs))
        : DEAD_HOST_PID_SETTLE_GRACE_MS;
    this.orchestratorBridges = options.orchestratorBridges ?? createDefaultOrchestratorBridges();
    this.commandBaselines = options.commandBaselines;
    const stall = options.stallTimeoutMs;
    this.stallTimeoutMs =
      stall === undefined || !Number.isFinite(stall) ? DEFAULT_STALL_TIMEOUT_MS : Math.max(1, stall);
    const thinkingStall = options.thinkingStallTimeoutMs;
    this.thinkingStallTimeoutMs =
      thinkingStall !== undefined && Number.isFinite(thinkingStall)
        ? Math.max(1, thinkingStall)
        : stall !== undefined && Number.isFinite(stall)
          ? Math.max(1, stall)
          : DEFAULT_THINKING_STALL_TIMEOUT_MS;
    this.useCommandSlo = options.enableCommandSlo ?? options.stallTimeoutMs === undefined;
    this.broadcastDebounceMs =
      options.broadcastDebounceMs !== undefined && Number.isFinite(options.broadcastDebounceMs)
        ? Math.max(0, Math.floor(options.broadcastDebounceMs))
        : process.env['VITEST'] === 'true'
          ? 0
          : 150;
    const budget = options.maxL2PerSession;
    const maxL2PerSession =
      budget === undefined || !Number.isFinite(budget)
        ? DEFAULT_MAX_L2_PER_SESSION
        : Math.max(0, budget);
    const maxTurns = options.maxTurnsAutoDiagnose;
    const maxTurnsAutoDiagnose =
      maxTurns === undefined || !Number.isFinite(maxTurns)
        ? DEFAULT_MAX_TURNS_AUTO_DIAGNOSE
        : Math.max(1, Math.floor(maxTurns));

    this.paneFocusProber = options.paneFocusProber ?? createDefaultPaneFocusProber();
    const immuneTraceDbPath = this.resolveSmartFlowTraceDbPath();
    const immuneTraceStore =
      options.immuneTraceStore ??
      createImmuneTraceStore(
        immuneTraceDbPath !== undefined ? { dbPath: immuneTraceDbPath } : undefined,
      );
    this.immuneTraceStore = immuneTraceStore;
    this.immuneTraceCoordinator = new ImmuneTraceCoordinator({
      store: immuneTraceStore,
      ...(options.homeDir === undefined ? {} : { homeDir: options.homeDir }),
      ...(options.guardConfigPath === undefined ? {} : { guardConfigPath: options.guardConfigPath }),
      now: () => this.now(),
      onLog: (message) => this.log(message),
    });
    const hasIsolatedNotifyTarget =
      nonEmpty(options.notifyConfigPath) !== undefined ||
      nonEmpty(options.homeDir) !== undefined ||
      nonEmpty(options.vigilRoot) !== undefined ||
      nonEmpty(process.env['VIGIL_HOME']) !== undefined;
    const isTestEnv = process.env['VITEST'] === 'true' || process.env['NODE_ENV'] === 'test';
    const notifyConfigStore: RemoteNotifyConfigStorePort =
      options.notifyConfigStore ??
      (hasIsolatedNotifyTarget || !isTestEnv
        ? new FileRemoteNotifyConfigStore({
            ...(nonEmpty(options.notifyConfigPath) !== undefined
              ? { configPath: nonEmpty(options.notifyConfigPath)! }
              : nonEmpty(options.homeDir) !== undefined
                ? { configPath: defaultNotifyConfigPath(nonEmpty(options.homeDir)!) }
                : nonEmpty(options.vigilRoot) !== undefined
                  ? { configPath: join(nonEmpty(options.vigilRoot)!, 'notify-config.json') }
                  : {}),
          })
        : (() => {
            let inMemory = sanitizeRemoteNotifyConfig(DEFAULT_REMOTE_NOTIFY_CONFIG);
            return {
              load: () => inMemory,
              save: (next) => {
                inMemory = sanitizeRemoteNotifyConfig(next);
                return inMemory;
              },
            };
          })());
    this.notifyCoordinator = new NotifyCoordinator({
      configStore: notifyConfigStore,
      getFocusState: () => this.getEffectiveClientFocusState(),
      emitLocalNotification: (msg) => this.options.ipc.broadcast(msg),
      emitRemoteNotified: (msg) => this.options.ipc.broadcast(msg),
      isInteractionPending: (requestId) =>
        this.interactions.getPendingInteractions().some((item) => item.requestId === requestId),
      ...(options.dingtalkBridgeFetchFn !== undefined
        ? { dingtalkBridgeFetchFn: options.dingtalkBridgeFetchFn }
        : {}),
      ...(options.dingtalkBridgeWebSocketFactory !== undefined
        ? { dingtalkBridgeWebSocketFactory: options.dingtalkBridgeWebSocketFactory }
        : {}),
      onDingtalkCardDecision: (event) => this.handleDingtalkCardDecision(event),
      onDingtalkInboundMessage: (event) => this.handleDingtalkInboundMessage(event),
      onConfigChanged: (snapshot) => {
        this.options.ipc.broadcast({
          type: 'notify_config_snapshot',
          config: snapshot.config,
          presenceState: snapshot.presenceState,
        });
      },
      now: () => this.now(),
      log: (message) => this.log(message),
    });
    const auditStoreOptions =
      this.options.homeDir === undefined ? {} : { homeDir: this.options.homeDir };
    this.interactions = new InteractionBroker({
      initialAuditRecords: loadRecentApprovalAuditRecordsSync(auditStoreOptions, 100),
      onAuditRecord: (record) => {
        appendApprovalAuditRecordSync(record, auditStoreOptions);
        const sanitized = sanitizeApprovalAuditRecordForDisk(record);
        const commandPreview =
          sanitized.command === undefined
            ? undefined
            : sanitized.command.length > 400
              ? `${sanitized.command.slice(0, 399)}…`
              : sanitized.command;
        this.trace('approval_decision', {
          id: sanitized.id,
          requestId: sanitized.requestId,
          sessionId: sanitized.sessionId,
          agentType: sanitized.agentType,
          projectName: sanitized.projectName,
          cwd: sanitized.cwd,
          toolName: sanitized.toolName,
          headline: sanitized.headline,
          riskLevel: sanitized.riskLevel,
          outcome: sanitized.outcome,
          policyRuleLabel: sanitized.policyRuleLabel,
          policyRuleSource: sanitized.policyRuleSource,
          ruleId: sanitized.ruleId,
          matchedPattern: sanitized.matchedPattern,
          diffFileCount: sanitized.diffFileCount,
          hasPrePushWarning: sanitized.hasPrePushWarning,
          reason: sanitized.reason,
          commandPreview,
        });
      },
      findSession: (request) => this.findSessionForInteraction(request),
      getSessionByKey: (key) => this.records.get(key),
      onSessionUpdated: (record) => this.broadcastUpdate(record),
      broadcast: (message) => this.options.ipc.broadcast(message),
      onRequestEnqueued: (request) => {
        if (this.focusFilter.focusMineOnly) {
          const record = this.findSessionForInteraction(request);
          if (record !== undefined && !this.isSessionFocused(record)) {
            return;
          }
        }
        this.notifyCoordinator.onInteractionPending(request);
      },
      onRequestSettled: (requestId) => this.notifyCoordinator.onInteractionSettled(requestId),
      hasRemoteFallbackSubscribers: () =>
        this.notifyCoordinator.hasEnabledRemoteChannels() &&
        (!this.hasIpcSubscribers() || isUserAway(this.getEffectiveClientFocusState(), this.now())),
      shouldDeferToForeground: (request) =>
        evaluateForegroundDeferral(
          request,
          this.getEffectiveClientFocusState(),
          this.collectActiveSessionRefsForDeferral(),
          this.paneFocusProber,
        ),
      onPersistDenyRule: (request, response) => {
        const pattern =
          nonEmpty(response.denyRulePattern) ??
          nonEmpty(request.brief?.denyRuleSuggestion?.regexPattern);
        if (pattern === undefined) {
          return { ok: false, error: '未提供可落盘的拦截正则表达式' };
        }
        const reason =
          nonEmpty(response.reason) ??
          nonEmpty(request.brief?.denyRuleSuggestion?.reason) ??
          '用户拒绝并设为拦截底线';
        const displayLabel =
          nonEmpty(request.brief?.denyRuleSuggestion?.displayLabel) ??
          nonEmpty(request.command)?.slice(0, 32);
        const cwd = nonEmpty(request.cwd);
        const result = persistDenyCommandRuleSync({
          ...(cwd === undefined ? {} : { cwd }),
          pattern,
          reason,
          ...(displayLabel === undefined ? {} : { displayLabel }),
          ...(this.options.homeDir === undefined ? {} : { homeDir: this.options.homeDir }),
          ...(this.options.vigilRoot === undefined ? {} : { vigilRoot: this.options.vigilRoot }),
        });
        if (result.ok) {
          this.log(
            `拦截底线规则已${result.alreadyExists ? '确认存在' : '写入'}（${result.ruleId}）：${result.filePath}`,
          );
        } else {
          this.log(`拦截底线规则写入失败：${result.error ?? 'unknown'}`);
        }
        return result;
      },
      onAuditChanged: (_snapshot, lastRuleNotice) => {
        const audit = this.buildApprovalAuditSnapshot();
        this.options.ipc.broadcast({
          type: 'approval_audit_update',
          audit,
          ...(lastRuleNotice === undefined ? {} : { lastRuleNotice }),
          ts: this.now(),
        });
      },
      onLiveCorrection: (input) => {
        recordLiveCorrectionBestEffort(input, this.resolveSmartFlowTraceDbPath());
        this.scheduleAsyncAssetCandidatesRefresh();
      },
      getActivePeerMutations: (request) => this.collectActivePeerMutations(request),
      hasActiveWaveCheckpoint: (cwd) => this.checkpointTracker?.hasActiveCheckpoint(cwd) ?? false,
      now: () => this.now(),
      log: (message) => this.log(message),
    });

    this.activeDiagnoser = options.diagnoser;
    this.activeAssetReviewer = options.assetReviewer;
    this.activeSemanticJudge = options.semanticJudge;
    const daemonSelf = this;
    const dynamicDiagnoser: SemanticDiagnoserPort & {
      getUsageSummary?: () => LlmUsageSummary | undefined;
    } = {
      get name(): string {
        return daemonSelf.activeDiagnoser.name;
      },
      diagnose: (request) => daemonSelf.activeDiagnoser.diagnose(request),
      getUsageSummary: () => {
        const current = daemonSelf.activeDiagnoser as SemanticDiagnoserPort & {
          getUsageSummary?: () => LlmUsageSummary | undefined;
        };
        return typeof current.getUsageSummary === 'function'
          ? current.getUsageSummary()
          : undefined;
      },
    };

    this.llmIpc = createLlmIpcHandlers({
      ipc: options.ipc,
      getUsageLedger: () => this.options.usageLedger,
      getUsageSummary: () => this.getUsageSummary(),
      ...(options.getLlmConfig === undefined ? {} : { getLlmConfig: options.getLlmConfig }),
      ...(options.onLlmConfigRefresh === undefined
        ? {}
        : { onLlmConfigRefresh: options.onLlmConfigRefresh }),
      ...(options.onLlmConfigSave === undefined
        ? {}
        : { onLlmConfigSave: options.onLlmConfigSave }),
      ...(options.onLlmConfigTest === undefined
        ? {}
        : { onLlmConfigTest: options.onLlmConfigTest }),
      now: () => this.now(),
      log: (message) => this.log(message),
    });

    this.distillIpc = createDistillIpcHandlers({
      getAssetWorkbench: () => this.options.assetWorkbench,
      getActiveAssetReviewer: () => this.activeAssetReviewer,
      hasActiveSemanticJudge: () => this.activeSemanticJudge !== undefined,
      getAssetCandidatesCache: () => this.assetCandidatesCache,
      getAssetWorkbenchSnapshotCache: () => this.assetWorkbenchSnapshotCache,
      refreshAssetCandidates: () => this.refreshAssetCandidates(),
      refreshAssetWorkbenchSnapshotCache: () => this.refreshAssetWorkbenchSnapshotCache(),
      refreshAssetWorkbenchSnapshotIncremental: (mutation) =>
        this.refreshAssetWorkbenchSnapshotIncremental(mutation),
      broadcastAssetCandidatesUpdate: (lastDecision) =>
        this.broadcastAssetCandidatesUpdate(lastDecision),
      broadcastIpc: (message) => this.options.ipc.broadcast(message),
      broadcastLlmUsageAuditUpdate: () => this.broadcastLlmUsageAuditUpdate(),
      broadcastProjectRetrospectiveSnapshot: () => this.broadcastProjectRetrospectiveSnapshot(),
      markAssetDisabledInRetrospectiveReports: (assetId) =>
        this.options.projectRetrospective?.markAssetDisabledInReports(assetId) ?? false,
      buildApprovalAuditSnapshot: () => this.buildApprovalAuditSnapshot(),
      refreshManagedArtifacts: () => this.refreshManagedArtifacts(),
      recomputeAllWorkspacePolicies: () => this.recomputeAllWorkspacePolicies(),
      invalidateContextAblationCache: () => this.invalidateContextAblationCache(),
      scheduleContextAblationRefresh: () => this.scheduleContextAblationRefreshBroadcast(),
      ...(options.onBeforeDistillScan === undefined
        ? {}
        : { onBeforeDistillScan: options.onBeforeDistillScan }),
      executeSemanticJudgePass: (judgeOpts) => this.executeSemanticJudgePass(judgeOpts),
      trace: (event, data) => this.trace(event, data),
      log: (message) => this.log(message),
      now: () => this.now(),
      isStarted: () => this.started,
    });

    this.l2 = new L2Coordinator({
      diagnoser: dynamicDiagnoser,
      usageLedger: options.usageLedger,
      lookupCachedAnnotation: options.lookupCachedAnnotation,
      l2AutoMode: options.l2AutoMode ?? 'manual_only',
      maxL2PerSession,
      maxTurnsAutoDiagnose,
      getDailyAutoDiagnoseLimit: () => this.llmIpc.getDailyAutoDiagnoseLimit(),
      onSessionUpdated: (record) => {
        this.broadcastUpdate(record);
        this.broadcastLlmUsageAuditUpdate();
      },
      log: (message) => this.log(message),
    });

    this.btwCoordinator = new BtwCoordinator({
      resolveWaveContext: ({ waveId, sessionId }) =>
        this.resolveBtwWaveContext(waveId, sessionId),
      resolveEndpoint: () => this.resolveBtwEndpoint(),
      ...(options.usageLedger === undefined ? {} : { usageLedger: options.usageLedger }),
      now: () => this.now(),
    });

    this.gitTracker =
      options.groundTruth === undefined
        ? undefined
        : new GitWorkspaceTracker({
            groundTruth: options.groundTruth,
            onUpdated: (cwdKey) => this.handleGitUpdated(cwdKey),
            now: () => this.now(),
            onLog: (message) => this.log(message),
          });

    this.policyTracker =
      options.policyEvaluator === undefined
        ? undefined
        : new PolicyWorkspaceTracker({
            evaluator: options.policyEvaluator,
            onUpdated: (cwdKey) => this.handlePolicyUpdated(cwdKey),
            onEvaluationRecorded: (cwd, evaluation) => {
              const traceDbPath = this.resolveSmartFlowTraceDbPath();
              const cwdKey = normalizeCwdKey(cwd);
              const best = cwdKey.length > 0 ? this.findBestRecordForCwd(cwdKey) : undefined;
              const agent = best?.agentType ?? 'unknown';
              const ts = this.now();
              for (const item of evaluation.codeViolations) {
                recordPolicyHitBestEffort(
                  {
                    hitId: `wave:${evaluation.waveId}:code:${item.ruleId}`,
                    timestamp: ts,
                    agent,
                    projectKey: cwd,
                    ruleId: item.ruleId,
                    ruleKind: 'code_rule',
                    decision: item.severity === 'red' ? 'deny' : 'warn',
                    toolName: 'workspace_policy',
                    ...(item.filePath === undefined ? {} : { target: item.filePath }),
                    ...(item.assetId === undefined ? {} : { assetId: item.assetId }),
                  },
                  traceDbPath,
                );
              }
              for (const item of evaluation.contractGaps) {
                const targetText =
                  item.missingPatterns.length > 0
                    ? item.missingPatterns.join(', ')
                    : item.label;
                recordPolicyHitBestEffort(
                  {
                    hitId: `wave:${evaluation.waveId}:contract:${item.contractId}`,
                    timestamp: ts,
                    agent,
                    projectKey: cwd,
                    ruleId: item.contractId,
                    ruleKind: 'delivery_contract',
                    decision: 'warn',
                    toolName: 'workspace_policy',
                    ...(targetText.length > 0 ? { target: targetText } : {}),
                    ...(item.assetId === undefined ? {} : { assetId: item.assetId }),
                  },
                  traceDbPath,
                );
              }
              if (best !== undefined) {
                this.syncPolicyRedlinesForRecord(best, cwd, evaluation);
              }
            },
            now: () => this.now(),
            onLog: (message) => this.log(message),
          });

    const waveDiffFetcher =
      options.waveDiffFetcher === false
        ? undefined
        : (options.waveDiffFetcher ?? new GitWaveDiffFetcher());
    this.silentRiskTracker =
      waveDiffFetcher === undefined
        ? undefined
        : new SilentRiskTracker({
            fetcher: waveDiffFetcher,
            onUpdated: (cwdKey) => this.handleSilentRiskUpdated(cwdKey),
            now: () => this.now(),
            onLog: (message) => this.log(message),
          });

    const checkpointPort =
      options.waveCheckpoint === false
        ? undefined
        : (options.waveCheckpoint ??
          (this.gitTracker !== undefined ? new GitWaveCheckpointAdapter() : undefined));
    this.waveCheckpointAdapter = checkpointPort;
    this.worktreeManager =
      options.worktreeManager ??
      new GitWorktreeManager({
        ...(this.waveCheckpointAdapter === undefined
          ? {}
          : { checkpointAdapter: this.waveCheckpointAdapter }),
        now: () => this.now(),
      });
    this.checkpointTracker =
      checkpointPort === undefined
        ? undefined
        : new WaveCheckpointTracker({
            checkpointPort,
            onUpdated: (cwdKey) => this.handleCheckpointUpdated(cwdKey),
            now: () => this.now(),
            onLog: (message) => this.log(message),
          });

    this.trapTracker =
      options.trapMemory === undefined
        ? undefined
        : new TrapLookupTracker({
            memory: options.trapMemory,
            onLog: (message) => this.log(message),
          });

    this.footprintTracker = new SessionFootprintTracker({
      probe:
        options.footprintProbe ??
        createDefaultSessionFootprintProbe(
          options.homeDir === undefined ? undefined : { homeDir: options.homeDir },
        ),
      onUpdated: (sessionId) => this.handleFootprintUpdated(sessionId),
      now: () => this.now(),
      onLog: (message) => this.log(message),
    });

    if (options.hygieneSnoozeStore === null) {
      this.hygieneSnoozeStore = new HygieneSnoozeStore({
        memoryOnly: true,
        now: () => this.now(),
      });
    } else if (options.hygieneSnoozeStore !== undefined) {
      this.hygieneSnoozeStore = options.hygieneSnoozeStore;
    } else if (nonEmpty(options.hygieneSnoozeFilePath) !== undefined) {
      this.hygieneSnoozeStore = new HygieneSnoozeStore({
        filePath: nonEmpty(options.hygieneSnoozeFilePath)!,
        now: () => this.now(),
        onError: (error) => this.log(`hygieneSnoozeStore error: ${errorMessage(error)}`),
      });
    } else if (nonEmpty(options.homeDir) !== undefined) {
      this.hygieneSnoozeStore = new HygieneSnoozeStore({
        homeDir: nonEmpty(options.homeDir)!,
        now: () => this.now(),
        onError: (error) => this.log(`hygieneSnoozeStore error: ${errorMessage(error)}`),
      });
    } else if (nonEmpty(options.vigilRoot) !== undefined) {
      this.hygieneSnoozeStore = new HygieneSnoozeStore({
        filePath: join(nonEmpty(options.vigilRoot)!, 'hygiene-snooze.json'),
        now: () => this.now(),
        onError: (error) => this.log(`hygieneSnoozeStore error: ${errorMessage(error)}`),
      });
    } else {
      this.hygieneSnoozeStore = new HygieneSnoozeStore({
        now: () => this.now(),
        onError: (error) => this.log(`hygieneSnoozeStore error: ${errorMessage(error)}`),
      });
    }

    if (options.commandSloOverridesStore === null) {
      this.commandSloOverridesStore = new CommandSloOverridesStore({
        memoryOnly: true,
        now: () => this.now(),
      });
    } else if (options.commandSloOverridesStore !== undefined) {
      this.commandSloOverridesStore = options.commandSloOverridesStore;
    } else if (nonEmpty(options.commandSloOverridesFilePath) !== undefined) {
      this.commandSloOverridesStore = new CommandSloOverridesStore({
        filePath: nonEmpty(options.commandSloOverridesFilePath)!,
        now: () => this.now(),
        onError: (error) => this.log(`commandSloOverridesStore error: ${errorMessage(error)}`),
      });
    } else if (nonEmpty(options.homeDir) !== undefined) {
      this.commandSloOverridesStore = new CommandSloOverridesStore({
        homeDir: nonEmpty(options.homeDir)!,
        now: () => this.now(),
        onError: (error) => this.log(`commandSloOverridesStore error: ${errorMessage(error)}`),
      });
    } else if (nonEmpty(options.vigilRoot) !== undefined) {
      this.commandSloOverridesStore = new CommandSloOverridesStore({
        filePath: join(nonEmpty(options.vigilRoot)!, 'command-slo-overrides.json'),
        now: () => this.now(),
        onError: (error) => this.log(`commandSloOverridesStore error: ${errorMessage(error)}`),
      });
    } else {
      this.commandSloOverridesStore = new CommandSloOverridesStore({
        now: () => this.now(),
        onError: (error) => this.log(`commandSloOverridesStore error: ${errorMessage(error)}`),
      });
    }

    if (options.runtimeStateStore === null) {
      this.runtimeStateStore = undefined;
    } else if (options.runtimeStateStore !== undefined) {
      this.runtimeStateStore = options.runtimeStateStore;
    } else if (nonEmpty(options.runtimeStateFilePath) !== undefined) {
      this.runtimeStateStore = new RuntimeStateStore({
        filePath: options.runtimeStateFilePath,
        now: () => this.now(),
        onError: (error) => this.log(`runtimeStateStore error: ${errorMessage(error)}`),
      });
    } else {
      this.runtimeStateStore = undefined;
    }

    if (options.codexAppServerBridge === null || options.enableCodexAppServer === false) {
      this.codexBridge = undefined;
    } else if (typeof options.codexAppServerBridge === 'function') {
      this.codexBridge = options.codexAppServerBridge(this.createCodexBridgeCallbacks());
    } else if (options.codexAppServerBridge !== undefined) {
      this.codexBridge = options.codexAppServerBridge;
    } else if (options.enableCodexAppServer === true) {
      const codexRoot = nonEmpty(options.codexRoot);
      this.codexBridge = new CodexAppServerBridge({
        ...(codexRoot === undefined ? {} : { codexRoot }),
        ...this.createCodexBridgeCallbacks(),
      });
    } else {
      this.codexBridge = undefined;
    }

    this.contextPolicyStore =
      options.contextPolicyStore ??
      new FsContextPolicyStore({
        ...(options.homeDir === undefined ? {} : { homeDir: options.homeDir }),
        now: () => this.now(),
        onError: (error) => this.log(`contextPolicyStore error: ${errorMessage(error)}`),
      });
    this.autoCompactStateStore =
      options.autoCompactStateStore ??
      new FsAutoCompactStateStore({
        ...(options.homeDir === undefined ? {} : { homeDir: options.homeDir }),
        now: () => this.now(),
        onError: (error) => this.log(`autoCompactStateStore error: ${errorMessage(error)}`),
      });
    this.autoCompactAuditStore =
      options.autoCompactAuditStore ??
      new FsAutoCompactAuditStore({
        ...(options.homeDir === undefined ? {} : { homeDir: options.homeDir }),
        now: () => this.now(),
        onError: (error) => this.log(`autoCompactAuditStore error: ${errorMessage(error)}`),
      });
    this.shouldBackfillAutoCompactAudit =
      options.autoCompactAuditStore === undefined &&
      this.autoCompactAuditStore instanceof FsAutoCompactAuditStore &&
      !this.autoCompactAuditStore.memoryOnly;
    this.harnessWindowProbe =
      options.harnessWindowProbe ??
      new FsHarnessWindowProbe({
        ...(options.homeDir === undefined ? {} : { homeDir: options.homeDir }),
        ...(options.codexRoot === undefined ? {} : { codexRoot: options.codexRoot }),
        ...(options.claudeRoot === undefined ? {} : { claudeRoot: options.claudeRoot }),
        ...(options.piDir === undefined ? {} : { piDir: options.piDir }),
        ...(options.workBuddyRoot === undefined ? {} : { workBuddyRoot: options.workBuddyRoot }),
        ...(options.dshRoot === undefined ? {} : { dshRoot: options.dshRoot }),
        ...(options.copilotRoot === undefined ? {} : { copilotRoot: options.copilotRoot }),
        ...(options.antigravityRoot === undefined ? {} : { antigravityRoot: options.antigravityRoot }),
      });
    this.agentContextSync =
      options.agentContextSync ??
      new FsAgentContextSync({
        ...(options.homeDir === undefined ? {} : { homeDir: options.homeDir }),
        ...(options.vigilRoot === undefined ? {} : { vigilRoot: options.vigilRoot }),
        ...(options.codexRoot === undefined ? {} : { codexRoot: options.codexRoot }),
        ...(options.claudeRoot === undefined ? {} : { claudeRoot: options.claudeRoot }),
        ...(options.piDir === undefined ? {} : { piDir: options.piDir }),
        ...(this.harnessWindowProbe instanceof FsHarnessWindowProbe
          ? { probe: this.harnessWindowProbe }
          : {}),
        now: () => this.now(),
        onError: (error) => this.log(`agentContextSync error: ${errorMessage(error)}`),
      });

    const artifactServices = createManagedArtifactServices({
      ...(options.homeDir === undefined ? {} : { homeDir: options.homeDir }),
      ...(options.vigilRoot === undefined ? {} : { vigilRoot: options.vigilRoot }),
      ...(options.claudeRoot === undefined ? {} : { claudeRoot: options.claudeRoot }),
      ...(options.codexRoot === undefined ? {} : { codexRoot: options.codexRoot }),
      ...(options.workBuddyRoot === undefined ? {} : { workBuddyRoot: options.workBuddyRoot }),
      ...(options.dshRoot === undefined ? {} : { dshRoot: options.dshRoot }),
      ...(options.copilotRoot === undefined ? {} : { copilotRoot: options.copilotRoot }),
      ...(options.piDir === undefined ? {} : { piDir: options.piDir }),
      ...(options.agyHooksJsonPath === undefined ? {} : { agyHooksJsonPath: options.agyHooksJsonPath }),
      ...(options.piBeaconTargetPath === undefined ? {} : { piBeaconTargetPath: options.piBeaconTargetPath }),
      knownProjectDirs: () => this.collectKnownProjectDirs(),
      rollbackContextPolicyAgent: async (sourceId) => {
        const res = await this.agentContextSync.resetAgentToBackup(sourceId);
        const current = this.contextPolicyStore.getPolicy();
        if (current.agentOverrides?.[sourceId] !== undefined) {
          const nextOverrides = { ...current.agentOverrides };
          delete nextOverrides[sourceId];
          this.contextPolicyStore.savePolicy({
            ...current,
            agentOverrides: nextOverrides,
            updatedAt: this.now(),
          });
        }
        const snap = await this.refreshContextPolicySnapshot();
        this.options.ipc.broadcast({ type: 'context_policy_snapshot', snapshot: snap });
        return { ok: res.ok, message: res.message ?? '已还原原生上下文整理配置' };
      },
      onArtifactsUninstalled: (items, mode) => {
        archiveWorkbenchAssetsForUninstalledItems(options.assetWorkbench, items, mode);
        const { assetIds } = extractUninstalledArtifactTargets(items);
        if (options.projectRetrospective !== undefined && assetIds.length > 0) {
          for (const assetId of assetIds) {
            try {
              options.projectRetrospective.markAssetDisabledInReports(assetId);
            } catch (error) {
              this.log(
                `markAssetDisabledInReports after uninstall failed (${assetId}): ${errorMessage(error)}`,
              );
            }
          }
        }
        if (this.started && options.assetWorkbench !== undefined) {
          this.refreshAssetCandidates();
        }
      },
    });
    this.handbookStore = options.handbookStore ?? artifactServices.handbookStore;
    this.artifactRegistry = options.artifactRegistry ?? artifactServices.artifactRegistry;
    const explicitHomeDir = nonEmpty(options.homeDir);
    const effectiveHomeDir = explicitHomeDir ?? homedir();
    const explicitAgyHooksJsonPath = nonEmpty(options.agyHooksJsonPath);
    const explicitPiBeaconTargetPath = nonEmpty(options.piBeaconTargetPath);
    const explicitPiDir = nonEmpty(options.piDir);
    const localHooksPiExtensionsDir =
      explicitPiBeaconTargetPath !== undefined
        ? dirname(explicitPiBeaconTargetPath)
        : explicitPiDir !== undefined
          ? join(explicitPiDir, 'agent', 'extensions')
          : undefined;
    this.localHookRegistry =
      options.localHookRegistry ??
      new FsLocalHookRegistry({
        homeDir: effectiveHomeDir,
        ...(explicitAgyHooksJsonPath !== undefined
          ? { geminiConfigDir: dirname(explicitAgyHooksJsonPath) }
          : {}),
        ...(options.claudeRoot !== undefined ? { claudeRoot: options.claudeRoot } : {}),
        ...(options.codexRoot !== undefined ? { codexRoot: options.codexRoot } : {}),
        ...(options.workBuddyRoot !== undefined ? { workBuddyRoot: options.workBuddyRoot } : {}),
        ...(options.dshRoot !== undefined ? { dshRoot: options.dshRoot } : {}),
        ...(options.copilotRoot !== undefined ? { copilotRoot: options.copilotRoot } : {}),
        ...(localHooksPiExtensionsDir !== undefined
          ? { piExtensionsDir: localHooksPiExtensionsDir }
          : {}),
      });
    this.contextAblationAdapter =
      options.contextAblation ??
      createFsContextAblationAdapter({
        ...(options.homeDir === undefined ? {} : { homeDir: options.homeDir }),
        ...(options.vigilRoot === undefined ? {} : { vigilRoot: options.vigilRoot }),
        ...(options.now === undefined ? {} : { now: options.now }),
        getProjectDirs: () => this.collectActiveProjectDirs(),
      });
  }

  // --- lifecycle -----------------------------------------------------------

  async start(): Promise<void> {
    if (this.started) {
      return;
    }
    this.started = true;
    const hasIsolatedVigilTarget =
      nonEmpty(this.options.vigilRoot) !== undefined ||
      nonEmpty(this.options.homeDir) !== undefined ||
      nonEmpty(process.env['VIGIL_HOME']) !== undefined;
    if (
      hasIsolatedVigilTarget ||
      (process.env['VITEST'] !== 'true' && process.env['NODE_ENV'] !== 'test')
    ) {
      const vigilRoot = resolveVigilRoot({
        ...(this.options.homeDir === undefined ? {} : { homeDir: this.options.homeDir }),
        ...(this.options.vigilRoot === undefined ? {} : { vigilRoot: this.options.vigilRoot }),
      });
      ensurePrivateVigilDir(vigilRoot);
    }
    this.restoreRuntimeState();
    this.prewarmCodexDesktopThreads();
    this.refreshAssetWorkbenchSnapshotCache();
    if (
      this.options.costWorkshop !== undefined &&
      !this.options.costWorkshop.hasSnapshotChangeCallback &&
      this.costWorkshopUnsubscribe === undefined
    ) {
      this.costWorkshopUnsubscribe = this.options.costWorkshop.addSnapshotListener((snapshot) => {
        this.broadcastCostAuditSnapshot(snapshot);
      });
    }
    const retrospectiveIpc = createRetrospectiveIpcHandlers({
      getProjectRetrospective: () => this.options.projectRetrospective,
      ...(this.options.onBeforeDistillScan === undefined
        ? {}
        : { onBeforeDistillScan: this.options.onBeforeDistillScan }),
      broadcastLlmUsageAuditUpdate: () => this.broadcastLlmUsageAuditUpdate(),
      refreshAssetWorkbenchSnapshotIncremental: (mutation) =>
        this.refreshAssetWorkbenchSnapshotIncremental(mutation),
      broadcastAssetCandidatesUpdate: () => this.broadcastAssetCandidatesUpdate(),
      recomputeAllWorkspacePolicies: () => this.recomputeAllWorkspacePolicies(),
      refreshManagedArtifacts: () => this.refreshManagedArtifacts(),
      buildApprovalAuditSnapshot: () => this.buildApprovalAuditSnapshot(),
      broadcastIpc: (message) => this.options.ipc.broadcast(message),
      invalidateContextAblationCache: () => this.invalidateContextAblationCache(),
      scheduleContextAblationRefresh: () => this.scheduleContextAblationRefreshBroadcast(),
      now: () => this.now(),
      getAssetWorkbenchWithSync: () => this.getAssetWorkbenchWithSync(),
      log: (message) => this.log(message),
    });
    const policyIpc = createPolicyIpcHandlers({
      ...(this.options.homeDir === undefined ? {} : { homeDir: this.options.homeDir }),
      ...(this.options.vigilRoot === undefined ? {} : { vigilRoot: this.options.vigilRoot }),
      ...(this.options.guardConfigPath === undefined
        ? {}
        : { guardConfigPath: this.options.guardConfigPath }),
      resolveSmartFlowTraceDbPath: () => this.resolveSmartFlowTraceDbPath(),
      log: (message) => this.log(message),
      observePolicyForCwd: (targetCwd) => {
        const cwdKey = normalizeCwdKey(targetCwd);
        const best = cwdKey.length > 0 ? this.findBestRecordForCwd(cwdKey) : undefined;
        if (best !== undefined) {
          this.observePolicyForRecord(best, false, true);
        }
      },
      getAssetWorkbenchWithSync: () => this.getAssetWorkbenchWithSync(),
      getProjectRetrospective: () => this.options.projectRetrospective,
      refreshAssetWorkbenchSnapshotIncremental: (mutation) =>
        this.refreshAssetWorkbenchSnapshotIncremental(mutation),
      broadcastAssetCandidatesUpdate: () => this.broadcastAssetCandidatesUpdate(),
      broadcastProjectRetrospectiveSnapshot: () => this.broadcastProjectRetrospectiveSnapshot(),
      recomputeAllWorkspacePolicies: () => this.recomputeAllWorkspacePolicies(),
      refreshManagedArtifacts: () => this.refreshManagedArtifacts(),
      buildApprovalAuditSnapshot: () => this.buildApprovalAuditSnapshot(),
      getCostAuditSnapshot: () => this.options.costWorkshop?.getSnapshot(),
      refreshCostAudit: (days, sync) => {
        void this.options.costWorkshop?.refresh({ days, sync });
      },
      scheduleAsyncAssetCandidatesRefresh: () => this.scheduleAsyncAssetCandidatesRefresh(),
      scheduleDebouncedLiveSemanticJudge: () => this.scheduleDebouncedLiveSemanticJudge(),
      setRuntimeGuardrailHintsEnabled: (enabled) => this.setRuntimeGuardrailHintsEnabled(enabled),
      setHeadlessGitGuardEnabled: (enabled) => this.setHeadlessGitGuardEnabled(enabled),
      setEfficiencyGuardConfig: (patch) => this.setEfficiencyGuardConfig(patch),
      setDangerousCommandGuardEnabled: (enabled) => this.setDangerousCommandGuardEnabled(enabled),
      setGitPushAndReleaseGuardEnabled: (enabled) =>
        this.setGitPushAndReleaseGuardEnabled(enabled),
      setTrustedProjects: (projects) => this.setTrustedProjects(projects),
      setDangerousCommandExcludeProjects: (projects) =>
        this.setDangerousCommandExcludeProjects(projects),
      setGitPushAndReleaseExcludeProjects: (projects) =>
        this.setGitPushAndReleaseExcludeProjects(projects),
      setAgyIslandQuestionReplyEnabled: (enabled) =>
        this.setAgyIslandQuestionReplyEnabled(enabled),
      setSteeringAutonomyMode: (mode) => this.setSteeringAutonomyMode(mode),
      setImmuneRuleModes: (modes) => this.setImmuneRuleModes(modes),
      broadcastImmuneAuditSummary: () => this.broadcastImmuneAuditSummary(),
    });

    try {
      await this.refreshContextPolicySnapshot();
    } catch (error) {
      this.log(`initial contextPolicy probe failed: ${errorMessage(error)}`);
    }

    await this.options.ipc.start({
      getSnapshot: () => this.getSnapshots().map((snapshot) => this.compactSnapshotForWire(snapshot)),
      getWorkspaces: () => this.getWorkspaces(),
      getNotch: () => this.getNotchPillState(),
      getUsageSummary: () => this.getUsageSummary(),
      getPendingInteractions: () => this.getPendingInteractions(),
      getAssetCandidates: () => this.assetCandidatesCache,
      getAssetWorkbenchSnapshot: () => this.assetWorkbenchSnapshotCache,
      ...(this.options.getAgentSources === undefined
        ? {}
        : { getAgentSources: this.options.getAgentSources }),
      ...(this.options.getHarnessWorkshop === undefined
        ? {}
        : { getHarnessWorkshop: this.options.getHarnessWorkshop }),
      ...(this.options.costWorkshop === undefined
        ? {}
        : {
            getCostAuditSnapshot: () => this.options.costWorkshop?.getSnapshot(),
            onCostAuditRefresh: async (days, sync) => {
              await this.options.costWorkshop?.refresh({
                ...(days === undefined ? {} : { days }),
                ...(sync === undefined ? {} : { sync }),
              });
            },
            onClientSubscribed: () => {
              const current = this.options.costWorkshop?.getSnapshot();
              if (current?.status === 'idle') {
                void this.options.costWorkshop?.refresh({ days: 7, sync: false });
              }
            },
          }),
      getManagedArtifacts: () => this.latestManagedArtifacts,
      onBeacon: (event) => this.handleBeacon(event),
      onRequestDiagnose: (sessionId, episodeId, turnId) =>
        this.requestDiagnose(sessionId, episodeId, turnId),
      ...this.llmIpc.handlers,
      ...retrospectiveIpc,
      ...this.distillIpc,
      ...policyIpc,
      ...(this.options.onSourceControl === undefined
        ? {}
        : { onSourceControl: this.options.onSourceControl }),
      onClientFocusState: (state) => {
        const now = this.now();
        const hasUpdatedAt =
          typeof state.updatedAt === 'number' && Number.isFinite(state.updatedAt);
        let nextState: ClientFocusState = hasUpdatedAt
          ? state
          : {
              ...state,
              updatedAt: now,
            };
        if (!isAntigravityFocusState(nextState)) {
          this.lastNonEmptyMountedAgy = undefined;
        } else {
          const incomingIds = nextState.mountedAntigravitySessionIds ?? [];
          if (incomingIds.length > 0) {
            this.lastNonEmptyMountedAgy = { ids: [...incomingIds], at: now };
          } else if (
            this.lastNonEmptyMountedAgy !== undefined &&
            now - this.lastNonEmptyMountedAgy.at <= MOUNTED_AGY_EMPTY_DEBOUNCE_MS
          ) {
            nextState = {
              ...nextState,
              mountedAntigravitySessionIds: this.lastNonEmptyMountedAgy.ids,
            };
          }
        }
        const prev = this.clientFocusState;
        const mountedNext = (nextState.mountedAntigravitySessionIds ?? []).join(',');
        const mountedPrev = (prev?.mountedAntigravitySessionIds ?? []).join(',');
        const sigChanged =
          prev === undefined ||
          prev.frontmostBundleId !== nextState.frontmostBundleId ||
          prev.frontmostAppName !== nextState.frontmostAppName ||
          prev.deferralMode !== nextState.deferralMode ||
          prev.presenceState !== nextState.presenceState ||
          mountedPrev !== mountedNext;
        this.clientFocusState = nextState;
        if (sigChanged) {
          const presenceOrModeChanged =
            prev === undefined ||
            prev.deferralMode !== nextState.deferralMode ||
            prev.presenceState !== nextState.presenceState;
          if (presenceOrModeChanged || process.env['VIGIL_DEBUG_FOCUS'] === '1') {
            this.log(
              `前台焦点状态更新：frontmost=${nextState.frontmostBundleId ?? nextState.frontmostAppName ?? 'unknown'} mode=${nextState.deferralMode ?? 'default'} presence=${nextState.presenceState ?? 'unknown'} mountedAGY=[${mountedNext}]`,
            );
          }
          void this.interactions.recheckPendingForegroundDeferrals();
        }
      },
      onHostPresenceUpdate: (state) => {
        this.cacheKeepaliveCoordinator.updateHostPresence(state);
      },
      onCacheKeepaliveSessionToggle: ({ sessionId, paused }) => {
        this.cacheKeepaliveCoordinator.toggleSessionPaused(sessionId, paused);
      },
      onFocusFilterUpdate: (filter) => {
        this.updateFocusFilter(filter);
      },
      ...(this.options.onHarnessWorkshopRefresh === undefined
        ? {}
        : { onHarnessWorkshopRefresh: this.options.onHarnessWorkshopRefresh }),
      onWorkspaceDisplayConfig: (config) => this.updateWorkspaceDisplayConfig(config),
      onClearCompletedWorkspaces: () => {
        this.clearCompletedWorkspaces();
      },
      onManagedArtifactsRefresh: () => this.refreshManagedArtifacts().then(() => undefined),
      onManagedArtifactsUninstall: (req) => this.handleManagedArtifactsUninstall(req),
      onManagedArtifactsMigrate: () => this.handleManagedArtifactsMigrate(),
      onInteractionRequest: (request, context) =>
        this.handleInteractionRequest(request, context),
      onInteractionResponse: (response) => this.handleInteractionResponse(response),
      getApprovalAudit: () => this.buildApprovalAuditSnapshot(),
      onApprovalAuditRefresh: () => this.buildApprovalAuditSnapshot(),
      onRevokeAlwaysAllowRule: (payload) => {
        this.interactions.revokeAlwaysAllowRule(payload, { silent: true });
        return this.buildApprovalAuditSnapshot();
      },
      onRollbackWaveCheckpoint: async (req) => {
        if (this.checkpointTracker === undefined) {
          return {
            ok: false,
            summary: '波次快照服务未启用',
            error: 'NOT_ENABLED',
          };
        }
        const rollbackContext = this.extractWaveRollbackContext(req.cwd, req.waveId, req.reason);
        const result = await this.checkpointTracker.rollbackWave(req);
        if (result.ok) {
          this.refreshAfterCheckpointMutation(req.cwd);
          const cwdKey = normalizeCwdKey(req.cwd);
          const best = cwdKey.length > 0 ? this.findBestRecordForCwd(cwdKey) : undefined;
          const hasContext = rollbackContext !== undefined;
          const detailParts = hasContext ? [...rollbackContext.riskParts] : [];
          if (hasContext && result.restoredFiles.length > 0) {
            detailParts.push(`恢复文件: ${result.restoredFiles.slice(0, 5).join(', ')}`);
          }
          const detail =
            hasContext && detailParts.length > 0
              ? `${result.summary}（${detailParts.join('；')}）`
              : result.summary;
          recordLiveCorrectionBestEffort(
            {
              kind: 'wave_rollback',
              agent: best?.agentType ?? 'unknown',
              cwd: req.cwd,
              projectName: projectNameOf(req.cwd),
              title: hasContext ? rollbackContext.title : '波次变更回退',
              ...(hasContext ? { reason: rollbackContext.reason } : {}),
              detail,
              ...(best?.sessionId === undefined ? {} : { sessionId: best.sessionId }),
            },
            this.resolveSmartFlowTraceDbPath(),
          );
          this.scheduleAsyncAssetCandidatesRefresh();
        }
        return {
          ok: result.ok,
          summary: result.summary,
          restoredCount: result.restoredFiles.length,
          removedCount: result.removedNewFiles.length,
          ...(result.error === undefined ? {} : { error: result.error }),
        };
      },
      onUndoWaveRollback: async (req) => {
        if (this.checkpointTracker === undefined) {
          return {
            ok: false,
            summary: '波次快照服务未启用',
            error: 'NOT_ENABLED',
          };
        }
        const result = await this.checkpointTracker.undoWaveRollback(req);
        if (result.ok) {
          this.refreshAfterCheckpointMutation(req.cwd);
        }
        return {
          ok: result.ok,
          summary: result.summary,
          restoredCount: result.restoredFiles.length,
          removedCount: result.removedNewFiles.length,
          ...(result.error === undefined ? {} : { error: result.error }),
        };
      },
      onHeadlessSteerEnqueue: (req) => {
        let terminatedPid: number | undefined;
        if (req.mode === 'hard_brake' && req.terminateStalledProcess === true) {
          terminatedPid = this.terminateStalledChildProcessSafe(req.cwd, req.sessionId);
        }
        this.applyHeadlessSteeringDirective(req);
        if (terminatedPid !== undefined) {
          return {
            ok: true,
            summary: `已向卡死子进程（PID ${terminatedPid}）发送 SIGTERM 并下发急停指令`,
          };
        }
        return {
          ok: true,
          summary:
            req.mode === 'hard_brake'
              ? '已下发急停指令，将在下次工具调用拦截生效'
              : '已排队实时纠偏，将在下次工具调用注入模型',
        };
      },
      onHeadlessSteerClear: (req) => {
        const removed = this.clearPendingSteeringForSession(req.cwd, req.sessionId);
        this.broadcastSnapshot();
        return {
          ok: true,
          summary: removed ? '已撤销待发送纠偏指令' : '当前无待发送纠偏指令',
        };
      },
      onSessionForceSettle: (req) => this.forceSettleSession(req),
      onOrchestratorPostComment: (req) => this.handleOrchestratorPostComment(req),
      onImmuneTraceGet: (req) => this.immuneTraceCoordinator.getTrace(req.traceId),
      onImmuneTraceFeedback: (req) => {
        const res = this.immuneTraceCoordinator.submitFeedback(
          req.traceId,
          req.feedback,
          req.note,
        );
        if (res.ok) {
          if (req.feedback === 'false_positive') {
            const trace = this.immuneTraceCoordinator.getTrace(req.traceId);
            const targetSessionId =
              trace?.category === 'hygiene' ? nonEmpty(trace.sessionId) : undefined;
            if (targetSessionId !== undefined) {
              this.persistHygieneSuppressionForSession(targetSessionId, {
                mode: 'false_positive',
              });
              this.broadcastSnapshot();
            }
          }
          this.broadcastImmuneAuditSummary();
          this.broadcastHygieneSessionAuditResult();
        }
        return res;
      },
      onChecklistWaive: (req) => this.handleChecklistWaive(req),
      onBtwAsk: (req, responder) => {
        this.btwCoordinator.ask(req, responder);
      },
      onBtwAskCancel: (req) => {
        this.btwCoordinator.cancel(req);
      },
      onImmuneAuditSummary: (req) => this.immuneTraceCoordinator.getAuditSummary(req.sinceDays),
      onContextAblationScan: ({ windowDays }) =>
        this.contextAblationAdapter.scan({
          ...(windowDays !== undefined ? { windowDays } : {}),
        }),
      onContextAblationArchive: async ({ assetId }) => {
        const res = await this.contextAblationAdapter.archiveAsset(assetId);
        if (res.ok) {
          this.handleContextAblationMutated('archive');
        }
        return res;
      },
      onContextAblationRestore: async ({ assetId }) => {
        const res = await this.contextAblationAdapter.restoreAsset(assetId);
        if (res.ok) {
          this.handleContextAblationMutated('restore');
        }
        return res;
      },
      onHygieneSessionAudit: ({ sinceDays }) =>
        this.immuneTraceCoordinator.getHygieneSessionAudit(sinceDays),
      onHygieneSnooze: (req) => this.handleHygieneSnooze(req),
      onFlightTimelineList: async (req) => {
        if (this.checkpointTracker === undefined) {
          return assembleFlightTimeline({
            cwd: req.cwd,
            ...(req.waveId !== undefined ? { waveId: req.waveId } : {}),
            ...(req.sessionId !== undefined ? { sessionId: req.sessionId } : {}),
            records: [],
            ...(req.limit !== undefined ? { limit: req.limit } : {}),
            nowMs: this.now(),
          });
        }
        return await this.checkpointTracker.listFlightTimeline(req);
      },
      onFlightAnchorDiff: async (req) => {
        if (this.checkpointTracker === undefined) {
          return {
            ok: false,
            checkpointId: req.checkpointId,
            compareTarget:
              req.compareToCheckpointId !== undefined ? 'previous_anchor' : 'working_tree',
            totalChangedFiles: 0,
            files: [],
            truncated: false,
            summary: '飞行黑匣子服务未启用',
            error: 'NOT_ENABLED',
          };
        }
        return await this.checkpointTracker.diffFlightAnchor(req);
      },
      onFlightRollbackAnchor: async (req) => {
        if (this.checkpointTracker === undefined) {
          return {
            result: {
              ok: false,
              status: 'error',
              checkpointId: req.checkpointId,
              restoredFiles: [],
              removedNewFiles: [],
              summary: '飞行黑匣子服务未启用',
              error: 'NOT_ENABLED',
            },
          };
        }
        const excludeSessionIds = await this.checkpointTracker.resolveAnchorSessionIds(
          req.cwd,
          req.checkpointId,
          req.waveId,
        );
        const protectedPeerPaths = this.collectActivePeerMutatedPaths({
          cwd: req.cwd,
          excludeSessionIds,
        });
        const outcome = await this.checkpointTracker.rollbackToFlightAnchor({
          ...req,
          ...(protectedPeerPaths.length > 0 ? { protectedPeerPaths } : {}),
        });
        if (outcome.result.ok) {
          this.refreshAfterCheckpointMutation(req.cwd);
        }
        return outcome;
      },
      onNotifyConfigGet: () => this.notifyCoordinator.getMaskedConfigSnapshot(),
      onNotifyConfigUpdate: (config) => this.notifyCoordinator.updateConfig(config),
      onNotifyTest: (channelId) => this.notifyCoordinator.sendTestNotification(channelId),
      onWorktreeCreate: async (input) => {
        const result = await this.worktreeManager.createIsolatedWorktree(input);
        if (result.ok) {
          const refreshDirs = new Set<string>([input.repoRoot]);
          if (result.mainRepoRoot !== undefined) refreshDirs.add(result.mainRepoRoot);
          if (result.worktreePath !== undefined) refreshDirs.add(result.worktreePath);
          for (const dir of refreshDirs) {
            this.gitTracker?.observeWorkspace(dir, { isBusy: false, forceRefresh: true });
          }
          this.broadcastSnapshot();
        }
        return result;
      },
      onWorktreeInspect: (input) => this.worktreeManager.inspectWorktreeDiff(input),
      onWorktreeMergeBack: async (input) => {
        const result = await this.worktreeManager.mergeWorktreeBack(input);
        if (result.ok) {
          const targetRoot = result.mainRepoRoot ?? input.mainRepoRoot;
          if (targetRoot !== input.mainRepoRoot) {
            this.gitTracker?.observeWorkspace(input.mainRepoRoot, {
              isBusy: false,
              forceRefresh: true,
            });
          }
          this.refreshAfterCheckpointMutation(targetRoot);
        }
        return result;
      },
      onWorktreeRemove: async (input) => {
        const result = await this.worktreeManager.removeWorktree(input);
        if (result.ok) {
          const targetRoot = result.mainRepoRoot ?? input.mainRepoRoot;
          this.gitTracker?.observeWorkspace(targetRoot, { isBusy: false, forceRefresh: true });
          if (targetRoot !== input.mainRepoRoot) {
            this.gitTracker?.observeWorkspace(input.mainRepoRoot, {
              isBusy: false,
              forceRefresh: true,
            });
          }
          this.broadcastSnapshot();
        }
        return result;
      },
      getContextPolicySnapshot: () => this.latestContextPolicySnapshot,
      onContextPolicyGet: () => this.handleContextPolicyGet(),
      onContextPolicyUpdate: (req) => this.handleContextPolicyUpdate(req),
      onContextPolicyResetAgent: (req) => this.handleContextPolicyResetAgent(req),
      onContextPolicyAdoptExternal: (req) => this.handleContextPolicyAdoptExternal(req),
      getAutoCompactAuditSnapshot: (req) => this.autoCompactAuditStore.getSnapshot(req),
      onAutoCompactAuditGet: (req) => this.autoCompactAuditStore.getSnapshot(req),
      onAutoCompactAuditClear: () => {
        this.autoCompactAuditStore.clear();
        return this.autoCompactAuditStore.getSnapshot();
      },
      getCacheKeepaliveAuditSnapshot: (req) => this.cacheKeepaliveCoordinator.getAuditSnapshot(req),
      onCacheKeepaliveAuditGet: (req) => this.cacheKeepaliveCoordinator.getAuditSnapshot(req),
      onCacheKeepaliveAuditClear: () => this.cacheKeepaliveCoordinator.clearAudit(),
      onCacheKeepaliveSidecarInstall: (req) =>
        this.cacheKeepaliveCoordinator.installAgySidecar(req),
      getOtlpReceiverStatus: () =>
        this.enrichOtlpReceiverStatus(this.options.otlpReceiver?.getStatus()),
      onOtlpReceiverGet: () => {
        const status = this.enrichOtlpReceiverStatus(this.options.otlpReceiver?.getStatus());
        if (status === undefined) {
          throw new Error('OTLP receiver unavailable');
        }
        return status;
      },
      onOtlpReceiverConfig: async (patch) => {
        if (this.options.otlpReceiver === undefined) {
          throw new Error('OTLP receiver unavailable');
        }
        const next = await this.options.otlpReceiver.reconfigure(patch);
        if (patch.port !== undefined && this.options.otlpToolIntegrations !== undefined) {
          try {
            await this.options.otlpToolIntegrations.syncInstalledEndpoints(next.endpoint);
          } catch (error) {
            this.log(
              `otlpToolIntegrations syncInstalledEndpoints failed: ${errorMessage(error)}`,
            );
          }
        }
        const enriched = this.enrichOtlpReceiverStatus(next);
        this.broadcastOtlpReceiverStatus(enriched);
        return enriched;
      },
      onOtlpToolControl: async (req: OtlpToolControlRequest) => {
        if (this.options.otlpReceiver === undefined) {
          throw new Error('OTLP receiver unavailable');
        }
        if (this.options.otlpToolIntegrations === undefined) {
          throw new Error('OTLP tool integrations unavailable');
        }
        const base = this.options.otlpReceiver.getStatus();
        const integrations =
          req.action === 'install'
            ? await this.options.otlpToolIntegrations.install(req.toolId, base.endpoint)
            : await this.options.otlpToolIntegrations.uninstall(req.toolId, base.endpoint);
        const enriched: OtlpReceiverStatus = {
          ...base,
          integrations,
        };
        this.broadcastOtlpReceiverStatus(enriched);
        return enriched;
      },
      getLocalHooksSnapshot: () => this.cachedLocalHooksSnapshot,
      onLocalHooksRefresh: async () => {
        const snapshot = await this.localHookRegistry.inspectSnapshot();
        this.cachedLocalHooksSnapshot = snapshot;
        return snapshot;
      },
      onLocalHooksMutate: async (req) => {
        const result = await this.localHookRegistry.mutateHook(req);
        this.cachedLocalHooksSnapshot = result.snapshot;
        if (result.ok) {
          this.broadcastAgentSourcesUpdate();
          void this.refreshManagedArtifacts().catch((error: unknown) => {
            this.log(
              `refreshManagedArtifacts after localHooksMutate failed: ${errorMessage(error)}`,
            );
          });
        }
        return result;
      },
      onCommandSloSuppress: (req) => this.handleCommandSloSuppress(req),
      onCommandSloConfigGet: () => this.commandSloOverridesStore.getSnapshot(this.now()),
      onCommandSloSetSensitivity: (sensitivity) =>
        this.handleCommandSloSetSensitivity(sensitivity),
      onCommandSloRemoveOverride: (req) => this.handleCommandSloRemoveOverride(req),
    });
    await this.options.ingestion.start((batch) => this.handleBatch(batch));
    if (this.options.otlpReceiver !== undefined) {
      try {
        await this.options.otlpReceiver.start((batch) => this.handleBatch(batch));
      } catch (error) {
        this.log(`otlpReceiver start failed: ${errorMessage(error)}`);
      }
    }
    if (this.codexBridge !== undefined && (this.options.isSourceMonitoringEnabled?.('codex') ?? true)) {
      try {
        await this.codexBridge.start();
      } catch (error) {
        this.log(`codexAppServerBridge start failed: ${errorMessage(error)}`);
      }
    }
    this.stallTimer = setInterval(() => this.checkStalled(), STALL_CHECK_INTERVAL_MS);
    if (typeof this.stallTimer.unref === 'function') {
      this.stallTimer.unref();
    }
    this.cacheKeepaliveCoordinator.start();
    if (this.hasHookVerifier()) {
      const verifyMs =
        this.options.verifyHooksIntervalMs !== undefined &&
        Number.isFinite(this.options.verifyHooksIntervalMs) &&
        this.options.verifyHooksIntervalMs > 0
          ? Math.floor(this.options.verifyHooksIntervalMs)
          : HOOK_VERIFY_INTERVAL_MS;
      this.hookVerifyTimer = setInterval(() => {
        void this.runHookVerifyAndRepair();
      }, verifyMs);
      if (typeof this.hookVerifyTimer.unref === 'function') {
        this.hookVerifyTimer.unref();
      }
    }
    void this.refreshManagedArtifacts().catch((error: unknown) => {
      this.log(`initial managedArtifacts scan failed: ${errorMessage(error)}`);
    });
    if (this.shouldBackfillAutoCompactAudit) {
      void this.runAutoCompactAuditBackfill();
    }
    this.scheduleV2MigrationScanIfNeeded();
    this.scheduleIdleMemoryTrim(15_000);
  }

  getManagedArtifacts(): ManagedArtifactsSnapshot | undefined {
    return this.latestManagedArtifacts;
  }

  async recordExternalArtifact(entry: {
    readonly id: string;
    readonly category: ManagedArtifactCategory;
    readonly targetPath: string;
    readonly origin: string;
    readonly projectName?: string;
    readonly projectCwd?: string;
    readonly preExisted?: boolean;
    readonly preExistingState?: Readonly<Record<string, unknown>>;
  }): Promise<void> {
    await this.artifactRegistry.recordExternalArtifact(entry);
  }

  async refreshManagedArtifacts(options?: {
    readonly lastActionMessage?: string;
    readonly lastActionOk?: boolean;
    readonly syncRelated?: boolean;
  }): Promise<ManagedArtifactsSnapshot> {
    const snapshot = await this.artifactRegistry.inspectSnapshot();
    this.latestManagedArtifacts = snapshot;
    if (this.started) {
      this.options.ipc.broadcast({
        type: 'managed_artifacts_update',
        snapshot,
        ...(options?.lastActionMessage === undefined
          ? {}
          : { lastActionMessage: options.lastActionMessage }),
        ...(options?.lastActionOk === undefined ? {} : { lastActionOk: options.lastActionOk }),
        ts: this.now(),
      });
      if (options?.syncRelated) {
        if (this.options.getAgentSources !== undefined) {
          this.options.ipc.broadcast({
            type: 'agent_sources_update',
            agentSources: this.options.getAgentSources(),
            ts: this.now(),
          });
        }
        try {
          this.options.onSyncHarnessWorkshopFromDisk?.();
        } catch (error) {
          this.log(`onSyncHarnessWorkshopFromDisk failed: ${errorMessage(error)}`);
        }
        const workshop = this.options.getHarnessWorkshop?.();
        if (workshop !== undefined) {
          this.broadcastHarnessWorkshop(workshop);
        }
      }
    }
    return snapshot;
  }

  async handleManagedArtifactsUninstall(req: {
    readonly artifactId?: string;
    readonly category?: ManagedArtifactCategory;
    readonly mode?: ArtifactUninstallMode;
  }): Promise<ArtifactUninstallResult> {
    let result: ArtifactUninstallResult;
    if (req.artifactId !== undefined) {
      result = await this.artifactRegistry.uninstallById(req.artifactId);
    } else if (req.category !== undefined) {
      result = await this.artifactRegistry.uninstallByCategory(req.category);
    } else {
      result = await this.artifactRegistry.uninstallAll(req.mode ?? 'external_only');
    }
    await this.refreshManagedArtifacts({
      lastActionMessage: result.message,
      lastActionOk: result.ok,
      syncRelated: true,
    });
    if (
      req.artifactId?.startsWith('context-policy:') === true ||
      req.category === 'context_policy' ||
      (req.artifactId === undefined && req.category === undefined)
    ) {
      try {
        const snap = await this.refreshContextPolicySnapshot();
        this.options.ipc.broadcast({ type: 'context_policy_snapshot', snapshot: snap });
      } catch (error) {
        this.log(`contextPolicy refresh after artifact uninstall failed: ${errorMessage(error)}`);
      }
    }
    if (this.started && result.ok) {
      try {
        this.options.ipc.broadcast({
          type: 'approval_audit_update',
          audit: this.buildApprovalAuditSnapshot(),
          ...(result.message ? { lastRuleNotice: result.message } : {}),
          ts: this.now(),
        });
      } catch (error) {
        this.log(`approval_audit_update after artifact uninstall failed: ${errorMessage(error)}`);
      }
      this.invalidateContextAblationCache();
      this.scheduleContextAblationRefreshBroadcast();
      try {
        this.broadcastProjectRetrospectiveSnapshot();
      } catch (error) {
        this.log(`retrospective refresh after artifact uninstall failed: ${errorMessage(error)}`);
      }
    }
    return result;
  }

  async handleManagedArtifactsMigrate(): Promise<LegacyMigrationResult> {
    const result = await this.artifactRegistry.migrateLegacyArtifacts();
    await this.refreshManagedArtifacts({
      lastActionMessage: result.message,
      lastActionOk: result.ok,
      syncRelated: true,
    });
    return result;
  }

  private recordSeenProjectDir(dir: string): void {
    if (this.seenProjectDirs.has(dir)) {
      this.seenProjectDirs.delete(dir);
    } else if (this.seenProjectDirs.size >= LiveDaemon.MAX_SEEN_PROJECT_DIRS) {
      const oldest = this.seenProjectDirs.values().next().value;
      if (oldest !== undefined) {
        this.seenProjectDirs.delete(oldest);
      }
    }
    this.seenProjectDirs.add(dir);
  }

  private collectKnownProjectDirs(): readonly string[] {
    const dirs = new Set<string>();
    for (const record of this.records.values()) {
      const cwd = nonEmpty(record.cwd);
      if (cwd !== undefined && isAbsolute(cwd)) {
        dirs.add(cwd);
        this.recordSeenProjectDir(cwd);
      }
    }
    for (const entry of this.restoredRuntimeSessions.values()) {
      const cwd = nonEmpty(entry.cwd);
      if (cwd !== undefined && isAbsolute(cwd)) {
        dirs.add(cwd);
        this.recordSeenProjectDir(cwd);
      }
    }
    return [...dirs];
  }

  private collectHistoricalProjectDirsFromTraceDb(): readonly string[] {
    if (
      this.options.homeDir === undefined &&
      (process.env['VITEST'] === 'true' || process.env['NODE_ENV'] === 'test')
    ) {
      return [];
    }
    const baseHome = nonEmpty(this.options.homeDir) ?? homedir();
    const dbPath = join(baseHome, '.smartflow', 'trace.db');
    if (!existsSync(dbPath)) {
      return [];
    }
    let db: DatabaseSync | undefined;
    try {
      db = new DatabaseSync(dbPath, { readOnly: true });
      try {
        db.exec('PRAGMA busy_timeout = 3000; PRAGMA cache_size = -2000;');
      } catch {
        /* ignore PRAGMA errors on read-only handle */
      }
      const tableRow = db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'sessions' LIMIT 1")
        .get() as { readonly name?: unknown } | undefined;
      if (tableRow?.name !== 'sessions') {
        return [];
      }
      const rows = db
        .prepare(
          `SELECT DISTINCT cwd, project_key FROM sessions
           WHERE (cwd IS NOT NULL AND TRIM(cwd) != '')
              OR (project_key IS NOT NULL AND TRIM(project_key) != '')`,
        )
        .all() as Array<{ readonly cwd?: unknown; readonly project_key?: unknown }>;
      const out: string[] = [];
      for (const row of rows) {
        if (typeof row.cwd === 'string') {
          const cwd = nonEmpty(row.cwd);
          if (cwd !== undefined && isAbsolute(cwd)) {
            out.push(cwd);
          }
        }
        if (typeof row.project_key === 'string') {
          const pk = nonEmpty(row.project_key);
          if (pk !== undefined && isAbsolute(pk)) {
            out.push(pk);
          }
        }
      }
      return out;
    } catch {
      return [];
    } finally {
      try {
        db?.close();
      } catch {
        /* ignore close errors */
      }
    }
  }

  private collectActiveProjectDirs(): readonly string[] {
    const dirs = new Set<string>();
    const addIfAbs = (raw: string | undefined): void => {
      const value = nonEmpty(raw);
      if (value !== undefined && isAbsolute(value)) {
        dirs.add(value);
        this.recordSeenProjectDir(value);
      }
    };
    for (const dir of this.seenProjectDirs) {
      dirs.add(dir);
    }
    for (const dir of this.collectKnownProjectDirs()) {
      addIfAbs(dir);
    }
    for (const thread of this.codexDesktopThreadsByKey.values()) {
      addIfAbs(thread.cwd);
    }
    try {
      const retrospective = this.options.projectRetrospective?.getSnapshot();
      if (retrospective !== undefined) {
        for (const proj of retrospective.projects) {
          addIfAbs(proj.projectCwd);
        }
        for (const report of Object.values(retrospective.reportsByProjectKey)) {
          addIfAbs(report.projectCwd);
        }
      }
    } catch (error) {
      this.log(`collectActiveProjectDirs retrospective read failed: ${errorMessage(error)}`);
    }
    for (const dir of this.collectHistoricalProjectDirsFromTraceDb()) {
      addIfAbs(dir);
    }
    if (dirs.size === 0 && nonEmpty(this.options.homeDir) === undefined) {
      const cwd = nonEmpty(process.cwd());
      if (cwd !== undefined && cwd !== '/') {
        dirs.add(cwd);
      }
    }
    return [...dirs];
  }

  private invalidateContextAblationCache(): void {
    (this.contextAblationAdapter as { invalidateCache?: () => void }).invalidateCache?.();
  }

  private scheduleContextAblationRefreshBroadcast(delayMs = 80): void {
    if (!this.started) {
      return;
    }
    if (this.contextAblationRefreshTimer !== undefined) {
      clearTimeout(this.contextAblationRefreshTimer);
    }
    this.contextAblationRefreshTimer = setTimeout(() => {
      this.contextAblationRefreshTimer = undefined;
      if (!this.started) {
        return;
      }
      this.invalidateContextAblationCache();
      void this.contextAblationAdapter
        .scan()
        .then((snapshot) => {
          if (!this.started) {
            return;
          }
          this.options.ipc.broadcast({
            type: 'context_ablation_snapshot',
            ok: true,
            snapshot,
            ts: this.now(),
          });
        })
        .catch((error: unknown) => {
          this.log(`async context_ablation_snapshot refresh failed: ${errorMessage(error)}`);
        });
    }, delayMs);
    this.contextAblationRefreshTimer.unref?.();
  }

  private handleContextAblationMutated(action: 'archive' | 'restore'): void {
    try {
      this.refreshAssetCandidates();
    } catch (error) {
      this.log(
        `refreshAssetCandidates after context_ablation_${action} failed: ${errorMessage(error)}`,
      );
    }
    try {
      this.recomputeAllWorkspacePolicies();
    } catch (error) {
      this.log(
        `recomputeAllWorkspacePolicies after context_ablation_${action} failed: ${errorMessage(error)}`,
      );
    }
    void this.refreshManagedArtifacts().catch((error: unknown) => {
      this.log(
        `refreshManagedArtifacts after context_ablation_${action} failed: ${errorMessage(error)}`,
      );
    });
  }

  private broadcastAgentSourcesUpdate(): void {
    if (this.options.getAgentSources === undefined) {
      return;
    }
    try {
      this.options.ipc.broadcast({
        type: 'agent_sources_update',
        agentSources: this.options.getAgentSources(),
        ts: this.now(),
      });
    } catch (error) {
      this.log(`broadcastAgentSourcesUpdate failed: ${errorMessage(error)}`);
    }
  }

  private broadcastHygieneSessionAuditResult(sinceDays = 14): void {
    try {
      const snapshot = this.immuneTraceCoordinator.getHygieneSessionAudit(sinceDays);
      this.options.ipc.broadcast({
        type: 'hygiene_session_audit_result',
        ok: true,
        snapshot,
        ts: this.now(),
      });
    } catch (error) {
      this.log(`broadcastHygieneSessionAuditResult failed: ${errorMessage(error)}`);
    }
  }

  broadcastHarnessWorkshop(workshop: HarnessWorkshopSnapshot): void {
    this.options.ipc.broadcast({
      type: 'harness_workshop_update',
      workshop,
      ts: this.now(),
    });
  }

  broadcastCostAuditSnapshot(snapshot: CostAuditSnapshot): void {
    this.options.ipc.broadcast({
      type: 'cost_audit_snapshot',
      snapshot,
    });
  }

  private enrichOtlpReceiverStatus(status: OtlpReceiverStatus): OtlpReceiverStatus;
  private enrichOtlpReceiverStatus(status: undefined): undefined;
  private enrichOtlpReceiverStatus(
    status: OtlpReceiverStatus | undefined,
  ): OtlpReceiverStatus | undefined;
  private enrichOtlpReceiverStatus(
    status: OtlpReceiverStatus | undefined,
  ): OtlpReceiverStatus | undefined {
    if (status === undefined) {
      return undefined;
    }
    if (this.options.otlpToolIntegrations === undefined) {
      return status;
    }
    try {
      return {
        ...status,
        integrations: this.options.otlpToolIntegrations.inspectAll(status.endpoint),
      };
    } catch (error) {
      this.log(`otlpToolIntegrations inspectAll failed: ${errorMessage(error)}`);
      return status;
    }
  }

  broadcastOtlpReceiverStatus(status?: OtlpReceiverStatus): void {
    const resolved = this.enrichOtlpReceiverStatus(
      status ?? this.options.otlpReceiver?.getStatus(),
    );
    if (resolved === undefined) {
      return;
    }
    this.options.ipc.broadcast({
      type: 'otlp_receiver_status',
      status: resolved,
      ts: this.now(),
    });
  }

  broadcastProjectRetrospectiveSnapshot(
    snapshot?: ProjectRetrospectiveSnapshot,
    meta?: SnapshotChangeMeta,
  ): void {
    broadcastRetrospectiveSnapshotHelper({
      ipc: this.options.ipc,
      now: () => this.now(),
      projectRetrospective: this.options.projectRetrospective,
      ...(snapshot === undefined ? {} : { snapshot }),
      ...(meta === undefined ? {} : { meta }),
    });
  }

  updateLlmAdapters(next: {
    readonly diagnoser: SemanticDiagnoserPort;
    readonly assetReviewer?: AssetReviewerPort;
    readonly semanticJudge?: SemanticJudgePort;
    readonly projectRetrospectiveSynthesizer?: ProjectRetrospectiveSynthesizerPort;
  }): void {
    this.activeDiagnoser = next.diagnoser;
    this.activeAssetReviewer = next.assetReviewer;
    this.activeSemanticJudge = next.semanticJudge;
    this.options.projectRetrospective?.setSynthesizer(next.projectRetrospectiveSynthesizer);
    this.refreshAssetWorkbenchSnapshotCache();
    this.log(
      `LLM 适配器已热重载：diagnoser=${next.diagnoser.name}, assetReviewer=${next.assetReviewer?.modelId ?? 'none'}, semanticJudge=${next.semanticJudge?.modelId ?? 'none'}, retrospective=${next.projectRetrospectiveSynthesizer?.modelId ?? 'none'}`,
    );
  }

  broadcastLlmConfigSnapshot(snapshot: LlmConfigSnapshot): void {
    this.llmIpc.broadcastLlmConfigSnapshot(snapshot);
  }

  private broadcastLlmUsageAuditUpdate(): void {
    this.llmIpc.broadcastLlmUsageAuditUpdate();
  }

  private collectActiveSessionRefsForDeferral(): readonly ActiveSessionRef[] {
    const refs: ActiveSessionRef[] = [];
    for (const record of this.records.values()) {
      if (!record.isActive) continue;
      refs.push({
        sessionId: record.sessionId,
        agentType: record.agentType,
        ...(record.parentSessionId === undefined ? {} : { parentSessionId: record.parentSessionId }),
        ...(record.terminal === undefined ? {} : { terminal: record.terminal }),
        isActive: record.isActive,
      });
    }
    return refs;
  }

  async stop(): Promise<void> {
    // 挂起的交互请求必须先收口：hook 的阻塞 Promise 绝不能跟着 Daemon 一起悬置。
    this.interactions.clearAll('daemon_stopped');
    this.cacheKeepaliveCoordinator.stop();
    this.btwCoordinator.dispose();
    this.notifyCoordinator.dispose();
    this.gitTracker?.stop();
    this.policyTracker?.stop();
    this.silentRiskTracker?.stop();
    this.checkpointTracker?.stop();
    this.trapTracker?.close();
    this.footprintTracker.stop();
    this.costWorkshopUnsubscribe?.();
    this.costWorkshopUnsubscribe = undefined;
    if (this.stallTimer !== undefined) {
      clearInterval(this.stallTimer);
      this.stallTimer = undefined;
    }
    if (this.hookVerifyTimer !== undefined) {
      clearInterval(this.hookVerifyTimer);
      this.hookVerifyTimer = undefined;
    }
    if (this.v2MigrationTimer !== undefined) {
      clearTimeout(this.v2MigrationTimer);
      this.v2MigrationTimer = undefined;
    }
    if (this.liveSemanticJudgeTimer !== undefined) {
      clearTimeout(this.liveSemanticJudgeTimer);
      this.liveSemanticJudgeTimer = undefined;
    }
    if (this.contextAblationRefreshTimer !== undefined) {
      clearTimeout(this.contextAblationRefreshTimer);
      this.contextAblationRefreshTimer = undefined;
    }
    if (this.broadcastDebounceTimer !== undefined) {
      clearTimeout(this.broadcastDebounceTimer);
      this.broadcastDebounceTimer = undefined;
    }
    if (this.pendingWorkspacesFlushTimer !== undefined) {
      clearTimeout(this.pendingWorkspacesFlushTimer);
      this.pendingWorkspacesFlushTimer = undefined;
    }
    this.pendingWorkspacesRecord = undefined;
    if (this.idleMemoryTrimTimer !== undefined) {
      clearTimeout(this.idleMemoryTrimTimer);
      this.idleMemoryTrimTimer = undefined;
    }
    this.pendingBroadcastRecords.clear();
    this.lastBroadcastLiveStateByKey.clear();
    this.lastBroadcastAlertSignatureByKey.clear();
    this.lastBroadcastWorkspacesJson = undefined;
    this.lastBroadcastWorkspacesAt = 0;
    this.lastBroadcastSnapshotBodyJson = undefined;
    this.unresolvedParentPathByRecordKey.clear();
    this.assetWorkbenchSnapshotCache = undefined;
    this.assetWorkbenchSnapshotCachedAt = 0;
    this.lastBroadcastObservabilityRef = undefined;
    this.lastBroadcastAgentSourcesJson = undefined;
    this.lastBroadcastHarnessWorkshopRef = undefined;
    this.lastBroadcastHarnessWorkshopJson = undefined;
    this.lastBroadcastManagedArtifactsRef = undefined;
    this.lastBroadcastLlmConfigJson = undefined;
    this.lastBroadcastProjectRetrospectiveRef = undefined;
    this.lastBroadcastProjectRetrospectiveJson = undefined;
    this.lastBroadcastContextPolicyRef = undefined;
    this.lastBroadcastAutoCompactAuditJson = undefined;
    this.lastBroadcastApprovalAuditJson = undefined;
    this.lastBroadcastCommandSloConfigJson = undefined;
    this.assetCandidatesCache = [];
    this.clientFocusState = undefined;
    this.lastNonEmptyMountedAgy = undefined;
    for (const timer of this.bypassProbeTimers.values()) {
      clearTimeout(timer);
    }
    this.bypassProbeTimers.clear();
    for (const timer of this.commandVerifyTimers.values()) {
      clearTimeout(timer);
    }
    this.commandVerifyTimers.clear();
    this.commandLivenessByKey.clear();
    if (this.runtimeStateStore !== undefined) {
      this.runtimeStateStore.flushSave(this.buildRuntimeStateSnapshot());
      this.runtimeStateStore.dispose();
    }
    if (!this.started) {
      if (this.codexBridge !== undefined) {
        try {
          await this.codexBridge.stop();
        } catch (error) {
          this.log(`codexAppServerBridge stop failed: ${errorMessage(error)}`);
        }
      }
      if (this.options.otlpReceiver !== undefined) {
        try {
          await this.options.otlpReceiver.stop();
        } catch (error) {
          this.log(`otlpReceiver stop failed: ${errorMessage(error)}`);
        }
      }
      return;
    }
    this.started = false;
    try {
      await this.options.ingestion.stop();
    } finally {
      if (this.codexBridge !== undefined) {
        try {
          await this.codexBridge.stop();
        } catch (error) {
          this.log(`codexAppServerBridge stop failed: ${errorMessage(error)}`);
        }
      }
      if (this.options.otlpReceiver !== undefined) {
        try {
          await this.options.otlpReceiver.stop();
        } catch (error) {
          this.log(`otlpReceiver stop failed: ${errorMessage(error)}`);
        }
      }
      await this.options.ipc.stop();
    }
  }

  updateCommandBaselines(baselines: ReadonlyMap<string, CommandBaselineStats>): void {
    this.commandBaselines = baselines;
  }

  refreshAssetCandidates(): void {
    this.refreshAssetWorkbenchSnapshotCache();
    this.broadcastAssetCandidatesUpdate();
    this.scheduleIdleMemoryTrim();
  }

  private scheduleIdleMemoryTrim(delayMs = 5_000): void {
    if (process.env['VITEST'] === 'true' || typeof globalThis.gc !== 'function') {
      return;
    }
    if (this.idleMemoryTrimTimer !== undefined) {
      return;
    }
    const now = Date.now();
    const isBusy = this.hasAnyBusySession();
    if (isBusy) {
      if (process.memoryUsage().heapUsed <= LiveDaemon.HIGH_WATER_MEMORY_TRIM_HEAP_THRESHOLD_BYTES) {
        return;
      }
      if (now - this.lastIdleMemoryTrimAt < LiveDaemon.HIGH_WATER_MEMORY_TRIM_COOLDOWN_MS) {
        return;
      }
    } else if (now - this.lastIdleMemoryTrimAt < LiveDaemon.IDLE_MEMORY_TRIM_COOLDOWN_MS) {
      return;
    }
    this.idleMemoryTrimTimer = setTimeout(() => {
      this.idleMemoryTrimTimer = undefined;
      if (typeof globalThis.gc !== 'function') {
        return;
      }
      const callbackNow = Date.now();
      const heapUsed = process.memoryUsage().heapUsed;
      if (this.hasAnyBusySession()) {
        if (
          heapUsed > LiveDaemon.HIGH_WATER_MEMORY_TRIM_HEAP_THRESHOLD_BYTES &&
          callbackNow - this.lastIdleMemoryTrimAt >= LiveDaemon.HIGH_WATER_MEMORY_TRIM_COOLDOWN_MS
        ) {
          this.lastIdleMemoryTrimAt = callbackNow;
          globalThis.gc();
        }
        return;
      }
      if (
        heapUsed > LiveDaemon.IDLE_MEMORY_TRIM_HEAP_THRESHOLD_BYTES &&
        callbackNow - this.lastIdleMemoryTrimAt >= LiveDaemon.IDLE_MEMORY_TRIM_COOLDOWN_MS
      ) {
        this.lastIdleMemoryTrimAt = callbackNow;
        globalThis.gc();
      }
    }, delayMs);
    if (typeof this.idleMemoryTrimTimer.unref === 'function') {
      this.idleMemoryTrimTimer.unref();
    }
  }

  hasActiveBusySessions(): boolean {
    return this.hasAnyBusySession();
  }

  private hasAnyBusySession(): boolean {
    for (const record of this.records.values()) {
      if (!record.isActive || record.draining) {
        continue;
      }
      if (isBusyState(record.liveState)) {
        return true;
      }
    }
    return false;
  }

  private extractWaveRollbackContext(
    cwd: string,
    waveId: string,
    rawReason?: string,
  ):
    | {
        readonly title: string;
        readonly reason: string;
        readonly riskParts: readonly string[];
      }
    | undefined {
    const explicitReason = nonEmpty(rawReason);
    const cwdKey = normalizeCwdKey(cwd);
    const riskParts: string[] = [];

    try {
      const workspaces = this.buildVisibleWorkspaces(false);
      const matchedWs =
        workspaces.find((ws) => normalizeCwdKey(ws.cwd) === cwdKey) ??
        workspaces.find((ws) => ws.waves.some((w) => w.id === waveId));
      const targetWave =
        matchedWs?.waves.find((w) => w.id === waveId) ?? matchedWs?.waves[0];

      if (targetWave !== undefined) {
        if (
          targetWave.deliveryReceipt?.verdict === 'failing_exit' ||
          targetWave.verifyFailCount > 0
        ) {
          riskParts.push(
            targetWave.deliveryReceipt?.summary ??
              `校验失败（${targetWave.verifyFailCount} 次）`,
          );
        }
        if (
          targetWave.silentRisk !== undefined &&
          (targetWave.silentRisk.highCount > 0 ||
            targetWave.silentRisk.mediumCount > 0 ||
            targetWave.silentRisk.findings.length > 0)
        ) {
          const silentSummary =
            nonEmpty(targetWave.silentRisk.summary) ??
            targetWave.silentRisk.findings
              .slice(0, 2)
              .map((f) => f.label || f.detail)
              .join('；');
          if (silentSummary !== undefined) {
            riskParts.push(silentSummary);
          }
        }
        if (
          targetWave.policyViolations !== undefined &&
          targetWave.policyViolations.length > 0
        ) {
          riskParts.push(
            `规则违规：${targetWave.policyViolations
              .slice(0, 2)
              .map((v) => v.reason || v.ruleId)
              .join('；')}`,
          );
        }
        if (
          targetWave.fileConflicts !== undefined &&
          targetWave.fileConflicts.length > 0
        ) {
          riskParts.push(
            `文件冲突：${targetWave.fileConflicts
              .slice(0, 3)
              .map((c) => c.filePath)
              .join(', ')}`,
          );
        }
        const alertBanner =
          nonEmpty(targetWave.activeAlertBanner) ?? nonEmpty(matchedWs?.activeAlertBanner);
        if (alertBanner !== undefined) {
          riskParts.push(alertBanner);
        }
        if (targetWave.stopAttribution !== undefined) {
          const stopSummary =
            nonEmpty(targetWave.stopAttribution.reason) ??
            nonEmpty(targetWave.stopAttribution.label);
          if (stopSummary !== undefined) {
            riskParts.push(stopSummary);
          }
        }
      }
    } catch {
      // Fail-open when reading live wave context
    }

    if (explicitReason === undefined && riskParts.length === 0) {
      return undefined;
    }

    const primary = explicitReason ?? riskParts[0]!;
    const clipped = primary.length > 48 ? `${primary.slice(0, 47)}…` : primary;
    return {
      title: `回退波次：${clipped}`,
      reason: explicitReason ?? riskParts.join('；'),
      riskParts,
    };
  }

  private scheduleDebouncedLiveSemanticJudge(): void {
    // Phase 2: 彻底静默退场后台自动/防抖 semanticJudge 零散推荐双轨，不再自动启动定时器消耗 Token。
    if (this.liveSemanticJudgeTimer !== undefined) {
      clearTimeout(this.liveSemanticJudgeTimer);
      this.liveSemanticJudgeTimer = undefined;
    }
    this.pendingLiveSemanticRetry = false;
  }

  async runIdleSemanticJudgePass(options?: {
    readonly force?: boolean;
    readonly manual?: boolean;
    readonly liveTrigger?: boolean;
    readonly maxItems?: number;
  }): Promise<AssetWorkbenchSnapshot | undefined> {
    const result = await this.executeSemanticJudgePass(options);
    return result.snapshot;
  }

  private async executeSemanticJudgePass(options?: {
    readonly force?: boolean;
    readonly manual?: boolean;
    readonly liveTrigger?: boolean;
    readonly maxItems?: number;
  }): Promise<{
    readonly snapshot: AssetWorkbenchSnapshot | undefined;
    readonly judgedCount: number;
    readonly newCandidateCount: number;
    readonly pendingCount: number;
    readonly remainingPendingCount: number;
    readonly modelId?: string;
  }> {
    if (options?.manual !== true) {
      return {
        snapshot: this.assetWorkbenchSnapshotCache,
        judgedCount: 0,
        newCandidateCount: 0,
        pendingCount: 0,
        remainingPendingCount:
          this.assetWorkbenchSnapshotCache?.idleBudgetStatus?.pendingSemanticCount ?? 0,
      };
    }
    if (this.semanticJudgeInFlight) {
      return {
        snapshot: this.assetWorkbenchSnapshotCache,
        judgedCount: 0,
        newCandidateCount: 0,
        pendingCount: 0,
        remainingPendingCount:
          this.assetWorkbenchSnapshotCache?.idleBudgetStatus?.pendingSemanticCount ?? 0,
      };
    }
    const judge = this.activeSemanticJudge;
    const workbench = this.options.assetWorkbench;
    if (judge === undefined || workbench?.getPendingSemanticBatch === undefined) {
      return {
        snapshot: this.assetWorkbenchSnapshotCache,
        judgedCount: 0,
        newCandidateCount: 0,
        pendingCount: 0,
        remainingPendingCount:
          this.assetWorkbenchSnapshotCache?.idleBudgetStatus?.pendingSemanticCount ?? 0,
      };
    }

    this.semanticJudgeInFlight = true;
    let judgeBatchInvoked = false;
    try {
      this.refreshAssetWorkbenchSnapshotCache();
      const pending = workbench.getPendingSemanticBatch();
      if (pending.length === 0) {
        return {
          snapshot: this.assetWorkbenchSnapshotCache,
          judgedCount: 0,
          newCandidateCount: 0,
          pendingCount: 0,
          remainingPendingCount: 0,
          modelId: judge.modelId,
        };
      }

      const maxItems =
        options?.maxItems !== undefined &&
        Number.isFinite(options.maxItems) &&
        options.maxItems > 0
          ? Math.floor(options.maxItems)
          : 20;

      const beforeIds = new Set(
        (this.assetWorkbenchSnapshotCache?.candidates ?? []).map((c) => c.id),
      );
      judgeBatchInvoked = true;
      const verdicts = await judge.judgeBatch(pending, { maxItems, manual: true });
      let newCandidateCount = 0;
      if (verdicts.size > 0) {
        for (const [fingerprint, verdict] of verdicts) {
          workbench.applySemanticVerdict?.(fingerprint, verdict);
        }
        this.refreshAssetCandidates();
        const afterCandidates = this.assetWorkbenchSnapshotCache?.candidates ?? [];
        newCandidateCount = afterCandidates.filter((c) => !beforeIds.has(c.id)).length;
      }
      const remainingPendingCount =
        this.assetWorkbenchSnapshotCache?.idleBudgetStatus?.pendingSemanticCount ?? 0;
      return {
        snapshot: this.assetWorkbenchSnapshotCache,
        judgedCount: verdicts.size,
        newCandidateCount,
        pendingCount: pending.length,
        remainingPendingCount,
        modelId: judge.modelId,
      };
    } catch (error) {
      this.log(`runIdleSemanticJudgePass failed: ${errorMessage(error)}`);
      return {
        snapshot: this.assetWorkbenchSnapshotCache,
        judgedCount: 0,
        newCandidateCount: 0,
        pendingCount: 0,
        remainingPendingCount:
          this.assetWorkbenchSnapshotCache?.idleBudgetStatus?.pendingSemanticCount ?? 0,
        modelId: judge.modelId,
      };
    } finally {
      this.semanticJudgeInFlight = false;
      this.pendingLiveSemanticRetry = false;
      if (judgeBatchInvoked) {
        this.broadcastLlmUsageAuditUpdate();
      }
    }
  }

  private scheduleV2MigrationScanIfNeeded(): void {
    const workbench = this.options.assetWorkbench;
    if (workbench?.needsV2MigrationScan?.() !== true) {
      return;
    }
    if (this.v2MigrationTimer !== undefined) {
      clearTimeout(this.v2MigrationTimer);
    }
    const delayMs =
      this.options.v2MigrationDelayMs !== undefined &&
      Number.isFinite(this.options.v2MigrationDelayMs)
        ? Math.max(0, this.options.v2MigrationDelayMs)
        : 2_000;
    this.v2MigrationTimer = setTimeout(() => {
      this.v2MigrationTimer = undefined;
      if (!this.started || workbench.needsV2MigrationScan?.() !== true) {
        return;
      }
      try {
        if (workbench.runV2MigrationScanIfNeeded !== undefined) {
          const snap = workbench.runV2MigrationScanIfNeeded();
          if (snap !== undefined) {
            this.assetWorkbenchSnapshotCache = snap;
            this.assetWorkbenchSnapshotCachedAt = this.now();
            this.assetCandidatesCache = snap.candidates;
            this.broadcastAssetCandidatesUpdate();
          }
        } else {
          const isCacheFresh =
            this.assetWorkbenchSnapshotCache !== undefined &&
            this.now() - this.assetWorkbenchSnapshotCachedAt < WORKBENCH_SNAPSHOT_FRESH_TTL_MS;
          const snap = isCacheFresh
            ? this.assetWorkbenchSnapshotCache
            : this.loadAssetWorkbenchSnapshotSafe();
          if (!isCacheFresh && snap !== undefined) {
            this.assetWorkbenchSnapshotCache = snap;
            this.assetWorkbenchSnapshotCachedAt = this.now();
            this.assetCandidatesCache = snap.candidates;
          }
          const filteredCount =
            snap?.rejectedCandidates.filter((r) => r.migratedFromLegacy !== false).length ?? 0;
          workbench.markV2MigrationCompleted?.({
            filteredCount,
            preservedActiveCount: 0,
          });
          this.refreshAssetCandidates();
        }
      } catch (error) {
        this.log(`v2 migration scan failed: ${errorMessage(error)}`);
      }
    }, delayMs);
    if (typeof this.v2MigrationTimer.unref === 'function') {
      this.v2MigrationTimer.unref();
    }
  }

  private broadcastAssetCandidatesUpdate(lastDecision?: AssetDecisionResult): void {
    const snap = this.assetWorkbenchSnapshotCache;
    if (snap?.observability !== undefined) {
      this.lastBroadcastObservabilityRef = snap.observability;
    }
    this.options.ipc.broadcast({
      type: 'asset_candidates_update',
      assetCandidates: this.assetCandidatesCache,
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
            ...(snap.observability === undefined
              ? {}
              : { distilledObservability: snap.observability }),
          }),
      ts: this.now(),
    });
  }

  private isSemanticJudgeConfigured(): boolean {
    return this.activeSemanticJudge !== undefined || this.activeAssetReviewer !== undefined;
  }

  private getAssetWorkbenchWithSync():
    | (AssetWorkbenchPort & AssetWorkbenchSyncExtension)
    | undefined {
    return this.options.assetWorkbench as
      | (AssetWorkbenchPort & AssetWorkbenchSyncExtension)
      | undefined;
  }

  private reconcileWorkbenchDiskTruth(): void {
    if (this.reconcilingDiskTruth) {
      return;
    }
    const wb = this.getAssetWorkbenchWithSync();
    if (wb?.reconcileDiskTruth === undefined) {
      return;
    }
    this.reconcilingDiskTruth = true;
    try {
      const res = wb.reconcileDiskTruth();
      const archivedIds = res?.archivedAssetIds ?? [];
      const reportChanged = syncDisabledAssetsToRetrospectiveReports(
        this.options.projectRetrospective,
        archivedIds,
      );
      if (reportChanged && this.started) {
        this.broadcastProjectRetrospectiveSnapshot();
      }
    } catch (error) {
      this.log(`assetWorkbench.reconcileDiskTruth failed: ${errorMessage(error)}`);
    } finally {
      this.reconcilingDiskTruth = false;
    }
  }

  private refreshAssetWorkbenchSnapshotCache(options?: { readonly maxAgeMs?: number }): void {
    if (
      options?.maxAgeMs !== undefined &&
      this.assetWorkbenchSnapshotCache !== undefined &&
      this.now() - this.assetWorkbenchSnapshotCachedAt < options.maxAgeMs
    ) {
      return;
    }
    this.reconcileWorkbenchDiskTruth();
    const snap = this.loadAssetWorkbenchSnapshotSafe();
    if (snap !== undefined) {
      this.assetWorkbenchSnapshotCache = snap;
      this.assetWorkbenchSnapshotCachedAt = this.now();
      this.assetCandidatesCache = snap.candidates;
    } else {
      this.assetWorkbenchSnapshotCache = undefined;
      this.assetWorkbenchSnapshotCachedAt = 0;
      this.assetCandidatesCache = this.loadAssetCandidatesSafe();
    }
  }

  private refreshAssetWorkbenchSnapshotIncremental(mutation?: {
    readonly removedCandidateId?: string;
    readonly restoredAssetId?: string;
    readonly pruneCoveredSkills?: boolean;
    readonly refreshObservability?: boolean;
  }): void {
    this.reconcileWorkbenchDiskTruth();
    const workbench = this.options.assetWorkbench;
    if (workbench?.refreshSnapshotAfterMutation === undefined) {
      this.refreshAssetWorkbenchSnapshotCache();
      return;
    }
    try {
      const snap = workbench.refreshSnapshotAfterMutation({
        hasLlmConfigured: this.isSemanticJudgeConfigured(),
        nowMs: this.now(),
        ...(mutation ?? {}),
      });
      this.assetWorkbenchSnapshotCache = snap;
      this.assetWorkbenchSnapshotCachedAt = this.now();
      this.assetCandidatesCache = snap.candidates;
    } catch (error) {
      this.log(`assetWorkbench.refreshSnapshotAfterMutation failed: ${errorMessage(error)}`);
      this.refreshAssetWorkbenchSnapshotCache();
    }
  }

  private loadAssetWorkbenchSnapshotSafe(): AssetWorkbenchSnapshot | undefined {
    const workbench = this.options.assetWorkbench;
    if (workbench?.getWorkbenchSnapshot === undefined) {
      return undefined;
    }
    try {
      return workbench.getWorkbenchSnapshot({
        hasLlmConfigured: this.isSemanticJudgeConfigured(),
        nowMs: this.now(),
      });
    } catch (error) {
      this.log(`assetWorkbench.getWorkbenchSnapshot failed: ${errorMessage(error)}`);
      return undefined;
    }
  }

  private resolveSmartFlowTraceDbPath(): string | undefined {
    const explicitHome = nonEmpty(this.options.homeDir);
    if (explicitHome === undefined) {
      return undefined;
    }
    return join(explicitHome, '.smartflow', 'trace.db');
  }

  private scheduleAsyncAssetCandidatesRefresh(): void {
    if (this.options.assetWorkbench === undefined || !this.started) {
      return;
    }
    queueMicrotask(() => {
      if (this.started) {
        this.refreshAssetCandidates();
      }
    });
  }

  private loadAssetCandidatesSafe(): readonly AssetCandidate[] {
    if (this.options.assetWorkbench === undefined) {
      return [];
    }
    try {
      return this.options.assetWorkbench.listCandidates();
    } catch (error) {
      this.log(`assetWorkbench.listCandidates failed: ${errorMessage(error)}`);
      return [];
    }
  }

  async handleAssetAiReview(req: {
    readonly candidateId: string;
    readonly force?: boolean;
  }): Promise<{ readonly ok: boolean; readonly review?: AssetAiReview; readonly error?: string }> {
    return this.distillIpc.onAssetAiReview(req);
  }

  async handleAssetAiRefine(req: {
    readonly candidateId: string;
    readonly instruction: string;
    readonly currentTitle?: string;
    readonly currentDraft?: string;
    readonly currentExportKind?: AssetExportKind;
  }): Promise<{ readonly ok: boolean; readonly review?: AssetAiReview; readonly error?: string }> {
    return this.distillIpc.onAssetAiRefine(req);
  }

  // --- read side -----------------------------------------------------------

  /**
   * 顶层会话列表（最多 32 条）：运行中优先 → 最近活动降序。
   *
   * v0.5 撤回了「同目录只留最新已结束会话」的暴力裁剪——那会把同一次并行派发的
   * 3~4 个 worker 删成一个，工作区聚合就再也看不到「并行推进 N 个子任务」。
   * 去重与折叠全部下沉到 `getWorkspaces()` 的 WorkWave 层。
   */
  getSnapshots(): readonly LiveSessionSnapshot[] {
    return [...this.records.values()]
      .map((record) => this.toSnapshot(record))
      .sort((left, right) => {
        const leftBusy = isBusyState(left.liveState);
        const rightBusy = isBusyState(right.liveState);
        if (leftBusy !== rightBusy) {
          return leftBusy ? -1 : 1;
        }
        return right.lastActivityAt - left.lastActivityAt || left.sessionId.localeCompare(right.sessionId);
      })
      .slice(0, MAX_SNAPSHOT_SESSIONS);
  }

  /**
   * 更新顶部工作区展示参数（空闲保留窗口、最大槽位数与固定工作区集合），变更后立即广播最新快照。
   */
  updateWorkspaceDisplayConfig(config: {
    readonly idleRetentionMinutes?: number;
    readonly maxWorkspaces?: number;
    readonly pinnedWorkspaceIds?: readonly string[];
  }): void {
    let changed = false;
    let pinnedChanged = false;
    if (
      config.idleRetentionMinutes !== undefined &&
      Number.isFinite(config.idleRetentionMinutes)
    ) {
      const clampedMinutes = Math.min(
        LiveDaemon.MAX_IDLE_RETENTION_MINUTES,
        Math.max(LiveDaemon.MIN_IDLE_RETENTION_MINUTES, config.idleRetentionMinutes),
      );
      const nextWindowMs = Math.round(clampedMinutes * 60 * 1000);
      if (nextWindowMs !== this.idleWorkspaceWindowMs) {
        this.idleWorkspaceWindowMs = nextWindowMs;
        changed = true;
      }
    }
    if (config.maxWorkspaces !== undefined && Number.isFinite(config.maxWorkspaces)) {
      const rounded = Math.round(config.maxWorkspaces);
      const nextMax =
        rounded <= 0
          ? 0
          : Math.min(
              LiveDaemon.MAX_MAX_WORKSPACES,
              Math.max(LiveDaemon.MIN_MAX_WORKSPACES, rounded),
            );
      if (nextMax !== this.maxWorkspaces) {
        this.maxWorkspaces = nextMax;
        changed = true;
      }
    }
    const newlyPinnedIds: string[] = [];
    if (config.pinnedWorkspaceIds !== undefined) {
      const nextPinned = new Set<string>();
      for (const rawId of config.pinnedWorkspaceIds) {
        const clean = nonEmpty(rawId);
        if (clean !== undefined) {
          nextPinned.add(clean);
        }
      }
      const isSame =
        nextPinned.size === this.pinnedWorkspaceIds.size &&
        [...nextPinned].every((id) => this.pinnedWorkspaceIds.has(id));
      if (!isSame) {
        for (const id of nextPinned) {
          if (!this.pinnedWorkspaceIds.has(id)) {
            newlyPinnedIds.push(id);
          }
        }
        this.pruneDismissedCompletedWorkspaces();
        this.pinnedWorkspaceIds.clear();
        for (const id of nextPinned) {
          this.pinnedWorkspaceIds.add(id);
          this.dismissedCompletedWorkspaces.delete(id);
        }
        changed = true;
        pinnedChanged = true;
      } else {
        for (const id of this.pinnedWorkspaceIds) {
          if (this.dismissedCompletedWorkspaces.delete(id)) {
            changed = true;
            pinnedChanged = true;
          }
        }
      }
    }
    if (newlyPinnedIds.length > 0 && this.externalTaskResolvers.length > 0) {
      const newlyPinnedSet = new Set(newlyPinnedIds);
      const refreshedNewPins = new Set<string>();
      for (const record of this.records.values()) {
        const matchedWsId = this.resolvePinnedExternalTaskWorkspaceKey(record);
        if (
          matchedWsId === undefined ||
          !newlyPinnedSet.has(matchedWsId) ||
          refreshedNewPins.has(matchedWsId)
        ) {
          continue;
        }
        refreshedNewPins.add(matchedWsId);
        record.externalTaskResolvedAt = undefined;
        this.observeExternalTaskForRecord(record);
      }
    }
    if (pinnedChanged) {
      this.scheduleRuntimeStateSave();
    }
    if (changed) {
      this.broadcastSnapshot();
    }
  }

  private isWorkspaceProtectedFromClear(
    ws: WorkspaceSummary,
    pendingInteractions: readonly InteractionRequest[] = this.getPendingInteractions(),
  ): boolean {
    if (ws.isBusy || this.pinnedWorkspaceIds.has(ws.id)) {
      return true;
    }
    const leadingWave = ws.waves[0];
    if (
      leadingWave !== undefined &&
      !(!leadingWave.isRunning && leadingWave.endedAt !== undefined) &&
      (leadingWave.activeGuardrail?.code === 'stalled' ||
        leadingWave.workers.some((worker) => worker.liveState === 'stalled'))
    ) {
      return true;
    }
    if (
      ws.waves.some(
        (wave) =>
          wave.isRunning ||
          wave.workers.some(
            (worker) =>
              worker.isRunning ||
              worker.liveState === 'thinking' ||
              worker.liveState === 'executing_tool' ||
              worker.liveState === 'compacting' ||
              worker.liveState === 'waiting_user',
          ),
      )
    ) {
      return true;
    }
    if (pendingInteractions.length > 0) {
      const wsCwdKey = normalizeCwdKey(ws.cwd);
      const wsSessionIds = new Set<string>();
      if (ws.primarySessionId.length > 0) {
        wsSessionIds.add(ws.primarySessionId);
      }
      for (const wave of ws.waves) {
        if (wave.primarySessionId.length > 0) {
          wsSessionIds.add(wave.primarySessionId);
        }
        for (const worker of wave.workers) {
          if (worker.sessionId.length > 0) {
            wsSessionIds.add(worker.sessionId);
          }
        }
      }
      for (const interaction of pendingInteractions) {
        if (interaction.sessionId !== undefined && wsSessionIds.has(interaction.sessionId)) {
          return true;
        }
        const interactionCwdKey = normalizeCwdKey(interaction.cwd);
        if (wsCwdKey.length > 0 && interactionCwdKey === wsCwdKey) {
          return true;
        }
      }
    }
    return false;
  }

  /**
   * 一键清理当前所有已完成工作区（保留正在运行、停滞监控中、待审批或用户固定的工作区）；新活动会自动唤醒对应标签页。
   */
  clearCompletedWorkspaces(): number {
    const candidates = this.buildVisibleWorkspaces(false);
    const pendingInteractions = this.getPendingInteractions();
    let cleared = 0;
    for (const ws of candidates) {
      if (this.isWorkspaceProtectedFromClear(ws, pendingInteractions)) {
        continue;
      }
      this.dismissedCompletedWorkspaces.set(ws.id, ws.lastActivityAt);
      cleared += 1;
    }
    if (cleared > 0) {
      this.pruneDismissedCompletedWorkspaces();
      this.scheduleRuntimeStateSave();
    }
    this.broadcastSnapshot();
    return cleared;
  }

  /**
   * 项目工作区聚合视图（纯确定性，无 LLM）：同一 cwd 的并发 worker 归成 1 个 parallel_wave。
   * 输入就是上面的快照列表，保证 UI 上「文件夹」与「会话 tab」看到的是同一批会话。
   *
   * 顶部工作区严格收口：过滤空目录纯聊天会话，只保留「忙碌 + 保留窗口内活跃」的工作区，
   * 按配置上限裁剪空闲项（忙碌工作区不裁剪），并尊重用户一键清理的已完成工作区记录。
   */
  getWorkspaces(): readonly WorkspaceSummary[] {
    const hygieneDecorated = this.immuneTraceCoordinator.decorateWorkspacesWithHygieneTraces(
      this.buildVisibleWorkspaces(true),
    );
    const workspaces = this.immuneTraceCoordinator.decorateWorkspacesWithTopologyTraces(
      hygieneDecorated,
    );
    this.recordShownHygieneCompletionPeeks(workspaces);
    this.recordWorkspaceTraces(workspaces);
    this.observeOutboundNotifySignals(workspaces);
    return workspaces;
  }

  private handleCommandSloSuppress(req: {
    readonly sessionId?: string;
    readonly commandKey: string;
    readonly projectCwd?: string;
    readonly mode: CommandSloSuppressMode;
    readonly durationMs?: number;
  }): {
    readonly ok: boolean;
    readonly config: CommandSloConfigSnapshot;
    readonly error?: string;
  } {
    const commandKey = nonEmpty(req.commandKey);
    const nowMs = this.now();
    if (commandKey === undefined) {
      return {
        ok: false,
        config: this.commandSloOverridesStore.getSnapshot(nowMs),
        error: '缺少有效的 commandKey',
      };
    }

    const targetRecord = req.sessionId !== undefined ? this.findRecord(req.sessionId) : undefined;
    const rawProjectScope = nonEmpty(req.projectCwd) ?? targetRecord?.cwd;
    const projectKey =
      rawProjectScope === '*' ? '*' : (normalizeCommandProjectKey(rawProjectScope) ?? '*');

    let config: CommandSloConfigSnapshot;
    if (req.mode === 'once') {
      const mutedKey =
        activeToolCallKey(targetRecord?.activeTool) ??
        (req.sessionId !== undefined ? `${req.sessionId}::${commandKey}` : commandKey);
      this.commandSloOverridesStore.muteCall(mutedKey);
      config = this.commandSloOverridesStore.getSnapshot(nowMs);
    } else if (req.mode === 'snooze_24h' || req.mode === 'whitelist_project') {
      config = this.commandSloOverridesStore.suppressCommand({
        projectKey,
        commandKey,
        mode: req.mode,
        ...(req.durationMs === undefined ? {} : { durationMs: req.durationMs }),
        nowMs,
      });
    } else {
      config = this.commandSloOverridesStore.removeOverride(
        makeScopedCommandBaselineKey(projectKey, commandKey),
      );
    }

    if (req.mode !== 'clear') {
      for (const record of this.records.values()) {
        const matchesSession =
          targetRecord !== undefined && record.key === targetRecord.key;
        const recProjectKey = normalizeCommandProjectKey(record.cwd) ?? '*';
        const matchesProject = projectKey === '*' || recProjectKey === projectKey;
        const diagnosisMatches = record.stalledDiagnosis?.commandKey === commandKey;
        const activeCmd = this.commandDetailForSlo(record);
        const activeMatches =
          activeCmd !== undefined &&
          evaluateCommandSlo(activeCmd, record.cwd, this.commandBaselines).commandKey === commandKey;
        const shouldClear =
          req.mode === 'once'
            ? matchesSession && (diagnosisMatches || activeMatches || record.stalledDiagnosis !== undefined)
            : matchesProject && (diagnosisMatches || activeMatches);
        if (shouldClear && (record.stalledDiagnosis !== undefined || record.liveState === 'stalled')) {
          this.clearRecordStalledDiagnosis(record);
          this.broadcastUpdate(record);
        }
      }
    }

    this.broadcastSnapshot();
    return { ok: true, config };
  }

  private handleCommandSloSetSensitivity(sensitivity: CommandStallSensitivity): {
    readonly ok: boolean;
    readonly config: CommandSloConfigSnapshot;
    readonly error?: string;
  } {
    const config = this.commandSloOverridesStore.setSensitivity(sensitivity);
    if (sensitivity === 'off' || sensitivity === 'strict_deadlock_only') {
      for (const record of this.records.values()) {
        if (record.stalledDiagnosis === undefined && record.liveState !== 'stalled') {
          continue;
        }
        const shouldClear =
          sensitivity === 'off' ||
          record.stalledDiagnosis?.severity === 'suspect_amber' ||
          record.stalledDiagnosis?.severity === 'baseline_slow_info';
        if (shouldClear) {
          this.clearRecordStalledDiagnosis(record);
          this.broadcastUpdate(record);
        }
      }
    }
    this.broadcastSnapshot();
    return { ok: true, config };
  }

  private handleCommandSloRemoveOverride(req: {
    readonly key?: string;
    readonly clearAll?: boolean;
  }): {
    readonly ok: boolean;
    readonly config: CommandSloConfigSnapshot;
    readonly error?: string;
  } {
    const nowMs = this.now();
    if (req.clearAll === true) {
      const config = this.commandSloOverridesStore.clearAllOverrides();
      this.broadcastSnapshot();
      return { ok: true, config };
    }
    const key = nonEmpty(req.key);
    if (key === undefined) {
      return {
        ok: false,
        config: this.commandSloOverridesStore.getSnapshot(nowMs),
        error: '缺少有效的 key 或 clearAll: true',
      };
    }
    const config = this.commandSloOverridesStore.removeOverride(key);
    this.broadcastSnapshot();
    return { ok: true, config };
  }

  private clearRecordStalledDiagnosis(record: SessionRecord): void {
    record.stalledDiagnosis = undefined;
    record.nativeConfirmProbeCallId = undefined;
    if (record.liveState === 'stalled' && record.activeTool !== undefined) {
      record.liveState = 'executing_tool';
    }
    this.clearCommandVerifyTimer(record.key);
    const liveness = this.commandLivenessByKey.get(record.key);
    if (liveness !== undefined) {
      liveness.probePhase = 'slow_active';
      liveness.probeVerifyCount = 0;
      liveness.consecutiveStagnantProbes = 0;
      liveness.consecutiveHighCpuStagnantProbes = 0;
      liveness.probeStagnantSince = undefined;
    }
  }

  private handleHygieneSnooze(req: {
    readonly sessionId: string;
    readonly mode: HygieneSnoozeMode;
    readonly turns?: number;
    readonly durationMs?: number;
    readonly contextFillRatio?: number;
    readonly traceId?: string;
  }): { readonly ok: boolean; readonly error?: string } {
    const sessionId = nonEmpty(req.sessionId);
    if (sessionId === undefined) {
      return { ok: false, error: '缺少有效的 sessionId' };
    }

    if (req.mode === 'clear') {
      this.hygieneSnoozeStore.clear(sessionId);
      this.broadcastSnapshot();
      return { ok: true };
    }

    this.persistHygieneSuppressionForSession(sessionId, {
      mode: req.mode,
      ...(req.turns === undefined ? {} : { turns: req.turns }),
      ...(req.durationMs === undefined ? {} : { durationMs: req.durationMs }),
      ...(req.contextFillRatio === undefined ? {} : { contextFillRatio: req.contextFillRatio }),
    });

    const cleanTraceId = nonEmpty(req.traceId);
    if (req.mode === 'false_positive' && cleanTraceId !== undefined) {
      this.immuneTraceCoordinator.submitFeedback(cleanTraceId, 'false_positive');
    }

    this.broadcastSnapshot();
    return { ok: true };
  }

  private persistHygieneSuppressionForSession(
    sessionId: string,
    opts: {
      readonly mode: 'session' | 'false_positive' | 'cooldown';
      readonly turns?: number;
      readonly durationMs?: number;
      readonly contextFillRatio?: number;
    },
  ): void {
    const nowMs = this.now();
    const record = this.findRecord(sessionId);
    const projection = record?.engine.getProjection();
    const telemetry = projection?.hygieneTelemetry;
    const turnCount = telemetry?.turnCount ?? projection?.summary.totalTurns ?? 0;
    const compactionCount = telemetry?.compactionCount ?? projection?.summary.compactionCount ?? 0;
    const contextFillRatio = opts.contextFillRatio ?? telemetry?.contextFillRatio;

    if (opts.mode === 'cooldown') {
      const turns =
        opts.turns !== undefined && Number.isFinite(opts.turns) && opts.turns > 0
          ? Math.trunc(opts.turns)
          : 10;
      const durationMs =
        opts.durationMs !== undefined && Number.isFinite(opts.durationMs) && opts.durationMs > 0
          ? Math.trunc(opts.durationMs)
          : 1_800_000;
      this.hygieneSnoozeStore.setSnooze(sessionId, {
        mode: 'cooldown',
        suppressedAt: nowMs,
        suppressedAtTurn: turnCount,
        ...(contextFillRatio === undefined ? {} : { suppressedContextRatio: contextFillRatio }),
        untilTurn: turnCount + turns,
        untilTs: nowMs + durationMs,
        compactionCountAtSuppression: compactionCount,
      });
      return;
    }

    this.hygieneSnoozeStore.setSnooze(sessionId, {
      mode: opts.mode,
      suppressedAt: nowMs,
      suppressedAtTurn: turnCount,
      ...(contextFillRatio === undefined ? {} : { suppressedContextRatio: contextFillRatio }),
      compactionCountAtSuppression: compactionCount,
    });
  }

  private recordShownHygieneCompletionPeeks(workspaces: readonly WorkspaceSummary[]): void {
    for (const workspace of workspaces) {
      if (!this.isWorkspaceFocused(workspace)) {
        continue;
      }
      for (const wave of workspace.waves) {
        const hygiene = wave.sessionHygiene;
        if (hygiene?.decision?.surfaces.completionPeek !== true) {
          continue;
        }
        const existing = this.hygieneSnoozeStore.get(hygiene.sessionId);
        if ((existing?.completionPeekShownCount ?? 0) >= 1) {
          continue;
        }
        this.hygieneSnoozeStore.recordCompletionPeekShown(hygiene.sessionId, {
          turnCount: hygiene.turnCount,
          compactionCount: hygiene.compactionCount,
          ...(hygiene.contextFillRatio !== undefined
            ? { contextFillRatio: hygiene.contextFillRatio }
            : {}),
        });
      }
    }
  }

  private buildVisibleWorkspaces(limitToCap: boolean): readonly WorkspaceSummary[] {
    const nowMs = this.now();
    const effectiveCap = limitToCap && this.maxWorkspaces > 0;
    const candidateLimit = effectiveCap
      ? this.maxWorkspaces + this.dismissedCompletedWorkspaces.size
      : 0;
    const { contextBudgetBySessionId, autoCompactStatusBySessionId } =
      this.collectSessionContextPolicyMaps();
    const rawWorkspaces = buildWorkspaceSummaries(this.getSnapshots(), {
      filterUnknownWorkspaces: true,
      nowMs,
      idleWindowMs: this.idleWorkspaceWindowMs,
      maxWorkspaces: candidateLimit,
      pinnedWorkspaceIds: this.pinnedWorkspaceIds,
      ...(this.gitTracker === undefined
        ? {}
        : { gitTruthByCwd: this.gitTracker.getGitTruthMap() }),
      ...(this.policyTracker === undefined
        ? {}
        : { policyEvaluationByCwd: this.policyTracker.getPolicyEvaluationMap() }),
      ...(this.silentRiskTracker === undefined
        ? {}
        : { silentRiskInputByCwd: this.silentRiskTracker.getSilentRiskInputMap() }),
      ...(this.checkpointTracker === undefined
        ? {}
        : {
            checkpointInputByCwd: this.checkpointTracker.getCheckpointInputMap(),
            checkpointInputByWaveId: this.checkpointTracker.getCheckpointInputByWaveIdMap(),
          }),
      ...(this.trapTracker === undefined
        ? {}
        : { historicalTrapByCwd: this.trapTracker.getHistoricalTrapMap() }),
      sessionFootprintBySessionId: this.footprintTracker.getFootprintMap(),
      hygieneSuppressionMap: this.hygieneSnoozeStore.getMap(),
      ...(contextBudgetBySessionId.size === 0 ? {} : { contextBudgetBySessionId }),
      ...(autoCompactStatusBySessionId.size === 0 ? {} : { autoCompactStatusBySessionId }),
      ...(this.checklistOverlayBySessionId.size === 0
        ? {}
        : { checklistOverlayBySessionId: this.checklistOverlayBySessionId }),
      ...(this.autoCompactReceiptsBySessionId.size === 0
        ? {}
        : { autoCompactReceiptBySessionId: this.autoCompactReceiptsBySessionId }),
      ...this.getEffectivePendingSteeringMaps(),
      coldCacheAlertEnabled: this.coldCacheAlertEnabled,
      cacheKeepaliveContextBySessionId:
        this.cacheKeepaliveCoordinator.buildKeepaliveContextMap(nowMs),
    });

    if (this.dismissedCompletedWorkspaces.size === 0) {
      this.updatePinnedWorkspaceSessionIds(rawWorkspaces);
      return rawWorkspaces;
    }

    const protectedList: WorkspaceSummary[] = [];
    const idle: WorkspaceSummary[] = [];
    const pendingInteractions = this.getPendingInteractions();
    let dismissedChanged = false;
    for (const ws of rawWorkspaces) {
      const dismissedAt = this.dismissedCompletedWorkspaces.get(ws.id);
      const isProtected = this.isWorkspaceProtectedFromClear(ws, pendingInteractions);
      if (isProtected) {
        if (dismissedAt !== undefined) {
          this.dismissedCompletedWorkspaces.delete(ws.id);
          dismissedChanged = true;
        }
        protectedList.push(ws);
        continue;
      }
      if (dismissedAt !== undefined) {
        if (ws.lastActivityAt > dismissedAt) {
          this.dismissedCompletedWorkspaces.delete(ws.id);
          dismissedChanged = true;
        } else {
          continue;
        }
      }
      idle.push(ws);
    }
    if (dismissedChanged) {
      this.scheduleRuntimeStateSave();
    }

    const visible = !effectiveCap
      ? [...protectedList, ...idle]
      : [...protectedList, ...idle.slice(0, Math.max(0, this.maxWorkspaces - protectedList.length))];
    this.updatePinnedWorkspaceSessionIds(visible);
    return visible;
  }

  private updatePinnedWorkspaceSessionIds(workspaces: readonly WorkspaceSummary[]): void {
    this.pinnedWorkspaceSessionIds.clear();
    if (this.pinnedWorkspaceIds.size === 0) {
      return;
    }
    for (const ws of workspaces) {
      if (!this.pinnedWorkspaceIds.has(ws.id)) {
        continue;
      }
      this.pinnedWorkspaceSessionIds.add(ws.primarySessionId);
      for (const wave of ws.waves) {
        this.pinnedWorkspaceSessionIds.add(wave.primarySessionId);
        for (const worker of wave.workers) {
          this.pinnedWorkspaceSessionIds.add(worker.sessionId);
          if (worker.parentSessionId !== undefined) {
            this.pinnedWorkspaceSessionIds.add(worker.parentSessionId);
          }
        }
      }
    }
  }

  private resolvePinnedExternalTaskWorkspaceKey(record: SessionRecord): string | undefined {
    if (this.pinnedWorkspaceIds.size === 0) {
      return undefined;
    }
    const taskCtx = record.externalTask;
    const pathInfo = parseExternalTaskWorkdirPath(record.cwd);
    if (taskCtx === undefined && pathInfo === undefined) {
      return undefined;
    }
    const provider = taskCtx?.provider ?? pathInfo?.provider;
    const candidateKeys = [
      nonEmpty(taskCtx?.rootIdentifier),
      nonEmpty(taskCtx?.rootIssueId),
      nonEmpty(taskCtx?.identifier),
      nonEmpty(taskCtx?.issueId),
      pathInfo?.taskShortId,
      record.sessionId,
    ];
    for (const key of candidateKeys) {
      if (key === undefined) continue;
      const formatted = formatExternalTaskWorkspaceId(provider, key);
      if (this.pinnedWorkspaceIds.has(formatted)) {
        return formatted;
      }
    }
    return undefined;
  }

  private isRecordInPinnedWorkspace(record: SessionRecord): boolean {
    if (this.pinnedWorkspaceIds.size === 0 && this.pinnedWorkspaceSessionIds.size === 0) {
      return false;
    }
    if (
      this.pinnedWorkspaceSessionIds.has(record.sessionId) ||
      [...record.aliases].some((alias) => this.pinnedWorkspaceSessionIds.has(alias))
    ) {
      return true;
    }
    const cwdKey = normalizeCwdKey(record.cwd);
    if (cwdKey.length > 0 && this.pinnedWorkspaceIds.has(cwdKey)) {
      return true;
    }
    if (this.pinnedWorkspaceIds.has(`session:${record.sessionId}`)) {
      return true;
    }
    return this.resolvePinnedExternalTaskWorkspaceKey(record) !== undefined;
  }

  getNotchPillState(): NotchPillState {
    return this.computeNotchPillState(this.getWorkspaces());
  }

  private computeNotchPillState(workspaces: readonly WorkspaceSummary[]): NotchPillState {
    const scoped = workspaces.filter((ws) => this.isWorkspaceFocused(ws));
    return buildNotchPillState(scoped);
  }

  private resolveFocusFilterPath(): string | undefined {
    const explicitHome = nonEmpty(this.options.homeDir);
    const hasIsolatedHome =
      explicitHome !== undefined || nonEmpty(process.env['VIGIL_HOME']) !== undefined;
    const isTestEnv = process.env['VITEST'] === 'true' || process.env['NODE_ENV'] === 'test';
    if (!hasIsolatedHome && isTestEnv) {
      return undefined;
    }
    return join(explicitHome ?? homedir(), '.agentpulse', 'focus-filter.json');
  }

  private loadFocusFilterSync(): FocusFilterConfig {
    const filePath = this.resolveFocusFilterPath();
    if (filePath === undefined || !existsSync(filePath)) {
      return DEFAULT_FOCUS_FILTER;
    }
    try {
      const raw = readFileSync(filePath, 'utf8');
      const parsed = JSON.parse(raw) as unknown;
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
        return DEFAULT_FOCUS_FILTER;
      }
      const rec = parsed as Record<string, unknown>;
      return {
        focusMineOnly:
          typeof rec['focusMineOnly'] === 'boolean'
            ? rec['focusMineOnly']
            : DEFAULT_FOCUS_FILTER.focusMineOnly,
        claimedKeys: sanitizeFocusStringList(rec['claimedKeys']),
        identityAliases: sanitizeFocusStringList(rec['identityAliases']),
      };
    } catch {
      return DEFAULT_FOCUS_FILTER;
    }
  }

  private saveFocusFilterSync(config: FocusFilterConfig): void {
    const filePath = this.resolveFocusFilterPath();
    if (filePath === undefined) {
      return;
    }
    const dir = dirname(filePath);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const tmpPath = `${filePath}.tmp.${process.pid}.${randomBytes(4).toString('hex')}`;
    const payload = `${JSON.stringify(config, null, 2)}\n`;
    try {
      writeFileSync(tmpPath, payload, { encoding: 'utf8', mode: 0o600 });
      try {
        chmodSync(tmpPath, 0o600);
      } catch {
        /* 平台不支持时忽略 */
      }
      renameSync(tmpPath, filePath);
      try {
        chmodSync(filePath, 0o600);
      } catch {
        /* 平台不支持时忽略 */
      }
    } catch (error) {
      try {
        rmSync(tmpPath, { force: true });
      } catch {
        /* 清理临时文件失败可忽略 */
      }
      this.log(`保存 focus-filter.json 失败：${errorMessage(error)}`);
    }
  }

  private updateFocusFilter(update: {
    readonly focusMineOnly: boolean;
    readonly claimedKeys?: readonly string[];
    readonly identityAliases?: readonly string[];
  }): void {
    const nextClaimedKeys =
      update.claimedKeys !== undefined
        ? sanitizeFocusStringList(update.claimedKeys)
        : this.focusFilter.claimedKeys;
    const nextIdentityAliases =
      update.identityAliases !== undefined
        ? sanitizeFocusStringList(update.identityAliases)
        : this.focusFilter.identityAliases;
    const aliasesChanged =
      nextIdentityAliases.join('\0').toLowerCase() !==
      this.focusFilter.identityAliases.join('\0').toLowerCase();
    const nextConfig: FocusFilterConfig = {
      focusMineOnly: update.focusMineOnly,
      claimedKeys: nextClaimedKeys,
      identityAliases: nextIdentityAliases,
    };
    this.focusFilter = nextConfig;
    this.saveFocusFilterSync(nextConfig);
    if (aliasesChanged) {
      for (const record of this.records.values()) {
        if (
          parseExternalTaskWorkdirPath(record.cwd) !== undefined ||
          record.externalTask !== undefined
        ) {
          record.externalTaskResolvedAt = undefined;
          this.observeExternalTaskForRecord(record);
        }
      }
    }
    this.broadcastSnapshot();
  }

  private isWorkspaceFocused(workspace: WorkspaceSummary): boolean {
    const isExternalTask =
      workspace.externalTaskRequirement !== undefined || isExternalTaskWorkspaceId(workspace.id);
    if (!isExternalTask) {
      return true;
    }
    if (workspace.waves.length === 0) {
      return false;
    }
    if (this.pinnedWorkspaceIds.has(workspace.id)) {
      return true;
    }
    if (!this.focusFilter.focusMineOnly) {
      return true;
    }
    const hasLocalMineWave =
      workspace.waves.some(
        (w) =>
          w.executionSurface !== 'headless_orchestrated' || w.externalTask?.ownership === 'mine',
      ) ||
      (workspace.ownership === 'mine' &&
        workspace.waves.some((w) => w.externalTask?.ownership === undefined));
    if (hasLocalMineWave) {
      return true;
    }
    if (this.focusFilter.claimedKeys.length > 0) {
      const claimedSet = new Set(
        this.focusFilter.claimedKeys.map((key) => key.trim().toLowerCase()),
      );
      const keyCandidates = [
        workspace.id,
        workspace.externalTaskRequirement?.rootIssueId,
        workspace.externalTaskRequirement?.issueId,
        workspace.externalTaskRequirement?.identifier,
        workspace.externalTaskRequirement?.rootIdentifier,
      ];
      for (const candidate of keyCandidates) {
        const clean = nonEmpty(candidate);
        if (clean !== undefined && claimedSet.has(clean.toLowerCase())) {
          return true;
        }
      }
    }
    if (this.focusFilter.identityAliases.length > 0) {
      const aliasSet = new Set(
        this.focusFilter.identityAliases.map((alias) =>
          alias.trim().replace(/^@+/u, '').toLowerCase(),
        ),
      );
      const nameCandidates = [
        workspace.ownerName,
        workspace.externalTaskRequirement?.ownerName,
        workspace.externalTaskRequirement?.assignee,
        workspace.projectName,
      ];
      for (const candidate of nameCandidates) {
        const clean = nonEmpty(candidate);
        if (clean !== undefined && aliasSet.has(clean.replace(/^@+/u, '').toLowerCase())) {
          return true;
        }
      }
    }
    return false;
  }

  private isSessionFocused(
    record: SessionRecord,
    workspaces?: readonly WorkspaceSummary[],
  ): boolean {
    if (!this.focusFilter.focusMineOnly) {
      return true;
    }
    const list = workspaces ?? this.buildVisibleWorkspaces(false);
    const matched = list.find(
      (ws) =>
        ws.primarySessionId === record.sessionId ||
        record.aliases.has(ws.primarySessionId) ||
        ws.waves.some(
          (wave) =>
            wave.primarySessionId === record.sessionId ||
            record.aliases.has(wave.primarySessionId) ||
            wave.workers.some(
              (worker) =>
                worker.sessionId === record.sessionId || record.aliases.has(worker.sessionId),
            ),
        ),
    );
    if (matched !== undefined) {
      return this.isWorkspaceFocused(matched);
    }
    const isExternalTask =
      parseExternalTaskWorkdirPath(record.cwd) !== undefined || record.externalTask !== undefined;
    return !isExternalTask;
  }

  // --- interaction bus: hook ⇄ daemon ⇄ notch ------------------------------

  getPendingInteractions(): readonly InteractionRequest[] {
    return this.interactions.getPendingInteractions();
  }

  buildApprovalAuditSnapshot(): ApprovalAuditSnapshot {
    const workspaces = this.collectKnownProjectDirs().map((cwd) => ({
      cwd,
      projectName: projectNameOf(cwd),
    }));
    const hitCountByRuleId = readPolicyHitCountsBestEffort(this.resolveSmartFlowTraceDbPath());
    const persisted = listPersistedPolicyRulesSync(workspaces, {
      ...(this.options.homeDir === undefined ? {} : { homeDir: this.options.homeDir }),
      ...(this.options.vigilRoot === undefined ? {} : { vigilRoot: this.options.vigilRoot }),
      hitCountByRuleId,
    });
    const reasonByRuleId = new Map<string, string>();
    for (const rule of persisted.rules) {
      const reason = nonEmpty(rule.reason);
      if (reason !== undefined) {
        reasonByRuleId.set(rule.id, reason);
      }
    }
    for (const codeRule of persisted.codeRules) {
      const reason = nonEmpty(codeRule.reason);
      if (reason !== undefined) {
        reasonByRuleId.set(codeRule.id, reason);
      }
    }
    for (const contract of persisted.deliveryContracts) {
      const label = nonEmpty(contract.label);
      if (label !== undefined) {
        reasonByRuleId.set(contract.id, label);
      }
    }
    const base = this.interactions.getApprovalAuditSnapshot(
      this.readRecentPolicyHitAuditRecords(reasonByRuleId),
    );
    return {
      ...base,
      persistedRules: persisted.rules,
      persistedCodeRules: persisted.codeRules,
      persistedDeliveryContracts: persisted.deliveryContracts,
      globalPolicyPath: persisted.globalPolicyPath,
    };
  }

  private readRecentPolicyHitAuditRecords(
    reasonByRuleId?: ReadonlyMap<string, string>,
  ): readonly ApprovalAuditRecord[] {
    if (
      this.options.homeDir === undefined &&
      (process.env['VITEST'] === 'true' || process.env['NODE_ENV'] === 'test')
    ) {
      return [];
    }
    const baseHome = nonEmpty(this.options.homeDir) ?? homedir();
    const dbPath = join(baseHome, '.smartflow', 'trace.db');
    if (!existsSync(dbPath)) {
      return [];
    }
    let db: DatabaseSync | undefined;
    try {
      db = new DatabaseSync(dbPath, { readOnly: true });
      try {
        db.exec('PRAGMA busy_timeout = 3000; PRAGMA cache_size = -2000;');
      } catch {
        /* ignore PRAGMA errors on read-only handle */
      }
      const tableRow = db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'policy_hits' LIMIT 1")
        .get() as { readonly name?: unknown } | undefined;
      if (tableRow?.name !== 'policy_hits') {
        return [];
      }
      const rows = db
        .prepare(
          `SELECT hit_id, timestamp, agent, project_key, rule_id, rule_kind, decision, tool_name, target, asset_id
           FROM policy_hits
           WHERE decision IN ('deny', 'confirm', 'warn')
           ORDER BY timestamp DESC
           LIMIT 50`,
        )
        .all() as Array<{
        readonly hit_id?: unknown;
        readonly timestamp?: unknown;
        readonly agent?: unknown;
        readonly project_key?: unknown;
        readonly rule_id?: unknown;
        readonly rule_kind?: unknown;
        readonly decision?: unknown;
        readonly tool_name?: unknown;
        readonly target?: unknown;
        readonly asset_id?: unknown;
      }>;
      const assetTitleById = new Map<string, string>();
      try {
        const hasAssets = db
          .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'assets' LIMIT 1")
          .get() as { readonly name?: unknown } | undefined;
        if (hasAssets?.name === 'assets') {
          const assetRows = db
            .prepare('SELECT asset_id, title FROM assets WHERE title IS NOT NULL')
            .all() as Array<{ readonly asset_id?: unknown; readonly title?: unknown }>;
          for (const ar of assetRows) {
            const aid = typeof ar.asset_id === 'string' ? ar.asset_id.trim() : '';
            const title = typeof ar.title === 'string' ? ar.title.trim() : '';
            if (aid && title) {
              assetTitleById.set(aid, title);
            }
          }
        }
      } catch {
        // Fail-open
      }
      const out: ApprovalAuditRecord[] = [];
      for (const row of rows) {
        const hitId = typeof row.hit_id === 'string' ? row.hit_id.trim() : '';
        const ts =
          typeof row.timestamp === 'number' && Number.isFinite(row.timestamp) ? row.timestamp : 0;
        const ruleId = typeof row.rule_id === 'string' ? row.rule_id.trim() : '';
        if (!hitId || ts <= 0 || !ruleId) continue;
        const ruleKind =
          typeof row.rule_kind === 'string' ? row.rule_kind.trim() : '';
        const decision =
          row.decision === 'deny' ? 'deny' : row.decision === 'warn' ? 'warn' : 'confirm';
        const agentType =
          typeof row.agent === 'string' && row.agent.trim() ? row.agent.trim() : 'unknown';
        const cwd = typeof row.project_key === 'string' ? row.project_key.trim() : '';
        const projectName = cwd ? basename(cwd) || cwd : '全局';
        const toolName =
          typeof row.tool_name === 'string' && row.tool_name.trim() ? row.tool_name.trim() : 'Bash';
        const rawTarget =
          typeof row.target === 'string' && row.target.trim() ? row.target.trim() : undefined;
        const assetId =
          typeof row.asset_id === 'string' && row.asset_id.trim() ? row.asset_id.trim() : undefined;
        const described = describePolicyHitForAudit({
          ruleId,
          ruleKind,
          decision,
          rawTarget,
          ruleReason: reasonByRuleId?.get(ruleId) ?? (assetId ? assetTitleById.get(assetId) : undefined),
        });
        out.push({
          id: `policy-hit:${hitId}`,
          ts,
          agentType,
          projectName,
          cwd,
          toolName,
          ...(described.command === undefined ? {} : { command: described.command }),
          headline: described.headline,
          riskLevel: described.riskLevel,
          outcome: decision === 'deny' ? 'policy_block' : 'policy_confirm',
          ruleId,
        });
      }
      return out;
    } catch {
      return [];
    } finally {
      if (db !== undefined) {
        try {
          db.close();
        } catch {
          // Ignore close failure
        }
      }
    }
  }

  async handleInteractionRequest(
    request: InteractionRequest,
    context: {
      readonly hasSubscribers: boolean;
      readonly isRequesterAlive?: () => boolean;
    },
  ): Promise<InteractionResponse> {
    const record = this.findSessionForInteraction(request);
    const enrichedRequest = enrichInteractionRequest(request, record);
    if (record !== undefined) {
      record.hasSeenRealActivity = true;
      if (enrichedRequest.terminal !== undefined) {
        const changed = !terminalHintsEqual(record.terminal, enrichedRequest.terminal);
        record.terminal = enrichedRequest.terminal;
        if (changed) {
          this.scheduleRuntimeStateSave();
        }
      }
    }
    const requestCwd = nonEmpty(enrichedRequest.cwd);
    if (requestCwd !== undefined && this.checkpointTracker !== undefined) {
      const rawReq = enrichedRequest as InteractionRequest & {
        readonly requiresSafetyCheckpoint?: boolean;
        readonly guardKind?: string;
      };
      const ruleLabel = nonEmpty(enrichedRequest.policyRuleLabel);
      const isImmuneSafetyTrigger =
        rawReq.requiresSafetyCheckpoint === true ||
        rawReq.guardKind === 'immune_guard' ||
        ruleLabel === 'immune_guard' ||
        ruleLabel === 'shadow_evidence_tamper' ||
        ruleLabel === 'shadow_loop_breaker' ||
        ruleLabel === 'shadow_unverified_stop';
      if (isImmuneSafetyTrigger) {
        this.triggerAutoFlightAnchor({
          ...(record !== undefined ? { record } : {}),
          cwd: requestCwd,
          sessionId: enrichedRequest.sessionId,
          anchorKind: 'pre_immune_action',
          label: buildFlightAnchorLabel('pre_immune_action', {
            ...(ruleLabel !== undefined ? { ruleLabel } : {}),
          }),
          dedupeUnchangedTree: false,
        });
      }
      if (this.checkpointTracker.hasInFlightCapture(requestCwd)) {
        await this.checkpointTracker.waitForActiveCheckpoint(requestCwd, 1500);
      }
    }
    const response = await this.interactions.handleRequest(enrichedRequest, context);
    return formatInteractionDenyResponse(response);
  }

  handleInteractionResponse(response: InteractionResponse): void {
    this.interactions.handleResponse(response);
  }

  cancelExternalInteraction(requestId: string, reason = 'resolved_externally'): boolean {
    return this.interactions.cancelExternalRequest(requestId, reason);
  }

  private collectActivePeerMutations(
    request: InteractionRequest,
  ): readonly ActivePeerMutation[] {
    const requestSessionId = nonEmpty(request.sessionId);
    return this.collectPeerSessionMutations({
      cwd: request.cwd,
      ...(requestSessionId !== undefined ? { excludeSessionIds: [requestSessionId] } : {}),
      ...(requestSessionId !== undefined ? { requestSessionId } : {}),
      includeRecentNonRunning: false,
      excludeChildSessions: false,
      resolveRelativeAgainstCwd: false,
      onlyRecentMutations: true,
    });
  }

  private collectActivePeerMutatedPaths(params: {
    readonly cwd: string;
    readonly excludeSessionIds?: readonly string[];
  }): readonly string[] {
    const peerMutations = this.collectPeerSessionMutations({
      cwd: params.cwd,
      ...(params.excludeSessionIds !== undefined
        ? { excludeSessionIds: params.excludeSessionIds }
        : {}),
      includeRecentNonRunning: true,
      excludeChildSessions: true,
      resolveRelativeAgainstCwd: true,
      onlyRecentMutations: false,
    });
    const siblingPaths =
      this.checkpointTracker?.collectSiblingObservedFiles({
        cwd: params.cwd,
        ...(params.excludeSessionIds !== undefined
          ? { excludeSessionIds: params.excludeSessionIds }
          : {}),
      }) ?? [];
    const deduped: string[] = [];
    for (const peer of peerMutations) {
      for (const filePath of peer.mutatedFiles) {
        if (!deduped.includes(filePath)) {
          deduped.push(filePath);
        }
      }
    }
    for (const filePath of siblingPaths) {
      if (!deduped.includes(filePath)) {
        deduped.push(filePath);
      }
    }
    return deduped;
  }

  private collectPeerSessionMutations(params: {
    readonly cwd: string;
    readonly excludeSessionIds?: readonly string[];
    readonly requestSessionId?: string;
    readonly includeRecentNonRunning: boolean;
    readonly excludeChildSessions: boolean;
    readonly resolveRelativeAgainstCwd: boolean;
    readonly onlyRecentMutations?: boolean;
  }): readonly ActivePeerMutation[] {
    const now = this.now();
    const requestCwdKey = normalizeCwdKey(params.cwd);
    const excludeIds = new Set(
      (params.excludeSessionIds ?? [])
        .map((id) => nonEmpty(id))
        .filter((id): id is string => id !== undefined),
    );
    const onlyRecent = params.onlyRecentMutations === true;
    const requestRecord =
      params.requestSessionId !== undefined ? this.findRecord(params.requestSessionId) : undefined;
    const requestStartedAt =
      requestRecord !== undefined ? this.sessionStartedAt(requestRecord) : undefined;
    const peers: ActivePeerMutation[] = [];

    for (const record of this.records.values()) {
      const matchesExcludedId =
        excludeIds.size > 0 &&
        (excludeIds.has(record.sessionId) ||
          [...record.aliases].some((alias) => excludeIds.has(alias)));
      if (matchesExcludedId) {
        continue;
      }
      if (params.excludeChildSessions && excludeIds.size > 0) {
        const parentId = nonEmpty(record.parentSessionId);
        if (parentId !== undefined && excludeIds.has(parentId)) {
          continue;
        }
      }

      if (requestCwdKey.length > 0) {
        const recordCwdKey = normalizeCwdKey(record.cwd);
        if (recordCwdKey.length === 0) {
          continue;
        }
        const isSameOrNestedWorkspace =
          recordCwdKey === requestCwdKey ||
          (recordCwdKey.length > 1 &&
            requestCwdKey.length > 1 &&
            (recordCwdKey.startsWith(`${requestCwdKey}/`) ||
              requestCwdKey.startsWith(`${recordCwdKey}/`)));
        if (!isSameOrNestedWorkspace) {
          continue;
        }
      }

      const projection = record.engine.getProjection();
      const turns = projection.turns ?? [];
      const latestTurn = turns.length > 0 ? turns[turns.length - 1] : undefined;
      const isRunning =
        isBusyState(record.liveState) ||
        (record.liveState !== 'aborted' && latestTurn?.isRunning === true);
      const isRecentPeer =
        params.includeRecentNonRunning &&
        record.liveState !== 'aborted' &&
        (record.isActive || now - record.lastActivityAt <= FILE_CONFLICT_WINDOW_MS);
      if (!isRunning && !isRecentPeer) {
        continue;
      }

      const isAncestorOfRequester =
        onlyRecent && requestRecord !== undefined && this.isSessionAncestor(record, requestRecord);
      const shouldIncludeRecentFile = (rawPath: string | undefined): boolean => {
        if (!onlyRecent) {
          return true;
        }
        const normKey = normalizePathKey(record.cwd, rawPath);
        if (normKey === undefined) {
          return false;
        }
        const mutatedAt = this.latestFileMutationTs(record, normKey);
        if (mutatedAt !== undefined) {
          if (now - mutatedAt > FILE_CONFLICT_WINDOW_MS) {
            return false;
          }
          if (
            isAncestorOfRequester &&
            requestStartedAt !== undefined &&
            mutatedAt < requestStartedAt
          ) {
            return false;
          }
          return true;
        }
        if (
          isAncestorOfRequester &&
          requestStartedAt !== undefined &&
          record.lastActivityAt < requestStartedAt
        ) {
          return false;
        }
        return latestTurn?.isRunning === true || now - record.lastActivityAt <= FILE_CONFLICT_WINDOW_MS;
      };

      const mutatedFiles: string[] = [];
      const addMutatedFile = (rawPath: string | undefined, enforceRecency = true): void => {
        const trimmed = nonEmpty(rawPath);
        if (trimmed === undefined) {
          return;
        }
        if (enforceRecency && !shouldIncludeRecentFile(trimmed)) {
          return;
        }
        const normalized =
          params.resolveRelativeAgainstCwd && !isAbsolute(trimmed) && record.cwd.trim().length > 0
            ? resolvePath(record.cwd, trimmed)
            : trimmed;
        if (!mutatedFiles.includes(normalized)) {
          mutatedFiles.push(normalized);
        }
      };

      if (latestTurn !== undefined) {
        if (latestTurn.isRunning || now - record.lastActivityAt <= FILE_CONFLICT_WINDOW_MS) {
          for (const file of latestTurn.touchedFiles) {
            addMutatedFile(file);
          }
          if (latestTurn.codeChanges !== undefined) {
            for (const change of latestTurn.codeChanges) {
              addMutatedFile(change.path);
            }
          }
        }
      } else if (now - record.lastActivityAt <= FILE_CONFLICT_WINDOW_MS) {
        for (const file of projection.summary.uniqueTouchedFiles) {
          addMutatedFile(file);
        }
      }

      if (record.activeTool !== undefined && isMutatingFileTool(record.activeTool.toolName)) {
        addMutatedFile(resolvePendingTargetPath(record) ?? record.activeTool.detail, false);
      }
      for (const fact of record.pendingToolCalls.values()) {
        if (fact.category === 'mutate' || isMutatingFileTool(fact.tool)) {
          addMutatedFile(fact.targetPath, false);
        }
      }
      for (const [pathKey, touches] of this.recentFileTouches) {
        if (
          touches.some(
            (entry) =>
              now - entry.ts <= FILE_CONFLICT_WINDOW_MS &&
              (entry.sessionId === record.sessionId || record.aliases.has(entry.sessionId)) &&
              (!isAncestorOfRequester ||
                requestStartedAt === undefined ||
                entry.ts >= requestStartedAt),
          )
        ) {
          addMutatedFile(pathKey, false);
        }
      }

      if (mutatedFiles.length === 0) {
        continue;
      }

      peers.push({
        sessionId: record.sessionId,
        agentLabel: formatAgentLabel(record.agentType),
        isRunning,
        mutatedFiles,
      });
    }

    return peers;
  }

  private findSessionForInteraction(request: InteractionRequest): SessionRecord | undefined {
    if (nonEmpty(request.sessionId) !== undefined) {
      const byId = this.findRecord(request.sessionId);
      if (byId !== undefined) {
        return byId;
      }
    }
    const cwd = nonEmpty(request.cwd);
    if (cwd === undefined) {
      return undefined;
    }
    const normalized = normalizeCwdKey(cwd);
    for (const record of this.records.values()) {
      if (normalizeCwdKey(record.cwd) === normalized) {
        return record;
      }
    }
    return undefined;
  }

  // --- track 1: deterministic facts ---------------------------------------

  handleBatch(batch: LiveFactsBatch): void {
    if (this.options.isSourceMonitoringEnabled !== undefined) {
      const sourceId = normalizeManagedSourceId(batch.agentType);
      if (sourceId !== undefined && !this.options.isSourceMonitoringEnabled(sourceId)) {
        return;
      }
    }
    if (batch.events.length === 0 && batch.reset !== true) {
      return;
    }
    const incomingSourcePath = nonEmpty(batch.sourcePath);
    const isOtlpBatch = batch.ingestSource === 'otlp' || isOtlpSourcePath(incomingSourcePath);
    if (isOtlpBatch) {
      const existingBySession = this.findBySessionId(batch.sessionId);
      if (
        existingBySession !== undefined &&
        nonEmpty(existingBySession.sourcePath) !== undefined &&
        !isOtlpSourcePath(existingBySession.sourcePath)
      ) {
        this.options.otlpReceiver?.recordDeduplicatedBatch();
        return;
      }
    }
    const record = this.ensureRecordForBatch(batch);
    const wasBusy = isBusyState(record.liveState);
    const allSyntheticKeepalive =
      batch.reset !== true &&
      batch.events.length > 0 &&
      batch.events.every((event) => isSyntheticKeepaliveFact(event));
    if (allSyntheticKeepalive) {
      const mutableFacts = record.facts as FactEvent[];
      for (const ev of batch.events) {
        mutableFacts.push(ev);
      }
      record.engine.appendAll(batch.events);
      if (record.facts.length > MAX_RETAINED_RECORD_FACTS) {
        record.facts = record.facts.slice(-RETAINED_RECORD_FACTS_TARGET);
      }
      const telemetry = record.engine.getProjection().hygieneTelemetry;
      this.cacheKeepaliveCoordinator.recordSyntheticFactAudit(
        {
          sessionId: record.sessionId,
          agentType: record.agentType,
          cwd: record.cwd,
          ...(telemetry === undefined ? {} : { hygieneTelemetry: telemetry }),
        },
        batch.events,
      );
      this.broadcastSnapshot();
      return;
    }
    const probeCheckNow = this.now();
    const isKeepaliveProbeLifecycleBatch =
      batch.reset !== true &&
      batch.events.length > 0 &&
      batch.events.every(
        (event) =>
          event.kind === 'lifecycle' &&
          (event.state === 'thinking' || event.state === 'idle'),
      ) &&
      this.cacheKeepaliveCoordinator.isKeepaliveProbeWindowActive(
        record.sessionId,
        probeCheckNow,
      );
    if (isKeepaliveProbeLifecycleBatch) {
      const lastLifecycle = lastLifecycleFact(batch.events);
      if (wasBusy && lastLifecycle?.state === 'idle') {
        record.liveState = 'idle';
        record.activeTool = undefined;
        record.activeToolObservedAt = undefined;
        record.activeToolFromFacts = false;
        record.pendingToolCalls.clear();
        record.waitingPrompt = undefined;
        this.broadcastSnapshot();
      }
      return;
    }
    if (batch.reset === true) {
      // File was truncated / branch switched: rebuild from the fresh ledger.
      record.engine = this.options.createEngine();
      record.facts = [];
      record.diagnosedEpisodes.clear();
      record.diagnosedTurnSignatures.clear();
      record.autoDiagnosedAlertKeys.clear();
      record.previewedRunningTurns.clear();
      record.inFlightEpisodes.clear();
      record.pendingToolCalls.clear();
      record.l2Issued = 0;
      record.stalledDiagnosis = undefined;
      record.probeResult = undefined;
      record.probeCallId = undefined;
      record.lastProbeAt = undefined;
      record.probeInFlight = false;
      record.nativeConfirmProbeCallId = undefined;
      record.activeToolObservedAt = undefined;
      record.pendingConfirmFirstNotFoundCallKey = undefined;
      this.clearCommandLivenessState(record.key);
      this.bumpProbeSeq(record.key);
      this.probeMetaByKey.delete(record.key);
    }
    const prevActiveCallKey = activeToolCallKey(record.activeTool);
    const prevCommandDetail = resolveFullCommandDetail(record);
    const prevRequiresApprovalHint = record.activeTool?.requiresApprovalHint === true;
    const hasPendingInteraction = this.interactions.hasPendingForSession(record);
    let effectiveBatchEvents: readonly FactEvent[] = batch.events;
    if (batch.events.length > 0) {
      effectiveBatchEvents = this.enrichBatchCompactionEvents(record, batch.events);
      const mutableFacts = record.facts as FactEvent[];
      for (const ev of effectiveBatchEvents) {
        mutableFacts.push(ev);
      }
      record.hasSeenRealActivity = true;
    }
    record.engine.appendAll(effectiveBatchEvents);
    if (effectiveBatchEvents.some((ev) => ev.kind === 'assistant_note' && isSyntheticKeepaliveFact(ev))) {
      const telemetry = record.engine.getProjection().hygieneTelemetry;
      this.cacheKeepaliveCoordinator.recordSyntheticFactAudit(
        {
          sessionId: record.sessionId,
          agentType: record.agentType,
          cwd: record.cwd,
          ...(telemetry === undefined ? {} : { hygieneTelemetry: telemetry }),
        },
        effectiveBatchEvents,
      );
    }
    this.l2.hydrateCachedTurnAnnotations(record);
    const projection = record.engine.getProjection();
    if (effectiveBatchEvents.some((ev) => ev.kind === 'plan_updated')) {
      this.syncChecklistLedgerForRecord(record, projection.checklistLedger);
    }
    const lastEventTs = batch.events[batch.events.length - 1]?.ts;
    const now = this.now();
    const isReplayReset =
      batch.reset === true &&
      typeof lastEventTs === 'number' &&
      Number.isFinite(lastEventTs) &&
      lastEventTs > 0;
    const isStaleReplayReset =
      isReplayReset && now - lastEventTs > IDLE_INACTIVE_AFTER_MS;
    if (isReplayReset) {
      // Initial replay of an existing JSONL file: preserve its real last activity time
      // so hours-old settled sessions do not pretend to be freshly active.
      record.lastActivityAt = lastEventTs;
      const settled =
        projection.lifecycleState === 'idle' || projection.lifecycleState === 'aborted';
      record.isActive = isStaleReplayReset
        ? false
        : !(settled && now - lastEventTs > IDLE_INACTIVE_AFTER_MS);
    } else {
      record.lastActivityAt = Math.max(now, record.lastActivityAt);
      record.isActive = true;
    }
    // Without a beacon the deterministic FSM is the best liveness signal available.
    // Also honor terminal transitions (`idle`/`aborted`) from JSONL so a finished
    // turn never stays stuck in `thinking`/`executing_tool` if a beacon was missed.
    // Pending interactive approvals/questions in InteractionBroker lock `waiting_user`
    // against non-completion background events.
    const isProjectionCompletion =
      projection.lifecycleState === 'idle' || projection.lifecycleState === 'aborted';
    if (
      (!hasPendingInteraction || isProjectionCompletion) &&
      (!record.beaconDriven ||
        record.liveState === 'idle' ||
        record.liveState === 'stalled' ||
        isProjectionCompletion)
    ) {
      record.liveState = projection.lifecycleState;
      if (isProjectionCompletion) {
        record.activeTool = undefined;
        record.activeToolObservedAt = undefined;
        record.activeToolFromFacts = false;
        record.pendingToolCalls.clear();
        record.waitingPrompt = undefined;
      }
    }
    // 日志型数据源（Antigravity）会在批末尾追加 lifecycle 事实来镜像「真实运行状态」：
    // DB 的 isRunning / 待收尾工具数比日志推导的 FSM 更权威，所以末尾 lifecycle 直接定档，
    // 否则 AGY 在 `hc wait` 等长命令期间会被误判为 idle/停滞。
    const lifecycle = lastLifecycleFact(batch.events);
    if (lifecycle !== undefined) {
      if (Number.isFinite(lifecycle.ts) && lifecycle.ts > 0) {
        record.lastActivityAt = Math.max(record.lastActivityAt, lifecycle.ts);
      }
      const isLifecycleCompletion =
        lifecycle.state === 'idle' || lifecycle.state === 'aborted';
      if (!hasPendingInteraction || isLifecycleCompletion) {
        record.liveState = lifecycle.state;
        if (isLifecycleCompletion) {
          record.activeTool = undefined;
          record.activeToolObservedAt = undefined;
          record.activeToolFromFacts = false;
          record.pendingToolCalls.clear();
          record.waitingPrompt = undefined;
        } else if (!isStaleReplayReset) {
          record.isActive = true;
          if (lifecycle.state !== 'waiting_user') {
            record.waitingPrompt = undefined;
          }
        }
      }
    }
    if (isStaleReplayReset) {
      record.isActive = false;
      const settledAfterReplay =
        record.liveState === 'idle' || record.liveState === 'aborted';
      if (!settledAfterReplay) {
        record.liveState = 'aborted';
      }
      this.retireOrphanExecutionState(record);
    }
    // 跟踪未收尾的 action_started：活跃工具保留**真实的 startedAt**，
    // 绝不因为后续批次到来就把「已耗时」重置为 now()。
    if (!isStaleReplayReset) {
      trackPendingToolCalls(record.pendingToolCalls, batch.events);
    }
    deriveActiveToolFromFacts(record, isReplayReset ? lastEventTs : now);
    if (batch.events.length > 0) {
      record.stalledDiagnosis = undefined;
    }
    clearStaleProbeState(record);
    const nextActiveCallKey = activeToolCallKey(record.activeTool);
    const nextCommandDetail = resolveFullCommandDetail(record);
    const nextRequiresApprovalHint = record.activeTool?.requiresApprovalHint === true;
    if (
      nextActiveCallKey !== prevActiveCallKey ||
      nextCommandDetail !== prevCommandDetail ||
      nextRequiresApprovalHint !== prevRequiresApprovalHint
    ) {
      this.clearCommandLivenessState(record.key);
      this.bumpProbeSeq(record.key);
      record.probeInFlight = false;
      this.probeMetaByKey.delete(record.key);
      if (nextActiveCallKey === prevActiveCallKey) {
        record.probeResult = undefined;
        record.probeCallId = undefined;
        record.lastProbeAt = undefined;
        record.pendingConfirmFirstNotFoundCallKey = undefined;
      }
    }
    if (record.liveState !== 'waiting_user') {
      record.nativeConfirmProbeCallId = undefined;
    }
    if (nonEmpty(projection.cwd) !== undefined) {
      record.cwd = projection.cwd;
      record.projectName = projectNameOf(projection.cwd);
    }
    if (isKnownAgentType(projection.agentType)) {
      record.agentType = projection.agentType;
    }
    for (const event of batch.events) {
      if (event.kind === 'session_meta') {
        if (nonEmpty(event.parentSession) !== undefined) {
          this.assignParentSession(record, event.parentSession);
        }
        const subagentType = nonEmpty(event.subagentType);
        if (subagentType !== undefined) {
          record.subagentType = subagentType;
        }
      }
    }
    const matchingKillTs = this.findRecordedKillTsForRecord(record);
    if (
      matchingKillTs !== undefined &&
      record.lastActivityAt <= matchingKillTs + 2_000 &&
      (lastEventTs === undefined || lastEventTs <= matchingKillTs + 2_000)
    ) {
      this.applySyntheticSubagentKill(record, matchingKillTs);
    }
    const observerWorkspaces = this.buildObserverWorkspacesForRecord(record, true);
    this.scheduleApprovalGateCheck(record);
    this.syncExternalTaskContext(record);
    this.observeTrapForRecord(record, observerWorkspaces);
    this.broadcastUpdate(record);
    this.l2.schedule(record);
    this.observeGitForRecord(record, wasBusy);
    this.observePolicyForRecord(record, wasBusy, false, observerWorkspaces);
    this.observeCheckpointForRecord(record, observerWorkspaces);
    this.refreshSilentRiskForRecord(record, false, observerWorkspaces);
    if (!wasBusy || isBusyState(record.liveState)) {
      this.observeFootprintForRecord(record, false);
    }
    this.observeExternalTaskForRecord(record);
    this.notifySessionSettled(wasBusy, record);
    this.maybeSyncActivePeerMutationsCache();
    if (!isStaleReplayReset && batch.events.length > 0) {
      if (
        nonEmpty(record.cwd) !== undefined &&
        batch.events.some((event) => event.kind === 'compaction')
      ) {
        const contextFillRatio = projection.hygieneTelemetry?.contextFillRatio;
        this.triggerAutoFlightAnchor({
          record,
          cwd: record.cwd,
          sessionId: record.sessionId,
          anchorKind: 'pre_compact',
          label: buildFlightAnchorLabel('pre_compact', {
            ...(contextFillRatio !== undefined ? { contextFillRatio } : {}),
          }),
          dedupeUnchangedTree: true,
        });
      }
      if (
        nonEmpty(record.cwd) !== undefined &&
        batch.events.some((event) => event.kind === 'action_finished')
      ) {
        const latestTurn = projection.turns[projection.turns.length - 1];
        for (const subagent of latestTurn?.subagents ?? []) {
          if (subagent.status !== 'done' && subagent.status !== 'fail') {
            continue;
          }
          const mergeKey = `${record.sessionId}:${latestTurn?.id ?? 'turn'}:${subagent.id}`;
          if (this.markRecorded(this.recordedMergedSubagentIds, mergeKey)) {
            this.triggerAutoFlightAnchor({
              record,
              cwd: record.cwd,
              sessionId: record.sessionId,
              anchorKind: 'pre_subagent_merge',
              label: buildFlightAnchorLabel('pre_subagent_merge', {
                ...(nonEmpty(subagent.name) !== undefined ? { subagentRole: subagent.name } : {}),
              }),
              dedupeUnchangedTree: true,
            });
            break;
          }
        }
      }
      this.maybeCapturePreImmuneFromTraces(record);
    }
    if (!isStaleReplayReset && batch.events.length > 0) {
      let nextUserPromptText: string | undefined;
      let hasActionOrCompletion = false;
      for (const event of batch.events) {
        if (event.kind === 'user_prompt' && event.text.trim().length > 0) {
          nextUserPromptText = event.text;
        }
        if (
          event.kind === 'action_started' ||
          event.kind === 'action_finished' ||
          (event.kind === 'lifecycle' && (event.state === 'idle' || event.state === 'aborted'))
        ) {
          hasActionOrCompletion = true;
        }
        if (event.kind === 'action_finished') {
          this.interactions.recordApprovedToolOutcome({
            sessionId: record.sessionId,
            toolUseId: event.callId,
            toolName: event.tool,
            isError: event.isError,
            ...(event.errorSummary === undefined ? {} : { errorMessage: event.errorSummary }),
            ...(event.outputSummary === undefined ? {} : { outputSummary: event.outputSummary }),
            nowMs: event.ts,
          });
        }
      }
      if (!wasBusy && !isBusyState(record.liveState) && hasActionOrCompletion) {
        this.evaluateNonHookShadowStopForRecord(record);
      }
      if (hasActionOrCompletion) {
        const latestTurn = record.engine.getProjection().turns.at(-1);
        const waveId =
          latestTurn?.id !== undefined
            ? `wave:single:${record.sessionId}:${latestTurn.id}`
            : undefined;
        this.immuneTraceCoordinator.evaluateStreamShadowLoop({
          sessionId: record.sessionId,
          ...(waveId === undefined ? {} : { waveId }),
          agent: record.agentType,
          ...(nonEmpty(record.cwd) === undefined ? {} : { projectKey: record.cwd }),
          facts: record.facts,
          nowMs: this.now(),
        });
      }
      this.immuneTraceCoordinator.settlePendingCounterfactuals({
        sessionId: record.sessionId,
        facts: record.facts,
        ...(nextUserPromptText === undefined ? {} : { nextUserPromptText }),
        waveSettled: !isBusyState(record.liveState),
        nowMs: this.now(),
      });
    }
    for (const event of batch.events) {
      const killSignal = extractSubagentKillSignal(event);
      if (killSignal !== undefined) {
        this.terminateKilledSubagents(record, killSignal);
      }
    }
    if (record.facts.length > MAX_RETAINED_RECORD_FACTS) {
      record.facts = record.facts.slice(-RETAINED_RECORD_FACTS_TARGET);
    }
  }

  private findRecordedKillTsForRecord(record: SessionRecord): number | undefined {
    let latestKillTs: number | undefined;
    for (const [killedId, killTs] of this.recordedSubagentKills) {
      if (
        record.sessionId === killedId ||
        record.sessionId.includes(killedId) ||
        record.aliases.has(killedId)
      ) {
        latestKillTs = latestKillTs === undefined ? killTs : Math.max(latestKillTs, killTs);
      }
    }
    const parentId = nonEmpty(record.parentSessionId);
    if (parentId !== undefined) {
      const parentKillAllTs = this.recordedKillAllByParent.get(parentId);
      if (parentKillAllTs !== undefined) {
        latestKillTs =
          latestKillTs === undefined ? parentKillAllTs : Math.max(latestKillTs, parentKillAllTs);
      }
    }
    return latestKillTs;
  }

  private terminateKilledSubagents(
    parentRecord: SessionRecord,
    signal: SubagentKillSignal,
  ): void {
    const killedIds = (signal.killedSubagentIds ?? [])
      .map((id) => id.trim())
      .filter((id) => id.length > 0);
    const killAll = signal.killedAllSubagents === true;
    if (!killAll && killedIds.length === 0) {
      return;
    }

    if (killAll) {
      const prevParentTs = this.recordedKillAllByParent.get(parentRecord.sessionId) ?? -Infinity;
      this.recordedKillAllByParent.set(parentRecord.sessionId, Math.max(prevParentTs, signal.ts));
      for (const alias of parentRecord.aliases) {
        const prevAliasTs = this.recordedKillAllByParent.get(alias) ?? -Infinity;
        this.recordedKillAllByParent.set(alias, Math.max(prevAliasTs, signal.ts));
      }
    } else {
      for (const id of killedIds) {
        const prevTs = this.recordedSubagentKills.get(id) ?? -Infinity;
        this.recordedSubagentKills.set(id, Math.max(prevTs, signal.ts));
      }
    }

    for (const candidate of [...this.records.values()]) {
      if (candidate.key === parentRecord.key) {
        continue;
      }
      if (candidate.lastActivityAt > signal.ts + 2_000) {
        continue;
      }
      const candidateParent = nonEmpty(candidate.parentSessionId);
      const matchesParent =
        candidateParent !== undefined &&
        (candidateParent === parentRecord.sessionId || parentRecord.aliases.has(candidateParent));
      const matchesTarget = killAll
        ? matchesParent
        : killedIds.some(
            (convId) =>
              candidate.sessionId === convId ||
              candidate.sessionId.includes(convId) ||
              candidate.aliases.has(convId),
          );
      if (!matchesTarget) {
        continue;
      }
      const candidateWasBusy = isBusyState(candidate.liveState);
      if (!this.applySyntheticSubagentKill(candidate, signal.ts)) {
        continue;
      }
      this.log(
        `${candidate.projectName} 子会话 ${candidate.sessionId} 已被主控终止，同步收口为 aborted`,
      );
      this.broadcastUpdate(candidate);
      this.notifySessionSettled(candidateWasBusy, candidate);
    }
  }

  private applySyntheticSubagentKill(candidate: SessionRecord, killTs: number): boolean {
    const hasRunningTurn = candidate.engine.getProjection().turns.some((turn) => turn.isRunning);
    const needsSettle =
      isBusyState(candidate.liveState) || candidate.liveState === 'stalled' || hasRunningTurn;
    if (!needsSettle) {
      return false;
    }

    const lastFact = candidate.facts[candidate.facts.length - 1];
    const settleTs = Math.max(killTs, candidate.lastActivityAt);
    const syntheticEnd: FactEvent = {
      kind: 'lifecycle',
      id: `${candidate.sessionId}:killed:${killTs}:${candidate.facts.length}`,
      parentId: lastFact?.id ?? null,
      ts: settleTs,
      state: 'aborted',
      detail: '已被主控终止',
    };
    (candidate.facts as FactEvent[]).push(syntheticEnd);
    candidate.engine.append(syntheticEnd);
    candidate.liveState = 'aborted';
    candidate.isActive = false;
    candidate.lastActivityAt = settleTs;
    candidate.activeTool = undefined;
    candidate.activeToolObservedAt = undefined;
    candidate.activeToolFromFacts = false;
    candidate.pendingToolCalls.clear();
    candidate.waitingPrompt = undefined;
    candidate.stalledDiagnosis = undefined;
    clearStaleProbeState(candidate);
    this.clearApprovalTimer(candidate.key);
    return true;
  }

  // --- track 2: beacon events ---------------------------------------------

  setRuntimeGuardrailHintsEnabled(enabled: boolean): void {
    this.runtimeGuardrailHintsEnabled = enabled;
    const hasIsolatedGuardTarget =
      nonEmpty(this.options.homeDir) !== undefined ||
      nonEmpty(this.options.guardConfigPath) !== undefined;
    if (
      hasIsolatedGuardTarget ||
      (process.env['VITEST'] !== 'true' && process.env['NODE_ENV'] !== 'test')
    ) {
      persistGuardConfigFieldsSync(
        { runtimeGuardrailHintsEnabled: enabled },
        this.options.homeDir,
        this.options.guardConfigPath,
      );
      this.log(
        `Vigil 运行时护栏软提醒已${enabled ? '开启' : '关闭'}（已落盘 guard-config.json）`,
      );
    } else {
      this.log(`Vigil 运行时护栏软提醒已${enabled ? '开启' : '关闭'}`);
    }
    if (enabled) {
      this.maybeSyncActivePeerMutationsCache(true);
    }
  }

  setDangerousCommandGuardEnabled(enabled: boolean): void {
    persistGuardConfigFieldsSync(
      { dangerousCommandGuardEnabled: enabled },
      this.options.homeDir,
      this.options.guardConfigPath,
    );
    this.log(`Vigil 高危终端命令拦截已${enabled ? '开启' : '关闭'}（已落盘 guard-config.json）`);
  }

  setHeadlessGitGuardEnabled(enabled: boolean): void {
    persistGuardConfigFieldsSync(
      { headlessGitGuardEnabled: enabled },
      this.options.homeDir,
      this.options.guardConfigPath,
    );
    this.log(`Vigil 无窗防乱推护栏已${enabled ? '开启' : '关闭'}（已落盘 guard-config.json）`);
  }

  setAgyIslandQuestionReplyEnabled(enabled: boolean): void {
    const hasIsolatedGuardTarget =
      nonEmpty(this.options.homeDir) !== undefined ||
      nonEmpty(this.options.guardConfigPath) !== undefined;
    const shouldPersist =
      hasIsolatedGuardTarget ||
      (process.env['VITEST'] !== 'true' && process.env['NODE_ENV'] !== 'test');
    if (shouldPersist) {
      persistGuardConfigFieldsSync(
        { agyIslandQuestionReplyEnabled: enabled },
        this.options.homeDir,
        this.options.guardConfigPath,
      );
      this.log(
        `AGY 灵动岛问答接管已${enabled ? '开启' : '关闭（交回 AGY 原生弹窗）'}（已落盘 guard-config.json）`,
      );
    } else {
      this.log(`AGY 灵动岛问答接管已${enabled ? '开启' : '关闭（交回 AGY 原生弹窗）'}`);
    }
  }

  setSteeringAutonomyMode(mode: 'observe' | 'assist' | 'autopilot'): void {
    const hasIsolatedGuardTarget =
      nonEmpty(this.options.homeDir) !== undefined ||
      nonEmpty(this.options.guardConfigPath) !== undefined;
    if (
      hasIsolatedGuardTarget ||
      (process.env['VITEST'] !== 'true' && process.env['NODE_ENV'] !== 'test')
    ) {
      persistGuardConfigFieldsSync(
        { steeringAutonomyMode: mode },
        this.options.homeDir,
        this.options.guardConfigPath,
      );
      this.log(`Vigil 全局托管档位已切换为 ${mode}（已落盘 guard-config.json）`);
    } else {
      this.log(`Vigil 全局托管档位已切换为 ${mode}`);
    }
    this.broadcastImmuneAuditSummary();
  }

  setImmuneRuleModes(
    modes: Partial<ImmuneRuleModeMap> & {
      readonly shadow_code_redline_stop?: 'shadow' | 'soft_block';
    },
  ): void {
    const hasIsolatedGuardTarget =
      nonEmpty(this.options.homeDir) !== undefined ||
      nonEmpty(this.options.guardConfigPath) !== undefined;
    if (
      hasIsolatedGuardTarget ||
      (process.env['VITEST'] !== 'true' && process.env['NODE_ENV'] !== 'test')
    ) {
      persistGuardConfigFieldsSync(
        { immuneRuleModes: modes },
        this.options.homeDir,
        this.options.guardConfigPath,
      );
      this.log('Vigil 运行时免疫规则模式已更新（已落盘 guard-config.json）');
    } else {
      this.log('Vigil 运行时免疫规则模式已更新');
    }
    this.broadcastImmuneAuditSummary();
  }

  setTrustedProjects(projects: readonly string[]): void {
    const hasIsolatedGuardTarget =
      nonEmpty(this.options.homeDir) !== undefined ||
      nonEmpty(this.options.guardConfigPath) !== undefined;
    if (
      hasIsolatedGuardTarget ||
      (process.env['VITEST'] !== 'true' && process.env['NODE_ENV'] !== 'test')
    ) {
      persistGuardConfigFieldsSync(
        { trustedProjects: projects },
        this.options.homeDir,
        this.options.guardConfigPath,
      );
      this.log(`Vigil 信任项目白名单已更新（${projects.length} 项，已落盘 guard-config.json）`);
    } else {
      this.log(`Vigil 信任项目白名单已更新（${projects.length} 项）`);
    }
  }

  setDangerousCommandExcludeProjects(projects: readonly string[]): void {
    const hasIsolatedGuardTarget =
      nonEmpty(this.options.homeDir) !== undefined ||
      nonEmpty(this.options.guardConfigPath) !== undefined;
    if (
      hasIsolatedGuardTarget ||
      (process.env['VITEST'] !== 'true' && process.env['NODE_ENV'] !== 'test')
    ) {
      persistGuardConfigFieldsSync(
        { dangerousCommandExcludeProjects: projects },
        this.options.homeDir,
        this.options.guardConfigPath,
      );
      this.log(`Vigil 高危命令豁免项目已更新（${projects.length} 项，已落盘 guard-config.json）`);
    } else {
      this.log(`Vigil 高危命令豁免项目已更新（${projects.length} 项）`);
    }
  }

  setGitPushAndReleaseGuardEnabled(enabled: boolean): void {
    const hasIsolatedGuardTarget =
      nonEmpty(this.options.homeDir) !== undefined ||
      nonEmpty(this.options.guardConfigPath) !== undefined;
    if (
      hasIsolatedGuardTarget ||
      (process.env['VITEST'] !== 'true' && process.env['NODE_ENV'] !== 'test')
    ) {
      persistGuardConfigFieldsSync(
        { gitPushAndReleaseGuardEnabled: enabled },
        this.options.homeDir,
        this.options.guardConfigPath,
      );
      this.log(`Vigil 内置推送与发版门禁已${enabled ? '开启' : '关闭'}（已落盘 guard-config.json）`);
    } else {
      this.log(`Vigil 内置推送与发版门禁已${enabled ? '开启' : '关闭'}`);
    }
  }

  setGitPushAndReleaseExcludeProjects(projects: readonly string[]): void {
    const hasIsolatedGuardTarget =
      nonEmpty(this.options.homeDir) !== undefined ||
      nonEmpty(this.options.guardConfigPath) !== undefined;
    if (
      hasIsolatedGuardTarget ||
      (process.env['VITEST'] !== 'true' && process.env['NODE_ENV'] !== 'test')
    ) {
      persistGuardConfigFieldsSync(
        { gitPushAndReleaseExcludeProjects: projects },
        this.options.homeDir,
        this.options.guardConfigPath,
      );
      this.log(`Vigil 推送与发版门禁豁免项目已更新（${projects.length} 项，已落盘 guard-config.json）`);
    } else {
      this.log(`Vigil 推送与发版门禁豁免项目已更新（${projects.length} 项）`);
    }
  }

  private broadcastImmuneAuditSummary(): void {
    try {
      const summary = this.immuneTraceCoordinator.getAuditSummary(30);
      this.options.ipc.broadcast({
        type: 'immune_audit_summary_result',
        ok: true,
        summary,
        ts: this.now(),
      });
    } catch (error) {
      this.log(`broadcastImmuneAuditSummary failed: ${errorMessage(error)}`);
    }
  }

  setEfficiencyGuardConfig(patch: {
    readonly preventRepeatLargeReadEnabled?: boolean;
    readonly preventRunawayCommandEnabled?: boolean;
    readonly preventInteractiveHangEnabled?: boolean;
    readonly secretGuardEnabled?: boolean;
    readonly coldCacheAlertEnabled?: boolean;
    readonly cacheKeepaliveEnabled?: boolean;
    readonly cacheKeepaliveMaxPings?: number;
    readonly cacheKeepalivePauseOnBattery?: boolean;
    readonly cacheKeepaliveMinContextTokens?: number;
  }): void {
    const persistPatch = {
      ...(patch.preventRepeatLargeReadEnabled === undefined
        ? {}
        : { preventRepeatLargeReadEnabled: patch.preventRepeatLargeReadEnabled }),
      ...(patch.preventRunawayCommandEnabled === undefined
        ? {}
        : { preventRunawayCommandEnabled: patch.preventRunawayCommandEnabled }),
      ...(patch.preventInteractiveHangEnabled === undefined
        ? {}
        : { preventInteractiveHangEnabled: patch.preventInteractiveHangEnabled }),
      ...(patch.secretGuardEnabled === undefined
        ? {}
        : { secretGuardEnabled: patch.secretGuardEnabled }),
      ...(patch.coldCacheAlertEnabled === undefined
        ? {}
        : { coldCacheAlertEnabled: patch.coldCacheAlertEnabled }),
      ...(patch.cacheKeepaliveEnabled === undefined
        ? {}
        : { cacheKeepaliveEnabled: patch.cacheKeepaliveEnabled }),
      ...(patch.cacheKeepaliveMaxPings === undefined
        ? {}
        : { cacheKeepaliveMaxPings: patch.cacheKeepaliveMaxPings }),
      ...(patch.cacheKeepalivePauseOnBattery === undefined
        ? {}
        : { cacheKeepalivePauseOnBattery: patch.cacheKeepalivePauseOnBattery }),
      ...(patch.cacheKeepaliveMinContextTokens === undefined
        ? {}
        : { cacheKeepaliveMinContextTokens: patch.cacheKeepaliveMinContextTokens }),
    };

    const hasIsolatedGuardTarget =
      nonEmpty(this.options.homeDir) !== undefined ||
      nonEmpty(this.options.guardConfigPath) !== undefined;
    const shouldPersist =
      hasIsolatedGuardTarget ||
      (process.env['VITEST'] !== 'true' && process.env['NODE_ENV'] !== 'test');

    if (shouldPersist && Object.keys(persistPatch).length > 0) {
      persistGuardConfigFieldsSync(
        persistPatch,
        this.options.homeDir,
        this.options.guardConfigPath,
      );
    }

    const prevColdCache = this.coldCacheAlertEnabled;
    if (patch.coldCacheAlertEnabled !== undefined) {
      this.coldCacheAlertEnabled = patch.coldCacheAlertEnabled;
    }

    const hasKeepalivePatch =
      patch.cacheKeepaliveEnabled !== undefined ||
      patch.cacheKeepaliveMaxPings !== undefined ||
      patch.cacheKeepalivePauseOnBattery !== undefined ||
      patch.cacheKeepaliveMinContextTokens !== undefined;
    if (hasKeepalivePatch) {
      this.cacheKeepaliveCoordinator.updateConfig({
        ...(patch.cacheKeepaliveEnabled === undefined
          ? {}
          : { enabled: patch.cacheKeepaliveEnabled }),
        ...(patch.cacheKeepaliveMaxPings === undefined
          ? {}
          : { maxPingsPerIdleWindow: patch.cacheKeepaliveMaxPings }),
        ...(patch.cacheKeepalivePauseOnBattery === undefined
          ? {}
          : { pauseOnBattery: patch.cacheKeepalivePauseOnBattery }),
        ...(patch.cacheKeepaliveMinContextTokens === undefined
          ? {}
          : { minContextTokens: patch.cacheKeepaliveMinContextTokens }),
      });
    }

    const parts: string[] = [];
    if (patch.preventRepeatLargeReadEnabled !== undefined) {
      parts.push(`防重复读大文件=${patch.preventRepeatLargeReadEnabled ? '开' : '关'}`);
    }
    if (patch.preventRunawayCommandEnabled !== undefined) {
      parts.push(`防失控命令=${patch.preventRunawayCommandEnabled ? '开' : '关'}`);
    }
    if (patch.preventInteractiveHangEnabled !== undefined) {
      parts.push(`防挂死=${patch.preventInteractiveHangEnabled ? '开' : '关'}`);
    }
    if (patch.secretGuardEnabled !== undefined) {
      parts.push(`凭据防泄露=${patch.secretGuardEnabled ? '开' : '关'}`);
    }
    if (patch.coldCacheAlertEnabled !== undefined) {
      parts.push(`冷对话提醒=${patch.coldCacheAlertEnabled ? '开' : '关'}`);
    }
    if (patch.cacheKeepaliveEnabled !== undefined) {
      parts.push(`缓存保活=${patch.cacheKeepaliveEnabled ? '开' : '关'}`);
    }
    if (patch.cacheKeepaliveMaxPings !== undefined) {
      parts.push(`保活次数=${patch.cacheKeepaliveMaxPings}`);
    }
    if (patch.cacheKeepalivePauseOnBattery !== undefined) {
      parts.push(`电池暂停保活=${patch.cacheKeepalivePauseOnBattery ? '开' : '关'}`);
    }
    if (patch.cacheKeepaliveMinContextTokens !== undefined) {
      parts.push(`保活阈值=${patch.cacheKeepaliveMinContextTokens}`);
    }
    if (parts.length > 0) {
      this.log(
        `Vigil 防浪费护栏配置已更新：${parts.join('，')}${shouldPersist ? '（已落盘 guard-config.json）' : ''}`,
      );
    }

    if (patch.coldCacheAlertEnabled !== undefined && patch.coldCacheAlertEnabled !== prevColdCache) {
      this.broadcastSnapshot();
    }
  }

  private terminateStalledChildProcessSafe(
    cwd: string,
    sessionId?: string,
  ): number | undefined {
    const normSid = normalizeSessionId(sessionId);
    const cwdKey = normalizeCwdKey(cwd) || cwd;
    const record =
      normSid !== undefined
        ? this.records.get(normSid)
        : cwdKey.length > 0
          ? this.findBestRecordForCwd(cwdKey)
          : undefined;
    if (
      record === undefined ||
      record.liveState !== 'stalled' ||
      record.probeResult === undefined ||
      record.probeResult.verdict === 'not_found'
    ) {
      return undefined;
    }
    const pid = record.probeResult.pid;
    if (
      typeof pid !== 'number' ||
      !Number.isInteger(pid) ||
      pid <= 1 ||
      pid === process.pid ||
      !this.isPidAlive(pid)
    ) {
      return undefined;
    }
    try {
      // Strictly send SIGTERM only — never SIGKILL.
      process.kill(pid, 'SIGTERM');
      this.log(`${record.projectName} 已向确认卡死的子进程 PID ${pid} 发送 SIGTERM`);
      return pid;
    } catch {
      return undefined;
    }
  }

  private applyHeadlessSteeringDirective(req: {
    readonly cwd: string;
    readonly sessionId?: string;
    readonly mode: 'soft_inject' | 'hard_brake';
    readonly message: string;
    readonly attachments?: readonly string[];
  }): void {
    const steeringDir = this.resolveSteeringDir();
    const normSid = normalizeSessionId(req.sessionId);
    const summary = enqueueHeadlessSteeringSync({
      cwd: req.cwd,
      ...(normSid === undefined ? {} : { sessionId: normSid }),
      mode: req.mode,
      message: req.message,
      ...(req.attachments !== undefined && req.attachments.length > 0
        ? { attachments: req.attachments }
        : {}),
      nowMs: this.now(),
      steeringDir,
    });
    const cwdKey = normalizeCwdKey(req.cwd) || req.cwd;
    if (normSid !== undefined) {
      this.pendingSteeringBySessionId.set(normSid, summary);
      this.pendingSteeringCwdBySessionId.set(normSid, cwdKey);
    } else {
      this.pendingSteeringByCwd.set(cwdKey, summary);
    }
    const sidRecord = normSid !== undefined ? this.records.get(normSid) : undefined;
    const best = sidRecord ?? (cwdKey.length > 0 ? this.findBestRecordForCwd(cwdKey) : undefined);
    const isHeadless =
      isHeadlessOrchestratedWorkdir(req.cwd) || best?.externalTask !== undefined;
    recordLiveCorrectionBestEffort(
      {
        kind: 'manual_interrupt',
        agent: best?.agentType ?? (isHeadless ? 'headless' : 'interactive'),
        cwd: req.cwd,
        projectName: projectNameOf(req.cwd),
        title: isHeadless
          ? req.mode === 'hard_brake'
            ? '无窗紧急叫停'
            : '无窗实时纠偏'
          : req.mode === 'hard_brake'
            ? '紧急叫停'
            : '实时纠偏',
        reason: summary.message,
        ...(normSid !== undefined
          ? { sessionId: normSid }
          : best?.sessionId !== undefined
            ? { sessionId: best.sessionId }
            : {}),
      },
      this.resolveSmartFlowTraceDbPath(),
    );
    this.scheduleAsyncAssetCandidatesRefresh();
    if (nonEmpty(summary.message) !== undefined) {
      this.scheduleDebouncedLiveSemanticJudge();
    }
    this.broadcastSnapshot();
  }

  private findMostRecentActiveSession(): SessionRecord | undefined {
    const workspaces = this.focusFilter.focusMineOnly
      ? this.buildVisibleWorkspaces(false)
      : undefined;
    let bestBusy: SessionRecord | undefined;
    let bestActive: SessionRecord | undefined;
    for (const record of this.records.values()) {
      if (!record.isActive || record.draining || record.cwd.trim().length === 0) {
        continue;
      }
      if (this.focusFilter.focusMineOnly && !this.isSessionFocused(record, workspaces)) {
        continue;
      }
      if (isBusyState(record.liveState)) {
        if (bestBusy === undefined || record.lastActivityAt > bestBusy.lastActivityAt) {
          bestBusy = record;
        }
      } else if (bestActive === undefined || record.lastActivityAt > bestActive.lastActivityAt) {
        bestActive = record;
      }
    }
    return bestBusy ?? bestActive;
  }

  private async handleOrchestratorPostComment(req: {
    readonly requestId: string;
    readonly provider: string;
    readonly issueId: string;
    readonly cwd?: string;
    readonly content: string;
    readonly attachments?: readonly string[];
  }): Promise<HeadlessControlActionResult> {
    const bridge =
      this.orchestratorBridges.find(
        (candidate) =>
          candidate.provider === req.provider &&
          candidate.canHandle({
            provider: req.provider,
            ...(req.cwd === undefined ? {} : { cwd: req.cwd }),
            issueId: req.issueId,
          }),
      ) ?? this.orchestratorBridges.find((candidate) => candidate.provider === req.provider);
    if (bridge === undefined) {
      return {
        ok: false,
        summary: `未找到编排器适配器：${req.provider}`,
        error: 'UNSUPPORTED_PROVIDER',
      };
    }
    const workspaceId = this.resolveExternalTaskWorkspaceIdForComment(req.issueId, req.cwd);
    const result = await bridge.postFollowUpComment({
      provider: req.provider,
      issueId: req.issueId,
      content: req.content,
      ...(req.cwd === undefined ? {} : { cwd: req.cwd }),
      ...(workspaceId === undefined ? {} : { workspaceId }),
      ...(req.attachments === undefined || req.attachments.length === 0
        ? {}
        : { attachments: req.attachments }),
    });
    if (result.ok) {
      const cwdKey = req.cwd !== undefined ? normalizeCwdKey(req.cwd) : '';
      const best = cwdKey.length > 0 ? this.findBestRecordForCwd(cwdKey) : undefined;
      recordLiveCorrectionBestEffort(
        {
          kind: 'copy_steering',
          agent: best?.agentType ?? req.provider,
          ...(req.cwd === undefined ? {} : { cwd: req.cwd, projectName: projectNameOf(req.cwd) }),
          title: '无窗编排平台追评纠偏',
          detail: req.issueId,
          reason: req.content,
          ...(best?.sessionId === undefined ? {} : { sessionId: best.sessionId }),
        },
        this.resolveSmartFlowTraceDbPath(),
      );
      this.scheduleAsyncAssetCandidatesRefresh();
      if (nonEmpty(req.content) !== undefined) {
        this.scheduleDebouncedLiveSemanticJudge();
      }
    }
    return {
      ok: result.ok,
      summary: result.summary,
      ...(result.error === undefined ? {} : { error: result.error }),
    };
  }

  private resolveExternalTaskWorkspaceIdForComment(
    issueId: string,
    cwd?: string,
  ): string | undefined {
    const fromCwd = cwd !== undefined ? parseExternalTaskWorkdirPath(cwd)?.workspaceId : undefined;
    if (fromCwd !== undefined && fromCwd.length > 0) {
      return fromCwd;
    }
    const targetLower = issueId.trim().toLowerCase();
    if (targetLower.length === 0) {
      return undefined;
    }
    for (const record of this.records.values()) {
      const issue = record.externalTask;
      if (issue === undefined) {
        continue;
      }
      const matches =
        issue.issueId.toLowerCase() === targetLower ||
        issue.identifier?.toLowerCase() === targetLower ||
        issue.rootIssueId?.toLowerCase() === targetLower ||
        issue.rootIdentifier?.toLowerCase() === targetLower ||
        (issue.issueTree ?? []).some(
          (node) =>
            node.id.toLowerCase() === targetLower ||
            node.identifier.toLowerCase() === targetLower,
        );
      if (matches) {
        const wsId =
          nonEmpty(issue.workspaceId) ??
          nonEmpty(parseExternalTaskWorkdirPath(record.cwd)?.workspaceId);
        if (wsId !== undefined) {
          return wsId;
        }
      }
    }
    return undefined;
  }

  private resolveWaveCwd(ws: WorkspaceSummary, wave: WorkWave): string | undefined {
    const waveRecord = this.findRecord(wave.primarySessionId);
    return nonEmpty(waveRecord?.cwd) ?? nonEmpty(ws.cwd);
  }

  private resolveExternalTaskProviderMeta(
    task: ExternalTaskContext | undefined,
    workspaceId: string,
  ): { readonly provider: string; readonly providerLabel: string } {
    const provider =
      nonEmpty(task?.provider) ?? extractExternalTaskProviderFromWorkspaceId(workspaceId) ?? 'external';
    const providerLabel =
      nonEmpty(task?.providerLabel) ??
      nonEmpty(getExternalTaskProviderById(provider)?.providerLabel) ??
      '外部任务';
    return { provider, providerLabel };
  }

  private resolveExternalTaskCommentTargetByIdentifier(
    identifier: string,
    workspaces: readonly WorkspaceSummary[],
  ):
    | {
        readonly provider: string;
        readonly providerLabel: string;
        readonly issueId: string;
        readonly displayIdentifier: string;
        readonly cwd?: string;
      }
    | undefined {
    const targetLower = identifier.trim().toLowerCase();
    const targetUpper = identifier.trim().toUpperCase();
    const ordered = [
      ...workspaces.filter((ws) => this.isWorkspaceFocused(ws)),
      ...workspaces.filter((ws) => !this.isWorkspaceFocused(ws)),
    ];

    for (const ws of ordered) {
      for (const wave of ws.waves) {
        const waveTask = wave.externalTask;
        if (waveTask?.identifier?.trim().toLowerCase() === targetLower) {
          const cwd = this.resolveWaveCwd(ws, wave);
          const meta = this.resolveExternalTaskProviderMeta(waveTask, ws.id);
          return {
            ...meta,
            issueId: nonEmpty(waveTask.issueId) ?? targetUpper,
            displayIdentifier: nonEmpty(waveTask.identifier) ?? targetUpper,
            ...(cwd === undefined ? {} : { cwd }),
          };
        }
      }
      const req = ws.externalTaskRequirement;
      if (req?.identifier?.trim().toLowerCase() === targetLower) {
        const cwd = nonEmpty(ws.cwd);
        const meta = this.resolveExternalTaskProviderMeta(req, ws.id);
        return {
          ...meta,
          issueId: nonEmpty(req.issueId) ?? targetUpper,
          displayIdentifier: nonEmpty(req.identifier) ?? targetUpper,
          ...(cwd === undefined ? {} : { cwd }),
        };
      }
      if (req?.rootIdentifier?.trim().toLowerCase() === targetLower) {
        const cwd = nonEmpty(ws.cwd);
        const meta = this.resolveExternalTaskProviderMeta(req, ws.id);
        return {
          ...meta,
          issueId: nonEmpty(req.rootIssueId) ?? nonEmpty(req.issueId) ?? targetUpper,
          displayIdentifier: nonEmpty(req.rootIdentifier) ?? targetUpper,
          ...(cwd === undefined ? {} : { cwd }),
        };
      }
      for (const wave of ws.waves) {
        const waveTask = wave.externalTask;
        if (waveTask?.rootIdentifier?.trim().toLowerCase() === targetLower) {
          const cwd = this.resolveWaveCwd(ws, wave);
          const meta = this.resolveExternalTaskProviderMeta(waveTask, ws.id);
          return {
            ...meta,
            issueId: nonEmpty(waveTask.rootIssueId) ?? nonEmpty(waveTask.issueId) ?? targetUpper,
            displayIdentifier: nonEmpty(waveTask.rootIdentifier) ?? targetUpper,
            ...(cwd === undefined ? {} : { cwd }),
          };
        }
      }
      const treeMatch = req?.issueTree?.find(
        (node) => node.identifier.trim().toLowerCase() === targetLower,
      );
      if (treeMatch !== undefined) {
        const cwd = nonEmpty(ws.cwd);
        const meta = this.resolveExternalTaskProviderMeta(req, ws.id);
        return {
          ...meta,
          issueId: nonEmpty(treeMatch.id) ?? targetUpper,
          displayIdentifier: nonEmpty(treeMatch.identifier) ?? targetUpper,
          ...(cwd === undefined ? {} : { cwd }),
        };
      }
    }
    return undefined;
  }

  private resolveLatestFocusedExternalTaskTarget(
    workspaces: readonly WorkspaceSummary[],
  ):
    | {
        readonly provider: string;
        readonly providerLabel: string;
        readonly issueId: string;
        readonly displayIdentifier: string;
        readonly cwd?: string;
      }
    | undefined {
    for (const ws of workspaces) {
      if (!this.isWorkspaceFocused(ws)) {
        continue;
      }
      const waveWithTask = ws.waves.find((wave) => wave.externalTask !== undefined);
      const task = waveWithTask?.externalTask ?? ws.externalTaskRequirement;
      if (task === undefined) {
        continue;
      }
      const issueId =
        nonEmpty(task.issueId) ??
        nonEmpty(task.identifier) ??
        nonEmpty(task.rootIssueId) ??
        nonEmpty(task.rootIdentifier);
      if (issueId === undefined) {
        continue;
      }
      const displayIdentifier =
        nonEmpty(task.identifier) ?? nonEmpty(task.rootIdentifier) ?? issueId;
      const cwd =
        waveWithTask !== undefined ? this.resolveWaveCwd(ws, waveWithTask) : nonEmpty(ws.cwd);
      const meta = this.resolveExternalTaskProviderMeta(task, ws.id);
      return {
        ...meta,
        issueId,
        displayIdentifier,
        ...(cwd === undefined ? {} : { cwd }),
      };
    }
    return undefined;
  }

  private handleDingtalkCardDecision(event: DingtalkCardDecisionEvent): DingtalkCardDecisionAck {
    if (event.isTestCard === true) {
      return {
        applied: true,
        message: `测试按钮回调成功：已收到 ${event.action}`,
      };
    }

    const pending = this.interactions
      .getPendingInteractions()
      .find((item) => item.requestId === event.requestId);
    if (pending === undefined) {
      return {
        applied: false,
        message: '该审批已在桌面端处理，无需重复操作',
      };
    }

    if (event.action === 'hard_brake') {
      const targetCwd = nonEmpty(pending.cwd) ?? nonEmpty(event.cwd);
      if (targetCwd !== undefined) {
        this.applyHeadlessSteeringDirective({
          cwd: targetCwd,
          sessionId: pending.sessionId || event.sessionId,
          mode: 'hard_brake',
          message: event.reason,
        });
      }
      this.interactions.handleResponse({
        requestId: event.requestId,
        action: 'deny',
        reason: event.reason,
      });
      return {
        applied: true,
        message: '已下发紧急刹车指令并拒绝当前操作',
      };
    }

    this.interactions.handleResponse({
      requestId: event.requestId,
      action: event.action,
      reason: event.reason,
    });
    return {
      applied: true,
      message: event.action === 'allow' ? '已远程允许本次执行' : '已远程拒绝本次操作',
    };
  }

  private async handleDingtalkInboundMessage(event: DingtalkInboundMessageEvent): Promise<void> {
    const text = event.text.trim();
    const lower = text.toLowerCase();
    const targetUserIds = this.notifyCoordinator.getConfig().dingtalkStream?.targetUserIds ?? [];
    const isBindOrTest =
      lower === '绑定' ||
      lower === 'bind' ||
      lower === '测试' ||
      lower === 'test' ||
      (event.conversationType === '1' && targetUserIds.length === 0);

    if (isBindOrTest) {
      const staffId = nonEmpty(event.senderStaffId);
      if (staffId !== undefined) {
        this.notifyCoordinator.bindDingtalkUser(staffId);
      }
      const webhook = nonEmpty(event.sessionWebhook);
      if (webhook !== undefined) {
        const nickSuffix =
          nonEmpty(event.senderNick) !== undefined ? `（${event.senderNick!.trim()}）` : '';
        await this.notifyCoordinator.replyDingtalkMessage(
          webhook,
          `已绑定钉钉账号${nickSuffix}，正在推送互动测试卡片，请点击按钮验收审批回调。`,
        );
      }
      const testRes = await this.notifyCoordinator.sendTestNotification('dingtalk_stream');
      if (!testRes.ok) {
        this.log(`钉钉互动测试卡片发送失败：${testRes.summary}`);
        if (webhook !== undefined) {
          await this.notifyCoordinator.replyDingtalkMessage(
            webhook,
            `互动测试卡片发送失败：${testRes.summary}`,
          );
        }
      }
      return;
    }

    if (text.length === 0) {
      return;
    }

    const webhook = nonEmpty(event.sessionWebhook);
    const workspaces = this.buildVisibleWorkspaces(false);

    const explicitMatch = DINGTALK_EXPLICIT_ISSUE_COMMENT_RE.exec(text);
    if (explicitMatch !== null) {
      const identifier = explicitMatch[1]!.trim();
      const content = explicitMatch[2]!.trim();
      const target = this.resolveExternalTaskCommentTargetByIdentifier(identifier, workspaces);
      if (target === undefined) {
        if (webhook !== undefined) {
          await this.notifyCoordinator.replyDingtalkMessage(
            webhook,
            `未在当前工作区中找到外部任务（${identifier.toUpperCase()}），评论未发送。`,
          );
        }
        return;
      }
      const result = await this.handleOrchestratorPostComment({
        requestId: `dt-comment-${this.now()}`,
        provider: target.provider,
        issueId: target.issueId,
        ...(target.cwd === undefined ? {} : { cwd: target.cwd }),
        content,
      });
      if (webhook !== undefined) {
        await this.notifyCoordinator.replyDingtalkMessage(
          webhook,
          result.ok
            ? `已将评论回写到 ${target.providerLabel}（${target.displayIdentifier}），正在唤醒返工。`
            : `回写 ${target.providerLabel}（${target.displayIdentifier}）评论失败：${result.error ?? result.summary}`,
        );
      }
      return;
    }

    const quickMatch = DINGTALK_QUICK_COMMENT_RE.exec(text);
    if (quickMatch !== null) {
      const content = quickMatch[1]!.trim();
      const target = this.resolveLatestFocusedExternalTaskTarget(workspaces);
      if (target === undefined) {
        if (webhook !== undefined) {
          await this.notifyCoordinator.replyDingtalkMessage(
            webhook,
            '当前没有可回写评论的外部任务。',
          );
        }
        return;
      }
      const result = await this.handleOrchestratorPostComment({
        requestId: `dt-comment-${this.now()}`,
        provider: target.provider,
        issueId: target.issueId,
        ...(target.cwd === undefined ? {} : { cwd: target.cwd }),
        content,
      });
      if (webhook !== undefined) {
        await this.notifyCoordinator.replyDingtalkMessage(
          webhook,
          result.ok
            ? `已将评论回写到 ${target.providerLabel}（${target.displayIdentifier}），正在唤醒返工。`
            : `回写 ${target.providerLabel}（${target.displayIdentifier}）评论失败：${result.error ?? result.summary}`,
        );
      }
      return;
    }

    const active = this.findMostRecentActiveSession();
    if (active === undefined) {
      if (webhook !== undefined) {
        const latestExternalTask = this.resolveLatestFocusedExternalTaskTarget(workspaces);
        const replyText =
          latestExternalTask !== undefined
            ? `当前没有运行中的本机会话。如需回写评论唤醒 ${latestExternalTask.providerLabel}（如 ${latestExternalTask.displayIdentifier}），请回复「回评 你的说明」或「${latestExternalTask.displayIdentifier} 你的说明」。`
            : '当前没有活跃的运行中 Agent 会话，指令未下发。';
        await this.notifyCoordinator.replyDingtalkMessage(webhook, replyText);
      }
      return;
    }

    const isStop = lower === '急停' || lower === '停' || lower === 'stop';
    if (isStop) {
      this.applyHeadlessSteeringDirective({
        cwd: active.cwd,
        sessionId: active.sessionId,
        mode: 'hard_brake',
        message: '钉钉指令触发紧急刹车，立即停止当前操作',
      });
      if (webhook !== undefined) {
        await this.notifyCoordinator.replyDingtalkMessage(
          webhook,
          `已向「${active.projectName}」（${active.agentType}）下发紧急刹车（hard_brake），将在下次工具调用拦截生效。`,
        );
      }
      return;
    }

    this.applyHeadlessSteeringDirective({
      cwd: active.cwd,
      sessionId: active.sessionId,
      mode: 'soft_inject',
      message: text,
    });
    if (webhook !== undefined) {
      await this.notifyCoordinator.replyDingtalkMessage(
        webhook,
        `已向「${active.projectName}」（${active.agentType}）下发实时纠偏（soft_inject），将在下次工具调用注入模型。`,
      );
    }
  }

  private clearPendingSteeringForSession(cwd: string, sessionId?: string): boolean {
    const steeringDir = this.resolveSteeringDir();
    const normSid = normalizeSessionId(sessionId);
    const removed = clearHeadlessSteeringSync(cwd, {
      steeringDir,
      ...(normSid === undefined ? {} : { sessionId: normSid }),
    });
    if (normSid !== undefined) {
      this.pendingSteeringBySessionId.delete(normSid);
      this.pendingSteeringCwdBySessionId.delete(normSid);
    } else {
      const cwdKey = normalizeCwdKey(cwd) || cwd;
      this.pendingSteeringByCwd.delete(cwdKey);
    }
    return removed;
  }

  forceSettleSession(req: {
    readonly requestId: string;
    readonly cwd: string;
    readonly sessionId?: string;
    readonly reason?: string;
  }): HeadlessControlActionResult {
    const trimmedSid = nonEmpty(req.sessionId);
    const normReqCwd = normalizeCwdKey(req.cwd);
    const matched: SessionRecord[] = [];
    if (trimmedSid !== undefined) {
      for (const record of this.records.values()) {
        if (
          record.sessionId === trimmedSid ||
          record.key === trimmedSid ||
          record.aliases.has(trimmedSid)
        ) {
          matched.push(record);
        }
      }
    } else if (normReqCwd.length > 0) {
      for (const record of this.records.values()) {
        if (
          normalizeCwdKey(record.cwd) === normReqCwd &&
          (record.isActive || isBusyState(record.liveState))
        ) {
          matched.push(record);
        }
      }
    }

    let settledCount = 0;
    const clearedSessionIds = new Set<string>();
    const cleanReason = nonEmpty(req.reason);
    for (const record of matched) {
      if (record.isActive || isBusyState(record.liveState)) {
        const wasBusy = isBusyState(record.liveState);
        record.liveState = 'idle';
        record.isActive = false;
        this.retireOrphanExecutionState(record);
        this.trace('session_force_settled', {
          sessionId: record.sessionId,
          project: record.projectName,
          requestId: req.requestId,
          ...(cleanReason === undefined ? {} : { reason: cleanReason }),
          wasBusy,
        });
        this.broadcastUpdate(record);
        this.notifySessionSettled(wasBusy, record);
        settledCount += 1;
      }
      if (trimmedSid === undefined && nonEmpty(record.sessionId) !== undefined) {
        this.clearPendingSteeringForSession(record.cwd, record.sessionId);
        clearedSessionIds.add(record.sessionId);
      }
    }

    // 无条件清空 (cwd, sessionId) 对应的本地 steering 文件与内存排队状态
    this.clearPendingSteeringForSession(req.cwd, trimmedSid);
    if (trimmedSid !== undefined) {
      for (const record of matched) {
        if (record.sessionId !== trimmedSid && !clearedSessionIds.has(record.sessionId)) {
          this.clearPendingSteeringForSession(record.cwd, record.sessionId);
        }
      }
    }
    this.broadcastSnapshot();

    return {
      ok: true,
      summary:
        settledCount > 0
          ? '已手动结束本地运行态并清空排队指令'
          : '该任务当前未在运行，已清理排队指令',
    };
  }

  private resolveSteeringDir(): string {
    if (this.options.steeringDir !== undefined) {
      return this.options.steeringDir;
    }
    if (this.options.homeDir !== undefined) {
      return join(this.options.homeDir, '.agentpulse', 'steering');
    }
    return defaultSteeringDir();
  }

  private getEffectivePendingSteeringMaps(): {
    readonly pendingSteeringByCwd: ReadonlyMap<string, PendingHeadlessSteeringSummary>;
    readonly pendingSteeringBySessionId: ReadonlyMap<string, PendingHeadlessSteeringSummary>;
  } {
    if (this.pendingSteeringByCwd.size === 0 && this.pendingSteeringBySessionId.size === 0) {
      return {
        pendingSteeringByCwd: this.pendingSteeringByCwd,
        pendingSteeringBySessionId: this.pendingSteeringBySessionId,
      };
    }
    const steeringDir = this.resolveSteeringDir();
    const nowMs = this.now();
    for (const [cwdKey] of this.pendingSteeringByCwd) {
      const latest = peekHeadlessSteeringSync(cwdKey, { nowMs, steeringDir });
      if (latest === undefined) {
        this.pendingSteeringByCwd.delete(cwdKey);
      } else {
        this.pendingSteeringByCwd.set(cwdKey, latest);
      }
    }
    for (const [sid] of this.pendingSteeringBySessionId) {
      const cwdKey = this.pendingSteeringCwdBySessionId.get(sid);
      if (cwdKey === undefined) {
        this.pendingSteeringBySessionId.delete(sid);
        continue;
      }
      const latest = peekHeadlessSteeringSync(cwdKey, {
        nowMs,
        steeringDir,
        sessionId: sid,
        fallbackToCwdWildcard: false,
      });
      if (latest === undefined) {
        this.pendingSteeringBySessionId.delete(sid);
        this.pendingSteeringCwdBySessionId.delete(sid);
      } else {
        this.pendingSteeringBySessionId.set(sid, latest);
      }
    }
    return {
      pendingSteeringByCwd: this.pendingSteeringByCwd,
      pendingSteeringBySessionId: this.pendingSteeringBySessionId,
    };
  }

  isRuntimeGuardrailHintsEnabled(): boolean {
    return this.runtimeGuardrailHintsEnabled;
  }

  handleBeacon(event: BeaconEvent): RuntimeGuardrailHint | undefined {
    if (this.options.isSourceMonitoringEnabled !== undefined) {
      const sourceId = normalizeManagedSourceId(event.agentType);
      if (sourceId !== undefined && !this.options.isSourceMonitoringEnabled(sourceId)) {
        return undefined;
      }
    }
    if (event.synthetic === 'cache_keepalive') {
      this.cacheKeepaliveCoordinator.notifySyntheticBeacon(event);
      return undefined;
    }
    const sessionPath = nonEmpty(event.sessionPath);
    const isCodexDesktopThread = event.sessionId.startsWith(CODEX_APP_SESSION_PREFIX);
    // Ignore ephemeral `--no-session` background scripts that only fire session_start/session_end
    // without a backing JSONL file — otherwise cron-like Pi jobs flood the notch with ghost tabs.
    if (
      sessionPath === undefined &&
      !(isCodexDesktopThread && event.kind === 'session_start') &&
      (event.kind === 'session_start' || event.kind === 'session_end') &&
      this.findBySessionId(event.sessionId) === undefined
    ) {
      if (event.kind === 'session_end') {
        this.interactions.resolveOrphanForActivity({
          sessionId: event.sessionId,
          ...(event.agentId === undefined ? {} : { agentId: event.agentId }),
          ...(event.toolCallId === undefined ? {} : { toolUseId: event.toolCallId }),
          ...(event.toolName === undefined ? {} : { toolName: event.toolName }),
          eventKind: event.kind,
        });
      }
      return undefined;
    }
    const record = this.ensureRecordForBeacon(event);
    const eventAgentId = nonEmpty(event.agentId);
    const isSubagentBeaconOnParent =
      eventAgentId !== undefined &&
      record.sessionId !== eventAgentId &&
      !record.aliases.has(eventAgentId);
    if (
      !isSubagentBeaconOnParent &&
      event.kind === 'session_end' &&
      record.facts.length === 0 &&
      record.hasSeenRealActivity !== true
    ) {
      this.interactions.resolveOrphanForActivity({
        sessionId: event.sessionId,
        ...(event.agentId === undefined ? {} : { agentId: event.agentId }),
        ...(event.toolCallId === undefined ? {} : { toolUseId: event.toolCallId }),
        ...(event.toolName === undefined ? {} : { toolName: event.toolName }),
        eventKind: event.kind,
      });
      this.removeRecord(record);
      return undefined;
    }
    if (
      event.kind === 'user_prompt_submit' ||
      event.kind === 'tool_start' ||
      event.kind === 'tool_end' ||
      event.kind === 'ui_prompt_start' ||
      event.kind === 'ui_prompt_end' ||
      event.kind === 'plan_updated' ||
      event.kind === 'compact_start' ||
      event.kind === 'compact_end'
    ) {
      record.hasSeenRealActivity = true;
    }
    const wasBusy = isBusyState(record.liveState);
    const prevStalePiBeacon = this.isSessionPiBeaconStale(record);
    if (sessionPath !== undefined) {
      if (!isSubagentBeaconOnParent || record.sourcePath === undefined) {
        record.sourcePath = sessionPath;
        this.bySourcePath.set(sessionPath, record.key);
        this.reconcileUnresolvedParentLinks(record);
      }
      void this.watchFile(sessionPath);
    }
    if (!isSubagentBeaconOnParent) {
      const beaconCwd = nonEmpty(event.cwd);
      if (beaconCwd !== undefined) {
        record.cwd = beaconCwd;
        record.projectName = projectNameOf(beaconCwd);
      }
      if (
        nonEmpty(event.agentType) !== undefined &&
        (isKnownAgentType(event.agentType) || !isKnownAgentType(record.agentType))
      ) {
        record.agentType = event.agentType;
      }
      if (nonEmpty(event.parentSessionId) !== undefined) {
        this.assignParentSession(record, event.parentSessionId);
      }
      if (nonEmpty(event.subagentType) !== undefined) {
        record.subagentType = event.subagentType;
      }
      if (event.terminal !== undefined) {
        const changed = !terminalHintsEqual(record.terminal, event.terminal);
        record.terminal = event.terminal;
        if (changed) {
          this.scheduleRuntimeStateSave();
        }
      }
      if (event.agentType === 'pi') {
        if (event.kind === 'session_end') {
          record.piBeaconSeenViaSocket = false;
          record.piBeaconFingerprint = undefined;
        } else {
          record.piBeaconSeenViaSocket = true;
          record.piBeaconFingerprint = nonEmpty(event.beaconFingerprint);
        }
      }
      record.beaconDriven = true;
    }

    record.lastActivityAt = Math.max(event.ts, record.lastActivityAt);
    if (!isSubagentBeaconOnParent) {
      this.applyBeaconState(record, event);
      if (event.kind === 'user_prompt_submit' || event.kind === 'session_start') {
        const effectiveCwd = nonEmpty(event.cwd) ?? nonEmpty(record.cwd);
        if (effectiveCwd !== undefined && this.checkpointTracker !== undefined) {
          const preWaveId = isOrchestratorAgent(record.agentType)
            ? `wave:orchestrated:${record.sessionId}:latest`
            : `wave:single:${record.sessionId}:latest`;
          const factRange = this.buildFactRangeForRecord(record);
          this.checkpointTracker.ensureCheckpoint(effectiveCwd, preWaveId, {
            sessionId: record.sessionId,
            ...(factRange !== undefined ? { factRange } : {}),
          });
        }
      }
      if (event.kind === 'compact_start') {
        const effectiveCwd = nonEmpty(event.cwd) ?? nonEmpty(record.cwd);
        if (effectiveCwd !== undefined) {
          const contextFillRatio =
            record.engine.getProjection().hygieneTelemetry?.contextFillRatio;
          this.triggerAutoFlightAnchor({
            record,
            cwd: effectiveCwd,
            sessionId: record.sessionId,
            anchorKind: 'pre_compact',
            label: buildFlightAnchorLabel('pre_compact', {
              ...(contextFillRatio !== undefined ? { contextFillRatio } : {}),
            }),
            dedupeUnchangedTree: true,
          });
        }
      }
      if (event.kind === 'compact_end' || event.kind === 'compact_skipped') {
        this.handleCompactionBeaconEvent(record, event, sessionPath);
      }
    }
    if (event.kind === 'plan_updated' && event.planSteps !== undefined && event.planSteps.length > 0) {
      let factId = `beacon-plan:${record.sessionId}:${event.ts}`;
      if (record.engine.getFactById(factId) !== undefined) {
        let seq = 1;
        while (record.engine.getFactById(`${factId}:${seq}`) !== undefined) {
          seq += 1;
        }
        factId = `${factId}:${seq}`;
      }
      const planFact: PlanUpdatedFact = {
        kind: 'plan_updated',
        id: factId,
        parentId: null,
        ts: event.ts,
        steps: event.planSteps,
        sourceTool: 'update_steps',
      };
      record.engine.append(planFact);
      this.syncChecklistLedgerForRecord(record, record.engine.getProjection().checklistLedger);
    }
    if (
      event.kind === 'tool_end' ||
      event.kind === 'agent_settled' ||
      event.kind === 'user_prompt_submit' ||
      event.kind === 'session_end'
    ) {
      this.interactions.resolveOrphanForActivity({
        sessionId: event.sessionId,
        ...(event.agentId === undefined ? {} : { agentId: event.agentId }),
        ...(event.toolCallId === undefined ? {} : { toolUseId: event.toolCallId }),
        ...(event.toolName === undefined ? {} : { toolName: event.toolName }),
        eventKind: event.kind,
      });
    }
    this.syncExternalTaskContext(record);
    const stalePiBeaconChanged = prevStalePiBeacon !== this.isSessionPiBeaconStale(record);
    this.broadcastUpdate(record);
    if (stalePiBeaconChanged && this.broadcastDebounceMs > 0 && this.started) {
      this.flushPendingBroadcasts();
    }
    this.observeGitForRecord(record, wasBusy);
    const observerWorkspaces = this.buildObserverWorkspacesForRecord(record, false);
    this.observePolicyForRecord(record, wasBusy, false, observerWorkspaces);
    this.observeCheckpointForRecord(record, observerWorkspaces);
    this.refreshSilentRiskForRecord(record, false, observerWorkspaces);
    this.observeExternalTaskForRecord(record);
    this.notifySessionSettled(wasBusy, record);
    if (event.kind === 'tool_start' && event.requiresSafetyCheckpoint === true) {
      const checkpointCwd = nonEmpty(event.cwd) ?? nonEmpty(record.cwd);
      if (checkpointCwd !== undefined && this.checkpointTracker !== undefined) {
        const ruleLabel = nonEmpty(event.promptMessage);
        this.triggerAutoFlightAnchor({
          record,
          cwd: checkpointCwd,
          sessionId: event.sessionId,
          anchorKind: 'pre_immune_action',
          label: buildFlightAnchorLabel('pre_immune_action', {
            ...(ruleLabel !== undefined ? { ruleLabel } : {}),
          }),
          dedupeUnchangedTree: false,
        });
      }
    }
    const hint = this.trackAndEvaluateRuntimeGuardrailHint(record, event);
    if (event.kind === 'tool_start' || event.kind === 'tool_end') {
      this.maybeSyncActivePeerMutationsCache();
    }
    return hint;
  }

  private trackAndEvaluateRuntimeGuardrailHint(
    record: SessionRecord,
    event: BeaconEvent,
  ): RuntimeGuardrailHint | undefined {
    const now = Number.isFinite(event.ts) && event.ts > 0 ? event.ts : this.now();
    const effectiveCwd = nonEmpty(event.cwd) ?? record.cwd;
    const isMutating =
      event.kind === 'tool_start' && isFileMutationToolName(event.toolName ?? '');
    const normTargetPath =
      event.kind === 'tool_start'
        ? normalizePathKey(effectiveCwd, event.targetPath)
        : undefined;

    if (isMutating && normTargetPath !== undefined) {
      this.recordFileTouch(normTargetPath, event.sessionId, event.agentType, now);
    }

    if (event.kind === 'tool_end') {
      this.interactions.recordApprovedToolOutcome({
        sessionId: event.sessionId,
        ...(event.toolCallId === undefined ? {} : { toolUseId: event.toolCallId }),
        ...(event.toolName === undefined ? {} : { toolName: event.toolName }),
        isError: event.isError === true,
        ...(event.errorMessage === undefined ? {} : { errorMessage: event.errorMessage }),
        nowMs: now,
      });
      if (event.isError === true) {
        const prev = this.sessionErrorStreaks.get(event.sessionId);
        const nextCount =
          prev !== undefined && now - prev.lastTs <= ERROR_STREAK_WINDOW_MS ? prev.count + 1 : 1;
        this.setSessionErrorStreak(event.sessionId, { count: nextCount, lastTs: now });
      } else {
        this.setSessionErrorStreak(event.sessionId, { count: 0, lastTs: now });
      }
    }

    if (!this.runtimeGuardrailHintsEnabled) {
      return undefined;
    }

    // Gate 1: file_conflict on mutating PreToolUse (tool_start) with non-empty targetPath
    if (isMutating && normTargetPath !== undefined) {
      const conflicting = this.findConflictingBusySession(
        record,
        event.sessionId,
        normTargetPath,
        now,
      );
      if (conflicting !== undefined) {
        const cooldownKey = `file_conflict::${event.sessionId}::${normTargetPath}`;
        const lastHintTs = this.hintCooldowns.get(cooldownKey);
        if (lastHintTs === undefined || now - lastHintTs >= FILE_CONFLICT_WINDOW_MS) {
          this.setHintCooldown(cooldownKey, now);
          const fileBase = basename(normTargetPath) || normTargetPath;
          return {
            kind: 'file_conflict',
            message: clipSingleLineHint(
              `[Vigil 并发协同提醒] 另一个活跃会话（${conflicting.agentType}）正在修改 ${fileBase}，请先确认修改边界避免覆盖。`,
            ),
          };
        }
      }
    }

    // Gate 1.5: file_hint on read/mutate tool_start with non-empty targetPath
    // 仅在依赖 Daemon IPC 递纸条的宿主（Pi）启用，避免与 Claude/WorkBuddy/Codex/AGY/Copilot 本地同步 Hook 双重消费配额
    const gate15Source = normalizeManagedSourceId(record.agentType);
    if (event.kind === 'tool_start' && normTargetPath !== undefined && gate15Source === 'pi') {
      const homeDir = nonEmpty(this.options.homeDir);
      const vigilRoot = nonEmpty(this.options.vigilRoot);
      const guardConfigPath = nonEmpty(this.options.guardConfigPath);
      const policyDbPath = this.resolveSmartFlowTraceDbPath();
      const fileHintRes = evaluateFileHintPreToolGuard({
        agent: record.agentType,
        sessionId: event.sessionId,
        cwd: effectiveCwd,
        toolName: event.toolName ?? 'read',
        targetPathsOverride: [normTargetPath],
        nowMs: now,
        enabledOverride: this.runtimeGuardrailHintsEnabled,
        ...(homeDir === undefined ? {} : { homeDir }),
        ...(vigilRoot === undefined ? {} : { vigilRoot }),
        ...(guardConfigPath === undefined ? {} : { guardConfigPath }),
        ...(policyDbPath === undefined ? {} : { policyDbPath }),
      });
      if (fileHintRes.matched && fileHintRes.additionalContext !== undefined) {
        return {
          kind: 'file_hint',
          message: fileHintRes.additionalContext,
        };
      }
    }

    // Gate 2: trap_recall on repeated error tool_end (isError === true)
    if (event.kind === 'tool_end' && event.isError === true) {
      const streak = this.sessionErrorStreaks.get(event.sessionId);
      if (streak === undefined || streak.count < 2) {
        return undefined;
      }
      const cwdKey = normalizeCwdKey(nonEmpty(event.cwd) ?? record.cwd);
      if (cwdKey.length === 0) {
        return undefined;
      }
      const trapInput = this.trapTracker?.getHistoricalTrapMap().get(cwdKey);
      const trap = trapInput?.match;
      if (trap === undefined) {
        return undefined;
      }
      const fixText = nonEmpty(trap.fixSummary) ?? nonEmpty(trap.fixCommand);
      if (fixText === undefined) {
        return undefined;
      }
      const cooldownKey = `trap_recall::${event.sessionId}::${trap.fingerprint}`;
      const lastHintTs = this.hintCooldowns.get(cooldownKey);
      if (lastHintTs !== undefined && now - lastHintTs < TRAP_RECALL_COOLDOWN_MS) {
        return undefined;
      }
      this.setHintCooldown(cooldownKey, now);
      let message = `[Vigil 历史避坑召回] 本项目曾遇同类报错，历史验证修复思路：${collapse(fixText)}`;
      const editedFiles = (trap.editedFiles ?? [])
        .map((file) => file.trim())
        .filter((file) => file.length > 0);
      if (editedFiles.length > 0) {
        const suffix = `（涉及 ${editedFiles.slice(0, 3).join('、')}）`;
        if (message.length + suffix.length <= MAX_RUNTIME_HINT_CHARS) {
          message = `${message}${suffix}`;
        }
      }
      return {
        kind: 'trap_recall',
        message: clipSingleLineHint(message),
      };
    }

    return undefined;
  }

  private pruneHintCooldowns(now: number): void {
    if (this.hintCooldowns.size === 0) {
      return;
    }
    for (const [key, ts] of this.hintCooldowns) {
      if (now - ts > HINT_COOLDOWN_TTL_MS) {
        this.hintCooldowns.delete(key);
      }
    }
  }

  private prunePendingCompactionEnrichments(now: number): void {
    if (this.pendingCompactionEnrichments.size === 0) {
      return;
    }
    const cutoff = now - LiveDaemon.PENDING_COMPACTION_ENRICHMENT_TTL_MS;
    for (const [sessionId, queue] of this.pendingCompactionEnrichments) {
      const fresh = queue.filter((item) => item.beaconTs >= cutoff);
      if (fresh.length === 0) {
        this.pendingCompactionEnrichments.delete(sessionId);
      } else if (fresh.length !== queue.length) {
        this.pendingCompactionEnrichments.set(sessionId, fresh);
      }
    }
  }

  private pruneBoundedMapPreservingActive<V>(
    map: Map<string, V>,
    maxEntries: number,
    activeKeys: ReadonlySet<string>,
  ): void {
    if (map.size <= maxEntries) {
      return;
    }
    for (const key of map.keys()) {
      if (map.size <= maxEntries) {
        break;
      }
      if (!activeKeys.has(key)) {
        map.delete(key);
      }
    }
  }

  private pruneBoundedSessionMaps(): void {
    const cap = LiveDaemon.MAX_BOUNDED_SESSION_MAP_ENTRIES;
    if (
      this.sessionTitles.size <= cap &&
      this.recordedSubagentKills.size <= cap &&
      this.recordedKillAllByParent.size <= cap &&
      this.restoredRuntimeSessions.size <= cap
    ) {
      return;
    }
    const activeKeys = new Set<string>();
    for (const record of this.records.values()) {
      activeKeys.add(record.key);
      activeKeys.add(record.sessionId);
      for (const alias of record.aliases) {
        activeKeys.add(alias);
      }
      const parentId = nonEmpty(record.parentSessionId);
      if (parentId !== undefined) {
        activeKeys.add(parentId);
      }
    }
    this.pruneBoundedMapPreservingActive(this.sessionTitles, cap, activeKeys);
    this.pruneBoundedMapPreservingActive(this.recordedSubagentKills, cap, activeKeys);
    this.pruneBoundedMapPreservingActive(this.recordedKillAllByParent, cap, activeKeys);
    this.pruneBoundedMapPreservingActive(this.restoredRuntimeSessions, cap, activeKeys);
  }

  private setHintCooldown(key: string, now: number): void {
    if (this.hintCooldowns.size > HINT_COOLDOWN_PRUNE_THRESHOLD) {
      this.pruneHintCooldowns(now);
    }
    this.hintCooldowns.set(key, now);
  }

  private recordFileTouch(
    normPath: string,
    sessionId: string,
    agentType: string,
    now: number,
  ): void {
    for (const [pathKey, list] of this.recentFileTouches) {
      const fresh = list.filter((entry) => now - entry.ts <= FILE_CONFLICT_WINDOW_MS);
      if (fresh.length === 0) {
        this.recentFileTouches.delete(pathKey);
      } else if (fresh.length !== list.length) {
        this.recentFileTouches.set(pathKey, fresh);
      }
    }
    const current = this.recentFileTouches.get(normPath) ?? [];
    const updated = current.filter((entry) => entry.sessionId !== sessionId);
    updated.push({ sessionId, agentType, ts: now });
    this.recentFileTouches.set(normPath, updated);
  }

  private isSessionAncestor(ancestor: SessionRecord, descendant: SessionRecord): boolean {
    if (
      ancestor.key === descendant.key ||
      ancestor.sessionId === descendant.sessionId ||
      ancestor.aliases.has(descendant.sessionId)
    ) {
      return false;
    }
    const visited = new Set<string>([descendant.key]);
    let current: SessionRecord | undefined = descendant;
    for (let depth = 0; depth < 16 && current !== undefined; depth += 1) {
      const parentId = nonEmpty(current.parentSessionId);
      if (parentId === undefined) {
        return false;
      }
      if (parentId === ancestor.sessionId || ancestor.aliases.has(parentId)) {
        return true;
      }
      const parent = this.findRecord(parentId);
      if (parent === undefined) {
        return false;
      }
      if (parent.key === ancestor.key) {
        return true;
      }
      if (visited.has(parent.key)) {
        return false;
      }
      visited.add(parent.key);
      current = parent;
    }
    return false;
  }

  private sessionStartedAt(record: SessionRecord): number | undefined {
    const projection = record.engine.getProjection();
    let earliest: number | undefined;
    const consider = (ts: number | undefined): void => {
      if (ts !== undefined && Number.isFinite(ts)) {
        earliest = earliest === undefined ? ts : Math.min(earliest, ts);
      }
    };
    for (const turn of projection.turns ?? []) {
      consider(turn.startedAt);
    }
    for (const episode of projection.episodes) {
      consider(episode.startedAt);
    }
    consider(record.activeTool?.startedAt);
    for (const fact of record.pendingToolCalls.values()) {
      consider(fact.ts);
    }
    consider(this.beaconFirstSeenAt.get(record.key));
    return earliest;
  }

  private latestFileMutationTs(record: SessionRecord, normPath: string): number | undefined {
    let latest: number | undefined;
    const consider = (ts: number | undefined): void => {
      if (ts !== undefined && Number.isFinite(ts)) {
        latest = latest === undefined ? ts : Math.max(latest, ts);
      }
    };

    const touches = this.recentFileTouches.get(normPath);
    if (touches !== undefined) {
      for (const entry of touches) {
        if (entry.sessionId === record.sessionId || record.aliases.has(entry.sessionId)) {
          consider(entry.ts);
        }
      }
    }

    if (record.activeTool !== undefined && isMutatingFileTool(record.activeTool.toolName)) {
      const activeTarget = resolvePendingTargetPath(record) ?? record.activeTool.detail;
      if (activeTarget !== undefined && normalizePathKey(record.cwd, activeTarget) === normPath) {
        consider(record.activeTool.startedAt);
      }
    }

    for (const fact of record.pendingToolCalls.values()) {
      if (
        (fact.category === 'mutate' || isMutatingFileTool(fact.tool)) &&
        fact.targetPath !== undefined &&
        normalizePathKey(record.cwd, fact.targetPath) === normPath
      ) {
        consider(fact.ts);
      }
    }

    const projection = record.engine.getProjection();
    const turns = projection.turns ?? [];
    const latestTurn = turns.length > 0 ? turns[turns.length - 1] : undefined;
    if (latestTurn?.fileLastMutatedAt !== undefined) {
      for (const [rawPath, ts] of Object.entries(latestTurn.fileLastMutatedAt)) {
        if (normalizePathKey(record.cwd, rawPath) === normPath) {
          consider(ts);
        }
      }
    } else if (latestTurn === undefined && projection.episodes.length > 0) {
      for (const episode of projection.episodes) {
        if (episode.fileLastMutatedAt !== undefined) {
          for (const [rawPath, ts] of Object.entries(episode.fileLastMutatedAt)) {
            if (normalizePathKey(record.cwd, rawPath) === normPath) {
              consider(ts);
            }
          }
        }
      }
    }

    return latest;
  }

  private findConflictingBusySession(
    currentRecord: SessionRecord,
    currentSessionId: string,
    normPath: string,
    now: number,
  ): SessionRecord | undefined {
    const currentStartedAt = this.sessionStartedAt(currentRecord);
    for (const other of this.records.values()) {
      if (
        other.key === currentRecord.key ||
        other.sessionId === currentSessionId ||
        other.aliases.has(currentSessionId)
      ) {
        continue;
      }
      if (!isBusyState(other.liveState)) {
        continue;
      }
      const otherFileMutatedAt = this.latestFileMutationTs(other, normPath);
      if (otherFileMutatedAt === undefined || now - otherFileMutatedAt > FILE_CONFLICT_WINDOW_MS) {
        continue;
      }
      if (
        this.isSessionAncestor(other, currentRecord) &&
        currentStartedAt !== undefined &&
        otherFileMutatedAt < currentStartedAt
      ) {
        continue;
      }
      return other;
    }
    return undefined;
  }

  private applyBeaconState(record: SessionRecord, event: BeaconEvent): void {
    record.stalledDiagnosis = undefined;
    const prevActiveCallKey = activeToolCallKey(record.activeTool);
    const prevCommandDetail = resolveFullCommandDetail(record);
    switch (event.kind) {
      case 'session_start': {
        record.isActive = true;
        record.liveState = 'idle';
        break;
      }
      case 'user_prompt_submit': {
        record.isActive = true;
        record.liveState = 'thinking';
        record.waitingPrompt = undefined;
        record.activeTool = undefined;
        record.activeToolFromFacts = false;
        break;
      }
      case 'tool_start': {
        const detail = toolDetailOf(event);
        record.isActive = true;
        record.liveState = 'executing_tool';
        record.waitingPrompt = undefined;
        const previous = record.activeTool;
        // 同一个工具调用的重复 tool_start（扩展会周期性重发）不能把已耗时清零。
        const sameCall =
          previous !== undefined &&
          (nonEmpty(event.toolCallId) === undefined
            ? previous.toolName === (nonEmpty(event.toolName) ?? 'tool')
            : previous.callId === event.toolCallId);
        const preservedDetail = detail ?? (sameCall && previous !== undefined ? previous.detail : undefined);
        record.activeTool = {
          toolName: nonEmpty(event.toolName) ?? 'tool',
          startedAt:
            sameCall && previous !== undefined ? Math.min(previous.startedAt, event.ts) : event.ts,
          ...(nonEmpty(event.toolCallId) === undefined ? {} : { callId: event.toolCallId }),
          ...(preservedDetail === undefined ? {} : { detail: preservedDetail }),
        };
        record.activeToolFromFacts = false;
        if (sameCall) {
          const liveness = this.commandLivenessByKey.get(record.key);
          if (liveness !== undefined) {
            liveness.probeVerifyCount = 0;
            liveness.probeStagnantSince = undefined;
            liveness.probePhase = 'normal';
            this.clearCommandVerifyTimer(record.key);
          }
        }
        break;
      }
      case 'tool_end': {
        record.liveState = 'thinking';
        record.activeTool = undefined;
        record.activeToolFromFacts = false;
        break;
      }
      case 'plan_updated': {
        record.isActive = true;
        break;
      }
      case 'ui_prompt_start': {
        record.isActive = true;
        record.liveState = 'waiting_user';
        record.nativeConfirmProbeCallId = undefined;
        record.waitingPrompt = nonEmpty(event.promptMessage) ?? '等待用户确认';
        break;
      }
      case 'ui_prompt_end': {
        record.liveState = 'thinking';
        record.waitingPrompt = undefined;
        break;
      }
      case 'compact_start': {
        record.liveState = 'compacting';
        break;
      }
      case 'compact_end': {
        record.liveState = 'thinking';
        break;
      }
      case 'compact_skipped': {
        // compact_skipped 不改变会话生命周期状态，仅更新 auto-compact 门控状态存储
        break;
      }
      case 'agent_settled': {
        record.liveState = 'idle';
        record.activeTool = undefined;
        record.activeToolFromFacts = false;
        record.waitingPrompt = undefined;
        break;
      }
      case 'session_end': {
        record.liveState = 'idle';
        record.isActive = false;
        record.activeTool = undefined;
        record.activeToolFromFacts = false;
        record.waitingPrompt = undefined;
        break;
      }
    }
    clearStaleProbeState(record);
    const nextActiveCallKey = activeToolCallKey(record.activeTool);
    const nextCommandDetail = resolveFullCommandDetail(record);
    if (nextActiveCallKey !== prevActiveCallKey || nextCommandDetail !== prevCommandDetail) {
      this.clearCommandLivenessState(record.key);
      this.bumpProbeSeq(record.key);
      record.probeInFlight = false;
      this.probeMetaByKey.delete(record.key);
    }
    if (record.liveState !== 'waiting_user') {
      record.nativeConfirmProbeCallId = undefined;
    }
  }

  private async watchFile(filePath: string): Promise<void> {
    const handler = this.options.onWatchFile;
    if (handler === undefined) {
      return;
    }
    try {
      await handler(filePath);
    } catch (error) {
      this.log(`watch file failed for ${filePath}: ${errorMessage(error)}`);
    }
  }

  // --- watchdog ------------------------------------------------------------

  checkStalled(): void {
    const now = this.now();
    this.pruneHintCooldowns(now);
    this.prunePendingCompactionEnrichments(now);
    this.pruneBoundedSessionMaps();
    const effectiveFocus = this.getEffectiveClientFocusState();
    const mountedIds = effectiveFocus?.mountedAntigravitySessionIds;
    const evictIdleAfterMs =
      this.options.evictIdleAfterMs !== undefined &&
      Number.isFinite(this.options.evictIdleAfterMs) &&
      this.options.evictIdleAfterMs > 0
        ? Math.floor(this.options.evictIdleAfterMs)
        : DEFAULT_EVICT_IDLE_AFTER_MS;
    const maxInactiveRecords =
      this.options.maxInactiveRecords !== undefined &&
      Number.isFinite(this.options.maxInactiveRecords) &&
      this.options.maxInactiveRecords >= 0
        ? Math.floor(this.options.maxInactiveRecords)
        : MAX_INACTIVE_RECORDS;
    const inactiveEvictable: Array<{ record: SessionRecord; lastActivityAt: number }> = [];
    const removedRecords: SessionRecord[] = [];
    const refreshedPinnedExternalWorkspaces = new Set<string>();
    for (const record of [...this.records.values()]) {
      // 1) Prune ephemeral empty shells (e.g. short-lived `--no-session` beacons with 0 facts).
      if (
        record.sourcePath === undefined &&
        record.facts.length === 0 &&
        record.liveState === 'idle' &&
        now - record.lastActivityAt > EMPTY_SHELL_PRUNE_AFTER_MS
      ) {
        this.removeRecord(record, { suppressBroadcast: true, deferPrune: true });
        removedRecords.push(record);
        continue;
      }

      // 2) Reconcile ghost busy/stalled/waiting_user states once the deterministic JSONL projection settled.
      const hasPendingInteraction =
        record.liveState === 'waiting_user' && this.interactions.hasPendingForSession(record);
      if (
        (record.liveState === 'thinking' ||
          record.liveState === 'executing_tool' ||
          record.liveState === 'compacting' ||
          record.liveState === 'stalled' ||
          (record.liveState === 'waiting_user' && !hasPendingInteraction)) &&
        now - record.lastActivityAt > DETERMINISTIC_SETTLE_GRACE_MS
      ) {
        const settledState = settledLifecycleState(record);
        if (settledState !== undefined) {
          const wasStalled = record.liveState === 'stalled';
          const wasBusy = isBusyState(record.liveState);
          record.liveState = settledState;
          record.activeTool = undefined;
          record.activeToolObservedAt = undefined;
          record.activeToolFromFacts = false;
          record.waitingPrompt = undefined;
          record.stalledDiagnosis = undefined;
          clearStaleProbeState(record);
          this.clearCommandLivenessState(record.key);
          if (record.isActive && now - record.lastActivityAt > IDLE_INACTIVE_AFTER_MS) {
            record.isActive = false;
          }
          this.log(
            `${record.projectName} 确定性投影已收口（${settledState}），校正残留 ${record.sessionId} 状态`,
          );
          if (wasStalled) {
            this.trace('stalled_healed', {
              sessionId: record.sessionId,
              project: record.projectName,
              reason: `projection_settled:${settledState}`,
            });
          }
          this.broadcastUpdate(record);
          this.notifySessionSettled(wasBusy, record);
          continue;
        }
      }

      // 2b) Heal zombie waiting_user states that have no pending interaction in broker
      // and stayed silent past WAITING_USER_ZOMBIE_TIMEOUT_MS without a waiting projection
      // or an active native approval.
      if (
        record.liveState === 'waiting_user' &&
        !hasPendingInteraction &&
        now - record.lastActivityAt > WAITING_USER_ZOMBIE_TIMEOUT_MS
      ) {
        const projection = record.engine.getProjection();
        const isProjectionWaiting = projection.lifecycleState === 'waiting_user';
        const hasActiveNativeApproval =
          record.agentType === 'antigravity' &&
          record.activeTool !== undefined &&
          (record.nativeConfirmProbeCallId !== undefined ||
            resolvePendingExternalFileApproval(record) !== undefined);
        const isStalledBeyondIdle = now - record.lastActivityAt > IDLE_INACTIVE_AFTER_MS;
        if ((!isProjectionWaiting && !hasActiveNativeApproval) || isStalledBeyondIdle) {
          const wasBusy = isBusyState(record.liveState);
          const nextState =
            projection.lifecycleState === 'idle' || projection.lifecycleState === 'aborted'
              ? projection.lifecycleState
              : isStalledBeyondIdle || now - record.lastActivityAt > this.stallTimeoutMs
                ? 'stalled'
                : projection.lifecycleState;
          record.liveState = nextState;
          record.waitingPrompt = undefined;
          record.nativeConfirmProbeCallId = undefined;
          if (nextState === 'idle' || nextState === 'aborted') {
            record.activeTool = undefined;
            record.activeToolObservedAt = undefined;
            record.activeToolFromFacts = false;
            record.pendingToolCalls.clear();
            record.stalledDiagnosis = undefined;
          }
          clearStaleProbeState(record);
          this.clearCommandLivenessState(record.key);
          if (record.isActive && isStalledBeyondIdle) {
            record.isActive = false;
          }
          this.log(
            `${record.projectName} waiting_user 超过 ${Math.round(WAITING_USER_ZOMBIE_TIMEOUT_MS / 1000)}s 无活动且无挂起交互，自动恢复为 ${nextState}`,
          );
          this.trace('waiting_user_healed', {
            sessionId: record.sessionId,
            project: record.projectName,
            nextState,
            elapsedMs: now - record.lastActivityAt,
          });
          this.broadcastUpdate(record);
          this.notifySessionSettled(wasBusy, record);
          continue;
        }
      }

      // 3) Mark long-settled idle/aborted or long-inactive stalled sessions as inactive so the header count stays truthful.
      const hasConfirmedLiveStalledProcess =
        record.liveState === 'stalled' &&
        this.options.processProbe !== undefined &&
        record.activeTool !== undefined &&
        record.probeResult !== undefined &&
        record.probeResult.verdict !== 'not_found';
      if (
        !hasConfirmedLiveStalledProcess &&
        ((record.isActive &&
          (record.liveState === 'idle' ||
            record.liveState === 'aborted' ||
            record.liveState === 'stalled')) ||
          record.liveState === 'stalled') &&
        now - record.lastActivityAt > IDLE_INACTIVE_AFTER_MS
      ) {
        const wasStalled = record.liveState === 'stalled';
        record.isActive = false;
        if (wasStalled) {
          record.liveState = 'aborted';
          this.retireOrphanExecutionState(record);
          this.log(
            `${record.projectName} 停滞会话超过 ${Math.round(IDLE_INACTIVE_AFTER_MS / 60_000)}m 无新活动，自动收口为 aborted`,
          );
          this.trace('stalled_retired', {
            sessionId: record.sessionId,
            project: record.projectName,
            agentType: record.agentType,
            elapsedMs: now - record.lastActivityAt,
            reason: 'inactive_aborted',
          });
        }
        this.broadcastUpdate(record);
        continue;
      }

      // 3b) Evict long-completed idle SessionRecords so 24/7 daemon memory stays flat.
      const isPinned =
        (mountedIds !== undefined &&
          (mountedIds.includes(record.sessionId) ||
            [...record.aliases].some((alias) => mountedIds.includes(alias)))) ||
        this.isRecordInPinnedWorkspace(record);
      if (
        !record.isActive &&
        !isBusyState(record.liveState) &&
        !hasPendingInteraction &&
        !isPinned
      ) {
        if (now - record.lastActivityAt > evictIdleAfterMs) {
          this.removeRecord(record, { suppressBroadcast: true, deferPrune: true });
          removedRecords.push(record);
          continue;
        }
        inactiveEvictable.push({ record, lastActivityAt: record.lastActivityAt });
      }

      // 3c) 用户主动 Pin 的顶级外部父工作区：无论会话当前处于活跃空闲还是休眠态，均按 EXTERNAL_TASK_REFRESH_TTL_MS 定期刷新整棵父子 issueTree。
      const pinnedExtWsId = this.resolvePinnedExternalTaskWorkspaceKey(record);
      if (
        pinnedExtWsId !== undefined &&
        !refreshedPinnedExternalWorkspaces.has(pinnedExtWsId)
      ) {
        refreshedPinnedExternalWorkspaces.add(pinnedExtWsId);
        this.observeExternalTaskForRecord(record);
      }

      // 4) Watchdog for busy sessions that stopped making progress.
      if (!record.isActive) {
        continue;
      }
      // 4.0) 外部任务归属降级自愈 & 活跃外部任务终态定期复查（受 EXTERNAL_TASK_REFRESH_TTL_MS / RETRY_COOLDOWN_MS 限频）。
      if (
        record.externalTask?.ownership === 'unknown' ||
        (isBusyState(record.liveState) &&
          (nonEmpty(record.externalTask?.issueId) !== undefined ||
            parseExternalTaskWorkdirPath(record.cwd) !== undefined))
      ) {
        this.observeExternalTaskForRecord(record);
      }
      // 4.0b) 外部任务已明确进入终态（completed/cancelled）且静默超宽限期时，自动收口僵尸运行态。
      if (this.maybeSettleCompletedExternalTask(record, now, hasPendingInteraction)) {
        continue;
      }
      // 4.0c) beacon 驱动会话的本地 hostPid 已退出且静默超宽限期时，自动收口僵尸运行态。
      if (this.maybeSettleDeadHostPid(record, now, hasPendingInteraction)) {
        continue;
      }
      // 4a) 自愈：任意顶层主控若此前被误标 stalled，但直属子任务/同目录 worker 正在干活，立刻恢复 thinking。
      if (
        record.liveState === 'stalled' &&
        nonEmpty(record.parentSessionId) === undefined &&
        hasBusySibling(record, this.records.values(), now, this.thinkingStallTimeoutMs)
      ) {
        record.liveState = 'thinking';
        record.stalledDiagnosis = undefined;
        record.nativeConfirmProbeCallId = undefined;
        this.trace('stalled_healed', {
          sessionId: record.sessionId,
          project: record.projectName,
          reason: 'busy_sibling',
        });
        this.broadcastUpdate(record);
        continue;
      }
      // 4b) AGY 原生授权确认恢复：用户点允许后 OS 进程已启动，立即从 waiting_user 切回 executing_tool。
      if (
        record.agentType === 'antigravity' &&
        record.liveState === 'waiting_user' &&
        record.nativeConfirmProbeCallId !== undefined
      ) {
        this.runNativeConfirmReprobe(record, now, NATIVE_CONFIRM_REPROBE_INTERVAL_MS);
        continue;
      }
      // 4c) 红警自动自愈：stalled 或 suspect_amber 命令若重新检测到 OS 进程真实推进，立即撤除诊断恢复 executing_tool。
      if (
        (record.liveState === 'stalled' || record.liveState === 'executing_tool') &&
        record.activeTool !== undefined &&
        record.stalledDiagnosis !== undefined
      ) {
        this.recheckStalledCommandHealing(record, now);
        if (record.liveState === 'stalled') {
          continue;
        }
      }
      if (record.liveState !== 'thinking' && record.liveState !== 'executing_tool') {
        continue;
      }

      if (
        record.agentType === 'antigravity' &&
        record.liveState === 'executing_tool' &&
        record.activeTool !== undefined
      ) {
        this.evaluateApprovalGate(record, now);
        if (record.liveState !== 'executing_tool') {
          continue;
        }
      }

      const command = this.commandDetailForSlo(record);
      if (command !== undefined) {
        this.evaluateCommandStall(record, command, now);
        continue;
      }

      const effectiveTimeoutMs =
        record.liveState === 'thinking' ? this.thinkingStallTimeoutMs : this.stallTimeoutMs;
      if (now - record.lastActivityAt <= effectiveTimeoutMs) {
        continue;
      }
      if (this.isExemptOrSettledForStall(record, now)) {
        continue;
      }
      record.stalledDiagnosis = undefined;
      record.nativeConfirmProbeCallId = undefined;
      record.liveState = 'stalled';
      this.log(`${record.projectName} 已 ${Math.round((now - record.lastActivityAt) / 1000)}s 无活动，标记为 stalled`);
      this.trace('stalled_triggered', {
        sessionId: record.sessionId,
        project: record.projectName,
        agentType: record.agentType,
        elapsedMs: now - record.lastActivityAt,
        effectiveTimeoutMs,
        reason: 'generic_timeout',
      });
      this.notifySessionStalled(
        record,
        `${record.projectName} 已 ${Math.round((now - record.lastActivityAt) / 1000)}s 无响应`,
      );
      this.broadcastUpdate(record);
    }
    if (inactiveEvictable.length > maxInactiveRecords) {
      inactiveEvictable.sort((a, b) => a.lastActivityAt - b.lastActivityAt);
      const excess = inactiveEvictable.length - maxInactiveRecords;
      for (let i = 0; i < excess; i += 1) {
        const candidate = inactiveEvictable[i];
        if (candidate !== undefined) {
          this.removeRecord(candidate.record, { suppressBroadcast: true, deferPrune: true });
          removedRecords.push(candidate.record);
        }
      }
    }
    if (removedRecords.length > 0) {
      this.emitBatchSessionRemoved(removedRecords);
      if (!this.hasAnyBusySession()) {
        this.scheduleIdleMemoryTrim(10_000);
      }
    }
    if (
      process.memoryUsage().heapUsed > LiveDaemon.HIGH_WATER_MEMORY_TRIM_HEAP_THRESHOLD_BYTES
    ) {
      this.scheduleIdleMemoryTrim(10_000);
    }
    if (
      this.lastPendingCounterfactualSweepAt === undefined ||
      now - this.lastPendingCounterfactualSweepAt >= PENDING_COUNTERFACTUAL_SWEEP_INTERVAL_MS
    ) {
      this.lastPendingCounterfactualSweepAt = now;
      const factsBySessionId = new Map<string, readonly FactEvent[]>();
      const busySessionIds = new Set<string>();
      for (const record of this.records.values()) {
        factsBySessionId.set(record.sessionId, record.facts);
        for (const alias of record.aliases) {
          if (!factsBySessionId.has(alias)) {
            factsBySessionId.set(alias, record.facts);
          }
        }
        if (isBusyState(record.liveState)) {
          busySessionIds.add(record.sessionId);
          for (const alias of record.aliases) {
            busySessionIds.add(alias);
          }
        }
      }
      this.immuneTraceCoordinator.settleAgedPendingCounterfactuals({
        factsBySessionId,
        busySessionIds,
        nowMs: now,
      });
    }
  }

  private commandDetailForSlo(record: SessionRecord): string | undefined {
    if (!this.useCommandSlo || record.liveState !== 'executing_tool' || record.activeTool === undefined) {
      return undefined;
    }
    const toolName = record.activeTool.toolName.trim().toLowerCase();
    if (!COMMAND_TOOL_NAMES.has(toolName)) {
      return undefined;
    }
    return resolveFullCommandDetail(record);
  }

  private isExemptOrSettledForStall(record: SessionRecord, now: number): boolean {
    // 5) 任意顶层主控的「等待」通常不是卡住：它在等子任务回执，transcript 自然不出新行。
    //    但子任务本身（parentSessionId !== undefined）绝不能被豁免——子任务卡死必须立即标红 stalled！
    if (
      nonEmpty(record.parentSessionId) === undefined &&
      hasBusySibling(record, this.records.values(), now, this.thinkingStallTimeoutMs)
    ) {
      return true;
    }
    if (record.liveState === 'executing_tool') {
      const activeToolName = record.activeTool?.toolName.trim().toLowerCase();
      if (
        (activeToolName !== undefined && SUBAGENT_TOOL_NAMES.has(activeToolName)) ||
        hasConcurrentSubagent(record)
      ) {
        return true;
      }
    }
    return isDeterministicallySettled(record);
  }

  private evaluateCommandStall(record: SessionRecord, command: string, now: number): void {
    const activeTool = record.activeTool;
    if (activeTool === undefined) {
      return;
    }
    const slo = evaluateCommandSlo(command, record.cwd, this.commandBaselines);
    if (slo.exempt) {
      return;
    }
    const elapsedMs = Math.max(0, now - activeTool.startedAt);
    const silenceMs = Math.max(0, now - record.lastActivityAt);
    const processProbe = this.options.processProbe;
    const callKey = activeToolCallKey(activeTool) ?? `${activeTool.toolName}:${activeTool.startedAt}`;
    const liveness = this.syncCommandLivenessForRecord(record, callKey);
    const sensitivity = this.commandSloOverridesStore.getSensitivity();

    if (sensitivity === 'off') {
      if (record.stalledDiagnosis !== undefined || record.liveState === 'stalled') {
        this.clearRecordStalledDiagnosis(record);
        this.broadcastUpdate(record);
      } else {
        this.clearCommandVerifyTimer(record.key);
      }
      return;
    }

    const projectKey = normalizeCommandProjectKey(record.cwd);
    if (
      this.commandSloOverridesStore.isSuppressed({
        ...(projectKey === undefined ? {} : { projectKey }),
        commandKey: slo.commandKey,
        callKey,
        nowMs: now,
      })
    ) {
      if (record.stalledDiagnosis !== undefined || record.liveState === 'stalled') {
        this.clearRecordStalledDiagnosis(record);
        this.broadcastUpdate(record);
      } else {
        this.clearCommandVerifyTimer(record.key);
      }
      return;
    }

    const allowRunningExt = slo.allowCpuRunningExtension ?? (slo.antiPatterns.length === 0);
    const allowPassiveNet =
      slo.allowPassiveNetworkWait ??
      (slo.antiPatterns.length === 0 &&
        (slo.tier === 'T2_script_net' || slo.tier === 'T3_build_test'));
    const hardCeilingMs = slo.hardCeilingMs ?? Math.max(180_000, slo.effectiveTimeoutMs * 3);

    // 铁律：只要会话本身还在持续产生新事件（真实静默时长未超预算），说明 Agent 仍在正常推进，
    // 即使后台残留着较早的 background task（如决策面板服务），也绝不能把活跃会话误判成卡住。
    if (silenceMs <= slo.effectiveTimeoutMs || elapsedMs <= slo.effectiveTimeoutMs) {
      if (
        liveness.probePhase !== 'normal' ||
        liveness.consecutiveStagnantProbes !== 0 ||
        liveness.consecutiveHighCpuStagnantProbes !== 0
      ) {
        liveness.probePhase = 'normal';
        liveness.probeVerifyCount = 0;
        liveness.consecutiveStagnantProbes = 0;
        liveness.consecutiveHighCpuStagnantProbes = 0;
        liveness.probeStagnantSince = undefined;
        this.clearCommandVerifyTimer(record.key);
      }
      return;
    }
    if (this.isExemptOrSettledForStall(record, now)) {
      return;
    }

    let probe: ProcessProbeResult | undefined;
    if (processProbe !== undefined) {
      const existingProbe = record.probeCallId === callKey ? record.probeResult : undefined;
      const recheckIntervalMs =
        liveness.probePhase === 'verifying' ? PROBE_VERIFY_DELAY_MS : PROBE_RECHECK_INTERVAL_MS;
      const needsReprobe =
        existingProbe !== undefined &&
        (record.lastProbeAt === undefined || now - record.lastProbeAt >= recheckIntervalMs);

      if ((existingProbe === undefined || needsReprobe) && !record.probeInFlight) {
        this.triggerCommandProbe(processProbe, record, {
          command,
          commandKey: slo.commandKey,
          callKey,
          onSettled: (result, matchesCallKey) => {
            if (matchesCallKey) {
              record.probeResult = result;
              record.probeCallId = callKey;
              record.lastProbeAt = this.now();
            }
            this.checkStalled();
          },
        });
        return;
      }
      if (record.probeInFlight) {
        return;
      }
      probe = record.probeCallId === callKey ? record.probeResult : undefined;
      if (
        liveness.probePhase === 'verifying' &&
        liveness.probeVersion === liveness.evaluatedProbeVersion
      ) {
        return;
      }
      liveness.evaluatedProbeVersion = liveness.probeVersion;

      const isSubagent =
        record.parentSessionId !== undefined && record.parentSessionId.trim().length > 0;
      if (
        record.agentType === 'antigravity' &&
        (!isSubagent || activeTool.requiresApprovalHint === true) &&
        probe?.verdict === 'not_found' &&
        slo.antiPatterns.length === 0
      ) {
        this.enterCommandWaitingUser(record, callKey);
        return;
      }
      if (probe?.verdict === 'not_found' && silenceMs > IDLE_INACTIVE_AFTER_MS) {
        const wasBusy = isBusyState(record.liveState);
        record.liveState = 'aborted';
        record.isActive = false;
        this.retireOrphanExecutionState(record);
        this.log(
          `${record.projectName} 命令进程已消失且静默超过 ${Math.round(IDLE_INACTIVE_AFTER_MS / 60_000)}m，自动收口为 aborted`,
        );
        this.trace('stalled_retired', {
          sessionId: record.sessionId,
          project: record.projectName,
          agentType: record.agentType,
          commandKey: slo.commandKey,
          elapsedMs,
          silenceMs,
          reason: 'probe_not_found_inactive_aborted',
        });
        this.broadcastUpdate(record);
        this.notifySessionSettled(wasBusy, record);
        return;
      }

      if (probe !== undefined && probe.verdict !== 'not_found') {
        // Multi-core compute immunity: always healthy regardless of anti-pattern or sensitivity.
        if (isMultiCoreActiveProbe(probe)) {
          const hadDiagnosis =
            record.stalledDiagnosis !== undefined || record.liveState === 'stalled';
          liveness.probeStagnantSince = undefined;
          liveness.probeVerifyCount = 0;
          liveness.consecutiveStagnantProbes = 0;
          liveness.consecutiveHighCpuStagnantProbes = 0;
          liveness.probePhase = 'slow_active';
          this.clearCommandVerifyTimer(record.key);
          if (hadDiagnosis) {
            record.stalledDiagnosis = undefined;
            if (record.liveState === 'stalled') {
              record.liveState = 'executing_tool';
            }
            this.broadcastUpdate(record);
          }
          return;
        }

        // Single-core high CPU: honor observable progress, require confirmation probes + floor.
        if (isSingleCoreHighCpuProbe(probe)) {
          if (hasObservableProbeProgress(probe)) {
            const hadDiagnosis =
              record.stalledDiagnosis !== undefined || record.liveState === 'stalled';
            liveness.probeStagnantSince = undefined;
            liveness.probeVerifyCount = 0;
            liveness.consecutiveStagnantProbes = 0;
            liveness.consecutiveHighCpuStagnantProbes = 0;
            liveness.probePhase = 'slow_active';
            this.clearCommandVerifyTimer(record.key);
            if (hadDiagnosis) {
              record.stalledDiagnosis = undefined;
              if (record.liveState === 'stalled') {
                record.liveState = 'executing_tool';
              }
              this.broadcastUpdate(record);
            }
            return;
          }
          liveness.consecutiveStagnantProbes = 0;
          liveness.consecutiveHighCpuStagnantProbes += 1;
          liveness.probeStagnantSince ??= now;
          const hasH1 = slo.hazardClass === 'H1_unbounded_scan';
          if (!hasH1 && sensitivity !== 'balanced') {
            liveness.consecutiveHighCpuStagnantProbes = 0;
            liveness.probeStagnantSince = undefined;
            liveness.probePhase = 'slow_active';
            this.clearCommandVerifyTimer(record.key);
            return;
          }
          const requiredFloor = hasH1
            ? 45_000
            : slo.tier === 'T0_instant' || slo.tier === 'T1_search'
              ? 120_000
              : 300_000;
          const requiredProbes = hasH1 ? 2 : 4;
          if (elapsedMs < requiredFloor || liveness.consecutiveHighCpuStagnantProbes < requiredProbes) {
            liveness.probePhase = 'verifying';
            this.scheduleCommandVerifyTimer(record, PROBE_VERIFY_DELAY_MS);
            return;
          }
        } else if (allowRunningExt) {
          const hasIncrementalProgress = isIncrementalProbeProgress(
            probe,
            liveness.lastSampleIntervalMs,
          );
          if (hasIncrementalProgress && elapsedMs < hardCeilingMs) {
            const hadDiagnosis =
              record.stalledDiagnosis !== undefined || record.liveState === 'stalled';
            liveness.probeStagnantSince = undefined;
            liveness.probeVerifyCount = 0;
            liveness.consecutiveStagnantProbes = 0;
            liveness.consecutiveHighCpuStagnantProbes = 0;
            liveness.probePhase = 'slow_active';
            this.clearCommandVerifyTimer(record.key);
            if (hadDiagnosis) {
              record.stalledDiagnosis = undefined;
              if (record.liveState === 'stalled') {
                record.liveState = 'executing_tool';
              }
              this.broadcastUpdate(record);
            }
            return;
          }
          if (
            (probe.verdict === 'active_build_tree' || probe.verdict === 'running') &&
            elapsedMs < Math.min(slo.effectiveTimeoutMs * 3, hardCeilingMs)
          ) {
            liveness.probeVerifyCount = 0;
            liveness.consecutiveStagnantProbes = 0;
            liveness.consecutiveHighCpuStagnantProbes = 0;
            liveness.probePhase = 'slow_active';
            this.clearCommandVerifyTimer(record.key);
            return;
          }
        }

        if (probe.verdict === 'waiting_io_or_input') {
          liveness.consecutiveHighCpuStagnantProbes = 0;
          if (probe.blockingKind === 'stopped_or_zombie') {
            if (liveness.probeVerifyCount < 1) {
              liveness.probeVerifyCount = 1;
              liveness.probeStagnantSince ??= now;
              liveness.probePhase = 'verifying';
              this.scheduleCommandVerifyTimer(record, PROBE_VERIFY_DELAY_MS);
              return;
            }
          } else if (probe.blockingKind === 'stdin_or_tty') {
            liveness.consecutiveStagnantProbes += 1;
            liveness.probeStagnantSince ??= now;
            if (liveness.consecutiveStagnantProbes < 2) {
              liveness.probeVerifyCount = liveness.consecutiveStagnantProbes;
              liveness.probePhase = 'verifying';
              this.scheduleCommandVerifyTimer(record, PROBE_VERIFY_DELAY_MS);
              return;
            }
          } else if (probe.blockingKind === 'network_established' && allowPassiveNet) {
            liveness.probeStagnantSince ??= now;
            if (
              now - liveness.probeStagnantSince < NETWORK_ESTABLISHED_STAGNANT_TIMEOUT_MS &&
              elapsedMs < hardCeilingMs
            ) {
              liveness.probePhase = 'slow_active';
              liveness.probeVerifyCount = 0;
              liveness.consecutiveStagnantProbes = 0;
              this.clearCommandVerifyTimer(record.key);
              return;
            }
          } else if (probe.blockingKind === 'network_syn_or_halfclose') {
            liveness.consecutiveStagnantProbes += 1;
            liveness.probeStagnantSince ??= now;
            if (
              liveness.consecutiveStagnantProbes < 3 &&
              now - liveness.probeStagnantSince < NETWORK_SYN_STAGNANT_TIMEOUT_MS
            ) {
              liveness.probeVerifyCount = liveness.consecutiveStagnantProbes;
              liveness.probePhase = 'verifying';
              this.scheduleCommandVerifyTimer(record, PROBE_VERIFY_DELAY_MS);
              return;
            }
          } else if (allowRunningExt || hasRichProbeTelemetry(probe)) {
            liveness.consecutiveStagnantProbes += 1;
            liveness.probeStagnantSince ??= now;
            if (
              hasRichProbeTelemetry(probe) &&
              liveness.consecutiveStagnantProbes < 3 &&
              now - liveness.probeStagnantSince < 90_000
            ) {
              liveness.probeVerifyCount = liveness.consecutiveStagnantProbes;
              liveness.probePhase = 'verifying';
              this.scheduleCommandVerifyTimer(record, PROBE_VERIFY_DELAY_MS);
              return;
            }
          }
        }
      }
    }

    this.clearCommandVerifyTimer(record.key);
    const isSubagent = nonEmpty(record.parentSessionId) !== undefined;
    const effectiveSlo = {
      ...slo,
      allowCpuRunningExtension: allowRunningExt,
      allowPassiveNetworkWait: allowPassiveNet,
      hardCeilingMs,
    };
    const diagnosis = buildStalledCommandDiagnosis({
      command,
      evaluation: effectiveSlo,
      elapsedMs,
      toolName: activeTool.toolName,
      agentType: record.agentType,
      isSubagent,
      isHeadlessExternalTask: record.externalTask !== undefined,
      sensitivity,
      consecutiveStagnantProbes: liveness.consecutiveStagnantProbes,
      consecutiveHighCpuStagnantProbes: liveness.consecutiveHighCpuStagnantProbes,
      ...(probe === undefined ? {} : { probe }),
    });
    const severity =
      diagnosis.severity ??
      (diagnosis.actionability === 'action_required' ? 'hard_stuck_red' : 'suspect_amber');

    if (severity === 'healthy' || severity === 'baseline_slow_info') {
      liveness.probePhase = 'slow_active';
      return;
    }

    if (severity === 'suspect_amber') {
      liveness.probePhase = 'slow_active';
      record.stalledDiagnosis = diagnosis;
      if (record.liveState === 'stalled') {
        record.liveState = 'executing_tool';
      }
      this.trace('stalled_triggered', {
        sessionId: record.sessionId,
        project: record.projectName,
        agentType: record.agentType,
        commandKey: diagnosis.commandKey,
        tier: diagnosis.tier,
        severity: 'suspect_amber',
        elapsedMs: diagnosis.elapsedMs,
        effectiveTimeoutMs: diagnosis.effectiveTimeoutMs,
        antiPatterns: diagnosis.antiPatterns,
        ...(diagnosis.actionability === undefined ? {} : { actionability: diagnosis.actionability }),
        ...(diagnosis.probeVerdict === undefined ? {} : { probeVerdict: diagnosis.probeVerdict }),
        ...(diagnosis.probeDetail === undefined ? {} : { probeDetail: diagnosis.probeDetail }),
        diagnosisHeadline: diagnosis.diagnosisHeadline,
      });
      this.broadcastUpdate(record);
      return;
    }

    liveness.probePhase = 'stalled';
    record.stalledDiagnosis = diagnosis;
    record.nativeConfirmProbeCallId = undefined;
    record.liveState = 'stalled';
    this.log(`${record.projectName} ${record.stalledDiagnosis.diagnosisHeadline}，标记为 stalled`);
    this.trace('stalled_triggered', {
      sessionId: record.sessionId,
      project: record.projectName,
      agentType: record.agentType,
      commandKey: record.stalledDiagnosis.commandKey,
      tier: record.stalledDiagnosis.tier,
      severity: 'hard_stuck_red',
      elapsedMs: record.stalledDiagnosis.elapsedMs,
      effectiveTimeoutMs: record.stalledDiagnosis.effectiveTimeoutMs,
      antiPatterns: record.stalledDiagnosis.antiPatterns,
      ...(record.stalledDiagnosis.actionability === undefined
        ? {}
        : { actionability: record.stalledDiagnosis.actionability }),
      ...(record.stalledDiagnosis.probeVerdict === undefined
        ? {}
        : { probeVerdict: record.stalledDiagnosis.probeVerdict }),
      ...(record.stalledDiagnosis.probeDetail === undefined
        ? {}
        : { probeDetail: record.stalledDiagnosis.probeDetail }),
      diagnosisHeadline: record.stalledDiagnosis.diagnosisHeadline,
    });
    this.notifySessionStalled(record, record.stalledDiagnosis.diagnosisHeadline);
    this.broadcastUpdate(record);
  }

  private recheckStalledCommandHealing(record: SessionRecord, now: number): void {
    if (
      !this.useCommandSlo ||
      (record.liveState !== 'stalled' && record.stalledDiagnosis === undefined) ||
      record.activeTool === undefined
    ) {
      return;
    }
    const toolName = record.activeTool.toolName.trim().toLowerCase();
    if (!COMMAND_TOOL_NAMES.has(toolName)) {
      return;
    }
    const command = resolveFullCommandDetail(record);
    const processProbe = this.options.processProbe;
    if (command === undefined || processProbe === undefined || record.probeInFlight) {
      return;
    }
    const slo = evaluateCommandSlo(command, record.cwd, this.commandBaselines);
    const allowRunningExt = slo.allowCpuRunningExtension ?? (slo.antiPatterns.length === 0);
    const hardCeilingMs = slo.hardCeilingMs ?? Math.max(180_000, slo.effectiveTimeoutMs * 3);
    if (
      record.lastProbeAt !== undefined &&
      now - record.lastProbeAt < STALLED_HEAL_RECHECK_INTERVAL_MS
    ) {
      return;
    }
    const activeTool = record.activeTool;
    const callKey = activeToolCallKey(activeTool) ?? `${activeTool.toolName}:${activeTool.startedAt}`;
    this.triggerCommandProbe(processProbe, record, {
      command,
      commandKey: slo.commandKey,
      callKey,
      onSettled: (result, matchesCallKey) => {
        if (
          !matchesCallKey ||
          (record.liveState !== 'stalled' && record.stalledDiagnosis === undefined)
        ) {
          return;
        }
        const settledNow = this.now();
        record.probeResult = result;
        record.probeCallId = callKey;
        record.lastProbeAt = settledNow;

        if (result.verdict === 'not_found') {
          const silenceMs = Math.max(0, settledNow - record.lastActivityAt);
          if (silenceMs > IDLE_INACTIVE_AFTER_MS) {
            const wasBusy = isBusyState(record.liveState);
            record.liveState = 'aborted';
            record.isActive = false;
            this.retireOrphanExecutionState(record);
            this.log(
              `${record.projectName} 命令进程已消失且静默超过 ${Math.round(IDLE_INACTIVE_AFTER_MS / 60_000)}m，自动收口为 aborted`,
            );
            this.trace('stalled_retired', {
              sessionId: record.sessionId,
              project: record.projectName,
              agentType: record.agentType,
              commandKey: slo.commandKey,
              elapsedMs: Math.max(0, settledNow - activeTool.startedAt),
              silenceMs,
              reason: 'probe_not_found_inactive_aborted',
            });
            this.broadcastUpdate(record);
            this.notifySessionSettled(wasBusy, record);
          }
          return;
        }

        if (!allowRunningExt && !isMultiCoreActiveProbe(result)) {
          return;
        }

        const liveness = this.syncCommandLivenessForRecord(record, callKey);
        const elapsedMs = Math.max(0, settledNow - activeTool.startedAt);
        if (!isHealProbeProgress(result, liveness.lastSampleIntervalMs, elapsedMs >= hardCeilingMs)) {
          return;
        }
        liveness.probePhase = 'slow_active';
        liveness.probeVerifyCount = 0;
        liveness.consecutiveStagnantProbes = 0;
        liveness.consecutiveHighCpuStagnantProbes = 0;
        liveness.probeStagnantSince = undefined;
        liveness.evaluatedProbeVersion = liveness.probeVersion;
        if (record.liveState === 'stalled') {
          record.liveState = 'executing_tool';
        }
        record.stalledDiagnosis = undefined;
        record.lastActivityAt = Math.max(record.lastActivityAt, settledNow);
        this.log(`${record.projectName} ${slo.commandKey} 检测到进程恢复推进，自动解除 stalled`);
        this.trace('stalled_healed', {
          sessionId: record.sessionId,
          project: record.projectName,
          commandKey: slo.commandKey,
          reason: 'probe_progress_resumed',
          ...(result.cpuTimeDeltaMs === undefined ? {} : { cpuTimeDeltaMs: result.cpuTimeDeltaMs }),
          ...(result.pidChurn === true ? { pidChurn: true } : {}),
          ...(result.socketChurn === true ? { socketChurn: true } : {}),
          ...(result.stdoutBytesDelta === undefined
            ? {}
            : { stdoutBytesDelta: result.stdoutBytesDelta }),
        });
        this.broadcastUpdate(record);
      },
    });
  }

  private syncCommandLivenessForRecord(
    record: SessionRecord,
    callKey: string,
  ): CommandLivenessProbeState {
    const existing = this.commandLivenessByKey.get(record.key);
    if (existing !== undefined && existing.callKey === callKey) {
      return existing;
    }
    this.clearCommandVerifyTimer(record.key);
    const fresh: CommandLivenessProbeState = {
      callKey,
      probeVerifyCount: 0,
      consecutiveStagnantProbes: 0,
      consecutiveHighCpuStagnantProbes: 0,
      probePhase: 'normal',
      probeVersion: 0,
      evaluatedProbeVersion: 0,
    };
    this.commandLivenessByKey.set(record.key, fresh);
    return fresh;
  }

  private clearCommandVerifyTimer(recordKey: string): void {
    const existing = this.commandVerifyTimers.get(recordKey);
    if (existing !== undefined) {
      clearTimeout(existing);
      this.commandVerifyTimers.delete(recordKey);
    }
  }

  private scheduleCommandVerifyTimer(record: SessionRecord, delayMs: number): void {
    this.clearCommandVerifyTimer(record.key);
    if (!this.started) {
      return;
    }
    const timer = setTimeout(() => {
      this.commandVerifyTimers.delete(record.key);
      if (this.records.get(record.key) !== record || !record.isActive) {
        return;
      }
      this.checkStalled();
    }, Math.max(50, delayMs));
    (timer as { unref?: () => void }).unref?.();
    this.commandVerifyTimers.set(record.key, timer);
  }

  private clearCommandLivenessState(recordKey: string): void {
    this.clearCommandVerifyTimer(recordKey);
    this.commandLivenessByKey.delete(recordKey);
  }

  private retireOrphanExecutionState(record: SessionRecord): void {
    record.activeTool = undefined;
    record.activeToolObservedAt = undefined;
    record.activeToolFromFacts = false;
    record.pendingToolCalls.clear();
    record.stalledDiagnosis = undefined;
    record.waitingPrompt = undefined;
    record.nativeConfirmProbeCallId = undefined;
    clearStaleProbeState(record);
    this.clearCommandLivenessState(record.key);
    this.clearApprovalTimer(record.key);
  }

  private currentProbeSeq(recordKey: string): number {
    return this.probeSeqByKey.get(recordKey) ?? 0;
  }

  private bumpProbeSeq(recordKey: string): number {
    const next = (this.probeSeqByKey.get(recordKey) ?? 0) + 1;
    this.probeSeqByKey.set(recordKey, next);
    return next;
  }

  private hasFreshValidProbeCache(
    record: SessionRecord,
    callKey: string,
    command: string,
    requiresApprovalHint: boolean,
    now: number,
  ): boolean {
    if (record.probeCallId !== callKey || record.probeResult === undefined) {
      return false;
    }
    const meta = this.probeMetaByKey.get(record.key);
    if (
      meta === undefined ||
      meta.callKey !== callKey ||
      meta.command !== command ||
      meta.requiresApprovalHint !== requiresApprovalHint
    ) {
      return false;
    }
    if (record.lastProbeAt === undefined) {
      return false;
    }
    const ttlMs = requiresApprovalHint
      ? BYPASS_SANDBOX_RECHECK_INTERVAL_MS
      : PROBE_RECHECK_INTERVAL_MS;
    return now - record.lastProbeAt < ttlMs;
  }

  private triggerCommandProbe(
    processProbe: ProcessProbePort,
    record: SessionRecord,
    params: {
      readonly command: string;
      readonly commandKey: string;
      readonly callKey: string;
      readonly onSettled: (result: ProcessProbeResult, matchesCallKey: boolean) => void;
    },
  ): void {
    const seq = this.bumpProbeSeq(record.key);
    const requiresApprovalHint = record.activeTool?.requiresApprovalHint === true;
    const hostPid = record.terminal?.hostPid;
    const liveness = this.commandLivenessByKey.get(record.key);
    const previousSample =
      liveness !== undefined && liveness.callKey === params.callKey
        ? liveness.probePreviousSample
        : undefined;
    record.probeInFlight = true;
    void processProbe
      .probeCommand({
        command: params.command,
        commandKey: params.commandKey,
        cwd: record.cwd,
        nowMs: this.now(),
        ...(hostPid === undefined ? {} : { hostPid }),
        ...(previousSample === undefined ? {} : { previousSample }),
      })
      .then((result) => {
        if (this.currentProbeSeq(record.key) !== seq) {
          return;
        }
        record.probeInFlight = false;
        if (this.records.get(record.key) !== record || !record.isActive) {
          return;
        }
        const matchesCallKey = activeToolCallKey(record.activeTool) === params.callKey;
        if (!matchesCallKey) {
          return;
        }
        const settledNow = this.now();
        const settledLiveness = this.syncCommandLivenessForRecord(record, params.callKey);
        settledLiveness.probeVersion += 1;
        settledLiveness.lastSampleIntervalMs =
          previousSample !== undefined
            ? Math.max(0, settledNow - previousSample.sampledAt)
            : undefined;
        if (result.verdict !== 'not_found') {
          settledLiveness.probePreviousSample = buildProcessProbeSample(result, settledNow);
        }
        this.probeMetaByKey.set(record.key, {
          callKey: params.callKey,
          command: params.command,
          requiresApprovalHint,
          seq,
        });
        params.onSettled(result, matchesCallKey);
      })
      .catch((error: unknown) => {
        if (this.currentProbeSeq(record.key) === seq) {
          record.probeInFlight = false;
        }
        this.log(`process probe failed for ${record.sessionId}: ${errorMessage(error)}`);
      });
  }

  private clearApprovalTimer(recordKey: string): void {
    const existing = this.bypassProbeTimers.get(recordKey);
    if (existing !== undefined) {
      clearTimeout(existing);
      this.bypassProbeTimers.delete(recordKey);
    }
  }

  private scheduleApprovalTimer(
    record: SessionRecord,
    delayMs: number,
    callback: () => void = () => this.evaluateApprovalGate(record),
  ): void {
    this.clearApprovalTimer(record.key);
    if (!this.started) {
      return;
    }
    const timer = setTimeout(() => {
      this.bypassProbeTimers.delete(record.key);
      callback();
    }, Math.max(50, delayMs));
    (timer as { unref?: () => void }).unref?.();
    this.bypassProbeTimers.set(record.key, timer);
  }

  private enterCommandWaitingUser(record: SessionRecord, callKey: string): void {
    record.stalledDiagnosis = undefined;
    record.liveState = 'waiting_user';
    record.nativeConfirmProbeCallId = callKey;
    record.pendingConfirmFirstNotFoundCallKey = undefined;
    record.waitingPrompt = '等待你在宿主窗口确认命令授权';
    this.broadcastUpdate(record);
    this.scheduleNativeConfirmReprobe(record);
  }

  private scheduleNativeConfirmReprobe(record: SessionRecord): void {
    if (
      !this.started ||
      record.agentType !== 'antigravity' ||
      record.liveState !== 'waiting_user' ||
      record.nativeConfirmProbeCallId === undefined ||
      this.options.processProbe === undefined
    ) {
      return;
    }
    this.scheduleApprovalTimer(record, NATIVE_CONFIRM_REPROBE_INTERVAL_MS, () => {
      this.runNativeConfirmReprobe(
        record,
        this.now(),
        NATIVE_CONFIRM_REPROBE_INTERVAL_MS - 100,
      );
    });
  }

  private runNativeConfirmReprobe(
    record: SessionRecord,
    now: number,
    minIntervalMs: number,
  ): void {
    if (
      this.records.get(record.key) !== record ||
      !record.isActive ||
      record.agentType !== 'antigravity' ||
      record.liveState !== 'waiting_user' ||
      record.nativeConfirmProbeCallId === undefined
    ) {
      return;
    }
    const activeTool = record.activeTool;
    const callKey =
      activeTool === undefined
        ? undefined
        : activeToolCallKey(activeTool) ?? `${activeTool.toolName}:${activeTool.startedAt}`;
    if (activeTool === undefined || callKey !== record.nativeConfirmProbeCallId) {
      record.nativeConfirmProbeCallId = undefined;
      return;
    }
    const command = resolveFullCommandDetail(record);
    const processProbe = this.options.processProbe;
    if (command === undefined || processProbe === undefined || record.probeInFlight) {
      return;
    }
    const elapsedSinceProbe = now - (record.lastProbeAt ?? 0);
    if (elapsedSinceProbe < minIntervalMs) {
      this.scheduleApprovalTimer(
        record,
        NATIVE_CONFIRM_REPROBE_INTERVAL_MS - elapsedSinceProbe,
        () => {
          this.runNativeConfirmReprobe(
            record,
            this.now(),
            NATIVE_CONFIRM_REPROBE_INTERVAL_MS - 100,
          );
        },
      );
      return;
    }
    const slo = evaluateCommandSlo(command, record.cwd, this.commandBaselines);
    this.triggerCommandProbe(processProbe, record, {
      command,
      commandKey: slo.commandKey,
      callKey,
      onSettled: (result, matchesCallKey) => {
        if (
          !matchesCallKey ||
          record.liveState !== 'waiting_user' ||
          record.nativeConfirmProbeCallId !== callKey
        ) {
          return;
        }
        record.probeResult = result;
        record.probeCallId = callKey;
        record.lastProbeAt = this.now();
        if (result.verdict !== 'not_found') {
          record.nativeConfirmProbeCallId = undefined;
          record.waitingPrompt = undefined;
          record.liveState = 'executing_tool';
          this.broadcastUpdate(record);
        } else {
          this.scheduleNativeConfirmReprobe(record);
        }
      },
    });
  }

  private scheduleApprovalGateCheck(record: SessionRecord): void {
    this.clearApprovalTimer(record.key);
    if (
      !this.started ||
      record.agentType !== 'antigravity' ||
      record.liveState !== 'executing_tool' ||
      record.activeTool === undefined
    ) {
      return;
    }
    const isSubagent = record.parentSessionId !== undefined && record.parentSessionId.trim().length > 0;
    const now = this.now();
    const activeTool = record.activeTool;
    const observedAt = record.activeToolObservedAt ?? activeTool.startedAt;
    const observedElapsedMs = Math.max(0, now - observedAt);
    const silenceMs = Math.max(0, now - record.lastActivityAt);
    const toolLower = activeTool.toolName.trim().toLowerCase();

    // A. 本地同步文件类工具（仅对工作区外路径触发，工作区内/brain 目录不误报）
    const externalFile = resolvePendingExternalFileApproval(record);
    if (externalFile !== undefined) {
      if (
        hasConcurrentSubagent(record) ||
        (!externalFile.requiresApprovalHint && hasConcurrentCommandOrSubagent(record))
      ) {
        return;
      }
      const threshold = externalFile.requiresApprovalHint
        ? BYPASS_SANDBOX_PROBE_DELAY_MS
        : FILE_DEFAULT_APPROVAL_DELAY_MS;
      const delay = Math.max(50, threshold - Math.min(observedElapsedMs, silenceMs));
      this.scheduleApprovalTimer(record, delay);
      return;
    }

    // B. 终端命令工具（仅显式提权或高危命令触发，普通沙盒命令绝不误报；子代理仅放行显式 BypassSandbox 提权）
    if (toolLower === 'run_command' || toolLower === 'run_shell_command') {
      if (isSubagent && activeTool.requiresApprovalHint !== true) {
        return;
      }
      const command = resolveFullCommandDetail(record);
      if (command === undefined || this.options.processProbe === undefined) {
        return;
      }
      if (activeTool.requiresApprovalHint !== true && !isDangerousCommand(command)) {
        return;
      }
      const callKey = activeToolCallKey(activeTool) ?? `${activeTool.toolName}:${activeTool.startedAt}`;
      if (record.pendingConfirmFirstNotFoundCallKey === callKey) {
        const elapsedSinceProbe = Math.max(0, now - (record.lastProbeAt ?? 0));
        const delay = Math.max(50, COMMAND_CONFIRM_SECOND_PROBE_DELAY_MS - elapsedSinceProbe);
        this.scheduleApprovalTimer(record, delay);
        return;
      }
      if (activeTool.requiresApprovalHint === true) {
        const delay = Math.max(50, BYPASS_SANDBOX_PROBE_DELAY_MS - observedElapsedMs);
        this.scheduleApprovalTimer(record, delay);
        return;
      }
      if (
        this.hasFreshValidProbeCache(record, callKey, command, false, now) &&
        record.probeResult?.verdict !== 'not_found'
      ) {
        return;
      }
      const delay = Math.max(50, COMMAND_DEFAULT_FIRST_PROBE_DELAY_MS - observedElapsedMs);
      this.scheduleApprovalTimer(record, delay);
      return;
    }
  }

  private evaluateApprovalGate(record: SessionRecord, now = this.now()): void {
    if (
      this.records.get(record.key) !== record ||
      !record.isActive ||
      record.agentType !== 'antigravity' ||
      record.liveState !== 'executing_tool'
    ) {
      return;
    }
    const isSubagent = record.parentSessionId !== undefined && record.parentSessionId.trim().length > 0;
    const activeTool = record.activeTool;
    if (activeTool === undefined) {
      return;
    }
    const observedAt = record.activeToolObservedAt ?? activeTool.startedAt;
    const observedElapsedMs = Math.max(0, now - observedAt);
    const silenceMs = Math.max(0, now - record.lastActivityAt);
    const toolLower = activeTool.toolName.trim().toLowerCase();

    // A. 本地同步文件类工具（仅对工作区外路径触发）
    const externalFile = resolvePendingExternalFileApproval(record);
    if (externalFile !== undefined) {
      if (
        hasConcurrentSubagent(record) ||
        (!externalFile.requiresApprovalHint && hasConcurrentCommandOrSubagent(record))
      ) {
        return;
      }
      const threshold = externalFile.requiresApprovalHint
        ? BYPASS_SANDBOX_PROBE_DELAY_MS
        : FILE_DEFAULT_APPROVAL_DELAY_MS;
      if (observedElapsedMs < threshold || silenceMs < threshold) {
        this.scheduleApprovalTimer(record, threshold - Math.min(observedElapsedMs, silenceMs));
        return;
      }
      if (this.isExemptOrSettledForStall(record, now)) {
        return;
      }
      record.stalledDiagnosis = undefined;
      record.nativeConfirmProbeCallId = undefined;
      record.liveState = 'waiting_user';
      record.waitingPrompt =
        externalFile.fileKind === 'read'
          ? '等待你在宿主窗口确认文件读取授权'
          : '等待你在宿主窗口确认文件写入授权';
      this.broadcastUpdate(record);
      return;
    }

    // B. 终端命令工具（仅显式提权或高危命令触发；子代理仅放行显式 BypassSandbox 提权）
    if (toolLower === 'run_command' || toolLower === 'run_shell_command') {
      if (isSubagent && activeTool.requiresApprovalHint !== true) {
        return;
      }
      const command = resolveFullCommandDetail(record);
      const processProbe = this.options.processProbe;
      if (command === undefined || processProbe === undefined) {
        return;
      }
      if (activeTool.requiresApprovalHint !== true && !isDangerousCommand(command)) {
        return;
      }
      if (isDeterministicallySettled(record)) {
        return;
      }
      const callKey = activeToolCallKey(activeTool) ?? `${activeTool.toolName}:${activeTool.startedAt}`;
      if (record.probeInFlight) {
        return;
      }
      if (activeTool.requiresApprovalHint === true) {
        if (observedElapsedMs < BYPASS_SANDBOX_PROBE_DELAY_MS) {
          this.scheduleApprovalTimer(record, BYPASS_SANDBOX_PROBE_DELAY_MS - observedElapsedMs);
          return;
        }
        if (record.pendingConfirmFirstNotFoundCallKey === callKey) {
          const elapsedSinceFirstProbe = Math.max(0, now - (record.lastProbeAt ?? 0));
          if (elapsedSinceFirstProbe < COMMAND_CONFIRM_SECOND_PROBE_DELAY_MS) {
            this.scheduleApprovalTimer(
              record,
              COMMAND_CONFIRM_SECOND_PROBE_DELAY_MS - elapsedSinceFirstProbe,
            );
            return;
          }
          const commandKey = evaluateCommandSlo(command, record.cwd, this.commandBaselines).commandKey;
          this.triggerCommandProbe(processProbe, record, {
            command,
            commandKey,
            callKey,
            onSettled: (result, matchesCallKey) => {
              if (!matchesCallKey || record.liveState !== 'executing_tool') {
                return;
              }
              const settledNow = this.now();
              record.probeResult = result;
              record.probeCallId = callKey;
              record.lastProbeAt = settledNow;
              record.pendingConfirmFirstNotFoundCallKey = undefined;
              if (result.verdict === 'not_found') {
                this.enterCommandWaitingUser(record, callKey);
              } else if (settledNow - observedAt < BYPASS_SANDBOX_MAX_RECHECK_WINDOW_MS) {
                this.scheduleApprovalTimer(record, BYPASS_SANDBOX_RECHECK_INTERVAL_MS);
              }
            },
          });
          return;
        }
        if (this.hasFreshValidProbeCache(record, callKey, command, true, now)) {
          if (record.probeResult?.verdict === 'not_found') {
            this.enterCommandWaitingUser(record, callKey);
          } else if (observedElapsedMs < BYPASS_SANDBOX_MAX_RECHECK_WINDOW_MS) {
            const elapsedSinceProbe = Math.max(0, now - (record.lastProbeAt ?? now));
            const recheckDelay = Math.max(50, BYPASS_SANDBOX_RECHECK_INTERVAL_MS - elapsedSinceProbe);
            this.scheduleApprovalTimer(record, recheckDelay);
          }
          return;
        }
        const wasAlreadyObservedRunning =
          record.probeCallId === callKey &&
          record.probeResult !== undefined &&
          record.probeResult.verdict !== 'not_found';
        const commandKey = evaluateCommandSlo(command, record.cwd, this.commandBaselines).commandKey;
        this.triggerCommandProbe(processProbe, record, {
          command,
          commandKey,
          callKey,
          onSettled: (result, matchesCallKey) => {
            if (!matchesCallKey || record.liveState !== 'executing_tool') {
              return;
            }
            const settledNow = this.now();
            record.probeResult = result;
            record.probeCallId = callKey;
            record.lastProbeAt = settledNow;
            if (result.verdict === 'not_found') {
              if (wasAlreadyObservedRunning) {
                record.pendingConfirmFirstNotFoundCallKey = callKey;
                this.scheduleApprovalTimer(record, COMMAND_CONFIRM_SECOND_PROBE_DELAY_MS);
              } else {
                record.pendingConfirmFirstNotFoundCallKey = undefined;
                this.enterCommandWaitingUser(record, callKey);
              }
            } else {
              record.pendingConfirmFirstNotFoundCallKey = undefined;
              if (settledNow - observedAt < BYPASS_SANDBOX_MAX_RECHECK_WINDOW_MS) {
                this.scheduleApprovalTimer(record, BYPASS_SANDBOX_RECHECK_INTERVAL_MS);
              }
            }
          },
        });
        return;
      }

      // 高危命令（无 requiresApprovalHint）：两步防假阳探针
      if (record.pendingConfirmFirstNotFoundCallKey === callKey) {
        const elapsedSinceFirstProbe = Math.max(0, now - (record.lastProbeAt ?? 0));
        if (elapsedSinceFirstProbe < COMMAND_CONFIRM_SECOND_PROBE_DELAY_MS) {
          this.scheduleApprovalTimer(
            record,
            COMMAND_CONFIRM_SECOND_PROBE_DELAY_MS - elapsedSinceFirstProbe,
          );
          return;
        }
        const commandKey = evaluateCommandSlo(command, record.cwd, this.commandBaselines).commandKey;
        this.triggerCommandProbe(processProbe, record, {
          command,
          commandKey,
          callKey,
          onSettled: (result, matchesCallKey) => {
            if (!matchesCallKey || record.liveState !== 'executing_tool') {
              return;
            }
            record.probeResult = result;
            record.probeCallId = callKey;
            record.lastProbeAt = this.now();
            record.pendingConfirmFirstNotFoundCallKey = undefined;
            if (result.verdict === 'not_found') {
              this.enterCommandWaitingUser(record, callKey);
            }
          },
        });
        return;
      }

      if (
        this.hasFreshValidProbeCache(record, callKey, command, false, now) &&
        record.probeResult?.verdict !== 'not_found'
      ) {
        return;
      }

      if (observedElapsedMs < COMMAND_DEFAULT_FIRST_PROBE_DELAY_MS) {
        this.scheduleApprovalTimer(record, COMMAND_DEFAULT_FIRST_PROBE_DELAY_MS - observedElapsedMs);
        return;
      }

      const commandKey = evaluateCommandSlo(command, record.cwd, this.commandBaselines).commandKey;
      this.triggerCommandProbe(processProbe, record, {
        command,
        commandKey,
        callKey,
        onSettled: (result, matchesCallKey) => {
          if (!matchesCallKey || record.liveState !== 'executing_tool') {
            return;
          }
          record.probeResult = result;
          record.probeCallId = callKey;
          record.lastProbeAt = this.now();
          if (result.verdict !== 'not_found') {
            record.pendingConfirmFirstNotFoundCallKey = undefined;
            return;
          }
          record.pendingConfirmFirstNotFoundCallKey = callKey;
          this.scheduleApprovalTimer(record, COMMAND_CONFIRM_SECOND_PROBE_DELAY_MS);
        },
      });
      return;
    }
  }

  getActiveCountsBySource(): ReadonlyMap<ManagedAgentSourceId, number> {
    const counts = new Map<ManagedAgentSourceId, number>();
    for (const record of this.records.values()) {
      if (!record.isActive || !isBusyState(record.liveState)) continue;
      const sourceId = normalizeManagedSourceId(record.agentType);
      if (sourceId === undefined) continue;
      counts.set(sourceId, (counts.get(sourceId) ?? 0) + 1);
    }
    return counts;
  }

  getUsageBySource(): ReadonlyMap<ManagedAgentSourceId, AgentSourceUsage> {
    interface UsageAccumulator {
      trackedSessions: number;
      totalTurns: number;
      totalActions: number;
      totalTokens: number;
      outputTokens: number;
      lastActivityAt?: number;
      latestModel?: string;
      latestModelTs: number;
    }

    const accumulators = new Map<ManagedAgentSourceId, UsageAccumulator>();
    for (const record of this.records.values()) {
      const sourceId = normalizeManagedSourceId(record.agentType);
      if (sourceId === undefined) continue;

      let acc = accumulators.get(sourceId);
      if (acc === undefined) {
        acc = {
          trackedSessions: 0,
          totalTurns: 0,
          totalActions: 0,
          totalTokens: 0,
          outputTokens: 0,
          latestModelTs: -Infinity,
        };
        accumulators.set(sourceId, acc);
      }

      const projection = record.engine.getProjection();
      acc.trackedSessions += 1;
      acc.totalTurns += Math.max(0, projection.summary.totalTurns);
      acc.totalActions += Math.max(0, projection.summary.totalActions);
      if (
        Number.isFinite(record.lastActivityAt) &&
        record.lastActivityAt > 0 &&
        (acc.lastActivityAt === undefined || record.lastActivityAt > acc.lastActivityAt)
      ) {
        acc.lastActivityAt = record.lastActivityAt;
      }

      const seenFactIds = new Set<string>();
      for (const fact of record.facts) {
        if (seenFactIds.has(fact.id)) continue;
        seenFactIds.add(fact.id);
        if (fact.kind !== 'assistant_note') continue;

        if (
          typeof fact.totalTokens === 'number' &&
          Number.isFinite(fact.totalTokens) &&
          fact.totalTokens > 0
        ) {
          acc.totalTokens += fact.totalTokens;
        }
        if (
          typeof fact.outputTokens === 'number' &&
          Number.isFinite(fact.outputTokens) &&
          fact.outputTokens > 0
        ) {
          acc.outputTokens += fact.outputTokens;
        }
        const model = nonEmpty(fact.model);
        if (model !== undefined && fact.ts >= acc.latestModelTs) {
          acc.latestModel = model;
          acc.latestModelTs = fact.ts;
        }
      }
    }

    const result = new Map<ManagedAgentSourceId, AgentSourceUsage>();
    for (const [sourceId, acc] of accumulators) {
      result.set(sourceId, {
        trackedSessions: acc.trackedSessions,
        totalTurns: acc.totalTurns,
        totalActions: acc.totalActions,
        totalTokens: acc.totalTokens,
        outputTokens: acc.outputTokens,
        ...(acc.lastActivityAt === undefined ? {} : { lastActivityAt: acc.lastActivityAt }),
        ...(acc.latestModel === undefined ? {} : { latestModel: acc.latestModel }),
      });
    }
    return result;
  }

  removeSessionsByAgentType(agentType: string): void {
    const targetSource = normalizeManagedSourceId(agentType);
    const removedRecords: SessionRecord[] = [];
    for (const record of [...this.records.values()]) {
      const matches =
        record.agentType === agentType ||
        (targetSource !== undefined && normalizeManagedSourceId(record.agentType) === targetSource);
      if (!matches) continue;
      this.removeRecord(record, { suppressBroadcast: true, deferPrune: true });
      removedRecords.push(record);
    }
    for (const [key, entry] of [...this.restoredRuntimeSessions.entries()]) {
      const matches =
        entry.source === agentType ||
        (targetSource !== undefined && normalizeManagedSourceId(entry.source) === targetSource);
      if (matches) {
        this.restoredRuntimeSessions.delete(key);
      }
    }
    if (
      targetSource === 'codex' &&
      this.options.isSourceMonitoringEnabled?.('codex') === false &&
      this.codexBridge !== undefined
    ) {
      void this.codexBridge.stop().catch((error: unknown) => {
        this.log(`codexAppServerBridge stop failed: ${errorMessage(error)}`);
      });
    }
    if (removedRecords.length > 0) {
      this.emitBatchSessionRemoved(removedRecords);
      this.scheduleRuntimeStateSave();
      this.broadcastSnapshot();
    }
  }

  private removeRecord(
    record: SessionRecord,
    options?: { readonly suppressBroadcast?: boolean; readonly deferPrune?: boolean },
  ): void {
    const bypassTimer = this.bypassProbeTimers.get(record.key);
    if (bypassTimer !== undefined) {
      clearTimeout(bypassTimer);
      this.bypassProbeTimers.delete(record.key);
    }
    this.pendingBroadcastRecords.delete(record.key);
    this.lastBroadcastLiveStateByKey.delete(record.key);
    this.lastBroadcastAlertSignatureByKey.delete(record.key);
    this.unresolvedParentPathByRecordKey.delete(record.key);
    this.beaconFirstSeenAt.delete(record.key);
    this.clearCommandLivenessState(record.key);
    this.probeSeqByKey.delete(record.key);
    this.probeMetaByKey.delete(record.key);
    this.sessionTitles.delete(record.sessionId);
    this.sessionErrorStreaks.delete(record.sessionId);
    this.notifiedStalledSessionKeys.delete(record.sessionId);
    this.autoCompactReceiptsBySessionId.delete(record.sessionId);
    this.recordedSubagentKills.delete(record.sessionId);
    this.recordedKillAllByParent.delete(record.sessionId);
    this.pendingCompactionEnrichments.delete(record.sessionId);
    this.interactions.clearSessionAlwaysAllowed(record.sessionId);
    for (const alias of record.aliases) {
      this.sessionTitles.delete(alias);
      this.sessionErrorStreaks.delete(alias);
      this.notifiedStalledSessionKeys.delete(alias);
      this.autoCompactReceiptsBySessionId.delete(alias);
      this.recordedSubagentKills.delete(alias);
      this.recordedKillAllByParent.delete(alias);
      this.pendingCompactionEnrichments.delete(alias);
      this.interactions.clearSessionAlwaysAllowed(alias);
    }
    this.records.delete(record.key);
    if (this.bySessionId.get(record.sessionId) === record.key) {
      this.bySessionId.delete(record.sessionId);
    }
    for (const alias of record.aliases) {
      if (this.bySessionId.get(alias) === record.key) {
        this.bySessionId.delete(alias);
      }
    }
    if (record.sourcePath !== undefined && this.bySourcePath.get(record.sourcePath) === record.key) {
      this.bySourcePath.delete(record.sourcePath);
    }
    if (options?.deferPrune !== true) {
      this.pruneTrackersForRetainedRecords();
    }
    if (options?.suppressBroadcast === true) {
      return;
    }
    const workspaces = this.getWorkspaces();
    const notch = this.computeNotchPillState(workspaces);
    this.lastBroadcastWorkspacesJson = undefined;
    this.options.ipc.broadcast({
      type: 'session_removed',
      sessionId: record.sessionId,
      workspaces,
      notch,
      ts: this.now(),
    });
  }

  private emitBatchSessionRemoved(removedRecords: readonly SessionRecord[]): void {
    if (removedRecords.length === 0) {
      return;
    }
    this.pruneTrackersForRetainedRecords();
    const workspaces = this.getWorkspaces();
    const notch = this.computeNotchPillState(workspaces);
    this.lastBroadcastWorkspacesJson = undefined;
    const ts = this.now();
    for (const record of removedRecords) {
      this.options.ipc.broadcast({
        type: 'session_removed',
        sessionId: record.sessionId,
        workspaces,
        notch,
        ts,
      });
    }
  }

  private pruneTrackersForRetainedRecords(): void {
    const activeSessionIds = new Set<string>();
    const activeCwdKeys = new Set<string>();
    for (const id of this.pinnedWorkspaceIds) {
      if (id.startsWith('session:')) {
        continue;
      }
      const normalized = normalizeCwdKey(id);
      if (normalized.length > 0) {
        activeCwdKeys.add(normalized);
      }
    }
    for (const entry of this.records.values()) {
      activeSessionIds.add(entry.sessionId);
      const cwdKey = normalizeCwdKey(entry.cwd);
      if (cwdKey.length > 0) {
        activeCwdKeys.add(cwdKey);
      }
      const turns = entry.engine.getProjection().turns;
      const lastTurn = turns[turns.length - 1];
      const referencedRepos = lastTurn?.referencedRepos ?? [];
      for (const ref of referencedRepos) {
        const refKey = normalizeCwdKey(ref.repoDir);
        if (refKey.length > 0) {
          activeCwdKeys.add(refKey);
        }
      }
    }
    this.footprintTracker.prune(activeSessionIds);
    this.gitTracker?.prune(activeCwdKeys);
    this.policyTracker?.prune(activeCwdKeys);
    this.silentRiskTracker?.prune(activeCwdKeys);
    this.trapTracker?.prune(activeCwdKeys);
    this.checkpointTracker?.prune(activeCwdKeys);
  }

  private setSessionErrorStreak(
    sessionId: string,
    entry: { count: number; lastTs: number },
  ): void {
    if (this.sessionErrorStreaks.has(sessionId)) {
      this.sessionErrorStreaks.delete(sessionId);
    } else if (this.sessionErrorStreaks.size >= LiveDaemon.MAX_SESSION_ERROR_STREAKS) {
      const oldestKey = this.sessionErrorStreaks.keys().next().value;
      if (oldestKey !== undefined) {
        this.sessionErrorStreaks.delete(oldestKey);
      }
    }
    this.sessionErrorStreaks.set(sessionId, entry);
  }

  private pruneDismissedCompletedWorkspaces(now = this.now()): void {
    const cutoff = now - LiveDaemon.DISMISSED_WORKSPACE_TTL_MS;
    for (const [wsId, dismissedAt] of this.dismissedCompletedWorkspaces) {
      if (!Number.isFinite(dismissedAt) || dismissedAt < cutoff) {
        this.dismissedCompletedWorkspaces.delete(wsId);
      }
    }
    if (this.dismissedCompletedWorkspaces.size <= LiveDaemon.MAX_DISMISSED_WORKSPACES) {
      return;
    }
    const sorted = [...this.dismissedCompletedWorkspaces.entries()].sort((a, b) => a[1] - b[1]);
    const excess = sorted.length - LiveDaemon.MAX_DISMISSED_WORKSPACES;
    for (let i = 0; i < excess; i += 1) {
      this.dismissedCompletedWorkspaces.delete(sorted[i]![0]);
    }
  }

  // --- L2 scheduling -------------------------------------------------------

  async requestDiagnose(sessionId: string, episodeId?: string, turnId?: string): Promise<void> {
    await this.l2.requestDiagnose(this.findRecord(sessionId), sessionId, episodeId, turnId);
  }

  getUsageSummary(): LlmUsageSummary | undefined {
    return this.l2.getUsageSummary();
  }

  getUsageAuditSnapshot(limit?: number): LlmUsageAuditSnapshot | undefined {
    return this.llmIpc.getUsageAuditSnapshot(limit);
  }

  // --- record bookkeeping --------------------------------------------------

  private ensureRecordForBatch(batch: LiveFactsBatch): SessionRecord {
    const sourcePath = nonEmpty(batch.sourcePath);
    const isOtlpBatch = batch.ingestSource === 'otlp' || isOtlpSourcePath(sourcePath);
    const existing =
      (sourcePath === undefined ? undefined : this.findBySourcePath(sourcePath)) ??
      this.findBySessionId(batch.sessionId);
    const initialCwd =
      nonEmpty(batch.cwd) ?? (isOtlpBatch ? resolveOtlpVirtualCwd(batch.agentType) : batch.cwd);
    const record =
      existing ??
      this.createRecord({
        sessionId: batch.sessionId,
        agentType: batch.agentType,
        cwd: initialCwd,
        lastActivityAt: this.now(),
        ...(sourcePath === undefined ? {} : { sourcePath }),
      });
    this.link(record, batch.sessionId, sourcePath);
    // Layer 1 identity always wins over a beacon-only placeholder id.
    record.sessionId = batch.sessionId;
    if (record.sourcePath !== undefined) {
      this.reconcileUnresolvedParentLinks(record);
    }
    if (
      nonEmpty(batch.agentType) !== undefined &&
      (isKnownAgentType(batch.agentType) || !isKnownAgentType(record.agentType))
    ) {
      record.agentType = batch.agentType;
    }
    const resolvedCwd =
      nonEmpty(batch.cwd) ??
      (isOtlpBatch && nonEmpty(record.cwd) === undefined
        ? resolveOtlpVirtualCwd(batch.agentType)
        : undefined);
    if (resolvedCwd !== undefined) {
      record.cwd = resolvedCwd;
      record.projectName = projectNameOf(resolvedCwd);
    }
    this.hydrateRecordMetadata(record, batch.sessionId);
    return record;
  }

  private ensureRecordForBeacon(event: BeaconEvent): SessionRecord {
    const sessionPath = nonEmpty(event.sessionPath);
    const existing =
      (sessionPath === undefined ? undefined : this.findBySourcePath(sessionPath)) ??
      this.findBySessionId(event.sessionId);
    const eventAgentId = nonEmpty(event.agentId);
    const isSubagentBeaconOnParent =
      existing !== undefined &&
      eventAgentId !== undefined &&
      existing.sessionId !== eventAgentId &&
      !existing.aliases.has(eventAgentId);
    const record =
      existing ??
      this.createRecord({
        sessionId: event.sessionId,
        agentType: event.agentType,
        cwd: event.cwd ?? '',
        lastActivityAt: event.ts,
        ...(sessionPath === undefined ? {} : { sourcePath: sessionPath }),
      });
    this.link(
      record,
      event.sessionId,
      isSubagentBeaconOnParent && record.sourcePath !== undefined ? undefined : sessionPath,
    );
    if (!isSubagentBeaconOnParent && Number.isFinite(event.ts) && event.ts > 0) {
      const prevSeen = this.beaconFirstSeenAt.get(record.key);
      if (prevSeen === undefined || event.ts < prevSeen) {
        this.beaconFirstSeenAt.set(record.key, event.ts);
      }
    }
    this.hydrateRecordMetadata(record, event.sessionId);
    return record;
  }

  private createRecord(seed: {
    sessionId: string;
    agentType: string;
    cwd: string;
    lastActivityAt: number;
    sourcePath?: string;
  }): SessionRecord {
    const key = `sess:${seed.sessionId}:${this.records.size}`;
    const record: SessionRecord = {
      key,
      sessionId: seed.sessionId,
      aliases: new Set([seed.sessionId]),
      agentType: seed.agentType,
      cwd: seed.cwd,
      projectName: projectNameOf(seed.cwd),
      ...(seed.sourcePath === undefined ? {} : { sourcePath: seed.sourcePath }),
      isActive: true,
      lastActivityAt: seed.lastActivityAt,
      liveState: 'idle',
      activeToolFromFacts: false,
      pendingToolCalls: new Map(),
      beaconDriven: false,
      hasSeenRealActivity: false,
      engine: this.options.createEngine(),
      facts: [],
      diagnosedEpisodes: new Set(),
      diagnosedTurnSignatures: new Set(),
      autoDiagnosedAlertKeys: new Set(),
      previewedRunningTurns: new Set(),
      inFlightEpisodes: new Set(),
      l2Issued: 0,
      draining: false,
    };
    this.records.set(key, record);
    this.bySessionId.set(seed.sessionId, key);
    if (seed.sourcePath !== undefined) {
      this.bySourcePath.set(seed.sourcePath, key);
      this.reconcileUnresolvedParentLinks(record);
    }
    this.hydrateRecordMetadata(record, seed.sessionId);
    return record;
  }

  private link(record: SessionRecord, sessionId: string, sourcePath: string | undefined): void {
    record.aliases.add(sessionId);
    this.bySessionId.set(sessionId, record.key);
    if (sourcePath !== undefined) {
      const prevSourcePath = record.sourcePath;
      if (
        prevSourcePath !== undefined &&
        prevSourcePath !== sourcePath &&
        isOtlpSourcePath(prevSourcePath) &&
        !isOtlpSourcePath(sourcePath)
      ) {
        this.bySourcePath.delete(prevSourcePath);
      }
      record.sourcePath = sourcePath;
      this.bySourcePath.set(sourcePath, record.key);
      this.reconcileUnresolvedParentLinks(record);
    }
  }

  private findBySessionId(sessionId: string): SessionRecord | undefined {
    const key = this.bySessionId.get(sessionId);
    return key === undefined ? undefined : this.records.get(key);
  }

  private findBySourcePath(sourcePath: string): SessionRecord | undefined {
    const key = this.bySourcePath.get(sourcePath);
    return key === undefined ? undefined : this.records.get(key);
  }

  private looksLikeSessionFilePath(value: string): boolean {
    return value.endsWith('.jsonl') || value.includes('/') || value.includes('\\');
  }

  private normalizeSessionSourcePath(rawPath: string): string {
    return normalizePath(rawPath.trim());
  }

  private findRecordByNormalizedSourcePath(rawPath: string): SessionRecord | undefined {
    const direct = this.findBySourcePath(rawPath);
    if (direct !== undefined) {
      return direct;
    }
    const normalized = this.normalizeSessionSourcePath(rawPath);
    const byNormalized = this.findBySourcePath(normalized);
    if (byNormalized !== undefined) {
      return byNormalized;
    }
    return [...this.records.values()].find(
      (r) => r.sourcePath !== undefined && this.normalizeSessionSourcePath(r.sourcePath) === normalized,
    );
  }

  private resolveParentSessionIdValue(
    rawParent: string | undefined,
    selfRecordKey?: string,
  ): { readonly resolved?: string; readonly unresolvedNormalizedPath?: string } {
    const trimmed = nonEmpty(rawParent);
    if (trimmed === undefined) {
      return {};
    }
    const byId = this.findBySessionId(trimmed);
    if (byId !== undefined && byId.key !== selfRecordKey) {
      return { resolved: byId.sessionId };
    }
    if (this.looksLikeSessionFilePath(trimmed)) {
      const byPath = this.findRecordByNormalizedSourcePath(trimmed);
      if (byPath !== undefined && byPath.key !== selfRecordKey) {
        return { resolved: byPath.sessionId };
      }
      return {
        resolved: trimmed,
        unresolvedNormalizedPath: this.normalizeSessionSourcePath(trimmed),
      };
    }
    return { resolved: trimmed };
  }

  private assignParentSession(record: SessionRecord, rawParent: string | undefined): void {
    const { resolved, unresolvedNormalizedPath } = this.resolveParentSessionIdValue(
      rawParent,
      record.key,
    );
    if (resolved !== undefined) {
      record.parentSessionId = resolved;
    }
    if (unresolvedNormalizedPath !== undefined) {
      this.unresolvedParentPathByRecordKey.set(record.key, unresolvedNormalizedPath);
    } else {
      this.unresolvedParentPathByRecordKey.delete(record.key);
    }
  }

  private reconcileUnresolvedParentLinks(parentRecord: SessionRecord): void {
    if (parentRecord.sourcePath === undefined || this.unresolvedParentPathByRecordKey.size === 0) {
      return;
    }
    const parentNorm = this.normalizeSessionSourcePath(parentRecord.sourcePath);
    for (const [childKey, pendingNorm] of [...this.unresolvedParentPathByRecordKey.entries()]) {
      if (pendingNorm !== parentNorm) {
        continue;
      }
      const childRecord = this.records.get(childKey);
      this.unresolvedParentPathByRecordKey.delete(childKey);
      if (childRecord === undefined || childRecord.key === parentRecord.key) {
        continue;
      }
      if (childRecord.parentSessionId !== parentRecord.sessionId) {
        childRecord.parentSessionId = parentRecord.sessionId;
        this.broadcastUpdate(childRecord);
      }
    }
  }

  private findRecord(sessionIdOrKey: string): SessionRecord | undefined {
    const byKey = this.records.get(sessionIdOrKey);
    if (byKey !== undefined) {
      return byKey;
    }
    const direct = this.findBySessionId(sessionIdOrKey);
    if (direct !== undefined) {
      return direct;
    }
    const byPath = this.findBySourcePath(sessionIdOrKey);
    if (byPath !== undefined) {
      return byPath;
    }
    return [...this.records.values()].find((record) => record.sourcePath === sessionIdOrKey);
  }

  private observeGitForRecord(record: SessionRecord, wasBusy: boolean): void {
    if (this.gitTracker === undefined || isOtlpSourcePath(record.cwd)) {
      return;
    }
    const isBusy = isBusyState(record.liveState);
    const turns = record.engine.getProjection().turns;
    const lastTurn = turns[turns.length - 1];
    // Child subagents share the parent orchestrator's workspace wave; never let a child's
    // `turn-1` overwrite the parent orchestrator's baselineWaveKey mid-wave.
    let waveKey: string | undefined;
    if (nonEmpty(record.parentSessionId) === undefined) {
      waveKey =
        lastTurn === undefined
          ? undefined
          : nonEmpty(lastTurn.id) ?? `turn-${lastTurn.turnIndex + 1}`;
    }
    this.gitTracker.observeWorkspace(record.cwd, {
      ...(waveKey === undefined ? {} : { waveKey }),
      isBusy,
      forceRefresh: wasBusy && !isBusy,
    });
    const recordCwdKey = normalizeCwdKey(record.cwd);
    const referencedRepos = lastTurn?.referencedRepos ?? [];
    let observedExternal = 0;
    for (const ref of referencedRepos) {
      if (observedExternal >= 4) {
        break;
      }
      const refKey = normalizeCwdKey(ref.repoDir);
      if (refKey.length === 0 || refKey === recordCwdKey) {
        continue;
      }
      observedExternal += 1;
      // Only attach waveKey while busy so daemon restarts / first inspections of settled
      // sessions keep `baseline` undefined for post-restart external dirty-file reconciliation.
      this.gitTracker.observeWorkspace(ref.repoDir, {
        ...(isBusy && waveKey !== undefined ? { waveKey } : {}),
        isBusy,
        forceRefresh: wasBusy && !isBusy,
      });
    }
  }

  private findBestRecordForCwd(cwdKey: string): SessionRecord | undefined {
    let best: SessionRecord | undefined;
    let bestBusy = false;
    for (const record of this.records.values()) {
      if (normalizeCwdKey(record.cwd) !== cwdKey) {
        continue;
      }
      const busy = isBusyState(record.liveState);
      if (
        best === undefined ||
        (busy && !bestBusy) ||
        (busy === bestBusy &&
          (record.lastActivityAt > best.lastActivityAt ||
            (record.lastActivityAt === best.lastActivityAt &&
              record.sessionId.localeCompare(best.sessionId) < 0)))
      ) {
        best = record;
        bestBusy = busy;
      }
    }
    return best;
  }

  private buildObserverWorkspaceSummaries(): readonly WorkspaceSummary[] {
    return buildWorkspaceSummaries(this.getSnapshots(), {
      filterUnknownWorkspaces: true,
      ...(this.gitTracker === undefined
        ? {}
        : { gitTruthByCwd: this.gitTracker.getGitTruthMap() }),
      ...(this.policyTracker === undefined
        ? {}
        : { policyEvaluationByCwd: this.policyTracker.getPolicyEvaluationMap() }),
      ...(this.silentRiskTracker === undefined
        ? {}
        : { silentRiskInputByCwd: this.silentRiskTracker.getSilentRiskInputMap() }),
      ...(this.checkpointTracker === undefined
        ? {}
        : {
            checkpointInputByCwd: this.checkpointTracker.getCheckpointInputMap(),
            checkpointInputByWaveId: this.checkpointTracker.getCheckpointInputByWaveIdMap(),
          }),
      sessionFootprintBySessionId: this.footprintTracker.getFootprintMap(),
      hygieneSuppressionMap: this.hygieneSnoozeStore.getMap(),
    });
  }

  private buildObserverWorkspacesForRecord(
    record: SessionRecord,
    includeTrapTracker: boolean,
  ): readonly WorkspaceSummary[] | undefined {
    const hasObserver =
      this.policyTracker !== undefined ||
      this.checkpointTracker !== undefined ||
      this.silentRiskTracker !== undefined ||
      (includeTrapTracker && this.trapTracker !== undefined);
    if (!hasObserver || normalizeCwdKey(record.cwd).length === 0 || isOtlpSourcePath(record.cwd)) {
      return undefined;
    }
    return this.buildObserverWorkspaceSummaries();
  }

  private findWorkspaceLatestWave(
    record: SessionRecord,
    cwdKey: string,
    precomputedWorkspaces?: readonly WorkspaceSummary[],
  ): { readonly workspace: WorkspaceSummary; readonly latestWave: WorkWave } | undefined {
    const workspaces = precomputedWorkspaces ?? this.buildObserverWorkspaceSummaries();
    const workspace =
      workspaces.find((ws) => normalizeCwdKey(ws.cwd) === cwdKey) ??
      workspaces.find((ws) =>
        ws.waves.some((wave) =>
          wave.workers.some((worker) => worker.sessionId === record.sessionId),
        ),
      );
    const latestWave = workspace?.waves[0];
    if (workspace === undefined || latestWave === undefined) {
      return undefined;
    }
    return { workspace, latestWave };
  }

  private observePolicyForRecord(
    record: SessionRecord,
    wasBusy: boolean,
    force = false,
    precomputedWorkspaces?: readonly WorkspaceSummary[],
  ): void {
    if (this.policyTracker === undefined) {
      return;
    }
    const cwdKey = normalizeCwdKey(record.cwd);
    if (cwdKey.length === 0) {
      return;
    }
    const resolved = this.findWorkspaceLatestWave(record, cwdKey, precomputedWorkspaces);
    if (resolved === undefined) {
      return;
    }
    const isBusy = isBusyState(record.liveState);
    const forceRefresh = force || (wasBusy && !isBusy);
    this.policyTracker.observeWorkspaceWave(resolved.workspace.cwd, resolved.latestWave, forceRefresh);
  }

  private recomputeAllWorkspacePolicies(): void {
    if (this.policyTracker === undefined) {
      return;
    }
    const seenCwdKeys = new Set<string>();
    const precomputedWorkspaces = this.buildVisibleWorkspaces(false);
    for (const record of this.records.values()) {
      const cwdKey = normalizeCwdKey(record.cwd);
      if (cwdKey.length === 0 || seenCwdKeys.has(cwdKey)) {
        continue;
      }
      seenCwdKeys.add(cwdKey);
      const best = this.findBestRecordForCwd(cwdKey);
      if (best !== undefined) {
        this.observePolicyForRecord(best, false, true, precomputedWorkspaces);
      }
    }
  }

  private observeCheckpointForRecord(
    record: SessionRecord,
    precomputedWorkspaces?: readonly WorkspaceSummary[],
  ): void {
    if (this.checkpointTracker === undefined) {
      return;
    }
    const cwdKey = normalizeCwdKey(record.cwd);
    if (cwdKey.length === 0) {
      return;
    }
    const resolved = this.findWorkspaceLatestWave(record, cwdKey, precomputedWorkspaces);
    if (resolved === undefined) {
      return;
    }
    this.checkpointTracker.observeWorkspaceWave(
      resolved.workspace.cwd,
      resolved.latestWave,
      this.buildFactRangeForRecord(record),
    );
  }

  private refreshSilentRiskForRecord(
    record: SessionRecord,
    forceRefresh = false,
    precomputedWorkspaces?: readonly WorkspaceSummary[],
  ): void {
    if (this.silentRiskTracker === undefined) {
      return;
    }
    const cwdKey = normalizeCwdKey(record.cwd);
    if (cwdKey.length === 0) {
      return;
    }
    const resolved = this.findWorkspaceLatestWave(record, cwdKey, precomputedWorkspaces);
    if (resolved === undefined) {
      return;
    }
    this.silentRiskTracker.observeWorkspaceWave(
      resolved.workspace.cwd,
      resolved.latestWave,
      forceRefresh,
    );
  }

  private observeTrapForRecord(
    record: SessionRecord,
    precomputedWorkspaces?: readonly WorkspaceSummary[],
  ): void {
    if (this.trapTracker === undefined) {
      return;
    }
    const cwdKey = normalizeCwdKey(record.cwd);
    if (cwdKey.length === 0) {
      return;
    }
    const resolved = this.findWorkspaceLatestWave(record, cwdKey, precomputedWorkspaces);
    if (resolved === undefined) {
      return;
    }
    const { workspace, latestWave } = resolved;
    const waveSessionIds = new Set(latestWave.workers.map((worker) => worker.sessionId));
    const waveFacts = this.collectLatestTurnFactsForWave(waveSessionIds, record);
    const verdict = latestWave.deliveryReceipt?.verdict;
    const isWavePassing =
      verdict === 'verified_pass' ||
      (!latestWave.isRunning && verdict !== 'failing_exit' && latestWave.health !== 'alert');
    this.trapTracker.observeFacts(
      workspace.cwd,
      latestWave.id,
      workspace.projectName,
      waveFacts,
      isWavePassing,
    );
  }

  private collectLatestTurnFactsForWave(
    waveSessionIds: ReadonlySet<string>,
    fallbackRecord: SessionRecord,
  ): readonly FactEvent[] {
    const matched: SessionRecord[] = [];
    for (const candidate of this.records.values()) {
      if (waveSessionIds.has(candidate.sessionId)) {
        matched.push(candidate);
      }
    }
    if (matched.length === 0) {
      return fallbackRecord.facts;
    }
    if (matched.length === 1) {
      return matched[0]!.facts;
    }
    const combined: FactEvent[] = [];
    for (const item of matched) {
      let startIndex = 0;
      for (let index = item.facts.length - 1; index >= 0; index -= 1) {
        if (item.facts[index]?.kind === 'user_prompt') {
          startIndex = index + 1;
          break;
        }
      }
      for (let index = startIndex; index < item.facts.length; index += 1) {
        const fact = item.facts[index];
        if (fact !== undefined && fact.kind !== 'user_prompt') {
          combined.push(fact);
        }
      }
    }
    combined.sort((left, right) => left.ts - right.ts);
    return combined;
  }

  private handleGitUpdated(cwdKey: string): void {
    const best = this.findBestRecordForCwd(cwdKey);
    if (best !== undefined) {
      this.broadcastUpdate(best);
      const observerWorkspaces = this.buildObserverWorkspacesForRecord(best, false);
      this.observePolicyForRecord(best, false, true, observerWorkspaces);
      this.refreshSilentRiskForRecord(best, true, observerWorkspaces);
    }
    for (const refRecord of this.findRecordsReferencingExternalRepo(cwdKey, best?.sessionId)) {
      this.broadcastUpdate(refRecord);
    }
  }

  private findRecordsReferencingExternalRepo(
    cwdKey: string,
    excludeSessionId?: string,
  ): SessionRecord[] {
    const matches: SessionRecord[] = [];
    for (const record of this.records.values()) {
      if (record.sessionId === excludeSessionId) {
        continue;
      }
      const turns = record.engine.getProjection().turns;
      const lastTurn = turns[turns.length - 1];
      if (
        lastTurn?.referencedRepos?.some((ref) => normalizeCwdKey(ref.repoDir) === cwdKey) === true
      ) {
        matches.push(record);
      }
    }
    return matches;
  }

  private syncPolicyRedlinesForRecord(
    best: SessionRecord,
    cwd: string,
    evaluation: WorkspacePolicyEvaluation | undefined,
  ): void {
    const redViolations =
      evaluation?.codeViolations.filter((v) => v.severity === 'red') ?? [];
    const ts = this.now();
    const targetCwd = best.cwd || cwd;
    const hasIsolatedHome = nonEmpty(this.options.homeDir) !== undefined;
    const isTestEnv = process.env['VITEST'] === 'true' || process.env['NODE_ENV'] === 'test';

    // 1. Always sync pendingStopCodeRedlines so Stop/agent_end hooks catch bash/python-written
    //    redlines under shadow_code_redline_stop === 'soft_block' and clear them once resolved.
    if (hasIsolatedHome || !isTestEnv) {
      syncCodeRedlineStopViolationsSync({
        sessionId: best.sessionId,
        cwd: targetCwd,
        violations: redViolations.map((v) => ({
          ruleId: v.ruleId,
          summary: v.reason,
          ...(v.filePath !== undefined && v.filePath.length > 0
            ? { affectedFiles: [v.filePath] }
            : {}),
        })),
        nowMs: ts,
        ...(this.options.homeDir === undefined ? {} : { homeDir: this.options.homeDir }),
      });
    }

    // 2. In autopilot mode, auto-enqueue one deduplicated soft_inject steering message for active waves.
    if (
      redViolations.length === 0 ||
      !best.isActive ||
      best.draining ||
      evaluation === undefined
    ) {
      return;
    }

    const hasIsolatedSteering =
      this.options.steeringDir !== undefined || hasIsolatedHome;
    if (!hasIsolatedSteering && isTestEnv) {
      return;
    }

    const autonomyMode = readSteeringAutonomyModeSync({
      ...(this.options.homeDir === undefined ? {} : { homeDir: this.options.homeDir }),
      ...(this.options.guardConfigPath === undefined
        ? {}
        : { guardConfigPath: this.options.guardConfigPath }),
    });
    if (autonomyMode !== 'autopilot') {
      return;
    }

    const steeringCaps = resolveWaveSteeringCapabilities(best.agentType);
    const supportsSteer =
      steeringCaps.canSoftInject || isHeadlessOrchestratedWorkdir(targetCwd);
    if (!supportsSteer) {
      return;
    }

    const violationSig = redViolations
      .map((v) => `${v.ruleId}:${v.filePath ?? ''}:${v.line ?? ''}`)
      .sort()
      .join('|');
    const dedupKey = `${best.sessionId}::${evaluation.waveId}::${violationSig}`;
    if (this.autoSteeredRedlineKeys.has(dedupKey)) {
      return;
    }
    if (this.autoSteeredRedlineKeys.size >= LiveDaemon.MAX_AUTO_STEERED_REDLINE_KEYS) {
      const oldest = this.autoSteeredRedlineKeys.values().next().value;
      if (oldest !== undefined) {
        this.autoSteeredRedlineKeys.delete(oldest);
      }
    }
    this.autoSteeredRedlineKeys.add(dedupKey);

    const summaryItems = redViolations
      .slice(0, 3)
      .map((v) => {
        const loc =
          v.filePath !== undefined && v.filePath.length > 0
            ? ` (${v.filePath}${v.line !== undefined ? `:${String(v.line)}` : ''})`
            : '';
        const text = (v.fixPrompt.trim().length > 0 ? v.fixPrompt : v.reason).trim();
        return `${v.ruleId}${loc}: ${text}`;
      })
      .join('；');
    const message = `[Vigil 红线违约自动纠偏] 检测到 ${String(redViolations.length)} 项红色规范违约：${summaryItems}`;

    try {
      const steeringDir = this.resolveSteeringDir();
      enqueueHeadlessSteeringSync({
        cwd: targetCwd,
        sessionId: best.sessionId,
        mode: 'soft_inject',
        message,
        nowMs: ts,
        steeringDir,
      });
      this.log(
        `[vigil] autopilot 已自动注入红线纠偏指令（session=${best.sessionId}, wave=${evaluation.waveId}, violations=${String(redViolations.length)}）`,
      );
      this.trace('redline_auto_steer', {
        sessionId: best.sessionId,
        waveId: evaluation.waveId,
        cwd: targetCwd,
        agentType: best.agentType,
        violationCount: redViolations.length,
        ruleIds: redViolations.map((v) => v.ruleId),
      });
    } catch {
      /* fail-open */
    }
  }

  private handlePolicyUpdated(cwdKey: string): void {
    const best = this.findBestRecordForCwd(cwdKey);
    if (best !== undefined) {
      const evaluation = this.policyTracker?.getPolicyEvaluationMap().get(cwdKey);
      const hasRedViolation =
        evaluation?.codeViolations.some((v) => v.severity === 'red') === true;
      if (!hasRedViolation) {
        this.syncPolicyRedlinesForRecord(best, best.cwd || cwdKey, evaluation);
      }
      this.broadcastUpdate(best);
    }
  }

  private handleSilentRiskUpdated(cwdKey: string): void {
    const best = this.findBestRecordForCwd(cwdKey);
    if (best !== undefined) {
      this.broadcastUpdate(best);
      return;
    }
    this.broadcastSnapshot();
  }

  private handleCheckpointUpdated(cwdKey: string): void {
    const best = this.findBestRecordForCwd(cwdKey);
    if (best !== undefined) {
      this.broadcastUpdate(best);
      return;
    }
    this.broadcastSnapshot();
  }

  private refreshAfterCheckpointMutation(cwd: string): void {
    this.gitTracker?.observeWorkspace(cwd, {
      isBusy: false,
      forceRefresh: true,
    });
    const cwdKey = normalizeCwdKey(cwd);
    const best = cwdKey.length > 0 ? this.findBestRecordForCwd(cwdKey) : undefined;
    if (best !== undefined) {
      const observerWorkspaces = this.buildObserverWorkspacesForRecord(best, false);
      this.observePolicyForRecord(best, false, true, observerWorkspaces);
      this.refreshSilentRiskForRecord(best, true, observerWorkspaces);
    }
    this.broadcastSnapshot();
  }

  private observeFootprintForRecord(record: SessionRecord, forceRefresh: boolean): void {
    const observedTempPaths: string[] = [];
    const seenPaths = new Set<string>();
    for (let index = record.facts.length - 1; index >= 0 && observedTempPaths.length < 30; index -= 1) {
      const fact = record.facts[index];
      if (fact === undefined || fact.kind !== 'action_started') {
        continue;
      }
      const targetPath = nonEmpty(fact.targetPath);
      if (targetPath === undefined || !isNoiseFilePath(targetPath) || seenPaths.has(targetPath)) {
        continue;
      }
      seenPaths.add(targetPath);
      observedTempPaths.push(targetPath);
    }

    this.footprintTracker.observeSession(
      {
        sessionId: record.sessionId,
        agentType: record.agentType,
        cwd: record.cwd,
        ...(record.sourcePath === undefined ? {} : { sourcePath: record.sourcePath }),
        ...(observedTempPaths.length === 0 ? {} : { observedTempPaths }),
      },
      { forceRefresh },
    );
  }

  private handleFootprintUpdated(sessionId: string): void {
    const record = this.findBySessionId(sessionId);
    if (record !== undefined) {
      this.broadcastUpdate(record);
      return;
    }
    this.broadcastSnapshot();
  }

  private syncExternalTaskContext(record: SessionRecord): void {
    const derived = deriveExternalTaskContextFromFacts(
      record.cwd,
      record.facts,
      record.externalTask,
    );
    if (derived === undefined) {
      return;
    }
    record.externalTask = derived;
    const label = nonEmpty(derived.rootIdentifier) ?? nonEmpty(derived.identifier);
    if (label !== undefined) {
      record.projectName = label;
    }
  }

  private maybeSettleCompletedExternalTask(
    record: SessionRecord,
    now: number,
    hasPendingInteraction: boolean,
  ): boolean {
    if (!isBusyState(record.liveState) || hasPendingInteraction) {
      return false;
    }
    if (now - record.lastActivityAt < this.externalTaskTerminalSettleGraceMs) {
      return false;
    }
    const ext = record.externalTask;
    if (ext === undefined) {
      return false;
    }
    let matchedStatus = ext.status;
    let matchedStatusCategory = ext.statusCategory;
    let terminal = classifyExternalTaskTerminalStatus(matchedStatus, matchedStatusCategory);
    if (terminal === undefined && ext.issueTree !== undefined && ext.issueTree.length > 0) {
      const issueId = nonEmpty(ext.issueId);
      const identifier = nonEmpty(ext.identifier);
      const matchedNode = ext.issueTree.find(
        (node) =>
          (issueId !== undefined && node.id === issueId) ||
          (identifier !== undefined && node.identifier === identifier),
      );
      if (matchedNode !== undefined) {
        matchedStatus = matchedNode.status;
        matchedStatusCategory = matchedNode.statusCategory;
        terminal = classifyExternalTaskTerminalStatus(matchedStatus, matchedStatusCategory);
      }
    }
    if (terminal === undefined) {
      return false;
    }
    const wasBusy = isBusyState(record.liveState);
    record.liveState = terminal === 'cancelled' ? 'aborted' : 'idle';
    record.isActive = false;
    this.retireOrphanExecutionState(record);
    this.clearPendingSteeringForSession(record.cwd, record.sessionId);
    this.log(
      `${record.projectName} 远端任务已终态（${terminal}），自动收口为 ${record.liveState}`,
    );
    this.trace('external_task_terminal_settled', {
      sessionId: record.sessionId,
      project: record.projectName,
      ...(nonEmpty(ext.issueId) === undefined ? {} : { issueId: ext.issueId }),
      ...(matchedStatus === undefined ? {} : { status: matchedStatus }),
      ...(matchedStatusCategory === undefined ? {} : { statusCategory: matchedStatusCategory }),
      terminal,
      nextState: record.liveState,
      elapsedMs: now - record.lastActivityAt,
    });
    this.broadcastUpdate(record);
    this.notifySessionSettled(wasBusy, record);
    return true;
  }

  private maybeSettleDeadHostPid(
    record: SessionRecord,
    now: number,
    hasPendingInteraction: boolean,
  ): boolean {
    if (
      !record.isActive ||
      record.beaconDriven !== true ||
      !isBusyState(record.liveState) ||
      hasPendingInteraction
    ) {
      return false;
    }
    const pid = record.terminal?.hostPid;
    if (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 1 || pid === process.pid) {
      return false;
    }
    if (now - record.lastActivityAt < this.deadHostPidSettleGraceMs) {
      return false;
    }
    if (this.isPidAlive(pid)) {
      return false;
    }
    const wasBusy = isBusyState(record.liveState);
    const hadActiveTool = record.activeTool !== undefined;
    record.liveState = hadActiveTool ? 'aborted' : 'idle';
    record.isActive = false;
    this.retireOrphanExecutionState(record);
    this.clearPendingSteeringForSession(record.cwd, record.sessionId);
    this.log(
      `${record.projectName} 本地进程 hostPid=${pid} 已退出，自动收口为 ${record.liveState}`,
    );
    this.trace('dead_host_pid_settled', {
      sessionId: record.sessionId,
      project: record.projectName,
      hostPid: pid,
      hadActiveTool,
      nextState: record.liveState,
      elapsedMs: now - record.lastActivityAt,
    });
    this.broadcastUpdate(record);
    this.notifySessionSettled(wasBusy, record);
    return true;
  }

  private observeExternalTaskForRecord(record: SessionRecord): void {
    if (this.externalTaskResolvers.length === 0) {
      return;
    }
    const pathInfo = parseExternalTaskWorkdirPath(record.cwd);
    const currentIssueId = nonEmpty(record.externalTask?.issueId);
    if (pathInfo === undefined && currentIssueId === undefined) {
      return;
    }
    if (record.externalTaskResolveInFlight === true) {
      return;
    }
    const providerHint = nonEmpty(record.externalTask?.provider) ?? nonEmpty(pathInfo?.provider);
    const workspaceId = nonEmpty(record.externalTask?.workspaceId) ?? pathInfo?.workspaceId;
    const taskShortId = nonEmpty(record.externalTask?.taskShortId) ?? pathInfo?.taskShortId;
    const identityAliases =
      this.focusFilter.identityAliases.length > 0 ? this.focusFilter.identityAliases : undefined;
    const lookupInput: ExternalTaskLookupInput = {
      cwd: record.cwd,
      ...(providerHint === undefined ? {} : { provider: providerHint }),
      ...(workspaceId === undefined ? {} : { workspaceId }),
      ...(taskShortId === undefined ? {} : { taskShortId }),
      ...(currentIssueId === undefined ? {} : { issueId: currentIssueId }),
      ...(identityAliases === undefined ? {} : { identityAliases }),
    };
    const resolver = this.externalTaskResolvers.find(
      (candidate) => candidate.canResolve?.(lookupInput) ?? true,
    );
    if (resolver === undefined) {
      return;
    }
    const lookupKey = `${providerHint ?? ''}::${normalizeCwdKey(record.cwd)}::${currentIssueId ?? ''}`;
    const now = this.now();
    const hasRichContext =
      nonEmpty(record.externalTask?.identifier) !== undefined &&
      (record.externalTask?.issueTree?.length ?? 0) > 0 &&
      record.externalTask?.ownership !== 'unknown';
    if (
      record.externalTaskResolvedKey === lookupKey &&
      record.externalTaskResolvedAt !== undefined
    ) {
      const ttl = hasRichContext
        ? EXTERNAL_TASK_REFRESH_TTL_MS
        : EXTERNAL_TASK_RETRY_COOLDOWN_MS;
      if (now - record.externalTaskResolvedAt < ttl) {
        return;
      }
    }

    record.externalTaskResolveInFlight = true;
    void resolver
      .resolveTaskContext(lookupInput)
      .then((resolved) => {
        record.externalTaskResolveInFlight = false;
        record.externalTaskResolvedAt = this.now();
        record.externalTaskResolvedKey = lookupKey;
        if (resolved === undefined || !this.records.has(record.key)) {
          return;
        }
        const enriched: ExternalTaskContext = {
          ...(resolved.provider === undefined ? { provider: resolver.provider } : {}),
          ...(resolved.providerLabel === undefined && resolver.providerLabel !== undefined
            ? { providerLabel: resolver.providerLabel }
            : {}),
          ...resolved,
        };
        const merged = mergeExternalTaskContextPreservingHierarchy(record.externalTask, enriched);
        record.externalTask =
          deriveExternalTaskContextFromFacts(record.cwd, record.facts, merged) ?? merged;
        const resolvedProvider = nonEmpty(record.externalTask.provider) ?? providerHint ?? '';
        const resolvedIssueId = nonEmpty(record.externalTask.issueId) ?? '';
        record.externalTaskResolvedKey = `${resolvedProvider}::${normalizeCwdKey(record.cwd)}::${resolvedIssueId}`;
        const label =
          nonEmpty(record.externalTask.rootIdentifier) ??
          nonEmpty(record.externalTask.identifier);
        if (label !== undefined) {
          record.projectName = label;
        }
        const hasPendingInteraction =
          record.liveState === 'waiting_user' && this.interactions.hasPendingForSession(record);
        if (!this.maybeSettleCompletedExternalTask(record, this.now(), hasPendingInteraction)) {
          this.broadcastUpdate(record);
        }
      })
      .catch((error: unknown) => {
        record.externalTaskResolveInFlight = false;
        record.externalTaskResolvedAt = this.now();
        record.externalTaskResolvedKey = lookupKey;
        this.log(`external task resolve failed for ${record.sessionId}: ${errorMessage(error)}`);
      });
  }

  // --- snapshot ------------------------------------------------------------

  private maybeSyncActivePeerMutationsCache(force = false): void {
    if (!this.runtimeGuardrailHintsEnabled) {
      return;
    }
    const now = this.now();
    const peers = this.collectPeerSessionMutations({
      cwd: '',
      includeRecentNonRunning: true,
      excludeChildSessions: false,
      resolveRelativeAgainstCwd: true,
      onlyRecentMutations: true,
    });
    const entries: ActivePeerMutationCacheEntry[] = [];
    for (const peer of peers) {
      const record = this.findRecord(peer.sessionId);
      const cwd = nonEmpty(record?.cwd);
      if (cwd === undefined || peer.mutatedFiles.length === 0) {
        continue;
      }
      const normFiles: string[] = [];
      for (const filePath of peer.mutatedFiles) {
        const cleanFile = filePath.trim();
        if (cleanFile.length === 0) continue;
        let rel = cleanFile;
        if (isAbsolute(cleanFile)) {
          const candidateRel = relativePath(cwd, cleanFile).replace(/\\/gu, '/');
          if (
            candidateRel.length > 0 &&
            candidateRel !== '..' &&
            !candidateRel.startsWith('../') &&
            !isAbsolute(candidateRel)
          ) {
            rel = candidateRel;
          }
        }
        if (!normFiles.includes(rel)) {
          normFiles.push(rel);
        }
      }
      if (normFiles.length === 0) {
        continue;
      }
      entries.push({
        sessionId: peer.sessionId,
        cwd,
        mutatedFiles: normFiles,
        updatedAt: now,
      });
    }
    const digest = entries
      .map((entry) => `${entry.sessionId}@${entry.cwd}:${[...entry.mutatedFiles].sort().join(',')}`)
      .sort()
      .join('|');
    if (
      !force &&
      digest === this.lastActivePeersCacheDigest &&
      (entries.length === 0 || now - this.lastActivePeersCacheSyncAt < 2000)
    ) {
      return;
    }
    this.lastActivePeersCacheSyncAt = now;
    this.lastActivePeersCacheDigest = digest;
    writeActivePeerMutationsCacheSync(entries, {
      ...(this.options.homeDir === undefined ? {} : { homeDir: this.options.homeDir }),
      nowMs: now,
    });
  }

  private broadcastSnapshot(): void {
    this.maybeSyncActivePeerMutationsCache();
    if (this.pendingWorkspacesFlushTimer !== undefined) {
      clearTimeout(this.pendingWorkspacesFlushTimer);
      this.pendingWorkspacesFlushTimer = undefined;
    }
    this.pendingWorkspacesRecord = undefined;
    const workspaces = this.getWorkspaces();
    const llmUsage = this.getUsageSummary();
    const pendingInteractions = this.getPendingInteractions();
    const harnessWorkshop = this.options.getHarnessWorkshop?.();
    const agentSources = this.options.getAgentSources?.();
    const llmConfig = this.llmIpc.handlers.getLlmConfig?.();
    const projectRetrospective = this.options.projectRetrospective?.getSnapshot();
    const autoCompactAudit = this.autoCompactAuditStore.getSnapshot();
    const approvalAudit = this.buildApprovalAuditSnapshot();
    const commandSloConfig = this.commandSloOverridesStore.getSnapshot(this.now());
    this.lastBroadcastAlertSignatureByKey.clear();
    this.lastBroadcastWorkspacesJson = undefined;
    this.lastBroadcastWorkspacesAt = 0;

    const obs = this.assetWorkbenchSnapshotCache?.observability;
    const includeObservability = obs !== undefined && obs !== this.lastBroadcastObservabilityRef;
    if (includeObservability) {
      this.lastBroadcastObservabilityRef = obs;
    }

    const agentSourcesJson = agentSources === undefined ? undefined : JSON.stringify(agentSources);
    const includeAgentSources =
      agentSources !== undefined && agentSourcesJson !== this.lastBroadcastAgentSourcesJson;
    if (includeAgentSources) {
      this.lastBroadcastAgentSourcesJson = agentSourcesJson;
    }

    let includeHarnessWorkshop = false;
    if (harnessWorkshop !== undefined && harnessWorkshop !== this.lastBroadcastHarnessWorkshopRef) {
      const json = JSON.stringify(harnessWorkshop);
      if (json !== this.lastBroadcastHarnessWorkshopJson) {
        includeHarnessWorkshop = true;
        this.lastBroadcastHarnessWorkshopJson = json;
      }
      this.lastBroadcastHarnessWorkshopRef = harnessWorkshop;
    }

    const managedArtifacts = this.latestManagedArtifacts;
    const includeManagedArtifacts =
      managedArtifacts !== undefined && managedArtifacts !== this.lastBroadcastManagedArtifactsRef;
    if (includeManagedArtifacts) {
      this.lastBroadcastManagedArtifactsRef = managedArtifacts;
    }

    const llmConfigJson = llmConfig === undefined ? undefined : JSON.stringify(llmConfig);
    const includeLlmConfig =
      llmConfig !== undefined && llmConfigJson !== this.lastBroadcastLlmConfigJson;
    if (includeLlmConfig) {
      this.lastBroadcastLlmConfigJson = llmConfigJson;
    }

    let includeProjectRetrospective = false;
    if (
      projectRetrospective !== undefined &&
      projectRetrospective !== this.lastBroadcastProjectRetrospectiveRef
    ) {
      const json = JSON.stringify(projectRetrospective);
      if (json !== this.lastBroadcastProjectRetrospectiveJson) {
        includeProjectRetrospective = true;
        this.lastBroadcastProjectRetrospectiveJson = json;
      }
      this.lastBroadcastProjectRetrospectiveRef = projectRetrospective;
    }

    const contextPolicy = this.latestContextPolicySnapshot;
    const includeContextPolicy =
      contextPolicy !== undefined && contextPolicy !== this.lastBroadcastContextPolicyRef;
    if (includeContextPolicy) {
      this.lastBroadcastContextPolicyRef = contextPolicy;
    }

    const autoCompactAuditJson = JSON.stringify({ ...autoCompactAudit, generatedAt: 0 });
    const includeAutoCompactAudit = autoCompactAuditJson !== this.lastBroadcastAutoCompactAuditJson;
    if (includeAutoCompactAudit) {
      this.lastBroadcastAutoCompactAuditJson = autoCompactAuditJson;
    }

    const approvalAuditJson = JSON.stringify({ ...approvalAudit, ts: 0 });
    const includeApprovalAudit = approvalAuditJson !== this.lastBroadcastApprovalAuditJson;
    if (includeApprovalAudit) {
      this.lastBroadcastApprovalAuditJson = approvalAuditJson;
    }

    const commandSloConfigJson = JSON.stringify(commandSloConfig);
    const includeCommandSloConfig = commandSloConfigJson !== this.lastBroadcastCommandSloConfigJson;
    if (includeCommandSloConfig) {
      this.lastBroadcastCommandSloConfigJson = commandSloConfigJson;
    }

    const body = {
      type: 'snapshot' as const,
      sessions: this.getSnapshots().map((snapshot) => this.compactSnapshotForWire(snapshot)),
      workspaces,
      notch: this.computeNotchPillState(workspaces),
      ...(llmUsage === undefined ? {} : { llmUsage }),
      pendingInteractions,
      // assetCandidates 由 asset_candidates_update 独占下发，避免 snapshot 重复携带大数组。
      ...(includeObservability ? { distilledObservability: obs } : {}),
      ...(includeAgentSources ? { agentSources } : {}),
      ...(includeHarnessWorkshop ? { harnessWorkshop } : {}),
      ...(includeManagedArtifacts ? { managedArtifacts } : {}),
      ...(includeLlmConfig ? { llmConfig } : {}),
      ...(includeProjectRetrospective ? { projectRetrospective } : {}),
      ...(includeContextPolicy ? { contextPolicy } : {}),
      ...(includeAutoCompactAudit ? { autoCompactAudit } : {}),
      ...(includeApprovalAudit ? { approvalAudit } : {}),
      ...(includeCommandSloConfig ? { commandSloConfig } : {}),
    };

    if (this.broadcastDebounceMs > 0 && this.started) {
      const bodyJson = JSON.stringify(body);
      if (bodyJson === this.lastBroadcastSnapshotBodyJson) {
        return;
      }
      this.lastBroadcastSnapshotBodyJson = bodyJson;
    }

    this.options.ipc.broadcast({
      ...body,
      ts: this.now(),
    });
  }

  private async refreshContextPolicySnapshot(): Promise<ContextPolicySnapshot> {
    const policy = this.contextPolicyStore.getPolicy();
    const snapshot = await this.agentContextSync.inspectSnapshot(policy);
    this.latestContextPolicySnapshot = snapshot;
    return snapshot;
  }

  private async handleContextPolicyGet(): Promise<ContextPolicySnapshot> {
    return this.refreshContextPolicySnapshot();
  }

  private async handleContextPolicyUpdate(req: {
    readonly target: 'headless_default' | 'agent';
    readonly sourceId?: ManagedAgentSourceId;
    readonly preset: ContextCompactPresetId;
    readonly forceTakeover?: boolean;
  }): Promise<ContextPolicySnapshot> {
    const current = this.contextPolicyStore.getPolicy();
    const nowMs = this.now();

    if (req.target === 'headless_default') {
      const nextPolicy = this.contextPolicyStore.savePolicy({
        ...current,
        surfaces: {
          ...current.surfaces,
          headless_orchestrated: presetSpecForId(req.preset),
        },
        updatedAt: nowMs,
      });
      const snapshot = await this.agentContextSync.inspectSnapshot(nextPolicy);
      this.latestContextPolicySnapshot = snapshot;
      return snapshot;
    }

    const sourceId = req.sourceId;
    if (sourceId === undefined) {
      return this.refreshContextPolicySnapshot();
    }

    if (req.preset === 'native_default') {
      await this.agentContextSync.resetAgentToBackup(sourceId);
      const nextOverrides = { ...current.agentOverrides };
      delete nextOverrides[sourceId];
      const nextPolicy = this.contextPolicyStore.savePolicy({
        ...current,
        agentOverrides: nextOverrides,
        updatedAt: nowMs,
      });
      const snapshot = await this.agentContextSync.inspectSnapshot(nextPolicy);
      this.latestContextPolicySnapshot = snapshot;
      const timer = setTimeout(() => {
        void this.refreshManagedArtifacts().catch(() => undefined);
      }, 0);
      if (typeof timer.unref === 'function') timer.unref();
      return snapshot;
    }

    const syncResult = await this.agentContextSync.applyAgentPolicy({
      sourceId,
      preset: req.preset,
      policy: current,
      forceTakeover: req.forceTakeover === true,
    });

    let nextPolicy = current;
    if (syncResult.syncStatus !== 'error') {
      const prevOverride = current.agentOverrides?.[sourceId];
      nextPolicy = this.contextPolicyStore.savePolicy({
        ...current,
        agentOverrides: {
          ...current.agentOverrides,
          [sourceId]: {
            preset: req.preset,
            syncExternalConfig:
              syncResult.syncStatus === 'observe_only'
                ? false
                : prevOverride?.syncExternalConfig ?? true,
            ...(prevOverride?.headlessOverride === undefined
              ? {}
              : { headlessOverride: prevOverride.headlessOverride }),
            ...(prevOverride?.interactiveOverride === undefined
              ? {}
              : { interactiveOverride: prevOverride.interactiveOverride }),
          },
        },
        updatedAt: nowMs,
      });
    }

    const snapshot = await this.agentContextSync.inspectSnapshot(nextPolicy);
    this.latestContextPolicySnapshot = snapshot;
    if (syncResult.ok) {
      const timer = setTimeout(() => {
        void this.refreshManagedArtifacts().catch(() => undefined);
      }, 0);
      if (typeof timer.unref === 'function') timer.unref();
    }
    return snapshot;
  }

  private async handleContextPolicyResetAgent(req: {
    readonly sourceId: ManagedAgentSourceId;
  }): Promise<ContextPolicySnapshot> {
    await this.agentContextSync.resetAgentToBackup(req.sourceId);
    const current = this.contextPolicyStore.getPolicy();
    if (current.agentOverrides?.[req.sourceId] !== undefined) {
      const nextOverrides = { ...current.agentOverrides };
      delete nextOverrides[req.sourceId];
      this.contextPolicyStore.savePolicy({
        ...current,
        agentOverrides: nextOverrides,
        updatedAt: this.now(),
      });
    }
    const snapshot = await this.refreshContextPolicySnapshot();
    const timer = setTimeout(() => {
      void this.refreshManagedArtifacts().catch(() => undefined);
    }, 0);
    if (typeof timer.unref === 'function') timer.unref();
    return snapshot;
  }

  private async handleContextPolicyAdoptExternal(req: {
    readonly sourceId: ManagedAgentSourceId;
  }): Promise<ContextPolicySnapshot> {
    const adoptResult = await this.agentContextSync.adoptExternalConfig(req.sourceId);
    if (adoptResult.ok) {
      const current = this.contextPolicyStore.getPolicy();
      const adopted = adoptResult.adoptedPreset ?? 'native_default';
      if (adopted === 'native_default') {
        if (current.agentOverrides?.[req.sourceId] !== undefined) {
          const nextOverrides = { ...current.agentOverrides };
          delete nextOverrides[req.sourceId];
          this.contextPolicyStore.savePolicy({
            ...current,
            agentOverrides: nextOverrides,
            updatedAt: this.now(),
          });
        }
      } else {
        const prevOverride = current.agentOverrides?.[req.sourceId];
        this.contextPolicyStore.savePolicy({
          ...current,
          agentOverrides: {
            ...current.agentOverrides,
            [req.sourceId]: {
              preset: adopted,
              syncExternalConfig: true,
              ...(prevOverride?.headlessOverride === undefined
                ? {}
                : { headlessOverride: prevOverride.headlessOverride }),
              ...(prevOverride?.interactiveOverride === undefined
                ? {}
                : { interactiveOverride: prevOverride.interactiveOverride }),
            },
          },
          updatedAt: this.now(),
        });
      }
      const timer = setTimeout(() => {
        void this.refreshManagedArtifacts().catch(() => undefined);
      }, 0);
      if (typeof timer.unref === 'function') timer.unref();
    }
    return this.refreshContextPolicySnapshot();
  }

  private collectSessionContextPolicyMaps(): {
    readonly contextBudgetBySessionId: ReadonlyMap<string, ResolvedContextBudget>;
    readonly autoCompactStatusBySessionId: ReadonlyMap<string, SessionAutoCompactStatus>;
  } {
    const policy = this.contextPolicyStore.getPolicy();
    const probeBySource = new Map(
      (this.latestContextPolicySnapshot?.agents ?? []).map((agent) => [agent.sourceId, agent]),
    );
    const contextBudgetBySessionId = new Map<string, ResolvedContextBudget>();
    const autoCompactStatusBySessionId = new Map<string, SessionAutoCompactStatus>();

    for (const record of this.records.values()) {
      const normalizedSource = normalizeContextAgentSource(record.agentType);
      const probedView =
        normalizedSource !== undefined ? probeBySource.get(normalizedSource) : undefined;
      const surface = detectExecutionSurface({
        cwd: record.cwd,
        hasExternalTask: record.externalTask !== undefined,
        externalTaskId: nonEmpty(record.externalTask?.issueId),
        orchestrator: nonEmpty(record.externalTask?.provider),
      });
      const projection = record.engine.getProjection();
      const telemetryWindow = projection.hygieneTelemetry?.contextWindowTokens;
      const modelPhysicalWindow =
        telemetryWindow !== undefined && telemetryWindow > 0
          ? telemetryWindow
          : probedView?.modelPhysicalWindow;
      const budget = resolveContextBudget({
        agentSource: record.agentType,
        executionSurface: surface,
        ...(probedView?.modelLabel === undefined ? {} : { model: probedView.modelLabel }),
        ...(modelPhysicalWindow === undefined ? {} : { modelPhysicalWindow }),
        ...(probedView?.harnessEffectiveWindow === undefined
          ? {}
          : { harnessEffectiveWindow: probedView.harnessEffectiveWindow }),
        policy,
      });
      contextBudgetBySessionId.set(record.sessionId, budget);

      const status = this.autoCompactStateStore.getSessionStatus(record.sessionId);
      if (status !== undefined) {
        autoCompactStatusBySessionId.set(record.sessionId, status);
      }
    }

    return { contextBudgetBySessionId, autoCompactStatusBySessionId };
  }

  private wakeTailerForEvent(agentType: string, sessionPath?: string): void {
    try {
      this.options.onWakeTailer?.(agentType, sessionPath);
    } catch (error) {
      this.log(`onWakeTailer failed: ${errorMessage(error)}`);
    }
    const sourceId = normalizeContextAgentSource(agentType);
    if (sourceId !== undefined) {
      try {
        this.options.sourceRegistry?.wakeTailer?.(sourceId);
      } catch (error) {
        this.log(`sourceRegistry.wakeTailer failed: ${errorMessage(error)}`);
      }
    }
    if (sessionPath !== undefined) {
      void this.watchFile(sessionPath);
    }
  }

  private handleCompactionBeaconEvent(
    record: SessionRecord,
    event: BeaconEvent,
    sessionPath: string | undefined,
  ): void {
    const compaction = event.compaction;
    const projection = record.engine.getProjection();
    const currentTurnIndex = projection.hygieneTelemetry?.turnCount ?? projection.summary.totalTurns;

    if (
      event.kind === 'compact_skipped' ||
      (compaction !== undefined && compaction.outcome !== 'succeeded')
    ) {
      this.updateAutoCompactStateFromNonSuccessBeacon(record, event, currentTurnIndex);
      if (compaction?.outcome === 'failed' || compaction?.outcome === 'circuit_broken') {
        this.recordAutoCompactGuardTrace(record, event, compaction);
      }
      if (
        compaction !== undefined &&
        compaction.triggerSource === 'vigil_auto' &&
        (event.kind === 'compact_end' || event.kind === 'compact_skipped')
      ) {
        this.recordAutoCompactAuditFromBeacon(record, event, compaction, currentTurnIndex);
      }
      return;
    }

    // compact_end with succeeded (or omitted compaction payload)
    this.wakeTailerForEvent(record.agentType, sessionPath ?? record.sourcePath);

    if (compaction === undefined) {
      return;
    }

    const existing = this.autoCompactStateStore.getSessionStatus(record.sessionId);
    const alreadyRecordedByRunner =
      existing?.lastSucceededAt !== undefined &&
      Math.abs(event.ts - existing.lastSucceededAt) <= 2_000 &&
      (compaction.tokensAfter === undefined || existing.lastTokensAfter === compaction.tokensAfter);

    if (!alreadyRecordedByRunner) {
      const nextStatus = recordAutoCompactAttempt({
        sessionId: record.sessionId,
        ...(existing === undefined ? {} : { previousState: existing }),
        outcome: 'succeeded',
        currentTurnIndex,
        nowMs: event.ts,
        ...(compaction.tokensBefore === undefined ? {} : { tokensBefore: compaction.tokensBefore }),
        ...(compaction.tokensAfter === undefined ? {} : { tokensAfter: compaction.tokensAfter }),
        ...(compaction.thresholdTokens === undefined
          ? {}
          : { thresholdTokens: compaction.thresholdTokens }),
      });
      this.autoCompactStateStore.saveSessionStatus(nextStatus);
    }

    if (compaction.tokensBefore !== undefined && compaction.tokensAfter !== undefined) {
      const receipt = buildAutoCompactReceipt({
        triggerSource: compaction.triggerSource,
        tokensBefore: compaction.tokensBefore,
        tokensAfter: compaction.tokensAfter,
        completedAt: event.ts,
      });
      this.autoCompactReceiptsBySessionId.set(record.sessionId, receipt);
    }

    const enrichedExisting = this.tryEnrichExistingCompactionFact(record, event.ts, compaction);
    if (!enrichedExisting) {
      this.enqueuePendingCompactionEnrichment(record.sessionId, event.ts, compaction);
    }

    const shouldRecordAudit =
      event.kind === 'compact_end' &&
      (compaction.triggerSource === 'vigil_auto' ||
        (compaction.triggerSource === 'harness_native' &&
          this.isHeadlessSessionForCompactAudit(record, sessionPath)));
    if (shouldRecordAudit) {
      this.recordAutoCompactAuditFromBeacon(record, event, compaction, currentTurnIndex);
    }
  }

  private isHeadlessSessionForCompactAudit(
    record: SessionRecord,
    sessionPath: string | undefined,
  ): boolean {
    if (
      'executionSurface' in record &&
      (record as { readonly executionSurface?: string }).executionSurface === 'headless_orchestrated'
    ) {
      return true;
    }
    if (record.externalTask !== undefined) {
      return true;
    }
    if (isHeadlessOrchestratedWorkdir(record.cwd)) {
      return true;
    }
    for (const candidate of [sessionPath, record.sourcePath]) {
      if (candidate === undefined) continue;
      if (candidate.replace(/\\/gu, '/').includes('/.multica/pi-sessions/')) {
        return true;
      }
    }
    return false;
  }

  private async runAutoCompactAuditBackfill(): Promise<void> {
    try {
      const homeDir = this.options.homeDir;
      const result = await backfillHeadlessAutoCompactAudit({
        auditStore: this.autoCompactAuditStore,
        stateStorePath: defaultAutoCompactStatePath(homeDir),
        multicaPiSessionsDir: join(nonEmpty(homeDir) ?? homedir(), '.multica', 'pi-sessions'),
        nowMs: this.now(),
        onError: (error) => this.log(`autoCompactAudit backfill error: ${errorMessage(error)}`),
      });
      if (result.addedCount > 0 && this.started) {
        this.broadcastAutoCompactAudit();
      }
    } catch (error) {
      this.log(`autoCompactAudit backfill failed: ${errorMessage(error)}`);
    }
  }

  private broadcastAutoCompactAudit(snapshot?: AutoCompactAuditSnapshot): void {
    this.options.ipc.broadcast({
      type: 'auto_compact_audit_snapshot',
      snapshot: snapshot ?? this.autoCompactAuditStore.getSnapshot(),
      ts: this.now(),
    });
  }

  private broadcastCacheKeepaliveAudit(snapshot?: CacheKeepaliveAuditSnapshot): void {
    this.options.ipc.broadcast({
      type: 'cache_keepalive_audit_snapshot',
      snapshot: snapshot ?? this.cacheKeepaliveCoordinator.getAuditSnapshot(),
      ts: this.now(),
    });
  }

  private recordAutoCompactAuditFromBeacon(
    record: SessionRecord,
    event: BeaconEvent,
    compaction: BeaconCompactionPayload,
    currentTurnIndex: number,
  ): void {
    try {
      const auditOutcome: AutoCompactAuditOutcome =
        compaction.outcome === 'failed' && compaction.timedOut === true
          ? 'timed_out'
          : compaction.outcome;
      const latestStatus = this.autoCompactStateStore.getSessionStatus(record.sessionId);
      const tokensBefore = compaction.tokensBefore;
      const tokensAfter = compaction.tokensAfter;
      const hasTokenDelta =
        tokensBefore !== undefined &&
        Number.isFinite(tokensBefore) &&
        tokensBefore > 0 &&
        tokensAfter !== undefined &&
        Number.isFinite(tokensAfter) &&
        tokensAfter >= 0;
      const reclaimedTokens = hasTokenDelta
        ? Math.max(0, tokensBefore - tokensAfter)
        : undefined;
      const reclaimedRatio =
        hasTokenDelta && reclaimedTokens !== undefined
          ? Number((reclaimedTokens / tokensBefore).toFixed(4))
          : undefined;
      const circuitState = compaction.circuitState ?? latestStatus?.circuitState;
      const circuitReason = compaction.circuitReason ?? latestStatus?.circuitReason;
      const clippedError = clipAutoCompactErrorMessage(compaction.errorMessage);
      const projectName = nonEmpty(record.projectName);
      const externalTaskIdentifier = nonEmpty(record.externalTask?.identifier);
      const entry: AutoCompactAuditRecord = {
        id: `compact_audit:${record.sessionId}:${compaction.triggerSource}:${Math.round(event.ts)}:${auditOutcome}:${compaction.skipReason ?? 'none'}`,
        ts: event.ts,
        sessionId: record.sessionId,
        agentType: record.agentType,
        ...(projectName === undefined ? {} : { projectName }),
        ...(externalTaskIdentifier === undefined ? {} : { externalTaskIdentifier }),
        triggerSource: compaction.triggerSource,
        outcome: auditOutcome,
        ...(compaction.skipReason === undefined ? {} : { skipReason: compaction.skipReason }),
        ...(circuitState === undefined ? {} : { circuitState }),
        ...(circuitReason === undefined ? {} : { circuitReason }),
        ...(Number.isFinite(currentTurnIndex) && currentTurnIndex >= 0
          ? { turnIndex: Math.round(currentTurnIndex) }
          : {}),
        ...(tokensBefore === undefined ? {} : { tokensBefore }),
        ...(tokensAfter === undefined ? {} : { tokensAfter }),
        ...(reclaimedTokens === undefined ? {} : { reclaimedTokens }),
        ...(reclaimedRatio === undefined ? {} : { reclaimedRatio }),
        ...(compaction.thresholdTokens === undefined
          ? {}
          : { thresholdTokens: compaction.thresholdTokens }),
        ...(compaction.durationMs === undefined ? {} : { durationMs: compaction.durationMs }),
        ...(compaction.timedOut === true ? { timedOut: true } : {}),
        ...(clippedError === undefined ? {} : { errorMessage: clippedError }),
      };
      if (this.autoCompactAuditStore.record(entry)) {
        this.broadcastAutoCompactAudit();
      }
    } catch (error) {
      this.log(`recordAutoCompactAuditFromBeacon failed: ${errorMessage(error)}`);
    }
  }

  private updateAutoCompactStateFromNonSuccessBeacon(
    record: SessionRecord,
    event: BeaconEvent,
    currentTurnIndex: number,
  ): void {
    const compaction = event.compaction;
    const existing = this.autoCompactStateStore.getSessionStatus(record.sessionId);

    // 若 pi-beacon-v3 刚同步过同时间戳状态，避免重复递增 attemptCount
    // （Beacon 写盘 `finishedAt` 与随后的 `emitBeacon` 存在毫秒级间隔，容差 2_000ms）
    if (
      existing?.updatedAt !== undefined &&
      Math.abs(event.ts - existing.updatedAt) <= 2_000 &&
      (compaction === undefined ||
        (compaction.outcome === 'failed' &&
          existing.lastAttemptAt !== undefined &&
          Math.abs(event.ts - existing.lastAttemptAt) <= 2_000) ||
        compaction.outcome === 'skipped')
    ) {
      return;
    }

    if (compaction?.outcome === 'failed') {
      const nextStatus = recordAutoCompactAttempt({
        sessionId: record.sessionId,
        ...(existing === undefined ? {} : { previousState: existing }),
        outcome: 'failed',
        currentTurnIndex,
        nowMs: event.ts,
        ...(compaction.thresholdTokens === undefined
          ? {}
          : { thresholdTokens: compaction.thresholdTokens }),
      });
      this.autoCompactStateStore.saveSessionStatus(nextStatus);
      return;
    }

    if (
      compaction?.outcome === 'circuit_broken' ||
      compaction?.skipReason === 'circuit_broken_floor_saturated' ||
      compaction?.skipReason === 'circuit_broken_repeated_failure'
    ) {
      const circuitReason =
        compaction?.skipReason === 'circuit_broken_floor_saturated'
          ? ('floor_saturated' as const)
          : compaction?.skipReason === 'circuit_broken_repeated_failure'
            ? ('repeated_failure' as const)
            : existing?.circuitReason ?? ('repeated_failure' as const);
      this.autoCompactStateStore.saveSessionStatus({
        sessionId: record.sessionId,
        circuitState: 'circuit_broken',
        circuitReason,
        circuitBroken: true,
        attemptCount: existing?.attemptCount ?? 0,
        consecutiveLowYieldCount: existing?.consecutiveLowYieldCount ?? 0,
        consecutiveFailureCount: existing?.consecutiveFailureCount ?? 0,
        currentTurnIndex,
        ...(existing?.lastAttemptTurnIndex === undefined
          ? {}
          : { lastAttemptTurnIndex: existing.lastAttemptTurnIndex }),
        ...(existing?.lastAttemptAt === undefined ? {} : { lastAttemptAt: existing.lastAttemptAt }),
        ...(existing?.lastSucceededAt === undefined
          ? {}
          : { lastSucceededAt: existing.lastSucceededAt }),
        ...(existing?.lastTokensBefore === undefined
          ? {}
          : { lastTokensBefore: existing.lastTokensBefore }),
        ...(existing?.lastTokensAfter === undefined
          ? {}
          : { lastTokensAfter: existing.lastTokensAfter }),
        ...(compaction?.thresholdTokens !== undefined
          ? { lastThresholdTokens: Math.round(compaction.thresholdTokens) }
          : existing?.lastThresholdTokens !== undefined
            ? { lastThresholdTokens: existing.lastThresholdTokens }
            : {}),
        updatedAt: event.ts,
      });
      return;
    }

    // skipped / backoff / cooldown
    const derivedCircuitState =
      compaction?.skipReason === 'backoff_active'
        ? ('backoff' as const)
        : compaction?.skipReason === 'turn_or_time_cooldown'
          ? ('cooldown' as const)
          : existing?.circuitState ?? ('armed' as const);

    this.autoCompactStateStore.saveSessionStatus({
      sessionId: record.sessionId,
      circuitState: derivedCircuitState,
      ...(existing?.circuitReason === undefined ? {} : { circuitReason: existing.circuitReason }),
      circuitBroken: existing?.circuitBroken ?? false,
      attemptCount: existing?.attemptCount ?? 0,
      consecutiveLowYieldCount: existing?.consecutiveLowYieldCount ?? 0,
      consecutiveFailureCount: existing?.consecutiveFailureCount ?? 0,
      currentTurnIndex,
      ...(existing?.lastAttemptTurnIndex === undefined
        ? {}
        : { lastAttemptTurnIndex: existing.lastAttemptTurnIndex }),
      ...(existing?.lastAttemptAt === undefined ? {} : { lastAttemptAt: existing.lastAttemptAt }),
      ...(existing?.lastSucceededAt === undefined
        ? {}
        : { lastSucceededAt: existing.lastSucceededAt }),
      ...(existing?.lastTokensBefore === undefined
        ? {}
        : { lastTokensBefore: existing.lastTokensBefore }),
      ...(existing?.lastTokensAfter === undefined
        ? {}
        : { lastTokensAfter: existing.lastTokensAfter }),
      ...(compaction?.thresholdTokens !== undefined
        ? { lastThresholdTokens: Math.round(compaction.thresholdTokens) }
        : existing?.lastThresholdTokens !== undefined
          ? { lastThresholdTokens: existing.lastThresholdTokens }
          : {}),
      ...(existing?.backoffUntilTurn === undefined
        ? {}
        : { backoffUntilTurn: existing.backoffUntilTurn }),
      updatedAt: event.ts,
    });
  }

  private recordAutoCompactGuardTrace(
    record: SessionRecord,
    event: BeaconEvent,
    compaction: BeaconCompactionPayload,
  ): void {
    try {
      const traceId = buildDeterministicTraceId([
        'auto_compact_guard',
        record.sessionId,
        String(event.ts),
        compaction.outcome,
      ]);
      const summary =
        compaction.outcome === 'circuit_broken'
          ? `自动上下文整理已熔断保护（${compaction.skipReason ?? 'floor_saturated_or_repeated_failure'}）`
          : '自动上下文整理执行失败，已触发退避保护';
      this.immuneTraceStore.record({
        traceId,
        timestamp: event.ts,
        sessionId: record.sessionId,
        agent: record.agentType,
        ...(nonEmpty(record.projectName) === undefined ? {} : { projectKey: record.projectName }),
        ruleId: 'auto_compact_guard',
        category: 'hygiene',
        mode: compaction.outcome === 'circuit_broken' ? 'soft_block' : 'alert',
        evidence: {
          citedFactIds: [],
          summary,
          metrics: {
            ...(compaction.tokensBefore === undefined
              ? {}
              : { tokensBefore: compaction.tokensBefore }),
            ...(compaction.tokensAfter === undefined ? {} : { tokensAfter: compaction.tokensAfter }),
            ...(compaction.thresholdTokens === undefined
              ? {}
              : { thresholdTokens: compaction.thresholdTokens }),
          },
        },
        counterfactual: {
          status: 'inconclusive',
        },
        userFeedback: 'none',
      });
    } catch (error) {
      this.log(`recordAutoCompactGuardTrace failed: ${errorMessage(error)}`);
    }
  }

  private mergeCompactionFactWithPayload(
    fact: CompactionFact,
    compaction: BeaconCompactionPayload,
  ): CompactionFact {
    return {
      ...fact,
      triggerSource: compaction.triggerSource,
      ...(compaction.tokensBefore !== undefined
        ? { tokensBefore: compaction.tokensBefore }
        : fact.tokensBefore !== undefined
          ? { tokensBefore: fact.tokensBefore }
          : {}),
      ...(compaction.tokensAfter !== undefined
        ? { tokensAfter: compaction.tokensAfter }
        : fact.tokensAfter !== undefined
          ? { tokensAfter: fact.tokensAfter }
          : {}),
      ...(compaction.thresholdTokens !== undefined
        ? { thresholdTokens: compaction.thresholdTokens }
        : fact.thresholdTokens !== undefined
          ? { thresholdTokens: fact.thresholdTokens }
          : {}),
      ...(compaction.durationMs !== undefined
        ? { durationMs: compaction.durationMs }
        : fact.durationMs !== undefined
          ? { durationMs: fact.durationMs }
          : {}),
    };
  }

  private tryEnrichExistingCompactionFact(
    record: SessionRecord,
    beaconTs: number,
    compaction: BeaconCompactionPayload,
  ): boolean {
    const COMPACTION_MATCH_WINDOW_MS = 5_000;
    const mutableFacts = record.facts as FactEvent[];
    let bestIdx = -1;
    let bestDelta = Number.POSITIVE_INFINITY;
    for (let i = mutableFacts.length - 1; i >= 0; i -= 1) {
      const fact = mutableFacts[i];
      if (fact?.kind !== 'compaction') continue;
      const delta = Math.abs(fact.ts - beaconTs);
      if (delta <= COMPACTION_MATCH_WINDOW_MS && delta < bestDelta) {
        bestDelta = delta;
        bestIdx = i;
      }
    }
    if (bestIdx < 0) {
      return false;
    }

    const existing = mutableFacts[bestIdx] as CompactionFact;
    mutableFacts[bestIdx] = this.mergeCompactionFactWithPayload(existing, compaction);

    const prevAnnotations = record.engine.getProjection().annotations;
    const nextEngine = this.options.createEngine();
    nextEngine.appendAll(mutableFacts);
    for (const annotation of prevAnnotations) {
      try {
        nextEngine.attachAnnotation(annotation);
      } catch {
        // Ignore stale annotation re-attachment
      }
    }
    record.engine = nextEngine;
    return true;
  }

  private enqueuePendingCompactionEnrichment(
    sessionId: string,
    beaconTs: number,
    compaction: BeaconCompactionPayload,
  ): void {
    const queue = this.pendingCompactionEnrichments.get(sessionId) ?? [];
    const cutoff = beaconTs - 60_000;
    const pruned = queue.filter((item) => item.beaconTs >= cutoff);
    pruned.push({ beaconTs, compaction });
    if (pruned.length > 16) {
      pruned.splice(0, pruned.length - 16);
    }
    this.pendingCompactionEnrichments.set(sessionId, pruned);
  }

  private consumePendingCompactionEnrichment(
    record: SessionRecord,
    factTs: number,
  ): BeaconCompactionPayload | undefined {
    const COMPACTION_MATCH_WINDOW_MS = 5_000;
    const candidateKeys = [record.sessionId, ...record.aliases];
    let bestKey: string | undefined;
    let bestIdx = -1;
    let bestDelta = Number.POSITIVE_INFINITY;

    for (const key of candidateKeys) {
      const queue = this.pendingCompactionEnrichments.get(key);
      if (queue === undefined || queue.length === 0) continue;
      for (let i = 0; i < queue.length; i += 1) {
        const entry = queue[i]!;
        const delta = Math.abs(factTs - entry.beaconTs);
        if (delta <= COMPACTION_MATCH_WINDOW_MS && delta < bestDelta) {
          bestDelta = delta;
          bestKey = key;
          bestIdx = i;
        }
      }
    }

    if (bestKey === undefined || bestIdx < 0) {
      return undefined;
    }

    const queue = this.pendingCompactionEnrichments.get(bestKey)!;
    const [matched] = queue.splice(bestIdx, 1);
    if (queue.length === 0) {
      this.pendingCompactionEnrichments.delete(bestKey);
    }
    return matched?.compaction;
  }

  private enrichBatchCompactionEvents(
    record: SessionRecord,
    events: readonly FactEvent[],
  ): readonly FactEvent[] {
    let changed = false;
    const out: FactEvent[] = [];

    for (const ev of events) {
      if (ev.kind !== 'compaction') {
        out.push(ev);
        continue;
      }

      const pending = this.consumePendingCompactionEnrichment(record, ev.ts);
      const enriched =
        pending !== undefined ? this.mergeCompactionFactWithPayload(ev, pending) : ev;
      if (enriched !== ev) {
        changed = true;
      }

      if (enriched.tokensBefore !== undefined && enriched.tokensAfter !== undefined) {
        const currentReceipt = this.autoCompactReceiptsBySessionId.get(record.sessionId);
        if (
          currentReceipt === undefined ||
          enriched.ts >= currentReceipt.completedAt
        ) {
          this.autoCompactReceiptsBySessionId.set(
            record.sessionId,
            buildAutoCompactReceipt({
              triggerSource: enriched.triggerSource ?? 'harness_native',
              tokensBefore: enriched.tokensBefore,
              tokensAfter: enriched.tokensAfter,
              completedAt: enriched.ts,
            }),
          );
        }
      }

      out.push(enriched);
    }

    return changed ? out : events;
  }

  private broadcastUpdate(record: SessionRecord): void {
    if (this.broadcastDebounceMs <= 0) {
      this.emitSessionUpdates([record]);
      return;
    }
    this.pendingBroadcastRecords.set(record.key, record);
    if (!this.started || this.shouldFlushUpdateImmediately(record)) {
      this.flushPendingBroadcasts();
      return;
    }
    if (this.broadcastDebounceTimer === undefined) {
      this.broadcastDebounceTimer = setTimeout(() => {
        this.broadcastDebounceTimer = undefined;
        this.flushPendingBroadcasts();
      }, this.broadcastDebounceMs);
      if (typeof this.broadcastDebounceTimer.unref === 'function') {
        this.broadcastDebounceTimer.unref();
      }
    }
  }

  private computeUnresolvedAlertSignatureSet(record: SessionRecord): Set<string> {
    const items = new Set<string>();
    for (const alert of record.engine.getProjection().alerts) {
      if (alert.resolved !== true && (alert.severity === 'alert' || alert.severity === 'watch')) {
        items.add(`${alert.id}:${alert.severity}`);
      }
    }
    return items;
  }

  private serializeAlertSignatureSet(items: ReadonlySet<string>): string {
    if (items.size === 0) {
      return '';
    }
    return [...items].sort().join('\0');
  }

  private isUrgentStateTransition(record: SessionRecord): boolean {
    if (
      record.liveState === 'waiting_user' ||
      record.liveState === 'stalled' ||
      record.liveState === 'aborted'
    ) {
      return true;
    }
    const prevState = this.lastBroadcastLiveStateByKey.get(record.key);
    if (prevState !== record.liveState) {
      // Routine busy flips (e.g. thinking <-> executing_tool) stay coalesced inside the
      // trailing debounce window; entering/exiting idle/terminal states flushes immediately.
      if (prevState === undefined || !isBusyState(prevState) || !isBusyState(record.liveState)) {
        return true;
      }
    }
    return false;
  }

  private shouldFlushUpdateImmediately(record: SessionRecord): boolean {
    if (this.isUrgentStateTransition(record)) {
      return true;
    }
    const currentAlerts = this.computeUnresolvedAlertSignatureSet(record);
    if (currentAlerts.size === 0) {
      return false;
    }
    const prevRaw = this.lastBroadcastAlertSignatureByKey.get(record.key) ?? '';
    const prevAlerts = prevRaw.length === 0 ? undefined : new Set(prevRaw.split('\0'));
    for (const item of currentAlerts) {
      if (prevAlerts === undefined || !prevAlerts.has(item)) {
        return true;
      }
    }
    return false;
  }

  private scheduleDeferredWorkspacesFlush(record: SessionRecord, delayMs: number): void {
    this.pendingWorkspacesRecord = record;
    if (this.pendingWorkspacesFlushTimer !== undefined) {
      return;
    }
    this.pendingWorkspacesFlushTimer = setTimeout(() => {
      this.pendingWorkspacesFlushTimer = undefined;
      const deferred = this.pendingWorkspacesRecord;
      this.pendingWorkspacesRecord = undefined;
      if (deferred === undefined || !this.started) {
        return;
      }
      if (!this.records.has(deferred.key)) {
        return;
      }
      this.emitSessionUpdates([deferred]);
    }, Math.max(16, delayMs));
    if (typeof this.pendingWorkspacesFlushTimer.unref === 'function') {
      this.pendingWorkspacesFlushTimer.unref();
    }
  }

  private flushPendingBroadcasts(): void {
    if (this.broadcastDebounceTimer !== undefined) {
      clearTimeout(this.broadcastDebounceTimer);
      this.broadcastDebounceTimer = undefined;
    }
    if (this.pendingBroadcastRecords.size === 0) {
      return;
    }
    const batch = [...this.pendingBroadcastRecords.values()];
    this.pendingBroadcastRecords.clear();
    this.emitSessionUpdates(batch);
  }

  private emitSessionUpdates(records: readonly SessionRecord[]): void {
    if (records.length === 0) {
      return;
    }
    const ts = this.now();
    const hasUrgent = records.some((record) => this.isUrgentStateTransition(record));
    const elapsedSinceWorkspaces = ts - this.lastBroadcastWorkspacesAt;
    const throttleWorkspaces =
      this.broadcastDebounceMs > 0 &&
      this.started &&
      !hasUrgent &&
      this.lastBroadcastWorkspacesAt > 0 &&
      elapsedSinceWorkspaces < LiveDaemon.WORKSPACES_MIN_INTERVAL_MS;

    const workspaces = this.getWorkspaces();
    let shouldAttachWorkspaces = false;
    if (throttleWorkspaces) {
      const remaining = LiveDaemon.WORKSPACES_MIN_INTERVAL_MS - elapsedSinceWorkspaces;
      this.scheduleDeferredWorkspacesFlush(records[records.length - 1]!, remaining);
    } else {
      const workspacesJson = JSON.stringify(workspaces);
      shouldAttachWorkspaces = workspacesJson !== this.lastBroadcastWorkspacesJson;
      if (shouldAttachWorkspaces) {
        this.lastBroadcastWorkspacesJson = workspacesJson;
        this.lastBroadcastWorkspacesAt = ts;
      }
      if (this.pendingWorkspacesFlushTimer !== undefined) {
        clearTimeout(this.pendingWorkspacesFlushTimer);
        this.pendingWorkspacesFlushTimer = undefined;
      }
      this.pendingWorkspacesRecord = undefined;
    }
    const notch = this.computeNotchPillState(workspaces);
    const llmUsage = this.getUsageSummary();
    const lastIndex = records.length - 1;
    for (let index = 0; index < records.length; index += 1) {
      const record = records[index]!;
      this.lastBroadcastLiveStateByKey.set(record.key, record.liveState);
      this.lastBroadcastAlertSignatureByKey.set(
        record.key,
        this.serializeAlertSignatureSet(this.computeUnresolvedAlertSignatureSet(record)),
      );
      this.options.ipc.broadcast({
        type: 'session_update',
        session: this.compactSnapshotForWire(this.toSnapshot(record)),
        ...(shouldAttachWorkspaces && index === lastIndex ? { workspaces } : {}),
        notch,
        ...(llmUsage === undefined ? {} : { llmUsage }),
        ts,
      });
    }
  }

  private clipWireText(value: string, maxChars: number): string {
    return value.length <= maxChars ? value : `${value.slice(0, maxChars - 1)}…`;
  }

  private compactRuleAlertForWire(alert: SessionProjection['alerts'][number]): SessionProjection['alerts'][number] {
    const clippedDetail = this.clipWireText(alert.detail, LiveDaemon.WIRE_MAX_ALERT_DETAIL_CHARS);
    if (alert.factIds.length === 0 && clippedDetail === alert.detail) {
      return alert;
    }
    return {
      ...alert,
      detail: clippedDetail,
      factIds: [],
    };
  }

  /**
   * IPC 线协议瘦身：长会话累积到 80+ 轮时全量 projection 可达 4MB+（直接撑爆客户端单行上限）。
   * 客户端主视图只渲染 workspaces（~90KB），附带的 sessions 仅需保留最近少量轮次/节点兜底。
   */
  private compactSnapshotForWire(snapshot: LiveSessionSnapshot): LiveSessionSnapshot {
    const proj = snapshot.projection;
    const maxText = LiveDaemon.WIRE_MAX_TEXT_CHARS;
    const maxFiles = LiveDaemon.WIRE_MAX_FILE_LIST;
    const maxLabel = LiveDaemon.WIRE_MAX_TIMELINE_LABEL_CHARS;
    const maxTimelineDetail = LiveDaemon.WIRE_MAX_TIMELINE_DETAIL_CHARS;
    const slicedTurns = proj.turns.length > 6 ? proj.turns.slice(-6) : proj.turns;
    const slicedEpisodes = proj.episodes.length > 12 ? proj.episodes.slice(-12) : proj.episodes;
    const slicedAlerts = proj.alerts.length > 12 ? proj.alerts.slice(-12) : proj.alerts;
    const slicedAnnotations =
      proj.annotations.length > 8 ? proj.annotations.slice(-8) : proj.annotations;

    let turnsChanged = slicedTurns !== proj.turns;
    const compactTurns = slicedTurns.map((turn) => {
      const userPrompt = this.clipWireText(turn.userPrompt, maxText);
      const assistantSummary =
        turn.assistantSummary === undefined
          ? undefined
          : this.clipWireText(turn.assistantSummary, maxText);
      const liveProgressNote =
        turn.liveProgressNote === undefined
          ? undefined
          : this.clipWireText(turn.liveProgressNote, maxText);
      const lastErrorMessage =
        turn.lastErrorMessage === undefined
          ? undefined
          : this.clipWireText(turn.lastErrorMessage, maxText);
      const touchedFiles =
        turn.touchedFiles.length > maxFiles ? turn.touchedFiles.slice(-maxFiles) : turn.touchedFiles;
      const inspectedFiles =
        turn.inspectedFiles.length > maxFiles
          ? turn.inspectedFiles.slice(-maxFiles)
          : turn.inspectedFiles;
      let timelineChanged = false;
      const timeline = turn.timeline?.map((step) => {
        const label = this.clipWireText(step.label, maxLabel);
        const detail =
          step.detail === undefined ? undefined : this.clipWireText(step.detail, maxTimelineDetail);
        if (label === step.label && detail === step.detail) {
          return step;
        }
        timelineChanged = true;
        return {
          ...step,
          label,
          ...(detail === undefined ? {} : { detail }),
        };
      });
      if (
        userPrompt === turn.userPrompt &&
        assistantSummary === turn.assistantSummary &&
        liveProgressNote === turn.liveProgressNote &&
        lastErrorMessage === turn.lastErrorMessage &&
        touchedFiles === turn.touchedFiles &&
        inspectedFiles === turn.inspectedFiles &&
        !timelineChanged
      ) {
        return turn;
      }
      turnsChanged = true;
      return {
        ...turn,
        userPrompt,
        ...(assistantSummary === undefined ? {} : { assistantSummary }),
        ...(liveProgressNote === undefined ? {} : { liveProgressNote }),
        ...(lastErrorMessage === undefined ? {} : { lastErrorMessage }),
        touchedFiles,
        inspectedFiles,
        ...(timeline === undefined ? {} : { timeline }),
      };
    });

    let episodesChanged = slicedEpisodes !== proj.episodes;
    const compactEpisodes = slicedEpisodes.map((episode) => {
      const touchedFiles =
        episode.touchedFiles.length > maxFiles
          ? episode.touchedFiles.slice(-maxFiles)
          : episode.touchedFiles;
      const inspectedFiles =
        episode.inspectedFiles.length > maxFiles
          ? episode.inspectedFiles.slice(-maxFiles)
          : episode.inspectedFiles;
      let ruleAlertsChanged = false;
      const ruleAlerts = episode.ruleAlerts.map((alert) => {
        const compacted = this.compactRuleAlertForWire(alert);
        if (compacted !== alert) {
          ruleAlertsChanged = true;
        }
        return compacted;
      });
      if (
        episode.factIds.length === 0 &&
        touchedFiles === episode.touchedFiles &&
        inspectedFiles === episode.inspectedFiles &&
        !ruleAlertsChanged
      ) {
        return episode;
      }
      episodesChanged = true;
      return {
        ...episode,
        factIds: [],
        touchedFiles,
        inspectedFiles,
        ruleAlerts,
      };
    });

    let alertsChanged = slicedAlerts !== proj.alerts;
    const compactAlerts = slicedAlerts.map((alert) => {
      const compacted = this.compactRuleAlertForWire(alert);
      if (compacted !== alert) {
        alertsChanged = true;
      }
      return compacted;
    });

    const currentTurnPrompt = this.clipWireText(proj.currentTurnPrompt, maxText);
    const firstPrompt =
      proj.firstPrompt === undefined ? undefined : this.clipWireText(proj.firstPrompt, maxText);

    const needsTrim =
      turnsChanged ||
      episodesChanged ||
      alertsChanged ||
      slicedAnnotations !== proj.annotations ||
      proj.pendingL2Triggers.length > 0 ||
      currentTurnPrompt !== proj.currentTurnPrompt ||
      firstPrompt !== proj.firstPrompt;
    if (!needsTrim) {
      return snapshot;
    }
    return {
      ...snapshot,
      projection: {
        ...proj,
        currentTurnPrompt,
        ...(firstPrompt === undefined ? {} : { firstPrompt }),
        turns: turnsChanged ? compactTurns : proj.turns,
        episodes: episodesChanged ? compactEpisodes : proj.episodes,
        alerts: alertsChanged ? compactAlerts : proj.alerts,
        annotations: slicedAnnotations,
        pendingL2Triggers: [],
      },
    };
  }

  private getCurrentDiskPiBeaconFingerprint(): string | undefined {
    const filePath = join(
      nonEmpty(this.options.homeDir) ?? homedir(),
      '.pi',
      'agent',
      'extensions',
      'agent-pulse-beacon.ts',
    );
    try {
      const stat = statSync(filePath);
      const cached = this.diskPiBeaconFingerprintCache;
      if (
        cached !== undefined &&
        cached.path === filePath &&
        cached.mtimeMs === stat.mtimeMs &&
        cached.size === stat.size
      ) {
        return cached.fingerprint;
      }
      const content = readFileSync(filePath);
      const fingerprint = createHash('sha256').update(content).digest('hex').slice(0, 12);
      this.diskPiBeaconFingerprintCache = {
        path: filePath,
        mtimeMs: stat.mtimeMs,
        size: stat.size,
        fingerprint,
      };
      return fingerprint;
    } catch {
      this.diskPiBeaconFingerprintCache = undefined;
      return undefined;
    }
  }

  private isSessionPiBeaconStale(record: SessionRecord): boolean {
    if (record.agentType !== 'pi') {
      return false;
    }
    if (record.piBeaconSeenViaSocket !== true) {
      return false;
    }
    if (
      parseExternalTaskWorkdirPath(record.cwd) !== undefined ||
      record.externalTask !== undefined
    ) {
      return false;
    }
    const diskFingerprint = this.getCurrentDiskPiBeaconFingerprint();
    if (diskFingerprint === undefined) {
      return false;
    }
    return (
      record.piBeaconFingerprint === undefined || record.piBeaconFingerprint !== diskFingerprint
    );
  }

  private toSnapshot(record: SessionRecord): LiveSessionSnapshot {
    const rawProjection = record.engine.getProjection();
    const needsIdentityBackfill =
      (!isKnownAgentType(rawProjection.agentType) && isKnownAgentType(record.agentType)) ||
      (rawProjection.sessionId === 'unknown-session' && nonEmpty(record.sessionId) !== undefined) ||
      (nonEmpty(rawProjection.cwd) === undefined && nonEmpty(record.cwd) !== undefined);
    const projection: SessionProjection = needsIdentityBackfill
      ? {
          ...rawProjection,
          sessionId:
            rawProjection.sessionId === 'unknown-session' && nonEmpty(record.sessionId) !== undefined
              ? record.sessionId
              : rawProjection.sessionId,
          agentType:
            !isKnownAgentType(rawProjection.agentType) && isKnownAgentType(record.agentType)
              ? record.agentType
              : rawProjection.agentType,
          cwd: nonEmpty(rawProjection.cwd) === undefined ? record.cwd : rawProjection.cwd,
        }
      : rawProjection;
    const resolvedParentSessionId = this.resolveParentSessionIdValue(
      record.parentSessionId,
      record.key,
    ).resolved;
    const stalePiBeacon = this.isSessionPiBeaconStale(record);
    return this.immuneTraceCoordinator.decorateSessionWithAlertTraces({
      sessionId: record.sessionId,
      agentType: record.agentType,
      cwd: record.cwd,
      projectName: record.projectName,
      ...(record.sourcePath === undefined ? {} : { sourcePath: record.sourcePath }),
      ...(resolvedParentSessionId === undefined
        ? {}
        : { parentSessionId: resolvedParentSessionId }),
      ...(record.subagentType === undefined ? {} : { subagentType: record.subagentType }),
      isActive: record.isActive,
      lastActivityAt: record.lastActivityAt,
      liveState: record.liveState,
      headline: this.computeHeadline(record, projection),
      ...(record.activeTool === undefined ? {} : { activeTool: record.activeTool }),
      ...(record.waitingPrompt === undefined ? {} : { waitingPrompt: record.waitingPrompt }),
      ...(record.stalledDiagnosis === undefined ? {} : { stalledDiagnosis: record.stalledDiagnosis }),
      ...(record.externalTask === undefined ? {} : { externalTask: record.externalTask }),
      ...(record.terminal === undefined ? {} : { terminal: record.terminal }),
      ...(stalePiBeacon ? { stalePiBeacon: true } : {}),
      projection,
    });
  }

  computeHeadline(record: SessionRecord, projection: SessionProjection): string {
    return computeSessionHeadline(record, projection);
  }

  private createCodexBridgeCallbacks(): CodexAppServerBridgeCallbacks {
    return {
      onBeacon: (event) => {
        this.handleBeacon(event);
      },
      onInteractionRequest: (request) =>
        this.handleInteractionRequest(request, {
          hasSubscribers: this.hasIpcSubscribers(),
        }),
      onInteractionResolvedExternally: (requestId) => {
        this.interactions.cancelExternalRequest(requestId, 'codex_desktop_resolved');
      },
      onLog: (message) => this.log(message),
    };
  }

  private hasIpcSubscribers(): boolean {
    const ipc = this.options.ipc as { getSubscriberCount?: () => number };
    if (typeof ipc.getSubscriberCount === 'function') {
      return ipc.getSubscriberCount() > 0;
    }
    return false;
  }

  private getEffectiveClientFocusState(): ClientFocusState | undefined {
    const focus = this.clientFocusState;
    if (focus === undefined) {
      return undefined;
    }
    const ipc = this.options.ipc as { getSubscriberCount?: () => number };
    if (typeof ipc.getSubscriberCount === 'function' && ipc.getSubscriberCount() <= 0) {
      this.clientFocusState = undefined;
      this.lastNonEmptyMountedAgy = undefined;
      return undefined;
    }
    if (
      focus.updatedAt !== undefined &&
      Number.isFinite(focus.updatedAt) &&
      this.now() - focus.updatedAt > CLIENT_FOCUS_MAX_AGE_MS
    ) {
      this.log(
        `前台焦点状态已过期失效（age=${Math.round((this.now() - focus.updatedAt) / 1000)}s > ${Math.round(CLIENT_FOCUS_MAX_AGE_MS / 1000)}s），已清空`,
      );
      this.clientFocusState = undefined;
      this.lastNonEmptyMountedAgy = undefined;
      return undefined;
    }
    return focus;
  }

  private hasHookVerifier(): boolean {
    const verifier =
      this.options.sourceRegistry ??
      (this.options.ingestion as { verifyAndRepairHooks?: () => Promise<unknown> });
    return typeof verifier?.verifyAndRepairHooks === 'function';
  }

  private async runHookVerifyAndRepair(): Promise<void> {
    const verifier =
      this.options.sourceRegistry ??
      (this.options.ingestion as { verifyAndRepairHooks?: () => Promise<unknown> });
    if (typeof verifier?.verifyAndRepairHooks !== 'function') {
      return;
    }
    try {
      await verifier.verifyAndRepairHooks();
    } catch (error) {
      this.log(`verifyAndRepairHooks failed: ${errorMessage(error)}`);
    }
  }

  private prewarmCodexDesktopThreads(): void {
    const codexMonitoringEnabled = this.options.isSourceMonitoringEnabled?.('codex') ?? true;
    if (!codexMonitoringEnabled) {
      return;
    }
    const customRoot = nonEmpty(this.options.codexRoot);
    if (this.options.enableCodexAppServer !== true && customRoot === undefined) {
      return;
    }
    let threads: CodexDesktopThreadRecord[];
    try {
      threads = readCodexDesktopThreads(customRoot);
    } catch {
      return;
    }
    this.codexDesktopThreadsByKey.clear();
    for (const thread of threads) {
      this.codexDesktopThreadsByKey.set(thread.sessionId, thread);
      this.codexDesktopThreadsByKey.set(thread.id, thread);
      if (thread.rolloutPath !== undefined) {
        this.codexDesktopThreadsByKey.set(thread.rolloutPath, thread);
      }
      if (nonEmpty(thread.title) !== undefined) {
        this.sessionTitles.set(thread.sessionId, thread.title!);
      }
    }
  }

  private lookupCodexDesktopThreadMeta(
    idCandidates: readonly string[],
    sourcePath: string | undefined,
  ): CodexDesktopThreadRecord | undefined {
    for (const id of idCandidates) {
      const matched = this.codexDesktopThreadsByKey.get(id);
      if (matched !== undefined) {
        return matched;
      }
    }
    if (sourcePath !== undefined) {
      return this.codexDesktopThreadsByKey.get(sourcePath);
    }
    return undefined;
  }

  private restoreRuntimeState(): void {
    if (this.runtimeStateStore === undefined) {
      return;
    }
    const persisted = this.runtimeStateStore.loadFresh();
    for (const [wsId, dismissedAt] of Object.entries(persisted.dismissedCompletedWorkspaces)) {
      if (!Number.isFinite(dismissedAt)) continue;
      const existing = this.dismissedCompletedWorkspaces.get(wsId);
      if (existing === undefined || dismissedAt > existing) {
        this.dismissedCompletedWorkspaces.set(wsId, dismissedAt);
      }
    }
    this.pruneDismissedCompletedWorkspaces();
    this.pinnedWorkspaceIds.clear();
    if (persisted.pinnedWorkspaceIds !== undefined) {
      for (const wsId of persisted.pinnedWorkspaceIds) {
        const clean = nonEmpty(wsId);
        if (clean !== undefined) {
          this.pinnedWorkspaceIds.add(clean);
          this.dismissedCompletedWorkspaces.delete(clean);
        }
      }
    }
    this.restoredRuntimeSessions.clear();
    for (const [sessionKey, entry] of Object.entries(persisted.sessions)) {
      this.restoredRuntimeSessions.set(sessionKey, entry);
      if (nonEmpty(entry.title) !== undefined && !this.sessionTitles.has(sessionKey)) {
        this.sessionTitles.set(sessionKey, entry.title!);
      }
    }
  }

  private hydrateRecordMetadata(record: SessionRecord, lookupId?: string): void {
    const idCandidates = [
      ...(lookupId === undefined ? [] : [lookupId]),
      record.sessionId,
      ...record.aliases,
    ];

    if (record.terminal === undefined) {
      for (const id of idCandidates) {
        const restored = this.restoredRuntimeSessions.get(id);
        if (restored?.terminal !== undefined) {
          record.terminal = restored.terminal;
          break;
        }
      }
    }

    const meta = this.lookupCodexDesktopThreadMeta(idCandidates, record.sourcePath);
    if (meta !== undefined) {
      if (nonEmpty(record.cwd) === undefined && nonEmpty(meta.cwd) !== undefined) {
        record.cwd = meta.cwd!;
        record.projectName = projectNameOf(meta.cwd!);
      }
      if (nonEmpty(meta.title) !== undefined && !this.sessionTitles.has(record.sessionId)) {
        this.sessionTitles.set(record.sessionId, meta.title!);
      }
    }

    if (record.terminal === undefined && record.sessionId.startsWith(CODEX_APP_SESSION_PREFIX)) {
      record.terminal = CODEX_DESKTOP_TERMINAL_HINT;
    }
  }

  private buildRuntimeStateSnapshot(): RuntimeStateInput {
    const sessions: Record<string, PersistedRuntimeSessionEntry> = {};
    for (const [key, entry] of this.restoredRuntimeSessions.entries()) {
      sessions[key] = entry;
    }
    for (const record of this.records.values()) {
      const title =
        nonEmpty(this.sessionTitles.get(record.sessionId)) ??
        nonEmpty(this.lookupCodexDesktopThreadMeta([record.sessionId, ...record.aliases], record.sourcePath)?.title);
      const cwd = nonEmpty(record.cwd);
      sessions[record.sessionId] = {
        source: record.agentType,
        lastActivityAt: record.lastActivityAt,
        ...(record.terminal === undefined ? {} : { terminal: record.terminal }),
        ...(title === undefined ? {} : { title }),
        ...(cwd === undefined ? {} : { cwd }),
      };
    }
    const dismissedCompletedWorkspaces: Record<string, number> = {};
    for (const [wsId, ts] of this.dismissedCompletedWorkspaces.entries()) {
      dismissedCompletedWorkspaces[wsId] = ts;
    }
    const pinnedWorkspaceIds = [...this.pinnedWorkspaceIds];
    return {
      version: 1,
      savedAt: this.now(),
      sessions,
      dismissedCompletedWorkspaces,
      ...(pinnedWorkspaceIds.length === 0 ? {} : { pinnedWorkspaceIds }),
    };
  }

  private scheduleRuntimeStateSave(): void {
    if (this.runtimeStateStore === undefined) {
      return;
    }
    this.runtimeStateStore.scheduleSave(this.buildRuntimeStateSnapshot());
  }

  // --- utils ---------------------------------------------------------------

  private syncChecklistLedgerForRecord(
    record: SessionRecord,
    projectionLedger: ChecklistLedgerState | undefined,
  ): ChecklistLedgerState | undefined {
    const existingOverlay = this.checklistOverlayBySessionId.get(record.sessionId);
    const guardLedger = readChecklistLedgerFromGuardStateSync({
      sessionId: record.sessionId,
      cwd: record.cwd,
      nowMs: this.now(),
    });
    const merged = mergeChecklistLedgers(
      mergeChecklistLedgers(existingOverlay?.ledger, guardLedger),
      projectionLedger,
    );
    if (merged === undefined) {
      return undefined;
    }
    const turnIndex = record.engine.getProjection().turns.at(-1)?.turnIndex;
    const synced =
      syncChecklistLedgerToGuardStateSync({
        sessionId: record.sessionId,
        cwd: record.cwd,
        ledger: merged,
        ...(turnIndex === undefined ? {} : { turnIndex }),
        nowMs: this.now(),
      }) ?? merged;
    const keepTraceId =
      existingOverlay?.traceId !== undefined &&
      existingOverlay.ledger?.ledgerId === synced.ledgerId;
    this.checklistOverlayBySessionId.set(record.sessionId, {
      ...(keepTraceId ? { traceId: existingOverlay.traceId } : {}),
      ledger: synced,
    });
    return synced;
  }

  private resolveBtwEndpoint(): ResolvedLlmEndpoint | undefined {
    if (this.options.resolveBtwEndpoint !== undefined) {
      return this.options.resolveBtwEndpoint();
    }
    if (this.fallbackBtwConfigManager === undefined) {
      this.fallbackBtwConfigManager = new LlmConfigManager({
        ...(this.options.homeDir === undefined ? {} : { homeDir: this.options.homeDir }),
        ...(this.options.vigilRoot === undefined ? {} : { vigilRoot: this.options.vigilRoot }),
        defaultEnabled: false,
      });
    } else {
      this.fallbackBtwConfigManager.refresh();
    }
    return this.fallbackBtwConfigManager.resolveActiveBtwEndpoint();
  }

  private resolveBtwWaveContext(waveId: string, sessionId: string): BtwWaveContext | undefined {
    const workspaces = this.buildVisibleWorkspaces(false);
    let matchedWave: WorkWave | undefined;
    for (const workspace of workspaces) {
      const found = workspace.waves.find((wave) => wave.id === waveId);
      if (found !== undefined) {
        matchedWave = found;
        break;
      }
    }
    if (matchedWave === undefined) {
      return undefined;
    }
    const record = this.findRecord(sessionId) ?? this.findRecord(matchedWave.primarySessionId);
    const projection = record?.engine.getProjection();
    return {
      wave: matchedWave,
      ...(projection === undefined ? {} : { session: projection, turns: projection.turns }),
    };
  }

  private handleChecklistWaive(req: {
    readonly sessionId: string;
    readonly waveId?: string;
    readonly itemIds?: readonly string[];
    readonly waiveAll?: boolean;
    readonly note?: string;
  }): { readonly ok: boolean; readonly waivedCount: number; readonly message: string } {
    const nowMs = this.now();
    const record = this.findRecord(req.sessionId);
    const targetSessionId = record?.sessionId ?? req.sessionId;
    const targetCwd = record?.cwd ?? '';
    const existingOverlay = this.checklistOverlayBySessionId.get(targetSessionId);
    const projectionLedger = record?.engine.getProjection().checklistLedger;
    const guardLedger = readChecklistLedgerFromGuardStateSync({
      sessionId: targetSessionId,
      cwd: targetCwd,
      nowMs,
    });
    const baseLedger = mergeChecklistLedgers(
      mergeChecklistLedgers(existingOverlay?.ledger, guardLedger),
      projectionLedger,
    );
    if (baseLedger === undefined || baseLedger.items.length === 0) {
      return {
        ok: false,
        waivedCount: 0,
        message: '未找到可豁免的任务清单账本',
      };
    }

    const beforeUnresolved = baseLedger.items.filter((item) => !isChecklistItemResolved(item)).length;
    const nextLedger =
      waiveChecklistInGuardStateSync({
        sessionId: targetSessionId,
        cwd: targetCwd,
        fallbackLedger: baseLedger,
        ...(req.itemIds === undefined ? {} : { itemIds: req.itemIds }),
        ...(req.waiveAll === undefined ? {} : { waiveAll: req.waiveAll }),
        ...(req.note === undefined ? {} : { note: req.note }),
        nowMs,
      }) ??
      applyChecklistWaive(baseLedger, {
        ...(req.itemIds === undefined ? {} : { itemIds: req.itemIds }),
        ...(req.waiveAll === undefined ? {} : { waiveAll: req.waiveAll }),
        ...(req.note === undefined ? {} : { note: req.note }),
        nowMs,
      });

    const afterUnresolved = nextLedger.items.filter((item) => !isChecklistItemResolved(item)).length;
    const waivedCount = Math.max(0, beforeUnresolved - afterUnresolved);

    this.checklistOverlayBySessionId.set(targetSessionId, {
      ...(existingOverlay?.traceId === undefined ? {} : { traceId: existingOverlay.traceId }),
      ledger: nextLedger,
    });

    if (afterUnresolved === 0 && existingOverlay?.traceId !== undefined) {
      this.immuneTraceCoordinator.submitFeedback(
        existingOverlay.traceId,
        'snoozed',
        req.note ?? '用户已在灵动岛人工豁免结案',
      );
      this.broadcastImmuneAuditSummary();
    }

    this.broadcastSnapshot();
    return {
      ok: true,
      waivedCount,
      message:
        afterUnresolved === 0
          ? `已豁免 ${waivedCount} 项并结案`
          : `已豁免 ${waivedCount} 项（尚余 ${afterUnresolved} 项未结案）`,
    };
  }

  private evaluateNonHookShadowStopForRecord(record: SessionRecord): void {
    const isSubagent =
      nonEmpty(record.parentSessionId) !== undefined ||
      nonEmpty(record.subagentType) !== undefined;
    if (isSubagent) {
      return;
    }
    const projection = record.engine.getProjection();
    const latestTurn = projection.turns.at(-1);
    const waveId =
      latestTurn?.id !== undefined
        ? `wave:single:${record.sessionId}:${latestTurn.id}`
        : `wave:settled:${record.sessionId}:${record.lastActivityAt}`;
    const isHookNativeHost =
      record.agentType === 'claude-code' || record.agentType === 'codex';

    // Always reconcile guard-state checklist ledger (picks up Hook autoBlockCount & macOS waives)
    const syncedLedger = this.syncChecklistLedgerForRecord(record, projection.checklistLedger);

    if (!isHookNativeHost) {
      this.immuneTraceCoordinator.evaluateSettledWaveShadowStop({
        sessionId: record.sessionId,
        waveId,
        agent: record.agentType,
        ...(nonEmpty(record.cwd) === undefined ? {} : { projectKey: record.cwd }),
        facts: record.facts,
        isUserAborted: record.liveState === 'aborted',
        isSubagent: false,
        nowMs: this.now(),
      });

      const checklistTrace = this.immuneTraceCoordinator.evaluateSettledWaveChecklistIncomplete({
        sessionId: record.sessionId,
        waveId,
        agent: record.agentType,
        ...(nonEmpty(record.cwd) === undefined ? {} : { projectKey: record.cwd }),
        ledger: syncedLedger,
        ...(latestTurn?.turnIndex === undefined ? {} : { currentTurnIndex: latestTurn.turnIndex }),
        isUserAborted: record.liveState === 'aborted',
        isSubagent: false,
        nowMs: this.now(),
      });
      if (checklistTrace !== null && syncedLedger !== undefined) {
        this.checklistOverlayBySessionId.set(record.sessionId, {
          ledger: syncedLedger,
          traceId: checklistTrace.traceId,
        });
      }
    }
  }

  private notifySessionSettled(wasBusy: boolean, record: SessionRecord): void {
    if (!wasBusy || isBusyState(record.liveState)) {
      return;
    }
    this.observeFootprintForRecord(record, true);
    this.refreshSilentRiskForRecord(record, true);
    this.evaluateNonHookShadowStopForRecord(record);
    this.immuneTraceCoordinator.settlePendingCounterfactuals({
      sessionId: record.sessionId,
      facts: record.facts,
      waveSettled: true,
      nowMs: this.now(),
    });
    if (
      this.checkpointTracker !== undefined &&
      nonEmpty(record.cwd) !== undefined &&
      (nonEmpty(record.parentSessionId) !== undefined ||
        nonEmpty(record.subagentType) !== undefined)
    ) {
      const subagentRole = nonEmpty(record.subagentType) ?? nonEmpty(record.agentType);
      this.triggerAutoFlightAnchor({
        record,
        cwd: record.cwd,
        sessionId: record.sessionId,
        anchorKind: 'pre_subagent_merge',
        label: buildFlightAnchorLabel('pre_subagent_merge', {
          ...(subagentRole !== undefined ? { subagentRole } : {}),
        }),
        dedupeUnchangedTree: true,
      });
    }
    this.maybeCapturePreImmuneFromTraces(record);
    try {
      this.options.onSessionSettled?.(record.key);
    } catch (error) {
      this.log(`onSessionSettled failed: ${errorMessage(error)}`);
    }
    if (!this.hasAnyBusySession()) {
      this.scheduleIdleMemoryTrim(10_000);
    }
  }

  private buildFactRangeForRecord(record: SessionRecord): FlightAnchorFactRange | undefined {
    const facts = record.facts;
    if (facts.length === 0) {
      return undefined;
    }
    const first = facts[0]!;
    const last = facts[facts.length - 1]!;
    return {
      fromFactId: first.id,
      toFactId: last.id,
      factCount: facts.length,
      firstTimestamp: first.ts,
      lastTimestamp: last.ts,
    };
  }

  private buildTopologySummaryForWave(
    wave: WorkWave | undefined,
  ): FlightAnchorTopologySummary | undefined {
    const topology = wave?.topology;
    if (topology === undefined || topology.nodes.length === 0) {
      return undefined;
    }
    const blockedNodes = topology.nodes.filter(
      (node) =>
        node.status === 'stalled' || node.status === 'waiting_user' || node.status === 'failed',
    ).length;
    const activeNodeLabels = topology.nodes
      .filter(
        (node) =>
          node.status === 'running' ||
          node.status === 'slow' ||
          node.status === 'waiting_user' ||
          node.status === 'stalled',
      )
      .map((node) => node.label.trim())
      .filter((label) => label.length > 0)
      .slice(0, 6);
    return {
      totalNodes: topology.summary.totalNodes,
      runningNodes: topology.summary.runningNodes,
      blockedNodes,
      activeNodeLabels,
    };
  }

  private resolveWaveForAutoAnchor(
    record: SessionRecord | undefined,
    cwd: string,
    explicitWaveId?: string,
  ): { readonly waveId: string; readonly wave?: WorkWave } {
    const cleanExplicit = nonEmpty(explicitWaveId);
    const cwdKey = normalizeCwdKey(cwd);
    const resolved =
      record !== undefined && cwdKey.length > 0
        ? this.findWorkspaceLatestWave(record, cwdKey)
        : undefined;
    if (cleanExplicit !== undefined) {
      return {
        waveId: cleanExplicit,
        ...(resolved?.latestWave !== undefined ? { wave: resolved.latestWave } : {}),
      };
    }
    if (resolved !== undefined) {
      return {
        waveId: resolved.latestWave.id,
        wave: resolved.latestWave,
      };
    }
    if (record !== undefined) {
      const latestTurn = record.engine.getProjection().turns.at(-1);
      const prefix = isOrchestratorAgent(record.agentType) ? 'orchestrated' : 'single';
      return {
        waveId:
          latestTurn?.id !== undefined
            ? `wave:${prefix}:${record.sessionId}:${latestTurn.id}`
            : `wave:${prefix}:${record.sessionId}:latest`,
      };
    }
    return {
      waveId: `wave:auto:${cwdKey || 'workspace'}`,
    };
  }

  private triggerAutoFlightAnchor(params: {
    readonly record?: SessionRecord;
    readonly cwd: string;
    readonly waveId?: string;
    readonly sessionId?: string;
    readonly anchorKind: FlightAnchorKind;
    readonly label: string;
    readonly dedupeUnchangedTree?: boolean;
  }): void {
    if (this.checkpointTracker === undefined) {
      return;
    }
    const cleanCwd = nonEmpty(params.cwd);
    if (cleanCwd === undefined) {
      return;
    }
    const { waveId, wave } = this.resolveWaveForAutoAnchor(
      params.record,
      cleanCwd,
      params.waveId,
    );
    const factRange =
      params.record !== undefined ? this.buildFactRangeForRecord(params.record) : undefined;
    const topologySummary = this.buildTopologySummaryForWave(wave);
    void this.checkpointTracker
      .captureAnchor({
        cwd: cleanCwd,
        waveId,
        ...(nonEmpty(params.sessionId) !== undefined ? { sessionId: params.sessionId } : {}),
        anchorKind: params.anchorKind,
        label: params.label,
        ...(factRange !== undefined ? { factRange } : {}),
        ...(topologySummary !== undefined ? { topologySummary } : {}),
        ...(params.dedupeUnchangedTree !== undefined
          ? { dedupeUnchangedTree: params.dedupeUnchangedTree }
          : {}),
      })
      .catch(() => {});
  }

  private maybeCapturePreImmuneFromTraces(record: SessionRecord): void {
    if (this.checkpointTracker === undefined || nonEmpty(record.cwd) === undefined) {
      return;
    }
    const recentActive = this.immuneTraceCoordinator.getLatestActiveImmuneTrace(
      record.sessionId,
      Math.max(0, this.now() - 10_000),
    );
    if (recentActive === undefined) {
      return;
    }
    if (!this.markRecorded(this.recordedPreImmuneTraceIds, recentActive.traceId)) {
      return;
    }
    this.triggerAutoFlightAnchor({
      record,
      cwd: record.cwd,
      ...(recentActive.waveId !== undefined ? { waveId: recentActive.waveId } : {}),
      sessionId: record.sessionId,
      anchorKind: 'pre_immune_action',
      label: buildFlightAnchorLabel('pre_immune_action', {
        ruleLabel: recentActive.ruleId,
      }),
      dedupeUnchangedTree: false,
    });
  }

  private now(): number {
    return this.options.now?.() ?? Date.now();
  }

  private log(message: string): void {
    this.options.onLog?.(message);
  }

  private trace(event: string, data?: Readonly<Record<string, unknown>>): void {
    try {
      this.options.traceRecorder?.record(event, data);
    } catch {
      /* fail-safe */
    }
  }

  private markRecorded(set: Set<string>, key: string): boolean {
    if (set.has(key)) {
      return false;
    }
    if (set.size >= LiveDaemon.MAX_RECORDED_VERDICTS) {
      const oldest = set.values().next().value;
      if (oldest !== undefined) {
        set.delete(oldest);
      }
    }
    set.add(key);
    return true;
  }

  private recordWorkspaceTraces(workspaces: readonly WorkspaceSummary[]): void {
    if (this.options.traceRecorder === undefined) {
      return;
    }
    const activeWorkspaceIds = new Set<string>();
    for (const workspace of workspaces) {
      activeWorkspaceIds.add(workspace.id);
      for (const wave of workspace.waves) {
        if (!wave.isRunning && wave.deliveryReceipt !== undefined) {
          const receipt = wave.deliveryReceipt;
          const dedupeKey = `${wave.id}:${receipt.verdict}:${receipt.summary}`;
          if (this.markRecorded(this.recordedVerdicts, dedupeKey)) {
            this.trace('delivery_verdict', {
              project: workspace.projectName,
              waveId: wave.id,
              verdict: receipt.verdict,
              summary: receipt.summary,
              gitReconciled: receipt.gitReconciled ?? false,
              policyViolationCount: receipt.policyViolationCount ?? 0,
            });
          }
        }
        if (!wave.isRunning && wave.stopAttribution?.blame === 'llm') {
          const attr = wave.stopAttribution;
          const stopDedupeKey = `${wave.id}:${attr.kind}`;
          if (this.markRecorded(this.recordedStopAttributions, stopDedupeKey)) {
            this.trace('stop_attribution', {
              project: workspace.projectName,
              waveId: wave.id,
              kind: attr.kind,
              blame: attr.blame,
              label: attr.label,
              ...(attr.model === undefined ? {} : { model: attr.model }),
              ...(attr.outputTokens === undefined ? {} : { outputTokens: attr.outputTokens }),
              ...(attr.totalTokens === undefined ? {} : { totalTokens: attr.totalTokens }),
              ...(attr.errorMessage === undefined ? {} : { errorMessage: attr.errorMessage }),
            });
          }
        }
      }

      const conflicts = workspace.fileConflicts ?? [];
      if (conflicts.length === 0) {
        this.activeConflictFingerprints.delete(workspace.id);
      } else {
        const files = conflicts.map((conflict) => conflict.filePath).sort();
        const sessionIds = Array.from(
          new Set(conflicts.flatMap((conflict) => conflict.sessionIds)),
        ).sort();
        const fingerprint = JSON.stringify({ files, sessionIds });
        if (this.activeConflictFingerprints.get(workspace.id) !== fingerprint) {
          this.activeConflictFingerprints.set(workspace.id, fingerprint);
          this.trace('conflict_detected', {
            project: workspace.projectName,
            files,
            sessionIds,
          });
        }
      }
    }

    for (const wsId of this.activeConflictFingerprints.keys()) {
      if (!activeWorkspaceIds.has(wsId)) {
        this.activeConflictFingerprints.delete(wsId);
      }
    }
  }

  private notifySessionStalled(record: SessionRecord, summary: string): void {
    if (!this.isSessionFocused(record)) {
      return;
    }
    this.notifiedStalledSessionKeys.add(record.sessionId);
    const fingerprint = `stalled:${record.sessionId}:${record.activeTool?.callId ?? record.lastActivityAt}`;
    this.notifyCoordinator.onStalledOrRedAlert({
      sessionKey: record.key,
      fingerprint,
      projectName: record.projectName,
      agentType: record.agentType,
      title: `任务疑似卡住 · ${record.projectName}`,
      summary,
      ...(record.cwd.trim().length > 0 ? { cwd: record.cwd } : {}),
      sessionId: record.sessionId,
    });
  }

  private observeOutboundNotifySignals(workspaces: readonly WorkspaceSummary[]): void {
    const nowMs = this.now();
    const activeAlertFingerprints = new Set<string>();

    for (const record of this.records.values()) {
      if (record.liveState !== 'stalled') {
        this.notifiedStalledSessionKeys.delete(record.sessionId);
      }
    }

    for (const workspace of workspaces) {
      if (!this.isWorkspaceFocused(workspace)) {
        continue;
      }
      const conflicts = workspace.fileConflicts ?? [];
      if (conflicts.length > 0) {
        const files = conflicts.map((conflict) => conflict.filePath).sort();
        const fp = `conflict:${workspace.id}:${files.join(',')}`;
        activeAlertFingerprints.add(fp);
        if (!this.notifiedAlertFingerprints.has(fp)) {
          this.markRecorded(this.notifiedAlertFingerprints, fp);
          this.notifyCoordinator.onStalledOrRedAlert({
            sessionKey: workspace.primarySessionId,
            fingerprint: fp,
            projectName: workspace.projectName,
            ...(workspace.agentTypes[0] !== undefined
              ? { agentType: workspace.agentTypes[0] }
              : {}),
            title: `跨 Agent 文件冲突 · ${workspace.projectName}`,
            summary:
              workspace.activeConflictPrompt ??
              `并发写入冲突：${files.slice(0, 3).join(', ')}`,
            workspaceId: workspace.id,
            cwd: workspace.cwd,
            sessionId: workspace.primarySessionId,
          });
        }
      }

      for (const wave of workspace.waves) {
        if (wave.activeGuardrail?.severity === 'red') {
          const alreadyNotifiedStall =
            wave.activeGuardrail.code === 'stalled' &&
            wave.workers.some((worker) => this.notifiedStalledSessionKeys.has(worker.sessionId));
          if (!alreadyNotifiedStall) {
            const fp = `guardrail:${workspace.id}:${wave.id}:${wave.activeGuardrail.code}`;
            activeAlertFingerprints.add(fp);
            if (!this.notifiedAlertFingerprints.has(fp)) {
              this.markRecorded(this.notifiedAlertFingerprints, fp);
              this.notifyCoordinator.onStalledOrRedAlert({
                sessionKey: wave.primarySessionId,
                fingerprint: fp,
                projectName: workspace.projectName,
                ...(wave.agentTypes[0] !== undefined
                  ? { agentType: wave.agentTypes[0] }
                  : {}),
                title: `高危告警 · ${workspace.projectName}`,
                summary: wave.activeGuardrail.reason,
                workspaceId: workspace.id,
                cwd: workspace.cwd,
                sessionId: wave.primarySessionId,
              });
            }
          }
        }

        if (
          !wave.isRunning &&
          wave.endedAt !== undefined &&
          nowMs - wave.endedAt <= 120_000 &&
          !this.notifiedSettledWaveIds.has(wave.id)
        ) {
          this.markRecorded(this.notifiedSettledWaveIds, wave.id);
          const durationSec = Math.max(0, Math.round((wave.endedAt - wave.startedAt) / 1000));
          const failed =
            wave.health === 'alert' ||
            wave.deliveryReceipt?.verdict === 'failing_exit' ||
            wave.stopAttribution?.blame === 'llm' ||
            wave.verifyFailCount > 0;
          this.notifyCoordinator.onWaveSettled({
            sessionKey: wave.primarySessionId,
            waveId: wave.id,
            projectName: workspace.projectName,
            ...(wave.agentTypes[0] !== undefined ? { agentType: wave.agentTypes[0] } : {}),
            durationSec,
            failed,
            title: failed
              ? `长任务结束（需关注）· ${workspace.projectName}`
              : `长任务已完成 · ${workspace.projectName}`,
            summary: wave.title || workspace.headline,
            workspaceId: workspace.id,
            cwd: workspace.cwd,
            sessionId: wave.primarySessionId,
          });
        }
      }
    }

    for (const fp of [...this.notifiedAlertFingerprints]) {
      if (!activeAlertFingerprints.has(fp)) {
        this.notifiedAlertFingerprints.delete(fp);
      }
    }
  }
}

export function describePolicyHitForAudit(input: {
  readonly ruleId: string;
  readonly ruleKind: string;
  readonly decision: 'deny' | 'confirm' | 'warn';
  readonly rawTarget?: string;
  readonly ruleReason?: string;
}): {
  readonly headline: string;
  readonly command?: string;
  readonly riskLevel: 'low' | 'medium' | 'high';
} {
  const { ruleId, ruleKind, decision, rawTarget, ruleReason } = input;
  const trimmedTarget = rawTarget?.trim();

  if (ruleKind === 'efficiency_guard' || ruleId.startsWith('efficiency_')) {
    if (ruleId === 'efficiency_runaway_search') {
      if (trimmedTarget?.startsWith('grep|')) {
        return {
          headline: '递归 grep 未排除大目录（建议改用 rg）',
          command: trimmedTarget.slice('grep|'.length).trim() || trimmedTarget,
          riskLevel: 'low',
        };
      }
      if (trimmedTarget?.startsWith('find|')) {
        return {
          headline: '全目录 find 未限制深度（易扫进大目录）',
          command: trimmedTarget.slice('find|'.length).trim() || trimmedTarget,
          riskLevel: 'low',
        };
      }
      if (trimmedTarget?.startsWith('cat|')) {
        const parts = trimmedTarget.split('|');
        const filePath = parts[1]?.trim() || trimmedTarget;
        const bytes = Number(parts[2]);
        const kbLabel = Number.isFinite(bytes) && bytes > 0 ? `（约 ${Math.round(bytes / 1024)} KB）` : '';
        return {
          headline: `整份读取大文件${kbLabel}，建议分段查看`,
          command: filePath,
          riskLevel: 'low',
        };
      }
      return {
        headline: '全量搜索未限制范围，已拦停防卡顿与刷爆上下文',
        ...(trimmedTarget === undefined ? {} : { command: trimmedTarget }),
        riskLevel: 'low',
      };
    }
    if (ruleId === 'efficiency_repeat_large_read') {
      return {
        headline: '短时间重复整份读取同一大文件',
        ...(trimmedTarget === undefined ? {} : { command: trimmedTarget }),
        riskLevel: 'low',
      };
    }
    if (ruleId === 'efficiency_error_loop_brake') {
      return {
        headline: '同一报错连续重试失败，自动急停防死循环',
        ...(trimmedTarget === undefined ? {} : { command: trimmedTarget }),
        riskLevel: 'medium',
      };
    }
    if (ruleId === 'efficiency_cold_cache_handoff') {
      return {
        headline: '缓存已失效，引导换新会话省 Token',
        ...(trimmedTarget === undefined ? {} : { command: trimmedTarget }),
        riskLevel: 'low',
      };
    }
    if (ruleId === 'efficiency_interactive_hang') {
      const cmd = trimmedTarget?.startsWith('hang|')
        ? trimmedTarget.slice('hang|'.length).trim() || trimmedTarget
        : trimmedTarget;
      return {
        headline: '拦截常驻 Watch 或交互式 REPL 命令（防会话挂死）',
        ...(cmd === undefined ? {} : { command: cmd }),
        riskLevel: 'low',
      };
    }
    if (ruleId === 'worktree_clobber_guard') {
      const cmd = trimmedTarget?.startsWith('worktree_clobber|')
        ? trimmedTarget.slice('worktree_clobber|'.length).trim() || trimmedTarget
        : trimmedTarget;
      return {
        headline: '拦截并发踩踏或含敏感未跟踪文件的盲扫暂存',
        ...(cmd === undefined ? {} : { command: cmd }),
        riskLevel: 'medium',
      };
    }
  }

  if (ruleId === 'secret_write_guard') {
    const cmd = trimmedTarget?.startsWith('secret_write|')
      ? trimmedTarget.slice('secret_write|'.length).trim() || trimmedTarget
      : trimmedTarget;
    return {
      headline: '拦截硬编码真实密钥写入源码',
      ...(cmd === undefined ? {} : { command: cmd }),
      riskLevel: 'high',
    };
  }
  if (ruleId === 'secret_exfil_guard') {
    const cmd = trimmedTarget?.startsWith('secret_exfil|')
      ? trimmedTarget.slice('secret_exfil|'.length).trim() || trimmedTarget
      : trimmedTarget;
    return {
      headline: '拦截高危本地凭据读取或外发',
      ...(cmd === undefined ? {} : { command: cmd }),
      riskLevel: 'high',
    };
  }

  const label = ruleReason?.trim() || ruleId;
  const headline =
    decision === 'deny'
      ? `策略拦截：${label}`
      : decision === 'warn'
        ? `策略告警：${label}`
        : `策略触发确认：${label}`;
  return {
    headline,
    ...(trimmedTarget === undefined ? {} : { command: trimmedTarget }),
    riskLevel: decision === 'deny' ? 'high' : 'medium',
  };
}
