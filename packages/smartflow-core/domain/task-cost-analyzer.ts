/**
 * 领域模型 · 任务级 & 子代理树 0-Token 耗能归因与病灶诊断引擎
 *
 * 100% 纯 TypeScript，零 IO import。
 * 严格遵守：
 * 1. 双口径分离（burn vs cacheRead/cacheWrite）。
 * 2. 防父子重复记账（子会话与 SubagentRun 统一归并到父 Episode，绝不重复计入 totals）。
 * 3. 无真实价格数据时绝不编造美元单价。
 */
import { burnOf } from "./attribution.js";
import {
  countEpisodeRework,
  extractInvocationPaths,
  extractSessionEpisodeDetails,
  isExplicitCorrectionPrompt,
  normalizeDagPath,
  type SessionEpisodeDetail,
} from "./episode-dag.js";
import { sha1Hex } from "./hash.js";
import { mineSessionTraps, type SessionFullInput } from "./miner.js";
import { isTransientAgentSlip } from "./normalizer.js";
import type { SubagentRun } from "./subagent.js";
import type { AgentKind, ToolInvocation, TraceSession, TraceTurn } from "./trace.js";
import { totalTokens } from "./usage.js";

export type CostWasteKind =
  | "giant_tool_snowball"
  | "rework_trap_tax"
  | "subagent_redundancy"
  | "small_task_overkill"
  | "long_context_drag"
  | "cache_cliff";

export interface CostWasteFinding {
  kind: CostWasteKind;
  severity: "high" | "medium";
  title: string;
  summary: string;
  wastedBurnTokens: number;
  amplifiedCacheTokens: number;
  evidenceTurnSeqs: number[];
  highlightTool?: string;
  highlightTarget?: string;
  actionKind: "enable_playbook" | "distill_asset" | "habit_tip";
  recommendedPlaybookId?: string;
  habitTip?: string;
}

export interface TaskSubagentNode {
  id: string;
  sourceKind: "child_session" | "meta_run";
  agent: string;
  model?: string;
  turns: number;
  burnInput: number;
  burnOutput: number;
  cacheRead: number;
  cacheWrite: number;
  costUsd?: number;
  exitCode?: number;
  failed: boolean;
  duplicateReadFiles: string[];
  startedAt: number;
  durationMs: number;
}

export interface TaskTurnPoint {
  seq: number;
  timestamp: number;
  model?: string;
  burnInput: number;
  burnOutput: number;
  cacheRead: number;
  cacheWrite: number;
  contextSize: number;
  contextDelta: number;
  toolNames: string[];
  toolResultBytes: number;
  flags: CostWasteKind[];
  note?: string;
}

export interface TaskCostUnit {
  taskId: string;
  sessionId: string;
  agent: AgentKind;
  projectKey?: string;
  intentTitle: string;
  startedAt: number;
  endedAt: number;
  durationMs: number;
  scale: "read_only" | "S" | "M" | "L";
  mutatedFiles: number;
  verifiedPass: boolean;
  turnCount: number;
  mainBurnInput: number;
  mainBurnOutput: number;
  mainCacheRead: number;
  mainCacheWrite: number;
  totalBurnInput: number;
  totalBurnOutput: number;
  totalCacheRead: number;
  totalCacheWrite: number;
  costUsd?: number;
  subagents: TaskSubagentNode[];
  subagentBurnTokens: number;
  failedSubagentCount: number;
  duplicateReadCount: number;
  estimatedWastedBurnTokens: number;
  wasteRatio: number;
  findings: CostWasteFinding[];
  topTools: Array<{ tool: string; calls: number; avgBurnPerCall: number; totalResultBytes: number }>;
  turnTimeline: TaskTurnPoint[];
}

export interface BehaviorInsightCard {
  id: string;
  kind: CostWasteKind;
  severity: "high" | "medium";
  title: string;
  evidence: string;
  suggestion: string;
  affectedTaskCount: number;
  estimatedSaveableBurnTokens: number;
  actionKind: "enable_playbook" | "distill_asset" | "habit_tip";
  recommendedPlaybookId?: string;
  sampleTaskIds: string[];
}

export interface TaskCostAuditReport {
  generatedAt: number;
  days: number;
  sinceMs: number;
  totals: {
    taskCount: number;
    sessionCount: number;
    subagentCallCount: number;
    burnInput: number;
    burnOutput: number;
    cacheRead: number;
    cacheWrite: number;
    subagentBurnTokens: number;
    estimatedWastedBurnTokens: number;
    wasteRatio: number;
    costUsd?: number;
  };
  byAgent: Array<{
    agent: AgentKind;
    taskCount: number;
    subagentCallCount: number;
    burnInput: number;
    burnOutput: number;
    cacheRead: number;
    cacheWrite: number;
    estimatedWastedBurnTokens: number;
  }>;
  behaviorInsights: BehaviorInsightCard[];
  topTasks: TaskCostUnit[];
}

export interface AnalyzeTaskCostsInput {
  sessions: readonly SessionFullInput[];
  subagentRuns?: readonly SubagentRun[];
  days: number;
  sinceMs: number;
  nowMs?: number;
  maxTopTasks?: number;
}

const MAX_TIMELINE_POINTS = 40;
const SUBAGENT_WINDOW_LEAD_MS = 2_000;
const SUBAGENT_WINDOW_TAIL_MS = 60_000;
const DEDUP_TIME_WINDOW_MS = 120_000;

interface TurnTokenTotals {
  burnInput: number;
  burnOutput: number;
  cacheRead: number;
  cacheWrite: number;
  assistantTurns: number;
}

interface AttachedSubagent {
  node: TaskSubagentNode;
  rawId: string;
  readFiles: Set<string>;
  mutatedFiles: Set<string>;
  duplicateReadBurnTokens: number;
  turns: readonly TraceTurn[];
  invocations: readonly ToolInvocation[];
}

interface TimelineEntry {
  turnId: string;
  point: TaskTurnPoint;
}

function fmtTokens(n: number): string {
  const val = Math.max(0, Math.round(n));
  if (val >= 1_000_000) return `${(val / 1_000_000).toFixed(1)}M`;
  if (val >= 10_000) return `${Math.round(val / 1_000)}k`;
  if (val >= 1_000) return `${(val / 1_000).toFixed(1)}k`;
  return String(val);
}

function shortTargetName(target: string | undefined): string | undefined {
  if (!target) return undefined;
  const norm = target.replace(/\\/g, "/").trim();
  if (!norm) return undefined;
  const parts = norm.split("/").filter(Boolean);
  if (parts.length <= 2) return norm;
  return parts.slice(-2).join("/");
}

function rawSessionIdOf(sessionId: string): string {
  const idx = sessionId.indexOf(":");
  return idx >= 0 ? sessionId.slice(idx + 1) : sessionId;
}

function sumTurnTokens(turns: readonly TraceTurn[]): TurnTokenTotals {
  let burnInput = 0;
  let burnOutput = 0;
  let cacheRead = 0;
  let cacheWrite = 0;
  let assistantTurns = 0;

  for (const t of turns) {
    if (t.role !== "assistant" && t.role !== "usage") continue;
    if (t.role === "assistant") assistantTurns += 1;
    burnInput += t.tokens.burn.input;
    burnOutput += t.tokens.burn.output;
    cacheRead += t.tokens.cache.read;
    cacheWrite += t.tokens.cache.write;
  }

  return { burnInput, burnOutput, cacheRead, cacheWrite, assistantTurns };
}

