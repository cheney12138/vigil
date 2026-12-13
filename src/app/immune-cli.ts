import { readFile } from 'node:fs/promises';
import { basename } from 'node:path';

import { parseAntigravityTranscript } from '../adapters/antigravity/index.js';
import { ClaudeCodeAdapter } from '../adapters/claude-code/index.js';
import { CodexAdapter } from '../adapters/codex/index.js';
import { CopilotAdapter } from '../adapters/copilot/index.js';
import { DshAdapter } from '../adapters/dsh/index.js';
import { PiJsonlAdapter } from '../adapters/pi-jsonl/index.js';
import { createFsContextAblationAdapter } from '../adapters/managed-artifacts/fs-context-ablation.js';
import { createImmuneTraceStore } from '../adapters/smartflow/immune-trace-store.js';
import { WorkBuddyAdapter } from '../adapters/workbuddy/index.js';
import { classifyAction, normalizeErrorFingerprint } from '../domain/index.js';
import { buildSanitizedGoldenSnippet } from '../domain/immune-trace.js';
import type {
  ContextAblationSnapshot,
  FactEvent,
  ImmuneAuditSummarySnapshot,
  ImmuneCounterfactualStatus,
  ImmuneRuleAuditStats,
  ImmuneTraceRecord,
  ImmuneUserFeedback,
  SessionHygieneAuditSnapshot,
} from '../domain/types.js';
import type { EventIngestionPort } from '../ports/index.js';
import { ImmuneTraceCoordinator } from './daemon/immune-trace-coordinator.js';

const DAY_MS = 86_400_000;
const TOPOLOGY_UNVERIFIED_CLAIM_RULE = 'shadow_subagent_unverified_claim';
const TOPOLOGY_SILENT_STALL_RULE = 'shadow_subagent_silent_stall';
const TOPOLOGY_RULE_IDS: ReadonlySet<string> = new Set([
  TOPOLOGY_UNVERIFIED_CLAIM_RULE,
  TOPOLOGY_SILENT_STALL_RULE,
]);

const FACT_EVENT_KINDS: ReadonlySet<string> = new Set([
  'session_meta',
  'user_prompt',
  'assistant_note',
  'action_started',
  'action_finished',
  'compaction',
  'branch_switched',
  'plan_updated',
  'lifecycle',
]);

export interface OutputWriter {
  write(chunk: string): unknown;
}

export interface ImmuneAuditCommandOptions {
  readonly sinceDays?: number;
  readonly dbPath?: string;
  readonly json?: boolean;
  readonly nowMs?: number;
  readonly stdout?: OutputWriter;
  readonly stderr?: OutputWriter;
}

export interface ImmuneTraceCommandOptions {
  readonly traceId: string;
  readonly dbPath?: string;
  readonly json?: boolean;
  readonly stdout?: OutputWriter;
  readonly stderr?: OutputWriter;
}

export interface GoldenExportCommandOptions {
  readonly traceId: string;
  readonly dbPath?: string;
  readonly sessionFile?: string;
  readonly caseId?: string;
  readonly maxFacts?: number;
  readonly stdout?: OutputWriter;
  readonly stderr?: OutputWriter;
}

function formatPercent(rate: number | null): string {
  if (rate === null || !Number.isFinite(rate)) {
    return '-';
  }
  return `${(rate * 100).toFixed(1)}%`;
}

function formatDurationMs(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) {
    return '-';
  }
  if (ms >= 60_000) {
    return `${(ms / 60_000).toFixed(1)}m`;
  }
  if (ms >= 1000) {
    return `${(ms / 1000).toFixed(1)}s`;
  }
  return `${Math.round(ms)}ms`;
}

function padCell(value: string, width: number, alignRight = false): string {
  if (value.length >= width) {
    return value;
  }
  const padding = ' '.repeat(width - value.length);
  return alignRight ? `${padding}${value}` : `${value}${padding}`;
}

