import type {
  AssetCandidate,
  AssetDecisionRequest,
  AssetDecisionResult,
  FactEvent,
  LifecycleState,
  NotchPillState,
  SessionProjection,
  StalledCommandDiagnosis,
  WorkspaceSummary,
} from '../domain/types.js';

// ============================================================================
// Live Beacon Events (from lightweight agent extensions, e.g. Pi beacon)
// ============================================================================

export type BeaconEventKind =
  | 'session_start'
  | 'user_prompt_submit'
  | 'tool_start'
  | 'tool_end'
  | 'ui_prompt_start'
  | 'ui_prompt_end'
  | 'compact_start'
  | 'compact_end'
  | 'agent_settled'
  | 'session_end';

export interface BeaconEvent {
  readonly kind: BeaconEventKind;
  readonly agentType: string;
  readonly sessionId: string;
  readonly sessionPath?: string;
  readonly parentSessionId?: string;
  readonly subagentType?: string;
  readonly cwd?: string;
  readonly ts: number;
  readonly toolName?: string;
  readonly toolCallId?: string;
  readonly commandSnippet?: string;
  readonly targetPath?: string;
  readonly isError?: boolean;
  readonly stopReason?: string;
  readonly promptMessage?: string;
}

// ============================================================================
// Live Session Snapshot (pushed to SwiftUI Notch Shell & CLI watch clients)
// ============================================================================

export interface ActiveToolStatus {
  readonly callId?: string;
  readonly toolName: string;
  readonly startedAt: number;
  readonly detail?: string;
}

export interface LiveSessionSnapshot {
  readonly sessionId: string;
  readonly agentType: string;
  readonly cwd: string;
  readonly projectName: string;
  readonly sourcePath?: string;
  readonly parentSessionId?: string;
  readonly subagentType?: string;
  readonly isActive: boolean;
  readonly lastActivityAt: number;
  readonly liveState: LifecycleState;
  /** Compact 1-line headline for collapsed notch pill (L2 stageTitle > L1 fallback). */
  readonly headline: string;
  readonly activeTool?: ActiveToolStatus;
  readonly waitingPrompt?: string;
  /** Structured 4-layer diagnosis when a slow/runaway/hung command crosses its dynamic SLO. */
  readonly stalledDiagnosis?: StalledCommandDiagnosis;
  readonly projection: SessionProjection;
}

export type LlmCacheOutcome = 'local_hit' | 'remote_call' | 'degraded';

export interface LlmUsageRecord {
  readonly ts: number;
  readonly provider: string;
  readonly model: string;
  readonly sessionId: string;
  readonly targetId: string;
  readonly contentHash?: string;
  readonly reason: string;
  readonly outcome: LlmCacheOutcome;
  readonly promptTokens: number;
  readonly completionTokens: number;
  readonly totalTokens: number;
  readonly promptCacheHitTokens: number;
  readonly latencyMs: number;
  readonly verified?: string;
}

export interface LlmUsageSummary {
  readonly model: string;
  readonly remoteCalls: number;
  readonly localCacheHits: number;
  readonly degradedCalls: number;
  readonly promptTokens: number;
  readonly completionTokens: number;
  readonly totalTokens: number;
  readonly promptCacheHitTokens: number;
  readonly avgLatencyMs: number;
  readonly lastCallAt?: number;
  readonly ledgerPath?: string;
}

// ============================================================================
// Interactive Confirmation & Q&A Bus (v0.9: Pi / AGY Hook <-> Daemon <-> Notch)
// ============================================================================

export type InteractionKind = 'permission' | 'question';

export interface InteractionQuestionItem {
  readonly question: string;
  readonly options: readonly string[];
  readonly isMultiSelect: boolean;
}

export interface InteractionRequest {
  readonly requestId: string;
  readonly kind: InteractionKind;
  readonly agentType: string;
  readonly sessionId: string;
  readonly cwd: string;
  readonly projectName: string;
  readonly toolName: string;
  readonly createdAt: number;
  readonly expiresAt: number;
  /** Populated when kind === 'permission'. */
  readonly command?: string;
  readonly reason?: string;
  /** Populated when kind === 'question'. */
  readonly questions?: readonly InteractionQuestionItem[];
}

export interface InteractionAnswer {
  readonly questionIndex: number;
  readonly selectedOptions: readonly string[];
  readonly customText?: string;
  readonly skipped?: boolean;
}

export type InteractionAction = 'allow' | 'deny' | 'answer' | 'fallback_native';

export interface InteractionResponse {
  readonly requestId: string;
  readonly action: InteractionAction;
  readonly reason?: string;
  readonly answers?: readonly InteractionAnswer[];
}

