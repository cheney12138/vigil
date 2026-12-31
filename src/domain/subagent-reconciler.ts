import type {
  AgentTopologyNode,
  AgentTopologyNodeKind,
  AgentTopologyNodeStatus,
  AgentTopologyTree,
  DeliveryReceipt,
  ImmuneTraceRecord,
  SubagentActivity,
  SubagentReconciliationReport,
  TechStack,
  TurnProjection,
} from './types.js';
import { classifyFilePath } from './file-classifier.js';
import {
  detectFileTechStack,
  formatTechStackName,
  formatTechStackVerifyHint,
} from './quality-guard.js';
import { buildDeterministicTraceId } from './immune-trace.js';
import { formatCompactDuration } from './command-slo.js';

// ============================================================================
// Pure Layer 2 Cross-Agent Ground-Truth Reconciler & Safe Remediation (M6)
//
// Zero Node I/O, zero LLM calls, zero destructive OS actions (Decision 1A).
// ============================================================================

export interface ReconcileSubagentNodeInput {
  readonly id: string;
  readonly parentId?: string;
  readonly kind: AgentTopologyNodeKind;
  readonly sessionId?: string;
  readonly agentType: string;
  readonly label: string;
  readonly status: AgentTopologyNodeStatus;
  readonly startedAt: number;
  readonly endedAt?: number;
  readonly touchedFiles: readonly string[];
  readonly verifyPassCount: number;
  readonly verifyFailCount: number;
  readonly turn?: TurnProjection;
  readonly subagentActivity?: SubagentActivity;
  readonly orchestratorDeliveryReceipt?: DeliveryReceipt;
}

export interface TopologyTraceMeta {
  readonly waveId: string;
  readonly sessionId: string;
  readonly agent: string;
  readonly projectKey?: string;
  readonly timestamp: number;
}

function uniqueNonEmptyStrings(items: readonly string[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const item of items) {
    const trimmed = item.trim();
    if (trimmed.length === 0 || seen.has(trimmed)) {
      continue;
    }
    seen.add(trimmed);
    result.push(trimmed);
  }
  return result;
}

function uniqueStacks(stacks: readonly TechStack[]): TechStack[] {
  const seen = new Set<TechStack>();
  const result: TechStack[] = [];
  for (const stack of stacks) {
    if (!seen.has(stack)) {
      seen.add(stack);
      result.push(stack);
    }
  }
  return result;
}

function collectStacksFromFiles(files: readonly string[]): TechStack[] {
  const seen = new Set<TechStack>();
  const result: TechStack[] = [];
  for (const file of files) {
    const stack = detectFileTechStack(file);
    if (stack !== undefined && !seen.has(stack)) {
      seen.add(stack);
      result.push(stack);
    }
  }
  return result;
}

function collectCitedFactIds(turn: TurnProjection | undefined): string[] {
  if (turn === undefined) {
    return [];
  }
  const candidates: string[] = [
    turn.id,
    turn.representativeEpisodeId,
    ...turn.episodeIds,
    ...(turn.timeline?.map((step) => step.id) ?? []),
  ];
  return uniqueNonEmptyStrings(candidates);
}

function resolveUncoveredStacks(
  nonExemptFiles: readonly string[],
  receipt: DeliveryReceipt | undefined,
): TechStack[] {
  if (receipt?.uncoveredStacks !== undefined && receipt.uncoveredStacks.length > 0) {
    return uniqueStacks(receipt.uncoveredStacks);
  }
  return collectStacksFromFiles(nonExemptFiles);
}

