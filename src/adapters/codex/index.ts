// ============================================================================
// Codex CLI 入站适配器门面
// ============================================================================

import { readFile } from 'node:fs/promises';

import type { DiscoveredSession } from '../../domain/types.js';
import type { EventIngestionPort, IngestedSessionData } from '../../ports/index.js';
import {
  defaultCodexRoot,
  defaultCodexSessionsDir,
  readCodexParentEdges,
} from './db-reader.js';
import {
  CODEX_AGENT_TYPE,
  CodexRolloutParser,
  parseCodexRolloutJsonl,
  type CodexParserOptions,
} from './parser.js';
import { discoverCodexSessions } from './session-discovery.js';
import {
  CodexLiveTailer,
  type CodexLiveTailerOptions,
} from './live-tailer.js';

export {
  CODEX_AGENT_TYPE,
  CodexRolloutParser,
  parseCodexRolloutJsonl,
  type CodexParserOptions,
};

export {
  defaultCodexRoot,
  defaultCodexSessionsDir,
  readCodexDesktopThreads,
  readCodexParentEdges,
  readCodexSpawnEdges,
  type CodexDbReaderOptions,
  type CodexDesktopThreadOptions,
  type CodexDesktopThreadRecord,
} from './db-reader.js';

export {
  CODEX_APP_BUNDLE_ID,
  CODEX_APP_SESSION_PREFIX,
  CODEX_DESKTOP_TERMINAL_HINT,
  CodexAppServerBridge,
  defaultIsCodexDesktopRunning,
  resolveCodexBinary,
  toCodexAppSessionId,
  type CodexAppServerBridgeOptions,
  type CodexAppServerProcess,
  type CodexAppServerSpawnFn,
} from './app-server-bridge.js';

export { discoverCodexSessions, type DiscoverCodexSessionsOptions } from './session-discovery.js';

export { CodexLiveTailer, type CodexLiveTailerOptions };

export interface CodexAdapterOptions extends CodexParserOptions {
  codexRoot?: string;
  sessionsDir?: string;
}

export class CodexAdapter implements EventIngestionPort {
  readonly agentType = CODEX_AGENT_TYPE;

  private readonly options: CodexAdapterOptions;

  constructor(options?: CodexAdapterOptions) {
    this.options = { ...options };
  }

  async ingestFromSource(sourcePath: string): Promise<IngestedSessionData> {
    let content: string;
    try {
      content = await readFile(sourcePath, 'utf8');
    } catch (error) {
      throw new Error(`读取 Codex 会话文件失败（${sourcePath}）: ${(error as Error).message}`);
    }
    return parseCodexRolloutJsonl(content, sourcePath, this.options);
  }

  async discoverSessions(options?: { limit?: number }): Promise<readonly DiscoveredSession[]> {
    return discoverCodexSessions({
      ...(this.options.codexRoot !== undefined ? { codexRoot: this.options.codexRoot } : {}),
      ...(this.options.sessionsDir !== undefined
        ? { sessionsDir: this.options.sessionsDir }
        : {}),
      ...(options?.limit !== undefined ? { limit: options.limit } : {}),
    });
  }
}
