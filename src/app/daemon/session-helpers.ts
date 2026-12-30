import type {
  ActionStartedFact,
  ExternalTaskContext,
  FactEvent,
  LifecycleState,
  ProcessProbeResult,
  SemanticAnnotation,
  SessionProjection,
  StalledCommandDiagnosis,
} from '../../domain/types.js';
import type {
  ActiveToolStatus,
  BeaconEvent,
  SessionEnginePort,
  TerminalRoutingHint,
} from '../../ports/index.js';
import { resolveProjectNameFromCwd } from '../../domain/external-task.js';
import { humanizeToolInfo } from '../../domain/turn-projector.js';

export const DEFAULT_STALL_TIMEOUT_MS = 150_000;
export const DEFAULT_THINKING_STALL_TIMEOUT_MS = 10 * 60 * 1000;
export const DEFAULT_MAX_L2_PER_SESSION = 12;
export const DEFAULT_MAX_TURNS_AUTO_DIAGNOSE = 4;
export const STALL_CHECK_INTERVAL_MS = 10_000;
export const DETERMINISTIC_SETTLE_GRACE_MS = 10_000;
export const IDLE_INACTIVE_AFTER_MS = 30 * 60 * 1000;
export const EMPTY_SHELL_PRUNE_AFTER_MS = 60 * 1000;

/**
 * 顶层会话上限。v0.5 把「同目录折叠」改成「工作区聚合」：并发 worker 必须全部保留，
 * 才能让 `buildWorkspaceSummaries` 把它们归到同一个 parallel_wave 里。
 * v0.6 多源并存（Pi worker + Antigravity 主控会话常常同处一个 cwd，AGY 还会同时
 * 挂着几个历史会话），16 条会被互相挤掉，所以放宽到 32，但仍是硬上限。
 */
export const MAX_SNAPSHOT_SESSIONS = 32;
export const RECENT_FACT_LIMIT = 40;
/** 长轮次抽样：mutate 簇（started + 配对 finished）与报错 finished 的保留上限。 */
const MAX_MUTATE_CLUSTER_FACTS = 16;
const MAX_ERROR_FACT_FACTS = 8;
/** 每条会话保留的未收尾工具调用上限（防止长会话里残留 callId 无限堆积）。 */
const MAX_PENDING_TOOL_CALLS = 64;

export const LIVE_STATE_LABELS: Readonly<Record<LifecycleState, string>> = {
  idle: '空闲',
  thinking: '思考中',
  executing_tool: '执行工具',
  waiting_user: '等待确认',
  compacting: '压缩上下文',
  aborted: '已中断',
  stalled: '疑似卡住',
};

export const PHASE_TITLES = {
  exploring: '探索代码',
  mutating: '修改实现',
  verifying: '编译验证',
  recovering: '纠偏回归',
} as const;

