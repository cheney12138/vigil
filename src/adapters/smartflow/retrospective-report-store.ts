// ============================================================================
// FsRetrospectiveReportStore — 单项目深度复盘报告本地持久化适配器
//
// 落盘目录：~/.agentpulse/retrospectives/<slug>-<sha256_8>.json
// 关键特性：
//   1. <target>.<pid>.<random>.tmp + renameSync 原子写盘，异常时自动清理 tmp。
//   2. retrospectiveFileSlug 确保任意 projectKey 映射为无路径穿越、无碰撞文件名。
//   3. load / loadAll 对损坏 JSON 与临时文件容错跳过；同 projectKey 多份文件取最新 generatedAt。
//   4. updateItemDecision 不可变更新单条目采纳/忽略状态并原子回写。
// ============================================================================

import { createHash, randomBytes } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

import type {
  ProjectRetrospectiveReport,
  RetrospectiveDeliverableItem,
  RetrospectiveItemStatus,
} from '../../domain/distillation/retrospective-types.js';

export interface RetrospectiveReportStoreOptions {
  readonly baseDir?: string;
}

export interface RetrospectiveItemDecisionUpdate {
  readonly status: RetrospectiveItemStatus;
  readonly decidedAt: number;
  readonly adoptedAssetId?: string;
  readonly adoptedTargetPath?: string;
}

const FILE_MODE = 0o600;
const MAX_SLUG_PREFIX_LEN = 48;

export function defaultRetrospectiveStoreDir(homeDir?: string): string {
  return join(homeDir ?? homedir(), '.agentpulse', 'retrospectives');
}

export function retrospectiveFileSlug(projectKey: string): string {
  const hash = createHash('sha256').update(projectKey, 'utf8').digest('hex').slice(0, 8);
  const sanitized = projectKey
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, '-')
    .replace(/^-+|-+$/gu, '')
    .slice(0, MAX_SLUG_PREFIX_LEN)
    .replace(/-+$/gu, '');
  const prefix = sanitized.length > 0 ? sanitized : 'project';
  return `${prefix}-${hash}`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isValidReport(raw: unknown): raw is ProjectRetrospectiveReport {
  if (!isRecord(raw)) {
    return false;
  }
  return (
    typeof raw['reportId'] === 'string' &&
    raw['reportId'].trim().length > 0 &&
    typeof raw['projectKey'] === 'string' &&
    raw['projectKey'].trim().length > 0 &&
    Array.isArray(raw['items'])
  );
}

function reportTimestamp(report: ProjectRetrospectiveReport): number {
  return typeof report.generatedAt === 'number' && Number.isFinite(report.generatedAt)
    ? report.generatedAt
    : -Infinity;
}

