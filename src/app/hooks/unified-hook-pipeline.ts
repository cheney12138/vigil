// ============================================================================
// Unified Hook Deterministic Pipeline (<5ms, Synchronous, Fail-Safe)
//
// 跨宿主共享的确定性裁决管线（Antigravity / Claude Code / Codex / Copilot）：
// 1. resolveUnifiedHookContext：统一通过 resolveCanonicalProjectRootSync 对齐 Git Root
//    与 projectKey，消除嵌套子目录 cwd 导致的策略/账本漂移；
// 2. runUnifiedPreToolPipeline：按固定 4 阶段顺序编排（不可因非 deny 分支早退旁路）：
//    - Stage 1: codeRules 文件变更硬/软拦截（evaluateFileMutationPreToolGuard）
//    - Stage 2: file-hints 文件触达递纸条（sync 直接消费 或 skip 交两段式处理）
//    - Stage 3: commandGuards / headlessGit / dangerousCommand 命令门禁评估
//    - Stage 4: skill-gate / 轻推评估（结构性保证永不因 confirm/allow 早退跳过）
// 3. runUnifiedPostToolPipeline：统一处理命令执行结果与文件变更后的状态推进/失效
//    及两段式 file-hints 暂存。
// ============================================================================

import { basename } from 'node:path';

import {
  evaluateCommandGuards,
  type AgentPulsePolicy,
  type CommandGuardRule,
} from '@agentpulse/policy';

import {
  isHeadlessRuntimeProcess,
  isHeadlessGitGuardEnabledSync,
  readDangerousCommandExcludeProjectsSync,
  readGitPushAndReleaseExcludeProjectsSync,
  readTrustedProjectsSync,
} from '../../adapters/headless-steering/fs-steering-store.js';
import {
  isProjectExcludedSync,
  resolveCanonicalProjectRootSync,
  resolveProjectMatchPathsSync,
} from '../../adapters/managed-artifacts/paths.js';
import { loadMergedPolicySync } from '../../adapters/policy/fs-policy-loader.js';
import { recordPolicyHitBestEffort } from '../../adapters/smartflow/policy-hit-recorder.js';
import { matchHeadlessGitWriteGuard } from '../../domain/headless-control.js';
import {
  PRE_PUSH_INLINE_MUTATION_RULE_ID,
  computeApprovalCommandHighlightSpans,
  matchPrePushInlineMutationCommand,
} from '../../domain/index.js';
import type {
  GraduatableImmuneRuleId,
  ImmuneSoftBlockDecision,
} from '../../domain/types.js';
import {
  evaluateEfficiencyPreToolGuard,
  type EfficiencyPreToolGuardResult,
} from '../efficiency-pretool-guard.js';
import {
  evaluateFileHintPreToolGuard,
  isFileHintEligibleToolName,
  markFileHintsDeliveredSync,
  stageFileHintForNextModelCall,
  type FileHintPreToolGuardResult,
} from '../file-hint-runtime-guard.js';
import {
  DANGEROUS_COMMAND_REASON,
  DANGEROUS_COMMAND_RULE_LABEL,
  GIT_PUSH_RELEASE_RULE_LABEL,
  formatCommandGuardReason,
  isDangerousCommandGuardEnabledSync,
  isDestructiveGitWorktreeCommand,
  isGitPushAndReleaseGuardEnabledSync,
  matchGitPushOrReleaseCommand,
  shouldPromptDangerousCommand,
} from '../guard-config.js';
import {
  evaluateFileMutationPreToolGuard,
  extractMutatedFilesFromToolInput,
  isFileMutationToolName,
  type FileMutationPreToolGuardResult,
} from '../policy-pretool-guard.js';
import { evaluateSecretPreToolGuard } from '../secret-pretool-guard.js';
import {
  evaluateSkillRuntimePreToolGuard,
  recordSkillRuntimeFileMutation,
  recordSkillRuntimeToolOutcome,
  type SkillRuntimePreToolGuardResult,
} from '../skill-runtime-guard.js';
import {
  runImmuneShadowPostToolHook,
  runImmuneShadowPreToolHook,
} from '../immune-shadow-hook.js';
import { evaluateWorktreeClobberPreToolGuard } from '../worktree-clobber-pretool-guard.js';

export interface UnifiedHookContextInput {
  readonly agent: string;
  readonly cwd?: string;
  readonly sessionId?: string;
  readonly toolName: string;
  readonly toolInput: unknown;
  readonly command?: string;
  readonly homeDir?: string;
  readonly vigilRoot?: string;
  readonly dbPath?: string;
  readonly guardStateDir?: string;
  readonly guardConfigPath?: string;
  readonly globalPolicyPath?: string;
  readonly policy?: AgentPulsePolicy;
  readonly nowMs?: number;
  readonly env?: NodeJS.ProcessEnv;
  readonly dangerousCommandGuardEnabled?: boolean;
  /** @deprecated 「重复通读大文件」护栏已正式退场，保留字段仅用于向后兼容。 */
  readonly preventRepeatLargeReadEnabled?: boolean;
  readonly preventRunawayCommandEnabled?: boolean;
  readonly preventInteractiveHangEnabled?: boolean;
  readonly secretGuardEnabled?: boolean;
  readonly runtimeGuardrailHintsEnabled?: boolean;
  readonly trustedProjects?: readonly string[];
  readonly dangerousCommandExcludeProjects?: readonly string[];
  readonly gitPushAndReleaseGuardEnabled?: boolean;
  readonly gitPushAndReleaseExcludeProjects?: readonly string[];
  readonly isHeadless?: boolean;
}

export interface UnifiedHookContext {
  readonly agent: string;
  readonly rawCwd: string;
  readonly canonicalProjectRoot: string;
  readonly projectKey?: string;
  readonly sessionId: string;
  readonly toolName: string;
  readonly toolInput: unknown;
  readonly command?: string;
  readonly homeDir?: string;
  readonly vigilRoot?: string;
  readonly dbPath?: string;
  readonly guardStateDir?: string;
  readonly guardConfigPath?: string;
  readonly globalPolicyPath?: string;
  readonly policy?: AgentPulsePolicy;
  readonly nowMs: number;
  readonly env?: NodeJS.ProcessEnv;
  readonly dangerousCommandGuardEnabled?: boolean;
  /** @deprecated 「重复通读大文件」护栏已正式退场，保留字段仅用于向后兼容。 */
  readonly preventRepeatLargeReadEnabled?: boolean;
  readonly preventRunawayCommandEnabled?: boolean;
  readonly preventInteractiveHangEnabled?: boolean;
  readonly secretGuardEnabled?: boolean;
  readonly runtimeGuardrailHintsEnabled?: boolean;
  readonly trustedProjects?: readonly string[];
  readonly dangerousCommandExcludeProjects?: readonly string[];
  readonly gitPushAndReleaseGuardEnabled?: boolean;
  readonly gitPushAndReleaseExcludeProjects?: readonly string[];
  readonly isHeadless?: boolean;
}

export type CommandPreToolGuardDecision = 'allow' | 'warn' | 'confirm' | 'deny';

export type CommandPreToolGuardSource =
  | 'command_guard'
  | 'headless_git'
  | 'dangerous_command'
  | 'git_push_release';

export interface CommandPreToolGuardOptions {
  readonly checkHeadlessGit?: boolean;
  readonly checkDangerousCommand?: boolean;
  readonly recordPolicyHitOnDeny?: boolean;
}

export interface CommandPreToolGuardResult {
  readonly decision: CommandPreToolGuardDecision;
  readonly command?: string;
  readonly source?: CommandPreToolGuardSource;
  readonly policyRuleSources?: readonly CommandPreToolGuardSource[];
  readonly ruleId?: string;
  readonly assetId?: string;
  readonly reason?: string;
  readonly rawReason?: string;
  readonly additionalContext?: string;
  readonly matchedRule?: CommandGuardRule;
  readonly prePushInlineMutation?: {
    readonly matched: boolean;
    readonly kind: string;
    readonly summary: string;
  };
}

export type FileHintsPipelineMode = 'sync' | 'skip';

export interface UnifiedPreToolPipelineOptions {
  readonly fileHintsMode?: FileHintsPipelineMode;
  readonly codeRuleToolName?: string;
  readonly codeRuleToolInput?: unknown;
  readonly fileHintToolName?: string;
  readonly skillToolName?: string;
  readonly skillToolInput?: unknown;
  readonly deferCodeRuleWarnAudit?: boolean;
  readonly deferSkillBypassAudit?: boolean;
  readonly checkHeadlessGit?: boolean;
  readonly checkDangerousCommand?: boolean;
  readonly evaluateEfficiency?: boolean;
}

