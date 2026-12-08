// ============================================================================
// ContextPacker — 把 L2 诊断请求压缩成高信噪比、带精确事实锚点的 Prompt
//
// 设计目标：
//   1. 输入是 Layer 2 的纯确定性投影（episode / alerts）+ 最近 L1 事实；
//      这里只做「压缩 + 脱敏 + 编号」，绝不臆测、绝不补充模型没看到的上下文。
//   2. 每条事实都带 `[factId]` 前缀，模型的 citedFactIds 必须从这里挑选，
//      便于内核 verifyAnnotation 反查；allowedFactIds 与 prompt 内出现的 ID 完全一致。
//   3. userPrompt 严格控制在 6000 字符以内（超长会话也不会撑爆上下文）。
// ============================================================================

import type {
  Episode,
  EpisodePhase,
  FactEvent,
  L2DiagnosisRequest,
  RuleAlert,
  TurnMicroStep,
  TurnProjection,
} from '../../domain/types.js';

export type DiagnosisLens = 'in_progress' | 'incident' | 'delivery';

export interface PackedPrompt {
  readonly systemPrompt: string;
  readonly userPrompt: string;
  readonly allowedFactIds: readonly string[];
}

/** userPrompt 的硬上限（字符数）。 */
export const MAX_USER_PROMPT_CHARS = 6000;

const MAX_USER_REQUEST_CHARS = 400;
const MAX_FACT_LINES = 40;
const MAX_COMMAND_CHARS = 160;
const MAX_PATH_CHARS = 120;
const MAX_TEXT_CHARS = 360;
const MAX_ERROR_CHARS = 280;
const MAX_ALERT_DETAIL_CHARS = 160;
const MAX_ALERT_FACT_IDS = 6;
const MAX_ALERTS = 6;
const MAX_FILES_SHOWN = 6;
const MAX_TOOLS_SHOWN = 8;
const MAX_TRAJECTORY_STEPS = 8;
const TRUNCATION_MARK = '\n…（已截断，Prompt 超出长度上限）';

// ---------------------------------------------------------------------------
// System prompt
// ---------------------------------------------------------------------------