export interface SessionRecord {
  readonly key: string;
  /** Authoritative id: the JSONL session id once facts arrive, else the beacon's. */
  sessionId: string;
  readonly aliases: Set<string>;
  agentType: string;
  cwd: string;
  projectName: string;
  sourcePath?: string;
  parentSessionId?: string;
  subagentType?: string;
  isActive: boolean;
  lastActivityAt: number;
  liveState: LifecycleState;
  activeTool?: ActiveToolStatus;
  /** true = `activeTool` 来自 Layer 1 事实（日志型数据源），而不是扩展的 beacon。 */
  activeToolFromFacts: boolean;
  /** 当前 `activeTool` 被守护进程首次观测到的毫秒时间戳（排除 LLM 思考耗时对 `fact.ts` 的污染）。 */
  activeToolObservedAt?: number;
  /** callId → 尚未收到配对 `action_finished` 的 `action_started`（保留真实 startedAt）。 */
  pendingToolCalls: Map<string, ActionStartedFact>;
  waitingPrompt?: string;
  /** Once a beacon touched this session it owns the live state machine. */
  beaconDriven: boolean;
  /** Whether a Pi beacon event was received over Unix socket in this daemon lifetime. */
  piBeaconSeenViaSocket?: boolean;
  /** Last reported Pi beacon content fingerprint (12-char SHA-256 hex). */
  piBeaconFingerprint?: string;
  /** 是否观测到真实活动（prompt/工具/交互/事实）；纯 `session_start`/`session_end` 不置位。 */
  hasSeenRealActivity?: boolean;
  engine: SessionEnginePort;
  /** Recent Layer 1 facts, kept to build turn/manual L2 requests. */
  facts: readonly FactEvent[];
  diagnosedEpisodes: Set<string>;
  /** `${turn.id}::${turn.contentHash}` keys already diagnosed (completed or alert). */
  diagnosedTurnSignatures: Set<string>;
  /** `${turn.id}::${alertKey}` keys already auto-diagnosed via `alert_review` in `alerts_only`. */
  readonly autoDiagnosedAlertKeys: Set<string>;
  /** Turn IDs that already received one in-progress preview narrative. */
  previewedRunningTurns: Set<string>;
  inFlightEpisodes: Set<string>;
  l2Issued: number;
  draining: boolean;
  stalledDiagnosis?: StalledCommandDiagnosis;
  lastProbeAt?: number;
  probeInFlight?: boolean;
  probeCallId?: string;
  probeResult?: ProcessProbeResult;
  /** 标识当前 `waiting_user` 由超过完整 SLO 后的进程探针 `not_found` 触发，等待确认或进程启动恢复。 */
  nativeConfirmProbeCallId?: string;
  /** 普通命令首次探针返回 `not_found` 的 callKey，需等待二次确认以排除刚结束尚未落盘的短命令。 */
  pendingConfirmFirstNotFoundCallKey?: string;
  externalTask?: ExternalTaskContext;
  externalTaskResolveInFlight?: boolean;
  externalTaskResolvedAt?: number;
  externalTaskResolvedKey?: string;
  terminal?: TerminalRoutingHint;
}

export function collapse(text: string): string {
  return text.replace(/\s+/gu, ' ').trim();
}

export function nonEmpty(value: string | undefined): string | undefined {
  if (value === undefined) {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed.length === 0 ? undefined : trimmed;
}

/** 会话是否正在干活（并发会话都要在顶部看得见，交给工作区层去聚合）。 */
export const isBusyState = (state: LifecycleState): boolean =>
  state === 'thinking' ||
  state === 'executing_tool' ||
  state === 'compacting' ||
  state === 'waiting_user';

/** cwd 归一：反斜杠转正斜杠 + 去尾斜杠（同一目录的会话才能对上）。 */
export function normalizeCwdKey(cwd: string): string {
  return cwd.replace(/\\/gu, '/').replace(/\/+$/u, '').trim();
}

/** Readable project label: turn bare home dir (`/Users/foo`) into `~ 主目录` instead of username. */
export function projectNameOf(cwd: string): string {
  return resolveProjectNameFromCwd(cwd);
}

export function toolDetailOf(event: BeaconEvent): string | undefined {
  const snippet = nonEmpty(event.commandSnippet);
  if (snippet !== undefined) {
    return collapse(snippet).slice(0, 512);
  }
  return nonEmpty(event.targetPath);
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * 长轮次的保序代表性抽样（替代无脑 `slice(-RECENT_FACT_LIMIT)`）。
 *
 * 79 动作的长轮次里，前半段的 edit/write 会被尾部切片直接丢掉，模型于是看不到
 * 「它到底改了什么」，只能胡编一段未修改。抽样策略按信号优先级：
 *   a) 全部 user_prompt（本轮意图）；mutate 的 action_started + 配对的 action_finished（≤16）；
 *      报错的 action_finished（≤8）；
 *   b) 剩余名额从尾部往前补（确保收尾验证与最后的 assistant_note 在内）；
 *   c) 最终按原始时间顺序输出，总数 ≤ limit。
 */
