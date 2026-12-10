import {
  DingtalkStreamBridge,
  type WebSocketFactory,
} from '../../adapters/notifier/dingtalk-stream-bridge.js';
import { DingtalkCardActionStore } from '../../domain/dingtalk-card-action.js';
import {
  DEFAULT_DINGTALK_STREAM_CONFIG,
  buildOutboundNotifyPayload,
  evaluateOutboundNotifyPolicy,
  isDingtalkStreamConfiguredForCards,
  maskRemoteNotifyConfigSecrets,
  resolveUserPresence,
  type OutboundChannelDispatchResult,
  type OutboundNotifyMessage,
  type RemoteNotifyConfig,
  type UserPresenceState,
} from '../../domain/remote-notify.js';
import type { ClientFocusState, InteractionRequest, IpcServerMessage } from '../../ports/live.js';
import type {
  DingtalkCardDecisionAck,
  DingtalkCardDecisionEvent,
  DingtalkInboundMessageEvent,
  DingtalkStreamBridgePort,
  OutboundNotifierPort,
  RemoteNotifyConfigStorePort,
} from '../../ports/notifier.js';

const MAX_FINGERPRINT_ENTRIES = 512;

export interface NotifyCoordinatorOptions {
  readonly configStore: RemoteNotifyConfigStorePort;
  readonly notifier: OutboundNotifierPort;
  readonly getFocusState: () => ClientFocusState | undefined;
  readonly emitLocalNotification: (
    msg: Extract<IpcServerMessage, { type: 'local_notification' }>,
  ) => void;
  readonly emitRemoteNotified?: (
    msg: Extract<IpcServerMessage, { type: 'interaction_remote_notified' }>,
  ) => void;
  readonly isInteractionPending?: (requestId: string) => boolean;
  readonly dingtalkActionStore?: DingtalkCardActionStore;
  readonly dingtalkBridge?: DingtalkStreamBridgePort;
  readonly dingtalkBridgeFetchFn?: typeof fetch;
  readonly dingtalkBridgeWebSocketFactory?: WebSocketFactory;
  readonly onDingtalkCardDecision?: (
    event: DingtalkCardDecisionEvent,
  ) => Promise<DingtalkCardDecisionAck | void> | DingtalkCardDecisionAck | void;
  readonly onDingtalkInboundMessage?: (event: DingtalkInboundMessageEvent) => Promise<void> | void;
  readonly onConfigChanged?: (snapshot: {
    readonly config: RemoteNotifyConfig;
    readonly presenceState: UserPresenceState;
  }) => void;
  readonly now?: () => number;
  readonly log?: (msg: string) => void;
}

export interface StalledOrRedAlertNotifyInput {
  readonly sessionKey: string;
  readonly fingerprint: string;
  readonly projectName: string;
  readonly agentType?: string;
  readonly title: string;
  readonly summary: string;
  readonly workspaceId?: string;
  readonly cwd?: string;
  readonly sessionId?: string;
}

export interface WaveSettledNotifyInput {
  readonly sessionKey: string;
  readonly waveId: string;
  readonly projectName: string;
  readonly agentType?: string;
  readonly durationSec: number;
  readonly failed?: boolean;
  readonly title: string;
  readonly summary: string;
  readonly workspaceId?: string;
  readonly cwd?: string;
  readonly sessionId?: string;
}

interface PendingApprovalTimerEntry {
  readonly timer: ReturnType<typeof setTimeout>;
  readonly request: InteractionRequest;
  readonly enqueuedAt: number;
  readonly graceMs: number;
}

function summarizeApprovalRequest(req: InteractionRequest): string {
  if (req.kind === 'question') {
    const q = req.questions?.[0]?.question?.trim();
    return q !== undefined && q.length > 0 ? q : 'Agent 需要你回答问题以继续执行';
  }
  const headline = req.brief?.headline?.trim();
  if (headline !== undefined && headline.length > 0) {
    return headline;
  }
  const command = req.command?.trim();
  if (command !== undefined && command.length > 0) {
    return command;
  }
  const reason = req.reason?.trim();
  if (reason !== undefined && reason.length > 0) {
    return reason;
  }
  return `请求执行工具 ${req.toolName}`;
}

