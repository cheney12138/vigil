import type { LifecycleState } from '../../domain/types.js';
import type {
  BeaconEventKind,
  InteractionRequest,
  InteractionResponse,
  IpcServerMessage,
} from '../../ports/index.js';
import type { ForegroundDeferralDecision } from './foreground-deferral.js';
import { collapse, nonEmpty, type SessionRecord } from './session-helpers.js';

/** 交互请求默认存活时长（hook 没给 expiresAt 时）。 */
const DEFAULT_INTERACTION_TTL_MS = 600_000;
/** 超时定时器上下限：太短会在 UI 连上之前就回退，太长会把 hook 挂死。 */
const MIN_INTERACTION_TTL_MS = 1_000;
const MAX_INTERACTION_TTL_MS = 900_000;

const ORPHAN_DRAIN_EVENT_KINDS: ReadonlySet<BeaconEventKind> = new Set([
  'tool_end',
  'agent_settled',
  'user_prompt_submit',
  'session_end',
]);
const TURN_OR_SESSION_BOUNDARY_KINDS: ReadonlySet<BeaconEventKind> = new Set([
  'user_prompt_submit',
  'agent_settled',
  'session_end',
]);
/** 会话级 always_allow 记忆容量上限（防长期运行进程内存无界增长）。 */
const MAX_ALWAYS_ALLOW_SESSIONS = 128;
const MAX_ALWAYS_ALLOW_RULES_PER_SESSION = 64;

function permissionSignatureKey(request: InteractionRequest): string {
  const toolKey = request.toolName.trim().toLowerCase();
  const rawCommand = nonEmpty(request.command);
  const commandKey = rawCommand === undefined ? '' : collapse(rawCommand);
  return `${toolKey}::${commandKey}`;
}

/** 一条挂起中的交互请求（hook 在阻塞等回答，Daemon 记着怎么收口）。 */
interface PendingInteractionEntry {
  readonly request: InteractionRequest;
  readonly resolve: (response: InteractionResponse) => void;
  readonly deadlineAt: number;
  timer?: ReturnType<typeof setTimeout>;
  /** 该请求临时把哪个会话置成了 `waiting_user`（处理完要恢复现场）。 */
  readonly sessionKey?: string;
  readonly previousLiveState?: LifecycleState;
  readonly previousWaitingPrompt?: string;
  readonly previousIsActive?: boolean;
}

/** 交互请求转成一句话「在等什么」，既是 headline 也是 waitingPrompt。 */
export function interactionPromptOf(request: InteractionRequest): string {
  if (request.kind === 'question') {
    const first = request.questions?.[0]?.question;
    const question = nonEmpty(first);
    return question === undefined ? '等待你回答问题' : `等待你回答 · ${collapse(question).slice(0, 60)}`;
  }
  const detail = nonEmpty(request.command) ?? nonEmpty(request.reason);
  return detail === undefined ? '等待你确认操作' : `等待你确认 · ${collapse(detail).slice(0, 60)}`;
}

export interface InteractionBrokerOptions {
  readonly findSession: (request: InteractionRequest) => SessionRecord | undefined;
  readonly getSessionByKey: (key: string) => SessionRecord | undefined;
  readonly onSessionUpdated: (record: SessionRecord) => void;
  readonly broadcast: (message: IpcServerMessage) => void;
  readonly now: () => number;
  readonly log: (message: string) => void;
  readonly shouldDeferToForeground?: (
    request: InteractionRequest,
  ) => Promise<ForegroundDeferralDecision> | ForegroundDeferralDecision;
}

/**
 * v0.9 阻塞式 Hook ⇄ UI 交互总线协调器：
 * 管理挂起队列、TTL 超时回退、会话 `waiting_user` 现场保存/恢复、客户端断连清理与停机兜底。
 */
export class InteractionBroker {
  private readonly pendingInteractions = new Map<string, PendingInteractionEntry>();
  /** sessionId → 已点击「本次会话始终允许」的工具签名集合。 */
  private readonly sessionAlwaysAllowed = new Map<string, Set<string>>();
  private readonly options: InteractionBrokerOptions;

  constructor(options: InteractionBrokerOptions) {
    this.options = options;
  }

  /** 所有未过期的挂起交互请求（按 createdAt 升序）：重连的 UI 靠它重建确认卡。 */
  getPendingInteractions(): readonly InteractionRequest[] {
    const now = this.options.now();
    return [...this.pendingInteractions.values()]
      .filter((entry) => entry.deadlineAt > now)
      .map((entry) => entry.request)
      .sort(
        (left, right) =>
          left.createdAt - right.createdAt || left.requestId.localeCompare(right.requestId),
      );
  }