export type UnifiedPendingConfirmation =
  | {
      readonly kind:
        | 'command_guard'
        | 'headless_git'
        | 'dangerous_command'
        | 'git_push_release'
        | 'security_guard';
      readonly ruleId: string;
      readonly assetId?: string;
      readonly reason: string;
      readonly rawReason: string;
      readonly command: string;
      readonly matchedRule?: CommandGuardRule;
      readonly requiresSafetyCheckpoint?: boolean;
      readonly policyRuleSources?: readonly string[];
      readonly matchedCommandSpans?: readonly { readonly start: number; readonly end: number }[];
      readonly prePushInlineMutation?: {
        readonly matched: boolean;
        readonly kind: string;
        readonly summary: string;
      };
    }
  | {
      readonly kind: 'skill_gate';
      readonly ruleId: string;
      readonly assetId?: string;
      readonly reason: string;
      readonly command: string;
      readonly skillSlug?: string;
      readonly skillTitle?: string;
      readonly runCommand?: string;
      readonly matchedFiles?: readonly string[];
    }
  | {
      readonly kind: 'immune_guard';
      readonly ruleId: GraduatableImmuneRuleId;
      readonly assetId?: string;
      readonly reason: string;
      readonly rawReason: string;
      readonly feedbackPrompt: string;
      readonly command: string;
      readonly traceId: string;
      readonly requiresSafetyCheckpoint: boolean;
      readonly policyRuleSources?: readonly string[];
      readonly matchedCommandSpans?: readonly { readonly start: number; readonly end: number }[];
      readonly prePushInlineMutation?: {
        readonly matched: boolean;
        readonly kind: string;
        readonly summary: string;
      };
    };

export interface UnifiedPreToolPipelineResult {
  readonly context: UnifiedHookContext;
  readonly decision: 'allow' | 'confirm' | 'deny';
  readonly blockReason?: string;
  readonly denyRuleId?: string;
  readonly denySource?:
    | 'code_rule'
    | 'command_guard'
    | 'efficiency_guard'
    | 'immune_guard'
    | 'security_guard'
    | 'worktree_clobber';
  readonly denyTarget?: string;
  readonly immuneSoftBlock?: ImmuneSoftBlockDecision;
  readonly requiresSafetyCheckpoint?: boolean;
  readonly sandboxEscapeRequested?: boolean;
  readonly stage1CodeRules: FileMutationPreToolGuardResult;
  readonly stage2FileHints: FileHintPreToolGuardResult;
  readonly stage3CommandGuards: CommandPreToolGuardResult;
  readonly stage4SkillRuntime: SkillRuntimePreToolGuardResult;
  readonly efficiencyGuard: EfficiencyPreToolGuardResult;
  readonly pendingConfirmations: readonly UnifiedPendingConfirmation[];
  readonly additionalContexts: readonly string[];
  readonly mergedAdditionalContext?: string;
}

export interface UnifiedPostToolPipelineInput extends UnifiedHookContextInput {
  readonly isError: boolean;
  readonly errorText?: string;
}

export interface UnifiedPostToolPipelineOptions {
  readonly fileHintsMode?: 'stage' | 'skip';
  readonly fileHintToolName?: string;
  readonly efficiencyToolInput?: unknown;
  readonly recordEfficiency?: boolean;
}

export interface UnifiedPostToolPipelineResult {
  readonly context: UnifiedHookContext;
  readonly skillOutcomeRecorded: boolean;
  readonly fileMutationRecorded: boolean;
  readonly mutatedFilePaths: readonly string[];
  readonly stagedFileHintCount: number;
}

const HEADLESS_GIT_RULE_LABEL = '无窗防乱推护栏';

const POLICY_RULE_SOURCE_PRIORITY: readonly string[] = [
  'immune_guard',
  'security_guard',
  'dangerous_command',
  'command_guard',
  'git_push_release',
  'headless_git',
  'skill_gate',
];

function policyRuleSourceRank(source: string): number {
  const idx = POLICY_RULE_SOURCE_PRIORITY.indexOf(source);
  return idx >= 0 ? idx : POLICY_RULE_SOURCE_PRIORITY.length;
}

function sortPolicyRuleSources<T extends string>(sources: Iterable<T>): readonly T[] {
  const unique = new Set<T>();
  for (const s of sources) {
    if (s.length > 0) unique.add(s);
  }
  return [...unique].sort(
    (a, b) => policyRuleSourceRank(a) - policyRuleSourceRank(b) || a.localeCompare(b),
  );
}

const ALLOW_CODE_RULES: FileMutationPreToolGuardResult = Object.freeze({
  decision: 'allow',
  violations: [],
});

const UNMATCHED_FILE_HINT: FileHintPreToolGuardResult = Object.freeze({
  matched: false,
  matchedRules: [],
});

const ALLOW_COMMAND_GUARD: CommandPreToolGuardResult = Object.freeze({
  decision: 'allow',
});

const ALLOW_SKILL_RUNTIME: SkillRuntimePreToolGuardResult = Object.freeze({
  decision: 'allow',
});

const ALLOW_EFFICIENCY: EfficiencyPreToolGuardResult = Object.freeze({
  decision: 'allow',
});

// 不存在的父目录路径：确保 deferCodeRuleWarnAudit 模式下 evaluateFileMutationPreToolGuard
// 不会在 PreToolUse 提前写入 warn 审计（recordPolicyHitBestEffort 检测到目录不存在即跳过）。
const DEFER_AUDIT_SENTINEL_DB_PATH =
  process.platform === 'win32'
    ? '\\\\.\\NUL\\vigil-defer-audit\\trace.db'
    : '/dev/null/vigil-defer-audit/trace.db';

/**
 * 过滤空白片段、去重并按顺序合并多条注入上下文。
 */
export function combineAdditionalContext(
  ...parts: ReadonlyArray<string | undefined>
): string | undefined {
  const seen = new Set<string>();
  const normalized: string[] = [];
  for (const part of parts) {
    if (typeof part !== 'string') continue;
    const trimmed = part.trim();
    if (trimmed.length === 0 || seen.has(trimmed)) continue;
    seen.add(trimmed);
    normalized.push(trimmed);
  }
  return normalized.length > 0 ? normalized.join('\n') : undefined;
}

/**
 * 在技能交付门禁拒绝原因末尾附带推荐执行命令指引（幂等去重）。
 */
export function appendSkillRunCommandGuide(
  reason: string,
  runCommand: string | undefined,
): string {
  if (runCommand === undefined || runCommand.length === 0 || reason.includes(runCommand)) {
    return reason;
  }
  return `${reason}（请先执行 ${runCommand}）`;
}

/**
 * 检测工具入参是否显式请求绕过/关闭沙箱执行（脱沙箱请求）。
 */
export function isSandboxEscapeToolInput(toolInput: unknown): boolean {
  let obj: Record<string, unknown> | undefined;
  if (typeof toolInput === 'object' && toolInput !== null && !Array.isArray(toolInput)) {
    obj = toolInput as Record<string, unknown>;
  } else if (typeof toolInput === 'string') {
    const trimmed = toolInput.trim();
    if (trimmed.startsWith('{')) {
      try {
        const parsed = JSON.parse(trimmed) as unknown;
        if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
          obj = parsed as Record<string, unknown>;
        }
      } catch {
        return false;
      }
    }
  }
  if (obj === undefined) {
    return false;
  }
  for (const key of [
    'BypassSandbox',
    'bypassSandbox',
    'bypass_sandbox',
    'dangerouslyDisableSandbox',
  ]) {
    if (obj[key] === true) {
      return true;
    }
  }
  for (const key of ['sandbox_permissions', 'sandboxPermissions']) {
    if (obj[key] === 'require_escalated') {
      return true;
    }
  }
  return false;
}

/**
 * 统一解析宿主无关的 Hook 上下文，自动对齐 Git Root 与 projectKey。
 */
