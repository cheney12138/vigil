/**
 * 领域模型 · 回溯式文件依赖 DAG 与 Episode 切分（Phase 1）
 *
 * 100% 纯 TypeScript，零 IO import。
 */
import { sha1Hex } from "./hash.js";
import { mineSessionTraps } from "./miner.js";
import type { AgentKind, ToolInvocation, TraceSession, TraceTurn } from "./trace.js";

const PLAN_TOOL_NAMES = new Set([
  "update_steps",
  "todowrite",
  "todo_write",
  "update_plan",
  "taskcreate",
  "taskupdate",
]);

const SUBAGENT_TOOL_NAMES = new Set([
  "subagent",
  "invoke_subagent",
  "agent",
  "task",
  "spawn_agent",
  "run_workflow",
]);

const BARRIER_COMMAND_RE =
  /\b(?:npm\s+(?:run\s+)?(?:test|t|build|typecheck|check|lint|verify)|pnpm\s+(?:run\s+)?(?:test|build|typecheck|check|lint|verify)|yarn\s+(?:test|build|typecheck|check|lint|verify)|bun\s+(?:test|build|run\s+(?:test|build|typecheck))|(?:npx|tsx|node)\s+.*?(?:vitest|jest|mocha|ava|--test)|vitest|jest|mocha|ava|pytest|unittest|cargo\s+(?:test|build|check|clippy)|go\s+(?:test|build|vet)|tsc|eslint|biome|ruff|mypy|pyright|flake8|swift\s+(?:test|build)|xcodebuild|mvn|gradle|gradlew|make\s+(?:test|build|check|all)|cmake|ninja|bazel\s+(?:test|build)|ctest|rspec|phpunit|dotnet\s+(?:test|build)|git\s+(?:commit|push|merge|rebase|cherry-pick)|build-app\.sh|mcak\s+(?:dev|release|doctor))\b/i;

const APPLY_PATCH_FILE_RE = /\*\*\*\s+(?:Update|Add|Delete)\s+File:\s*([^\r\n]+)/g;
const LINE_RANGE_SUFFIX_RE = /:\d+(?:-\d+)?(?:,\d+(?:-\d+)?)*$/;
const HASH_ANCHOR_SUFFIX_RE = /#L\d+(?:-L?\d+)?$/i;
const FILE_EXT_RE = /\.[A-Za-z0-9]{1,12}$/;
const FALLBACK_JSON_PATH_RE =
  /"(?:path|Path|file_path|filePath|TargetFile|AbsolutePath|target|file|notebook_path)"\s*:\s*"([^"]+)"/g;

export const DEFAULT_LLM_TURN_GAP_CAP_MS = 45_000;
export const DEFAULT_PARALLEL_OVERHEAD_PER_BRANCH_MS = 5_000;

export interface DagComponentSummary {
  componentId: string;
  touchedFiles: readonly string[];
  nodeCount: number;
  mutationCount: number;
  toolDurationMs: number;
  llmDurationMs: number;
  durationMs: number;
}

export interface EpisodeDagAnalysis {
  uniqueMutatedFiles: readonly string[];
  parallelComponentCount: number;
  components: readonly DagComponentSummary[];
  verifyDurationMs: number;
  serialDurationMs: number;
  criticalPathDurationMs: number;
  parallelOverheadMs: number;
  estimatedSavedMs: number;
  theoreticalSpeedup: number;
  isParallelizable: boolean;
}

export interface HarnessEpisode {
  episodeId: string;
  sessionId: string;
  agent: AgentKind;
  projectKey: string | null;
  startedAt: number;
  endedAt: number;
  durationMs: number;
  usedPlanTool: boolean;
  usedSubagent: boolean;
  compactionCount: number;
  /** 历史兼容口径：input + cache.read + cache.write（含上下文缓存复读） */
  totalInputTokens: number;
  /**
   * 真实净消耗口径：burn.input + burn.output + cache.write（不含 cache.read 复读）。
   * 对齐 usage.ts 双口径约束，避免长会话 KV 缓存复读放大 Token 变化。
   */
  netBurnTokens?: number;
  reworkCount: number;
  hasUserCorrection: boolean;
  verifiedPass: boolean;
  dag: EpisodeDagAnalysis;
}

export interface AnalyzeEpisodeDagOptions {
  usedSubagent?: boolean;
  turns?: readonly TraceTurn[];
  llmTurnGapCapMs?: number;
  parallelOverheadPerBranchMs?: number;
  /** Optional anchor timestamp (e.g. episode userTurn.timestamp) for the first assistant turn gap */
  episodeStartedAt?: number;
}