  /** 指定会话当前是否仍有未过期的挂起交互请求（防 watchdog 误收口合法等待态）。 */
  hasPendingForSession(
    record: Pick<SessionRecord, 'key' | 'sessionId' | 'aliases'>,
  ): boolean {
    const now = this.options.now();
    for (const entry of this.pendingInteractions.values()) {
      if (entry.deadlineAt <= now) continue;
      if (
        entry.sessionKey === record.key ||
        entry.request.sessionId === record.sessionId ||
        record.aliases.has(entry.request.sessionId)
      ) {
        return true;
      }
    }
    return false;
  }

  /** 清理指定会话的 always_allow 记忆（session_end 或会话移除时回收）。 */
  clearSessionAlwaysAllowed(sessionId: string): void {
    const normalized = nonEmpty(sessionId);
    if (normalized === undefined) return;
    this.sessionAlwaysAllowed.delete(normalized);
  }

  /**
   * hook 发起阻塞式交互请求（权限确认 / 提问），等灵动岛回执。
   * 若已命中本次会话 `always_allow` 记忆，直接秒回放行；
   * 没有任何 UI 订阅者或命中前台宿主退让策略时必须 **零延迟** 回退原生弹窗，绝不干等超时。
   */
  async handleRequest(
    request: InteractionRequest,
    context: { readonly hasSubscribers: boolean },
  ): Promise<InteractionResponse> {
    if (this.matchesSessionAlwaysAllowed(request)) {
      this.options.log(
        `交互请求命中会话级 always_allow 规则，自动放行（${request.sessionId} / ${request.toolName}）`,
      );
      return {
        requestId: request.requestId,
        action: 'allow',
        reason: '已命中本次会话始终允许规则',
      };
    }
    if (!context.hasSubscribers) {
      return {
        requestId: request.requestId,
        action: 'fallback_native',
        reason: 'no_ui_subscribers',
      };
    }
    if (this.options.shouldDeferToForeground !== undefined) {
      let decision: ForegroundDeferralDecision | undefined;
      try {
        decision = await this.options.shouldDeferToForeground(request);
      } catch {
        decision = undefined;
      }
      if (decision?.defer === true) {
        this.options.log(
          `交互请求已前台退让（${request.agentType} / ${request.toolName}）：${decision.reason}`,
        );
        return {
          requestId: request.requestId,
          action: 'fallback_native',
          reason: `foreground_host:${decision.reason}`,
        };
      }
    }
    return this.enqueue(request);
  }

  /** 入队挂起请求，设置超时定时器，同步会话 `waiting_user` 并广播 `interaction_prompt`。 */
  enqueue(request: InteractionRequest): Promise<InteractionResponse> {
    const fallback = (reason: string): InteractionResponse => ({
      requestId: request.requestId,
      action: 'fallback_native',
      reason,
    });

    // 同一 requestId 重复上报（hook 重试）：先把旧的收口，绝不遗留悬挂 Promise。
    if (this.pendingInteractions.has(request.requestId)) {
      this.settle(request.requestId, fallback('superseded'));
    }

    // 重放去重：同 session / kind / toolName 且 (toolUseId 匹配 或 command 相同) 的挂起项先收口。
    const incomingToolUseId = nonEmpty(request.toolUseId);
    const incomingCommand = nonEmpty(request.command);
    for (const [existingId, existingEntry] of [...this.pendingInteractions.entries()]) {
      const prev = existingEntry.request;
      if (
        prev.sessionId !== request.sessionId ||
        prev.kind !== request.kind ||
        prev.toolName !== request.toolName
      ) {
        continue;
      }
      const toolUseMatches =
        incomingToolUseId !== undefined && nonEmpty(prev.toolUseId) === incomingToolUseId;
      const commandMatches =
        incomingCommand !== undefined && nonEmpty(prev.command) === incomingCommand;
      if (toolUseMatches || commandMatches) {
        this.settle(existingId, {
          requestId: existingId,
          action: 'fallback_native',
          reason: 'superseded',
        });
      }
    }

    return new Promise<InteractionResponse>((resolve) => {
      const now = this.options.now();
      const rawTtl =
        Number.isFinite(request.expiresAt) && request.expiresAt > 0
          ? request.expiresAt - now
          : DEFAULT_INTERACTION_TTL_MS;
      const ttl = Math.max(
        MIN_INTERACTION_TTL_MS,
        Math.min(MAX_INTERACTION_TTL_MS, rawTtl > 0 ? rawTtl : DEFAULT_INTERACTION_TTL_MS),
      );

      const record = this.options.findSession(request);
      const entry: PendingInteractionEntry = {
        request,
        resolve,
        deadlineAt: now + ttl,
        ...(record === undefined
          ? {}
          : {
              sessionKey: record.key,
              previousLiveState: record.liveState,
              previousWaitingPrompt: record.waitingPrompt,
              previousIsActive: record.isActive,
            }),
      };
      // 先入队再广播：UI 的回执必须先能找到挂起项。
      this.pendingInteractions.set(request.requestId, entry);

      const timer = setTimeout(() => {
        this.options.log(`交互请求超时回退（${request.requestId}）：${request.toolName}`);
        this.settle(request.requestId, fallback('timeout'));
      }, ttl);
      if (typeof timer.unref === 'function') timer.unref();
      entry.timer = timer;

      this.applyWaitingUserState(record, request);
      this.options.broadcast({
        type: 'interaction_prompt',
        request,
        ts: this.options.now(),
      });
    });
  }