export function selectRepresentativeFacts(
  facts: readonly FactEvent[],
  limit: number,
): readonly FactEvent[] {
  if (facts.length <= limit) {
    return [...facts];
  }

  const keep = new Set<number>();
  const take = (index: number): void => {
    if (index < 0 || index >= facts.length || keep.size >= limit) {
      return;
    }
    keep.add(index);
  };

  for (let index = 0; index < facts.length; index += 1) {
    if (facts[index]?.kind === 'user_prompt') {
      take(index);
    }
  }

  let mutateBudget = MAX_MUTATE_CLUSTER_FACTS;
  for (let index = 0; index < facts.length && mutateBudget > 0; index += 1) {
    const fact = facts[index];
    if (fact === undefined || fact.kind !== 'action_started' || fact.category !== 'mutate') {
      continue;
    }
    if (keep.has(index)) {
      continue;
    }
    take(index);
    mutateBudget -= 1;
    for (let next = index + 1; next < facts.length; next += 1) {
      const candidate = facts[next];
      if (candidate === undefined) {
        continue;
      }
      if (candidate.kind !== 'action_finished' || candidate.callId !== fact.callId) {
        continue;
      }
      if (!keep.has(next) && mutateBudget > 0) {
        take(next);
        mutateBudget -= 1;
      }
      break;
    }
  }

  let errorBudget = MAX_ERROR_FACT_FACTS;
  for (let index = 0; index < facts.length && errorBudget > 0; index += 1) {
    const fact = facts[index];
    if (fact === undefined || fact.kind !== 'action_finished' || !fact.isError) {
      continue;
    }
    if (keep.has(index)) {
      continue;
    }
    take(index);
    errorBudget -= 1;
  }

  for (let index = facts.length - 1; index >= 0 && keep.size < limit; index -= 1) {
    if (!keep.has(index)) {
      take(index);
    }
  }

  return [...keep]
    .sort((left, right) => left - right)
    .map((index) => facts[index] as FactEvent);
}

/** 末尾的 lifecycle 事实（日志型数据源用它镜像真实运行状态）。 */
export function lastLifecycleFact(
  events: readonly FactEvent[],
): Extract<FactEvent, { kind: 'lifecycle' }> | undefined {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index];
    if (event !== undefined && event.kind === 'lifecycle') {
      return event;
    }
  }
  return undefined;
}

/**
 * L2 stage title of the newest episode that has an accepted annotation.
 * Rejected hallucinations never reach the headline.
 */
export function latestAcceptedStageTitle(projection: SessionProjection): string | undefined {
  const byTurn = new Map<string, SemanticAnnotation>();
  const byEpisode = new Map<string, SemanticAnnotation>();
  for (const annotation of projection.annotations) {
    if (annotation.verificationStatus !== 'accepted') {
      continue;
    }
    if (nonEmpty(annotation.stageTitle) === undefined) {
      continue;
    }
    if (annotation.targetTurnId !== undefined) {
      const existingTurn = byTurn.get(annotation.targetTurnId);
      if (existingTurn === undefined || annotation.createdAt >= existingTurn.createdAt) {
        byTurn.set(annotation.targetTurnId, annotation);
      }
    }
    const existing = byEpisode.get(annotation.targetEpisodeId);
    if (existing === undefined || annotation.createdAt >= existing.createdAt) {
      byEpisode.set(annotation.targetEpisodeId, annotation);
    }
  }
  const turns = projection.turns ?? [];
  if (byTurn.size > 0 && turns.length > 0) {
    for (let index = turns.length - 1; index >= 0; index -= 1) {
      const turn = turns[index];
      if (turn === undefined) continue;
      const annotation = byTurn.get(turn.id);
      if (annotation !== undefined) {
        return collapse(annotation.stageTitle ?? '');
      }
    }
  }
  if (byEpisode.size === 0) {
    return undefined;
  }
  const episodes = projection.episodes;
  for (let index = episodes.length - 1; index >= 0; index -= 1) {
    const episode = episodes[index];
    if (episode === undefined) {
      continue;
    }
    const annotation = byEpisode.get(episode.id);
    if (annotation !== undefined) {
      return collapse(annotation.stageTitle ?? '');
    }
  }
  return undefined;
}

/**
 * One dense human sentence for the collapsed notch pill (M4).
 * Priority: prompt > red guardrail > L2 stage title > running tool > live progress > deterministic phase.
 */
