export type UserPresenceState = 'active' | 'idle' | 'away';
export type OutboundNotifyChannelKind = 'feishu' | 'wecom' | 'dingtalk';
export type OutboundNotifyDispatchKind =
  | OutboundNotifyChannelKind
  | 'macos_local'
  | 'dingtalk_stream';
export type OutboundNotifyEventKind =
  | 'approval_pending'
  | 'stalled_or_red_alert'
  | 'long_wave_settled';
export type OutboundNotifySeverity = 'info' | 'warning' | 'critical';

export interface UserPresenceInput {
  readonly isScreenLocked?: boolean;
  readonly isDisplaysAsleep?: boolean;
  readonly isScreensaverRunning?: boolean;
  readonly idleSeconds?: number;
  readonly presenceState?: UserPresenceState;
  readonly updatedAt?: number;
}

export interface OutboundNotifyChannelConfig {
  readonly id: string;
  readonly kind: OutboundNotifyChannelKind;
  readonly name: string;
  readonly enabled: boolean;
  readonly webhookUrl?: string;
  readonly secret?: string;
}

export interface RemoteNotifyQuietHours {
  readonly enabled: boolean;
  readonly startHour: number; // 0..23
  readonly endHour: number;   // 0..23
}

export interface DingtalkStreamConfig {
  readonly enabled: boolean;
  readonly clientId?: string;
  readonly clientSecret?: string;
  readonly cardTemplateId?: string;
  readonly robotCode?: string;
  readonly targetUserIds: readonly string[];
  readonly targetOpenConversationIds: readonly string[];
  readonly allowHighRiskRemoteAllow: boolean; // default false
  readonly tokenTtlSec: number; // default 120
}

export const DEFAULT_DINGTALK_STREAM_CONFIG: DingtalkStreamConfig = {
  enabled: false,
  targetUserIds: [],
  targetOpenConversationIds: [],
  allowHighRiskRemoteAllow: false,
  tokenTtlSec: 120,
};

export interface RemoteNotifyConfig {
  readonly enabled: boolean;
  readonly macosLocalNotificationsEnabled: boolean;
  readonly awayIdleThresholdSec: number;      // default 300
  readonly approvalGraceAwaySec: number;      // default 5
  readonly approvalGraceActiveSec: number;    // default 30 (0 = only notify when away)
  readonly minWaveDurationSec: number;        // default 120
  readonly cooldownSec: number;               // default 180
  readonly events: {
    readonly approval_pending: boolean;
    readonly stalled_or_red_alert: boolean;
    readonly long_wave_settled: boolean;
  };
  readonly quietHours: RemoteNotifyQuietHours;
  readonly channels: readonly OutboundNotifyChannelConfig[];
  readonly dingtalkStream?: DingtalkStreamConfig;
}

export interface OutboundNotifyMessage {
  readonly id: string;
  readonly eventKind: OutboundNotifyEventKind;
  readonly severity: OutboundNotifySeverity;
  readonly projectName: string;
  readonly agentType?: string;
  readonly title: string;
  readonly subtitle?: string;
  readonly summary: string; // 已强脱敏且 <= 120 字符单行
  readonly riskLevel?: 'low' | 'medium' | 'high';
  readonly workspaceId?: string;
  readonly cwd?: string;
  readonly sessionId?: string;
  readonly requestId?: string;
  readonly createdAt: number;
}

export interface OutboundChannelDispatchResult {
  readonly channelId: string;
  readonly channelName: string;
  readonly kind: OutboundNotifyDispatchKind;
  readonly ok: boolean;
  readonly statusCode?: number;
  readonly latencyMs: number;
  readonly error?: string;
}

export interface OutboundNotifyDecision {
  readonly shouldSend: boolean;
  readonly reason: string;
  readonly sendMacosLocal: boolean;
  readonly sendRemoteWebhooks: boolean;
  readonly sendDingtalkStream?: boolean;
}

export interface EvaluateOutboundNotifyInput {
  readonly config: RemoteNotifyConfig;
  readonly eventKind: OutboundNotifyEventKind;
  readonly presence: UserPresenceState;
  readonly nowMs: number;
  readonly fingerprint: string;
  readonly lastSentAtByFingerprint: ReadonlyMap<string, number>;
  readonly waveDurationSec?: number;
  readonly pendingElapsedSec?: number;
  readonly localHourOverride?: number;
}