/**
 * Daemon 出站通知协调器：
 * 统一管理在桌/离桌感知、审批宽限期（桌面秒批零打扰）、红灯卡死/冲突告警、
 * 长耗时 Wave 结算通知、指纹冷却去重与 IPC 配置/测试联动。
 */
export class NotifyCoordinator {
  private readonly configStore: RemoteNotifyConfigStorePort;
  private readonly notifier: OutboundNotifierPort;
  private readonly getFocusState: () => ClientFocusState | undefined;
  private readonly emitLocalNotification: (
    msg: Extract<IpcServerMessage, { type: 'local_notification' }>,
  ) => void;
  private readonly emitRemoteNotified:
    | ((msg: Extract<IpcServerMessage, { type: 'interaction_remote_notified' }>) => void)
    | undefined;
  private readonly isInteractionPending: ((requestId: string) => boolean) | undefined;
  private readonly dingtalkActionStore: DingtalkCardActionStore;
  private readonly dingtalkBridge: DingtalkStreamBridgePort;
  private readonly onConfigChanged:
    | ((snapshot: {
        readonly config: RemoteNotifyConfig;
        readonly presenceState: UserPresenceState;
      }) => void)
    | undefined;
  private readonly now: () => number;
  private readonly log: (msg: string) => void;

  private config: RemoteNotifyConfig;
  private readonly lastSentAtByFingerprint = new Map<string, number>();
  private readonly pendingApprovalTimers = new Map<string, PendingApprovalTimerEntry>();
  private seq = 0;
  private disposed = false;

  constructor(options: NotifyCoordinatorOptions) {
    this.configStore = options.configStore;
    this.notifier = options.notifier;
    this.getFocusState = options.getFocusState;
    this.emitLocalNotification = options.emitLocalNotification;
    this.emitRemoteNotified = options.emitRemoteNotified;
    this.isInteractionPending = options.isInteractionPending;
    this.onConfigChanged = options.onConfigChanged;
    this.now = options.now ?? (() => Date.now());
    this.log = options.log ?? (() => undefined);
    this.config = this.configStore.load();

    this.dingtalkActionStore = options.dingtalkActionStore ?? new DingtalkCardActionStore();
    this.dingtalkBridge =
      options.dingtalkBridge ??
      new DingtalkStreamBridge({
        actionStore: this.dingtalkActionStore,
        onCardDecision: (event) => options.onDingtalkCardDecision?.(event),
        onInboundMessage: (event) => options.onDingtalkInboundMessage?.(event),
        ...(options.dingtalkBridgeFetchFn !== undefined
          ? { fetchFn: options.dingtalkBridgeFetchFn }
          : {}),
        ...(options.dingtalkBridgeWebSocketFactory !== undefined
          ? { webSocketFactory: options.dingtalkBridgeWebSocketFactory }
          : {}),
        now: this.now,
        log: this.log,
      });

    if (this.config.dingtalkStream?.enabled === true) {
      this.dingtalkBridge.start(this.config.dingtalkStream);
    }
  }

  getConfig(): RemoteNotifyConfig {
    return this.config;
  }

  getMaskedConfigSnapshot(): {
    readonly config: RemoteNotifyConfig;
    readonly presenceState: UserPresenceState;
  } {
    return {
      config: maskRemoteNotifyConfigSecrets(this.config),
      presenceState: this.getPresenceState(),
    };
  }

