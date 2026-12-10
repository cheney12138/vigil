import { randomUUID } from 'node:crypto';

import {
  DingtalkCardActionStore,
  extractDingtalkCallbackAction,
  formatDingtalkApprovalCardParams,
  formatDingtalkResolvedCardParams,
  isHighRiskIrreversibleInteraction,
  type DingtalkCardAction,
} from '../../domain/dingtalk-card-action.js';
import {
  DEFAULT_DINGTALK_STREAM_CONFIG,
  type DingtalkStreamConfig,
  type OutboundChannelDispatchResult,
} from '../../domain/remote-notify.js';
import type {
  DingtalkApprovalCardInput,
  DingtalkCardDecisionAck,
  DingtalkCardDecisionEvent,
  DingtalkInboundMessageEvent,
  DingtalkStreamBridgePort,
} from '../../ports/notifier.js';
import { resolveEnvPlaceholder } from './notify-config-store.js';

const DINGTALK_API_BASE = 'https://api.dingtalk.com';
const DEFAULT_TIMEOUT_MS = 8_000;
const DEFAULT_RECONNECT_BASE_MS = 5_000;
const MAX_RECONNECT_DELAY_MS = 120_000;
const TOKEN_REFRESH_LEAD_MS = 300_000;

export const DINGTALK_CARD_CALLBACK_TOPIC = '/v1.0/card/instances/callback';
export const DINGTALK_BOT_MESSAGE_TOPIC = '/v1.0/im/bot/messages/get';

export interface WebSocketLike {
  readonly readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  addEventListener?(type: string, listener: (event: unknown) => void): void;
  removeEventListener?(type: string, listener: (event: unknown) => void): void;
  onopen?: ((event: unknown) => void) | null;
  onmessage?: ((event: unknown) => void) | null;
  onclose?: ((event: unknown) => void) | null;
  onerror?: ((event: unknown) => void) | null;
}

export type WebSocketFactory = (url: string) => WebSocketLike;

export interface DingtalkStreamBridgeOptions {
  readonly actionStore: DingtalkCardActionStore;
  readonly onCardDecision: (
    event: DingtalkCardDecisionEvent,
  ) => Promise<DingtalkCardDecisionAck | void> | DingtalkCardDecisionAck | void;
  readonly onInboundMessage: (event: DingtalkInboundMessageEvent) => Promise<void> | void;
  readonly fetchFn?: typeof fetch;
  readonly webSocketFactory?: WebSocketFactory;
  readonly env?: NodeJS.ProcessEnv;
  readonly now?: () => number;
  readonly log?: (msg: string) => void;
  readonly reconnectBaseMs?: number;
  readonly timeoutMs?: number;
}

interface CachedAccessToken {
  readonly appKey: string;
  readonly appSecret: string;
  readonly token: string;
  readonly expiresAtMs: number;
}