export interface BuildOutboundNotifyPayloadInput {
  readonly id: string;
  readonly eventKind: OutboundNotifyEventKind;
  readonly severity: OutboundNotifySeverity;
  readonly projectName: string;
  readonly agentType?: string;
  readonly title: string;
  readonly subtitle?: string;
  readonly summary: string;
  readonly riskLevel?: 'low' | 'medium' | 'high';
  readonly workspaceId?: string;
  readonly cwd?: string;
  readonly sessionId?: string;
  readonly requestId?: string;
  readonly createdAt: number;
}

export const DEFAULT_REMOTE_NOTIFY_CONFIG: RemoteNotifyConfig = {
  enabled: false,
  macosLocalNotificationsEnabled: false,
  awayIdleThresholdSec: 300,
  approvalGraceAwaySec: 5,
  approvalGraceActiveSec: 0,
  minWaveDurationSec: 120,
  cooldownSec: 180,
  events: {
    approval_pending: true,
    stalled_or_red_alert: true,
    long_wave_settled: true,
  },
  quietHours: {
    enabled: false,
    startHour: 23,
    endHour: 8,
  },
  channels: [],
  dingtalkStream: DEFAULT_DINGTALK_STREAM_CONFIG,
};

const VALID_CHANNEL_KINDS: ReadonlySet<string> = new Set([
  'feishu',
  'wecom',
  'dingtalk',
]);

const ENV_VAR_REF_RE = /^\$\{[A-Za-z_][A-Za-z0-9_]*\}$/u;
const MASKED_PLACEHOLDER_RE = /^\*\*\*(?:[^*\s]{4})?$/u;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function sanitizeBoolean(value: unknown, fallback: boolean): boolean {
  return typeof value === 'boolean' ? value : fallback;
}

function sanitizeNonNegativeInt(
  value: unknown,
  fallback: number,
  min: number,
  max: number,
): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    return fallback;
  }
  return Math.min(max, Math.max(min, Math.floor(value)));
}

function sanitizeHour(value: unknown, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return fallback;
  }
  return Math.min(23, Math.max(0, Math.floor(value)));
}

function sanitizeOptionalString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function sanitizeChannel(raw: unknown, index: number): OutboundNotifyChannelConfig | undefined {
  if (!isRecord(raw)) return undefined;
  const kindRaw = typeof raw.kind === 'string' ? raw.kind.trim() : '';
  if (!VALID_CHANNEL_KINDS.has(kindRaw)) return undefined;
  const kind = kindRaw as OutboundNotifyChannelKind;
  const id = sanitizeOptionalString(raw.id) ?? `${kind}-${index + 1}`;
  const name = sanitizeOptionalString(raw.name) ?? kind;
  const enabled = sanitizeBoolean(raw.enabled, false);
  const webhookUrl = sanitizeOptionalString(raw.webhookUrl);
  const secret = sanitizeOptionalString(raw.secret);

  return {
    id,
    kind,
    name,
    enabled,
    ...(webhookUrl !== undefined ? { webhookUrl } : {}),
    ...(secret !== undefined ? { secret } : {}),
  };
}

