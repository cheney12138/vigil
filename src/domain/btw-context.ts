// ============================================================================
// Side-Channel /btw Context Pack (Pure domain kernel — 0 Node I/O)
//
// Builds a strictly bounded, secret-redacted, 0-tool read-only context pack
// for ephemeral `/btw` questions on a WorkWave. Never mutates Layer 1/2 state
// and never relies on any external I/O or LLM client.
// ============================================================================

import type {
  ChecklistCompletionAudit,
  ChecklistLedgerItem,
  DeliveryReceipt,
  FileChangeSummary,
  GuardrailAlert,
  HistoricalTrapMatch,
  PlanStepItem,
  RuleAlert,
  SessionProjection,
  StopAttribution,
  TurnMicroStep,
  TurnProjection,
  WorkWave,
} from './types.js';

export const BTW_MAX_PROMPT_CHARS = 8000;
export const BTW_MAX_HISTORY_TURNS = 3;

const MAX_QUESTION_CHARS = 600;
const MAX_WAVE_SUMMARY_CHARS = 1000;
const MAX_WAVE_PROMPT_CHARS = 400;
const MAX_CHECKLIST_ALERTS_CHARS = 1400;
const MAX_FILES_CHARS = 800;
const MAX_RECENT_TURNS_CHARS = 2200;
const MAX_HISTORY_CHARS = 1000;
const MAX_REPO_STAT_CHARS = 1000;

const MAX_ALERTS_SHOWN = 6;
const MAX_FILES_PER_KIND = 20;
const MAX_TURNS_SHOWN = 5;
const MAX_MICRO_STEPS_SHOWN = 12;
const MAX_CODE_CHANGES_SHOWN = 12;
const MAX_SYMBOLS_PER_FILE = 4;
const MAX_PLAN_STEPS_SHOWN = 12;
const MAX_CHECKLIST_ITEMS_SHOWN = 12;

const TRUNCATION_SUFFIX = '\n…（已截断）';
const REDACTED_TOKEN = '[REDACTED]';

export interface BtwEphemeralTurn {
  readonly question: string;
  readonly answer: string;
  readonly createdAt: number;
  readonly modelLabel?: string;
}

export interface BtwContextInput {
  readonly wave: WorkWave;
  readonly session?: SessionProjection;
  readonly turns?: readonly TurnProjection[];
  readonly question: string;
  readonly history?: readonly BtwEphemeralTurn[];
  readonly repoStatSnippet?: string;
  readonly maxChars?: number;
}

export interface BtwContextPack {
  readonly waveId: string;
  readonly sessionId: string;
  readonly agentType: string;
  readonly statusSummary: string;
  readonly systemPrompt: string;
  readonly userPrompt: string;
  readonly estimatedChars: number;
  readonly includedSections: readonly string[];
  readonly truncated: boolean;
  readonly redactedCount: number;
  readonly fallbackPrompt: string;
}

export type BtwAskErrorCode =
  | 'no_credentials'
  | 'llm_disabled_by_policy'
  | 'rate_limited'
  | 'timeout'
  | 'cancelled'
  | 'network_error'
  | 'auth_failed'
  | 'quota_or_upstream'
  | 'wave_not_found'
  | 'empty_question';

export interface BtwAskUsage {
  readonly promptTokens: number;
  readonly completionTokens: number;
  readonly cacheHitTokens?: number;
}

export interface BtwAskResult {
  readonly requestId: string;
  readonly waveId: string;
  readonly ok: boolean;
  readonly answer?: string;
  readonly channel?: 'http_direct' | 'copy_fallback';
  readonly modelLabel?: string;
  readonly source?: string;
  readonly latencyMs?: number;
  readonly usage?: BtwAskUsage;
  readonly errorCode?: BtwAskErrorCode;
  readonly userMessage?: string;
  readonly fallbackPrompt?: string;
  readonly redactedCount?: number;
}

