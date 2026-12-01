// ============================================================================
// NoOpDiagnoserAdapter — 零模型底线降级诊断器
//
// 纯确定性模板：只读取 Layer 2 的客观事实（episode / alerts），不臆测、
// 不编造、不改写任何 L1/L2 状态。verificationStatus 恒为 degraded_offline，
// 明确告知调用方「这是离线兜底批注」，避免被误当成模型结论。
// 产出的 steeringPrompt 可直接复制给 Coding Agent 作为纠偏指令。
// ============================================================================

import type {
  L2DiagnosisRequest,
  RuleAlert,
  RuleAlertCode,
  SemanticAnnotation,
  SemanticVerdict,
} from '../../domain/types.js';
import type { SemanticDiagnoserPort } from '../../ports/index.js';

const MAX_CITED_FACT_IDS = 24;

const RULE_TITLES: Readonly<Record<RuleAlertCode, string>> = {
  unverified_mutation_streak: '无实证连续修改',
  error_loop: '报错循环',
  file_churn: '单文件反复改写',
  scope_drift: '修改范围漂移',
  duplicate_read: '重复读取同区间',
};

function alertSortKey(alert: RuleAlert): number {
  return alert.severity === 'alert' ? 0 : 1;
}

function pickVerdict(request: L2DiagnosisRequest): SemanticVerdict {
  const codes = new Set(request.alerts.map((alert) => alert.code));
  if (codes.has('error_loop')) return 'stuck_loop';
  if (codes.has('scope_drift')) return 'scope_drift';
  if (
    codes.has('unverified_mutation_streak') ||
    codes.has('file_churn') ||
    codes.has('duplicate_read')
  ) {
    return 'speculative_guessing';
  }

  switch (request.episode.evidenceLevel) {
    case 'verified_pass':
    case 'runtime_probed':
      return 'grounded_progress';
    case 'failing_loop':
      return 'stuck_loop';
    case 'unverified_mutation':
      return 'speculative_guessing';
    default:
      return 'uncertain';
  }
}

function pickConfidence(request: L2DiagnosisRequest): 'high' | 'medium' | 'low' {
  if (request.alerts.length >= 2) return 'high';
  if (request.alerts.length === 1) return 'medium';
  if (request.episode.verifyPassCount > 0) return 'high';
  if (request.episode.evidenceLevel === 'static_only') return 'low';
  return 'medium';
}

function collectCitedFactIds(request: L2DiagnosisRequest): string[] {
  const seen = new Set<string>();
  const ids: string[] = [];
  const push = (id: string): void => {
    if (seen.has(id)) return;
    if (ids.length >= MAX_CITED_FACT_IDS) return;
    seen.add(id);
    ids.push(id);
  };

  for (const alert of request.alerts) {
    for (const factId of alert.factIds) push(factId);
  }
  if (ids.length === 0) {
    for (const factId of request.episode.factIds) push(factId);
  }
  return ids;
}

function formatAlertLine(alert: RuleAlert): string {
  const title = RULE_TITLES[alert.code] ?? alert.title;
  return `${title}（${alert.metricValue}/${alert.threshold}）`;
}

function buildOneLineSummary(request: L2DiagnosisRequest, verdict: SemanticVerdict): string {
  const { episode, alerts } = request;
  const head = `第 ${episode.turnIndex} 轮 · ${episode.phase}`;
  const stats = `动作 ${episode.actionCount} 次、修改 ${episode.mutationCount} 次、验证通过 ${episode.verifyPassCount} 次`;

  if (alerts.length > 0) {
    const list = alerts.slice(0, 3).map(formatAlertLine).join('、');
    const more = alerts.length > 3 ? ` 等 ${alerts.length} 条` : '';
    return `${head} 触发 ${list}${more} 硬异常：${stats}，判定为 ${verdict}。`;
  }

  switch (verdict) {
    case 'grounded_progress':
      return `${head} 有运行时证据支撑（${stats}），推进方向可确认。`;
    case 'stuck_loop':
      return `${head} 处于失败循环：${stats}，当前改法未产生新证据。`;
    case 'speculative_guessing':
      return `${head} 正在无实证推进：${stats}，修改缺少验证背书。`;
    case 'scope_drift':
      return `${head} 触及 ${episode.touchedFiles.length} 个文件，偏离探索期焦点。`;
    default:
      return `${head} 仍以只读探索为主（${stats}），暂无确定性结论。`;
  }
}