function cleanIntentText(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  let s = raw.replace(/\s+/g, " ").trim();
  if (!s) return undefined;
  // Strip leading XML/system tags if present while keeping human intent when possible
  if (s.startsWith("<")) {
    const stripped = s.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
    if (!stripped) return undefined;
    s = stripped;
  }
  if (s.length > 72) {
    return `${s.slice(0, 71)}…`;
  }
  return s;
}

function buildIntentTitle(
  userTurn: TraceTurn | undefined,
  session: TraceSession,
  isFallback: boolean,
): string {
  if (isFallback) {
    return cleanIntentText(session.title) ?? "未命名会话";
  }
  return (
    cleanIntentText(userTurn?.textContent) ??
    cleanIntentText(session.title) ??
    "未命名任务"
  );
}

function classifyTaskScale(mutatedFileCount: number): "read_only" | "S" | "M" | "L" {
  if (mutatedFileCount <= 0) return "read_only";
  if (mutatedFileCount <= 2) return "S";
  if (mutatedFileCount <= 5) return "M";
  return "L";
}

function collectReadAndMutateSets(invocations: readonly ToolInvocation[]): {
  readFiles: Set<string>;
  mutatedFiles: Set<string>;
} {
  const readFiles = new Set<string>();
  const mutatedFiles = new Set<string>();
  for (const inv of invocations) {
    if (inv.actionKind !== "file_read" && inv.actionKind !== "file_mutate") continue;
    const { readPaths, writePaths } = extractInvocationPaths(inv);
    if (inv.actionKind === "file_read") {
      for (const p of readPaths) readFiles.add(p);
      if (inv.primaryTarget) {
        const norm = normalizeDagPath(inv.primaryTarget);
        if (norm) readFiles.add(norm);
      }
    } else {
      for (const p of writePaths) mutatedFiles.add(p);
      if (inv.primaryTarget) {
        const norm = normalizeDagPath(inv.primaryTarget);
        if (norm) mutatedFiles.add(norm);
      }
    }
  }
  return { readFiles, mutatedFiles };
}

function buildSessionResolutionIndex(sessions: readonly SessionFullInput[]): {
  sessionById: Map<string, SessionFullInput>;
  resolveParentId: (rawParentId: string | undefined, preferredAgent?: AgentKind) => string | undefined;
} {
  const sessionById = new Map<string, SessionFullInput>();
  const rawIdToSessionIds = new Map<string, string[]>();

  for (const entry of sessions) {
    const sid = entry.session.sessionId;
    sessionById.set(sid, entry);
    const rawId = rawSessionIdOf(sid);
    const list = rawIdToSessionIds.get(rawId) ?? [];
    list.push(sid);
    rawIdToSessionIds.set(rawId, list);
  }

  const resolveParentId = (
    rawParentId: string | undefined,
    preferredAgent?: AgentKind,
  ): string | undefined => {
    if (!rawParentId) return undefined;
    if (sessionById.has(rawParentId)) return rawParentId;

    const candidates = rawIdToSessionIds.get(rawParentId) ?? [];
    if (candidates.length === 0 && rawParentId.includes(":")) {
      const stripped = rawSessionIdOf(rawParentId);
      const strippedCandidates = rawIdToSessionIds.get(stripped) ?? [];
      if (strippedCandidates.length > 0) {
        return pickPreferredCandidate(strippedCandidates, sessionById, preferredAgent);
      }
      return undefined;
    }
    if (candidates.length === 0) return undefined;
    return pickPreferredCandidate(candidates, sessionById, preferredAgent);
  };

  return { sessionById, resolveParentId };
}

function pickPreferredCandidate(
  candidates: readonly string[],
  sessionById: ReadonlyMap<string, SessionFullInput>,
  preferredAgent?: AgentKind,
): string {
  if (preferredAgent) {
    const sameAgent = candidates.find((id) => sessionById.get(id)?.session.agent === preferredAgent);
    if (sameAgent) return sameAgent;
  }
  return candidates[0]!;
}

function resolveRootAncestorId(
  startSessionId: string,
  sessionById: ReadonlyMap<string, SessionFullInput>,
  resolveParentId: (rawParentId: string | undefined, preferredAgent?: AgentKind) => string | undefined,
): string {
  let curId = startSessionId;
  const visited = new Set<string>([curId]);

  while (true) {
    const cur = sessionById.get(curId);
    if (!cur?.session.parentSessionId) break;
    const parentId = resolveParentId(cur.session.parentSessionId, cur.session.agent);
    if (!parentId || visited.has(parentId)) break;
    visited.add(parentId);
    curId = parentId;
  }
  return curId;
}

function buildChildSubagent(input: SessionFullInput): AttachedSubagent {
  const { session, turns, invocations } = input;
  const turnSums = sumTurnTokens(turns);
  const hasTurnTokens =
    turnSums.burnInput + turnSums.burnOutput + turnSums.cacheRead + turnSums.cacheWrite > 0;
  const burnInput = hasTurnTokens ? turnSums.burnInput : session.tokens.burn.input;
  const burnOutput = hasTurnTokens ? turnSums.burnOutput : session.tokens.burn.output;
  const cacheRead = hasTurnTokens ? turnSums.cacheRead : session.tokens.cache.read;
  const cacheWrite = hasTurnTokens ? turnSums.cacheWrite : session.tokens.cache.write;
  const turnCount =
    turnSums.assistantTurns > 0 ? turnSums.assistantTurns : Math.max(0, session.turnCount);

  const { readFiles, mutatedFiles } = collectReadAndMutateSets(invocations);
  const firstModel = turns.find((t) => t.role === "assistant" && t.model)?.model;

  const timestamps = [session.startedAt, session.lastActiveAt];
  for (const t of turns) timestamps.push(t.timestamp);
  const startedAt = session.startedAt || Math.min(...timestamps);
  const endedAt = Math.max(session.lastActiveAt, ...timestamps);

  const failed = mutatedFiles.size === 0 && burnOutput < 100 && turnCount <= 1;

  return {
    node: {
      id: session.sessionId,
      sourceKind: "child_session",
      agent: session.subagentType?.trim() || session.title?.trim() || session.agent,
      model: firstModel,
      turns: turnCount,
      burnInput,
      burnOutput,
      cacheRead,
      cacheWrite,
      costUsd: session.costUsd,
      failed,
      duplicateReadFiles: [],
      startedAt,
      durationMs: Math.max(0, endedAt - startedAt),
    },
    rawId: rawSessionIdOf(session.sessionId),
    readFiles,
    mutatedFiles,
    duplicateReadBurnTokens: 0,
    turns,
    invocations,
  };
}

function buildMetaRunSubagent(run: SubagentRun): AttachedSubagent {
  const failed =
    run.exitCode !== 0 || (run.tokens.burn.output < 100 && run.turns <= 1);
  return {
    node: {
      id: run.runId,
      sourceKind: "meta_run",
      agent: run.agent,
      model: run.model || undefined,
      turns: run.turns,
      burnInput: run.tokens.burn.input,
      burnOutput: run.tokens.burn.output,
      cacheRead: run.tokens.cache.read,
      cacheWrite: run.tokens.cache.write,
      costUsd: run.cost,
      exitCode: run.exitCode,
      failed,
      duplicateReadFiles: [],
      startedAt: run.timestamp,
      durationMs: 0,
    },
    rawId: run.runId,
    readFiles: new Set<string>(),
    mutatedFiles: new Set<string>(),
    duplicateReadBurnTokens: 0,
    turns: [],
    invocations: [],
  };
}