/** 归一化路径（纯字符串实现，零 node:path 依赖） */
export function normalizeDagPath(raw: string): string | null {
  let p = raw.trim();
  if (!p) return null;
  if (/^https?:\/\//i.test(p)) return null;

  p = p.replace(/\\/g, "/");
  p = p.replace(HASH_ANCHOR_SUFFIX_RE, "");
  p = p.replace(LINE_RANGE_SUFFIX_RE, "");
  p = p.replace(/\/+/g, "/");

  if (p.length > 1 && p.endsWith("/")) {
    p = p.slice(0, -1);
  }
  if (!p || p === ".") return null;

  const isAbsolute = p.startsWith("/");
  const isTilde = p.startsWith("~/");
  const rawParts = isTilde ? p.slice(2).split("/") : p.split("/");
  const stack: string[] = [];
  for (const part of rawParts) {
    if (!part || part === ".") continue;
    if (part === "..") {
      if (stack.length > 0 && stack[stack.length - 1] !== "..") {
        stack.pop();
      } else if (!isAbsolute && !isTilde) {
        stack.push("..");
      }
      continue;
    }
    stack.push(part);
  }

  if (isAbsolute) {
    return `/${stack.join("/")}`;
  }
  if (isTilde) {
    return stack.length > 0 ? `~/${stack.join("/")}` : "~";
  }
  return stack.length > 0 ? stack.join("/") : null;
}

function isConcreteFilePath(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed || trimmed === "." || trimmed === "..") return false;
  if (/[*?{}|\s]/.test(trimmed)) return false;
  if (trimmed.endsWith("/")) return false;
  if (/^https?:\/\//i.test(trimmed)) return false;
  return FILE_EXT_RE.test(trimmed);
}

function addNormalizedPath(set: Set<string>, raw: unknown, requireConcreteFile = false): void {
  if (typeof raw !== "string") return;
  if (requireConcreteFile && !isConcreteFilePath(raw)) return;
  const norm = normalizeDagPath(raw);
  if (norm) set.add(norm);
}

function extractPathsFromRecord(
  rec: Record<string, unknown>,
  mode: "read" | "write" | "search",
  out: Set<string>,
): void {
  const requireConcrete = mode === "search";
  const singleKeys =
    mode === "search"
      ? ["path", "Path", "file_path", "filePath", "SearchPath"]
      : [
          "Path",
          "path",
          "file_path",
          "filePath",
          "TargetFile",
          "AbsolutePath",
          "target",
          "file",
          "notebook_path",
        ];

  for (const k of singleKeys) {
    addNormalizedPath(out, rec[k], requireConcrete);
  }

  if (mode === "read") {
    for (const arrKey of ["paths", "outlines"]) {
      const arr = rec[arrKey];
      if (Array.isArray(arr)) {
        for (const item of arr) {
          addNormalizedPath(out, item, false);
        }
      }
    }
    if (Array.isArray(rec.slices)) {
      for (const slice of rec.slices) {
        if (slice && typeof slice === "object") {
          const s = slice as Record<string, unknown>;
          addNormalizedPath(out, s.path ?? s.Path ?? s.file_path ?? s.filePath, false);
        }
      }
    }
    if (Array.isArray(rec.lineRanges)) {
      for (const lr of rec.lineRanges) {
        if (typeof lr === "string") {
          addNormalizedPath(out, lr, false);
        }
      }
    }
  }

  if (mode === "write" && Array.isArray(rec.edits)) {
    for (const edit of rec.edits) {
      if (edit && typeof edit === "object") {
        const e = edit as Record<string, unknown>;
        addNormalizedPath(
          out,
          e.path ?? e.Path ?? e.file_path ?? e.filePath ?? e.target ?? e.TargetFile ?? e.AbsolutePath,
          false,
        );
      }
    }
  }

  if (mode === "search" && Array.isArray(rec.queries)) {
    for (const q of rec.queries) {
      if (q && typeof q === "object") {
        const qRec = q as Record<string, unknown>;
        addNormalizedPath(out, qRec.path ?? qRec.Path ?? qRec.file_path, true);
      }
    }
  }
}

export function extractInvocationPaths(inv: ToolInvocation): {
  readPaths: Set<string>;
  writePaths: Set<string>;
} {
  const readPaths = new Set<string>();
  const writePaths = new Set<string>();

  if (inv.actionKind !== "file_read" && inv.actionKind !== "file_mutate" && inv.actionKind !== "search") {
    return { readPaths, writePaths };
  }

  const mode =
    inv.actionKind === "file_mutate"
      ? "write"
      : inv.actionKind === "file_read"
        ? "read"
        : "search";
  const targetSet = mode === "write" ? writePaths : readPaths;

  if (inv.primaryTarget) {
    addNormalizedPath(targetSet, inv.primaryTarget, mode === "search");
  }

  if (inv.argsJson) {
    // Handle raw apply_patch payloads if present
    if (inv.rawToolName.toLowerCase() === "apply_patch") {
      APPLY_PATCH_FILE_RE.lastIndex = 0;
      let match: RegExpExecArray | null;
      while ((match = APPLY_PATCH_FILE_RE.exec(inv.argsJson)) !== null) {
        addNormalizedPath(targetSet, match[1], false);
      }
    }

    try {
      const parsed: unknown = JSON.parse(inv.argsJson);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        extractPathsFromRecord(parsed as Record<string, unknown>, mode, targetSet);
      } else if (typeof parsed === "string" && inv.rawToolName.toLowerCase() === "apply_patch") {
        APPLY_PATCH_FILE_RE.lastIndex = 0;
        let match: RegExpExecArray | null;
        while ((match = APPLY_PATCH_FILE_RE.exec(parsed)) !== null) {
          addNormalizedPath(targetSet, match[1], false);
        }
      }
    } catch {
      // Truncated argsJson fallback for multi-file edit/read payloads
      FALLBACK_JSON_PATH_RE.lastIndex = 0;
      let match: RegExpExecArray | null;
      while ((match = FALLBACK_JSON_PATH_RE.exec(inv.argsJson)) !== null) {
        addNormalizedPath(targetSet, match[1], mode === "search");
      }
    }
  }

  return { readPaths, writePaths };
}

export function isPlanToolInvocation(inv: ToolInvocation): boolean {
  const raw = inv.rawToolName.trim().toLowerCase();
  const norm = inv.toolName.trim().toLowerCase();
  return PLAN_TOOL_NAMES.has(raw) || PLAN_TOOL_NAMES.has(norm);
}

export function isSubagentInvocation(inv: ToolInvocation): boolean {
  const raw = inv.rawToolName.trim().toLowerCase();
  const norm = inv.toolName.trim().toLowerCase();
  return SUBAGENT_TOOL_NAMES.has(raw) || SUBAGENT_TOOL_NAMES.has(norm);
}

export function isBarrierInvocation(inv: ToolInvocation): boolean {
  const rawLower = inv.rawToolName.trim().toLowerCase();
  const normLower = inv.toolName.trim().toLowerCase();
  if (rawLower.includes("run_checks") || normLower.includes("run_checks")) {
    return true;
  }
  if (inv.actionKind !== "exec") return false;
  const cmd = inv.rawCommand ?? inv.cmdSkeleton ?? "";
  return BARRIER_COMMAND_RE.test(cmd);
}