const BTW_SYSTEM_PROMPT = [
  '你是 Vigil 灵动岛的旁路只读助手（/btw），没有任何工具权限，无法读取未提供的文件内容、执行命令或修改任何状态。',
  '你的回答仅供用户临时阅读，不会进入主 Agent 上下文，也不会打断当前任务。',
  '',
  '硬性规则（必须严格遵守）：',
  '1. 只基于下方提供的波次实时快照回答，严禁越界猜测或补充快照之外的事实。',
  '2. 若快照中未包含某项细节（例如某行具体代码实现、未记录的日志或命令输出），必须直接说明“当前监控摘要中未包含该细节，无法确认”。',
  '3. 严禁编造文件名、行号、符号名、命令结果或故障原因。',
  '4. 用中文直接给出结论，控制在 3–8 行高信息密度表达，不寒暄、不重复提问。',
].join('\n');

// ---------------------------------------------------------------------------
// Pure Secret Redaction
// ---------------------------------------------------------------------------

const PEM_PRIVATE_KEY_RE =
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g;

const HEADER_SECRET_RE =
  /(\b(?:Authorization|Cookie)\s*:\s*)(?!\[REDACTED\])([^\r\n]+)/gi;

const BEARER_TOKEN_RE =
  /(\bBearer\s+)(?!\[REDACTED\])([A-Za-z0-9._~+/=-]{4,})/gi;