function findMatchingChildForRun(
  existing: readonly AttachedSubagent[],
  run: SubagentRun,
): AttachedSubagent | undefined {
  for (const item of existing) {
    if (item.node.sourceKind !== "child_session") continue;
    if (item.node.id === run.runId || item.rawId === run.runId) return item;
    if (item.node.id.endsWith(`:${run.runId}`)) return item;

    const sameTokens =
      item.node.burnInput === run.tokens.burn.input &&
      item.node.burnOutput === run.tokens.burn.output &&
      item.node.cacheRead === run.tokens.cache.read &&
      item.node.cacheWrite === run.tokens.cache.write;
    const closeInTime = Math.abs(item.node.startedAt - run.timestamp) <= DEDUP_TIME_WINDOW_MS;
    if (sameTokens && closeInTime) return item;
  }
  return undefined;
}

function pickEpisodeIndexForSubagent(
  episodes: readonly { startedAt: number; endedAt: number }[],
  ts: number,
): number {
  if (episodes.length <= 1) return 0;

  let bestWindowIdx = -1;
  let bestWindowDist = Infinity;

  for (let i = 0; i < episodes.length; i++) {
    const ep = episodes[i]!;
    if (ts >= ep.startedAt - SUBAGENT_WINDOW_LEAD_MS && ts <= ep.endedAt + SUBAGENT_WINDOW_TAIL_MS) {
      const dist =
        ts >= ep.startedAt && ts <= ep.endedAt
          ? 0
          : ts < ep.startedAt
            ? ep.startedAt - ts
            : ts - ep.endedAt;
      if (dist < bestWindowDist) {
        bestWindowDist = dist;
        bestWindowIdx = i;
      }
    }
  }
  if (bestWindowIdx >= 0) return bestWindowIdx;

  let nearestIdx = 0;
  let nearestDist = Infinity;
  for (let i = 0; i < episodes.length; i++) {
    const ep = episodes[i]!;
    const dist =
      ts < ep.startedAt ? ep.startedAt - ts : ts > ep.endedAt ? ts - ep.endedAt : 0;
    if (dist < nearestDist) {
      nearestDist = dist;
      nearestIdx = i;
    }
  }
  return nearestIdx;
}

function buildTimeline(
  epTurns: readonly TraceTurn[],
  epInvs: readonly ToolInvocation[],
): { entries: TimelineEntry[]; invsByTurn: Map<string, ToolInvocation[]> } {
  const invsByTurn = new Map<string, ToolInvocation[]>();
  for (const inv of epInvs) {
    const arr = invsByTurn.get(inv.turnId) ?? [];
    arr.push(inv);
    invsByTurn.set(inv.turnId, arr);
  }

  const sortedTurns = [...epTurns].sort((a, b) => a.seq - b.seq || a.timestamp - b.timestamp);
  const entries: TimelineEntry[] = [];
  let prevContextSize: number | null = null;

  for (const t of sortedTurns) {
    if (t.role !== "assistant") continue;
    const burnInput = t.tokens.burn.input;
    const burnOutput = t.tokens.burn.output;
    const cacheRead = t.tokens.cache.read;
    const cacheWrite = t.tokens.cache.write;
    const contextSize = burnInput + cacheRead + cacheWrite;
    const contextDelta = prevContextSize === null ? 0 : contextSize - prevContextSize;
    prevContextSize = contextSize;

    const turnInvs = invsByTurn.get(t.turnId) ?? [];
    const toolNames: string[] = [];
    const seenTools = new Set<string>();
    let toolResultBytes = 0;
    for (const inv of turnInvs) {
      if (!seenTools.has(inv.toolName)) {
        seenTools.add(inv.toolName);
        toolNames.push(inv.toolName);
      }
      toolResultBytes += inv.resultBytes ?? 0;
    }

    entries.push({
      turnId: t.turnId,
      point: {
        seq: t.seq,
        timestamp: t.timestamp,
        ...(t.model ? { model: t.model } : {}),
        burnInput,
        burnOutput,
        cacheRead,
        cacheWrite,
        contextSize,
        contextDelta,
        toolNames,
        toolResultBytes,
        flags: [],
      },
    });
  }

  return { entries, invsByTurn };
}

function addFlag(point: TaskTurnPoint, flag: CostWasteKind, note?: string): void {
  if (!point.flags.includes(flag)) {
    point.flags.push(flag);
  }
  if (note && !point.note) {
    point.note = note;
  }
}

interface SessionAssistantContext {
  isFirstSessionAssistant: boolean;
  sawCompaction: boolean;
  prevAssistant: {
    model?: string;
    contextSize: number;
    cacheRead: number;
    timestamp: number;
  } | null;
}

function buildSessionAssistantContextMap(
  turns: readonly TraceTurn[],
): Map<string, SessionAssistantContext> {
  const sorted = [...turns].sort((a, b) => a.seq - b.seq || a.timestamp - b.timestamp);
  const map = new Map<string, SessionAssistantContext>();
  let isFirst = true;
  let sawCompaction = false;
  let prevAssistant: SessionAssistantContext["prevAssistant"] = null;

  for (const t of sorted) {
    if (t.role === "compaction") {
      sawCompaction = true;
      continue;
    }
    if (t.role !== "assistant") continue;

    map.set(t.turnId, {
      isFirstSessionAssistant: isFirst,
      sawCompaction,
      prevAssistant,
    });
    isFirst = false;
    sawCompaction = false;
    prevAssistant = {
      ...(t.model ? { model: t.model } : {}),
      contextSize: t.tokens.burn.input + t.tokens.cache.read + t.tokens.cache.write,
      cacheRead: t.tokens.cache.read,
      timestamp: t.timestamp,
    };
  }

  return map;
}

