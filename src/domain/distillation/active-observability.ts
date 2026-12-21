import type {
  DistilledRuleKind,
  DistilledRuleObservabilityStatus,
  DistilledRuleRecommendation,
  DistilledActiveRuleItem,
  DistilledObservabilitySummary,
  DistilledRuleAuditRecord,
} from './types.js';

const THIRTY_DAYS_MS = 30 * 86_400_000;

export interface EvaluateDistilledActiveRuleInput {
  readonly level: 'L3_HOOK' | 'L1_RULE' | 'L2_SKILL';
  readonly activeDays: number;
  readonly observedSessions: number;
  readonly denyCount?: number;
  readonly confirmCount?: number;
  readonly overrideAllowCount?: number;
  readonly warnCount?: number;
  readonly overbroadRegex?: boolean;
  readonly guardAction?: 'deny' | 'confirm' | 'warn';
  readonly handbookReadCount?: number;
  readonly fileHintCount?: number;
  readonly violationCount?: number;
  readonly beforeRecurrenceCount?: number;
  readonly afterRecurrenceCount?: number;
  readonly isViolatedStatus?: boolean;
  readonly scriptRunCount?: number;
  readonly bypassCount?: number;
  readonly deliveryGateEnabled?: boolean;
  readonly deliveryGateEligible?: boolean;
  readonly gateBlockCount?: number;
}

export interface DistilledActiveRuleEvaluation {
  readonly ruleKind: DistilledRuleKind;
  readonly status: DistilledRuleObservabilityStatus;
  readonly statusLabel: string;
  readonly verdictReason: string;
  readonly recommendation: DistilledRuleRecommendation;
  readonly recommendationLabel: string;
  readonly totalHits: number;
  readonly precisionRate?: number;
}

function clampNonNegInt(value: number | undefined): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return 0;
  return Math.max(0, Math.floor(value));
}

function formatL3HitBreakdown(params: {
  readonly denyCount: number;
  readonly confirmCount: number;
  readonly warnCount: number;
  readonly overrideAllowCount: number;
  readonly treatOverrideAsConfirmPass?: boolean;
}): string {
  const parts: string[] = [];
  if (params.denyCount > 0) parts.push(`拦停 ${params.denyCount}`);
  if (params.confirmCount > 0) parts.push(`确认 ${params.confirmCount}`);
  if (params.warnCount > 0) parts.push(`告警 ${params.warnCount}`);
  if (params.overrideAllowCount > 0) {
    parts.push(
      params.treatOverrideAsConfirmPass
        ? `确认放行 ${params.overrideAllowCount}`
        : `放行 ${params.overrideAllowCount}`,
    );
  }
  return parts.join(' · ');
}