function formatAuditTable(summary: ImmuneAuditSummarySnapshot): string {
  const headerNote =
    summary.sinceMs !== undefined
      ? `Immune Audit Summary (total: ${summary.totalTraces} traces, since: ${new Date(summary.sinceMs).toISOString()})`
      : `Immune Audit Summary (total: ${summary.totalTraces} traces)`;

  if (summary.rules.length === 0) {
    return `${headerNote}\nNo immune traces recorded.\n`;
  }

  const columns: ReadonlyArray<{
    readonly title: string;
    readonly alignRight?: boolean;
    readonly value: (row: ImmuneRuleAuditStats) => string;
  }> = [
    { title: 'Rule', value: (r) => r.ruleId },
    { title: 'Category', value: (r) => r.category },
    { title: 'Hits', alignRight: true, value: (r) => String(r.totalHits) },
    { title: 'Confirmed', alignRight: true, value: (r) => String(r.confirmedWaste) },
    { title: 'SelfRec', alignRight: true, value: (r) => String(r.selfRecovered) },
    { title: 'FP', alignRight: true, value: (r) => String(r.falsePositiveFeedback) },
    { title: 'Precision', alignRight: true, value: (r) => formatPercent(r.precisionRate) },
    { title: 'FP%', alignRight: true, value: (r) => formatPercent(r.falsePositiveRate) },
    { title: 'EstSaved', alignRight: true, value: (r) => formatDurationMs(r.totalEstimatedSavedMs) },
    { title: 'Ready', value: (r) => (r.readyForGraduation ? 'YES' : 'NO') },
  ];

  const matrix = summary.rules.map((rule) => columns.map((col) => col.value(rule)));
  const widths = columns.map((col, idx) =>
    Math.max(col.title.length, ...matrix.map((row) => row[idx]!.length)),
  );

  const headerLine = columns
    .map((col, idx) => padCell(col.title, widths[idx]!, col.alignRight))
    .join('  ');
  const separatorLine = widths.map((w) => '-'.repeat(w)).join('  ');
  const bodyLines = matrix.map((row) =>
    row
      .map((cell, idx) => padCell(cell, widths[idx]!, columns[idx]!.alignRight))
      .join('  '),
  );

  return `${headerNote}\n${headerLine}\n${separatorLine}\n${bodyLines.join('\n')}\n`;
}

function formatTraceDetail(trace: ImmuneTraceRecord): string {
  const lines: string[] = [
    `Trace ID:    ${trace.traceId}`,
    `Timestamp:   ${new Date(trace.timestamp).toISOString()} (${trace.timestamp})`,
    `Session ID:  ${trace.sessionId}`,
    ...(trace.waveId !== undefined ? [`Wave ID:     ${trace.waveId}`] : []),
    `Agent:       ${trace.agent}`,
    ...(trace.projectKey !== undefined ? [`Project:     ${trace.projectKey}`] : []),
    `Rule:        ${trace.ruleId}`,
    `Category:    ${trace.category}`,
    `Mode:        ${trace.mode}`,
    '',
    'Evidence:',
    `  Summary:   ${trace.evidence.summary}`,
  ];

  if (trace.evidence.commandNormalized !== undefined) {
    lines.push(`  Command:   ${trace.evidence.commandNormalized}`);
  }
  if (trace.evidence.errorFingerprint !== undefined) {
    lines.push(`  ErrorFP:   ${trace.evidence.errorFingerprint}`);
  }
  if (trace.evidence.affectedFiles !== undefined && trace.evidence.affectedFiles.length > 0) {
    lines.push(`  Files:     ${trace.evidence.affectedFiles.join(', ')}`);
  }
  if (trace.evidence.citedFactIds.length > 0) {
    lines.push(`  Fact IDs:  ${trace.evidence.citedFactIds.join(', ')}`);
  }
  if (trace.evidence.metrics !== undefined) {
    lines.push(`  Metrics:   ${JSON.stringify(trace.evidence.metrics)}`);
  }
  if (trace.evidence.thresholds !== undefined) {
    lines.push(`  Thresholds:${' '}${JSON.stringify(trace.evidence.thresholds)}`);
  }

  lines.push('');
  lines.push('Counterfactual:');
  lines.push(`  Status:    ${trace.counterfactual.status}`);
  if (trace.counterfactual.evaluatedAt !== undefined) {
    lines.push(
      `  Evaluated: ${new Date(trace.counterfactual.evaluatedAt).toISOString()} (${trace.counterfactual.evaluatedAt})`,
    );
  }
  if (trace.counterfactual.extraFailureSteps !== undefined) {
    lines.push(`  ExtraFail: ${trace.counterfactual.extraFailureSteps}`);
  }
  if (trace.counterfactual.extraWastedMs !== undefined) {
    lines.push(`  WastedMs:  ${trace.counterfactual.extraWastedMs}`);
  }
  if (trace.counterfactual.note !== undefined) {
    lines.push(`  Note:      ${trace.counterfactual.note}`);
  }

  lines.push('');
  lines.push('Feedback:');
  lines.push(`  Status:    ${trace.userFeedback}`);
  if (trace.feedbackAt !== undefined) {
    lines.push(
      `  At:        ${new Date(trace.feedbackAt).toISOString()} (${trace.feedbackAt})`,
    );
  }
  if (trace.feedbackNote !== undefined) {
    lines.push(`  Note:      ${trace.feedbackNote}`);
  }

  return `${lines.join('\n')}\n`;
}

