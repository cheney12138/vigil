import {
  redactOutboundSummary,
  type DingtalkStreamConfig,
} from './remote-notify.js';

export type DingtalkCardAction = 'allow' | 'deny' | 'hard_brake';

export interface DingtalkCardInstanceRecord {
  readonly outTrackId: string;
  readonly requestId: string;
  readonly sessionId: string;
  readonly cwd?: string;
  readonly highRiskIrreversible: boolean;
  readonly openSpaceId: string;
  readonly isTestCard?: boolean;
  readonly expiresAt: number;
  readonly consumedAt?: number;
}

export type DingtalkCardVerifyErrorCode =
  | 'always_allow_forbidden'
  | 'invalid_action'
  | 'bridge_disabled'
  | 'unauthorized_user'
  | 'not_found'
  | 'already_consumed'
  | 'desktop_settled'
  | 'expired'
  | 'high_risk_allow_blocked';

export interface DingtalkCardVerifyInput {
  readonly outTrackId: string;
  readonly action: string;
  readonly userId?: string;
  readonly nowMs: number;
  readonly config: DingtalkStreamConfig;
}

export interface DingtalkCardVerifyResult {
  readonly ok: boolean;
  readonly code?: DingtalkCardVerifyErrorCode;
  readonly message: string;
  readonly action?: DingtalkCardAction;
  readonly record?: DingtalkCardInstanceRecord;
}

export interface FormatDingtalkApprovalCardParamsInput {
  readonly title?: string;
  readonly subtitle?: string;
  readonly projectName: string;
  readonly agentType?: string;
  readonly riskLevel?: string;
  readonly highRiskIrreversible?: boolean;
  readonly command?: string;
  readonly summary?: string;
  readonly toolName?: string;
  readonly statusText?: string;
  readonly allowRemoteAllow: boolean;
}