function sanitizeStringArray(raw: unknown): string[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim();
    if (trimmed.length === 0 || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

function sanitizeTokenTtlSec(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    return DEFAULT_DINGTALK_STREAM_CONFIG.tokenTtlSec;
  }
  return Math.min(600, Math.max(30, Math.floor(value)));
}

export function sanitizeDingtalkStreamConfig(raw: unknown): DingtalkStreamConfig {
  if (!isRecord(raw)) {
    return {
      ...DEFAULT_DINGTALK_STREAM_CONFIG,
      targetUserIds: [],
      targetOpenConversationIds: [],
    };
  }
  const clientId = sanitizeOptionalString(raw.clientId);
  const clientSecret = sanitizeOptionalString(raw.clientSecret);
  const cardTemplateId = sanitizeOptionalString(raw.cardTemplateId);
  const robotCode = sanitizeOptionalString(raw.robotCode);

  return {
    enabled: sanitizeBoolean(raw.enabled, DEFAULT_DINGTALK_STREAM_CONFIG.enabled),
    ...(clientId !== undefined ? { clientId } : {}),
    ...(clientSecret !== undefined ? { clientSecret } : {}),
    ...(cardTemplateId !== undefined ? { cardTemplateId } : {}),
    ...(robotCode !== undefined ? { robotCode } : {}),
    targetUserIds: sanitizeStringArray(raw.targetUserIds),
    targetOpenConversationIds: sanitizeStringArray(raw.targetOpenConversationIds),
    allowHighRiskRemoteAllow: sanitizeBoolean(
      raw.allowHighRiskRemoteAllow,
      DEFAULT_DINGTALK_STREAM_CONFIG.allowHighRiskRemoteAllow,
    ),
    tokenTtlSec: sanitizeTokenTtlSec(raw.tokenTtlSec),
  };
}

export function isDingtalkStreamConfiguredForCards(
  config: DingtalkStreamConfig | undefined,
): boolean {
  if (config === undefined || !config.enabled) {
    return false;
  }
  const hasCreds =
    typeof config.clientId === 'string' &&
    config.clientId.trim().length > 0 &&
    typeof config.clientSecret === 'string' &&
    config.clientSecret.trim().length > 0 &&
    typeof config.cardTemplateId === 'string' &&
    config.cardTemplateId.trim().length > 0;
  const hasTarget =
    config.targetUserIds.length > 0 || config.targetOpenConversationIds.length > 0;
  return hasCreds && hasTarget;
}

/**
 * 安全归一化任意外部 JSON 配置，防止非法数值、越界小时或缺字段导致运行时崩溃。
 */
export function sanitizeRemoteNotifyConfig(raw: unknown): RemoteNotifyConfig {
  if (!isRecord(raw)) {
    return {
      ...DEFAULT_REMOTE_NOTIFY_CONFIG,
      events: { ...DEFAULT_REMOTE_NOTIFY_CONFIG.events },
      quietHours: { ...DEFAULT_REMOTE_NOTIFY_CONFIG.quietHours },
      channels: [],
      dingtalkStream: sanitizeDingtalkStreamConfig(undefined),
    };
  }

  const rawEvents = isRecord(raw.events) ? raw.events : {};
  const rawQuietHours = isRecord(raw.quietHours) ? raw.quietHours : {};
  const rawChannels = Array.isArray(raw.channels) ? raw.channels : [];

  const channels: OutboundNotifyChannelConfig[] = [];
  for (let i = 0; i < rawChannels.length; i += 1) {
    const ch = sanitizeChannel(rawChannels[i], i);
    if (ch !== undefined) {
      channels.push(ch);
    }
  }

  return {
    enabled: sanitizeBoolean(raw.enabled, DEFAULT_REMOTE_NOTIFY_CONFIG.enabled),
    macosLocalNotificationsEnabled: sanitizeBoolean(
      raw.macosLocalNotificationsEnabled,
      DEFAULT_REMOTE_NOTIFY_CONFIG.macosLocalNotificationsEnabled,
    ),
    awayIdleThresholdSec: sanitizeNonNegativeInt(
      raw.awayIdleThresholdSec,
      DEFAULT_REMOTE_NOTIFY_CONFIG.awayIdleThresholdSec,
      30,
      86400,
    ),
    approvalGraceAwaySec: sanitizeNonNegativeInt(
      raw.approvalGraceAwaySec,
      DEFAULT_REMOTE_NOTIFY_CONFIG.approvalGraceAwaySec,
      0,
      3600,
    ),
    approvalGraceActiveSec: sanitizeNonNegativeInt(
      raw.approvalGraceActiveSec,
      DEFAULT_REMOTE_NOTIFY_CONFIG.approvalGraceActiveSec,
      0,
      3600,
    ),
    minWaveDurationSec: sanitizeNonNegativeInt(
      raw.minWaveDurationSec,
      DEFAULT_REMOTE_NOTIFY_CONFIG.minWaveDurationSec,
      0,
      86400,
    ),
    cooldownSec: sanitizeNonNegativeInt(
      raw.cooldownSec,
      DEFAULT_REMOTE_NOTIFY_CONFIG.cooldownSec,
      0,
      86400,
    ),
    events: {
      approval_pending: sanitizeBoolean(
        rawEvents.approval_pending,
        DEFAULT_REMOTE_NOTIFY_CONFIG.events.approval_pending,
      ),
      stalled_or_red_alert: sanitizeBoolean(
        rawEvents.stalled_or_red_alert,
        DEFAULT_REMOTE_NOTIFY_CONFIG.events.stalled_or_red_alert,
      ),
      long_wave_settled: sanitizeBoolean(
        rawEvents.long_wave_settled,
        DEFAULT_REMOTE_NOTIFY_CONFIG.events.long_wave_settled,
      ),
    },
    quietHours: {
      enabled: sanitizeBoolean(
        rawQuietHours.enabled,
        DEFAULT_REMOTE_NOTIFY_CONFIG.quietHours.enabled,
      ),
      startHour: sanitizeHour(
        rawQuietHours.startHour,
        DEFAULT_REMOTE_NOTIFY_CONFIG.quietHours.startHour,
      ),
      endHour: sanitizeHour(
        rawQuietHours.endHour,
        DEFAULT_REMOTE_NOTIFY_CONFIG.quietHours.endHour,
      ),
    },
    channels,
    dingtalkStream: sanitizeDingtalkStreamConfig(raw.dingtalkStream),
  };
}

/**
 * 判断密钥字段是否为脱敏占位符，供存储层合并保留原密钥。
 */
export function isMaskedSecretPlaceholder(value: string | undefined): boolean {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  if (trimmed.length === 0) return false;
  return MASKED_PLACEHOLDER_RE.test(trimmed);
}

/**
 * 对单个敏感密钥进行展示级脱敏：保留 `${ENV_VAR}` 占位符，其余明文密钥截掩。
 */
export function maskNotifySecretValue(value: string | undefined): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (trimmed.length === 0) return undefined;
  if (ENV_VAR_REF_RE.test(trimmed) || isMaskedSecretPlaceholder(trimmed)) {
    return trimmed;
  }
  if (trimmed.length >= 8) {
    return `***${trimmed.slice(-4)}`;
  }
  return '***';
}

