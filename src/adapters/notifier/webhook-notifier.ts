import { createHmac } from 'node:crypto';

import {
  redactOutboundSummary,
  type OutboundChannelDispatchResult,
  type OutboundNotifyChannelConfig,
  type OutboundNotifyMessage,
  type OutboundNotifySeverity,
} from '../../domain/remote-notify.js';
import type { OutboundNotifierPort } from '../../ports/notifier.js';
import { resolveEnvPlaceholder } from './notify-config-store.js';

const DEFAULT_TIMEOUT_MS = 5_000;

export interface WebhookOutboundNotifierOptions {
  readonly fetchFn?: typeof fetch;
  readonly env?: NodeJS.ProcessEnv;
  readonly timeoutMs?: number;
  readonly now?: () => number;
}

function feishuHeaderTemplate(severity: OutboundNotifySeverity): 'red' | 'orange' | 'blue' {
  switch (severity) {
    case 'critical':
      return 'red';
    case 'warning':
      return 'orange';
    case 'info':
      return 'blue';
  }
}

function formatFeishuCardTitle(title: string): string {
  return /vigil/iu.test(title) ? title : `[Vigil] ${title}`;
}

function formatFeishuMarkdownLines(
  message: OutboundNotifyMessage,
  subtitle: string | undefined,
  summary: string,
): string {
  const lines = [
    ...(subtitle !== undefined && subtitle.length > 0 ? [`**${subtitle}**`] : []),
    `**项目**：${redactOutboundSummary(message.projectName, 60)}`,
    ...(message.agentType !== undefined
      ? [`**Agent**：${redactOutboundSummary(message.agentType, 40)}`]
      : []),
    ...(message.riskLevel !== undefined ? [`**风险等级**：${message.riskLevel}`] : []),
    `**摘要**：${summary}`,
  ];
  return lines.join('\n');
}

function formatFeishuError(code: number, rawMsg: unknown): string {
  switch (code) {
    case 19001:
      return '飞书 Webhook 地址或 Token 无效（code 19001）';
    case 19021:
      return '飞书签名校验失败或本机时间偏差超过 1 小时（code 19021）';
    case 19022:
      return '当前出口 IP 不在飞书机器人白名单内（code 19022）';
    case 19024:
      return '未命中飞书自定义关键词（建议在机器人关键词中配置 Vigil，code 19024）';
    case 11232:
      return '触发飞书限频（上限 5 次/秒、100 次/分钟），请稍后重试（code 11232）';
    default: {
      const msg = typeof rawMsg === 'string' && rawMsg.length > 0 ? rawMsg : undefined;
      return msg !== undefined ? `${msg}（code ${code}）` : `飞书返回错误码 ${code}`;
    }
  }
}

const WECOM_MARKDOWN_MAX_UTF8_BYTES = 4096;

function truncateUtf8Bytes(input: string, maxBytes: number): string {
  if (Buffer.byteLength(input, 'utf8') <= maxBytes) {
    return input;
  }
  const suffix = '…';
  const budget = Math.max(0, maxBytes - Buffer.byteLength(suffix, 'utf8'));
  let out = '';
  let used = 0;
  for (const ch of input) {
    const chBytes = Buffer.byteLength(ch, 'utf8');
    if (used + chBytes > budget) {
      break;
    }
    out += ch;
    used += chBytes;
  }
  return `${out}${suffix}`;
}

function wecomSeverityColor(severity: OutboundNotifySeverity): 'warning' | 'info' {
  return severity === 'info' ? 'info' : 'warning';
}

function formatWecomMarkdown(
  message: OutboundNotifyMessage,
  title: string,
  subtitle: string | undefined,
  summary: string,
): string {
  const color = wecomSeverityColor(message.severity);
  const headerLine = `**<font color="${color}">${title}</font>**`;
  const lines = [
    headerLine,
    ...(subtitle !== undefined && subtitle.length > 0
      ? [`<font color="comment">${subtitle}</font>`]
      : []),
    `> **项目**：${redactOutboundSummary(message.projectName, 60)}`,
    ...(message.agentType !== undefined
      ? [`> **Agent**：${redactOutboundSummary(message.agentType, 40)}`]
      : []),
    ...(message.riskLevel !== undefined ? [`> **风险等级**：${message.riskLevel}`] : []),
    `> **摘要**：${summary}`,
    '<font color="comment">Vigil 离桌值守 · 已自动脱敏密钥与源码</font>',
  ];
  return truncateUtf8Bytes(lines.join('\n'), WECOM_MARKDOWN_MAX_UTF8_BYTES);
}