function tryParseRawFactEvents(lines: readonly string[]): FactEvent[] | undefined {
  const parsedFacts: FactEvent[] = [];
  for (const line of lines) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      return undefined;
    }
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      return undefined;
    }
    const obj = parsed as Record<string, unknown>;
    if (
      typeof obj.kind !== 'string' ||
      !FACT_EVENT_KINDS.has(obj.kind) ||
      typeof obj.id !== 'string' ||
      typeof obj.ts !== 'number' ||
      !Number.isFinite(obj.ts)
    ) {
      return undefined;
    }
    parsedFacts.push(parsed as FactEvent);
  }
  return parsedFacts.length > 0 ? parsedFacts : undefined;
}

function isAntigravityPayload(sourcePath: string, firstLine: string): boolean {
  const forward = sourcePath.replace(/\\/gu, '/').toLowerCase();
  if (forward.includes('/antigravity/') || forward.includes('/.gemini/antigravity/')) {
    return true;
  }
  try {
    const parsed = JSON.parse(firstLine) as Record<string, unknown>;
    if (
      parsed.type === 'invocation' ||
      parsed.type === 'planner_response' ||
      'plannerResponse' in parsed ||
      'toolCalls' in parsed ||
      'stepType' in parsed ||
      'cortexStep' in parsed
    ) {
      return true;
    }
  } catch {
    return false;
  }
  return false;
}

function detectSessionIngestionAdapter(sourcePath: string, firstLine: string): EventIngestionPort {
  const parserOpts = { classifyAction, normalizeErrorFingerprint };
  const forward = sourcePath.replace(/\\/gu, '/');
  if (sourcePath.toLowerCase().endsWith('.jsonl.zstd') || forward.includes('/.dsh/')) {
    return new DshAdapter(parserOpts);
  }
  if (forward.includes('/.copilot/')) {
    return new CopilotAdapter(parserOpts);
  }

  try {
    const parsed = JSON.parse(firstLine) as Record<string, unknown>;
    const type = parsed.type;
    if (
      type === 'session-meta' ||
      type === 'function_call' ||
      type === 'function_call_result' ||
      '__codebuddyLocal' in parsed
    ) {
      return new WorkBuddyAdapter(parserOpts);
    }
    if (
      type === 'session_meta' ||
      type === 'turn_context' ||
      type === 'event_msg' ||
      type === 'response_item'
    ) {
      return new CodexAdapter(parserOpts);
    }
    if (
      type === 'session.start' ||
      type === 'session_start' ||
      type === 'user.message' ||
      type === 'tool.execution_start' ||
      type === 'tool.execution_complete' ||
      type === 'session.task_complete' ||
      type === 'session.idle'
    ) {
      return new CopilotAdapter(parserOpts);
    }
    if (
      type === 'user/message' ||
      type === 'turn/start' ||
      type === 'tool/call' ||
      type === 'tool/result' ||
      type === 'assistant/message' ||
      type === 'turn/end' ||
      type === 'hook/invoked' ||
      type === 'session_header' ||
      type === 'session/header' ||
      (typeof parsed.id === 'string' &&
        ('createdAt' in parsed || 'agentPreset' in parsed || 'delegationDepth' in parsed))
    ) {
      return new DshAdapter(parserOpts);
    }
    if (
      typeof parsed.sessionId === 'string' ||
      typeof parsed.uuid === 'string' ||
      type === 'user' ||
      type === 'assistant' ||
      type === 'queue-operation' ||
      type === 'file-history-snapshot' ||
      type === 'attachment'
    ) {
      return new ClaudeCodeAdapter(parserOpts);
    }
    if (type === 'session') {
      return new PiJsonlAdapter(parserOpts);
    }
  } catch {
    /* fallback to path heuristics */
  }

  if (forward.includes('/.workbuddy/')) {
    return new WorkBuddyAdapter(parserOpts);
  }
  if (basename(sourcePath).startsWith('rollout-') || forward.includes('/.codex/')) {
    return new CodexAdapter(parserOpts);
  }
  if (forward.includes('/.claude/')) {
    return new ClaudeCodeAdapter(parserOpts);
  }
  return new PiJsonlAdapter(parserOpts);
}