export function resolveUnifiedHookContext(
  input: UnifiedHookContextInput,
): UnifiedHookContext {
  const rawCwd = typeof input.cwd === 'string' ? input.cwd.trim() : '';
  const canonicalProjectRoot =
    rawCwd.length > 0 ? resolveCanonicalProjectRootSync(rawCwd) : '';
  const rootBase = canonicalProjectRoot.length > 0 ? basename(canonicalProjectRoot) : '';
  const projectKey = rootBase.length > 0 ? rootBase : undefined;
  const sessionId =
    typeof input.sessionId === 'string' && input.sessionId.trim().length > 0
      ? input.sessionId.trim()
      : 'unknown';
  const command =
    typeof input.command === 'string' && input.command.trim().length > 0
      ? input.command.trim()
      : undefined;
  const nowMs =
    typeof input.nowMs === 'number' && Number.isFinite(input.nowMs)
      ? input.nowMs
      : Date.now();
  const isHeadless =
    input.isHeadless !== undefined
      ? input.isHeadless
      : isHeadlessRuntimeProcess(rawCwd, input.env);

  return {
    agent: input.agent,
    rawCwd,
    canonicalProjectRoot,
    ...(projectKey === undefined ? {} : { projectKey }),
    sessionId,
    toolName: input.toolName,
    toolInput: input.toolInput,
    ...(command === undefined ? {} : { command }),
    ...(input.homeDir === undefined ? {} : { homeDir: input.homeDir }),
    ...(input.vigilRoot === undefined ? {} : { vigilRoot: input.vigilRoot }),
    ...(input.dbPath === undefined ? {} : { dbPath: input.dbPath }),
    ...(input.guardStateDir === undefined ? {} : { guardStateDir: input.guardStateDir }),
    ...(input.guardConfigPath === undefined ? {} : { guardConfigPath: input.guardConfigPath }),
    ...(input.globalPolicyPath === undefined ? {} : { globalPolicyPath: input.globalPolicyPath }),
    ...(input.policy === undefined ? {} : { policy: input.policy }),
    nowMs,
    ...(input.env === undefined ? {} : { env: input.env }),
    ...(input.dangerousCommandGuardEnabled === undefined
      ? {}
      : { dangerousCommandGuardEnabled: input.dangerousCommandGuardEnabled }),
    ...(input.preventRepeatLargeReadEnabled === undefined
      ? {}
      : { preventRepeatLargeReadEnabled: input.preventRepeatLargeReadEnabled }),
    ...(input.preventRunawayCommandEnabled === undefined
      ? {}
      : { preventRunawayCommandEnabled: input.preventRunawayCommandEnabled }),
    ...(input.preventInteractiveHangEnabled === undefined
      ? {}
      : { preventInteractiveHangEnabled: input.preventInteractiveHangEnabled }),
    ...(input.secretGuardEnabled === undefined
      ? {}
      : { secretGuardEnabled: input.secretGuardEnabled }),
    ...(input.runtimeGuardrailHintsEnabled === undefined
      ? {}
      : { runtimeGuardrailHintsEnabled: input.runtimeGuardrailHintsEnabled }),
    ...(input.trustedProjects === undefined ? {} : { trustedProjects: input.trustedProjects }),
    ...(input.dangerousCommandExcludeProjects === undefined
      ? {}
      : { dangerousCommandExcludeProjects: input.dangerousCommandExcludeProjects }),
    ...(input.gitPushAndReleaseGuardEnabled === undefined
      ? {}
      : { gitPushAndReleaseGuardEnabled: input.gitPushAndReleaseGuardEnabled }),
    ...(input.gitPushAndReleaseExcludeProjects === undefined
      ? {}
      : { gitPushAndReleaseExcludeProjects: input.gitPushAndReleaseExcludeProjects }),
    isHeadless,
  };
}

/**
 * 统一评估 Stage 3 命令门禁（commandGuards / headlessGit / dangerousCommand）。
 */
export function evaluateCommandPreToolGuard(
  ctx: UnifiedHookContext,
  options: CommandPreToolGuardOptions = {},
): CommandPreToolGuardResult {
  const command = ctx.command;
  if (command === undefined || command.length === 0) {
    return ALLOW_COMMAND_GUARD;
  }

  const policyCwd = ctx.canonicalProjectRoot.length > 0 ? ctx.canonicalProjectRoot : ctx.rawCwd;
  const policy =
    ctx.policy ??
    loadMergedPolicySync(policyCwd, ctx.globalPolicyPath, {
      ...(ctx.homeDir === undefined ? {} : { homeDir: ctx.homeDir }),
      ...(ctx.vigilRoot === undefined ? {} : { vigilRoot: ctx.vigilRoot }),
    });

  const projectPaths = policyCwd.length > 0 ? resolveProjectMatchPathsSync(policyCwd) : [];
  const trustedProjects =
    ctx.trustedProjects ??
    readTrustedProjectsSync({
      ...(ctx.homeDir === undefined ? {} : { homeDir: ctx.homeDir }),
      ...(ctx.guardConfigPath === undefined ? {} : { guardConfigPath: ctx.guardConfigPath }),
    });
  const dangerousExcludeProjects =
    ctx.dangerousCommandExcludeProjects ??
    readDangerousCommandExcludeProjectsSync({
      ...(ctx.homeDir === undefined ? {} : { homeDir: ctx.homeDir }),
      ...(ctx.guardConfigPath === undefined ? {} : { guardConfigPath: ctx.guardConfigPath }),
    });
  const gitPushReleaseExcludeProjects =
    ctx.gitPushAndReleaseExcludeProjects ??
    readGitPushAndReleaseExcludeProjectsSync({
      ...(ctx.homeDir === undefined ? {} : { homeDir: ctx.homeDir }),
      ...(ctx.guardConfigPath === undefined ? {} : { guardConfigPath: ctx.guardConfigPath }),
    });
  const isTrustedProject =
    projectPaths.length > 0 && isProjectExcludedSync(trustedProjects, projectPaths, ctx.homeDir);
  const isDangerousExcluded =
    isTrustedProject ||
    (projectPaths.length > 0 &&
      isProjectExcludedSync(dangerousExcludeProjects, projectPaths, ctx.homeDir));
  const isGitPushReleaseExcluded =
    isTrustedProject ||
    (projectPaths.length > 0 &&
      isProjectExcludedSync(gitPushReleaseExcludeProjects, projectPaths, ctx.homeDir));

  const effectivePolicy =
    isTrustedProject && policy.commandGuards.length > 0
      ? {
          ...policy,
          commandGuards: policy.commandGuards.filter(
            (rule) => !(rule.originScope === 'global' && rule.action === 'confirm'),
          ),
        }
      : policy;

  const guardHit = evaluateCommandGuards(command, effectivePolicy);
  if (guardHit !== undefined && guardHit.rule.action === 'deny') {
    const reason = formatCommandGuardReason(guardHit.rule, 'deny');
    if (options.recordPolicyHitOnDeny !== false) {
      recordPolicyHitBestEffort(
        {
          agent: ctx.agent,
          ...(ctx.projectKey === undefined ? {} : { projectKey: ctx.projectKey }),
          ruleId: guardHit.rule.id,
          ruleKind: 'command_guard',
          decision: 'deny',
          toolName: ctx.toolName || 'shell',
          target: command,
          ...(guardHit.rule.assetId !== undefined ? { assetId: guardHit.rule.assetId } : {}),
          timestamp: ctx.nowMs,
        },
        ctx.dbPath,
      );
    }
    return {
      decision: 'deny',
      command,
      source: 'command_guard',
      policyRuleSources: ['command_guard'],
      ruleId: guardHit.rule.id,
      ...(guardHit.rule.assetId !== undefined ? { assetId: guardHit.rule.assetId } : {}),
      reason,
      rawReason: guardHit.rule.reason,
      matchedRule: guardHit.rule,
    };
  }

  const headlessGitEnabled =
    options.checkHeadlessGit === true &&
    isHeadlessGitGuardEnabledSync(ctx.homeDir, ctx.guardConfigPath);
  const headlessGitMatch = headlessGitEnabled ? matchHeadlessGitWriteGuard(command) : undefined;
  const headlessGitPushHit = headlessGitMatch?.kind === 'git_push';

  const dangerousGuardEnabled =
    options.checkDangerousCommand === true &&
    !isDangerousExcluded &&
    (ctx.dangerousCommandGuardEnabled ??
      isDangerousCommandGuardEnabledSync({
        ...(ctx.homeDir === undefined ? {} : { homeDir: ctx.homeDir }),
        ...(ctx.guardConfigPath === undefined ? {} : { configPath: ctx.guardConfigPath }),
        ...(ctx.env === undefined ? {} : { env: ctx.env }),
      }));
  const dangerousGuardHit =
    dangerousGuardEnabled &&
    shouldPromptDangerousCommand(command, ctx.rawCwd || ctx.canonicalProjectRoot);

  const gitPushReleaseEnabled =
    options.checkDangerousCommand === true &&
    !isGitPushReleaseExcluded &&
    (ctx.gitPushAndReleaseGuardEnabled ??
      isGitPushAndReleaseGuardEnabledSync({
        ...(ctx.homeDir === undefined ? {} : { homeDir: ctx.homeDir }),
        ...(ctx.guardConfigPath === undefined ? {} : { configPath: ctx.guardConfigPath }),
        ...(ctx.env === undefined ? {} : { env: ctx.env }),
      }));
  const gitPushReleaseHit = gitPushReleaseEnabled
    ? matchGitPushOrReleaseCommand(command)
    : undefined;

  const commandGuardConfirm = guardHit !== undefined && guardHit.rule.action === 'confirm';
  const looksLikeGitPush = /\bgit\b[\s\S]*\bpush\b/iu.test(command);
  const gitPushReleasePushHit =
    gitPushReleaseHit?.kind === 'git_push' ||
    gitPushReleaseHit?.kind === 'merge_master' ||
    (gitPushReleaseHit !== undefined && looksLikeGitPush);
  const pushGateApplies =
    headlessGitPushHit ||
    gitPushReleasePushHit ||
    (dangerousGuardHit && looksLikeGitPush) ||
    (commandGuardConfirm && looksLikeGitPush);

  const inlineMutation = pushGateApplies ? matchPrePushInlineMutationCommand(command) : undefined;
  const prePushInlineMutation = pushGateApplies
    ? inlineMutation !== undefined
      ? {
          matched: true,
          kind: inlineMutation.matchedKind,
          summary: inlineMutation.summary,
        }
      : {
          matched: false,
          kind: 'none',
          summary: '',
        }
    : undefined;

  // 安全铁律：一旦命中推送前内联改文件，必须在任何 confirm（commandGuards/dangerous/headless/git_push_release）之前无条件硬阻断
  if (inlineMutation !== undefined) {
    const primarySource: CommandPreToolGuardSource = headlessGitPushHit
      ? 'headless_git'
      : gitPushReleasePushHit
        ? 'git_push_release'
        : dangerousGuardHit
          ? 'dangerous_command'
          : 'command_guard';
    if (options.recordPolicyHitOnDeny !== false) {
      recordPolicyHitBestEffort(
        {
          agent: ctx.agent,
          ...(ctx.projectKey === undefined ? {} : { projectKey: ctx.projectKey }),
          ruleId: PRE_PUSH_INLINE_MUTATION_RULE_ID,
          ruleKind: 'security_guard',
          decision: 'deny',
          toolName: ctx.toolName || 'shell',
          target: command,
          timestamp: ctx.nowMs,
        },
        ctx.dbPath,
      );
    }
    return {
      decision: 'deny',
      command,
      source: primarySource,
      ruleId: PRE_PUSH_INLINE_MUTATION_RULE_ID,
      reason: inlineMutation.reason,
      rawReason: inlineMutation.reason,
      ...(prePushInlineMutation === undefined ? {} : { prePushInlineMutation }),
    };
  }

  const matchedConfirms: Array<{
    readonly source: CommandPreToolGuardSource;
    readonly ruleId: string;
    readonly assetId?: string;
    readonly reason: string;
    readonly rawReason: string;
    readonly matchedRule?: CommandGuardRule;
  }> = [];

  if (commandGuardConfirm && guardHit !== undefined) {
    matchedConfirms.push({
      source: 'command_guard',
      ruleId: guardHit.rule.id,
      ...(guardHit.rule.assetId !== undefined ? { assetId: guardHit.rule.assetId } : {}),
      reason: formatCommandGuardReason(guardHit.rule, 'confirm'),
      rawReason: guardHit.rule.reason,
      matchedRule: guardHit.rule,
    });
  }
  if (headlessGitPushHit && headlessGitMatch !== undefined) {
    matchedConfirms.push({
      source: 'headless_git',
      ruleId: HEADLESS_GIT_RULE_LABEL,
      reason: headlessGitMatch.reason,
      rawReason: headlessGitMatch.reason,
    });
  }
  if (dangerousGuardHit) {
    matchedConfirms.push({
      source: 'dangerous_command',
      ruleId: DANGEROUS_COMMAND_RULE_LABEL,
      reason: DANGEROUS_COMMAND_REASON,
      rawReason: DANGEROUS_COMMAND_REASON,
    });
  }
  if (gitPushReleaseHit !== undefined) {
    matchedConfirms.push({
      source: 'git_push_release',
      ruleId: GIT_PUSH_RELEASE_RULE_LABEL,
      reason: gitPushReleaseHit.reason,
      rawReason: gitPushReleaseHit.reason,
    });
  }

  if (matchedConfirms.length > 0) {
    matchedConfirms.sort(
      (a, b) =>
        policyRuleSourceRank(a.source) - policyRuleSourceRank(b.source) ||
        a.source.localeCompare(b.source),
    );
    const primary = matchedConfirms[0]!;
    const policyRuleSources = sortPolicyRuleSources(matchedConfirms.map((c) => c.source));
    const commandGuardRule = guardHit?.rule.action === 'confirm' ? guardHit.rule : undefined;
    return {
      decision: 'confirm',
      command,
      source: primary.source,
      policyRuleSources,
      ruleId: primary.ruleId,
      ...(primary.assetId !== undefined ? { assetId: primary.assetId } : {}),
      reason: primary.reason,
      rawReason: primary.rawReason,
      ...(primary.matchedRule !== undefined
        ? { matchedRule: primary.matchedRule }
        : commandGuardRule !== undefined
          ? { matchedRule: commandGuardRule }
          : {}),
      ...(prePushInlineMutation === undefined ? {} : { prePushInlineMutation }),
    };
  }

  return {
    decision: 'allow',
    command,
    ...(prePushInlineMutation === undefined ? {} : { prePushInlineMutation }),
  };
}