function evaluateL3Rule(
  input: EvaluateDistilledActiveRuleInput,
  activeDays: number,
  observedSessions: number,
): DistilledActiveRuleEvaluation {
  const denyCount = clampNonNegInt(input.denyCount);
  const confirmCount = clampNonNegInt(input.confirmCount);
  const overrideAllowCount = clampNonNegInt(input.overrideAllowCount);
  const warnCount = clampNonNegInt(input.warnCount);
  const isConfirmGuard = input.guardAction === 'confirm';
  const totalHits = denyCount + confirmCount + overrideAllowCount + warnCount;
  const falsePositiveOverrideCount = isConfirmGuard ? 0 : overrideAllowCount;
  const precisionRate =
    totalHits > 0
      ? Math.max(0, Math.min(1, (totalHits - falsePositiveOverrideCount) / totalHits))
      : undefined;
  const overrideRate = totalHits > 0 ? falsePositiveOverrideCount / totalHits : 0;

  if (
    (falsePositiveOverrideCount >= 2 && overrideRate > 0.3) ||
    input.overbroadRegex === true
  ) {
    const reasonParts: string[] = [];
    if (falsePositiveOverrideCount >= 2 && overrideRate > 0.3) {
      const pct = Math.round(overrideRate * 100);
      reasonParts.push(`累计被人工放行 ${falsePositiveOverrideCount} 次（误伤率 ${pct}%）`);
    }
    if (input.overbroadRegex === true) {
      reasonParts.push('规则正则过于宽泛，易误伤常规操作');
    }
    return {
      ruleKind: 'hard_guard',
      status: 'noisy',
      statusLabel: '误伤偏多',
      verdictReason: `${reasonParts.join('；')}，建议收窄或关闭`,
      recommendation: 'narrow',
      recommendationLabel: '建议收窄或关闭',
      totalHits,
      ...(precisionRate !== undefined ? { precisionRate } : {}),
    };
  }

  const effectiveHits = isConfirmGuard
    ? totalHits
    : denyCount + confirmCount + warnCount;
  if (effectiveHits > 0) {
    const breakdown = formatL3HitBreakdown({
      denyCount,
      confirmCount,
      warnCount,
      overrideAllowCount,
      treatOverrideAsConfirmPass: isConfirmGuard,
    });
    return {
      ruleKind: 'hard_guard',
      status: 'effective',
      statusLabel: '生效中',
      verdictReason:
        breakdown.length > 0
          ? `已命中 ${totalHits} 次（${breakdown}）`
          : `已拦截/告警 ${totalHits} 次`,
      recommendation: 'keep',
      recommendationLabel: '继续保留',
      totalHits,
      ...(precisionRate !== undefined ? { precisionRate } : {}),
    };
  }

  if (activeDays >= 14 && observedSessions >= 5) {
    return {
      ruleKind: 'hard_guard',
      status: 'unnecessary',
      statusLabel: '长期未命中',
      verdictReason: `启用 ${activeDays} 天、历经 ${observedSessions} 个会话仍 0 命中，可考虑关闭减负`,
      recommendation: 'disable',
      recommendationLabel: '可考虑关闭',
      totalHits,
      ...(precisionRate !== undefined ? { precisionRate } : {}),
    };
  }

  return {
    ruleKind: 'hard_guard',
    status: 'observing',
    statusLabel: '观察中',
    verdictReason: `已启用 ${activeDays} 天（观察 ${observedSessions} 个会话），暂未触发`,
    recommendation: 'keep',
    recommendationLabel: '继续观察',
    totalHits,
    ...(precisionRate !== undefined ? { precisionRate } : {}),
  };
}

