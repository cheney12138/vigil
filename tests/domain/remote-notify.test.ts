import { describe, expect, it } from 'vitest';

import { evaluateForegroundDeferral } from '../../src/app/daemon/foreground-deferral.js';
import {
  DEFAULT_REMOTE_NOTIFY_CONFIG,
  buildOutboundNotifyPayload,
  evaluateOutboundNotifyPolicy,
  isMaskedSecretPlaceholder,
  isUserAway,
  isWithinQuietHours,
  maskNotifySecretValue,
  maskRemoteNotifyConfigSecrets,
  redactOutboundSummary,
  resolveUserPresence,
  sanitizeRemoteNotifyConfig,
  type RemoteNotifyConfig,
} from '../../src/domain/remote-notify.js';
import type { ClientFocusState, InteractionRequest } from '../../src/ports/live.js';

const NOW = 1_735_000_000_000;

function makeConfig(overrides: Partial<RemoteNotifyConfig> = {}): RemoteNotifyConfig {
  return {
    ...DEFAULT_REMOTE_NOTIFY_CONFIG,
    enabled: true,
    macosLocalNotificationsEnabled: true,
    ...overrides,
  };
}

function makeInteractionRequest(
  overrides: Partial<InteractionRequest> = {},
): InteractionRequest {
  return {
    requestId: 'req-notify-1',
    kind: 'permission',
    agentType: 'antigravity',
    sessionId: 'sess-agy-1',
    cwd: '/Users/dev/project',
    projectName: 'project',
    toolName: 'bash',
    command: 'npm test',
    createdAt: NOW,
    expiresAt: NOW + 60_000,
    ...overrides,
  };
}

