// ============================================================================
// FileSemanticCache — 本地磁盘上的 L2 语义批注缓存（Prefix-Cache 友好）
//
// 设计红线：
//   1. 缓存键完全由确定性指纹组成（sessionId + targetId + contentHash），
//      重启后同样的 Turn 内容必然命中，绝不重复消耗 LLM token。
//   2. 磁盘只是加速层：文件不存在 / JSON 损坏 / 写盘失败一律优雅降级，
//      绝不抛异常、绝不影响诊断主链路。
//   3. 写盘采用「临时文件 + rename」的原子替换，避免进程中断留下半截 JSON。
// ============================================================================

import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';

import type {
  AnnotationVerificationStatus,
  SemanticAnnotation,
  SemanticVerdict,
} from '../../domain/types.js';
import type { SemanticCachePort } from '../../ports/index.js';

const DEFAULT_MAX_ENTRIES = 500;
const CACHE_FILE_VERSION = 1;

/** AgentPulse 的本机状态目录，可用 AGENT_PULSE_STATE_DIR 覆盖（便于测试隔离）。 */
export function defaultPulseStateDir(): string {
  const fromEnv = process.env['AGENT_PULSE_STATE_DIR'];
  if (typeof fromEnv === 'string' && fromEnv.trim().length > 0) {
    return fromEnv.trim();
  }
  return path.join(homedir(), '.agent-pulse');
}

/**
 * 缓存键版本：只影响键名，不影响文件格式。
 * 叙事口径升级（长小作文 → 极简扫读版）时必须提升，让旧版缓存自然失效、重新生成。
 */
const CACHE_KEY_VERSION = 'v2';

/** 缓存键：三个确定性维度 + 叙事口径版本，任一变化都会产生新的 LLM 调用。 */
export function buildTurnCacheKey(sessionId: string, targetId: string, contentHash: string): string {
  return `${sessionId}::${targetId}::${contentHash}::${CACHE_KEY_VERSION}`;
}

export interface FileSemanticCacheOptions {
  readonly filePath?: string;
  /** LRU 容量上限，超限淘汰最久未使用的条目。 */
  readonly maxEntries?: number;
}

const VERDICTS: readonly SemanticVerdict[] = [
  'grounded_progress',
  'speculative_guessing',
  'stuck_loop',
  'scope_drift',
  'uncertain',
];

const VERIFICATION_STATUSES: readonly AnnotationVerificationStatus[] = [
  'pending',
  'accepted',
  'rejected_hallucination',
  'degraded_offline',
];

const CONFIDENCES: readonly ('high' | 'medium' | 'low')[] = ['high', 'medium', 'low'];

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
  return value as Record<string, unknown>;
}

function readString(record: Record<string, unknown>, key: string): string | undefined {
  const value = record[key];
  if (typeof value !== 'string' || value.length === 0) return undefined;
  return value;
}

/** 宽松但必要的结构校验：坏数据静默丢弃，绝不让缓存污染内核。 */
function parseAnnotation(value: unknown): SemanticAnnotation | undefined {
  const record = asRecord(value);
  if (record === undefined) return undefined;

  const id = readString(record, 'id');
  const targetEpisodeId = readString(record, 'targetEpisodeId');
  const verdict = readString(record, 'verdict');
  const confidence = readString(record, 'confidence');
  const verificationStatus = readString(record, 'verificationStatus');
  const oneLineSummary = readString(record, 'oneLineSummary');
  const createdAt = record['createdAt'];

  if (id === undefined || targetEpisodeId === undefined) return undefined;
  if (verdict === undefined || !VERDICTS.includes(verdict as SemanticVerdict)) return undefined;
  if (confidence === undefined || !CONFIDENCES.includes(confidence as 'high' | 'medium' | 'low')) {
    return undefined;
  }
  if (
    verificationStatus === undefined ||
    !VERIFICATION_STATUSES.includes(verificationStatus as AnnotationVerificationStatus)
  ) {
    return undefined;
  }
  if (oneLineSummary === undefined) return undefined;
  if (typeof createdAt !== 'number' || !Number.isFinite(createdAt)) return undefined;

  const citedFactIds: string[] = [];
  const rawCited = record['citedFactIds'];
  if (Array.isArray(rawCited)) {
    for (const raw of rawCited) {
      if (typeof raw === 'string' && raw.length > 0) citedFactIds.push(raw);
    }
  }

  const targetTurnId = readString(record, 'targetTurnId');
  const contentHash = readString(record, 'contentHash');
  const rejectionReason = readString(record, 'rejectionReason');
  const stageTitle = readString(record, 'stageTitle');
  const whatChanged = readString(record, 'whatChanged');
  const decisionNote = readString(record, 'decisionNote');
  const steeringPrompt = readString(record, 'steeringPrompt');
  const cacheHit = typeof record['cacheHit'] === 'boolean' ? record['cacheHit'] : undefined;

  return {
    id,
    targetEpisodeId,
    verdict: verdict as SemanticVerdict,
    confidence: confidence as 'high' | 'medium' | 'low',
    citedFactIds,
    verificationStatus: verificationStatus as AnnotationVerificationStatus,
    oneLineSummary,
    createdAt,
    ...(targetTurnId !== undefined ? { targetTurnId } : {}),
    ...(contentHash !== undefined ? { contentHash } : {}),
    ...(rejectionReason !== undefined ? { rejectionReason } : {}),
    ...(stageTitle !== undefined ? { stageTitle } : {}),
    ...(whatChanged !== undefined ? { whatChanged } : {}),
    ...(decisionNote !== undefined ? { decisionNote } : {}),
    ...(steeringPrompt !== undefined ? { steeringPrompt } : {}),
    ...(cacheHit !== undefined ? { cacheHit } : {}),
  };
}