function evaluateL1Rule(
  input: EvaluateDistilledActiveRuleInput,
  activeDays: number,
  observedSessions: number,
): DistilledActiveRuleEvaluation {
  const handbookReadCount = clampNonNegInt(input.handbookReadCount);
  const fileHintCount = clampNonNegInt(input.fileHintCount);
  const violationCount = clampNonNegInt(input.violationCount);
  const totalHits = handbookReadCount + fileHintCount + violationCount;
  const beforeRecurrenceCount =
    input.beforeRecurrenceCount !== undefined
      ? clampNonNegInt(input.beforeRecurrenceCount)
      : undefined;
  const afterRecurrenceCount =
    input.afterRecurrenceCount !== undefined
      ? clampNonNegInt(input.afterRecurrenceCount)
      : undefined;

  if (
    input.isViolatedStatus === true ||
    violationCount >= 2 ||
    (afterRecurrenceCount ?? 0) >= 2
  ) {
    const recurrence = Math.max(violationCount, afterRecurrenceCount ?? 0);
    return {
      ruleKind: 'soft_rule',
      status: 'violated',
      statusLabel: '多次未遵守',
      verdictReason:
        recurrence > 0
          ? `启用后仍复发 ${recurrence} 次，文字备忘拦不住，建议转为硬门禁`
          : '启用后仍多次未遵守，文字备忘拦不住，建议转为硬门禁',
      recommendation: 'upgrade_to_l3',
      recommendationLabel: '建议转为硬门禁',
      totalHits,
    };
  }

  const beforeVal = beforeRecurrenceCount ?? 0;
  const afterVal = afterRecurrenceCount ?? 0;
  if (
    (beforeVal >= 2 && afterVal < beforeVal) ||
    ((handbookReadCount > 0 || fileHintCount > 0) && afterVal === 0)
  ) {
    let verdictReason: string;
    if (beforeVal >= 2 && afterVal < beforeVal) {
      verdictReason = `启用前曾反复出现 ${beforeVal} 次，启用后降至 ${afterVal} 次，约束正在起效`;
    } else if (fileHintCount > 0) {
      verdictReason = `触达关联文件时已自动提醒 ${fileHintCount} 次且未再复发，规则持续生效中`;
    } else {
      verdictReason = `文字备忘已被查阅 ${handbookReadCount} 次且未再复发，规则持续生效中`;
    }
    return {
      ruleKind: 'soft_rule',
      status: 'effective',
      statusLabel: '生效中',
      verdictReason,
      recommendation: 'keep',
      recommendationLabel: '继续保留',
      totalHits,
    };
  }

  if (
    activeDays >= 14 &&
    observedSessions >= 5 &&
    handbookReadCount === 0 &&
    fileHintCount === 0 &&
    afterVal === 0 &&
    beforeVal === 0
  ) {
    return {
      ruleKind: 'soft_rule',
      status: 'unnecessary',
      statusLabel: '长期未命中',
      verdictReason: `启用 ${activeDays} 天、历经 ${observedSessions} 个会话未被查阅且无相关场景，可考虑关闭减负`,
      recommendation: 'disable',
      recommendationLabel: '可考虑关闭',
      totalHits,
    };
  }

  return {
    ruleKind: 'soft_rule',
    status: 'observing',
    statusLabel: '观察中',
    verdictReason: `已启用 ${activeDays} 天（覆盖 ${observedSessions} 个会话），持续观察中`,
    recommendation: 'keep',
    recommendationLabel: '继续观察',
    totalHits,
  };
}