export function computeSessionHeadline(
  record: Pick<SessionRecord, 'liveState' | 'waitingPrompt' | 'activeTool' | 'activeToolFromFacts'>,
  projection: SessionProjection,
): string {
  if (record.liveState === 'waiting_user') {
    const prompt = nonEmpty(record.waitingPrompt);
    return prompt === undefined ? '等待确认 · 等待用户输入' : `等待确认 · ${collapse(prompt)}`;
  }

  const turns = projection.turns ?? [];
  const latestTurn = turns.length > 0 ? turns[turns.length - 1] : undefined;
  if (latestTurn?.isRunning === true && latestTurn.activeGuardrail?.severity === 'red') {
    const reason = nonEmpty(latestTurn.activeGuardrail.reason);
    if (reason !== undefined) {
      return collapse(reason);
    }
  }

  const stageTitle = latestAcceptedStageTitle(projection);
  if (stageTitle !== undefined && stageTitle.length > 0) {
    return stageTitle;
  }

  // 事实推导出的 activeTool 只用于「当前步骤已耗时」与详情展示，
  // headline 仍由确定性阶段摘要/护栏/beacon 工具描述决定（保持既有行为不回归）。
  const activeTool = record.activeToolFromFacts ? undefined : record.activeTool;
  if (activeTool !== undefined) {
    const info = humanizeToolInfo(activeTool.toolName);
    const prefix =
      info.kind === 'other' ? `正在${info.actionPhrase}` : `正在${info.actionPhrase}`;
    const detail = nonEmpty(activeTool.detail);
    return detail === undefined
      ? prefix
      : `${prefix} · ${collapse(detail).slice(0, 60)}`;
  }

  if (latestTurn?.isRunning === true) {
    const progress = nonEmpty(latestTurn.liveProgressNote);
    if (progress !== undefined) {
      return collapse(progress).slice(0, 60);
    }
  }

  return formatPhaseSummary(projection, record.liveState);
}

export function formatPhaseSummary(projection: SessionProjection, state: LifecycleState): string {
  const episodes = projection.episodes;
  const episode = episodes[episodes.length - 1];
  if (episode === undefined) {
    switch (state) {
      case 'idle':
        return '空闲 · 等待指令';
      case 'thinking':
        return '思考中 · 尚未产生动作';
      case 'compacting':
        return '正在压缩上下文';
      case 'stalled':
        return '疑似卡住 · 长时间无新动作';
      case 'aborted':
        return '已中断 · 等待新指令';
      default:
        return LIVE_STATE_LABELS[state] ?? state;
    }
  }
  const title = PHASE_TITLES[episode.phase] ?? '执行中';
  if (episode.phase === 'verifying') {
    if (episode.verifyPassCount > 0) {
      return `${title} · 已通过`;
    }
    if (episode.verifyFailCount > 0) {
      return `${title} · ${episode.verifyFailCount} 次失败`;
    }
  }
  return `${title} · ${episode.actionCount} 步`;
}

export function settledLifecycleState(
  record: Pick<SessionRecord, 'agentType' | 'facts' | 'engine' | 'pendingToolCalls'>,
): 'idle' | 'aborted' | undefined {
  if (record.agentType === 'antigravity') {
    return undefined;
  }
  if (record.facts.length === 0) {
    return undefined;
  }
  const projection = record.engine.getProjection();
  if (projection.lifecycleState !== 'idle' && projection.lifecycleState !== 'aborted') {
    return undefined;
  }
  const lastTurn = projection.turns[projection.turns.length - 1];
  if (lastTurn !== undefined && lastTurn.isRunning) {
    return undefined;
  }
  if (record.pendingToolCalls.size !== 0) {
    return undefined;
  }
  return projection.lifecycleState;
}

export function isDeterministicallySettled(
  record: Pick<SessionRecord, 'agentType' | 'facts' | 'engine' | 'pendingToolCalls'>,
): boolean {
  return settledLifecycleState(record) !== undefined;
}

