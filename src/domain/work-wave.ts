import type {
  AgentTopologyTree,
  AutoCompactReceipt,
  ChecklistCompletionAudit,
  ChecklistSessionOverlay,
  ContractConflictDetail,
  DeliveryReceipt,
  DeliveryVerdict,
  DeliveryVerificationScope,
  EpisodePhase,
  EvidenceLevel,
  ExportedContractChange,
  ExternalTaskContext,
  ExternalTaskNode,
  FileChangeSummary,
  FileConflictDetail,
  GuardrailAlert,
  GuardrailCode,
  HealthLevel,
  LifecycleState,
  NotchDotTone,
  NotchPillState,
  PendingHeadlessSteeringSummary,
  PlanStepItem,
  ResolvedContextBudget,
  RuleAlert,
  RuleAlertCode,
  SemanticAnnotation,
  SessionAutoCompactStatus,
  SessionDiskFootprint,
  SessionHygieneReport,
  SessionHygieneSuppressionInput,
  SessionProjection,
  SiblingWorktreeOverlap,
  StalledCommandDiagnosis,
  SteeringGuidance,
  StopAttribution,
  StopAttributionKind,
  SubagentActivity,
  SymbolReferenceRecord,
  TechStack,
  TurnMicroStep,
  TurnProjection,
  TurnTimelineStep,
  UserPromptFact,
  WaveCheckpointInfo,
  WaveWorkerSummary,
  WorkWave,
  WorktreeMeta,
  WorkspaceCheckpointInput,
  WorkspaceGitInput,
  WorkspaceHistoricalTrapInput,
  WorkspacePolicyEvaluation,
  WorkspaceSilentRiskInput,
  WorkspaceSummary,
} from './types.js';
import {
  cleanPromptText,
  clipText,
  extractWorkerRoleTitle,
  sanitizeWorkerDisplayTitle,
} from './prompt-cleaner.js';
import {
  deriveExternalTaskContextFromFacts,
  extractExternalTaskWorkspaceRefFromText,
  formatExternalTaskWorkspaceId,
  isExternalTaskWorkspaceId,
  isGenericExternalTaskPromptSummary,
  isNoiseProjectSegment,
  listExternalTaskProviders,
  parseExternalTaskWorkdirPath,
  resolveProjectNameFromCwd,
  resolveWorkspaceOwnership,
} from './external-task.js';
import { humanizeToolInfo, stripLeadingCdPrefix } from './turn-projector.js';
import { detectExecutionSurface, resolveWaveSteeringCapabilities } from './headless-control.js';
import { isNoiseFilePath } from './code-change-analyzer.js';
import { classifyFilePath } from './file-classifier.js';
import { GUARDRAIL_PRIORITY } from './quality-guard.js';
import { reconcileWaveWithPolicy } from './policy-reconciler.js';
import {
  buildFileConflictGuardrail,
  buildWaveHandoffSummary,
  detectFileConflicts,
  detectSiblingWorktreeOverlaps,
  type ConflictParticipant,
  type WorktreeOverlapWorkspaceInput,
} from './conflict-and-handoff.js';
import {
  detectCrossWorktreeContractConflicts,
  detectSameWorkspaceContractConflicts,
  type ContractWorkspaceParticipant,
  type SameWorkspaceSessionParticipant,
} from './contract-conflict-radar.js';
import {
  buildWorkspaceGitSummary,
  extractCommandMentionedBasenames,
  extractCommandReferencedRepos,
  reconcileWaveWithGitTruth,
} from './git-reconciler.js';
import { buildWaveLiveTelemetry } from './wave-telemetry.js';
import {
  evaluateSessionHygiene,
  type SessionHygieneCacheKeepaliveContext,
} from './session-hygiene.js';
import { reconcileWaveWithSilentRisk } from './silent-risk-scanner.js';
import {
  buildChecklistCompletionAudit,
  isChecklistLedgerStaleForTurn,
  mergeChecklistLedgers,
  toProjectedPlanSteps,
} from './checklist-ledger.js';
import {
  buildAgentTopologyTree,
  refreshTopologyFileConflicts,
  type TopologyWorkerInput,
} from './agent-topology.js';
import {
  buildTargetedRemediationPrompt,
  reconcileSubagentNode,
} from './subagent-reconciler.js';

/**
 * 抽象任务波次（WorkWave）+ 项目工作区聚合（纯领域，零 I/O）。
 *
 * 灵动岛顶部如果按「会话」平铺，跑 4 个并行 worker 就会变成 4 个同名项目标签；
 * 用户真正想看到的是「这一轮并行推进了几个子任务、各自交付了什么」。所以这里做两层折叠：
 *
 *   Workspace（= 一个项目目录） → WorkWave（= 一轮抽象任务） → WaveWorkerSummary（= 单个子 agent）
 *
 * 两种波次模式：
 *  - `parallel_wave`：同一时间窗内并行启动的多个 worker（并发派发），折叠成一张「并行推进 N 个子任务」卡片；
 *  - `single_turn`：单会话串行多轮（例如一次 91 轮的深度分析），逐轮平铺，保留「第 N 轮」极简卡片体验。
 *
 * 输入刻意只依赖内核类型（不复用 `src/ports` 的 LiveSessionSnapshot），保证依赖方向向内。
 */

export interface WorkWaveActiveToolInput {
  readonly toolName: string;
  readonly startedAt: number;
  readonly detail?: string;
}

export interface WorkWaveSessionInput {
  readonly sessionId: string;
  readonly agentType: string;
  readonly sourcePath?: string;
  readonly cwd: string;
  readonly projectName: string;
  readonly parentSessionId?: string;
  readonly subagentType?: string;
  readonly liveState: LifecycleState;
  readonly isActive?: boolean;
  readonly lastActivityAt: number;
  readonly headline: string;
  readonly activeTool?: WorkWaveActiveToolInput;
  readonly waitingPrompt?: string;
  readonly stalledDiagnosis?: StalledCommandDiagnosis;
  readonly externalTask?: ExternalTaskContext;
  readonly stalePiBeacon?: boolean;
  readonly projection: SessionProjection;
}

export interface WorkWaveOptions {
  /** 启动时间相差多少毫秒以内、或执行区间有重叠，就算同一并发波次。默认 5 分钟。 */
  readonly waveGapMs?: number;
  /** 每个工作区最多保留多少个波次（最新在前）。默认 6。 */
  readonly maxWavesPerWorkspace?: number;
  /**
   * 过滤「空目录纯聊天」会话：`cwd` 为空或 `projectName === 'unknown'`。
   * 默认 `false`（不破坏既有单测）；LiveDaemon 真实运行时传 `true`，
   * 否则一堆没有工作目录的聊天会话会在灵动岛顶部占位置。
   */
  readonly filterUnknownWorkspaces?: boolean;
  /**
   * 当前时间（毫秒）。传入后才启用「空闲窗口 + 工作区数量上限」收口；
   * 不传则完全保持旧行为（纯领域函数拿不到时钟，只能由调用方注入）。
   */
  readonly nowMs?: number;
  /** 空闲工作区保留窗口，默认 2 小时。 */
  readonly idleWindowMs?: number;
  /** 顶层工作区数量上限（忙碌工作区不裁剪），默认 4。 */
  readonly maxWorkspaces?: number;
  /** 可选：用户固定（Pin）的工作区 ID 集合（永不被空闲窗口或数量上限裁剪）。 */
  readonly pinnedWorkspaceIds?: ReadonlySet<string>;
  /** 可选：由外部只读适配器采样注入的按 cwd 归类的 Git 工作区真值（纯数据，无 I/O）。 */
  readonly gitTruthByCwd?: ReadonlyMap<string, WorkspaceGitInput>;
  /** 可选：由外部策略适配器评估注入的按 cwd 归类的声明式仓库红线与交付契约结果（纯数据，无 I/O）。 */
  readonly policyEvaluationByCwd?: ReadonlyMap<string, WorkspacePolicyEvaluation>;
  /** 可选：由 SmartFlow 只读 SQLite 适配器检索注入的历史踩坑回魂结果（纯数据，无 I/O）。 */
  readonly historicalTrapByCwd?: ReadonlyMap<string, WorkspaceHistoricalTrapInput>;
  /** 可选：由外部只读 SessionFootprintProbePort 注入的按 sessionId 归类的磁盘体积快照（纯数据，无 I/O）。 */
  readonly sessionFootprintBySessionId?: ReadonlyMap<string, SessionDiskFootprint>;
  /** 可选：由外部只读 WaveDiffFetcherPort 注入的按 cwd 归类的本轮 Wave 增量 Diff（纯数据，无 I/O）。 */
  readonly silentRiskInputByCwd?: ReadonlyMap<string, WorkspaceSilentRiskInput>;
  /** 可选：由外部只读 Checkpoint 状态源注入的按 cwd 归类的本轮 Wave 快照状态（纯数据，无 I/O）。 */
  readonly checkpointInputByCwd?: ReadonlyMap<string, WorkspaceCheckpointInput>;
  /** 可选：由外部只读 Checkpoint 状态源注入的按 waveId 归类的多波次快照状态（纯数据，无 I/O）。 */
  readonly checkpointInputByWaveId?: ReadonlyMap<string, WorkspaceCheckpointInput>;
  /** 可选：按 cwd 归类的无窗托管运行时待消费实时纠偏指令（纯数据，无 I/O）。 */
  readonly pendingSteeringByCwd?: ReadonlyMap<string, PendingHeadlessSteeringSummary>;
  /** 可选：按 sessionId 归类的实时纠偏指令（优先于按 cwd 归类的通配槽，纯数据，无 I/O）。 */
  readonly pendingSteeringBySessionId?: ReadonlyMap<string, PendingHeadlessSteeringSummary>;
  /** 可选：是否启用闲置冷对话变慢前的主动提醒（默认 false，保持纯函数向后兼容）。 */
  readonly coldCacheAlertEnabled?: boolean;
  /** 可选：按 sessionId 归类的用户静默/误报/冷却输入（纯数据，无 I/O）。 */
  readonly hygieneSuppressionMap?: ReadonlyMap<string, SessionHygieneSuppressionInput>;
  /** 可选：按 waveId 归类的自动整理回执（纯数据，无 I/O）。 */
  readonly autoCompactReceiptByWaveId?: ReadonlyMap<string, AutoCompactReceipt>;
  /** 可选：按 sessionId 归类的最新自动整理回执（纯数据，无 I/O）。 */
  readonly autoCompactReceiptBySessionId?: ReadonlyMap<string, AutoCompactReceipt>;
  /** 可选：按 sessionId 归类的上下文预算解析结果（纯数据，无 I/O）。 */
  readonly contextBudgetBySessionId?: ReadonlyMap<string, ResolvedContextBudget>;
  /** 可选：按 sessionId 归类的自动整理熔断状态快照（纯数据，无 I/O）。 */
  readonly autoCompactStatusBySessionId?: ReadonlyMap<string, SessionAutoCompactStatus>;
  /** 可选：按 sessionId 归类的高水位任务清单覆盖态（含人工豁免与 Hook 拦截计数，纯数据，无 I/O）。 */
  readonly checklistOverlayBySessionId?: ReadonlyMap<string, ChecklistSessionOverlay>;
  /** 可选：按 sessionId 归类的跨 Agent KV-Cache 保活上下文（纯数据，无 I/O）。 */
  readonly cacheKeepaliveContextBySessionId?: ReadonlyMap<
    string,
    SessionHygieneCacheKeepaliveContext
  >;
}

const DEFAULT_WAVE_GAP_MS = 5 * 60 * 1000;
const DEFAULT_MAX_WAVES_PER_WORKSPACE = 6;
const DEFAULT_IDLE_WINDOW_MS = 2 * 60 * 60 * 1000;
const DEFAULT_MAX_WORKSPACES = 0;
const UNKNOWN_PROJECT_NAME = 'unknown';
const MAX_WAVE_TITLE_CHARS = 28;
const MAX_WAVE_SUMMARY_CHARS = 110;
const MAX_PROMPT_SNIPPET_CHARS = 80;
const MAX_WORKER_TITLES_IN_WAVE_TITLE = 3;
/** 主控（orchestrator）识别关键词：Antigravity / Gemini / AGY，大小写不敏感。 */
const ORCHESTRATOR_AGENT_HINTS: readonly string[] = ['antigravity', 'gemini', 'agy'];
/** 子任务启动时间比 Turn 起点早多少仍算「这一轮派发的」（hc 派发有抖动）。 */
const ORCHESTRATOR_START_TOLERANCE_MS = 10_000;
/** 子任务启动时间晚于 Turn 结束多少仍算命中（主控收尾前后子任务才起跑）。 */
const ORCHESTRATOR_TAIL_TOLERANCE_MS = 60_000;
const ORCHESTRATOR_ROLE_TITLE = 'Antigravity 主控';

const BUSY_STATES: readonly LifecycleState[] = [
  'thinking',
  'executing_tool',
  'compacting',
  'waiting_user',
];

const LIVE_STATE_TEXT: Readonly<Record<LifecycleState, string>> = {
  idle: '空闲',
  thinking: '思考中',
  executing_tool: '执行工具',
  waiting_user: '等待确认',
  compacting: '压缩上下文',
  aborted: '已中断',
  stalled: '疑似卡住',
};

const LIVE_STATE_VALUES: ReadonlySet<string> = new Set(Object.values(LIVE_STATE_TEXT));

function isGenericLiveStateHeadline(text: string | undefined): boolean {
  const trimmed = nonEmpty(text);
  if (trimmed === undefined) {
    return false;
  }
  if (LIVE_STATE_VALUES.has(trimmed)) {
    return true;
  }
  for (const label of LIVE_STATE_VALUES) {
    if (trimmed.startsWith(`${label} · `)) {
      return true;
    }
  }
  return false;
}

const PHASE_TEXT: Readonly<Record<EpisodePhase, string>> = {
  exploring: '探索代码',
  mutating: '修改实现',
  verifying: '编译验证',
  recovering: '故障恢复',
};

function isLegacyAlertRatioHeadline(text: string): boolean {
  return /^⚠\s*.*\(\d+\/\d+\)\s*$/u.test(text.trim());
}

const HEALTH_SEVERITY: Readonly<Record<HealthLevel, number>> = {
  healthy: 0,
  watch: 1,
  alert: 2,
};

// ---------------------------------------------------------------------------
// 小工具
// ---------------------------------------------------------------------------

function isRunningState(state: LifecycleState): boolean {
  return BUSY_STATES.includes(state);
}

function collapse(text: string): string {
  return text.replace(/\s+/gu, ' ').trim();
}

function clip(text: string, max: number): string {
  const trimmed = text.trim();
  if (trimmed.length <= max) {
    return trimmed;
  }
  return `${trimmed.slice(0, Math.max(0, max - 1)).trimEnd()}…`;
}