function isOrchestratorVerifiedAfterChild(
  endedAt: number | undefined,
  childStacks: readonly TechStack[],
  orchestratorReceipt: DeliveryReceipt | undefined,
): boolean {
  if (orchestratorReceipt === undefined || orchestratorReceipt.verdict !== 'verified_pass') {
    return false;
  }
  if (orchestratorReceipt.lastVerifyPassTs === undefined || endedAt === undefined) {
    return false;
  }
  if (orchestratorReceipt.lastVerifyPassTs < endedAt) {
    return false;
  }
  if (childStacks.length === 0) {
    return true;
  }
  const verifiedStacks = orchestratorReceipt.verifiedStacks;
  if (verifiedStacks === undefined || verifiedStacks.length === 0) {
    return false;
  }
  if (verifiedStacks.includes('all')) {
    return true;
  }
  return childStacks.every((stack) => verifiedStacks.includes(stack));
}

function buildActiveSummary(status: AgentTopologyNodeStatus): string {
  switch (status) {
    case 'waiting_user':
      return '等待中';
    case 'stalled':
      return '疑似阻塞';
    case 'running':
    case 'slow':
    default:
      return '执行中';
  }
}

function formatUnverifiedSummary(
  mutatedSourceFiles: number,
  uncoveredStacks: readonly TechStack[],
): string {
  if (uncoveredStacks.length > 0) {
    const stackLabels = uncoveredStacks.map(formatTechStackName).join('、');
    return `改 ${mutatedSourceFiles} 个文件（${stackLabels}）· 末次改动后 0 次编译/单测验真`;
  }
  return `改 ${mutatedSourceFiles} 个文件 · 末次改动后 0 次编译/单测验真`;
}

function formatFilePreview(files: readonly string[], maxCount = 5): string {
  const unique = uniqueNonEmptyStrings(files);
  if (unique.length === 0) {
    return '';
  }
  const shown = unique.slice(0, maxCount).map((f) => `\`${f}\``);
  if (unique.length > maxCount) {
    return `${shown.join('、')} 等 ${unique.length} 个文件`;
  }
  return shown.join('、');
}

function reconcileOrchestratorNode(
  input: ReconcileSubagentNodeInput,
  nonExemptFiles: readonly string[],
  mutatedSourceFiles: number,
  citedFactIds: readonly string[],
): SubagentReconciliationReport {
  const receipt = input.turn?.deliveryReceipt;
  const baseCounts = {
    verifyPassCount: input.verifyPassCount,
    verifyFailCount: input.verifyFailCount,
    ...(citedFactIds.length > 0 ? { citedFactIds } : {}),
  };

  if (receipt !== undefined) {
    switch (receipt.verdict) {
      case 'verified_pass':
        return {
          verdict: 'verified_pass',
          summary: receipt.summary,
          claimedCompleted: input.status === 'done',
          mutatedSourceFiles,
          ...baseCounts,
        };
      case 'read_only':
        return {
          verdict: 'read_only',
          summary: receipt.summary,
          claimedCompleted: input.status === 'done',
          mutatedSourceFiles: 0,
          ...baseCounts,
        };
      case 'failing_exit': {
        const uncoveredStacks = resolveUncoveredStacks(nonExemptFiles, receipt);
        return {
          verdict: 'failing_claim',
          summary: receipt.summary,
          claimedCompleted: input.status === 'done',
          mutatedSourceFiles,
          ...(uncoveredStacks.length > 0 ? { uncoveredStacks } : {}),
          ...baseCounts,
        };
      }
      case 'unverified_mutation': {
        const uncoveredStacks = resolveUncoveredStacks(nonExemptFiles, receipt);
        return {
          verdict: 'unverified_claim',
          summary: receipt.summary,
          claimedCompleted: input.status === 'done',
          mutatedSourceFiles,
          ...(uncoveredStacks.length > 0 ? { uncoveredStacks } : {}),
          ...baseCounts,
        };
      }
    }
  }

  if (input.status === 'failed') {
    const uncoveredStacks = collectStacksFromFiles(nonExemptFiles);
    return {
      verdict: 'failing_claim',
      summary: mutatedSourceFiles > 0 ? `改 ${mutatedSourceFiles} 文件 · 校验失败` : '执行失败',
      claimedCompleted: false,
      mutatedSourceFiles,
      ...(uncoveredStacks.length > 0 ? { uncoveredStacks } : {}),
      ...baseCounts,
    };
  }

  if (mutatedSourceFiles === 0) {
    return {
      verdict: 'read_only',
      summary: input.touchedFiles.length > 0 ? '仅改文档/配置 · 无需代码验真' : '只读调度 · 无代码改动',
      claimedCompleted: input.status === 'done',
      mutatedSourceFiles: 0,
      ...baseCounts,
    };
  }

  if (input.verifyPassCount > 0 && input.verifyFailCount === 0) {
    return {
      verdict: 'verified_pass',
      summary: `改 ${mutatedSourceFiles} 文件 · 已验真通过`,
      claimedCompleted: input.status === 'done',
      mutatedSourceFiles,
      ...baseCounts,
    };
  }

  if (input.verifyFailCount > 0 && input.verifyPassCount === 0) {
    const uncoveredStacks = collectStacksFromFiles(nonExemptFiles);
    return {
      verdict: 'failing_claim',
      summary: `改 ${mutatedSourceFiles} 文件 · 校验仍失败未修复`,
      claimedCompleted: input.status === 'done',
      mutatedSourceFiles,
      ...(uncoveredStacks.length > 0 ? { uncoveredStacks } : {}),
      ...baseCounts,
    };
  }

  const uncoveredStacks = collectStacksFromFiles(nonExemptFiles);
  return {
    verdict: 'unverified_claim',
    summary: formatUnverifiedSummary(mutatedSourceFiles, uncoveredStacks),
    claimedCompleted: input.status === 'done',
    mutatedSourceFiles,
    ...(uncoveredStacks.length > 0 ? { uncoveredStacks } : {}),
    ...baseCounts,
  };
}