function estimateDurationMs(sorted: readonly ToolInvocation[], idx: number): number {
  const inv = sorted[idx]!;
  if (inv.durationMs != null && Number.isFinite(inv.durationMs) && inv.durationMs > 0) {
    return inv.durationMs;
  }
  const next = sorted[idx + 1];
  if (next && Number.isFinite(next.timestamp) && next.timestamp > inv.timestamp) {
    const gap = next.timestamp - inv.timestamp;
    return Math.min(30_000, Math.max(50, gap));
  }
  return 500;
}

function attributeTurnLlmLatency(
  sortedInvocations: readonly ToolInvocation[],
  turns: readonly TraceTurn[] | undefined,
  llmTurnGapCapMs: number,
  episodeStartedAt?: number,
): Map<ToolInvocation, number> {
  const llmByInv = new Map<ToolInvocation, number>();
  if (!turns || turns.length === 0) {
    return llmByInv;
  }

  const sortedTurns = [...turns].sort(
    (a, b) => a.seq - b.seq || a.timestamp - b.timestamp,
  );
  const invsByTurn = new Map<string, ToolInvocation[]>();
  for (const inv of sortedInvocations) {
    const arr = invsByTurn.get(inv.turnId) ?? [];
    arr.push(inv);
    invsByTurn.set(inv.turnId, arr);
  }

  const cap = Math.max(
    0,
    Number.isFinite(llmTurnGapCapMs) ? llmTurnGapCapMs : DEFAULT_LLM_TURN_GAP_CAP_MS,
  );
  let prevAnchorTs =
    episodeStartedAt !== undefined && Number.isFinite(episodeStartedAt)
      ? episodeStartedAt
      : sortedTurns[0]!.timestamp;

  for (const turn of sortedTurns) {
    if (turn.role === "user") {
      if (Number.isFinite(turn.timestamp)) {
        prevAnchorTs = Math.max(prevAnchorTs, turn.timestamp);
      }
      continue;
    }

    if (turn.role === "assistant") {
      const turnTs = Number.isFinite(turn.timestamp) ? turn.timestamp : prevAnchorTs;
      const rawGap = Math.max(0, turnTs - prevAnchorTs);
      const cappedLlmMs = Math.min(rawGap, cap);
      const turnInvs = invsByTurn.get(turn.turnId) ?? [];
      if (turnInvs.length > 0) {
        const perInvLlmMs = cappedLlmMs / turnInvs.length;
        for (const inv of turnInvs) {
          llmByInv.set(inv, perInvLlmMs);
        }
      }
      let maxInvEndTs = turnTs;
      for (const inv of turnInvs) {
        const invEnd = inv.timestamp + Math.max(0, inv.durationMs ?? 0);
        if (Number.isFinite(invEnd) && invEnd > maxInvEndTs) {
          maxInvEndTs = invEnd;
        }
      }
      prevAnchorTs = Math.max(prevAnchorTs, turnTs, maxInvEndTs);
    }
  }

  return llmByInv;
}

interface DagNode {
  inv: ToolInvocation;
  seqIndex: number;
  readPaths: Set<string>;
  writePaths: Set<string>;
  isMutation: boolean;
  isBarrier: boolean;
  toolDurationMs: number;
  llmDurationMs: number;
  durationMs: number;
}

class UnionFind {
  private readonly parent: number[];

  constructor(size: number) {
    this.parent = Array.from({ length: size }, (_, i) => i);
  }

  find(x: number): number {
    let root = x;
    while (this.parent[root] !== root) {
      root = this.parent[root]!;
    }
    let cur = x;
    while (cur !== root) {
      const next = this.parent[cur]!;
      this.parent[cur] = root;
      cur = next;
    }
    return root;
  }

  union(a: number, b: number): void {
    const ra = this.find(a);
    const rb = this.find(b);
    if (ra !== rb) {
      this.parent[rb] = ra;
    }
  }
}

interface SegmentCandidate {
  parallelComponentCount: number;
  components: DagComponentSummary[];
  verifyDurationMs: number;
  serialDurationMs: number;
  criticalPathDurationMs: number;
  parallelOverheadMs: number;
  estimatedSavedMs: number;
  theoreticalSpeedup: number;
  componentDurationSum: number;
}