/**
 * 对整份远程通知配置中的渠道密钥（secret）执行只读脱敏副本构建。
 */
export function maskRemoteNotifyConfigSecrets(config: RemoteNotifyConfig): RemoteNotifyConfig {
  const maskedDingtalkStream =
    config.dingtalkStream === undefined
      ? undefined
      : (() => {
          const { clientSecret: rawSecret, ...rest } = config.dingtalkStream;
          const maskedSecret = maskNotifySecretValue(rawSecret);
          return {
            ...rest,
            ...(maskedSecret !== undefined ? { clientSecret: maskedSecret } : {}),
          };
        })();

  return {
    ...config,
    channels: config.channels.map((channel) => {
      const maskedSecret = maskNotifySecretValue(channel.secret);
      const base: OutboundNotifyChannelConfig = {
        id: channel.id,
        kind: channel.kind,
        name: channel.name,
        enabled: channel.enabled,
        ...(channel.webhookUrl !== undefined ? { webhookUrl: channel.webhookUrl } : {}),
        ...(maskedSecret !== undefined ? { secret: maskedSecret } : {}),
      };
      return base;
    }),
    ...(maskedDingtalkStream !== undefined ? { dingtalkStream: maskedDingtalkStream } : {}),
  };
}

/**
 * 确定性判定用户当前在桌状态（active / idle / away）。
 */
export function resolveUserPresence(
  focus: UserPresenceInput | undefined,
  _nowMs: number,
  awayIdleThresholdSec = 300,
): UserPresenceState {
  if (focus === undefined) {
    return 'active';
  }
  if (
    focus.isScreenLocked === true ||
    focus.isDisplaysAsleep === true ||
    focus.isScreensaverRunning === true
  ) {
    return 'away';
  }
  if (focus.presenceState === 'away') {
    return 'away';
  }
  if (typeof focus.idleSeconds === 'number' && Number.isFinite(focus.idleSeconds)) {
    const awayThreshold = Math.max(30, awayIdleThresholdSec);
    const idleThreshold = Math.max(15, Math.floor(awayThreshold / 3));
    if (focus.idleSeconds >= awayThreshold) {
      return 'away';
    }
    if (focus.idleSeconds >= idleThreshold) {
      return 'idle';
    }
  }
  if (focus.presenceState === 'idle') {
    return 'idle';
  }
  return 'active';
}

/**
 * 判断用户是否处于离桌状态（锁屏、息屏、屏保或长时间空闲）。
 */
export function isUserAway(
  focus: UserPresenceInput | undefined,
  nowMs: number,
  awayIdleThresholdSec = 300,
): boolean {
  return resolveUserPresence(focus, nowMs, awayIdleThresholdSec) === 'away';
}

/**
 * 判断当前本地时间是否处于夜间勿扰窗口内（支持跨午夜区间，如 23..8）。
 */