describe('Phase 7A: remote-notify domain & presence engine', () => {
  describe('resolveUserPresence & isUserAway', () => {
    it('returns active when focus is undefined (conservative fallback)', () => {
      expect(resolveUserPresence(undefined, NOW)).toBe('active');
      expect(isUserAway(undefined, NOW)).toBe(false);
    });

    it('returns away when screen is locked, displays asleep, or screensaver is running', () => {
      expect(resolveUserPresence({ isScreenLocked: true, idleSeconds: 0 }, NOW)).toBe('away');
      expect(isUserAway({ isScreenLocked: true }, NOW)).toBe(true);

      expect(resolveUserPresence({ isDisplaysAsleep: true }, NOW)).toBe('away');
      expect(isUserAway({ isDisplaysAsleep: true }, NOW)).toBe(true);

      expect(resolveUserPresence({ isScreensaverRunning: true }, NOW)).toBe('away');
      expect(isUserAway({ isScreensaverRunning: true }, NOW)).toBe(true);
    });

    it('returns away when idleSeconds reaches threshold and idle when reaching one-third threshold', () => {
      expect(resolveUserPresence({ idleSeconds: 300 }, NOW, 300)).toBe('away');
      expect(isUserAway({ idleSeconds: 300 }, NOW, 300)).toBe(true);

      expect(resolveUserPresence({ idleSeconds: 100 }, NOW, 300)).toBe('idle');
      expect(isUserAway({ idleSeconds: 100 }, NOW, 300)).toBe(false);

      expect(resolveUserPresence({ idleSeconds: 10 }, NOW, 300)).toBe('active');
      expect(isUserAway({ idleSeconds: 10 }, NOW, 300)).toBe(false);
    });

    it('honors explicit presenceState away/idle and defaults to active otherwise', () => {
      expect(resolveUserPresence({ presenceState: 'away', idleSeconds: 2 }, NOW)).toBe('away');
      expect(isUserAway({ presenceState: 'away' }, NOW)).toBe(true);

      expect(resolveUserPresence({ presenceState: 'idle' }, NOW)).toBe('idle');
      expect(resolveUserPresence({ presenceState: 'active', idleSeconds: 5 }, NOW)).toBe('active');
    });
  });

  describe('redactOutboundSummary & buildOutboundNotifyPayload', () => {
    it('redacts Bearer/Basic tokens, OpenAI/Anthropic sk-*, GitHub ghp_*, Slack xoxb-*, and AWS AKIA keys', () => {
      const raw = [
        'Authorization: Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9',
        'basic dXNlcjpwYXNz',
        'sk-ant-api03-abcdef1234567890',
        'sk-proj1234567890abcd',
        'ghp_1234567890abcdefghij',
        'xoxb-1234567890-abcdef1234',
        'AKIAIOSFODNN7EXAMPLE',
      ].join(' ');

      const out = redactOutboundSummary(raw, 400);
      expect(out).not.toContain('eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9');
      expect(out).not.toContain('dXNlcjpwYXNz');
      expect(out).not.toContain('abcdef1234567890');
      expect(out).not.toContain('proj1234567890abcd');
      expect(out).not.toContain('1234567890abcdefghij');
      expect(out).not.toContain('xoxb-1234567890');
      expect(out).not.toContain('AKIAIOSFODNN7EXAMPLE');
      expect(out).toContain('Bearer [REDACTED]');
      expect(out).toContain('basic [REDACTED]');
      expect(out).toContain('[REDACTED]');
    });

    it('redacts URL user:pass@, CLI --password/--token/--api-key flags, env vars, and Telegram bot tokens', () => {
      const raw =
        'curl https://alice:supersecret@example.com/hook ' +
        '--password=hunter2 --token mySecretTok99 ' +
        'OPENAI_API_KEY=sk-test987654321 MY_SECRET="top-secret" ' +
        'https://api.telegram.org/bot123456789:AAHxyz_1234567890/sendMessage';

      const out = redactOutboundSummary(raw, 500);
      expect(out).toContain('https://[REDACTED]@example.com/hook');
      expect(out).toContain('--password=[REDACTED]');
      expect(out).toContain('--token [REDACTED]');
      expect(out).toContain('OPENAI_API_KEY=[REDACTED]');
      expect(out).toContain('MY_SECRET=[REDACTED]');
      expect(out).toContain('https://api.telegram.org/bot[REDACTED]/sendMessage');
      expect(out).not.toContain('supersecret');
      expect(out).not.toContain('hunter2');
      expect(out).not.toContain('mySecretTok99');
      expect(out).not.toContain('top-secret');
      expect(out).not.toContain('AAHxyz_1234567890');
    });

    it('collapses multiline source snippets to a single line and truncates at 120 chars with ellipsis', () => {
      const multiline = [
        'diff --git a/src/auth.ts b/src/auth.ts',
        '   const token = "plain";',
        '   if (verified) {',
        '     return proceedWithLongExplanationAndManyMoreWordsToExceedOneHundredTwentyCharactersInTotalLength();',
        '   }',
      ].join('\n');

      const out = redactOutboundSummary(multiline);
      expect(out).not.toContain('\n');
      expect(out).not.toContain('\r');
      expect(out.length).toBeLessThanOrEqual(120);
      expect(out.endsWith('…')).toBe(true);
    });

    it('buildOutboundNotifyPayload enforces redaction and length caps on title, subtitle, and summary', () => {
      const msg = buildOutboundNotifyPayload({
        id: 'msg-1',
        eventKind: 'approval_pending',
        severity: 'warning',
        projectName: 'agentBuild',
        title: `Run with Bearer supersecret12345 ${'a'.repeat(100)}`,
        subtitle: `https://user:pass123@git.example.com/repo.git ${'b'.repeat(90)}`,
        summary: `API_KEY=mysecretvalue\nLine two ${'c'.repeat(130)}`,
        createdAt: NOW,
      });

      expect(msg.title.length).toBeLessThanOrEqual(80);
      expect(msg.title).toContain('Bearer [REDACTED]');
      expect(msg.title).not.toContain('supersecret12345');

      expect(msg.subtitle).toBeDefined();
      expect(msg.subtitle!.length).toBeLessThanOrEqual(80);
      expect(msg.subtitle).toContain('https://[REDACTED]@git.example.com/repo.git');
      expect(msg.subtitle).not.toContain('pass123');

      expect(msg.summary.length).toBeLessThanOrEqual(120);
      expect(msg.summary).toContain('API_KEY=[REDACTED]');
      expect(msg.summary).not.toContain('mysecretvalue');
      expect(msg.summary).not.toContain('\n');
    });
  });

  describe('isWithinQuietHours', () => {
    it('returns false when disabled or when startHour equals endHour', () => {
      expect(
        isWithinQuietHours(NOW, { enabled: false, startHour: 23, endHour: 8 }, 2),
      ).toBe(false);
      expect(
        isWithinQuietHours(NOW, { enabled: true, startHour: 8, endHour: 8 }, 8),
      ).toBe(false);
    });

    it('handles daytime windows [startHour, endHour)', () => {
      const qh = { enabled: true, startHour: 9, endHour: 18 };
      expect(isWithinQuietHours(NOW, qh, 8)).toBe(false);
      expect(isWithinQuietHours(NOW, qh, 9)).toBe(true);
      expect(isWithinQuietHours(NOW, qh, 17)).toBe(true);
      expect(isWithinQuietHours(NOW, qh, 18)).toBe(false);
    });

    it('handles overnight windows such as 23:00-08:00', () => {
      const qh = { enabled: true, startHour: 23, endHour: 8 };
      expect(isWithinQuietHours(NOW, qh, 22)).toBe(false);
      expect(isWithinQuietHours(NOW, qh, 23)).toBe(true);
      expect(isWithinQuietHours(NOW, qh, 0)).toBe(true);
      expect(isWithinQuietHours(NOW, qh, 7)).toBe(true);
      expect(isWithinQuietHours(NOW, qh, 8)).toBe(false);
    });
  });

  describe('evaluateOutboundNotifyPolicy', () => {
    it('blocks when both remote notify and macos local notifications are disabled', () => {
      const decision = evaluateOutboundNotifyPolicy({
        config: makeConfig({
          enabled: false,
          macosLocalNotificationsEnabled: false,
        }),
        eventKind: 'stalled_or_red_alert',
        presence: 'away',
        nowMs: NOW,
        fingerprint: 'fp-1',
        lastSentAtByFingerprint: new Map(),
      });
      expect(decision).toEqual({
        shouldSend: false,
        reason: 'notifications_disabled',
        sendMacosLocal: false,
        sendDingtalkStream: false,
      });
    });

    it('blocks disabled events and quiet hours', () => {
      const eventDisabled = evaluateOutboundNotifyPolicy({
        config: makeConfig({
          events: {
            approval_pending: false,
            stalled_or_red_alert: true,
            long_wave_settled: true,
          },
        }),
        eventKind: 'approval_pending',
        presence: 'away',
        nowMs: NOW,
        fingerprint: 'fp-event',
        lastSentAtByFingerprint: new Map(),
        pendingElapsedSec: 10,
      });
      expect(eventDisabled.shouldSend).toBe(false);
      expect(eventDisabled.reason).toBe('event_disabled');

      const quietBlocked = evaluateOutboundNotifyPolicy({
        config: makeConfig({
          quietHours: { enabled: true, startHour: 23, endHour: 8 },
        }),
        eventKind: 'stalled_or_red_alert',
        presence: 'away',
        nowMs: NOW,
        fingerprint: 'fp-quiet',
        lastSentAtByFingerprint: new Map(),
        localHourOverride: 2,
      });
      expect(quietBlocked.shouldSend).toBe(false);
      expect(quietBlocked.reason).toBe('quiet_hours');
    });

    it('enforces 180s cooldown deduplication per fingerprint', () => {
      const lastMap = new Map<string, number>([['fp-alert', NOW - 100_000]]);
      const blocked = evaluateOutboundNotifyPolicy({
        config: makeConfig({ cooldownSec: 180 }),
        eventKind: 'stalled_or_red_alert',
        presence: 'away',
        nowMs: NOW,
        fingerprint: 'fp-alert',
        lastSentAtByFingerprint: lastMap,
      });
      expect(blocked.shouldSend).toBe(false);
      expect(blocked.reason).toBe('cooldown');

      const allowed = evaluateOutboundNotifyPolicy({
        config: makeConfig({ cooldownSec: 180, macosLocalNotificationsEnabled: true }),
        eventKind: 'stalled_or_red_alert',
        presence: 'away',
        nowMs: NOW + 90_000, // 190s elapsed since last
        fingerprint: 'fp-alert',
        lastSentAtByFingerprint: lastMap,
      });
      expect(allowed).toEqual({
        shouldSend: true,
        reason: 'allowed',
        sendMacosLocal: true,
        sendDingtalkStream: false,
      });

      // 在桌活跃态（active）红灯告警与长波次结算必须抑制远程与本地通知，避免与灵动岛微展重复打扰
      const activeAlertSuppressed = evaluateOutboundNotifyPolicy({
        config: makeConfig({
          enabled: true,
          macosLocalNotificationsEnabled: true,
        }),
        eventKind: 'stalled_or_red_alert',
        presence: 'active',
        nowMs: NOW + 90_000,
        fingerprint: 'fp-alert-active',
        lastSentAtByFingerprint: new Map(),
      });
      expect(activeAlertSuppressed).toEqual({
        shouldSend: false,
        reason: 'active_user_suppressed',
        sendMacosLocal: false,
        sendDingtalkStream: false,
      });

      const activeWaveSuppressed = evaluateOutboundNotifyPolicy({
        config: makeConfig({
          enabled: true,
          minWaveDurationSec: 120,
        }),
        eventKind: 'long_wave_settled',
        presence: 'active',
        nowMs: NOW + 90_000,
        fingerprint: 'fp-wave-active',
        lastSentAtByFingerprint: new Map(),
        waveDurationSec: 300,
      });
      expect(activeWaveSuppressed).toEqual({
        shouldSend: false,
        reason: 'active_user_suppressed',
        sendMacosLocal: false,
        sendDingtalkStream: false,
      });
    });

    it('filters short waves and allows long waves >= minWaveDurationSec', () => {
      const shortWave = evaluateOutboundNotifyPolicy({
        config: makeConfig({ minWaveDurationSec: 120 }),
        eventKind: 'long_wave_settled',
        presence: 'away',
        nowMs: NOW,
        fingerprint: 'fp-wave-short',
        lastSentAtByFingerprint: new Map(),
        waveDurationSec: 119,
      });
      expect(shortWave.shouldSend).toBe(false);
      expect(shortWave.reason).toBe('short_wave_filtered');

      const longWave = evaluateOutboundNotifyPolicy({
        config: makeConfig({ minWaveDurationSec: 120 }),
        eventKind: 'long_wave_settled',
        presence: 'away',
        nowMs: NOW,
        fingerprint: 'fp-wave-long',
        lastSentAtByFingerprint: new Map(),
        waveDurationSec: 120,
      });
      expect(longWave.shouldSend).toBe(true);
      expect(longWave.reason).toBe('allowed');
    });

    it('enforces approval_pending grace periods for away (5s), active (30s), and activeSec=0 away-only', () => {
      const awayTooEarly = evaluateOutboundNotifyPolicy({
        config: makeConfig({ approvalGraceAwaySec: 5, approvalGraceActiveSec: 30 }),
        eventKind: 'approval_pending',
        presence: 'away',
        nowMs: NOW,
        fingerprint: 'fp-appr',
        lastSentAtByFingerprint: new Map(),
        pendingElapsedSec: 4,
      });
      expect(awayTooEarly.shouldSend).toBe(false);

      const awayReady = evaluateOutboundNotifyPolicy({
        config: makeConfig({ approvalGraceAwaySec: 5, approvalGraceActiveSec: 30 }),
        eventKind: 'approval_pending',
        presence: 'away',
        nowMs: NOW,
        fingerprint: 'fp-appr',
        lastSentAtByFingerprint: new Map(),
        pendingElapsedSec: 5,
      });
      expect(awayReady.shouldSend).toBe(true);
      expect(awayReady.reason).toBe('allowed');

      const activeTooEarly = evaluateOutboundNotifyPolicy({
        config: makeConfig({ approvalGraceAwaySec: 5, approvalGraceActiveSec: 30 }),
        eventKind: 'approval_pending',
        presence: 'active',
        nowMs: NOW,
        fingerprint: 'fp-appr',
        lastSentAtByFingerprint: new Map(),
        pendingElapsedSec: 20,
      });
      expect(activeTooEarly.shouldSend).toBe(false);

      const activeReady = evaluateOutboundNotifyPolicy({
        config: makeConfig({
          approvalGraceAwaySec: 5,
          approvalGraceActiveSec: 30,
          dingtalkStream: {
            enabled: true,
            clientId: 'app-1',
            clientSecret: 'sec-1',
            cardTemplateId: 'tmpl-1',
            targetUserIds: ['u1'],
            targetOpenConversationIds: [],
            allowHighRiskRemoteAllow: false,
            tokenTtlSec: 120,
          },
        }),
        eventKind: 'approval_pending',
        presence: 'active',
        nowMs: NOW,
        fingerprint: 'fp-appr',
        lastSentAtByFingerprint: new Map(),
        pendingElapsedSec: 30,
      });
      expect(activeReady.shouldSend).toBe(true);
      expect(activeReady.sendMacosLocal).toBe(false);
      expect(activeReady.sendDingtalkStream).toBe(true);

      const activeSuppressed = evaluateOutboundNotifyPolicy({
        config: makeConfig({ approvalGraceAwaySec: 5, approvalGraceActiveSec: 0 }),
        eventKind: 'approval_pending',
        presence: 'active',
        nowMs: NOW,
        fingerprint: 'fp-appr',
        lastSentAtByFingerprint: new Map(),
        pendingElapsedSec: 120,
      });
      expect(activeSuppressed.shouldSend).toBe(false);
      expect(activeSuppressed.reason).toBe('active_user_suppressed');
    });

    it('returns no_enabled_targets when macOS local is off and dingtalkStream is not configured', () => {
      const decision = evaluateOutboundNotifyPolicy({
        config: makeConfig({
          enabled: true,
          macosLocalNotificationsEnabled: false,
          dingtalkStream: {
            enabled: false,
            targetUserIds: [],
            targetOpenConversationIds: [],
            allowHighRiskRemoteAllow: false,
            tokenTtlSec: 120,
          },
        }),
        eventKind: 'stalled_or_red_alert',
        presence: 'away',
        nowMs: NOW,
        fingerprint: 'fp-none',
        lastSentAtByFingerprint: new Map(),
      });
      expect(decision).toEqual({
        shouldSend: false,
        reason: 'no_enabled_targets',
        sendMacosLocal: false,
        sendDingtalkStream: false,
      });
    });
  });

  describe('sanitizeRemoteNotifyConfig & secret masking', () => {
    it('sanitizes malformed inputs, clamps out-of-range hours, and safely ignores legacy channels', () => {
      expect(sanitizeRemoteNotifyConfig(null)).toEqual(DEFAULT_REMOTE_NOTIFY_CONFIG);

      const sanitized = sanitizeRemoteNotifyConfig({
        enabled: true,
        macosLocalNotificationsEnabled: 'yes',
        awayIdleThresholdSec: -10,
        approvalGraceActiveSec: 0,
        quietHours: { enabled: true, startHour: 29, endHour: -3 },
        channels: [
          { id: 'c1', kind: 'feishu', name: 'Ops', enabled: true, webhookUrl: ' https://x.test ' },
          { id: 'legacy-tg', kind: 'telegram', name: 'TG', enabled: true, botToken: '123:abc' },
        ],
      });

      expect(sanitized.enabled).toBe(true);
      expect(sanitized.macosLocalNotificationsEnabled).toBe(false);
      expect(sanitized.awayIdleThresholdSec).toBe(300);
      expect(sanitized.approvalGraceActiveSec).toBe(0);
      expect(sanitized.quietHours).toEqual({ enabled: true, startHour: 23, endHour: 0 });
      expect('channels' in sanitized).toBe(false);
    });

    it('masks plaintext secrets while preserving ${ENV_VAR} references and recognizing masked placeholders', () => {
      expect(maskNotifySecretValue('${DINGTALK_CLIENT_SECRET}')).toBe('${DINGTALK_CLIENT_SECRET}');
      expect(maskNotifySecretValue('short')).toBe('***');
      expect(maskNotifySecretValue('abcdefgh1234')).toBe('***1234');
      expect(isMaskedSecretPlaceholder('***')).toBe(true);
      expect(isMaskedSecretPlaceholder('***1234')).toBe(true);
      expect(isMaskedSecretPlaceholder('${DINGTALK_CLIENT_SECRET}')).toBe(false);

      const maskedPlain = maskRemoteNotifyConfigSecrets(
        makeConfig({
          dingtalkStream: {
            enabled: true,
            clientId: 'app-1',
            clientSecret: 'dingtalk_secret_9999',
            cardTemplateId: 'tmpl-1',
            targetUserIds: ['u1'],
            targetOpenConversationIds: [],
            allowHighRiskRemoteAllow: false,
            tokenTtlSec: 120,
          },
        }),
      );
      expect(maskedPlain.dingtalkStream?.clientSecret).toBe('***9999');

      const maskedEnv = maskRemoteNotifyConfigSecrets(
        makeConfig({
          dingtalkStream: {
            enabled: true,
            clientId: 'app-2',
            clientSecret: '${MY_DINGTALK_SECRET}',
            cardTemplateId: 'tmpl-2',
            targetUserIds: [],
            targetOpenConversationIds: ['cid-1'],
            allowHighRiskRemoteAllow: false,
            tokenTtlSec: 120,
          },
        }),
      );
      expect(maskedEnv.dingtalkStream?.clientSecret).toBe('${MY_DINGTALK_SECRET}');
    });
  });

  describe('evaluateForegroundDeferral away override', () => {
    it('never defers to frontmost host when screen is locked, presenceState is away, or idleSeconds is 600', async () => {
      const req = makeInteractionRequest({
        agentType: 'antigravity',
        sessionId: 'sess-agy-1',
      });
      const baseFocus: ClientFocusState = {
        frontmostBundleId: 'com.google.antigravity',
        frontmostAppName: 'Antigravity',
        mountedAntigravitySessionIds: ['sess-agy-1'],
        deferralMode: 'all',
      };

      // Baseline active: would normally defer
      expect(await evaluateForegroundDeferral(req, baseFocus, [])).toEqual({
        defer: true,
        reason: 'antigravity_mounted_panel',
      });

      // Screen locked -> user_away
      expect(
        await evaluateForegroundDeferral(
          req,
          { ...baseFocus, isScreenLocked: true },
          [],
        ),
      ).toEqual({ defer: false, reason: 'user_away' });

      // presenceState === 'away' -> user_away
      expect(
        await evaluateForegroundDeferral(
          req,
          { ...baseFocus, presenceState: 'away' },
          [],
        ),
      ).toEqual({ defer: false, reason: 'user_away' });

      // idleSeconds: 600 -> user_away
      expect(
        await evaluateForegroundDeferral(
          req,
          { ...baseFocus, idleSeconds: 600 },
          [],
        ),
      ).toEqual({ defer: false, reason: 'user_away' });
    });
  });
});