function formatWecomError(errcode: number, rawMsg: unknown): string {
  const detail = typeof rawMsg === 'string' && rawMsg.length > 0 ? rawMsg : undefined;
  switch (errcode) {
    case 93000:
      return `企业微信 Webhook 地址或 key 无效（errcode 93000${detail ? `: ${detail}` : ''}）`;
    case 45009:
      return '触发企业微信群机器人频控（上限 20 条/分钟），请稍后重试（errcode 45009）';
    case 40058:
    case 40008:
      return `企业微信消息体不合法或超出 4096 字节上限（errcode ${errcode}）`;
    case 48002:
      return '企业微信机器人已被禁用或移除（errcode 48002）';
    default:
      return detail !== undefined
        ? `${detail}（errcode ${errcode}）`
        : `企业微信返回 errcode ${errcode}`;
  }
}

function formatDingtalkSignedUrl(baseUrl: string, secret: string, nowMs: number): string {
  const timestamp = String(Math.floor(nowMs));
  const stringToSign = `${timestamp}\n${secret}`;
  const signBase64 = createHmac('sha256', secret).update(stringToSign, 'utf8').digest('base64');
  const sign = encodeURIComponent(signBase64);
  const sep = baseUrl.includes('?') ? '&' : '?';
  return `${baseUrl}${sep}timestamp=${timestamp}&sign=${sign}`;
}

function formatDingtalkMarkdown(
  message: OutboundNotifyMessage,
  title: string,
  subtitle: string | undefined,
  summary: string,
): { readonly title: string; readonly text: string } {
  const cardTitle = formatFeishuCardTitle(title);
  const blocks = [
    `### **${cardTitle}**`,
    ...(subtitle !== undefined && subtitle.length > 0 ? [`> ${subtitle}`] : []),
    [
      `- **项目**：\`${redactOutboundSummary(message.projectName, 60)}\``,
      ...(message.agentType !== undefined
        ? [`- **Agent**：\`${redactOutboundSummary(message.agentType, 40)}\``]
        : []),
      ...(message.riskLevel !== undefined ? [`- **风险等级**：**${message.riskLevel}**`] : []),
    ].join('\n\n'),
    `> **摘要**：${summary}`,
    '---',
    'Vigil 离桌值守 · 已自动脱敏密钥与源码',
  ];
  return {
    title: cardTitle,
    text: blocks.join('\n\n'),
  };
}

function formatDingtalkError(errcode: number, rawMsg: unknown): string {
  const detail = typeof rawMsg === 'string' && rawMsg.length > 0 ? rawMsg : undefined;
  const lower = (detail ?? '').toLowerCase();
  switch (errcode) {
    case 310000:
      if (lower.includes('sign') || lower.includes('timestamp')) {
        return `钉钉加签校验失败或本机时间偏差超过 1 小时（errcode 310000，请核对 SEC 开头密钥）`;
      }
      if (lower.includes('keywords')) {
        return `未命中钉钉自定义关键词（建议在机器人关键词中配置 Vigil，errcode 310000）`;
      }
      if (lower.includes('ip')) {
        return `当前出口 IP 不在钉钉机器人白名单内（errcode 310000）`;
      }
      return `钉钉安全校验失败（errcode 310000${detail ? `: ${detail}` : ''}）`;
    case 300001:
      return `钉钉 Webhook access_token 无效或已失效（errcode 300001）`;
    case 130101:
      return '触发钉钉机器人限频（上限 20 条/分钟，超限将限流 10 分钟，errcode 130101）';
    case 40035:
      return '钉钉消息参数缺失或格式不合法（errcode 40035）';
    default:
      return detail !== undefined
        ? `${detail}（errcode ${errcode}）`
        : `钉钉返回 errcode ${errcode}`;
  }
}

