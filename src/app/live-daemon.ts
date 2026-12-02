import type {
  AssetCandidate,
  AssetDecisionRequest,
  AssetDecisionResult,
  CommandBaselineStats,
  FactEvent,
  NotchPillState,
  ProcessProbeResult,
  SemanticAnnotation,
  SessionProjection,
  WorkspaceSummary,
} from '../domain/types.js';
import { buildStalledCommandDiagnosis, evaluateCommandSlo } from '../domain/command-slo.js';
import { buildNotchPillState, buildWorkspaceSummaries } from '../domain/work-wave.js';
import type { FsPolicyEvaluator } from '../adapters/policy/fs-policy-loader.js';
import type { TrapMemoryPort } from '../adapters/smartflow/trap-memory.js';
import type {
  AssetWorkbenchPort,
  BeaconEvent,
  GroundTruthPort,
  InteractionRequest,
  InteractionResponse,
  IpcServerPort,
  LiveFactsBatch,
  LiveIngestionPort,
  LiveSessionSnapshot,
  LlmUsageSummary,
  ProcessProbePort,
  SemanticDiagnoserPort,
  SessionEnginePort,
  TraceRecorderPort,
  UsageLedgerPort,
} from '../ports/index.js';
import { GitWorkspaceTracker } from './daemon/git-tracker.js';
import { InteractionBroker } from './daemon/interaction-broker.js';
import { L2Coordinator, type L2AutoMode } from './daemon/l2-coordinator.js';
import { PolicyWorkspaceTracker } from './daemon/policy-tracker.js';
import { TrapLookupTracker } from './daemon/trap-tracker.js';
import {
  activeToolCallKey,
  clearStaleProbeState,
  computeSessionHeadline,
  DEFAULT_MAX_L2_PER_SESSION,
  DEFAULT_MAX_TURNS_AUTO_DIAGNOSE,
  DEFAULT_STALL_TIMEOUT_MS,
  deriveActiveToolFromFacts,
  DETERMINISTIC_SETTLE_GRACE_MS,
  EMPTY_SHELL_PRUNE_AFTER_MS,
  errorMessage,
  hasBusySibling,
  IDLE_INACTIVE_AFTER_MS,
  isBusyState,
  isDeterministicallySettled,
  lastLifecycleFact,
  LIVE_STATE_LABELS,
  MAX_SNAPSHOT_SESSIONS,
  nonEmpty,
  normalizeCwdKey,
  PHASE_TITLES,
  projectNameOf,
  settledLifecycleState,
  STALL_CHECK_INTERVAL_MS,
  toolDetailOf,
  trackPendingToolCalls,
  type SessionRecord,
} from './daemon/session-helpers.js';

export { LIVE_STATE_LABELS, PHASE_TITLES };
export type { L2AutoMode };

const COMMAND_TOOL_NAMES: ReadonlySet<string> = new Set([
  'bash',
  'run_command',
  'run_shell_command',
  'shell',
  'mcp_agy-fast_fast_run_checks',
]);

const PROBE_RECHECK_INTERVAL_MS = 20_000;
const AGY_NATIVE_CONFIRM_HINT_MS = 20_000;

function isMcpToolCallName(toolName: string): boolean {
  const lower = toolName.trim().toLowerCase();
  return lower.startsWith('mcp_') || lower === 'call_mcp_tool';
}

/**
 * Application orchestrator for the real-time, dual-track live monitor.
 *
 * Two independent signal sources feed the same session ledger:
 *
 *  - Track 1 (facts): the JSONL tailer emits `LiveFactsBatch` — the full,
 *    deterministic Layer 1 history. This is the evidence of record.
 *  - Track 2 (beacon): the Pi extension emits cheap `BeaconEvent`s that fill the
 *    gaps JSONL cannot see (thinking, long commands, permission prompts,
 *    `agent_settled`, sub-agent ownership).
 *
 * The daemon merges both into one `SessionRecord` per *file* (`sessionPath`), so
 * a beacon emitted by the extension and the JSONL facts for the same file never
 * show up as two different sessions. Layer 3 annotations are only ever attached
 * through `SessionEnginePort.attachAnnotation` — the kernel stays the guardrail.
 */

export interface LiveDaemonOptions {
  readonly ingestion: LiveIngestionPort;
  readonly ipc: IpcServerPort;
  readonly diagnoser: SemanticDiagnoserPort;
  readonly createEngine: () => SessionEnginePort;
  /** Optional usage ledger for surfacing live LLM token & cache stats to clients. */
  readonly usageLedger?: UsageLedgerPort;
  /** Optional read-only Git workspace ground-truth inspector. */
  readonly groundTruth?: GroundTruthPort;
  /** Optional declarative repository policy evaluator (.agentpulse/rules.json). */
  readonly policyEvaluator?: FsPolicyEvaluator;
  /** Optional read-only historical trap memory adapter (SmartFlow trace.db). */
  readonly trapMemory?: TrapMemoryPort;
  /** Optional SmartFlow asset workbench adapter for surfacing & promoting cold-start assets. */
  readonly assetWorkbench?: AssetWorkbenchPort;
  /**
   * Optional zero-cost local cache lookup so previously requested narratives survive
   * daemon restarts without issuing any remote LLM calls.
   */
  readonly lookupCachedAnnotation?: (
    sessionId: string,
    turnId: string,
    contentHash: string,
  ) => SemanticAnnotation | undefined;
  /**
   * Automatic L2 policy:
   *  - `'alerts_only'` (default): 0 remote tokens on normal runs; only red `alert` anomalies
   *    auto-invoke L2, while normal turns are decoded on demand when the user clicks "AI 解读".
   *  - `'all_turns'`: legacy eager auto-narrative for the latest N turns.
   */
  readonly l2AutoMode?: L2AutoMode;
  /** No new activity for this long while thinking/running a tool => `stalled`. */
  readonly stallTimeoutMs?: number;
  /** Optional historical command duration baselines for dynamic SLO thresholds. */
  readonly commandBaselines?: ReadonlyMap<string, CommandBaselineStats>;
  /** Optional on-demand OS process probe invoked only when a command crosses its SLO. */
  readonly processProbe?: ProcessProbePort;
  /** Explicitly toggle dynamic command SLO; defaults to enabled unless custom stallTimeoutMs is set. */
  readonly enableCommandSlo?: boolean;
  /** Hard budget of remote L2 model calls per session for the life of the daemon. */
  readonly maxL2PerSession?: number;
  /** Maximum recent turns per session eligible for automatic L2 narrative generation. */
  readonly maxTurnsAutoDiagnose?: number;
  /** Ask the tailer to start watching a file the beacon just told us about. */
  readonly onWatchFile?: (filePath: string) => Promise<void> | void;
  readonly traceRecorder?: TraceRecorderPort;
  readonly onLog?: (message: string) => void;
  readonly now?: () => number;
}