function tryReadReport(filePath: string): ProjectRetrospectiveReport | undefined {
  try {
    const rawText = readFileSync(filePath, 'utf8');
    const parsed = JSON.parse(rawText) as unknown;
    return isValidReport(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function atomicWriteJson(filePath: string, payload: unknown): void {
  const dir = dirname(filePath);
  mkdirSync(dir, { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  const serialized = JSON.stringify(payload, null, 2);
  try {
    writeFileSync(tmpPath, serialized, { encoding: 'utf8', mode: FILE_MODE });
    chmodSync(tmpPath, FILE_MODE);
    renameSync(tmpPath, filePath);
    chmodSync(filePath, FILE_MODE);
  } catch (err) {
    try {
      if (existsSync(tmpPath)) {
        unlinkSync(tmpPath);
      }
    } catch {
      // Ignore cleanup failures for temporary files
    }
    throw err;
  }
}

export class FsRetrospectiveReportStore {
  readonly baseDir: string;

  constructor(options?: RetrospectiveReportStoreOptions) {
    this.baseDir = options?.baseDir ?? defaultRetrospectiveStoreDir();
  }

  private reportFilePath(projectKey: string): string {
    return join(this.baseDir, `${retrospectiveFileSlug(projectKey)}.json`);
  }

  private listJsonFiles(): string[] {
    if (!existsSync(this.baseDir)) {
      return [];
    }
    try {
      return readdirSync(this.baseDir)
        .filter((name) => name.endsWith('.json'))
        .sort()
        .map((name) => join(this.baseDir, name));
    } catch {
      return [];
    }
  }

  loadAll(): Record<string, ProjectRetrospectiveReport> {
    const reports: Record<string, ProjectRetrospectiveReport> = {};
    for (const filePath of this.listJsonFiles()) {
      const report = tryReadReport(filePath);
      if (report === undefined) {
        continue;
      }
      const existing = reports[report.projectKey];
      if (existing === undefined || reportTimestamp(report) > reportTimestamp(existing)) {
        reports[report.projectKey] = report;
      }
    }
    return reports;
  }

  load(projectKey: string): ProjectRetrospectiveReport | undefined {
    if (projectKey.trim().length === 0) {
      return undefined;
    }
    const targetPath = this.reportFilePath(projectKey);
    if (existsSync(targetPath)) {
      const direct = tryReadReport(targetPath);
      if (direct !== undefined && direct.projectKey === projectKey) {
        return direct;
      }
      return undefined;
    }

    let matched: ProjectRetrospectiveReport | undefined;
    for (const filePath of this.listJsonFiles()) {
      const candidate = tryReadReport(filePath);
      if (candidate === undefined || candidate.projectKey !== projectKey) {
        continue;
      }
      if (matched === undefined || reportTimestamp(candidate) > reportTimestamp(matched)) {
        matched = candidate;
      }
    }
    return matched;
  }

  save(report: ProjectRetrospectiveReport): void {
    mkdirSync(this.baseDir, { recursive: true });
    const targetPath = this.reportFilePath(report.projectKey);
    atomicWriteJson(targetPath, report);
  }

  updateItemDecision(
    projectKey: string,
    itemId: string,
    update: RetrospectiveItemDecisionUpdate,
  ): ProjectRetrospectiveReport | undefined {
    const report = this.load(projectKey);
    if (report === undefined) {
      return undefined;
    }
    const targetIndex = report.items.findIndex((item) => item.itemId === itemId);
    if (targetIndex < 0) {
      return undefined;
    }

    const existingItem = report.items[targetIndex];
    if (existingItem === undefined) {
      return undefined;
    }

    const {
      adoptedAssetId: prevAssetId,
      adoptedTargetPath: prevTargetPath,
      ...restItem
    } = existingItem;

    const updatedItem: RetrospectiveDeliverableItem =
      update.status === 'dismissed'
        ? {
            ...restItem,
            status: update.status,
            decidedAt: update.decidedAt,
          }
        : {
            ...restItem,
            status: update.status,
            decidedAt: update.decidedAt,
            ...(update.adoptedAssetId !== undefined
              ? { adoptedAssetId: update.adoptedAssetId }
              : prevAssetId !== undefined && update.status === 'adopted'
                ? { adoptedAssetId: prevAssetId }
                : {}),
            ...(update.adoptedTargetPath !== undefined
              ? { adoptedTargetPath: update.adoptedTargetPath }
              : prevTargetPath !== undefined && update.status === 'adopted'
                ? { adoptedTargetPath: prevTargetPath }
                : {}),
          };

    const nextItems = report.items.map((item, idx) =>
      idx === targetIndex ? updatedItem : item,
    );
    const updatedReport: ProjectRetrospectiveReport = {
      ...report,
      items: nextItems,
    };
    this.save(updatedReport);
    return updatedReport;
  }

  delete(projectKey: string): boolean {
    if (projectKey.trim().length === 0) {
      return false;
    }
    const targetPath = this.reportFilePath(projectKey);
    if (existsSync(targetPath)) {
      try {
        unlinkSync(targetPath);
        return true;
      } catch {
        return false;
      }
    }

    let deleted = false;
    for (const filePath of this.listJsonFiles()) {
      const candidate = tryReadReport(filePath);
      if (candidate !== undefined && candidate.projectKey === projectKey) {
        try {
          unlinkSync(filePath);
          deleted = true;
        } catch {
          // Ignore unlink failure for individual fallback files
        }
      }
    }
    return deleted;
  }
}