function suggestVerifyCommand(files: readonly string[]): string {
  const lower = files.map((file) => file.toLowerCase());
  if (lower.some((file) => file.endsWith('.swift'))) {
    return '`swift build` / `swift test`（或 `xcodebuild`）';
  }
  if (lower.some((file) => /\.(tsx?|jsx?|mjs|cjs)$/.test(file))) {
    return '`npm run typecheck` 与相关单测';
  }
  if (lower.some((file) => file.endsWith('.py'))) {
    return '`pytest` 或对应类型/单测检查';
  }
  if (lower.some((file) => file.endsWith('.go'))) {
    return '`go test ./...`';
  }
  if (lower.some((file) => file.endsWith('.rs'))) {
    return '`cargo check` / `cargo test`';
  }
  return '能覆盖当前改动的构建、类型检查或单测命令';
}

/** 针对单一异常码的「纠偏药方」：可直接复制给 Coding Agent 执行。 */
function steeringForAlert(alert: RuleAlert, touchedFiles: readonly string[]): string {
  const verifyHint = suggestVerifyCommand(touchedFiles);
  switch (alert.code) {
    case 'unverified_mutation_streak':
      return `停止继续改代码：已经连续修改 ${alert.metricValue} 次却没有跑过任何验证。先执行验证命令（例如 ${verifyHint}），把输出贴出来；通过之前不要再做新的编辑。`;
    case 'error_loop':
      return `同一个报错已连续出现 ${alert.metricValue} 次，不要再重复同一改法。先原样复现一次并定位根因（输出错误首行的文件:行号与完整调用栈），只做一处最小改动，然后立刻重跑同一条命令，确认错误指纹已经变化。`;
    case 'file_churn':
      return `同一文件在无验证通过的情况下被反复改写 ${alert.metricValue} 次。先完整读一遍该文件当前内容，确认目标终态，再一次性完成剩余改动，然后运行 ${verifyHint} 并贴出结果。`;
    case 'scope_drift':
      return `修改范围已扩散到 ${alert.metricValue} 个位置，超出本任务的焦点集合。收敛回核心文件；无关改动先回退或拆成独立任务，再继续推进。`;
    case 'duplicate_read':
      return `同一文件区间已被重复读取 ${alert.metricValue} 次。停止重复检索，直接基于已读内容下结论；确实需要更多上下文时，改读不同区间或不同文件。`;
    default:
      return `先停下来复盘：${alert.title}。用一条可验证的命令确认当前状态，再决定下一步动作。`;
  }
}

function buildSteeringPrompt(
  request: L2DiagnosisRequest,
  verdict: SemanticVerdict,
): string | undefined {
  const { alerts, episode } = request;

  if (alerts.length > 0) {
    const prioritized = alerts
      .slice()
      .sort((a, b) => alertSortKey(a) - alertSortKey(b) || b.metricValue - a.metricValue);
    const seen = new Set<RuleAlertCode>();
    const lines: string[] = [];
    for (const alert of prioritized) {
      if (seen.has(alert.code)) continue;
      seen.add(alert.code);
      lines.push(`- ${steeringForAlert(alert, episode.touchedFiles)}`);
      if (lines.length >= 2) break;
    }
    return lines.join('\n');
  }

  if (verdict === 'grounded_progress') return undefined;

  if (episode.evidenceLevel === 'static_only') {
    return '- 目前只有静态阅读证据。先跑一条只读探针命令（例如 `ls`、`git status` 或最小复现脚本）确认基线，再开始修改。';
  }

  const verifyHint = suggestVerifyCommand(episode.touchedFiles);
  return `- 每次修改后立刻运行验证命令（${verifyHint}），并把结果作为下一步依据；没有验证通过之前不要扩大改动范围。`;
}

function buildAnnotationId(request: L2DiagnosisRequest): string {
  return `noop:${request.sessionId}:${request.episode.id}`;
}

export class NoOpDiagnoserAdapter implements SemanticDiagnoserPort {
  readonly name = 'noop-deterministic';

  async diagnose(request: L2DiagnosisRequest): Promise<SemanticAnnotation> {
    return buildDeterministicAnnotation(request);
  }
}

/** 纯函数形态：便于上层在不构造类实例时复用同一套确定性模板。 */
export function buildDeterministicAnnotation(request: L2DiagnosisRequest): SemanticAnnotation {
  const verdict = pickVerdict(request);
  const steeringPrompt = buildSteeringPrompt(request, verdict);

  return {
    id: buildAnnotationId(request),
    targetEpisodeId: request.episode.id,
    verdict,
    confidence: pickConfidence(request),
    citedFactIds: collectCitedFactIds(request),
    verificationStatus: 'degraded_offline',
    oneLineSummary: buildOneLineSummary(request, verdict),
    ...(steeringPrompt !== undefined ? { steeringPrompt } : {}),
    createdAt: Date.now(),
  };
}
