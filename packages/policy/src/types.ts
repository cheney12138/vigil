// ============================================================================
// @agentpulse/policy — Declarative Repository Policy & Delivery Contract Types
// Pure 0-Token domain types (ZERO Node I/O).
// ============================================================================

export const POLICY_SCHEMA_VERSION = 1 as const;

export type CommandGuardAction = 'deny' | 'confirm';
export type PolicySeverity = 'red' | 'amber';
export type PolicyRuleSource = 'manual' | 'smartflow';
export type PolicyRuleOriginScope = 'global' | 'private_project' | 'repo';

export interface CommandGuardRule {
  readonly id: string;
  /** RegExp source matched against the raw shell command string. */
  readonly pattern: string;
  /** 'deny' blocks immediately in PreToolUse with reason; 'confirm' pops the Dynamic Island approval card. */
  readonly action: CommandGuardAction;
  /** Concise Chinese/English explanation surfaced to user & fed back to the agent. */
  readonly reason: string;
  /** Optional absolute or `~/`-prefixed project directories excluded from this global rule (covers subdirs and git worktrees). */
  readonly excludeProjects?: readonly string[];
  readonly enabled?: boolean;
  readonly assetId?: string;
  readonly source?: PolicyRuleSource;
  readonly originScope?: PolicyRuleOriginScope;
}

export type CommentPolicyMode = 'off' | 'structured_only';
export type CommentPolicyScope = 'added_lines_only' | 'whole_file';

export interface CommentPolicyConfig {
  readonly mode: CommentPolicyMode;
  /** Allow comments containing http:// or https:// URLs. Default: true. */
  readonly allowUrls?: boolean;
  /** Allow comments containing issue/ticket references (e.g. PROJ-123 or #42). Default: true. */
  readonly allowIssueRefs?: boolean;
  /** Optional custom RegExp source overriding default issue reference pattern. */
  readonly issueRefPattern?: string;
  /** Allow language-native structured doc links (Java/TS {@link}/@see, Python Sphinx, Swift DocC, GoDoc). Default: true. */
  readonly allowLanguageDocLinks?: boolean;
  /** Allow language-native API docstrings (Python triple-quote, Javadoc/JSDoc tags, Swift doc comments, Go exported doc comments). Default: true. */
  readonly allowDocstrings?: boolean;
  /** Inspection scope: default 'added_lines_only' so legacy comments in edited files are never flagged. */
  readonly scope?: CommentPolicyScope;
}

export interface CodeRedlineRule {
  readonly id: string;
  /** Project-relative glob patterns selecting files governed by this rule. */
  readonly files: readonly string[];
  /** Optional project-relative glob patterns excluded from this rule. */
  readonly exclude?: readonly string[];
  /** Optional absolute or `~/`-prefixed project directories excluded from this global rule (covers subdirs and git worktrees). */
  readonly excludeProjects?: readonly string[];
  /** RegExp source forbidden inside matching files (supports single-line and cross-line patterns). */
  readonly forbidPattern?: string;
  /**
   * Structured forbidden import targets: directory globs (`src/adapters/**`),
   * package prefixes (`com.company.infra.*` / `java.sql.*`), or module names (`node:fs`).
   */
  readonly forbidImportsFrom?: readonly string[];
  /** Multi-language opt-in structured comment policy (pure lexical check, 0-Token). */
  readonly commentPolicy?: CommentPolicyConfig;
  /** When true, ANY mutation to matching files triggers this rule without needing forbidPattern. */
  readonly protectPath?: boolean;
  /** Skip comment-only lines (`//`, `#`, `/*`, `*`) when scanning `forbidPattern`. Default: true. */
  readonly ignoreCommentLines?: boolean;
  readonly severity: PolicySeverity;
  readonly reason: string;
  readonly fixHint?: string;
  readonly enabled?: boolean;
  readonly assetId?: string;
  readonly source?: PolicyRuleSource;
}

export type DeliveryContractMode = 'require_verify' | 'syntax_only' | 'exempt';

export interface DeliveryContractRule {
  readonly id: string;
  /** Project-relative globs: contract activates when at least one mutated source file matches. */
  readonly whenModified: readonly string[];
  /** Optional project-relative globs excluded from activating this contract. */
  readonly exclude?: readonly string[];
  /** Optional absolute or `~/`-prefixed project directories excluded from this global rule (covers subdirs and git worktrees). */
  readonly excludeProjects?: readonly string[];
  /** Override mode: default 'require_verify' enforces requireVerify; 'syntax_only'/'exempt' exempts matched paths from the default compile/test gate. */
  readonly mode?: DeliveryContractMode;
  /** Each entry is a RegExp source; at least one passing verify command must match EACH entry (required when mode is 'require_verify'). */
  readonly requireVerify: readonly string[];
  /** Short human label shown in receipt summary, e.g. "Swift 单测与构建校验". */
  readonly label: string;
  /** Suggested command(s) inserted into the 1-click follow-up prompt. */
  readonly verifyHint: string;
  readonly enabled?: boolean;
  readonly assetId?: string;
  readonly source?: PolicyRuleSource;
}

export type PolicyParseWarningSection =
  | 'commandGuards'
  | 'codeRules'
  | 'deliveryContracts'
  | 'fileHints'
  | 'skillRules';

export interface PolicyParseWarning {
  readonly section: PolicyParseWarningSection;
  readonly id?: string;
  readonly reason: string;
  readonly pattern?: string;
}

export interface AgentPulsePolicy {
  readonly version: typeof POLICY_SCHEMA_VERSION;
  readonly commandGuards: readonly CommandGuardRule[];
  readonly codeRules: readonly CodeRedlineRule[];
  readonly deliveryContracts: readonly DeliveryContractRule[];
  readonly parseWarnings?: readonly PolicyParseWarning[];
}

export interface CommandGuardMatch {
  readonly rule: CommandGuardRule;
  readonly matchedText: string;
}

export interface MutatedFileContent {
  /** Project-relative normalized path (forward slashes). */
  readonly path: string;
  /** Optional UTF-8 text content of the file (omitted for deleted/binary/unreadable files). */
  readonly content?: string;
  /** Optional UTF-8 text content before the edit (used to avoid blaming unchanged multiline matches). */
  readonly beforeContent?: string;
  /** Optional 1-indexed line numbers added/modified in this mutation (used by commentPolicy when scope is 'added_lines_only'). */
  readonly addedLineNumbers?: ReadonlySet<number>;
  /**
   * When true alongside `addedLineNumbers`, restrict `forbidPattern` and `forbidImportsFrom`
   * hits to matches whose line span overlaps `addedLineNumbers` (used by PreToolUse disk-context
   * overlays so untouched legacy lines in the same file are never falsely blocked).
   */
  readonly restrictForbidToAddedLines?: boolean;
}

export interface PolicyViolation {
  readonly ruleId: string;
  readonly kind: 'code' | 'path' | 'contract';
  readonly severity: PolicySeverity;
  readonly filePath?: string;
  readonly line?: number;
  readonly snippet?: string;
  readonly reason: string;
  readonly fixPrompt: string;
  readonly assetId?: string;
}

export interface ExecutedVerifyCommand {
  readonly command: string;
  readonly passed: boolean;
  readonly ts?: number;
}

export interface DeliveryContractGap {
  readonly contractId: string;
  readonly label: string;
  readonly missingPatterns: readonly string[];
  readonly matchedFiles: readonly string[];
  readonly verifyHint: string;
  readonly assetId?: string;
}
