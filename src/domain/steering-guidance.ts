import type {
  RuleAlert,
  RuleAlertCode,
  SemanticAnnotation,
  SteeringDecision,
  SteeringGuidance,
  TurnProjection,
} from './types.js';

/**
 * Human-facing steering advice (Layer 2, pure deterministic projection).
 *
 * This is the "should I interrupt the agent right now?" surface: it turns the
 * deterministic alert registry into one plain-language headline, a concrete risk
 * description, and a copy-pasteable correction prompt for the agent.
 *
 * Rules:
 *  - no unresolved alerts => no guidance at all (`undefined`);
 *  - only yellow (watch) alerts => `observe`;
 *  - any red (alert) => `intervene`;
 *  - wording is strictly user-facing: no rule/Layer jargon leaks into the copy.
 */

export interface SteeringGuidanceInput {
  readonly turns: readonly TurnProjection[];
  readonly alerts: readonly RuleAlert[];
  readonly annotations: readonly SemanticAnnotation[];
}

const SEVERITY_RANK: Readonly<Record<RuleAlert['severity'], number>> = {
  watch: 1,
  alert: 2,
};

const OBSERVE_ACTION = '当前可先观察本轮是否自行收尾验证；若继续扩大改动再打断。';
const INTERVENE_ACTION = '建议立即复制下方纠偏指令发送给 Agent，先停手验证或切换思路。';

function basenameOf(filePath: string): string {
  const normalized = filePath.replace(/\\/g, '/');
  const index = normalized.lastIndexOf('/');
  return index >= 0 ? normalized.slice(index + 1) : normalized;
}

function uniqueCodes(alerts: readonly RuleAlert[]): RuleAlertCode[] {
  const codes: RuleAlertCode[] = [];
  for (const alert of alerts) {
    if (!codes.includes(alert.code)) {
      codes.push(alert.code);
    }
  }
  return codes;
}

/** Highest priority = highest severity, then newest detection, then stable code order. */
function pickTopAlert(alerts: readonly RuleAlert[]): RuleAlert | undefined {
  let best: RuleAlert | undefined;
  for (const alert of alerts) {
    if (best === undefined) {
      best = alert;
      continue;
    }
    const rank = SEVERITY_RANK[alert.severity] - SEVERITY_RANK[best.severity];
    if (rank !== 0) {
      if (rank > 0) {
        best = alert;
      }
      continue;
    }
    if (alert.detectedAt !== best.detectedAt) {
      if (alert.detectedAt > best.detectedAt) {
        best = alert;
      }
      continue;
    }
    if (alert.code !== best.code && alert.code < best.code) {
      best = alert;
    }
  }
  return best;
}

function fileFromAlert(alert: RuleAlert, turn: TurnProjection | undefined): string | undefined {
  const candidates = turn?.touchedFiles ?? [];
  for (const candidate of candidates) {
    if (alert.detail.includes(candidate)) {
      return candidate;
    }
  }
  for (const token of alert.detail.split(/\s+/)) {
    if (token.includes('/') || /\.[A-Za-z0-9]+$/.test(token)) {
      return token;
    }
  }
  return undefined;
}

function fileListLabel(alert: RuleAlert, turn: TurnProjection | undefined): string {
  const turnFiles = (turn?.touchedFiles ?? []).slice(0, 2).map(basenameOf);
  if (turnFiles.length > 0) {
    return turnFiles.join('、');
  }
  const fromAlert = fileFromAlert(alert, turn);
  return fromAlert === undefined ? '相关文件' : basenameOf(fromAlert);
}

function turnLabel(turn: TurnProjection | undefined): string {
  if (turn === undefined) {
    return '当前这一轮';
  }
  const raw = turn.userPrompt;
  const snippet = raw.length > 24 ? `${raw.slice(0, 24)}…` : raw;
  const base = `第 ${turn.turnIndex + 1} 轮`;
  return snippet.length === 0 ? base : `${base}「${snippet}」`;
}

interface GuidanceCopy {
  readonly headline: string;
  readonly detail: string;
  readonly fallbackPrompt: string;
}

