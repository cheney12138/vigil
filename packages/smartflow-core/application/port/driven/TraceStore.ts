/**
 * Driven Port · Canonical Trace IR 存储接口
 */
import type {
  ActionKind,
  AgentKind,
  AssetRecord,
  EvidenceBundle,
  PolicyHitRecord,
  PolicyHitStatRow,
  Signal,
  SignalStatus,
  SignalType,
  ToolInvocation,
  TraceSession,
  TraceTurn,
} from "../../../domain/trace.js";
import type { InteractionVerdict } from "../../../domain/interaction.js";
import type { HarnessAdoptionEvent } from "../../../domain/adoption-tracker.js";
import type { SubagentRun } from "../../../domain/subagent.js";
import type { IngestCursor, ParsedTraceBatch, ResumeContext } from "./TraceSource.js";

export interface SearchQuery {
  query: string;
  status?: "ok" | "err" | "all";
  agent?: AgentKind;
  projectKey?: string;
  limit?: number;
}

export interface SearchHit {
  kind: "invocation" | "turn";
  id: string;
  sessionId: string;
  agent: AgentKind;
  projectKey?: string;
  timestamp: number;
  toolName?: string;
  actionKind?: ActionKind;
  rawCommand?: string;
  cmdSkeleton?: string;
  primaryTarget?: string;
  isError?: number;
  errorFingerprint?: string;
  errorSnippet?: string;
  role?: string;
  textContent?: string;
}

export interface AgentStatsRow {
  agent: AgentKind;
  sessions: number;
  turns: number;
  invocations: number;
  errors: number;
  burnInput: number;
  burnOutput: number;
  burnReasoning: number;
  cacheRead: number;
  cacheWrite: number;
  costUsd: number;
}

export interface TopErrorRow {
  errorFingerprint: string;
  toolName: string;
  actionKind: ActionKind;
  count: number;
  sampleSnippet?: string;
  sampleSkeleton?: string;
}

export interface StatsReport {
  days: number | null;
  sinceMs: number | null;
  agents: AgentStatsRow[];
  totals: Omit<AgentStatsRow, "agent">;
  topProjects: Array<{
    projectKey: string;
    sessions: number;
    invocations: number;
    burnTokens: number;
  }>;
  topTools: Array<{
    toolName: string;
    actionKind: ActionKind;
    calls: number;
    errors: number;
  }>;
  topErrors: TopErrorRow[];
  rawErrors: boolean;
  suppressedErrorGroups: number;
  suppressedErrorHits: number;
}

export interface TraceStore {
  resetTraceData(): void;
  getCursor(filePath: string): IngestCursor | null;
  getResumeContext(filePath: string): ResumeContext | null;
  commitFileBatch(cursor: IngestCursor, batch: ParsedTraceBatch): void;
  search(query: SearchQuery): SearchHit[];
  getStats(
    sinceMs?: number,
    days?: number | null,
    options?: { rawErrors?: boolean },
  ): StatsReport;
  listSessionsWithData(options?: {
    projectKey?: string;
    sinceMs?: number;
  }): Array<{
    session: TraceSession;
    turns: TraceTurn[];
    invocations: ToolInvocation[];
  }>;
  listSubagentRuns(options?: {
    sinceMs?: number;
    parentSessionId?: string;
  }): SubagentRun[];
  upsertSubagentRuns(runs: readonly SubagentRun[]): void;
  upsertSignals(signals: readonly Signal[]): void;
  replaceRawSignals(signals: readonly Signal[], projectKey?: string): void;
  listSignals(options?: {
    projectKey?: string;
    signalType?: SignalType;
    status?: SignalStatus;
  }): Signal[];
  getSignal(signalId: string): Signal | null;
  getSignalsByFingerprint(signalType: SignalType, fingerprint: string): Signal[];
  getActiveAssetByFingerprint(fingerprint: string): AssetRecord | null;
  markAssetViolated(assetId: string, violationCount: number, hitAt: number): void;
  getEvidenceBundle(signalId: string): EvidenceBundle | null;
  getInteractionVerdicts(
    episodeIds: readonly string[],
    promptVersion: string,
  ): Map<string, InteractionVerdict>;
  getInteractionVerdictByEpisodeId(episodeId: string): InteractionVerdict | null;
  listAllInteractionVerdicts(options?: {
    promptVersion?: string;
    projectKey?: string;
    sinceMs?: number;
  }): InteractionVerdict[];
  listProjectCwds(): Array<{ projectKey: string; cwd: string }>;
  listKnownInteractionTopics(projectKey?: string): string[];
  saveInteractionVerdicts(verdicts: readonly InteractionVerdict[]): void;
  recordHarnessAdoption(event: HarnessAdoptionEvent): void;
  listHarnessAdoptions(options?: { agent?: string }): HarnessAdoptionEvent[];
  recordPolicyHit(hit: PolicyHitRecord): void;
  listPolicyHitStats(options?: { sinceMs?: number }): PolicyHitStatRow[];
  listRecentPolicyHits?(options?: {
    sinceMs?: number;
    ruleKind?: string;
    limit?: number;
  }): PolicyHitRecord[];
  close(): void;
}
