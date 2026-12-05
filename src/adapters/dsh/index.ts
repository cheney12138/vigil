// ============================================================================
// DeepSeek Harness (`dsh`) 入站适配器门面
// ============================================================================

import { readFile } from 'node:fs/promises';

import type { DiscoveredSession } from '../../domain/types.js';
import type { EventIngestionPort, IngestedSessionData } from '../../ports/index.js';
import {
  DshLiveTailer,
  type DshLiveTailerOptions,
} from './live-tailer.js';
import {
  DSH_AGENT_TYPE,
  DshSessionParser,
  decodeDshSessionBuffer,
  decompressZstdBufferSync,
  inspectDshSourcePath,
  isDshZstdPath,
  parseDshSession,
  type DecodedDshBuffer,
  type DshFeedResult,
  type DshParserOptions,
  type DshSessionParserConfig,
} from './parser.js';
import {
  collectDshSessionFiles,
  defaultDshRoot,
  defaultDshSessionsDir,
  discoverDshSessions,
  isDshSessionFileName,
  type DiscoverDshSessionsOptions,
} from './session-discovery.js';

export {
  DSH_AGENT_TYPE,
  DshSessionParser,
  decodeDshSessionBuffer,
  decompressZstdBufferSync,
  inspectDshSourcePath,
  isDshZstdPath,
  parseDshSession,
  type DecodedDshBuffer,
  type DshFeedResult,
  type DshParserOptions,
  type DshSessionParserConfig,
};

export {
  collectDshSessionFiles,
  defaultDshRoot,
  defaultDshSessionsDir,
  discoverDshSessions,
  isDshSessionFileName,
  type DiscoverDshSessionsOptions,
};

export { DshLiveTailer, type DshLiveTailerOptions };

export interface DshAdapterOptions extends DshParserOptions {
  dshRoot?: string;
  sessionsDir?: string;
}

export class DshAdapter implements EventIngestionPort {
  readonly agentType = DSH_AGENT_TYPE;

  private readonly options: DshAdapterOptions;

  constructor(options?: DshAdapterOptions) {
    this.options = { ...options };
  }

  async ingestFromSource(sourcePath: string): Promise<IngestedSessionData> {
    let buffer: Buffer;
    try {
      buffer = await readFile(sourcePath);
    } catch (error) {
      throw new Error(`读取 DeepSeek Harness 会话文件失败（${sourcePath}）: ${(error as Error).message}`);
    }
    return parseDshSession(buffer, sourcePath, this.options);
  }

  async discoverSessions(options?: { limit?: number }): Promise<readonly DiscoveredSession[]> {
    return discoverDshSessions({
      ...(this.options.dshRoot !== undefined ? { dshRoot: this.options.dshRoot } : {}),
      ...(this.options.sessionsDir !== undefined
        ? { sessionsDir: this.options.sessionsDir }
        : {}),
      ...(options?.limit !== undefined ? { limit: options.limit } : {}),
    });
  }
}
