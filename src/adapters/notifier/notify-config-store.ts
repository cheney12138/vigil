import { randomBytes } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

import {
  DEFAULT_REMOTE_NOTIFY_CONFIG,
  isMaskedSecretPlaceholder,
  sanitizeRemoteNotifyConfig,
  type DingtalkStreamConfig,
  type OutboundNotifyChannelConfig,
  type RemoteNotifyConfig,
} from '../../domain/remote-notify.js';
import type { RemoteNotifyConfigStorePort } from '../../ports/notifier.js';

const ENV_PLACEHOLDER_EXACT_RE = /^\$\{([A-Za-z_][A-Za-z0-9_]*)\}$/u;
const ENV_PLACEHOLDER_GLOBAL_RE = /\$\{([A-Za-z_][A-Za-z0-9_]*)\}/gu;

export interface FileRemoteNotifyConfigStoreOptions {
  readonly configPath?: string;
  readonly homeDir?: string;
}

export function defaultNotifyConfigPath(homeDir?: string): string {
  return join(homeDir ?? homedir(), '.agentpulse', 'notify-config.json');
}

/**
 * 展开 `${VAR_NAME}` 环境变量占位符；未定义时安全回退为 `undefined` 或空串，绝不抛异常。
 */
export function resolveEnvPlaceholder(
  value: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  if (typeof value !== 'string') {
    return undefined;
  }
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    return undefined;
  }
  const exactMatch = ENV_PLACEHOLDER_EXACT_RE.exec(trimmed);
  if (exactMatch !== null) {
    const varName = exactMatch[1];
    if (varName === undefined) {
      return undefined;
    }
    const resolved = env[varName];
    if (typeof resolved !== 'string' || resolved.trim().length === 0) {
      return undefined;
    }
    return resolved.trim();
  }
  if (!trimmed.includes('${')) {
    return trimmed;
  }
  const expanded = trimmed.replace(ENV_PLACEHOLDER_GLOBAL_RE, (_match, varName: string) => {
    const resolved = env[varName];
    return typeof resolved === 'string' ? resolved : '';
  });
  return expanded.trim().length > 0 ? expanded.trim() : undefined;
}

function mergeChannelSecrets(
  incoming: OutboundNotifyChannelConfig,
  existing: OutboundNotifyChannelConfig | undefined,
): OutboundNotifyChannelConfig {
  const secret = isMaskedSecretPlaceholder(incoming.secret)
    ? existing?.secret
    : incoming.secret;

  const { secret: _omitSecret, ...rest } = incoming;
  return {
    ...rest,
    ...(secret !== undefined ? { secret } : {}),
  };
}

function mergeDingtalkStreamSecret(
  incoming: DingtalkStreamConfig | undefined,
  existing: DingtalkStreamConfig | undefined,
): DingtalkStreamConfig | undefined {
  if (incoming === undefined) {
    return existing;
  }
  const clientSecret = isMaskedSecretPlaceholder(incoming.clientSecret)
    ? existing?.clientSecret
    : incoming.clientSecret;
  const { clientSecret: _omitSecret, ...rest } = incoming;
  return {
    ...rest,
    ...(clientSecret !== undefined ? { clientSecret } : {}),
  };
}

/**
 * 基于本地 JSON 文件（0o600 原子写入）的远程通知配置持久化适配器。
 */
export class FileRemoteNotifyConfigStore implements RemoteNotifyConfigStorePort {
  readonly filePath: string;

  constructor(options: FileRemoteNotifyConfigStoreOptions = {}) {
    this.filePath = options.configPath ?? defaultNotifyConfigPath(options.homeDir);
  }

  load(): RemoteNotifyConfig {
    try {
      if (!existsSync(this.filePath)) {
        return sanitizeRemoteNotifyConfig(DEFAULT_REMOTE_NOTIFY_CONFIG);
      }
      const raw = readFileSync(this.filePath, 'utf8');
      const parsed = JSON.parse(raw) as unknown;
      return sanitizeRemoteNotifyConfig(parsed);
    } catch {
      return sanitizeRemoteNotifyConfig(DEFAULT_REMOTE_NOTIFY_CONFIG);
    }
  }

  save(next: RemoteNotifyConfig): RemoteNotifyConfig {
    const existing = this.load();
    const existingById = new Map<string, OutboundNotifyChannelConfig>();
    for (const channel of existing.channels) {
      existingById.set(channel.id, channel);
    }

    const mergedChannels = Array.isArray(next.channels)
      ? next.channels.map((channel) => mergeChannelSecrets(channel, existingById.get(channel.id)))
      : [];
    const mergedDingtalkStream = mergeDingtalkStreamSecret(
      next.dingtalkStream,
      existing.dingtalkStream,
    );

    const normalized = sanitizeRemoteNotifyConfig({
      ...next,
      channels: mergedChannels,
      ...(mergedDingtalkStream !== undefined ? { dingtalkStream: mergedDingtalkStream } : {}),
    });

    const dir = dirname(this.filePath);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const tmpPath = `${this.filePath}.tmp.${process.pid}.${randomBytes(4).toString('hex')}`;
    const payload = `${JSON.stringify(normalized, null, 2)}\n`;

    try {
      writeFileSync(tmpPath, payload, { encoding: 'utf8', mode: 0o600 });
      try {
        chmodSync(tmpPath, 0o600);
      } catch {
        /* 平台不支持时忽略 */
      }
      renameSync(tmpPath, this.filePath);
      try {
        chmodSync(this.filePath, 0o600);
      } catch {
        /* 平台不支持时忽略 */
      }
    } catch (error) {
      try {
        rmSync(tmpPath, { force: true });
      } catch {
        /* 清理临时文件失败可忽略 */
      }
      throw error;
    }

    return normalized;
  }
}