  /** UI 回执（或 IPC 层代报的 requester_disconnected 清理）。 */
  handleResponse(response: InteractionResponse): void {
    if (!this.pendingInteractions.has(response.requestId)) {
      this.options.log(`交互回执找不到挂起项（${response.requestId}），已忽略`);
      return;
    }
    this.settle(response.requestId, response);
  }

  /** 按会话或客户端标识取消其名下所有挂起请求（断连清理时使用）。 */
  cancelForClient(clientSessionId: string, reason = 'client_disconnected'): number {
    let cancelled = 0;
    for (const [requestId, entry] of [...this.pendingInteractions.entries()]) {
      if (entry.request.sessionId !== clientSessionId && entry.sessionKey !== clientSessionId) {
        continue;
      }
      this.settle(requestId, {
        requestId,
        action: 'fallback_native',
        reason,
      });
      cancelled += 1;
    }
    return cancelled;
  }

  /** 按外部事件（如 Codex Desktop serverRequest/resolved）消解单条挂起请求；不存在则幂等无操作。 */
  cancelExternalRequest(requestId: string, reason = 'resolved_externally'): boolean {
    if (!this.pendingInteractions.has(requestId)) {
      return false;
    }
    this.settle(requestId, {
      requestId,
      action: 'fallback_native',
      reason,
    });
    return true;
  }

  /**
   * 孤儿权限与提问清理：用户在终端直接放行或结束轮次后，beacon 收到 tool_end /
   * agent_settled / user_prompt_submit / session_end，立即收口匹配的挂起卡。
   */
  resolveOrphanForActivity(input: {
    readonly sessionId: string;
    readonly agentId?: string;
    readonly toolUseId?: string;
    readonly toolName?: string;
    readonly eventKind: BeaconEventKind;
  }): number {
    if (!ORPHAN_DRAIN_EVENT_KINDS.has(input.eventKind)) {
      return 0;
    }
    const incomingAgentId = nonEmpty(input.agentId) ?? '';
    const incomingToolUseId = nonEmpty(input.toolUseId);
    const incomingToolName = nonEmpty(input.toolName)?.toLowerCase();
    const isBoundaryEvent = TURN_OR_SESSION_BOUNDARY_KINDS.has(input.eventKind);
    let settled = 0;

    for (const [requestId, entry] of [...this.pendingInteractions.entries()]) {
      if (entry.request.sessionId !== input.sessionId) continue;
      const entryAgentId = nonEmpty(entry.request.agentId) ?? '';
      if (entryAgentId !== incomingAgentId) continue;

      const entryToolUseId = nonEmpty(entry.request.toolUseId);
      if (entry.request.kind === 'question') {
        if (!isBoundaryEvent || entryToolUseId !== undefined) {
          continue;
        }
      } else if (entry.request.kind === 'permission') {
        if (
          incomingToolUseId !== undefined &&
          entryToolUseId !== undefined &&
          entryToolUseId !== incomingToolUseId
        ) {
          continue;
        }
        const matchedByToolUseId =
          incomingToolUseId !== undefined &&
          entryToolUseId !== undefined &&
          entryToolUseId === incomingToolUseId;
        if (!matchedByToolUseId && incomingToolName !== undefined) {
          const entryToolName = nonEmpty(entry.request.toolName)?.toLowerCase();
          if (entryToolName !== undefined && entryToolName !== incomingToolName) {
            continue;
          }
        }
      } else {
        continue;
      }

      this.settle(requestId, {
        requestId,
        action: 'fallback_native',
        reason: 'resolved_in_terminal',
      });
      settled += 1;
    }
    if (input.eventKind === 'session_end') {
      this.clearSessionAlwaysAllowed(input.sessionId);
    }
    return settled;
  }

