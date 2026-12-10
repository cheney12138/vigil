// ============================================================================
// Cost Audit Workshop Service（耗能解剖后台异步体检）
//
// 职责：
// 1. 维护内存中当前 `CostAuditSnapshot`（idle -> analyzing -> ready / error）；
// 2. 通过异步子进程 `execFile` 调用 `smartflow-cli cost-audit --json`，
//    绝不阻塞 Daemon 主事件循环；
// 3. 支持单飞防重入（同参数复用 in-flight Promise）与并发代际号（切换 days 时丢弃旧结果）；
// 4. 在 analyzing 阶段保留上一次的 totals / topTasks 等数据，避免 UI 闪烁白屏。
// ============================================================================

import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import type {
  BehaviorInsightCardDto,
  CostAuditAgentRowDto,
  CostAuditSnapshot,
  CostAuditTotalsDto,
  EfficiencyGuardHitItemDto,
  EfficiencyGuardOpportunityDto,
  EfficiencyGuardScorecardDto,
  TaskCostUnitDto,
} from '../../ports/index.js';

export type {
  EfficiencyGuardHitItemDto,
  EfficiencyGuardOpportunityDto,
  EfficiencyGuardScorecardDto,
};

export interface CostAuditReportPayload {
  readonly generatedAt: number;
  readonly days: number;
  readonly sinceMs: number;
  readonly totals: CostAuditTotalsDto;
  readonly byAgent: readonly CostAuditAgentRowDto[];
  readonly behaviorInsights: readonly BehaviorInsightCardDto[];
  readonly topTasks: readonly TaskCostUnitDto[];
  readonly guardrailScorecard?: EfficiencyGuardScorecardDto;
  readonly guardrailOpportunities?: readonly EfficiencyGuardOpportunityDto[];
}

export interface CostWorkshopServiceOptions {
  readonly dbPath?: string;
  readonly cliPath?: string;
  readonly defaultDays?: number;
  readonly onSnapshotChange?: (snapshot: CostAuditSnapshot) => void;
  readonly runAuditOverride?: (days: number, sync: boolean) => Promise<CostAuditReportPayload>;
  readonly onLog?: (message: string) => void;
  readonly now?: () => number;
}

const DEFAULT_COST_AUDIT_DAYS = 7;
const MIN_COST_AUDIT_DAYS = 1;
const MAX_COST_AUDIT_DAYS = 90;
const COST_AUDIT_TOP_TASKS = 30;
const COST_AUDIT_CLI_TIMEOUT_MS = 45_000;
const COST_AUDIT_CLI_MAX_BUFFER_BYTES = 8 * 1024 * 1024;

function createEmptyTotals(): CostAuditTotalsDto {
  return {
    taskCount: 0,
    sessionCount: 0,
    subagentCallCount: 0,
    burnInput: 0,
    burnOutput: 0,
    cacheRead: 0,
    cacheWrite: 0,
    subagentBurnTokens: 0,
    estimatedWastedBurnTokens: 0,
    wasteRatio: 0,
  };
}

function normalizeDays(raw: number | undefined, fallback: number): number {
  if (raw === undefined || !Number.isFinite(raw) || raw <= 0) {
    return fallback;
  }
  const floored = Math.floor(raw);
  return Math.min(MAX_COST_AUDIT_DAYS, Math.max(MIN_COST_AUDIT_DAYS, floored));
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function resolveDefaultSmartflowCliPath(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  const candidates = [
    resolve(here, '../../../../apps/smartflow-cli/dist/index.js'),
    resolve(here, '../../../apps/smartflow-cli/dist/index.js'),
    resolve(process.cwd(), 'apps/smartflow-cli/dist/index.js'),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      return candidate;
    }
  }
  return candidates[1] ?? resolve(here, '../../../apps/smartflow-cli/dist/index.js');
}

interface ActiveAuditRequest {
  readonly generation: number;
  readonly days: number;
  readonly sync: boolean;
  readonly controller: AbortController;
  readonly promise: Promise<CostAuditSnapshot>;
}

