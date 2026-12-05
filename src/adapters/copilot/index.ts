// ============================================================================
// GitHub Copilot CLI (`copilot`) 入站适配器门面
// ============================================================================

import { readFile } from 'node:fs/promises';

import type { DiscoveredSession } from '../../domain/types.js';
import type { EventIngestionPort, IngestedSessionData } from '../../ports/index.js';
import {
  CopilotLiveTailer,
  type CopilotLiveTailerOptions,
} from './live-tailer.js';
import {
  COPILOT_AGENT_TYPE,
  CopilotSessionParser,
  inspectCopilotSourcePath,
  parseCopilotSession,
  type CopilotFeedResult,
  type CopilotParserOptions,
  type CopilotSessionParserConfig,
} from './parser.js';
import {
  collectCopilotSessionFiles,
  defaultCopilotRoot,
  defaultCopilotSessionStateDir,
  discoverCopilotSessions,
  isCopilotSessionFileName,
  type DiscoverCopilotSessionsOptions,
} from './session-discovery.js';

export {
  COPILOT_AGENT_TYPE,
  CopilotSessionParser,
  inspectCopilotSourcePath,
  parseCopilotSession,
  type CopilotFeedResult,
  type CopilotParserOptions,
  type CopilotSessionParserConfig,
};

export {
  collectCopilotSessionFiles,
  defaultCopilotRoot,
  defaultCopilotSessionStateDir,
  discoverCopilotSessions,
  isCopilotSessionFileName,
  type DiscoverCopilotSessionsOptions,
};

export { CopilotLiveTailer, type CopilotLiveTailerOptions };

export interface CopilotAdapterOptions extends CopilotParserOptions {
  copilotRoot?: string;
  sessionStateDir?: string;
}

export class CopilotAdapter implements EventIngestionPort {
  readonly agentType = COPILOT_AGENT_TYPE;

  private readonly options: CopilotAdapterOptions;

  constructor(options?: CopilotAdapterOptions) {
    this.options = { ...options };
  }

  async ingestFromSource(sourcePath: string): Promise<IngestedSessionData> {
    let buffer: Buffer;
    try {
      buffer = await readFile(sourcePath);
    } catch (error) {
      throw new Error(`读取 Copilot CLI 会话文件失败（${sourcePath}）: ${(error as Error).message}`);
    }
    return parseCopilotSession(buffer, sourcePath, this.options);
  }

  async discoverSessions(options?: { limit?: number }): Promise<readonly DiscoveredSession[]> {
    return discoverCopilotSessions({
      ...(this.options.copilotRoot !== undefined ? { copilotRoot: this.options.copilotRoot } : {}),
      ...(this.options.sessionStateDir !== undefined
        ? { sessionStateDir: this.options.sessionStateDir }
        : {}),
      ...(options?.limit !== undefined ? { limit: options.limit } : {}),
    });
  }
}