interface DingtalkStreamFrame {
  readonly specVersion?: string;
  readonly type?: string;
  readonly headers?: Record<string, unknown>;
  readonly data?: unknown;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function parseJsonSafe(raw: string): Record<string, unknown> | undefined {
  if (raw.trim().length === 0) {
    return undefined;
  }
  try {
    const parsed = JSON.parse(raw) as unknown;
    return isRecord(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function decodeWsMessageData(event: unknown): string | undefined {
  if (typeof event === 'string') {
    return event;
  }
  if (isRecord(event) && 'data' in event) {
    const payload = event['data'];
    if (typeof payload === 'string') {
      return payload;
    }
    if (Buffer.isBuffer(payload)) {
      return payload.toString('utf8');
    }
    if (payload instanceof ArrayBuffer) {
      return Buffer.from(payload).toString('utf8');
    }
  }
  return undefined;
}

function defaultActionStatusLabel(action: DingtalkCardAction, isTestCard?: boolean): string {
  if (isTestCard === true) {
    switch (action) {
      case 'allow':
        return '测试回执：已点击 允许本次';
      case 'deny':
        return '测试回执：已点击 拒绝';
      case 'hard_brake':
        return '测试回执：已点击 紧急刹车';
    }
  }
  switch (action) {
    case 'allow':
      return '已远程允许本次执行';
    case 'deny':
      return '已远程拒绝本次操作';
    case 'hard_brake':
      return '已下发紧急刹车指令';
  }
}

function defaultActionReason(action: DingtalkCardAction): string {
  switch (action) {
    case 'allow':
      return '钉钉互动卡片远程允许本次执行';
    case 'deny':
      return '钉钉互动卡片远程拒绝';
    case 'hard_brake':
      return '钉钉互动卡片触发紧急刹车';
  }
}

/**
 * 基于 Node 22 原生 fetch + WebSocket 的零外部依赖钉钉 Stream 双向互动卡片与机器人消息桥接器。
 */
export class DingtalkStreamBridge implements DingtalkStreamBridgePort {
  private readonly actionStore: DingtalkCardActionStore;
  private readonly onCardDecision: DingtalkStreamBridgeOptions['onCardDecision'];
  private readonly onInboundMessage: DingtalkStreamBridgeOptions['onInboundMessage'];
  private readonly fetchFn: typeof fetch;
  private readonly webSocketFactory: WebSocketFactory;
  private readonly env: NodeJS.ProcessEnv;
  private readonly now: () => number;
  private readonly log: (msg: string) => void;
  private readonly reconnectBaseMs: number;
  private readonly timeoutMs: number;

  private config: DingtalkStreamConfig = DEFAULT_DINGTALK_STREAM_CONFIG;
  private running = false;
  private connected = false;
  private generation = 0;
  private ws: WebSocketLike | undefined;
  private wsCleanup: (() => void) | undefined;
  private reconnectTimer: ReturnType<typeof setTimeout> | undefined;
  private reconnectAttempt = 0;
  private consecutiveConnectFailures = 0;
  private lastConnectError: string | undefined;
  private cachedToken: CachedAccessToken | undefined;
  private inFlightToken: Promise<string> | undefined;
  private seq = 0;

  constructor(options: DingtalkStreamBridgeOptions) {
    this.actionStore = options.actionStore;
    this.onCardDecision = options.onCardDecision;
    this.onInboundMessage = options.onInboundMessage;
    this.fetchFn = options.fetchFn ?? fetch;
    this.webSocketFactory =
      options.webSocketFactory ?? ((url) => new WebSocket(url) as unknown as WebSocketLike);
    this.env = options.env ?? process.env;
    this.now = options.now ?? (() => Date.now());
    this.log = options.log ?? (() => undefined);
    this.reconnectBaseMs =
      typeof options.reconnectBaseMs === 'number' &&
      Number.isFinite(options.reconnectBaseMs) &&
      options.reconnectBaseMs > 0
        ? Math.floor(options.reconnectBaseMs)
        : DEFAULT_RECONNECT_BASE_MS;
    this.timeoutMs =
      typeof options.timeoutMs === 'number' &&
      Number.isFinite(options.timeoutMs) &&
      options.timeoutMs > 0
        ? Math.floor(options.timeoutMs)
        : DEFAULT_TIMEOUT_MS;
  }

  static async replyViaSessionWebhook(
    sessionWebhook: string,
    text: string,
    options?: {
      readonly fetchFn?: typeof fetch;
      readonly timeoutMs?: number;
    },
  ): Promise<boolean> {
    const trimmedUrl = sessionWebhook.trim();
    if (!/^https?:\/\//iu.test(trimmedUrl)) {
      return false;
    }
    const fetchFn = options?.fetchFn ?? fetch;
    const timeoutMs = options?.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    if (typeof timer.unref === 'function') {
      timer.unref();
    }

    try {
      const response = await fetchFn(trimmedUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json; charset=utf-8' },
        body: JSON.stringify({
          msgtype: 'text',
          text: { content: text },
        }),
        signal: controller.signal,
      });
      return response.ok;
    } catch {
      return false;
    } finally {
      clearTimeout(timer);
    }
  }

  async replyViaSessionWebhook(sessionWebhook: string, text: string): Promise<boolean> {
    return DingtalkStreamBridge.replyViaSessionWebhook(sessionWebhook, text, {
      fetchFn: this.fetchFn,
      timeoutMs: this.timeoutMs,
    });
  }

  async replySessionWebhook(sessionWebhook: string, text: string): Promise<boolean> {
    return this.replyViaSessionWebhook(sessionWebhook, text);
  }

  start(config: DingtalkStreamConfig | undefined): void {
    const nextConfig = config ?? DEFAULT_DINGTALK_STREAM_CONFIG;
    this.config = nextConfig;
    if (!this.hasStreamCredentials(nextConfig)) {
      this.stop();
      return;
    }
    if (this.running) {
      return;
    }
    this.running = true;
    this.reconnectAttempt = 0;
    this.consecutiveConnectFailures = 0;
    this.lastConnectError = undefined;
    const gen = ++this.generation;
    void this.connectStream(gen);
  }

  updateConfig(config: DingtalkStreamConfig | undefined): void {
    const prev = this.config;
    const next = config ?? DEFAULT_DINGTALK_STREAM_CONFIG;
    const prevCreds = this.resolveCredentials(prev);
    const nextCreds = this.resolveCredentials(next);
    const credsChanged =
      prevCreds?.clientId !== nextCreds?.clientId ||
      prevCreds?.clientSecret !== nextCreds?.clientSecret;

    this.config = next;
    if (credsChanged) {
      this.cachedToken = undefined;
      this.inFlightToken = undefined;
    }

    if (!this.hasStreamCredentials(next)) {
      this.stop();
      return;
    }

    if (!this.running || credsChanged) {
      this.teardownSocket();
      this.clearReconnectTimer();
      this.running = true;
      this.reconnectAttempt = 0;
      this.consecutiveConnectFailures = 0;
      this.lastConnectError = undefined;
      const gen = ++this.generation;
      void this.connectStream(gen);
    }
  }

  stop(): void {
    this.running = false;
    this.generation += 1;
    this.reconnectAttempt = 0;
    this.consecutiveConnectFailures = 0;
    this.lastConnectError = undefined;
    this.clearReconnectTimer();
    this.teardownSocket();
  }

  isConnected(): boolean {
    return this.connected;
  }

  async sendApprovalCard(
    input: DingtalkApprovalCardInput,
  ): Promise<readonly OutboundChannelDispatchResult[]> {
    const config = this.config;
    const creds = this.resolveCredentials(config);
    const cardTemplateId = resolveEnvPlaceholder(config.cardTemplateId, this.env);
    if (!config.enabled || creds === undefined || cardTemplateId === undefined) {
      return [
        {
          channelId: 'dingtalk_stream',
          channelName: '钉钉互动卡片',
          kind: 'dingtalk_stream',
          ok: false,
          latencyMs: 0,
          error: '钉钉 Stream 互动卡片配置不完整或未启用',
        },
      ];
    }

    const targets = this.collectDeliveryTargets(config, creds.clientId);
    if (targets.length === 0) {
      return [
        {
          channelId: 'dingtalk_stream',
          channelName: '钉钉互动卡片',
          kind: 'dingtalk_stream',
          ok: false,
          latencyMs: 0,
          error: '未配置钉钉接收人（targetUserIds / targetOpenConversationIds）',
        },
      ];
    }

    const highRiskIrreversible = isHighRiskIrreversibleInteraction({
      ...(input.riskLevel !== undefined ? { riskLevel: input.riskLevel } : {}),
      ...(input.presentationMode !== undefined
        ? { presentationMode: input.presentationMode }
        : {}),
      ...(input.command !== undefined ? { command: input.command } : {}),
      ...(input.toolName !== undefined ? { toolName: input.toolName } : {}),
      summary: input.summary,
    });
    const allowRemoteAllow = !highRiskIrreversible || config.allowHighRiskRemoteAllow;

    const cardParamMap = formatDingtalkApprovalCardParams({
      ...(input.title !== undefined ? { title: input.title } : {}),
      ...(input.subtitle !== undefined ? { subtitle: input.subtitle } : {}),
      projectName: input.projectName,
      ...(input.agentType !== undefined ? { agentType: input.agentType } : {}),
      ...(input.riskLevel !== undefined ? { riskLevel: input.riskLevel } : {}),
      highRiskIrreversible,
      ...(input.command !== undefined ? { command: input.command } : {}),
      summary: input.summary,
      ...(input.toolName !== undefined ? { toolName: input.toolName } : {}),
      allowRemoteAllow,
    });

    const nowMs = this.now();
    const expiresAt =
      Number.isFinite(input.expiresAt) && input.expiresAt > nowMs
        ? input.expiresAt
        : nowMs + config.tokenTtlSec * 1000;

    return Promise.all(
      targets.map((target) =>
        this.deliverCardToTarget({
          creds,
          cardTemplateId,
          target,
          requestId: input.requestId,
          sessionId: input.sessionId,
          ...(input.cwd !== undefined ? { cwd: input.cwd } : {}),
          highRiskIrreversible,
          isTestCard: false,
          expiresAt,
          cardParamMap,
        }),
      ),
    );
  }

  async sendTestCard(): Promise<readonly OutboundChannelDispatchResult[]> {
    const config = this.config;
    const creds = this.resolveCredentials(config);
    const cardTemplateId = resolveEnvPlaceholder(config.cardTemplateId, this.env);
    if (!config.enabled || creds === undefined || cardTemplateId === undefined) {
      return [
        {
          channelId: 'dingtalk_stream',
          channelName: '钉钉互动卡片',
          kind: 'dingtalk_stream',
          ok: false,
          latencyMs: 0,
          error: '钉钉 Stream 互动卡片配置不完整或未启用',
        },
      ];
    }

    const targets = this.collectDeliveryTargets(config, creds.clientId);
    if (targets.length === 0) {
      return [
        {
          channelId: 'dingtalk_stream',
          channelName: '钉钉互动卡片',
          kind: 'dingtalk_stream',
          ok: false,
          latencyMs: 0,
          error: '未配置钉钉接收人（targetUserIds / targetOpenConversationIds）',
        },
      ];
    }

    const nowMs = this.now();
    this.seq += 1;
    const requestId = `test-card-${nowMs}-${this.seq}`;
    const cardParamMap = formatDingtalkApprovalCardParams({
      title: 'Vigil 互动卡片测试',
      subtitle: 'Stream 双向回调验收',
      projectName: 'Vigil',
      agentType: 'dingtalk-stream',
      riskLevel: 'low',
      highRiskIrreversible: false,
      command: 'echo "Vigil 互动卡片测试成功"（点击下方任意按钮验证回调）',
      statusText: '请点击「允许本次」「拒绝」或「紧急刹车」验证交互回调',
      allowRemoteAllow: true,
    });

    return Promise.all(
      targets.map((target) =>
        this.deliverCardToTarget({
          creds,
          cardTemplateId,
          target,
          requestId,
          sessionId: 'test-session',
          highRiskIrreversible: false,
          isTestCard: true,
          expiresAt: nowMs + config.tokenTtlSec * 1000,
          cardParamMap,
        }),
      ),
    );
  }

  async updateCardResolved(outTrackId: string, statusText: string): Promise<boolean> {
    const creds = this.resolveCredentials(this.config);
    if (creds === undefined) {
      return false;
    }

    try {
      const token = await this.getAccessToken(creds);
      const response = await this.fetchWithTimeout(
        `${DINGTALK_API_BASE}/v1.0/card/instances`,
        {
          method: 'PUT',
          headers: {
            'Content-Type': 'application/json; charset=utf-8',
            'x-acs-dingtalk-access-token': token,
          },
          body: JSON.stringify({
            outTrackId,
            cardData: {
              cardParamMap: formatDingtalkResolvedCardParams(statusText),
            },
            cardUpdateOptions: {
              updateCardDataByKey: true,
            },
          }),
        },
      );
      if (!response.ok) {
        if (response.status === 401) {
          this.cachedToken = undefined;
        }
        this.log(`钉钉卡片反向更新失败（HTTP ${response.status}）：${outTrackId}`);
        return false;
      }
      return true;
    } catch (error) {
      this.log(
        `钉钉卡片反向更新异常（${outTrackId}）：${error instanceof Error ? error.message : String(error)}`,
      );
      return false;
    }
  }

  private resolveCredentials(
    config: DingtalkStreamConfig | undefined,
  ): { readonly clientId: string; readonly clientSecret: string } | undefined {
    if (config === undefined) {
      return undefined;
    }
    const clientId = resolveEnvPlaceholder(config.clientId, this.env);
    const clientSecret = resolveEnvPlaceholder(config.clientSecret, this.env);
    if (clientId === undefined || clientSecret === undefined) {
      return undefined;
    }
    return { clientId, clientSecret };
  }

  private hasStreamCredentials(config: DingtalkStreamConfig | undefined): boolean {
    return config !== undefined && config.enabled && this.resolveCredentials(config) !== undefined;
  }

  private collectDeliveryTargets(
    config: DingtalkStreamConfig,
    clientId: string,
  ): readonly {
    readonly key: string;
    readonly openSpaceId: string;
    readonly userIdType?: 1;
    readonly spaceModelKey: 'imRobotOpenSpaceModel' | 'imGroupOpenSpaceModel';
    readonly spaceModelValue: { readonly supportForward: boolean };
    readonly deliverModelKey: 'imRobotOpenDeliverModel' | 'imGroupOpenDeliverModel';
    readonly deliverModelValue: Record<string, string>;
  }[] {
    const targets: {
      readonly key: string;
      readonly openSpaceId: string;
      readonly userIdType?: 1;
      readonly spaceModelKey: 'imRobotOpenSpaceModel' | 'imGroupOpenSpaceModel';
      readonly spaceModelValue: { readonly supportForward: boolean };
      readonly deliverModelKey: 'imRobotOpenDeliverModel' | 'imGroupOpenDeliverModel';
      readonly deliverModelValue: Record<string, string>;
    }[] = [];

    const robotCode = resolveEnvPlaceholder(config.robotCode, this.env) ?? clientId;
    for (const userId of config.targetUserIds) {
      const uid = userId.trim();
      if (uid.length === 0) continue;
      targets.push({
        key: `user:${uid}`,
        openSpaceId: `dtv1.card//IM_ROBOT.${uid}`,
        userIdType: 1,
        spaceModelKey: 'imRobotOpenSpaceModel',
        spaceModelValue: { supportForward: false },
        deliverModelKey: 'imRobotOpenDeliverModel',
        deliverModelValue: { spaceType: 'IM_ROBOT', robotCode },
      });
    }

    for (const cid of config.targetOpenConversationIds) {
      const trimmedCid = cid.trim();
      if (trimmedCid.length === 0) continue;
      targets.push({
        key: `group:${trimmedCid}`,
        openSpaceId: `dtv1.card//IM_GROUP.${trimmedCid}`,
        spaceModelKey: 'imGroupOpenSpaceModel',
        spaceModelValue: { supportForward: false },
        deliverModelKey: 'imGroupOpenDeliverModel',
        deliverModelValue: { robotCode },
      });
    }

    return targets;
  }

  private async deliverCardToTarget(input: {
    readonly creds: { readonly clientId: string; readonly clientSecret: string };
    readonly cardTemplateId: string;
    readonly target: {
      readonly key: string;
      readonly openSpaceId: string;
      readonly userIdType?: 1;
      readonly spaceModelKey: 'imRobotOpenSpaceModel' | 'imGroupOpenSpaceModel';
      readonly spaceModelValue: { readonly supportForward: boolean };
      readonly deliverModelKey: 'imRobotOpenDeliverModel' | 'imGroupOpenDeliverModel';
      readonly deliverModelValue: Record<string, string>;
    };
    readonly requestId: string;
    readonly sessionId: string;
    readonly cwd?: string;
    readonly highRiskIrreversible: boolean;
    readonly isTestCard: boolean;
    readonly expiresAt: number;
    readonly cardParamMap: Record<string, string>;
  }): Promise<OutboundChannelDispatchResult> {
    const startedAt = this.now();
    this.seq += 1;
    const outTrackId = `vigil-${input.isTestCard ? 'test' : 'appr'}-${input.requestId}-${this.seq}-${randomUUID().slice(0, 8)}`;

    this.actionStore.pruneExpired(startedAt);
    this.actionStore.register({
      outTrackId,
      requestId: input.requestId,
      sessionId: input.sessionId,
      ...(input.cwd !== undefined ? { cwd: input.cwd } : {}),
      highRiskIrreversible: input.highRiskIrreversible,
      openSpaceId: input.target.openSpaceId,
      ...(input.isTestCard ? { isTestCard: true } : {}),
      expiresAt: input.expiresAt,
    });

    try {
      const token = await this.getAccessToken(input.creds);
      const bodyPayload: Record<string, unknown> = {
        cardTemplateId: input.cardTemplateId,
        outTrackId,
        callbackType: 'STREAM',
        ...(input.target.userIdType !== undefined ? { userIdType: input.target.userIdType } : {}),
        cardData: {
          cardParamMap: input.cardParamMap,
        },
        openSpaceId: input.target.openSpaceId,
        [input.target.spaceModelKey]: input.target.spaceModelValue,
        [input.target.deliverModelKey]: input.target.deliverModelValue,
      };

      const response = await this.fetchWithTimeout(
        `${DINGTALK_API_BASE}/v1.0/card/instances/createAndDeliver`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json; charset=utf-8',
            'x-acs-dingtalk-access-token': token,
          },
          body: JSON.stringify(bodyPayload),
        },
      );
      const rawText = await response.text().catch(() => '');
      const parsed = parseJsonSafe(rawText);
      const apiCode = parsed?.['code'];
      const apiErrMsg = typeof parsed?.['message'] === 'string' ? parsed['message'] : undefined;
      const topLevelFailed = parsed?.['success'] === false;
      const resultObj = isRecord(parsed?.['result']) ? parsed['result'] : undefined;
      const deliverResults = Array.isArray(resultObj?.['deliverResults'])
        ? resultObj['deliverResults']
        : undefined;
      const failedDeliverItem = deliverResults?.find(
        (item): item is Record<string, unknown> => isRecord(item) && item['success'] === false,
      );
      const deliverErrMsg =
        typeof failedDeliverItem?.['errorMsg'] === 'string' &&
        failedDeliverItem['errorMsg'].trim().length > 0
          ? failedDeliverItem['errorMsg'].trim()
          : undefined;

      if (
        !response.ok ||
        (typeof apiCode === 'string' && apiCode !== '0') ||
        topLevelFailed ||
        failedDeliverItem !== undefined
      ) {
        if (response.status === 401) {
          this.cachedToken = undefined;
        }
        const detail =
          deliverErrMsg ??
          apiErrMsg ??
          (typeof apiCode === 'string' ? `${apiCode}` : `HTTP ${response.status}`);
        return {
          channelId: `dingtalk_stream:${input.target.key}`,
          channelName: '钉钉互动卡片',
          kind: 'dingtalk_stream',
          ok: false,
          statusCode: response.status,
          latencyMs: Math.max(0, this.now() - startedAt),
          error: detail,
        };
      }

      return {
        channelId: `dingtalk_stream:${input.target.key}`,
        channelName: '钉钉互动卡片',
        kind: 'dingtalk_stream',
        ok: true,
        statusCode: response.status,
        latencyMs: Math.max(0, this.now() - startedAt),
      };
    } catch (error) {
      return {
        channelId: `dingtalk_stream:${input.target.key}`,
        channelName: '钉钉互动卡片',
        kind: 'dingtalk_stream',
        ok: false,
        latencyMs: Math.max(0, this.now() - startedAt),
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  private async getAccessToken(creds: {
    readonly clientId: string;
    readonly clientSecret: string;
  }): Promise<string> {
    const nowMs = this.now();
    if (
      this.cachedToken !== undefined &&
      this.cachedToken.appKey === creds.clientId &&
      this.cachedToken.appSecret === creds.clientSecret &&
      nowMs < this.cachedToken.expiresAtMs - TOKEN_REFRESH_LEAD_MS
    ) {
      return this.cachedToken.token;
    }

    if (this.inFlightToken !== undefined) {
      return this.inFlightToken;
    }

    this.inFlightToken = (async () => {
      const response = await this.fetchWithTimeout(`${DINGTALK_API_BASE}/v1.0/oauth2/accessToken`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json; charset=utf-8' },
        body: JSON.stringify({
          appKey: creds.clientId,
          appSecret: creds.clientSecret,
        }),
      });
      const rawText = await response.text().catch(() => '');
      const parsed = parseJsonSafe(rawText);
      const token = typeof parsed?.['accessToken'] === 'string' ? parsed['accessToken'].trim() : '';
      const expireInSec =
        typeof parsed?.['expireIn'] === 'number' && Number.isFinite(parsed['expireIn'])
          ? parsed['expireIn']
          : 7200;

      if (!response.ok || token.length === 0) {
        const errMsg =
          typeof parsed?.['message'] === 'string'
            ? parsed['message']
            : `获取钉钉 AccessToken 失败（HTTP ${response.status}）`;
        throw new Error(errMsg);
      }

      this.cachedToken = {
        appKey: creds.clientId,
        appSecret: creds.clientSecret,
        token,
        expiresAtMs: this.now() + expireInSec * 1000,
      };
      return token;
    })();

    try {
      return await this.inFlightToken;
    } finally {
      this.inFlightToken = undefined;
    }
  }

  private async connectStream(gen: number): Promise<void> {
    if (!this.running || gen !== this.generation) {
      return;
    }
    const creds = this.resolveCredentials(this.config);
    if (creds === undefined) {
      return;
    }

    try {
      const response = await this.fetchWithTimeout(
        `${DINGTALK_API_BASE}/v1.0/gateway/connections/open`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json; charset=utf-8' },
          body: JSON.stringify({
            clientId: creds.clientId,
            clientSecret: creds.clientSecret,
            subscriptions: [
              { type: 'CALLBACK', topic: DINGTALK_CARD_CALLBACK_TOPIC },
              { type: 'CALLBACK', topic: DINGTALK_BOT_MESSAGE_TOPIC },
            ],
          }),
        },
      );
      if (!this.running || gen !== this.generation) {
        return;
      }

      const rawText = await response.text().catch(() => '');
      const parsed = parseJsonSafe(rawText);
      const endpoint =
        typeof parsed?.['endpoint'] === 'string' ? parsed['endpoint'].trim() : '';
      const ticket = typeof parsed?.['ticket'] === 'string' ? parsed['ticket'].trim() : '';

      if (!response.ok || endpoint.length === 0 || ticket.length === 0) {
        const msg =
          typeof parsed?.['message'] === 'string'
            ? parsed['message']
            : `HTTP ${response.status}`;
        const delayMs = this.scheduleReconnect(gen);
        this.logConnectFailure('钉钉 Stream 建连注册失败', msg, delayMs);
        return;
      }

      const sep = endpoint.includes('?') ? '&' : '?';
      const wsUrl = `${endpoint}${sep}ticket=${encodeURIComponent(ticket)}`;
      this.openWebSocket(wsUrl, gen);
    } catch (error) {
      if (!this.running || gen !== this.generation) {
        return;
      }
      const detail = error instanceof Error ? error.message : String(error);
      const delayMs = this.scheduleReconnect(gen);
      this.logConnectFailure('钉钉 Stream 建连异常', detail, delayMs);
    }
  }

  private openWebSocket(wsUrl: string, gen: number): void {
    this.teardownSocket();
    if (!this.running || gen !== this.generation) {
      return;
    }

    const ws = this.webSocketFactory(wsUrl);
    this.ws = ws;

    const onOpen = (): void => {
      if (!this.running || gen !== this.generation || this.ws !== ws) {
        return;
      }
      this.connected = true;
      this.reconnectAttempt = 0;
      if (this.consecutiveConnectFailures > 0) {
        this.log(
          `钉钉 Stream 长连接已恢复（此前连续重试 ${this.consecutiveConnectFailures} 次）`,
        );
      } else {
        this.log('钉钉 Stream 长连接已建立');
      }
      this.consecutiveConnectFailures = 0;
      this.lastConnectError = undefined;
    };

    const onMessage = (event: unknown): void => {
      if (!this.running || gen !== this.generation || this.ws !== ws) {
        return;
      }
      const raw = decodeWsMessageData(event);
      if (raw === undefined) {
        return;
      }
      void this.handleWsFrame(ws, raw);
    };

    const onClose = (): void => {
      if (this.ws === ws) {
        this.connected = false;
        this.ws = undefined;
        this.wsCleanup?.();
        this.wsCleanup = undefined;
      }
      if (this.running && gen === this.generation) {
        this.scheduleReconnect(gen);
      }
    };

    const onError = (event: unknown): void => {
      const detail =
        isRecord(event) && typeof event['message'] === 'string' ? event['message'] : 'socket_error';
      this.log(`钉钉 Stream WebSocket 错误：${detail}`);
    };

    if (typeof ws.addEventListener === 'function') {
      ws.addEventListener('open', onOpen);
      ws.addEventListener('message', onMessage);
      ws.addEventListener('close', onClose);
      ws.addEventListener('error', onError);
      this.wsCleanup = () => {
        ws.removeEventListener?.('open', onOpen);
        ws.removeEventListener?.('message', onMessage);
        ws.removeEventListener?.('close', onClose);
        ws.removeEventListener?.('error', onError);
      };
    } else {
      ws.onopen = onOpen;
      ws.onmessage = onMessage;
      ws.onclose = onClose;
      ws.onerror = onError;
      this.wsCleanup = () => {
        ws.onopen = null;
        ws.onmessage = null;
        ws.onclose = null;
        ws.onerror = null;
      };
    }
  }

  private async handleWsFrame(ws: WebSocketLike, raw: string): Promise<void> {
    const parsed = parseJsonSafe(raw) as DingtalkStreamFrame | undefined;
    if (parsed === undefined) {
      return;
    }

    const headers = isRecord(parsed.headers) ? parsed.headers : {};
    const topic = typeof headers['topic'] === 'string' ? headers['topic'] : '';
    const frameType = typeof parsed.type === 'string' ? parsed.type : '';

    if (frameType === 'SYSTEM') {
      if (topic === 'ping') {
        this.sendWsAck(ws, headers, typeof parsed.data === 'string' ? parsed.data : '');
      } else if (topic === 'disconnect') {
        this.log('收到钉钉 Stream 服务端 disconnect 通知，准备重连');
        try {
          ws.close(1000, 'server_disconnect');
        } catch {
          /* ignore */
        }
      }
      return;
    }

    if (topic === DINGTALK_CARD_CALLBACK_TOPIC) {
      await this.handleCardCallbackFrame(ws, headers, parsed.data);
      return;
    }

    if (topic === DINGTALK_BOT_MESSAGE_TOPIC) {
      this.handleInboundBotMessageFrame(ws, headers, parsed.data);
    }
  }

  private async handleCardCallbackFrame(
    ws: WebSocketLike,
    headers: Record<string, unknown>,
    rawData: unknown,
  ): Promise<void> {
    const payload =
      typeof rawData === 'string'
        ? parseJsonSafe(rawData)
        : isRecord(rawData)
          ? rawData
          : undefined;
    const outTrackId =
      typeof payload?.['outTrackId'] === 'string' ? payload['outTrackId'].trim() : '';
    const userId = typeof payload?.['userId'] === 'string' ? payload['userId'].trim() : undefined;

    const rawContent = payload?.['content'];
    const contentStr =
      typeof rawContent === 'string'
        ? rawContent
        : isRecord(rawContent)
          ? JSON.stringify(rawContent)
          : '';
    const extractedAction = extractDingtalkCallbackAction(contentStr) ?? '';

    const verify = this.actionStore.verifyAndConsume({
      outTrackId,
      action: extractedAction,
      ...(userId !== undefined ? { userId } : {}),
      nowMs: this.now(),
      config: this.config,
    });

    if (verify.ok && verify.action !== undefined && verify.record !== undefined) {
      let statusText = defaultActionStatusLabel(verify.action, verify.record.isTestCard);
      try {
        const ack = await this.onCardDecision({
          requestId: verify.record.requestId,
          sessionId: verify.record.sessionId,
          ...(verify.record.cwd !== undefined ? { cwd: verify.record.cwd } : {}),
          action: verify.action,
          ...(userId !== undefined ? { userId } : {}),
          outTrackId,
          ...(verify.record.isTestCard ? { isTestCard: true } : {}),
          reason: defaultActionReason(verify.action),
        });
        if (ack !== undefined && ack.message.trim().length > 0) {
          statusText = ack.message.trim();
        }
      } catch (error) {
        this.log(
          `钉钉卡片决策回调执行失败：${error instanceof Error ? error.message : String(error)}`,
        );
      }

      this.sendWsAck(
        ws,
        headers,
        JSON.stringify({
          cardUpdateOptions: { updateCardDataByKey: true },
          cardData: {
            cardParamMap: formatDingtalkResolvedCardParams(statusText),
          },
        }),
      );
      return;
    }

    if (
      verify.code === 'already_consumed' ||
      verify.code === 'desktop_settled' ||
      verify.code === 'expired'
    ) {
      this.sendWsAck(
        ws,
        headers,
        JSON.stringify({
          cardUpdateOptions: { updateCardDataByKey: true },
          cardData: {
            cardParamMap: formatDingtalkResolvedCardParams(verify.message),
          },
        }),
      );
      return;
    }

    if (
      verify.code === 'high_risk_allow_blocked' ||
      verify.code === 'always_allow_forbidden' ||
      verify.code === 'unauthorized_user'
    ) {
      // 高危拦截/未授权仅刷新状态提示，不设置 resolved: 'true'，保留拒绝与紧急刹车按钮
      this.sendWsAck(
        ws,
        headers,
        JSON.stringify({
          cardUpdateOptions: { updateCardDataByKey: true },
          cardData: {
            cardParamMap: {
              statusText: verify.message,
            },
          },
        }),
      );
      return;
    }

    this.sendWsAck(ws, headers, '{}');
  }

  private handleInboundBotMessageFrame(
    ws: WebSocketLike,
    headers: Record<string, unknown>,
    rawData: unknown,
  ): void {
    // 先立即 ACK，避免阻塞 Stream 通道，再异步触发业务回调
    this.sendWsAck(ws, headers, '{}');

    const payload =
      typeof rawData === 'string'
        ? parseJsonSafe(rawData)
        : isRecord(rawData)
          ? rawData
          : undefined;
    if (payload === undefined) {
      return;
    }

    const senderStaffId =
      typeof payload['senderStaffId'] === 'string' && payload['senderStaffId'].trim().length > 0
        ? payload['senderStaffId'].trim()
        : undefined;
    const senderNick =
      typeof payload['senderNick'] === 'string' && payload['senderNick'].trim().length > 0
        ? payload['senderNick'].trim()
        : undefined;
    const conversationId =
      typeof payload['conversationId'] === 'string' &&
      payload['conversationId'].trim().length > 0
        ? payload['conversationId'].trim()
        : undefined;
    const convTypeRaw = payload['conversationType'];
    const conversationType =
      convTypeRaw === '1' || convTypeRaw === '2' ? convTypeRaw : undefined;
    const sessionWebhook =
      typeof payload['sessionWebhook'] === 'string' &&
      payload['sessionWebhook'].trim().length > 0
        ? payload['sessionWebhook'].trim()
        : undefined;

    const textObj = payload['text'];
    const rawText =
      isRecord(textObj) && typeof textObj['content'] === 'string'
        ? textObj['content']
        : typeof payload['content'] === 'string'
          ? payload['content']
          : '';

    const event: DingtalkInboundMessageEvent = {
      ...(senderStaffId !== undefined ? { senderStaffId } : {}),
      ...(senderNick !== undefined ? { senderNick } : {}),
      ...(conversationId !== undefined ? { conversationId } : {}),
      ...(conversationType !== undefined ? { conversationType } : {}),
      text: rawText,
      ...(sessionWebhook !== undefined ? { sessionWebhook } : {}),
    };

    void Promise.resolve()
      .then(() => this.onInboundMessage(event))
      .catch((error: unknown) => {
        this.log(
          `钉钉机器人入站消息处理异常：${error instanceof Error ? error.message : String(error)}`,
        );
      });
  }

  private sendWsAck(
    ws: WebSocketLike,
    headers: Record<string, unknown>,
    data: string,
  ): void {
    try {
      ws.send(
        JSON.stringify({
          code: 200,
          headers,
          message: 'OK',
          data,
        }),
      );
    } catch (error) {
      this.log(
        `钉钉 Stream ACK 回发失败：${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  private logConnectFailure(prefix: string, detail: string, delayMs: number): void {
    this.consecutiveConnectFailures += 1;
    const delaySec = Math.round(delayMs / 1000);
    if (this.consecutiveConnectFailures === 1 || detail !== this.lastConnectError) {
      this.log(`${prefix}：${detail}（${delaySec}s 后重试）`);
    } else if (this.consecutiveConnectFailures % 10 === 0) {
      this.log(
        `${prefix}（已连续失败 ${this.consecutiveConnectFailures} 次，当前退避 ${delaySec}s）：${detail}`,
      );
    }
    this.lastConnectError = detail;
  }

  private scheduleReconnect(gen: number): number {
    if (!this.running || gen !== this.generation || this.reconnectTimer !== undefined) {
      return 0;
    }
    const exponent = Math.min(5, this.reconnectAttempt);
    this.reconnectAttempt += 1;
    const delayMs = Math.min(MAX_RECONNECT_DELAY_MS, this.reconnectBaseMs * 2 ** exponent);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = undefined;
      if (this.running && gen === this.generation) {
        void this.connectStream(gen);
      }
    }, delayMs);
    if (typeof this.reconnectTimer.unref === 'function') {
      this.reconnectTimer.unref();
    }
    return delayMs;
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer !== undefined) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = undefined;
    }
  }

  private teardownSocket(): void {
    this.connected = false;
    this.wsCleanup?.();
    this.wsCleanup = undefined;
    if (this.ws !== undefined) {
      try {
        this.ws.close(1000, 'bridge_stop');
      } catch {
        /* ignore */
      }
      this.ws = undefined;
    }
  }

  private async fetchWithTimeout(url: string, init: RequestInit): Promise<Response> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    if (typeof timer.unref === 'function') {
      timer.unref();
    }
    try {
      return await this.fetchFn(url, {
        ...init,
        signal: controller.signal,
      });
    } finally {
      clearTimeout(timer);
    }
  }
}