function reconcileFinishedChildNode(
  input: ReconcileSubagentNodeInput,
  nonExemptFiles: readonly string[],
  mutatedSourceFiles: number,
  citedFactIds: readonly string[],
): SubagentReconciliationReport {
  const receipt = input.turn?.deliveryReceipt;
  const baseCounts = {
    verifyPassCount: input.verifyPassCount,
    verifyFailCount: input.verifyFailCount,
    ...(citedFactIds.length > 0 ? { citedFactIds } : {}),
  };

  const isFailed =
    input.status === 'failed' ||
    input.subagentActivity?.status === 'fail' ||
    receipt?.verdict === 'failing_exit';

  if (input.kind === 'in_session_subagent') {
    if (isFailed) {
      const uncoveredStacks = resolveUncoveredStacks(nonExemptFiles, receipt);
      return {
        verdict: 'failing_claim',
        summary: '子代理执行失败',
        claimedCompleted: false,
        mutatedSourceFiles,
        ...(uncoveredStacks.length > 0 ? { uncoveredStacks } : {}),
        ...baseCounts,
      };
    }
    if (mutatedSourceFiles === 0) {
      return {
        verdict: 'read_only',
        summary: '只读或无源码改动',
        claimedCompleted: true,
        mutatedSourceFiles: 0,
        ...baseCounts,
      };
    }
  }

  if (isFailed) {
    const uncoveredStacks = resolveUncoveredStacks(nonExemptFiles, receipt);
    if (
      input.status === 'done' &&
      mutatedSourceFiles > 0 &&
      isOrchestratorVerifiedAfterChild(
        input.endedAt,
        uncoveredStacks,
        input.orchestratorDeliveryReceipt,
      )
    ) {
      return {
        verdict: 'verified_pass',
        summary: `改 ${mutatedSourceFiles} 文件 · 主控后续已修复验真`,
        claimedCompleted: true,
        mutatedSourceFiles,
        verifiedByOrchestrator: true,
        ...baseCounts,
      };
    }
    return {
      verdict: 'failing_claim',
      summary:
        mutatedSourceFiles > 0 ? `改 ${mutatedSourceFiles} 文件 · 校验仍失败未修复` : '子代理执行失败',
      claimedCompleted: input.status === 'done',
      mutatedSourceFiles,
      ...(uncoveredStacks.length > 0 ? { uncoveredStacks } : {}),
      ...baseCounts,
    };
  }

  // Zero false positive on read-only / docs-only workers
  if (mutatedSourceFiles === 0) {
    return {
      verdict: 'read_only',
      summary:
        input.touchedFiles.length > 0 ? '仅改文档/配置 · 无需代码验真' : '只读调研 · 无代码改动',
      claimedCompleted: true,
      mutatedSourceFiles: 0,
      ...baseCounts,
    };
  }

  // Verified pass by self
  if (
    receipt?.verdict === 'verified_pass' ||
    (receipt === undefined && input.verifyPassCount > 0 && input.verifyFailCount === 0)
  ) {
    return {
      verdict: 'verified_pass',
      summary: receipt?.summary ?? `改 ${mutatedSourceFiles} 文件 · 已验真通过`,
      claimedCompleted: true,
      mutatedSourceFiles,
      ...baseCounts,
    };
  }

  // Failing claim (explicit verifyFailCount without passing verify)
  if (input.verifyFailCount > 0 && input.verifyPassCount === 0) {
    const uncoveredStacks = resolveUncoveredStacks(nonExemptFiles, receipt);
    if (
      input.status === 'done' &&
      isOrchestratorVerifiedAfterChild(
        input.endedAt,
        uncoveredStacks,
        input.orchestratorDeliveryReceipt,
      )
    ) {
      return {
        verdict: 'verified_pass',
        summary: `改 ${mutatedSourceFiles} 文件 · 主控后续已修复验真`,
        claimedCompleted: true,
        mutatedSourceFiles,
        verifiedByOrchestrator: true,
        ...baseCounts,
      };
    }
    return {
      verdict: 'failing_claim',
      summary: `改 ${mutatedSourceFiles} 文件 · 校验仍失败未修复`,
      claimedCompleted: input.status === 'done',
      mutatedSourceFiles,
      ...(uncoveredStacks.length > 0 ? { uncoveredStacks } : {}),
      ...baseCounts,
    };
  }

  // Orchestrator Post-Verification Exemption (CRITICAL Anti-FP Rule)
  const childStacks = resolveUncoveredStacks(nonExemptFiles, receipt);
  if (
    isOrchestratorVerifiedAfterChild(
      input.endedAt,
      childStacks,
      input.orchestratorDeliveryReceipt,
    )
  ) {
    return {
      verdict: 'verified_pass',
      summary: `改 ${mutatedSourceFiles} 文件 · 已由主控统一验真`,
      claimedCompleted: true,
      mutatedSourceFiles,
      verifiedByOrchestrator: true,
      ...baseCounts,
    };
  }

  // Unverified claim
  return {
    verdict: 'unverified_claim',
    summary: formatUnverifiedSummary(mutatedSourceFiles, childStacks),
    claimedCompleted: input.status === 'done',
    mutatedSourceFiles,
    ...(childStacks.length > 0 ? { uncoveredStacks: childStacks } : {}),
    ...baseCounts,
  };
}