function collectDedupedContexts(parts: readonly string[]): readonly string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const part of parts) {
    const trimmed = part.trim();
    if (trimmed.length === 0 || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

function evaluateStage4SkillRuntime(
  ctx: UnifiedHookContext,
  options: UnifiedPreToolPipelineOptions,
): SkillRuntimePreToolGuardResult {
  const rawSkillToolName = options.skillToolName ?? ctx.toolName;
  const rawSkillToolInput = options.skillToolInput ?? ctx.toolInput;
  const skillCwd = ctx.canonicalProjectRoot.length > 0 ? ctx.canonicalProjectRoot : ctx.rawCwd;

  let effectiveToolName = rawSkillToolName;
  let effectiveToolInput = rawSkillToolInput;
  if (
    isFileMutationToolName(rawSkillToolName) &&
    ctx.rawCwd.length > 0 &&
    ctx.canonicalProjectRoot.length > 0 &&
    ctx.rawCwd !== ctx.canonicalProjectRoot
  ) {
    const mutated = extractMutatedFilesFromToolInput(
      rawSkillToolName,
      rawSkillToolInput,
      ctx.rawCwd,
    );
    if (mutated.length > 0) {
      effectiveToolName = 'mcp_agy-fast_fast_apply_edits';
      effectiveToolInput = { edits: mutated.map((entry) => ({ path: entry.path })) };
    }
  }

  return evaluateSkillRuntimePreToolGuard({
    agent: ctx.agent,
    sessionId: ctx.sessionId,
    cwd: skillCwd,
    toolName: effectiveToolName,
    toolInput: effectiveToolInput,
    ...(ctx.command === undefined ? {} : { commandOverride: ctx.command }),
    ...(options.deferSkillBypassAudit === undefined
      ? {}
      : { deferBypassAudit: options.deferSkillBypassAudit }),
    deferMutationMark: true,
    nowMs: ctx.nowMs,
    ...(ctx.homeDir === undefined ? {} : { homeDir: ctx.homeDir }),
    ...(ctx.vigilRoot === undefined ? {} : { vigilRoot: ctx.vigilRoot }),
    ...(ctx.guardStateDir === undefined ? {} : { guardStateDir: ctx.guardStateDir }),
    ...(ctx.dbPath === undefined ? {} : { policyDbPath: ctx.dbPath }),
  });
}

export function evaluateEfficiencyGuardForContext(
  ctx: UnifiedHookContext,
): EfficiencyPreToolGuardResult {
  return evaluateEfficiencyPreToolGuard({
    agent: ctx.agent,
    sessionId: ctx.sessionId,
    cwd: ctx.rawCwd,
    toolName: ctx.toolName,
    toolInput: ctx.toolInput,
    ...(ctx.command === undefined ? {} : { commandOverride: ctx.command }),
    nowMs: ctx.nowMs,
    ...(ctx.homeDir === undefined ? {} : { homeDir: ctx.homeDir }),
    ...(ctx.guardConfigPath === undefined ? {} : { guardConfigPath: ctx.guardConfigPath }),
    ...(ctx.guardStateDir === undefined ? {} : { guardStateDir: ctx.guardStateDir }),
    ...(ctx.dbPath === undefined ? {} : { policyDbPath: ctx.dbPath }),
    ...(ctx.preventRepeatLargeReadEnabled === undefined
      ? {}
      : { preventRepeatLargeReadEnabled: ctx.preventRepeatLargeReadEnabled }),
    ...(ctx.preventRunawayCommandEnabled === undefined
      ? {}
      : { preventRunawayCommandEnabled: ctx.preventRunawayCommandEnabled }),
    ...(ctx.preventInteractiveHangEnabled === undefined
      ? {}
      : { preventInteractiveHangEnabled: ctx.preventInteractiveHangEnabled }),
  });
}

/**
 * 统一 PreToolUse 4 阶段确定性裁决管线：
 * - Stage 1：codeRules（red 立即阻断；warn 汇总上下文并继续）
 * - Stage 2：file-hints（'sync' 直接消费，'skip' 交给两段式宿主）
 * - Stage 3：commandGuards（deny 立即阻断；confirm 入队确认项且绝不早退跳过 Stage 4）
 * - Stage 4：skill-gate / 轻推（只要未被前置 red/deny 物理阻断，必然执行）
 */
function extractToolInputFileTargets(toolInput: unknown): string | undefined {
  if (typeof toolInput !== 'object' || toolInput === null) return undefined;
  const obj = toolInput as Record<string, unknown>;
  const paths: string[] = [];
  const pushPath = (value: unknown): void => {
    if (typeof value === 'string') {
      const trimmed = value.trim();
      if (trimmed.length > 0 && !paths.includes(trimmed)) {
        paths.push(trimmed);
      }
    }
  };
  for (const key of ['file_path', 'filePath', 'path', 'Path', 'TargetFile', 'target_file']) {
    pushPath(obj[key]);
  }
  if (Array.isArray(obj['edits'])) {
    for (const entry of obj['edits']) {
      if (typeof entry === 'object' && entry !== null) {
        const rec = entry as Record<string, unknown>;
        pushPath(rec['path'] ?? rec['file_path'] ?? rec['filePath']);
      }
    }
  }
  if (paths.length === 0) return undefined;
  const head = paths.slice(0, 3).join('、');
  return paths.length > 3 ? `${head} 等 ${String(paths.length)} 个文件` : head;
}

export function runUnifiedPreToolPipeline(
  input: UnifiedHookContextInput,
  options: UnifiedPreToolPipelineOptions = {},
): UnifiedPreToolPipelineResult {
  const ctx = resolveUnifiedHookContext(input);
  const rawContexts: string[] = [];
  const pendingConfirmations: UnifiedPendingConfirmation[] = [];
  const sandboxEscapeRequested = isSandboxEscapeToolInput(ctx.toolInput);

  const attachSafetyFlags = (
    res: UnifiedPreToolPipelineResult,
  ): UnifiedPreToolPipelineResult => {
    const confirmRequiresCheckpoint = res.pendingConfirmations.some(
      (item) => 'requiresSafetyCheckpoint' in item && item.requiresSafetyCheckpoint === true,
    );
    const requiresSafetyCheckpoint =
      sandboxEscapeRequested ||
      res.requiresSafetyCheckpoint === true ||
      confirmRequiresCheckpoint;
    return {
      ...res,
      ...(sandboxEscapeRequested ? { sandboxEscapeRequested: true } : {}),
      ...(requiresSafetyCheckpoint ? { requiresSafetyCheckpoint: true } : {}),
    };
  };

  const finalize = (result: UnifiedPreToolPipelineResult): UnifiedPreToolPipelineResult => {
    let finalResult = result;
    try {
      const immuneResult = runImmuneShadowPreToolHook({
        agent: ctx.agent,
        sessionId: ctx.sessionId,
        cwd: ctx.canonicalProjectRoot.length > 0 ? ctx.canonicalProjectRoot : ctx.rawCwd,
        ...(ctx.projectKey === undefined ? {} : { projectKey: ctx.projectKey }),
        toolName: options.codeRuleToolName ?? ctx.toolName,
        toolInput: options.codeRuleToolInput ?? ctx.toolInput,
        ...(ctx.command === undefined ? {} : { commandOverride: ctx.command }),
        nowMs: ctx.nowMs,
        ...(ctx.homeDir === undefined ? {} : { homeDir: ctx.homeDir }),
        ...(ctx.guardStateDir === undefined ? {} : { guardStateDir: ctx.guardStateDir }),
        ...(ctx.guardConfigPath === undefined ? {} : { guardConfigPath: ctx.guardConfigPath }),
        ...(ctx.dbPath === undefined ? {} : { dbPath: ctx.dbPath }),
        ...(result.decision === 'deny' ? { skipPendingStopRecording: true } : {}),
      });

      // 显式用户规则（deny / confirm）永远优先于免疫软拦截，绝不降级；
      // 但若免疫护栏同时命中 confirm，将其并入 policyRuleSources 防止 always_allow 误豁免。
      if (result.decision === 'allow' && immuneResult.softBlock !== undefined) {
        const sb = immuneResult.softBlock;
        if (sb.action === 'deny') {
          finalResult = {
            ...result,
            decision: 'deny',
            blockReason: sb.feedbackPrompt,
            denyRuleId: sb.ruleId,
            denySource: 'immune_guard',
            denyTarget: ctx.command ?? ctx.toolName,
            immuneSoftBlock: sb,
          };
        } else if (sb.action === 'confirm') {
          const isShellCommand = ctx.command !== undefined && ctx.command.trim().length > 0;
          const fallbackFileTarget =
            sb.displayTarget ??
            (sb.affectedFiles !== undefined && sb.affectedFiles.length > 0
              ? sb.affectedFiles.slice(0, 3).join('、')
              : extractToolInputFileTargets(ctx.toolInput));
          const immuneCmd = isShellCommand
            ? ctx.command!
            : (fallbackFileTarget ?? ctx.toolName);
          const immuneSpans = isShellCommand
            ? computeApprovalCommandHighlightSpans(immuneCmd, {
                kind: 'immune_guard',
              })
            : [];
          finalResult = {
            ...result,
            decision: 'confirm',
            pendingConfirmations: [
              ...result.pendingConfirmations,
              {
                kind: 'immune_guard',
                ruleId: sb.ruleId,
                reason: sb.reason,
                rawReason: sb.reason,
                feedbackPrompt: sb.feedbackPrompt,
                command: immuneCmd,
                traceId: sb.traceId,
                requiresSafetyCheckpoint: sb.requiresSafetyCheckpoint,
                policyRuleSources: ['immune_guard'],
                ...(immuneSpans.length > 0 ? { matchedCommandSpans: immuneSpans } : {}),
              },
            ],
            immuneSoftBlock: sb,
            ...(sb.requiresSafetyCheckpoint ? { requiresSafetyCheckpoint: true } : {}),
          };
        }
      } else if (
        result.decision === 'confirm' &&
        immuneResult.softBlock !== undefined &&
        immuneResult.softBlock.action !== 'stop_block'
      ) {
        const mergedPending = result.pendingConfirmations.map((item) => {
          if (item.kind === 'skill_gate') return item;
          const existing =
            'policyRuleSources' in item && item.policyRuleSources !== undefined
              ? item.policyRuleSources
              : [item.kind];
          return {
            ...item,
            policyRuleSources: sortPolicyRuleSources([...existing, 'immune_guard']),
          };
        });
        finalResult = {
          ...result,
          pendingConfirmations: mergedPending,
        };
      }
    } catch {
      /* fail-open */
    }

    if (finalResult.decision === 'confirm' && finalResult.pendingConfirmations.length > 1) {
      const commandSources = sortPolicyRuleSources(
        finalResult.pendingConfirmations.flatMap((item) =>
          item.kind === 'skill_gate'
            ? []
            : 'policyRuleSources' in item && item.policyRuleSources !== undefined
              ? item.policyRuleSources
              : [item.kind],
        ),
      );
      if (commandSources.length > 0) {
        finalResult = {
          ...finalResult,
          pendingConfirmations: finalResult.pendingConfirmations.map((item) =>
            item.kind === 'skill_gate'
              ? item
              : {
                  ...item,
                  policyRuleSources: commandSources,
                },
          ),
        };
      }
    }

    if (finalResult.decision === 'allow') {
      if (
        (options.fileHintsMode ?? 'sync') === 'sync' &&
        finalResult.stage2FileHints.matched &&
        finalResult.stage2FileHints.matchedRules.length > 0
      ) {
        markFileHintsDeliveredSync({
          agent: ctx.agent,
          sessionId: ctx.sessionId,
          cwd: ctx.rawCwd,
          toolName: options.fileHintToolName ?? ctx.toolName,
          matchedRules: finalResult.stage2FileHints.matchedRules,
          nowMs: ctx.nowMs,
          ...(ctx.homeDir === undefined ? {} : { homeDir: ctx.homeDir }),
          ...(ctx.vigilRoot === undefined ? {} : { vigilRoot: ctx.vigilRoot }),
          ...(ctx.guardStateDir === undefined ? {} : { guardStateDir: ctx.guardStateDir }),
          ...(ctx.dbPath === undefined ? {} : { policyDbPath: ctx.dbPath }),
        });
      }

      const rawSkillToolName = options.skillToolName ?? ctx.toolName;
      const rawSkillToolInput = options.skillToolInput ?? ctx.toolInput;
      const effectiveCwd =
        ctx.canonicalProjectRoot.length > 0 ? ctx.canonicalProjectRoot : ctx.rawCwd;
      if (effectiveCwd.length > 0 && isFileMutationToolName(rawSkillToolName)) {
        const mutated = extractMutatedFilesFromToolInput(
          rawSkillToolName,
          rawSkillToolInput,
          ctx.rawCwd.length > 0 ? ctx.rawCwd : effectiveCwd,
        );
        if (mutated.length > 0) {
          recordSkillRuntimeFileMutation({
            sessionId: ctx.sessionId,
            cwd: effectiveCwd,
            filePaths: mutated.map((entry) => entry.path),
            nowMs: ctx.nowMs,
            ...(ctx.homeDir === undefined ? {} : { homeDir: ctx.homeDir }),
            ...(ctx.vigilRoot === undefined ? {} : { vigilRoot: ctx.vigilRoot }),
            ...(ctx.guardStateDir === undefined ? {} : { guardStateDir: ctx.guardStateDir }),
          });
        }
      }
    }

    return attachSafetyFlags(finalResult);
  };

  // Stage 1: 文件变更 codeRules 评估
  const codeRuleToolName = options.codeRuleToolName ?? ctx.toolName;
  const codeRuleToolInput = options.codeRuleToolInput ?? ctx.toolInput;
  const stage1CodeRules = evaluateFileMutationPreToolGuard({
    cwd: ctx.rawCwd,
    toolName: codeRuleToolName,
    toolInput: codeRuleToolInput,
    ...(ctx.command === undefined ? {} : { command: ctx.command }),
    agent: ctx.agent,
    dbPath: options.deferCodeRuleWarnAudit === true ? DEFER_AUDIT_SENTINEL_DB_PATH : ctx.dbPath,
    ...(ctx.policy === undefined ? {} : { policy: ctx.policy }),
    ...(ctx.globalPolicyPath === undefined ? {} : { globalPolicyPath: ctx.globalPolicyPath }),
    ...(ctx.homeDir === undefined ? {} : { homeDir: ctx.homeDir }),
    ...(ctx.vigilRoot === undefined ? {} : { vigilRoot: ctx.vigilRoot }),
  });

  if (stage1CodeRules.decision === 'deny') {
    const primaryViolation = stage1CodeRules.violations[0];
    const blockReason =
      stage1CodeRules.reason ?? primaryViolation?.reason ?? '命中代码红线拦截';
    if (options.deferCodeRuleWarnAudit === true && primaryViolation !== undefined) {
      recordPolicyHitBestEffort(
        {
          agent: ctx.agent,
          ...(ctx.projectKey === undefined ? {} : { projectKey: ctx.projectKey }),
          ruleId: primaryViolation.ruleId,
          ruleKind: 'code_rule',
          decision: 'deny',
          toolName: codeRuleToolName,
          ...(primaryViolation.filePath !== undefined
            ? { target: primaryViolation.filePath }
            : {}),
          ...(primaryViolation.assetId !== undefined ? { assetId: primaryViolation.assetId } : {}),
          timestamp: ctx.nowMs,
        },
        ctx.dbPath,
      );
    }
    return finalize({
      context: ctx,
      decision: 'deny',
      blockReason,
      denyRuleId: primaryViolation?.ruleId ?? 'code-rule',
      denySource: 'code_rule',
      denyTarget: primaryViolation?.filePath ?? ctx.toolName,
      stage1CodeRules,
      stage2FileHints: UNMATCHED_FILE_HINT,
      stage3CommandGuards: ALLOW_COMMAND_GUARD,
      stage4SkillRuntime: ALLOW_SKILL_RUNTIME,
      efficiencyGuard: ALLOW_EFFICIENCY,
      pendingConfirmations: [],
      additionalContexts: [],
    });
  }

  if (stage1CodeRules.decision === 'warn' && stage1CodeRules.additionalContext !== undefined) {
    rawContexts.push(stage1CodeRules.additionalContext);
  }

  // Stage 1.5: 硬编码密钥写入安全门禁（紧随 codeRules 之后）
  if (isFileMutationToolName(codeRuleToolName)) {
    const secretWrite = evaluateSecretPreToolGuard({
      agent: ctx.agent,
      cwd: ctx.rawCwd,
      toolName: codeRuleToolName,
      toolInput: codeRuleToolInput,
      ...(ctx.isHeadless === undefined ? {} : { isHeadless: ctx.isHeadless }),
      nowMs: ctx.nowMs,
      ...(ctx.homeDir === undefined ? {} : { homeDir: ctx.homeDir }),
      ...(ctx.guardConfigPath === undefined ? {} : { guardConfigPath: ctx.guardConfigPath }),
      ...(ctx.dbPath === undefined ? {} : { policyDbPath: ctx.dbPath }),
      ...(ctx.secretGuardEnabled === undefined
        ? {}
        : { secretGuardEnabled: ctx.secretGuardEnabled }),
    });
    if (secretWrite.decision === 'deny') {
      const deduped = collectDedupedContexts(rawContexts);
      const merged = combineAdditionalContext(...deduped);
      return finalize({
        context: ctx,
        decision: 'deny',
        blockReason: secretWrite.reason ?? '命中凭据写入安全拦截',
        denyRuleId: secretWrite.ruleId ?? 'secret_write_guard',
        denySource: 'security_guard',
        denyTarget: secretWrite.targetEncoded ?? codeRuleToolName,
        stage1CodeRules,
        stage2FileHints: UNMATCHED_FILE_HINT,
        stage3CommandGuards: ALLOW_COMMAND_GUARD,
        stage4SkillRuntime: ALLOW_SKILL_RUNTIME,
        efficiencyGuard: ALLOW_EFFICIENCY,
        pendingConfirmations: [],
        additionalContexts: deduped,
        ...(merged === undefined ? {} : { mergedAdditionalContext: merged }),
      });
    }
  }

  // Stage 3: 命令 commandGuards 评估（对命令工具先判定 deny/confirm，防止后续阶段在已拦截命令上误消费配额）
  const stage3CommandGuards = evaluateCommandPreToolGuard(ctx, {
    ...(options.checkHeadlessGit === undefined ? {} : { checkHeadlessGit: options.checkHeadlessGit }),
    ...(options.checkDangerousCommand === undefined
      ? {}
      : { checkDangerousCommand: options.checkDangerousCommand }),
    recordPolicyHitOnDeny: true,
  });

  if (stage3CommandGuards.decision === 'deny') {
    const deduped = collectDedupedContexts(rawContexts);
    const merged = combineAdditionalContext(...deduped);
    return finalize({
      context: ctx,
      decision: 'deny',
      blockReason: stage3CommandGuards.reason ?? '命中命令安全拦截',
      denyRuleId: stage3CommandGuards.ruleId ?? 'command_guard',
      denySource:
        stage3CommandGuards.ruleId === PRE_PUSH_INLINE_MUTATION_RULE_ID
          ? 'security_guard'
          : 'command_guard',
      denyTarget: ctx.command ?? ctx.toolName,
      stage1CodeRules,
      stage2FileHints: UNMATCHED_FILE_HINT,
      stage3CommandGuards,
      stage4SkillRuntime: ALLOW_SKILL_RUNTIME,
      efficiencyGuard: ALLOW_EFFICIENCY,
      pendingConfirmations: [],
      additionalContexts: deduped,
      ...(merged === undefined ? {} : { mergedAdditionalContext: merged }),
    });
  }

  if (stage3CommandGuards.decision === 'confirm') {
    const cmdText = stage3CommandGuards.command ?? ctx.command;
    const isDestructiveGit =
      (stage3CommandGuards.source === 'dangerous_command' ||
        stage3CommandGuards.source === 'command_guard') &&
      cmdText !== undefined &&
      isDestructiveGitWorktreeCommand(cmdText);
    const kind = stage3CommandGuards.source ?? 'command_guard';
    const commandForHighlight = cmdText ?? ctx.toolName;
    const matchedCommandSpans = computeApprovalCommandHighlightSpans(commandForHighlight, {
      ...(stage3CommandGuards.matchedRule?.pattern === undefined
        ? {}
        : { rulePattern: stage3CommandGuards.matchedRule.pattern }),
      kind,
    });
    pendingConfirmations.push({
      kind,
      ruleId: stage3CommandGuards.ruleId ?? 'command_guard',
      ...(stage3CommandGuards.assetId === undefined ? {} : { assetId: stage3CommandGuards.assetId }),
      reason: stage3CommandGuards.reason ?? '命令需要安全确认',
      rawReason: stage3CommandGuards.rawReason ?? stage3CommandGuards.reason ?? '命令需要安全确认',
      command: commandForHighlight,
      ...(stage3CommandGuards.matchedRule === undefined
        ? {}
        : { matchedRule: stage3CommandGuards.matchedRule }),
      ...(isDestructiveGit ? { requiresSafetyCheckpoint: true } : {}),
      policyRuleSources: stage3CommandGuards.policyRuleSources ?? [kind],
      ...(matchedCommandSpans.length > 0 ? { matchedCommandSpans } : {}),
      ...(stage3CommandGuards.prePushInlineMutation === undefined
        ? {}
        : { prePushInlineMutation: stage3CommandGuards.prePushInlineMutation }),
    });
  } else if (
    stage3CommandGuards.decision === 'warn' &&
    stage3CommandGuards.additionalContext !== undefined
  ) {
    rawContexts.push(stage3CommandGuards.additionalContext);
  }

  // Stage 3 凭据外发门禁（Shell 命令）
  if (!isFileMutationToolName(codeRuleToolName) || ctx.command !== undefined) {
    const secretExfil = evaluateSecretPreToolGuard({
      agent: ctx.agent,
      cwd: ctx.rawCwd,
      toolName: ctx.toolName,
      toolInput: ctx.toolInput,
      ...(ctx.command === undefined ? {} : { commandOverride: ctx.command }),
      ...(ctx.isHeadless === undefined ? {} : { isHeadless: ctx.isHeadless }),
      nowMs: ctx.nowMs,
      ...(ctx.homeDir === undefined ? {} : { homeDir: ctx.homeDir }),
      ...(ctx.guardConfigPath === undefined ? {} : { guardConfigPath: ctx.guardConfigPath }),
      ...(ctx.dbPath === undefined ? {} : { policyDbPath: ctx.dbPath }),
      ...(ctx.secretGuardEnabled === undefined
        ? {}
        : { secretGuardEnabled: ctx.secretGuardEnabled }),
    });
    if (secretExfil.decision === 'deny') {
      const deduped = collectDedupedContexts(rawContexts);
      const merged = combineAdditionalContext(...deduped);
      return finalize({
        context: ctx,
        decision: 'deny',
        blockReason: secretExfil.reason ?? '命中凭据外发安全拦截',
        denyRuleId: secretExfil.ruleId ?? 'secret_exfil_guard',
        denySource: 'security_guard',
        denyTarget: secretExfil.targetEncoded ?? ctx.command ?? ctx.toolName,
        stage1CodeRules,
        stage2FileHints: UNMATCHED_FILE_HINT,
        stage3CommandGuards,
        stage4SkillRuntime: ALLOW_SKILL_RUNTIME,
        efficiencyGuard: ALLOW_EFFICIENCY,
        pendingConfirmations: [],
        additionalContexts: deduped,
        ...(merged === undefined ? {} : { mergedAdditionalContext: merged }),
      });
    }
    if (secretExfil.decision === 'confirm') {
      const confirmReason =
        secretExfil.reason ?? '检测到敏感凭据读取或外发命令，请确认是否继续执行。';
      const exfilCmd = ctx.command ?? secretExfil.targetEncoded ?? ctx.toolName;
      const exfilSpans = computeApprovalCommandHighlightSpans(exfilCmd, {
        kind: 'security_guard',
      });
      pendingConfirmations.push({
        kind: 'security_guard',
        ruleId: secretExfil.ruleId ?? 'secret_exfil_guard',
        reason: confirmReason,
        rawReason: confirmReason,
        command: exfilCmd,
        requiresSafetyCheckpoint: false,
        policyRuleSources: ['security_guard'],
        ...(exfilSpans.length > 0 ? { matchedCommandSpans: exfilSpans } : {}),
        ...(stage3CommandGuards.prePushInlineMutation === undefined
          ? {}
          : { prePushInlineMutation: stage3CommandGuards.prePushInlineMutation }),
      });
    }
  }

  // Stage 3 并发工作区踩踏 & 未跟踪敏感文件盲扫暂存保护
  const worktreeClobber = evaluateWorktreeClobberPreToolGuard({
    agent: ctx.agent,
    sessionId: ctx.sessionId,
    cwd: ctx.rawCwd.length > 0 ? ctx.rawCwd : ctx.canonicalProjectRoot,
    toolName: ctx.toolName,
    toolInput: ctx.toolInput,
    ...(ctx.command === undefined ? {} : { commandOverride: ctx.command }),
    nowMs: ctx.nowMs,
    ...(ctx.homeDir === undefined ? {} : { homeDir: ctx.homeDir }),
    ...(ctx.guardConfigPath === undefined ? {} : { guardConfigPath: ctx.guardConfigPath }),
    ...(ctx.guardStateDir === undefined ? {} : { guardStateDir: ctx.guardStateDir }),
    ...(ctx.dbPath === undefined ? {} : { policyDbPath: ctx.dbPath }),
    ...(ctx.runtimeGuardrailHintsEnabled === undefined
      ? {}
      : { runtimeGuardrailHintsEnabled: ctx.runtimeGuardrailHintsEnabled }),
  });
  if (worktreeClobber.decision === 'deny') {
    const deduped = collectDedupedContexts(rawContexts);
    const merged = combineAdditionalContext(...deduped);
    return finalize({
      context: ctx,
      decision: 'deny',
      blockReason: worktreeClobber.reason ?? '命中并发工作区保护拦截',
      denyRuleId: worktreeClobber.ruleId ?? 'worktree_clobber_guard',
      denySource: 'worktree_clobber',
      denyTarget: worktreeClobber.targetEncoded ?? ctx.command ?? ctx.toolName,
      stage1CodeRules,
      stage2FileHints: UNMATCHED_FILE_HINT,
      stage3CommandGuards,
      stage4SkillRuntime: ALLOW_SKILL_RUNTIME,
      efficiencyGuard: ALLOW_EFFICIENCY,
      pendingConfirmations: [],
      additionalContexts: deduped,
      ...(merged === undefined ? {} : { mergedAdditionalContext: merged }),
    });
  }

  // 脱沙箱执行请求：若开启高危命令守卫且尚未有确认项，入队安全确认并触发自动快照
  if (sandboxEscapeRequested && pendingConfirmations.length === 0) {
    const dangerousGuardEnabled =
      ctx.dangerousCommandGuardEnabled ??
      isDangerousCommandGuardEnabledSync({
        ...(ctx.homeDir === undefined ? {} : { homeDir: ctx.homeDir }),
        ...(ctx.guardConfigPath === undefined ? {} : { configPath: ctx.guardConfigPath }),
        ...(ctx.env === undefined ? {} : { env: ctx.env }),
      });
    if (dangerousGuardEnabled) {
      const escapeReason =
        ctx.isHeadless === true
          ? '后台任务请求绕过沙箱执行命令，已自动触发安全快照，请人工确认'
          : '请求绕过沙箱执行命令，已自动触发安全快照，请人工确认';
      const escapeCmd = ctx.command ?? ctx.toolName;
      const escapeSpans = computeApprovalCommandHighlightSpans(escapeCmd, {
        kind: 'dangerous_command',
      });
      pendingConfirmations.push({
        kind: 'dangerous_command',
        ruleId: DANGEROUS_COMMAND_RULE_LABEL,
        reason: escapeReason,
        rawReason: escapeReason,
        command: escapeCmd,
        requiresSafetyCheckpoint: true,
        policyRuleSources: ['dangerous_command'],
        ...(escapeSpans.length > 0 ? { matchedCommandSpans: escapeSpans } : {}),
        ...(stage3CommandGuards.prePushInlineMutation === undefined
          ? {}
          : { prePushInlineMutation: stage3CommandGuards.prePushInlineMutation }),
      });
    }
  }

  // 效率守卫（即使命中 commandGuards confirm 也必须执行，阻止失控搜索 / 报错死循环硬阻断）
  let efficiencyGuard = ALLOW_EFFICIENCY;
  if (options.evaluateEfficiency !== false) {
    efficiencyGuard = evaluateEfficiencyGuardForContext(ctx);
    if (efficiencyGuard.decision === 'deny' && efficiencyGuard.reason !== undefined) {
      const deduped = collectDedupedContexts(rawContexts);
      const merged = combineAdditionalContext(...deduped);
      return finalize({
        context: ctx,
        decision: 'deny',
        blockReason: efficiencyGuard.reason,
        denyRuleId: efficiencyGuard.ruleId ?? 'efficiency_guard',
        denySource: 'efficiency_guard',
        denyTarget: efficiencyGuard.targetEncoded ?? ctx.command ?? ctx.toolName,
        stage1CodeRules,
        stage2FileHints: UNMATCHED_FILE_HINT,
        stage3CommandGuards,
        stage4SkillRuntime: ALLOW_SKILL_RUNTIME,
        efficiencyGuard,
        pendingConfirmations: [],
        additionalContexts: deduped,
        ...(merged === undefined ? {} : { mergedAdditionalContext: merged }),
      });
    }
  }

  // Stage 2: 文件触达 file-hints 递纸条评估
  const fileHintsMode = options.fileHintsMode ?? 'sync';
  const stage2FileHints =
    fileHintsMode === 'sync'
      ? evaluateFileHintPreToolGuard({
          agent: ctx.agent,
          sessionId: ctx.sessionId,
          cwd: ctx.rawCwd,
          toolName: options.fileHintToolName ?? ctx.toolName,
          toolInput: ctx.toolInput,
          nowMs: ctx.nowMs,
          ...(ctx.homeDir === undefined ? {} : { homeDir: ctx.homeDir }),
          ...(ctx.vigilRoot === undefined ? {} : { vigilRoot: ctx.vigilRoot }),
          ...(ctx.guardConfigPath === undefined ? {} : { guardConfigPath: ctx.guardConfigPath }),
          ...(ctx.guardStateDir === undefined ? {} : { guardStateDir: ctx.guardStateDir }),
          ...(ctx.dbPath === undefined ? {} : { policyDbPath: ctx.dbPath }),
          deferMarkDelivered: true,
        })
      : UNMATCHED_FILE_HINT;

  if (stage2FileHints.additionalContext !== undefined) {
    rawContexts.push(stage2FileHints.additionalContext);
  }

  // Stage 4: 技能交付门禁 skill-gate / JIT 轻推（结构性保证永不因 Stage 3 confirm/allow 早退跳过）
  const stage4SkillRuntime = evaluateStage4SkillRuntime(ctx, options);
  if (stage4SkillRuntime.decision === 'confirm') {
    pendingConfirmations.push({
      kind: 'skill_gate',
      ruleId: stage4SkillRuntime.ruleId ?? 'skill-gate',
      ...(stage4SkillRuntime.assetId === undefined ? {} : { assetId: stage4SkillRuntime.assetId }),
      reason: stage4SkillRuntime.reason ?? '提交前缺验证，请在灵动岛确认是否继续执行。',
      command: ctx.command ?? ctx.toolName,
      ...(stage4SkillRuntime.skillSlug === undefined
        ? {}
        : { skillSlug: stage4SkillRuntime.skillSlug }),
      ...(stage4SkillRuntime.skillTitle === undefined
        ? {}
        : { skillTitle: stage4SkillRuntime.skillTitle }),
      ...(stage4SkillRuntime.runCommand === undefined
        ? {}
        : { runCommand: stage4SkillRuntime.runCommand }),
      ...(stage4SkillRuntime.matchedFiles === undefined
        ? {}
        : { matchedFiles: stage4SkillRuntime.matchedFiles }),
    });
  } else if (stage4SkillRuntime.additionalContext !== undefined) {
    rawContexts.push(stage4SkillRuntime.additionalContext);
  }

  const additionalContexts = collectDedupedContexts(rawContexts);
  const mergedAdditionalContext = combineAdditionalContext(...additionalContexts);
  const decision = pendingConfirmations.length > 0 ? 'confirm' : 'allow';

  return finalize({
    context: ctx,
    decision,
    stage1CodeRules,
    stage2FileHints,
    stage3CommandGuards,
    stage4SkillRuntime,
    efficiencyGuard,
    pendingConfirmations,
    additionalContexts,
    ...(mergedAdditionalContext === undefined ? {} : { mergedAdditionalContext }),
  });
}

/**
 * 统一 PostToolUse 确定性管线：
 * - 命令结果记录（仅 !isError 标记通过，isError 清除旧通过态）；
 * - 文件改动后登记/失效 skill-runtime 状态（!isError 时）；
 * - 两段式宿主（fileHintsMode: 'stage'）暂存文件触达纸条；
 * - 推进 `immune-shadow-hook` 状态机（shell 结果与文件修改重置未改代码计数）。
 */
export function runUnifiedPostToolPipeline(
  input: UnifiedPostToolPipelineInput,
  options: UnifiedPostToolPipelineOptions = {},
): UnifiedPostToolPipelineResult {
  const ctx = resolveUnifiedHookContext(input);
  const effectiveCwd =
    ctx.canonicalProjectRoot.length > 0 ? ctx.canonicalProjectRoot : ctx.rawCwd;

  let skillOutcomeRecorded = false;
  if (effectiveCwd.length > 0) {
    recordSkillRuntimeToolOutcome({
      sessionId: ctx.sessionId,
      cwd: effectiveCwd,
      toolName: ctx.toolName,
      toolInput: ctx.toolInput,
      ...(ctx.command === undefined ? {} : { commandOverride: ctx.command }),
      isError: input.isError,
      nowMs: ctx.nowMs,
      ...(ctx.homeDir === undefined ? {} : { homeDir: ctx.homeDir }),
      ...(ctx.vigilRoot === undefined ? {} : { vigilRoot: ctx.vigilRoot }),
      ...(ctx.guardStateDir === undefined ? {} : { guardStateDir: ctx.guardStateDir }),
    });
    skillOutcomeRecorded = true;
  }

  let fileMutationRecorded = false;
  let mutatedFilePaths: readonly string[] = [];
  if (!input.isError && effectiveCwd.length > 0 && isFileMutationToolName(ctx.toolName)) {
    const mutated = extractMutatedFilesFromToolInput(
      ctx.toolName,
      ctx.toolInput,
      ctx.rawCwd.length > 0 ? ctx.rawCwd : effectiveCwd,
    );
    mutatedFilePaths = mutated.map((entry) => entry.path);
    if (mutatedFilePaths.length > 0) {
      recordSkillRuntimeFileMutation({
        sessionId: ctx.sessionId,
        cwd: effectiveCwd,
        filePaths: mutatedFilePaths,
        nowMs: ctx.nowMs,
        ...(ctx.homeDir === undefined ? {} : { homeDir: ctx.homeDir }),
        ...(ctx.vigilRoot === undefined ? {} : { vigilRoot: ctx.vigilRoot }),
        ...(ctx.guardStateDir === undefined ? {} : { guardStateDir: ctx.guardStateDir }),
      });
      fileMutationRecorded = true;
    }
  }

  let stagedFileHintCount = 0;
  if (options.fileHintsMode === 'stage') {
    const hintToolName = options.fileHintToolName ?? ctx.toolName;
    if (ctx.rawCwd.length > 0 && isFileHintEligibleToolName(hintToolName)) {
      const staged = stageFileHintForNextModelCall({
        agent: ctx.agent,
        sessionId: ctx.sessionId,
        cwd: ctx.rawCwd,
        toolName: hintToolName,
        toolInput: ctx.toolInput,
        nowMs: ctx.nowMs,
        ...(ctx.homeDir === undefined ? {} : { homeDir: ctx.homeDir }),
        ...(ctx.vigilRoot === undefined ? {} : { vigilRoot: ctx.vigilRoot }),
        ...(ctx.guardConfigPath === undefined ? {} : { guardConfigPath: ctx.guardConfigPath }),
        ...(ctx.guardStateDir === undefined ? {} : { guardStateDir: ctx.guardStateDir }),
        ...(ctx.dbPath === undefined ? {} : { policyDbPath: ctx.dbPath }),
      });
      stagedFileHintCount = staged.stagedCount;
    }
  }

  try {
    runImmuneShadowPostToolHook({
      agent: ctx.agent,
      sessionId: ctx.sessionId,
      cwd: effectiveCwd,
      ...(ctx.projectKey === undefined ? {} : { projectKey: ctx.projectKey }),
      toolName: ctx.toolName,
      toolInput: ctx.toolInput,
      ...(ctx.command === undefined ? {} : { commandOverride: ctx.command }),
      isError: input.isError,
      ...(input.errorText === undefined ? {} : { errorText: input.errorText }),
      nowMs: ctx.nowMs,
      ...(ctx.homeDir === undefined ? {} : { homeDir: ctx.homeDir }),
      ...(ctx.guardStateDir === undefined ? {} : { guardStateDir: ctx.guardStateDir }),
      ...(ctx.guardConfigPath === undefined ? {} : { guardConfigPath: ctx.guardConfigPath }),
      ...(ctx.dbPath === undefined ? {} : { dbPath: ctx.dbPath }),
    });
  } catch {
    /* fail-open */
  }

  return {
    context: ctx,
    skillOutcomeRecorded,
    fileMutationRecorded,
    mutatedFilePaths,
    stagedFileHintCount,
  };
}