async function loadFactsFromSessionFile(
  sessionFile: string,
  trace: ImmuneTraceRecord,
): Promise<readonly FactEvent[]> {
  const content = await readFile(sessionFile, 'utf8');
  const lines = content
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  if (lines.length === 0) {
    return [];
  }

  const rawFacts = tryParseRawFactEvents(lines);
  if (rawFacts !== undefined) {
    return rawFacts;
  }

  const firstLine = lines[0]!;
  if (isAntigravityPayload(sessionFile, firstLine)) {
    const parsed = parseAntigravityTranscript(content, {
      sessionId: trace.sessionId,
      classifyAction,
      normalizeErrorFingerprint,
    });
    if (parsed.events.length > 0) {
      return parsed.events;
    }
  }

  const adapter = detectSessionIngestionAdapter(sessionFile, firstLine);
  const result = await adapter.ingestFromSource(sessionFile);
  return result.events;
}

function buildSyntheticFactsFromTrace(trace: ImmuneTraceRecord): readonly FactEvent[] {
  const baseTs = trace.timestamp > 1000 ? trace.timestamp : 1_736_000_000_000;
  const facts: FactEvent[] = [
    {
      id: 'fact-session-meta',
      parentId: null,
      ts: baseTs - 1000,
      kind: 'session_meta',
      sessionId: trace.sessionId,
      cwd: trace.projectKey ?? '/workspace',
      agentType: trace.agent,
    },
  ];

  const cited = trace.evidence.citedFactIds;
  const affectedFiles = trace.evidence.affectedFiles ?? [];
  for (let i = 0; i < Math.min(affectedFiles.length, 5); i += 1) {
    const file = affectedFiles[i]!;
    const callId = `call-mutate-${i + 1}`;
    const startId = cited[i] ?? `fact-mutate-start-${i + 1}`;
    const startTs = baseTs - 500 + i * 20;
    facts.push({
      id: startId,
      parentId: null,
      ts: startTs,
      kind: 'action_started',
      callId,
      tool: 'edit',
      category: 'mutate',
      targetPath: file,
    });
    facts.push({
      id: `fact-mutate-end-${i + 1}`,
      parentId: startId,
      ts: startTs + 10,
      kind: 'action_finished',
      callId,
      tool: 'edit',
      isError: false,
      durationMs: 10,
    });
  }

  if (
    trace.evidence.commandNormalized !== undefined ||
    trace.evidence.errorFingerprint !== undefined
  ) {
    const cmdStartId = 'fact-cmd-start';
    const cmdEndId = cited[0] ?? 'fact-cmd-end';
    const hasError = trace.evidence.errorFingerprint !== undefined;
    facts.push({
      id: cmdStartId,
      parentId: null,
      ts: baseTs - 100,
      kind: 'action_started',
      callId: 'call-cmd-1',
      tool: 'bash',
      category: 'verify',
      command: trace.evidence.commandNormalized ?? 'verify',
    });
    facts.push({
      id: cmdEndId === cmdStartId ? 'fact-cmd-end' : cmdEndId,
      parentId: cmdStartId,
      ts: baseTs,
      kind: 'action_finished',
      callId: 'call-cmd-1',
      tool: 'bash',
      isError: hasError,
      durationMs: 100,
      ...(trace.evidence.errorFingerprint !== undefined
        ? {
            errorFingerprint: trace.evidence.errorFingerprint,
            errorSummary: trace.evidence.errorFingerprint,
          }
        : {}),
    });
  } else if (affectedFiles.length === 0) {
    facts.push({
      id: cited[0] ?? 'fact-note-1',
      parentId: null,
      ts: baseTs,
      kind: 'assistant_note',
      text: trace.evidence.summary,
      hasThinking: false,
    });
  }

  return facts;
}

/**
 * Executes `immune-audit`: summarizes immune trace precision, false-positive rate,
 * graduation readiness, and estimated wasted time saved.
 */