const SYSTEM_PROMPT = [
  '你是 Vigil 的「Coding Agent 认知翻译与诊断审计员」。你服务的是正在实机操作代码库的编码 Agent，',
  '读者是想在 1 秒内做决策的工程师 —— 输出必须有立场、有判断，不是温吞的流水账。',
  '',
  '你的两个同等重要的职责：',
  '1) 诊断审计：直指当前是扎实推进、无实证猜测、环境拦截、报错死循环还是范围漂移，只在确有风险或需要取舍时给出可复制指令。',
  '2) 认知翻译：即使该阶段完全 Healthy、没有触发任何规则告警，也必须给出有信息量的中文结论 ——',
  '   直接回答用户当下最关心的问题（见输入中的【本次解读视角】）。',
  '',
  '反废话硬约束（必须严格遵守）：',
  '- 禁止复读时间线或统计数字（如“读取了 N 个文件”“正在执行工具”“执行了 M 次操作”），这些 UI 已经展示了。',
  '- 禁止外交辞令（如“进展正常”“整体平稳，建议继续观察”“稳步推进中”）。',
  '- 必须直接表态：有卡点/隐患就直说；没风险、没取舍时 `decisionNote` 与 `steeringPrompt` 必须填 `null`，绝不硬凑废话。',
  '',
  '硬性规则（违反即视为无效输出）：',
  '- 只能引用输入中真实出现过的 `[factId]`，严禁编造、猜测、拼接不存在的 ID；citedFactIds 取 1~8 个。',
  '- 只描述输入证据能支撑的内容；证据不足时降低 confidence 或把 verdict 设为 uncertain，不要补脑剧情。',
  '- episode 的字段（phase / evidenceLevel / 各类计数）是客观统计，不要与其矛盾。',
  '- 严禁与「本轮汇总」矛盾：当汇总显示 mutationCount > 0 或「本轮修改文件」非空时，',
  '  绝对不能写「未修改任何文件」「没有改动文件」这类判词，必须讲清改了什么。',
  '- 禁止写临时目录（如 /tmp/v033c）、命令行参数流水账、逐个 grep/diff 细节：这些是过程噪声，不是结论。',
  '- 有 mutant（修改）但零验证通过、零运行时探测时，不得判定 grounded_progress。',
  '- 若输入包含「本轮汇总」段落，必须以整个 Turn 为叙事单位：只讲整轮达成的结果、态势或结论，',
  '  不要只复述单个动作或单个文件。',
  '- 中文输出，不要出现英文长句（文件名、命令、代码标识符除外）。',
  '- 只返回一个严格 JSON 对象：不要 Markdown 代码块、不要前后解释、不要注释、不要尾随逗号。',
  '',
  '返回 JSON 结构（字段名必须完全一致）：',
  '{',
  '  "stageTitle": string,        // 6~14 字判断性标题（按【本次解读视角】给出态势判词/定性标题/验收结论）；不堆文件名和命令参数',
  '  "whatChanged": string,       // 严格 1 句（20~56 字）：按【本次解读视角】给出思路判断、故障归因或需求闭环结果',
  '  "decisionNote": string|null, // 没风险/没取舍就填 null；仅在发现发散、隐含风险、影响面或关键取舍时写 1 句 ≤42 字判断',
  '  "verdict": "grounded_progress" | "speculative_guessing" | "stuck_loop" | "scope_drift" | "uncertain",',
  '  "confidence": "high" | "medium" | "low",',
  '  "citedFactIds": string[],    // 1~8 个真实存在的 factId',
  '  "oneLineSummary": string,    // 一句话高密度决策摘要（≤42 字），直给结论不空泛',
  '  "steeringPrompt": string|null // 仅在需要打断/排错/补验证时给 1 句可直接复制给 Agent 的中文指令；否则必须填 null',
  '}',
  '',
  'verdict 取值口径：',
  '- grounded_progress：有验证通过或运行时探针支撑的真实推进。',
  '- speculative_guessing：在改代码但缺少验证/探针背书，属于无实证猜测。',
  '- stuck_loop：同一报错或同一改法反复出现，没有产生新证据。',
  '- scope_drift：改动范围明显扩散，偏离当前任务焦点。',
  '- uncertain：证据不足，无法给出确定结论。',
].join('\n');

// ---------------------------------------------------------------------------
// 文本工具
// ---------------------------------------------------------------------------