const URL_QUERY_SECRET_RE =
  /([?&](?:token|api_key|apikey|key|secret|password)=)(?!\[REDACTED\])([^&\s#"'`<>)]+)/gi;

const KNOWN_KEY_PREFIX_RE =
  /\b(?:sk-ant-[A-Za-z0-9_-]{6,}|sk-(?:proj-)?[A-Za-z0-9_-]{10,}|gh[po]_[A-Za-z0-9]{12,}|github_pat_[A-Za-z0-9_]{12,}|xox[baprs]-[A-Za-z0-9-]{8,}|AKIA[0-9A-Z]{16})\b/g;

const KV_SECRET_RE =
  /(?<![A-Za-z0-9])((?:[A-Za-z0-9]+_)*(?:password|secret|token|api_key|apikey)\s*=\s*)(?:(["'])(?!\[REDACTED\]\2)[^"'\r\n]+\2|(?!\[REDACTED\])[^\s,;&"'`<>)]+)/gi;

export function redactBtwSecrets(text: string): {
  readonly text: string;
  readonly redactedCount: number;
} {
  if (!text) return { text, redactedCount: 0 };

  let redactedCount = 0;
  let result = text;

  result = result.replace(PEM_PRIVATE_KEY_RE, () => {
    redactedCount += 1;
    return REDACTED_TOKEN;
  });

  result = result.replace(HEADER_SECRET_RE, (_match, prefix: string) => {
    redactedCount += 1;
    return `${prefix}${REDACTED_TOKEN}`;
  });

  result = result.replace(BEARER_TOKEN_RE, (_match, prefix: string) => {
    redactedCount += 1;
    return `${prefix}${REDACTED_TOKEN}`;
  });

  result = result.replace(URL_QUERY_SECRET_RE, (_match, prefix: string) => {
    redactedCount += 1;
    return `${prefix}${REDACTED_TOKEN}`;
  });

  result = result.replace(KNOWN_KEY_PREFIX_RE, () => {
    redactedCount += 1;
    return REDACTED_TOKEN;
  });

  result = result.replace(KV_SECRET_RE, (_match, prefix: string) => {
    redactedCount += 1;
    return `${prefix}${REDACTED_TOKEN}`;
  });

  return { text: result, redactedCount };
}

// ---------------------------------------------------------------------------
// History Trimming
// ---------------------------------------------------------------------------

export function trimBtwHistory(
  history: readonly BtwEphemeralTurn[] | undefined,
  maxTurns: number = BTW_MAX_HISTORY_TURNS,
): readonly BtwEphemeralTurn[] {
  if (!history || history.length === 0) return [];
  const limit = Number.isFinite(maxTurns) ? Math.floor(maxTurns) : 0;
  if (limit <= 0) return [];

  const cleaned: BtwEphemeralTurn[] = [];
  for (const turn of history) {
    const question = turn.question.trim();
    const answer = turn.answer.trim();
    if (!question || !answer) continue;
    const modelLabel = turn.modelLabel?.trim();
    cleaned.push(
      modelLabel
        ? { question, answer, createdAt: turn.createdAt, modelLabel }
        : { question, answer, createdAt: turn.createdAt },
    );
  }

  return cleaned.length > limit ? cleaned.slice(-limit) : cleaned;
}

// ---------------------------------------------------------------------------
// Text & Formatting Helpers
// ---------------------------------------------------------------------------

interface Redactor {
  clean(text: string | undefined): string;
  count(): number;
}

function createRedactor(): Redactor {
  let total = 0;
  return {
    clean(text: string | undefined): string {
      if (!text) return '';
      const res = redactBtwSecrets(text);
      total += res.redactedCount;
      return res.text;
    },
    count(): number {
      return total;
    },
  };
}

function flatten(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

function clip(text: string, maxChars: number): { text: string; truncated: boolean } {
  if (maxChars <= 0) return { text: '', truncated: text.length > 0 };
  if (text.length <= maxChars) return { text, truncated: false };
  if (maxChars === 1) return { text: '…', truncated: true };
  return { text: `${text.slice(0, maxChars - 1)}…`, truncated: true };
}

function clipLine(text: string, maxChars: number): { text: string; truncated: boolean } {
  return clip(flatten(text), maxChars);
}

function clipBlock(text: string, maxChars: number): { text: string; truncated: boolean } {
  if (maxChars <= 0) return { text: '', truncated: text.length > 0 };
  if (text.length <= maxChars) return { text, truncated: false };
  if (maxChars <= TRUNCATION_SUFFIX.length + 1) {
    return clip(text, maxChars);
  }
  const keep = maxChars - TRUNCATION_SUFFIX.length;
  return { text: `${text.slice(0, keep).trimEnd()}${TRUNCATION_SUFFIX}`, truncated: true };
}

function dedupeFiles(files: readonly string[] | undefined, maxCount: number): {
  readonly shown: readonly string[];
  readonly total: number;
} {
  if (!files || files.length === 0) return { shown: [], total: 0 };
  const seen = new Set<string>();
  const unique: string[] = [];
  for (const raw of files) {
    const trimmed = raw.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    unique.push(trimmed);
  }
  return {
    shown: unique.slice(0, maxCount),
    total: unique.length,
  };
}

const PHASE_LABELS: Readonly<Record<TurnMicroStep['phase'], string>> = {
  exploring: '探索',
  mutating: '修改',
  verifying: '验证',
  recovering: '恢复',
};

function formatStopAttribution(stop: StopAttribution, redactor: Redactor): string {
  const parts = [`停机归因=${stop.label}(${stop.kind}, 责任方=${stop.blame})`];
  if (stop.reason) parts.push(`原因=${clipLine(redactor.clean(stop.reason), 140).text}`);
  if (stop.errorMessage) parts.push(`错误=${clipLine(redactor.clean(stop.errorMessage), 140).text}`);
  if (stop.completedBeforeStop) parts.push('停机前已完成关键工作');
  return parts.join('；');
}

function formatPlanSteps(steps: readonly PlanStepItem[], redactor: Redactor): string {
  const shown = steps.slice(0, MAX_PLAN_STEPS_SHOWN);
  const lines = shown.map((step) => `- [${step.status}] ${clipLine(redactor.clean(step.title), 100).text}`);
  if (steps.length > shown.length) {
    lines.push(`- …（另有 ${steps.length - shown.length} 项计划步骤）`);
  }
  return lines.join('\n');
}

function isActionableChecklistItem(item: ChecklistLedgerItem): boolean {
  if (item.rawStatus === 'dropped' || item.rawStatus === 'failed') return true;
  if (item.rawStatus === 'pending' || item.rawStatus === 'in_progress') return true;
  if (item.rawStatus === 'skipped' && item.confirmation === 'unconfirmed') return true;
  return item.rawStatus !== 'done' && item.confirmation === 'unconfirmed';
}

function formatChecklistAudit(audit: ChecklistCompletionAudit, redactor: Redactor): string {
  const lines: string[] = [];
  const head = [
    `高水位=${audit.highWaterTotal}`,
    `已结案=${audit.resolvedCount}`,
    `未结案=${audit.unresolvedCount}`,
    `遗漏/移除=${audit.droppedCount}`,
    `失败=${audit.failedCount}`,
    `未确认跳过=${audit.unconfirmedSkippedCount}`,
    `豁免=${audit.waivedCount}`,
    audit.isGateViolated ? '门禁=违例' : '门禁=通过',
  ].join(' · ');
  lines.push(`清单审计：${head}`);
  if (audit.summary) {
    lines.push(`审计摘要：${clipLine(redactor.clean(audit.summary), 160).text}`);
  }
  const flagged = audit.items.filter(isActionableChecklistItem);
  for (const item of flagged.slice(0, MAX_CHECKLIST_ITEMS_SHOWN)) {
    const tags: string[] = [item.rawStatus];
    if (item.droppedReason) tags.push(`reason=${item.droppedReason}`);
    if (item.confirmation !== 'unconfirmed') tags.push(item.confirmation);
    lines.push(`- [${tags.join(' / ')}] ${clipLine(redactor.clean(item.title), 100).text}`);
  }
  if (flagged.length > MAX_CHECKLIST_ITEMS_SHOWN) {
    lines.push(`- …（另有 ${flagged.length - MAX_CHECKLIST_ITEMS_SHOWN} 条未结案/被移除清单项）`);
  }
  return lines.join('\n');
}

function formatGuardrail(guardrail: GuardrailAlert, redactor: Redactor): string {
  const reason = clipLine(redactor.clean(guardrail.reason), 160).text;
  const hint = guardrail.actionHint ? `；提示=${clipLine(redactor.clean(guardrail.actionHint), 80).text}` : '';
  return `当前护栏：[${guardrail.severity}] ${guardrail.code} — ${reason}${hint}`;
}

function formatDeliveryReceipt(receipt: DeliveryReceipt, redactor: Redactor): string {
  const extras: string[] = [];
  if (receipt.mutatedSourceFiles > 0) extras.push(`改动源码=${receipt.mutatedSourceFiles}`);
  if (receipt.policyViolationCount && receipt.policyViolationCount > 0) {
    extras.push(`策略违例=${receipt.policyViolationCount}`);
  }
  if (receipt.sandboxBlocked) extras.push('沙盒受限');
  if (receipt.uncoveredStacks && receipt.uncoveredStacks.length > 0) {
    extras.push(`未覆盖技术栈=${receipt.uncoveredStacks.join(',')}`);
  }
  const suffix = extras.length > 0 ? `（${extras.join(' · ')}）` : '';
  return `交付回执：[${receipt.verdict}] ${clipLine(redactor.clean(receipt.summary), 160).text}${suffix}`;
}

function formatAlerts(alerts: readonly RuleAlert[], redactor: Redactor): string {
  const recent = alerts.slice(-MAX_ALERTS_SHOWN);
  const lines = recent.map((alert) => {
    const resolvedTag = alert.resolved ? '已恢复' : '活跃';
    const title = clipLine(redactor.clean(alert.title), 60).text;
    const detail = alert.detail ? `：${clipLine(redactor.clean(alert.detail), 120).text}` : '';
    return `- [${alert.severity}/${resolvedTag}] ${alert.code}｜${title}${detail}（${alert.metricValue}/${alert.threshold}）`;
  });
  return `规则告警（最近 ${recent.length}/${alerts.length} 条）：\n${lines.join('\n')}`;
}

function formatHistoricalTrap(trap: HistoricalTrapMatch, redactor: Redactor): string {
  const parts = [
    `历史相似陷阱（${clipLine(redactor.clean(trap.projectName), 40).text}，出现 ${trap.occurrenceCount} 次）：`,
    `报错=${clipLine(redactor.clean(trap.errorSnippet), 120).text}`,
    `修复=${clipLine(redactor.clean(trap.fixSummary), 120).text}`,
  ];
  if (trap.fixCommand) {
    parts.push(`命令=${clipLine(redactor.clean(trap.fixCommand), 100).text}`);
  }
  return parts.join(' ');
}

function formatMicroSteps(steps: readonly TurnMicroStep[]): string {
  const recent = steps.slice(-MAX_MICRO_STEPS_SHOWN);
  const parts = recent.map((step) => {
    const label = PHASE_LABELS[step.phase];
    if (step.phase === 'verifying') {
      if (step.verifyFailCount > 0) return `${label}✗(${step.actionCount})`;
      if (step.verifyPassCount > 0) return `${label}✓(${step.actionCount})`;
    }
    return `${label}(${step.actionCount})`;
  });
  const omitted = steps.length - recent.length;
  return omitted > 0 ? `${parts.join(' → ')}（前 ${omitted} 段省略）` : parts.join(' → ');
}

function formatCodeChanges(changes: readonly FileChangeSummary[], redactor: Redactor): string {
  let totalAdded = 0;
  let totalRemoved = 0;
  for (const item of changes) {
    totalAdded += item.addedLines;
    totalRemoved += item.removedLines;
  }
  const lines = [`代码改动统计：${changes.length} 个文件（+${totalAdded}/-${totalRemoved}）`];
  for (const item of changes.slice(0, MAX_CODE_CHANGES_SHOWN)) {
    const symbols =
      item.symbols.length > 0
        ? ` 符号=${item.symbols.slice(0, MAX_SYMBOLS_PER_FILE).map((s) => redactor.clean(s)).join(',')}`
        : '';
    lines.push(`- ${redactor.clean(item.path)} (+${item.addedLines}/-${item.removedLines})${symbols}`);
  }
  if (changes.length > MAX_CODE_CHANGES_SHOWN) {
    lines.push(`- …（另有 ${changes.length - MAX_CODE_CHANGES_SHOWN} 个改动文件）`);
  }
  return lines.join('\n');
}

function formatTurns(turns: readonly TurnProjection[], redactor: Redactor): string {
  const recent = turns.slice(-MAX_TURNS_SHOWN);
  const lines: string[] = [];
  for (const turn of recent) {
    const state = turn.isRunning ? '运行中' : '已完成';
    const counts = `动作=${turn.actionCount} 修改=${turn.mutationCount} 验证=${turn.verifyPassCount}✓/${turn.verifyFailCount}✗`;
    const noteRaw = turn.assistantSummary ?? turn.liveProgressNote ?? turn.userPrompt;
    const note = noteRaw ? `｜${clipLine(redactor.clean(noteRaw), 140).text}` : '';
    const err = turn.lastErrorMessage
      ? `｜报错=${clipLine(redactor.clean(turn.lastErrorMessage), 120).text}`
      : '';
    lines.push(`- 轮次 #${turn.turnIndex + 1} [${state}/${turn.evidenceLevel}] ${counts}${note}${err}`);
  }
  return lines.join('\n');
}

function buildStatusSummary(wave: WorkWave, agentType: string): string {
  const runLabel = wave.isRunning
    ? '运行中'
    : wave.stopAttribution
      ? `已停止(${wave.stopAttribution.label})`
      : '已结束';
  return `${agentType} · ${runLabel} · ${wave.health} · 动作${wave.actionCount}/改${wave.mutationCount}/验${wave.verifyPassCount}✓${wave.verifyFailCount}✗`;
}

// ---------------------------------------------------------------------------
// Context Pack Builder
// ---------------------------------------------------------------------------

interface NamedSection {
  readonly name: string;
  readonly body: string;
  readonly maxChars: number;
}

export function buildBtwContextPack(input: BtwContextInput): BtwContextPack {
  const { wave, session } = input;
  const maxChars = Math.max(0, Math.floor(input.maxChars ?? BTW_MAX_PROMPT_CHARS));
  const agentType =
    session?.agentType ?? wave.orchestratorAgentType ?? wave.agentTypes[0] ?? 'unknown';
  const sessionId = session?.sessionId ?? wave.primarySessionId;
  const statusSummary = buildStatusSummary(wave, agentType);

  const redactor = createRedactor();
  let truncated = false;

  // --- P0: Question & Wave Summary ---
  const cleanQuestion = clipLine(redactor.clean(input.question), MAX_QUESTION_CHARS);
  if (cleanQuestion.truncated) truncated = true;
  const questionSectionBody = `【用户提问】\n${cleanQuestion.text || '（空提问）'}`;

  const waveLines: string[] = [
    `状态：${statusSummary}`,
    `证据级别：${wave.evidenceLevel} · 阶段：${wave.dominantPhase}`,
    `标题：${clipLine(redactor.clean(wave.title), 140).text || '（无标题）'}`,
    `摘要：${clipLine(redactor.clean(wave.summary), 260).text || '（无摘要）'}`,
  ];
  if (wave.decisionNote) {
    waveLines.push(`决策备注：${clipLine(redactor.clean(wave.decisionNote), 180).text}`);
  }
  if (wave.stopAttribution) {
    waveLines.push(formatStopAttribution(wave.stopAttribution, redactor));
  }
  if (wave.userPrompt) {
    const promptClip = clipLine(redactor.clean(wave.userPrompt), MAX_WAVE_PROMPT_CHARS);
    if (promptClip.truncated) truncated = true;
    waveLines.push(`原始任务：${promptClip.text}`);
  }
  const waveSummaryBody = `【P0 波次状态与摘要】\n${waveLines.join('\n')}`;

  // --- P1: Plan, Checklist Audit, Guardrail, Delivery Receipt, Alerts, Trap ---
  const p1Parts: string[] = [];
  if (wave.planSteps && wave.planSteps.length > 0) {
    p1Parts.push(`计划步骤：\n${formatPlanSteps(wave.planSteps, redactor)}`);
  }
  if (wave.checklistAudit) {
    p1Parts.push(formatChecklistAudit(wave.checklistAudit, redactor));
  }
  if (wave.activeGuardrail) {
    p1Parts.push(formatGuardrail(wave.activeGuardrail, redactor));
  }
  if (wave.deliveryReceipt) {
    p1Parts.push(formatDeliveryReceipt(wave.deliveryReceipt, redactor));
  }
  if (session?.alerts && session.alerts.length > 0) {
    p1Parts.push(formatAlerts(session.alerts, redactor));
  }
  if (wave.historicalTrap) {
    p1Parts.push(formatHistoricalTrap(wave.historicalTrap, redactor));
  }
  const checklistAlertsBody =
    p1Parts.length > 0 ? `【P1 清单、告警与交付回执】\n${p1Parts.join('\n')}` : '';

  // --- P1: Touched & Inspected Files ---
  const touched = dedupeFiles(wave.touchedFiles, MAX_FILES_PER_KIND);
  const inspected = dedupeFiles(wave.inspectedFiles, MAX_FILES_PER_KIND);
  const fileLines: string[] = [];
  if (touched.shown.length > 0) {
    const suffix = touched.total > touched.shown.length ? ` …共 ${touched.total} 个` : '';
    fileLines.push(`已修改文件(${touched.total})：${touched.shown.map((f) => redactor.clean(f)).join(', ')}${suffix}`);
  }
  if (inspected.shown.length > 0) {
    const suffix = inspected.total > inspected.shown.length ? ` …共 ${inspected.total} 个` : '';
    fileLines.push(`已检阅文件(${inspected.total})：${inspected.shown.map((f) => redactor.clean(f)).join(', ')}${suffix}`);
  }
  const filesBody = fileLines.length > 0 ? `【P1 触碰与检阅文件】\n${fileLines.join('\n')}` : '';

  // --- P2: Recent Turns, MicroSteps, Error & Code Changes ---
  const turns = input.turns ?? session?.turns ?? [];
  const latestTurn = turns.length > 0 ? turns[turns.length - 1] : undefined;
  const p2Parts: string[] = [];
  if (turns.length > 0) {
    p2Parts.push(`最近轮次摘要：\n${formatTurns(turns, redactor)}`);
  }
  const microSteps =
    latestTurn && latestTurn.microSteps.length > 0 ? latestTurn.microSteps : wave.microSteps;
  if (microSteps.length > 0) {
    p2Parts.push(`最近执行阶段：${formatMicroSteps(microSteps)}`);
  }
  if (latestTurn?.lastErrorMessage) {
    p2Parts.push(`最新错误：${clipLine(redactor.clean(latestTurn.lastErrorMessage), 260).text}`);
  }
  const codeChanges =
    wave.codeChanges && wave.codeChanges.length > 0
      ? wave.codeChanges
      : latestTurn?.codeChanges ?? [];
  if (codeChanges.length > 0) {
    p2Parts.push(formatCodeChanges(codeChanges, redactor));
  }
  const recentTurnsBody =
    p2Parts.length > 0 ? `【P2 近期轨迹与改动统计】\n${p2Parts.join('\n')}` : '';

  // --- P2: Ephemeral Side-Channel History ---
  const trimmedHistory = trimBtwHistory(input.history, BTW_MAX_HISTORY_TURNS);
  const historyBody =
    trimmedHistory.length > 0
      ? `【P2 旁路追问历史（最近 ${trimmedHistory.length} 轮）】\n${trimmedHistory
          .map(
            (turn, idx) =>
              `#${idx + 1} 问：${clipLine(redactor.clean(turn.question), 140).text}\n#${idx + 1} 答：${clipLine(redactor.clean(turn.answer), 180).text}`,
          )
          .join('\n')}`
      : '';

  // --- P3: Optional Repo Stat Snippet ---
  const rawRepoStat = input.repoStatSnippet?.trim();
  const cleanRepoStat = rawRepoStat ? clipBlock(redactor.clean(rawRepoStat), MAX_REPO_STAT_CHARS) : undefined;
  if (cleanRepoStat?.truncated) truncated = true;
  const repoStatBody =
    cleanRepoStat && cleanRepoStat.text
      ? `【P3 只读仓库快照】\n${cleanRepoStat.text}`
      : '';

  // --- Priority Budget Assembly ---
  const sep = '\n\n';
  const includedSections: string[] = [];

  // Always reserve P0 question first so it is never dropped when maxChars allows.
  const questionFit = clipBlock(questionSectionBody, maxChars);
  if (questionFit.truncated) truncated = true;
  const finalQuestionBlock = questionFit.text;
  let remaining = maxChars - finalQuestionBlock.length;

  const optionalOrdered: readonly NamedSection[] = [
    { name: 'wave_summary', body: waveSummaryBody, maxChars: MAX_WAVE_SUMMARY_CHARS },
    { name: 'checklist_and_alerts', body: checklistAlertsBody, maxChars: MAX_CHECKLIST_ALERTS_CHARS },
    { name: 'files', body: filesBody, maxChars: MAX_FILES_CHARS },
    { name: 'recent_turns', body: recentTurnsBody, maxChars: MAX_RECENT_TURNS_CHARS },
    { name: 'history', body: historyBody, maxChars: MAX_HISTORY_CHARS },
    { name: 'repo_stat', body: repoStatBody, maxChars: MAX_REPO_STAT_CHARS },
  ];

  const contextBlocks: string[] = [];
  for (const section of optionalOrdered) {
    if (!section.body) continue;
    const capped = clipBlock(section.body, section.maxChars);
    if (capped.truncated) truncated = true;

    const cost = capped.text.length + sep.length;
    if (cost <= remaining) {
      contextBlocks.push(capped.text);
      includedSections.push(section.name);
      remaining -= cost;
      continue;
    }

    const availableForBody = remaining - sep.length;
    const minMeaningfulChars = section.name === 'wave_summary' ? 24 : 80;
    if (availableForBody >= minMeaningfulChars) {
      const squeezed = clipBlock(capped.text, availableForBody);
      contextBlocks.push(squeezed.text);
      includedSections.push(section.name);
      remaining -= squeezed.text.length + sep.length;
      truncated = true;
    } else {
      truncated = true;
    }
  }

  includedSections.push('question');

  let userPrompt =
    contextBlocks.length > 0
      ? `${contextBlocks.join(sep)}${sep}${finalQuestionBlock}`
      : finalQuestionBlock;

  if (userPrompt.length > maxChars) {
    userPrompt = clipBlock(userPrompt, maxChars).text;
    truncated = true;
  }

  const fallbackPrompt = [
    '你是只读助手，请仅基于以下 Vigil 波次监控快照用中文简洁回答最后的用户提问（3–8 行）；若快照未包含某细节请直接说明无法确认，不要编造。',
    '',
    userPrompt,
  ].join('\n');

  return {
    waveId: wave.id,
    sessionId,
    agentType,
    statusSummary,
    systemPrompt: BTW_SYSTEM_PROMPT,
    userPrompt,
    estimatedChars: userPrompt.length,
    includedSections,
    truncated,
    redactedCount: redactor.count(),
    fallbackPrompt,
  };
}
