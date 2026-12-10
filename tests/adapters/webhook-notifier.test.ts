import { createHmac } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  FileRemoteNotifyConfigStore,
  resolveEnvPlaceholder,
} from '../../src/adapters/notifier/notify-config-store.js';
import { WebhookOutboundNotifier } from '../../src/adapters/notifier/webhook-notifier.js';
import { NotifyCoordinator } from '../../src/app/daemon/notify-coordinator.js';
import {
  DEFAULT_REMOTE_NOTIFY_CONFIG,
  buildOutboundNotifyPayload,
  maskRemoteNotifyConfigSecrets,
  type OutboundNotifyChannelConfig,
  type OutboundNotifyMessage,
  type RemoteNotifyConfig,
} from '../../src/domain/remote-notify.js';
import type { ClientFocusState, InteractionRequest, IpcServerMessage } from '../../src/ports/live.js';

function makeMessage(overrides: Partial<OutboundNotifyMessage> = {}): OutboundNotifyMessage {
  return buildOutboundNotifyPayload({
    id: overrides.id ?? 'msg-1',
    eventKind: overrides.eventKind ?? 'approval_pending',
    severity: overrides.severity ?? 'warning',
    projectName: overrides.projectName ?? 'Vigil',
    agentType: overrides.agentType ?? 'claude-code',
    title: overrides.title ?? '等待确认 · Vigil',
    subtitle: overrides.subtitle ?? 'Vigil · claude-code',
    summary:
      overrides.summary ??
      '执行命令 curl -H "Authorization: Bearer sk-secret123456789" https://user:pass@example.com/api',
    riskLevel: overrides.riskLevel ?? 'medium',
    workspaceId: overrides.workspaceId ?? 'ws-1',
    cwd: overrides.cwd ?? '/tmp/repo',
    sessionId: overrides.sessionId ?? 'sess-1',
    requestId: overrides.requestId ?? 'req-1',
    createdAt: overrides.createdAt ?? 1_700_000_000_000,
  });
}

function makeInteractionRequest(overrides: Partial<InteractionRequest> = {}): InteractionRequest {
  return {
    requestId: overrides.requestId ?? 'req-100',
    kind: overrides.kind ?? 'permission',
    agentType: overrides.agentType ?? 'claude-code',
    sessionId: overrides.sessionId ?? 'sess-100',
    cwd: overrides.cwd ?? '/tmp/project',
    projectName: overrides.projectName ?? 'ProjectAlpha',
    toolName: overrides.toolName ?? 'bash',
    command: overrides.command ?? 'npm test',
    createdAt: overrides.createdAt ?? 1_700_000_000_000,
    expiresAt: overrides.expiresAt ?? 1_700_000_600_000,
    ...overrides,
  };
}