function evaluateL2Rule(
  input: EvaluateDistilledActiveRuleInput,
  activeDays: number,
  observedSessions: number,
): DistilledActiveRuleEvaluation {
  const totalHits = clampNonNegInt(input.scriptRunCount);
  const bypassCount = clampNonNegInt(input.bypassCount);
  const gateBlockCount = clampNonNegInt(input.gateBlockCount);

  if (input.deliveryGateEnabled === true) {
    if (totalHits === 0 && gateBlockCount >= 5) {
      return {
        ruleKind: 'script',
        status: 'noisy',
        statusLabel: '零调用高频告警',
        verdictReason: `已设为提交前必跑验收，但脚本实际调用 0 次、却已拦停提醒 ${gateBlockCount} 次，建议停用门禁或改用原生命令验收`,
        recommendation: 'disable',
        recommendationLabel: '建议停用或改纯命令',
        totalHits: 0,
      };
    }

    if (gateBlockCount > 0 || totalHits > 0) {
      return {
        ruleKind: 'script',
        status: 'effective',
        statusLabel: '提交前必检',
        verdictReason: `已设为提交前必跑验收（已调用 ${totalHits} 次、提交前拦停提醒 ${gateBlockCount} 次）`,
        recommendation: 'keep',
        recommendationLabel: '保持必跑验收',
        totalHits,
      };
    }

    return {
      ruleKind: 'script',
      status: 'observing',
      statusLabel: '提交前守护中',
      verdictReason: `已设为提交前必跑验收（启用 ${activeDays} 天、观察 ${observedSessions} 个会话）`,
      recommendation: 'keep',
      recommendationLabel: '保持必跑验收',
      totalHits,
    };
  }

  if (bypassCount >= 2 && bypassCount > totalHits) {
    if (input.deliveryGateEligible !== false) {
      return {
        ruleKind: 'script',
        status: 'violated',
        statusLabel: '多次被绕过',
        verdictReason: `AI 多次手敲散装命令绕过一键脚本（绕过 ${bypassCount} 次，实际调用 ${totalHits} 次），建议设为提交前必跑验收`,
        recommendation: 'upgrade_to_l3',
        recommendationLabel: '建议设为必跑验收',
        totalHits,
      };
    }

    return {
      ruleKind: 'script',
      status: 'observing',
      statusLabel: '观察中',
      verdictReason: `AI 常手敲同类步骤（绕过 ${bypassCount} 次），可继续观察或评估精简停用`,
      recommendation: 'keep',
      recommendationLabel: '继续观察',
      totalHits,
    };
  }

  if (totalHits > 0) {
    return {
      ruleKind: 'script',
      status: 'effective',
      statusLabel: '生效中',
      verdictReason:
        bypassCount > 0
          ? `已调用执行 ${totalHits} 次（另有绕过 ${bypassCount} 次），一键脚本持续生效中`
          : `已调用执行 ${totalHits} 次，一键脚本持续生效中`,
      recommendation: 'keep',
      recommendationLabel: '继续保留',
      totalHits,
    };
  }

  if (activeDays >= 14 && observedSessions >= 5) {
    return {
      ruleKind: 'script',
      status: 'unnecessary',
      statusLabel: '长期未命中',
      verdictReason: `启用 ${activeDays} 天、历经 ${observedSessions} 个会话仍 0 调用，建议停用或归档（不降级为占上下文的文字备忘）`,
      recommendation: 'disable',
      recommendationLabel: '建议停用归档',
      totalHits,
    };
  }

  return {
    ruleKind: 'script',
    status: 'observing',
    statusLabel: '观察中',
    verdictReason: `已启用 ${activeDays} 天（覆盖 ${observedSessions} 个会话），暂未调用`,
    recommendation: 'keep',
    recommendationLabel: '继续观察',
    totalHits,
  };
}

/**
 * 纯领域评估：根据规则层级、拦截/破戒/查阅数据及观察周期，计算单条已沉淀规则的观测状态与处置建议。
 */
export function evaluateDistilledActiveRule(
  input: EvaluateDistilledActiveRuleInput,
): DistilledActiveRuleEvaluation {
  const activeDays = clampNonNegInt(input.activeDays);
  const observedSessions = clampNonNegInt(input.observedSessions);

  if (input.level === 'L3_HOOK') {
    return evaluateL3Rule(input, activeDays, observedSessions);
  }
  if (input.level === 'L1_RULE') {
    return evaluateL1Rule(input, activeDays, observedSessions);
  }
  return evaluateL2Rule(input, activeDays, observedSessions);
}

/**
 * 纯领域汇总：统计已生效规则的整体观测概览指标及近 30 天审计事件总数。
 */
export function buildDistilledObservabilitySummary(
  activeRules: readonly DistilledActiveRuleItem[],
  auditRecords: readonly DistilledRuleAuditRecord[],
  nowMs: number,
): DistilledObservabilitySummary {
  const totalActive = activeRules.length;
  const hitRuleCount = activeRules.filter((r) => r.totalHits > 0).length;
  const effectiveCount = activeRules.filter((r) => r.status === 'effective').length;
  const unnecessaryCount = activeRules.filter((r) => r.status === 'unnecessary').length;
  const attentionCount = activeRules.filter(
    (r) =>
      r.status === 'noisy' ||
      r.status === 'violated' ||
      r.status === 'unnecessary',
  ).length;
  const totalAuditEvents30d = auditRecords.filter(
    (e) => nowMs - e.ts <= THIRTY_DAYS_MS,
  ).length;

  return {
    totalActive,
    hitRuleCount,
    effectiveCount,
    attentionCount,
    unnecessaryCount,
    totalAuditEvents30d,
  };
}