/**
 * Deterministically reconciles a topology node's claimed completion against
 * ground-truth file mutations, verification counts, and orchestrator post-verification.
 */
export function reconcileSubagentNode(
  input: ReconcileSubagentNodeInput,
): SubagentReconciliationReport {
  const cleanTouched = uniqueNonEmptyStrings(input.touchedFiles);
  const nonExemptFiles = cleanTouched.filter(
    (file) => classifyFilePath(file).countsForDefaultDeliveryGate,
  );
  const receiptMutated = input.turn?.deliveryReceipt?.mutatedSourceFiles ?? 0;
  const mutatedSourceFiles =
    input.turn?.deliveryReceipt !== undefined
      ? Math.max(nonExemptFiles.length, receiptMutated)
      : nonExemptFiles.length;
  const citedFactIds = collectCitedFactIds(input.turn);

  // Rule 1 — Still active
  if (
    input.status === 'running' ||
    input.status === 'stalled' ||
    input.status === 'slow' ||
    input.status === 'waiting_user'
  ) {
    return {
      verdict: 'in_progress',
      summary: buildActiveSummary(input.status),
      claimedCompleted: false,
      mutatedSourceFiles,
      verifyPassCount: input.verifyPassCount,
      verifyFailCount: input.verifyFailCount,
      ...(citedFactIds.length > 0 ? { citedFactIds } : {}),
    };
  }

  // Rule 2 — Aborted
  if (input.status === 'aborted') {
    return {
      verdict: 'unknown',
      summary: '已中断',
      claimedCompleted: false,
      mutatedSourceFiles,
      verifyPassCount: input.verifyPassCount,
      verifyFailCount: input.verifyFailCount,
      ...(citedFactIds.length > 0 ? { citedFactIds } : {}),
    };
  }

  // Rule 3 — Orchestrator root
  if (input.kind === 'orchestrator') {
    return reconcileOrchestratorNode(input, nonExemptFiles, mutatedSourceFiles, citedFactIds);
  }

  // Rule 4 & 5 — In-session subagent & finished worker
  return reconcileFinishedChildNode(input, nonExemptFiles, mutatedSourceFiles, citedFactIds);
}

