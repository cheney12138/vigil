import { mkdtempSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { peekHeadlessSteeringSync } from '../../src/adapters/headless-steering/fs-steering-store.js';
import {
  DINGTALK_BOT_MESSAGE_TOPIC,
  DINGTALK_CARD_CALLBACK_TOPIC,
  DingtalkStreamBridge,
  type WebSocketLike,
} from '../../src/adapters/notifier/dingtalk-stream-bridge.js';
import { FileRemoteNotifyConfigStore } from '../../src/adapters/notifier/notify-config-store.js';
import { NotifyCoordinator } from '../../src/app/daemon/notify-coordinator.js';
import { LiveDaemon } from '../../src/app/live-daemon.js';
import {
  DingtalkCardActionStore,
  extractDingtalkCallbackAction,
  formatDingtalkApprovalCardParams,
  isHighRiskIrreversibleInteraction,
} from '../../src/domain/dingtalk-card-action.js';
import {
  DEFAULT_DINGTALK_STREAM_CONFIG,
  DEFAULT_REMOTE_NOTIFY_CONFIG,
  evaluateOutboundNotifyPolicy,
  maskRemoteNotifyConfigSecrets,
  sanitizeRemoteNotifyConfig,
  type DingtalkStreamConfig,
  type RemoteNotifyConfig,
} from '../../src/domain/remote-notify.js';
import { SessionEngine } from '../../src/domain/session-engine.js';
import type {
  IpcServerHandlers,
  IpcServerMessage,
  IpcServerPort,
  LiveFactsBatch,
  LiveIngestionPort,
  OrchestratorBridgePort,
  OrchestratorCommentRequest,
  SemanticDiagnoserPort,
} from '../../src/ports/index.js';
import type {
  ClientFocusState,
  InteractionRequest,
} from '../../src/ports/live.js';
import type {
  DingtalkCardDecisionEvent,
  DingtalkInboundMessageEvent,
} from '../../src/ports/notifier.js';

class MockWebSocket implements WebSocketLike {
  readyState = 0; // CONNECTING
  readonly sent: string[] = [];
  readonly url: string;
  private readonly listeners = new Map<string, Set<(event: unknown) => void>>();
  onopen: ((event: unknown) => void) | null = null;
  onmessage: ((event: unknown) => void) | null = null;
  onclose: ((event: unknown) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;

  constructor(url: string) {
    this.url = url;
  }

  addEventListener(type: string, listener: (event: unknown) => void): void {
    let set = this.listeners.get(type);
    if (set === undefined) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(listener);
  }

  removeEventListener(type: string, listener: (event: unknown) => void): void {
    this.listeners.get(type)?.delete(listener);
  }

  send(data: string): void {
    this.sent.push(data);
  }

  close(_code?: number, _reason?: string): void {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.dispatch('close', {});
  }

  simulateOpen(): void {
    this.readyState = 1;
    this.dispatch('open', {});
  }

  simulateFrame(frame: unknown): void {
    this.dispatch('message', { data: JSON.stringify(frame) });
  }

  private dispatch(type: string, event: unknown): void {
    for (const listener of this.listeners.get(type) ?? []) {
      listener(event);
    }
    if (type === 'open') this.onopen?.(event);
    if (type === 'message') this.onmessage?.(event);
    if (type === 'close') this.onclose?.(event);
    if (type === 'error') this.onerror?.(event);
  }
}

function makeStreamConfig(overrides: Partial<DingtalkStreamConfig> = {}): DingtalkStreamConfig {
  return {
    ...DEFAULT_DINGTALK_STREAM_CONFIG,
    enabled: true,
    clientId: 'ding-app-key',
    clientSecret: 'ding-app-secret-1234',
    cardTemplateId: '00000000-0000-4000-8000-000000000001.schema',
    robotCode: 'ding-robot-code',
    targetUserIds: ['staff-001'],
    targetOpenConversationIds: [],
    allowHighRiskRemoteAllow: false,
    tokenTtlSec: 120,
    ...overrides,
  };
}

function makeInteractionRequest(
  overrides: Partial<InteractionRequest> = {},
): InteractionRequest {
  return {
    requestId: 'req-1',
    kind: 'permission',
    agentType: 'claude-code',
    sessionId: 'sess-1',
    cwd: '/tmp/vigil-repo',
    projectName: 'agentBuild',
    toolName: 'bash',
    command: 'npm test',
    createdAt: 1_700_000_000_000,
    expiresAt: 1_700_000_120_000,
    ...overrides,
  };
}

async function flushMicrotasks(rounds = 6): Promise<void> {
  for (let i = 0; i < rounds; i += 1) {
    await Promise.resolve();
  }
  if (!vi.isFakeTimers()) {
    await new Promise<void>((resolve) => setTimeout(resolve, 10));
  }
}

describe('DingtalkStreamBridge & DingtalkCardActionStore', () => {
  const tempDirs: string[] = [];
  const cleanups: (() => Promise<void> | void)[] = [];

  afterEach(async () => {
    vi.useRealTimers();
    while (cleanups.length > 0) {
      const fn = cleanups.pop();
      await fn?.();
    }
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir !== undefined) {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  function makeTempDir(): string {
    const dir = mkdtempSync(join(tmpdir(), 'vigil-dingtalk-test-'));
    tempDirs.push(dir);
    return dir;
  }

  describe('DingtalkCardActionStore & domain helpers', () => {
    it('enforces single-use consumption, replay rejection, expiry, always_allow hard block, user whitelist, and high-risk remote allow guard', () => {
      const now = 1_700_000_000_000;
      const store = new DingtalkCardActionStore();
      const config = makeStreamConfig({
        targetUserIds: ['staff-allowed'],
        allowHighRiskRemoteAllow: false,
      });

      store.register({
        outTrackId: 'track-normal',
        requestId: 'req-normal',
        sessionId: 'sess-1',
        highRiskIrreversible: false,
        openSpaceId: 'dtv1.card//IM_ROBOT.staff-allowed',
        expiresAt: now + 60_000,
      });

      // 1. Hard block always_allow
      const alwaysAllow = store.verifyAndConsume({
        outTrackId: 'track-normal',
        action: 'always_allow',
        userId: 'staff-allowed',
        nowMs: now + 100,
        config,
      });
      expect(alwaysAllow.ok).toBe(false);
      expect(alwaysAllow.code).toBe('always_allow_forbidden');

      // 2. User whitelist rejection
      const unauthorized = store.verifyAndConsume({
        outTrackId: 'track-normal',
        action: 'allow',
        userId: 'staff-stranger',
        nowMs: now + 200,
        config,
      });
      expect(unauthorized.ok).toBe(false);
      expect(unauthorized.code).toBe('unauthorized_user');

      // 3. Valid consumption succeeds once, replay fails
      const first = store.verifyAndConsume({
        outTrackId: 'track-normal',
        action: 'allow',
        userId: 'staff-allowed',
        nowMs: now + 300,
        config,
      });
      expect(first.ok).toBe(true);
      expect(first.action).toBe('allow');
      expect(first.record?.consumedAt).toBe(now + 300);

      const replay = store.verifyAndConsume({
        outTrackId: 'track-normal',
        action: 'deny',
        userId: 'staff-allowed',
        nowMs: now + 400,
        config,
      });
      expect(replay.ok).toBe(false);
      expect(replay.code).toBe('already_consumed');

      // 4. Expired card rejection & prune
      store.register({
        outTrackId: 'track-expired',
        requestId: 'req-expired',
        sessionId: 'sess-1',
        highRiskIrreversible: false,
        openSpaceId: 'dtv1.card//IM_ROBOT.staff-allowed',
        expiresAt: now + 1_000,
      });
      const expired = store.verifyAndConsume({
        outTrackId: 'track-expired',
        action: 'allow',
        userId: 'staff-allowed',
        nowMs: now + 1_000,
        config,
      });
      expect(expired.ok).toBe(false);
      expect(expired.code).toBe('expired');
      store.pruneExpired(now + 1_000);
      expect(store.get('track-expired')).toBeUndefined();

      // 5. High-risk irreversible blocks allow WITHOUT consuming, still permits deny / hard_brake
      expect(
        isHighRiskIrreversibleInteraction({
          riskLevel: 'high',
          command: 'rm -rf ./dist',
        }),
      ).toBe(true);
      expect(
        isHighRiskIrreversibleInteraction({
          command: 'git push --force origin main',
        }),
      ).toBe(true);

      store.register({
        outTrackId: 'track-high',
        requestId: 'req-high',
        sessionId: 'sess-1',
        highRiskIrreversible: true,
        openSpaceId: 'dtv1.card//IM_ROBOT.staff-allowed',
        expiresAt: now + 60_000,
      });

      const highAllowBlocked = store.verifyAndConsume({
        outTrackId: 'track-high',
        action: 'allow',
        userId: 'staff-allowed',
        nowMs: now + 500,
        config,
      });
      expect(highAllowBlocked.ok).toBe(false);
      expect(highAllowBlocked.code).toBe('high_risk_allow_blocked');
      expect(store.get('track-high')?.consumedAt).toBeUndefined();

      const highBrake = store.verifyAndConsume({
        outTrackId: 'track-high',
        action: 'hard_brake',
        userId: 'staff-allowed',
        nowMs: now + 600,
        config,
      });
      expect(highBrake.ok).toBe(true);
      expect(highBrake.action).toBe('hard_brake');
    });

    it('extracts action from callback content JSON and formats plain-text redacted card params', () => {
      expect(
        extractDingtalkCallbackAction(
          JSON.stringify({ cardPrivateData: { params: { action: 'hard_brake' } } }),
        ),
      ).toBe('hard_brake');
      expect(extractDingtalkCallbackAction('not-json')).toBeUndefined();

      const params = formatDingtalkApprovalCardParams({
        projectName: '### **agentBuild**',
        agentType: 'claude-code',
        riskLevel: 'high',
        highRiskIrreversible: true,
        command: 'curl -H "Authorization: Bearer sk-secret1234567890" https://u:p@example.com',
        allowRemoteAllow: false,
      });

      expect(params.resolved).toBe('false');
      expect(params.canAllow).toBe('false');
      expect(params.body).toContain('项目：agentBuild');
      expect(params.body).toContain('Agent：claude-code');
      expect(params.body).toContain('风险：高危不可逆');
      expect(params.body).toContain('Bearer [REDACTED]');
      expect(params.body).not.toContain('sk-secret1234567890');
      expect(params.body).not.toContain('###');
      expect(params.body).not.toContain('**');
    });

    it('sanitizes and masks dingtalkStream config and enables approval_pending policy when ready', () => {
      const sanitized = sanitizeRemoteNotifyConfig({
        enabled: true,
        dingtalkStream: {
          enabled: true,
          clientId: ' app-1 ',
          clientSecret: 'secret-value-9876',
          cardTemplateId: 'tmpl-1',
          targetUserIds: ['u1', '', 'u1', 'u2'],
          targetOpenConversationIds: ['cid-1', 'cid-1'],
          tokenTtlSec: 5, // clamped to 30
        },
      });
      expect(sanitized.dingtalkStream).toEqual({
        enabled: true,
        clientId: 'app-1',
        clientSecret: 'secret-value-9876',
        cardTemplateId: 'tmpl-1',
        targetUserIds: ['u1', 'u2'],
        targetOpenConversationIds: ['cid-1'],
        allowHighRiskRemoteAllow: false,
        tokenTtlSec: 30,
      });

      const masked = maskRemoteNotifyConfigSecrets(sanitized);
      expect(masked.dingtalkStream?.clientSecret).toBe('***9876');

      const policyDecision = evaluateOutboundNotifyPolicy({
        config: sanitized,
        eventKind: 'approval_pending',
        presence: 'away',
        nowMs: 1_700_000_000_000,
        fingerprint: 'approval:req-1',
        lastSentAtByFingerprint: new Map(),
        pendingElapsedSec: 10,
      });
      expect(policyDecision.shouldSend).toBe(true);
      expect(policyDecision.sendDingtalkStream).toBe(true);
    });
  });

  describe('DingtalkStreamBridge protocol, cards & chat callbacks', () => {
    it('opens Stream gateway, answers ping heartbeats, caches/refreshes accessToken, sends approval & test cards, and ACKs callbacks', async () => {
      let nowMs = 1_700_000_000_000;
      let tokenCounter = 0;
      const fetchCalls: { url: string; method: string; headers: Record<string, string>; body: unknown }[] = [];
      const createdSockets: MockWebSocket[] = [];
      const decisions: DingtalkCardDecisionEvent[] = [];
      const inboundMessages: DingtalkInboundMessageEvent[] = [];

      const mockFetch: typeof fetch = async (input, init) => {
        const url = String(input);
        const method = init?.method ?? 'GET';
        const headers = (init?.headers ?? {}) as Record<string, string>;
        const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
        fetchCalls.push({ url, method, headers, body });

        if (url.endsWith('/v1.0/oauth2/accessToken')) {
          tokenCounter += 1;
          return new Response(
            JSON.stringify({ accessToken: `tok-${tokenCounter}`, expireIn: 7200 }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        if (url.endsWith('/v1.0/gateway/connections/open')) {
          return new Response(
            JSON.stringify({ endpoint: 'wss://wss-open.dingtalk.test/connect', ticket: 'tk-123' }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        if (url.endsWith('/v1.0/card/instances/createAndDeliver')) {
          return new Response(JSON.stringify({ success: true }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        if (url.endsWith('/v1.0/card/instances')) {
          return new Response(JSON.stringify({ success: true }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        return new Response('{}', { status: 200 });
      };

      const actionStore = new DingtalkCardActionStore();
      const bridge = new DingtalkStreamBridge({
        actionStore,
        onCardDecision: (event) => {
          decisions.push(event);
        },
        onInboundMessage: (event) => {
          inboundMessages.push(event);
        },
        fetchFn: mockFetch,
        webSocketFactory: (url) => {
          const ws = new MockWebSocket(url);
          createdSockets.push(ws);
          return ws;
        },
        now: () => nowMs,
      });

      const config = makeStreamConfig({
        targetUserIds: ['u-1'],
        targetOpenConversationIds: ['cid-group-1'],
      });
      bridge.start(config);
      await vi.waitFor(() => {
        expect(createdSockets).toHaveLength(1);
      });
      const ws = createdSockets[0]!;
      expect(ws.url).toBe('wss://wss-open.dingtalk.test/connect?ticket=tk-123');
      const openCall = fetchCalls.find((c) => c.url.endsWith('/v1.0/gateway/connections/open'));
      expect(openCall?.body).toMatchObject({
        clientId: 'ding-app-key',
        clientSecret: 'ding-app-secret-1234',
        subscriptions: [
          { type: 'CALLBACK', topic: DINGTALK_CARD_CALLBACK_TOPIC },
          { type: 'CALLBACK', topic: DINGTALK_BOT_MESSAGE_TOPIC },
        ],
      });

      ws.simulateOpen();
      expect(bridge.isConnected()).toBe(true);

      // Ping heartbeat
      ws.simulateFrame({
        type: 'SYSTEM',
        headers: { topic: 'ping', messageId: 'm-ping' },
        data: '{"opaque":"1"}',
      });
      await flushMicrotasks();
      expect(JSON.parse(ws.sent[0]!)).toEqual({
        code: 200,
        headers: { topic: 'ping', messageId: 'm-ping' },
        message: 'OK',
        data: '{"opaque":"1"}',
      });

      // Send approval card (both user and group targets)
      const sendRes = await bridge.sendApprovalCard({
        requestId: 'req-42',
        sessionId: 'sess-42',
        cwd: '/tmp/proj',
        projectName: 'agentBuild',
        agentType: 'codex',
        toolName: 'bash',
        command: 'npm run build --token sk-secret99999999',
        summary: '执行构建',
        riskLevel: 'medium',
        expiresAt: nowMs + 60_000,
      });
      expect(sendRes).toHaveLength(2);
      expect(sendRes.every((r) => r.ok && r.kind === 'dingtalk_stream')).toBe(true);

      const deliverCalls = fetchCalls.filter((c) =>
        c.url.endsWith('/v1.0/card/instances/createAndDeliver'),
      );
      expect(deliverCalls).toHaveLength(2);
      expect(deliverCalls[0]!.headers['x-acs-dingtalk-access-token']).toBe('tok-1');
      expect(deliverCalls[0]!.body).toMatchObject({
        callbackType: 'STREAM',
        userIdType: 1,
        cardTemplateId: config.cardTemplateId,
        openSpaceId: 'dtv1.card//IM_ROBOT.u-1',
        imRobotOpenSpaceModel: { supportForward: false },
        imRobotOpenDeliverModel: { spaceType: 'IM_ROBOT', robotCode: 'ding-robot-code' },
      });
      const firstBody = deliverCalls[0]!.body as {
        outTrackId: string;
        cardData: { cardParamMap: Record<string, string> };
      };
      expect(firstBody.cardData.cardParamMap.canAllow).toBe('true');
      expect(firstBody.cardData.cardParamMap.resolved).toBe('false');
      expect(firstBody.cardData.cardParamMap.body).not.toContain('sk-secret99999999');
      expect(firstBody.cardData.cardParamMap.body).toContain('[REDACTED]');

      expect(deliverCalls[1]!.body).toMatchObject({
        callbackType: 'STREAM',
        openSpaceId: 'dtv1.card//IM_GROUP.cid-group-1',
        imGroupOpenSpaceModel: { supportForward: false },
        imGroupOpenDeliverModel: { robotCode: 'ding-robot-code' },
      });

      // Token is cached within 7200 - 300s window
      expect(tokenCounter).toBe(1);

      // Card callback triggers onCardDecision and returns resolved cardData in ACK
      ws.simulateFrame({
        type: 'CALLBACK',
        headers: { topic: DINGTALK_CARD_CALLBACK_TOPIC, messageId: 'm-cb-1' },
        data: JSON.stringify({
          outTrackId: firstBody.outTrackId,
          userId: 'u-1',
          content: JSON.stringify({ cardPrivateData: { params: { action: 'allow' } } }),
        }),
      });
      await flushMicrotasks();

      // Token refreshes automatically when within 300s of expiry
      nowMs += 6_901 * 1000;
      const testRes = await bridge.sendTestCard();
      expect(testRes.every((r) => r.ok)).toBe(true);
      expect(tokenCounter).toBe(2);

      expect(decisions).toHaveLength(1);
      expect(decisions[0]).toMatchObject({
        requestId: 'req-42',
        sessionId: 'sess-42',
        action: 'allow',
        userId: 'u-1',
        outTrackId: firstBody.outTrackId,
      });

      const cbAck = JSON.parse(ws.sent[1]!) as {
        code: number;
        data: string;
      };
      expect(cbAck.code).toBe(200);
      expect(JSON.parse(cbAck.data)).toEqual({
        cardUpdateOptions: { updateCardDataByKey: true },
        cardData: {
          cardParamMap: {
            resolved: 'true',
            canAllow: 'false',
            statusText: '已远程允许本次执行',
          },
        },
      });

      // Inbound bot chat message ACKs immediately and invokes onInboundMessage asynchronously
      ws.simulateFrame({
        type: 'CALLBACK',
        headers: { topic: DINGTALK_BOT_MESSAGE_TOPIC, messageId: 'm-im-1' },
        data: JSON.stringify({
          senderStaffId: 'u-1',
          senderNick: 'Alice',
          conversationId: 'conv-1',
          conversationType: '1',
          text: { content: '先跑单测' },
          sessionWebhook: 'https://oapi.dingtalk.com/robot/sendBySession?session=abc',
        }),
      });
      await flushMicrotasks();
      expect(JSON.parse(ws.sent[2]!)).toMatchObject({
        code: 200,
        headers: { topic: DINGTALK_BOT_MESSAGE_TOPIC, messageId: 'm-im-1' },
        message: 'OK',
        data: '{}',
      });
      expect(inboundMessages).toHaveLength(1);
      expect(inboundMessages[0]).toMatchObject({
        senderStaffId: 'u-1',
        senderNick: 'Alice',
        text: '先跑单测',
      });

      bridge.stop();
      expect(bridge.isConnected()).toBe(false);
    });

    it('keeps buttons visible (omits resolved=true) when high-risk allow is blocked via callback', async () => {
      const nowMs = 1_700_000_000_000;
      let ws!: MockWebSocket;
      const decisions: DingtalkCardDecisionEvent[] = [];

      const actionStore = new DingtalkCardActionStore();
      const bridge = new DingtalkStreamBridge({
        actionStore,
        onCardDecision: (event) => {
          decisions.push(event);
        },
        onInboundMessage: () => undefined,
        fetchFn: async (input) => {
          const url = String(input);
          if (url.endsWith('/v1.0/gateway/connections/open')) {
            return new Response(
              JSON.stringify({ endpoint: 'wss://wss.dingtalk.test/ws', ticket: 't1' }),
              { status: 200 },
            );
          }
          if (url.endsWith('/v1.0/oauth2/accessToken')) {
            return new Response(JSON.stringify({ accessToken: 'tok', expireIn: 7200 }), {
              status: 200,
            });
          }
          return new Response(JSON.stringify({ success: true }), { status: 200 });
        },
        webSocketFactory: (url) => {
          ws = new MockWebSocket(url);
          return ws;
        },
        now: () => nowMs,
      });

      bridge.start(makeStreamConfig({ allowHighRiskRemoteAllow: false }));
      await vi.waitFor(() => {
        expect(ws).toBeDefined();
      });
      ws.simulateOpen();

      await bridge.sendApprovalCard({
        requestId: 'req-danger',
        sessionId: 'sess-1',
        projectName: 'agentBuild',
        command: 'rm -rf /tmp/build',
        summary: '删除构建目录',
        riskLevel: 'high',
        expiresAt: nowMs + 60_000,
      });

      const trackId = [...(actionStore as unknown as { records: Map<string, unknown> }).records.keys()][0]!;
      ws.simulateFrame({
        type: 'CALLBACK',
        headers: { topic: DINGTALK_CARD_CALLBACK_TOPIC, messageId: 'm-hr' },
        data: JSON.stringify({
          outTrackId: trackId,
          userId: 'staff-001',
          content: JSON.stringify({ cardPrivateData: { params: { action: 'allow' } } }),
        }),
      });
      await flushMicrotasks();

      expect(decisions).toHaveLength(0);
      const ackData = JSON.parse((JSON.parse(ws.sent[0]!) as { data: string }).data) as {
        cardData: { cardParamMap: Record<string, string> };
      };
      expect(ackData.cardData.cardParamMap.resolved).toBeUndefined();
      expect(ackData.cardData.cardParamMap.statusText).toContain('高危');

      bridge.stop();
    });
  });

  describe('NotifyCoordinator, config store, and LiveDaemon integration', () => {
    it('preserves dingtalkStream.clientSecret across masked saves and refreshes card via PUT when settled on desktop', async () => {
      vi.useFakeTimers();
      let nowMs = 1_700_000_000_000;
      vi.setSystemTime(nowMs);

      const dir = makeTempDir();
      const store = new FileRemoteNotifyConfigStore({ configPath: join(dir, 'notify.json') });
      const saved = store.save({
        ...DEFAULT_REMOTE_NOTIFY_CONFIG,
        enabled: true,
        approvalGraceAwaySec: 5,
        dingtalkStream: makeStreamConfig({
          clientSecret: 'super-ding-secret-4321',
        }),
      });
      expect(saved.dingtalkStream?.clientSecret).toBe('super-ding-secret-4321');

      const masked = maskRemoteNotifyConfigSecrets(saved);
      expect(masked.dingtalkStream?.clientSecret).toBe('***4321');

      const resaved = store.save({
        ...masked,
        cooldownSec: 90,
      });
      expect(resaved.dingtalkStream?.clientSecret).toBe('super-ding-secret-4321');

      const putCalls: { url: string; body: Record<string, unknown> }[] = [];
      const createCalls: { url: string; body: Record<string, unknown> }[] = [];
      const sockets: MockWebSocket[] = [];

      const mockFetch: typeof fetch = async (input, init) => {
        const url = String(input);
        const method = init?.method ?? 'GET';
        const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as Record<string, unknown>) : {};
        if (url.endsWith('/v1.0/oauth2/accessToken')) {
          return new Response(JSON.stringify({ accessToken: 'tok-coord', expireIn: 7200 }), { status: 200 });
        }
        if (url.endsWith('/v1.0/gateway/connections/open')) {
          return new Response(JSON.stringify({ endpoint: 'wss://ws.test/s', ticket: 't' }), { status: 200 });
        }
        if (url.endsWith('/v1.0/card/instances/createAndDeliver')) {
          createCalls.push({ url, body });
          return new Response(JSON.stringify({ success: true }), { status: 200 });
        }
        if (url.endsWith('/v1.0/card/instances') && method === 'PUT') {
          putCalls.push({ url, body });
          return new Response(JSON.stringify({ success: true }), { status: 200 });
        }
        return new Response('{}', { status: 200 });
      };

      const remoteNotified: Extract<IpcServerMessage, { type: 'interaction_remote_notified' }>[] = [];
      const focusState: ClientFocusState = {
        isScreenLocked: true,
        presenceState: 'away',
        updatedAt: nowMs,
      };

      const coordinator = new NotifyCoordinator({
        configStore: store,
        getFocusState: () => focusState,
        emitLocalNotification: () => undefined,
        emitRemoteNotified: (msg) => remoteNotified.push(msg),
        dingtalkBridgeFetchFn: mockFetch,
        dingtalkBridgeWebSocketFactory: (url) => {
          const ws = new MockWebSocket(url);
          sockets.push(ws);
          return ws;
        },
        now: () => nowMs,
      });

      const req = makeInteractionRequest({
        requestId: 'req-desktop-race',
        createdAt: nowMs,
        expiresAt: nowMs + 120_000,
      });
      coordinator.onInteractionPending(req);
      nowMs += 5_000;
      await vi.advanceTimersByTimeAsync(5_000);
      await flushMicrotasks();

      expect(createCalls).toHaveLength(1);
      expect(remoteNotified).toHaveLength(1);
      expect(remoteNotified[0]).toMatchObject({
        requestId: 'req-desktop-race',
        channels: ['钉钉互动卡片'],
        supportsRemoteDecision: true,
      });

      // User settles on desktop -> PUT /v1.0/card/instances updates card to resolved
      coordinator.onInteractionSettled('req-desktop-race');
      await flushMicrotasks();

      expect(putCalls).toHaveLength(1);
      expect(putCalls[0]!.body).toMatchObject({
        outTrackId: createCalls[0]!.body['outTrackId'],
        cardUpdateOptions: { updateCardDataByKey: true },
        cardData: {
          cardParamMap: {
            resolved: 'true',
            canAllow: 'false',
            statusText: '已在桌面端处理，无需重复操作',
          },
        },
      });

      coordinator.dispose();
    });

    it('loads legacy notify-config.json with channels cleanly and routes sendTestNotification across macos_local, dingtalk_stream, fallback, and unknown channel', async () => {
      const dir = makeTempDir();
      const configPath = join(dir, 'notify-config.json');
      writeFileSync(
        configPath,
        JSON.stringify({
          enabled: true,
          macosLocalNotificationsEnabled: false,
          channels: [
            {
              id: 'feishu-legacy',
              kind: 'feishu',
              name: 'Legacy Feishu',
              enabled: true,
              webhookUrl: 'https://open.feishu.cn/open-apis/bot/v2/hook/legacy',
              secret: 'legacy-secret',
            },
          ],
          dingtalkStream: {
            enabled: false,
            clientId: 'app-legacy',
            clientSecret: 'sec-legacy',
          },
        }),
        'utf8',
      );

      const store = new FileRemoteNotifyConfigStore({ configPath });
      const loaded = store.load();
      expect(loaded.enabled).toBe(true);
      expect('channels' in loaded).toBe(false);
      expect(loaded.dingtalkStream?.clientId).toBe('app-legacy');

      const resaved = store.save(loaded);
      expect('channels' in resaved).toBe(false);
      if (process.platform !== 'win32') {
        expect(statSync(configPath).mode & 0o777).toBe(0o600);
      }
      const rawSaved = JSON.parse(readFileSync(configPath, 'utf8')) as Record<string, unknown>;
      expect('channels' in rawSaved).toBe(false);

      const sentLocal: Extract<IpcServerMessage, { type: 'local_notification' }>[] = [];
      let testCardCount = 0;
      const coordinator = new NotifyCoordinator({
        configStore: store,
        getFocusState: () => undefined,
        emitLocalNotification: (msg) => sentLocal.push(msg),
        dingtalkBridge: {
          start: () => undefined,
          updateConfig: () => undefined,
          stop: () => undefined,
          isConnected: () => false,
          sendApprovalCard: async () => [],
          sendTestCard: async () => {
            testCardCount += 1;
            return [
              {
                channelId: 'dingtalk_stream',
                channelName: '钉钉互动卡片',
                kind: 'dingtalk_stream',
                ok: true,
                latencyMs: 1,
              },
            ];
          },
          updateCardResolved: async () => true,
        },
      });

      // Default with dingtalkStream.enabled === false -> falls back to macos_local
      const defaultFallback = await coordinator.sendTestNotification();
      expect(defaultFallback.ok).toBe(true);
      expect(defaultFallback.results[0]?.kind).toBe('macos_local');
      expect(sentLocal).toHaveLength(1);

      // Obsolete/unknown channelId -> clear error
      const unknownChannel = await coordinator.sendTestNotification('feishu-legacy');
      expect(unknownChannel.ok).toBe(false);
      expect(unknownChannel.results).toHaveLength(0);
      expect(unknownChannel.summary).toContain('feishu-legacy');

      // Explicit macos_local
      const explicitLocal = await coordinator.sendTestNotification('macos_local');
      expect(explicitLocal.ok).toBe(true);
      expect(sentLocal).toHaveLength(2);

      // Explicit dingtalk_stream
      const explicitDingtalk = await coordinator.sendTestNotification('dingtalk_stream');
      expect(explicitDingtalk.ok).toBe(true);
      expect(testCardCount).toBe(1);

      // Enable dingtalkStream -> default sendTestNotification routes to dingtalk_stream
      coordinator.updateConfig({
        ...loaded,
        dingtalkStream: makeStreamConfig({ enabled: true }),
      });
      const defaultDingtalk = await coordinator.sendTestNotification();
      expect(defaultDingtalk.ok).toBe(true);
      expect(defaultDingtalk.results[0]?.kind).toBe('dingtalk_stream');
      expect(testCardCount).toBe(2);

      coordinator.dispose();
    });

    it('handles LiveDaemon inbound bind/test, hard_brake, and soft_inject steering commands end-to-end', async () => {
      const baseDir = makeTempDir();
      const homeDir = join(baseDir, 'home');
      const vigilRoot = join(baseDir, 'vigil');
      const projectDir = join(baseDir, 'project');
      const steeringDir = join(baseDir, 'steering');
      mkdirSync(homeDir, { recursive: true });
      mkdirSync(vigilRoot, { recursive: true });
      mkdirSync(projectDir, { recursive: true });
      mkdirSync(steeringDir, { recursive: true });

      const notifyStore = new FileRemoteNotifyConfigStore({
        configPath: join(vigilRoot, 'notify-config.json'),
      });
      notifyStore.save({
        ...DEFAULT_REMOTE_NOTIFY_CONFIG,
        enabled: true,
        dingtalkStream: makeStreamConfig({
          targetUserIds: [],
          targetOpenConversationIds: [],
        }),
      });

      let ws!: MockWebSocket;
      const webhookReplies: { url: string; content: string }[] = [];
      const deliveredCards: Record<string, unknown>[] = [];
      const broadcasts: IpcServerMessage[] = [];

      const mockFetch: typeof fetch = async (input, init) => {
        const url = String(input);
        const body =
          typeof init?.body === 'string'
            ? (JSON.parse(init.body) as Record<string, unknown>)
            : {};
        if (url.endsWith('/v1.0/oauth2/accessToken')) {
          return new Response(JSON.stringify({ accessToken: 'tok-live', expireIn: 7200 }), {
            status: 200,
          });
        }
        if (url.endsWith('/v1.0/gateway/connections/open')) {
          return new Response(
            JSON.stringify({ endpoint: 'wss://ws.live.test/s', ticket: 't-live' }),
            { status: 200 },
          );
        }
        if (url.endsWith('/v1.0/card/instances/createAndDeliver')) {
          deliveredCards.push(body);
          return new Response(JSON.stringify({ success: true }), { status: 200 });
        }
        if (url.toLowerCase().includes('sessionwebhook')) {
          const textObj = body['text'] as { content?: string } | undefined;
          webhookReplies.push({ url, content: textObj?.content ?? '' });
          return new Response(JSON.stringify({ errcode: 0 }), { status: 200 });
        }
        return new Response('{}', { status: 200 });
      };

      let onBatch: ((batch: LiveFactsBatch) => void) | undefined;
      const ingestion: LiveIngestionPort = {
        start: async (cb) => {
          onBatch = cb;
        },
        stop: async () => undefined,
      };
      let ipcHandlers: IpcServerHandlers | undefined;
      const ipc: IpcServerPort = {
        socketPath: join(baseDir, 'mock.sock'),
        start: async (handlers) => {
          ipcHandlers = handlers;
        },
        broadcast: (msg) => {
          broadcasts.push(msg);
        },
        stop: async () => undefined,
      };
      const diagnoser: SemanticDiagnoserPort = {
        name: 'noop',
        diagnose: async () => {
          throw new Error('noop');
        },
      };

      const daemon = new LiveDaemon({
        ingestion,
        ipc,
        diagnoser,
        createEngine: () => new SessionEngine(),
        homeDir,
        vigilRoot,
        steeringDir,
        notifyConfigStore: notifyStore,
        runtimeStateStore: null,
        codexAppServerBridge: null,
        dingtalkBridgeFetchFn: mockFetch,
        dingtalkBridgeWebSocketFactory: (url) => {
          ws = new MockWebSocket(url);
          return ws;
        },
      });
      await daemon.start();
      cleanups.push(() => daemon.stop());
      await flushMicrotasks();

      ws.simulateOpen();

      // Register an active running session in LiveDaemon
      const nowMs = Date.now();
      onBatch?.({
        sessionId: 'sess-active-1',
        agentType: 'claude-code',
        cwd: projectDir,
        sourcePath: join(baseDir, 'sess.jsonl'),
        events: [
          {
            id: 'f1',
            sessionId: 'sess-active-1',
            agentType: 'claude-code',
            cwd: projectDir,
            ts: nowMs,
            kind: 'turn_started',
            payload: { prompt: 'implement feature' },
          },
        ],
      });

      // 1. Send "绑定" -> binds staffId, replies via sessionWebhook, sends test card
      const sessionWebhook = 'https://oapi.dingtalk.com/robot/sendBySessionWebhook?s=1';
      ws.simulateFrame({
        type: 'CALLBACK',
        headers: { topic: DINGTALK_BOT_MESSAGE_TOPIC, messageId: 'm-bind' },
        data: JSON.stringify({
          senderStaffId: 'staff-bind-99',
          senderNick: 'Bob',
          conversationType: '1',
          text: { content: '绑定' },
          sessionWebhook,
        }),
      });
      await vi.waitFor(() => {
        expect(notifyStore.load().dingtalkStream?.targetUserIds).toEqual(['staff-bind-99']);
        expect(
          broadcasts.some(
            (m) =>
              m.type === 'notify_config_snapshot' &&
              m.config.dingtalkStream?.targetUserIds.includes('staff-bind-99'),
          ),
        ).toBe(true);
        expect(webhookReplies.some((r) => r.content.includes('已绑定'))).toBe(true);
        expect(deliveredCards).toHaveLength(1);
      });

      // Click test card button -> receives test card ack
      const testTrackId = String(deliveredCards[0]!['outTrackId']);
      ws.simulateFrame({
        type: 'CALLBACK',
        headers: { topic: DINGTALK_CARD_CALLBACK_TOPIC, messageId: 'm-test-click' },
        data: JSON.stringify({
          outTrackId: testTrackId,
          userId: 'staff-bind-99',
          content: JSON.stringify({ cardPrivateData: { params: { action: 'deny' } } }),
        }),
      });
      await flushMicrotasks(8);
      const testAckFrame = JSON.parse(ws.sent[ws.sent.length - 1]!) as { data: string };
      expect(JSON.parse(testAckFrame.data)).toMatchObject({
        cardData: {
          cardParamMap: {
            resolved: 'true',
            statusText: '测试按钮回调成功：已收到 deny',
          },
        },
      });

      // 2. Send steering text -> writes soft_inject to steeringDir
      ws.simulateFrame({
        type: 'CALLBACK',
        headers: { topic: DINGTALK_BOT_MESSAGE_TOPIC, messageId: 'm-steer' },
        data: JSON.stringify({
          senderStaffId: 'staff-bind-99',
          conversationType: '1',
          text: { content: '先不要改数据库结构' },
          sessionWebhook,
        }),
      });
      await flushMicrotasks(10);

      const softSteer = peekHeadlessSteeringSync(projectDir, {
        nowMs: Date.now(),
        steeringDir,
        sessionId: 'sess-active-1',
      });
      expect(softSteer?.mode).toBe('soft_inject');
      expect(softSteer?.message).toBe('先不要改数据库结构');
      expect(webhookReplies.some((r) => r.content.includes('实时纠偏'))).toBe(true);

      // 3. Send "急停" -> writes hard_brake to steeringDir
      ws.simulateFrame({
        type: 'CALLBACK',
        headers: { topic: DINGTALK_BOT_MESSAGE_TOPIC, messageId: 'm-stop' },
        data: JSON.stringify({
          senderStaffId: 'staff-bind-99',
          conversationType: '1',
          text: { content: '急停' },
          sessionWebhook,
        }),
      });
      await flushMicrotasks(10);

      const brakeSteer = peekHeadlessSteeringSync(projectDir, {
        nowMs: Date.now(),
        steeringDir,
        sessionId: 'sess-active-1',
      });
      expect(brakeSteer?.mode).toBe('hard_brake');
      expect(webhookReplies.some((r) => r.content.includes('紧急刹车'))).toBe(true);

      expect(ipcHandlers).toBeDefined();
    });

    it('treats HTTP 200 with deliverResults[].success=false as delivery failure', async () => {
      const fetchMock: typeof fetch = async (input) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if (url.endsWith('/v1.0/oauth2/accessToken')) {
          return new Response(JSON.stringify({ accessToken: 'tok-deliver-fail', expireIn: 7200 }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        if (url.endsWith('/v1.0/gateway/connections/open')) {
          return new Response(
            JSON.stringify({ endpoint: 'wss://wss-open.dingtalk.test/connect', ticket: 'tk-fail' }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        if (url.endsWith('/v1.0/card/instances/createAndDeliver')) {
          return new Response(
            JSON.stringify({
              success: true,
              result: {
                outTrackId: 'vigil-test-1',
                deliverResults: [
                  {
                    spaceId: 'IM_ALL',
                    spaceType: 'IM',
                    success: false,
                    errorMsg: 'spaces of card is empty',
                  },
                ],
              },
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        return new Response('{}', { status: 404 });
      };

      const bridge = new DingtalkStreamBridge({
        actionStore: new DingtalkCardActionStore(),
        onCardDecision: () => undefined,
        onInboundMessage: () => undefined,
        fetchFn: fetchMock,
        webSocketFactory: (url) => new MockWebSocket(url),
      });
      bridge.start(
        makeStreamConfig({
          targetUserIds: ['staff-1'],
          targetOpenConversationIds: [],
        }),
      );
      try {
        const results = await bridge.sendTestCard();
        expect(results).toHaveLength(1);
        expect(results[0]!.ok).toBe(false);
        expect(results[0]!.error).toBe('spaces of card is empty');
      } finally {
        bridge.stop();
      }
    });

    it('routes Dingtalk Multica issue comment commands (explicit ID & quick prefix), respects focusMineOnly, and hints when no local session is active', async () => {
      const baseDir = makeTempDir();
      const homeDir = join(baseDir, 'home');
      const vigilRoot = join(baseDir, 'vigil');
      const wsId = '11111111-2222-3333-4444-555555555555';
      const mineIssueId = 'cccc1111-2222-3333-4444-555555551847';
      const othersIssueId = 'cccc1111-2222-3333-4444-555555551999';
      const mineCwd = join(baseDir, 'multica_workspaces', wsId, 'aaaa1847', 'workdir');
      const othersCwd = join(baseDir, 'multica_workspaces', wsId, 'bbbb1999', 'workdir');
      mkdirSync(homeDir, { recursive: true });
      mkdirSync(vigilRoot, { recursive: true });
      mkdirSync(mineCwd, { recursive: true });
      mkdirSync(othersCwd, { recursive: true });

      const notifyStore = new FileRemoteNotifyConfigStore({
        configPath: join(vigilRoot, 'notify-config.json'),
      });
      notifyStore.save({
        ...DEFAULT_REMOTE_NOTIFY_CONFIG,
        enabled: true,
        dingtalkStream: makeStreamConfig({
          targetUserIds: ['staff-1'],
        }),
      });

      let ws!: MockWebSocket;
      const webhookReplies: string[] = [];
      const mockFetch: typeof fetch = async (input, init) => {
        const url = String(input);
        const body =
          typeof init?.body === 'string'
            ? (JSON.parse(init.body) as Record<string, unknown>)
            : {};
        if (url.endsWith('/v1.0/oauth2/accessToken')) {
          return new Response(JSON.stringify({ accessToken: 'tok-mc', expireIn: 7200 }), {
            status: 200,
          });
        }
        if (url.endsWith('/v1.0/gateway/connections/open')) {
          return new Response(
            JSON.stringify({ endpoint: 'wss://ws.mc.test/s', ticket: 't-mc' }),
            { status: 200 },
          );
        }
        if (url.toLowerCase().includes('sessionwebhook')) {
          const textObj = body['text'] as { content?: string } | undefined;
          if (textObj?.content !== undefined) {
            webhookReplies.push(textObj.content);
          }
          return new Response(JSON.stringify({ errcode: 0 }), { status: 200 });
        }
        return new Response('{}', { status: 200 });
      };

      let onBatch: ((batch: LiveFactsBatch) => void) | undefined;
      let ipcHandlers: IpcServerHandlers | undefined;
      const postedComments: OrchestratorCommentRequest[] = [];
      let failNextComment = false;
      const orchestratorBridge: OrchestratorBridgePort = {
        provider: 'multica',
        canHandle: () => true,
        postFollowUpComment: async (req) => {
          postedComments.push(req);
          if (failNextComment) {
            failNextComment = false;
            return {
              ok: false,
              provider: 'multica',
              issueId: req.issueId,
              summary: '回写 Multica 评论失败',
              error: 'CLI_TIMEOUT',
            };
          }
          return {
            ok: true,
            provider: 'multica',
            issueId: req.issueId,
            summary: '已回写',
          };
        },
      };

      const daemon = new LiveDaemon({
        ingestion: {
          start: async (cb) => {
            onBatch = cb;
          },
          stop: async () => undefined,
        },
        ipc: {
          socketPath: join(baseDir, 'mc.sock'),
          start: async (handlers) => {
            ipcHandlers = handlers;
          },
          broadcast: () => undefined,
          stop: async () => undefined,
        },
        diagnoser: {
          name: 'noop',
          diagnose: async () => {
            throw new Error('noop');
          },
        },
        createEngine: () => new SessionEngine(),
        homeDir,
        vigilRoot,
        notifyConfigStore: notifyStore,
        orchestratorBridges: [orchestratorBridge],
        externalTaskResolvers: [
          {
            provider: 'multica',
            providerLabel: 'Multica',
            resolveTaskContext: async (input) => {
              if (input.issueId === othersIssueId || input.cwd === othersCwd) {
                return {
                  provider: 'multica',
                  providerLabel: 'Multica',
                  workspaceId: wsId,
                  issueId: othersIssueId,
                  identifier: 'TRA-1999',
                  title: '同事任务',
                  rootIssueId: othersIssueId,
                  rootIdentifier: 'TRA-1999',
                  ownership: 'others',
                  ownerName: 'Colleague',
                };
              }
              return {
                provider: 'multica',
                providerLabel: 'Multica',
                workspaceId: wsId,
                issueId: mineIssueId,
                identifier: 'TRA-1847',
                title: '我的 Multica 任务',
                rootIssueId: mineIssueId,
                rootIdentifier: 'TRA-1847',
                ownership: 'mine',
                ownerName: 'Alice',
              };
            },
          },
        ],
        runtimeStateStore: null,
        codexAppServerBridge: null,
        dingtalkBridgeFetchFn: mockFetch,
        dingtalkBridgeWebSocketFactory: (url) => {
          ws = new MockWebSocket(url);
          return ws;
        },
      });
      await daemon.start();
      cleanups.push(() => daemon.stop());
      await flushMicrotasks();
      ws.simulateOpen();

      // 开启「只看我的」过滤
      ipcHandlers?.onFocusFilterUpdate?.({ focusMineOnly: true });

      const nowMs = Date.now();
      // 投喂「我的」已完成 Multica 会话（非活跃）与「同事」更近更新的 Multica 会话
      onBatch?.({
        sessionId: 'sess-mine-done',
        agentType: 'pi',
        cwd: mineCwd,
        sourcePath: join(mineCwd, 'sess.jsonl'),
        warnings: [],
        events: [
          {
            kind: 'user_prompt',
            id: 'pm-1',
            parentId: null,
            ts: nowMs - 20_000,
            text: `You are running as a local coding agent for a Multica workspace.\nYour assigned issue ID is: ${mineIssueId}`,
          },
          {
            kind: 'lifecycle',
            id: 'em-1',
            parentId: 'pm-1',
            ts: nowMs - 15_000,
            state: 'idle',
          },
        ],
      });
      onBatch?.({
        sessionId: 'sess-others-newer',
        agentType: 'pi',
        cwd: othersCwd,
        sourcePath: join(othersCwd, 'sess.jsonl'),
        warnings: [],
        events: [
          {
            kind: 'user_prompt',
            id: 'po-1',
            parentId: null,
            ts: nowMs - 5_000,
            text: `You are running as a local coding agent for a Multica workspace.\nYour assigned issue ID is: ${othersIssueId}`,
          },
          {
            kind: 'lifecycle',
            id: 'eo-1',
            parentId: 'po-1',
            ts: nowMs - 2_000,
            state: 'idle',
          },
        ],
      });
      await flushMicrotasks(10);

      // 标记所有会话非活跃以测试「无本机活跃会话」提示与回评重跑
      const internals = daemon as unknown as {
        findRecord: (id: string) => { isActive: boolean } | undefined;
      };
      internals.findRecord('sess-mine-done')!.isActive = false;
      internals.findRecord('sess-others-newer')!.isActive = false;

      const sessionWebhook = 'https://oapi.dingtalk.com/robot/sendBySessionWebhook?s=mc';

      // 1. 显式 Issue 编号回评
      ws.simulateFrame({
        type: 'CALLBACK',
        headers: { topic: DINGTALK_BOT_MESSAGE_TOPIC, messageId: 'm-mc-1' },
        data: JSON.stringify({
          senderStaffId: 'staff-1',
          conversationType: '1',
          text: { content: 'TRA-1847 帮我补一下单测' },
          sessionWebhook,
        }),
      });
      await vi.waitFor(() => {
        expect(postedComments).toHaveLength(1);
      });
      expect(postedComments[0]).toEqual({
        provider: 'multica',
        issueId: mineIssueId,
        cwd: mineCwd,
        workspaceId: '11111111-2222-3333-4444-555555555555',
        content: '帮我补一下单测',
      });
      await vi.waitFor(() => {
        expect(webhookReplies).toContain('已将评论回写到 Multica（TRA-1847），正在唤醒返工。');
      });

      // 2. 快捷回评前缀：虽然同事任务更近，但 focusMineOnly 过滤后必须命中「我的」TRA-1847
      ws.simulateFrame({
        type: 'CALLBACK',
        headers: { topic: DINGTALK_BOT_MESSAGE_TOPIC, messageId: 'm-mc-2' },
        data: JSON.stringify({
          senderStaffId: 'staff-1',
          conversationType: '1',
          text: { content: '回评 方案里去掉旧接口兼容' },
          sessionWebhook,
        }),
      });
      await vi.waitFor(() => {
        expect(postedComments).toHaveLength(2);
      });
      expect(postedComments[1]).toEqual({
        provider: 'multica',
        issueId: mineIssueId,
        cwd: mineCwd,
        workspaceId: '11111111-2222-3333-4444-555555555555',
        content: '方案里去掉旧接口兼容',
      });

      // 3. 回评失败时带出具体原因
      failNextComment = true;
      ws.simulateFrame({
        type: 'CALLBACK',
        headers: { topic: DINGTALK_BOT_MESSAGE_TOPIC, messageId: 'm-mc-3' },
        data: JSON.stringify({
          senderStaffId: 'staff-1',
          conversationType: '1',
          text: { content: '重跑 TRA-1847 再试一次' },
          sessionWebhook,
        }),
      });
      await vi.waitFor(() => {
        expect(webhookReplies.some((r) => r.includes('CLI_TIMEOUT'))).toBe(true);
      });

      // 4. 非回评命令且无运行中本机会话时，给出 Multica 回评引导
      ws.simulateFrame({
        type: 'CALLBACK',
        headers: { topic: DINGTALK_BOT_MESSAGE_TOPIC, messageId: 'm-mc-4' },
        data: JSON.stringify({
          senderStaffId: 'staff-1',
          conversationType: '1',
          text: { content: '继续处理一下' },
          sessionWebhook,
        }),
      });
      await vi.waitFor(() => {
        expect(
          webhookReplies.some(
            (r) =>
              r.includes('当前没有运行中的本机会话') &&
              r.includes('TRA-1847') &&
              r.includes('回评 你的说明'),
          ),
        ).toBe(true);
      });
    });

    it('deduplicates repeated connection failure logs and caps exponential backoff at 120s', async () => {
      vi.useFakeTimers();

      const logs: string[] = [];
      let attempts = 0;
      let socket: MockWebSocket | undefined;

      const bridge = new DingtalkStreamBridge({
        actionStore: new DingtalkCardActionStore(),
        onCardDecision: () => undefined,
        onInboundMessage: () => undefined,
        reconnectBaseMs: 50,
        log: (msg) => logs.push(msg),
        fetchFn: async () => {
          attempts += 1;
          if (attempts <= 10) {
            throw new Error('fetch failed');
          }
          return new Response(
            JSON.stringify({ endpoint: 'wss://ws.dingtalk.test/s', ticket: 'tk-ok' }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        },
        webSocketFactory: (url) => {
          socket = new MockWebSocket(url);
          return socket;
        },
      });
      cleanups.push(() => bridge.stop());

      bridge.start(makeStreamConfig());

      // 第 1 次建连失败
      await vi.advanceTimersByTimeAsync(0);
      expect(attempts).toBe(1);
      expect(logs).toHaveLength(1);
      expect(logs[0]).toContain('钉钉 Stream 建连异常：fetch failed');

      // 第 2~5 次连续相同错误应静默（不刷屏）
      for (const delay of [50, 100, 200, 400]) {
        await vi.advanceTimersByTimeAsync(delay);
      }
      expect(attempts).toBe(5);
      expect(logs).toHaveLength(1);

      // 第 6~9 次仍静默，第 10 次输出 1 条汇总日志
      for (const delay of [800, 1600, 1600, 1600, 1600]) {
        await vi.advanceTimersByTimeAsync(delay);
      }
      expect(attempts).toBe(10);
      expect(logs).toHaveLength(2);
      expect(logs[1]).toContain('已连续失败 10 次');
      expect(logs[1]).toContain('fetch failed');

      // 第 11 次重连成功并打开 WebSocket，记录恢复日志
      await vi.advanceTimersByTimeAsync(1600);
      expect(attempts).toBe(11);
      socket?.simulateOpen();
      expect(logs.at(-1)).toBe('钉钉 Stream 长连接已恢复（此前连续重试 10 次）');

      bridge.stop();

      // 验证默认 reconnectBaseMs=5000 下的指数退避序列：5s → 10s → 20s → 40s → 80s → 120s 封顶
      const backoffLogs: string[] = [];
      let backoffAttempts = 0;
      const backoffBridge = new DingtalkStreamBridge({
        actionStore: new DingtalkCardActionStore(),
        onCardDecision: () => undefined,
        onInboundMessage: () => undefined,
        log: (msg) => backoffLogs.push(msg),
        fetchFn: async () => {
          backoffAttempts += 1;
          throw new Error('network down');
        },
        webSocketFactory: (url) => new MockWebSocket(url),
      });
      cleanups.push(() => backoffBridge.stop());

      backoffBridge.start(makeStreamConfig());
      await vi.advanceTimersByTimeAsync(0);
      expect(backoffAttempts).toBe(1);
      expect(backoffLogs[0]).toContain('5s 后重试');

      const expectedDelays = [5_000, 10_000, 20_000, 40_000, 80_000, 120_000, 120_000];
      for (let idx = 0; idx < expectedDelays.length; idx += 1) {
        const delay = expectedDelays[idx]!;
        await vi.advanceTimersByTimeAsync(delay - 1);
        expect(backoffAttempts).toBe(idx + 1);
        await vi.advanceTimersByTimeAsync(1);
        expect(backoffAttempts).toBe(idx + 2);
      }
      // 第 10 次（idx=7，再补 120s）汇总日志应显示当前退避 120s
      await vi.advanceTimersByTimeAsync(120_000);
      expect(backoffAttempts).toBe(9);
      await vi.advanceTimersByTimeAsync(120_000);
      expect(backoffAttempts).toBe(10);
      expect(backoffLogs).toHaveLength(2);
      expect(backoffLogs[1]).toContain('已连续失败 10 次，当前退避 120s');
    });
  });
});
