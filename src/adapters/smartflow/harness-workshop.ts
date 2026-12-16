// ============================================================================
// Harness Efficacy Workshop Service（能效工坊后台异步体检）
//
// 职责：
// 1. 维护内存中当前 `HarnessWorkshopSnapshot`（idle -> analyzing -> ready / error）；
// 2. 异步只读消费 `~/.smartflow/trace.db`，复用 `@smartflow/core` 的
//    `AuditHarnessEfficacy` 与 `@smartflow/adapters` 的 `SqliteTraceStore`；
// 3. 并发防抖 + setImmediate 让出事件循环确保 loading 态立即广播；
// 4. 将本地各 Agent 策略开关态、规则预览、真实脱敏案例与按 Agent 推荐聚合为 IPC 快照。
// ============================================================================

import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  AuditHarnessEfficacy,
  fmtDuration,
  type AgentAdoptionEvaluation,
  type AgentScaleCohortRow,
  type AuditHarnessEfficacyResult,
  type InternalCohortComparison,
  type PlaybookAdoptionEvaluation,
} from '@smartflow/core';
import { SqliteTraceStore } from '@smartflow/adapters';

import {
  isManagedFencePinnedToTop,
  parsePlaybooksFromFenceContent,
} from '../../domain/fence-codec.js';
import {
  HARNESS_PACK_SUPPORTED_SOURCES,
  HARNESS_PLAYBOOK_CATALOG,
  buildHarnessPlaybookRuleLine,
  harnessPackDisplayPath,
  type HarnessPackSourceId,
} from '../../domain/harness-playbooks.js';
import type {
  HarnessCohortRowDto,
  HarnessPlaybookAgentState,
  HarnessPlaybookCaseDto,
  HarnessPlaybookId,
  HarnessPlaybookItem,
  HarnessWorkshopInsightActionType,
  HarnessWorkshopInsightDto,
  HarnessWorkshopSnapshot,
} from '../../ports/index.js';
import { normalizeSmartflowAgent } from './harness-adoption-recorder.js';

export interface HarnessWorkshopServiceOptions {
  readonly dbPath?: string;
  readonly dismissedStatePath?: string;
  readonly days?: number;
  readonly minSamples?: number;
  readonly cliPath?: string;
  readonly auditRunner?: (args: {
    readonly dbPath: string;
    readonly days: number;
    readonly minSamples: number;
    readonly nowTs: number;
  }) => Promise<AuditHarnessEfficacyResult>;
  readonly syncBeforeAudit?: () => Promise<void>;
  readonly resolvePlaybooksForSource?: (
    sourceId: HarnessPackSourceId,
  ) => readonly HarnessPlaybookId[];
  readonly resolveRulePinnedToTopForSource?: (
    sourceId: HarnessPackSourceId,
  ) => boolean;
  readonly onUpdate?: (snapshot: HarnessWorkshopSnapshot) => void;
  readonly onLog?: (message: string) => void;
  readonly now?: () => number;
}

const AUDIT_CLI_TIMEOUT_MS = 30_000;

function resolveDefaultSmartflowCliPath(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  const candidates = [
    resolve(here, '../../../../apps/smartflow-cli/dist/index.js'),
    resolve(here, '../../../apps/smartflow-cli/dist/index.js'),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      return candidate;
    }
  }
  return candidates[1] ?? resolve(here, '../../../apps/smartflow-cli/dist/index.js');
}

function toVigilSourceId(agent: string): string {
  const normalized = agent.trim().toLowerCase();
  if (normalized === 'claude' || normalized === 'claude-code') {
    return 'claude-code';
  }
  if (normalized === 'codebuddy' || normalized === 'workbuddy') {
    return 'workbuddy';
  }
  return normalized;
}

function playbookTitleOf(playbookId: HarnessPlaybookId): string {
  return HARNESS_PLAYBOOK_CATALOG.find((meta) => meta.id === playbookId)?.title ?? playbookId;
}

const IDLE_EVIDENCE_SUMMARY = '尚未体检，等待后台分析或点击「立即体检」';

interface AgentBucketAggregate {
  readonly agent: string;
  readonly sampleCount: number;
  readonly planUsageRate: number;
  readonly subagentUsageRate: number;
  readonly parallelizableRate: number;
  readonly reworkRate: number;
  readonly correctionRate: number;
  readonly verifiedPassRate: number;
  readonly medianDurationPerFileMs: number;
}

interface AgentRecommendInfo {
  readonly recommended: boolean;
  readonly recommendReason?: string;
}

interface PlaybookDerivedData {
  readonly evidenceSummary: string;
  readonly evidenceReady: boolean;
  readonly sampleProgress: string;
  readonly painPointHeadline: string;
  readonly whyRecommended: string;
  readonly cases: readonly HarnessPlaybookCaseDto[];
  readonly recommendBySource: ReadonlyMap<HarnessPackSourceId, AgentRecommendInfo>;
}

function fmtPct(rate: number): string {
  return `${Math.round(rate * 100)}%`;
}

function formatDurationMs(ms: number): string {
  if (!Number.isFinite(ms) || ms < 1_000) {
    return '不足 1 秒';
  }
  return fmtDuration(ms);
}

function fileBaseName(p: string): string {
  const cleaned = p.trim().replace(/\\/g, '/').replace(/\/+$/u, '');
  if (cleaned.length === 0) return p;
  const idx = cleaned.lastIndexOf('/');
  return idx >= 0 ? cleaned.slice(idx + 1) : cleaned;
}

function displayAgentLabel(agent: string): string {
  switch (agent.trim().toLowerCase()) {
    case 'pi':
      return 'Pi';
    case 'claude':
    case 'claude-code':
      return 'Claude Code';
    case 'codex':
      return 'Codex';
    case 'workbuddy':
      return 'WorkBuddy';
    case 'dsh':
      return 'DSH';
    case 'copilot':
      return 'Copilot CLI';
    case 'antigravity':
      return 'Antigravity';
    default:
      return agent;
  }
}

function displayProjectName(projectKey: string | null | undefined): string {
  const trimmed = projectKey?.trim();
  return trimmed !== undefined && trimmed.length > 0 ? trimmed : '本地项目';
}