function analyzeMutationSegment(
  nonBarriers: readonly DagNode[],
  barriers: readonly DagNode[],
  overheadPerBranchMs: number,
): SegmentCandidate | null {
  const mutationNodes = nonBarriers.filter((n) => n.isMutation);
  if (mutationNodes.length === 0) return null;

  const segmentMutatedPaths = new Set<string>();
  for (const n of mutationNodes) {
    for (const p of n.writePaths) {
      segmentMutatedPaths.add(p);
    }
  }

  const subgraphNodes = nonBarriers.filter((n) => {
    if (n.isMutation) return true;
    if (n.inv.actionKind !== "file_read" && n.inv.actionKind !== "search") return false;
    for (const p of n.readPaths) {
      if (segmentMutatedPaths.has(p)) return true;
    }
    return false;
  });

  if (subgraphNodes.length === 0) return null;

  // Path-bipartite Union-Find is mathematically equivalent to pairwise RAW/WAR/WAW edges
  const uf = new UnionFind(subgraphNodes.length);
  const pathOwnerNode = new Map<string, number>();

  for (let idx = 0; idx < subgraphNodes.length; idx++) {
    const node = subgraphNodes[idx]!;
    for (const p of node.writePaths) {
      const owner = pathOwnerNode.get(p);
      if (owner === undefined) pathOwnerNode.set(p, idx);
      else uf.union(owner, idx);
    }
    for (const p of node.readPaths) {
      if (!segmentMutatedPaths.has(p)) continue;
      const owner = pathOwnerNode.get(p);
      if (owner === undefined) pathOwnerNode.set(p, idx);
      else uf.union(owner, idx);
    }
  }

  const groups = new Map<number, DagNode[]>();
  for (let idx = 0; idx < subgraphNodes.length; idx++) {
    const root = uf.find(idx);
    const list = groups.get(root) ?? [];
    list.push(subgraphNodes[idx]!);
    groups.set(root, list);
  }

  const rawComponents: Array<{
    firstSeqIndex: number;
    touchedFiles: string[];
    nodeCount: number;
    mutationCount: number;
    toolDurationMs: number;
    llmDurationMs: number;
    durationMs: number;
  }> = [];

  for (const groupNodes of groups.values()) {
    const mutCount = groupNodes.filter((n) => n.isMutation).length;
    if (mutCount === 0) continue;

    const files = new Set<string>();
    let toolDurationMs = 0;
    let llmDurationMs = 0;
    for (const n of groupNodes) {
      toolDurationMs += n.toolDurationMs;
      llmDurationMs += n.llmDurationMs;
      for (const p of n.writePaths) files.add(p);
      for (const p of n.readPaths) {
        if (segmentMutatedPaths.has(p)) files.add(p);
      }
    }

    rawComponents.push({
      firstSeqIndex: groupNodes[0]!.seqIndex,
      touchedFiles: [...files].sort(),
      nodeCount: groupNodes.length,
      mutationCount: mutCount,
      toolDurationMs,
      llmDurationMs,
      durationMs: toolDurationMs + llmDurationMs,
    });
  }

  if (rawComponents.length === 0) return null;

  rawComponents.sort((a, b) => a.firstSeqIndex - b.firstSeqIndex);
  const components: DagComponentSummary[] = rawComponents.map((c, idx) => ({
    componentId: `c${idx + 1}`,
    touchedFiles: c.touchedFiles,
    nodeCount: c.nodeCount,
    mutationCount: c.mutationCount,
    toolDurationMs: c.toolDurationMs,
    llmDurationMs: c.llmDurationMs,
    durationMs: c.durationMs,
  }));

  const verifyDurationMs = barriers.reduce((sum, b) => sum + b.durationMs, 0);
  const componentDurationSum = components.reduce((sum, c) => sum + c.durationMs, 0);
  const maxComponentDuration = components.reduce((m, c) => Math.max(m, c.durationMs), 0);

  const serialDurationMs = componentDurationSum + verifyDurationMs;
  const criticalPathDurationMs = maxComponentDuration + verifyDurationMs;
  const parallelComponentCount = components.length;
  const parallelOverheadMs =
    parallelComponentCount >= 2 ? (parallelComponentCount - 1) * overheadPerBranchMs : 0;
  const effectiveParallelDurationMs = criticalPathDurationMs + parallelOverheadMs;
  const estimatedSavedMs =
    parallelComponentCount <= 1
      ? 0
      : Math.max(0, serialDurationMs - effectiveParallelDurationMs);
  const theoreticalSpeedup =
    parallelComponentCount <= 1 || effectiveParallelDurationMs <= 0
      ? 1.0
      : Math.max(1.0, serialDurationMs / effectiveParallelDurationMs);

  return {
    parallelComponentCount,
    components,
    verifyDurationMs,
    serialDurationMs,
    criticalPathDurationMs,
    parallelOverheadMs,
    estimatedSavedMs,
    theoreticalSpeedup,
    componentDurationSum,
  };
}

/**
 * 基于 RAW / WAR / WAW 与全局 Barrier 约束构建 Episode 的文件级数据流依赖 DAG，
 * 计算独立变更连通分量数 k 与理论关键路径加速比。
 */
export function analyzeEpisodeDag(
  invocations: readonly ToolInvocation[],
  options: AnalyzeEpisodeDagOptions = {},
): EpisodeDagAnalysis {
  const sorted = [...invocations].sort((a, b) => a.seq - b.seq || a.timestamp - b.timestamp);
  const usedSubagent = options.usedSubagent ?? sorted.some(isSubagentInvocation);
  const hasTurnsOption = options.turns !== undefined;
  const overheadPerBranchMs =
    options.parallelOverheadPerBranchMs !== undefined
      ? Math.max(0, options.parallelOverheadPerBranchMs)
      : hasTurnsOption
        ? DEFAULT_PARALLEL_OVERHEAD_PER_BRANCH_MS
        : 0;
  const llmTurnGapCapMs = options.llmTurnGapCapMs ?? DEFAULT_LLM_TURN_GAP_CAP_MS;
  const llmByInv = attributeTurnLlmLatency(
    sorted,
    options.turns,
    llmTurnGapCapMs,
    options.episodeStartedAt,
  );

  const allMutatedFiles = new Set<string>();
  const nodes: DagNode[] = sorted.map((inv, idx) => {
    const { readPaths, writePaths } = extractInvocationPaths(inv);
    const isMutation = inv.actionKind === "file_mutate";
    if (isMutation) {
      for (const p of writePaths) {
        allMutatedFiles.add(p);
      }
    }
    const toolDurationMs = estimateDurationMs(sorted, idx);
    const llmDurationMs = llmByInv.get(inv) ?? 0;
    return {
      inv,
      seqIndex: idx,
      readPaths,
      writePaths,
      isMutation,
      isBarrier: isBarrierInvocation(inv),
      toolDurationMs,
      llmDurationMs,
      durationMs: toolDurationMs + llmDurationMs,
    };
  });

  const uniqueMutatedFiles = [...allMutatedFiles].sort();

  // Segment nodes by global verification/commit barriers
  const segments: Array<{ nonBarriers: DagNode[]; barriers: DagNode[] }> = [];
  let curNonBarriers: DagNode[] = [];
  let curBarriers: DagNode[] = [];

  for (const node of nodes) {
    if (node.isBarrier) {
      curBarriers.push(node);
      continue;
    }
    if (curBarriers.length > 0) {
      segments.push({ nonBarriers: curNonBarriers, barriers: curBarriers });
      curNonBarriers = [];
      curBarriers = [];
    }
    curNonBarriers.push(node);
  }
  if (curNonBarriers.length > 0 || curBarriers.length > 0) {
    segments.push({ nonBarriers: curNonBarriers, barriers: curBarriers });
  }

  const candidates: SegmentCandidate[] = [];
  for (const seg of segments) {
    const analyzed = analyzeMutationSegment(
      seg.nonBarriers,
      seg.barriers,
      overheadPerBranchMs,
    );
    if (analyzed) candidates.push(analyzed);
  }

  if (candidates.length === 0) {
    return {
      uniqueMutatedFiles,
      parallelComponentCount: 0,
      components: [],
      verifyDurationMs: 0,
      serialDurationMs: 0,
      criticalPathDurationMs: 0,
      parallelOverheadMs: 0,
      estimatedSavedMs: 0,
      theoreticalSpeedup: 1.0,
      isParallelizable: false,
    };
  }

  candidates.sort(
    (a, b) =>
      b.parallelComponentCount - a.parallelComponentCount ||
      b.theoreticalSpeedup - a.theoreticalSpeedup ||
      b.componentDurationSum - a.componentDurationSum,
  );
  const best = candidates[0]!;

  return {
    uniqueMutatedFiles,
    parallelComponentCount: best.parallelComponentCount,
    components: best.components,
    verifyDurationMs: best.verifyDurationMs,
    serialDurationMs: best.serialDurationMs,
    criticalPathDurationMs: best.criticalPathDurationMs,
    parallelOverheadMs: best.parallelOverheadMs,
    estimatedSavedMs: best.estimatedSavedMs,
    theoreticalSpeedup: best.theoreticalSpeedup,
    isParallelizable:
      best.parallelComponentCount >= 2 && best.theoreticalSpeedup >= 1.5 && !usedSubagent,
  };
}