  updateConfig(next: RemoteNotifyConfig): {
    readonly ok: boolean;
    readonly config: RemoteNotifyConfig;
    readonly presenceState: UserPresenceState;
    readonly error?: string;
  } {
    try {
      this.config = this.configStore.save(next);
      this.dingtalkBridge.updateConfig(this.config.dingtalkStream);
      return {
        ok: true,
        config: maskRemoteNotifyConfigSecrets(this.config),
        presenceState: this.getPresenceState(),
      };
    } catch (error) {
      return {
        ok: false,
        config: maskRemoteNotifyConfigSecrets(this.config),
        presenceState: this.getPresenceState(),
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  getPresenceState(): UserPresenceState {
    return resolveUserPresence(
      this.getFocusState(),
      this.now(),
      this.config.awayIdleThresholdSec,
    );
  }

  hasEnabledRemoteChannels(): boolean {
    return (
      this.config.enabled &&
      (this.config.channels.some((channel) => channel.enabled) ||
        isDingtalkStreamConfiguredForCards(this.config.dingtalkStream))
    );
  }

  bindDingtalkUser(staffId: string): boolean {
    const trimmed = staffId.trim();
    if (trimmed.length === 0) {
      return false;
    }
    const current = this.config.dingtalkStream ?? DEFAULT_DINGTALK_STREAM_CONFIG;
    if (current.targetUserIds.includes(trimmed)) {
      return false;
    }
    const res = this.updateConfig({
      ...this.config,
      dingtalkStream: {
        ...current,
        targetUserIds: [...current.targetUserIds, trimmed],
      },
    });
    if (res.ok) {
      this.onConfigChanged?.({
        config: res.config,
        presenceState: res.presenceState,
      });
    }
    return res.ok;
  }

  async replyDingtalkMessage(sessionWebhook: string, text: string): Promise<boolean> {
    if (this.dingtalkBridge.replySessionWebhook !== undefined) {
      return this.dingtalkBridge.replySessionWebhook(sessionWebhook, text);
    }
    return DingtalkStreamBridge.replyViaSessionWebhook(sessionWebhook, text);
  }

  onInteractionPending(req: InteractionRequest): void {
    if (this.disposed) {
      return;
    }
    this.onInteractionSettled(req.requestId);

    const presence = this.getPresenceState();
    let graceMs: number | undefined;
    if (presence === 'away') {
      graceMs = Math.max(0, this.config.approvalGraceAwaySec * 1000);
    } else if (this.config.approvalGraceActiveSec > 0) {
      graceMs = this.config.approvalGraceActiveSec * 1000;
    }

    if (graceMs === undefined) {
      return;
    }

    const enqueuedAt = this.now();
    const timer = setTimeout(() => {
      const entry = this.pendingApprovalTimers.get(req.requestId);
      if (entry === undefined) {
        return;
      }
      this.pendingApprovalTimers.delete(req.requestId);
      if (this.disposed) {
        return;
      }
      if (this.isInteractionPending !== undefined && !this.isInteractionPending(req.requestId)) {
        return;
      }

      const nowMs = this.now();
      const presenceNow = this.getPresenceState();
      const baselineTs =
        Number.isFinite(req.createdAt) && req.createdAt > 0 && req.createdAt <= nowMs
          ? Math.min(req.createdAt, entry.enqueuedAt)
          : entry.enqueuedAt;
      const pendingElapsedSec = Math.max(entry.graceMs / 1000, (nowMs - baselineTs) / 1000);
      const fingerprint = `approval:${req.requestId}`;

      const decision = evaluateOutboundNotifyPolicy({
        config: this.config,
        eventKind: 'approval_pending',
        presence: presenceNow,
        nowMs,
        fingerprint,
        lastSentAtByFingerprint: this.lastSentAtByFingerprint,
        pendingElapsedSec,
      });
      if (!decision.shouldSend) {
        return;
      }

      const title =
        req.kind === 'question'
          ? `等待回答 · ${req.projectName}`
          : `等待确认 · ${req.projectName}`;
      const payload = buildOutboundNotifyPayload({
        id: `notify:approval:${req.requestId}:${nowMs}`,
        eventKind: 'approval_pending',
        severity: req.brief?.riskLevel === 'high' ? 'critical' : 'warning',
        projectName: req.projectName,
        agentType: req.agentType,
        title,
        subtitle: `${req.projectName} · ${req.agentType}`,
        summary: summarizeApprovalRequest(req),
        ...(req.brief?.riskLevel !== undefined ? { riskLevel: req.brief.riskLevel } : {}),
        ...(req.cwd.trim().length > 0 ? { cwd: req.cwd } : {}),
        sessionId: req.sessionId,
        requestId: req.requestId,
        createdAt: nowMs,
      });

      this.dispatchDecision(
        decision.sendMacosLocal,
        decision.sendRemoteWebhooks,
        fingerprint,
        payload,
        nowMs,
        decision.sendDingtalkStream === true,
        req,
      );
    }, graceMs);

    if (typeof timer.unref === 'function') {
      timer.unref();
    }

    this.pendingApprovalTimers.set(req.requestId, {
      timer,
      request: req,
      enqueuedAt,
      graceMs,
    });
  }

  onInteractionSettled(requestId: string): void {
    const entry = this.pendingApprovalTimers.get(requestId);
    if (entry !== undefined) {
      clearTimeout(entry.timer);
      this.pendingApprovalTimers.delete(requestId);
    }

    const unsettled = this.dingtalkActionStore.markSettledByDesktop(requestId, this.now());
    for (const record of unsettled) {
      void this.dingtalkBridge
        .updateCardResolved(record.outTrackId, '已在桌面端处理，无需重复操作')
        .catch((error: unknown) => {
          this.log(
            `桌面结算反向更新钉钉卡片失败（${record.outTrackId}）：${error instanceof Error ? error.message : String(error)}`,
          );
        });
    }
  }

  onStalledOrRedAlert(input: StalledOrRedAlertNotifyInput): void {
    if (this.disposed) {
      return;
    }
    const nowMs = this.now();
    const presence = this.getPresenceState();
    const decision = evaluateOutboundNotifyPolicy({
      config: this.config,
      eventKind: 'stalled_or_red_alert',
      presence,
      nowMs,
      fingerprint: input.fingerprint,
      lastSentAtByFingerprint: this.lastSentAtByFingerprint,
    });
    if (!decision.shouldSend) {
      return;
    }

    this.seq += 1;
    const payload = buildOutboundNotifyPayload({
      id: `notify:alert:${this.seq}:${nowMs}`,
      eventKind: 'stalled_or_red_alert',
      severity: 'critical',
      projectName: input.projectName,
      ...(input.agentType !== undefined ? { agentType: input.agentType } : {}),
      title: input.title,
      ...(input.agentType !== undefined
        ? { subtitle: `${input.projectName} · ${input.agentType}` }
        : { subtitle: input.projectName }),
      summary: input.summary,
      ...(input.workspaceId !== undefined ? { workspaceId: input.workspaceId } : {}),
      ...(input.cwd !== undefined ? { cwd: input.cwd } : {}),
      ...(input.sessionId !== undefined ? { sessionId: input.sessionId } : {}),
      createdAt: nowMs,
    });

    this.dispatchDecision(
      decision.sendMacosLocal,
      decision.sendRemoteWebhooks,
      input.fingerprint,
      payload,
      nowMs,
    );
  }

  onWaveSettled(input: WaveSettledNotifyInput): void {
    if (this.disposed) {
      return;
    }
    const nowMs = this.now();
    const presence = this.getPresenceState();
    const fingerprint = `wave:${input.waveId}`;
    const decision = evaluateOutboundNotifyPolicy({
      config: this.config,
      eventKind: 'long_wave_settled',
      presence,
      nowMs,
      fingerprint,
      lastSentAtByFingerprint: this.lastSentAtByFingerprint,
      waveDurationSec: input.durationSec,
    });
    if (!decision.shouldSend) {
      return;
    }

    this.seq += 1;
    const payload = buildOutboundNotifyPayload({
      id: `notify:wave:${this.seq}:${nowMs}`,
      eventKind: 'long_wave_settled',
      severity: input.failed === true ? 'warning' : 'info',
      projectName: input.projectName,
      ...(input.agentType !== undefined ? { agentType: input.agentType } : {}),
      title: input.title,
      ...(input.agentType !== undefined
        ? { subtitle: `${input.projectName} · ${input.agentType}` }
        : { subtitle: input.projectName }),
      summary: input.summary,
      ...(input.workspaceId !== undefined ? { workspaceId: input.workspaceId } : {}),
      ...(input.cwd !== undefined ? { cwd: input.cwd } : {}),
      ...(input.sessionId !== undefined ? { sessionId: input.sessionId } : {}),
      createdAt: nowMs,
    });

    this.dispatchDecision(
      decision.sendMacosLocal,
      decision.sendRemoteWebhooks,
      fingerprint,
      payload,
      nowMs,
    );
  }

  async sendTestNotification(channelId?: string): Promise<{
    readonly ok: boolean;
    readonly summary: string;
    readonly results: readonly OutboundChannelDispatchResult[];
  }> {
    const nowMs = this.now();
    this.seq += 1;
    const testMessage = buildOutboundNotifyPayload({
      id: `notify:test:${this.seq}:${nowMs}`,
      eventKind: 'long_wave_settled',
      severity: 'info',
      projectName: 'Vigil',
      agentType: 'daemon',
      title: 'Vigil 通知链路测试',
      subtitle: '来自 Daemon 的通知自检',
      summary: '如果你收到此消息，说明通知配置与出站链路工作正常。',
      createdAt: nowMs,
    });

    if (channelId === 'macos_local') {
      this.emitLocalMessage(testMessage);
      return {
        ok: true,
        summary: '已触发 macOS 本地测试通知',
        results: [
          {
            channelId: 'macos_local',
            channelName: 'macOS 本地通知',
            kind: 'macos_local',
            ok: true,
            latencyMs: 0,
          },
        ],
      };
    }

    if (channelId === 'dingtalk_stream') {
      const results = await this.dingtalkBridge.sendTestCard();
      const okCount = results.filter((item) => item.ok).length;
      const allOk = results.length > 0 && okCount === results.length;
      const firstErr = results.find((item) => !item.ok)?.error;
      return {
        ok: allOk,
        summary: allOk
          ? `已发送 ${results.length} 张钉钉互动测试卡片`
          : `钉钉互动卡片测试失败：${firstErr ?? '未知错误'}`,
        results,
      };
    }

    if (channelId !== undefined && channelId.trim().length > 0) {
      const target = this.config.channels.find((channel) => channel.id === channelId);
      if (target === undefined) {
        return {
          ok: false,
          summary: `未找到通知通道：${channelId}`,
          results: [],
        };
      }
      const result = await this.notifier.send(target, testMessage);
      return {
        ok: result.ok,
        summary: result.ok
          ? `已向 ${target.name} 发送测试通知`
          : `${target.name} 测试失败：${result.error ?? '未知错误'}`,
        results: [result],
      };
    }

    const enabledChannels = this.config.channels.filter((channel) => channel.enabled);
    const dingtalkEnabled = this.config.dingtalkStream?.enabled === true;
    if (enabledChannels.length === 0 && !dingtalkEnabled) {
      this.emitLocalMessage(testMessage);
      return {
        ok: true,
        summary: '暂无已启用的远程通道，已触发 macOS 本地测试通知',
        results: [
          {
            channelId: 'macos_local',
            channelName: 'macOS 本地通知',
            kind: 'macos_local',
            ok: true,
            latencyMs: 0,
          },
        ],
      };
    }

    const [webhookResults, dingtalkResults] = await Promise.all([
      Promise.all(enabledChannels.map((channel) => this.notifier.send(channel, testMessage))),
      dingtalkEnabled ? this.dingtalkBridge.sendTestCard() : Promise.resolve([]),
    ]);
    const results: OutboundChannelDispatchResult[] = [...webhookResults, ...dingtalkResults];
    const okCount = results.filter((item) => item.ok).length;
    const allOk = results.length > 0 && okCount === results.length;
    return {
      ok: allOk,
      summary: allOk
        ? `已向 ${results.length} 个远程目标发送测试通知`
        : `测试通知部分失败（${okCount}/${results.length} 成功）`,
      results,
    };
  }

  dispose(): void {
    this.disposed = true;
    for (const entry of this.pendingApprovalTimers.values()) {
      clearTimeout(entry.timer);
    }
    this.pendingApprovalTimers.clear();
    this.dingtalkBridge.stop();
  }

  private dispatchDecision(
    sendMacosLocal: boolean,
    sendRemoteWebhooks: boolean,
    fingerprint: string,
    message: OutboundNotifyMessage,
    nowMs: number,
    sendDingtalkStream = false,
    approvalRequest?: InteractionRequest,
  ): void {
    this.recordFingerprintSent(fingerprint, nowMs);

    if (sendMacosLocal) {
      this.emitLocalMessage(message);
    }

    const enabledChannels = sendRemoteWebhooks
      ? this.config.channels.filter((channel) => channel.enabled)
      : [];
    const shouldSendDingtalkCard = sendDingtalkStream && approvalRequest !== undefined;

    if (enabledChannels.length === 0 && !shouldSendDingtalkCard) {
      return;
    }

    void (async () => {
      const webhookPromises = enabledChannels.map(async (channel) => {
        const res = await this.notifier.send(channel, message);
        if (!res.ok) {
          this.log(
            `远程通知通道 ${channel.name} (${channel.kind}) 发送失败：${res.error ?? 'unknown'}`,
          );
        }
        return res;
      });

      const dingtalkPromise: Promise<readonly OutboundChannelDispatchResult[]> =
        shouldSendDingtalkCard
          ? this.dingtalkBridge.sendApprovalCard({
              requestId: approvalRequest.requestId,
              sessionId: approvalRequest.sessionId,
              projectName: approvalRequest.projectName,
              agentType: approvalRequest.agentType,
              ...(approvalRequest.cwd.trim().length > 0 ? { cwd: approvalRequest.cwd } : {}),
              toolName: approvalRequest.toolName,
              ...(approvalRequest.command !== undefined
                ? { command: approvalRequest.command }
                : {}),
              summary: message.summary,
              ...(approvalRequest.brief?.riskLevel !== undefined
                ? { riskLevel: approvalRequest.brief.riskLevel }
                : {}),
              ...(approvalRequest.presentationMode !== undefined
                ? { presentationMode: approvalRequest.presentationMode }
                : {}),
              expiresAt: approvalRequest.expiresAt,
              title: message.title,
              ...(message.subtitle !== undefined ? { subtitle: message.subtitle } : {}),
            })
          : Promise.resolve([]);

      const [webhookSettled, dingtalkSettled] = await Promise.all([
        Promise.allSettled(webhookPromises),
        dingtalkPromise.catch((error: unknown): readonly OutboundChannelDispatchResult[] => {
          this.log(
            `钉钉互动卡片发送异常：${error instanceof Error ? error.message : String(error)}`,
          );
          return [];
        }),
      ]);

      if (message.requestId === undefined || this.disposed) {
        return;
      }
      if (
        this.isInteractionPending !== undefined &&
        !this.isInteractionPending(message.requestId)
      ) {
        return;
      }

      const succeededChannels: string[] = [];
      for (const item of webhookSettled) {
        if (item.status === 'fulfilled' && item.value.ok) {
          succeededChannels.push(item.value.channelName);
        }
      }

      let supportsRemoteDecision = false;
      if (dingtalkSettled.some((item) => item.ok)) {
        succeededChannels.push('钉钉互动卡片');
        supportsRemoteDecision = true;
      }

      if (succeededChannels.length > 0) {
        this.emitRemoteNotified?.({
          type: 'interaction_remote_notified',
          requestId: message.requestId,
          channels: succeededChannels,
          supportsRemoteDecision,
          sentAt: this.now(),
        });
      }
    })();
  }

  private emitLocalMessage(message: OutboundNotifyMessage): void {
    try {
      this.emitLocalNotification({
        type: 'local_notification',
        id: message.id,
        eventKind: message.eventKind,
        title: message.title,
        ...(message.subtitle !== undefined ? { subtitle: message.subtitle } : {}),
        body: message.summary,
        ...(message.workspaceId !== undefined ? { workspaceId: message.workspaceId } : {}),
        ...(message.cwd !== undefined ? { cwd: message.cwd } : {}),
        ...(message.sessionId !== undefined ? { sessionId: message.sessionId } : {}),
        ...(message.requestId !== undefined ? { requestId: message.requestId } : {}),
        severity: message.severity,
        createdAt: message.createdAt,
      });
    } catch (error) {
      this.log(
        `本地通知发送失败：${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  private recordFingerprintSent(fingerprint: string, nowMs: number): void {
    if (this.lastSentAtByFingerprint.has(fingerprint)) {
      this.lastSentAtByFingerprint.delete(fingerprint);
    } else if (this.lastSentAtByFingerprint.size >= MAX_FINGERPRINT_ENTRIES) {
      const oldest = this.lastSentAtByFingerprint.keys().next();
      if (oldest.done !== true) {
        this.lastSentAtByFingerprint.delete(oldest.value);
      }
    }
    this.lastSentAtByFingerprint.set(fingerprint, nowMs);
  }
}