/**
 * 耗能解剖后台异步服务：通过 `smartflow-cli cost-audit --json` 生成任务级耗能诊断快照，
 * 并通过单飞复用与代际丢弃保证并发切换时间窗口时状态始终一致。
 */
export class CostWorkshopService {
  private readonly options: CostWorkshopServiceOptions;
  private readonly defaultDays: number;
  private readonly now: () => number;
  private readonly externalListeners = new Set<(snapshot: CostAuditSnapshot) => void>();
  private snapshot: CostAuditSnapshot;
  private generation = 0;
  private activeRequest: ActiveAuditRequest | undefined;

  constructor(options: CostWorkshopServiceOptions = {}) {
    this.options = options;
    this.defaultDays = normalizeDays(options.defaultDays, DEFAULT_COST_AUDIT_DAYS);
    this.now = options.now ?? (() => Date.now());
    this.snapshot = {
      status: 'idle',
      days: this.defaultDays,
      updatedAt: 0,
      totals: createEmptyTotals(),
      byAgent: [],
      behaviorInsights: [],
      topTasks: [],
    };
  }

  get hasSnapshotChangeCallback(): boolean {
    return this.options.onSnapshotChange !== undefined;
  }

  addSnapshotListener(listener: (snapshot: CostAuditSnapshot) => void): () => void {
    this.externalListeners.add(listener);
    return () => {
      this.externalListeners.delete(listener);
    };
  }

  getSnapshot(): CostAuditSnapshot {
    return this.snapshot;
  }

  refresh(options?: {
    readonly days?: number;
    readonly sync?: boolean;
  }): Promise<CostAuditSnapshot> {
    const days = normalizeDays(options?.days, this.defaultDays);
    const sync = options?.sync === true;

    if (
      this.activeRequest !== undefined &&
      this.activeRequest.days === days &&
      this.activeRequest.sync === sync
    ) {
      return this.activeRequest.promise;
    }

    if (this.activeRequest !== undefined) {
      this.activeRequest.controller.abort();
    }

    this.generation += 1;
    const myGeneration = this.generation;
    const controller = new AbortController();

    this.snapshot = {
      ...this.snapshot,
      status: 'analyzing',
      days,
      errorMessage: undefined,
    };
    this.emitSnapshot(this.snapshot);

    const promise = this.executeRefresh(myGeneration, days, sync, controller.signal).finally(() => {
      if (this.activeRequest?.generation === myGeneration) {
        this.activeRequest = undefined;
      }
    });

    this.activeRequest = {
      generation: myGeneration,
      days,
      sync,
      controller,
      promise,
    };

    return promise;
  }

  private async executeRefresh(
    myGeneration: number,
    days: number,
    sync: boolean,
    signal: AbortSignal,
  ): Promise<CostAuditSnapshot> {
    try {
      const report = await this.runAudit(days, sync, signal);
      if (myGeneration !== this.generation) {
        return this.snapshot;
      }

      const nextSnapshot = {
        status: 'ready' as const,
        days,
        updatedAt: Number.isFinite(report.generatedAt) ? report.generatedAt : this.now(),
        totals: report.totals ?? createEmptyTotals(),
        byAgent: Array.isArray(report.byAgent) ? report.byAgent : [],
        behaviorInsights: Array.isArray(report.behaviorInsights) ? report.behaviorInsights : [],
        topTasks: Array.isArray(report.topTasks) ? report.topTasks : [],
        ...(report.guardrailScorecard !== undefined
          ? { guardrailScorecard: report.guardrailScorecard }
          : {}),
        ...(Array.isArray(report.guardrailOpportunities)
          ? { guardrailOpportunities: report.guardrailOpportunities }
          : {}),
      };
      this.snapshot = nextSnapshot;
      this.emitSnapshot(this.snapshot);
      return this.snapshot;
    } catch (error: unknown) {
      if (myGeneration !== this.generation) {
        return this.snapshot;
      }

      const msg = errorMessage(error);
      this.options.onLog?.(`CostWorkshop 后台体检失败：${msg}`);
      this.snapshot = {
        ...this.snapshot,
        status: 'error',
        days,
        updatedAt: this.now(),
        errorMessage: msg,
      };
      this.emitSnapshot(this.snapshot);
      return this.snapshot;
    }
  }