export function runImmuneAuditCommand(options: ImmuneAuditCommandOptions = {}): number {
  const stdout = options.stdout ?? process.stdout;
  const nowMs = options.nowMs ?? Date.now();
  const hasSinceDays =
    typeof options.sinceDays === 'number' &&
    Number.isFinite(options.sinceDays) &&
    options.sinceDays > 0;
  const sinceMs = hasSinceDays ? nowMs - Math.round(options.sinceDays! * DAY_MS) : undefined;

  const store = createImmuneTraceStore(
    options.dbPath !== undefined ? { dbPath: options.dbPath } : undefined,
  );
  const rules = store.summarizeByRule(sinceMs !== undefined ? { sinceMs } : undefined);
  const totalTraces = rules.reduce((sum, rule) => sum + rule.totalHits, 0);
  const summary: ImmuneAuditSummarySnapshot = {
    generatedAt: nowMs,
    ...(sinceMs !== undefined ? { sinceMs } : {}),
    totalTraces,
    rules,
  };

  if (options.json === true) {
    stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
    return 0;
  }

  stdout.write(formatAuditTable(summary));
  return 0;
}

/**
 * Executes `immune-trace <traceId>`: prints complete causal trace, evidence chain,
 * counterfactual outcome, and user feedback.
 */
export function runImmuneTraceCommand(options: ImmuneTraceCommandOptions): number {
  const stdout = options.stdout ?? process.stdout;
  const stderr = options.stderr ?? process.stderr;
  const traceId = options.traceId.trim();

  if (traceId.length === 0) {
    stderr.write('缺少 traceId\n');
    return 1;
  }

  const store = createImmuneTraceStore(
    options.dbPath !== undefined ? { dbPath: options.dbPath } : undefined,
  );
  const trace = store.getById(traceId);

  if (trace === undefined) {
    if (options.json === true) {
      stdout.write(
        `${JSON.stringify({ ok: false, traceId, error: '未找到对应的免疫追溯记录' }, null, 2)}\n`,
      );
    } else {
      stderr.write(`未找到免疫追溯记录：${traceId}\n`);
    }
    return 1;
  }

  if (options.json === true) {
    stdout.write(`${JSON.stringify(trace, null, 2)}\n`);
    return 0;
  }

  stdout.write(formatTraceDetail(trace));
  return 0;
}

/**
 * Executes `golden export <traceId>`: loads trace (plus optional session JSONL),
 * redacts sensitive paths/keys, and prints a `tests/golden/cases.ts` snippet.
 */
export async function runGoldenExportCommand(
  options: GoldenExportCommandOptions,
): Promise<number> {
  const stdout = options.stdout ?? process.stdout;
  const stderr = options.stderr ?? process.stderr;
  const traceId = options.traceId.trim();

  if (traceId.length === 0) {
    stderr.write('缺少 traceId\n');
    return 1;
  }

  const store = createImmuneTraceStore(
    options.dbPath !== undefined ? { dbPath: options.dbPath } : undefined,
  );
  const trace = store.getById(traceId);
  if (trace === undefined) {
    stderr.write(`未找到免疫追溯记录：${traceId}\n`);
    return 1;
  }

  let facts: readonly FactEvent[];
  if (options.sessionFile !== undefined) {
    try {
      const parsedFacts = await loadFactsFromSessionFile(options.sessionFile, trace);
      facts = parsedFacts.length > 0 ? parsedFacts : buildSyntheticFactsFromTrace(trace);
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      stderr.write(`读取会话文件失败（${options.sessionFile}）：${msg}\n`);
      return 1;
    }
  } else {
    facts = buildSyntheticFactsFromTrace(trace);
  }

  const snippet = buildSanitizedGoldenSnippet(trace, facts, {
    ...(options.caseId !== undefined ? { caseId: options.caseId } : {}),
    ...(options.maxFacts !== undefined ? { maxFacts: options.maxFacts } : {}),
  });
  stdout.write(`${snippet}\n`);
  return 0;
}

export type TopologyOutputSink = OutputWriter | ((line: string) => void);

export interface TopologySummaryCommandOptions {
  readonly sinceDays?: number;
  readonly dbPath?: string;
  readonly json?: boolean;
  readonly limit?: number;
  readonly stdout?: TopologyOutputSink;
  readonly stderr?: TopologyOutputSink;
  readonly now?: () => number;
}

export interface TopologyRecentTraceItem {
  readonly traceId: string;
  readonly timestamp: number;
  readonly ruleId: string;
  readonly projectKey?: string;
  readonly agent: string;
  readonly waveId?: string;
  readonly summary: string;
  readonly affectedFiles: readonly string[];
  readonly userFeedback: ImmuneUserFeedback;
  readonly counterfactualStatus: ImmuneCounterfactualStatus;
}

export interface TopologySummaryReport {
  readonly generatedAt: number;
  readonly sinceDays: number | null;
  readonly totalTopologyTraces: number;
  readonly unverifiedClaimCount: number;
  readonly silentStallCount: number;
  readonly rules: readonly ImmuneRuleAuditStats[];
  readonly recentTraces: readonly TopologyRecentTraceItem[];
}