export class LiveDaemon {
  private readonly options: LiveDaemonOptions;
  private readonly records = new Map<string, SessionRecord>();
  private readonly bySessionId = new Map<string, string>();
  private readonly bySourcePath = new Map<string, string>();
  private readonly stallTimeoutMs: number;
  private readonly useCommandSlo: boolean;
  private readonly interactions: InteractionBroker;
  private readonly l2: L2Coordinator;
  private readonly gitTracker: GitWorkspaceTracker | undefined;
  private readonly policyTracker: PolicyWorkspaceTracker | undefined;
  private readonly trapTracker: TrapLookupTracker | undefined;
  private commandBaselines: ReadonlyMap<string, CommandBaselineStats> | undefined;
  private assetCandidatesCache: readonly AssetCandidate[] = [];
  private stallTimer: ReturnType<typeof setInterval> | undefined;
  private started = false;
  private readonly recordedVerdicts = new Set<string>();
  private readonly recordedStopAttributions = new Set<string>();
  private readonly activeConflictFingerprints = new Map<string, string>();
  private static readonly MAX_RECORDED_VERDICTS = 256;

  constructor(options: LiveDaemonOptions) {
    this.options = options;
    this.commandBaselines = options.commandBaselines;
    const stall = options.stallTimeoutMs;
    this.stallTimeoutMs =
      stall === undefined || !Number.isFinite(stall) ? DEFAULT_STALL_TIMEOUT_MS : Math.max(1, stall);
    this.useCommandSlo = options.enableCommandSlo ?? options.stallTimeoutMs === undefined;
    const budget = options.maxL2PerSession;
    const maxL2PerSession =
      budget === undefined || !Number.isFinite(budget)
        ? DEFAULT_MAX_L2_PER_SESSION
        : Math.max(0, budget);
    const maxTurns = options.maxTurnsAutoDiagnose;
    const maxTurnsAutoDiagnose =
      maxTurns === undefined || !Number.isFinite(maxTurns)
        ? DEFAULT_MAX_TURNS_AUTO_DIAGNOSE
        : Math.max(1, Math.floor(maxTurns));

    this.interactions = new InteractionBroker({
      findSession: (request) => this.findSessionForInteraction(request),
      getSessionByKey: (key) => this.records.get(key),
      onSessionUpdated: (record) => this.broadcastUpdate(record),
      broadcast: (message) => this.options.ipc.broadcast(message),
      now: () => this.now(),
      log: (message) => this.log(message),
    });

    this.l2 = new L2Coordinator({
      diagnoser: options.diagnoser,
      usageLedger: options.usageLedger,
      lookupCachedAnnotation: options.lookupCachedAnnotation,
      l2AutoMode: options.l2AutoMode ?? 'alerts_only',
      maxL2PerSession,
      maxTurnsAutoDiagnose,
      onSessionUpdated: (record) => this.broadcastUpdate(record),
      log: (message) => this.log(message),
    });

    this.gitTracker =
      options.groundTruth === undefined
        ? undefined
        : new GitWorkspaceTracker({
            groundTruth: options.groundTruth,
            onUpdated: (cwdKey) => this.handleGitUpdated(cwdKey),
            now: () => this.now(),
            onLog: (message) => this.log(message),
          });

    this.policyTracker =
      options.policyEvaluator === undefined
        ? undefined
        : new PolicyWorkspaceTracker({
            evaluator: options.policyEvaluator,
            onUpdated: (cwdKey) => this.handlePolicyUpdated(cwdKey),
            now: () => this.now(),
            onLog: (message) => this.log(message),
          });

    this.trapTracker =
      options.trapMemory === undefined
        ? undefined
        : new TrapLookupTracker({
            memory: options.trapMemory,
            onLog: (message) => this.log(message),
          });
  }

  // --- lifecycle -----------------------------------------------------------

  async start(): Promise<void> {
    if (this.started) {
      return;
    }
    this.started = true;
    this.assetCandidatesCache = this.loadAssetCandidatesSafe();
    await this.options.ipc.start({
      getSnapshot: () => this.getSnapshots().map((snapshot) => this.compactSnapshotForWire(snapshot)),
      getWorkspaces: () => this.getWorkspaces(),
      getNotch: () => this.getNotchPillState(),
      getUsageSummary: () => this.getUsageSummary(),
      getPendingInteractions: () => this.getPendingInteractions(),
      getAssetCandidates: () => this.assetCandidatesCache,
      onBeacon: (event) => this.handleBeacon(event),
      onRequestDiagnose: (sessionId, episodeId, turnId) =>
        this.requestDiagnose(sessionId, episodeId, turnId),
      onAssetDecision: (decision) => this.handleAssetDecision(decision),
      onInteractionRequest: (request, context) =>
        this.handleInteractionRequest(request, context),
      onInteractionResponse: (response) => this.handleInteractionResponse(response),
    });
    await this.options.ingestion.start((batch) => this.handleBatch(batch));
    this.stallTimer = setInterval(() => this.checkStalled(), STALL_CHECK_INTERVAL_MS);
    if (typeof this.stallTimer.unref === 'function') {
      this.stallTimer.unref();
    }
  }

  async stop(): Promise<void> {
    // 挂起的交互请求必须先收口：hook 的阻塞 Promise 绝不能跟着 Daemon 一起悬置。
    this.interactions.clearAll('daemon_stopped');
    this.gitTracker?.stop();
    this.policyTracker?.stop();
    this.trapTracker?.close();
    if (this.stallTimer !== undefined) {
      clearInterval(this.stallTimer);
      this.stallTimer = undefined;
    }
    if (!this.started) {
      return;
    }
    this.started = false;
    try {
      await this.options.ingestion.stop();
    } finally {
      await this.options.ipc.stop();
    }
  }

  updateCommandBaselines(baselines: ReadonlyMap<string, CommandBaselineStats>): void {
    this.commandBaselines = baselines;
  }

  refreshAssetCandidates(): void {
    this.assetCandidatesCache = this.loadAssetCandidatesSafe();
    this.options.ipc.broadcast({
      type: 'asset_candidates_update',
      assetCandidates: this.assetCandidatesCache,
      ts: this.now(),
    });
  }

  private loadAssetCandidatesSafe(): readonly AssetCandidate[] {
    if (this.options.assetWorkbench === undefined) {
      return [];
    }
    try {
      return this.options.assetWorkbench.listCandidates();
    } catch (error) {
      this.log(`assetWorkbench.listCandidates failed: ${errorMessage(error)}`);
      return [];
    }
  }