  private async runAudit(
    days: number,
    sync: boolean,
    signal: AbortSignal,
  ): Promise<CostAuditReportPayload> {
    if (this.options.runAuditOverride !== undefined) {
      return this.options.runAuditOverride(days, sync);
    }

    const cliPath = this.resolveCliPath();
    const dbPath = this.resolveDbPath();
    return this.runAuditViaCli(cliPath, dbPath, days, sync, signal);
  }

  private resolveCliPath(): string {
    const explicit = this.options.cliPath?.trim();
    if (explicit !== undefined && explicit.length > 0) {
      if (existsSync(explicit)) {
        return explicit;
      }
      const fallback = resolveDefaultSmartflowCliPath();
      if (existsSync(fallback)) {
        return fallback;
      }
      throw new Error(
        `SmartFlow CLI 未找到（已检查 ${explicit} 与 ${fallback}），请先构建 @smartflow/cli`,
      );
    }

    const defaultPath = resolveDefaultSmartflowCliPath();
    if (!existsSync(defaultPath)) {
      throw new Error(
        `SmartFlow CLI 未构建（未找到 ${defaultPath}），请先执行 npm run build:workspaces`,
      );
    }
    return defaultPath;
  }

  private resolveDbPath(): string | undefined {
    const explicit = this.options.dbPath?.trim();
    if (explicit !== undefined && explicit.length > 0) {
      return explicit;
    }
    const fromEnv = process.env['AGENT_PULSE_SMARTFLOW_DB_PATH']?.trim();
    if (fromEnv !== undefined && fromEnv.length > 0) {
      return fromEnv;
    }
    return undefined;
  }

  private runAuditViaCli(
    cliPath: string,
    dbPath: string | undefined,
    days: number,
    sync: boolean,
    signal: AbortSignal,
  ): Promise<CostAuditReportPayload> {
    return new Promise<CostAuditReportPayload>((resolvePromise, rejectPromise) => {
      const args = [
        cliPath,
        'cost-audit',
        '--days',
        String(days),
        '--top',
        String(COST_AUDIT_TOP_TASKS),
        '--json',
        ...(sync ? ['--sync'] : []),
        ...(dbPath !== undefined ? ['--db', dbPath] : []),
      ];

      execFile(
        process.execPath,
        args,
        {
          maxBuffer: COST_AUDIT_CLI_MAX_BUFFER_BYTES,
          timeout: COST_AUDIT_CLI_TIMEOUT_MS,
          env: { ...process.env, NODE_OPTIONS: '--no-warnings' },
          signal,
        },
        (error, stdout, stderr) => {
          if (error !== null) {
            const stderrText = stderr.trim();
            const detail = stderrText.length > 0 ? `: ${stderrText.slice(0, 300)}` : '';
            rejectPromise(
              new Error(`smartflow cost-audit 执行失败 (${error.message})${detail}`),
            );
            return;
          }

          try {
            const braceIndex = stdout.indexOf('{');
            if (braceIndex < 0) {
              rejectPromise(new Error('smartflow cost-audit 输出未包含有效 JSON'));
              return;
            }
            const parsed = JSON.parse(stdout.slice(braceIndex)) as Partial<CostAuditReportPayload>;
            if (
              typeof parsed !== 'object' ||
              parsed === null ||
              typeof parsed.totals !== 'object' ||
              parsed.totals === null
            ) {
              rejectPromise(new Error('smartflow cost-audit 返回 JSON 缺少 totals 字段'));
              return;
            }
            resolvePromise(parsed as CostAuditReportPayload);
          } catch (parseError: unknown) {
            rejectPromise(
              parseError instanceof Error ? parseError : new Error(String(parseError)),
            );
          }
        },
      );
    });
  }

  private emitSnapshot(snapshot: CostAuditSnapshot): void {
    this.options.onSnapshotChange?.(snapshot);
    for (const listener of this.externalListeners) {
      listener(snapshot);
    }
  }
}