function flatten(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

function truncate(text: string, max: number): string {
  const clean = flatten(text);
  if (clean.length <= max) return clean;
  if (max <= 1) return '…';
  return `${clean.slice(0, max - 1)}…`;
}

function formatFileList(files: readonly string[]): string {
  if (files.length === 0) return '无';
  const shown = files.slice(0, MAX_FILES_SHOWN).map((file) => truncate(file, MAX_PATH_CHARS));
  const rest = files.length - shown.length;
  return rest > 0 ? `${shown.join(', ')} …共 ${files.length} 个` : shown.join(', ');
}

// ---------------------------------------------------------------------------
// 事实压缩
// ---------------------------------------------------------------------------

function factLine(fact: FactEvent): string {
  const head = `[${fact.id}] ${fact.kind}`;

  switch (fact.kind) {
    case 'session_meta':
      return `${head} cwd=${truncate(fact.cwd, MAX_PATH_CHARS)} agent=${fact.agentType}`;

    case 'user_prompt':
      return `${head} "${truncate(fact.text, MAX_TEXT_CHARS)}"`;

    case 'assistant_note': {
      const flags: string[] = [];
      if (fact.hasThinking) flags.push('thinking');
      if (fact.stopReason !== undefined) flags.push(`stop=${truncate(fact.stopReason, 40)}`);
      if (fact.model !== undefined) flags.push(`model=${truncate(fact.model, 60)}`);
      const suffix = flags.length > 0 ? ` (${flags.join(' ')})` : '';
      return `${head} "${truncate(fact.text, MAX_TEXT_CHARS)}"${suffix}`;
    }

    case 'action_started': {
      const parts = [`tool=${fact.tool}`, `category=${fact.category}`];
      if (fact.targetPath !== undefined) parts.push(`path=${truncate(fact.targetPath, MAX_PATH_CHARS)}`);
      if (fact.readRange !== undefined) parts.push(`range=${truncate(fact.readRange, 40)}`);
      if (fact.command !== undefined) parts.push(`cmd=${truncate(fact.command, MAX_COMMAND_CHARS)}`);
      return `${head} ${parts.join(' ')}`;
    }

    case 'action_finished': {
      const parts = [`tool=${fact.tool}`, fact.isError ? 'ERROR' : 'ok'];
      if (fact.diffLines !== undefined) parts.push(`diffLines=${fact.diffLines}`);
      if (fact.durationMs !== undefined) parts.push(`durMs=${fact.durationMs}`);
      if (fact.errorSummary !== undefined && fact.errorSummary.length > 0) {
        parts.push(`err="${truncate(fact.errorSummary, MAX_ERROR_CHARS)}"`);
      } else if (fact.errorFingerprint !== undefined) {
        parts.push(`errFingerprint=${truncate(fact.errorFingerprint, 60)}`);
      }
      return `${head} ${parts.join(' ')}`;
    }

    case 'compaction': {
      const tokens = fact.tokensBefore !== undefined ? ` tokensBefore=${fact.tokensBefore}` : '';
      const snippet =
        fact.summarySnippet !== undefined ? ` "${truncate(fact.summarySnippet, MAX_TEXT_CHARS)}"` : '';
      return `${head}${tokens}${snippet}`;
    }

    case 'branch_switched': {
      const snippet =
        fact.summarySnippet !== undefined ? ` "${truncate(fact.summarySnippet, MAX_TEXT_CHARS)}"` : '';
      return `${head} from=${fact.fromId}${snippet}`;
    }

    case 'lifecycle': {
      const detail = fact.detail !== undefined ? ` detail=${truncate(fact.detail, MAX_TEXT_CHARS)}` : '';
      return `${head} state=${fact.state}${detail}`;
    }

    default:
      return `${head}`;
  }
}

function alertLine(alert: RuleAlert): string {
  const evidence =
    alert.factIds.length > 0
      ? ` 证据=${alert.factIds
          .slice(0, MAX_ALERT_FACT_IDS)
          .map((factId) => `[${factId}]`)
          .join(' ')}`
      : '';
  const detail = alert.detail.length > 0 ? `：${truncate(alert.detail, MAX_ALERT_DETAIL_CHARS)}` : '';
  return `- [${alert.severity}] ${alert.code}｜${truncate(alert.title, 40)}${detail}（${alert.metricValue}/${alert.threshold}）${evidence}`;
}

const PHASE_LABELS: Readonly<Record<EpisodePhase, string>> = {
  exploring: '探索',
  mutating: '修改',
  verifying: '验证',
  recovering: '恢复',
};

/** 单段阶段的紧凑标签：验证段按结果带上 ✓/✗，一眼看出有没有验证通过。 */
function phaseStepLabel(step: TurnMicroStep): string {
  if (step.phase !== 'verifying') return PHASE_LABELS[step.phase];
  if (step.verifyPassCount > 0 && step.verifyFailCount === 0) return '验证✓';
  if (step.verifyFailCount > 0 && step.verifyPassCount === 0) return '验证✗';
  if (step.verifyFailCount > 0) return '验证✗';
  return '验证';
}

/** 「探索(4) → 修改(8) → 验证✓(2)」形态的阶段轨迹（只保留最近 N 段）。 */
function formatTrajectory(turn: TurnProjection): string {
  const steps = turn.microSteps;
  if (steps.length === 0) return '无（本轮暂无已归档阶段）';

  const shown = steps.length > MAX_TRAJECTORY_STEPS ? steps.slice(-MAX_TRAJECTORY_STEPS) : steps;
  const parts = shown.map((step) => `${phaseStepLabel(step)}(${step.actionCount})`);
  const omitted = steps.length - shown.length;
  const suffix = omitted > 0 ? ` …（前 ${omitted} 段已省略，全集 ${steps.length} 段）` : '';
  return `${parts.join(' → ')}${suffix}`;
}

/** 根据确定性请求状态选择诊断视角：incident > in_progress > delivery。 */
export function detectDiagnosisLens(request: L2DiagnosisRequest): DiagnosisLens {
  const { alerts, turn, episode } = request;
  const hasUnresolvedRedAlert = alerts.some((alert) => !alert.resolved && alert.severity === 'alert');
  const verifyFailCount = turn?.verifyFailCount ?? episode.verifyFailCount;
  const verifyPassCount = turn?.verifyPassCount ?? episode.verifyPassCount;
  if (
    hasUnresolvedRedAlert ||
    turn?.evidenceLevel === 'failing_loop' ||
    (verifyFailCount > 0 && verifyPassCount === 0)
  ) {
    return 'incident';
  }
  if (turn?.isRunning === true) {
    return 'in_progress';
  }
  return 'delivery';
}

function lensInstructionSection(lens: DiagnosisLens): string {
  switch (lens) {
    case 'in_progress':
      return [
        '【本次解读视角】in_progress（运行中态势判断）',
        '- 必须回答：在正轨还是在绕圈/发散？现在盯着什么假设/卡在哪？用户要不要打断？',
        '- stageTitle：6~14 字态势判词（如「正轨推进 · 补规则编辑」/「探索过宽 · 尚未落笔」）。',
        '- whatChanged：1 句讲清当前思路与推进判断。',
        '- decisionNote：仅在发现发散、耗时偏长或关键假设取舍时写 1 句提醒，否则填 null。',
        '- steeringPrompt：仅建议现在打断/纠偏时写 1 句可直接复制的话术，继续等则填 null。',
      ].join('\n');

    case 'incident':
      return [
        '【本次解读视角】incident（异常 / 报错排障）',
        '- 必须回答：是代码真改坏、沙箱/权限环境拦截（如 EPERM / operation not permitted / sandbox）、还是参数笔误？在原地重复踩坑还是已换方案？',
        '- stageTitle：6~14 字定性标题（直接点明故障性质）。',
        '- whatChanged：1 句人话归因 + 是否已换方案。',
        '- decisionNote：写影响面或最省事的救场动作。',
        '- steeringPrompt：给 1 句可直接复制的精准排错指令。',
      ].join('\n');

    case 'delivery':
      return [
        '【本次解读视角】delivery（已结束验收评审）',
        '- 必须回答：对照用户原始需求是否真正闭环？最值得人眼盯的 1~2 处改动/风险在哪？能直接过还是缺最后一步验证？',
        '- stageTitle：6~14 字验收结论。',
        '- whatChanged：1 句需求闭环度 + 实质改动结果（mutationCount > 0 时绝不写未改文件）。',
        '- decisionNote：写最值得复核的 1~2 处风险/取舍（无风险则填 null）。',
        '- steeringPrompt：仅缺验证/漏需求/有明显隐患时给追问指令，可直接过则填 null。',
      ].join('\n');
  }
}

/** 整轮视角的汇总段：让模型基于 Turn 而非单条动作输出高密度叙事。 */
function turnSummaryLines(turn: TurnProjection): string[] {
  const lines = [
    `- 本轮 turnId=${turn.id}｜turnIndex=${turn.turnIndex}｜dominantPhase=${turn.dominantPhase}｜evidenceLevel=${turn.evidenceLevel}｜state=${turn.isRunning ? '进行中' : '已结束'}`,
    `- 阶段轨迹：${formatTrajectory(turn)}`,
    `- 本轮合计：actionCount=${turn.actionCount}｜mutationCount=${turn.mutationCount}｜verifyPass=${turn.verifyPassCount}｜verifyFail=${turn.verifyFailCount}｜probeCount=${turn.probeCount}｜activeAlerts=${turn.activeAlertCount}`,
    `- 本轮修改文件（${turn.touchedFiles.length}）：${formatFileList(turn.touchedFiles)}`,
    `- 本轮阅读文件（${turn.inspectedFiles.length}）：${formatFileList(turn.inspectedFiles)}`,
  ];

  if (turn.planSteps !== undefined && turn.planSteps.length > 0) {
    const doneCount = turn.planSteps.filter((step) => step.status === 'done').length;
    const inProgress = turn.planSteps.find((step) => step.status === 'in_progress');
    const failed = turn.planSteps.find((step) => step.status === 'failed');
    const extras: string[] = [];
    if (inProgress !== undefined) extras.push(`当前=${truncate(inProgress.title, 60)}`);
    if (failed !== undefined) extras.push(`失败=${truncate(failed.title, 60)}`);
    lines.push(
      `- 计划进度：${doneCount}/${turn.planSteps.length}${extras.length > 0 ? `｜${extras.join('｜')}` : ''}`,
    );
  }

  if (turn.subagents !== undefined && turn.subagents.length > 0) {
    let running = 0;
    let done = 0;
    let fail = 0;
    for (const sub of turn.subagents) {
      if (sub.status === 'running') running += 1;
      else if (sub.status === 'done') done += 1;
      else fail += 1;
    }
    const brief = turn.subagents
      .slice(-3)
      .map((sub) => `${truncate(sub.name, 24)}(${sub.status}:${truncate(sub.taskSnippet, 36)})`)
      .join('; ');
    lines.push(`- 子代理：共 ${turn.subagents.length}（运行 ${running} / 完成 ${done} / 失败 ${fail}）｜${brief}`);
  }

  if (turn.deliveryReceipt !== undefined) {
    const dr = turn.deliveryReceipt;
    const parts = [`verdict=${dr.verdict}`, truncate(dr.summary, 140)];
    if (dr.uncoveredStacks !== undefined && dr.uncoveredStacks.length > 0) {
      parts.push(`未验证栈=${dr.uncoveredStacks.join(',')}`);
    }
    if (dr.policyViolationCount !== undefined && dr.policyViolationCount > 0) {
      parts.push(`策略违规=${dr.policyViolationCount}`);
    }
    lines.push(`- 交付回执：${parts.join('｜')}`);
  }

  if (!turn.isRunning && turn.stopAttribution !== undefined) {
    const sa = turn.stopAttribution;
    lines.push(`- 结束归因：${sa.kind}（${sa.blame}/${truncate(sa.label, 40)}）：${truncate(sa.reason, 120)}`);
  }

  return lines;
}

function episodeStatsLines(episode: Episode, reason: L2DiagnosisRequest['reason']): string[] {
  const tools = Object.entries(episode.toolsUsed)
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, MAX_TOOLS_SHOWN)
    .map(([tool, count]) => `${tool}×${count}`);

  return [
    `- 轮次 turnIndex=${episode.turnIndex}｜phase=${episode.phase}｜触发原因=${reason}`,
    `- evidenceLevel=${episode.evidenceLevel}｜actionCount=${episode.actionCount}｜mutationCount=${episode.mutationCount}｜verifyPass=${episode.verifyPassCount}｜verifyFail=${episode.verifyFailCount}｜probeCount=${episode.probeCount}`,
    `- 工具使用：${tools.length > 0 ? tools.join(', ') : '无'}`,
    `- 已修改文件（${episode.touchedFiles.length}）：${formatFileList(episode.touchedFiles)}`,
    `- 已读取文件（${episode.inspectedFiles.length}）：${formatFileList(episode.inspectedFiles)}`,
  ];
}