  private handleAssetDecision(decision: AssetDecisionRequest): AssetDecisionResult {
    if (this.options.assetWorkbench === undefined) {
      return {
        candidateId: decision.candidateId,
        action: decision.action,
        ok: false,
        message: '资产工作台未配置',
      };
    }
    let result: AssetDecisionResult;
    try {
      result = this.options.assetWorkbench.applyDecision(decision);
    } catch (error) {
      result = {
        candidateId: decision.candidateId,
        action: decision.action,
        ok: false,
        message: errorMessage(error),
      };
    }
    this.assetCandidatesCache = this.loadAssetCandidatesSafe();
    this.trace('asset_decision', {
      candidateId: decision.candidateId,
      action: decision.action,
      ok: result.ok,
      ...(result.targetPath === undefined ? {} : { targetPath: result.targetPath }),
      message: result.message,
    });
    return result;
  }

  // --- read side -----------------------------------------------------------

  /**
   * 顶层会话列表（最多 32 条）：运行中优先 → 最近活动降序。
   *
   * v0.5 撤回了「同目录只留最新已结束会话」的暴力裁剪——那会把同一次并行派发的
   * 3~4 个 worker 删成一个，工作区聚合就再也看不到「并行推进 N 个子任务」。
   * 去重与折叠全部下沉到 `getWorkspaces()` 的 WorkWave 层。
   */
  getSnapshots(): readonly LiveSessionSnapshot[] {
    return [...this.records.values()]
      .map((record) => this.toSnapshot(record))
      .sort((left, right) => {
        const leftBusy = isBusyState(left.liveState);
        const rightBusy = isBusyState(right.liveState);
        if (leftBusy !== rightBusy) {
          return leftBusy ? -1 : 1;
        }
        return right.lastActivityAt - left.lastActivityAt || left.sessionId.localeCompare(right.sessionId);
      })
      .slice(0, MAX_SNAPSHOT_SESSIONS);
  }

  /**
   * 项目工作区聚合视图（纯确定性，无 LLM）：同一 cwd 的并发 worker 归成 1 个 parallel_wave。
   * 输入就是上面的快照列表，保证 UI 上「文件夹」与「会话 tab」看到的是同一批会话。
   *
   * 顶部工作区严格收口：过滤空目录纯聊天会话，只保留「忙碌 + 近 2 小时活跃」的工作区，
   * 最多 4 个（忙碌工作区不裁剪），避免灵动岛顶部被历史会话潦成一条长列表。
   */
  getWorkspaces(): readonly WorkspaceSummary[] {
    const workspaces = buildWorkspaceSummaries(this.getSnapshots(), {
      filterUnknownWorkspaces: true,
      nowMs: this.now(),
      idleWindowMs: 2 * 60 * 60 * 1000,
      maxWorkspaces: 4,
      ...(this.gitTracker === undefined
        ? {}
        : { gitTruthByCwd: this.gitTracker.getGitTruthMap() }),
      ...(this.policyTracker === undefined
        ? {}
        : { policyEvaluationByCwd: this.policyTracker.getPolicyEvaluationMap() }),
      ...(this.trapTracker === undefined
        ? {}
        : { historicalTrapByCwd: this.trapTracker.getHistoricalTrapMap() }),
    });
    this.recordWorkspaceTraces(workspaces);
    return workspaces;
  }

  getNotchPillState(): NotchPillState {
    return buildNotchPillState(this.getWorkspaces());
  }

  // --- interaction bus: hook ⇄ daemon ⇄ notch ------------------------------

  getPendingInteractions(): readonly InteractionRequest[] {
    return this.interactions.getPendingInteractions();
  }

  handleInteractionRequest(
    request: InteractionRequest,
    context: { readonly hasSubscribers: boolean },
  ): Promise<InteractionResponse> {
    return this.interactions.handleRequest(request, context);
  }

  handleInteractionResponse(response: InteractionResponse): void {
    this.interactions.handleResponse(response);
  }

  private findSessionForInteraction(request: InteractionRequest): SessionRecord | undefined {
    if (nonEmpty(request.sessionId) !== undefined) {
      const byId = this.findRecord(request.sessionId);
      if (byId !== undefined) {
        return byId;
      }
    }
    const cwd = nonEmpty(request.cwd);
    if (cwd === undefined) {
      return undefined;
    }
    const normalized = normalizeCwdKey(cwd);
    for (const record of this.records.values()) {
      if (normalizeCwdKey(record.cwd) === normalized) {
        return record;
      }
    }
    return undefined;
  }

  // --- track 1: deterministic facts ---------------------------------------

  handleBatch(batch: LiveFactsBatch): void {
    if (batch.events.length === 0 && batch.reset !== true) {
      return;
    }
    const record = this.ensureRecordForBatch(batch);
    const wasBusy = isBusyState(record.liveState);
    if (batch.reset === true) {
      // File was truncated / branch switched: rebuild from the fresh ledger.
      record.engine = this.options.createEngine();
      record.facts = [];
      record.diagnosedEpisodes.clear();
      record.diagnosedTurnSignatures.clear();
      record.previewedRunningTurns.clear();
      record.inFlightEpisodes.clear();
      record.pendingToolCalls.clear();
      record.l2Issued = 0;
      record.stalledDiagnosis = undefined;
      record.probeResult = undefined;
      record.probeCallId = undefined;
      record.lastProbeAt = undefined;
      record.probeInFlight = false;
    }
    record.facts = [...record.facts, ...batch.events];
    record.engine.appendAll(batch.events);
    this.l2.hydrateCachedTurnAnnotations(record);
    const projection = record.engine.getProjection();
    const lastEventTs = batch.events[batch.events.length - 1]?.ts;
    const now = this.now();
    if (batch.reset === true && typeof lastEventTs === 'number' && Number.isFinite(lastEventTs) && lastEventTs > 0) {
      // Initial replay of an existing JSONL file: preserve its real last activity time
      // so hours-old settled sessions do not pretend to be freshly active.
      record.lastActivityAt = lastEventTs;
      const settled =
        projection.lifecycleState === 'idle' || projection.lifecycleState === 'aborted';
      record.isActive = !(settled && now - lastEventTs > IDLE_INACTIVE_AFTER_MS);
    } else {
      record.lastActivityAt = Math.max(now, record.lastActivityAt);
      record.isActive = true;
    }
    // Without a beacon the deterministic FSM is the best liveness signal available.
    // Also honor terminal transitions (`idle`/`aborted`) from JSONL so a finished
    // turn never stays stuck in `thinking`/`executing_tool` if a beacon was missed.
    if (
      !record.beaconDriven ||
      record.liveState === 'idle' ||
      record.liveState === 'stalled' ||
      projection.lifecycleState === 'idle' ||
      projection.lifecycleState === 'aborted'
    ) {
      record.liveState = projection.lifecycleState;
      if (projection.lifecycleState === 'idle' || projection.lifecycleState === 'aborted') {
        record.activeTool = undefined;
        record.activeToolFromFacts = false;
        record.pendingToolCalls.clear();
        record.waitingPrompt = undefined;
      }
    }
    // 日志型数据源（Antigravity）会在批末尾追加 lifecycle 事实来镜像「真实运行状态」：
    // DB 的 isRunning / 待收尾工具数比日志推导的 FSM 更权威，所以末尾 lifecycle 直接定档，
    // 否则 AGY 在 `hc wait` 等长命令期间会被误判为 idle/停滞。
    const lifecycle = lastLifecycleFact(batch.events);
    if (lifecycle !== undefined) {
      record.liveState = lifecycle.state;
      if (Number.isFinite(lifecycle.ts) && lifecycle.ts > 0) {
        record.lastActivityAt = Math.max(record.lastActivityAt, lifecycle.ts);
      }
      if (lifecycle.state === 'idle' || lifecycle.state === 'aborted') {
        record.activeTool = undefined;
        record.activeToolFromFacts = false;
        record.pendingToolCalls.clear();
        record.waitingPrompt = undefined;
      } else {
        record.isActive = true;
        if (lifecycle.state !== 'waiting_user') {
          record.waitingPrompt = undefined;
        }
      }
    }
    // 跟踪未收尾的 action_started：活跃工具保留**真实的 startedAt**，
    // 绝不因为后续批次到来就把「已耗时」重置为 now()。
    trackPendingToolCalls(record.pendingToolCalls, batch.events);
    deriveActiveToolFromFacts(record, now);
    if (batch.events.length > 0) {
      record.stalledDiagnosis = undefined;
    }
    clearStaleProbeState(record);
    if (nonEmpty(projection.cwd) !== undefined) {
      record.cwd = projection.cwd;
      record.projectName = projectNameOf(projection.cwd);
    }
    if (nonEmpty(projection.agentType) !== undefined) {
      record.agentType = projection.agentType;
    }
    for (const event of batch.events) {
      if (event.kind === 'session_meta') {
        const parent = nonEmpty(event.parentSession);
        if (parent !== undefined) {
          record.parentSessionId = parent;
        }
      }
    }
    this.observeTrapForRecord(record);
    this.broadcastUpdate(record);
    this.l2.schedule(record);
    this.observeGitForRecord(record, wasBusy);
    this.observePolicyForRecord(record, wasBusy);
  }

