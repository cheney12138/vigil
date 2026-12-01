import type { LifecycleState } from '../../domain/types.js';
import type { InteractionRequest, InteractionResponse, IpcServerMessage } from '../../ports/index.js';
import { collapse, nonEmpty, type SessionRecord } from './session-helpers.js';

/** 交互请求默认存活时长（hook 没给 expiresAt 时）。 */
const DEFAULT_INTERACTION_TTL_MS = 120_000;
/** 超时定时器上下限：太短会在 UI 连上之前就回退，太长会把 hook 挂死。 */
const MIN_INTERACTION_TTL_MS = 1_000;
const MAX_INTERACTION_TTL_MS = 300_000;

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
}

/**
 * v0.9 阻塞式 Hook ⇄ UI 交互总线协调器：
 * 管理挂起队列、TTL 超时回退、会话 `waiting_user` 现场保存/恢复、客户端断连清理与停机兜底。
 */
export class InteractionBroker {
  private readonly pendingInteractions = new Map<string, PendingInteractionEntry>();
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

  /**
   * hook 发起阻塞式交互请求（权限确认 / 提问），等灵动岛回执。
   * 没有任何 UI 订阅者时必须 **零延迟** 回退原生弹窗，绝不干等超时。
   */
  handleRequest(
    request: InteractionRequest,
    context: { readonly hasSubscribers: boolean },
  ): Promise<InteractionResponse> {
    if (!context.hasSubscribers) {
      return Promise.resolve({
        requestId: request.requestId,
        action: 'fallback_native',
        reason: 'no_ui_subscribers',
      });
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

  /** 停机：所有挂起交互统一 resolve 为 fallback_native，绝不留悬挂 Promise。 */
  clearAll(reason = 'daemon_stopped'): void {
    for (const requestId of [...this.pendingInteractions.keys()]) {
      this.settle(requestId, {
        requestId,
        action: 'fallback_native',
        reason,
      });
    }
  }

  /** 唯一的收口出口：清定时器 → 出队 → 恢复现场 → 广播 resolved → resolve Promise。 */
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

  /** 把对应会话临时置为 `waiting_user`（顶部卡片一眼看出是在等人）。 */
  private applyWaitingUserState(record: SessionRecord | undefined, request: InteractionRequest): void {
    if (record === undefined) {
      return;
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
    record.liveState = entry.previousLiveState ?? 'thinking';
    record.waitingPrompt = entry.previousWaitingPrompt;
    if (entry.previousIsActive !== undefined) {
      record.isActive = entry.previousIsActive;
    }
    this.options.onSessionUpdated(record);
  }
}
