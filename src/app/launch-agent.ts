// ============================================================================
// macOS launchd LaunchAgent 管理（com.agentpulse.daemon）
//
// 让 AgentPulse Daemon 随登录自启、崩溃 3 秒内自动拉起，并通过
// ProcessType=Interactive 避免 macOS App Nap 休眠杀进程。
// ============================================================================

import { execFile } from 'node:child_process';
import { mkdir, rename, unlink, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import { defaultDaemonStdLogPath } from '../adapters/trace-recorder/index.js';

const execFileAsync = promisify(execFile);

export const LAUNCH_AGENT_LABEL = 'com.agentpulse.daemon';
export const DEFAULT_LAUNCH_AGENT_LOG_PATH = defaultDaemonStdLogPath();

export interface RenderLaunchAgentPlistOptions {
  readonly nodePath: string;
  readonly cliPath: string;
  readonly workingDirectory: string;
  readonly logPath?: string;
  readonly homeDir?: string;
  readonly pathEnv?: string;
}

export interface InstallLaunchAgentOptions {
  readonly uninstall?: boolean;
  readonly plistPath?: string;
  readonly nodePath?: string;
  readonly cliPath?: string;
  readonly workingDirectory?: string;
  readonly logPath?: string;
  readonly load?: boolean;
}

export type InstallLaunchAgentResult =
  | {
      readonly action: 'installed';
      readonly plistPath: string;
      readonly nodePath: string;
      readonly cliPath: string;
      readonly loaded: boolean;
    }
  | {
      readonly action: 'uninstalled';
      readonly plistPath: string;
      readonly loaded: false;
    };

export function defaultLaunchAgentPlistPath(homeDir = homedir()): string {
  return join(homeDir, 'Library', 'LaunchAgents', `${LAUNCH_AGENT_LABEL}.plist`);
}

function escapeXml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;');
}

function defaultPathEnv(nodePath: string): string {
  const entries = [
    dirname(nodePath),
    '/opt/homebrew/bin',
    '/usr/local/bin',
    '/usr/bin',
    '/bin',
    '/usr/sbin',
    '/sbin',
  ].filter((entry) => entry.length > 0);
  return Array.from(new Set(entries)).join(':');
}

/**
 * 生成 macOS launchd LaunchAgent plist XML。
 * 纯函数、无 I/O，对所有插值字段执行完整 XML 转义。
 */
export function renderLaunchAgentPlist(options: RenderLaunchAgentPlistOptions): string {
  const logPath = options.logPath ?? DEFAULT_LAUNCH_AGENT_LOG_PATH;
  const homeDir = options.homeDir ?? homedir();
  const pathEnv = options.pathEnv ?? defaultPathEnv(options.nodePath);

  const programArgs = [
    options.nodePath,
    '--max-old-space-size=384',
    '--max-semi-space-size=8',
    '--expose-gc',
    options.cliPath,
    'daemon',
    '--llm',
    'auto',
  ]
    .map((arg) => `      <string>${escapeXml(arg)}</string>`)
    .join('\n');

  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    '  <dict>',
    '    <key>Label</key>',
    `    <string>${escapeXml(LAUNCH_AGENT_LABEL)}</string>`,
    '    <key>ProgramArguments</key>',
    '    <array>',
    programArgs,
    '    </array>',
    '    <key>WorkingDirectory</key>',
    `    <string>${escapeXml(options.workingDirectory)}</string>`,
    '    <key>RunAtLoad</key>',
    '    <true/>',
    '    <key>KeepAlive</key>',
    '    <true/>',
    '    <key>ThrottleInterval</key>',
    '    <integer>3</integer>',
    '    <key>ProcessType</key>',
    '    <string>Interactive</string>',
    '    <key>StandardOutPath</key>',
    `    <string>${escapeXml(logPath)}</string>`,
    '    <key>StandardErrorPath</key>',
    `    <string>${escapeXml(logPath)}</string>`,
    '    <key>EnvironmentVariables</key>',
    '    <dict>',
    '      <key>HOME</key>',
    `      <string>${escapeXml(homeDir)}</string>`,
    '      <key>PATH</key>',
    `      <string>${escapeXml(pathEnv)}</string>`,
    '    </dict>',
    '  </dict>',
    '</plist>',
    '',
  ].join('\n');
}

function defaultCliDistPath(): string {
  return resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', 'dist', 'app', 'cli.js');
}

function currentUid(): number {
  return typeof process.getuid === 'function' ? process.getuid() : 0;
}

async function writeTextAtomically(filePath: string, content: string): Promise<void> {
  const tmpPath = `${filePath}.tmp-${process.pid}-${Date.now()}`;
  await mkdir(dirname(filePath), { recursive: true });
  await writeFile(tmpPath, content, 'utf8');
  try {
    await rename(tmpPath, filePath);
  } catch (error) {
    await unlink(tmpPath).catch(() => undefined);
    throw error;
  }
}

async function runLaunchctl(args: readonly string[]): Promise<void> {
  await execFileAsync('launchctl', [...args]);
}

/**
 * 安装或卸载 macOS LaunchAgent（com.agentpulse.daemon）。
 * 传入 `load: false` 时仅读写 plist 文件，不调用 `launchctl`（适用于测试）。
 */
export async function installLaunchAgent(
  options: InstallLaunchAgentOptions = {},
): Promise<InstallLaunchAgentResult> {
  const plistPath = options.plistPath ?? defaultLaunchAgentPlistPath();
  const nodePath = options.nodePath ?? process.execPath;
  const cliPath = options.cliPath ?? defaultCliDistPath();
  const workingDirectory = options.workingDirectory ?? resolve(dirname(cliPath), '..', '..');
  const logPath = options.logPath ?? DEFAULT_LAUNCH_AGENT_LOG_PATH;
  const shouldLoad = options.load !== false && process.platform === 'darwin';
  const domain = `gui/${currentUid()}`;

  if (options.uninstall === true) {
    if (shouldLoad) {
      await runLaunchctl(['bootout', domain, plistPath]).catch(() => undefined);
    }
    await unlink(plistPath).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return;
      throw error;
    });
    return {
      action: 'uninstalled',
      plistPath,
      loaded: false,
    };
  }

  await mkdir(dirname(logPath), { recursive: true });
  const plistXml = renderLaunchAgentPlist({
    nodePath,
    cliPath,
    workingDirectory,
    logPath,
  });
  await writeTextAtomically(plistPath, plistXml);

  if (shouldLoad) {
    await runLaunchctl(['bootout', `${domain}/${LAUNCH_AGENT_LABEL}`]).catch(() => undefined);
    await runLaunchctl(['bootstrap', domain, plistPath]);
  }

  return {
    action: 'installed',
    plistPath,
    nodePath,
    cliPath,
    loaded: shouldLoad,
  };
}