function nonEmpty(value: string | undefined): string | undefined {
  if (value === undefined) {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed.length === 0 ? undefined : trimmed;
}

function validSourcePath(raw: string | undefined): string | undefined {
  const trimmed = raw?.trim();
  if (trimmed === undefined || trimmed.length === 0 || trimmed === '<memory>') {
    return undefined;
  }
  return trimmed;
}

function normalizeSessionSourcePath(raw: string | undefined): string | undefined {
  const valid = validSourcePath(raw);
  if (valid === undefined) {
    return undefined;
  }
  const normalized = valid.replace(/\\/gu, '/').replace(/\/+/gu, '/').replace(/\/+$/u, '');
  return normalized.length === 0 ? undefined : normalized;
}

function normalizeParentSessionIds(
  sessions: readonly WorkWaveSessionInput[],
): WorkWaveSessionInput[] {
  const knownSessionIds = new Set(sessions.map((s) => s.sessionId));
  const sessionIdBySourcePath = new Map<string, string>();
  for (const session of sessions) {
    const normalizedPath = normalizeSessionSourcePath(session.sourcePath);
    if (normalizedPath !== undefined && !sessionIdBySourcePath.has(normalizedPath)) {
      sessionIdBySourcePath.set(normalizedPath, session.sessionId);
    }
  }
  return sessions.map((session) => {
    const rawParent = nonEmpty(session.parentSessionId);
    if (rawParent !== undefined && !knownSessionIds.has(rawParent)) {
      const normalizedParentPath = normalizeSessionSourcePath(rawParent);
      if (normalizedParentPath !== undefined) {
        const matchedId = sessionIdBySourcePath.get(normalizedParentPath);
        if (matchedId !== undefined && matchedId !== session.sessionId) {
          return { ...session, parentSessionId: matchedId };
        }
      }
    }
    return session;
  });
}

function addUnique(target: string[], values: readonly string[]): void {
  for (const value of values) {
    if (value.length > 0 && !target.includes(value)) {
      target.push(value);
    }
  }
}

function worstHealth(levels: readonly HealthLevel[]): HealthLevel {
  let worst: HealthLevel = 'healthy';
  for (const level of levels) {
    if (HEALTH_SEVERITY[level] > HEALTH_SEVERITY[worst]) {
      worst = level;
    }
  }
  return worst;
}

/** 闭环汇总：有掉坑优先掉坑，全员验证通过才算 verified_pass，否则按最强证据降级。 */
function mergeEvidenceLevels(levels: readonly EvidenceLevel[]): EvidenceLevel {
  if (levels.length === 0) {
    return 'static_only';
  }
  if (levels.includes('failing_loop')) {
    return 'failing_loop';
  }
  if (levels.every((level) => level === 'verified_pass')) {
    return 'verified_pass';
  }
  if (levels.includes('verified_pass') && !levels.includes('unverified_mutation')) {
    return 'verified_pass';
  }
  if (levels.includes('unverified_mutation')) {
    return 'unverified_mutation';
  }
  if (levels.includes('runtime_probed')) {
    return 'runtime_probed';
  }
  return 'static_only';
}

function scoreIssueNodeOwnership(node: ExternalTaskNode): number {
  let score = 0;
  if (node.ownership === 'mine' || node.ownership === 'others') {
    score += 4;
  } else if (node.ownership === 'unknown') {
    score += 1;
  }
  if (nonEmpty(node.ownerUserId) !== undefined) score += 2;
  if (nonEmpty(node.ownerName) !== undefined) score += 1;
  return score;
}

function mergeIssueTreeNodes(
  baseTree: readonly ExternalTaskNode[] | undefined,
  contexts: readonly (ExternalTaskContext | undefined)[],
): readonly ExternalTaskNode[] | undefined {
  if (baseTree === undefined || baseTree.length === 0) {
    return baseTree;
  }
  const candidatesByNodeId = new Map<string, ExternalTaskNode[]>();
  for (const ctx of contexts) {
    if (ctx?.issueTree === undefined) continue;
    for (const node of ctx.issueTree) {
      const key = nonEmpty(node.id);
      if (key === undefined) continue;
      const list = candidatesByNodeId.get(key);
      if (list === undefined) {
        candidatesByNodeId.set(key, [node]);
      } else {
        list.push(node);
      }
    }
  }
  let changed = false;
  const merged = baseTree.map((node) => {
    const candidates = candidatesByNodeId.get(node.id);
    if (candidates === undefined || candidates.length === 0) {
      return node;
    }
    let winner = node;
    let winnerScore = scoreIssueNodeOwnership(node);
    for (const candidate of candidates) {
      const candidateScore = scoreIssueNodeOwnership(candidate);
      if (candidateScore > winnerScore) {
        winner = candidate;
        winnerScore = candidateScore;
      }
    }
    const ownership = winner.ownership ?? node.ownership;
    const ownerUserId =
      nonEmpty(winner.ownerUserId) ??
      nonEmpty(node.ownerUserId) ??
      candidates.map((c) => nonEmpty(c.ownerUserId)).find((v) => v !== undefined);
    const ownerName =
      nonEmpty(winner.ownerName) ??
      nonEmpty(node.ownerName) ??
      candidates.map((c) => nonEmpty(c.ownerName)).find((v) => v !== undefined);
    if (
      ownership === node.ownership &&
      ownerUserId === node.ownerUserId &&
      ownerName === node.ownerName
    ) {
      return node;
    }
    changed = true;
    return {
      ...node,
      ...(ownership === undefined ? {} : { ownership }),
      ...(ownerUserId === undefined ? {} : { ownerUserId }),
      ...(ownerName === undefined ? {} : { ownerName }),
    };
  });
  return changed ? merged : baseTree;
}

function scoreExternalTaskContext(ctx: ExternalTaskContext): number {
  let score = 0;
  if (ctx.issueTree !== undefined && ctx.issueTree.length > 0) {
    score += 1000 + ctx.issueTree.length * 10;
    for (const node of ctx.issueTree) {
      if (scoreIssueNodeOwnership(node) > 0) {
        score += 1;
      }
    }
  }
  if (nonEmpty(ctx.rootTitle) !== undefined) score += 100;
  if (nonEmpty(ctx.rootIdentifier) !== undefined) score += 50;
  if (nonEmpty(ctx.title) !== undefined) score += 20;
  if (nonEmpty(ctx.identifier) !== undefined) score += 10;
  if (nonEmpty(ctx.issueId) !== undefined) score += 5;
  return score;
}

function pickBestExternalTaskContext(
  contexts: readonly (ExternalTaskContext | undefined)[],
): ExternalTaskContext | undefined {
  let best: ExternalTaskContext | undefined;
  let bestScore = -1;
  for (const ctx of contexts) {
    if (ctx === undefined) continue;
    const score = scoreExternalTaskContext(ctx);
    if (best === undefined || score > bestScore) {
      best = ctx;
      bestScore = score;
    }
  }
  if (best === undefined) {
    return undefined;
  }
  const ownerCandidate =
    best.ownership === 'mine'
      ? best
      : (contexts.find((ctx) => ctx?.ownership === 'mine') ??
          (best.ownership === 'others'
            ? best
            : contexts.find((ctx) => ctx?.ownership === 'others')) ??
          (best.ownership !== undefined
            ? best
            : contexts.find((ctx) => ctx?.ownership !== undefined)));
  const ownership = ownerCandidate?.ownership ?? best.ownership;
  const ownerUserId = nonEmpty(best.ownerUserId) ?? nonEmpty(ownerCandidate?.ownerUserId);
  const ownerName = nonEmpty(best.ownerName) ?? nonEmpty(ownerCandidate?.ownerName);
  const targetRepo =
    nonEmpty(best.targetRepo) ??
    contexts.map((ctx) => nonEmpty(ctx?.targetRepo)).find((repo) => repo !== undefined);
  const mergedTree = mergeIssueTreeNodes(best.issueTree, contexts);
  if (
    ownership === best.ownership &&
    ownerUserId === best.ownerUserId &&
    ownerName === best.ownerName &&
    targetRepo === best.targetRepo &&
    mergedTree === best.issueTree
  ) {
    return best;
  }
  return {
    ...best,
    ...(ownership === undefined ? {} : { ownership }),
    ...(ownerUserId === undefined ? {} : { ownerUserId }),
    ...(ownerName === undefined ? {} : { ownerName }),
    ...(targetRepo === undefined ? {} : { targetRepo }),
    ...(mergedTree === undefined ? {} : { issueTree: mergedTree }),
  };
}

function resolveSessionExternalTaskContext(
  session: WorkWaveSessionInput,
): ExternalTaskContext | undefined {
  const existing = session.externalTask;
  if (existing !== undefined && nonEmpty(existing.triggerSummary) !== undefined) {
    return deriveExternalTaskContextFromFacts(session.cwd, [], existing);
  }
  const promptFacts: UserPromptFact[] = [];
  const turns = session.projection.turns ?? [];
  for (let index = 0; index < turns.length; index += 1) {
    const promptText = turns[index]?.userPrompt;
    if (promptText !== undefined && promptText.trim().length > 0) {
      promptFacts.push({
        kind: 'user_prompt',
        id: `synthetic-prompt-${index}`,
        parentId: null,
        ts: turns[index]?.startedAt ?? session.lastActivityAt,
        text: promptText,
      });
    }
  }
  if (promptFacts.length === 0 && nonEmpty(session.projection.currentTurnPrompt) !== undefined) {
    promptFacts.push({
      kind: 'user_prompt',
      id: 'synthetic-prompt-current',
      parentId: null,
      ts: session.lastActivityAt,
      text: session.projection.currentTurnPrompt!,
    });
  }
  return deriveExternalTaskContextFromFacts(session.cwd, promptFacts, existing);
}

function isTodoOrBacklogValue(value: string | undefined): boolean {
  const lower = value?.trim().toLowerCase();
  return (
    lower === undefined ||
    lower === 'todo' ||
    lower === 'backlog' ||
    lower === 'triage' ||
    lower === 'unstarted'
  );
}

function applyLiveIssueTreeStatus(
  requirement: ExternalTaskContext,
  sessions: readonly WorkWaveSessionInput[],
): ExternalTaskContext {
  const liveIssueIds = new Set<string>();
  const liveIdentifiers = new Set<string>();
  for (const session of sessions) {
    if (!isRunningState(session.liveState)) continue;
    const issueId = nonEmpty(session.externalTask?.issueId);
    if (issueId !== undefined) liveIssueIds.add(issueId);
    const identifier = nonEmpty(session.externalTask?.identifier);
    if (identifier !== undefined) liveIdentifiers.add(identifier);
  }
  if (liveIssueIds.size === 0 && liveIdentifiers.size === 0) {
    return requirement;
  }

  const matchesLive = (id: string | undefined, identifier: string | undefined): boolean => {
    const cleanId = nonEmpty(id);
    if (cleanId !== undefined && liveIssueIds.has(cleanId)) return true;
    const cleanIdentifier = nonEmpty(identifier);
    if (cleanIdentifier !== undefined && liveIdentifiers.has(cleanIdentifier)) return true;
    return false;
  };

  let nextStatus = requirement.status;
  let nextStatusCategory = requirement.statusCategory;
  if (matchesLive(requirement.issueId, requirement.identifier)) {
    if (isTodoOrBacklogValue(nextStatus)) nextStatus = 'in_progress';
    if (isTodoOrBacklogValue(nextStatusCategory)) nextStatusCategory = 'started';
  }

  const nextTree = requirement.issueTree?.map((node) => {
    if (!matchesLive(node.id, node.identifier)) {
      return node;
    }
    const status = isTodoOrBacklogValue(node.status) ? 'in_progress' : node.status;
    const statusCategory = isTodoOrBacklogValue(node.statusCategory)
      ? 'started'
      : node.statusCategory;
    if (status === node.status && statusCategory === node.statusCategory) {
      return node;
    }
    return {
      ...node,
      ...(status === undefined ? {} : { status }),
      ...(statusCategory === undefined ? {} : { statusCategory }),
    };
  });

  return {
    ...requirement,
    ...(nextStatus === undefined ? {} : { status: nextStatus }),
    ...(nextStatusCategory === undefined ? {} : { statusCategory: nextStatusCategory }),
    ...(nextTree === undefined ? {} : { issueTree: nextTree }),
  };
}

function externalTaskSubIssueKey(session: WorkWaveSessionInput): string {
  return (
    nonEmpty(session.externalTask?.issueId) ??
    nonEmpty(session.externalTask?.identifier) ??
    normalizeWorkspaceId(session.cwd, session.sessionId)
  );
}

/**
 * 同一子 Issue 内按任务目录（`taskShortId/workdir`）再分桶，保留显式 `parentSessionId`
 * 父子关联在同一桶内，避免把不同唤醒轮次揉成 `parallel_wave`。
 */
function bucketExternalTaskSubIssueByWorkdir(
  subIssueSessions: readonly WorkWaveSessionInput[],
): WorkWaveSessionInput[][] {
  const byId = new Map<string, WorkWaveSessionInput>();
  for (const session of subIssueSessions) {
    byId.set(session.sessionId, session);
  }
  const rootOf = (session: WorkWaveSessionInput): WorkWaveSessionInput => {
    let current = session;
    const visited = new Set<string>([current.sessionId]);
    for (;;) {
      const parentId = nonEmpty(current.parentSessionId);
      if (parentId === undefined || visited.has(parentId)) {
        break;
      }
      const parent = byId.get(parentId);
      if (parent === undefined) {
        break;
      }
      visited.add(parentId);
      current = parent;
    }
    return current;
  };

  const buckets = new Map<string, WorkWaveSessionInput[]>();
  for (const session of subIssueSessions) {
    const root = rootOf(session);
    const key = normalizeWorkspaceId(root.cwd, root.sessionId);
    const bucket = buckets.get(key);
    if (bucket === undefined) {
      buckets.set(key, [session]);
    } else {
      bucket.push(session);
    }
  }
  return [...buckets.values()];
}

function resolveExternalTaskWorkspaceProjectName(
  requirement: ExternalTaskContext | undefined,
  ownerTask: ExternalTaskContext | undefined,
  cwd: string,
): string {
  const ctx = requirement ?? ownerTask;
  const pathInfo = parseExternalTaskWorkdirPath(cwd);
  const rootIdentifier = nonEmpty(ctx?.rootIdentifier);
  if (rootIdentifier !== undefined) return rootIdentifier;
  const identifier = nonEmpty(ctx?.identifier);
  if (identifier !== undefined) return identifier;
  const issueId = nonEmpty(ctx?.issueId);
  if (issueId !== undefined) return `Issue-${issueId.slice(0, 6)}`;
  if (pathInfo !== undefined) return `Task-${pathInfo.taskShortId.slice(0, 6)}`;
  return projectNameOf(cwd);
}

/** 稳定的项目去重键：反斜杠转正斜杠、去尾斜杠；空目录用 sessionId 兜底。 */
function normalizeWorkspaceId(cwd: string, sessionId: string): string {
  const normalized = cwd.replace(/\\/gu, '/').replace(/\/+$/u, '').trim();
  return normalized.length > 0 ? normalized : `session:${sessionId}`;
}

/** Readable project label: turn bare home dir (`/Users/foo`) into `~ 主目录` instead of username. */
function projectNameOf(cwd: string): string {
  return resolveProjectNameFromCwd(cwd);
}

/**
 * 主控（orchestrator）识别：长会话里通过 hc 派发子任务的那一端。
 *
 * Antigravity / Gemini / AGY 三种写法都归为同一类，大小写不敏感；
 * 独立跑的 Pi（或其它 agent）永远不算主控，保持既有并发聚类行为不变。
 */
export function isOrchestratorAgent(agentType: string): boolean {
  const lowered = (typeof agentType === 'string' ? agentType : '').toLowerCase();
  return ORCHESTRATOR_AGENT_HINTS.some((hint) => lowered.includes(hint));
}

// ---------------------------------------------------------------------------
// 会话时间区间 & 并发聚类
// ---------------------------------------------------------------------------

interface SessionInterval {
  readonly start: number;
  readonly end: number;
}

function intervalOf(session: WorkWaveSessionInput): SessionInterval {
  const turns = session.projection.turns ?? [];
  const first = turns[0];
  const last = turns[turns.length - 1];
  const rawStart = first?.startedAt ?? session.lastActivityAt;
  const rawEnd = last?.endedAt ?? session.lastActivityAt;
  const start = Math.min(rawStart, rawEnd, session.lastActivityAt);
  return { start, end: Math.max(rawStart, rawEnd, session.lastActivityAt) };
}

interface SessionCluster {
  readonly sessions: WorkWaveSessionInput[];
  readonly sessionIds: Set<string>;
  start: number;
  end: number;
}

function clusterIntervalOf(session: WorkWaveSessionInput): SessionInterval {
  const turn = representativeTurn(session);
  if (turn === undefined) {
    return intervalOf(session);
  }
  const start = turn.startedAt;
  const isRunning = turn.isRunning || isRunningState(session.liveState);
  const rawEnd = turn.endedAt ?? (isRunning ? session.lastActivityAt : turn.startedAt);
  return {
    start: Math.min(start, rawEnd),
    end: Math.max(start, rawEnd),
  };
}

function clusterByTime(
  sessions: readonly WorkWaveSessionInput[],
  waveGapMs: number,
): SessionCluster[] {
  const ordered = [...sessions].sort((left, right) => {
    const delta = clusterIntervalOf(left).start - clusterIntervalOf(right).start;
    return delta !== 0 ? delta : left.sessionId.localeCompare(right.sessionId);
  });

  const clusters: SessionCluster[] = [];
  for (const session of ordered) {
    const interval = clusterIntervalOf(session);
    const current = clusters[clusters.length - 1];
    // 启动间隔 <= waveGapMs 或者执行区间有重叠 => 同一波次。
    if (current !== undefined && interval.start <= current.end + waveGapMs) {
      current.sessions.push(session);
      current.sessionIds.add(session.sessionId);
      current.start = Math.min(current.start, interval.start);
      current.end = Math.max(current.end, interval.end);
      continue;
    }
    clusters.push({
      sessions: [session],
      sessionIds: new Set([session.sessionId]),
      start: interval.start,
      end: interval.end,
    });
  }
  return mergeParentLinked(clusters);
}

const PARENT_CHILD_CLOCK_SKEW_MS = 5_000;

function isSessionRunningForCluster(session: WorkWaveSessionInput): boolean {
  const turn = representativeTurn(session);
  return (turn?.isRunning ?? false) || isRunningState(session.liveState);
}

/**
 * 主子会话（parentSessionId）在子任务仍在运行或时间窗重叠（含时钟偏移容差）时归入同一波次；
 * 已在父会话当前轮次开始前完结的历史子任务，不再倒拉回当前波次并污染 startedAt/拓扑。
 */
function shouldMergeParentChildLink(
  child: WorkWaveSessionInput,
  parent: WorkWaveSessionInput,
): boolean {
  if (isSessionRunningForCluster(child)) {
    return true;
  }
  const childInterval = clusterIntervalOf(child);
  const parentInterval = clusterIntervalOf(parent);
  return childInterval.end >= parentInterval.start - PARENT_CHILD_CLOCK_SKEW_MS;
}

/** 主子会话（parentSessionId）仅在活跃或时间窗相容时合并，避免旧子任务污染新轮次波次。 */
function mergeParentLinked(clusters: SessionCluster[]): SessionCluster[] {
  const parentOf = new Map<string, string>();
  const sessionById = new Map<string, WorkWaveSessionInput>();
  for (const cluster of clusters) {
    for (const session of cluster.sessions) {
      sessionById.set(session.sessionId, session);
      const parent = nonEmpty(session.parentSessionId);
      if (parent !== undefined) {
        parentOf.set(session.sessionId, parent);
      }
    }
  }
  if (parentOf.size === 0) {
    return clusters;
  }

  let merged = true;
  let working = clusters;
  while (merged) {
    merged = false;
    outer: for (let left = 0; left < working.length; left += 1) {
      const target = working[left];
      if (target === undefined) {
        continue;
      }
      for (let right = left + 1; right < working.length; right += 1) {
        const candidate = working[right];
        if (candidate === undefined) {
          continue;
        }
        if (!clustersLinked(target, candidate, parentOf, sessionById)) {
          continue;
        }
        target.sessions.push(...candidate.sessions);
        for (const id of candidate.sessionIds) {
          target.sessionIds.add(id);
        }
        target.start = Math.min(target.start, candidate.start);
        target.end = Math.max(target.end, candidate.end);
        working = working.filter((cluster) => cluster !== candidate);
        merged = true;
        break outer;
      }
    }
  }
  return working;
}

function clustersLinked(
  left: SessionCluster,
  right: SessionCluster,
  parentOf: ReadonlyMap<string, string>,
  sessionById: ReadonlyMap<string, WorkWaveSessionInput>,
): boolean {
  for (const [childId, parentId] of parentOf) {
    if (
      (left.sessionIds.has(childId) && right.sessionIds.has(parentId)) ||
      (right.sessionIds.has(childId) && left.sessionIds.has(parentId))
    ) {
      const childSession = sessionById.get(childId);
      const parentSession = sessionById.get(parentId);
      if (
        childSession !== undefined &&
        parentSession !== undefined &&
        shouldMergeParentChildLink(childSession, parentSession)
      ) {
        return true;
      }
    }
  }
  return false;
}

// ---------------------------------------------------------------------------
// Worker 视图
// ---------------------------------------------------------------------------

interface AnnotationView {
  readonly stageTitle?: string;
  readonly whatChanged?: string;
  readonly decisionNote?: string;
  readonly cacheHit?: boolean;
}

function latestAccepted(
  annotations: readonly SemanticAnnotation[],
): SemanticAnnotation | undefined {
  let best: SemanticAnnotation | undefined;
  for (const annotation of annotations) {
    if (annotation.verificationStatus !== 'accepted') {
      continue;
    }
    if (best === undefined || annotation.createdAt >= best.createdAt) {
      best = annotation;
    }
  }
  return best;
}

/**
 * 只贴「与这一轮/这个阶段对得上」的 L2 批注：串行多轮时，别把上一轮的标题贴到这一轮头上。
 * 没有 turn 的单轮兜底场景才退化为「最新一条已通过批注」。
 */
function annotationViewFor(
  projection: SessionProjection,
  turn: TurnProjection | undefined,
): AnnotationView {
  const accepted = projection.annotations.filter(
    (annotation) => annotation.verificationStatus === 'accepted',
  );
  if (accepted.length === 0) {
    return {};
  }

  let chosen: SemanticAnnotation | undefined;
  if (turn === undefined) {
    chosen = latestAccepted(accepted);
  } else {
    const episodeIds = new Set(turn.episodeIds);
    const scoped = accepted.filter(
      (annotation) =>
        annotation.targetTurnId === turn.id ||
        (annotation.targetTurnId === undefined && episodeIds.has(annotation.targetEpisodeId)),
    );
    chosen = latestAccepted(scoped);
  }
  if (chosen === undefined) {
    return {};
  }
  return {
    ...(nonEmpty(chosen.stageTitle) === undefined
      ? {}
      : { stageTitle: collapse(chosen.stageTitle ?? '') }),
    ...(nonEmpty(chosen.whatChanged) === undefined ? {} : { whatChanged: collapse(chosen.whatChanged ?? '') }),
    ...(nonEmpty(chosen.decisionNote) === undefined
      ? {}
      : { decisionNote: collapse(chosen.decisionNote ?? '') }),
    ...(chosen.cacheHit === undefined ? {} : { cacheHit: chosen.cacheHit }),
  };
}

function representativeTurn(session: WorkWaveSessionInput): TurnProjection | undefined {
  const turns = session.projection.turns ?? [];
  for (let index = turns.length - 1; index >= 0; index -= 1) {
    const turn = turns[index];
    if (turn !== undefined && turn.isRunning) {
      return turn;
    }
  }
  return turns.length === 0 ? undefined : turns[turns.length - 1];
}

/**
 * 本轮健康度只看「真异常」：`error_loop`。
 *
 * `duplicate_read` / `scope_drift` / `file_churn` / `unverified_mutation_streak`
 * 这四条启发式规则误报太多，v0.8 起在灵动岛视图里全部静默忽略：不亮红灯、不亮黄灯。
 */
function turnHealthFor(
  projection: SessionProjection,
  turn: TurnProjection | undefined,
): HealthLevel {
  const alerts = projection.alerts ?? [];
  if (turn === undefined) {
    // 没有 Turn 可归属：只有存在未解决真异常时才降级，否则按健康算。
    return alerts.some((alert) => alert.code === 'error_loop' && alert.resolved !== true)
      ? 'alert'
      : 'healthy';
  }
  const episodeSet = new Set(turn.episodeIds);
  for (const alert of alerts) {
    if (alert.resolved === true || alert.code !== 'error_loop') {
      continue;
    }
    if (!episodeSet.has(alert.episodeId)) {
      continue;
    }
    return 'alert';
  }
  return 'healthy';
}

const GENERIC_SUBAGENT_TYPES: ReadonlySet<string> = new Set(['self', 'default', 'general']);

function buildWorker(
  session: WorkWaveSessionInput,
  turn: TurnProjection | undefined,
  nowMs?: number,
): WaveWorkerSummary {
  const projection = session.projection;
  const view = annotationViewFor(projection, turn);
  const promptSource = turn?.userPrompt ?? projection.currentTurnPrompt ?? '';
  const cleanedPrompt = cleanPromptText(promptSource);
  const rawSubagentType = nonEmpty(session.subagentType);
  const roleTitle =
    rawSubagentType !== undefined && !GENERIC_SUBAGENT_TYPES.has(rawSubagentType.toLowerCase())
      ? sanitizeWorkerDisplayTitle(rawSubagentType, 36) || clip(rawSubagentType, 36)
      : extractWorkerRoleTitle(promptSource, view.stageTitle);
  const episodes = projection.episodes;
  const lastEpisode = episodes[episodes.length - 1];
  const turns = projection.turns ?? [];
  const latestTurn = turns[turns.length - 1];
  const sessionActive = session.isActive !== false;
  const latestTurnEnded =
    latestTurn !== undefined &&
    !latestTurn.isRunning &&
    (latestTurn.endedAt !== undefined ||
      latestTurn.deliveryReceipt !== undefined ||
      latestTurn.stopAttribution !== undefined ||
      projection.lifecycleState === 'idle' ||
      projection.lifecycleState === 'aborted');
  const deterministicallySettled =
    turn === undefined &&
    session.agentType !== 'antigravity' &&
    latestTurnEnded;
  const settledFallbackState: LifecycleState =
    session.liveState === 'aborted' ||
    projection.lifecycleState === 'aborted' ||
    (turn ?? latestTurn)?.stopAttribution?.kind === 'user_aborted'
      ? 'aborted'
      : 'idle';
  const totalPromptTurns = projection.summary.totalTurns;
  const isCurrentPromptTurn =
    turn !== undefined && (totalPromptTurns === 0 || turn.turnIndex >= totalPromptTurns - 1);
  const isLatestSessionTurn =
    isCurrentPromptTurn && latestTurn !== undefined && turn.id === latestTurn.id;
  const isExplicitlyAborted =
    session.liveState === 'aborted' && (turn === undefined || isLatestSessionTurn);
  const isTurnStoppedFault =
    turn !== undefined &&
    !turn.isRunning &&
    turn.stopAttribution !== undefined;
  // AGY 以 DB `not_fully_idle` / Daemon watchdog 为权威活跃源：子任务或主控在等待后台命令期间
  // 可能先输出无 tool_calls 的 PLANNER_RESPONSE 让 turn.isRunning 提前变 false，最新一轮绝不能把
  // 正在跑或已标红 stalled 的权威 liveState 抹回 idle。
  const liveAgyOverride =
    sessionActive &&
    !isExplicitlyAborted &&
    isLatestSessionTurn &&
    session.agentType === 'antigravity' &&
    (isRunningState(session.liveState) || session.liveState === 'stalled');
  const isLatestTurnByArray = latestTurn === undefined || turn === undefined || turn.id === latestTurn.id;
  const isTurnSuperseded = turn !== undefined && !isLatestTurnByArray;
  const isStalledActive =
    sessionActive &&
    !isExplicitlyAborted &&
    !isTurnStoppedFault &&
    !isTurnSuperseded &&
    session.liveState === 'stalled' &&
    (turn === undefined
      ? !deterministicallySettled
      : turn.isRunning || liveAgyOverride);
  const isRunning =
    !sessionActive || isExplicitlyAborted || isStalledActive || isTurnSuperseded
      ? false
      : turn !== undefined
        ? turn.isRunning || (liveAgyOverride && isRunningState(session.liveState))
        : deterministicallySettled
          ? false
          : isRunningState(session.liveState);
  // 历史已结束的 Turn 绝不能继承当前正在跑的 session.liveState，否则旧轮次会全部显示「进行中」。
  const liveState: LifecycleState = isExplicitlyAborted
    ? 'aborted'
    : isStalledActive
      ? 'stalled'
      : isTurnSuperseded
        ? (turn.stopAttribution?.kind === 'user_aborted' ? 'aborted' : 'idle')
        : !sessionActive
          ? settledFallbackState
          : turn === undefined
            ? deterministicallySettled
              ? settledFallbackState
              : session.liveState
            : liveAgyOverride
              ? session.liveState
              : isRunning
                ? session.liveState
                : 'idle';
  const safeHeadline =
    isLegacyAlertRatioHeadline(session.headline) || isGenericLiveStateHeadline(session.headline)
      ? undefined
      : nonEmpty(session.headline);
  const phaseLabel =
    turn !== undefined
      ? PHASE_TEXT[turn.dominantPhase]
      : lastEpisode !== undefined
        ? PHASE_TEXT[lastEpisode.phase]
        : undefined;
  const fallbackSnippet =
    nonEmpty(turn?.liveProgressNote) ?? safeHeadline ?? phaseLabel;
  const promptSnippet =
    cleanedPrompt.length > 0
      ? clip(cleanedPrompt, MAX_PROMPT_SNIPPET_CHARS)
      : fallbackSnippet === undefined
        ? ''
        : clip(fallbackSnippet, MAX_PROMPT_SNIPPET_CHARS);
  const health = turnHealthFor(projection, turn);
  const startedAt = turn?.startedAt ?? episodes[0]?.startedAt ?? session.lastActivityAt;
  const endedAt =
    isRunning || liveState === 'stalled'
      ? undefined
      : (turn?.endedAt ?? session.lastActivityAt);

  const actionCount = turn?.actionCount ?? projection.summary.totalActions;
  const mutationCount = turn?.mutationCount ?? projection.summary.totalMutations;
  const verifyPassCount = turn?.verifyPassCount ?? projection.summary.verifyPassCount;
  const verifyFailCount = turn?.verifyFailCount ?? projection.summary.verifyFailCount;
  const microSteps: readonly TurnMicroStep[] = turn?.microSteps ?? [];
  // 临时截图 / 缓存 / 子任务产物路径不进文件列表（否则 `/tmp/*.png` 会刷屏）。
  const touchedFiles = (turn?.touchedFiles ?? projection.summary.uniqueTouchedFiles).filter(
    (file) => !isNoiseFilePath(file),
  );
  const inspectedFiles = (turn?.inspectedFiles ?? []).filter((file) => !isNoiseFilePath(file));
  // 纠偏卡片严格绑定「当前运行中的这一轮」：已结束或已失活的轮次一律不给。
  const steeringGuidance =
    session.isActive === false
      ? undefined
      : buildLiveSteering({
          liveState,
          isRunning,
          projection,
          turn,
          timeline: turn?.timeline ?? [],
        });

  const sourcePath = validSourcePath(session.sourcePath);
  const parentSessionId = nonEmpty(session.parentSessionId);
  const fileLastMutatedAt: Record<string, number> = {};
  const recordFileMutationTs = (file: string, ts: number | undefined): void => {
    if (ts === undefined || !Number.isFinite(ts) || isNoiseFilePath(file)) {
      return;
    }
    const prev = fileLastMutatedAt[file];
    fileLastMutatedAt[file] = prev === undefined ? ts : Math.max(prev, ts);
  };
  if (turn !== undefined) {
    if (turn.fileLastMutatedAt !== undefined) {
      for (const [file, ts] of Object.entries(turn.fileLastMutatedAt)) {
        recordFileMutationTs(file, ts);
      }
    }
    for (const change of turn.codeChanges ?? []) {
      recordFileMutationTs(change.path, change.lastMutatedAt);
    }
    if (turn.episodeIds.length > 0) {
      const turnEpisodeIds = new Set(turn.episodeIds);
      for (const episode of episodes) {
        if (!turnEpisodeIds.has(episode.id)) {
          continue;
        }
        if (episode.fileLastMutatedAt !== undefined) {
          for (const [file, ts] of Object.entries(episode.fileLastMutatedAt)) {
            recordFileMutationTs(file, ts);
          }
        }
      }
    }
  } else {
    for (const episode of episodes) {
      if (episode.fileLastMutatedAt !== undefined) {
        for (const [file, ts] of Object.entries(episode.fileLastMutatedAt)) {
          recordFileMutationTs(file, ts);
        }
      }
      for (const file of episode.touchedFiles) {
        if (episode.fileLastMutatedAt?.[file] === undefined) {
          recordFileMutationTs(file, episode.endedAt ?? episode.startedAt);
        }
      }
    }
  }

  const baseWorker: WaveWorkerSummary = {
    sessionId: session.sessionId,
    ...(parentSessionId === undefined ? {} : { parentSessionId }),
    agentType: session.agentType,
    ...(sourcePath === undefined ? {} : { sourcePath }),
    roleTitle,
    promptSnippet,
    liveState,
    isRunning,
    health,
    evidenceLevel: turn?.evidenceLevel ?? lastEpisode?.evidenceLevel ?? 'static_only',
    ...(turn === undefined ? {} : { turnId: turn.id }),
    representativeEpisodeId: turn?.representativeEpisodeId ?? lastEpisode?.id ?? '',
    ...(view.stageTitle === undefined ? {} : { stageTitle: view.stageTitle }),
    ...(view.whatChanged === undefined ? {} : { whatChanged: view.whatChanged }),
    ...(view.decisionNote === undefined ? {} : { decisionNote: view.decisionNote }),
    ...(view.cacheHit === undefined ? {} : { cacheHit: view.cacheHit }),
    startedAt,
    ...(endedAt === undefined ? {} : { endedAt }),
    actionCount,
    mutationCount,
    verifyPassCount,
    verifyFailCount,
    microSteps,
    touchedFiles,
    inspectedFiles,
    ...(Object.keys(fileLastMutatedAt).length > 0 ? { fileLastMutatedAt } : {}),
    ...(steeringGuidance === undefined ? {} : { steeringGuidance }),
    ...(session.externalTask === undefined ? {} : { externalTask: session.externalTask }),
  };
  if (liveState !== 'stalled') {
    return baseWorker;
  }
  const stalledActionability = session.stalledDiagnosis?.actionability;
  return {
    ...baseWorker,
    stalledDetail: resolveStalledDetail({ session, turn, worker: baseWorker }, nowMs),
    ...(stalledActionability === undefined ? {} : { stalledActionability }),
  };
}

interface WorkerEntry {
  readonly session: WorkWaveSessionInput;
  readonly turn: TurnProjection | undefined;
  readonly worker: WaveWorkerSummary;
}

function isEntrySessionActive(entry: WorkerEntry): boolean {
  return entry.session.isActive !== false;
}

interface BuildWaveTopologyInput {
  readonly waveId: string;
  readonly entries: readonly WorkerEntry[];
  readonly orchestratorSessionId?: string;
  readonly orchestratorDeliveryReceipt?: DeliveryReceipt;
  readonly inSessionSubagents?: readonly SubagentActivity[];
  readonly waveTitle?: string;
  readonly nowMs?: number;
  readonly waveEndedAt?: number;
}

function deriveEntryPhase(entry: WorkerEntry): EpisodePhase {
  if (entry.turn !== undefined) {
    return entry.turn.dominantPhase;
  }
  const episodes = entry.session.projection.episodes;
  const lastEpisode = episodes[episodes.length - 1];
  return lastEpisode?.phase ?? 'exploring';
}

function countEntryErrors(entry: WorkerEntry): number {
  const failedTimelineSteps =
    entry.turn?.timeline?.filter((step) => step.status === 'fail').length ?? 0;
  const activeAlerts =
    entry.turn !== undefined
      ? entry.turn.activeAlertCount
      : entry.session.projection.alerts.filter((alert) => alert.resolved !== true).length;
  const sessionErrors =
    entry.turn === undefined ? entry.session.projection.summary.errorCount : 0;
  return entry.worker.verifyFailCount + failedTimelineSteps + activeAlerts + sessionErrors;
}

function resolveTopologyNowMs(entries: readonly WorkerEntry[], nowMs?: number): number {
  if (nowMs !== undefined && Number.isFinite(nowMs)) {
    return nowMs;
  }
  let latest = 0;
  for (const entry of entries) {
    latest = Math.max(
      latest,
      entry.worker.startedAt,
      entry.worker.endedAt ?? 0,
      entry.session.lastActivityAt,
    );
  }
  return latest;
}

const TOPOLOGY_LABEL_MAX_CHARS = 40;

function resolveTopologyWorkerLabel(entry: WorkerEntry): string {
  if (entry.worker.role === 'orchestrator' && isOrchestratorAgent(entry.session.agentType)) {
    return entry.worker.roleTitle;
  }
  const rawSubagentType = nonEmpty(entry.session.subagentType);
  if (rawSubagentType !== undefined && !GENERIC_SUBAGENT_TYPES.has(rawSubagentType.toLowerCase())) {
    return (
      sanitizeWorkerDisplayTitle(rawSubagentType, TOPOLOGY_LABEL_MAX_CHARS) ||
      clipText(rawSubagentType, TOPOLOGY_LABEL_MAX_CHARS)
    );
  }
  const promptSource =
    entry.turn?.userPrompt ?? entry.session.projection.currentTurnPrompt ?? '';
  if (nonEmpty(promptSource) !== undefined || entry.worker.stageTitle !== undefined) {
    return extractWorkerRoleTitle(
      promptSource,
      entry.worker.stageTitle,
      TOPOLOGY_LABEL_MAX_CHARS,
    );
  }
  return entry.worker.roleTitle;
}

function buildWaveTopology(input: BuildWaveTopologyInput): AgentTopologyTree | undefined {
  const workers: TopologyWorkerInput[] = input.entries.map((entry) => {
    const parentSessionId =
      entry.worker.parentSessionId ?? nonEmpty(entry.session.parentSessionId);
    const taskSnippet = nonEmpty(entry.worker.promptSnippet);
    return {
      sessionId: entry.worker.sessionId,
      ...(parentSessionId === undefined ? {} : { parentSessionId }),
      ...(entry.worker.role === undefined ? {} : { role: entry.worker.role }),
      agentType: entry.worker.agentType,
      label: resolveTopologyWorkerLabel(entry),
      ...(taskSnippet === undefined ? {} : { taskSnippet }),
      liveState: entry.worker.liveState,
      isRunning: entry.worker.isRunning,
      health: entry.worker.health,
      phase: deriveEntryPhase(entry),
      startedAt: entry.worker.startedAt,
      ...(entry.worker.endedAt === undefined ? {} : { endedAt: entry.worker.endedAt }),
      errorCount: countEntryErrors(entry),
      verifyPassCount: entry.worker.verifyPassCount,
      verifyFailCount: entry.worker.verifyFailCount,
      touchedFiles: entry.worker.touchedFiles,
      ...(entry.worker.stalledDetail === undefined
        ? {}
        : { stalledDetail: entry.worker.stalledDetail }),
      ...(entry.worker.stalledActionability === undefined
        ? {}
        : { stalledActionability: entry.worker.stalledActionability }),
      ...(entry.turn === undefined ? {} : { turn: entry.turn }),
    };
  });

  const cleanWaveTitle = nonEmpty(input.waveTitle);
  return buildAgentTopologyTree({
    waveId: input.waveId,
    nowMs: resolveTopologyNowMs(input.entries, input.nowMs),
    ...(input.waveEndedAt === undefined ? {} : { waveEndedAt: input.waveEndedAt }),
    ...(cleanWaveTitle === undefined ? {} : { waveTitle: cleanWaveTitle }),
    ...(input.orchestratorSessionId === undefined
      ? {}
      : { orchestratorSessionId: input.orchestratorSessionId }),
    ...(input.orchestratorDeliveryReceipt === undefined
      ? {}
      : { orchestratorDeliveryReceipt: input.orchestratorDeliveryReceipt }),
    workers,
    ...(input.inSessionSubagents !== undefined && input.inSessionSubagents.length > 0
      ? { inSessionSubagents: input.inSessionSubagents }
      : {}),
    reconcileNode: reconcileSubagentNode,
    buildRemediationPrompt: buildTargetedRemediationPrompt,
  });
}

function workerIsRunning(entry: WorkerEntry): boolean {
  return entry.worker.isRunning || isRunningState(entry.worker.liveState);
}

function compareEntries(left: WorkerEntry, right: WorkerEntry): number {
  const leftIsChild = nonEmpty(left.worker.parentSessionId) !== undefined;
  const rightIsChild = nonEmpty(right.worker.parentSessionId) !== undefined;
  if (leftIsChild !== rightIsChild) {
    return leftIsChild ? 1 : -1;
  }
  const leftRunning = workerIsRunning(left);
  const rightRunning = workerIsRunning(right);
  if (leftRunning !== rightRunning) {
    return leftRunning ? -1 : 1;
  }
  if (left.worker.startedAt !== right.worker.startedAt) {
    return left.worker.startedAt - right.worker.startedAt;
  }
  return left.worker.sessionId.localeCompare(right.worker.sessionId);
}

function workerLabel(worker: WaveWorkerSummary): string {
  const label =
    nonEmpty(worker.stageTitle) ??
    nonEmpty(worker.roleTitle) ??
    LIVE_STATE_TEXT[worker.liveState];
  return collapse(label).replace(/[。.]+$/u, '');
}

function formatConflictHostName(agentType: string): string {
  const normalized = agentType.trim().toLowerCase();
  if (ORCHESTRATOR_AGENT_HINTS.includes(normalized)) {
    return 'Antigravity';
  }
  switch (normalized) {
    case 'claude-code':
    case 'claude':
      return 'Claude Code';
    case 'codex':
      return 'Codex';
    case 'pi':
      return 'Pi';
    case 'workbuddy':
    case 'codebuddy':
      return 'WorkBuddy';
    case 'copilot':
    case 'github-copilot':
    case 'gh-copilot':
      return 'Copilot';
    case 'dsh':
    case 'deepseek-harness':
      return 'DSH';
    default:
      return nonEmpty(agentType) ?? 'Agent';
  }
}

function conflictParticipantLabel(worker: WaveWorkerSummary): string {
  if (worker.role === 'orchestrator') {
    return isOrchestratorAgent(worker.agentType) ? ORCHESTRATOR_ROLE_TITLE : workerLabel(worker);
  }
  const rawLabel = workerLabel(worker);
  if (worker.parentSessionId !== undefined) {
    const hostName = formatConflictHostName(worker.agentType);
    const isGeneric =
      rawLabel.length === 0 ||
      rawLabel === '子任务' ||
      LIVE_STATE_VALUES.has(rawLabel) ||
      GENERIC_SUBAGENT_TYPES.has(rawLabel.toLowerCase());
    if (isGeneric) {
      return `${hostName} 子任务`;
    }
    if (rawLabel.toLowerCase().includes(hostName.toLowerCase())) {
      return clip(rawLabel, 36);
    }
    const prefix = `${hostName} 子任务 · `;
    return `${prefix}${clip(rawLabel, Math.max(8, 38 - prefix.length))}`;
  }
  return rawLabel;
}

function uniqueLabels(workers: readonly WaveWorkerSummary[]): string[] {
  const labels: string[] = [];
  for (const worker of workers) {
    const label = workerLabel(worker);
    if (label.length > 0 && !labels.includes(label)) {
      labels.push(label);
    }
  }
  return labels;
}

function buildRunningWaveTitle(totalWorkerCount: number, completedCount: number): string {
  const base = `并行推进 ${totalWorkerCount} 个子任务`;
  return completedCount > 0 ? `${base}（${completedCount} 已完成）` : base;
}

function buildRunningWaveSummary(workers: readonly WaveWorkerSummary[]): string {
  return joinWithin(waveStatusParts(workers), MAX_WAVE_SUMMARY_CHARS);
}

/** 「进行中：…；已完成：…；已取消：…」三段式状态，运行中卡片共用。 */
function waveStatusParts(workers: readonly WaveWorkerSummary[]): string[] {
  const running: string[] = [];
  const stalled: string[] = [];
  const done: string[] = [];
  const cancelled: string[] = [];
  for (const worker of workers) {
    const label = workerLabel(worker);
    if (label.length === 0) {
      continue;
    }
    const bucket =
      worker.isRunning || isRunningState(worker.liveState)
        ? running
        : worker.liveState === 'stalled'
          ? stalled
          : worker.liveState === 'aborted'
            ? cancelled
            : done;
    if (!bucket.includes(label)) {
      bucket.push(label);
    }
  }
  const parts: string[] = [];
  if (running.length > 0) {
    parts.push(`进行中：${running.join('、')}`);
  }
  if (stalled.length > 0) {
    parts.push(`疑似卡住：${stalled.join('、')}`);
  }
  if (done.length > 0) {
    parts.push(`已完成：${done.join('、')}`);
  }
  if (cancelled.length > 0) {
    parts.push(`已取消：${cancelled.join('、')}`);
  }
  return parts;
}

/**
 * 按「整句/整条标签」累加：装不下就停，宁短勿断——绝不把「实现 U…」这种半词标题交给 UI。
 */
function joinWithin(parts: readonly string[], max: number, separator = '；'): string {
  if (parts.length === 0) {
    return '';
  }
  let joined = '';
  for (const part of parts) {
    const next = joined.length === 0 ? part : `${joined}${separator}${part}`;
    if (next.length > max) {
      if (joined.length === 0) {
        return clip(part, max);
      }
      return joined.length < max ? `${joined}…` : joined;
    }
    joined = next;
  }
  return joined;
}

/**
 * 单个 worker 是否有可用的 AI 叙事（已过内核校验的 `stageTitle` / `whatChanged`）。
 * false 说明卡片上的字全来自确定性事实，前端按钮应显示「AI 解读」而非「重新解读」。
 */
function workerHasNarrative(worker: WaveWorkerSummary): boolean {
  return nonEmpty(worker.stageTitle) !== undefined || nonEmpty(worker.whatChanged) !== undefined;
}

function anyWorkerHasNarrative(workers: readonly WaveWorkerSummary[]): boolean {
  return workers.some((worker) => workerHasNarrative(worker));
}

/** 只取文件名，卡片里不塞整条绝对路径。 */
function fileNameOf(filePath: string): string {
  const normalized = filePath.trim().replace(/\\/gu, '/');
  const index = normalized.lastIndexOf('/');
  const tail = index >= 0 ? normalized.slice(index + 1) : normalized;
  return tail.length > 0 ? tail : normalized;
}

function uniqueFileNames(files: readonly string[]): string[] {
  const names: string[] = [];
  for (const file of files) {
    const name = fileNameOf(file);
    if (name.length > 0 && !names.includes(name)) {
      names.push(name);
    }
  }
  return names;
}

const MAX_FACT_FILE_NAMES = 2;

/** `改动 a.sh、b.swift 等 4 文件` / `改动 a.sh`（≤2 个时不啰啦总数）。 */
function describeFiles(lead: string, files: readonly string[]): string {
  const unique = [...new Set(files.map((file) => file.trim()).filter((file) => file.length > 0))];
  const names = uniqueFileNames(unique);
  if (names.length === 0) {
    return '';
  }
  if (unique.length <= MAX_FACT_FILE_NAMES) {
    return `${lead} ${names.join('、')}`;
  }
  return `${lead} ${names.slice(0, MAX_FACT_FILE_NAMES).join('、')} 等 ${unique.length} 文件`;
}

/**
 * 0 Token 确定性事实摘要：这轮到底交付了什么。
 *
 * 优先用 Layer 1 `assistant_note` 抽出的真实交付结论；没有（如进行中）就拼改动文件 / 动作数。
 * **任何情况下都不回落到 userPrompt**（否则用户同一句话在卡片上复读四遍）。
 */
function buildFactualTurnSummary(
  turn: TurnProjection | undefined,
  worker: WaveWorkerSummary,
): string {
  if (worker.isRunning) {
    const changed = describeFiles('已改动', worker.touchedFiles);
    if (changed.length > 0) {
      return clip(`进行中 · ${changed}`, MAX_WAVE_SUMMARY_CHARS);
    }
    const inspected = describeFiles('已查阅', worker.inspectedFiles);
    if (inspected.length > 0) {
      return clip(`进行中 · ${inspected}`, MAX_WAVE_SUMMARY_CHARS);
    }
    return '正在分析与执行';
  }

  const assistantSummary = nonEmpty(turn?.assistantSummary);
  if (assistantSummary !== undefined) {
    return clip(assistantSummary, MAX_WAVE_SUMMARY_CHARS);
  }

  const parts: string[] = [];
  const changed = describeFiles('改动', worker.touchedFiles);
  if (changed.length > 0) {
    parts.push(changed);
  } else {
    const inspectedCount = new Set(
      worker.inspectedFiles.map((file) => file.trim()).filter((file) => file.length > 0),
    ).size;
    if (inspectedCount > 0) {
      parts.push(`阅读 ${inspectedCount} 个文件`);
    }
  }
  if (worker.verifyPassCount > 0) {
    parts.push(`验证通过 ${worker.verifyPassCount} 次`);
  }
  if (parts.length === 0 && worker.actionCount === 0) {
    return '';
  }
  if (worker.verifyPassCount === 0 && worker.actionCount > 0) {
    parts.push(`共 ${worker.actionCount} 次动作`);
  }
  return clip(parts.join(' · '), MAX_WAVE_SUMMARY_CHARS);
}

function buildFinishedWaveTitle(workers: readonly WaveWorkerSummary[]): string {
  const labels = uniqueLabels(workers);
  if (labels.length === 0) {
    return '并行子任务已结束';
  }
  const total = labels.length;
  let title = '';
  let used = 0;
  for (const label of labels) {
    if (used >= MAX_WORKER_TITLES_IN_WAVE_TITLE) {
      break;
    }
    const next = title.length === 0 ? label : `${title}、${label}`;
    if (next.length > MAX_WAVE_TITLE_CHARS) {
      if (title.length === 0) {
        title = clip(label, MAX_WAVE_TITLE_CHARS);
        used += 1;
      }
      break;
    }
    title = next;
    used += 1;
  }
  // 还有没展示的 worker：用副标题尾缀交代总共几项，别让用户以为只有这些。
  return used < total ? `${title} 等 ${total} 项` : title;
}

/**
 * 全部结束后的交付摘要：不点开文件夹也能一眼看全每个 worker 交付了什么。
 * 优先用 L2 的 whatChanged（真改了什么），退化到 stageTitle → promptSnippet → roleTitle。
 * promptSnippet 保留完整任务句，比被 22 字截断的 roleTitle 信息量更足。
 */
function buildFinishedWaveSummary(workers: readonly WaveWorkerSummary[]): string {
  return joinWithin(deliveryParts(workers), MAX_WAVE_SUMMARY_CHARS);
}

/** 每个 worker 的交付物短语（whatChanged 优先，退化到 stageTitle → promptSnippet → roleTitle）。 */
function deliveryParts(workers: readonly WaveWorkerSummary[]): string[] {
  const parts: string[] = [];
  for (const worker of workers) {
    const text =
      nonEmpty(worker.whatChanged) ??
      nonEmpty(worker.stageTitle) ??
      nonEmpty(worker.promptSnippet) ??
      nonEmpty(worker.roleTitle);
    if (text === undefined) {
      continue;
    }
    const cleaned = collapse(text).replace(/[。.]+$/u, '').replace(/…+$/u, '').trim();
    if (cleaned.length > 0 && !parts.includes(cleaned)) {
      parts.push(cleaned);
    }
  }
  return parts;
}

function steeringPriority(guidance: SteeringGuidance | undefined): number {
  if (guidance === undefined) {
    return -1;
  }
  return (guidance.decision === 'intervene' ? 4 : 1) + Math.min(3, guidance.alertCodes.length);
}

/** 波次级 steering：优先「正在跑且要求介入」的 worker，其次最严重的那条。 */
function pickSteering(entries: readonly WorkerEntry[]): SteeringGuidance | undefined {
  let best: WorkerEntry | undefined;
  for (const entry of entries) {
    const guidance = entry.worker.steeringGuidance;
    if (guidance === undefined) {
      continue;
    }
    if (best === undefined) {
      best = entry;
      continue;
    }
    const current = steeringPriority(entry.worker.steeringGuidance);
    const incumbent = steeringPriority(best.worker.steeringGuidance);
    const running = workerIsRunning(entry);
    const bestRunning = workerIsRunning(best);
    if (running !== bestRunning) {
      if (running) {
        best = entry;
      }
      continue;
    }
    if (current !== incumbent) {
      if (current > incumbent) {
        best = entry;
      }
      continue;
    }
    if (entry.worker.startedAt > best.worker.startedAt) {
      best = entry;
    }
  }
  return best?.worker.steeringGuidance;
}

interface WaveTotals {
  readonly actionCount: number;
  readonly mutationCount: number;
  readonly verifyPassCount: number;
  readonly verifyFailCount: number;
  readonly touchedFiles: readonly string[];
  readonly inspectedFiles: readonly string[];
  readonly agentTypes: readonly string[];
}

function sumWorkers(entries: readonly WorkerEntry[]): WaveTotals {
  let actionCount = 0;
  let mutationCount = 0;
  let verifyPassCount = 0;
  let verifyFailCount = 0;
  const touchedFiles: string[] = [];
  const inspectedFiles: string[] = [];
  const agentTypes: string[] = [];
  for (const entry of entries) {
    const worker = entry.worker;
    actionCount += worker.actionCount;
    mutationCount += worker.mutationCount;
    verifyPassCount += worker.verifyPassCount;
    verifyFailCount += worker.verifyFailCount;
    addUnique(touchedFiles, worker.touchedFiles);
    addUnique(inspectedFiles, worker.inspectedFiles);
    addUnique(agentTypes, [worker.agentType]);
  }
  return { actionCount, mutationCount, verifyPassCount, verifyFailCount, touchedFiles, inspectedFiles, agentTypes };
}

function dominantPhaseOf(turn: TurnProjection | undefined): EpisodePhase {
  return turn?.dominantPhase ?? 'exploring';
}

function workerCounts(entries: readonly WorkerEntry[]): {
  readonly isRunning: boolean;
  readonly running: number;
  readonly total: number;
} {
  let running = 0;
  for (const entry of entries) {
    if (workerIsRunning(entry)) {
      running += 1;
    }
  }
  return { isRunning: running > 0, running, total: entries.length };
}

// ---------------------------------------------------------------------------
// 0 Token 关键节点 / 代码改动 / 子任务 / 主动告警横幅
// ---------------------------------------------------------------------------

const MAX_WAVE_TIMELINE_STEPS = 6;
const MAX_WAVE_SYMBOLS = 6;
const MAX_BANNER_DETAIL_CHARS = 60;
const STALLED_BANNER = '当前步骤长时间无响应，可能已卡住';
const WAITING_USER_BANNER = '等待你确认操作';
/**
 * 「思考中」标签：这两个都是「没有在调具体工具」的占位标签，
 * 只能当当前步骤文案，绝不能互相覆盖，也不能冒充真实工具节点。
 */
const THINKING_STEP_LABELS: ReadonlySet<string> = new Set([
  '思考与规划中',
  'LLM 深度思考中',
]);
/** 「向用户提问」类工具：在途时真实语义是等用户回答。 */
const USER_QUESTION_TOOL_NAMES: ReadonlySet<string> = new Set(['ask_question', 'ask_user']);
const WAITING_ANSWER_STEP_LABEL = '等待你回答问题';

/** 能上「主动冒泡横幅」的红色告警码：v0.8 只留 `error_loop` 一条真异常。 */
const RED_ALERT_CODES: ReadonlySet<RuleAlertCode> = new Set<RuleAlertCode>(['error_loop']);

/** 同一条红色告警里，谁的横幅更该先冒（只剩错误循环了）。 */
const RED_ALERT_BANNER_PRIORITY: Readonly<Record<string, number>> = {
  error_loop: 3,
};

function firstNonEmpty(values: readonly (string | undefined)[]): string | undefined {
  for (const value of values) {
    const trimmed = nonEmpty(value);
    if (trimmed !== undefined) {
      return trimmed;
    }
  }
  return undefined;
}

/** 该轮未解决的红色告警（看 episode 归属，绝不把别的轮次/已解决的告警算进来）。 */
function redAlertsFor(
  projection: SessionProjection,
  turn: TurnProjection | undefined,
): RuleAlert[] {
  const alerts = projection.alerts ?? [];
  if (alerts.length === 0) {
    return [];
  }
  const episodeIds = new Set(turn?.episodeIds ?? []);
  const scoped: RuleAlert[] = [];
  for (const alert of alerts) {
    if (alert.resolved === true) {
      continue;
    }
    if (alert.severity !== 'alert') {
      continue;
    }
    if (!RED_ALERT_CODES.has(alert.code)) {
      continue;
    }
    if (episodeIds.size > 0 && !episodeIds.has(alert.episodeId)) {
      continue;
    }
    scoped.push(alert);
  }
  return scoped;
}

function mergeRedAlerts(entries: readonly WorkerEntry[]): RuleAlert[] {
  const seen = new Set<string>();
  const merged: RuleAlert[] = [];
  for (const entry of entries) {
    for (const alert of redAlertsFor(entry.session.projection, entry.turn)) {
      if (seen.has(alert.id)) {
        continue;
      }
      seen.add(alert.id);
      merged.push(alert);
    }
  }
  return merged;
}

/** 时间线里最后一条失败节点的具体报错首行（没有则 undefined）。 */
function lastFailureDetail(timeline: readonly TurnTimelineStep[]): string | undefined {
  for (let index = timeline.length - 1; index >= 0; index -= 1) {
    const step = timeline[index];
    if (step === undefined || step.status !== 'fail') {
      continue;
    }
    const detail = nonEmpty(step.detail);
    if (detail !== undefined) {
      return detail;
    }
  }
  return undefined;
}

/** 一句极简中文告警：带最近一条真实报错首行。 */
function bannerForAlert(
  alert: RuleAlert,
  timeline: readonly TurnTimelineStep[],
): string {
  const count = Math.max(2, Math.round(alert.metricValue));
  if (alert.code === 'error_loop') {
    const detail = lastFailureDetail(timeline);
    const suffix = detail === undefined ? '' : `：${clip(detail, MAX_BANNER_DETAIL_CHARS)}`;
    return `连续报错 ${count} 次${suffix}`;
  }
  return `连续 ${count} 次改动未验证`;
}

const LIVE_INTERVENE_ACTION =
  '建议切回终端把下方纠偏指令发给 Agent，先停手验证或换个思路。';
const LIVE_OBSERVE_ACTION = '切回终端或对话窗口确认即可，确认后本轮会自动继续。';

/**
 * 「当前运行中的这一轮」专属纠偏卡片：
 *  - 当前轮命中未解决 `error_loop` → 同一报错连续重试 N 次（带具体报错首行）；
 *  - `stalled` → 当前步骤长时间无响应（带卡住步骤名）；
 *  - `waiting_user` → 等待你确认操作。
 *
 * 绝不透传整场会话级的 `projection.steeringGuidance`（那会把昨天第 13 轮的重复读
 * 告警挂到今天第 33 轮头上）。已结束的轮次一律不给纠偏卡片。
 */
function buildLiveSteering(input: {
  readonly liveState: LifecycleState;
  readonly isRunning: boolean;
  readonly projection: SessionProjection;
  readonly turn: TurnProjection | undefined;
  readonly timeline: readonly TurnTimelineStep[];
}): SteeringGuidance | undefined {
  if (!input.isRunning && input.liveState !== 'stalled') {
    return undefined;
  }
  if (
    !input.isRunning &&
    input.liveState === 'stalled' &&
    input.turn !== undefined &&
    !input.turn.isRunning &&
    input.projection.agentType !== 'antigravity'
  ) {
    return undefined;
  }
  const turn = input.turn;
  const episodeSet = new Set(turn?.episodeIds ?? []);
  let loop: RuleAlert | undefined;
  for (const alert of input.projection.alerts ?? []) {
    if (alert.resolved === true || alert.code !== 'error_loop') {
      continue;
    }
    if (episodeSet.size > 0 && !episodeSet.has(alert.episodeId)) {
      continue;
    }
    if (loop === undefined || alert.detectedAt >= loop.detectedAt) {
      loop = alert;
    }
  }
  const relatedTurn = turn === undefined ? {} : { relatedTurnId: turn.id };

  if (loop !== undefined) {
    const count = Math.max(2, Math.round(loop.metricValue));
    const failure = lastFailureDetail(input.timeline);
    const where = turn === undefined ? '当前这一轮' : `第 ${turn.turnIndex + 1} 轮`;
    return {
      decision: 'intervene',
      headline: `同一报错连续重试 ${count} 次`,
      detail: `${where}里同一个报错已经连续出现 ${count} 次${failure === undefined ? '' : `：${clip(failure, MAX_BANNER_DETAIL_CHARS)}`}，Agent 还在用同样的方式重试，基本可以确定是在原地打转。`,
      recommendedAction: LIVE_INTERVENE_ACTION,
      steeringPrompt:
        '先不要再按原思路重试了。把最近的完整报错原文贴出来，列出至少两个可能原因，再按优先级逐个验证；每次只改一处，改完立刻跑验证。',
      relatedEpisodeId: loop.episodeId,
      ...relatedTurn,
      alertCodes: ['error_loop'],
    };
  }

  if (input.liveState === 'stalled') {
    const step = nonEmpty(turn?.currentStepLabel);
    return {
      decision: 'intervene',
      headline: '当前步骤长时间无响应',
      detail:
        step === undefined
          ? '当前任务已经很久没有回响应，可能卡在交互提示或长命令上。'
          : `${step}已经很久没有回响应，可能卡在交互提示或长命令上。`,
      recommendedAction: LIVE_INTERVENE_ACTION,
      steeringPrompt:
        '请汇报当前进度：卡在哪一步、已经等了多久；如果卡在长命令上就中止它，换一条更短、能输出中间结果的命令重试。',
      ...relatedTurn,
      alertCodes: [],
    };
  }

  if (input.liveState === 'waiting_user') {
    return {
      decision: 'observe',
      headline: '等待你确认操作',
      detail:
        'Agent 正在等你切回终端或对话窗口确认（弹窗 / 权限请求 / 是否继续），不处理就会一直停在这里。',
      recommendedAction: LIVE_OBSERVE_ACTION,
      steeringPrompt: '请在终端/对话里确认该操作；如果不需要，可以要求它换个方案。',
      ...relatedTurn,
      alertCodes: [],
    };
  }

  return undefined;
}

/**
 * 主动告警横幅（供灵动岛收起态主动冒泡提醒，纯确定性）：
 * 等用户确认 > 卡住 > 未解决 `error_loop`（错误循环）。已结束的波次不调用本函数。
 */
function buildActiveAlertBanner(
  liveStates: readonly LifecycleState[],
  alerts: readonly RuleAlert[],
  timeline: readonly TurnTimelineStep[],
): string | undefined {
  if (liveStates.includes('stalled')) {
    return STALLED_BANNER;
  }
  if (liveStates.includes('waiting_user')) {
    return WAITING_USER_BANNER;
  }
  const ordered = [...alerts].sort((left, right) => {
    const leftPriority = RED_ALERT_BANNER_PRIORITY[left.code] ?? 0;
    const rightPriority = RED_ALERT_BANNER_PRIORITY[right.code] ?? 0;
    if (rightPriority !== leftPriority) {
      return rightPriority - leftPriority;
    }
    if (right.detectedAt !== left.detectedAt) {
      return right.detectedAt - left.detectedAt;
    }
    return left.id.localeCompare(right.id);
  });
  const top = ordered[0];
  return top === undefined ? undefined : bannerForAlert(top, timeline);
}

/** 真正「活着」的 worker 状态（已结束的历史波次不再冒充等待 / 卡住）。 */
function liveStatesOf(entries: readonly WorkerEntry[]): LifecycleState[] {
  const states: LifecycleState[] = [];
  for (const entry of entries) {
    const state = entry.worker.liveState;
    if (workerIsRunning(entry) || (state === 'stalled' && isEntrySessionActive(entry))) {
      states.push(state);
    }
  }
  return states;
}

/** 合并相邻同语义节点（例如连续跑 3 次 `swift test` 折叠成 1 条 `×3`），避免把真正的代码改动挤出默认视图。 */
function collapseDuplicateTimelineSteps(
  steps: readonly TurnTimelineStep[],
): TurnTimelineStep[] {
  const collapsed: TurnTimelineStep[] = [];
  for (const step of steps) {
    const prev = collapsed[collapsed.length - 1];
    const sameStep =
      prev !== undefined &&
      prev.kind === step.kind &&
      prev.status === step.status &&
      prev.status !== 'running' &&
      prev.label === step.label;
    if (sameStep) {
      const mergedCount = (prev.count ?? 1) + (step.count ?? 1);
      collapsed[collapsed.length - 1] = {
        ...prev,
        ts: Math.max(prev.ts, step.ts),
        ...(step.detail !== undefined && step.detail.length > 0 ? { detail: step.detail } : {}),
        count: mergedCount,
      };
      continue;
    }
    collapsed.push(step);
  }
  return collapsed;
}

/** 多 worker / 主从波次：合并各方高信号节点，折叠连续重复验证，按 ts 排序只留最新 6 条。 */
function mergeTimelines(entries: readonly WorkerEntry[]): TurnTimelineStep[] {
  const steps: TurnTimelineStep[] = [];
  for (const entry of entries) {
    for (const step of entry.turn?.timeline ?? []) {
      steps.push({ ...step, id: `${entry.worker.sessionId}:${step.id}` });
    }
  }
  steps.sort((left, right) => {
    if (left.ts !== right.ts) {
      return left.ts - right.ts;
    }
    return left.id.localeCompare(right.id);
  });
  return collapseDuplicateTimelineSteps(steps).slice(-MAX_WAVE_TIMELINE_STEPS);
}

/** 多 worker 代码改动：按文件合并增删行数 / 符号 / 编辑次数（过滤噪音路径）。 */
function mergeCodeChanges(entries: readonly WorkerEntry[]): FileChangeSummary[] {
  const byPath = new Map<
    string,
    {
      added: number;
      removed: number;
      symbols: string[];
      editCount: number;
      fromGit: boolean;
      fileCategory?: FileChangeSummary['fileCategory'];
    }
  >();
  for (const entry of entries) {
    for (const change of entry.turn?.codeChanges ?? []) {
      if (isNoiseFilePath(change.path)) {
        continue;
      }
      let target = byPath.get(change.path);
      if (target === undefined) {
        target = {
          added: 0,
          removed: 0,
          symbols: [],
          editCount: 0,
          fromGit: false,
          ...(change.fileCategory === undefined ? {} : { fileCategory: change.fileCategory }),
        };
        byPath.set(change.path, target);
      } else if (target.fileCategory === undefined && change.fileCategory !== undefined) {
        target.fileCategory = change.fileCategory;
      }
      target.added += Math.max(0, change.addedLines);
      target.removed += Math.max(0, change.removedLines);
      target.editCount += Math.max(0, change.editCount);
      if (change.fromGit === true) {
        target.fromGit = true;
      }
      for (const symbol of change.symbols) {
        const name = symbol.trim();
        if (name.length === 0 || target.symbols.includes(name)) {
          continue;
        }
        if (target.symbols.length >= MAX_WAVE_SYMBOLS) {
          break;
        }
        target.symbols.push(name);
      }
    }
  }
  return [...byPath.entries()]
    .map(([path, entry]) => ({
      path,
      addedLines: entry.added,
      removedLines: entry.removed,
      symbols: entry.symbols,
      editCount: entry.editCount,
      fileCategory: entry.fileCategory ?? classifyFilePath(path).fileCategory,
      ...(entry.fromGit ? { fromGit: true } : {}),
    }))
    .sort((left, right) => {
      if (right.editCount !== left.editCount) {
        return right.editCount - left.editCount;
      }
      const rightTotal = right.addedLines + right.removedLines;
      const leftTotal = left.addedLines + left.removedLines;
      if (rightTotal !== leftTotal) {
        return rightTotal - leftTotal;
      }
      return left.path.localeCompare(right.path);
    });
}

const GENERIC_SUBAGENT_ACTIVITY_NAMES = new Set(['并行子任务', '子任务']);

function subagentIdsOverlap(activityId: string, childSessionId: string): boolean {
  const left = activityId.trim().toLowerCase();
  const right = childSessionId.trim().toLowerCase();
  if (left.length === 0 || right.length === 0) {
    return false;
  }
  if (left === right) {
    return true;
  }
  return Math.min(left.length, right.length) >= 8 && (left.startsWith(right) || right.startsWith(left));
}

function deduplicateSubagentsAgainstChildWorkers(
  activities: readonly SubagentActivity[],
  children: readonly WorkerEntry[],
): SubagentActivity[] {
  if (activities.length === 0 || children.length === 0) {
    return [...activities];
  }
  const consumedChildIndices = new Set<number>();
  const droppedActivityIndices = new Set<number>();

  // 第一轮：优先按 ID（相等或 >=8 字符前缀）1 对 1 抵消，避免同名子任务错位消费。
  for (let aIdx = 0; aIdx < activities.length; aIdx += 1) {
    const activity = activities[aIdx];
    if (activity === undefined) continue;
    for (let cIdx = 0; cIdx < children.length; cIdx += 1) {
      if (consumedChildIndices.has(cIdx)) continue;
      const child = children[cIdx];
      if (child === undefined) continue;
      if (subagentIdsOverlap(activity.id, child.worker.sessionId)) {
        consumedChildIndices.add(cIdx);
        droppedActivityIndices.add(aIdx);
        break;
      }
    }
  }

  // 第二轮：按非泛化名称或长任务摘要前缀 1 对 1 抵消（每个 childWorker 最多抵消 1 条）。
  for (let aIdx = 0; aIdx < activities.length; aIdx += 1) {
    if (droppedActivityIndices.has(aIdx)) continue;
    const activity = activities[aIdx];
    if (activity === undefined) continue;
    const activityName = activity.name.trim().toLowerCase();
    const hasSpecificName =
      activityName.length > 0 && !GENERIC_SUBAGENT_ACTIVITY_NAMES.has(activityName);
    const activityTask = activity.taskSnippet.trim().toLowerCase();

    for (let cIdx = 0; cIdx < children.length; cIdx += 1) {
      if (consumedChildIndices.has(cIdx)) continue;
      const child = children[cIdx];
      if (child === undefined) continue;
      const childRole = child.worker.roleTitle.trim().toLowerCase();
      const childSubagentType = (child.session.subagentType ?? '').trim().toLowerCase();
      const nameMatched =
        hasSpecificName && (activityName === childRole || (childSubagentType.length > 0 && activityName === childSubagentType));
      const childPrompt = child.worker.promptSnippet.trim().toLowerCase();
      const taskMatched =
        activityTask.length >= 8 &&
        childPrompt.length >= 8 &&
        (activityTask === childPrompt ||
          activityTask.startsWith(childPrompt) ||
          childPrompt.startsWith(activityTask));
      if (nameMatched || taskMatched) {
        consumedChildIndices.add(cIdx);
        droppedActivityIndices.add(aIdx);
        break;
      }
    }
  }

  return activities.filter((_, index) => !droppedActivityIndices.has(index));
}

function mergeSubagents(entries: readonly WorkerEntry[]): SubagentActivity[] {
  const seen = new Set<string>();
  const activities: SubagentActivity[] = [];
  for (const entry of entries) {
    for (const activity of entry.turn?.subagents ?? []) {
      const key = `${entry.worker.sessionId}:${activity.id}`;
      if (seen.has(key)) {
        continue;
      }
      seen.add(key);
      activities.push(activity);
    }
  }
  return activities.sort((left, right) => left.startedAt - right.startedAt);
}

function shortToolTarget(detail: string): string {
  const trimmed = collapse(detail);
  if (trimmed.includes('/')) {
    const normalized = trimmed.replace(/\\/gu, '/').replace(/\/+$/u, '');
    const slash = normalized.lastIndexOf('/');
    const base = slash >= 0 ? normalized.slice(slash + 1) : normalized;
    if (base.length > 0 && base.length <= 40) {
      return base;
    }
  }
  return clip(trimmed, 42);
}

function formatLiveToolStep(tool: WorkWaveActiveToolInput): string {
  const info = humanizeToolInfo(tool.toolName);
  const detail = nonEmpty(tool.detail);
  switch (info.kind) {
    case 'subagent':
      return detail === undefined
        ? info.actionPhrase
        : `等待子任务：${clip(collapse(detail), 36)}`;
    case 'verify':
      return detail === undefined
        ? '执行校验命令'
        : `执行校验：${clip(stripLeadingCdPrefix(detail), 42)}`;
    case 'command':
      return detail === undefined
        ? '执行终端命令'
        : `调用命令：${clip(stripLeadingCdPrefix(detail), 42)}`;
    case 'edit':
      return detail === undefined
        ? info.actionPhrase
        : `${info.actionPhrase}：${shortToolTarget(detail)}`;
    case 'read':
    case 'search':
      return detail === undefined
        ? info.actionPhrase
        : `${info.actionPhrase}：${shortToolTarget(detail)}`;
    case 'other':
      return detail === undefined
        ? `调用工具：${info.displayName}`
        : `调用工具：${info.displayName}（${shortToolTarget(detail)}）`;
  }
}

function isUserQuestionToolName(toolName: string): boolean {
  return USER_QUESTION_TOOL_NAMES.has(toolName.trim().toLowerCase());
}

/**
 * 精准区分「正在调用工具」与「LLM 深度思考」：
 *   1. `ask_question` / `ask_user` 在途 = 在等用户回答，绝不报成「调用工具中」；
 *   2. Beacon / 实时 activeTool（executing_tool）最权威，直接报出正在调哪个工具/命令/文件；
 *   3. 其次看 JSONL 中尚未配对 finished 的 running 节点（跳过伪思考节点）；
 *   4. 最后严格按 session.liveState 区分 executing_tool / compacting / waiting_user / thinking，
 *      绝不再把所有状态一锅粥标成「思考与规划中」。
 */
function resolveEntryCurrentStep(entry: WorkerEntry): {
  readonly currentStepStartedAt?: number;
  readonly currentStepLabel?: string;
} {
  if (!workerIsRunning(entry) && !(entry.worker.liveState === 'stalled' && isEntrySessionActive(entry))) {
    return {};
  }
  const { session, turn } = entry;
  const activeTool = session.activeTool;
  if (activeTool !== undefined && isUserQuestionToolName(activeTool.toolName)) {
    return {
      currentStepStartedAt: activeTool.startedAt,
      currentStepLabel: WAITING_ANSWER_STEP_LABEL,
    };
  }
  if (
    (session.liveState === 'executing_tool' || session.liveState === 'stalled') &&
    activeTool !== undefined
  ) {
    return {
      currentStepStartedAt: activeTool.startedAt,
      currentStepLabel: formatLiveToolStep(activeTool),
    };
  }
  const rawTurnLabel = nonEmpty(turn?.currentStepLabel);
  if (session.liveState === 'compacting' && activeTool === undefined) {
    return {
      currentStepStartedAt:
        rawTurnLabel === '压缩上下文中'
          ? (turn?.currentStepStartedAt ?? session.lastActivityAt)
          : session.lastActivityAt,
      currentStepLabel: '压缩上下文中',
    };
  }
  if (session.liveState === 'thinking' && activeTool === undefined) {
    const progressNote = nonEmpty(turn?.liveProgressNote);
    const thinkingTs =
      rawTurnLabel !== undefined && THINKING_STEP_LABELS.has(rawTurnLabel)
        ? (turn?.currentStepStartedAt ?? session.lastActivityAt)
        : session.lastActivityAt;
    return {
      currentStepStartedAt: thinkingTs,
      currentStepLabel:
        progressNote !== undefined ? clip(collapse(progressNote), 60) : 'LLM 深度思考中',
    };
  }
  const runningTimelineStep = (turn?.timeline ?? []).find(
    (step) => step.status === 'running' && !THINKING_STEP_LABELS.has(step.label),
  );
  if (runningTimelineStep !== undefined) {
    return {
      currentStepStartedAt: runningTimelineStep.ts,
      currentStepLabel: runningTimelineStep.label,
    };
  }
  const fallbackTs = turn?.currentStepStartedAt ?? session.lastActivityAt;
  // 思考类标签只是占位：下面按 liveState 重新定档，避免「思考」盖掉「压缩/等回答」。
  const turnLabel =
    rawTurnLabel !== undefined && !THINKING_STEP_LABELS.has(rawTurnLabel)
      ? rawTurnLabel
      : undefined;
  if (turnLabel !== undefined) {
    return { currentStepStartedAt: fallbackTs, currentStepLabel: turnLabel };
  }
  switch (session.liveState) {
    case 'executing_tool':
      return { currentStepStartedAt: fallbackTs, currentStepLabel: '调用工具中' };
    case 'compacting':
      return { currentStepStartedAt: fallbackTs, currentStepLabel: '压缩上下文中' };
    case 'waiting_user':
      return { currentStepStartedAt: fallbackTs, currentStepLabel: '等待你确认操作' };
    case 'thinking':
      return { currentStepStartedAt: fallbackTs, currentStepLabel: 'LLM 深度思考中' };
    default:
      return {};
  }
}

/** 多 worker 运行中的当前步骤：优先真正在调用工具的 worker，其次取最晚开始的那个。 */
function mergeCurrentStep(entries: readonly WorkerEntry[]): {
  readonly currentStepStartedAt?: number;
  readonly currentStepLabel?: string;
} {
  let best: { ts: number; label: string; isTool: boolean } | undefined;
  for (const entry of entries) {
    if (!workerIsRunning(entry) && !(entry.worker.liveState === 'stalled' && isEntrySessionActive(entry))) {
      continue;
    }
    const step = resolveEntryCurrentStep(entry);
    if (step.currentStepLabel === undefined || step.currentStepStartedAt === undefined) {
      continue;
    }
    // 真正在调工具 / 在等人回答的 worker 优先：比隔壁 worker 的「思考中」信息量高得多。
    const isTool =
      entry.session.liveState === 'executing_tool' || entry.session.liveState === 'waiting_user';
    if (
      best === undefined ||
      (isTool && !best.isTool) ||
      (isTool === best.isTool && step.currentStepStartedAt > best.ts)
    ) {
      best = { ts: step.currentStepStartedAt, label: step.currentStepLabel, isTool };
    }
  }
  return best === undefined
    ? {}
    : { currentStepStartedAt: best.ts, currentStepLabel: best.label };
}

function pickLiveProgressNote(entries: readonly WorkerEntry[]): string | undefined {
  const orchestrator = entries.find((entry) => entry.worker.role === 'orchestrator');
  const orchestratorNote = nonEmpty(orchestrator?.turn?.liveProgressNote);
  if (orchestratorNote !== undefined) {
    return orchestratorNote;
  }
  let best: { note: string; ts: number } | undefined;
  for (const entry of entries) {
    if (!workerIsRunning(entry)) {
      continue;
    }
    const note = nonEmpty(entry.turn?.liveProgressNote);
    if (note === undefined) {
      continue;
    }
    const ts = entry.turn?.currentStepStartedAt ?? entry.session.lastActivityAt;
    if (best === undefined || ts >= best.ts) {
      best = { note, ts };
    }
  }
  return best?.note;
}

function pickPlanSteps(
  primaryTurn: TurnProjection | undefined,
  entries?: readonly WorkerEntry[],
): readonly PlanStepItem[] | undefined {
  const primarySteps = primaryTurn?.planSteps;
  if (primarySteps !== undefined && primarySteps.length > 0) {
    return primarySteps;
  }
  if (entries !== undefined) {
    const orchestrator = entries.find((entry) => entry.worker.role === 'orchestrator');
    const orchSteps = orchestrator?.turn?.planSteps;
    if (orchSteps !== undefined && orchSteps.length > 0) {
      return orchSteps;
    }
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// Wave 构建
// ---------------------------------------------------------------------------

const VERDICT_SEVERITY: Readonly<Record<DeliveryVerdict, number>> = {
  read_only: 0,
  verified_pass: 1,
  unverified_mutation: 2,
  failing_exit: 3,
};

function workerMutatedStacks(
  entry: WorkerEntry,
  receipt: DeliveryReceipt,
): readonly TechStack[] {
  const stacks: TechStack[] = [];
  const files = entry.turn?.touchedFiles ?? entry.worker.touchedFiles;
  for (const file of files) {
    const cls = classifyFilePath(file);
    if (!cls.countsForDefaultDeliveryGate) {
      continue;
    }
    const stack = cls.techStack ?? cls.inferredConfigStack;
    if (stack !== undefined && !stacks.includes(stack)) {
      stacks.push(stack);
    }
  }
  for (const stack of receipt.uncoveredStacks ?? []) {
    if (!stacks.includes(stack)) {
      stacks.push(stack);
    }
  }
  return stacks;
}

function isWorkerCoveredByOrchestratorPass(
  workerItem: { readonly entry: WorkerEntry; readonly receipt: DeliveryReceipt },
  orchestratorPassTs: number | undefined,
  orchestratorStacks: readonly (TechStack | 'all')[] | undefined,
): boolean {
  if (
    workerItem.entry.worker.role === 'orchestrator' ||
    (workerItem.receipt.verdict !== 'unverified_mutation' &&
      workerItem.receipt.verdict !== 'failing_exit')
  ) {
    return false;
  }
  if (
    orchestratorPassTs === undefined ||
    orchestratorPassTs <= 0 ||
    orchestratorStacks === undefined ||
    orchestratorStacks.length === 0
  ) {
    return false;
  }
  const workerEndTs =
    workerItem.entry.turn?.endedAt ??
    workerItem.entry.worker.endedAt ??
    workerItem.entry.worker.startedAt;
  if (orchestratorPassTs < workerEndTs) {
    return false;
  }
  if (orchestratorStacks.includes('all')) {
    return true;
  }
  const mutatedStacks = workerMutatedStacks(workerItem.entry, workerItem.receipt);
  return mutatedStacks.every((stack) => orchestratorStacks.includes(stack));
}

function mergeDeliveryReceipts(entries: readonly WorkerEntry[]): DeliveryReceipt | undefined {
  const withReceipts = entries
    .map((entry) => ({ entry, receipt: entry.turn?.deliveryReceipt }))
    .filter(
      (item): item is { readonly entry: WorkerEntry; readonly receipt: DeliveryReceipt } =>
        item.receipt !== undefined,
    );
  if (withReceipts.length === 0) {
    return undefined;
  }

  const orchestratorItem = withReceipts.find(
    (item) => item.entry.worker.role === 'orchestrator',
  );
  const orchestratorHasCleanPass =
    orchestratorItem !== undefined &&
    (orchestratorItem.receipt.verdict === 'verified_pass' ||
      orchestratorItem.receipt.verdict === 'read_only') &&
    orchestratorItem.receipt.verifiedStacks !== undefined &&
    orchestratorItem.receipt.verifiedStacks.length > 0;
  const orchestratorPassTs = orchestratorHasCleanPass
    ? (orchestratorItem.receipt.lastVerifyPassTs ??
      (orchestratorItem.receipt.verdict === 'verified_pass'
        ? (orchestratorItem.entry.turn?.endedAt ?? orchestratorItem.entry.worker.endedAt)
        : undefined))
    : undefined;
  const orchestratorStacks = orchestratorHasCleanPass
    ? orchestratorItem.receipt.verifiedStacks
    : undefined;

  const coveredItems = new Set<(typeof withReceipts)[number]>();
  if (orchestratorPassTs !== undefined && orchestratorStacks !== undefined) {
    for (const item of withReceipts) {
      if (isWorkerCoveredByOrchestratorPass(item, orchestratorPassTs, orchestratorStacks)) {
        coveredItems.add(item);
      }
    }
  }

  const effectiveItems = withReceipts.filter((item) => !coveredItems.has(item));
  let offending = effectiveItems[0] ?? withReceipts[0]!;
  for (const item of effectiveItems) {
    const itemSeverity = VERDICT_SEVERITY[item.receipt.verdict];
    const offendingSeverity = VERDICT_SEVERITY[offending.receipt.verdict];
    if (itemSeverity > offendingSeverity) {
      offending = item;
      continue;
    }
    if (
      itemSeverity === offendingSeverity &&
      offending.receipt.followUpPrompt === undefined &&
      item.receipt.followUpPrompt !== undefined
    ) {
      offending = item;
    }
  }

  const nonCodePerEntry = withReceipts.map((item) => {
    const nonCodeFiles = (item.entry.turn?.touchedFiles ?? item.entry.worker.touchedFiles).filter(
      (file) => {
        const cls = classifyFilePath(file);
        return cls.isVisibleChange && !cls.countsForDefaultDeliveryGate;
      },
    );
    return {
      files: nonCodeFiles.map((file) => file.trim().replace(/\\/gu, '/')),
      reported: item.receipt.mutatedNonCodeFiles ?? 0,
    };
  });
  const canDeduplicateNonCodeByPath = nonCodePerEntry.every(
    (item) => item.files.length >= item.reported,
  );
  let totalNonCode: number;
  if (canDeduplicateNonCodeByPath) {
    const unique = new Set<string>();
    for (const item of nonCodePerEntry) {
      for (const file of item.files) {
        if (file.length > 0) {
          unique.add(file);
        }
      }
    }
    const maxReported = withReceipts.reduce(
      (max, item) => Math.max(max, item.receipt.mutatedNonCodeFiles ?? 0),
      0,
    );
    totalNonCode = Math.max(unique.size, maxReported);
  } else {
    totalNonCode = withReceipts.reduce(
      (sum, item) => sum + (item.receipt.mutatedNonCodeFiles ?? 0),
      0,
    );
  }

  let winningVerdict: DeliveryVerdict = offending.receipt.verdict;
  const upgradedByOrchestratorPass =
    winningVerdict === 'read_only' && coveredItems.size > 0 && orchestratorItem !== undefined;
  if (upgradedByOrchestratorPass) {
    winningVerdict = 'verified_pass';
  }
  if (winningVerdict === 'read_only') {
    if (totalNonCode > 0) {
      return {
        verdict: 'read_only',
        summary: `改 ${totalNonCode} 数据/文档 · 无需编译验证`,
        mutatedSourceFiles: 0,
        mutatedNonCodeFiles: totalNonCode,
        verificationScope: 'none',
      };
    }
    return { verdict: 'read_only', summary: '', mutatedSourceFiles: 0 };
  }

  const nonExemptPerEntry = withReceipts.map((item) => {
    const sourceFiles = (item.entry.turn?.touchedFiles ?? item.entry.worker.touchedFiles).filter(
      (file) => classifyFilePath(file).countsForDefaultDeliveryGate,
    );
    return {
      files: sourceFiles.map((file) => file.trim().replace(/\\/gu, '/')),
      reported: item.receipt.mutatedSourceFiles,
    };
  });
  const canDeduplicateByPath = nonExemptPerEntry.every(
    (item) => item.files.length >= item.reported,
  );
  let totalMutated: number;
  if (canDeduplicateByPath) {
    const unique = new Set<string>();
    for (const item of nonExemptPerEntry) {
      for (const file of item.files) {
        if (file.length > 0) {
          unique.add(file);
        }
      }
    }
    totalMutated = Math.max(unique.size, offending.receipt.mutatedSourceFiles);
  } else {
    totalMutated = withReceipts.reduce((sum, item) => sum + item.receipt.mutatedSourceFiles, 0);
  }

  let summary = upgradedByOrchestratorPass
    ? `改 ${totalMutated} 文件 · ${orchestratorItem.receipt.lastVerifyPassSummary ?? '主控回归验证通过'}`
    : offending.receipt.summary;
  if (totalMutated !== offending.receipt.mutatedSourceFiles && /^改 \d+ 文件/u.test(summary)) {
    summary = summary.replace(/^改 \d+ 文件/u, `改 ${totalMutated} 文件`);
  }

  const needsFollowUp =
    winningVerdict === 'failing_exit' || winningVerdict === 'unverified_mutation';
  const gitReconciled = withReceipts.some((item) => item.receipt.gitReconciled === true);

  const uncoveredStacks: TechStack[] = [];
  if (winningVerdict === 'unverified_mutation') {
    for (const item of effectiveItems) {
      if (item.receipt.verdict !== 'unverified_mutation') {
        continue;
      }
      for (const stack of item.receipt.uncoveredStacks ?? []) {
        if (!uncoveredStacks.includes(stack)) {
          uncoveredStacks.push(stack);
        }
      }
    }
  }

  let verifiedStacks: (TechStack | 'all')[] | undefined;
  if (winningVerdict === 'verified_pass') {
    const passWithStacks = withReceipts.filter(
      (item) =>
        (item.receipt.verdict === 'verified_pass' ||
          (upgradedByOrchestratorPass && item === orchestratorItem)) &&
        item.receipt.verifiedStacks !== undefined &&
        item.receipt.verifiedStacks.length > 0,
    );
    if (passWithStacks.length > 0) {
      if (passWithStacks.length === 1) {
        verifiedStacks = [...passWithStacks[0]!.receipt.verifiedStacks!];
      } else if (passWithStacks.every((item) => item.receipt.verifiedStacks!.includes('all'))) {
        verifiedStacks = ['all'];
      } else {
        const union: (TechStack | 'all')[] = [];
        for (const item of passWithStacks) {
          for (const stack of item.receipt.verifiedStacks!) {
            if (stack !== 'all' && !union.includes(stack)) {
              union.push(stack);
            }
          }
        }
        if (union.length > 0) {
          verifiedStacks = union;
        }
      }
    }
  } else if (winningVerdict === 'unverified_mutation' && offending.receipt.sandboxBlocked !== true) {
    const union: TechStack[] = [];
    for (const item of withReceipts) {
      if (item.receipt.sandboxBlocked === true || item.receipt.verifiedStacks === undefined) {
        continue;
      }
      if (item.receipt.verdict !== 'verified_pass' && item.receipt.verdict !== 'unverified_mutation') {
        continue;
      }
      for (const stack of item.receipt.verifiedStacks) {
        if (stack !== 'all' && !uncoveredStacks.includes(stack) && !union.includes(stack)) {
          union.push(stack);
        }
      }
    }
    if (union.length > 0) {
      verifiedStacks = union;
    }
  }

  const passedVerifyCommands: string[] = [];
  for (const item of withReceipts) {
    const isPassingEntry =
      item.receipt.verdict === 'verified_pass' ||
      (orchestratorHasCleanPass && item === orchestratorItem);
    if (!isPassingEntry) {
      continue;
    }
    for (const cmd of item.receipt.passedVerifyCommands ?? []) {
      const trimmed = cmd.trim();
      if (trimmed.length > 0 && !passedVerifyCommands.includes(trimmed)) {
        passedVerifyCommands.push(trimmed);
      }
    }
  }

  const preserveSandboxBlocked =
    winningVerdict === 'unverified_mutation' && offending.receipt.sandboxBlocked === true;

  const hasCodeScopeReceipt = withReceipts.some(
    (item) => item.receipt.verificationScope === 'code',
  );
  const hasRealCodeTouched = withReceipts.some((item) =>
    (item.entry.turn?.touchedFiles ?? item.entry.worker.touchedFiles).some(
      (file) => classifyFilePath(file).role === 'source_code',
    ),
  );
  const hasConfigScopeReceipt = withReceipts.some(
    (item) => item.receipt.verificationScope === 'config',
  );
  const hasGateTouched = withReceipts.some((item) =>
    (item.entry.turn?.touchedFiles ?? item.entry.worker.touchedFiles).some(
      (file) => classifyFilePath(file).countsForDefaultDeliveryGate,
    ),
  );
  const verificationScope: DeliveryVerificationScope =
    hasCodeScopeReceipt || hasRealCodeTouched
      ? 'code'
      : hasConfigScopeReceipt || hasGateTouched
        ? 'config'
        : totalMutated > 0
          ? 'code'
          : 'none';

  return {
    verdict: winningVerdict,
    summary,
    mutatedSourceFiles: totalMutated,
    ...(totalNonCode > 0 ? { mutatedNonCodeFiles: totalNonCode } : {}),
    verificationScope,
    ...(needsFollowUp && offending.receipt.followUpPrompt !== undefined
      ? { followUpPrompt: offending.receipt.followUpPrompt }
      : {}),
    ...(uncoveredStacks.length > 0 ? { uncoveredStacks } : {}),
    ...(verifiedStacks !== undefined && verifiedStacks.length > 0 ? { verifiedStacks } : {}),
    ...(passedVerifyCommands.length > 0 ? { passedVerifyCommands } : {}),
    ...(gitReconciled ? { gitReconciled: true } : {}),
    ...(preserveSandboxBlocked ? { sandboxBlocked: true } : {}),
    ...(preserveSandboxBlocked && offending.receipt.sandboxBlockedCommand !== undefined
      ? { sandboxBlockedCommand: offending.receipt.sandboxBlockedCommand }
      : {}),
  };
}

const STALL_DURATION_DISPLAY_THRESHOLD_MS = 30_000;

export function humanizeStallError(raw: string): string {
  const trimmed = collapse(raw);
  const lower = trimmed.toLowerCase();
  if (
    lower.includes('unexpected eof') ||
    lower.includes('stream reading error') ||
    lower.includes('stream')
  ) {
    return lower.includes('unexpected eof') ? '模型流断连 (unexpected EOF)' : '模型流断连';
  }
  if (lower.includes('timeout') || lower.includes('timed out') || lower.includes('etimedout')) {
    return '远端响应超时';
  }
  if (lower.includes('429') || lower.includes('rate limit') || lower.includes('too many requests')) {
    return '触发限流 (429)';
  }
  if (
    lower.includes('502') ||
    lower.includes('503') ||
    lower.includes('504') ||
    lower.includes('overloaded') ||
    lower.includes('busy')
  ) {
    return '远端服务繁忙';
  }
  if (
    lower.includes('econnreset') ||
    lower.includes('connection') ||
    lower.includes('network') ||
    lower.includes('fetch failed')
  ) {
    return '网络连接中断';
  }
  return clip(trimmed, 40);
}

export function formatStallDuration(elapsedMs: number): string {
  const safeMs = Math.max(0, Number.isFinite(elapsedMs) ? elapsedMs : 0);
  const totalSec = Math.max(1, Math.round(safeMs / 1000));
  if (totalSec < 60) {
    return `${totalSec}s`;
  }
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  return secs === 0 ? `${mins}m` : `${mins}m ${secs}s`;
}

function resolveConcreteStep(entry: WorkerEntry): string | undefined {
  const liveStepLabel = nonEmpty(resolveEntryCurrentStep(entry).currentStepLabel);
  const turnStepLabel = nonEmpty(entry.turn?.currentStepLabel);
  return (
    (liveStepLabel !== undefined && !THINKING_STEP_LABELS.has(liveStepLabel)
      ? liveStepLabel
      : undefined) ??
    (turnStepLabel !== undefined && !THINKING_STEP_LABELS.has(turnStepLabel)
      ? turnStepLabel
      : undefined)
  );
}

function stalledErrorMessage(entry: WorkerEntry): string | undefined {
  return (
    nonEmpty(entry.turn?.lastErrorMessage) ?? nonEmpty(entry.turn?.stopAttribution?.errorMessage)
  );
}

export function resolveStalledDetail(entry: WorkerEntry, nowMs?: number): string {
  const diagnosis = entry.session.stalledDiagnosis;
  if (diagnosis !== undefined) {
    return diagnosis.diagnosisHeadline;
  }
  const errMsg = stalledErrorMessage(entry);
  const elapsedMs =
    nowMs === undefined ? undefined : Math.max(0, nowMs - entry.session.lastActivityAt);
  const durationText =
    elapsedMs !== undefined && elapsedMs >= STALL_DURATION_DISPLAY_THRESHOLD_MS
      ? formatStallDuration(elapsedMs)
      : undefined;
  const durationSuffix = durationText === undefined ? '' : ` · 已停滞 ${durationText}`;
  if (errMsg !== undefined) {
    return `${humanizeStallError(errMsg)}${durationSuffix}`;
  }
  const concreteStep = resolveConcreteStep(entry);
  if (concreteStep !== undefined) {
    return `卡在「${concreteStep}」${durationSuffix}`;
  }
  return durationText === undefined
    ? '长时间无响应'
    : `已静默 ${durationText}（可能在生成长内容或连接中断）`;
}

function buildStalledGuardrail(
  entry: WorkerEntry,
  nowMs?: number,
  hasOtherRunningWorkers = false,
): GuardrailAlert | undefined {
  const isChildWorker = entry.worker.role === 'worker';
  const diagnosis = entry.session.stalledDiagnosis;
  const concreteStep = resolveConcreteStep(entry);
  const errMsg = stalledErrorMessage(entry);
  // 严格边界：没有具体命令诊断、报错或具体卡住步骤的非子任务空壳（会渲染成「当前步骤『当前步骤』」），
  // 绝不弹红框噪音（只有直属子任务卡死或拿到了具体步骤/命令/报错才报警）。
  if (
    !isChildWorker &&
    diagnosis === undefined &&
    concreteStep === undefined &&
    errMsg === undefined
  ) {
    return undefined;
  }
  const workerName = nonEmpty(entry.worker.roleTitle);
  const cleanWorkerName =
    workerName !== undefined ? sanitizeWorkerDisplayTitle(workerName, 24) : '';
  const detail = entry.worker.stalledDetail ?? resolveStalledDetail(entry, nowMs);
  if (
    isChildWorker &&
    diagnosis === undefined &&
    concreteStep === undefined &&
    errMsg === undefined
  ) {
    const reason =
      cleanWorkerName.length > 0 ? `子任务「${cleanWorkerName}」${detail}` : detail;
    return {
      code: 'stalled',
      severity: 'amber',
      proactiveBanner: false,
      reason,
      steeringPrompt:
        '刚才任务长时间未返回响应，请确认是否仍在推进或换个更轻量的分步方案继续。',
    };
  }
  let reason: string;
  let steeringPrompt: string;
  if (isChildWorker && cleanWorkerName.length > 0) {
    reason = `子任务「${cleanWorkerName}」${detail}`;
    steeringPrompt = `${reason}，请先说明当前进展，或中止后换用更轻量的命令重试。`;
  } else if (errMsg !== undefined) {
    reason = detail;
    steeringPrompt = `${reason}，请先说明当前进展，或中止后换用更轻量的命令重试。`;
  } else {
    const elapsedMs =
      nowMs === undefined ? undefined : Math.max(0, nowMs - entry.session.lastActivityAt);
    if (concreteStep === undefined) {
      reason =
        elapsedMs !== undefined && elapsedMs >= STALL_DURATION_DISPLAY_THRESHOLD_MS
          ? `当前任务已停滞 ${formatStallDuration(elapsedMs)}`
          : '当前任务长时间无响应';
      steeringPrompt =
        '当前任务已长时间无响应，请先说明当前进展，或中止后缩小范围、换用更轻量的命令重试。';
    } else {
      reason =
        elapsedMs !== undefined && elapsedMs >= STALL_DURATION_DISPLAY_THRESHOLD_MS
          ? `当前步骤「${concreteStep}」 · 已停滞 ${formatStallDuration(elapsedMs)}`
          : `当前步骤「${concreteStep}」长时间无响应`;
      steeringPrompt = `「${concreteStep}」已长时间无响应，请先说明当前进展，或中止后缩小范围、换用更轻量的命令重试。`;
    }
  }
  const downgradeSilentChild = isChildWorker && hasOtherRunningWorkers && errMsg === undefined;
  return {
    code: 'stalled',
    severity: downgradeSilentChild ? 'amber' : 'red',
    proactiveBanner: !downgradeSilentChild,
    reason,
    steeringPrompt,
  };
}

function buildStalledDiagnosisGuardrail(
  entry: WorkerEntry,
  diagnosis: StalledCommandDiagnosis,
  hasOtherRunningWorkers = false,
): GuardrailAlert | undefined {
  if (diagnosis.severity === 'healthy' || diagnosis.severity === 'baseline_slow_info') {
    return undefined;
  }
  const isChildWorker = entry.worker.role === 'worker';
  if (
    (diagnosis.severity === 'suspect_amber' || diagnosis.actionability === 'wait_for_timeout') &&
    isChildWorker &&
    hasOtherRunningWorkers
  ) {
    return undefined;
  }
  const workerName = nonEmpty(entry.worker.roleTitle);
  const cleanWorkerName =
    workerName !== undefined ? sanitizeWorkerDisplayTitle(workerName, 24) : '';
  const reason =
    isChildWorker &&
    cleanWorkerName.length > 0 &&
    !diagnosis.diagnosisHeadline.includes('子任务「')
      ? `子任务「${cleanWorkerName}」：${diagnosis.diagnosisHeadline}`
      : diagnosis.diagnosisHeadline;
  const meta = {
    commandKey: diagnosis.commandKey,
    sessionId: entry.worker.sessionId,
    ...(diagnosis.pid === undefined ? {} : { pid: diagnosis.pid }),
    ...(diagnosis.actionHint === undefined ? {} : { actionHint: diagnosis.actionHint }),
  };
  if (diagnosis.severity === 'suspect_amber' || diagnosis.actionability === 'wait_for_timeout') {
    return {
      code: 'stalled',
      severity: 'amber',
      proactiveBanner: false,
      reason,
      steeringPrompt: diagnosis.steeringPrompt,
      ...meta,
    };
  }
  return {
    code: 'stalled',
    severity: 'red',
    proactiveBanner: true,
    reason,
    steeringPrompt: diagnosis.steeringPrompt,
    ...meta,
  };
}

function resolveEntryStalledGuardrail(
  entry: WorkerEntry,
  diagnosis: StalledCommandDiagnosis | undefined,
  hasOtherRunningWorkers: boolean,
  nowMs?: number,
): GuardrailAlert | undefined {
  return diagnosis !== undefined
    ? buildStalledDiagnosisGuardrail(entry, diagnosis, hasOtherRunningWorkers)
    : buildStalledGuardrail(entry, nowMs, hasOtherRunningWorkers);
}

function collectGuardrailCandidates(
  entries: readonly WorkerEntry[],
  timeline: readonly TurnTimelineStep[],
  nowMs?: number,
): GuardrailAlert[] {
  const candidates: GuardrailAlert[] = [];
  for (const entry of entries) {
    const active =
      entry.worker.isRunning ||
      (entry.worker.liveState === 'stalled' && isEntrySessionActive(entry));
    if (!active) {
      continue;
    }
    const diagnosis = entry.session.stalledDiagnosis;
    const hasOtherRunningWorkers = entries.some(
      (other) =>
        other !== entry &&
        other.worker.sessionId !== entry.worker.sessionId &&
        workerIsRunning(other) &&
        other.worker.liveState !== 'stalled',
    );
    if (entry.turn?.activeGuardrail !== undefined) {
      if (entry.turn.activeGuardrail.code === 'stalled') {
        if (entry.worker.liveState === 'stalled') {
          const guardrail = resolveEntryStalledGuardrail(
            entry,
            diagnosis,
            hasOtherRunningWorkers,
            nowMs,
          );
          if (guardrail !== undefined) {
            candidates.push(guardrail);
          }
        }
      } else {
        candidates.push(entry.turn.activeGuardrail);
      }
    }
    if (entry.worker.liveState === 'stalled' && entry.turn?.activeGuardrail?.code !== 'stalled') {
      const guardrail = resolveEntryStalledGuardrail(
        entry,
        diagnosis,
        hasOtherRunningWorkers,
        nowMs,
      );
      if (guardrail !== undefined) {
        candidates.push(guardrail);
      }
    } else if (
      entry.worker.isRunning &&
      diagnosis !== undefined &&
      diagnosis.severity === 'suspect_amber' &&
      entry.turn?.activeGuardrail?.code !== 'stalled'
    ) {
      const guardrail = buildStalledDiagnosisGuardrail(
        entry,
        diagnosis,
        hasOtherRunningWorkers,
      );
      if (guardrail !== undefined) {
        candidates.push(guardrail);
      }
    }
    const redAlerts = redAlertsFor(entry.session.projection, entry.turn);
    for (const alert of redAlerts) {
      if (alert.code === 'error_loop' && entry.turn?.activeGuardrail?.code !== 'error_loop') {
        const count = Math.max(2, Math.round(alert.metricValue));
        const detail = lastFailureDetail(timeline);
        const suffix = detail === undefined ? '' : `：${clip(detail, MAX_BANNER_DETAIL_CHARS)}`;
        candidates.push({
          code: 'error_loop',
          severity: 'red',
          proactiveBanner: true,
          reason: `同一报错连续重试 ${count} 次${suffix}`,
          steeringPrompt: `你已经在同一个报错上连续重试了 ${count} 次${suffix}。请停下来重新定位根因，换一种修复方案后再运行验证。`,
        });
      }
    }
  }
  return candidates;
}

function resolveWaveGuardrailAndBanner(
  entries: readonly WorkerEntry[],
  isRunning: boolean,
  timeline: readonly TurnTimelineStep[],
  nowMs?: number,
): {
  readonly activeGuardrail?: GuardrailAlert;
  readonly activeAlertBanner?: string;
} {
  const hasStalled = entries.some(
    (entry) => entry.worker.liveState === 'stalled' && isEntrySessionActive(entry),
  );
  if (!isRunning && !hasStalled) {
    return {};
  }
  const candidates = collectGuardrailCandidates(entries, timeline, nowMs);
  let activeGuardrail: GuardrailAlert | undefined;
  for (const candidate of candidates) {
    if (
      activeGuardrail === undefined ||
      GUARDRAIL_PRIORITY[candidate.code] > GUARDRAIL_PRIORITY[activeGuardrail.code]
    ) {
      activeGuardrail = candidate;
    }
  }

  const states = liveStatesOf(entries);
  const redAlerts = mergeRedAlerts(entries);
  let activeAlertBanner: string | undefined;

  if (
    activeGuardrail?.code === 'stalled' &&
    activeGuardrail.proactiveBanner &&
    activeGuardrail.reason !== '当前步骤「当前步骤」长时间无响应'
  ) {
    activeAlertBanner = activeGuardrail.reason;
  } else if (activeGuardrail?.code === 'stalled' && activeGuardrail.proactiveBanner) {
    activeAlertBanner = STALLED_BANNER;
  } else if (states.includes('waiting_user')) {
    activeAlertBanner = WAITING_USER_BANNER;
  } else if (activeGuardrail !== undefined && activeGuardrail.proactiveBanner) {
    if (activeGuardrail.code === 'error_loop' && redAlerts.length > 0) {
      activeAlertBanner = buildActiveAlertBanner(states, redAlerts, timeline);
    } else {
      activeAlertBanner = activeGuardrail.reason;
    }
  }

  return {
    ...(activeGuardrail === undefined ? {} : { activeGuardrail }),
    ...(activeAlertBanner === undefined ? {} : { activeAlertBanner }),
  };
}

const STOP_ATTRIBUTION_PRIORITY: Readonly<Record<StopAttributionKind, number>> = {
  llm_api_error: 5,
  llm_empty_stop: 4,
  llm_thinking_only_stop: 3,
  llm_max_tokens: 2,
  user_aborted: 1,
};

function entryParentSessionId(entry: WorkerEntry): string | undefined {
  return nonEmpty(entry.worker.parentSessionId ?? entry.session.parentSessionId);
}

function entryFinishedTimestamp(entry: WorkerEntry): number {
  return entry.turn?.endedAt ?? entry.worker.endedAt ?? entry.worker.startedAt;
}

/**
 * When a parallel_wave groups a single root parent session with its explicit child subagents
 * (e.g. a Pi or external-task main session spawning local subagents via `parentSessionId`), return that
 * root parent so terminal stop attribution follows the parent's outcome rather than letting an
 * obsolete replaced subagent's error taint the completed parent wave.
 */
function findImplicitRootParentEntry(
  entries: readonly WorkerEntry[],
): WorkerEntry | undefined {
  const roots = entries.filter((entry) => entryParentSessionId(entry) === undefined);
  if (roots.length !== 1) {
    return undefined;
  }
  const root = roots[0]!;
  const rootId = root.session.sessionId;
  const hasExplicitChild = entries.some(
    (entry) => entry !== root && entryParentSessionId(entry) === rootId,
  );
  return hasExplicitChild ? root : undefined;
}

function isSupersededFailedSubagent(
  entry: WorkerEntry,
  entries: readonly WorkerEntry[],
): boolean {
  const parentId = entryParentSessionId(entry);
  if (parentId === undefined) {
    return false;
  }
  const failedAt = entryFinishedTimestamp(entry);
  return entries.some((other) => {
    if (other === entry || workerIsRunning(other)) {
      return false;
    }
    if (other.turn?.stopAttribution !== undefined || other.worker.liveState === 'aborted') {
      return false;
    }
    const isParentOrSibling =
      other.session.sessionId === parentId || entryParentSessionId(other) === parentId;
    if (!isParentOrSibling) {
      return false;
    }
    return entryFinishedTimestamp(other) > failedAt;
  });
}

function mergeStopAttribution(
  entries: readonly WorkerEntry[],
  isRunning: boolean,
  orchestratorEntry?: WorkerEntry,
): StopAttribution | undefined {
  if (isRunning) {
    return undefined;
  }
  if (orchestratorEntry !== undefined) {
    if (
      !workerIsRunning(orchestratorEntry) &&
      orchestratorEntry.turn?.stopAttribution !== undefined
    ) {
      return orchestratorEntry.turn.stopAttribution;
    }
    return undefined;
  }
  let best: StopAttribution | undefined;
  let bestScore = -1;
  for (const entry of entries) {
    if (workerIsRunning(entry)) {
      continue;
    }
    const attr = entry.turn?.stopAttribution;
    if (attr === undefined) {
      continue;
    }
    if (isSupersededFailedSubagent(entry, entries)) {
      continue;
    }
    const score = STOP_ATTRIBUTION_PRIORITY[attr.kind];
    if (score > bestScore) {
      best = attr;
      bestScore = score;
    }
  }
  return best;
}

function hasIncompletePlanSteps(planSteps: readonly PlanStepItem[] | undefined): boolean {
  if (planSteps === undefined || planSteps.length === 0) {
    return false;
  }
  return planSteps.some((step) => step.status !== 'done');
}

function resolveWaveHealth(
  isRunning: boolean,
  activeWorkerStates: readonly LifecycleState[],
  activeGuardrail: GuardrailAlert | undefined,
  deliveryReceipt: DeliveryReceipt | undefined,
  stopAttribution?: StopAttribution,
  planSteps?: readonly PlanStepItem[],
): HealthLevel {
  if (isRunning) {
    // 硬不变量：运行中波次的红/黄灯必须与卡片内可见异常条 1:1 严格对齐，
    // 绝不继承已完结子任务的历史 alert 或已被抑制的空壳告警。
    if (activeGuardrail?.severity === 'red') {
      return 'alert';
    }
    if (activeGuardrail?.severity === 'amber' || activeWorkerStates.includes('waiting_user')) {
      return 'watch';
    }
    return 'healthy';
  }
  if (activeGuardrail?.code === 'stalled') {
    return activeGuardrail.severity === 'amber' ? 'watch' : 'alert';
  }
  if (deliveryReceipt?.verdict === 'failing_exit') {
    return 'alert';
  }
  if (stopAttribution?.severity === 'red') {
    return 'alert';
  }
  if (deliveryReceipt?.verdict === 'unverified_mutation') {
    return 'watch';
  }
  if (stopAttribution?.blame === 'llm' && stopAttribution.severity === 'amber') {
    return 'watch';
  }
  if (stopAttribution?.kind !== 'user_aborted' && hasIncompletePlanSteps(planSteps)) {
    return 'watch';
  }
  return 'healthy';
}

function buildParallelWave(
  sessions: readonly WorkWaveSessionInput[],
  nowMs?: number,
): WorkWave {
  const entries: WorkerEntry[] = sessions
    .map((session) => {
      const turn = representativeTurn(session);
      return { session, turn, worker: buildWorker(session, turn, nowMs) };
    })
    .sort(compareEntries);

  const workers = entries.map((entry) => entry.worker);
  const counts = workerCounts(entries);
  const hasActiveStalled = entries.some(
    (entry) => entry.worker.liveState === 'stalled' && isEntrySessionActive(entry),
  );
  const totals = sumWorkers(entries);
  const primary = entries[0];
  const startedAt = Math.min(...entries.map((entry) => entry.worker.startedAt));
  const endCandidates = entries
    .map((entry) => entry.worker.endedAt)
    .filter((value): value is number => typeof value === 'number');
  const endedAt =
    counts.isRunning || hasActiveStalled || endCandidates.length === 0
      ? undefined
      : Math.max(...endCandidates);
  const completed = workers.filter((worker) => !worker.isRunning).length;
  const primaryWorker = primary?.worker;
  const primaryTurn = primary?.turn;
  const primarySourcePath =
    primaryWorker?.sourcePath ?? validSourcePath(sessions[0]?.sourcePath);
  const waveTask =
    primary?.session.externalTask ??
    pickBestExternalTaskContext(entries.map((entry) => entry.session.externalTask));
  const rawUserPrompt = primaryWorker?.promptSnippet ?? '';
  const taskTitle = nonEmpty(waveTask?.title);
  const title =
    isGenericExternalTaskPromptSummary(rawUserPrompt) && taskTitle !== undefined
      ? clip(taskTitle, 60)
      : counts.isRunning
        ? buildRunningWaveTitle(counts.total, completed)
        : buildFinishedWaveTitle(workers);
  const summary = counts.isRunning
    ? buildRunningWaveSummary(workers)
    : buildFinishedWaveSummary(workers);
  const decisionNote = entries
    .map((entry) => nonEmpty(entry.worker.decisionNote))
    .find((value): value is string => value !== undefined);
  const steeringGuidance = pickSteering(entries);
  const timeline = mergeTimelines(entries);
  const codeChanges = mergeCodeChanges(entries);
  const subagents = mergeSubagents(entries);
  const currentStep = mergeCurrentStep(entries);
  const liveProgressNote = counts.isRunning ? pickLiveProgressNote(entries) : undefined;
  const planSteps = pickPlanSteps(primaryTurn, entries);
  const deliveryReceipt = hasActiveStalled ? undefined : mergeDeliveryReceipts(entries);
  const implicitRootParent = findImplicitRootParentEntry(entries);
  const stopAttribution = mergeStopAttribution(entries, counts.isRunning, implicitRootParent);
  const parallelTurns = entries
    .map((entry) => entry.turn)
    .filter((entryTurn): entryTurn is TurnProjection => entryTurn !== undefined);
  const activeParallelTurns = counts.isRunning
    ? entries
        .filter((entry) => workerIsRunning(entry))
        .map((entry) => entry.turn)
        .filter((entryTurn): entryTurn is TurnProjection => entryTurn !== undefined)
    : [];
  const parallelAgentTypeByTurnId = new Map<string, string>();
  for (const entry of entries) {
    if (entry.turn !== undefined) {
      parallelAgentTypeByTurnId.set(entry.turn.id, entry.session.agentType);
    }
  }
  const liveTelemetry = buildWaveLiveTelemetry(parallelTurns, {
    ...(activeParallelTurns.length > 0 ? { contextTurns: activeParallelTurns } : {}),
    ...(primaryWorker?.agentType === undefined ? {} : { agentType: primaryWorker.agentType }),
    ...(parallelAgentTypeByTurnId.size === 0 ? {} : { agentTypeByTurnId: parallelAgentTypeByTurnId }),
  });
  // 已结束的波次不挂告警横幅：昨天的 red 告警不能冒泡到今天。
  const { activeGuardrail, activeAlertBanner } = resolveWaveGuardrailAndBanner(
    entries,
    counts.isRunning,
    timeline,
    nowMs,
  );
  const health = resolveWaveHealth(
    counts.isRunning,
    entries.filter((entry) => workerIsRunning(entry)).map((entry) => entry.worker.liveState),
    activeGuardrail,
    deliveryReceipt,
    stopAttribution,
    planSteps,
  );

  const waveId = `wave:parallel:${entries
    .map((entry) => entry.worker.sessionId)
    .sort()
    .join('+')}`;
  const topology = buildWaveTopology({
    waveId,
    entries,
    inSessionSubagents: subagents,
    waveTitle: title,
    nowMs,
    ...(!counts.isRunning && endedAt !== undefined ? { waveEndedAt: endedAt } : {}),
  });

  return {
    id: waveId,
    mode: 'parallel_wave',
    title,
    summary,
    hasAiNarrative: anyWorkerHasNarrative(workers),
    ...(decisionNote === undefined ? {} : { decisionNote }),
    userPrompt: primaryWorker?.promptSnippet ?? '',
    agentTypes: totals.agentTypes,
    startedAt,
    ...(endedAt === undefined ? {} : { endedAt }),
    isRunning: counts.isRunning,
    runningWorkerCount: counts.running,
    totalWorkerCount: counts.total,
    health,
    evidenceLevel: mergeEvidenceLevels(workers.map((worker) => worker.evidenceLevel)),
    actionCount: totals.actionCount,
    mutationCount: totals.mutationCount,
    verifyPassCount: totals.verifyPassCount,
    verifyFailCount: totals.verifyFailCount,
    touchedFiles: totals.touchedFiles,
    inspectedFiles: totals.inspectedFiles,
    primarySessionId: primaryWorker?.sessionId ?? sessions[0]?.sessionId ?? '',
    ...(primarySourcePath === undefined ? {} : { primarySourcePath }),
    ...(primaryWorker?.turnId === undefined ? {} : { primaryTurnId: primaryWorker.turnId }),
    ...(primaryTurn === undefined ? {} : { turnNumber: primaryTurn.turnIndex + 1 }),
    dominantPhase: dominantPhaseOf(primaryTurn),
    microSteps: primaryWorker?.microSteps ?? [],
    cacheHit: workers.length > 0 && workers.every((worker) => worker.cacheHit === true),
    workers,
    ...(steeringGuidance === undefined ? {} : { steeringGuidance }),
    ...(timeline.length === 0 ? {} : { timeline }),
    ...(codeChanges.length === 0 ? {} : { codeChanges }),
    ...(subagents.length === 0 ? {} : { subagents }),
    ...currentStep,
    ...(activeAlertBanner === undefined ? {} : { activeAlertBanner }),
    ...(liveProgressNote === undefined ? {} : { liveProgressNote }),
    ...(planSteps === undefined ? {} : { planSteps }),
    ...(deliveryReceipt === undefined ? {} : { deliveryReceipt }),
    ...(activeGuardrail === undefined ? {} : { activeGuardrail }),
    ...(stopAttribution === undefined ? {} : { stopAttribution }),
    ...(liveTelemetry === undefined ? {} : { liveTelemetry }),
    ...(waveTask === undefined ? {} : { externalTask: waveTask }),
    ...(topology === undefined ? {} : { topology }),
  };
}

function buildSingleTurnWave(
  session: WorkWaveSessionInput,
  turn: TurnProjection | undefined,
  nowMs?: number,
): WorkWave {
  const worker = buildWorker(session, turn, nowMs);
  const entry: WorkerEntry = { session, turn, worker };
  const turnNumber = turn === undefined ? undefined : turn.turnIndex + 1;
  const promptSnippet = nonEmpty(worker.promptSnippet);
  const stageTitle = nonEmpty(worker.stageTitle);
  const hasAiNarrative = workerHasNarrative(worker);
  const waveTask = session.externalTask;
  const taskTitle = nonEmpty(waveTask?.title);
  // 没有 AI 叙事时绝不复读 userPrompt（同一句话会在卡片内重复 4 次）；只剩「第 N 轮」兜底。
  // 当外部任务 prompt 只是唤醒模板词时，用任务 title 充实波次 title。
  const title =
    stageTitle ??
    (promptSnippet !== undefined &&
    isGenericExternalTaskPromptSummary(promptSnippet) &&
    taskTitle !== undefined
      ? clip(taskTitle, 60)
      : promptSnippet === undefined
        ? `第 ${turnNumber ?? 1} 轮`
        : '');
  const summary =
    nonEmpty(worker.whatChanged) ??
    nonEmpty(worker.decisionNote) ??
    buildFactualTurnSummary(turn, worker);
  const isRunning = workerIsRunning(entry);
  const timeline: readonly TurnTimelineStep[] = collapseDuplicateTimelineSteps(turn?.timeline ?? []);
  // 透传也要过一遍噪音过滤：卡片绝不能把 /tmp 截图算成代码改动。
  const codeChanges: readonly FileChangeSummary[] = (turn?.codeChanges ?? []).filter(
    (change) => !isNoiseFilePath(change.path),
  );
  const subagents: readonly SubagentActivity[] = turn?.subagents ?? [];
  const isStalledAndActive = worker.liveState === 'stalled' && isEntrySessionActive(entry);
  const currentStep = isRunning || isStalledAndActive ? resolveEntryCurrentStep(entry) : {};
  const liveProgressNote = isRunning ? nonEmpty(turn?.liveProgressNote) : undefined;
  const planSteps = pickPlanSteps(turn);
  const deliveryReceipt = isStalledAndActive ? undefined : turn?.deliveryReceipt;
  const stopAttribution = isRunning || isStalledAndActive ? undefined : turn?.stopAttribution;
  const liveTelemetry =
    turn === undefined
      ? undefined
      : buildWaveLiveTelemetry([turn], { agentType: session.agentType });
  const { activeGuardrail, activeAlertBanner } = resolveWaveGuardrailAndBanner(
    [entry],
    isRunning,
    timeline,
    nowMs,
  );
  const health = resolveWaveHealth(
    isRunning,
    isRunning ? [worker.liveState] : [],
    activeGuardrail,
    deliveryReceipt,
    stopAttribution,
    planSteps,
  );
  // 封面永远有值且干净：promptSnippet -> 标题 -> 「第 N 轮」，绝不出现空串。
  const userPrompt =
    firstNonEmpty([
      promptSnippet,
      clip(title, MAX_PROMPT_SNIPPET_CHARS),
      `第 ${turnNumber ?? 1} 轮`,
    ]) ?? '未命名任务';

  const primarySourcePath = validSourcePath(session.sourcePath);
  const waveId = `wave:single:${session.sessionId}:${turn?.id ?? 'latest'}`;
  const topology =
    subagents.length > 0
      ? buildWaveTopology({
          waveId,
          entries: [entry],
          orchestratorSessionId: isOrchestratorAgent(session.agentType)
            ? session.sessionId
            : undefined,
          orchestratorDeliveryReceipt: turn?.deliveryReceipt,
          inSessionSubagents: subagents,
          waveTitle: title,
          nowMs,
          ...(!isRunning && worker.endedAt !== undefined ? { waveEndedAt: worker.endedAt } : {}),
        })
      : undefined;

  return {
    id: waveId,
    mode: 'single_turn',
    title,
    summary,
    hasAiNarrative,
    ...(worker.decisionNote === undefined ? {} : { decisionNote: worker.decisionNote }),
    userPrompt,
    agentTypes: [worker.agentType],
    startedAt: worker.startedAt,
    ...(worker.endedAt === undefined ? {} : { endedAt: worker.endedAt }),
    isRunning,
    runningWorkerCount: isRunning ? 1 : 0,
    totalWorkerCount: 1,
    health,
    evidenceLevel: worker.evidenceLevel,
    actionCount: worker.actionCount,
    mutationCount: worker.mutationCount,
    verifyPassCount: worker.verifyPassCount,
    verifyFailCount: worker.verifyFailCount,
    touchedFiles: worker.touchedFiles,
    inspectedFiles: worker.inspectedFiles,
    primarySessionId: session.sessionId,
    ...(primarySourcePath === undefined ? {} : { primarySourcePath }),
    ...(worker.turnId === undefined ? {} : { primaryTurnId: worker.turnId }),
    ...(turnNumber === undefined ? {} : { turnNumber }),
    dominantPhase: dominantPhaseOf(turn),
    microSteps: worker.microSteps,
    ...(worker.cacheHit === undefined ? {} : { cacheHit: worker.cacheHit }),
    workers: [worker],
    ...(worker.steeringGuidance === undefined
      ? {}
      : { steeringGuidance: worker.steeringGuidance }),
    ...(timeline.length === 0 ? {} : { timeline }),
    ...(codeChanges.length === 0 ? {} : { codeChanges }),
    ...(subagents.length === 0 ? {} : { subagents }),
    ...currentStep,
    ...(activeAlertBanner === undefined ? {} : { activeAlertBanner }),
    ...(liveProgressNote === undefined ? {} : { liveProgressNote }),
    ...(planSteps === undefined ? {} : { planSteps }),
    ...(deliveryReceipt === undefined ? {} : { deliveryReceipt }),
    ...(activeGuardrail === undefined ? {} : { activeGuardrail }),
    ...(stopAttribution === undefined ? {} : { stopAttribution }),
    ...(liveTelemetry === undefined ? {} : { liveTelemetry }),
    ...(waveTask === undefined ? {} : { externalTask: waveTask }),
    ...(topology === undefined ? {} : { topology }),
  };
}

/**
 * 单会话串行多轮：逐轮平铺，绝不把 91 轮揉成「一个巨大的波次」。
 * 只取最近 maxWaves 个有动作的轮次。
 */
function buildSingleSessionWaves(
  session: WorkWaveSessionInput,
  maxWaves: number,
  nowMs?: number,
): WorkWave[] {
  const turns = (session.projection.turns ?? []).filter(
    (turn) => turn.actionCount > 0 || turn.isRunning,
  );
  if (turns.length === 0) {
    return [buildSingleTurnWave(session, undefined, nowMs)];
  }
  if (turns.length === 1) {
    return [buildSingleTurnWave(session, turns[0], nowMs)];
  }
  return turns.slice(-maxWaves).map((turn) => buildSingleTurnWave(session, turn, nowMs));
}

function buildWavesForCluster(
  cluster: SessionCluster,
  maxWaves: number,
  nowMs?: number,
): WorkWave[] {
  if (cluster.sessions.length >= 2) {
    return [buildParallelWave(cluster.sessions, nowMs)];
  }
  const session = cluster.sessions[0];
  return session === undefined ? [] : buildSingleSessionWaves(session, maxWaves, nowMs);
}

// ---------------------------------------------------------------------------
// 主控驱动的协作波次（Antigravity / Gemini 通过 hc 派发 Pi 子任务）
// ---------------------------------------------------------------------------

/**
 * 一个「主控 Turn 时间窗」。
 *
 * 主控会话可以横跨数天、几十轮，绝不能按整段会话区间粗暴聚类（否则历史上所有 Pi 波次
 * 都会被糊成一个巨波次）。所以波次宿主是主控的**单个 Turn**：只收编启动/执行落在
 * 该 Turn 时间窗内的同项目子任务。
 */
interface OrchestratorWindow {
  readonly orchestrator: WorkWaveSessionInput;
  readonly turn: TurnProjection;
  readonly isLatestTurn: boolean;
  readonly start: number;
  /** 匹配窗口上界（已被下一个有效 Turn 的 startedAt 夹住，避免误吸下一轮的子任务）。 */
  readonly effectiveEnd: number;
  /** 候选判定上界 = effectiveEnd + 尾随容差。 */
  readonly matchEnd: number;
}

interface OrchestratorPlan {
  readonly windows: readonly OrchestratorWindow[];
  /** 主控正在运行但还没任何有效 Turn：用会话占位波次，保证运行中立即可见。 */
  readonly placeholderRunning: boolean;
}

/** 有效 Turn：真的干了事（有工具调用），或者正在跑，或者带 planSteps/subagents，或主控已有显式子会话挂载。 */
function validTurnsOf(
  session: WorkWaveSessionInput,
  hasLinkedChildren = false,
): TurnProjection[] {
  const turns = session.projection.turns ?? [];
  const latestTurnId = turns[turns.length - 1]?.id;
  return turns
    .filter(
      (turn) =>
        turn.actionCount > 0 ||
        turn.isRunning ||
        (turn.planSteps !== undefined && turn.planSteps.length > 0) ||
        (turn.subagents !== undefined && turn.subagents.length > 0) ||
        (hasLinkedChildren && turn.id === latestTurnId),
    )
    .sort((left, right) => {
      const delta = left.startedAt - right.startedAt;
      return delta !== 0 ? delta : left.turnIndex - right.turnIndex;
    });
}

function planOrchestrator(
  orchestrator: WorkWaveSessionInput,
  hasLinkedChildren = false,
): OrchestratorPlan {
  const valid = validTurnsOf(orchestrator, hasLinkedChildren);
  if (valid.length === 0) {
    if (hasLinkedChildren) {
      const running = isRunningState(orchestrator.liveState);
      const fallbackTurn: TurnProjection = {
        id: 'turn-1',
        turnIndex: 0,
        userPrompt: orchestrator.projection.currentTurnPrompt,
        startedAt: orchestrator.lastActivityAt,
        ...(running ? {} : { endedAt: orchestrator.lastActivityAt }),
        isRunning: running,
        dominantPhase: 'exploring',
        evidenceLevel: 'static_only',
        microSteps: [],
        episodeIds: [],
        representativeEpisodeId: '',
        actionCount: 0,
        mutationCount: 0,
        verifyPassCount: 0,
        verifyFailCount: 0,
        probeCount: 0,
        toolsUsed: {},
        touchedFiles: [],
        inspectedFiles: [],
        activeAlertCount: 0,
        contentHash: 'synthetic-0',
      };
      return {
        windows: [
          {
            orchestrator,
            turn: fallbackTurn,
            isLatestTurn: true,
            start: fallbackTurn.startedAt,
            effectiveEnd: fallbackTurn.endedAt ?? fallbackTurn.startedAt,
            matchEnd: (fallbackTurn.endedAt ?? fallbackTurn.startedAt) + ORCHESTRATOR_TAIL_TOLERANCE_MS,
          },
        ],
        placeholderRunning: false,
      };
    }
    return { windows: [], placeholderRunning: isRunningState(orchestrator.liveState) };
  }

  const totalPromptTurns = orchestrator.projection.summary.totalTurns;
  const windows: OrchestratorWindow[] = [];
  for (let index = 0; index < valid.length; index += 1) {
    const turn = valid[index];
    if (turn === undefined) {
      continue;
    }
    const isLatestTurn =
      index === valid.length - 1 &&
      (totalPromptTurns === 0 || turn.turnIndex >= totalPromptTurns - 1);
    const tStart = turn.startedAt;
    const isTurnRunning =
      turn.isRunning ||
      (isLatestTurn &&
        isOrchestratorAgent(orchestrator.agentType) &&
        isRunningState(orchestrator.liveState));
    const rawEnd = isTurnRunning
      ? Math.max(turn.endedAt ?? tStart, orchestrator.lastActivityAt)
      : (turn.endedAt ?? tStart);
    const nextStart = valid[index + 1]?.startedAt;
    const effectiveEnd = Math.max(
      tStart,
      nextStart === undefined ? rawEnd : Math.min(rawEnd, nextStart),
    );
    windows.push({
      orchestrator,
      turn,
      isLatestTurn,
      start: tStart,
      effectiveEnd,
      matchEnd: effectiveEnd + ORCHESTRATOR_TAIL_TOLERANCE_MS,
    });
  }

  // 若主控已进入新一轮思考（totalPromptTurns 已推进），但最新一轮因尚无动作未被归入 valid，
  // 必须为最新轮单独建运行窗口，严禁把旧轮次（如 1 小时前的 turn-2）重新挂回进行中。
  if (
    isOrchestratorAgent(orchestrator.agentType) &&
    isRunningState(orchestrator.liveState) &&
    totalPromptTurns > 0 &&
    !windows.some((w) => w.turn.turnIndex >= totalPromptTurns - 1)
  ) {
    const synthIndex = totalPromptTurns - 1;
    const synthTurn: TurnProjection = {
      id: `turn-${String(synthIndex + 1)}`,
      turnIndex: synthIndex,
      userPrompt: orchestrator.projection.currentTurnPrompt,
      startedAt: orchestrator.lastActivityAt,
      isRunning: true,
      dominantPhase: 'exploring',
      evidenceLevel: 'static_only',
      microSteps: [],
      episodeIds: [],
      representativeEpisodeId: '',
      actionCount: 0,
      mutationCount: 0,
      verifyPassCount: 0,
      verifyFailCount: 0,
      probeCount: 0,
      toolsUsed: {},
      touchedFiles: [],
      inspectedFiles: [],
      activeAlertCount: 0,
      contentHash: `synthetic-${String(synthIndex)}`,
    };
    windows.push({
      orchestrator,
      turn: synthTurn,
      isLatestTurn: true,
      start: synthTurn.startedAt,
      effectiveEnd: synthTurn.startedAt,
      matchEnd: synthTurn.startedAt + ORCHESTRATOR_TAIL_TOLERANCE_MS,
    });
  }
  return { windows, placeholderRunning: false };
}

function windowIsRunning(window: OrchestratorWindow): boolean {
  return (
    window.turn.isRunning ||
    (window.isLatestTurn &&
      isOrchestratorAgent(window.orchestrator.agentType) &&
      isRunningState(window.orchestrator.liveState))
  );
}

function windowTemporallyMatchesInterval(
  window: OrchestratorWindow,
  start: number,
  end: number,
): boolean {
  if (
    start >= window.start - ORCHESTRATOR_START_TOLERANCE_MS &&
    (start <= window.matchEnd || windowIsRunning(window))
  ) {
    return true;
  }
  return (
    start <= window.effectiveEnd &&
    end >= window.start - ORCHESTRATOR_START_TOLERANCE_MS &&
    (start <= window.matchEnd || windowIsRunning(window))
  );
}

const EXPLICIT_HC_DISPATCH_PATTERN = /\bhc\s+(?:run|spawn|start|dispatch|wait)\b/iu;

function resolveRootAncestor(
  session: WorkWaveSessionInput,
  sessionById: ReadonlyMap<string, WorkWaveSessionInput>,
): WorkWaveSessionInput {
  let current = session;
  const visited = new Set<string>([current.sessionId]);
  while (true) {
    const parentId = nonEmpty(current.parentSessionId);
    if (parentId === undefined || visited.has(parentId)) {
      break;
    }
    const parent = sessionById.get(parentId);
    if (parent === undefined) {
      break;
    }
    visited.add(parentId);
    current = parent;
  }
  return current;
}

function resolveRootParentId(
  session: WorkWaveSessionInput,
  sessionById: ReadonlyMap<string, WorkWaveSessionInput>,
): string | undefined {
  const directParentId = nonEmpty(session.parentSessionId);
  if (directParentId === undefined) {
    return undefined;
  }
  const visited = new Set<string>([session.sessionId]);
  let currentId = directParentId;
  while (!visited.has(currentId)) {
    visited.add(currentId);
    const parent = sessionById.get(currentId);
    if (parent === undefined) {
      return currentId;
    }
    const nextParentId = nonEmpty(parent.parentSessionId);
    if (nextParentId === undefined) {
      return parent.sessionId;
    }
    currentId = nextParentId;
  }
  return currentId;
}

function windowHasExplicitHcDispatch(window: OrchestratorWindow): boolean {
  const { turn } = window;
  if (
    turn.currentStepLabel !== undefined &&
    EXPLICIT_HC_DISPATCH_PATTERN.test(turn.currentStepLabel)
  ) {
    return true;
  }
  for (const step of turn.timeline ?? []) {
    if (EXPLICIT_HC_DISPATCH_PATTERN.test(step.label)) {
      return true;
    }
    if (step.detail !== undefined && EXPLICIT_HC_DISPATCH_PATTERN.test(step.detail)) {
      return true;
    }
  }
  return false;
}

function canWorkerFallbackToTemporalWindow(
  window: OrchestratorWindow,
  worker: WorkWaveSessionInput,
): boolean {
  return (
    isOrchestratorAgent(window.orchestrator.agentType) &&
    worker.agentType.toLowerCase() === 'pi' &&
    windowHasExplicitHcDispatch(window) &&
    validTurnsOf(worker, false).length <= 1
  );
}

function windowMatchesWorker(
  window: OrchestratorWindow,
  worker: WorkWaveSessionInput,
  sessionById: ReadonlyMap<string, WorkWaveSessionInput>,
): boolean {
  const parentId = resolveRootParentId(worker, sessionById);
  if (parentId !== undefined) {
    return parentId === window.orchestrator.sessionId;
  }
  if (!canWorkerFallbackToTemporalWindow(window, worker)) {
    return false;
  }
  const workerTurns = validTurnsOf(worker, false);
  if (workerTurns.length > 0) {
    const latestTurnId = workerTurns[workerTurns.length - 1]?.id;
    return workerTurns.some((turn) => {
      const turnRunning =
        turn.isRunning || (turn.id === latestTurnId && isRunningState(worker.liveState));
      const turnEnd = turn.endedAt ?? (turnRunning ? worker.lastActivityAt : turn.startedAt);
      return windowTemporallyMatchesInterval(window, turn.startedAt, turnEnd);
    });
  }
  const interval = intervalOf(worker);
  return windowTemporallyMatchesInterval(window, interval.start, interval.end);
}

function closestWindowToStart(
  candidates: readonly OrchestratorWindow[],
  targetStart: number,
): OrchestratorWindow | undefined {
  if (candidates.length === 0) {
    return undefined;
  }
  return candidates.reduce((best, current) => {
    const bestDelta = Math.abs(best.start - targetStart);
    const currentDelta = Math.abs(current.start - targetStart);
    if (currentDelta !== bestDelta) {
      return currentDelta < bestDelta ? current : best;
    }
    // 距离相同取更晚那轮（更可能是「这一轮派发的」）。
    return current.start > best.start ? current : best;
  });
}

/**
 * 按时间点为子任务（或子任务单个 Turn）挑选最匹配的主控波次窗口：
 *  1) 有显式 `parentSessionId` 时严格归属对应主控；否则要求时间窗相交；
 *  2) 在时间兼容且「主控启动 <= 子任务启动 + 容差」的候选中取离 `turnStart` 最近的一轮；
 *  3) 若该轮正在运行且没有时间兼容的历史/活跃窗口，绝不回退嫁接到已结束的远古旧窗口。
 */
function pickWindowForTurnStart(
  worker: WorkWaveSessionInput,
  turnStart: number,
  turnEnd: number,
  windows: readonly OrchestratorWindow[],
  isRunning: boolean,
  sessionById: ReadonlyMap<string, WorkWaveSessionInput>,
): OrchestratorWindow | undefined {
  const parentId = resolveRootParentId(worker, sessionById);
  const pool =
    parentId !== undefined
      ? windows.filter((window) => window.orchestrator.sessionId === parentId)
      : windows.filter(
          (window) =>
            canWorkerFallbackToTemporalWindow(window, worker) &&
            windowTemporallyMatchesInterval(window, turnStart, turnEnd),
        );
  if (pool.length === 0) {
    return undefined;
  }

  const compatible = pool.filter((window) =>
    windowTemporallyMatchesInterval(window, turnStart, turnEnd),
  );
  if (compatible.length === 0) {
    if (isRunning || worker.liveState === 'stalled' || worker.liveState === 'aborted') {
      return undefined;
    }
    const validFallbackPool = pool.filter(
      (window) =>
        (turnStart <= window.matchEnd || windowIsRunning(window)) &&
        (turnEnd >= window.start - ORCHESTRATOR_START_TOLERANCE_MS ||
          window.orchestrator.projection.turns.length === 0),
    );
    if (validFallbackPool.length === 0) {
      return undefined;
    }
    return closestWindowToStart(validFallbackPool, turnStart);
  }

  const ahead = compatible.filter(
    (window) => window.start <= turnStart + ORCHESTRATOR_START_TOLERANCE_MS,
  );
  return closestWindowToStart(ahead.length > 0 ? ahead : compatible, turnStart);
}

function pickLatestActiveWindowForActivity(
  worker: WorkWaveSessionInput,
  activityAt: number,
  windows: readonly OrchestratorWindow[],
  excludedWindow: OrchestratorWindow,
  sessionById: ReadonlyMap<string, WorkWaveSessionInput>,
): OrchestratorWindow | undefined {
  const direct = pickWindowForTurnStart(worker, activityAt, activityAt, windows, true, sessionById);
  if (direct !== undefined && direct !== excludedWindow && windowIsRunning(direct)) {
    return direct;
  }
  const parentId = resolveRootParentId(worker, sessionById);
  const candidates = windows.filter(
    (window) =>
      window !== excludedWindow &&
      window.orchestrator.sessionId === excludedWindow.orchestrator.sessionId &&
      window.start >= excludedWindow.start &&
      (parentId !== undefined || canWorkerFallbackToTemporalWindow(window, worker)) &&
      (windowIsRunning(window) ||
        (window.isLatestTurn &&
          (parentId !== undefined || activityAt >= window.start - ORCHESTRATOR_START_TOLERANCE_MS))),
  );
  const runningCandidates = candidates.filter((window) => windowIsRunning(window));
  const pool = runningCandidates.length > 0 ? runningCandidates : candidates;
  if (pool.length === 0) {
    return undefined;
  }
  return pool.reduce((latest, current) =>
    current.start >= latest.start ? current : latest,
  );
}

/** 子任务自己的哪一轮落在该窗口里：取离窗口起点最近的那一轮做展示，绝不把未来/不相交轮次塞进历史窗口。 */
function childTurnForWindow(
  worker: WorkWaveSessionInput,
  window: OrchestratorWindow,
): TurnProjection | undefined {
  let best: TurnProjection | undefined;
  for (const turn of worker.projection.turns ?? []) {
    if (turn.startedAt < window.start - ORCHESTRATOR_START_TOLERANCE_MS) {
      continue;
    }
    if (turn.startedAt > window.matchEnd && !windowIsRunning(window)) {
      continue;
    }
    if (
      best === undefined ||
      Math.abs(turn.startedAt - window.start) < Math.abs(best.startedAt - window.start)
    ) {
      best = turn;
    }
  }
  if (best !== undefined) {
    return best;
  }
  const fallback = representativeTurn(worker);
  if (fallback === undefined) {
    return undefined;
  }
  if (fallback.startedAt > window.matchEnd && !windowIsRunning(window)) {
    return undefined;
  }
  const fallbackEnd = fallback.endedAt ?? (fallback.isRunning ? worker.lastActivityAt : fallback.startedAt);
  if (fallbackEnd < window.start - ORCHESTRATOR_START_TOLERANCE_MS) {
    return undefined;
  }
  return fallback;
}

function buildOrchestratorRunningSummary(children: readonly WaveWorkerSummary[]): string {
  const prefix = `${children.length} 个子任务并行中`;
  const body = joinWithin(
    waveStatusParts(children),
    Math.max(0, MAX_WAVE_SUMMARY_CHARS - prefix.length - 1),
  );
  return body.length === 0 ? prefix : `${prefix}，${body}`;
}

function buildOrchestratorFinishedSummary(children: readonly WaveWorkerSummary[]): string {
  const prefix = `主控统筹 + ${children.length} 个子任务交付：`;
  const body = joinWithin(
    deliveryParts(children),
    Math.max(0, MAX_WAVE_SUMMARY_CHARS - prefix.length),
  );
  return body.length === 0 ? prefix.replace(/[：:]$/u, '') : `${prefix}${body}`;
}

/** 主控行的公共形态：主控永远排第一；AGY 家族标「Antigravity 主控」，其余保留自然角色标题。 */
function orchestratorEntry(window: OrchestratorWindow, nowMs?: number): WorkerEntry {
  const worker = buildWorker(window.orchestrator, window.turn, nowMs);
  return {
    session: window.orchestrator,
    turn: window.turn,
    worker: {
      ...worker,
      role: 'orchestrator',
      roleTitle: isOrchestratorAgent(window.orchestrator.agentType)
        ? ORCHESTRATOR_ROLE_TITLE
        : worker.roleTitle,
    },
  };
}

/** 主控正在跑却还没有有效 Turn：先给一张占位单轮卡片，别让用户以为没在干活。 */
function buildOrchestratorPlaceholderWave(
  orchestrator: WorkWaveSessionInput,
  nowMs?: number,
): WorkWave {
  const base = buildSingleTurnWave(orchestrator, undefined, nowMs);
  const master = base.workers[0];
  const workers: readonly WaveWorkerSummary[] =
    master === undefined ? base.workers : [{ ...master, role: 'orchestrator' }];
  return {
    ...base,
    id: `wave:orchestrated:${orchestrator.sessionId}:latest`,
    isRunning: true,
    runningWorkerCount: 1,
    orchestratorAgentType: orchestrator.agentType,
    agentTypes: [orchestrator.agentType],
    workers,
  };
}

function runningTurnOf(turn: TurnProjection): TurnProjection {
  const { endedAt: _endedAt, ...rest } = turn;
  return { ...rest, isRunning: true };
}

/**
 * 一个主控 Turn 一张卡：
 *  - 收到 >= 1 个子任务 => `parallel_wave` 主从协作波次（主控行 + 子任务行）；
 *  - 收到 0 个子任务 => 复用单轮卡片，只标上主控品牌。
 */
function buildOrchestratedWave(
  window: OrchestratorWindow,
  rawChildren: readonly WorkerEntry[],
  nowMs?: number,
): WorkWave {
  const { orchestrator, turn } = window;
  const orchestratorRunning =
    window.isLatestTurn &&
    orchestrator.liveState !== 'stalled' &&
    orchestrator.liveState !== 'aborted' &&
    (turn.isRunning ||
      (isOrchestratorAgent(orchestrator.agentType) && isRunningState(orchestrator.liveState)));
  const effectiveTurn = orchestratorRunning && !turn.isRunning ? runningTurnOf(turn) : turn;

  if (rawChildren.length === 0) {
    const base = buildSingleTurnWave(orchestrator, effectiveTurn, nowMs);
    const orchestratedId = `wave:orchestrated:${orchestrator.sessionId}:${turn.id}`;
    const master = base.workers[0];
    const workers: readonly WaveWorkerSummary[] =
      master === undefined ? base.workers : [{ ...master, role: 'orchestrator' }];
    return {
      ...base,
      id: orchestratedId,
      orchestratorAgentType: orchestrator.agentType,
      agentTypes: [orchestrator.agentType],
      workers,
      ...(base.topology === undefined
        ? {}
        : { topology: { ...base.topology, waveId: orchestratedId } }),
    };
  }

  const children = rawChildren
    .map((entry) => {
      const roleWorker: WaveWorkerSummary = { ...entry.worker, role: 'worker' as const };
      // 若主控已进入后续 steering 新 Turn，历史被取代 Turn 上残留的 stalled/未收口子任务必须收口，
      // 严禁继续亮红「响应停滞」或把旧 Turn 重新拖回进行中。
      if (!window.isLatestTurn && (roleWorker.liveState === 'stalled' || roleWorker.isRunning)) {
        return {
          ...entry,
          worker: settleWorkerSummary(roleWorker, entry.session.lastActivityAt),
        };
      }
      const nextEntry: WorkerEntry = { ...entry, worker: roleWorker };
      if (roleWorker.liveState !== 'stalled') {
        return nextEntry;
      }
      const stalledActionability =
        roleWorker.stalledActionability ?? nextEntry.session.stalledDiagnosis?.actionability;
      return {
        ...nextEntry,
        worker: {
          ...roleWorker,
          stalledDetail: resolveStalledDetail(nextEntry, nowMs),
          ...(stalledActionability === undefined ? {} : { stalledActionability }),
        },
      };
    })
    .sort(compareEntries);
  const rawMaster = orchestratorEntry({ ...window, turn: effectiveTurn }, nowMs);
  // 若主控本轮已确定性收口（非运行、非 stalled，且 Turn 已非 running 并带 endedAt），
  // 遗留未收口的 stalled 子任务不得再把已完成的主控波次拖成「当前步骤长时间无响应」。
  const initialChildCounts = workerCounts(children);
  const masterTurnSettled =
    !orchestratorRunning &&
    !rawMaster.worker.isRunning &&
    rawMaster.worker.liveState !== 'stalled' &&
    rawMaster.turn !== undefined &&
    !rawMaster.turn.isRunning &&
    rawMaster.turn.endedAt !== undefined;
  const settledChildren =
    masterTurnSettled && initialChildCounts.running === 0
      ? children.map((entry) => {
          if (entry.worker.liveState !== 'stalled' && !entry.worker.isRunning) {
            return entry;
          }
          return {
            ...entry,
            worker: settleWorkerSummary(
              entry.worker,
              rawMaster.worker.endedAt ?? entry.session.lastActivityAt,
            ),
          };
        })
      : children;
  // 子任务口径：主控不算 worker（totalWorkerCount 只数派出去的子任务）。
  const counts = workerCounts(settledChildren);
  // 双保险：只要还有活子任务在跑，主控等待回执绝不算卡住，抹掉残留的 orchestrator stalled 状态。
  let master: WorkerEntry = rawMaster;
  if (counts.running > 0 && rawMaster.worker.liveState === 'stalled') {
    const {
      stalledDetail: _stalledDetail,
      stalledActionability: _stalledActionability,
      ...healedMasterWorker
    } = rawMaster.worker;
    master = {
      ...rawMaster,
      worker: { ...healedMasterWorker, liveState: 'thinking', isRunning: true },
    };
  }
  const entries: readonly WorkerEntry[] = [master, ...settledChildren];
  const childWorkers = settledChildren.map((entry) => entry.worker);
  const totals = sumWorkers(entries);
  const isRunning = orchestratorRunning || counts.running > 0;
  const hasActiveStalled = entries.some(
    (entry) => entry.worker.liveState === 'stalled' && isEntrySessionActive(entry),
  );
  const startedAt = Math.min(
    master.worker.startedAt,
    ...childWorkers.map((worker) => worker.startedAt),
  );
  const endCandidates = entries
    .map((entry) => entry.worker.endedAt)
    .filter((value): value is number => typeof value === 'number');
  const endedAt =
    isRunning || hasActiveStalled || endCandidates.length === 0
      ? undefined
      : Math.max(...endCandidates);

  const view = annotationViewFor(orchestrator.projection, turn);
  const cleanedPrompt = cleanPromptText(turn.userPrompt);
  const stageTitle = nonEmpty(view.stageTitle);
  // 本地非外部任务主控（例如在常规仓库内运行的 Antigravity / Claude 主对话）
  // 绝不从单个子任务反向继承 externalTask，防止子任务 prompt 提及外部任务路径时
  // 把整个本地主控波次与工作区顶栏标签“夺舍”为外部任务。
  const orchestratorIsLocalNonExternal =
    orchestrator.externalTask === undefined &&
    parseExternalTaskWorkdirPath(orchestrator.cwd) === undefined;
  const waveTask =
    orchestrator.externalTask ??
    (orchestratorIsLocalNonExternal
      ? undefined
      : pickBestExternalTaskContext(entries.map((entry) => entry.session.externalTask)));
  const taskTitle = nonEmpty(waveTask?.title);
  const title =
    stageTitle ??
    (isGenericExternalTaskPromptSummary(cleanedPrompt) && taskTitle !== undefined
      ? clip(taskTitle, 60)
      : cleanedPrompt.length > 0
        ? clip(cleanedPrompt, MAX_WAVE_TITLE_CHARS)
        : `协作推进 ${childWorkers.length} 个子任务`);
  const summary = isRunning
    ? buildOrchestratorRunningSummary(childWorkers)
    : buildOrchestratorFinishedSummary(childWorkers);
  const decisionNote = entries
    .map((entry) => nonEmpty(entry.worker.decisionNote))
    .find((value): value is string => value !== undefined);
  const steeringGuidance = pickSteering(entries);
  const timeline = mergeTimelines(entries);
  const codeChanges = mergeCodeChanges(entries);
  const subagents = deduplicateSubagentsAgainstChildWorkers(mergeSubagents(entries), children);
  const currentStep = mergeCurrentStep(entries);
  const liveProgressNote = isRunning ? pickLiveProgressNote(entries) : undefined;
  const planSteps = pickPlanSteps(turn, entries);
  const deliveryReceipt = hasActiveStalled ? undefined : mergeDeliveryReceipts(entries);
  const stopAttribution = mergeStopAttribution(entries, isRunning, master);
  const orchAgentTypeByTurnId = new Map<string, string>();
  for (const entry of entries) {
    if (entry.turn !== undefined) {
      orchAgentTypeByTurnId.set(entry.turn.id, entry.session.agentType);
    }
  }
  const liveTelemetry = buildWaveLiveTelemetry(
    entries
      .map((entry) => entry.turn)
      .filter((entryTurn): entryTurn is TurnProjection => entryTurn !== undefined),
    {
      contextTurns: master.turn === undefined ? [] : [master.turn],
      agentType: orchestrator.agentType,
      ...(orchAgentTypeByTurnId.size === 0 ? {} : { agentTypeByTurnId: orchAgentTypeByTurnId }),
    },
  );
  const { activeGuardrail, activeAlertBanner } = resolveWaveGuardrailAndBanner(
    entries,
    isRunning,
    timeline,
    nowMs,
  );
  const health = resolveWaveHealth(
    isRunning,
    entries.filter((entry) => workerIsRunning(entry)).map((entry) => entry.worker.liveState),
    activeGuardrail,
    deliveryReceipt,
    stopAttribution,
    planSteps,
  );
  // 封面永远有值且干净（主控中文原话 -> 主控 promptSnippet -> 标题 -> 兜底）。
  const userPrompt =
    firstNonEmpty([
      cleanedPrompt,
      master.worker.promptSnippet,
      clip(title, MAX_PROMPT_SNIPPET_CHARS),
      `协作推进 ${childWorkers.length} 个子任务`,
    ]) ?? '协作推进任务';

  const primarySourcePath = validSourcePath(orchestrator.sourcePath);
  const waveId = `wave:orchestrated:${orchestrator.sessionId}:${turn.id}`;
  const topology = buildWaveTopology({
    waveId,
    entries,
    orchestratorSessionId: orchestrator.sessionId,
    orchestratorDeliveryReceipt: master.turn?.deliveryReceipt,
    inSessionSubagents: subagents,
    waveTitle: title,
    nowMs,
    ...(!isRunning && endedAt !== undefined ? { waveEndedAt: endedAt } : {}),
  });

  return {
    id: waveId,
    mode: 'parallel_wave',
    title,
    summary,
    hasAiNarrative: anyWorkerHasNarrative(entries.map((entry) => entry.worker)),
    ...(decisionNote === undefined ? {} : { decisionNote }),
    // 封面显示主控会话里用户自己写的中文原话。
    userPrompt,
    agentTypes: totals.agentTypes,
    startedAt,
    ...(endedAt === undefined ? {} : { endedAt }),
    isRunning,
    runningWorkerCount: counts.running,
    totalWorkerCount: childWorkers.length,
    health,
    evidenceLevel:
      deliveryReceipt?.verdict === 'verified_pass'
        ? 'verified_pass'
        : mergeEvidenceLevels(entries.map((entry) => entry.worker.evidenceLevel)),
    actionCount: totals.actionCount,
    mutationCount: totals.mutationCount,
    verifyPassCount: totals.verifyPassCount,
    verifyFailCount: totals.verifyFailCount,
    touchedFiles: totals.touchedFiles,
    inspectedFiles: totals.inspectedFiles,
    primarySessionId: orchestrator.sessionId,
    ...(primarySourcePath === undefined ? {} : { primarySourcePath }),
    primaryTurnId: turn.id,
    turnNumber: turn.turnIndex + 1,
    orchestratorAgentType: orchestrator.agentType,
    dominantPhase: dominantPhaseOf(turn),
    microSteps: master.worker.microSteps,
    cacheHit: entries.every((entry) => entry.worker.cacheHit === true),
    workers: [master.worker, ...childWorkers],
    ...(steeringGuidance === undefined ? {} : { steeringGuidance }),
    ...(timeline.length === 0 ? {} : { timeline }),
    ...(codeChanges.length === 0 ? {} : { codeChanges }),
    ...(subagents.length === 0 ? {} : { subagents }),
    ...currentStep,
    ...(activeAlertBanner === undefined ? {} : { activeAlertBanner }),
    ...(liveProgressNote === undefined ? {} : { liveProgressNote }),
    ...(planSteps === undefined ? {} : { planSteps }),
    ...(deliveryReceipt === undefined ? {} : { deliveryReceipt }),
    ...(activeGuardrail === undefined ? {} : { activeGuardrail }),
    ...(stopAttribution === undefined ? {} : { stopAttribution }),
    ...(liveTelemetry === undefined ? {} : { liveTelemetry }),
    ...(waveTask === undefined ? {} : { externalTask: waveTask }),
    ...(topology === undefined ? {} : { topology }),
  };
}

interface OrchestratorWavesResult {
  readonly waves: readonly WorkWave[];
  readonly claimedSessionIds: ReadonlySet<string>;
  readonly supersededStalledSessionIds: ReadonlySet<string>;
}

function shouldReplaceWindowWorkerEntry(
  existing: WorkerEntry,
  candidate: WorkerEntry,
): boolean {
  const existingRunning = workerIsRunning(existing);
  const candidateRunning = workerIsRunning(candidate);
  if (candidateRunning !== existingRunning) {
    return candidateRunning;
  }
  const existingStart = existing.turn?.startedAt ?? existing.worker.startedAt;
  const candidateStart = candidate.turn?.startedAt ?? candidate.worker.startedAt;
  if (candidateStart !== existingStart) {
    return candidateStart > existingStart;
  }
  return (candidate.turn?.turnIndex ?? -1) > (existing.turn?.turnIndex ?? -1);
}

/** 收集所有主控的有效 Turn 窗口，把子任务（含多轮复用子代理的各轮）各归各轮；没被认领的会话交回调用方。 */
function buildOrchestratorWaves(
  orchestrators: readonly WorkWaveSessionInput[],
  workers: readonly WorkWaveSessionInput[],
  sessionById: ReadonlyMap<string, WorkWaveSessionInput>,
  nowMs?: number,
): OrchestratorWavesResult {
  const linkedOrchestratorIds = new Set<string>();
  for (const worker of workers) {
    const parentId = resolveRootParentId(worker, sessionById);
    if (parentId !== undefined) {
      linkedOrchestratorIds.add(parentId);
    }
  }
  const windows: OrchestratorWindow[] = [];
  const placeholderWaves: WorkWave[] = [];
  for (const orchestrator of orchestrators) {
    const plan = planOrchestrator(orchestrator, linkedOrchestratorIds.has(orchestrator.sessionId));
    windows.push(...plan.windows);
    if (plan.placeholderRunning) {
      placeholderWaves.push(buildOrchestratorPlaceholderWave(orchestrator, nowMs));
    }
  }

  const childrenByWindow = new Map<OrchestratorWindow, WorkerEntry[]>();
  const claimed = new Set<string>();
  const attachWorkerEntry = (window: OrchestratorWindow, entry: WorkerEntry): void => {
    const bucket = childrenByWindow.get(window);
    if (bucket === undefined) {
      childrenByWindow.set(window, [entry]);
      return;
    }
    const existingIndex = bucket.findIndex(
      (item) => item.session.sessionId === entry.session.sessionId,
    );
    if (existingIndex < 0) {
      bucket.push(entry);
      return;
    }
    const existing = bucket[existingIndex];
    if (existing !== undefined && shouldReplaceWindowWorkerEntry(existing, entry)) {
      bucket[existingIndex] = entry;
    }
  };

  const hasNewerRunningSiblingWindow = (excludedWindow: OrchestratorWindow): boolean =>
    windows.some(
      (candidate) =>
        candidate !== excludedWindow &&
        candidate.orchestrator.sessionId === excludedWindow.orchestrator.sessionId &&
        candidate.start >= excludedWindow.start &&
        windowIsRunning(candidate),
    );

  const latestWindowStartByOrch = new Map<string, number>();
  for (const window of windows) {
    const prev = latestWindowStartByOrch.get(window.orchestrator.sessionId);
    if (prev === undefined || window.start > prev) {
      latestWindowStartByOrch.set(window.orchestrator.sessionId, window.start);
    }
  }
  const supersededStalledSessionIds = new Set<string>();

  for (const worker of workers) {
    const isStoppedByState = worker.liveState === 'aborted' || worker.liveState === 'stalled';
    const workerTurns = validTurnsOf(worker, false);
    if (workerTurns.length > 1) {
      let anyMatched = false;
      const latestTurnId = workerTurns[workerTurns.length - 1]?.id;
      for (const childTurn of workerTurns) {
        const turnRunning =
          !isStoppedByState &&
          (childTurn.isRunning ||
            (childTurn.id === latestTurnId && isRunningState(worker.liveState)));
        const turnEnd =
          childTurn.endedAt ?? (turnRunning ? worker.lastActivityAt : childTurn.startedAt);
        let window = pickWindowForTurnStart(
          worker,
          childTurn.startedAt,
          turnEnd,
          windows,
          turnRunning,
          sessionById,
        );
        let reassignedFromHistorical = false;
        if (
          turnRunning &&
          window !== undefined &&
          !windowIsRunning(window) &&
          (worker.lastActivityAt > window.matchEnd || hasNewerRunningSiblingWindow(window))
        ) {
          const activityWindow = pickLatestActiveWindowForActivity(
            worker,
            worker.lastActivityAt,
            windows,
            window,
            sessionById,
          );
          if (activityWindow !== undefined) {
            window = activityWindow;
            reassignedFromHistorical = true;
          }
        }
        if (window === undefined) {
          continue;
        }
        const builtWorker = buildWorker(worker, childTurn, nowMs);
        const normalizedWorker =
          reassignedFromHistorical && builtWorker.startedAt < window.start
            ? { ...builtWorker, startedAt: window.start }
            : builtWorker;
        attachWorkerEntry(window, {
          session: worker,
          turn: childTurn,
          worker: normalizedWorker,
        });
        anyMatched = true;
      }
      if (anyMatched) {
        claimed.add(worker.sessionId);
      } else {
        const parentId = resolveRootParentId(worker, sessionById);
        const latestOrchStart = parentId === undefined ? undefined : latestWindowStartByOrch.get(parentId);
        if (
          worker.liveState === 'stalled' &&
          latestOrchStart !== undefined &&
          worker.lastActivityAt < latestOrchStart
        ) {
          supersededStalledSessionIds.add(worker.sessionId);
        }
      }
      continue;
    }

    const onlyTurn = workerTurns[0];
    const workerRunning =
      !isStoppedByState && ((onlyTurn?.isRunning ?? false) || isRunningState(worker.liveState));
    const matchStart = onlyTurn !== undefined ? onlyTurn.startedAt : worker.lastActivityAt;
    const matchEnd =
      onlyTurn !== undefined
        ? (onlyTurn.endedAt ?? (workerRunning ? worker.lastActivityAt : onlyTurn.startedAt))
        : worker.lastActivityAt;

    let window = pickWindowForTurnStart(
      worker,
      matchStart,
      matchEnd,
      windows,
      workerRunning,
      sessionById,
    );
    let reassignedFromHistorical = false;
    if (
      onlyTurn !== undefined &&
      workerRunning &&
      window !== undefined &&
      !windowIsRunning(window) &&
      (worker.lastActivityAt > window.matchEnd || hasNewerRunningSiblingWindow(window))
    ) {
      const activityWindow = pickLatestActiveWindowForActivity(
        worker,
        worker.lastActivityAt,
        windows,
        window,
        sessionById,
      );
      if (activityWindow !== undefined) {
        window = activityWindow;
        reassignedFromHistorical = true;
      }
    }
    if (window === undefined) {
      const parentId = resolveRootParentId(worker, sessionById);
      const latestOrchStart = parentId === undefined ? undefined : latestWindowStartByOrch.get(parentId);
      if (
        worker.liveState === 'stalled' &&
        latestOrchStart !== undefined &&
        worker.lastActivityAt < latestOrchStart
      ) {
        supersededStalledSessionIds.add(worker.sessionId);
      }
      continue;
    }

    const resolvedTurn = onlyTurn ?? childTurnForWindow(worker, window);
    const builtWorker = buildWorker(worker, resolvedTurn, nowMs);
    const normalizedWorker =
      reassignedFromHistorical && builtWorker.startedAt < window.start
        ? { ...builtWorker, startedAt: window.start }
        : builtWorker;
    attachWorkerEntry(window, {
      session: worker,
      turn: resolvedTurn,
      worker: normalizedWorker,
    });
    claimed.add(worker.sessionId);
  }

  const waves: WorkWave[] = [...placeholderWaves];
  for (const window of windows) {
    waves.push(buildOrchestratedWave(window, childrenByWindow.get(window) ?? [], nowMs));
  }
  return { waves, claimedSessionIds: claimed, supersededStalledSessionIds };
}

// ---------------------------------------------------------------------------
// Workspace 构建
// ---------------------------------------------------------------------------

/** 会话优先级：在跑的优先，其次最近活动时间倒序（稳定去重键）。 */
function compareSessionPriority(left: WorkWaveSessionInput, right: WorkWaveSessionInput): number {
  const leftRunning = isRunningState(left.liveState);
  const rightRunning = isRunningState(right.liveState);
  if (leftRunning !== rightRunning) {
    return leftRunning ? -1 : 1;
  }
  if (right.lastActivityAt !== left.lastActivityAt) {
    return right.lastActivityAt - left.lastActivityAt;
  }
  return left.sessionId.localeCompare(right.sessionId);
}

function primarySessionOf(sessions: readonly WorkWaveSessionInput[]): WorkWaveSessionInput {
  const ordered = [...sessions].sort(compareSessionPriority);
  return ordered[0] as WorkWaveSessionInput;
}

/** 横幅紧急度：卡住 > 等用户 > 红色告警（仅用于工作区挑最该冒的那一条）。 */
function bannerPriorityOf(wave: WorkWave): number {
  let priority = 0;
  for (const worker of wave.workers) {
    if (worker.liveState === 'stalled') {
      priority = Math.max(priority, 4);
    } else if (worker.liveState === 'waiting_user') {
      priority = Math.max(priority, 3);
    }
  }
  if (wave.health === 'alert') {
    priority = Math.max(priority, 2);
  }
  return priority;
}

/** 工作区级主动冒泡横幅：优先运行中波次，运行中没告警时看最新波次是否还是 red。 */
function pickWorkspaceBanner(waves: readonly WorkWave[]): string | undefined {
  const candidates = waves.filter((wave) => nonEmpty(wave.activeAlertBanner) !== undefined);
  candidates.sort((left, right) => {
    const leftPriority = bannerPriorityOf(left);
    const rightPriority = bannerPriorityOf(right);
    if (rightPriority !== leftPriority) {
      return rightPriority - leftPriority;
    }
    if (right.startedAt !== left.startedAt) {
      return right.startedAt - left.startedAt;
    }
    return left.id.localeCompare(right.id);
  });
  return nonEmpty(candidates[0]?.activeAlertBanner);
}

/**
 * 活跃 worker 数（灵动岛右耳的 ×N）：
 *  - 主从协作波次：只数在跑的子任务（AGY 等 2 个 Pi => 2）；只有主控在跑 => 1；
 *  - 其它波次：保持既有口径（按会话去重数在跑的 worker）。
 */
function countActiveWorkers(waves: readonly WorkWave[]): number {
  const running = new Set<string>();
  let total = 0;
  for (const wave of waves) {
    const orchestrated = wave.orchestratorAgentType !== undefined && wave.mode === 'parallel_wave';
    if (orchestrated) {
      let runningChildren = 0;
      for (const worker of wave.workers) {
        if (worker.role !== 'worker') {
          continue;
        }
        if (worker.isRunning || isRunningState(worker.liveState)) {
          running.add(worker.sessionId);
          runningChildren += 1;
        }
      }
      if (runningChildren > 0) {
        total += runningChildren;
      } else if (wave.isRunning) {
        // 主控在跑、子任务还没起来：右耳不显示 ×N，左耳正常跳 Gemini。
        total += 1;
      }
      continue;
    }
    for (const worker of wave.workers) {
      if (!worker.isRunning && !isRunningState(worker.liveState)) {
        continue;
      }
      if (running.has(worker.sessionId)) {
        continue;
      }
      running.add(worker.sessionId);
      total += 1;
    }
  }
  if (total === 0 && waves.some((wave) => wave.isRunning)) {
    return 1;
  }
  return total;
}

function lookupByCwd<T>(
  map: ReadonlyMap<string, T> | undefined,
  cwd: string,
  workspaceId: string,
): T | undefined {
  if (map === undefined || map.size === 0) {
    return undefined;
  }
  const direct = map.get(cwd) ?? map.get(workspaceId);
  if (direct !== undefined) {
    return direct;
  }
  const normCwd = normalizeCwdKey(cwd);
  const normId = normalizeCwdKey(workspaceId);
  const normalizedDirect =
    (normCwd.length > 0 ? map.get(normCwd) : undefined) ??
    (normId.length > 0 ? map.get(normId) : undefined);
  if (normalizedDirect !== undefined) {
    return normalizedDirect;
  }
  for (const [key, value] of map) {
    const normKey = normalizeCwdKey(key);
    if (normKey.length === 0) {
      continue;
    }
    if (normKey === normCwd || normKey === normId) {
      return value;
    }
  }
  return undefined;
}

function lookupWaveByCwdWithFallback<T>(
  map: ReadonlyMap<string, T> | undefined,
  primaryCwd: string,
  fallbackCwd: string,
  workspaceId: string,
): { readonly value: T; readonly cwd: string } | undefined {
  const primary = lookupByCwd(map, primaryCwd, workspaceId);
  if (primary !== undefined) {
    return { value: primary, cwd: primaryCwd };
  }
  if (normalizeCwdKey(fallbackCwd) !== normalizeCwdKey(primaryCwd)) {
    const fallback = lookupByCwd(map, fallbackCwd, workspaceId);
    if (fallback !== undefined) {
      return { value: fallback, cwd: fallbackCwd };
    }
  }
  return undefined;
}

function isWaveActivelyStalled(wave: WorkWave): boolean {
  if (!wave.isRunning && wave.endedAt !== undefined) {
    return false;
  }
  return (
    wave.activeGuardrail?.code === 'stalled' ||
    wave.workers.some((worker) => worker.liveState === 'stalled')
  );
}

/** 收口残留的 running/stalled worker 行，清理停滞诊断与纠偏提示。 */
function settleWorkerSummary(
  worker: WaveWorkerSummary,
  fallbackEndedAt: number,
): WaveWorkerSummary {
  if (!worker.isRunning && worker.liveState !== 'stalled') {
    return worker;
  }
  const {
    stalledDetail: _stalledDetail,
    stalledActionability: _stalledActionability,
    steeringGuidance: _steeringGuidance,
    ...settled
  } = worker;
  return {
    ...settled,
    liveState: (worker.liveState === 'stalled' ? 'aborted' : 'idle') as LifecycleState,
    isRunning: false,
    endedAt: settled.endedAt ?? fallbackEndedAt,
  };
}

function waveLastActivityAt(
  wave: WorkWave,
  sessionById?: ReadonlyMap<string, WorkWaveSessionInput>,
): number {
  let latest = Math.max(wave.startedAt, wave.endedAt ?? 0, wave.currentStepStartedAt ?? 0);
  for (const worker of wave.workers) {
    latest = Math.max(
      latest,
      worker.startedAt,
      worker.endedAt ?? 0,
      sessionById?.get(worker.sessionId)?.lastActivityAt ?? 0,
    );
  }
  return latest;
}

function buildWaveActivityRankMap(
  waves: readonly WorkWave[],
  sessionById?: ReadonlyMap<string, WorkWaveSessionInput>,
): ReadonlyMap<WorkWave, number> {
  let maxFinishedBoundaryAll = 0;
  const maxFinishedBoundaryBySubIssue = new Map<string, number>();

  for (const wave of waves) {
    if (wave.isRunning || isWaveActivelyStalled(wave)) {
      continue;
    }
    const boundary = wave.endedAt ?? wave.startedAt;
    if (boundary > maxFinishedBoundaryAll) {
      maxFinishedBoundaryAll = boundary;
    }
    const subIssueKey = waveExternalTaskSubIssueKey(wave);
    if (subIssueKey !== undefined) {
      const prev = maxFinishedBoundaryBySubIssue.get(subIssueKey) ?? 0;
      if (boundary > prev) {
        maxFinishedBoundaryBySubIssue.set(subIssueKey, boundary);
      }
    }
  }

  const rankByWave = new Map<WorkWave, number>();
  for (const wave of waves) {
    if (wave.isRunning) {
      rankByWave.set(wave, 2);
      continue;
    }
    if (isWaveActivelyStalled(wave)) {
      const subIssueKey = waveExternalTaskSubIssueKey(wave);
      const boundary =
        subIssueKey !== undefined
          ? (maxFinishedBoundaryBySubIssue.get(subIssueKey) ?? 0)
          : maxFinishedBoundaryAll;
      rankByWave.set(wave, waveLastActivityAt(wave, sessionById) >= boundary ? 1 : 0);
      continue;
    }
    rankByWave.set(wave, 0);
  }
  return rankByWave;
}

function compareWaves(
  left: WorkWave,
  right: WorkWave,
  rankByWave?: ReadonlyMap<WorkWave, number>,
): number {
  const leftRank = rankByWave?.get(left) ?? (left.isRunning ? 2 : 0);
  const rightRank = rankByWave?.get(right) ?? (right.isRunning ? 2 : 0);
  if (leftRank !== rightRank) {
    return rightRank - leftRank;
  }
  if (right.startedAt !== left.startedAt) {
    return right.startedAt - left.startedAt;
  }
  if (right.totalWorkerCount !== left.totalWorkerCount) {
    return right.totalWorkerCount - left.totalWorkerCount;
  }
  return left.id.localeCompare(right.id);
}

function waveExternalTaskSubIssueKey(wave: WorkWave): string | undefined {
  return nonEmpty(wave.externalTask?.issueId) ?? nonEmpty(wave.externalTask?.identifier);
}

/**
 * 外部任务工作区波次公平裁剪：
 * 保留所有运行中波次，确保每个不同子 Issue 至少保留最新 2 条波次，剩余名额按全局排序补齐。
 */
function trimExternalTaskWaves(
  waves: readonly WorkWave[],
  maxWaves: number,
  rankByWave?: ReadonlyMap<WorkWave, number>,
): WorkWave[] {
  const distinctIssues = new Set<string>();
  for (const wave of waves) {
    const key = waveExternalTaskSubIssueKey(wave);
    if (key !== undefined) {
      distinctIssues.add(key);
    }
  }
  const cap = Math.min(16, Math.max(maxWaves, distinctIssues.size * 2));
  const keptIndices = new Set<number>();
  const issueCounts = new Map<string, number>();

  for (let i = 0; i < waves.length; i += 1) {
    const wave = waves[i]!;
    const isProtected =
      wave.isRunning ||
      (rankByWave !== undefined ? rankByWave.get(wave) === 1 : isWaveActivelyStalled(wave));
    if (!isProtected) {
      continue;
    }
    keptIndices.add(i);
    const key = waveExternalTaskSubIssueKey(wave);
    if (key !== undefined) {
      issueCounts.set(key, (issueCounts.get(key) ?? 0) + 1);
    }
  }

  for (const targetMin of [1, 2]) {
    for (let i = 0; i < waves.length; i += 1) {
      if (keptIndices.size >= cap) {
        break;
      }
      if (keptIndices.has(i)) {
        continue;
      }
      const wave = waves[i]!;
      const key = waveExternalTaskSubIssueKey(wave);
      if (key === undefined) {
        continue;
      }
      const currentCount = issueCounts.get(key) ?? 0;
      if (currentCount < targetMin) {
        keptIndices.add(i);
        issueCounts.set(key, currentCount + 1);
      }
    }
  }

  for (let i = 0; i < waves.length && keptIndices.size < cap; i += 1) {
    keptIndices.add(i);
  }

  return waves
    .filter((_, index) => keptIndices.has(index))
    .sort((left, right) => compareWaves(left, right, rankByWave));
}

function settleSupersededSameSessionWaves(waves: readonly WorkWave[]): WorkWave[] {
  const latestStartedAtByPrimary = new Map<string, number>();
  for (const wave of waves) {
    const prev = latestStartedAtByPrimary.get(wave.primarySessionId);
    if (prev === undefined || wave.startedAt > prev) {
      latestStartedAtByPrimary.set(wave.primarySessionId, wave.startedAt);
    }
  }
  const seenRunningPrimaryIds = new Set<string>();
  const seenPrimaryIds = new Set<string>();
  return waves.map((wave) => {
    const isFirstForPrimary = !seenPrimaryIds.has(wave.primarySessionId);
    seenPrimaryIds.add(wave.primarySessionId);
    const hasNewerWaveForPrimary =
      (latestStartedAtByPrimary.get(wave.primarySessionId) ?? wave.startedAt) > wave.startedAt;
    const shouldSettleRunning =
      wave.isRunning && seenRunningPrimaryIds.has(wave.primarySessionId);
    if (wave.isRunning) {
      seenRunningPrimaryIds.add(wave.primarySessionId);
    }
    const shouldSettleSupersededStalled =
      !wave.isRunning &&
      isWaveActivelyStalled(wave) &&
      (!isFirstForPrimary || hasNewerWaveForPrimary);
    if (!shouldSettleRunning && !shouldSettleSupersededStalled) {
      return wave;
    }
    const settledWorkers = wave.workers.map((worker) =>
      settleWorkerSummary(worker, wave.startedAt),
    );
    const endedAt =
      wave.endedAt ??
      Math.max(
        wave.startedAt,
        ...settledWorkers
          .map((worker) => worker.endedAt)
          .filter((value): value is number => typeof value === 'number'),
      );
    const {
      activeGuardrail: _activeGuardrail,
      activeAlertBanner: _activeAlertBanner,
      steeringGuidance: _steeringGuidance,
      currentStepStartedAt: _currentStepStartedAt,
      currentStepLabel: _currentStepLabel,
      liveProgressNote: _liveProgressNote,
      ...restWave
    } = wave;
    return {
      ...restWave,
      isRunning: false,
      runningWorkerCount: 0,
      endedAt,
      workers: settledWorkers,
      health: resolveWaveHealth(false, [], undefined, wave.deliveryReceipt, wave.stopAttribution),
    };
  });
}

const MAX_CHECKPOINT_ROLLBACK_FILES = 50;

function normalizeCheckpointRollbackPath(rawPath: string, cwd?: string): string | undefined {
  let cleaned = rawPath.replace(/\\/gu, '/').replace(/\/+/gu, '/').trim();
  if (cleaned.length === 0) {
    return undefined;
  }
  const normCwd = cwd !== undefined ? normalizeCwdKey(cwd) : '';
  if (normCwd.length > 0) {
    const prefix = normCwd === '/' ? '/' : `${normCwd}/`;
    if (cleaned.startsWith(prefix)) {
      cleaned = cleaned.slice(prefix.length);
    }
  }
  cleaned = cleaned.replace(/^(?:\.\/)+/u, '').replace(/\/+$/u, '');
  if (cleaned.length === 0 || cleaned === '.') {
    return undefined;
  }
  return cleaned;
}

/**
 * Pure domain reconciliation attaching P6 wave rollback checkpoint metadata onto `WorkWave`.
 */
export function reconcileWaveWithCheckpoint(
  wave: WorkWave,
  input: WorkspaceCheckpointInput | undefined,
  cwd?: string,
): WorkWave {
  if (input === undefined || input.waveId !== wave.id) {
    return wave;
  }

  const rawPaths = [
    ...(wave.codeChanges?.map((change) => change.path) ?? []),
    ...wave.touchedFiles,
  ];

  const waveRollbackFiles: string[] = [];
  const seenWaveFiles = new Set<string>();
  for (const rawPath of rawPaths) {
    const normalized = normalizeCheckpointRollbackPath(rawPath, cwd);
    if (normalized !== undefined && !seenWaveFiles.has(normalized)) {
      seenWaveFiles.add(normalized);
      if (waveRollbackFiles.length < MAX_CHECKPOINT_ROLLBACK_FILES) {
        waveRollbackFiles.push(normalized);
      }
    }
  }

  let checkpoint: WaveCheckpointInfo;
  if (input.checkpoint.status === 'ready' || input.checkpoint.status === 'undone') {
    const mergedFiles =
      waveRollbackFiles.length > 0
        ? waveRollbackFiles
        : input.checkpoint.rollbackFiles.slice(0, MAX_CHECKPOINT_ROLLBACK_FILES);
    const totalRollbackFileCount =
      seenWaveFiles.size > 0
        ? seenWaveFiles.size
        : Math.max(input.checkpoint.rollbackFileCount, input.checkpoint.rollbackFiles.length);
    checkpoint = {
      ...input.checkpoint,
      rollbackFiles: mergedFiles,
      rollbackFileCount: totalRollbackFileCount,
    };
  } else {
    checkpoint = input.checkpoint;
  }

  return {
    ...wave,
    checkpoint,
  };
}

const NETWORK_CONGESTION_RECENT_WINDOW_MS = 30 * 60 * 1000;

function isLightweightSessionWithSlowLatency(
  session: WorkWaveSessionInput,
  referenceNowMs: number | undefined,
): boolean {
  const telemetry = session.projection.hygieneTelemetry;
  if (telemetry === undefined) {
    return false;
  }
  const isActiveOrRecent =
    isRunningState(session.liveState) ||
    referenceNowMs === undefined ||
    !Number.isFinite(session.lastActivityAt) ||
    Math.abs(referenceNowMs - session.lastActivityAt) <= NETWORK_CONGESTION_RECENT_WINDOW_MS;
  if (!isActiveOrRecent) {
    return false;
  }
  const isLightweight =
    (telemetry.latestContextTokens ?? 0) < 80_000 &&
    (telemetry.activeWindowImageCount ?? 0) < 4 &&
    (telemetry.recentCacheHitRatio ?? 1) >= 0.60;
  if (!isLightweight) {
    return false;
  }
  return (
    telemetry.latencySampleCount >= 4 &&
    (telemetry.recentMedianLatencyMs ?? 0) >= 8_000 &&
    (telemetry.latencyDegradationRatio ?? 0) >= 2.0
  );
}

function detectGlobalNetworkCongestion(
  allSessions: readonly WorkWaveSessionInput[],
  targetSessionId: string,
  referenceNowMs: number | undefined,
): boolean {
  return allSessions.some(
    (session) =>
      session.sessionId !== targetSessionId &&
      isLightweightSessionWithSlowLatency(session, referenceNowMs),
  );
}

function buildWorkspaceSummary(
  workspaceId: string,
  sessions: readonly WorkWaveSessionInput[],
  waveGapMs: number,
  maxWaves: number,
  gitTruthByCwd?: ReadonlyMap<string, WorkspaceGitInput>,
  policyEvaluationByCwd?: ReadonlyMap<string, WorkspacePolicyEvaluation>,
  historicalTrapByCwd?: ReadonlyMap<string, WorkspaceHistoricalTrapInput>,
  nowMs?: number,
  sessionFootprintBySessionId?: ReadonlyMap<string, SessionDiskFootprint>,
  silentRiskInputByCwd?: ReadonlyMap<string, WorkspaceSilentRiskInput>,
  checkpointInputByCwd?: ReadonlyMap<string, WorkspaceCheckpointInput>,
  pendingSteeringByCwd?: ReadonlyMap<string, PendingHeadlessSteeringSummary>,
  allSessions: readonly WorkWaveSessionInput[] = sessions,
  checkpointInputByWaveId?: ReadonlyMap<string, WorkspaceCheckpointInput>,
  pendingSteeringBySessionId?: ReadonlyMap<string, PendingHeadlessSteeringSummary>,
  coldCacheAlertEnabled?: boolean,
  hygieneSuppressionMap?: ReadonlyMap<string, SessionHygieneSuppressionInput>,
  autoCompactReceiptByWaveId?: ReadonlyMap<string, AutoCompactReceipt>,
  autoCompactReceiptBySessionId?: ReadonlyMap<string, AutoCompactReceipt>,
  contextBudgetBySessionId?: ReadonlyMap<string, ResolvedContextBudget>,
  autoCompactStatusBySessionId?: ReadonlyMap<string, SessionAutoCompactStatus>,
  checklistOverlayBySessionId?: ReadonlyMap<string, ChecklistSessionOverlay>,
  cacheKeepaliveContextBySessionId?: ReadonlyMap<string, SessionHygieneCacheKeepaliveContext>,
): WorkspaceSummary {
  const isExternalTaskGroup =
    isExternalTaskWorkspaceId(workspaceId) ||
    sessions.some(
      (session) =>
        session.externalTask !== undefined || parseExternalTaskWorkdirPath(session.cwd) !== undefined,
    );
  const sessionById = new Map<string, WorkWaveSessionInput>(
    sessions.map((session) => [session.sessionId, session]),
  );
  const parentIdsWithChildren = new Set<string>();
  for (const session of sessions) {
    const rootParentId = resolveRootParentId(session, sessionById);
    if (rootParentId !== undefined) {
      parentIdsWithChildren.add(rootParentId);
    }
  }
  const isOrchestrator = (session: WorkWaveSessionInput): boolean =>
    nonEmpty(session.parentSessionId) === undefined &&
    (isOrchestratorAgent(session.agentType) ||
      (!isExternalTaskGroup && parentIdsWithChildren.has(session.sessionId)));
  const orchestrators = sessions.filter(isOrchestrator).sort(compareSessionPriority);
  const workers = sessions.filter((session) => !isOrchestrator(session));

  const waves: WorkWave[] = [];
  if (orchestrators.length === 0) {
    if (isExternalTaskGroup) {
      const subIssueBuckets = new Map<string, WorkWaveSessionInput[]>();
      for (const session of sessions) {
        const key = externalTaskSubIssueKey(session);
        const bucket = subIssueBuckets.get(key);
        if (bucket === undefined) {
          subIssueBuckets.set(key, [session]);
        } else {
          bucket.push(session);
        }
      }
      for (const subIssueSessions of subIssueBuckets.values()) {
        for (const workdirBucket of bucketExternalTaskSubIssueByWorkdir(subIssueSessions)) {
          for (const cluster of clusterByTime(workdirBucket, waveGapMs)) {
            waves.push(...buildWavesForCluster(cluster, maxWaves, nowMs));
          }
        }
      }
    } else {
      // 没有任何主控：完全走既有路径，零改动风险。
      for (const cluster of clusterByTime(sessions, waveGapMs)) {
        waves.push(...buildWavesForCluster(cluster, maxWaves, nowMs));
      }
    }
  } else {
    // 有主控：波次宿主是主控的单轮 Turn，只收编落在该 Turn 时间窗内的子任务。
    const orchestrated = buildOrchestratorWaves(orchestrators, workers, sessionById, nowMs);
    waves.push(...orchestrated.waves);
    // 没被任何主控 Turn 认领的（独立跑的 Pi）照常聚类，绝不吞并；
    // 但已明确早于主控新 Turn 停滞的旧子任务，按已终止收口以免孤立标红。
    const remaining = workers
      .filter((worker) => !orchestrated.claimedSessionIds.has(worker.sessionId))
      .map((worker) => {
        if (!orchestrated.supersededStalledSessionIds.has(worker.sessionId)) {
          return worker;
        }
        return {
          ...worker,
          liveState: 'aborted' as const,
          projection: {
            ...worker.projection,
            lifecycleState: 'aborted' as const,
            turns: worker.projection.turns.map((turn) =>
              turn.isRunning
                ? { ...turn, isRunning: false, endedAt: turn.endedAt ?? worker.lastActivityAt }
                : turn,
            ),
          },
        };
      });
    for (const cluster of clusterByTime(remaining, waveGapMs)) {
      waves.push(...buildWavesForCluster(cluster, maxWaves, nowMs));
    }
  }
  const initialRankByWave = buildWaveActivityRankMap(waves, sessionById);
  waves.sort((left, right) => compareWaves(left, right, initialRankByWave));
  const settledWaves = settleSupersededSameSessionWaves(waves);
  const settledRankByWave = buildWaveActivityRankMap(settledWaves, sessionById);
  settledWaves.sort((left, right) => compareWaves(left, right, settledRankByWave));

  const trimmedWaves = isExternalTaskGroup
    ? trimExternalTaskWaves(settledWaves, maxWaves, settledRankByWave)
    : settledWaves.slice(0, maxWaves);
  const initialRunningWaves = trimmedWaves.filter((wave) => wave.isRunning);
  const primary = primarySessionOf(sessions);
  const workspaceOwner =
    normalizeWorkspaceId(primary.cwd, primary.sessionId) === workspaceId
      ? primary
      : (orchestrators.find(
          (session) => normalizeWorkspaceId(session.cwd, session.sessionId) === workspaceId,
        ) ??
        sessions.find(
          (session) => normalizeWorkspaceId(session.cwd, session.sessionId) === workspaceId,
        ) ??
        primary);

  const sessionCwdById = new Map<string, string>(
    sessions.map((session) => [session.sessionId, session.cwd]),
  );
  const sessionAgentTypeById = new Map<string, string>(
    sessions.map((session) => [session.sessionId, session.agentType]),
  );

  const conflictParticipants: ConflictParticipant[] = [];
  for (const wave of initialRunningWaves) {
    for (const worker of wave.workers) {
      const workerCwd = sessionCwdById.get(worker.sessionId);
      conflictParticipants.push({
        sessionId: worker.sessionId,
        label: conflictParticipantLabel(worker),
        isRunning: worker.isRunning || isRunningState(worker.liveState),
        mutatedFiles: worker.touchedFiles,
        ...(worker.parentSessionId === undefined ? {} : { parentSessionId: worker.parentSessionId }),
        startedAt: worker.startedAt,
        ...(workerCwd === undefined ? {} : { cwd: workerCwd }),
        ...(worker.fileLastMutatedAt === undefined
          ? {}
          : { fileLastMutatedAt: worker.fileLastMutatedAt }),
      });
    }
  }
  const workspaceConflicts = detectFileConflicts(conflictParticipants, workspaceOwner.cwd);
  const workspaceConflictGuardrail = buildFileConflictGuardrail(workspaceConflicts);

  const enrichedWaves: WorkWave[] = trimmedWaves.map((wave) => {
    if (!wave.isRunning) {
      const waveCwd =
        nonEmpty(sessionCwdById.get(wave.primarySessionId)) ?? nonEmpty(workspaceOwner.cwd);
      const handoffSummary = buildWaveHandoffSummary(
        wave,
        waveCwd === undefined ? undefined : { workspaceCwd: waveCwd },
      );
      return handoffSummary === undefined ? wave : { ...wave, handoffSummary };
    }
    if (workspaceConflicts.length === 0) {
      return wave;
    }
    const waveSessionIds = new Set(wave.workers.map((worker) => worker.sessionId));
    const waveConflicts = workspaceConflicts.filter((conflict) =>
      conflict.sessionIds.some((id) => waveSessionIds.has(id)),
    );
    if (waveConflicts.length === 0) {
      return wave;
    }
    const waveConflictGuardrail = buildFileConflictGuardrail(waveConflicts)!;
    const shouldElevateGuardrail =
      wave.activeGuardrail === undefined ||
      GUARDRAIL_PRIORITY[waveConflictGuardrail.code] >
        GUARDRAIL_PRIORITY[wave.activeGuardrail.code];
    const activeGuardrail = shouldElevateGuardrail
      ? waveConflictGuardrail
      : wave.activeGuardrail;
    const hasStalledWorker = wave.workers.some((worker) => worker.liveState === 'stalled');
    const activeAlertBanner = hasStalledWorker
      ? wave.activeAlertBanner
      : waveConflictGuardrail.reason;
    const nextTopology =
      wave.topology !== undefined && waveConflicts.length > 0
        ? refreshTopologyFileConflicts(
            wave.topology,
            waveConflicts,
            buildTargetedRemediationPrompt,
            wave.title,
          )
        : wave.topology;
    return {
      ...wave,
      health: 'alert',
      fileConflicts: waveConflicts,
      ...(nextTopology === undefined ? {} : { topology: nextTopology }),
      ...(activeGuardrail === undefined ? {} : { activeGuardrail }),
      ...(activeAlertBanner === undefined ? {} : { activeAlertBanner }),
    };
  });

interface WaveExternalRepoRef {
  readonly repoDir: string;
  hasWriteCommand: boolean;
  readonly mentionedBasenames: Set<string>;
}

function collectWaveExternalRepoRefs(
  wave: WorkWave,
  sessionById: ReadonlyMap<string, WorkWaveSessionInput>,
  waveCwd: string,
  workspaceOwnerCwd: string,
): WaveExternalRepoRef[] {
  const normWaveCwd = normalizeCwdKey(waveCwd);
  const normOwnerCwd = normalizeCwdKey(workspaceOwnerCwd);
  const byRepo = new Map<string, WaveExternalRepoRef>();
  const sharedMentionedBasenames = new Set<string>();

  const recordRepo = (repoDir: string, hasWrite: boolean): void => {
    const normRepo = normalizeCwdKey(repoDir);
    if (normRepo.length === 0 || normRepo === normWaveCwd || normRepo === normOwnerCwd) {
      return;
    }
    const existing = byRepo.get(normRepo);
    if (existing === undefined) {
      byRepo.set(normRepo, {
        repoDir: normRepo,
        hasWriteCommand: hasWrite,
        mentionedBasenames: new Set<string>(),
      });
    } else if (hasWrite) {
      existing.hasWriteCommand = true;
    }
  };

  const matchedTurns: TurnProjection[] = [];
  const seenTurnKeys = new Set<string>();
  const pushTurn = (sessionId: string, turnId: string | undefined, allowSingleFallback: boolean): void => {
    const session = sessionById.get(sessionId);
    if (session === undefined) {
      return;
    }
    const turns = session.projection.turns;
    let turn: TurnProjection | undefined;
    if (turnId !== undefined) {
      turn = turns.find((item) => item.id === turnId);
    } else if (allowSingleFallback && turns.length > 0) {
      turn = turns[turns.length - 1];
    }
    if (turn === undefined) {
      return;
    }
    const key = `${sessionId}::${turn.id}`;
    if (seenTurnKeys.has(key)) {
      return;
    }
    seenTurnKeys.add(key);
    matchedTurns.push(turn);
  };

  pushTurn(wave.primarySessionId, wave.primaryTurnId, false);
  for (const worker of wave.workers) {
    pushTurn(worker.sessionId, worker.turnId, wave.mode === 'parallel_wave');
  }

  for (const turn of matchedTurns) {
    const refs = turn.referencedRepos;
    if (refs === undefined || refs.length === 0) {
      continue;
    }
    for (const ref of refs) {
      recordRepo(ref.repoDir, ref.hasWriteCommand);
    }
    for (const name of turn.commandMentionedBasenames ?? []) {
      sharedMentionedBasenames.add(name);
    }
  }

  const passedVerifyCommands = wave.deliveryReceipt?.passedVerifyCommands;
  if (passedVerifyCommands !== undefined && passedVerifyCommands.length > 0) {
    const verifyRefs = extractCommandReferencedRepos(passedVerifyCommands);
    for (const ref of verifyRefs) {
      recordRepo(ref.repoDir, ref.hasWriteCommand);
    }
    if (verifyRefs.length > 0) {
      for (const name of extractCommandMentionedBasenames(passedVerifyCommands)) {
        sharedMentionedBasenames.add(name);
      }
    }
  }

  if (byRepo.size === 0) {
    return [];
  }
  for (const entry of byRepo.values()) {
    for (const name of sharedMentionedBasenames) {
      entry.mentionedBasenames.add(name);
    }
  }
  return [...byRepo.values()];
}

function normalizeAbsPath(raw: string): string {
  const collapsed = raw.trim().replace(/\\/gu, '/').replace(/\/{2,}/gu, '/');
  if (collapsed.length <= 1) {
    return collapsed;
  }
  return collapsed.replace(/\/+$/u, '');
}

function isPathInsideDir(filePath: string, repoDir: string): boolean {
  const normFile = normalizeAbsPath(filePath);
  const normDir = normalizeAbsPath(repoDir);
  if (normFile.length === 0 || normDir.length === 0) {
    return false;
  }
  if (normDir === '/') {
    return normFile.startsWith('/');
  }
  return normFile === normDir || normFile.startsWith(`${normDir}/`);
}

function isProvenCleanWithBaseline(
  wave: WorkWave,
  externalGitInput: WorkspaceGitInput | undefined,
): boolean {
  if (externalGitInput === undefined || !externalGitInput.latest.isGitRepo) {
    return false;
  }
  const baselineMatchesWave =
    externalGitInput.baseline !== undefined &&
    externalGitInput.baselineWaveKey !== undefined &&
    (externalGitInput.baselineWaveKey === wave.id ||
      (wave.primaryTurnId !== undefined && externalGitInput.baselineWaveKey === wave.primaryTurnId));
  const sameHead =
    baselineMatchesWave &&
    externalGitInput.baseline?.headCommit !== undefined &&
    externalGitInput.baseline.headCommit === externalGitInput.latest.headCommit;
  const workingTreeClean =
    externalGitInput.latest.modifiedFiles.length === 0 &&
    externalGitInput.latest.untrackedFiles.length === 0 &&
    (externalGitInput.latest.fileDeltas?.length ?? 0) === 0;
  return sameHead && workingTreeClean;
}

function reconcileWaveExternalRepos(
  wave: WorkWave,
  waveCwd: string,
  workspaceOwnerCwd: string,
  sessionById: ReadonlyMap<string, WorkWaveSessionInput>,
  gitTruthByCwd: ReadonlyMap<string, WorkspaceGitInput> | undefined,
  reconciledExternalPairs: Set<string>,
): WorkWave {
  const externalRefs = collectWaveExternalRepoRefs(wave, sessionById, waveCwd, workspaceOwnerCwd);
  if (externalRefs.length === 0) {
    return wave;
  }

  let nextWave: WorkWave = wave;
  const reconciledChangedRepos = new Set<string>();
  const provenCleanRepos = new Set<string>();
  const hasGitTruth = gitTruthByCwd !== undefined && gitTruthByCwd.size > 0;
  const normWaveCwd = normalizeCwdKey(waveCwd) || waveCwd;

  if (hasGitTruth) {
    for (const ref of externalRefs) {
      const externalGitInput = lookupByCwd(gitTruthByCwd, ref.repoDir, ref.repoDir);
      if (isProvenCleanWithBaseline(nextWave, externalGitInput)) {
        provenCleanRepos.add(ref.repoDir);
      }
      const pairKey = `${normWaveCwd}::${ref.repoDir}`;
      if (reconciledExternalPairs.has(pairKey)) {
        continue;
      }
      if (externalGitInput === undefined) {
        continue;
      }
      reconciledExternalPairs.add(pairKey);
      const prevWave = nextWave;
      nextWave = reconcileWaveWithGitTruth(nextWave, externalGitInput, waveCwd, {
        externalRepoRoot: ref.repoDir,
        hasWriteCommandInRepo: ref.hasWriteCommand,
        ...(ref.mentionedBasenames.size === 0
          ? {}
          : { commandMentionedBasenames: ref.mentionedBasenames }),
      });
      if (nextWave !== prevWave) {
        reconciledChangedRepos.add(ref.repoDir);
      }
    }
  }

  const mergedRepoRoots: string[] = [];
  const seenRepoRoots = new Set<string>();
  for (const existingRoot of nextWave.referencedRepoRoots ?? []) {
    if (existingRoot.length > 0 && !seenRepoRoots.has(existingRoot)) {
      seenRepoRoots.add(existingRoot);
      mergedRepoRoots.push(existingRoot);
    }
  }
  const codeChanges = nextWave.codeChanges ?? [];
  for (const ref of externalRefs) {
    if (ref.repoDir.length === 0 || seenRepoRoots.has(ref.repoDir)) {
      continue;
    }
    const hasChangesInRepo =
      reconciledChangedRepos.has(ref.repoDir) ||
      codeChanges.some((c) => isPathInsideDir(c.path, ref.repoDir));
    const hasUnprovenWrite = ref.hasWriteCommand && !provenCleanRepos.has(ref.repoDir);
    if (hasChangesInRepo || hasUnprovenWrite) {
      seenRepoRoots.add(ref.repoDir);
      mergedRepoRoots.push(ref.repoDir);
    }
  }

  if (mergedRepoRoots.length === 0) {
    return nextWave;
  }
  const existingRoots = nextWave.referencedRepoRoots ?? [];
  if (
    existingRoots.length === mergedRepoRoots.length &&
    existingRoots.every((root, idx) => root === mergedRepoRoots[idx])
  ) {
    return nextWave;
  }
  return { ...nextWave, referencedRepoRoots: mergedRepoRoots };
}

  const gitInput = lookupByCwd(gitTruthByCwd, workspaceOwner.cwd, workspaceId);
  const reconciledExternalPairs = new Set<string>();
  if (isExternalTaskGroup) {
    const reconciledCwds = new Set<string>();
    for (let i = 0; i < enrichedWaves.length; i += 1) {
      const wave = enrichedWaves[i]!;
      const waveCwd = sessionCwdById.get(wave.primarySessionId) ?? workspaceOwner.cwd;
      const normWaveCwd = normalizeCwdKey(waveCwd) || waveCwd;
      if (reconciledCwds.has(normWaveCwd)) {
        let nextWave = wave;
        const byWaveId = checkpointInputByWaveId?.get(wave.id);
        if (byWaveId !== undefined) {
          nextWave = reconcileWaveWithCheckpoint(nextWave, byWaveId, waveCwd);
        }
        nextWave = reconcileWaveExternalRepos(
          nextWave,
          waveCwd,
          workspaceOwner.cwd,
          sessionById,
          gitTruthByCwd,
          reconciledExternalPairs,
        );
        enrichedWaves[i] = nextWave;
        continue;
      }
      reconciledCwds.add(normWaveCwd);
      let nextWave = wave;
      const waveGitMatch = lookupWaveByCwdWithFallback(
        gitTruthByCwd,
        waveCwd,
        workspaceOwner.cwd,
        workspaceId,
      );
      if (waveGitMatch !== undefined) {
        nextWave = reconcileWaveWithGitTruth(nextWave, waveGitMatch.value, waveGitMatch.cwd);
      }
      nextWave = reconcileWaveExternalRepos(
        nextWave,
        waveCwd,
        workspaceOwner.cwd,
        sessionById,
        gitTruthByCwd,
        reconciledExternalPairs,
      );
      const wavePolicyMatch = lookupWaveByCwdWithFallback(
        policyEvaluationByCwd,
        waveCwd,
        workspaceOwner.cwd,
        workspaceId,
      );
      if (wavePolicyMatch !== undefined) {
        nextWave = reconcileWaveWithPolicy(nextWave, wavePolicyMatch.value, waveCwd);
      }
      const waveSilentRiskMatch = lookupWaveByCwdWithFallback(
        silentRiskInputByCwd,
        waveCwd,
        workspaceOwner.cwd,
        workspaceId,
      );
      nextWave = reconcileWaveWithSilentRisk(
        nextWave,
        waveSilentRiskMatch?.value,
        waveSilentRiskMatch?.cwd ?? waveCwd,
      );
      const byWaveId = checkpointInputByWaveId?.get(nextWave.id);
      const waveCheckpointMatch =
        byWaveId === undefined
          ? lookupWaveByCwdWithFallback(
              checkpointInputByCwd,
              waveCwd,
              workspaceOwner.cwd,
              workspaceId,
            )
          : undefined;
      nextWave = reconcileWaveWithCheckpoint(
        nextWave,
        byWaveId ?? waveCheckpointMatch?.value,
        waveCheckpointMatch?.cwd ?? waveCwd,
      );
      enrichedWaves[i] = nextWave;
    }
  } else {
    if (enrichedWaves.length > 0) {
      const headWaveCwd =
        sessionCwdById.get(enrichedWaves[0]!.primarySessionId) ?? workspaceOwner.cwd;
      const gitMatch = lookupWaveByCwdWithFallback(
        gitTruthByCwd,
        workspaceOwner.cwd,
        headWaveCwd,
        workspaceId,
      );
      if (gitMatch !== undefined) {
        enrichedWaves[0] = reconcileWaveWithGitTruth(
          enrichedWaves[0]!,
          gitMatch.value,
          gitMatch.cwd,
        );
      }
      enrichedWaves[0] = reconcileWaveExternalRepos(
        enrichedWaves[0]!,
        headWaveCwd,
        workspaceOwner.cwd,
        sessionById,
        gitTruthByCwd,
        reconciledExternalPairs,
      );
      const policyMatch = lookupWaveByCwdWithFallback(
        policyEvaluationByCwd,
        workspaceOwner.cwd,
        headWaveCwd,
        workspaceId,
      );
      if (policyMatch !== undefined) {
        enrichedWaves[0] = reconcileWaveWithPolicy(
          enrichedWaves[0]!,
          policyMatch.value,
          nonEmpty(headWaveCwd) ?? workspaceOwner.cwd,
        );
      }
      const silentRiskMatch = lookupWaveByCwdWithFallback(
        silentRiskInputByCwd,
        workspaceOwner.cwd,
        headWaveCwd,
        workspaceId,
      );
      enrichedWaves[0] = reconcileWaveWithSilentRisk(
        enrichedWaves[0]!,
        silentRiskMatch?.value,
        silentRiskMatch?.cwd ?? nonEmpty(headWaveCwd) ?? workspaceOwner.cwd,
      );
      const headByWaveId = checkpointInputByWaveId?.get(enrichedWaves[0]!.id);
      const checkpointMatch =
        headByWaveId === undefined
          ? lookupWaveByCwdWithFallback(
              checkpointInputByCwd,
              workspaceOwner.cwd,
              headWaveCwd,
              workspaceId,
            )
          : undefined;
      enrichedWaves[0] = reconcileWaveWithCheckpoint(
        enrichedWaves[0]!,
        headByWaveId ?? checkpointMatch?.value,
        checkpointMatch?.cwd ?? (headByWaveId !== undefined ? headWaveCwd : workspaceOwner.cwd),
      );
      for (let i = 1; i < enrichedWaves.length; i += 1) {
        let wave = enrichedWaves[i]!;
        const waveCwd = sessionCwdById.get(wave.primarySessionId) ?? workspaceOwner.cwd;
        const byWaveId = checkpointInputByWaveId?.get(wave.id);
        if (byWaveId !== undefined) {
          wave = reconcileWaveWithCheckpoint(wave, byWaveId, waveCwd);
        }
        wave = reconcileWaveExternalRepos(
          wave,
          waveCwd,
          workspaceOwner.cwd,
          sessionById,
          gitTruthByCwd,
          reconciledExternalPairs,
        );
        enrichedWaves[i] = wave;
      }
    }
  }
  const trapInput = lookupByCwd(historicalTrapByCwd, workspaceOwner.cwd, workspaceId);
  if (trapInput !== undefined && enrichedWaves.length > 0) {
    const headWave = enrichedWaves[0]!;
    if (
      trapInput.waveId === headWave.id &&
      (headWave.isRunning ||
        headWave.deliveryReceipt?.verdict === 'failing_exit' ||
        headWave.health === 'alert')
    ) {
      enrichedWaves[0] = {
        ...headWave,
        historicalTrap: trapInput.match,
      };
    }
  }
  const hygieneSessionById = new Map<string, WorkWaveSessionInput>(
    sessions.map((session) => [session.sessionId, session]),
  );
  const seenHygieneSessionIds = new Set<string>();
  const seenChecklistSessionIds = new Set<string>();
  const attachedSteeringCwds = new Set<string>();
  const claimedReceiptSessionIds = new Set<string>();
  for (let i = 0; i < enrichedWaves.length; i += 1) {
    const wave = enrichedWaves[i]!;
    const waveCwd = sessionCwdById.get(wave.primarySessionId) ?? workspaceOwner.cwd;
    const surface = detectExecutionSurface({
      cwd: waveCwd,
      hasExternalTask: wave.externalTask !== undefined,
      externalTaskId: nonEmpty(wave.externalTask?.issueId),
      orchestrator: nonEmpty(wave.externalTask?.provider),
    });
    const isHeadlessSurface = surface === 'headless_orchestrated';

    let attachedSessionHygiene: SessionHygieneReport | undefined;
    const orchestratorWorker = wave.workers.find((worker) => worker.role === 'orchestrator');
    const latestWorker =
      wave.workers.length > 0 ? wave.workers[wave.workers.length - 1] : undefined;
    const hygieneSessionId =
      (orchestratorWorker !== undefined && hygieneSessionById.has(orchestratorWorker.sessionId)
        ? orchestratorWorker.sessionId
        : undefined) ??
      (nonEmpty(wave.primarySessionId) !== undefined &&
      hygieneSessionById.has(wave.primarySessionId)
        ? wave.primarySessionId
        : undefined) ??
      (latestWorker !== undefined && hygieneSessionById.has(latestWorker.sessionId)
        ? latestWorker.sessionId
        : undefined) ??
      (i === 0 ? primary.sessionId : undefined);

    if (hygieneSessionId !== undefined && !seenHygieneSessionIds.has(hygieneSessionId)) {
      seenHygieneSessionIds.add(hygieneSessionId);
      const hygieneSession = hygieneSessionById.get(hygieneSessionId);
      const hygieneTelemetry = hygieneSession?.projection.hygieneTelemetry;
      const footprint = sessionFootprintBySessionId?.get(hygieneSessionId);
      const suppression = hygieneSuppressionMap?.get(hygieneSessionId);
      const contextBudget = contextBudgetBySessionId?.get(hygieneSessionId);
      const autoCompactStatus = autoCompactStatusBySessionId?.get(hygieneSessionId);
      const cacheKeepaliveContext = cacheKeepaliveContextBySessionId?.get(hygieneSessionId);
      if (hygieneTelemetry !== undefined || footprint !== undefined) {
        const congestionRefNowMs =
          nowMs ??
          (hygieneSession !== undefined && Number.isFinite(hygieneSession.lastActivityAt)
            ? hygieneSession.lastActivityAt
            : undefined);
        const globalNetworkCongestionDetected = detectGlobalNetworkCongestion(
          allSessions,
          hygieneSessionId,
          congestionRefNowMs,
        );
        const sessionHygiene = evaluateSessionHygiene({
          sessionId: hygieneSessionId,
          telemetry: hygieneTelemetry,
          footprint,
          globalNetworkCongestionDetected,
          ...(nowMs === undefined ? {} : { nowMs }),
          isRunning: wave.isRunning,
          isHeadlessSurface,
          ...(suppression === undefined ? {} : { suppression }),
          coldCacheAlertEnabled: coldCacheAlertEnabled === true,
          ...(contextBudget === undefined ? {} : { contextBudget }),
          ...(autoCompactStatus === undefined ? {} : { autoCompactStatus }),
          ...(cacheKeepaliveContext === undefined ? {} : { cacheKeepaliveContext }),
        });
        const suppressed = sessionHygiene.decision?.suppressedReason;
        if (
          sessionHygiene.level !== 'healthy' ||
          (sessionHygiene.trashablePaths?.length ?? 0) > 0 ||
          suppressed === 'snoozed_by_user' ||
          suppressed === 'false_positive_muted' ||
          suppressed === 'post_compaction_grace' ||
          suppressed === 'auto_compact_managed' ||
          cacheKeepaliveContext !== undefined
        ) {
          attachedSessionHygiene = sessionHygiene;
        }
      }
    }

    let attachedAutoCompactReceipt = autoCompactReceiptByWaveId?.get(wave.id);
    if (attachedAutoCompactReceipt === undefined && autoCompactReceiptBySessionId !== undefined) {
      const receiptSessionId = nonEmpty(wave.primarySessionId) ?? hygieneSessionId;
      if (receiptSessionId !== undefined && !claimedReceiptSessionIds.has(receiptSessionId)) {
        const candidateReceipt = autoCompactReceiptBySessionId.get(receiptSessionId);
        if (candidateReceipt !== undefined && candidateReceipt.completedAt >= wave.startedAt) {
          attachedAutoCompactReceipt = candidateReceipt;
          claimedReceiptSessionIds.add(receiptSessionId);
        }
      }
    }

    const primaryAgentType =
      nonEmpty(wave.orchestratorAgentType) ??
      nonEmpty(sessionAgentTypeById.get(wave.primarySessionId)) ??
      nonEmpty(wave.agentTypes[0]);
    const steeringCapabilities = resolveWaveSteeringCapabilities(primaryAgentType);

    const normWaveCwd = normalizeCwdKey(waveCwd) || workspaceId;
    let pendingHeadlessSteering: PendingHeadlessSteeringSummary | undefined;
    if (wave.isRunning) {
      const primarySid = nonEmpty(wave.primarySessionId);
      if (primarySid !== undefined && primarySid.toLowerCase() !== 'unknown') {
        pendingHeadlessSteering = pendingSteeringBySessionId?.get(primarySid);
      }
      if (pendingHeadlessSteering === undefined && !attachedSteeringCwds.has(normWaveCwd)) {
        pendingHeadlessSteering = lookupWaveByCwdWithFallback(
          pendingSteeringByCwd,
          waveCwd,
          workspaceOwner.cwd,
          workspaceId,
        )?.value;
        if (pendingHeadlessSteering !== undefined) {
          attachedSteeringCwds.add(normWaveCwd);
        }
      }
    }
    let attachedChecklistAudit: ChecklistCompletionAudit | undefined;
    let nextPlanSteps = wave.planSteps;
    let nextHealth = wave.health;
    const checklistSessionId = hygieneSessionId ?? nonEmpty(wave.primarySessionId);
    if (checklistSessionId !== undefined && !seenChecklistSessionIds.has(checklistSessionId)) {
      seenChecklistSessionIds.add(checklistSessionId);
      const checklistSession = hygieneSessionById.get(checklistSessionId);
      const overlay = checklistOverlayBySessionId?.get(checklistSessionId);
      const mergedLedger = mergeChecklistLedgers(
        checklistSession?.projection.checklistLedger,
        overlay?.ledger,
      );
      if (mergedLedger !== undefined && mergedLedger.items.length > 0) {
        // wave.turnNumber is 1-based while ChecklistLedgerState turn indices are 0-based.
        const currentTurnIndex =
          wave.turnNumber === undefined ? undefined : Math.max(0, wave.turnNumber - 1);
        const hasOwnPlanSteps = wave.planSteps !== undefined && wave.planSteps.length > 0;
        const isStaleLedger = isChecklistLedgerStaleForTurn(mergedLedger, {
          ...(currentTurnIndex === undefined ? {} : { currentTurnIndex }),
          referenceTsMs: wave.startedAt,
          hasOwnPlanSteps,
        });
        if (!isStaleLedger) {
          attachedChecklistAudit = buildChecklistCompletionAudit(mergedLedger, {
            isUserAborted: wave.stopAttribution?.kind === 'user_aborted',
            ...(currentTurnIndex === undefined ? {} : { currentTurnIndex }),
            ...(overlay?.traceId === undefined ? {} : { traceId: overlay.traceId }),
          });
          if (attachedChecklistAudit !== undefined) {
            if (nextPlanSteps === undefined || nextPlanSteps.length === 0) {
              nextPlanSteps = toProjectedPlanSteps(attachedChecklistAudit);
            }
            if (!wave.isRunning) {
              if (attachedChecklistAudit.isGateViolated) {
                if (attachedChecklistAudit.failedCount > 0) {
                  nextHealth = 'alert';
                } else if (nextHealth === 'healthy') {
                  nextHealth = 'watch';
                }
              } else if (
                wave.health === 'watch' &&
                attachedChecklistAudit.unresolvedCount === 0 &&
                hasIncompletePlanSteps(wave.planSteps)
              ) {
                nextHealth = resolveWaveHealth(
                  false,
                  [],
                  wave.activeGuardrail,
                  wave.deliveryReceipt,
                  wave.stopAttribution,
                  toProjectedPlanSteps(attachedChecklistAudit),
                );
              }
            }
          }
        }
      }
    }

    enrichedWaves[i] = {
      ...wave,
      health: nextHealth,
      ...(nextPlanSteps === undefined ? {} : { planSteps: nextPlanSteps }),
      ...(attachedChecklistAudit === undefined ? {} : { checklistAudit: attachedChecklistAudit }),
      ...(attachedSessionHygiene === undefined ? {} : { sessionHygiene: attachedSessionHygiene }),
      ...(attachedAutoCompactReceipt === undefined
        ? {}
        : { autoCompactReceipt: attachedAutoCompactReceipt }),
      ...(isHeadlessSurface ? { executionSurface: 'headless_orchestrated' as const } : {}),
      steeringCapabilities,
      ...(pendingHeadlessSteering === undefined ? {} : { pendingHeadlessSteering }),
    };
  }
  const gitSummary = buildWorkspaceGitSummary(gitInput?.latest);
  const latestGit = gitInput?.latest;
  const rawMainRepoRoot =
    latestGit?.isGitRepo === true ? nonEmpty(latestGit.mainRepoRoot) : undefined;
  const rawGitBranch = latestGit?.isGitRepo === true ? nonEmpty(latestGit.branch) : undefined;
  const rawMainBranch =
    latestGit?.isGitRepo === true ? nonEmpty(latestGit.mainBranch) : undefined;
  const rawIsVigilManaged =
    latestGit?.isGitRepo === true && typeof latestGit.isVigilManagedWorktree === 'boolean'
      ? latestGit.isVigilManagedWorktree
      : undefined;
  const baseWorktreeMeta: WorktreeMeta | undefined =
    rawMainRepoRoot === undefined
      ? undefined
      : {
          isWorktree: Boolean(latestGit?.isWorktree),
          mainRepoRoot: rawMainRepoRoot,
          ...(rawGitBranch === undefined ? {} : { branch: rawGitBranch }),
          ...(rawMainBranch === undefined ? {} : { mainBranch: rawMainBranch }),
          ...(rawIsVigilManaged === undefined ? {} : { isVigilManaged: rawIsVigilManaged }),
          siblingWorkspaceIds: [],
        };

  const runningWaves = enrichedWaves.filter((wave) => wave.isRunning);
  const rawStalledWaves = enrichedWaves.filter((wave) => isWaveActivelyStalled(wave));
  const activeWorkerCount = countActiveWorkers(runningWaves);
  const isBusy = runningWaves.length > 0;
  const latestWave = enrichedWaves[0];
  // 当整个工作区已空闲且最新焦点波次已确定性收口完成（非运行、非 stalled）时，
  // 历史/早先滞后的 stalled 波次不得再把整个空闲工作区拉成 alert 或挂上「当前步骤长时间无响应」。
  const latestSettledCleanly =
    !isBusy && latestWave !== undefined && !isWaveActivelyStalled(latestWave);
  const stalledWaves = latestSettledCleanly
    ? rawStalledWaves.filter((wave) => {
        const waveActivity = wave.workers.reduce((maxTs, worker) => {
          const sessionTs = sessionById.get(worker.sessionId)?.lastActivityAt ?? 0;
          return Math.max(maxTs, sessionTs, worker.startedAt);
        }, wave.startedAt);
        const latestBoundary = latestWave.endedAt ?? latestWave.startedAt;
        return waveActivity > latestBoundary;
      })
    : rawStalledWaves;
  const agentTypes: string[] = [];
  // 外面（工作区与封面）优先展示主控品牌：Gemini 在前，子任务品牌在后。
  for (const orchestrator of orchestrators) {
    addUnique(agentTypes, [orchestrator.agentType]);
  }
  for (const session of sessions) {
    addUnique(agentTypes, [session.agentType]);
  }
  if (orchestrators.length === 0) {
    const brand = enrichedWaves[0]?.orchestratorAgentType;
    if (brand !== undefined) {
      const index = agentTypes.indexOf(brand);
      if (index > 0) {
        agentTypes.splice(index, 1);
        agentTypes.unshift(brand);
      } else if (index < 0) {
        agentTypes.unshift(brand);
      }
    }
  }
  const lastActivityAt = sessions.reduce(
    (latest, session) => Math.max(latest, session.lastActivityAt),
    0,
  );
  let health: HealthLevel;
  if (isBusy) {
    health = worstHealth([...runningWaves, ...stalledWaves].map((wave) => wave.health));
  } else if (stalledWaves.length > 0) {
    health = worstHealth(stalledWaves.map((wave) => wave.health));
  } else {
    // 已结束的任务全部收口成 healthy：历史告警不得让工作区常亮黄/红。
    health = 'healthy';
  }
  const safePrimaryHeadline = isLegacyAlertRatioHeadline(primary.headline)
    ? (nonEmpty(latestWave?.userPrompt) ?? LIVE_STATE_TEXT[primary.liveState])
    : primary.headline;
  const headline =
    (latestWave?.hasAiNarrative === true ? nonEmpty(latestWave.title) : undefined) ??
    nonEmpty(latestWave?.summary) ??
    safePrimaryHeadline;
  // 已结束工作区不挂纠偏卡片 / 不挂告警横幅；但活跃 stalled 停滞态必须保留告警与纠偏引导。
  const attentionWaves = isBusy ? runningWaves : stalledWaves;
  const steeringGuidance =
    attentionWaves.map((wave) => wave.steeringGuidance).find((value) => value !== undefined);
  const activeAlertBanner = pickWorkspaceBanner(attentionWaves);
  const rawExternalTaskRequirement = pickBestExternalTaskContext(
    sessions.map((session) => session.externalTask),
  );
  const externalTaskRequirement =
    rawExternalTaskRequirement === undefined
      ? undefined
      : applyLiveIssueTreeStatus(rawExternalTaskRequirement, sessions);
  const isExternalTaskWorkspace =
    isExternalTaskWorkspaceId(workspaceId) ||
    externalTaskRequirement !== undefined ||
    parseExternalTaskWorkdirPath(workspaceOwner.cwd) !== undefined;
  const hasInteractiveWave = enrichedWaves.some(
    (wave) => wave.executionSurface !== 'headless_orchestrated',
  );
  const workspaceOwnership = resolveWorkspaceOwnership({
    isExternalTaskWorkspace,
    hasInteractiveWave,
    ...(externalTaskRequirement === undefined ? {} : { externalTaskRequirement }),
    waveTasks: enrichedWaves.map((wave) => wave.externalTask),
  });
  const rawOwnerProjectName = nonEmpty(workspaceOwner.projectName);
  const safeOwnerProjectName =
    rawOwnerProjectName !== undefined && !isNoiseProjectSegment(rawOwnerProjectName)
      ? rawOwnerProjectName
      : undefined;
  const projectName = isExternalTaskWorkspace
    ? resolveExternalTaskWorkspaceProjectName(
        externalTaskRequirement,
        workspaceOwner.externalTask,
        workspaceOwner.cwd,
      )
    : (safeOwnerProjectName ?? projectNameOf(workspaceOwner.cwd));

  // M10.2: Same-workspace multi-agent exported interface contract conflicts (distinct files!)
  const workspaceSilentRiskForContracts = lookupByCwd(
    silentRiskInputByCwd,
    workspaceOwner.cwd,
    workspaceId,
  );
  let sameWorkspaceContractConflicts: readonly ContractConflictDetail[] = [];
  if (
    conflictParticipants.length >= 2 &&
    workspaceSilentRiskForContracts !== undefined &&
    workspaceSilentRiskForContracts.fileDiffs.length > 0
  ) {
    const normOwnerCwd = normalizeCwdKey(workspaceOwner.cwd);
    const toRelPath = (rawPath: string): string => {
      const norm = rawPath.trim().replace(/\\/gu, '/').replace(/\/+/gu, '/').replace(/^\.\//u, '');
      if (normOwnerCwd.length > 0 && norm.startsWith(`${normOwnerCwd}/`)) {
        return norm.slice(normOwnerCwd.length + 1);
      }
      return norm;
    };
    const diffByRel = new Map(
      workspaceSilentRiskForContracts.fileDiffs.map((d) => [toRelPath(d.filePath), d] as const),
    );
    const sessionParticipants: SameWorkspaceSessionParticipant[] = conflictParticipants.map(
      (participant) => {
        const contractChanges: ExportedContractChange[] = [];
        const symbolReferences: SymbolReferenceRecord[] = [];
        const mutatedRel: string[] = [];
        for (const rawFile of participant.mutatedFiles) {
          const rel = toRelPath(rawFile);
          if (rel.length === 0) continue;
          mutatedRel.push(rel);
          const diff = diffByRel.get(rel);
          if (diff === undefined) continue;
          if (diff.contractChanges !== undefined) {
            contractChanges.push(...diff.contractChanges);
          }
          if (diff.symbolReferences !== undefined) {
            symbolReferences.push(...diff.symbolReferences);
          }
        }
        return {
          sessionId: participant.sessionId,
          agentLabel: participant.label,
          isRunning: participant.isRunning,
          mutatedFiles: mutatedRel,
          contractChanges,
          symbolReferences,
        };
      },
    );
    sameWorkspaceContractConflicts = detectSameWorkspaceContractConflicts(sessionParticipants);
    if (sameWorkspaceContractConflicts.length > 0) {
      for (let i = 0; i < enrichedWaves.length; i += 1) {
        const wave = enrichedWaves[i]!;
        if (wave.isRunning || i === 0) {
          enrichedWaves[i] = {
            ...wave,
            contractConflicts: sameWorkspaceContractConflicts,
          };
        }
      }
    }
  }

  const stalePiBeacon = sessions.some((session) => session.stalePiBeacon === true);

  return {
    id: workspaceId,
    projectName,
    cwd: workspaceOwner.cwd,
    agentTypes,
    primarySessionId: primary.sessionId,
    isBusy,
    activeWorkerCount,
    totalSessionCount: sessions.length,
    health,
    lastActivityAt,
    headline,
    waves: enrichedWaves,
    ...(steeringGuidance === undefined ? {} : { steeringGuidance }),
    ...(activeAlertBanner === undefined ? {} : { activeAlertBanner }),
    ...(workspaceConflicts.length === 0 ? {} : { fileConflicts: workspaceConflicts }),
    ...(sameWorkspaceContractConflicts.length === 0
      ? {}
      : { contractConflicts: sameWorkspaceContractConflicts }),
    ...(workspaceConflictGuardrail === undefined
      ? {}
      : { activeConflictPrompt: workspaceConflictGuardrail.steeringPrompt }),
    ...(gitSummary === undefined ? {} : { gitSummary }),
    ...(baseWorktreeMeta === undefined ? {} : { worktreeMeta: baseWorktreeMeta }),
    ...(externalTaskRequirement === undefined ? {} : { externalTaskRequirement }),
    ownership: workspaceOwnership.ownership,
    ...(workspaceOwnership.ownerName === undefined
      ? {}
      : { ownerName: workspaceOwnership.ownerName }),
    ...(stalePiBeacon ? { stalePiBeacon: true } : {}),
  };
}

function resolveGapMs(options: WorkWaveOptions | undefined): number {
  const value = options?.waveGapMs;
  return value === undefined || !Number.isFinite(value) || value < 0
    ? DEFAULT_WAVE_GAP_MS
    : Math.floor(value);
}

function resolveMaxWaves(options: WorkWaveOptions | undefined): number {
  const value = options?.maxWavesPerWorkspace;
  return value === undefined || !Number.isFinite(value) || value < 1
    ? DEFAULT_MAX_WAVES_PER_WORKSPACE
    : Math.floor(value);
}

function resolveNowMs(options: WorkWaveOptions | undefined): number | undefined {
  const value = options?.nowMs;
  return value === undefined || !Number.isFinite(value) ? undefined : value;
}

function resolveIdleWindowMs(options: WorkWaveOptions | undefined): number {
  const value = options?.idleWindowMs;
  return value === undefined || !Number.isFinite(value) || value <= 0
    ? DEFAULT_IDLE_WINDOW_MS
    : Math.floor(value);
}

function resolveMaxWorkspaces(options: WorkWaveOptions | undefined): number {
  const value = options?.maxWorkspaces;
  if (value === undefined || !Number.isFinite(value) || value < 0) {
    return DEFAULT_MAX_WORKSPACES;
  }
  return Math.floor(value);
}

/** 空目录纯聊天会话：没有 cwd 或项目名识别不出来。 */
function isUnknownWorkspace(session: WorkWaveSessionInput): boolean {
  return (
    (session.cwd ?? '').trim().length === 0 ||
    (session.projectName ?? '').trim() === UNKNOWN_PROJECT_NAME
  );
}

function isGenericIdleHeadline(headline: string): boolean {
  const trimmed = headline.trim();
  return trimmed.length === 0 || trimmed === '空闲' || trimmed === '空闲 · 等待指令';
}

/**
 * 纯零轮次非忙碌空壳会话（如后台脚本触发 `SessionStart -> SessionEnd` 的零事实占位）：
 * 既不忙碌，又无 turn / episode / 工具 / 等待确认 / 活跃告警 / 实质摘要，过滤以免占领顶栏工作区。
 */
function isIdleEmptyShellSession(session: WorkWaveSessionInput): boolean {
  const isBusy =
    isRunningState(session.liveState) ||
    session.projection.turns.some((turn) => turn.isRunning);
  if (isBusy) {
    return false;
  }
  if (session.activeTool !== undefined || (session.waitingPrompt ?? '').trim().length > 0) {
    return false;
  }
  const { projection } = session;
  if (projection.turns.length > 0 || projection.episodes.length > 0) {
    return false;
  }
  if (
    projection.summary.totalTurns > 0 ||
    projection.summary.totalActions > 0 ||
    projection.summary.totalFacts > 0 ||
    projection.currentTurnPrompt.trim().length > 0
  ) {
    return false;
  }
  if (projection.alerts.some((alert) => !alert.resolved)) {
    return false;
  }
  return isGenericIdleHeadline(session.headline);
}

/**
 * 顶部工作区收口：忙碌/固定优先、最近活动降序，未固定且在空闲窗口外的直接丢弃，
 * 再按 `maxWorkspaces` 截断（忙碌工作区与固定工作区永不被裁剪）。
 *
 * 全部都过期且没有忙碌/固定项时，保留最新 1 个避免顶部空白。
 */
function workspaceHasLeadingActiveStalledWave(summary: WorkspaceSummary): boolean {
  return summary.waves[0] !== undefined && isWaveActivelyStalled(summary.waves[0]);
}

function workspaceActivityRank(summary: WorkspaceSummary): number {
  if (summary.isBusy) {
    return 2;
  }
  if (workspaceHasLeadingActiveStalledWave(summary)) {
    return 1;
  }
  return 0;
}

function trimWorkspaces(
  summaries: readonly WorkspaceSummary[],
  nowMs: number,
  idleWindowMs: number,
  maxWorkspaces: number,
  pinnedWorkspaceIds?: ReadonlySet<string>,
): WorkspaceSummary[] {
  const cutoff = nowMs - idleWindowMs;
  const protectedList: WorkspaceSummary[] = [];
  const idle: WorkspaceSummary[] = [];
  for (const summary of summaries) {
    if (
      summary.isBusy ||
      workspaceHasLeadingActiveStalledWave(summary) ||
      pinnedWorkspaceIds?.has(summary.id) === true
    ) {
      protectedList.push(summary);
    } else if (summary.lastActivityAt >= cutoff) {
      idle.push(summary);
    }
  }
  const kept =
    maxWorkspaces <= 0
      ? [...protectedList, ...idle]
      : [...protectedList, ...idle.slice(0, Math.max(0, maxWorkspaces - protectedList.length))];
  if (kept.length > 0) {
    return kept;
  }
  const fallback = summaries[0];
  return fallback === undefined ? [] : [fallback];
}

function normalizeCwdKey(cwd: string): string {
  return cwd.replace(/\\/gu, '/').replace(/\/+$/u, '').trim();
}

function buildOrchestratorWindowsByCwd(
  sessions: readonly WorkWaveSessionInput[],
  sessionById: ReadonlyMap<string, WorkWaveSessionInput>,
): ReadonlyMap<string, readonly OrchestratorWindow[]> {
  const linkedOrchestratorIds = new Set<string>();
  for (const session of sessions) {
    const parentId = resolveRootParentId(session, sessionById);
    if (parentId !== undefined) {
      linkedOrchestratorIds.add(parentId);
    }
  }
  const byCwd = new Map<string, OrchestratorWindow[]>();
  for (const session of sessions) {
    if (!isOrchestratorAgent(session.agentType) || nonEmpty(session.parentSessionId) !== undefined) {
      continue;
    }
    const cwdKey = normalizeCwdKey(session.cwd);
    if (cwdKey.length === 0) {
      continue;
    }
    const plan = planOrchestrator(session, linkedOrchestratorIds.has(session.sessionId));
    if (plan.windows.length === 0) {
      continue;
    }
    const bucket = byCwd.get(cwdKey);
    if (bucket === undefined) {
      byCwd.set(cwdKey, [...plan.windows]);
    } else {
      bucket.push(...plan.windows);
    }
  }
  return byCwd;
}

function findParentOrchestratorWorkspaceId(
  session: WorkWaveSessionInput,
  windowsByCwd: ReadonlyMap<string, readonly OrchestratorWindow[]>,
  sortedOrchCwds: readonly string[],
  sessionById: ReadonlyMap<string, WorkWaveSessionInput>,
): string | undefined {
  if (isOrchestratorAgent(session.agentType) && nonEmpty(session.parentSessionId) === undefined) {
    return undefined;
  }
  const workerCwd = normalizeCwdKey(session.cwd);
  if (workerCwd.length === 0) {
    return undefined;
  }
  for (const orchCwd of sortedOrchCwds) {
    const prefix = orchCwd === '/' ? '/' : `${orchCwd}/`;
    if (workerCwd === orchCwd || !workerCwd.startsWith(prefix)) {
      continue;
    }
    const windows = windowsByCwd.get(orchCwd);
    if (
      windows !== undefined &&
      windows.some((window) => windowMatchesWorker(window, session, sessionById))
    ) {
      return orchCwd;
    }
  }
  return undefined;
}

function mergeContractConflicts(
  existing: readonly ContractConflictDetail[] | undefined,
  incoming: readonly ContractConflictDetail[],
): readonly ContractConflictDetail[] {
  if ((existing === undefined || existing.length === 0) && incoming.length === 0) {
    return [];
  }
  const merged: ContractConflictDetail[] = [];
  const seen = new Set<string>();
  for (const item of [...(existing ?? []), ...incoming]) {
    if (seen.has(item.id)) {
      continue;
    }
    seen.add(item.id);
    merged.push(item);
    if (merged.length >= 6) {
      break;
    }
  }
  return merged;
}

function attachWorktreeRelations(
  summaries: readonly WorkspaceSummary[],
  gitTruthByCwd: ReadonlyMap<string, WorkspaceGitInput> | undefined,
  silentRiskInputByCwd: ReadonlyMap<string, WorkspaceSilentRiskInput> | undefined,
): WorkspaceSummary[] {
  const groupsByRepoRoot = new Map<string, WorkspaceSummary[]>();
  for (const summary of summaries) {
    const meta = summary.worktreeMeta;
    if (meta === undefined) {
      continue;
    }
    const repoKey = normalizeCwdKey(meta.mainRepoRoot);
    if (repoKey.length === 0) {
      continue;
    }
    const bucket = groupsByRepoRoot.get(repoKey);
    if (bucket === undefined) {
      groupsByRepoRoot.set(repoKey, [summary]);
    } else {
      bucket.push(summary);
    }
  }

  if (groupsByRepoRoot.size === 0) {
    return [...summaries];
  }

  const updatedMetaByWorkspaceId = new Map<string, WorktreeMeta>();
  const overlapInputs: WorktreeOverlapWorkspaceInput[] = [];
  const contractInputs: ContractWorkspaceParticipant[] = [];

  for (const group of groupsByRepoRoot.values()) {
    for (const summary of group) {
      const baseMeta = summary.worktreeMeta!;
      const siblingWorkspaceIds = group
        .filter((other) => other.id !== summary.id)
        .map((other) => other.id);
      const gitLatest = lookupByCwd(gitTruthByCwd, summary.cwd, summary.id)?.latest;
      const propagatedMainBranch =
        baseMeta.mainBranch ??
        (gitLatest?.isGitRepo === true ? nonEmpty(gitLatest.mainBranch) : undefined);
      const propagatedIsVigilManaged =
        baseMeta.isVigilManaged ??
        (gitLatest?.isGitRepo === true && typeof gitLatest.isVigilManagedWorktree === 'boolean'
          ? gitLatest.isVigilManagedWorktree
          : undefined);
      const updatedMeta: WorktreeMeta = {
        ...baseMeta,
        ...(propagatedMainBranch === undefined ? {} : { mainBranch: propagatedMainBranch }),
        ...(propagatedIsVigilManaged === undefined
          ? {}
          : { isVigilManaged: propagatedIsVigilManaged }),
        siblingWorkspaceIds,
      };
      updatedMetaByWorkspaceId.set(summary.id, updatedMeta);
      const mutatedFiles: string[] = [];
      if (gitLatest !== undefined) {
        addUnique(mutatedFiles, gitLatest.modifiedFiles);
        addUnique(mutatedFiles, gitLatest.untrackedFiles);
      }
      for (const wave of summary.waves) {
        if (!wave.isRunning) {
          continue;
        }
        addUnique(mutatedFiles, wave.touchedFiles);
        if (wave.codeChanges !== undefined) {
          addUnique(
            mutatedFiles,
            wave.codeChanges.map((change) => change.path),
          );
        }
      }

      overlapInputs.push({
        workspaceId: summary.id,
        workspaceName: summary.projectName,
        cwd: summary.cwd,
        mainRepoRoot: updatedMeta.mainRepoRoot,
        ...(updatedMeta.branch === undefined ? {} : { branch: updatedMeta.branch }),
        mutatedFiles,
      });

      const silentRiskInput = lookupByCwd(silentRiskInputByCwd, summary.cwd, summary.id);
      const contractChanges: ExportedContractChange[] = [];
      const symbolReferences: SymbolReferenceRecord[] = [];
      if (silentRiskInput !== undefined) {
        for (const diff of silentRiskInput.fileDiffs) {
          if (diff.contractChanges !== undefined) {
            contractChanges.push(...diff.contractChanges);
          }
          if (diff.symbolReferences !== undefined) {
            symbolReferences.push(...diff.symbolReferences);
          }
        }
      }
      const primaryAgentLabel = summary.agentTypes[0];
      contractInputs.push({
        workspaceId: summary.id,
        workspaceName: summary.projectName,
        cwd: summary.cwd,
        mainRepoRoot: updatedMeta.mainRepoRoot,
        ...(updatedMeta.branch === undefined ? {} : { branch: updatedMeta.branch }),
        ...(primaryAgentLabel === undefined ? {} : { agentLabel: primaryAgentLabel }),
        contractChanges,
        symbolReferences,
      });
    }
  }

  const overlapsByWorkspaceId = detectSiblingWorktreeOverlaps(overlapInputs);
  const contractConflictsByWorkspaceId = detectCrossWorktreeContractConflicts(contractInputs);

  return summaries.map((summary) => {
    const updatedMeta = updatedMetaByWorkspaceId.get(summary.id);
    if (updatedMeta === undefined) {
      return summary;
    }
    const overlaps = overlapsByWorkspaceId.get(summary.id) ?? [];
    const crossContracts = contractConflictsByWorkspaceId.get(summary.id) ?? [];
    const mergedContracts = mergeContractConflicts(summary.contractConflicts, crossContracts);
    const shouldAttachWaveMeta =
      updatedMeta.isWorktree === true || updatedMeta.siblingWorkspaceIds.length > 0;
    const shouldAttachWaveOverlaps = overlaps.length > 0;
    const shouldAttachWaveContracts = mergedContracts.length > 0;

    const nextWaves =
      !shouldAttachWaveMeta && !shouldAttachWaveOverlaps && !shouldAttachWaveContracts
        ? summary.waves
        : summary.waves.map((wave, index) => {
            const attachOverlapsHere =
              shouldAttachWaveOverlaps && (wave.isRunning || index === 0);
            const attachContractsHere =
              shouldAttachWaveContracts && (wave.isRunning || index === 0);
            if (!shouldAttachWaveMeta && !attachOverlapsHere && !attachContractsHere) {
              return wave;
            }
            return {
              ...wave,
              ...(shouldAttachWaveMeta ? { worktreeMeta: updatedMeta } : {}),
              ...(attachOverlapsHere ? { siblingWorktreeOverlaps: overlaps } : {}),
              ...(attachContractsHere ? { contractConflicts: mergedContracts } : {}),
            };
          });

    return {
      ...summary,
      worktreeMeta: updatedMeta,
      ...(overlaps.length === 0 ? {} : { siblingWorktreeOverlaps: overlaps }),
      ...(mergedContracts.length === 0 ? {} : { contractConflicts: mergedContracts }),
      waves: nextWaves,
    };
  });
}

const SUBAGENT_DELEGATION_SIGNAL_RE = /你是子代理|\bsubagent\b|子代理任务/iu;
const EXTERNAL_TASK_REF_ADOPT_WINDOW_MS = 2 * 60 * 60 * 1000;
const EXTERNAL_TASK_REF_START_TOLERANCE_MS = 60_000;
const SYSTEM_REPO_DIR_EXCLUSIONS: ReadonlySet<string> = new Set([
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
  'workspace',
  'unknown',
]);

interface ExternalTaskParentIndexEntry {
  readonly sessionId: string;
  readonly externalTask: ExternalTaskContext;
  readonly workspaceId?: string;
  readonly taskShortId?: string;
  readonly startedAt: number;
  readonly lastActivityAt: number;
  readonly isBusy: boolean;
  readonly isRoot: boolean;
}

function textMentionsOpaqueWorkdirSegment(text: string): boolean {
  const lower = text.toLowerCase();
  for (const parser of listExternalTaskProviders()) {
    for (const seg of parser.opaqueWorkdirSegments ?? []) {
      if (seg.length > 0 && lower.includes(seg.toLowerCase())) {
        return true;
      }
    }
  }
  return false;
}

function textMentionsProviderExclusion(text: string): boolean {
  const lower = text.toLowerCase();
  for (const parser of listExternalTaskProviders()) {
    const label = parser.providerLabel.trim().toLowerCase();
    const pid = parser.provider.trim().toLowerCase();
    if (
      (label.length > 0 && (lower.includes(`不碰 ${label}`) || lower.includes(`不碰${label}`))) ||
      (pid.length > 0 && (lower.includes(`不碰 ${pid}`) || lower.includes(`不碰${pid}`)))
    ) {
      return true;
    }
  }
  return false;
}

function isPreferredExternalTaskParent(
  candidate: ExternalTaskParentIndexEntry,
  existing: ExternalTaskParentIndexEntry,
): boolean {
  if (candidate.isRoot !== existing.isRoot) {
    return candidate.isRoot;
  }
  if (candidate.isBusy !== existing.isBusy) {
    return candidate.isBusy;
  }
  return candidate.lastActivityAt > existing.lastActivityAt;
}

function extractRepoDirNameFromCwd(cwd: string): string | undefined {
  const normalized = cwd.replace(/\\/gu, '/').replace(/\/+$/u, '').trim();
  if (normalized.length === 0 || /^\/(?:Users|home)\/[^/]+$/u.test(normalized)) {
    return undefined;
  }
  const segments = normalized.split('/').filter((segment) => segment.length > 0);
  const tail = segments[segments.length - 1];
  if (
    tail === undefined ||
    isNoiseProjectSegment(tail) ||
    SYSTEM_REPO_DIR_EXCLUSIONS.has(tail.toLowerCase())
  ) {
    return undefined;
  }
  return tail;
}

function findUniquePrefixMatch(
  entries: readonly ExternalTaskParentIndexEntry[],
  refTaskShortId: string,
): ExternalTaskParentIndexEntry | undefined {
  if (refTaskShortId.length < 6) {
    return undefined;
  }
  const matchedTaskIds = new Set<string>();
  let winner: ExternalTaskParentIndexEntry | undefined;
  for (const entry of entries) {
    const entryTaskId = entry.taskShortId;
    if (entryTaskId === undefined) {
      continue;
    }
    if (entryTaskId.startsWith(refTaskShortId) || refTaskShortId.startsWith(entryTaskId)) {
      matchedTaskIds.add(entryTaskId);
      if (winner === undefined || isPreferredExternalTaskParent(entry, winner)) {
        winner = entry;
      }
    }
  }
  return matchedTaskIds.size === 1 ? winner : undefined;
}

function adoptExternalTaskWorkspaceRefSubagents(
  sessions: readonly WorkWaveSessionInput[],
): WorkWaveSessionInput[] {
  const knownSessionIds = new Set(sessions.map((s) => s.sessionId));
  const sessionById = new Map(sessions.map((s) => [s.sessionId, s] as const));
  const hasKnownLocalNonExternalAncestor = (session: WorkWaveSessionInput): boolean => {
    const visited = new Set<string>([session.sessionId]);
    let parentId = nonEmpty(session.parentSessionId);
    let sawKnownAncestor = false;
    while (parentId !== undefined && !visited.has(parentId)) {
      visited.add(parentId);
      const parent = sessionById.get(parentId);
      if (parent === undefined) {
        break;
      }
      sawKnownAncestor = true;
      if (
        parent.externalTask !== undefined ||
        parseExternalTaskWorkdirPath(parent.cwd) !== undefined
      ) {
        return false;
      }
      parentId = nonEmpty(parent.parentSessionId);
    }
    return sawKnownAncestor;
  };
  const parentEntries: ExternalTaskParentIndexEntry[] = [];
  const byPairKey = new Map<string, ExternalTaskParentIndexEntry>();
  const byTaskShortId = new Map<string, ExternalTaskParentIndexEntry>();
  const entriesByWorkspaceId = new Map<string, ExternalTaskParentIndexEntry[]>();

  for (const session of sessions) {
    const pathInfo = parseExternalTaskWorkdirPath(session.cwd);
    if (session.externalTask === undefined && pathInfo === undefined) {
      continue;
    }
    const externalTask: ExternalTaskContext | undefined =
      session.externalTask ??
      (pathInfo === undefined
        ? undefined
        : {
            provider: pathInfo.provider,
            ...(pathInfo.providerLabel === undefined
              ? {}
              : { providerLabel: pathInfo.providerLabel }),
            workspaceId: pathInfo.workspaceId,
            taskShortId: pathInfo.taskShortId,
            issueId: '',
            ...(pathInfo.subRepo === undefined ? {} : { targetRepo: pathInfo.subRepo }),
          });
    if (externalTask === undefined) {
      continue;
    }
    const workspaceId = (nonEmpty(externalTask.workspaceId) ?? pathInfo?.workspaceId)?.toLowerCase();
    const taskShortId = (nonEmpty(externalTask.taskShortId) ?? pathInfo?.taskShortId)?.toLowerCase();
    const entry: ExternalTaskParentIndexEntry = {
      sessionId: session.sessionId,
      externalTask,
      ...(workspaceId === undefined ? {} : { workspaceId }),
      ...(taskShortId === undefined ? {} : { taskShortId }),
      startedAt: session.projection.turns[0]?.startedAt ?? session.lastActivityAt,
      lastActivityAt: session.lastActivityAt,
      isBusy: BUSY_STATES.includes(session.liveState) || session.isActive === true,
      isRoot: nonEmpty(session.parentSessionId) === undefined,
    };
    parentEntries.push(entry);

    if (workspaceId !== undefined && taskShortId !== undefined) {
      const pairKey = `${workspaceId}/${taskShortId}`;
      const prev = byPairKey.get(pairKey);
      if (prev === undefined || isPreferredExternalTaskParent(entry, prev)) {
        byPairKey.set(pairKey, entry);
      }
    }
    if (taskShortId !== undefined) {
      const prev = byTaskShortId.get(taskShortId);
      if (prev === undefined || isPreferredExternalTaskParent(entry, prev)) {
        byTaskShortId.set(taskShortId, entry);
      }
    }
    if (workspaceId !== undefined) {
      const bucket = entriesByWorkspaceId.get(workspaceId);
      if (bucket === undefined) {
        entriesByWorkspaceId.set(workspaceId, [entry]);
      } else {
        bucket.push(entry);
      }
    }
  }

  if (parentEntries.length === 0) {
    return [...sessions];
  }

  const byWorkspaceId = new Map<string, ExternalTaskParentIndexEntry>();
  for (const [wsId, entries] of entriesByWorkspaceId) {
    const busyEntries = entries.filter((entry) => entry.isBusy);
    const pool = busyEntries.length > 0 ? busyEntries : entries;
    const distinctTasks = new Set(pool.map((entry) => entry.taskShortId ?? entry.sessionId));
    if (distinctTasks.size !== 1) {
      continue;
    }
    let winner = pool[0]!;
    for (let i = 1; i < pool.length; i += 1) {
      if (isPreferredExternalTaskParent(pool[i]!, winner)) {
        winner = pool[i]!;
      }
    }
    byWorkspaceId.set(wsId, winner);
  }

  return sessions.map((session) => {
    if (session.externalTask !== undefined || parseExternalTaskWorkdirPath(session.cwd) !== undefined) {
      return session;
    }
    // 已明确归属于本地非外部任务父会话的子代理（例如本地 Antigravity/Claude 主对话派发的子任务）
    // 即使 prompt 里引用了某个外部任务工作区路径做调试或单测，也绝不能被外部任务劫持认领。
    if (hasKnownLocalNonExternalAncestor(session)) {
      return session;
    }

    const turns = session.projection.turns ?? [];
    const candidateTexts: string[] = [];
    for (const turn of turns) {
      if (nonEmpty(turn.userPrompt) !== undefined) {
        candidateTexts.push(turn.userPrompt);
      }
    }
    if (nonEmpty(session.projection.currentTurnPrompt) !== undefined) {
      candidateTexts.push(session.projection.currentTurnPrompt!);
    }
    const recentTurns = turns.slice(-6);
    for (const turn of recentTurns) {
      for (const filePath of turn.inspectedFiles) {
        candidateTexts.push(filePath);
      }
      for (const filePath of turn.touchedFiles) {
        candidateTexts.push(filePath);
      }
    }
    for (const filePath of session.projection.summary.uniqueTouchedFiles) {
      candidateTexts.push(filePath);
    }

    let matchedParent: ExternalTaskParentIndexEntry | undefined;
    for (const text of candidateTexts) {
      const ref = extractExternalTaskWorkspaceRefFromText(text);
      if (ref === undefined) {
        continue;
      }
      const wsLower = ref.workspaceId.toLowerCase();
      const taskLower = ref.taskShortId.toLowerCase();
      const wsEntries = entriesByWorkspaceId.get(wsLower) ?? [];
      matchedParent =
        byPairKey.get(`${wsLower}/${taskLower}`) ??
        findUniquePrefixMatch(wsEntries, taskLower) ??
        byTaskShortId.get(taskLower) ??
        findUniquePrefixMatch(parentEntries, taskLower) ??
        byWorkspaceId.get(wsLower);
      if (matchedParent !== undefined) {
        break;
      }
    }

    if (matchedParent === undefined) {
      return session;
    }

    const promptSegments = turns.map((turn) => turn.userPrompt);
    if (nonEmpty(session.projection.currentTurnPrompt) !== undefined) {
      promptSegments.push(session.projection.currentTurnPrompt!);
    }
    const allPromptText = promptSegments.join('\n');
    const hasSubagentSignal =
      SUBAGENT_DELEGATION_SIGNAL_RE.test(allPromptText) ||
      textMentionsProviderExclusion(allPromptText) ||
      nonEmpty(session.subagentType) !== undefined;

    const sessionStartedAt = turns[0]?.startedAt ?? session.lastActivityAt;
    const isTimeAligned =
      sessionStartedAt >= matchedParent.startedAt - EXTERNAL_TASK_REF_START_TOLERANCE_MS &&
      Math.abs(session.lastActivityAt - matchedParent.lastActivityAt) <=
        EXTERNAL_TASK_REF_ADOPT_WINDOW_MS;
    const hasCompactCommand = /(?:^|\s)\/compact(?:\s|$)/iu.test(allPromptText);
    const hasMultiTurnUnrelated =
      turns.length >= 3 &&
      !turns.every(
        (turn) =>
          extractExternalTaskWorkspaceRefFromText(turn.userPrompt) !== undefined ||
          textMentionsOpaqueWorkdirSegment(turn.userPrompt) ||
          /子代理|subagent/iu.test(turn.userPrompt),
      );
    const isFreshDelegatedSession = isTimeAligned && !hasCompactCommand && !hasMultiTurnUnrelated;

    if (!hasSubagentSignal && !isFreshDelegatedSession) {
      return session;
    }

    const parentTargetRepo = nonEmpty(matchedParent.externalTask.targetRepo);
    const validParentTargetRepo =
      parentTargetRepo !== undefined && !isNoiseProjectSegment(parentTargetRepo)
        ? parentTargetRepo
        : undefined;
    const inheritedTargetRepo = validParentTargetRepo ?? extractRepoDirNameFromCwd(session.cwd);
    const inheritedTask: ExternalTaskContext = {
      ...matchedParent.externalTask,
      ...(inheritedTargetRepo === undefined ? {} : { targetRepo: inheritedTargetRepo }),
    };
    const existingParentId = nonEmpty(session.parentSessionId);
    const resolvedParentId =
      existingParentId !== undefined && knownSessionIds.has(existingParentId)
        ? existingParentId
        : matchedParent.sessionId;
    return {
      ...session,
      externalTask: inheritedTask,
      parentSessionId: resolvedParentId,
    };
  });
}

/**
 * 把一堆会话折叠成「项目工作区 → 任务波次 → 子任务」三层人类视图。
 *
 * 工作区按规范化 cwd 分组（空 cwd 用 sessionId 兜底，绝不把两个无名会话糊在一起）；
 * 落在一个顶层主控 Turn 时间窗内的子目录 worker 会归并到该主控所属工作区；
 * 工作区排序：正在干活优先，其次最近活动时间降序。
 *
 * 传入 `nowMs` 时才启用「空闲窗口 + 数量上限」收口，保持纯函数可测试性。
 */
export function buildWorkspaceSummaries(
  sessions: readonly WorkWaveSessionInput[],
  options?: WorkWaveOptions,
): WorkspaceSummary[] {
  const waveGapMs = resolveGapMs(options);
  const maxWaves = resolveMaxWaves(options);
  const filterUnknown = options?.filterUnknownWorkspaces === true;
  const nowMs = resolveNowMs(options);
  const idleWindowMs = resolveIdleWindowMs(options);
  const maxWorkspaces = resolveMaxWorkspaces(options);

  const normalizedSessions = normalizeParentSessionIds(sessions);

  let filteredSessions: readonly WorkWaveSessionInput[];
  if (filterUnknown) {
    const rawById = new Map<string, WorkWaveSessionInput>(
      normalizedSessions.map((session) => [session.sessionId, session]),
    );
    const retainedAncestorIds = new Set<string>();
    const keptFlags = normalizedSessions.map(
      (session) => !isUnknownWorkspace(session) && !isIdleEmptyShellSession(session),
    );
    for (let index = 0; index < normalizedSessions.length; index += 1) {
      if (!keptFlags[index]) {
        continue;
      }
      const visited = new Set<string>([normalizedSessions[index]!.sessionId]);
      let parentId = nonEmpty(normalizedSessions[index]!.parentSessionId);
      while (parentId !== undefined && !visited.has(parentId)) {
        visited.add(parentId);
        const parent = rawById.get(parentId);
        if (parent === undefined) {
          break;
        }
        retainedAncestorIds.add(parent.sessionId);
        parentId = nonEmpty(parent.parentSessionId);
      }
    }
    filteredSessions = normalizedSessions.filter(
      (session, index) => keptFlags[index] === true || retainedAncestorIds.has(session.sessionId),
    );
  } else {
    filteredSessions = normalizedSessions;
  }
  const rawEnrichedSessions = filteredSessions.map((session) => {
    const taskCtx = resolveSessionExternalTaskContext(session);
    return taskCtx === undefined ? session : { ...session, externalTask: taskCtx };
  });
  const enrichedSessions = adoptExternalTaskWorkspaceRefSubagents(rawEnrichedSessions);
  const sessionById = new Map<string, WorkWaveSessionInput>(
    enrichedSessions.map((session) => [session.sessionId, session]),
  );
  const windowsByCwd = buildOrchestratorWindowsByCwd(enrichedSessions, sessionById);
  const sortedOrchCwds = [...windowsByCwd.keys()].sort(
    (left, right) => right.length - left.length || left.localeCompare(right),
  );

  const workspaceIdBySessionId = new Map<string, string>();
  const computeOwnWorkspaceId = (session: WorkWaveSessionInput): string => {
    const taskCtx = session.externalTask;
    const pathInfo = parseExternalTaskWorkdirPath(session.cwd);
    if (taskCtx !== undefined || pathInfo !== undefined) {
      const rootKey =
        nonEmpty(taskCtx?.rootIdentifier) ??
        nonEmpty(taskCtx?.rootIssueId) ??
        nonEmpty(taskCtx?.identifier) ??
        nonEmpty(taskCtx?.issueId) ??
        pathInfo?.taskShortId ??
        session.sessionId;
      return formatExternalTaskWorkspaceId(taskCtx?.provider ?? pathInfo?.provider, rootKey);
    }
    return (
      findParentOrchestratorWorkspaceId(session, windowsByCwd, sortedOrchCwds, sessionById) ??
      normalizeWorkspaceId(session.cwd, session.sessionId)
    );
  };
  const workspaceIdOf = (session: WorkWaveSessionInput): string => {
    const cached = workspaceIdBySessionId.get(session.sessionId);
    if (cached !== undefined) {
      return cached;
    }
    const root = resolveRootAncestor(session, sessionById);
    const resolved =
      root.sessionId !== session.sessionId
        ? workspaceIdOf(root)
        : computeOwnWorkspaceId(session);
    workspaceIdBySessionId.set(session.sessionId, resolved);
    return resolved;
  };

  const grouped = new Map<string, WorkWaveSessionInput[]>();
  for (const session of enrichedSessions) {
    const workspaceId = workspaceIdOf(session);
    const bucket = grouped.get(workspaceId);
    if (bucket === undefined) {
      grouped.set(workspaceId, [session]);
    } else {
      bucket.push(session);
    }
  }

  const summaries: WorkspaceSummary[] = [];
  for (const [workspaceId, groupSessions] of grouped) {
    summaries.push(
      buildWorkspaceSummary(
        workspaceId,
        groupSessions,
        waveGapMs,
        maxWaves,
        options?.gitTruthByCwd,
        options?.policyEvaluationByCwd,
        options?.historicalTrapByCwd,
        nowMs,
        options?.sessionFootprintBySessionId,
        options?.silentRiskInputByCwd,
        options?.checkpointInputByCwd,
        options?.pendingSteeringByCwd,
        enrichedSessions,
        options?.checkpointInputByWaveId,
        options?.pendingSteeringBySessionId,
        options?.coldCacheAlertEnabled,
        options?.hygieneSuppressionMap,
        options?.autoCompactReceiptByWaveId,
        options?.autoCompactReceiptBySessionId,
        options?.contextBudgetBySessionId,
        options?.autoCompactStatusBySessionId,
        options?.checklistOverlayBySessionId,
        options?.cacheKeepaliveContextBySessionId,
      ),
    );
  }

  summaries.sort((left, right) => {
    const leftRank = workspaceActivityRank(left);
    const rightRank = workspaceActivityRank(right);
    if (leftRank !== rightRank) {
      return rightRank - leftRank;
    }
    if (right.lastActivityAt !== left.lastActivityAt) {
      return right.lastActivityAt - left.lastActivityAt;
    }
    return left.id.localeCompare(right.id);
  });

  const finalSummaries =
    nowMs === undefined
      ? summaries
      : trimWorkspaces(summaries, nowMs, idleWindowMs, maxWorkspaces, options?.pinnedWorkspaceIds);

  return attachWorktreeRelations(
    finalSummaries,
    options?.gitTruthByCwd,
    options?.silentRiskInputByCwd,
  );
}

/**
 * 计算灵动岛收起态 & 顶栏品牌展示的权威状态（Single Source of Truth）。
 *
 * macOS 客户端直接消费该结构，绝不再从原始会话列表自行重算 isBouncing / dotTone / activeTaskCount。
 */
export function buildNotchPillState(workspaces: readonly WorkspaceSummary[]): NotchPillState {
  const workspaceCount = workspaces.length;
  const activeTaskCount = workspaces.reduce(
    (sum, workspace) => sum + (workspace.isBusy ? Math.max(1, workspace.activeWorkerCount) : 0),
    0,
  );
  const isBouncing = activeTaskCount > 0;

  const focusWorkspace =
    workspaces.find((workspace) => workspace.isBusy) ??
    workspaces.find(
      (workspace) =>
        workspace.health === 'alert' ||
        workspace.waves[0]?.deliveryReceipt?.verdict === 'failing_exit' ||
        workspace.waves[0]?.stopAttribution?.severity === 'red',
    ) ??
    workspaces.find((workspace) => workspace.health === 'watch') ??
    workspaces[0];

  const busyWorkspaces = workspaces.filter((workspace) => workspace.isBusy);
  const hasBusyAlert = busyWorkspaces.some(
    (workspace) =>
      workspace.health === 'alert' ||
      workspace.waves.some(
        (wave) => wave.isRunning && wave.activeGuardrail?.severity === 'red',
      ),
  );
  const hasBusyWatch = busyWorkspaces.some(
    (workspace) =>
      workspace.health === 'watch' ||
      workspace.waves.some(
        (wave) => wave.isRunning && wave.activeGuardrail?.severity === 'amber',
      ),
  );
  const focusLatestWave = focusWorkspace?.waves[0];
  const focusLatestVerdict = focusLatestWave?.deliveryReceipt?.verdict;
  const focusStopAttribution = focusLatestWave?.stopAttribution;

  let dotTone: NotchDotTone;
  if (hasBusyAlert) {
    dotTone = 'alert';
  } else if (
    !isBouncing &&
    (focusLatestVerdict === 'failing_exit' ||
      (focusLatestWave?.activeGuardrail?.code === 'stalled' &&
        focusLatestWave.activeGuardrail.severity !== 'amber') ||
      focusStopAttribution?.severity === 'red')
  ) {
    dotTone = 'alert';
  } else if (hasBusyWatch) {
    dotTone = 'watch';
  } else if (
    !isBouncing &&
    (focusLatestVerdict === 'unverified_mutation' ||
      (focusLatestWave?.activeGuardrail?.code === 'stalled' &&
        focusLatestWave.activeGuardrail.severity === 'amber') ||
      (focusStopAttribution?.blame === 'llm' && focusStopAttribution.severity === 'amber'))
  ) {
    dotTone = 'watch';
  } else if (isBouncing) {
    dotTone = 'active';
  } else {
    dotTone = 'idle';
  }

  let brandAgentType = 'pi';
  if (focusWorkspace !== undefined) {
    const firstRunningWave = focusWorkspace.waves.find((wave) => wave.isRunning);
    const latestWave = focusWorkspace.waves[0];
    brandAgentType =
      nonEmpty(firstRunningWave?.orchestratorAgentType) ??
      nonEmpty(latestWave?.orchestratorAgentType) ??
      nonEmpty(focusWorkspace.agentTypes[0]) ??
      'pi';
  }

  return {
    isBouncing,
    dotTone,
    brandAgentType,
    activeTaskCount,
    ...(focusWorkspace === undefined ? {} : { focusWorkspaceId: focusWorkspace.id }),
    workspaceCount,
  };
}
