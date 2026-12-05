// ============================================================================
// Claude Code 入站适配器门面
// ============================================================================

import { readFile } from 'node:fs/promises';

import type { DiscoveredSession } from '../../domain/types.js';
import type { EventIngestionPort, IngestedSessionData } from '../../ports/index.js';
import {
  CLAUDE_CODE_AGENT_TYPE,
  ClaudeCodeSessionParser,
  parseClaudeSessionJsonl,
  type ClaudeCodeParserOptions,
} from './parser.js';
import {
  defaultClaudeProjectsDir,
  defaultClaudeRoot,
  discoverClaudeSessions,
} from './session-discovery.js';
import {
  ClaudeCodeLiveTailer,
  type ClaudeCodeLiveTailerOptions,
} from './live-tailer.js';

export {
  CLAUDE_CODE_AGENT_TYPE,
  ClaudeCodeSessionParser,
  parseClaudeSessionJsonl,
  type ClaudeCodeParserOptions,
};

export {
  defaultClaudeProjectsDir,
  defaultClaudeRoot,
  discoverClaudeSessions,
  type DiscoverClaudeSessionsOptions,
} from './session-discovery.js';

export { ClaudeCodeLiveTailer, type ClaudeCodeLiveTailerOptions };

export interface ClaudeCodeAdapterOptions extends ClaudeCodeParserOptions {
  claudeRoot?: string;
  projectsDir?: string;
}

export class ClaudeCodeAdapter implements EventIngestionPort {
  readonly agentType = CLAUDE_CODE_AGENT_TYPE;

  private readonly options: ClaudeCodeAdapterOptions;

  constructor(options?: ClaudeCodeAdapterOptions) {
    this.options = { ...options };
  }

  async ingestFromSource(sourcePath: string): Promise<IngestedSessionData> {
    let content: string;
    try {
      content = await readFile(sourcePath, 'utf8');
    } catch (error) {
      throw new Error(`读取 Claude Code 会话文件失败（${sourcePath}）: ${(error as Error).message}`);
    }
    return parseClaudeSessionJsonl(content, sourcePath, this.options);
  }

  async discoverSessions(options?: { limit?: number }): Promise<readonly DiscoveredSession[]> {
    return discoverClaudeSessions({
      ...(this.options.claudeRoot !== undefined ? { claudeRoot: this.options.claudeRoot } : {}),
      ...(this.options.projectsDir !== undefined
        ? { projectsDir: this.options.projectsDir }
        : {}),
      ...(options?.limit !== undefined ? { limit: options.limit } : {}),
    });
  }
}