function diagnoseReworkTrapTax(
  session: TraceSession,
  epTurns: readonly TraceTurn[],
  epInvs: readonly ToolInvocation[],
  entries: readonly TimelineEntry[],
  hasUserCorrection: boolean,
  userTurn: TraceTurn | undefined,
  mainBurn: number,
  totalBurn: number,
): CostWasteFinding | null {
  const traps = mineSessionTraps(session, epInvs);
  const reworkCount = countEpisodeRework(session, epInvs);
  const isCorrectionEpisode = isExplicitCorrectionPrompt(userTurn?.textContent);

  if (traps.length === 0 && reworkCount === 0 && !hasUserCorrection && !isCorrectionEpisode) {
    return null;
  }

  const reworkTurnIds = new Set<string>();
  const invById = new Map<string, ToolInvocation>();
  for (const inv of epInvs) {
    invById.set(inv.invocationId, inv);
  }

  let highlightTool: string | undefined;
  let highlightTarget: string | undefined;

  for (const trap of traps) {
    const firstId = trap.evidenceIds[0];
    const lastId = trap.evidenceIds[trap.evidenceIds.length - 1];
    const firstInv = firstId ? invById.get(firstId) : undefined;
    const lastInv = lastId ? invById.get(lastId) : undefined;
    for (const id of trap.evidenceIds) {
      const inv = invById.get(id);
      if (inv) reworkTurnIds.add(inv.turnId);
    }
    if (firstInv && lastInv) {
      for (const t of epTurns) {
        if (t.role !== "assistant") continue;
        if (
          (t.seq >= firstInv.seq && t.seq <= lastInv.seq) ||
          (t.timestamp >= firstInv.timestamp && t.timestamp <= lastInv.timestamp)
        ) {
          reworkTurnIds.add(t.turnId);
        }
      }
      if (!highlightTool) highlightTool = firstInv.toolName;
      if (!highlightTarget) {
        highlightTarget = shortTargetName(firstInv.primaryTarget) ?? firstInv.cmdSkeleton;
      }
    }
  }

  // Capture non-closed `file_mutate -> exec error -> file_mutate` cycles
  const sortedInvs = [...epInvs].sort((a, b) => a.seq - b.seq || a.timestamp - b.timestamp);
  const mutatedTurnByFile = new Map<string, string>();
  const erroredAfterMutate = new Map<string, string>();
  for (const inv of sortedInvs) {
    if (inv.actionKind === "file_mutate") {
      const { writePaths } = extractInvocationPaths(inv);
      const targets = writePaths.size > 0 ? [...writePaths] : ["__unknown__"];
      for (const p of targets) {
        const errTurnId = erroredAfterMutate.get(p);
        if (errTurnId) {
          reworkTurnIds.add(errTurnId);
          reworkTurnIds.add(inv.turnId);
          if (!highlightTarget && p !== "__unknown__") {
            highlightTarget = shortTargetName(p);
          }
          erroredAfterMutate.delete(p);
        }
        mutatedTurnByFile.set(p, inv.turnId);
      }
      continue;
    }
    if (
      inv.actionKind === "exec" &&
      inv.isError === 1 &&
      !isTransientAgentSlip(inv.toolName, inv.rawCommand ?? "", inv.errorSnippet, inv.actionKind)
    ) {
      for (const p of mutatedTurnByFile.keys()) {
        erroredAfterMutate.set(p, inv.turnId);
      }
      if (!highlightTool) highlightTool = inv.toolName;
    }
  }

  // Explicit user correction: mark whole fix-up episode, or tail turns of corrected episode
  if (isCorrectionEpisode) {
    for (const entry of entries) {
      reworkTurnIds.add(entry.turnId);
    }
  } else if (hasUserCorrection && entries.length > 0) {
    const tailCount = Math.min(2, entries.length);
    for (let i = entries.length - tailCount; i < entries.length; i++) {
      reworkTurnIds.add(entries[i]!.turnId);
    }
  }

  let reworkBurn = 0;
  const flaggedEntries: TimelineEntry[] = [];
  for (const entry of entries) {
    if (!reworkTurnIds.has(entry.turnId)) continue;
    reworkBurn += entry.point.burnInput + entry.point.burnOutput;
    flaggedEntries.push(entry);
  }

  const wastedBurnTokens = Math.min(mainBurn, reworkBurn);
  const ratio = totalBurn > 0 ? wastedBurnTokens / totalBurn : 0;
  if (wastedBurnTokens < 15_000 || ratio < 0.10) {
    return null;
  }

  const seqs: number[] = [];
  for (const entry of flaggedEntries) {
    seqs.push(entry.point.seq);
    addFlag(
      entry.point,
      "rework_trap_tax",
      traps.length > 0 ? "命中试错闭环返工" : "命中重复改写或用户纠偏返工",
    );
  }

  const parts: string[] = [];
  if (traps.length > 0) parts.push(`${traps.length} 次报错试错环`);
  if (reworkCount > traps.length) parts.push(`${reworkCount - traps.length} 次同文件返工`);
  if (hasUserCorrection || isCorrectionEpisode) parts.push("用户显式纠偏");
  const targetLabel = highlightTarget ? `（涉及 ${highlightTarget}）` : "";

  return {
    kind: "rework_trap_tax",
    severity: wastedBurnTokens >= 30_000 || ratio >= 0.3 ? "high" : "medium",
    title: "试错返工与重复纠偏消耗",
    summary: `任务中出现${parts.join("、")}${targetLabel}，返工轮次产生 ${fmtTokens(wastedBurnTokens)} 未缓存消耗（占总消耗 ${(ratio * 100).toFixed(0)}%）。`,
    wastedBurnTokens,
    amplifiedCacheTokens: 0,
    evidenceTurnSeqs: seqs,
    ...(highlightTool ? { highlightTool } : {}),
    ...(highlightTarget ? { highlightTarget } : {}),
    actionKind: "distill_asset",
    habitTip:
      "把反复踩坑的命令或规范沉淀到「经验沉淀」的脚本/拦截规则中，下次直接 0 Token 命中跳过试错。",
  };
}

function computeDuplicateReads(
  mainInvocations: readonly ToolInvocation[],
  attachedSubagents: readonly AttachedSubagent[],
): {
  duplicateFiles: string[];
} {
  const mainReads = collectReadAndMutateSets(mainInvocations).readFiles;
  const fileReaders = new Map<string, number>();

  for (const f of mainReads) {
    fileReaders.set(f, (fileReaders.get(f) ?? 0) + 1);
  }
  for (const sub of attachedSubagents) {
    for (const f of sub.readFiles) {
      fileReaders.set(f, (fileReaders.get(f) ?? 0) + 1);
    }
  }

  const duplicateSet = new Set<string>();
  for (const [f, count] of fileReaders.entries()) {
    if (count >= 2) duplicateSet.add(f);
  }
  const duplicateFiles = [...duplicateSet].sort();

  for (const sub of attachedSubagents) {
    const dupForNode = [...sub.readFiles].filter((f) => duplicateSet.has(f)).sort();
    sub.node.duplicateReadFiles = dupForNode;
    if (dupForNode.length === 0) continue;

    // Conservative estimate based on actual subagent burn (capped at 30% per subagent)
    const turnBurnById = new Map<string, number>();
    for (const t of sub.turns) {
      if (t.role === "assistant") {
        turnBurnById.set(t.turnId, burnOf(t.tokens));
      }
    }
    const dupTurnIds = new Set<string>();
    for (const inv of sub.invocations) {
      if (inv.actionKind !== "file_read") continue;
      const paths = collectReadAndMutateSets([inv]).readFiles;
      for (const p of paths) {
        if (duplicateSet.has(p)) {
          dupTurnIds.add(inv.turnId);
          break;
        }
      }
    }
    let nodeDupTurnBurn = 0;
    for (const tid of dupTurnIds) {
      nodeDupTurnBurn += turnBurnById.get(tid) ?? 0;
    }
    const subBurn = sub.node.burnInput + sub.node.burnOutput;
    const dupShare = dupForNode.length / Math.max(1, sub.readFiles.size);
    const proportionalCap = Math.round(subBurn * Math.min(0.3, dupShare * 0.3));
    sub.duplicateReadBurnTokens =
      nodeDupTurnBurn > 0 ? Math.min(nodeDupTurnBurn, proportionalCap) : proportionalCap;
  }

  return { duplicateFiles };
}