/** 维护 callId → 未收尾 `action_started` 的索引（新用户轮次 / 收尾 / 重置时清除旧轮次幽灵）。 */
export function trackPendingToolCalls(
  pendingToolCalls: Map<string, ActionStartedFact>,
  events: readonly FactEvent[],
): void {
  for (const event of events) {
    if (event.kind === 'user_prompt') {
      pendingToolCalls.clear();
      continue;
    }
    if (event.kind === 'action_started') {
      pendingToolCalls.set(event.callId, event);
      while (pendingToolCalls.size > MAX_PENDING_TOOL_CALLS) {
        const oldest = pendingToolCalls.keys().next();
        if (oldest.done === true) break;
        pendingToolCalls.delete(oldest.value);
      }
      continue;
    }
    if (event.kind === 'action_finished') {
      pendingToolCalls.delete(event.callId);
      continue;
    }
    if (event.kind === 'lifecycle') {
      if (event.approvedCallIds !== undefined && event.approvedCallIds.length > 0) {
        for (const callId of event.approvedCallIds) {
          const existing = pendingToolCalls.get(callId);
          if (existing !== undefined && existing.requiresApprovalHint === true) {
            const { requiresApprovalHint: _cleared, ...rest } = existing;
            pendingToolCalls.set(callId, rest);
          }
        }
      }
    }
  }
}

/** 计算当前活跃工具用于探针结果关联的稳定 key。 */
export function activeToolCallKey(tool: ActiveToolStatus | undefined): string | undefined {
  if (tool === undefined) {
    return undefined;
  }
  return tool.callId ?? `${tool.toolName}:${tool.startedAt}`;
}

/** 当前工具切换或清空时，清除已失效的探针缓存，避免旧结果串台。 */
export function clearStaleProbeState(record: SessionRecord): void {
  const currentKey = activeToolCallKey(record.activeTool);
  if (record.probeCallId !== currentKey) {
    record.probeResult = undefined;
    record.probeCallId = undefined;
    record.lastProbeAt = undefined;
  }
  if (record.nativeConfirmProbeCallId !== currentKey) {
    record.nativeConfirmProbeCallId = undefined;
  }
  if (record.pendingConfirmFirstNotFoundCallKey !== currentKey) {
    record.pendingConfirmFirstNotFoundCallKey = undefined;
  }
}

function pendingToolPriority(fact: ActionStartedFact): number {
  if (fact.requiresApprovalHint === true) return 2;
  if (nonEmpty(fact.command) !== undefined || fact.tool.toLowerCase().startsWith('mcp_')) return 1;
  return 0;
}

/**
 * 日志型数据源（无 beacon）的 `activeTool` 从 Layer 1 事实推导：
 * 同一个 callId 的 `startedAt` 一旦定下就不再变，前端「当前步骤已耗时」才是真实累计时间。
 * beacon 驱动的会话由 `tool_start`/`tool_end` 拥有该字段，这里绝不插手。
 */
export function deriveActiveToolFromFacts(record: SessionRecord, now: number): void {
  if (record.beaconDriven) return;
  if (record.liveState === 'idle' || record.liveState === 'aborted') {
    // 会话已收工：滞后的未配对 start 不能继续冒充「当前步骤」。
    record.pendingToolCalls.clear();
    if (record.activeTool !== undefined && record.activeToolFromFacts) {
      record.activeTool = undefined;
      record.activeToolObservedAt = undefined;
    }
    record.activeToolFromFacts = false;
    record.stalledDiagnosis = undefined;
    clearStaleProbeState(record);
    return;
  }

  let latest: ActionStartedFact | undefined;
  let latestPriority = -1;
  for (const fact of record.pendingToolCalls.values()) {
    const priority = pendingToolPriority(fact);
    if (
      latest === undefined ||
      priority > latestPriority ||
      (priority === latestPriority && fact.ts > latest.ts)
    ) {
      latest = fact;
      latestPriority = priority;
    }
  }
  if (latest === undefined) {
    if (record.activeToolFromFacts) {
      record.activeTool = undefined;
      record.activeToolObservedAt = undefined;
      record.activeToolFromFacts = false;
      clearStaleProbeState(record);
    }
    return;
  }

  const nextRequiresApprovalHint = latest.requiresApprovalHint === true ? true : undefined;
  const rawSummary = nonEmpty(latest.toolSummary);
  const nextToolSummary =
    rawSummary === undefined ? undefined : collapse(rawSummary).slice(0, 140);

  const existing = record.activeTool;
  if (existing !== undefined && existing.callId === latest.callId) {
    // 同一步骤的后续批次：保留首次看到的 startedAt，并回填可能新增的审批/摘要提示。
    if (
      existing.requiresApprovalHint !== nextRequiresApprovalHint ||
      existing.toolSummary !== nextToolSummary
    ) {
      record.activeTool = {
        ...(existing.callId === undefined ? {} : { callId: existing.callId }),
        toolName: existing.toolName,
        startedAt: existing.startedAt,
        ...(existing.detail === undefined ? {} : { detail: existing.detail }),
        ...(nextRequiresApprovalHint === true ? { requiresApprovalHint: true } : {}),
        ...(nextToolSummary === undefined ? {} : { toolSummary: nextToolSummary }),
      };
    }
    return;
  }

  const rawDetail = nonEmpty(latest.targetPath) ?? nonEmpty(latest.command);
  record.activeTool = {
    toolName: latest.tool,
    startedAt: latest.ts > 0 ? latest.ts : now,
    callId: latest.callId,
    ...(rawDetail === undefined ? {} : { detail: collapse(rawDetail).slice(0, 512) }),
    ...(nextRequiresApprovalHint === true ? { requiresApprovalHint: true } : {}),
    ...(nextToolSummary === undefined ? {} : { toolSummary: nextToolSummary }),
  };
  record.activeToolFromFacts = true;
  record.activeToolObservedAt = now;
  clearStaleProbeState(record);
}

