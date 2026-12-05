// ============================================================================
// WorkBuddy 入站适配器门面
// ============================================================================

import { readFile } from 'node:fs/promises';

import type { DiscoveredSession } from '../../domain/types.js';
import type { EventIngestionPort, IngestedSessionData } from '../../ports/index.js';
import {
  defaultWorkBuddyProjectsDir,
  defaultWorkBuddyRoot,
  readWorkBuddySessions,
  type WorkBuddyDbReaderOptions,
  type WorkBuddyDbSessionMeta,
} from './db-reader.js';
import {
  WorkBuddyLiveTailer,
  type WorkBuddyLiveTailerOptions,
} from './live-tailer.js';
import {
  inspectWorkBuddySourcePath,
  parseWorkBuddySessionJsonl,
  WORKBUDDY_AGENT_TYPE,
  WorkBuddySessionParser,
  type WorkBuddyFeedResult,
  type WorkBuddyParserOptions,
  type WorkBuddySessionParserConfig,
} from './parser.js';
import {
  discoverWorkBuddySessions,
  type DiscoverWorkBuddySessionsOptions,
} from './session-discovery.js';

export {
  defaultWorkBuddyProjectsDir,
  defaultWorkBuddyRoot,
  readWorkBuddySessions,
  type WorkBuddyDbReaderOptions,
  type WorkBuddyDbSessionMeta,
};

export {
  inspectWorkBuddySourcePath,
  parseWorkBuddySessionJsonl,
  WORKBUDDY_AGENT_TYPE,
  WorkBuddySessionParser,
  type WorkBuddyFeedResult,
  type WorkBuddyParserOptions,
  type WorkBuddySessionParserConfig,
};

export {
  discoverWorkBuddySessions,
  type DiscoverWorkBuddySessionsOptions,
};

export { WorkBuddyLiveTailer, type WorkBuddyLiveTailerOptions };

export interface WorkBuddyAdapterOptions extends WorkBuddyParserOptions {
  workBuddyRoot?: string;
  projectsDir?: string;
}

export class WorkBuddyAdapter implements EventIngestionPort {
  readonly agentType = WORKBUDDY_AGENT_TYPE;

  private readonly options: WorkBuddyAdapterOptions;

  constructor(options?: WorkBuddyAdapterOptions) {
    this.options = { ...options };
  }

  async ingestFromSource(sourcePath: string): Promise<IngestedSessionData> {
    let content: string;
    try {
      content = await readFile(sourcePath, 'utf8');
    } catch (error) {
      throw new Error(`读取 WorkBuddy 会话文件失败（${sourcePath}）: ${(error as Error).message}`);
    }

    let initialCwd = this.options.initialCwd;
    if (initialCwd === undefined && this.options.workBuddyRoot !== undefined) {
      const pathInfo = inspectWorkBuddySourcePath(sourcePath);
      const dbSessions = readWorkBuddySessions({ workBuddyRoot: this.options.workBuddyRoot });
      const dbMeta =
        dbSessions.get(pathInfo.sessionId) ??
        (pathInfo.parentSession !== undefined
          ? dbSessions.get(pathInfo.parentSession)
          : undefined);
      initialCwd = dbMeta?.cwd;
    }

    return parseWorkBuddySessionJsonl(content, sourcePath, {
      ...this.options,
      ...(initialCwd !== undefined ? { initialCwd } : {}),
    });
  }

  async discoverSessions(options?: { limit?: number }): Promise<readonly DiscoveredSession[]> {
    return discoverWorkBuddySessions({
      ...(this.options.workBuddyRoot !== undefined
        ? { workBuddyRoot: this.options.workBuddyRoot }
        : {}),
      ...(this.options.projectsDir !== undefined
        ? { projectsDir: this.options.projectsDir }
        : {}),
      ...(options?.limit !== undefined ? { limit: options.limit } : {}),
    });
  }
}