function cloneAnnotation(annotation: SemanticAnnotation): SemanticAnnotation {
  return { ...annotation, citedFactIds: [...annotation.citedFactIds] };
}

/**
 * LRU 语义批注缓存：内存 Map（插入顺序即 LRU 顺序）+ JSON 文件原子快照。
 */
export class FileSemanticCache implements SemanticCachePort {
  readonly filePath: string;
  readonly maxEntries: number;

  private readonly entries = new Map<string, SemanticAnnotation>();

  constructor(options: FileSemanticCacheOptions = {}) {
    this.filePath =
      options.filePath ?? path.join(defaultPulseStateDir(), 'cache', 'turn-narratives.json');
    const requested = options.maxEntries ?? DEFAULT_MAX_ENTRIES;
    this.maxEntries = Number.isFinite(requested) && requested >= 1 ? Math.floor(requested) : DEFAULT_MAX_ENTRIES;
    this.load();
  }

  get size(): number {
    return this.entries.size;
  }

  get(cacheKey: string): SemanticAnnotation | undefined {
    const hit = this.entries.get(cacheKey);
    if (hit === undefined) return undefined;

    // 刷新 LRU 顺序（Map 迭代顺序：最旧 → 最新）。
    this.entries.delete(cacheKey);
    this.entries.set(cacheKey, hit);
    return cloneAnnotation(hit);
  }

  set(cacheKey: string, annotation: SemanticAnnotation): void {
    this.entries.delete(cacheKey);
    this.entries.set(cacheKey, cloneAnnotation(annotation));
    this.evictOverflow();
    this.persist();
  }

  async flush(): Promise<void> {
    this.persist();
  }

  // --- internals -----------------------------------------------------------

  private evictOverflow(): void {
    while (this.entries.size > this.maxEntries) {
      const oldest = this.entries.keys().next();
      if (oldest.done === true) return;
      this.entries.delete(oldest.value);
    }
  }

  /** 启动时同步加载；文件缺失 / JSON 损坏 / 结构不合法都安静退化为空缓存。 */
  private load(): void {
    let raw: string;
    try {
      raw = readFileSync(this.filePath, 'utf8');
    } catch {
      return;
    }

    let root: unknown;
    try {
      root = JSON.parse(raw);
    } catch {
      return;
    }

    const pairs = this.readPairs(root);
    for (const [key, value] of pairs) {
      const annotation = parseAnnotation(value);
      if (annotation === undefined) continue;
      this.entries.delete(key);
      this.entries.set(key, annotation);
    }
    this.evictOverflow();
  }

  private readPairs(root: unknown): readonly (readonly [string, unknown])[] {
    const record = asRecord(root);
    if (record !== undefined && Array.isArray(record['entries'])) {
      const pairs: [string, unknown][] = [];
      for (const item of record['entries']) {
        if (!Array.isArray(item) || item.length < 2) continue;
        const key = item[0];
        if (typeof key !== 'string' || key.length === 0) continue;
        pairs.push([key, item[1]]);
      }
      return pairs;
    }

    // 兼容「纯 key → annotation 映射」的历史格式。
    if (record !== undefined && record['entries'] === undefined) {
      return Object.entries(record).filter(([key]) => key !== 'version');
    }

    return [];
  }

  /** 原子持久化：mkdir → 写 .tmp → rename。任何失败都吞掉，缓存失效不影响主链路。 */
  private persist(): void {
    try {
      mkdirSync(path.dirname(this.filePath), { recursive: true });
      const payload = JSON.stringify({
        version: CACHE_FILE_VERSION,
        entries: [...this.entries.entries()],
      });
      const tmpPath = `${this.filePath}.${process.pid}.tmp`;
      writeFileSync(tmpPath, payload, 'utf8');
      renameSync(tmpPath, this.filePath);
    } catch {
      // 磁盘不可写（只读卷、配额满等）时只损失持久化能力。
    }
  }
}