  // --- track 2: beacon events ---------------------------------------------

  handleBeacon(event: BeaconEvent): void {
    const sessionPath = nonEmpty(event.sessionPath);
    // Ignore ephemeral `--no-session` background scripts that only fire session_start/session_end
    // without a backing JSONL file — otherwise cron-like Pi jobs flood the notch with ghost tabs.
    if (
      sessionPath === undefined &&
      (event.kind === 'session_start' || event.kind === 'session_end') &&
      this.findBySessionId(event.sessionId) === undefined
    ) {
      return;
    }
    const record = this.ensureRecordForBeacon(event);
    const wasBusy = isBusyState(record.liveState);
    if (sessionPath !== undefined) {
      record.sourcePath = sessionPath;
      this.bySourcePath.set(sessionPath, record.key);
      void this.watchFile(sessionPath);
    }
    const beaconCwd = nonEmpty(event.cwd);
    if (beaconCwd !== undefined) {
      record.cwd = beaconCwd;
      record.projectName = projectNameOf(beaconCwd);
    }
    if (nonEmpty(event.agentType) !== undefined) {
      record.agentType = event.agentType;
    }
    if (nonEmpty(event.parentSessionId) !== undefined) {
      record.parentSessionId = event.parentSessionId;
    }
    if (nonEmpty(event.subagentType) !== undefined) {
      record.subagentType = event.subagentType;
    }

    record.beaconDriven = true;
    record.lastActivityAt = Math.max(event.ts, record.lastActivityAt);
    this.applyBeaconState(record, event);
    this.broadcastUpdate(record);
    this.observeGitForRecord(record, wasBusy);
    this.observePolicyForRecord(record, wasBusy);
  }

  private applyBeaconState(record: SessionRecord, event: BeaconEvent): void {
    record.stalledDiagnosis = undefined;
    switch (event.kind) {
      case 'session_start': {
        record.isActive = true;
        record.liveState = 'idle';
        break;
      }
      case 'user_prompt_submit': {
        record.isActive = true;
        record.liveState = 'thinking';
        record.waitingPrompt = undefined;
        record.activeTool = undefined;
        record.activeToolFromFacts = false;
        break;
      }
      case 'tool_start': {
        const detail = toolDetailOf(event);
        record.isActive = true;
        record.liveState = 'executing_tool';
        record.waitingPrompt = undefined;
        const previous = record.activeTool;
        // 同一个工具调用的重复 tool_start（扩展会周期性重发）不能把已耗时清零。
        const sameCall =
          previous !== undefined &&
          (nonEmpty(event.toolCallId) === undefined
            ? previous.toolName === (nonEmpty(event.toolName) ?? 'tool')
            : previous.callId === event.toolCallId);
        record.activeTool = {
          toolName: nonEmpty(event.toolName) ?? 'tool',
          startedAt:
            sameCall && previous !== undefined ? Math.min(previous.startedAt, event.ts) : event.ts,
          ...(nonEmpty(event.toolCallId) === undefined ? {} : { callId: event.toolCallId }),
          ...(detail === undefined ? {} : { detail }),
        };
        record.activeToolFromFacts = false;
        break;
      }
      case 'tool_end': {
        record.liveState = 'thinking';
        record.activeTool = undefined;
        record.activeToolFromFacts = false;
        break;
      }
      case 'ui_prompt_start': {
        record.isActive = true;
        record.liveState = 'waiting_user';
        record.waitingPrompt = nonEmpty(event.promptMessage) ?? '等待用户确认';
        break;
      }
      case 'ui_prompt_end': {
        record.liveState = 'thinking';
        record.waitingPrompt = undefined;
        break;
      }
      case 'compact_start': {
        record.liveState = 'compacting';
        break;
      }
      case 'compact_end': {
        record.liveState = 'thinking';
        break;
      }
      case 'agent_settled': {
        record.liveState = 'idle';
        record.activeTool = undefined;
        record.activeToolFromFacts = false;
        record.waitingPrompt = undefined;
        break;
      }
      case 'session_end': {
        record.liveState = 'idle';
        record.isActive = false;
        record.activeTool = undefined;
        record.activeToolFromFacts = false;
        record.waitingPrompt = undefined;
        break;
      }
    }
    clearStaleProbeState(record);
  }

  private async watchFile(filePath: string): Promise<void> {
    const handler = this.options.onWatchFile;
    if (handler === undefined) {
      return;
    }
    try {
      await handler(filePath);
    } catch (error) {
      this.log(`watch file failed for ${filePath}: ${errorMessage(error)}`);
    }
  }

  // --- watchdog ------------------------------------------------------------