export function countEpisodeRework(
  session: TraceSession,
  epInvocations: readonly ToolInvocation[],
): number {
  const traps = mineSessionTraps(session, epInvocations);
  const trapAct1Ids = new Set<string>();
  for (const trap of traps) {
    const act1Id = trap.evidenceIds[0];
    if (act1Id) trapAct1Ids.add(act1Id);
  }

  // Also capture same-file `file_mutate -> exec error -> file_mutate` cycles not closed by Act 3
  const sorted = [...epInvocations].sort((a, b) => a.seq - b.seq || a.timestamp - b.timestamp);
  const mutatedFiles = new Set<string>();
  const erroredAfterMutate = new Map<string, string>();
  const countedErrorIds = new Set<string>();
  let extraCycles = 0;

  for (const inv of sorted) {
    if (inv.actionKind === "file_mutate") {
      const { writePaths } = extractInvocationPaths(inv);
      const targets = writePaths.size > 0 ? [...writePaths] : ["__unknown__"];
      for (const p of targets) {
        const errId = erroredAfterMutate.get(p);
        if (errId) {
          if (!trapAct1Ids.has(errId) && !countedErrorIds.has(errId)) {
            countedErrorIds.add(errId);
            extraCycles++;
          }
          erroredAfterMutate.delete(p);
        }
        mutatedFiles.add(p);
      }
      continue;
    }

    if (inv.actionKind === "exec" && inv.isError === 1) {
      for (const p of mutatedFiles) {
        erroredAfterMutate.set(p, inv.invocationId);
      }
    }
  }

  return traps.length + extraCycles;
}

const CONTINUATION_ONLY_PROMPT_RE =
  /^(?:继续|继续吧|继续执行|好的|好|好呀|ok|okay|yes|y|go on|continue|proceed|下一步|继续做|收到|行|嗯|嗯嗯|done|next|go ahead|开始|开始吧)[.。!！?？,，、~～…\s]*$/iu;