function summarizeFiles(files: readonly string[], maxShow = 2): string {
  if (files.length === 0) return '相关文件';
  const shown = files.slice(0, maxShow).map(fileBaseName).join('、');
  return files.length > maxShow ? `${shown} 等` : shown;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function resolveDefaultTargetPathForSource(sourceId: HarnessPackSourceId): string {
  const home = homedir();
  const envVal = (key: string): string | undefined => {
    const raw = process.env[key]?.trim();
    return raw !== undefined && raw.length > 0 ? raw : undefined;
  };
  switch (sourceId) {
    case 'antigravity':
      return join(home, '.gemini', 'config', 'AGENTS.md');
    case 'claude-code':
      return join(envVal('CLAUDE_CONFIG_DIR') ?? join(home, '.claude'), 'CLAUDE.md');
    case 'codex':
      return join(envVal('CODEX_HOME') ?? join(home, '.codex'), 'AGENTS.md');
    case 'workbuddy':
      return join(envVal('WORKBUDDY_HOME') ?? join(home, '.workbuddy'), 'AGENTS.md');
    case 'pi':
      return join(home, '.pi', 'agent', 'AGENTS.md');
    case 'dsh':
      return join(envVal('DSH_HOME') ?? join(home, '.dsh'), 'AGENTS.md');
    case 'copilot':
      return join(envVal('COPILOT_HOME') ?? join(home, '.copilot'), 'copilot-instructions.md');
  }
}

function defaultResolvePlaybooksForSource(
  sourceId: HarnessPackSourceId,
): readonly HarnessPlaybookId[] {
  try {
    const content = readFileSync(resolveDefaultTargetPathForSource(sourceId), 'utf8');
    return parsePlaybooksFromFenceContent(content);
  } catch {
    return [];
  }
}

function defaultResolveRulePinnedToTopForSource(
  sourceId: HarnessPackSourceId,
): boolean {
  try {
    const content = readFileSync(resolveDefaultTargetPathForSource(sourceId), 'utf8');
    return isManagedFencePinnedToTop(content);
  } catch {
    return false;
  }
}

function aggregateByAgent(
  rows: readonly AgentScaleCohortRow[],
): Map<string, AgentBucketAggregate> {
  const grouped = new Map<string, AgentScaleCohortRow[]>();
  for (const row of rows) {
    const key = normalizeSmartflowAgent(row.agent);
    const list = grouped.get(key) ?? [];
    list.push(row);
    grouped.set(key, list);
  }

  const result = new Map<string, AgentBucketAggregate>();
  for (const [agent, list] of grouped.entries()) {
    const sampleCount = list.reduce((sum, r) => sum + r.metrics.sampleCount, 0);
    if (sampleCount <= 0) continue;
    const weighted = (pick: (r: AgentScaleCohortRow) => number): number =>
      list.reduce((sum, r) => sum + pick(r) * r.metrics.sampleCount, 0) / sampleCount;

    result.set(agent, {
      agent,
      sampleCount,
      planUsageRate: weighted((r) => r.metrics.planUsageRate),
      subagentUsageRate: weighted((r) => r.metrics.subagentUsageRate),
      parallelizableRate: weighted((r) => r.metrics.parallelizableRate),
      reworkRate: weighted((r) => r.metrics.reworkRate),
      correctionRate: weighted((r) => r.metrics.correctionRate),
      verifiedPassRate: weighted((r) => r.metrics.verifiedPassRate),
      medianDurationPerFileMs: weighted((r) => r.metrics.medianDurationPerFileMs),
    });
  }
  return result;
}

function weightedAgentRate(
  agents: readonly AgentBucketAggregate[],
  pick: (a: AgentBucketAggregate) => number,
): number {
  const total = agents.reduce((sum, a) => sum + a.sampleCount, 0);
  if (total <= 0) return 0;
  return agents.reduce((sum, a) => sum + pick(a) * a.sampleCount, 0) / total;
}

function computeRecommendationCount(playbooks: readonly HarnessPlaybookItem[]): number {
  return playbooks.filter((pb) =>
    pb.agents.some((ag) => ag.recommended === true && !ag.enabled),
  ).length;
}

function buildChecklistPlaybookData(
  audit: AuditHarnessEfficacyResult,
  days: number,
  mlByAgent: ReadonlyMap<string, AgentBucketAggregate>,
): PlaybookDerivedData {
  const mlCount = audit.scaleCounts.M + audit.scaleCounts.L;
  const minSamples = audit.minSamples;
  const sampleProgress = `${mlCount}/${minSamples}`;

  const comparablePlanning = audit.report.internalComparisons.filter(
    (c: InternalCohortComparison) =>
      (c.scale === 'M' || c.scale === 'L') &&
      c.dimension === 'planning' &&
      c.status === 'comparable',
  );

  const mlAgents = [...mlByAgent.values()];
  const overallPlanRate = weightedAgentRate(mlAgents, (a) => a.planUsageRate);
  const overallReworkRate = weightedAgentRate(mlAgents, (a) => a.reworkRate);

  const refCandidates = mlAgents
    .filter((a) => a.sampleCount >= minSamples && a.planUsageRate >= 0.3)
    .sort((a, b) => a.reworkRate - b.reworkRate || b.planUsageRate - a.planUsageRate);
  const crossRef = refCandidates[0];

  const targetAgents = mlAgents
    .filter(
      (a) =>
        a.sampleCount >= minSamples &&
        a.planUsageRate < 0.15 &&
        (a.reworkRate >= 0.15 || a.correctionRate >= 0.25),
    )
    .sort((a, b) => b.reworkRate - a.reworkRate || b.correctionRate - a.correctionRate);

  let painPointHeadline = '改 3 个以上文件时先列步骤清单，减少遗漏与返工';
  let evidenceSummary = `改 3 个以上文件的样本积累中（${mlCount}/${minSamples}）`;
  let evidenceReady = false;

  if (comparablePlanning.length > 0) {
    const treatCount = comparablePlanning.reduce((sum, c) => sum + c.treatment.sampleCount, 0);
    const ctrlCount = comparablePlanning.reduce((sum, c) => sum + c.control.sampleCount, 0);
    const treatRework =
      comparablePlanning.reduce(
        (sum, c) => sum + c.treatment.reworkRate * c.treatment.sampleCount,
        0,
      ) / Math.max(1, treatCount);
    const ctrlRework =
      comparablePlanning.reduce(
        (sum, c) => sum + c.control.reworkRate * c.control.sampleCount,
        0,
      ) / Math.max(1, ctrlCount);
    const treatCorr =
      comparablePlanning.reduce(
        (sum, c) => sum + c.treatment.correctionRate * c.treatment.sampleCount,
        0,
      ) / Math.max(1, treatCount);
    const ctrlCorr =
      comparablePlanning.reduce(
        (sum, c) => sum + c.control.correctionRate * c.control.sampleCount,
        0,
      ) / Math.max(1, ctrlCount);

    evidenceReady = true;
    evidenceSummary = `先列清单（${treatCount} 次）对比直接开改（${ctrlCount} 次）：返工率 ${fmtPct(treatRework)} vs ${fmtPct(ctrlRework)}，纠偏率 ${fmtPct(treatCorr)} vs ${fmtPct(ctrlCorr)}`;
    if (ctrlRework > treatRework) {
      painPointHeadline = `多文件任务返工率可从 ${fmtPct(ctrlRework)} 降至 ${fmtPct(treatRework)}`;
    } else if (ctrlCorr > treatCorr) {
      painPointHeadline = `多文件任务中途纠偏率可从 ${fmtPct(ctrlCorr)} 降至 ${fmtPct(treatCorr)}`;
    }
  } else if (mlCount >= minSamples) {
    evidenceReady = true;
    if (crossRef !== undefined && targetAgents.length > 0) {
      const targetAvgRework = weightedAgentRate(targetAgents, (a) => a.reworkRate);
      const targetNames = targetAgents.map((a) => displayAgentLabel(a.agent)).join('、');
      if (targetAvgRework > crossRef.reworkRate) {
        painPointHeadline = `多文件任务返工率可从 ${fmtPct(targetAvgRework)} 降至 ${fmtPct(crossRef.reworkRate)}`;
      }
      evidenceSummary = `${displayAgentLabel(crossRef.agent)} 先列清单返工率 ${fmtPct(crossRef.reworkRate)}，而未列清单的 ${targetNames} 返工率达 ${fmtPct(targetAvgRework)}`;
    } else {
      evidenceSummary = `近 ${days} 天改 3 个以上文件共 ${mlCount} 次，清单使用率 ${fmtPct(overallPlanRate)}，返工率 ${fmtPct(overallReworkRate)}`;
    }
  }

  let whyRecommended: string;
  if (mlCount < minSamples) {
    whyRecommended = `目前改 3 个以上文件的历史样本还较少（${mlCount}/${minSamples}），可先预览规则，继续正常使用后会自动补齐个人对比数据。`;
  } else {
    const internalRef = [...comparablePlanning]
      .filter((c) => c.treatment.reworkRate <= c.control.reworkRate)
      .sort(
        (a, b) =>
          b.control.reworkRate -
          b.treatment.reworkRate -
          (a.control.reworkRate - a.treatment.reworkRate),
      )[0];

    const clauses: string[] = [];
    if (internalRef !== undefined) {
      clauses.push(
        `${displayAgentLabel(internalRef.agent)} 在改 3 个以上文件时先列清单，返工率仅 ${fmtPct(internalRef.treatment.reworkRate)}（不列清单时为 ${fmtPct(internalRef.control.reworkRate)}）`,
      );
    } else if (crossRef !== undefined) {
      clauses.push(
        `${displayAgentLabel(crossRef.agent)} 在改 3 个以上文件时常用清单（使用率 ${fmtPct(crossRef.planUsageRate)}），返工率仅 ${fmtPct(crossRef.reworkRate)}`,
      );
    }

    if (targetAgents.length > 0) {
      const targetNames = targetAgents.map((a) => displayAgentLabel(a.agent)).join('、');
      const avgPlan = weightedAgentRate(targetAgents, (a) => a.planUsageRate);
      const avgRework = weightedAgentRate(targetAgents, (a) => a.reworkRate);
      const planPhrase = avgPlan < 0.005 ? '为 0%' : `仅 ${fmtPct(avgPlan)}`;
      clauses.push(
        `${targetNames} 目前在同类多文件任务中清单使用率${planPhrase}，返工率达到 ${fmtPct(avgRework)}`,
      );
    }

    if (clauses.length > 0) {
      whyRecommended = `${clauses.join('；而 ')}。先列清 3~8 步计划再动手，能显著减少改漏和半路返工。`;
    } else {
      whyRecommended = `近 ${days} 天改 3 个以上文件的任务共 ${mlCount} 次，当前整体清单使用率为 ${fmtPct(overallPlanRate)}、返工率 ${fmtPct(overallReworkRate)}。在多文件改动前先列步骤清单并实时更新进度，有助于稳住修改质量。`;
    }
  }

  const cases: HarnessPlaybookCaseDto[] = audit.topUnplannedReworkEpisodes
    .slice(0, 3)
    .map((ep) => {
      const reworkText =
        ep.reworkCount > 0 ? `中途返工 ${ep.reworkCount} 次` : '中途被用户纠偏';
      return {
        id: ep.episodeId,
        agent: displayAgentLabel(ep.agent),
        projectName: displayProjectName(ep.projectKey),
        occurredAt: ep.startedAt,
        summary: `修改了 ${ep.uniqueMutatedFiles.length} 个文件（${summarizeFiles(ep.uniqueMutatedFiles)}），未先列步骤清单，${reworkText}`,
        highlightTag: ep.reworkCount > 0 ? `返工 ${ep.reworkCount} 次` : '中途纠偏',
      };
    });

  const recommendBySource = new Map<HarnessPackSourceId, AgentRecommendInfo>();
  for (const sourceId of HARNESS_PACK_SUPPORTED_SOURCES) {
    const stats = mlByAgent.get(normalizeSmartflowAgent(sourceId));
    if (
      stats !== undefined &&
      stats.sampleCount >= minSamples &&
      stats.planUsageRate < 0.15 &&
      (stats.reworkRate >= 0.15 || stats.correctionRate >= 0.25)
    ) {
      const planText =
        stats.planUsageRate < 0.005
          ? '大活从未使用清单'
          : `清单使用率 ${fmtPct(stats.planUsageRate)}`;
      const issueText =
        stats.reworkRate >= 0.15
          ? `返工率 ${fmtPct(stats.reworkRate)}`
          : `纠偏率 ${fmtPct(stats.correctionRate)}`;
      recommendBySource.set(sourceId, {
        recommended: true,
        recommendReason: `${planText} · ${issueText}`,
      });
    }
  }

  return {
    evidenceSummary,
    evidenceReady,
    sampleProgress,
    painPointHeadline,
    whyRecommended,
    cases,
    recommendBySource,
  };
}

interface ParallelAnomalyInfo {
  readonly agent: string;
  readonly treatRework: number;
  readonly ctrlRework: number;
  readonly delta: number;
}

function detectParallelReworkAnomalies(
  comparisons: readonly InternalCohortComparison[],
  minSamples: number,
): Map<string, ParallelAnomalyInfo> {
  const byAgent = new Map<
    string,
    {
      treatCount: number;
      treatReworkSum: number;
      ctrlCount: number;
      ctrlReworkSum: number;
    }
  >();

  for (const comp of comparisons) {
    if ((comp.scale !== 'M' && comp.scale !== 'L') || comp.dimension !== 'parallelism') {
      continue;
    }
    const agent = normalizeSmartflowAgent(comp.agent);
    const cur = byAgent.get(agent) ?? {
      treatCount: 0,
      treatReworkSum: 0,
      ctrlCount: 0,
      ctrlReworkSum: 0,
    };
    cur.treatCount += comp.treatment.sampleCount;
    cur.treatReworkSum += comp.treatment.reworkRate * comp.treatment.sampleCount;
    cur.ctrlCount += comp.control.sampleCount;
    cur.ctrlReworkSum += comp.control.reworkRate * comp.control.sampleCount;
    byAgent.set(agent, cur);
  }

  const anomalies = new Map<string, ParallelAnomalyInfo>();
  for (const [agent, agg] of byAgent.entries()) {
    if (agg.treatCount < minSamples || agg.ctrlCount < minSamples) continue;
    const treatRework = agg.treatReworkSum / agg.treatCount;
    const ctrlRework = agg.ctrlReworkSum / agg.ctrlCount;
    const delta = treatRework - ctrlRework;
    if (delta >= 0.1) {
      anomalies.set(agent, { agent, treatRework, ctrlRework, delta });
    }
  }
  return anomalies;
}

function buildParallelPlaybookData(
  audit: AuditHarnessEfficacyResult,
  days: number,
  mlByAgent: ReadonlyMap<string, AgentBucketAggregate>,
): PlaybookDerivedData {
  const mlRows = audit.report.matrix.filter((r) => r.scale === 'M' || r.scale === 'L');
  const mlCount = audit.scaleCounts.M + audit.scaleCounts.L;
  const minSamples = audit.minSamples;
  const sampleProgress = `${mlCount}/${minSamples}`;

  const totalRowCount = mlRows.reduce((sum, r) => sum + r.metrics.sampleCount, 0);
  const parallelizableRate =
    totalRowCount > 0
      ? mlRows.reduce(
          (sum, r) => sum + r.metrics.parallelizableRate * r.metrics.sampleCount,
          0,
        ) / totalRowCount
      : 0;

  const speedupEntries = mlRows
    .filter(
      (r) =>
        r.metrics.medianSpeedupOnParallelizable !== null && r.metrics.parallelizableRate > 0,
    )
    .map((r) => ({
      speedup: r.metrics.medianSpeedupOnParallelizable!,
      weight: Math.max(1, Math.round(r.metrics.parallelizableRate * r.metrics.sampleCount)),
    }));
  const totalSpeedupWeight = speedupEntries.reduce((sum, e) => sum + e.weight, 0);
  const speedup =
    totalSpeedupWeight > 0
      ? speedupEntries.reduce((sum, e) => sum + e.speedup * e.weight, 0) / totalSpeedupWeight
      : undefined;

  const anomalies = detectParallelReworkAnomalies(audit.report.internalComparisons, minSamples);
  const topAnomaly = [...anomalies.values()].sort((a, b) => b.delta - a.delta)[0];

  const painPointHeadline =
    mlCount >= minSamples && parallelizableRate > 0
      ? `约 ${fmtPct(parallelizableRate)} 的多文件改动彼此无依赖，可拆成多路并行`
      : '改多个独立模块时按文件互斥并行，减少串行等待';

  let evidenceReady = false;
  let evidenceSummary = `改 3 个以上文件的样本积累中（${mlCount}/${minSamples}）`;
  let whyRecommended = `目前改 3 个以上文件的历史样本还较少（${mlCount}/${minSamples}），继续正常使用后会自动识别哪些多文件改动可以安全并行。`;

  if (mlCount >= minSamples) {
    evidenceReady = true;
    evidenceSummary =
      speedup !== undefined
        ? `近 ${days} 天多文件任务中约 ${fmtPct(parallelizableRate)} 改的是互不相干的文件，拆成多路并行平均可提速 ${speedup.toFixed(1)} 倍`
        : `近 ${days} 天改 3 个以上文件共 ${mlCount} 次，其中 ${fmtPct(parallelizableRate)} 改的是互不相干的文件`;

    const baseWhy = `扫描你近 ${days} 天改 3 个以上文件的任务，检查每次读写的文件是否互相依赖，发现有 ${fmtPct(parallelizableRate)} 的任务改的是互不相干的文件，却由主线程逐个串行改完。`;
    if (topAnomaly !== undefined) {
      whyRecommended = `${baseWhy}同时发现你在 ${displayAgentLabel(topAnomaly.agent)} 手动派子任务时返工率偏高（${fmtPct(topAnomaly.treatRework)} vs ${fmtPct(topAnomaly.ctrlRework)}），本策略强制每个子任务独占文件列表，避免多路撞改同一文件。`;
    } else {
      whyRecommended = baseWhy;
    }
  }

  const cases: HarnessPlaybookCaseDto[] = audit.topParallelizableEpisodes
    .slice(0, 3)
    .map((ep) => {
      const fileGroups = ep.components
        .slice(0, 4)
        .map((c) => c.touchedFiles.slice(0, 2).map(fileBaseName))
        .filter((g) => g.length > 0);
      return {
        id: ep.episodeId,
        agent: displayAgentLabel(ep.agent),
        projectName: displayProjectName(ep.projectKey),
        occurredAt: ep.startedAt,
        summary: `一次串行改了 ${ep.uniqueMutatedFiles.length} 个文件，其中 ${ep.parallelComponentCount} 组文件彼此无读写依赖，本可拆成多路并行`,
        ...(fileGroups.length > 0 ? { fileGroups } : {}),
        highlightTag: `${ep.parallelComponentCount} 组互不依赖`,
        ...(ep.estimatedSavedMs >= 5_000
          ? { estimatedSavedLabel: `预计可省 ${formatDurationMs(ep.estimatedSavedMs)}` }
          : {}),
      };
    });

  const recommendBySource = new Map<HarnessPackSourceId, AgentRecommendInfo>();
  for (const sourceId of HARNESS_PACK_SUPPORTED_SOURCES) {
    const normalized = normalizeSmartflowAgent(sourceId);
    const stats = mlByAgent.get(normalized);
    if (anomalies.has(normalized)) {
      recommendBySource.set(sourceId, {
        recommended: true,
        recommendReason: '手动并行返工偏高 · 需文件互斥约束',
      });
    } else if (
      stats !== undefined &&
      stats.sampleCount >= minSamples &&
      stats.parallelizableRate >= 0.25 &&
      stats.subagentUsageRate < 0.2
    ) {
      recommendBySource.set(sourceId, {
        recommended: true,
        recommendReason: `${fmtPct(stats.parallelizableRate)} 大活可并行 · 当前并行率 ${fmtPct(stats.subagentUsageRate)}`,
      });
    }
  }

  return {
    evidenceSummary,
    evidenceReady,
    sampleProgress,
    painPointHeadline,
    whyRecommended,
    cases,
    recommendBySource,
  };
}

function computeSmallTaskOverheadRatio(
  comparisons: readonly InternalCohortComparison[],
): number | null {
  const sComps = comparisons.filter(
    (c) => c.scale === 'S' && c.treatment.sampleCount > 0 && c.control.sampleCount > 0,
  );
  if (sComps.length === 0) return null;

  const comparableOnly = sComps.filter((c) => c.status === 'comparable');
  const pool = comparableOnly.length > 0 ? comparableOnly : sComps;

  let maxRatio: number | null = null;
  for (const comp of pool) {
    if (comp.control.medianDurationPerFileMs <= 0) continue;
    const ratio = comp.treatment.medianDurationPerFileMs / comp.control.medianDurationPerFileMs;
    if (maxRatio === null || ratio > maxRatio) {
      maxRatio = ratio;
    }
  }
  return maxRatio;
}

function buildSmallTaskPlaybookData(
  audit: AuditHarnessEfficacyResult,
  days: number,
  sByAgent: ReadonlyMap<string, AgentBucketAggregate>,
  enabledBySource: ReadonlyMap<HarnessPackSourceId, ReadonlySet<HarnessPlaybookId>>,
  playbookEvalByKey: ReadonlyMap<string, PlaybookAdoptionEvaluation>,
  legacyEvaluationByAgent: ReadonlyMap<string, AgentAdoptionEvaluation>,
  useLegacyFallback: boolean,
): PlaybookDerivedData {
  const sRows = audit.report.matrix.filter((r) => r.scale === 'S');
  const sCount = audit.scaleCounts.S;
  const minSamples = audit.minSamples;
  const sampleProgress = `${sCount}/${minSamples}`;

  const totalRowCount = sRows.reduce((sum, r) => sum + r.metrics.sampleCount, 0);
  const medianDurPerFile =
    totalRowCount > 0
      ? sRows.reduce(
          (sum, r) => sum + r.metrics.medianDurationPerFileMs * r.metrics.sampleCount,
          0,
        ) / totalRowCount
      : 0;

  const tightenAgents = useLegacyFallback
    ? (audit.abReport?.evaluations ?? [])
        .filter((ev) => ev.isActive && ev.verdict === 'tighten_small_task_floor')
        .map((ev) => displayAgentLabel(ev.agent))
    : [...playbookEvalByKey.values()]
        .filter(
          (ev) =>
            ev.isActive &&
            ev.playbookId === 'small-task-fast-path' &&
            ev.verdict === 'tighten_small_task_floor',
        )
        .map((ev) => displayAgentLabel(ev.agent));

  const painPointHeadline = '1~2 个文件的小改直接原地完成，避免额外等待';
  const durText =
    medianDurPerFile > 0 ? `（平均单文件耗时 ${formatDurationMs(medianDurPerFile)}）` : '';

  let evidenceReady = false;
  let evidenceSummary: string;
  if (sCount < minSamples) {
    evidenceSummary =
      tightenAgents.length > 0
        ? `改 1~2 个文件的小活样本积累中（${sCount}/${minSamples}，${tightenAgents.join('、')} 出现小活变慢预警）`
        : `改 1~2 个文件的小活样本积累中（${sCount}/${minSamples}）`;
  } else {
    evidenceReady = true;
    evidenceSummary =
      tightenAgents.length > 0
        ? `近 ${days} 天共 ${sCount} 次 1~2 文件小改${durText}，${tightenAgents.join('、')} 出现过度列清单或派子任务导致变慢，建议开启防拖慢护栏`
        : `近 ${days} 天共 ${sCount} 次 1~2 文件小改${durText}，保持直接原地完成可守住极速响应`;
  }

  const overheadRatio = computeSmallTaskOverheadRatio(audit.report.internalComparisons);
  let whyRecommended: string;
  if (overheadRatio !== null && overheadRatio >= 1.3) {
    whyRecommended = `实测改 1~2 个文件的小活时，如果额外建清单或派子任务，平均耗时反而高出约 ${overheadRatio.toFixed(1)} 倍；这条规则用于守住简单修改的极速响应。`;
  } else if (sCount < minSamples) {
    whyRecommended = `目前 1~2 个文件的小改样本还较少（${sCount}/${minSamples}），建议在开启大活规则时同步启用本护栏，避免小改动也触发繁琐流程。`;
  } else {
    whyRecommended =
      '改 1~2 个文件的确定性小活如果也套用大活流程，会凭空多出建清单与派子任务的等待耗时；这条护栏规则让小改继续原地秒回。';
  }
  if (tightenAgents.length > 0) {
    whyRecommended += ` 另外，${tightenAgents.join('、')} 已触发小活变慢预警，建议保持或立即开启本护栏。`;
  }

  const cases: HarnessPlaybookCaseDto[] = audit.topSmallTaskOverheadEpisodes
    .slice(0, 3)
    .map((ep) => {
      const what =
        ep.usedPlanTool && ep.usedSubagent
          ? '阶段清单和子任务'
          : ep.usedPlanTool
            ? '阶段清单'
            : '子任务';
      return {
        id: ep.episodeId,
        agent: displayAgentLabel(ep.agent),
        projectName: displayProjectName(ep.projectKey),
        occurredAt: ep.startedAt,
        summary: `仅改了 ${ep.uniqueMutatedFiles.length} 个文件（${summarizeFiles(ep.uniqueMutatedFiles)}），却触发了${what}，总耗时 ${formatDurationMs(ep.durationMs)}`,
        highlightTag: `仅改 ${ep.uniqueMutatedFiles.length} 文件 · 耗时 ${formatDurationMs(ep.durationMs)}`,
      };
    });

  const recommendBySource = new Map<HarnessPackSourceId, AgentRecommendInfo>();
  for (const sourceId of HARNESS_PACK_SUPPORTED_SOURCES) {
    const normalized = normalizeSmartflowAgent(sourceId);
    const enabledSet = enabledBySource.get(sourceId);
    const hasBigTask =
      (enabledSet?.has('checklist-anchoring') ?? false) ||
      (enabledSet?.has('disjoint-parallel-subagents') ?? false);
    const enabledSelf = enabledSet?.has('small-task-fast-path') ?? false;
    const ev = useLegacyFallback
      ? legacyEvaluationByAgent.get(normalized)
      : playbookEvalByKey.get(`${normalized}::small-task-fast-path`);
    const sStats = sByAgent.get(normalized);

    if (ev?.isActive && ev.verdict === 'tighten_small_task_floor') {
      recommendBySource.set(sourceId, {
        recommended: true,
        recommendReason: '触发小活变慢预警 · 建议开启防过度仪式护栏',
      });
    } else if (
      sStats !== undefined &&
      sStats.sampleCount >= minSamples &&
      sStats.planUsageRate + sStats.subagentUsageRate >= 0.15
    ) {
      const rate = Math.min(1, sStats.planUsageRate + sStats.subagentUsageRate);
      recommendBySource.set(sourceId, {
        recommended: true,
        recommendReason: `${fmtPct(rate)} 小活触发了大活流程 · 建议加护栏`,
      });
    } else if (hasBigTask && !enabledSelf) {
      recommendBySource.set(sourceId, {
        recommended: true,
        recommendReason: '已开启大活策略 · 建议配套护栏防小活变慢',
      });
    }
  }

  return {
    evidenceSummary,
    evidenceReady,
    sampleProgress,
    painPointHeadline,
    whyRecommended,
    cases,
    recommendBySource,
  };
}

function deriveTargetedVerifyData(
  audit: AuditHarnessEfficacyResult,
  days: number,
  mlByAgent: ReadonlyMap<string, AgentBucketAggregate>,
): PlaybookDerivedData {
  const mlCount = audit.scaleCounts.M + audit.scaleCounts.L;
  const minSamples = audit.minSamples;
  const sampleProgress = `${mlCount}/${minSamples}`;

  const mlAgents = [...mlByAgent.values()];
  const avgVerifiedPass = weightedAgentRate(mlAgents, (a) => a.verifiedPassRate);
  const avgReworkRate = weightedAgentRate(mlAgents, (a) => a.reworkRate);
  const evidenceReady = mlCount >= minSamples;

  const painPointHeadline =
    evidenceReady && avgVerifiedPass < 0.5
      ? `多文件改完直接交差，近期仅 ${fmtPct(avgVerifiedPass)} 有通过的验证记录`
      : '在多文件改动后把局部单测与类型检查前移，减少交付后返工';

  const evidenceSummary = evidenceReady
    ? `近 ${days} 天改 3 个以上文件共 ${mlCount} 次，改后验真通过率 ${fmtPct(avgVerifiedPass)}、返工率 ${fmtPct(avgReworkRate)}`
    : `改 3 个以上文件的样本积累中（${mlCount}/${minSamples}）`;

  const lowVerifyAgents = mlAgents
    .filter((a) => a.sampleCount >= minSamples && a.verifiedPassRate < 0.35)
    .sort((a, b) => a.verifiedPassRate - b.verifiedPassRate);

  let whyRecommended: string;
  if (!evidenceReady) {
    whyRecommended = `目前改 3 个以上文件的历史样本还较少（${mlCount}/${minSamples}），可先预览规则，继续正常使用后会自动补齐验真对比数据。`;
  } else if (lowVerifyAgents.length > 0) {
    const lowNames = lowVerifyAgents.map((a) => displayAgentLabel(a.agent)).join('、');
    whyRecommended = `${lowNames} 近期多文件改动后验真通过率偏低，开启后要求改完先跑局部测试或类型检查，能显著压低多轮返工。`;
  } else if (avgVerifiedPass < 0.5) {
    whyRecommended = `近 ${days} 天多文件改动后整体仅 ${fmtPct(avgVerifiedPass)} 有通过的验证记录，开启后把受影响模块的快速单测和类型检查前移，能提前拦截回归并压低多轮返工。`;
  } else {
    whyRecommended = `近 ${days} 天改 3 个以上文件共 ${mlCount} 次，当前改后验真通过率为 ${fmtPct(avgVerifiedPass)}。保持在末次改动后运行受影响模块的快速测试或类型检查，有助于稳住修改质量。`;
  }

  const cases: HarnessPlaybookCaseDto[] = (audit.topUnverifiedMutationEpisodes ?? [])
    .slice(0, 3)
    .map((ep) => {
      const durText = formatDurationMs(ep.durationMs);
      const reworkText = ep.reworkCount > 0 ? `，期间返工 ${ep.reworkCount} 次` : '';
      return {
        id: ep.episodeId,
        agent: displayAgentLabel(ep.agent),
        projectName: displayProjectName(ep.projectKey),
        occurredAt: 0,
        summary: `改了 ${ep.mutatedFileCount} 个文件（${summarizeFiles(ep.touchedFiles, 3)}）后未运行通过校验${reworkText}，总耗时 ${durText}`,
        highlightTag:
          ep.reworkCount > 0
            ? `未验真 · 返工 ${ep.reworkCount} 次`
            : `改 ${ep.mutatedFileCount} 文件未验真 · 耗时 ${durText}`,
      };
    });

  const recommendBySource = new Map<HarnessPackSourceId, AgentRecommendInfo>();
  for (const sourceId of HARNESS_PACK_SUPPORTED_SOURCES) {
    const stats = mlByAgent.get(normalizeSmartflowAgent(sourceId));
    if (
      stats !== undefined &&
      stats.sampleCount >= minSamples &&
      stats.verifiedPassRate < 0.35
    ) {
      recommendBySource.set(sourceId, {
        recommended: true,
        recommendReason: `多文件改动后仅 ${fmtPct(stats.verifiedPassRate)} 有通过的验证记录`,
      });
    }
  }

  return {
    evidenceSummary,
    evidenceReady,
    sampleProgress,
    painPointHeadline,
    whyRecommended,
    cases,
    recommendBySource,
  };
}

function isPlaybookEnabledForSource(
  enabledBySource: ReadonlyMap<HarnessPackSourceId, ReadonlySet<HarnessPlaybookId>>,
  sourceId: string,
  playbookId: HarnessPlaybookId,
): boolean {
  return enabledBySource.get(sourceId as HarnessPackSourceId)?.has(playbookId) ?? false;
}

function buildWarningActionFields(
  verdict: PlaybookAdoptionEvaluation['verdict'],
  sourceId: string,
  playbookId: HarnessPlaybookId,
  enabledBySource: ReadonlyMap<HarnessPackSourceId, ReadonlySet<HarnessPlaybookId>>,
): {
  readonly playbookId: HarnessPlaybookId;
  readonly actionType?: HarnessWorkshopInsightActionType;
  readonly actionLabel?: string;
} {
  if (verdict === 'rollback_recommended') {
    return {
      playbookId,
      actionType: 'rollback_playbook',
      actionLabel: '一键撤回',
    };
  }
  if (verdict === 'tighten_small_task_floor') {
    if (!isPlaybookEnabledForSource(enabledBySource, sourceId, 'small-task-fast-path')) {
      return {
        playbookId,
        actionType: 'enable_small_task_guard',
        actionLabel: '开启小活护栏',
      };
    }
    return {
      playbookId,
      actionType: 'rollback_playbook',
      actionLabel: '一键撤回',
    };
  }
  return { playbookId };
}

function buildInsightsFromPlaybooks(
  evaluations: readonly PlaybookAdoptionEvaluation[],
  enabledBySource: ReadonlyMap<HarnessPackSourceId, ReadonlySet<HarnessPlaybookId>>,
): HarnessWorkshopInsightDto[] {
  const mapped: HarnessWorkshopInsightDto[] = [];

  for (const ev of evaluations) {
    const sourceId = toVigilSourceId(ev.agent);
    if (!ev.isActive || !isPlaybookEnabledForSource(enabledBySource, sourceId, ev.playbookId)) {
      continue;
    }

    const label = displayAgentLabel(sourceId);
    const pbTitle = playbookTitleOf(ev.playbookId);
    const scale = ev.playbookId === 'small-task-fast-path' ? 'S' : 'M/L';

    if (ev.verdict === 'rollback_recommended') {
      const actionFields = buildWarningActionFields(
        ev.verdict,
        sourceId,
        ev.playbookId,
        enabledBySource,
      );
      mapped.push({
        id: `ab:${sourceId}:${ev.playbookId}:rollback_recommended`,
        kind: 'ab_rollback_recommended',
        scale,
        agent: sourceId,
        title: `${label} 开启「${pbTitle}」后效果下滑，建议回退或调整`,
        summary:
          ev.warnings[0] ??
          '开启后多文件任务的返工、纠偏或耗时指标出现退化，建议先关闭相关规则或调高触发门槛。',
        severity: 'warning',
        ...actionFields,
      });
    } else if (ev.verdict === 'low_compliance') {
      mapped.push({
        id: `ab:${sourceId}:${ev.playbookId}:low_compliance`,
        kind: 'ab_low_compliance',
        scale,
        agent: sourceId,
        title: `${label} 较常忽略已开启的「${pbTitle}」`,
        summary: `按规则执行比例仅 ${fmtPct(ev.complianceRate)}，可尝试一键置顶规则提高权重，或直接关闭减少上下文噪音。`,
        severity: 'warning',
        playbookId: ev.playbookId,
      });
    } else if (ev.verdict === 'tighten_small_task_floor') {
      const smallGuardEnabled = isPlaybookEnabledForSource(
        enabledBySource,
        sourceId,
        'small-task-fast-path',
      );
      const actionFields = buildWarningActionFields(
        ev.verdict,
        sourceId,
        ev.playbookId,
        enabledBySource,
      );
      mapped.push({
        id: `ab:${sourceId}:${ev.playbookId}:tighten_small_task_floor`,
        kind: 'ab_tighten_small_task_floor',
        scale: 'S',
        agent: sourceId,
        title: `${label} 处理 1~2 文件小改时存在过度流程耗时`,
        summary: smallGuardEnabled
          ? '已开启小活护栏但小规模修改耗时仍偏高，建议先撤回当前规则或收紧触发门槛。'
          : ev.warnings[0] ??
            '开启策略后小规模修改耗时上升，建议开启「小活直改防过度仪式感」守住响应速度。',
        severity: 'warning',
        ...actionFields,
      });
    } else if (ev.verdict === 'effective') {
      mapped.push({
        id: `ab:${sourceId}:${ev.playbookId}:effective`,
        kind: 'ab_effective',
        scale,
        agent: ev.agent,
        title: `${label} 已验证产生正向效率收益`,
        summary: `开启「${pbTitle}」后整体指标改善（按规则执行比例 ${fmtPct(ev.complianceRate)}），建议保持开启。`,
        severity: 'positive',
      });
    }
  }

  return mapped;
}

function buildInsightsFromLegacy(
  evaluations: readonly AgentAdoptionEvaluation[],
  enabledBySource: ReadonlyMap<HarnessPackSourceId, ReadonlySet<HarnessPlaybookId>>,
): HarnessWorkshopInsightDto[] {
  const mapped: HarnessWorkshopInsightDto[] = [];

  for (const ev of evaluations) {
    const sourceId = toVigilSourceId(ev.agent);
    const enabledSet = enabledBySource.get(sourceId as HarnessPackSourceId);
    if (!ev.isActive || enabledSet === undefined || enabledSet.size === 0) {
      continue;
    }

    const label = displayAgentLabel(sourceId);
    if (ev.verdict === 'rollback_recommended') {
      mapped.push({
        id: `ab:${sourceId}:rollback_recommended`,
        kind: 'ab_rollback_recommended',
        scale: 'M/L',
        agent: sourceId,
        title: `${label} 开启效率策略后效果下滑，建议回退或调整`,
        summary: '开启后多文件任务的返工、纠偏或耗时指标出现退化，建议先关闭相关规则或调高触发门槛。',
        severity: 'warning',
      });
    } else if (ev.verdict === 'low_compliance') {
      mapped.push({
        id: `ab:${sourceId}:low_compliance`,
        kind: 'ab_low_compliance',
        scale: 'M/L',
        agent: sourceId,
        title: `${label} 较常忽略已开启的效率规则`,
        summary: `按规则执行比例仅 ${fmtPct(ev.compliance.combinedComplianceRate)}，可尝试一键置顶规则提高权重，或直接关闭减少上下文噪音。`,
        severity: 'warning',
      });
    } else if (ev.verdict === 'tighten_small_task_floor') {
      const sRise = Math.max(0, ev.scaleDeltas.S.medianDurationDeltaRatio ?? 0);
      const smallGuardEnabled = enabledSet.has('small-task-fast-path');
      mapped.push({
        id: `ab:${sourceId}:tighten_small_task_floor`,
        kind: 'ab_tighten_small_task_floor',
        scale: 'S',
        agent: sourceId,
        title: `${label} 处理 1~2 文件小改时存在过度流程耗时`,
        summary: `开启策略后小规模修改耗时上升约 ${fmtPct(sRise)}，建议开启「小活直改防过度仪式感」守住响应速度。`,
        severity: 'warning',
        ...(smallGuardEnabled
          ? {}
          : {
              playbookId: 'small-task-fast-path' as const,
              actionType: 'enable_small_task_guard' as const,
              actionLabel: '开启小活护栏',
            }),
      });
    } else if (ev.verdict === 'effective') {
      mapped.push({
        id: `ab:${sourceId}:effective`,
        kind: 'ab_effective',
        scale: 'M/L',
        agent: ev.agent,
        title: `${label} 已验证产生正向效率收益`,
        summary: `开启策略后多文件任务返工与耗时整体改善（按规则执行比例 ${fmtPct(ev.compliance.combinedComplianceRate)}），建议保持开启。`,
        severity: 'positive',
      });
    }
  }

  return mapped;
}

export class HarnessWorkshopService {
  private readonly options: HarnessWorkshopServiceOptions;
  private readonly defaultDays: number;
  private readonly minSamples: number;
  private readonly now: () => number;
  private readonly resolvePlaybooks: (
    sourceId: HarnessPackSourceId,
  ) => readonly HarnessPlaybookId[];
  private readonly resolveRulePinnedToTop: (
    sourceId: HarnessPackSourceId,
  ) => boolean;
  private readonly dismissedStatePath: string | undefined;
  private readonly dismissedKeys = new Set<string>();
  private snapshot: HarnessWorkshopSnapshot;
  private inFlightRefresh: Promise<HarnessWorkshopSnapshot> | undefined;

  constructor(options: HarnessWorkshopServiceOptions = {}) {
    this.options = options;
    this.defaultDays = Math.max(1, Math.floor(options.days ?? 30));
    this.minSamples = Math.max(1, Math.floor(options.minSamples ?? 5));
    this.now = options.now ?? (() => Date.now());
    this.resolvePlaybooks =
      options.resolvePlaybooksForSource ?? defaultResolvePlaybooksForSource;
    this.resolveRulePinnedToTop =
      options.resolveRulePinnedToTopForSource ?? defaultResolveRulePinnedToTopForSource;
    this.dismissedStatePath = this.resolveDismissedStatePath();
    this.loadDismissedKeys();
    this.snapshot = this.buildEmptySnapshot('idle', this.defaultDays);
  }

  markPlaybookDismissed(
    sourceId: HarnessPackSourceId,
    playbookId?: HarnessPlaybookId,
  ): void {
    const targets =
      playbookId !== undefined
        ? [playbookId]
        : HARNESS_PLAYBOOK_CATALOG.map((meta) => meta.id);
    let changed = false;
    for (const id of targets) {
      const key = this.dismissedKey(sourceId, id);
      if (!this.dismissedKeys.has(key)) {
        this.dismissedKeys.add(key);
        changed = true;
      }
    }
    if (changed) {
      this.persistDismissedKeys();
    }
  }

  clearPlaybookDismissed(
    sourceId: HarnessPackSourceId,
    playbookId?: HarnessPlaybookId,
  ): void {
    const targets =
      playbookId !== undefined
        ? [playbookId]
        : HARNESS_PLAYBOOK_CATALOG.map((meta) => meta.id);
    let changed = false;
    for (const id of targets) {
      if (this.dismissedKeys.delete(this.dismissedKey(sourceId, id))) {
        changed = true;
      }
    }
    if (changed) {
      this.persistDismissedKeys();
    }
  }

  getSnapshot(): HarnessWorkshopSnapshot {
    this.snapshot = this.refreshSnapshotPlaybookStates(this.snapshot).snapshot;
    return this.snapshot;
  }

  syncLocalPlaybookStates(): HarnessWorkshopSnapshot {
    const { snapshot, changed } = this.refreshSnapshotPlaybookStates(this.snapshot);
    this.snapshot = snapshot;
    if (changed) {
      this.options.onUpdate?.(this.snapshot);
    }
    return this.snapshot;
  }

  async refresh(options?: {
    readonly days?: number;
    readonly forceSync?: boolean;
  }): Promise<HarnessWorkshopSnapshot> {
    if (this.inFlightRefresh !== undefined) {
      return this.inFlightRefresh;
    }

    const refreshPromise = this.executeRefresh(options).finally(() => {
      this.inFlightRefresh = undefined;
    });
    this.inFlightRefresh = refreshPromise;
    return refreshPromise;
  }

  private async executeRefresh(options?: {
    readonly days?: number;
    readonly forceSync?: boolean;
  }): Promise<HarnessWorkshopSnapshot> {
    const days = Math.max(1, Math.floor(options?.days ?? this.defaultDays));
    const currentRefreshed = this.refreshSnapshotPlaybookStates(this.snapshot).snapshot;
    this.snapshot = {
      ...currentRefreshed,
      status: 'analyzing',
      days,
      errorMessage: undefined,
    };
    this.options.onUpdate?.(this.snapshot);

    // Yield one tick so IPC broadcasts of the 'analyzing' loading state flush immediately
    await new Promise<void>((resolveImmediate) => setImmediate(resolveImmediate));

    const startMs = this.now();
    try {
      if (options?.forceSync === true && this.options.syncBeforeAudit !== undefined) {
        try {
          await this.options.syncBeforeAudit();
        } catch (syncError) {
          this.options.onLog?.(
            `HarnessWorkshop 体检前增量同步失败（已忽略，继续体检）：${errorMessage(syncError)}`,
          );
        }
      }

      const dbPath = this.resolveDbPath();
      if (!existsSync(dbPath)) {
        const nowTs = this.now();
        this.snapshot = this.buildColdStartReadySnapshot(
          days,
          nowTs,
          Math.max(0, nowTs - startMs),
        );
        this.options.onUpdate?.(this.snapshot);
        return this.snapshot;
      }

      const audit = await this.runAudit(dbPath, days, startMs);
      this.snapshot = this.mapAuditToSnapshot(audit, days, this.now());
      this.options.onUpdate?.(this.snapshot);
      return this.snapshot;
    } catch (error) {
      const msg = errorMessage(error);
      this.options.onLog?.(`HarnessWorkshop 后台体检失败：${msg}`);
      const refreshed = this.refreshSnapshotPlaybookStates(this.snapshot).snapshot;
      this.snapshot = {
        ...refreshed,
        status: 'error',
        days,
        errorMessage: msg,
      };
      this.options.onUpdate?.(this.snapshot);
      return this.snapshot;
    }
  }

  private async runAudit(
    dbPath: string,
    days: number,
    nowTs: number,
  ): Promise<AuditHarnessEfficacyResult> {
    if (this.options.auditRunner !== undefined) {
      return this.options.auditRunner({
        dbPath,
        days,
        minSamples: this.minSamples,
        nowTs,
      });
    }

    const cliPath = this.options.cliPath ?? resolveDefaultSmartflowCliPath();
    if (this.options.now === undefined && existsSync(cliPath)) {
      return this.runAuditViaCli(cliPath, dbPath, days);
    }

    const store = new SqliteTraceStore(dbPath, { readOnly: true });
    try {
      return new AuditHarnessEfficacy(store).execute({
        days,
        minSamples: this.minSamples,
        includeAb: true,
        now: nowTs,
      });
    } finally {
      store.close();
    }
  }

  private runAuditViaCli(
    cliPath: string,
    dbPath: string,
    days: number,
  ): Promise<AuditHarnessEfficacyResult> {
    return new Promise<AuditHarnessEfficacyResult>((resolvePromise, rejectPromise) => {
      const args = [
        cliPath,
        'harness-audit',
        '--ab',
        '--days',
        String(days),
        '--min-samples',
        String(this.minSamples),
        '--json',
        '--db',
        dbPath,
      ];
      const child = spawn(process.execPath, args, {
        stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...process.env, NODE_OPTIONS: '--no-warnings' },
      });

      const stdoutChunks: Buffer[] = [];
      const stderrChunks: Buffer[] = [];
      let settled = false;
      let timedOut = false;

      const finish = (error?: Error, result?: AuditHarnessEfficacyResult): void => {
        if (settled) {
          return;
        }
        settled = true;
        clearTimeout(timer);
        if (error !== undefined) {
          rejectPromise(error);
        } else if (result !== undefined) {
          resolvePromise(result);
        }
      };

      const timer = setTimeout(() => {
        timedOut = true;
        try {
          child.kill('SIGTERM');
        } catch {
          // Ignore kill failures on an already-exited child process
        }
        finish(new Error(`smartflow harness-audit timed out after ${AUDIT_CLI_TIMEOUT_MS}ms`));
      }, AUDIT_CLI_TIMEOUT_MS);
      if (typeof timer.unref === 'function') {
        timer.unref();
      }

      child.stdout?.on('data', (chunk: Buffer | string) => {
        stdoutChunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
      });
      child.stderr?.on('data', (chunk: Buffer | string) => {
        stderrChunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
      });
      child.on('error', (error) => {
        finish(error);
      });
      child.on('close', (code, signal) => {
        if (settled) {
          return;
        }
        const stdout = Buffer.concat(stdoutChunks).toString('utf8');
        if (code === 0 && !timedOut) {
          try {
            const braceIndex = stdout.indexOf('{');
            if (braceIndex < 0) {
              throw new Error('smartflow harness-audit output did not contain JSON');
            }
            const parsed = JSON.parse(stdout.slice(braceIndex)) as AuditHarnessEfficacyResult;
            finish(undefined, parsed);
          } catch (parseError) {
            finish(parseError instanceof Error ? parseError : new Error(String(parseError)));
          }
          return;
        }
        const stderr = Buffer.concat(stderrChunks).toString('utf8').trim();
        const reason = signal !== null ? `signal ${signal}` : `exit code ${String(code)}`;
        const detail = stderr.length > 0 ? `: ${stderr.slice(0, 300)}` : '';
        finish(new Error(`smartflow harness-audit failed (${reason})${detail}`));
      });
    });
  }

  private resolveDbPath(): string {
    const explicit = this.options.dbPath?.trim();
    if (explicit !== undefined && explicit.length > 0) {
      return explicit;
    }
    const fromEnv = process.env['AGENT_PULSE_SMARTFLOW_DB_PATH']?.trim();
    if (fromEnv !== undefined && fromEnv.length > 0) {
      return fromEnv;
    }
    return join(homedir(), '.smartflow', 'trace.db');
  }

  private resolveDismissedStatePath(): string | undefined {
    const explicit = this.options.dismissedStatePath?.trim();
    if (explicit !== undefined && explicit.length > 0) {
      return explicit;
    }
    if (this.options.auditRunner !== undefined) {
      return undefined;
    }
    return join(dirname(this.resolveDbPath()), 'harness-dismissed-playbooks.json');
  }

  private dismissedKey(
    sourceId: HarnessPackSourceId,
    playbookId: HarnessPlaybookId,
  ): string {
    return `${sourceId}::${playbookId}`;
  }

  private isPlaybookDismissed(
    sourceId: HarnessPackSourceId,
    playbookId: HarnessPlaybookId,
  ): boolean {
    return this.dismissedKeys.has(this.dismissedKey(sourceId, playbookId));
  }

  private loadDismissedKeys(): void {
    if (this.dismissedStatePath === undefined || !existsSync(this.dismissedStatePath)) {
      return;
    }
    try {
      const raw = readFileSync(this.dismissedStatePath, 'utf8');
      const parsed = JSON.parse(raw) as unknown;
      const entries = Array.isArray(parsed)
        ? parsed
        : parsed !== null &&
            typeof parsed === 'object' &&
            Array.isArray((parsed as { dismissed?: unknown }).dismissed)
          ? (parsed as { dismissed: unknown[] }).dismissed
          : [];
      for (const entry of entries) {
        if (typeof entry === 'string' && entry.includes('::')) {
          this.dismissedKeys.add(entry);
        }
      }
    } catch (error) {
      this.options.onLog?.(
        `HarnessWorkshop 读取撤回记录失败（已忽略）：${errorMessage(error)}`,
      );
    }
  }

  private persistDismissedKeys(): void {
    if (this.dismissedStatePath === undefined) {
      return;
    }
    try {
      mkdirSync(dirname(this.dismissedStatePath), { recursive: true });
      const payload = `${JSON.stringify(
        { version: 1, dismissed: [...this.dismissedKeys].sort() },
        null,
        2,
      )}\n`;
      const tmpPath = `${this.dismissedStatePath}.${process.pid}.${Date.now()}.tmp`;
      writeFileSync(tmpPath, payload, 'utf8');
      renameSync(tmpPath, this.dismissedStatePath);
    } catch (error) {
      this.options.onLog?.(
        `HarnessWorkshop 持久化撤回记录失败：${errorMessage(error)}`,
      );
    }
  }

  private readEnabledMap(): Map<HarnessPackSourceId, ReadonlySet<HarnessPlaybookId>> {
    const enabledBySource = new Map<HarnessPackSourceId, ReadonlySet<HarnessPlaybookId>>();
    for (const sourceId of HARNESS_PACK_SUPPORTED_SOURCES) {
      enabledBySource.set(sourceId, new Set(this.resolvePlaybooks(sourceId)));
    }
    return enabledBySource;
  }

  private readPinnedMap(): Map<HarnessPackSourceId, boolean> {
    const pinnedBySource = new Map<HarnessPackSourceId, boolean>();
    for (const sourceId of HARNESS_PACK_SUPPORTED_SOURCES) {
      pinnedBySource.set(sourceId, this.resolveRulePinnedToTop(sourceId));
    }
    return pinnedBySource;
  }

  private refreshSnapshotPlaybookStates(snapshot: HarnessWorkshopSnapshot): {
    readonly snapshot: HarnessWorkshopSnapshot;
    readonly changed: boolean;
  } {
    const enabledBySource = this.readEnabledMap();
    const pinnedBySource = this.readPinnedMap();
    let changed = false;

    const nextPlaybooks = snapshot.playbooks.map((item) => {
      let itemChanged = false;
      const nextAgents = item.agents.map((agentState) => {
        const sourceId = agentState.sourceId as HarnessPackSourceId;
        const enabled = enabledBySource.get(sourceId)?.has(item.id) ?? false;
        const nextPinned = enabled ? (pinnedBySource.get(sourceId) ?? false) : undefined;
        if (agentState.enabled && !enabled) {
          this.markPlaybookDismissed(sourceId, item.id);
        }
        const shouldSuppressRecommend =
          this.isPlaybookDismissed(sourceId, item.id) ||
          agentState.abVerdict === 'rollback_recommended';
        const hasRecommendFields =
          agentState.recommended === true || agentState.recommendReason !== undefined;
        const suppressChanged = shouldSuppressRecommend && hasRecommendFields;

        if (
          enabled === agentState.enabled &&
          nextPinned === agentState.rulePinnedToTop &&
          !suppressChanged
        ) {
          return agentState;
        }
        itemChanged = true;
        changed = true;
        const {
          rulePinnedToTop: _prevPinned,
          recommended: _prevRecommended,
          recommendReason: _prevRecommendReason,
          ...rest
        } = agentState;
        return {
          ...rest,
          enabled,
          ...(nextPinned !== undefined ? { rulePinnedToTop: nextPinned } : {}),
          ...(shouldSuppressRecommend
            ? {}
            : {
                ...(agentState.recommended !== undefined
                  ? { recommended: agentState.recommended }
                  : {}),
                ...(agentState.recommendReason !== undefined
                  ? { recommendReason: agentState.recommendReason }
                  : {}),
              }),
        };
      });
      return itemChanged ? { ...item, agents: nextAgents } : item;
    });

    const nextInsights = snapshot.insights.filter((insight) => {
      if (insight.severity !== 'warning' || insight.agent === undefined) {
        return true;
      }
      const sourceId = toVigilSourceId(insight.agent);
      const enabledSet = enabledBySource.get(sourceId as HarnessPackSourceId);
      if (enabledSet === undefined || enabledSet.size === 0) {
        return false;
      }
      if (insight.playbookId !== undefined) {
        return enabledSet.has(insight.playbookId);
      }
      return true;
    });
    if (nextInsights.length !== snapshot.insights.length) {
      changed = true;
    }

    if (!changed) {
      return { snapshot, changed: false };
    }
    return {
      snapshot: {
        ...snapshot,
        playbooks: nextPlaybooks,
        insights: nextInsights,
        recommendationCount: computeRecommendationCount(nextPlaybooks),
      },
      changed: true,
    };
  }

  private buildAgentStates(
    playbookId: HarnessPlaybookId,
    enabledBySource: ReadonlyMap<HarnessPackSourceId, ReadonlySet<HarnessPlaybookId>>,
    pinnedBySource: ReadonlyMap<HarnessPackSourceId, boolean>,
    playbookEvalByKey: ReadonlyMap<string, PlaybookAdoptionEvaluation>,
    legacyEvaluationByAgent: ReadonlyMap<string, AgentAdoptionEvaluation>,
    useLegacyFallback: boolean,
    recommendBySource?: ReadonlyMap<HarnessPackSourceId, AgentRecommendInfo>,
  ): HarnessPlaybookAgentState[] {
    return HARNESS_PACK_SUPPORTED_SOURCES.map((sourceId) => {
      const enabled = enabledBySource.get(sourceId)?.has(playbookId) ?? false;
      const rulePinnedToTop = enabled ? (pinnedBySource.get(sourceId) ?? false) : undefined;
      const targetPath = harnessPackDisplayPath(sourceId) ?? '';
      const rulePreview = buildHarnessPlaybookRuleLine(sourceId, playbookId);
      const normAgent = normalizeSmartflowAgent(sourceId);
      const pbEv = playbookEvalByKey.get(`${normAgent}::${playbookId}`);
      const legacyEv = useLegacyFallback ? legacyEvaluationByAgent.get(normAgent) : undefined;
      const rec = recommendBySource?.get(sourceId);
      const suppressRecommend =
        this.isPlaybookDismissed(sourceId, playbookId) ||
        pbEv?.verdict === 'rollback_recommended' ||
        (pbEv === undefined && legacyEv?.verdict === 'rollback_recommended');
      const recFields =
        !suppressRecommend && rec?.recommended === true
          ? {
              recommended: true,
              ...(rec.recommendReason !== undefined
                ? { recommendReason: rec.recommendReason }
                : {}),
            }
          : {};
      const pinnedFields =
        rulePinnedToTop !== undefined ? { rulePinnedToTop } : {};

      if (pbEv !== undefined) {
        const beforeRate =
          pbEv.complianceDelta !== null && Number.isFinite(pbEv.complianceDelta)
            ? Math.max(
                0,
                Math.min(
                  1,
                  Math.round((pbEv.complianceRate - pbEv.complianceDelta) * 10000) / 10000,
                ),
              )
            : undefined;
        return {
          sourceId,
          enabled,
          targetPath,
          rulePreview,
          ...pinnedFields,
          ...recFields,
          abStatus: pbEv.status,
          abVerdict: pbEv.verdict,
          abSampleProgress: `${pbEv.afterSampleCount}/${pbEv.minSamples}`,
          abComplianceRate: pbEv.complianceRate,
          ...(beforeRate !== undefined ? { abBeforeComplianceRate: beforeRate } : {}),
          ...(pbEv.netBenefitScore !== null ? { abNetBenefitScore: pbEv.netBenefitScore } : {}),
          ...(pbEv.evidenceSummary !== undefined ? { abEvidenceSummary: pbEv.evidenceSummary } : {}),
          abRecommendation: pbEv.recommendation,
        };
      }

      if (legacyEv !== undefined) {
        return {
          sourceId,
          enabled,
          targetPath,
          rulePreview,
          ...pinnedFields,
          ...recFields,
          abStatus: legacyEv.status,
          abVerdict: legacyEv.verdict,
          abSampleProgress: `${legacyEv.mlDelta.after.sampleCount}/${legacyEv.minSamples}`,
          abComplianceRate: legacyEv.compliance.combinedComplianceRate,
          ...(legacyEv.netBenefitScore !== null
            ? { abNetBenefitScore: legacyEv.netBenefitScore }
            : {}),
          abRecommendation: legacyEv.recommendation,
        };
      }

      return {
        sourceId,
        enabled,
        targetPath,
        rulePreview,
        ...pinnedFields,
        ...recFields,
        abStatus: 'untracked',
      };
    });
  }

  private buildEmptySnapshot(
    status: HarnessWorkshopSnapshot['status'],
    days: number,
  ): HarnessWorkshopSnapshot {
    const enabledBySource = this.readEnabledMap();
    const pinnedBySource = this.readPinnedMap();
    const emptyPlaybookMap = new Map<string, PlaybookAdoptionEvaluation>();
    const emptyEvalMap = new Map<string, AgentAdoptionEvaluation>();

    const playbooks: HarnessPlaybookItem[] = HARNESS_PLAYBOOK_CATALOG.map((meta) => ({
      id: meta.id,
      title: meta.title,
      subtitle: meta.subtitle,
      mechanism: meta.mechanism,
      evidenceSummary: IDLE_EVIDENCE_SUMMARY,
      evidenceReady: false,
      agents: this.buildAgentStates(
        meta.id,
        enabledBySource,
        pinnedBySource,
        emptyPlaybookMap,
        emptyEvalMap,
        false,
      ),
    }));

    return {
      status,
      days,
      minSamples: this.minSamples,
      scannedSessions: 0,
      totalEpisodes: 0,
      mutatingEpisodes: 0,
      scaleCounts: { S: 0, M: 0, L: 0 },
      playbooks,
      recommendationCount: 0,
      matrix: [],
      insights: [],
    };
  }

  private buildColdStartReadySnapshot(
    days: number,
    analyzedAt: number,
    durationMs: number,
  ): HarnessWorkshopSnapshot {
    const enabledBySource = this.readEnabledMap();
    const pinnedBySource = this.readPinnedMap();
    const emptyPlaybookMap = new Map<string, PlaybookAdoptionEvaluation>();
    const emptyEvalMap = new Map<string, AgentAdoptionEvaluation>();
    const progress = `0/${this.minSamples}`;

    const playbooks: HarnessPlaybookItem[] = HARNESS_PLAYBOOK_CATALOG.map((meta) => {
      const prefix =
        meta.id === 'small-task-fast-path'
          ? '改 1~2 个文件的小活样本积累中'
          : '改 3 个以上文件的样本积累中';
      const painPointHeadline = (() => {
        switch (meta.id) {
          case 'checklist-anchoring':
            return '改 3 个以上文件时先列步骤清单，减少遗漏与返工';
          case 'disjoint-parallel-subagents':
            return '改多个独立模块时按文件互斥并行，减少串行等待';
          case 'small-task-fast-path':
            return '1~2 个文件的小改直接原地完成，避免额外等待';
          case 'targeted-verify-first':
            return '在多文件改动后把局部单测与类型检查前移，减少交付后返工';
        }
      })();
      return {
        id: meta.id,
        title: meta.title,
        subtitle: meta.subtitle,
        mechanism: meta.mechanism,
        evidenceSummary: `${prefix}（${progress}，暂未检测到历史轨迹库）`,
        evidenceReady: false,
        sampleProgress: progress,
        painPointHeadline,
        whyRecommended: `目前历史会话样本较少（${progress}），可先预览各工具的规则效果，继续正常使用后会自动补齐个人对比数据。`,
        cases: [],
        agents: this.buildAgentStates(
          meta.id,
          enabledBySource,
          pinnedBySource,
          emptyPlaybookMap,
          emptyEvalMap,
          false,
        ),
      };
    });

    return {
      status: 'ready',
      days,
      minSamples: this.minSamples,
      lastAnalyzedAt: analyzedAt,
      durationMs,
      scannedSessions: 0,
      totalEpisodes: 0,
      mutatingEpisodes: 0,
      scaleCounts: { S: 0, M: 0, L: 0 },
      playbooks,
      recommendationCount: 0,
      matrix: [],
      insights: [],
    };
  }

  private mapAuditToSnapshot(
    audit: AuditHarnessEfficacyResult,
    days: number,
    analyzedAt: number,
  ): HarnessWorkshopSnapshot {
    const enabledBySource = this.readEnabledMap();
    const pinnedBySource = this.readPinnedMap();
    const rawPlaybookEvals = audit.abReport?.playbookEvaluations;
    const useLegacyFallback = rawPlaybookEvals === undefined || rawPlaybookEvals.length === 0;

    const playbookEvalByKey = new Map<string, PlaybookAdoptionEvaluation>();
    for (const ev of rawPlaybookEvals ?? []) {
      playbookEvalByKey.set(`${normalizeSmartflowAgent(ev.agent)}::${ev.playbookId}`, ev);
    }

    const evaluationByAgent = new Map<string, AgentAdoptionEvaluation>();
    for (const ev of audit.abReport?.evaluations ?? []) {
      evaluationByAgent.set(normalizeSmartflowAgent(ev.agent), ev);
    }

    const mlByAgent = aggregateByAgent(
      audit.report.matrix.filter((r) => r.scale === 'M' || r.scale === 'L'),
    );
    const sByAgent = aggregateByAgent(audit.report.matrix.filter((r) => r.scale === 'S'));

    const dataById: Record<HarnessPlaybookId, PlaybookDerivedData> = {
      'checklist-anchoring': buildChecklistPlaybookData(audit, days, mlByAgent),
      'disjoint-parallel-subagents': buildParallelPlaybookData(audit, days, mlByAgent),
      'small-task-fast-path': buildSmallTaskPlaybookData(
        audit,
        days,
        sByAgent,
        enabledBySource,
        playbookEvalByKey,
        evaluationByAgent,
        useLegacyFallback,
      ),
      'targeted-verify-first': deriveTargetedVerifyData(audit, days, mlByAgent),
    };

    const playbooks: HarnessPlaybookItem[] = HARNESS_PLAYBOOK_CATALOG.map((meta) => {
      const data = dataById[meta.id];
      return {
        id: meta.id,
        title: meta.title,
        subtitle: meta.subtitle,
        mechanism: meta.mechanism,
        evidenceSummary: data.evidenceSummary,
        evidenceReady: data.evidenceReady,
        sampleProgress: data.sampleProgress,
        painPointHeadline: data.painPointHeadline,
        whyRecommended: data.whyRecommended,
        cases: data.cases,
        agents: this.buildAgentStates(
          meta.id,
          enabledBySource,
          pinnedBySource,
          playbookEvalByKey,
          evaluationByAgent,
          useLegacyFallback,
          data.recommendBySource,
        ),
      };
    });

    const matrix: HarnessCohortRowDto[] = audit.report.matrix.map((row) => ({
      agent: row.agent,
      scale: row.scale,
      sampleCount: row.metrics.sampleCount,
      planUsageRate: row.metrics.planUsageRate,
      subagentUsageRate: row.metrics.subagentUsageRate,
      parallelizableRate: row.metrics.parallelizableRate,
      ...(row.metrics.medianSpeedupOnParallelizable !== null
        ? { medianSpeedup: row.metrics.medianSpeedupOnParallelizable }
        : {}),
      reworkRate: row.metrics.reworkRate,
      correctionRate: row.metrics.correctionRate,
      compactionRate: row.metrics.compactionRate,
      medianDurationPerFileMs: row.metrics.medianDurationPerFileMs,
      medianTokensPerFile: row.metrics.medianTokensPerFile,
      verifiedPassRate: row.metrics.verifiedPassRate,
    }));

    const insights = useLegacyFallback
      ? buildInsightsFromLegacy(audit.abReport?.evaluations ?? [], enabledBySource)
      : buildInsightsFromPlaybooks(rawPlaybookEvals, enabledBySource);

    return {
      status: 'ready',
      days,
      minSamples: audit.minSamples,
      lastAnalyzedAt: analyzedAt,
      durationMs: audit.durationMs,
      scannedSessions: audit.scannedSessions,
      totalEpisodes: audit.totalEpisodes,
      mutatingEpisodes: audit.mutatingEpisodes,
      scaleCounts: {
        S: audit.scaleCounts.S,
        M: audit.scaleCounts.M,
        L: audit.scaleCounts.L,
      },
      playbooks,
      recommendationCount: computeRecommendationCount(playbooks),
      matrix,
      insights,
    };
  }
}
