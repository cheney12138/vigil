// ============================================================================
// Antigravity Keepalive Sidecar Installer & Status Detector
//
// 安全边界：
// - 仅管理 `~/.gemini/config/plugins/vigil-keepalive/` 目录；
// - 严禁读取或修改 `~/.gemini/config/config.json`；
// - 卸载与覆写前必须校验 `plugin.json` 中 `name === 'vigil-keepalive'`，绝不误删外部目录；
// - 安装时将 `sidecar.json` 的 `"command": "node"` 替换为绝对 Node 可执行路径，
//   确保 macOS GUI 版 Antigravity 在缺失 nvm/homebrew PATH 时也能稳定拉起 sidecar。
// ============================================================================

import { existsSync, readFileSync } from 'node:fs';
import { readFile, rm } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import type { CacheKeepaliveSidecarStatus } from '../../domain/types.js';
import { writeTextFileAtomicSync } from '../shared/surgical-config-editor.js';
import { readSidecarHeartbeatSync } from './fs-keepalive-store.js';

export const AGY_KEEPALIVE_PLUGIN_NAME = 'vigil-keepalive';
export const AGY_KEEPALIVE_HEARTBEAT_MAX_AGE_MS = 30_000;
const AGY_KEEPALIVE_CLOCK_SKEW_MS = 5_000;

export interface DetectAgyKeepaliveSidecarStatusOptions {
  readonly homeDir?: string;
  readonly baseDir?: string;
  readonly targetDir?: string;
  readonly nowMs?: number;
  readonly heartbeatMaxAgeMs?: number;
}

export interface AgyKeepaliveSidecarStatusResult {
  readonly status: CacheKeepaliveSidecarStatus;
  readonly targetDir: string;
  readonly installed: boolean;
  readonly heartbeatFresh: boolean;
  readonly agentapiAvailable: boolean;
  readonly hasLsAddress: boolean;
}

export interface InstallAgyKeepaliveSidecarOptions {
  readonly sourceDir?: string;
  readonly targetDir?: string;
  readonly homeDir?: string;
  readonly nodeExecutable?: string;
  readonly uninstall?: boolean;
}

export interface InstallAgyKeepaliveSidecarResult {
  readonly sourceDir: string;
  readonly targetDir: string;
  readonly installed: boolean;
  readonly changed: boolean;
}

export function defaultAgyKeepaliveSourceDir(): string {
  return fileURLToPath(new URL('../../../extensions/antigravity-keepalive', import.meta.url));
}

export function defaultAgyKeepaliveTargetDir(homeDir = homedir()): string {
  return join(homeDir, '.gemini', 'config', 'plugins', AGY_KEEPALIVE_PLUGIN_NAME);
}

export function defaultAgyKeepaliveOptOutPath(homeDir = homedir()): string {
  return join(homeDir, '.agentpulse', 'keepalive-sidecar.optout');
}

export function isAgyKeepaliveSidecarOptedOutSync(homeDir = homedir()): boolean {
  return existsSync(defaultAgyKeepaliveOptOutPath(homeDir));
}

function readPluginNameSync(pluginDir: string): string | undefined {
  const manifestPath = join(pluginDir, 'plugin.json');
  try {
    const raw = readFileSync(manifestPath, 'utf8');
    const parsed = JSON.parse(raw) as unknown;
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      return undefined;
    }
    const name = (parsed as Record<string, unknown>)['name'];
    return typeof name === 'string' ? name : undefined;
  } catch {
    return undefined;
  }
}

function isVigilKeepalivePluginDirSync(targetDir: string): boolean {
  return readPluginNameSync(targetDir) === AGY_KEEPALIVE_PLUGIN_NAME;
}

/**
 * Detects installation & live liveness status of the Vigil Antigravity keepalive sidecar
 * without ever reading or modifying `~/.gemini/config/config.json`.
 */
export function detectAgyKeepaliveSidecarStatus(
  options: DetectAgyKeepaliveSidecarStatusOptions = {},
): AgyKeepaliveSidecarStatusResult {
  const homeDir = options.homeDir ?? homedir();
  const targetDir = options.targetDir ?? defaultAgyKeepaliveTargetDir(homeDir);
  const nowMs = options.nowMs ?? Date.now();
  const heartbeatMaxAgeMs =
    options.heartbeatMaxAgeMs !== undefined &&
    Number.isFinite(options.heartbeatMaxAgeMs) &&
    options.heartbeatMaxAgeMs > 0
      ? options.heartbeatMaxAgeMs
      : AGY_KEEPALIVE_HEARTBEAT_MAX_AGE_MS;

  const installed = isVigilKeepalivePluginDirSync(targetDir);
  if (!installed) {
    const geminiConfigExists = existsSync(join(homeDir, '.gemini', 'config'));
    return {
      status: geminiConfigExists ? 'not_installed' : 'not_applicable',
      targetDir,
      installed: false,
      heartbeatFresh: false,
      agentapiAvailable: false,
      hasLsAddress: false,
    };
  }

  const heartbeat = readSidecarHeartbeatSync({
    homeDir,
    ...(options.baseDir === undefined ? {} : { dataDir: options.baseDir }),
  });
  const ageMs = heartbeat !== undefined ? nowMs - heartbeat.updatedAt : Number.POSITIVE_INFINITY;
  const heartbeatFresh =
    heartbeat !== undefined && ageMs >= -AGY_KEEPALIVE_CLOCK_SKEW_MS && ageMs <= heartbeatMaxAgeMs;
  const agentapiAvailable = heartbeat?.agentapiAvailable === true;
  const hasLsAddress = heartbeat?.hasLsAddress === true;
  const running = heartbeatFresh && agentapiAvailable && hasLsAddress;

  return {
    status: running ? 'running' : 'installed_inactive',
    targetDir,
    installed: true,
    heartbeatFresh,
    agentapiAvailable,
    hasLsAddress,
  };
}