function writeToSink(sink: TopologyOutputSink, text: string): void {
  if (typeof sink === 'function') {
    sink(text);
    return;
  }
  sink.write(text);
}

function formatTopologyRuleLabel(ruleId: string): string {
  if (ruleId === TOPOLOGY_UNVERIFIED_CLAIM_RULE) {
    return '子代理未验真宣称';
  }
  if (ruleId === TOPOLOGY_SILENT_STALL_RULE) {
    return '子代理静默卡死短板';
  }
  return ruleId;
}

function formatTopologySummaryReport(report: TopologySummaryReport): string {
  const windowLabel =
    report.sinceDays !== null
      ? `近 ${report.sinceDays} 天多代理拓扑核验摘要`
      : '多代理拓扑核验摘要（全部时间）';
  const lines: string[] = [
    `${windowLabel}（总计 ${report.totalTopologyTraces} 条：未验真宣称 ${report.unverifiedClaimCount} · 静默卡死短板 ${report.silentStallCount}）`,
  ];

  if (report.totalTopologyTraces === 0) {
    lines.push('暂无多代理拓扑核验或静默卡死短板记录。');
    return `${lines.join('\n')}\n`;
  }

  lines.push('');
  lines.push('规则汇总：');
  for (const rule of report.rules) {
    lines.push(
      `  - ${formatTopologyRuleLabel(rule.ruleId)} (${rule.ruleId}): 命中 ${rule.totalHits} | 证实浪费 ${rule.confirmedWaste} | 误报 ${rule.falsePositiveFeedback} | 精准率 ${formatPercent(rule.precisionRate)}`,
    );
  }

  if (report.recentTraces.length > 0) {
    lines.push('');
    lines.push('最近异常与卡死短板：');
    for (const item of report.recentTraces) {
      const projectLabel = item.projectKey ?? '未知项目';
      lines.push(
        `  [${item.traceId}] ${formatTopologyRuleLabel(item.ruleId)} | 项目: ${projectLabel} | 代理: ${item.agent}`,
      );
      lines.push(`    摘要: ${item.summary}`);
      if (item.affectedFiles.length > 0) {
        lines.push(`    文件: ${item.affectedFiles.join(', ')}`);
      }
    }
  }

  lines.push('');
  lines.push(
    '提示：可用 vigil immune-trace <traceId> 查看完整依据，或 vigil golden export <traceId> 导出回归用例',
  );
  return `${lines.join('\n')}\n`;
}

/**
 * Executes `vigil topology`: summarizes M6 multi-agent topology shadow traces
 * (`shadow_subagent_unverified_claim` and `shadow_subagent_silent_stall`)
 * and lists recent discrepancies and stalled bottlenecks.
 */
export function runTopologySummaryCommand(options: TopologySummaryCommandOptions = {}): number {
  const stdout: TopologyOutputSink = options.stdout ?? process.stdout;
  const nowMs = options.now?.() ?? Date.now();
  const hasSinceDays =
    typeof options.sinceDays === 'number' &&
    Number.isFinite(options.sinceDays) &&
    options.sinceDays > 0;
  const sinceDays = hasSinceDays ? options.sinceDays! : null;
  const sinceMs = sinceDays !== null ? nowMs - Math.round(sinceDays * DAY_MS) : undefined;
  const limit =
    typeof options.limit === 'number' && Number.isFinite(options.limit) && options.limit > 0
      ? Math.min(200, Math.trunc(options.limit))
      : 20;

  const store = createImmuneTraceStore(
    options.dbPath !== undefined ? { dbPath: options.dbPath } : undefined,
  );

  const allRuleStats = store.summarizeByRule(sinceMs !== undefined ? { sinceMs } : undefined);
  const rules = allRuleStats.filter((rule) => TOPOLOGY_RULE_IDS.has(rule.ruleId));

  const unverifiedClaimCount =
    rules.find((rule) => rule.ruleId === TOPOLOGY_UNVERIFIED_CLAIM_RULE)?.totalHits ?? 0;
  const silentStallCount =
    rules.find((rule) => rule.ruleId === TOPOLOGY_SILENT_STALL_RULE)?.totalHits ?? 0;
  const totalTopologyTraces = rules.reduce((sum, rule) => sum + rule.totalHits, 0);

  const unverifiedRecent = store.listRecent({
    ruleId: TOPOLOGY_UNVERIFIED_CLAIM_RULE,
    ...(sinceMs !== undefined ? { sinceMs } : {}),
    limit,
  });
  const stallRecent = store.listRecent({
    ruleId: TOPOLOGY_SILENT_STALL_RULE,
    ...(sinceMs !== undefined ? { sinceMs } : {}),
    limit,
  });

  const mergedRecent = [...unverifiedRecent, ...stallRecent]
    .sort((a, b) => b.timestamp - a.timestamp || (a.traceId < b.traceId ? -1 : a.traceId > b.traceId ? 1 : 0))
    .slice(0, limit);

  const recentTraces: TopologyRecentTraceItem[] = mergedRecent.map((trace) => ({
    traceId: trace.traceId,
    timestamp: trace.timestamp,
    ruleId: trace.ruleId,
    ...(trace.projectKey !== undefined ? { projectKey: trace.projectKey } : {}),
    agent: trace.agent,
    ...(trace.waveId !== undefined ? { waveId: trace.waveId } : {}),
    summary: trace.evidence.summary,
    affectedFiles: trace.evidence.affectedFiles ?? [],
    userFeedback: trace.userFeedback,
    counterfactualStatus: trace.counterfactual.status,
  }));

  const report: TopologySummaryReport = {
    generatedAt: nowMs,
    sinceDays,
    totalTopologyTraces,
    unverifiedClaimCount,
    silentStallCount,
    rules,
    recentTraces,
  };

  if (options.json === true) {
    writeToSink(stdout, `${JSON.stringify(report, null, 2)}\n`);
    return 0;
  }

  writeToSink(stdout, formatTopologySummaryReport(report));
  return 0;
}