// ============================================================================
// Unix Domain Socket NDJSON Protocol (Client <-> AgentPulse Daemon)
// ============================================================================

export type IpcClientMessage =
  | { readonly type: 'subscribe' }
  | { readonly type: 'get_snapshot' }
  | { readonly type: 'ping'; readonly ts?: number }
  | { readonly type: 'beacon'; readonly event: BeaconEvent }
  | {
      readonly type: 'request_diagnose';
      readonly sessionId: string;
      readonly episodeId?: string;
      readonly turnId?: string;
    }
  | {
      readonly type: 'interaction_request';
      readonly request: InteractionRequest;
    }
  | {
      readonly type: 'interaction_response';
      readonly response: InteractionResponse;
    }
  | {
      readonly type: 'asset_decision';
      readonly decision: AssetDecisionRequest;
    };

export type IpcServerMessage =
  | {
      readonly type: 'snapshot';
      readonly sessions: readonly LiveSessionSnapshot[];
      readonly workspaces?: readonly WorkspaceSummary[];
      readonly notch?: NotchPillState;
      readonly llmUsage?: LlmUsageSummary;
      readonly pendingInteractions?: readonly InteractionRequest[];
      readonly assetCandidates?: readonly AssetCandidate[];
      readonly ts: number;
    }
  | {
      readonly type: 'session_update';
      readonly session: LiveSessionSnapshot;
      readonly workspaces?: readonly WorkspaceSummary[];
      readonly notch?: NotchPillState;
      readonly llmUsage?: LlmUsageSummary;
      readonly ts: number;
    }
  | {
      readonly type: 'session_removed';
      readonly sessionId: string;
      readonly workspaces?: readonly WorkspaceSummary[];
      readonly notch?: NotchPillState;
      readonly ts: number;
    }
  | {
      readonly type: 'interaction_prompt';
      readonly request: InteractionRequest;
      readonly ts: number;
    }
  | {
      readonly type: 'interaction_resolved';
      readonly requestId: string;
      readonly action: InteractionAction;
      readonly ts: number;
    }
  | {
      readonly type: 'interaction_result';
      readonly response: InteractionResponse;
      readonly ts: number;
    }
  | {
      readonly type: 'asset_candidates_update';
      readonly assetCandidates: readonly AssetCandidate[];
      readonly lastDecision?: AssetDecisionResult;
      readonly ts: number;
    }
  | {
      readonly type: 'ack';
      readonly requestType: string;
      readonly ok: boolean;
      readonly detail?: string;
      readonly ts: number;
    }
  | {
      readonly type: 'error';
      readonly message: string;
      readonly ts: number;
    }
  | {
      readonly type: 'pong';
      readonly ts: number;
    };

// ============================================================================
// Live Ports (Hexagonal Boundaries for M3 Daemon)
// ============================================================================

export interface LiveFactsBatch {
  readonly sessionId: string;
  readonly agentType: string;
  readonly cwd: string;
  readonly sourcePath: string;
  readonly events: readonly FactEvent[];
  /** True when the tailer performed a full re-parse (e.g. file truncated or branch switched). */
  readonly reset?: boolean;
  readonly warnings: readonly string[];
}

export interface LiveIngestionPort {
  start(onBatch: (batch: LiveFactsBatch) => void): Promise<void>;
  stop(): Promise<void>;
}

export interface IpcServerHandlers {
  readonly getSnapshot: () => readonly LiveSessionSnapshot[];
  readonly getWorkspaces?: () => readonly WorkspaceSummary[];
  readonly getNotch?: () => NotchPillState;
  readonly getUsageSummary?: () => LlmUsageSummary | undefined;
  readonly getPendingInteractions?: () => readonly InteractionRequest[];
  readonly getAssetCandidates?: () => readonly AssetCandidate[];
  readonly onBeacon: (event: BeaconEvent) => void;
  readonly onRequestDiagnose?: (sessionId: string, episodeId?: string, turnId?: string) => Promise<void>;
  readonly onAssetDecision?: (decision: AssetDecisionRequest) => Promise<AssetDecisionResult> | AssetDecisionResult;
  /**
   * Called when a hook/extension opens a blocking interaction_request.
   * Resolves with the user's InteractionResponse (or `fallback_native` on timeout/no-UI).
   */
  readonly onInteractionRequest?: (
    request: InteractionRequest,
    context: { readonly hasSubscribers: boolean },
  ) => Promise<InteractionResponse>;
  /** Called when a subscribed UI client submits an interaction_response. */
  readonly onInteractionResponse?: (response: InteractionResponse) => void;
}

export interface IpcServerPort {
  readonly socketPath: string;
  start(handlers: IpcServerHandlers): Promise<void>;
  broadcast(message: IpcServerMessage): void;
  stop(): Promise<void>;
}
