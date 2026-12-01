// ============================================================================
// 多源实时接入组合器（CompositeLiveIngestion）
//
// Daemon 只认识一个 LiveIngestionPort；这一层把 N 个只读数据源（Pi JSONL 尾随、
// Antigravity transcript 尾随、将来可能的 Codex/Claude 日志……）组合成同一条
// 事实流：
//   - start() 并发启动全部子源，任一子源的 batch 原样转发给同一个 onBatch；
//   - 单个子源启动失败不拖垮其他源（allSettled + 失败汇总为 warnings 之后继续）；
//   - stop() 用 Promise.allSettled 安全停止所有子源，任何一个抛错都不影响其余。
// ============================================================================

import type { LiveFactsBatch, LiveIngestionPort } from '../ports/live.js';

export interface CompositeLiveIngestionOptions {
  readonly onLog?: (message: string) => void;
}

export class CompositeLiveIngestion implements LiveIngestionPort {
  private readonly sources: readonly LiveIngestionPort[];
  private readonly onLog: ((message: string) => void) | undefined;
  /** 只停止真正启动成功的子源（启动失败的不去 stop，避免无意义的二次报错）。 */
  private active: LiveIngestionPort[] = [];
  private started = false;

  constructor(sources: readonly LiveIngestionPort[], options?: CompositeLiveIngestionOptions) {
    this.sources = [...sources];
    this.onLog = options?.onLog;
  }

  get sourceCount(): number {
    return this.sources.length;
  }

  async start(onBatch: (batch: LiveFactsBatch) => void): Promise<void> {
    if (this.started) return;
    this.started = true;

    const results = await Promise.allSettled(
      this.sources.map((source) => source.start(onBatch)),
    );
    this.active = this.sources.filter((_, index) => results[index]?.status === 'fulfilled');
    for (const result of results) {
      if (result.status === 'rejected') {
        this.log(`实时数据源启动失败：${errorMessage(result.reason)}`);
      }
    }
  }

  async stop(): Promise<void> {
    const targets = this.active;
    this.active = [];
    const results = await Promise.allSettled(targets.map((source) => source.stop()));
    for (const result of results) {
      if (result.status === 'rejected') {
        this.log(`实时数据源停止失败：${errorMessage(result.reason)}`);
      }
    }
    this.started = false;
  }

  private log(message: string): void {
    this.onLog?.(message);
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