/**
 * Builds a copy-paste-ready safe targeted remediation prompt for problematic
 * topology nodes (Decision 1A: never suggests destructive OS kills).
 */
export function buildTargetedRemediationPrompt(
  node: AgentTopologyNode,
  context?: { readonly waveTitle?: string },
): string | undefined {
  const isStalled = node.status === 'stalled';
  const isUnverified = node.reconciliation.verdict === 'unverified_claim';
  const isFailed = node.status === 'failed' || node.reconciliation.verdict === 'failing_claim';
  const conflicts = node.conflictingFiles ?? [];
  const hasConflicts = conflicts.length > 0;

  if (!isStalled && !isUnverified && !isFailed && !hasConflicts) {
    return undefined;
  }

  const shortId = node.sessionId !== undefined && node.sessionId.length > 0
    ? node.sessionId.slice(0, 8)
    : undefined;
  const nodeIdent = shortId !== undefined ? `${node.label} (${shortId})` : node.label;
  const waveTitle = context?.waveTitle?.trim();
  const header =
    waveTitle !== undefined && waveTitle.length > 0
      ? `请主控 Agent 针对子代理 ${nodeIdent}（波次：${waveTitle}）执行定向处理：`
      : `请主控 Agent 针对子代理 ${nodeIdent} 执行定向处理：`;

  const nonExemptTouched = node.touchedFiles.filter(
    (file) => classifyFilePath(file).countsForDefaultDeliveryGate,
  );
  const displayFiles = nonExemptTouched.length > 0 ? nonExemptTouched : node.touchedFiles;
  const filesPreview = formatFilePreview(displayFiles, 5);

  const lines: string[] = [header];

  if (isStalled) {
    const blockedDuration = formatCompactDuration(node.attribution.blockedMs);
    const detailText =
      node.stalledDetail !== undefined && node.stalledDetail.trim().length > 0
        ? `（${node.stalledDetail.trim()}）`
        : '';
    lines.push(
      `- 阻塞处置：该分支已阻塞 ${blockedDuration}${detailText}。请检查该子代理进度并发送针对性引导（steering），或安全取消并重新派发该分支，不要中断其他健康并发分支。`,
    );
  }

  if (isUnverified) {
    const stacks = node.reconciliation.uncoveredStacks ?? [];
    const verifyHints = uniqueNonEmptyStrings(stacks.map(formatTechStackVerifyHint));
    const hintSuffix = verifyHints.length > 0 ? `（建议校验：${verifyHints.join(' / ')}）` : '';
    const fileDesc =
      filesPreview.length > 0
        ? filesPreview
        : `${node.reconciliation.mutatedSourceFiles} 个源码文件`;
    lines.push(
      `- 补跑验真：该分支修改了 ${fileDesc}，但末次改动后缺少对应校验通过记录${hintSuffix}。请在合入或验收其交付前要求补跑并确认通过。`,
    );
  }

  if (isFailed) {
    const fileDesc = filesPreview.length > 0 ? `（涉及文件：${filesPreview}）` : '';
    lines.push(
      `- 修复失败项：${node.reconciliation.summary}${fileDesc}。请排查具体失败报错，引导该子代理修复并重新验真通过后再合入改动。`,
    );
  }

  if (hasConflicts) {
    const conflictPreview = formatFilePreview(conflicts, 5);
    lines.push(
      `- 消除文件写冲突：与同波次其他分支重叠修改了 ${conflictPreview}。请暂停对重叠文件的并发写入，并重新分配互斥的文件所有权。`,
    );
  }

  return lines.join('\n');
}