  checkStalled(): void {
    const now = this.now();
    for (const record of [...this.records.values()]) {
      // 1) Prune ephemeral empty shells (e.g. short-lived `--no-session` beacons with 0 facts).
      if (
        record.sourcePath === undefined &&
        record.facts.length === 0 &&
        record.liveState === 'idle' &&
        now - record.lastActivityAt > EMPTY_SHELL_PRUNE_AFTER_MS
      ) {
        this.removeRecord(record);
        continue;
      }

      // 2) Reconcile ghost busy/stalled states once the deterministic JSONL projection settled.
      if (
        (record.liveState === 'thinking' ||
          record.liveState === 'executing_tool' ||
          record.liveState === 'compacting' ||
          record.liveState === 'stalled') &&
        now - record.lastActivityAt > DETERMINISTIC_SETTLE_GRACE_MS
      ) {
        const settledState = settledLifecycleState(record);
        if (settledState !== undefined) {
          const wasStalled = record.liveState === 'stalled';
          record.liveState = settledState;
          record.activeTool = undefined;
          record.activeToolFromFacts = false;
          record.waitingPrompt = undefined;
          record.stalledDiagnosis = undefined;
          clearStaleProbeState(record);
          if (record.isActive && now - record.lastActivityAt > IDLE_INACTIVE_AFTER_MS) {
            record.isActive = false;
          }
          this.log(
            `${record.projectName} 确定性投影已收口（${settledState}），校正残留 ${record.sessionId} 状态`,
          );
          if (wasStalled) {
            this.trace('stalled_healed', {
              sessionId: record.sessionId,
              project: record.projectName,
              reason: `projection_settled:${settledState}`,
            });
          }
          this.broadcastUpdate(record);
          continue;
        }
      }

      // 3) Mark long-settled idle sessions as inactive so the header count stays truthful.
      if (
        record.isActive &&
        (record.liveState === 'idle' || record.liveState === 'aborted') &&
        now - record.lastActivityAt > IDLE_INACTIVE_AFTER_MS
      ) {
        record.isActive = false;
        this.broadcastUpdate(record);
        continue;
      }

      // 4) Watchdog for busy sessions that stopped making progress.
      if (!record.isActive) {
        continue;
      }
      // 4a) 自愈：顶层 AGY 主控若此前被误标 stalled，但直属子任务/同目录 worker 正在干活，立刻恢复 thinking。
      if (
        record.liveState === 'stalled' &&
        record.agentType === 'antigravity' &&
        nonEmpty(record.parentSessionId) === undefined &&
        hasBusySibling(record, this.records.values(), now, this.stallTimeoutMs)
      ) {
        record.liveState = 'thinking';
        record.stalledDiagnosis = undefined;
        this.trace('stalled_healed', {
          sessionId: record.sessionId,
          project: record.projectName,
          reason: 'busy_sibling',
        });
        this.broadcastUpdate(record);
        continue;
      }
      if (record.liveState !== 'thinking' && record.liveState !== 'executing_tool') {
        continue;
      }

      const command = this.commandDetailForSlo(record);
      if (command !== undefined) {
        this.evaluateCommandStall(record, command, now);
        continue;
      }

      if (
        record.agentType === 'antigravity' &&
        record.liveState === 'executing_tool' &&
        record.activeTool !== undefined &&
        isMcpToolCallName(record.activeTool.toolName)
      ) {
        const confirmThresholdMs = Math.min(this.stallTimeoutMs, AGY_NATIVE_CONFIRM_HINT_MS);
        const silenceMs = now - record.lastActivityAt;
        const toolElapsedMs = Math.max(0, now - record.activeTool.startedAt);
        if (
          silenceMs > confirmThresholdMs &&
          toolElapsedMs > confirmThresholdMs &&
          !this.isExemptOrSettledForStall(record, now)
        ) {
          record.stalledDiagnosis = undefined;
          record.liveState = 'waiting_user';
          record.waitingPrompt = '等待你在 Antigravity 确认 MCP 工具授权';
          this.broadcastUpdate(record);
        }
        continue;
      }

      if (now - record.lastActivityAt <= this.stallTimeoutMs) {
        continue;
      }
      if (this.isExemptOrSettledForStall(record, now)) {
        continue;
      }
      record.stalledDiagnosis = undefined;
      record.liveState = 'stalled';
      this.log(`${record.projectName} 已 ${Math.round((now - record.lastActivityAt) / 1000)}s 无活动，标记为 stalled`);
      this.trace('stalled_triggered', {
        sessionId: record.sessionId,
        project: record.projectName,
        agentType: record.agentType,
        elapsedMs: now - record.lastActivityAt,
        effectiveTimeoutMs: this.stallTimeoutMs,
        reason: 'generic_timeout',
      });
      this.broadcastUpdate(record);
    }
  }

  private commandDetailForSlo(record: SessionRecord): string | undefined {
    if (!this.useCommandSlo || record.liveState !== 'executing_tool' || record.activeTool === undefined) {
      return undefined;
    }
    const toolName = record.activeTool.toolName.trim().toLowerCase();
    if (!COMMAND_TOOL_NAMES.has(toolName)) {
      return undefined;
    }
    return nonEmpty(record.activeTool.detail);
  }

  private isExemptOrSettledForStall(record: SessionRecord, now: number): boolean {
    // 5) 顶层 AGY 主控的「等待」通常不是卡住：它在等子任务回执，transcript 自然不出新行。
    //    但子任务本身（parentSessionId !== undefined）绝不能被豁免——子任务卡死必须立即标红 stalled！
    if (
      record.agentType === 'antigravity' &&
      nonEmpty(record.parentSessionId) === undefined &&
      hasBusySibling(record, this.records.values(), now, this.stallTimeoutMs)
    ) {
      return true;
    }
    return isDeterministicallySettled(record);
  }