const IRREVERSIBLE_COMMAND_PATTERNS: readonly RegExp[] = [
  /\brm\s+-[a-zA-Z]*[rf][a-zA-Z]*\b/u,
  /\bgit\s+push\b[^\n]*(?:--force|-f\b|--force-with-lease)/u,
  /\bgit\s+reset\s+--hard\b/u,
  /\bgit\s+clean\s+-[a-zA-Z]*f/u,
  /\b(?:mkfs|fdisk|parted|shutdown|reboot|halt|poweroff)\b/u,
  /\bdd\s+if=/u,
  /\bchmod\s+-R\s+777\b/u,
  /\b(?:drop\s+(?:table|database|schema)|truncate\s+table)\b/iu,
  /\bdelete\s+from\b(?![^\n;]*\bwhere\b)/iu,
  /\b(?:curl|wget)\b[^\n|]*\|\s*(?:sh|bash|zsh)\b/iu,
];

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function stripRawMarkdownTokens(text: string): string {
  return text
    .replace(/^#{1,6}\s+/gmu, '')
    .replace(/\*\*([^*]+)\*\*/gu, '$1')
    .replace(/__([^_]+)__/gu, '$1');
}

function formatRiskLabel(riskLevel?: string, highRiskIrreversible?: boolean): string {
  if (highRiskIrreversible === true || riskLevel === 'high') {
    return '高危不可逆';
  }
  if (riskLevel === 'medium') {
    return '中等风险';
  }
  if (riskLevel === 'low') {
    return '低风险';
  }
  return '需人工确认';
}

/**
 * 确定性判定交互请求是否属于高危或不可逆操作（默认禁用远端一键「允许本次」）。
 */
export function isHighRiskIrreversibleInteraction(input: {
  readonly riskLevel?: string;
  readonly presentationMode?: string;
  readonly command?: string;
  readonly toolName?: string;
  readonly summary?: string;
}): boolean {
  if (input.riskLevel?.trim().toLowerCase() === 'high') {
    return true;
  }
  const combined = [input.command, input.summary]
    .filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
    .join('\n');
  if (combined.length > 0) {
    for (const pattern of IRREVERSIBLE_COMMAND_PATTERNS) {
      if (pattern.test(combined)) {
        return true;
      }
    }
  }
  return false;
}

/**
 * 安全解析钉钉 Stream 卡片回调 `content` JSON 中的动作标识。
 */
export function extractDingtalkCallbackAction(rawContent: string): string | undefined {
  if (typeof rawContent !== 'string' || rawContent.trim().length === 0) {
    return undefined;
  }
  try {
    const parsed = JSON.parse(rawContent) as unknown;
    if (!isRecord(parsed)) {
      return undefined;
    }
    const cardPrivateData = parsed['cardPrivateData'];
    if (isRecord(cardPrivateData)) {
      const params = cardPrivateData['params'];
      if (isRecord(params) && typeof params['action'] === 'string') {
        const trimmed = params['action'].trim();
        if (trimmed.length > 0) {
          return trimmed;
        }
      }
      if (typeof cardPrivateData['action'] === 'string') {
        const trimmed = cardPrivateData['action'].trim();
        if (trimmed.length > 0) {
          return trimmed;
        }
      }
    }
    if (typeof parsed['action'] === 'string') {
      const trimmed = parsed['action'].trim();
      if (trimmed.length > 0) {
        return trimmed;
      }
    }
    return undefined;
  } catch {
    return undefined;
  }
}

/**
 * 生成符合钉钉互动卡片模板（`VigilApprovalCard`）的纯文本变量映射。
 * 全部变量均为 string，正文为纯文本多行格式（不含原始 Markdown 符号）并强制脱敏。
 */
export function formatDingtalkApprovalCardParams(
  input: FormatDingtalkApprovalCardParamsInput,
): Record<string, string> {
  const safeProject = redactOutboundSummary(stripRawMarkdownTokens(input.projectName), 60) || '未命名项目';
  const safeAgent =
    input.agentType !== undefined && input.agentType.trim().length > 0
      ? redactOutboundSummary(stripRawMarkdownTokens(input.agentType), 40)
      : undefined;
  const safeRisk = formatRiskLabel(input.riskLevel, input.highRiskIrreversible);
  const rawCommand =
    input.command?.trim() ||
    input.summary?.trim() ||
    (input.toolName !== undefined && input.toolName.trim().length > 0
      ? `工具 ${input.toolName.trim()}`
      : '等待人工确认');
  const safeCommand = redactOutboundSummary(stripRawMarkdownTokens(rawCommand), 160);

  const rawTitle =
    input.title !== undefined && input.title.trim().length > 0
      ? input.title
      : `等待确认 · ${safeProject}`;
  const title = redactOutboundSummary(stripRawMarkdownTokens(rawTitle), 80);

  const subtitle =
    input.subtitle !== undefined && input.subtitle.trim().length > 0
      ? redactOutboundSummary(stripRawMarkdownTokens(input.subtitle), 80)
      : '';

  const bodyLines = [
    `项目：${safeProject}`,
    ...(safeAgent !== undefined && safeAgent.length > 0 ? [`Agent：${safeAgent}`] : []),
    `风险：${safeRisk}`,
    `命令：${safeCommand}`,
  ];

  const defaultStatus = input.allowRemoteAllow
    ? '请在钉钉或桌面端选择操作'
    : '高危操作已禁用远端允许，可拒绝、急停或回桌面端确认';
  const statusText = redactOutboundSummary(
    stripRawMarkdownTokens(
      input.statusText !== undefined && input.statusText.trim().length > 0
        ? input.statusText
        : defaultStatus,
    ),
    160,
  );

  return {
    title,
    subtitle,
    body: bodyLines.join('\n'),
    statusText,
    resolved: 'false',
    canAllow: input.allowRemoteAllow ? 'true' : 'false',
  };
}

/**
 * 生成卡片已完结态的局部更新变量映射（隐藏按钮并展示结果状态）。
 */
export function formatDingtalkResolvedCardParams(statusText: string): Record<string, string> {
  const safeStatus = redactOutboundSummary(stripRawMarkdownTokens(statusText), 160) || '已处理';
  return {
    resolved: 'true',
    canAllow: 'false',
    statusText: safeStatus,
  };
}

/**
 * 纯内存、确定性卡片实例状态机：
 * 保证每张卡片最多一次有效消费、拦截 `always_allow`、校验操作人白名单与高危降级策略。
 */
export class DingtalkCardActionStore {
  private readonly records = new Map<string, DingtalkCardInstanceRecord>();
  private readonly desktopSettledTrackIds = new Set<string>();

  register(record: DingtalkCardInstanceRecord): void {
    this.records.set(record.outTrackId, { ...record });
    if (record.consumedAt === undefined) {
      this.desktopSettledTrackIds.delete(record.outTrackId);
    }
  }

  get(outTrackId: string): DingtalkCardInstanceRecord | undefined {
    return this.records.get(outTrackId);
  }

  verifyAndConsume(input: DingtalkCardVerifyInput): DingtalkCardVerifyResult {
    const normalizedAction = input.action.trim();
    if (normalizedAction === 'always_allow') {
      return {
        ok: false,
        code: 'always_allow_forbidden',
        message: '安全策略禁止通过远程卡片授权「始终允许」',
      };
    }

    if (
      normalizedAction !== 'allow' &&
      normalizedAction !== 'deny' &&
      normalizedAction !== 'hard_brake'
    ) {
      return {
        ok: false,
        code: 'invalid_action',
        message: `不支持的卡片操作：${normalizedAction || '(empty)'}`,
      };
    }

    const action: DingtalkCardAction = normalizedAction;

    if (!input.config.enabled) {
      return {
        ok: false,
        code: 'bridge_disabled',
        message: '钉钉互动卡片通道未启用',
      };
    }

    if (input.config.targetUserIds.length > 0) {
      const uid = input.userId?.trim();
      if (uid === undefined || uid.length === 0 || !input.config.targetUserIds.includes(uid)) {
        return {
          ok: false,
          code: 'unauthorized_user',
          message: '当前钉钉账号不在授权白名单内，已拒绝操作',
        };
      }
    }

    const record = this.records.get(input.outTrackId);
    if (record === undefined) {
      return {
        ok: false,
        code: 'not_found',
        message: '卡片实例不存在或已清理',
      };
    }

    if (record.consumedAt !== undefined) {
      if (this.desktopSettledTrackIds.has(input.outTrackId)) {
        return {
          ok: false,
          code: 'desktop_settled',
          message: '已在桌面端处理，无需重复操作',
          record,
        };
      }
      return {
        ok: false,
        code: 'already_consumed',
        message: '该卡片已完成审批，请勿重复操作',
        record,
      };
    }

    if (input.nowMs >= record.expiresAt) {
      return {
        ok: false,
        code: 'expired',
        message: '审批卡片已过期，请返回桌面端确认',
        record,
      };
    }

    if (
      action === 'allow' &&
      record.highRiskIrreversible &&
      !input.config.allowHighRiskRemoteAllow &&
      record.isTestCard !== true
    ) {
      return {
        ok: false,
        code: 'high_risk_allow_blocked',
        message: '高危不可逆操作禁止远程允许，请返回桌面端确认或点击拒绝/紧急刹车',
        record,
      };
    }

    const consumed: DingtalkCardInstanceRecord = {
      ...record,
      consumedAt: input.nowMs,
    };
    this.records.set(record.outTrackId, consumed);

    return {
      ok: true,
      message: '校验通过',
      action,
      record: consumed,
    };
  }

  markSettledByDesktop(requestId: string, nowMs: number): readonly DingtalkCardInstanceRecord[] {
    const settled: DingtalkCardInstanceRecord[] = [];
    for (const [outTrackId, record] of this.records.entries()) {
      if (record.requestId !== requestId || record.consumedAt !== undefined) {
        continue;
      }
      const updated: DingtalkCardInstanceRecord = {
        ...record,
        consumedAt: nowMs,
      };
      this.records.set(outTrackId, updated);
      this.desktopSettledTrackIds.add(outTrackId);
      settled.push(updated);
    }
    return settled;
  }

  pruneExpired(nowMs: number): void {
    for (const [outTrackId, record] of this.records.entries()) {
      if (nowMs >= record.expiresAt) {
        this.records.delete(outTrackId);
        this.desktopSettledTrackIds.delete(outTrackId);
      }
    }
  }
}
