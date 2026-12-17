import { MulticaIssueResolver } from '../adapters/multica/issue-resolver.js';
import { multicaExternalTaskProvider } from '../adapters/multica/provider.js';
import { MulticaOrchestratorBridge } from '../adapters/orchestrator/multica-bridge.js';
import { registerExternalTaskProvider } from '../domain/external-task.js';
import type { ExternalTaskResolverPort, OrchestratorBridgePort } from '../ports/index.js';

export interface ExternalTaskProviderAssemblyOptions {
  readonly env?: NodeJS.ProcessEnv;
}

function isMulticaAdapterDisabled(env: NodeJS.ProcessEnv): boolean {
  return env['VIGIL_DISABLE_MULTICA_ADAPTER'] === '1';
}

/**
 * 幂等注册默认内置外部任务解析器（Assembly Root）。
 * 除非 `env['VIGIL_DISABLE_MULTICA_ADAPTER'] === '1'`，注册 `multicaExternalTaskProvider`。
 */
export function registerDefaultExternalTaskProviders(
  options?: ExternalTaskProviderAssemblyOptions,
): void {
  const env = options?.env ?? process.env;
  if (!isMulticaAdapterDisabled(env)) {
    registerExternalTaskProvider(multicaExternalTaskProvider);
  }
}

/**
 * 创建默认外部任务只读解析器列表。
 */
export function createDefaultExternalTaskResolvers(
  options?: ExternalTaskProviderAssemblyOptions,
): readonly ExternalTaskResolverPort[] {
  const env = options?.env ?? process.env;
  if (isMulticaAdapterDisabled(env)) {
    return [];
  }
  return [new MulticaIssueResolver()];
}

/**
 * 创建默认无窗编排器回写桥接列表。
 */
export function createDefaultOrchestratorBridges(
  options?: ExternalTaskProviderAssemblyOptions,
): readonly OrchestratorBridgePort[] {
  const env = options?.env ?? process.env;
  if (isMulticaAdapterDisabled(env)) {
    return [];
  }
  return [new MulticaOrchestratorBridge()];
}