function buildCopy(alert: RuleAlert, turn: TurnProjection | undefined): GuidanceCopy {
  const where = turnLabel(turn);
  const files = fileListLabel(alert, turn);
  const file = fileFromAlert(alert, turn);
  const count = alert.metricValue;

  switch (alert.code) {
    case 'error_loop': {
      return {
        headline: `同一报错连续重试 ${count} 次`,
        detail: `${where}里同一个报错已经连续出现 ${count} 次，Agent 还在用同样的方式重试，基本可以确定是在原地打转。相关改动集中在 ${files}。`,
        fallbackPrompt:
          '先不要再按原思路重试了。把最近的完整报错原文贴出来，列出至少两个可能原因，再按优先级逐个验证；每次只改一处，改完立刻跑验证。',
      };
    }
    case 'file_churn': {
      return {
        headline: `高频反复改动 ${file === undefined ? '同一文件' : basenameOf(file)}`,
        detail: `${where}里 ${file ?? files} 被反复改写 ${count} 次，整个过程中没有一次验证通过，属于典型的"改一版试一版"，越改越容易失控。`,
        fallbackPrompt: `先停下对 ${file ?? files} 的连续修改。把这一版和上一版的差异、各自想解决的问题说清楚，确认根因之后再动手。`,
      };
    }
    case 'scope_drift': {
      return {
        headline: '修改范围明显扩散',
        detail: `${where}的改动已经溢出到 ${count} 个此前从未探索过的目录，涉及 ${files}，说明任务焦点正在跑偏，容易带出一堆无关改动。`,
        fallbackPrompt: `改动范围已经溢出到 ${files} 这些原任务不涉及的位置。先把无关改动撤回或逐条说明必要性，把注意力收回到当前任务的核心文件。`,
      };
    }
    case 'duplicate_read': {
      return {
        headline: '重复读取同一文件',
        detail: `${where}里同一处内容被重复读取 ${count} 次，Agent 可能陷入了上下文失忆或无效检索，读了却没用上。`,
        fallbackPrompt:
          '不要继续重复读同一处代码了。先把已经确认的关键逻辑和结论用几句话总结出来，说明你现在缺的到底是哪一条信息，再决定要读什么。',
      };
    }
    case 'unverified_mutation_streak':
    default: {
      return {
        headline: `连续修改未验证（已改 ${count} 次）`,
        detail: `${where}里已经连续改了 ${count} 次 ${files}，中间没有任何运行验证，目前无法判断修改是否真的生效，风险在累积。`,
        fallbackPrompt: `先停下手上的修改。把刚才对 ${files} 的改动跑一遍验证（编译 / 单测 / 启动实际流程），把结果贴出来；验证通过之前不要再继续改。`,
      };
    }
  }
}

function latestOf(annotations: readonly SemanticAnnotation[]): SemanticAnnotation | undefined {
  let best: SemanticAnnotation | undefined;
  for (const annotation of annotations) {
    if (best === undefined || annotation.createdAt > best.createdAt) {
      best = annotation;
    }
  }
  return best;
}

/**
 * Prefer a steering prompt the diagnoser already produced for this turn (or this
 * episode), but only from annotations the guardrail did not reject.
 */
function pickAnnotationPrompt(
  annotations: readonly SemanticAnnotation[],
  turn: TurnProjection | undefined,
  episodeId: string,
): string | undefined {
  const eligible = annotations.filter(
    (annotation) =>
      (annotation.verificationStatus === 'accepted' ||
        annotation.verificationStatus === 'degraded_offline') &&
      typeof annotation.steeringPrompt === 'string' &&
      annotation.steeringPrompt.trim().length > 0,
  );
  const byTurn = turn === undefined ? [] : eligible.filter((a) => a.targetTurnId === turn.id);
  const chosen =
    latestOf(byTurn) ?? latestOf(eligible.filter((a) => a.targetEpisodeId === episodeId));
  const prompt = chosen?.steeringPrompt;
  return prompt === undefined ? undefined : prompt.trim();
}

export function buildSteeringGuidance(
  input: SteeringGuidanceInput,
): SteeringGuidance | undefined {
  const activeAlerts = input.alerts.filter((alert) => !alert.resolved);
  if (activeAlerts.length === 0) {
    return undefined;
  }

  const decision: SteeringDecision = activeAlerts.some((alert) => alert.severity === 'alert')
    ? 'intervene'
    : 'observe';
  const top = pickTopAlert(activeAlerts);
  if (top === undefined) {
    return undefined;
  }

  const turn = input.turns.find((candidate) => candidate.episodeIds.includes(top.episodeId));
  const copy = buildCopy(top, turn);
  const steeringPrompt =
    pickAnnotationPrompt(input.annotations, turn, top.episodeId) ?? copy.fallbackPrompt;

  return {
    decision,
    headline: copy.headline,
    detail: copy.detail,
    recommendedAction: decision === 'intervene' ? INTERVENE_ACTION : OBSERVE_ACTION,
    steeringPrompt,
    ...(turn === undefined ? {} : { relatedTurnId: turn.id }),
    relatedEpisodeId: top.episodeId,
    alertCodes: uniqueCodes(activeAlerts),
  };
}
