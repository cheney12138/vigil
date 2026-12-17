// ============================================================================
// WorkBuddy Hook 入口与原子安装器（复用 Claude Code 兼容 Hook 协议）
//
// 1. 配置文件路径遵循 `$WORKBUDDY_HOME/settings.json` 或 `~/.workbuddy/settings.json`；
// 2. 安装/卸载仅增删包含 `'hook workbuddy'` / `'vigil-workbuddy-hook'` 的条目，
//    原样保留 `codeisland-bridge --source workbuddy` 等第三方 hooks。
// ============================================================================

import { homedir } from 'node:os';
import { join } from 'node:path';

import {
  handleClaudeCompatibleHook,
  installClaudeCompatibleHook,
  isClaudeCompatibleHookInstalled,
  type ClaudeCompatibleHookProfile,
  type ClaudeHookDeps,
  type ClaudeHookResult,
  type InstallClaudeHookResult,
} from './claude-hook.js';
import { registerDefaultExternalTaskProviders } from './external-task-providers.js';

export const WORKBUDDY_HOOK_AGENT_TYPE = 'workbuddy';

const HOOK_MARKER_SUBSTRINGS: readonly string[] = ['hook workbuddy', 'vigil-workbuddy-hook'];

export function defaultWorkBuddyConfigDir(
  homeDir = homedir(),
  env: NodeJS.ProcessEnv = process.env,
): string {
  const fromEnv = env['WORKBUDDY_HOME']?.trim();
  if (fromEnv !== undefined && fromEnv.length > 0) {
    return fromEnv;
  }
  return join(homeDir, '.workbuddy');
}

export function defaultWorkBuddySettingsPath(workBuddyRoot?: string): string {
  return join(workBuddyRoot ?? defaultWorkBuddyConfigDir(), 'settings.json');
}

const WORKBUDDY_HOOK_PROFILE: ClaudeCompatibleHookProfile = {
  agentType: WORKBUDDY_HOOK_AGENT_TYPE,
  displayName: 'WorkBuddy',
  hookSubcommand: 'workbuddy',
  markers: HOOK_MARKER_SUBSTRINGS,
  defaultSettingsPath: () => defaultWorkBuddySettingsPath(),
};

export type WorkBuddyHookDeps = ClaudeHookDeps;
export type WorkBuddyHookResult = ClaudeHookResult;

export interface InstallWorkBuddyHookOptions {
  readonly settingsPath?: string;
  readonly workBuddyRoot?: string;
  readonly cliDistPath?: string;
  readonly uninstall?: boolean;
  readonly nodeExecutable?: string;
}

export type InstallWorkBuddyHookResult = InstallClaudeHookResult;

export async function handleWorkBuddyHook(
  payload: unknown,
  deps: WorkBuddyHookDeps = {},
): Promise<WorkBuddyHookResult> {
  registerDefaultExternalTaskProviders(deps.env === undefined ? undefined : { env: deps.env });
  return handleClaudeCompatibleHook(payload, deps, WORKBUDDY_HOOK_PROFILE);
}

export function isWorkBuddyHookInstalled(
  options: { readonly settingsPath?: string; readonly workBuddyRoot?: string } = {},
): boolean {
  return isClaudeCompatibleHookInstalled(
    {
      ...(options.settingsPath === undefined ? {} : { settingsPath: options.settingsPath }),
      ...(options.workBuddyRoot === undefined ? {} : { rootDir: options.workBuddyRoot }),
    },
    WORKBUDDY_HOOK_PROFILE,
  );
}

export async function installWorkBuddyHook(
  options: InstallWorkBuddyHookOptions = {},
): Promise<InstallWorkBuddyHookResult> {
  return installClaudeCompatibleHook(
    {
      ...(options.settingsPath === undefined ? {} : { settingsPath: options.settingsPath }),
      ...(options.workBuddyRoot === undefined ? {} : { rootDir: options.workBuddyRoot }),
      ...(options.cliDistPath === undefined ? {} : { cliDistPath: options.cliDistPath }),
      ...(options.uninstall === undefined ? {} : { uninstall: options.uninstall }),
      ...(options.nodeExecutable === undefined ? {} : { nodeExecutable: options.nodeExecutable }),
    },
    WORKBUDDY_HOOK_PROFILE,
  );
}
