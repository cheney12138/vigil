/**
 * 用例 · 跨 Agent 轨迹全文检索（FTS5）
 */
import type { SearchHit, SearchQuery, TraceStore } from "../port/driven/TraceStore.js";

export class SearchTraces {
  constructor(private readonly store: TraceStore) {}

  execute(query: SearchQuery): SearchHit[] {
    return this.store.search(query);
  }
}