  /** 停机：所有挂起交互统一 resolve 为 fallback_native，绝不留悬挂 Promise。 */
  clearAll(reason = 'daemon_stopped'): void {
    for (const requestId of [...this.pendingInteractions.keys()]) {
      this.settle(requestId, {
        requestId,
        action: 'fallback_native',
        reason,
      });
    }
    this.sessionAlwaysAllowed.clear();
  }

  /** 唯一的收口出口：清定时器 → 出队 → 记入会话豁免 → 恢复现场 → 广播 resolved → resolve Promise。 */
  private settle(requestId: string, response: InteractionResponse): InteractionResponse {
    const entry = this.pendingInteractions.get(requestId);
    if (entry === undefined) {
      return response;
    }
    this.pendingInteractions.delete(requestId);
    if (entry.timer !== undefined) {
      clearTimeout(entry.timer);
      entry.timer = undefined;
    }
    if (response.action === 'always_allow' && entry.request.kind === 'permission') {
      this.recordSessionAlwaysAllowed(entry.request);
    }
    this.restoreSessionAfterInteraction(entry);
    this.options.broadcast({
      type: 'interaction_resolved',
      requestId,
      action: response.action,
      ts: this.options.now(),
    });
    entry.resolve(response);
    return response;
  }

  private matchesSessionAlwaysAllowed(request: InteractionRequest): boolean {
    if (request.kind !== 'permission') return false;
    const sessionId = nonEmpty(request.sessionId);
    if (sessionId === undefined) return false;
    const rules = this.sessionAlwaysAllowed.get(sessionId);
    if (rules === undefined) return false;
    return rules.has(permissionSignatureKey(request));
  }

  private recordSessionAlwaysAllowed(request: InteractionRequest): void {
    const sessionId = nonEmpty(request.sessionId);
    if (sessionId === undefined) return;
    let rules = this.sessionAlwaysAllowed.get(sessionId);
    if (rules === undefined) {
      while (this.sessionAlwaysAllowed.size >= MAX_ALWAYS_ALLOW_SESSIONS) {
        const oldest = this.sessionAlwaysAllowed.keys().next();
        if (oldest.done === true) break;
        this.sessionAlwaysAllowed.delete(oldest.value);
      }
      rules = new Set<string>();
      this.sessionAlwaysAllowed.set(sessionId, rules);
    } else {
      // 刷新 LRU 顺序
      this.sessionAlwaysAllowed.delete(sessionId);
      this.sessionAlwaysAllowed.set(sessionId, rules);
    }
    const key = permissionSignatureKey(request);
    if (!rules.has(key)) {
      while (rules.size >= MAX_ALWAYS_ALLOW_RULES_PER_SESSION) {
        const oldestRule = rules.values().next();
        if (oldestRule.done === true) break;
        rules.delete(oldestRule.value);
      }
      rules.add(key);
    }
  }

  /** 把对应会话临时置为 `waiting_user`（顶部卡片一眼看出是在等人）。 */
  private applyWaitingUserState(record: SessionRecord | undefined, request: InteractionRequest): void {
    if (record === undefined) {
      return;
    }
    if (request.terminal !== undefined) {
      record.terminal = request.terminal;
    }
    record.isActive = true;
    record.liveState = 'waiting_user';
    record.waitingPrompt = interactionPromptOf(request);
    this.options.onSessionUpdated(record);
  }

  /** 只恢复「还停在我们置的 waiting_user」的会话，别把后续新状态抹掉。 */
  private restoreSessionAfterInteraction(entry: PendingInteractionEntry): void {
    const key = entry.sessionKey;
    if (key === undefined) {
      return;
    }
    const record = this.options.getSessionByKey(key);
    if (record === undefined || record.liveState !== 'waiting_user') {
      return;
    }
    const hadPreExistingWait = entry.previousLiveState === 'waiting_user';
    record.liveState =
      entry.previousLiveState !== undefined && !hadPreExistingWait
        ? entry.previousLiveState
        : 'thinking';
    record.waitingPrompt = hadPreExistingWait ? undefined : entry.previousWaitingPrompt;
    if (entry.previousIsActive !== undefined) {
      record.isActive = entry.previousIsActive;
    }
    this.options.onSessionUpdated(record);
  }
}