/**
 * Pure deterministic bridge from M6 causal topology trees to M5 Runtime Trace Ledger
 * (`immune_shadow` records). Never emits traces for orchestrator, read-only, or
 * orchestrator-verified nodes.
 */
export function evaluateTopologyShadowTraces(
  tree: AgentTopologyTree,
  meta: TopologyTraceMeta,
): readonly ImmuneTraceRecord[] {
  const traces: ImmuneTraceRecord[] = [];

  for (const node of tree.nodes) {
    if (node.kind === 'orchestrator') {
      continue;
    }

    const citedFactIds = node.reconciliation.citedFactIds ?? [];
    const affectedFiles = node.touchedFiles.slice(0, 12);

    if (
      node.reconciliation.verdict === 'unverified_claim' ||
      node.reconciliation.verdict === 'failing_claim'
    ) {
      traces.push({
        traceId: buildDeterministicTraceId([
          'shadow_subagent_unverified_claim',
          meta.waveId,
          node.id,
          node.reconciliation.verdict,
        ]),
        timestamp: meta.timestamp,
        sessionId: meta.sessionId,
        waveId: meta.waveId,
        agent: meta.agent,
        ...(meta.projectKey !== undefined ? { projectKey: meta.projectKey } : {}),
        ruleId: 'shadow_subagent_unverified_claim',
        category: 'immune_shadow',
        mode: 'shadow',
        evidence: {
          citedFactIds,
          summary: `${node.label}：${node.reconciliation.summary}`,
          metrics: {
            mutatedSourceFiles: node.reconciliation.mutatedSourceFiles,
            verifyPassCount: node.reconciliation.verifyPassCount,
            verifyFailCount: node.reconciliation.verifyFailCount,
            elapsedMs: node.attribution.elapsedMs,
          },
          thresholds: {
            minRequiredVerifies: 1,
          },
          affectedFiles,
        },
        counterfactual: {
          status: 'pending',
        },
        userFeedback: 'none',
      });
    }

    if (node.status === 'stalled' && node.attribution.isBottleneck) {
      traces.push({
        traceId: buildDeterministicTraceId([
          'shadow_subagent_silent_stall',
          meta.waveId,
          node.id,
        ]),
        timestamp: meta.timestamp,
        sessionId: meta.sessionId,
        waveId: meta.waveId,
        agent: meta.agent,
        ...(meta.projectKey !== undefined ? { projectKey: meta.projectKey } : {}),
        ruleId: 'shadow_subagent_silent_stall',
        category: 'immune_shadow',
        mode: 'shadow',
        evidence: {
          citedFactIds,
          summary: `${node.label} 阻塞 ${formatCompactDuration(node.attribution.blockedMs)}，成为本波短板`,
          metrics: {
            blockedMs: node.attribution.blockedMs,
            elapsedMs: node.attribution.elapsedMs,
            durationShare: node.attribution.durationShare,
          },
          thresholds: {
            stalledBottleneck: true,
          },
          affectedFiles,
        },
        counterfactual: {
          status: 'pending',
        },
        userFeedback: 'none',
      });
    }
  }

  return traces;
}