  private evaluateCommandStall(record: SessionRecord, command: string, now: number): void {
    const activeTool = record.activeTool;
    if (activeTool === undefined) {
      return;
    }
    const slo = evaluateCommandSlo(command, record.cwd, this.commandBaselines);
    if (slo.exempt) {
      return;
    }
    const elapsedMs = Math.max(0, now - activeTool.startedAt);
    const silenceMs = Math.max(0, now - record.lastActivityAt);
    // 铁律：只要会话本身还在持续产生新事件（真实静默时长未超预算），说明 Agent 仍在正常推进，
    // 即使后台残留着较早的 background task（如决策面板服务），也绝不能把活跃会话误判成卡住。
    if (silenceMs <= slo.effectiveTimeoutMs || elapsedMs <= slo.effectiveTimeoutMs) {
      return;
    }
    if (this.isExemptOrSettledForStall(record, now)) {
      return;
    }

    let probe: ProcessProbeResult | undefined;
    const processProbe = this.options.processProbe;
    if (processProbe !== undefined) {
      const callKey = activeToolCallKey(activeTool) ?? `${activeTool.toolName}:${activeTool.startedAt}`;
      const existingProbe = record.probeCallId === callKey ? record.probeResult : undefined;
      const needsReprobeActiveTree =
        existingProbe?.verdict === 'active_build_tree' &&
        (record.lastProbeAt === undefined || now - record.lastProbeAt >= PROBE_RECHECK_INTERVAL_MS);

      if ((existingProbe === undefined || needsReprobeActiveTree) && !record.probeInFlight) {
        record.probeInFlight = true;
        void processProbe
          .probeCommand({
            command,
            commandKey: slo.commandKey,
            cwd: record.cwd,
          })
          .then((result) => {
            if (activeToolCallKey(record.activeTool) === callKey) {
              record.probeResult = result;
              record.probeCallId = callKey;
              record.lastProbeAt = this.now();
            }
            record.probeInFlight = false;
            if (this.records.get(record.key) === record && record.isActive) {
              this.checkStalled();
            }
          })
          .catch((error: unknown) => {
            record.probeInFlight = false;
            this.log(`process probe failed for ${record.sessionId}: ${errorMessage(error)}`);
          });
        return;
      }
      if (record.probeInFlight) {
        return;
      }
      probe = record.probeCallId === callKey ? record.probeResult : undefined;
      if (
        probe?.verdict === 'active_build_tree' &&
        slo.tier === 'T3_build_test' &&
        elapsedMs < slo.effectiveTimeoutMs * 2
      ) {
        return;
      }
      if (
        record.agentType === 'antigravity' &&
        probe?.verdict === 'not_found' &&
        slo.antiPatterns.length === 0
      ) {
        record.stalledDiagnosis = undefined;
        record.liveState = 'waiting_user';
        record.waitingPrompt = '等待你在 Antigravity 确认命令执行授权';
        this.broadcastUpdate(record);
        return;
      }
    }

    record.stalledDiagnosis = buildStalledCommandDiagnosis({
      command,
      evaluation: slo,
      elapsedMs,
      ...(probe === undefined ? {} : { probe }),
    });
    record.liveState = 'stalled';
    this.log(`${record.projectName} ${record.stalledDiagnosis.diagnosisHeadline}，标记为 stalled`);
    this.trace('stalled_triggered', {
      sessionId: record.sessionId,
      project: record.projectName,
      agentType: record.agentType,
      commandKey: record.stalledDiagnosis.commandKey,
      tier: record.stalledDiagnosis.tier,
      elapsedMs: record.stalledDiagnosis.elapsedMs,
      effectiveTimeoutMs: record.stalledDiagnosis.effectiveTimeoutMs,
      antiPatterns: record.stalledDiagnosis.antiPatterns,
      ...(record.stalledDiagnosis.probeVerdict === undefined
        ? {}
        : { probeVerdict: record.stalledDiagnosis.probeVerdict }),
      ...(record.stalledDiagnosis.probeDetail === undefined
        ? {}
        : { probeDetail: record.stalledDiagnosis.probeDetail }),
      diagnosisHeadline: record.stalledDiagnosis.diagnosisHeadline,
    });
    this.broadcastUpdate(record);
  }

  private removeRecord(record: SessionRecord): void {
    this.records.delete(record.key);
    for (const alias of record.aliases) {
      if (this.bySessionId.get(alias) === record.key) {
        this.bySessionId.delete(alias);
      }
    }
    if (record.sourcePath !== undefined && this.bySourcePath.get(record.sourcePath) === record.key) {
      this.bySourcePath.delete(record.sourcePath);
    }
    const workspaces = this.getWorkspaces();
    const notch = buildNotchPillState(workspaces);
    this.options.ipc.broadcast({
      type: 'session_removed',
      sessionId: record.sessionId,
      workspaces,
      notch,
      ts: this.now(),
    });
  }

  // --- L2 scheduling -------------------------------------------------------

  async requestDiagnose(sessionId: string, episodeId?: string, turnId?: string): Promise<void> {
    await this.l2.requestDiagnose(this.findRecord(sessionId), sessionId, episodeId, turnId);
  }

  getUsageSummary(): LlmUsageSummary | undefined {
    return this.l2.getUsageSummary();
  }

  // --- record bookkeeping --------------------------------------------------

  private ensureRecordForBatch(batch: LiveFactsBatch): SessionRecord {
    const sourcePath = nonEmpty(batch.sourcePath);
    const existing =
      (sourcePath === undefined ? undefined : this.findBySourcePath(sourcePath)) ??
      this.findBySessionId(batch.sessionId);
    const record =
      existing ??
      this.createRecord({
        sessionId: batch.sessionId,
        agentType: batch.agentType,
        cwd: batch.cwd,
        lastActivityAt: this.now(),
        ...(sourcePath === undefined ? {} : { sourcePath }),
      });
    this.link(record, batch.sessionId, sourcePath);
    // Layer 1 identity always wins over a beacon-only placeholder id.
    record.sessionId = batch.sessionId;
    if (nonEmpty(batch.agentType) !== undefined) {
      record.agentType = batch.agentType;
    }
    if (nonEmpty(batch.cwd) !== undefined) {
      record.cwd = batch.cwd;
      record.projectName = projectNameOf(batch.cwd);
    }
    return record;
  }

  private ensureRecordForBeacon(event: BeaconEvent): SessionRecord {
    const sessionPath = nonEmpty(event.sessionPath);
    const existing =
      (sessionPath === undefined ? undefined : this.findBySourcePath(sessionPath)) ??
      this.findBySessionId(event.sessionId);
    const record =
      existing ??
      this.createRecord({
        sessionId: event.sessionId,
        agentType: event.agentType,
        cwd: event.cwd ?? '',
        lastActivityAt: event.ts,
        ...(sessionPath === undefined ? {} : { sourcePath: sessionPath }),
      });
    this.link(record, event.sessionId, sessionPath);
    return record;
  }

  private createRecord(seed: {
    sessionId: string;
    agentType: string;
    cwd: string;
    lastActivityAt: number;
    sourcePath?: string;
  }): SessionRecord {
    const key = `sess:${seed.sessionId}:${this.records.size}`;
    const record: SessionRecord = {
      key,
      sessionId: seed.sessionId,
      aliases: new Set([seed.sessionId]),
      agentType: seed.agentType,
      cwd: seed.cwd,
      projectName: projectNameOf(seed.cwd),
      ...(seed.sourcePath === undefined ? {} : { sourcePath: seed.sourcePath }),
      isActive: true,
      lastActivityAt: seed.lastActivityAt,
      liveState: 'idle',
      activeToolFromFacts: false,
      pendingToolCalls: new Map(),
      beaconDriven: false,
      engine: this.options.createEngine(),
      facts: [],
      diagnosedEpisodes: new Set(),
      diagnosedTurnSignatures: new Set(),
      previewedRunningTurns: new Set(),
      inFlightEpisodes: new Set(),
      l2Issued: 0,
      draining: false,
    };
    this.records.set(key, record);
    this.bySessionId.set(seed.sessionId, key);
    if (seed.sourcePath !== undefined) {
      this.bySourcePath.set(seed.sourcePath, key);
    }
    return record;
  }