const SYSTEM_USER_PREFIX_RE =
  /^(?:<|you (?:are|'re|\u2019re)\b|system:|\[(?:your previous response|system|assistant|tool|error|request interrupted)\b|\[@[^\]]+\]|base directory for this skill:|this session is being continued from a previous conversation\b|another claude session sent a message:|caveat:\s+the messages below were generated\b|task:\s)/i;

const EXPLICIT_CORRECTION_RE =
  /(?:不对|错了|搞错|弄错|理解错|误报|假阳性|别这样|不要这样|别这么|不要这么|别再|不是这个|不是这样|不是让你|没让你|没叫你|回退|撤销|退回|改回去|恢复刚才|没修好|没解决|没生效|没有生效|还是报错|还是失败|还是不行|还是有问题|还是错|依然报错|依然失败|仍然报错|仍然失败|仍有报错|仍有问题|怎么还是|怎么又|你还是没懂|我都服了|不是说了|\b(?:wrong|revert|undo|roll\s*back|not what i (?:asked|meant|wanted)|still failing|still broken|still not working|broken|doesn'?t work|didn'?t work|did not work|failed again)\b)/i;

/**
 * 识别纯“继续/确认”类短提示（<= 16 字符），避免将同一逻辑编码回合切碎为多段只读碎片。
 */
export function isContinuationOnlyUserPrompt(text: string | undefined): boolean {
  if (!text) return false;
  const trimmed = text.replace(/\s+/g, " ").trim();
  if (trimmed.length === 0 || trimmed.length > 16) return false;
  return CONTINUATION_ONLY_PROMPT_RE.test(trimmed);
}

/**
 * 识别显式纠偏/返工/否定摩擦提示（排除普通新需求中的“必须/以后/接口/修改”等中性词）。
 */
export function isExplicitCorrectionPrompt(text: string | undefined): boolean {
  if (!text) return false;
  const trimmed = text.replace(/\s+/g, " ").trim();
  if (trimmed.length === 0) return false;
  if (trimmed.startsWith("/") || SYSTEM_USER_PREFIX_RE.test(trimmed)) return false;
  if (isContinuationOnlyUserPrompt(trimmed)) return false;
  return EXPLICIT_CORRECTION_RE.test(trimmed);
}

function collectFlaggedCorrectionUserTurns(
  sortedTurns: readonly TraceTurn[],
): Set<string> {
  const flagged = new Set<string>();
  for (const turn of sortedTurns) {
    if (turn.role === "user" && isExplicitCorrectionPrompt(turn.textContent)) {
      flagged.add(turn.turnId);
    }
  }
  return flagged;
}

interface RawEpisodeBucket {
  userTurn?: TraceTurn;
  nextUserTurn?: TraceTurn;
  turns: TraceTurn[];
  invocations: ToolInvocation[];
}

function buildEpisodeFromBucket(
  session: TraceSession,
  bucket: RawEpisodeBucket,
  index: number,
  flaggedUserTurns: ReadonlySet<string>,
): HarnessEpisode {
  const epInvocations = [...bucket.invocations].sort(
    (a, b) => a.seq - b.seq || a.timestamp - b.timestamp,
  );
  const epTurns = [...bucket.turns].sort((a, b) => a.seq - b.seq || a.timestamp - b.timestamp);

  const timestamps: number[] = [];
  if (bucket.userTurn) timestamps.push(bucket.userTurn.timestamp);
  for (const t of epTurns) timestamps.push(t.timestamp);
  for (const inv of epInvocations) timestamps.push(inv.timestamp);

  const startedAt = bucket.userTurn?.timestamp ?? (timestamps.length > 0 ? Math.min(...timestamps) : session.startedAt);
  const endedAt = timestamps.length > 0 ? Math.max(...timestamps) : startedAt;
  const durationMs = Math.max(0, endedAt - startedAt);

  const usedPlanTool = epInvocations.some(isPlanToolInvocation);
  const usedSubagent = epInvocations.some(isSubagentInvocation);

  let compactionCount = 0;
  let totalInputTokens = 0;
  let netBurnTokens = 0;
  for (const t of epTurns) {
    if (t.role === "compaction") {
      compactionCount++;
    } else if (t.role === "assistant") {
      totalInputTokens +=
        t.tokens.burn.input + t.tokens.cache.read + t.tokens.cache.write;
      netBurnTokens +=
        t.tokens.burn.input + t.tokens.burn.output + t.tokens.cache.write;
    }
  }

  const reworkCount = countEpisodeRework(session, epInvocations);
  const hasUserCorrection =
    bucket.nextUserTurn != null && flaggedUserTurns.has(bucket.nextUserTurn.turnId);

  const dag = analyzeEpisodeDag(epInvocations, {
    usedSubagent,
    turns: epTurns,
    episodeStartedAt: startedAt,
  });

  let lastMutationIdx = -1;
  for (let i = 0; i < epInvocations.length; i++) {
    if (epInvocations[i]!.actionKind === "file_mutate") {
      lastMutationIdx = i;
    }
  }
  const verifiedPass =
    dag.uniqueMutatedFiles.length > 0 &&
    lastMutationIdx >= 0 &&
    epInvocations.some(
      (inv, idx) => idx > lastMutationIdx && isBarrierInvocation(inv) && inv.isError === 0,
    );

  const anchor = bucket.userTurn?.turnId ?? epInvocations[0]?.invocationId ?? `idx_${index}`;
  const episodeId = `dag:${sha1Hex(`${session.sessionId}|${anchor}|${index}`).slice(0, 12)}`;

  return {
    episodeId,
    sessionId: session.sessionId,
    agent: session.agent,
    projectKey: session.projectKey ?? null,
    startedAt,
    endedAt,
    durationMs,
    usedPlanTool,
    usedSubagent,
    compactionCount,
    totalInputTokens,
    netBurnTokens,
    reworkCount,
    hasUserCorrection,
    verifiedPass,
    dag,
  };
}

export interface SessionEpisodeDetail {
  episode: HarnessEpisode;
  userTurn?: TraceTurn;
  nextUserTurn?: TraceTurn;
  turns: TraceTurn[];
  invocations: ToolInvocation[];
}

/**
 * 将单次会话的 turns 与 tool_invocations 切分为带原始轮次与调用明细的任务回合。
 */
export function extractSessionEpisodeDetails(
  session: TraceSession,
  turns: readonly TraceTurn[],
  invocations: readonly ToolInvocation[],
): SessionEpisodeDetail[] {
  const sortedTurns = [...turns].sort((a, b) => a.seq - b.seq || a.timestamp - b.timestamp);
  const sortedInvs = [...invocations].sort((a, b) => a.seq - b.seq || a.timestamp - b.timestamp);

  if (sortedTurns.length === 0 && sortedInvs.length === 0) {
    return [];
  }

  const flaggedUserTurns = collectFlaggedCorrectionUserTurns(sortedTurns);
  const invByTurn = new Map<string, ToolInvocation[]>();
  const turnIds = new Set(sortedTurns.map((t) => t.turnId));
  const orphanInvs: ToolInvocation[] = [];

  for (const inv of sortedInvs) {
    if (turnIds.has(inv.turnId)) {
      const arr = invByTurn.get(inv.turnId) ?? [];
      arr.push(inv);
      invByTurn.set(inv.turnId, arr);
    } else {
      orphanInvs.push(inv);
    }
  }

  const hasUserTurn = sortedTurns.some((t) => t.role === "user");
  if (!hasUserTurn) {
    if (sortedInvs.length === 0) return [];
    const bucket: RawEpisodeBucket = {
      turns: sortedTurns,
      invocations: sortedInvs,
    };
    return [
      {
        episode: buildEpisodeFromBucket(session, bucket, 0, flaggedUserTurns),
        turns: sortedTurns,
        invocations: sortedInvs,
      },
    ];
  }

  const buckets: RawEpisodeBucket[] = [];
  let preUserTurns: TraceTurn[] = [];
  let preUserInvs: ToolInvocation[] = [];
  let current: RawEpisodeBucket | null = null;

  for (const turn of sortedTurns) {
    if (turn.role === "user") {
      if (current && isContinuationOnlyUserPrompt(turn.textContent)) {
        current.turns.push(turn);
        current.invocations.push(...(invByTurn.get(turn.turnId) ?? []));
        continue;
      }
      if (current) {
        current.nextUserTurn = turn;
        buckets.push(current);
      } else if (preUserInvs.length > 0) {
        buckets.push({
          nextUserTurn: turn,
          turns: preUserTurns,
          invocations: preUserInvs,
        });
      }
      current = {
        userTurn: turn,
        turns: [],
        invocations: [...(invByTurn.get(turn.turnId) ?? [])],
      };
      continue;
    }

    const turnInvs = invByTurn.get(turn.turnId) ?? [];
    if (current) {
      current.turns.push(turn);
      current.invocations.push(...turnInvs);
    } else {
      preUserTurns.push(turn);
      preUserInvs.push(...turnInvs);
    }
  }
  if (current) {
    buckets.push(current);
  }

  // Attach any orphan invocations (whose turnId wasn't in turns) by seq/timestamp
  if (orphanInvs.length > 0 && buckets.length > 0) {
    for (const inv of orphanInvs) {
      let target = buckets[buckets.length - 1]!;
      for (let i = 0; i < buckets.length; i++) {
        const nextAnchorTs = buckets[i + 1]?.userTurn?.timestamp ?? Infinity;
        if (inv.timestamp < nextAnchorTs) {
          target = buckets[i]!;
          break;
        }
      }
      target.invocations.push(inv);
    }
  }

  return buckets.map((b, idx) => ({
    episode: buildEpisodeFromBucket(session, b, idx, flaggedUserTurns),
    userTurn: b.userTurn,
    nextUserTurn: b.nextUserTurn,
    turns: [...b.turns].sort((a, b2) => a.seq - b2.seq || a.timestamp - b2.timestamp),
    invocations: [...b.invocations].sort((a, b2) => a.seq - b2.seq || a.timestamp - b2.timestamp),
  }));
}

/**
 * 将单次会话的 turns 与 tool_invocations 切分为用户驱动的任务回合（HarnessEpisode），
 * 并为每个回合附带文件依赖 DAG 与效率指标。
 */
export function extractSessionEpisodes(
  session: TraceSession,
  turns: readonly TraceTurn[],
  invocations: readonly ToolInvocation[],
): HarnessEpisode[] {
  return extractSessionEpisodeDetails(session, turns, invocations).map((d) => d.episode);
}

type SessionParentRef = Pick<TraceSession, "sessionId" | "agent" | "parentSessionId">;

function rawSessionIdOf(sessionId: string): string {
  const idx = sessionId.indexOf(":");
  return idx >= 0 ? sessionId.slice(idx + 1) : sessionId;
}

function pickPreferredParentCandidate(
  candidates: readonly string[],
  sessionById: ReadonlyMap<string, SessionParentRef>,
  preferredAgent?: AgentKind,
): string {
  if (preferredAgent) {
    const sameAgent = candidates.find((id) => sessionById.get(id)?.agent === preferredAgent);
    if (sameAgent) return sameAgent;
  }
  return candidates[0]!;
}

function buildParentSessionResolver(sessions: readonly SessionParentRef[]): {
  resolveRootAncestorId: (startSessionId: string) => string;
} {
  const sessionById = new Map<string, SessionParentRef>();
  const rawIdToSessionIds = new Map<string, string[]>();

  for (const s of sessions) {
    if (sessionById.has(s.sessionId)) continue;
    sessionById.set(s.sessionId, s);
    const rawId = rawSessionIdOf(s.sessionId);
    const list = rawIdToSessionIds.get(rawId) ?? [];
    list.push(s.sessionId);
    rawIdToSessionIds.set(rawId, list);
  }

  const resolveParentId = (
    rawParentId: string | undefined,
    preferredAgent?: AgentKind,
  ): string | undefined => {
    if (!rawParentId) return undefined;
    if (sessionById.has(rawParentId)) return rawParentId;

    const candidates = rawIdToSessionIds.get(rawParentId) ?? [];
    if (candidates.length > 0) {
      return pickPreferredParentCandidate(candidates, sessionById, preferredAgent);
    }
    if (rawParentId.includes(":")) {
      const stripped = rawSessionIdOf(rawParentId);
      const strippedCandidates = rawIdToSessionIds.get(stripped) ?? [];
      if (strippedCandidates.length > 0) {
        return pickPreferredParentCandidate(strippedCandidates, sessionById, preferredAgent);
      }
    }
    return undefined;
  };

  const resolveRootAncestorId = (startSessionId: string): string => {
    let curId = startSessionId;
    const visited = new Set<string>([curId]);

    while (true) {
      const cur = sessionById.get(curId);
      if (!cur?.parentSessionId) break;
      const parentId = resolveParentId(cur.parentSessionId, cur.agent);
      if (!parentId || visited.has(parentId)) break;
      visited.add(parentId);
      curId = parentId;
    }
    return curId;
  };

  return { resolveRootAncestorId };
}

interface IndexedEpisode {
  index: number;
  episode: HarnessEpisode;
}

function pickClosestStartEpisode(
  pool: readonly IndexedEpisode[],
  childEp: HarnessEpisode,
): IndexedEpisode {
  const notTooLate = pool.filter((c) => c.episode.startedAt <= childEp.startedAt + 10_000);
  const activePool = notTooLate.length > 0 ? notTooLate : pool;

  let best = activePool[0]!;
  for (let i = 1; i < activePool.length; i++) {
    const cur = activePool[i]!;
    const bestDist = Math.abs(best.episode.startedAt - childEp.startedAt);
    const curDist = Math.abs(cur.episode.startedAt - childEp.startedAt);
    if (curDist < bestDist) {
      best = cur;
      continue;
    }
    if (curDist === bestDist) {
      const bestBefore = best.episode.startedAt <= childEp.startedAt;
      const curBefore = cur.episode.startedAt <= childEp.startedAt;
      if (curBefore && !bestBefore) {
        best = cur;
      } else if (curBefore === bestBefore && cur.episode.startedAt > best.episode.startedAt) {
        best = cur;
      }
    }
  }
  return best;
}

function selectBestParentEpisode(
  candidates: readonly IndexedEpisode[],
  childEp: HarnessEpisode,
): IndexedEpisode {
  const childEnd = Math.max(childEp.startedAt, childEp.endedAt);
  const overlapping = candidates.filter(
    (c) =>
      childEp.startedAt <= c.episode.endedAt + 60_000 &&
      childEnd >= c.episode.startedAt - 10_000,
  );
  if (overlapping.length > 0) {
    return pickClosestStartEpisode(overlapping, childEp);
  }
  return pickClosestStartEpisode(candidates, childEp);
}

function mergeParentEpisodeWithChildren(
  parent: HarnessEpisode,
  children: readonly HarnessEpisode[],
): HarnessEpisode {
  const mergedFiles = new Set<string>(parent.dag.uniqueMutatedFiles);
  let endedAt = parent.endedAt;
  let usedPlanTool = parent.usedPlanTool;
  let compactionCount = parent.compactionCount;
  let totalInputTokens = parent.totalInputTokens;
  let netBurnTokens = parent.netBurnTokens ?? parent.totalInputTokens;
  let hasExplicitNetBurn = parent.netBurnTokens !== undefined;
  let reworkCount = parent.reworkCount;
  let hasUserCorrection = parent.hasUserCorrection;
  let verifiedPass = parent.verifiedPass;
  const mutatingChildren: HarnessEpisode[] = [];

  for (const child of children) {
    if (child.endedAt > endedAt) endedAt = child.endedAt;
    if (child.usedPlanTool) usedPlanTool = true;
    compactionCount += child.compactionCount;
    totalInputTokens += child.totalInputTokens;
    if (child.netBurnTokens !== undefined) hasExplicitNetBurn = true;
    netBurnTokens += child.netBurnTokens ?? child.totalInputTokens;
    reworkCount += child.reworkCount;
    if (child.hasUserCorrection) hasUserCorrection = true;
    if (child.verifiedPass) verifiedPass = true;
    for (const f of child.dag.uniqueMutatedFiles) {
      mergedFiles.add(f);
    }
    if (child.dag.uniqueMutatedFiles.length > 0) {
      mutatingChildren.push(child);
    }
  }

  const durationMs = Math.max(parent.durationMs, endedAt - parent.startedAt);
  const uniqueMutatedFiles = [...mergedFiles].sort();

  let parallelComponentCount = parent.dag.parallelComponentCount;
  let theoreticalSpeedup = parent.dag.theoreticalSpeedup;

  if (mutatingChildren.length >= 2) {
    const uf = new UnionFind(mutatingChildren.length);
    const pathOwner = new Map<string, number>();
    for (let i = 0; i < mutatingChildren.length; i++) {
      for (const f of mutatingChildren[i]!.dag.uniqueMutatedFiles) {
        const owner = pathOwner.get(f);
        if (owner === undefined) pathOwner.set(f, i);
        else uf.union(owner, i);
      }
    }

    const groups = new Map<number, HarnessEpisode[]>();
    for (let i = 0; i < mutatingChildren.length; i++) {
      const root = uf.find(i);
      const list = groups.get(root) ?? [];
      list.push(mutatingChildren[i]!);
      groups.set(root, list);
    }

    const disjointChildCount = groups.size;
    if (disjointChildCount >= 2) {
      parallelComponentCount = Math.max(parallelComponentCount, disjointChildCount);
      if (theoreticalSpeedup < 1.5) {
        let sumDurations = 0;
        let maxDuration = 0;
        for (const group of groups.values()) {
          let groupDuration = 0;
          for (const child of group) {
            const d = child.durationMs > 0 ? child.durationMs : child.dag.serialDurationMs;
            if (Number.isFinite(d) && d > 0) {
              groupDuration += d;
            }
          }
          sumDurations += groupDuration;
          if (groupDuration > maxDuration) maxDuration = groupDuration;
        }
        if (maxDuration > 0) {
          theoreticalSpeedup = Math.max(theoreticalSpeedup, sumDurations / maxDuration);
        }
      }
    }
  }

  return {
    ...parent,
    endedAt,
    durationMs,
    usedPlanTool,
    usedSubagent: true,
    compactionCount,
    totalInputTokens,
    ...(hasExplicitNetBurn ? { netBurnTokens } : {}),
    reworkCount,
    hasUserCorrection,
    verifiedPass,
    dag: {
      ...parent.dag,
      uniqueMutatedFiles,
      parallelComponentCount,
      theoreticalSpeedup,
      isParallelizable: false,
    },
  };
}

/**
 * 将带 parentSessionId 的子 Agent 会话 Episode 不可变并账回其最高层根祖先会话的对应 Episode。
 * 若父会话不在 sessions 中或无 Episode，则按孤儿降级原样保留。
 */
export function rollupChildSessionEpisodes(
  sessions: readonly SessionParentRef[],
  episodes: readonly HarnessEpisode[],
): HarnessEpisode[] {
  if (episodes.length === 0) return [];

  const { resolveRootAncestorId } = buildParentSessionResolver(sessions);
  const episodesBySession = new Map<string, IndexedEpisode[]>();
  for (let i = 0; i < episodes.length; i++) {
    const episode = episodes[i]!;
    const list = episodesBySession.get(episode.sessionId) ?? [];
    list.push({ index: i, episode });
    episodesBySession.set(episode.sessionId, list);
  }

  const rolledChildrenByParentIndex = new Map<number, HarnessEpisode[]>();
  const consumedChildIndices = new Set<number>();

  for (let i = 0; i < episodes.length; i++) {
    const ep = episodes[i]!;
    const rootSessionId = resolveRootAncestorId(ep.sessionId);
    if (rootSessionId === ep.sessionId) continue;

    const parentCandidates = episodesBySession.get(rootSessionId);
    if (!parentCandidates || parentCandidates.length === 0) continue;

    const targetParent = selectBestParentEpisode(parentCandidates, ep);
    const children = rolledChildrenByParentIndex.get(targetParent.index) ?? [];
    children.push(ep);
    rolledChildrenByParentIndex.set(targetParent.index, children);
    consumedChildIndices.add(i);
  }

  if (consumedChildIndices.size === 0) {
    return [...episodes];
  }

  const result: HarnessEpisode[] = [];
  for (let i = 0; i < episodes.length; i++) {
    if (consumedChildIndices.has(i)) continue;
    const ep = episodes[i]!;
    const children = rolledChildrenByParentIndex.get(i);
    result.push(children && children.length > 0 ? mergeParentEpisodeWithChildren(ep, children) : ep);
  }
  return result;
}
