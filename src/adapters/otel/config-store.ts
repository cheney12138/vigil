import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

import { DEFAULT_OTLP_PORT } from '../../ports/live.js';

export interface OtelConfig {
  readonly enabled: boolean;
  readonly port: number;
}

const MIN_PORT = 1024;
const MAX_PORT = 65535;

export function defaultOtelConfigPath(homeDir?: string): string {
  return join(homeDir ?? homedir(), '.agentpulse', 'otel-config.json');
}

export function clampOtelPort(port: unknown, fallback = DEFAULT_OTLP_PORT): number {
  if (typeof port === 'number') {
    if (Number.isInteger(port) && port >= MIN_PORT && port <= MAX_PORT) {
      return port;
    }
    return fallback;
  }
  if (typeof port === 'string') {
    const trimmed = port.trim();
    if (/^\d+$/.test(trimmed)) {
      const parsed = Number(trimmed);
      if (Number.isInteger(parsed) && parsed >= MIN_PORT && parsed <= MAX_PORT) {
        return parsed;
      }
    }
  }
  return fallback;
}

function parseEnvBoolean(raw: string | undefined): boolean | undefined {
  if (raw === undefined) {
    return undefined;
  }
  const normalized = raw.trim().toLowerCase();
  if (normalized === '0' || normalized === 'false' || normalized === 'off') {
    return false;
  }
  if (normalized === '1' || normalized === 'true' || normalized === 'on') {
    return true;
  }
  return undefined;
}

export function loadOtelConfigSync(options?: {
  readonly configPath?: string;
  readonly env?: NodeJS.ProcessEnv;
}): OtelConfig {
  const targetPath = options?.configPath ?? defaultOtelConfigPath();
  const env = options?.env ?? process.env;

  let enabled = true;
  let port = DEFAULT_OTLP_PORT;

  try {
    const rawText = readFileSync(targetPath, 'utf8');
    const parsed: unknown = JSON.parse(rawText);
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
      const record = parsed as Record<string, unknown>;
      if (typeof record.enabled === 'boolean') {
        enabled = record.enabled;
      }
      port = clampOtelPort(record.port, port);
    }
  } catch {
    // Missing or corrupt config file gracefully falls back to defaults.
  }

  const envEnabled = parseEnvBoolean(env.VIGIL_OTLP_ENABLED);
  if (envEnabled !== undefined) {
    enabled = envEnabled;
  }

  if (env.VIGIL_OTLP_PORT !== undefined) {
    const envPort = clampOtelPort(env.VIGIL_OTLP_PORT, -1);
    if (envPort !== -1) {
      port = envPort;
    }
  }

  return { enabled, port };
}

export function saveOtelConfigSync(
  config: OtelConfig,
  options?: { readonly configPath?: string },
): void {
  const targetPath = options?.configPath ?? defaultOtelConfigPath();
  const dir = dirname(targetPath);
  mkdirSync(dir, { recursive: true, mode: 0o700 });

  const normalized: OtelConfig = {
    enabled: Boolean(config.enabled),
    port: clampOtelPort(config.port),
  };

  const tmpPath = `${targetPath}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
  const payload = `${JSON.stringify(normalized, null, 2)}\n`;

  try {
    writeFileSync(tmpPath, payload, { encoding: 'utf8', mode: 0o600 });
    renameSync(tmpPath, targetPath);
  } catch (err) {
    try {
      rmSync(tmpPath, { force: true });
    } catch {
      // Ignore cleanup failures.
    }
    throw err;
  }
}