  private link(record: SessionRecord, sessionId: string, sourcePath: string | undefined): void {
    record.aliases.add(sessionId);
    this.bySessionId.set(sessionId, record.key);
    if (sourcePath !== undefined) {
      record.sourcePath = sourcePath;
      this.bySourcePath.set(sourcePath, record.key);
    }
  }

  private findBySessionId(sessionId: string): SessionRecord | undefined {
    const key = this.bySessionId.get(sessionId);
    return key === undefined ? undefined : this.records.get(key);
  }

  private findBySourcePath(sourcePath: string): SessionRecord | undefined {
    const key = this.bySourcePath.get(sourcePath);
    return key === undefined ? undefined : this.records.get(key);
  }

  private findRecord(sessionIdOrKey: string): SessionRecord | undefined {
    const byKey = this.records.get(sessionIdOrKey);
    if (byKey !== undefined) {
      return byKey;
    }
    const direct = this.findBySessionId(sessionIdOrKey);
    if (direct !== undefined) {
      return direct;
    }
    const byPath = this.findBySourcePath(sessionIdOrKey);
    if (byPath !== undefined) {
      return byPath;
    }
    return [...this.records.values()].find((record) => record.sourcePath === sessionIdOrKey);
  }

  private observeGitForRecord(record: SessionRecord, wasBusy: boolean): void {
    if (this.gitTracker === undefined) {
      return;
    }
    const isBusy = isBusyState(record.liveState);
    // Child subagents share the parent orchestrator's workspace wave; never let a child's
    // `turn-1` overwrite the parent orchestrator's baselineWaveKey mid-wave.
    let waveKey: string | undefined;
    if (nonEmpty(record.parentSessionId) === undefined) {
      const turns = record.engine.getProjection().turns;
      const lastTurn = turns[turns.length - 1];
      waveKey =
        lastTurn === undefined
          ? undefined
          : nonEmpty(lastTurn.id) ?? `turn-${lastTurn.turnIndex + 1}`;
    }
    this.gitTracker.observeWorkspace(record.cwd, {
      ...(waveKey === undefined ? {} : { waveKey }),
      isBusy,
      forceRefresh: wasBusy && !isBusy,
    });
  }

  private findBestRecordForCwd(cwdKey: string): SessionRecord | undefined {
    let best: SessionRecord | undefined;
    let bestBusy = false;
    for (const record of this.records.values()) {
      if (normalizeCwdKey(record.cwd) !== cwdKey) {
        continue;
      }
      const busy = isBusyState(record.liveState);
      if (
        best === undefined ||
        (busy && !bestBusy) ||
        (busy === bestBusy &&
          (record.lastActivityAt > best.lastActivityAt ||
            (record.lastActivityAt === best.lastActivityAt &&
              record.sessionId.localeCompare(best.sessionId) < 0)))
      ) {
        best = record;
        bestBusy = busy;
      }
    }
    return best;
  }

  private observePolicyForRecord(
    record: SessionRecord,
    wasBusy: boolean,
    force = false,
  ): void {
    if (this.policyTracker === undefined) {
      return;
    }
    const cwdKey = normalizeCwdKey(record.cwd);
    if (cwdKey.length === 0) {
      return;
    }
    const workspaces = buildWorkspaceSummaries(this.getSnapshots(), {
      filterUnknownWorkspaces: true,
      ...(this.gitTracker === undefined
        ? {}
        : { gitTruthByCwd: this.gitTracker.getGitTruthMap() }),
    });
    const workspace =
      workspaces.find((ws) => normalizeCwdKey(ws.cwd) === cwdKey) ??
      workspaces.find((ws) =>
        ws.waves.some((wave) =>
          wave.workers.some((worker) => worker.sessionId === record.sessionId),
        ),
      );
    const latestWave = workspace?.waves[0];
    if (workspace === undefined || latestWave === undefined) {
      return;
    }
    const isBusy = isBusyState(record.liveState);
    const forceRefresh = force || (wasBusy && !isBusy);
    this.policyTracker.observeWorkspaceWave(workspace.cwd, latestWave, forceRefresh);
  }

  private observeTrapForRecord(record: SessionRecord): void {
    if (this.trapTracker === undefined) {
      return;
    }
    const cwdKey = normalizeCwdKey(record.cwd);
    if (cwdKey.length === 0) {
      return;
    }
    const workspaces = buildWorkspaceSummaries(this.getSnapshots(), {
      filterUnknownWorkspaces: true,
      ...(this.gitTracker === undefined
        ? {}
        : { gitTruthByCwd: this.gitTracker.getGitTruthMap() }),
      ...(this.policyTracker === undefined
        ? {}
        : { policyEvaluationByCwd: this.policyTracker.getPolicyEvaluationMap() }),
    });
    const workspace =
      workspaces.find((ws) => normalizeCwdKey(ws.cwd) === cwdKey) ??
      workspaces.find((ws) =>
        ws.waves.some((wave) =>
          wave.workers.some((worker) => worker.sessionId === record.sessionId),
        ),
      );
    const latestWave = workspace?.waves[0];
    if (workspace === undefined || latestWave === undefined) {
      return;
    }
    const waveSessionIds = new Set(latestWave.workers.map((worker) => worker.sessionId));
    const waveFacts = this.collectLatestTurnFactsForWave(waveSessionIds, record);
    const verdict = latestWave.deliveryReceipt?.verdict;
    const isWavePassing =
      verdict === 'verified_pass' ||
      (!latestWave.isRunning && verdict !== 'failing_exit' && latestWave.health !== 'alert');
    this.trapTracker.observeFacts(
      workspace.cwd,
      latestWave.id,
      workspace.projectName,
      waveFacts,
      isWavePassing,
    );
  }

  private collectLatestTurnFactsForWave(
    waveSessionIds: ReadonlySet<string>,
    fallbackRecord: SessionRecord,
  ): readonly FactEvent[] {
    const matched: SessionRecord[] = [];
    for (const candidate of this.records.values()) {
      if (waveSessionIds.has(candidate.sessionId)) {
        matched.push(candidate);
      }
    }
    if (matched.length === 0) {
      return fallbackRecord.facts;
    }
    if (matched.length === 1) {
      return matched[0]!.facts;
    }
    const combined: FactEvent[] = [];
    for (const item of matched) {
      let startIndex = 0;
      for (let index = item.facts.length - 1; index >= 0; index -= 1) {
        if (item.facts[index]?.kind === 'user_prompt') {
          startIndex = index + 1;
          break;
        }
      }
      for (let index = startIndex; index < item.facts.length; index += 1) {
        const fact = item.facts[index];
        if (fact !== undefined && fact.kind !== 'user_prompt') {
          combined.push(fact);
        }
      }
    }
    combined.sort((left, right) => left.ts - right.ts);
    return combined;
  }