export function isWithinQuietHours(
  nowMs: number,
  quietHours: RemoteNotifyQuietHours,
  localHourOverride?: number,
): boolean {
  if (!quietHours.enabled) {
    return false;
  }
  const startHour = sanitizeHour(quietHours.startHour, 23);
  const endHour = sanitizeHour(quietHours.endHour, 8);
  if (startHour === endHour) {
    return false;
  }
  const hour =
    localHourOverride !== undefined && Number.isFinite(localHourOverride)
      ? Math.min(23, Math.max(0, Math.floor(localHourOverride)))
      : new Date(nowMs).getHours();

  if (startHour < endHour) {
    return hour >= startHour && hour < endHour;
  }
  return hour >= startHour || hour < endHour;
}

/**
 * 强制出站脱敏器：抹除 Token/密码/密钥/URL 账密并压缩多行文本为单行摘要。
 */
export function redactOutboundSummary(raw: string, maxLength = 120): string {
  if (typeof raw !== 'string' || maxLength <= 0) {
    return '';
  }

  let sanitized = raw;

  // 1. URL 内嵌账密
  sanitized = sanitized.replace(
    /([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)([^/\s:@]+):([^/\s@]+)@/gu,
    '$1[REDACTED]@',
  );

  // 2. Telegram Bot URL token
  sanitized = sanitized.replace(/\/bot\d+:[A-Za-z0-9_-]{10,}/gu, '/bot[REDACTED]');

  // 3. Authorization Bearer / Basic 凭证
  sanitized = sanitized.replace(
    /\b(Bearer|Basic)\s+(?:(['"])[^'"]*\2|[^\s'"]+)/giu,
    '$1 [REDACTED]',
  );

  // 4. 常见 API Token / Secret 前缀
  sanitized = sanitized.replace(/\bsk-(?:ant-)?[A-Za-z0-9_-]{8,}/gu, '[REDACTED]');
  sanitized = sanitized.replace(/\b(?:ghp|gho)_[A-Za-z0-9]{10,}/gu, '[REDACTED]');
  sanitized = sanitized.replace(/\bgithub_pat_[A-Za-z0-9_]{10,}/gu, '[REDACTED]');
  sanitized = sanitized.replace(/\bxox[baprs]-[A-Za-z0-9-]{8,}/gu, '[REDACTED]');
  sanitized = sanitized.replace(/\bAKIA[0-9A-Z]{16,}/gu, '[REDACTED]');

  // 5. CLI 敏感参数（= 形式与空格形式）
  sanitized = sanitized.replace(
    /(--?(?:token|password|passwd|secret|api[-_]?key|auth)=)(?:(['"])[^'"]*\2|[^\s'"]+)/giu,
    '$1[REDACTED]',
  );
  sanitized = sanitized.replace(
    /(--?(?:token|password|passwd|secret|api[-_]?key))\s+(?:(['"])[^'"]*\2|[^\s'"]+)/giu,
    '$1 [REDACTED]',
  );

  // 6. 环境变量赋值
  sanitized = sanitized.replace(
    /\b([A-Z0-9_]*(?:TOKEN|SECRET|PASSWORD|PASSWD|API_KEY|PRIVATE_KEY|COOKIE))=(?:(['"])[^'"]*\2|[^\s'"]+)/gu,
    '$1=[REDACTED]',
  );

  // 7. 压缩多行为单行空白
  const singleLine = sanitized.replace(/\s+/gu, ' ').trim();
  if (singleLine.length <= maxLength) {
    return singleLine;
  }
  if (maxLength === 1) {
    return '…';
  }
  return `${singleLine.slice(0, maxLength - 1).trimEnd()}…`;
}

/**
 * 确定性出站通知决策引擎：依次校验总开关、事件开关、勿扰时段、指纹冷却与事件门槛。
 */
export function evaluateOutboundNotifyPolicy(
  input: EvaluateOutboundNotifyInput,
): OutboundNotifyDecision {
  const {
    config,
    eventKind,
    presence,
    nowMs,
    fingerprint,
    lastSentAtByFingerprint,
    waveDurationSec,
    pendingElapsedSec,
    localHourOverride,
  } = input;

  if (!config.enabled && !config.macosLocalNotificationsEnabled) {
    return {
      shouldSend: false,
      reason: 'notifications_disabled',
      sendMacosLocal: false,
      sendRemoteWebhooks: false,
    };
  }

  if (!config.events[eventKind]) {
    return {
      shouldSend: false,
      reason: 'event_disabled',
      sendMacosLocal: false,
      sendRemoteWebhooks: false,
    };
  }

  if (isWithinQuietHours(nowMs, config.quietHours, localHourOverride)) {
    return {
      shouldSend: false,
      reason: 'quiet_hours',
      sendMacosLocal: false,
      sendRemoteWebhooks: false,
    };
  }

  const lastSentAt = lastSentAtByFingerprint.get(fingerprint);
  if (lastSentAt !== undefined && nowMs - lastSentAt < config.cooldownSec * 1000) {
    return {
      shouldSend: false,
      reason: 'cooldown',
      sendMacosLocal: false,
      sendRemoteWebhooks: false,
    };
  }

  if (eventKind === 'long_wave_settled') {
    // 在桌时由灵动岛微展直接反馈，仅离桌（锁屏/息屏/屏保/超空闲阈值）才推送到远程 IM 与系统通知。
    if (presence !== 'away') {
      return {
        shouldSend: false,
        reason: 'active_user_suppressed',
        sendMacosLocal: false,
        sendRemoteWebhooks: false,
      };
    }
    if ((waveDurationSec ?? 0) < config.minWaveDurationSec) {
      return {
        shouldSend: false,
        reason: 'short_wave_filtered',
        sendMacosLocal: false,
        sendRemoteWebhooks: false,
      };
    }
  } else if (eventKind === 'stalled_or_red_alert') {
    if (presence !== 'away') {
      return {
        shouldSend: false,
        reason: 'active_user_suppressed',
        sendMacosLocal: false,
        sendRemoteWebhooks: false,
      };
    }
  } else if (eventKind === 'approval_pending') {
    const elapsed = pendingElapsedSec ?? 0;
    if (presence === 'away') {
      if (elapsed < config.approvalGraceAwaySec) {
        return {
          shouldSend: false,
          reason: 'approval_grace_pending',
          sendMacosLocal: false,
          sendRemoteWebhooks: false,
        };
      }
    } else {
      if (config.approvalGraceActiveSec <= 0) {
        return {
          shouldSend: false,
          reason: 'active_user_suppressed',
          sendMacosLocal: false,
          sendRemoteWebhooks: false,
        };
      }
      if (elapsed < config.approvalGraceActiveSec) {
        return {
          shouldSend: false,
          reason: 'approval_grace_pending',
          sendMacosLocal: false,
          sendRemoteWebhooks: false,
        };
      }
    }
  }

  // 桌面在桌活跃时的第一提醒面永远是灵动岛微展；macOS 系统原生通知仅在离桌/锁屏且显式开启时补发。
  const sendMacosLocal = config.macosLocalNotificationsEnabled && presence === 'away';
  const sendRemoteWebhooks = config.enabled && config.channels.some((c) => c.enabled);
  const sendDingtalkStream =
    eventKind === 'approval_pending' &&
    config.enabled &&
    isDingtalkStreamConfiguredForCards(config.dingtalkStream);
  const shouldSend = sendMacosLocal || sendRemoteWebhooks || sendDingtalkStream;

  return {
    shouldSend,
    reason: shouldSend ? 'allowed' : 'no_enabled_targets',
    sendMacosLocal,
    sendRemoteWebhooks,
    ...(sendDingtalkStream ? { sendDingtalkStream: true } : {}),
  };
}

/**
 * 构建强制脱敏且符合长度上限的出站通知载荷。
 */
export function buildOutboundNotifyPayload(
  input: BuildOutboundNotifyPayloadInput,
): OutboundNotifyMessage {
  const title = redactOutboundSummary(input.title, 80);
  const subtitle =
    input.subtitle !== undefined ? redactOutboundSummary(input.subtitle, 80) : undefined;
  const summary = redactOutboundSummary(input.summary, 120);

  return {
    id: input.id,
    eventKind: input.eventKind,
    severity: input.severity,
    projectName: input.projectName,
    ...(input.agentType !== undefined ? { agentType: input.agentType } : {}),
    title,
    ...(subtitle !== undefined && subtitle.length > 0 ? { subtitle } : {}),
    summary,
    ...(input.riskLevel !== undefined ? { riskLevel: input.riskLevel } : {}),
    ...(input.workspaceId !== undefined ? { workspaceId: input.workspaceId } : {}),
    ...(input.cwd !== undefined ? { cwd: input.cwd } : {}),
    ...(input.sessionId !== undefined ? { sessionId: input.sessionId } : {}),
    ...(input.requestId !== undefined ? { requestId: input.requestId } : {}),
    createdAt: input.createdAt,
  };
}
