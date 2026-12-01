// ============================================================================
// Pi JSONL 入站适配器（EventIngestionPort 的 Pi v3 实现）
// ============================================================================

import { readFile } from 'node:fs/promises';

import type { DiscoveredSession } from '../../domain/types.js';
import type { EventIngestionPort, IngestedSessionData } from '../../ports/index.js';
import { parsePiSessionJsonl } from './parser.js';
import type { PiParserOptions } from './parser.js';
import { discoverPiSessions } from './session-discovery.js';

export { parsePiSessionJsonl } from './parser.js';
export type { PiParserOptions } from './parser.js';
export { discoverPiSessions } from './session-discovery.js';

export interface PiJsonlAdapterOptions extends PiParserOptions {
  sessionsRoot?: string;
}

export class PiJsonlAdapter implements EventIngestionPort {
  readonly agentType = 'pi';

  private readonly options: PiJsonlAdapterOptions;

  constructor(options?: PiJsonlAdapterOptions) {
    this.options = { ...options };
  }

  async ingestFromSource(sourcePath: string): Promise<IngestedSessionData> {
    let content: string;
    try {
      content = await readFile(sourcePath, 'utf8');
    } catch (error) {
      throw new Error(`读取 Pi 会话文件失败（${sourcePath}）: ${(error as Error).message}`);
    }
    return parsePiSessionJsonl(content, sourcePath, this.options);
  }

  async discoverSessions(options?: { limit?: number }): Promise<readonly DiscoveredSession[]> {
    return discoverPiSessions({
      ...(this.options.sessionsRoot !== undefined
        ? { sessionsRoot: this.options.sessionsRoot }
        : {}),
      ...(options?.limit !== undefined ? { limit: options.limit } : {}),
    });
  }
}