  private handleGitUpdated(cwdKey: string): void {
    const best = this.findBestRecordForCwd(cwdKey);
    if (best !== undefined) {
      this.broadcastUpdate(best);
      this.observePolicyForRecord(best, false, true);
    }
  }

  private handlePolicyUpdated(cwdKey: string): void {
    const best = this.findBestRecordForCwd(cwdKey);
    if (best !== undefined) {
      this.broadcastUpdate(best);
    }
  }

  // --- snapshot ------------------------------------------------------------

  private broadcastUpdate(record: SessionRecord): void {
    const workspaces = this.getWorkspaces();
    const notch = buildNotchPillState(workspaces);
    const llmUsage = this.getUsageSummary();
    this.options.ipc.broadcast({
      type: 'session_update',
      session: this.compactSnapshotForWire(this.toSnapshot(record)),
      workspaces,
      notch,
      ...(llmUsage === undefined ? {} : { llmUsage }),
      ts: this.now(),
    });
  }

  /**
   * IPC 线协议瘦身：长会话累积到 80+ 轮时全量 projection 可达 4MB+（直接撑爆客户端单行上限）。
   * 客户端主视图只渲染 workspaces（~90KB），附带的 sessions 仅需保留最近少量轮次/节点兜底。
   */
  private compactSnapshotForWire(snapshot: LiveSessionSnapshot): LiveSessionSnapshot {
    const proj = snapshot.projection;
    const needsTrim =
      proj.turns.length > 6 ||
      proj.episodes.length > 12 ||
      proj.alerts.length > 12 ||
      proj.annotations.length > 8 ||
      proj.pendingL2Triggers.length > 0;
    if (!needsTrim) {
      return snapshot;
    }
    return {
      ...snapshot,
      projection: {
        ...proj,
        turns: proj.turns.slice(-6),
        episodes: proj.episodes.slice(-12),
        alerts: proj.alerts.slice(-12),
        annotations: proj.annotations.slice(-8),
        pendingL2Triggers: [],
      },
    };
  }

  private toSnapshot(record: SessionRecord): LiveSessionSnapshot {
    const projection = record.engine.getProjection();
    return {
      sessionId: record.sessionId,
      agentType: record.agentType,
      cwd: record.cwd,
      projectName: record.projectName,
      ...(record.sourcePath === undefined ? {} : { sourcePath: record.sourcePath }),
      ...(record.parentSessionId === undefined ? {} : { parentSessionId: record.parentSessionId }),
      ...(record.subagentType === undefined ? {} : { subagentType: record.subagentType }),
      isActive: record.isActive,
      lastActivityAt: record.lastActivityAt,
      liveState: record.liveState,
      headline: this.computeHeadline(record, projection),
      ...(record.activeTool === undefined ? {} : { activeTool: record.activeTool }),
      ...(record.waitingPrompt === undefined ? {} : { waitingPrompt: record.waitingPrompt }),
      ...(record.stalledDiagnosis === undefined ? {} : { stalledDiagnosis: record.stalledDiagnosis }),
      projection,
    };
  }

  computeHeadline(record: SessionRecord, projection: SessionProjection): string {
    return computeSessionHeadline(record, projection);
  }

  // --- utils ---------------------------------------------------------------

  private now(): number {
    return this.options.now?.() ?? Date.now();
  }

  private log(message: string): void {
    this.options.onLog?.(message);
  }

  private trace(event: string, data?: Readonly<Record<string, unknown>>): void {
    try {
      this.options.traceRecorder?.record(event, data);
    } catch {
      /* fail-safe */
    }
  }

  private markRecorded(set: Set<string>, key: string): boolean {
    if (set.has(key)) {
      return false;
    }
    if (set.size >= LiveDaemon.MAX_RECORDED_VERDICTS) {
      const oldest = set.values().next().value;
      if (oldest !== undefined) {
        set.delete(oldest);
      }
    }
    set.add(key);
    return true;
  }

  private recordWorkspaceTraces(workspaces: readonly WorkspaceSummary[]): void {
    if (this.options.traceRecorder === undefined) {
      return;
    }
    const activeWorkspaceIds = new Set<string>();
    for (const workspace of workspaces) {
      activeWorkspaceIds.add(workspace.id);
      for (const wave of workspace.waves) {
        if (!wave.isRunning && wave.deliveryReceipt !== undefined) {
          const receipt = wave.deliveryReceipt;
          const dedupeKey = `${wave.id}:${receipt.verdict}:${receipt.summary}`;
          if (this.markRecorded(this.recordedVerdicts, dedupeKey)) {
            this.trace('delivery_verdict', {
              project: workspace.projectName,
              waveId: wave.id,
              verdict: receipt.verdict,
              summary: receipt.summary,
              gitReconciled: receipt.gitReconciled ?? false,
              policyViolationCount: receipt.policyViolationCount ?? 0,
            });
          }
        }
        if (!wave.isRunning && wave.stopAttribution?.blame === 'llm') {
          const attr = wave.stopAttribution;
          const stopDedupeKey = `${wave.id}:${attr.kind}`;
          if (this.markRecorded(this.recordedStopAttributions, stopDedupeKey)) {
            this.trace('stop_attribution', {
              project: workspace.projectName,
              waveId: wave.id,
              kind: attr.kind,
              blame: attr.blame,
              label: attr.label,
              ...(attr.model === undefined ? {} : { model: attr.model }),
              ...(attr.outputTokens === undefined ? {} : { outputTokens: attr.outputTokens }),
              ...(attr.totalTokens === undefined ? {} : { totalTokens: attr.totalTokens }),
              ...(attr.errorMessage === undefined ? {} : { errorMessage: attr.errorMessage }),
            });
          }
        }
      }

      const conflicts = workspace.fileConflicts ?? [];
      if (conflicts.length === 0) {
        this.activeConflictFingerprints.delete(workspace.id);
      } else {
        const files = conflicts.map((conflict) => conflict.filePath).sort();
        const sessionIds = Array.from(
          new Set(conflicts.flatMap((conflict) => conflict.sessionIds)),
        ).sort();
        const fingerprint = JSON.stringify({ files, sessionIds });
        if (this.activeConflictFingerprints.get(workspace.id) !== fingerprint) {
          this.activeConflictFingerprints.set(workspace.id, fingerprint);
          this.trace('conflict_detected', {
            project: workspace.projectName,
            files,
            sessionIds,
          });
        }
      }
    }

    for (const wsId of this.activeConflictFingerprints.keys()) {
      if (!activeWorkspaceIds.has(wsId)) {
        this.activeConflictFingerprints.delete(wsId);
      }
    }
  }
}