function buildSidecarManifest(rawManifest: string, nodeExecutable: string): string {
  const parsed = JSON.parse(rawManifest) as unknown;
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error('Invalid sidecar.json manifest: expected JSON object');
  }
  const obj: Record<string, unknown> = { ...(parsed as Record<string, unknown>) };
  obj['command'] = nodeExecutable;
  return `${JSON.stringify(obj, null, 2)}\n`;
}

function writeFileIfChangedSync(filePath: string, content: string, existing: string | undefined): boolean {
  if (existing === content) {
    return false;
  }
  writeTextFileAtomicSync(filePath, content, {
    defaultMode: 0o644,
    dirMode: 0o755,
  });
  return true;
}

/**
 * Idempotently installs, upgrades, or safely uninstalls the Vigil Antigravity keepalive sidecar
 * under `~/.gemini/config/plugins/vigil-keepalive/` without touching `config.json`.
 */
export async function installAgyKeepaliveSidecar(
  options: InstallAgyKeepaliveSidecarOptions = {},
): Promise<InstallAgyKeepaliveSidecarResult> {
  const homeDir = options.homeDir ?? homedir();
  const sourceDir = options.sourceDir ?? defaultAgyKeepaliveSourceDir();
  const targetDir = options.targetDir ?? defaultAgyKeepaliveTargetDir(homeDir);

  const optOutPath = defaultAgyKeepaliveOptOutPath(homeDir);

  if (options.uninstall === true) {
    if (!existsSync(targetDir)) {
      try {
        writeTextFileAtomicSync(optOutPath, '1\n');
      } catch {
        // fail-open
      }
      return { sourceDir, targetDir, installed: false, changed: false };
    }
    if (!isVigilKeepalivePluginDirSync(targetDir)) {
      throw new Error(
        `Refusing to remove ${targetDir}: plugin.json missing or name !== "${AGY_KEEPALIVE_PLUGIN_NAME}"`,
      );
    }
    await rm(targetDir, { recursive: true, force: true });
    try {
      writeTextFileAtomicSync(optOutPath, '1\n');
    } catch {
      // fail-open
    }
    return { sourceDir, targetDir, installed: false, changed: true };
  }

  if (existsSync(targetDir)) {
    const existingManifestPath = join(targetDir, 'plugin.json');
    if (existsSync(existingManifestPath) && !isVigilKeepalivePluginDirSync(targetDir)) {
      throw new Error(
        `Refusing to overwrite ${targetDir}: existing plugin.json name !== "${AGY_KEEPALIVE_PLUGIN_NAME}"`,
      );
    }
  }

  const nodeExecutable =
    options.nodeExecutable !== undefined && options.nodeExecutable.trim().length > 0
      ? options.nodeExecutable.trim()
      : process.execPath;

  const pluginJsonContent = await readFile(join(sourceDir, 'plugin.json'), 'utf8');
  const scriptContent = await readFile(
    join(sourceDir, 'sidecars', 'keepalive', 'keepalive-sidecar.mjs'),
    'utf8',
  );
  const sidecarJsonRaw = await readFile(
    join(sourceDir, 'sidecars', 'keepalive', 'sidecar.json'),
    'utf8',
  );
  const sidecarJsonContent = buildSidecarManifest(sidecarJsonRaw, nodeExecutable);
  const readmeContent = await readFile(join(sourceDir, 'README.md'), 'utf8').catch(() => undefined);

  const plannedWrites: Array<{ readonly relPath: string; readonly content: string }> = [
    { relPath: 'plugin.json', content: pluginJsonContent },
    ...(readmeContent === undefined ? [] : [{ relPath: 'README.md', content: readmeContent }]),
    { relPath: join('sidecars', 'keepalive', 'keepalive-sidecar.mjs'), content: scriptContent },
    { relPath: join('sidecars', 'keepalive', 'sidecar.json'), content: sidecarJsonContent },
  ];

  let changed = false;
  for (const item of plannedWrites) {
    const destPath = join(targetDir, item.relPath);
    const existing = await readFile(destPath, 'utf8').catch(() => undefined);
    if (writeFileIfChangedSync(destPath, item.content, existing)) {
      changed = true;
    }
  }

  await rm(optOutPath, { force: true }).catch(() => undefined);

  return { sourceDir, targetDir, installed: true, changed };
}