function diagnoseSubagentRedundancy(
  attachedSubagents: readonly AttachedSubagent[],
  duplicateFiles: readonly string[],
  subagentBurnTokens: number,
): CostWasteFinding | null {
  if (attachedSubagents.length === 0) return null;

  let failedCount = 0;
  let failedBurn = 0;
  let nonFailedBurn = 0;
  let nonFailedDupBurn = 0;

  for (const sub of attachedSubagents) {
    const subBurn = sub.node.burnInput + sub.node.burnOutput;
    if (sub.node.failed) {
      failedCount += 1;
      failedBurn += subBurn;
    } else {
      nonFailedBurn += subBurn;
      nonFailedDupBurn += sub.duplicateReadBurnTokens;
    }
  }

  const hitFailed = failedCount > 0 && failedBurn >= 3_000;
  const hitDuplicate = duplicateFiles.length >= 2 && subagentBurnTokens >= 8_000;

  if (!hitFailed && !hitDuplicate) return null;

  // Avoid double-counting failed subagents; cap duplicate exploration overhead at 30% of non-failed burn
  const cappedDupOverhead = hitDuplicate
    ? Math.min(Math.round(nonFailedBurn * 0.3), nonFailedDupBurn)
    : 0;
  const finalWasted = Math.min(
    subagentBurnTokens,
    (hitFailed ? failedBurn : 0) + cappedDupOverhead,
  );
  if (finalWasted <= 0) return null;

  const reasons: string[] = [];
  if (hitDuplicate) {
    const sample = duplicateFiles.slice(0, 2).map((f) => shortTargetName(f) ?? f).join("、");
    reasons.push(`${duplicateFiles.length} 个文件被主控或子代理重复读取（如 ${sample}）`);
  }
  if (hitFailed) {
    reasons.push(`${failedCount} 个子代理失败空转消耗 ${fmtTokens(failedBurn)}`);
  }

  return {
    kind: "subagent_redundancy",
    severity:
      finalWasted >= 15_000 || failedCount >= 2 || duplicateFiles.length >= 5
        ? "high"
        : "medium",
    title: "子代理失败空转或重复探索",
    summary: `共派发 ${attachedSubagents.length} 个子代理，${reasons.join("；")}。`,
    wastedBurnTokens: finalWasted,
    amplifiedCacheTokens: 0,
    evidenceTurnSeqs: [],
    highlightTool: "subagent",
    ...(duplicateFiles[0] ? { highlightTarget: shortTargetName(duplicateFiles[0]) } : {}),
    actionKind: "enable_playbook",
    recommendedPlaybookId: "disjoint-parallel-subagents",
  };
}

function diagnoseSmallTaskOverkill(
  scale: "read_only" | "S" | "M" | "L",
  attachedSubagents: readonly AttachedSubagent[],
  mutatedFiles: number,
  subagentBurnTokens: number,
): CostWasteFinding | null {
  if (scale !== "S" && scale !== "read_only") return null;
  if (attachedSubagents.length === 0 || subagentBurnTokens < 5_000) return null;

  const scaleDesc =
    scale === "read_only" ? "该任务属于只读查询" : `该任务仅涉及 ${mutatedFiles} 个文件修改`;

  return {
    kind: "small_task_overkill",
    severity:
      subagentBurnTokens >= 20_000 || attachedSubagents.length >= 2 ? "high" : "medium",
    title: "小任务派发子代理冷启动",
    summary: `${scaleDesc}，仍派发了 ${attachedSubagents.length} 个子代理，额外产生 ${fmtTokens(subagentBurnTokens)} 子代理未缓存消耗。`,
    wastedBurnTokens: subagentBurnTokens,
    amplifiedCacheTokens: 0,
    evidenceTurnSeqs: [],
    highlightTool: "subagent",
    actionKind: "enable_playbook",
    recommendedPlaybookId: "small-task-fast-path",
  };
}

const CACHE_CLIFF_IDLE_GAP_MS = 5 * 60_000;

function diagnoseCacheCliff(
  epTurns: readonly TraceTurn[],
  entries: readonly TimelineEntry[],
  sessionAssistantCtx: ReadonlyMap<string, SessionAssistantContext>,
): CostWasteFinding | null {
  const entryByTurnId = new Map<string, TimelineEntry>();
  for (const e of entries) {
    entryByTurnId.set(e.turnId, e);
  }

  const sortedTurns = [...epTurns].sort((a, b) => a.seq - b.seq || a.timestamp - b.timestamp);
  let wastedBurn = 0;
  let maxSingleInput = 0;
  const longGapsMs: number[] = [];
  const pendingFlags: Array<{ point: TaskTurnPoint; note: string }> = [];

  for (const t of sortedTurns) {
    if (t.role !== "assistant") continue;
    const entry = entryByTurnId.get(t.turnId);
    if (!entry) continue;
    const cur = entry.point;
    const ctx = sessionAssistantCtx.get(t.turnId);
    if (!ctx) continue;

    const curHit = cur.contextSize > 0 ? cur.cacheRead / cur.contextSize : 0;
    const prev = ctx.prevAssistant;

    let hitA = false;
    let prevHit = 0;
    if (prev && !ctx.sawCompaction) {
      const sameModel = (prev.model ?? "") === (cur.model ?? "");
      if (sameModel && prev.contextSize >= 40_000) {
        prevHit = prev.contextSize > 0 ? prev.cacheRead / prev.contextSize : 0;
        const drop = prevHit - curHit;
        if (drop > 0.4 && cur.burnInput >= 40_000) {
          hitA = true;
        }
      }
    }

    const hitB =
      !ctx.sawCompaction &&
      cur.burnInput >= 80_000 &&
      curHit < 0.15 &&
      !(ctx.isFirstSessionAssistant && cur.burnInput < 120_000);

    if (!hitA && !hitB) continue;

    const turnWasted = Math.max(0, cur.burnInput - 5_000);
    wastedBurn += turnWasted;
    if (cur.burnInput > maxSingleInput) {
      maxSingleInput = cur.burnInput;
    }

    const gapMs = prev ? Math.max(0, cur.timestamp - prev.timestamp) : 0;
    if (gapMs >= CACHE_CLIFF_IDLE_GAP_MS) {
      longGapsMs.push(gapMs);
    }

    const note = hitA
      ? `缓存命中率从 ${Math.round(prevHit * 100)}% 骤降至 ${Math.round(curHit * 100)}%`
      : gapMs >= CACHE_CLIFF_IDLE_GAP_MS
        ? `静默 ${Math.round(gapMs / 60_000)} 分钟后续聊缓存失效（${fmtTokens(cur.burnInput)} 未缓存输入）`
        : `长会话缓存未命中重算（${fmtTokens(cur.burnInput)} 未缓存输入）`;

    pendingFlags.push({ point: cur, note });
  }

  if (pendingFlags.length === 0 || wastedBurn < 40_000) {
    return null;
  }

  const seqs: number[] = [];
  for (const item of pendingFlags) {
    seqs.push(item.point.seq);
    addFlag(item.point, "cache_cliff", item.note);
  }

  const hitCount = pendingFlags.length;
  const gapPart =
    longGapsMs.length > 0
      ? `，最大间隔 ${Math.max(5, Math.round(Math.max(...longGapsMs) / 60_000))} 分钟`
      : "";

  return {
    kind: "cache_cliff",
    severity: wastedBurn >= 100_000 || hitCount >= 2 ? "high" : "medium",
    title: "长会话缓存失效全量重算",
    summary: `共触发 ${hitCount} 次缓存失效重算（单轮最高 ${fmtTokens(maxSingleInput)} 未缓存输入${gapPart}），合计多付 ${fmtTokens(wastedBurn)} 未缓存消耗。`,
    wastedBurnTokens: wastedBurn,
    amplifiedCacheTokens: 0,
    evidenceTurnSeqs: seqs,
    actionKind: "habit_tip",
    habitTip:
      "阶段任务完成后及时执行 /compact 或开启新会话，避免在 100K+ 长会话里隔段时间续聊触发 0% 缓存全量重算。",
  };
}

