import type {
  AutoCompactAuditRecord,
  AutoCompactAuditSnapshot,
  ContextCompactPresetId,
  ContextPolicyConfig,
  ContextPolicySnapshot,
  ContextSyncStatus,
  ManagedAgentSourceId,
  SessionAutoCompactStatus,
} from '../domain/types.js';

export interface ProbedHarnessContextInfo {
  readonly sourceId: ManagedAgentSourceId;
  readonly installed: boolean;
  readonly modelLabel?: string;
  readonly modelPhysicalWindow?: number;
  readonly harnessEffectiveWindow?: number;
  readonly harnessReserveTokens?: number;
  readonly configPath?: string;
  readonly externalConfiguredTokens?: number;
  readonly externalEnvOverrideVar?: string;
  readonly externalEnvOverrideValue?: string;
}

export interface AgentContextSyncResult {
  readonly ok: boolean;
  readonly sourceId: ManagedAgentSourceId;
  readonly syncStatus: ContextSyncStatus;
  readonly message?: string;
  readonly configPath?: string;
  readonly appliedValueSummary?: string;
}

export interface AgentContextAdoptResult {
  readonly ok: boolean;
  readonly sourceId: ManagedAgentSourceId;
  readonly adoptedPreset?: ContextCompactPresetId;
  readonly externalValueSummary?: string;
  readonly message?: string;
}

/**
 * Outbound Port: Atomic persistent store for `~/.agentpulse/context-policy.json`.
 */
export interface ContextPolicyStorePort {
  defaultContextPolicyPath(): string;
  getPolicy(): ContextPolicyConfig;
  savePolicy(policy: ContextPolicyConfig): ContextPolicyConfig;
  updatePolicy(
    updater: (current: ContextPolicyConfig) => ContextPolicyConfig,
  ): ContextPolicyConfig;
}

/**
 * Outbound Port: Read-only probe for host model windows, harness limits, and
 * current external configuration / env overrides across installed agent CLIs.
 */
export interface HarnessWindowProbePort {
  probeAgent(sourceId: ManagedAgentSourceId): Promise<ProbedHarnessContextInfo>;
  probeAll(): Promise<readonly ProbedHarnessContextInfo[]>;
}

/**
 * Outbound Port: Safe 3-way non-clobber sync, backup, and rollback manager for
 * native external agent context configurations (Codex TOML, Claude JSONC, Pi overrides).
 */
export interface AgentContextSyncPort {
  inspectSnapshot(policy: ContextPolicyConfig): Promise<ContextPolicySnapshot>;
  applyAgentPolicy(input: {
    readonly sourceId: ManagedAgentSourceId;
    readonly preset: ContextCompactPresetId;
    readonly policy: ContextPolicyConfig;
    readonly forceTakeover?: boolean;
  }): Promise<AgentContextSyncResult>;
  resetAgentToBackup(sourceId: ManagedAgentSourceId): Promise<AgentContextSyncResult>;
  adoptExternalConfig(sourceId: ManagedAgentSourceId): Promise<AgentContextAdoptResult>;
}

/**
 * Outbound Port: Cross-process persistent anti-loop state ledger for short-lived
 * headless sessions (`~/.agentpulse/auto-compact-state.json`).
 */
export interface AutoCompactStateStorePort {
  getSessionStatus(sessionId: string): SessionAutoCompactStatus | undefined;
  saveSessionStatus(status: SessionAutoCompactStatus): void;
  clearSessionStatus(sessionId: string): boolean;
  pruneExpired(nowMs?: number): number;
}

/**
 * Outbound Port: Persistent audit ledger for headless auto-compact executions
 * and skips (`~/.agentpulse/auto-compact-audit.jsonl`).
 */
export interface AutoCompactAuditStorePort {
  record(entry: AutoCompactAuditRecord): boolean;
  getSnapshot(options?: {
    readonly windowDays?: number;
    readonly limit?: number;
    readonly nowMs?: number;
  }): AutoCompactAuditSnapshot;
  clear(): void;
}