/**
 * 解析当前活跃工具最完整的命令行：
 * 即使旧版 beacon 将 `activeTool.detail` 截断在 160 字符，只要 `pendingToolCalls` 中
 * 同一 callId（或同工具最新未结束调用）已有更完整的 `fact.command`，优先取事实流里的完整命令。
 */
export function resolveFullCommandDetail(record: SessionRecord): string | undefined {
  const activeTool = record.activeTool;
  if (activeTool === undefined) {
    return undefined;
  }
  const detail = nonEmpty(activeTool.detail);
  const activeToolName = activeTool.toolName.trim().toLowerCase();

  let matchedFact: ActionStartedFact | undefined;
  if (activeTool.callId !== undefined) {
    const byCallId = record.pendingToolCalls.get(activeTool.callId);
    if (byCallId !== undefined && nonEmpty(byCallId.command) !== undefined) {
      matchedFact = byCallId;
    }
  }
  if (matchedFact === undefined) {
    for (const fact of record.pendingToolCalls.values()) {
      if (
        fact.tool.trim().toLowerCase() === activeToolName &&
        nonEmpty(fact.command) !== undefined &&
        (matchedFact === undefined || fact.ts >= matchedFact.ts)
      ) {
        matchedFact = fact;
      }
    }
  }

  const factCommand = nonEmpty(matchedFact?.command);
  if (factCommand === undefined) {
    return detail;
  }
  if (detail === undefined) {
    return factCommand;
  }
  if (
    factCommand.length > detail.length ||
    (detail.endsWith('…') && factCommand.length >= detail.length)
  ) {
    return factCommand;
  }
  return detail;
}

function normalizeCwdForSibling(cwd: string): string {
  const trimmed = cwd.trim().replace(/\/+$/u, '');
  return trimmed.length === 0 && cwd.trim().startsWith('/') ? '/' : trimmed;
}

/**
 * 同一个主控下是否有活跃子任务，或同一个 cwd 下是否还有别的会话正在干活
 * （AGY 主控往往在等子任务回执或 `hc wait`，此时绝不能把主控误判为 stalled）。
 */
export function hasBusySibling(
  record: SessionRecord,
  records: Iterable<SessionRecord>,
  now: number,
  stallTimeoutMs: number,
): boolean {
  const myCwd = normalizeCwdForSibling(record.cwd);
  for (const other of records) {
    if (other.key === record.key) continue;
    if (!other.isActive || !isBusyState(other.liveState)) continue;
    // 1) 显式父子归属：只要直属子任务还在活跃运行（未进入 stalled），主控等待永远合法。
    if (nonEmpty(other.parentSessionId) === record.sessionId) {
      return true;
    }
    // 2) 同 cwd 兄弟会话（如 Pi worker）：保持原有超时窗检查。
    if (myCwd.length > 0 && normalizeCwdForSibling(other.cwd) === myCwd) {
      if (now - other.lastActivityAt <= stallTimeoutMs) {
        return true;
      }
    }
  }
  return false;
}