export interface ContextAblationCommandOptions {
  readonly windowDays?: number;
  readonly projectDirs?: readonly string[];
  readonly json?: boolean;
  readonly homeDir?: string;
  readonly vigilRoot?: string;
  readonly now?: () => number;
  readonly maxSessions?: number;
}

export interface HygieneAuditCommandOptions {
  readonly sinceDays?: number;
  readonly json?: boolean;
  readonly dbPath?: string;
  readonly now?: () => number;
}

function formatContextAblationReport(snapshot: ContextAblationSnapshot): string {
  const lines: string[] = [
    `上下文与 Skill 消融体检报告（近 ${snapshot.windowDays} 天 · 扫描 ${snapshot.scannedSessionsCount} 个会话）`,
    `活跃资产总数：${snapshot.totalAssets} 份（已归档 ${snapshot.archivedCount} 份）`,
    `首轮常驻 Token 税：约 ${snapshot.totalAlwaysInPromptTokens} tokens`,
    `检出 0 读取僵尸 Skill：${snapshot.zombieCount} 个（每轮约 ${snapshot.zombieEstimatedTokens} tokens 索引开销）`,
    `可转硬门禁规则条文：${snapshot.mechanicalCandidateCount} 条`,
    '',
    '僵尸 Skill 红黑榜（Top 8）：',
  ];

  const zombies = snapshot.items.filter((item) => item.verdict === 'zombie_unused').slice(0, 8);
  if (zombies.length === 0) {
    lines.push('  - （本次未检出 0 读取僵尸 Skill）');
  } else {
    for (const item of zombies) {
      const archiveTag = item.canArchive ? '可归档' : '只读';
      lines.push(
        `  - ${item.name} [${item.hostSource}/${item.scope}] 索引 ${item.indexEstimatedTokens} tok / 正文 ${item.estimatedTokens} tok（${archiveTag}）：${item.path}`,
      );
    }
  }

  lines.push('');
  lines.push('可转硬门禁文档与条文：');
  const mechanicalDocs = snapshot.items
    .filter((item) => item.verdict !== 'archived' && item.mechanicalCandidates.length > 0)
    .slice(0, 8);
  if (mechanicalDocs.length === 0) {
    lines.push('  - （未检出可机械化规则条文）');
  } else {
    for (const doc of mechanicalDocs) {
      lines.push(
        `  - ${doc.name}（${doc.alwaysInPrompt ? '首轮全量注入' : '索引常驻'} · ${doc.estimatedTokens} tok · ${doc.mechanicalCandidates.length} 条可转硬门禁）：${doc.path}`,
      );
      for (const cand of doc.mechanicalCandidates.slice(0, 3)) {
        lines.push(`      [${cand.suggestedGuardKind}] ${cand.lineExcerpt}`);
      }
    }
  }

  if (snapshot.archivedCount > 0) {
    const archivedItems = snapshot.items.filter((item) => item.verdict === 'archived');
    lines.push('');
    lines.push(`已归档停用（${snapshot.archivedCount} 份）：`);
    for (const item of archivedItems.slice(0, 8)) {
      lines.push(`  - ${item.name}（原路径：${item.originalPath ?? item.path}）`);
    }
  }

  return `${lines.join('\n')}\n`;
}