function parseJsonSafe(raw: string): Record<string, unknown> | undefined {
  if (raw.trim().length === 0) {
    return undefined;
  }
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return undefined;
  } catch {
    return undefined;
  }
}

/**
 * 多通道 Webhook 出站适配器（Feishu / WeCom / DingTalk）。
 * 全链路自带 AbortController 超时与 fail-open 异常捕获，绝不阻塞 Daemon 主循环。
 */
export class WebhookOutboundNotifier implements OutboundNotifierPort {
  private readonly fetchFn: typeof fetch;
  private readonly env: NodeJS.ProcessEnv;
  private readonly defaultTimeoutMs: number;
  private readonly now: () => number;

  constructor(options: WebhookOutboundNotifierOptions = {}) {
    this.fetchFn = options.fetchFn ?? fetch;
    this.env = options.env ?? process.env;
    this.defaultTimeoutMs =
      typeof options.timeoutMs === 'number' &&
      Number.isFinite(options.timeoutMs) &&
      options.timeoutMs > 0
        ? Math.floor(options.timeoutMs)
        : DEFAULT_TIMEOUT_MS;
    this.now = options.now ?? (() => Date.now());
  }

  async send(
    channel: OutboundNotifyChannelConfig,
    message: OutboundNotifyMessage,
    options?: { readonly timeoutMs?: number },
  ): Promise<OutboundChannelDispatchResult> {
    const startedAt = this.now();
    const timeoutMs =
      typeof options?.timeoutMs === 'number' &&
      Number.isFinite(options.timeoutMs) &&
      options.timeoutMs > 0
        ? Math.floor(options.timeoutMs)
        : this.defaultTimeoutMs;

    const fail = (error: string, statusCode?: number): OutboundChannelDispatchResult => ({
      channelId: channel.id,
      channelName: channel.name,
      kind: channel.kind,
      ok: false,
      ...(statusCode === undefined ? {} : { statusCode }),
      latencyMs: Math.max(0, this.now() - startedAt),
      error,
    });

    try {
      const prepared = this.buildRequest(channel, message, startedAt);
      if (!prepared.ok) {
        return fail(prepared.error);
      }

      const controller = new AbortController();
      const timer = setTimeout(() => {
        controller.abort();
      }, timeoutMs);
      if (typeof timer.unref === 'function') {
        timer.unref();
      }

      let response: Response;
      try {
        response = await this.fetchFn(prepared.url, {
          method: 'POST',
          headers: prepared.headers,
          body: prepared.body,
          signal: controller.signal,
        });
      } finally {
        clearTimeout(timer);
      }

      const rawText = await response.text().catch(() => '');
      const parsedBody = parseJsonSafe(rawText);
      const validationError = this.validateChannelResponse(
        channel.kind,
        response.ok,
        response.status,
        parsedBody,
      );

      if (validationError !== undefined) {
        return fail(validationError, response.status);
      }

      return {
        channelId: channel.id,
        channelName: channel.name,
        kind: channel.kind,
        ok: true,
        statusCode: response.status,
        latencyMs: Math.max(0, this.now() - startedAt),
      };
    } catch (error) {
      const msg = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
      return fail(msg);
    }
  }