function compactTimeline(entries: readonly TimelineEntry[], limit: number): TaskTurnPoint[] {
  if (entries.length <= limit) {
    return entries.map((e) => e.point);
  }

  const flaggedIndices: number[] = [];
  const unflaggedIndices: number[] = [];
  for (let i = 0; i < entries.length; i++) {
    if (entries[i]!.point.flags.length > 0) {
      flaggedIndices.push(i);
    } else {
      unflaggedIndices.push(i);
    }
  }

  const selected = new Set<number>();
  if (flaggedIndices.length >= limit) {
    selected.add(flaggedIndices[0]!);
    selected.add(flaggedIndices[flaggedIndices.length - 1]!);
    const step = (flaggedIndices.length - 1) / (limit - 1);
    for (let k = 0; k < limit && selected.size < limit; k++) {
      const idx = flaggedIndices[Math.round(k * step)]!;
      selected.add(idx);
    }
  } else {
    for (const idx of flaggedIndices) {
      selected.add(idx);
    }
    const remaining = limit - selected.size;
    if (remaining > 0 && unflaggedIndices.length > 0) {
      if (unflaggedIndices.length <= remaining) {
        for (const idx of unflaggedIndices) selected.add(idx);
      } else {
        selected.add(unflaggedIndices[0]!);
        if (remaining > 1) {
          selected.add(unflaggedIndices[unflaggedIndices.length - 1]!);
        }
        const need = limit - selected.size;
        if (need > 0) {
          const step = (unflaggedIndices.length - 1) / (need + 1);
          for (let k = 1; k <= need; k++) {
            const idx = unflaggedIndices[Math.round(k * step)]!;
            selected.add(idx);
          }
        }
      }
    }
  }

  return [...selected]
    .sort((a, b) => a - b)
    .map((idx) => entries[idx]!.point);
}

function buildTopTools(
  epTurns: readonly TraceTurn[],
  epInvs: readonly ToolInvocation[],
): TaskCostUnit["topTools"] {
  const burnByTurnId = new Map<string, number>();
  for (const t of epTurns) {
    if (t.role === "assistant") {
      burnByTurnId.set(t.turnId, burnOf(t.tokens));
    }
  }

  const map = new Map<string, { calls: number; burnSum: number; totalResultBytes: number }>();
  for (const inv of epInvs) {
    const entry = map.get(inv.toolName) ?? { calls: 0, burnSum: 0, totalResultBytes: 0 };
    entry.calls += 1;
    entry.burnSum += burnByTurnId.get(inv.turnId) ?? 0;
    entry.totalResultBytes += inv.resultBytes ?? 0;
    map.set(inv.toolName, entry);
  }

  return [...map.entries()]
    .map(([tool, e]) => ({
      tool,
      calls: e.calls,
      avgBurnPerCall: Math.round(e.burnSum / e.calls),
      totalResultBytes: e.totalResultBytes,
    }))
    .sort(
      (a, b) =>
        b.avgBurnPerCall * b.calls - a.avgBurnPerCall * a.calls ||
        b.totalResultBytes - a.totalResultBytes ||
        b.calls - a.calls,
    )
    .slice(0, 8);
}

interface EpisodeWorkItem {
  taskId: string;
  session: TraceSession;
  intentTitle: string;
  startedAt: number;
  endedAt: number;
  verifiedPass: boolean;
  hasUserCorrection: boolean;
  userTurn?: TraceTurn;
  turns: readonly TraceTurn[];
  invocations: readonly ToolInvocation[];
  sessionAssistantCtx: ReadonlyMap<string, SessionAssistantContext>;
  mainMutatedFiles: Set<string>;
  subagents: AttachedSubagent[];
  allocatedCostUsd?: number;
}

function buildTaskCostUnit(item: EpisodeWorkItem): TaskCostUnit {
  const {
    taskId,
    session,
    intentTitle,
    startedAt,
    endedAt,
    verifiedPass,
    hasUserCorrection,
    userTurn,
    turns,
    invocations,
    sessionAssistantCtx,
    mainMutatedFiles,
    subagents,
    allocatedCostUsd,
  } = item;

  const mainTokens = sumTurnTokens(turns);
  const mainBurn = mainTokens.burnInput + mainTokens.burnOutput;

  let subBurnInput = 0;
  let subBurnOutput = 0;
  let subCacheRead = 0;
  let subCacheWrite = 0;
  let failedSubagentCount = 0;
  let subCostSum: number | undefined;
  let maxSubEnd = endedAt;

  const unionMutatedFiles = new Set<string>(mainMutatedFiles);
  for (const sub of subagents) {
    subBurnInput += sub.node.burnInput;
    subBurnOutput += sub.node.burnOutput;
    subCacheRead += sub.node.cacheRead;
    subCacheWrite += sub.node.cacheWrite;
    if (sub.node.failed) failedSubagentCount += 1;
    if (sub.node.costUsd != null) {
      subCostSum = (subCostSum ?? 0) + sub.node.costUsd;
    }
    for (const f of sub.mutatedFiles) unionMutatedFiles.add(f);
    if (sub.node.durationMs > 0) {
      maxSubEnd = Math.max(maxSubEnd, sub.node.startedAt + sub.node.durationMs);
    }
  }

  const totalBurnInput = mainTokens.burnInput + subBurnInput;
  const totalBurnOutput = mainTokens.burnOutput + subBurnOutput;
  const totalCacheRead = mainTokens.cacheRead + subCacheRead;
  const totalCacheWrite = mainTokens.cacheWrite + subCacheWrite;
  const subagentBurnTokens = subBurnInput + subBurnOutput;
  const totalBurn = totalBurnInput + totalBurnOutput;

  const mutatedFiles = unionMutatedFiles.size;
  const scale = classifyTaskScale(mutatedFiles);
  const turnCount = mainTokens.assistantTurns;

  const costUsd =
    allocatedCostUsd != null || subCostSum != null
      ? (allocatedCostUsd ?? 0) + (subCostSum ?? 0)
      : undefined;

  const { entries } = buildTimeline(turns, invocations);
  const { duplicateFiles } = computeDuplicateReads(invocations, subagents);

  const findings: CostWasteFinding[] = [];

  const fRework = diagnoseReworkTrapTax(
    session,
    turns,
    invocations,
    entries,
    hasUserCorrection,
    userTurn,
    mainBurn,
    totalBurn,
  );
  if (fRework) findings.push(fRework);

  const fSubagent = diagnoseSubagentRedundancy(
    subagents,
    duplicateFiles,
    subagentBurnTokens,
  );
  if (fSubagent) findings.push(fSubagent);

  const fSmall = diagnoseSmallTaskOverkill(
    scale,
    subagents,
    mutatedFiles,
    subagentBurnTokens,
  );
  if (fSmall) findings.push(fSmall);

  const fCacheCliff = diagnoseCacheCliff(turns, entries, sessionAssistantCtx);
  if (fCacheCliff) findings.push(fCacheCliff);

  // 多病灶可能覆盖同一批高耗轮次：以主病灶为基线 + 其余病灶按 35% 边际叠加，并封顶至 85% 避免失真的“100% 浪费”
  const sortedWastes = findings.map((f) => f.wastedBurnTokens).sort((a, b) => b - a);
  const deduplicatedWaste =
    sortedWastes.length === 0
      ? 0
      : sortedWastes[0]! + Math.round(sortedWastes.slice(1).reduce((s, v) => s + v, 0) * 0.35);
  const estimatedWastedBurnTokens = Math.min(Math.round(totalBurn * 0.85), deduplicatedWaste);
  const wasteRatio =
    totalBurn > 0 ? Math.min(0.85, Number((estimatedWastedBurnTokens / totalBurn).toFixed(4))) : 0;

  const finalEndedAt = Math.max(startedAt, maxSubEnd);

  return {
    taskId,
    sessionId: session.sessionId,
    agent: session.agent,
    ...(session.projectKey ? { projectKey: session.projectKey } : {}),
    intentTitle,
    startedAt,
    endedAt: finalEndedAt,
    durationMs: Math.max(0, finalEndedAt - startedAt),
    scale,
    mutatedFiles,
    verifiedPass,
    turnCount,
    mainBurnInput: mainTokens.burnInput,
    mainBurnOutput: mainTokens.burnOutput,
    mainCacheRead: mainTokens.cacheRead,
    mainCacheWrite: mainTokens.cacheWrite,
    totalBurnInput,
    totalBurnOutput,
    totalCacheRead,
    totalCacheWrite,
    ...(costUsd !== undefined ? { costUsd } : {}),
    subagents: subagents.map((s) => s.node),
    subagentBurnTokens,
    failedSubagentCount,
    duplicateReadCount: duplicateFiles.length,
    estimatedWastedBurnTokens,
    wasteRatio,
    findings,
    topTools: buildTopTools(turns, invocations),
    turnTimeline: compactTimeline(entries, MAX_TIMELINE_POINTS),
  };
}