describe('webhook-notifier & notify-coordinator', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    vi.useRealTimers();
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir !== undefined) {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  function makeTempDir(): string {
    const dir = mkdtempSync(join(tmpdir(), 'vigil-notify-test-'));
    tempDirs.push(dir);
    return dir;
  }

  it('signs Feishu interactive cards with HMAC-SHA256 timestamp+secret and redacts payload secrets', async () => {
    const calls: { url: string; init: RequestInit }[] = [];
    const mockFetch: typeof fetch = async (input, init) => {
      calls.push({ url: String(input), init: init ?? {} });
      return new Response(JSON.stringify({ code: 0, msg: 'success' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    };

    const nowMs = 1_700_000_123_456;
    const notifier = new WebhookOutboundNotifier({
      fetchFn: mockFetch,
      now: () => nowMs,
    });
    const channel: OutboundNotifyChannelConfig = {
      id: 'feishu-1',
      kind: 'feishu',
      name: '飞书群',
      enabled: true,
      webhookUrl: 'https://open.feishu.cn/open-apis/bot/v2/hook/abc',
      secret: 'feishu-signing-secret',
    };
    const msg = makeMessage({ severity: 'critical' });
    const result = await notifier.send(channel, msg);

    expect(result.ok).toBe(true);
    expect(result.statusCode).toBe(200);
    expect(calls).toHaveLength(1);

    const parsed = JSON.parse(String(calls[0]!.init.body)) as {
      msg_type: string;
      timestamp: string;
      sign: string;
      card: {
        config: { wide_screen_mode: boolean };
        header: { template: string; title: { content: string } };
        elements: { tag: string; content?: string }[];
      };
    };

    const expectedTimestamp = String(Math.floor(nowMs / 1000));
    const expectedSign = createHmac('sha256', `${expectedTimestamp}\nfeishu-signing-secret`)
      .update('')
      .digest('base64');

    expect(parsed.msg_type).toBe('interactive');
    expect(parsed.timestamp).toBe(expectedTimestamp);
    expect(parsed.sign).toBe(expectedSign);
    expect(parsed.card.config.wide_screen_mode).toBe(true);
    expect(parsed.card.header.template).toBe('red');
    expect(parsed.card.header.title.content).toContain('Vigil');
    expect(parsed.card.elements[0]?.tag).toBe('markdown');
    const cardBody = parsed.card.elements[0]!.content ?? '';
    expect(cardBody).toContain('Vigil');
    expect(cardBody).not.toContain('sk-secret123456789');
    expect(cardBody).not.toContain('user:pass@');

    // 验证飞书官方错误码中文翻译（19021 / 19024 / 19001）
    const errNotifier = new WebhookOutboundNotifier({
      fetchFn: async () =>
        new Response(JSON.stringify({ code: 19024, msg: 'Key Words Not Found' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
    });
    const kwFail = await errNotifier.send(channel, makeMessage({ title: '高危告警' }));
    expect(kwFail.ok).toBe(false);
    expect(kwFail.error).toContain('19024');
    expect(kwFail.error).toContain('Vigil');
  });

  it('formats WeCom markdown payload and detects non-zero errcode failure', async () => {
    let errcode = 0;
    const bodies: unknown[] = [];
    const mockFetch: typeof fetch = async (_input, init) => {
      bodies.push(JSON.parse(String(init?.body)));
      return new Response(
        JSON.stringify(
          errcode === 0
            ? { errcode: 0, errmsg: 'ok' }
            : { errcode: 93000, errmsg: 'invalid webhook' },
        ),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    };

    const notifier = new WebhookOutboundNotifier({ fetchFn: mockFetch });
    const channel: OutboundNotifyChannelConfig = {
      id: 'wecom-1',
      kind: 'wecom',
      name: '企微群',
      enabled: true,
      webhookUrl: 'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=test',
    };

    const okRes = await notifier.send(channel, makeMessage({ severity: 'info' }));
    expect(okRes.ok).toBe(true);
    const firstBody = bodies[0] as { msgtype: string; markdown: { content: string } };
    expect(firstBody.msgtype).toBe('markdown');
    expect(firstBody.markdown.content).toContain('<font color="info">');
    expect(firstBody.markdown.content).toContain('> **项目**：');
    expect(firstBody.markdown.content).toContain('Vigil');
    expect(Buffer.byteLength(firstBody.markdown.content, 'utf8')).toBeLessThanOrEqual(4096);

    errcode = 93000;
    const failRes = await notifier.send(channel, makeMessage({ severity: 'critical' }));
    expect(failRes.ok).toBe(false);
    expect(failRes.error).toContain('93000');
    expect(failRes.error).toContain('invalid webhook');
    const secondBody = bodies[1] as { markdown: { content: string } };
    expect(secondBody.markdown.content).toContain('<font color="warning">');
  });

  it('signs DingTalk webhook URL with millisecond timestamp + URL-encoded HMAC-SHA256 and translates errcode 310000', async () => {
    const calls: { url: string; body: unknown }[] = [];
    let responseBody: Record<string, unknown> = { errcode: 0, errmsg: 'ok' };
    const mockFetch: typeof fetch = async (input, init) => {
      calls.push({ url: String(input), body: JSON.parse(String(init?.body)) });
      return new Response(JSON.stringify(responseBody), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    };

    const nowMs = 1_700_000_123_456;
    const secret = 'SECdingtalksecret123';
    const notifier = new WebhookOutboundNotifier({ fetchFn: mockFetch, now: () => nowMs });
    const channel: OutboundNotifyChannelConfig = {
      id: 'dt-1',
      kind: 'dingtalk',
      name: '钉钉值守群',
      enabled: true,
      webhookUrl: 'https://oapi.dingtalk.com/robot/send?access_token=tok123',
      secret,
    };

    const okRes = await notifier.send(channel, makeMessage({ title: '高危告警' }));
    expect(okRes.ok).toBe(true);
    expect(calls).toHaveLength(1);

    const parsedUrl = new URL(calls[0]!.url);
    expect(parsedUrl.searchParams.get('access_token')).toBe('tok123');
    expect(parsedUrl.searchParams.get('timestamp')).toBe(String(nowMs));
    const expectedSign = createHmac('sha256', secret)
      .update(`${nowMs}\n${secret}`, 'utf8')
      .digest('base64');
    expect(parsedUrl.searchParams.get('sign')).toBe(expectedSign);

    const body = calls[0]!.body as {
      msgtype: string;
      markdown: { title: string; text: string };
    };
    expect(body.msgtype).toBe('markdown');
    expect(body.markdown.title).toContain('[Vigil]');
    expect(body.markdown.text).toContain('### ');
    expect(body.markdown.text).toContain('\n\n');
    expect(body.markdown.text).not.toContain('sk-secret123456789');

    responseBody = { errcode: 310000, errmsg: 'sign not match' };
    const signFail = await notifier.send(channel, makeMessage());
    expect(signFail.ok).toBe(false);
    expect(signFail.error).toContain('310000');
    expect(signFail.error).toContain('加签');

    responseBody = { errcode: 310000, errmsg: 'keywords not in content' };
    const kwFail = await notifier.send(channel, makeMessage());
    expect(kwFail.ok).toBe(false);
    expect(kwFail.error).toContain('关键词');
  });

  it('expands ${ENV_VAR} placeholders in webhookUrl and secret and fails open on AbortError timeout', async () => {
    const calls: { url: string; body: unknown }[] = [];
    const mockFetch: typeof fetch = async (input, init) => {
      calls.push({ url: String(input), body: JSON.parse(String(init?.body)) });
      return new Response(JSON.stringify({ code: 0, msg: 'success' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    };

    const env: NodeJS.ProcessEnv = {
      FEISHU_WEBHOOK_URL: 'https://open.feishu.cn/open-apis/bot/v2/hook/from-env',
      FEISHU_SECRET: 'env-feishu-secret-1234',
    };
    expect(resolveEnvPlaceholder('${FEISHU_WEBHOOK_URL}', env)).toBe(
      'https://open.feishu.cn/open-apis/bot/v2/hook/from-env',
    );
    expect(resolveEnvPlaceholder('${MISSING_VAR}', env)).toBeUndefined();

    const nowMs = 1_700_000_123_456;
    const notifier = new WebhookOutboundNotifier({
      fetchFn: mockFetch,
      env,
      now: () => nowMs,
    });
    const channel: OutboundNotifyChannelConfig = {
      id: 'feishu-env',
      kind: 'feishu',
      name: 'Feishu Env',
      enabled: true,
      webhookUrl: '${FEISHU_WEBHOOK_URL}',
      secret: '${FEISHU_SECRET}',
    };

    const res = await notifier.send(channel, makeMessage());
    expect(res.ok).toBe(true);
    expect(calls[0]!.url).toBe('https://open.feishu.cn/open-apis/bot/v2/hook/from-env');
    const expectedTimestamp = String(Math.floor(nowMs / 1000));
    const expectedSign = createHmac('sha256', `${expectedTimestamp}\nenv-feishu-secret-1234`)
      .update('')
      .digest('base64');
    expect(calls[0]!.body).toMatchObject({
      msg_type: 'interactive',
      timestamp: expectedTimestamp,
      sign: expectedSign,
    });

    const missingRes = await notifier.send(
      { ...channel, webhookUrl: '${MISSING_VAR}' },
      makeMessage(),
    );
    expect(missingRes.ok).toBe(false);
    expect(missingRes.error).toContain('webhookUrl');

    // Timeout / AbortError fail-open test
    const hangingFetch: typeof fetch = (_input, init) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          const err = new Error('The operation was aborted');
          err.name = 'AbortError';
          reject(err);
        });
      });

    const timeoutNotifier = new WebhookOutboundNotifier({
      fetchFn: hangingFetch,
      env,
      timeoutMs: 20,
    });
    const timeoutRes = await timeoutNotifier.send(channel, makeMessage());
    expect(timeoutRes.ok).toBe(false);
    expect(timeoutRes.error).toContain('AbortError');
  });

  it('persists notify-config.json with 0o600 permissions and preserves secrets when masked placeholders are saved', () => {
    const dir = makeTempDir();
    const configPath = join(dir, 'notify-config.json');
    const store = new FileRemoteNotifyConfigStore({ configPath });

    expect(store.load()).toEqual(DEFAULT_REMOTE_NOTIFY_CONFIG);

    const initial: RemoteNotifyConfig = {
      ...DEFAULT_REMOTE_NOTIFY_CONFIG,
      enabled: true,
      channels: [
        {
          id: 'feishu-1',
          kind: 'feishu',
          name: '飞书',
          enabled: true,
          webhookUrl: 'https://open.feishu.cn/open-apis/bot/v2/hook/abc',
          secret: 'super-secret-value-9876',
        },
        {
          id: 'dt-1',
          kind: 'dingtalk',
          name: '钉钉',
          enabled: true,
          webhookUrl: 'https://oapi.dingtalk.com/robot/send?access_token=abc',
          secret: 'SECdingtalk-secret-xyzw',
        },
      ],
    };

    const saved = store.save(initial);
    expect(saved.channels[0]!.secret).toBe('super-secret-value-9876');
    expect(saved.channels[1]!.secret).toBe('SECdingtalk-secret-xyzw');
    expect(statSync(configPath).mode & 0o777).toBe(0o600);

    // Simulate frontend loading masked config and saving back another field change
    const masked = maskRemoteNotifyConfigSecrets(saved);
    expect(masked.channels[0]!.secret).toBe('***9876');
    expect(masked.channels[1]!.secret).toBe('***xyzw');

    const updated = store.save({
      ...masked,
      cooldownSec: 240,
    });
    expect(updated.cooldownSec).toBe(240);
    expect(updated.channels[0]!.secret).toBe('super-secret-value-9876');
    expect(updated.channels[1]!.secret).toBe('SECdingtalk-secret-xyzw');

    const rawOnDisk = JSON.parse(readFileSync(configPath, 'utf8')) as RemoteNotifyConfig;
    expect(rawOnDisk.channels[0]!.secret).toBe('super-secret-value-9876');
  });

  it('coordinates approval grace window, away dispatch, long wave settled, short wave filtering, and cooldown deduplication', async () => {
    vi.useFakeTimers();
    let nowMs = 1_700_000_000_000;
    vi.setSystemTime(nowMs);

    const dir = makeTempDir();
    const store = new FileRemoteNotifyConfigStore({
      configPath: join(dir, 'notify-config.json'),
    });
    store.save({
      ...DEFAULT_REMOTE_NOTIFY_CONFIG,
      enabled: true,
      macosLocalNotificationsEnabled: true,
      approvalGraceAwaySec: 5,
      approvalGraceActiveSec: 30,
      minWaveDurationSec: 120,
      cooldownSec: 180,
      channels: [
        {
          id: 'feishu-1',
          kind: 'feishu',
          name: '飞书值守群',
          enabled: true,
          webhookUrl: 'https://open.feishu.cn/open-apis/bot/v2/hook/abc',
        },
      ],
    });

    const sentRemote: OutboundNotifyMessage[] = [];
    const sentLocal: Extract<IpcServerMessage, { type: 'local_notification' }>[] = [];
    const remoteNotified: Extract<IpcServerMessage, { type: 'interaction_remote_notified' }>[] = [];
    let focusState: ClientFocusState | undefined = {
      isScreenLocked: false,
      idleSeconds: 2,
      presenceState: 'active',
      updatedAt: nowMs,
    };

    const coordinator = new NotifyCoordinator({
      configStore: store,
      notifier: {
        send: async (channel, message) => {
          sentRemote.push(message);
          return {
            channelId: channel.id,
            channelName: channel.name,
            kind: channel.kind,
            ok: true,
            statusCode: 200,
            latencyMs: 5,
          };
        },
      },
      getFocusState: () => focusState,
      emitLocalNotification: (msg) => sentLocal.push(msg),
      emitRemoteNotified: (msg) => remoteNotified.push(msg),
      now: () => nowMs,
    });

    // 1) Active user quick-approves within 30s -> zero notifications
    const activeReq = makeInteractionRequest({ requestId: 'req-fast', createdAt: nowMs });
    coordinator.onInteractionPending(activeReq);
    nowMs += 2_000;
    vi.advanceTimersByTime(2_000);
    coordinator.onInteractionSettled('req-fast');
    nowMs += 40_000;
    vi.advanceTimersByTime(40_000);
    expect(sentRemote).toHaveLength(0);
    expect(sentLocal).toHaveLength(0);

    // 2) User is away -> fires after 5s grace window
    focusState = {
      isScreenLocked: true,
      presenceState: 'away',
      updatedAt: nowMs,
    };
    const awayReq = makeInteractionRequest({ requestId: 'req-away', createdAt: nowMs });
    coordinator.onInteractionPending(awayReq);
    nowMs += 4_000;
    vi.advanceTimersByTime(4_000);
    expect(sentRemote).toHaveLength(0);

    nowMs += 1_000;
    await vi.advanceTimersByTimeAsync(1_000);
    expect(sentRemote).toHaveLength(1);
    expect(sentRemote[0]!.requestId).toBe('req-away');
    expect(sentLocal).toHaveLength(1);
    expect(remoteNotified).toHaveLength(1);
    expect(remoteNotified[0]).toMatchObject({
      type: 'interaction_remote_notified',
      requestId: 'req-away',
      channels: ['飞书值守群'],
      supportsRemoteDecision: false,
    });

    // 3) Short wave (<120s) is ignored; long wave (>=120s) fires
    coordinator.onWaveSettled({
      sessionKey: 's1',
      waveId: 'wave-short',
      projectName: 'Vigil',
      agentType: 'codex',
      durationSec: 45,
      title: '快速修了一个拼写',
      summary: '修改 README.md',
    });
    expect(sentRemote).toHaveLength(1);

    coordinator.onWaveSettled({
      sessionKey: 's1',
      waveId: 'wave-long',
      projectName: 'Vigil',
      agentType: 'codex',
      durationSec: 185,
      title: '完成远端通知联调',
      summary: '新增 Webhook 适配器并补全单测',
    });
    expect(sentRemote).toHaveLength(2);
    expect(sentRemote[1]!.eventKind).toBe('long_wave_settled');

    // 4) Same alert fingerprint deduplicated within cooldown (180s), allowed after cooldown
    coordinator.onStalledOrRedAlert({
      sessionKey: 's1',
      fingerprint: 'stalled:s1:bash',
      projectName: 'Vigil',
      agentType: 'codex',
      title: '任务疑似卡住',
      summary: 'npm test 已超过 120s 无输出',
    });
    expect(sentRemote).toHaveLength(3);

    nowMs += 60_000;
    coordinator.onStalledOrRedAlert({
      sessionKey: 's1',
      fingerprint: 'stalled:s1:bash',
      projectName: 'Vigil',
      agentType: 'codex',
      title: '任务疑似卡住',
      summary: 'npm test 已超过 180s 无输出',
    });
    expect(sentRemote).toHaveLength(3);

    nowMs += 130_000;
    coordinator.onStalledOrRedAlert({
      sessionKey: 's1',
      fingerprint: 'stalled:s1:bash',
      projectName: 'Vigil',
      agentType: 'codex',
      title: '任务疑似卡住',
      summary: 'npm test 仍无输出',
    });
    expect(sentRemote).toHaveLength(4);

    // 5) Test notification routes to macos_local and enabled remote channel
    const localTest = await coordinator.sendTestNotification('macos_local');
    expect(localTest.ok).toBe(true);
    expect(sentLocal.length).toBeGreaterThanOrEqual(4);

    const remoteTest = await coordinator.sendTestNotification();
    expect(remoteTest.ok).toBe(true);
    expect(remoteTest.results).toHaveLength(1);
    expect(sentRemote).toHaveLength(5);

    coordinator.dispose();
  });
});