  private buildRequest(
    channel: OutboundNotifyChannelConfig,
    message: OutboundNotifyMessage,
    nowMs: number,
  ):
    | {
        readonly ok: true;
        readonly url: string;
        readonly headers: Record<string, string>;
        readonly body: string;
      }
    | { readonly ok: false; readonly error: string } {
    const title = redactOutboundSummary(message.title, 80);
    const subtitle =
      message.subtitle !== undefined ? redactOutboundSummary(message.subtitle, 80) : undefined;
    const summary = redactOutboundSummary(message.summary, 120);
    const headers: Record<string, string> = {
      'Content-Type': 'application/json; charset=utf-8',
    };

    if (channel.kind === 'feishu') {
      const url = resolveEnvPlaceholder(channel.webhookUrl, this.env);
      if (url === undefined) {
        return { ok: false, error: '缺少飞书 webhookUrl' };
      }
      if (!/^https?:\/\//iu.test(url)) {
        return { ok: false, error: '飞书 webhookUrl 必须以 http:// 或 https:// 开头' };
      }
      const secret = resolveEnvPlaceholder(channel.secret, this.env);
      const cardTitle = formatFeishuCardTitle(title);
      const markdownBody = formatFeishuMarkdownLines(message, subtitle, summary);
      const payload: Record<string, unknown> = {
        msg_type: 'interactive',
        card: {
          config: {
            wide_screen_mode: true,
          },
          header: {
            template: feishuHeaderTemplate(message.severity),
            title: {
              tag: 'plain_text',
              content: cardTitle,
            },
          },
          elements: [
            {
              tag: 'markdown',
              content: markdownBody,
            },
            {
              tag: 'note',
              elements: [
                {
                  tag: 'plain_text',
                  content: 'Vigil 离桌值守 · 已自动脱敏密钥与源码',
                },
              ],
            },
          ],
        },
      };
      if (secret !== undefined) {
        const timestamp = String(Math.floor(nowMs / 1000));
        const sign = createHmac('sha256', `${timestamp}\n${secret}`).update('').digest('base64');
        payload['timestamp'] = timestamp;
        payload['sign'] = sign;
      }
      return { ok: true, url, headers, body: JSON.stringify(payload) };
    }

    if (channel.kind === 'wecom') {
      const url = resolveEnvPlaceholder(channel.webhookUrl, this.env);
      if (url === undefined) {
        return { ok: false, error: '缺少企业微信 webhookUrl' };
      }
      if (!/^https?:\/\//iu.test(url)) {
        return { ok: false, error: '企业微信 webhookUrl 必须以 http:// 或 https:// 开头' };
      }
      const content = formatWecomMarkdown(message, title, subtitle, summary);
      const payload = {
        msgtype: 'markdown',
        markdown: {
          content,
        },
      };
      return { ok: true, url, headers, body: JSON.stringify(payload) };
    }

    // dingtalk
    const rawUrl = resolveEnvPlaceholder(channel.webhookUrl, this.env);
    if (rawUrl === undefined) {
      return { ok: false, error: '缺少钉钉 webhookUrl' };
    }
    if (!/^https?:\/\//iu.test(rawUrl)) {
      return { ok: false, error: '钉钉 webhookUrl 必须以 http:// 或 https:// 开头' };
    }
    const secret = resolveEnvPlaceholder(channel.secret, this.env);
    const url =
      secret !== undefined ? formatDingtalkSignedUrl(rawUrl, secret, nowMs) : rawUrl;
    const markdown = formatDingtalkMarkdown(message, title, subtitle, summary);
    const payload = {
      msgtype: 'markdown',
      markdown,
    };
    return { ok: true, url, headers, body: JSON.stringify(payload) };
  }

  private validateChannelResponse(
    kind: OutboundNotifyChannelConfig['kind'],
    httpOk: boolean,
    statusCode: number,
    parsedBody: Record<string, unknown> | undefined,
  ): string | undefined {
    if (!httpOk) {
      return `HTTP ${statusCode}`;
    }
    if (parsedBody === undefined) {
      return undefined;
    }
    if (kind === 'feishu') {
      const code = parsedBody['code'];
      const statusCodeField = parsedBody['StatusCode'];
      if (typeof code === 'number' && code !== 0) {
        return formatFeishuError(code, parsedBody['msg']);
      }
      if (typeof statusCodeField === 'number' && statusCodeField !== 0) {
        return formatFeishuError(statusCodeField, parsedBody['StatusMessage']);
      }
    } else if (kind === 'wecom') {
      const errcode = parsedBody['errcode'];
      if (typeof errcode === 'number' && errcode !== 0) {
        return formatWecomError(errcode, parsedBody['errmsg']);
      }
    } else if (kind === 'dingtalk') {
      const errcode = parsedBody['errcode'];
      if (typeof errcode === 'number' && errcode !== 0) {
        return formatDingtalkError(errcode, parsedBody['errmsg']);
      }
    }
    return undefined;
  }
}