function buildBehaviorInsights(tasks: readonly TaskCostUnit[]): BehaviorInsightCard[] {
  const byKind = new Map<
    CostWasteKind,
    {
      findings: Array<{ taskId: string; finding: CostWasteFinding }>;
      taskIds: Set<string>;
      saveableBurn: number;
      amplifiedCache: number;
      hasHigh: boolean;
    }
  >();

  for (const task of tasks) {
    for (const f of task.findings) {
      const bucket = byKind.get(f.kind) ?? {
        findings: [],
        taskIds: new Set<string>(),
        saveableBurn: 0,
        amplifiedCache: 0,
        hasHigh: false,
      };
      bucket.findings.push({ taskId: task.taskId, finding: f });
      bucket.taskIds.add(task.taskId);
      bucket.saveableBurn += Math.min(task.estimatedWastedBurnTokens, f.wastedBurnTokens);
      bucket.amplifiedCache += f.amplifiedCacheTokens;
      if (f.severity === "high") bucket.hasHigh = true;
      byKind.set(f.kind, bucket);
    }
  }

  const cards: BehaviorInsightCard[] = [];
  for (const [kind, bucket] of byKind.entries()) {
    const affectedTaskCount = bucket.taskIds.size;
    const sortedEntries = [...bucket.findings].sort(
      (a, b) =>
        b.finding.wastedBurnTokens - a.finding.wastedBurnTokens ||
        b.finding.amplifiedCacheTokens - a.finding.amplifiedCacheTokens,
    );
    const rep = sortedEntries[0]!.finding;
    const sampleTaskIds = [...new Set(sortedEntries.map((e) => e.taskId))].slice(0, 3);

    const evidenceParts = [`共命中 ${affectedTaskCount} 个任务`];
    if (bucket.saveableBurn > 0) {
      evidenceParts.push(`预计可节省 ${fmtTokens(bucket.saveableBurn)} 未缓存消耗`);
    }
    if (bucket.amplifiedCache > 0) {
      evidenceParts.push(`涉及缓存重建 ${fmtTokens(bucket.amplifiedCache)} tokens`);
    }
    if (rep.highlightTarget) {
      evidenceParts.push(`典型目标如 ${rep.highlightTarget}`);
    } else if (rep.highlightTool) {
      evidenceParts.push(`典型工具如 ${rep.highlightTool}`);
    }

    const suggestion =
      rep.habitTip ??
      (rep.recommendedPlaybookId === "disjoint-parallel-subagents"
        ? "为并发子代理分配互不重叠的文件清单，并在派发前先由主控给出关键上下文摘要，减少重复读取与失败重跑。"
        : rep.recommendedPlaybookId === "small-task-fast-path"
          ? "1-2 个文件的小改或纯只读查询直接单轮完成，避免启动子代理或冗余计划步骤。"
          : "将高频报错试错流程沉淀为项目规则或校验脚本，避免每次重复踩坑。");

    cards.push({
      id: `insight:${kind}`,
      kind,
      severity: bucket.hasHigh || affectedTaskCount >= 3 ? "high" : "medium",
      title: rep.title,
      evidence: `${evidenceParts.join("，")}。`,
      suggestion,
      affectedTaskCount,
      estimatedSaveableBurnTokens: bucket.saveableBurn,
      actionKind: rep.actionKind,
      ...(rep.recommendedPlaybookId ? { recommendedPlaybookId: rep.recommendedPlaybookId } : {}),
      sampleTaskIds,
    });
  }

  return cards
    .sort(
      (a, b) =>
        b.estimatedSaveableBurnTokens - a.estimatedSaveableBurnTokens ||
        b.affectedTaskCount - a.affectedTaskCount,
    )
    .slice(0, 4);
}

/**
 * 任务级 & 子代理树 0-Token 耗能归因与病灶诊断（纯函数）。
 */