function formatHygieneAuditReport(snapshot: SessionHygieneAuditSnapshot): string {
  const lines: string[] = [
    `会话换窗与卫生审计账单（近 ${snapshot.sinceDays} 天）`,
    `总会话数：${snapshot.totalSessions} | 总提醒数：${snapshot.totalAlerts}`,
    `采纳率：${formatPercent(snapshot.adoptionRate)}（已采纳 ${snapshot.adoptedCount}）| 忽略恶化：${snapshot.ignoredDegradedCount} | 忽略平稳：${snapshot.ignoredRecoveredCount} | 误报：${snapshot.falsePositiveCount}（误报率 ${formatPercent(snapshot.falsePositiveRate)}）`,
  ];

  if (snapshot.sessions.length === 0) {
    lines.push('暂无会话卫生提醒记录。');
    return `${lines.join('\n')}\n`;
  }

  lines.push('');
  lines.push('按会话明细列表：');
  for (const row of snapshot.sessions) {
    const extras: string[] = [];
    if (row.peakContextFillRatio !== undefined) {
      extras.push(`峰值占用 ${(row.peakContextFillRatio * 100).toFixed(0)}%`);
    }
    if (row.peakLatencyMs !== undefined) {
      extras.push(`峰值延迟 ${formatDurationMs(row.peakLatencyMs)}`);
    }
    const extraSuffix = extras.length > 0 ? ` | ${extras.join(' · ')}` : '';
    lines.push(
      `  - [${row.sessionId}] 代理: ${row.agent} | 项目: ${row.projectKey || '未知项目'} | 结论: ${row.outcomeSummary} (${row.outcome})${extraSuffix}`,
    );
    lines.push(
      `    提醒 ${row.totalAlerts} 次（压缩 ${row.compactSuggestedCount} · 建议换窗 ${row.rolloverSuggestedCount} · 紧急换窗 ${row.urgentRolloverCount}）| 最新分级: ${row.latestTier}`,
    );
  }

  return `${lines.join('\n')}\n`;
}

/**
 * Executes `vigil ablation`: scans local Skills, instruction docs, and transcripts
 * for zombie skills and mechanical-rule candidates.
 */
export async function runContextAblationCommand(
  options: ContextAblationCommandOptions = {},
): Promise<{ readonly exitCode: number; readonly output: string }> {
  const adapter = createFsContextAblationAdapter({
    ...(options.homeDir !== undefined ? { homeDir: options.homeDir } : {}),
    ...(options.vigilRoot !== undefined ? { vigilRoot: options.vigilRoot } : {}),
    ...(options.now !== undefined ? { now: options.now } : {}),
    ...(options.maxSessions !== undefined ? { maxSessions: options.maxSessions } : {}),
  });

  const snapshot = await adapter.scan({
    ...(options.windowDays !== undefined ? { windowDays: options.windowDays } : {}),
    ...(options.projectDirs !== undefined ? { projectDirs: options.projectDirs } : {}),
  });

  if (options.json === true) {
    return {
      exitCode: 0,
      output: `${JSON.stringify(snapshot, null, 2)}\n`,
    };
  }

  return {
    exitCode: 0,
    output: formatContextAblationReport(snapshot),
  };
}

/**
 * Executes `vigil hygiene-audit`: aggregates session-level hygiene alerts,
 * adoption rates, ignored degradations, and false-positive rates.
 */
export function runHygieneAuditCommand(
  options: HygieneAuditCommandOptions = {},
): { readonly exitCode: number; readonly output: string } {
  const store = createImmuneTraceStore(
    options.dbPath !== undefined ? { dbPath: options.dbPath } : undefined,
  );
  const coordinator = new ImmuneTraceCoordinator({
    store,
    ...(options.now !== undefined ? { now: options.now } : {}),
  });
  const snapshot = coordinator.getHygieneSessionAudit(options.sinceDays);

  if (options.json === true) {
    return {
      exitCode: 0,
      output: `${JSON.stringify(snapshot, null, 2)}\n`,
    };
  }

  return {
    exitCode: 0,
    output: formatHygieneAuditReport(snapshot),
  };
}
