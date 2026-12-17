// ============================================================================
// DeepSeek Harness (`dsh`) Hook 入口与原子安装器（复用 Claude Code 兼容 Hook 协议）
//
// 1. 配置文件路径固定为 `$DSH_HOME/hooks.json` 或 `~/.dsh/hooks.json`
//    （注意：`~/.dsh` 本身是目录，严禁直接把配置文件写到 `~/.dsh`）；
// 2. 安装/卸载仅增删包含 `'hook dsh'` / `'vigil-dsh-hook'` 的条目，
//    原样保留 JSONC 注释/尾逗号、dotfiles 软链接及第三方 hooks。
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

export const DSH_HOOK_AGENT_TYPE = 'dsh';

const HOOK_MARKER_SUBSTRINGS: readonly string[] = ['hook dsh', 'vigil-dsh-hook'];

export function defaultDshRootDir(
  homeDir = homedir(),
  env: NodeJS.ProcessEnv = process.env,
): string {
  const fromEnv = env['DSH_HOME']?.trim();
  if (fromEnv !== undefined && fromEnv.length > 0) {
    return fromEnv;
  }
  return join(homeDir, '.dsh');
}

export function defaultDshHooksPath(dshRoot?: string): string {
  return join(dshRoot ?? defaultDshRootDir(), 'hooks.json');
}

const DSH_HOOK_PROFILE: ClaudeCompatibleHookProfile = {
  agentType: DSH_HOOK_AGENT_TYPE,
  displayName: 'DeepSeek Harness',
  hookSubcommand: 'dsh',
  markers: HOOK_MARKER_SUBSTRINGS,
  defaultSettingsPath: () => defaultDshHooksPath(),
};

export type DshHookDeps = ClaudeHookDeps;
export type DshHookResult = ClaudeHookResult;

export interface InstallDshHookOptions {
  readonly settingsPath?: string;
  readonly hooksPath?: string;
  readonly dshRoot?: string;
  readonly cliDistPath?: string;
  readonly uninstall?: boolean;
  readonly nodeExecutable?: string;
}

export interface InstallDshHookResult extends InstallClaudeHookResult {
  readonly hooksPath: string;
}

export async function handleDshHook(
  payload: unknown,
  deps: DshHookDeps = {},
): Promise<DshHookResult> {
  registerDefaultExternalTaskProviders(deps.env === undefined ? undefined : { env: deps.env });
  return handleClaudeCompatibleHook(payload, deps, DSH_HOOK_PROFILE);
}

export function isDshHookInstalled(
  options: {
    readonly settingsPath?: string;
    readonly hooksPath?: string;
    readonly dshRoot?: string;
  } = {},
): boolean {
  const settingsPath =
    options.settingsPath ?? options.hooksPath ?? defaultDshHooksPath(options.dshRoot);
  return isClaudeCompatibleHookInstalled({ settingsPath }, DSH_HOOK_PROFILE);
}

export async function installDshHook(
  options: InstallDshHookOptions = {},
): Promise<InstallDshHookResult> {
  const settingsPath =
    options.settingsPath ?? options.hooksPath ?? defaultDshHooksPath(options.dshRoot);
  const result = await installClaudeCompatibleHook(
    {
      settingsPath,
      ...(options.cliDistPath === undefined ? {} : { cliDistPath: options.cliDistPath }),
      ...(options.uninstall === undefined ? {} : { uninstall: options.uninstall }),
      ...(options.nodeExecutable === undefined ? {} : { nodeExecutable: options.nodeExecutable }),
    },
    DSH_HOOK_PROFILE,
  );
  return {
    ...result,
    hooksPath: result.settingsPath,
  };
}