export function analyzeTaskCosts(input: AnalyzeTaskCostsInput): TaskCostAuditReport {
  const generatedAt = input.nowMs ?? Date.now();
  const maxTopTasks = Math.max(1, input.maxTopTasks ?? 30);
  const { sessionById, resolveParentId } = buildSessionResolutionIndex(input.sessions);

  const topLevelSessions: SessionFullInput[] = [];
  const subagentsByRootSession = new Map<string, AttachedSubagent[]>();

  for (const entry of input.sessions) {
    const rootId = resolveRootAncestorId(
      entry.session.sessionId,
      sessionById,
      resolveParentId,
    );
    if (rootId !== entry.session.sessionId) {
      const arr = subagentsByRootSession.get(rootId) ?? [];
      arr.push(buildChildSubagent(entry));
      subagentsByRootSession.set(rootId, arr);
    } else {
      topLevelSessions.push(entry);
    }
  }

  // Merge Pi SubagentRuns onto their root parent sessions without double-counting
  for (const run of input.subagentRuns ?? []) {
    const directParentId = resolveParentId(run.parentSessionId);
    if (!directParentId) continue;
    const rootId = resolveRootAncestorId(directParentId, sessionById, resolveParentId);
    const existing = subagentsByRootSession.get(rootId) ?? [];
    const matchedChild = findMatchingChildForRun(existing, run);
    if (matchedChild) {
      if (matchedChild.node.exitCode == null) {
        matchedChild.node.exitCode = run.exitCode;
        if (run.exitCode !== 0) matchedChild.node.failed = true;
      }
      if (matchedChild.node.costUsd == null && run.cost != null) {
        matchedChild.node.costUsd = run.cost;
      }
      if (!matchedChild.node.model && run.model) {
        matchedChild.node.model = run.model;
      }
      continue;
    }
    existing.push(buildMetaRunSubagent(run));
    subagentsByRootSession.set(rootId, existing);
  }

  const allTasks: TaskCostUnit[] = [];

  for (const { session, turns, invocations } of topLevelSessions) {
    const sessionAssistantCtx = buildSessionAssistantContextMap(turns);
    const details: SessionEpisodeDetail[] = extractSessionEpisodeDetails(
      session,
      turns,
      invocations,
    );
    const attachedForSession = subagentsByRootSession.get(session.sessionId) ?? [];

    const workItems: EpisodeWorkItem[] = [];

    if (details.length > 0) {
      const epMains = details.map((d) => {
        const s = sumTurnTokens(d.turns);
        return s.burnInput + s.burnOutput + s.cacheRead + s.cacheWrite;
      });
      const sessionMainTotal = epMains.reduce((a, b) => a + b, 0);

      for (let i = 0; i < details.length; i++) {
        const d = details[i]!;
        const allocatedCostUsd =
          session.costUsd != null
            ? sessionMainTotal > 0
              ? session.costUsd * (epMains[i]! / sessionMainTotal)
              : i === 0
                ? session.costUsd
                : 0
            : undefined;
        workItems.push({
          taskId: d.episode.episodeId,
          session,
          intentTitle: buildIntentTitle(d.userTurn, session, false),
          startedAt: d.episode.startedAt,
          endedAt: d.episode.endedAt,
          verifiedPass: d.episode.verifiedPass,
          hasUserCorrection: d.episode.hasUserCorrection,
          userTurn: d.userTurn,
          turns: d.turns,
          invocations: d.invocations,
          sessionAssistantCtx,
          mainMutatedFiles: new Set(d.episode.dag.uniqueMutatedFiles),
          subagents: [],
          ...(allocatedCostUsd !== undefined ? { allocatedCostUsd } : {}),
        });
      }
    } else {
      const turnTotals = sumTurnTokens(turns);
      const hasAssistantTokenSum =
        turnTotals.assistantTurns > 0 &&
        turnTotals.burnInput +
          turnTotals.burnOutput +
          turnTotals.cacheRead +
          turnTotals.cacheWrite >
          0;
      const hasSessionTokens =
        turnTotals.assistantTurns > 0 && totalTokens(session.tokens) > 0;
      if (hasAssistantTokenSum || hasSessionTokens || attachedForSession.length > 0) {
        const sortedTurns = [...turns].sort(
          (a, b) => a.seq - b.seq || a.timestamp - b.timestamp,
        );
        const sortedInvs = [...invocations].sort(
          (a, b) => a.seq - b.seq || a.timestamp - b.timestamp,
        );
        const { mutatedFiles } = collectReadAndMutateSets(sortedInvs);
        const timestamps = [session.startedAt, session.lastActiveAt];
        for (const t of sortedTurns) timestamps.push(t.timestamp);
        for (const inv of sortedInvs) timestamps.push(inv.timestamp);
        const startedAt = session.startedAt || Math.min(...timestamps);
        const endedAt = Math.max(startedAt, session.lastActiveAt, ...timestamps);

        workItems.push({
          taskId: `task:${sha1Hex(`${session.sessionId}|fallback`).slice(0, 12)}`,
          session,
          intentTitle: buildIntentTitle(undefined, session, true),
          startedAt,
          endedAt,
          verifiedPass: false,
          hasUserCorrection: false,
          turns: sortedTurns,
          invocations: sortedInvs,
          sessionAssistantCtx,
          mainMutatedFiles: mutatedFiles,
          subagents: [],
          ...(session.costUsd !== undefined ? { allocatedCostUsd: session.costUsd } : {}),
        });
      }
    }

    if (workItems.length === 0) continue;

    for (const sub of attachedForSession) {
      const idx = pickEpisodeIndexForSubagent(workItems, sub.node.startedAt);
      workItems[idx]!.subagents.push(sub);
    }

    for (const item of workItems) {
      allTasks.push(buildTaskCostUnit(item));
    }
  }

  // Aggregate report totals & per-agent breakdown (strictly over top-level TaskCostUnits)
  const sessionIds = new Set<string>();
  let subagentCallCount = 0;
  let burnInput = 0;
  let burnOutput = 0;
  let cacheRead = 0;
  let cacheWrite = 0;
  let subagentBurnTokens = 0;
  let estimatedWastedBurnTokens = 0;
  let totalCostUsd: number | undefined;

  const byAgentMap = new Map<
    AgentKind,
    {
      agent: AgentKind;
      taskCount: number;
      subagentCallCount: number;
      burnInput: number;
      burnOutput: number;
      cacheRead: number;
      cacheWrite: number;
      estimatedWastedBurnTokens: number;
    }
  >();

  for (const t of allTasks) {
    sessionIds.add(t.sessionId);
    subagentCallCount += t.subagents.length;
    burnInput += t.totalBurnInput;
    burnOutput += t.totalBurnOutput;
    cacheRead += t.totalCacheRead;
    cacheWrite += t.totalCacheWrite;
    subagentBurnTokens += t.subagentBurnTokens;
    estimatedWastedBurnTokens += t.estimatedWastedBurnTokens;
    if (t.costUsd != null) {
      totalCostUsd = (totalCostUsd ?? 0) + t.costUsd;
    }

    const row = byAgentMap.get(t.agent) ?? {
      agent: t.agent,
      taskCount: 0,
      subagentCallCount: 0,
      burnInput: 0,
      burnOutput: 0,
      cacheRead: 0,
      cacheWrite: 0,
      estimatedWastedBurnTokens: 0,
    };
    row.taskCount += 1;
    row.subagentCallCount += t.subagents.length;
    row.burnInput += t.totalBurnInput;
    row.burnOutput += t.totalBurnOutput;
    row.cacheRead += t.totalCacheRead;
    row.cacheWrite += t.totalCacheWrite;
    row.estimatedWastedBurnTokens += t.estimatedWastedBurnTokens;
    byAgentMap.set(t.agent, row);
  }

  const totalBurn = burnInput + burnOutput;
  const wasteRatio =
    totalBurn > 0
      ? Math.min(1, Number((estimatedWastedBurnTokens / totalBurn).toFixed(4)))
      : 0;

  const byAgent = [...byAgentMap.values()].sort(
    (a, b) => b.burnInput + b.burnOutput - (a.burnInput + a.burnOutput),
  );

  const behaviorInsights = buildBehaviorInsights(allTasks);
  const topTasks = [...allTasks]
    .sort((a, b) => {
      const scoreB = b.estimatedWastedBurnTokens * 2 + (b.totalBurnInput + b.totalBurnOutput);
      const scoreA = a.estimatedWastedBurnTokens * 2 + (a.totalBurnInput + a.totalBurnOutput);
      return scoreB - scoreA || b.startedAt - a.startedAt;
    })
    .slice(0, maxTopTasks);

  return {
    generatedAt,
    days: input.days,
    sinceMs: input.sinceMs,
    totals: {
      taskCount: allTasks.length,
      sessionCount: sessionIds.size,
      subagentCallCount,
      burnInput,
      burnOutput,
      cacheRead,
      cacheWrite,
      subagentBurnTokens,
      estimatedWastedBurnTokens,
      wasteRatio,
      ...(totalCostUsd !== undefined ? { costUsd: totalCostUsd } : {}),
    },
    byAgent,
    behaviorInsights,
    topTasks,
  };
}