// ---------------------------------------------------------------------------
// 主入口
// ---------------------------------------------------------------------------

/**
 * 把 L2 诊断请求压成 `{ systemPrompt, userPrompt, allowedFactIds }`。
 *
 * 纯函数、无 I/O、无随机性：同样的请求永远得到同样的 prompt。
 * userPrompt 保证不超过 `MAX_USER_PROMPT_CHARS`。
 */
export function packDiagnosisPrompt(request: L2DiagnosisRequest): PackedPrompt {
  const { episode, alerts, recentFacts } = request;

  const userRequest = truncate(request.userPrompt ?? '', MAX_USER_REQUEST_CHARS);

  const alertsSection =
    alerts.length === 0
      ? '【L1 规则告警】\n- 无（本阶段未触发任何硬规则，说明没有确定性异常，但不等于已经验证过）'
      : [
          '【L1 规则告警】',
          ...alerts.slice(0, MAX_ALERTS).map(alertLine),
          ...(alerts.length > MAX_ALERTS ? [`- …另有 ${alerts.length - MAX_ALERTS} 条告警已省略`] : []),
        ].join('\n');

  const turnSection =
    request.turn !== undefined
      ? ['【本轮汇总（Turn 视角）】', ...turnSummaryLines(request.turn), '']
      : [];

  const lens = detectDiagnosisLens(request);
  const header = [
    lensInstructionSection(lens),
    '',
    '【用户原始需求】',
    `"""${userRequest}"""`,
    '',
    ...turnSection,
    '【Episode 客观统计】',
    ...episodeStatsLines(episode, request.reason),
    '',
    alertsSection,
  ].join('\n');

  const factsHeader = '【最近关键事实（citedFactIds 只能从这个列表里挑）】';
  const reserved = factsHeader.length + header.length + 2;
  let available = MAX_USER_PROMPT_CHARS - reserved;

  // 极端情况下（超长告警/文件列表），先把 header 自身裁到给事实列表留出空间。
  let headerText = header;
  if (available < 400) {
    headerText = `${header.slice(0, Math.max(0, header.length - (400 - available)))}…`;
    available = MAX_USER_PROMPT_CHARS - (factsHeader.length + headerText.length + 2);
  }

  const candidateLines = recentFacts
    .slice(-MAX_FACT_LINES)
    .map((fact) => `- ${factLine(fact)}`)
    .filter((line) => line.length <= MAX_USER_PROMPT_CHARS);

  // 从最新的往前装，装满为止 —— 最近的事实信息量最高。
  const kept: string[] = [];
  let used = 0;
  for (let index = candidateLines.length - 1; index >= 0; index -= 1) {
    const line = candidateLines[index];
    if (line === undefined) continue;
    const cost = line.length + 1;
    if (used + cost > available) break;
    kept.push(line);
    used += cost;
  }
  kept.reverse();

  const factsBlock =
    kept.length > 0
      ? [factsHeader, ...kept].join('\n')
      : `${factsHeader}\n- （本阶段没有可用事实：请把 confidence 设为 low、verdict 设为 uncertain，并在 oneLineSummary 里说明证据不足）`;

  let userPromptText = `${headerText}\n\n${factsBlock}`;
  if (userPromptText.length > MAX_USER_PROMPT_CHARS) {
    userPromptText = `${userPromptText.slice(0, MAX_USER_PROMPT_CHARS - TRUNCATION_MARK.length)}${TRUNCATION_MARK}`;
  }

  // allowedFactIds 与 prompt 内真实出现的 ID 一一对应：先事实列表，再告警证据。
  const allowed: string[] = [];
  const seen = new Set<string>();
  const push = (id: string): void => {
    if (seen.has(id)) return;
    seen.add(id);
    allowed.push(id);
  };
  for (const line of kept) {
    const match = /^- \[([^\]]+)\] /.exec(line);
    if (match?.[1] !== undefined) push(match[1]);
  }
  for (const alert of alerts.slice(0, MAX_ALERTS)) {
    for (const factId of alert.factIds.slice(0, MAX_ALERT_FACT_IDS)) push(factId);
  }

  return {
    systemPrompt: SYSTEM_PROMPT,
    userPrompt: userPromptText,
    allowedFactIds: allowed,
  };
}
