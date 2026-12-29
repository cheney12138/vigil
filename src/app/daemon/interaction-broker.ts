import { createHash } from 'node:crypto';

import {
  analyzeApprovalRequest,
  applyApprovalPeerConflicts,
  matchesAllowPattern,
  matchHeadlessGitWriteGuard,
  matchPrePushInlineMutationCommand,
  type ActivePeerMutation,
  type ApprovalAuditOutcome,
  type ApprovalAuditRecord,
  type ApprovalAuditSnapshot,
  type ApprovalDecisionBrief,
  type LifecycleState,
  type SessionAlwaysAllowRuleSummary,
} from '../../domain/index.js';
import {
  extractShellRedirections,
  parseGitCommandTokens,
  parseGitPushDetails,
  splitShellPipeSegments,
  splitShellStatements,
  stripSafeShellHeredocs,
  tokenizeShellSegment,
  unwrapCommandPrefix,
} from '../../domain/shell-command-utils.js';
import type {
  BeaconEventKind,
  InteractionRequest,
  InteractionResponse,
  IpcServerMessage,
  LiveCorrectionEventInput,
} from '../../ports/index.js';
import { matchGitPushOrReleaseCommand } from '../guard-config.js';
import type { ForegroundDeferralDecision } from './foreground-deferral.js';
import { collapse, nonEmpty, type SessionRecord } from './session-helpers.js';

/** 显式超时定时器上下限：太短会在 UI 连上之前就回退，太长不超过 Node 32-bit setTimeout 上限。 */
const MIN_INTERACTION_TTL_MS = 1_000;
const MAX_SAFE_TIMEOUT_MS = 2_147_483_647;

const ORPHAN_DRAIN_EVENT_KINDS: ReadonlySet<BeaconEventKind> = new Set([
  'tool_end',
  'agent_settled',
  'user_prompt_submit',
  'session_end',
]);
const TURN_OR_SESSION_BOUNDARY_KINDS: ReadonlySet<BeaconEventKind> = new Set([
  'user_prompt_submit',
  'agent_settled',
  'session_end',
]);
/** 会话级 always_allow 记忆容量上限（防长期运行进程内存无界增长）。 */
const MAX_ALWAYS_ALLOW_SESSIONS = 128;
const MAX_ALWAYS_ALLOW_RULES_PER_SESSION = 64;
/** 近期决策审计账本环形缓存上限。 */
const MAX_AUDIT_RECORDS = 100;
/** 已放行命令追踪窗口（用于关联随后的 tool_end / action_finished 失败回执）。 */
const APPROVED_EXECUTION_MATCH_TTL_MS = 5 * 60 * 1000;
/** 上次失败回执在重试审批卡上的保留时长（10 分钟内有效，成功一次即清空）。 */
const FAILURE_RECEIPT_TTL_MS = 10 * 60 * 1000;

const OUTPUT_GIT_HOOK_FAILURE_RE =
  /!\s*\[(?:remote\s+)?rejected\]|pre-receive hook declined|hook declined|failed to push some refs|updates were rejected|non-fast-forward|pre-commit hook|commit-msg hook|pre-push hook|husky\s*-|remote:\s*(?:error|\[rejected\]|rejected|fatal|denied)|hook\s+(?:failed|rejected|blocked)|error:\s*failed to push/iu;

interface RecentApprovedExecution {
  readonly sessionId: string;
  readonly toolUseId?: string;
  readonly toolName: string;
  readonly actionLabel: string;
  readonly command?: string;
  readonly approvedAt: number;
}

interface RecentFailureReceipt {
  readonly label: string;
  readonly reason: string;
  readonly ts: number;
}

function classifyApprovedActionLabel(command: string | undefined): string {
  const raw = nonEmpty(command);
  if (raw === undefined) return '命令';
  if (/\bgit(?:\s+-C\s+\S+|\s+-c\s+\S+)*\s+push\b/u.test(raw)) return '推送';
  if (/\bgit(?:\s+-C\s+\S+|\s+-c\s+\S+)*\s+commit\b/u.test(raw)) return '提交';
  if (/\bgit(?:\s+-C\s+\S+|\s+-c\s+\S+)*\s+merge\b|\b(?:gh\s+pr|glab\s+mr)\s+merge\b/u.test(raw)) {
    return '合并';
  }
  return '命令';
}

function clipFailureReason(raw: string | undefined, fallbackActionLabel: string): string {
  const cleaned = (raw ?? '')
    // eslint-disable-next-line no-control-regex
    .replace(/\u001b\[[0-9;]*[a-zA-Z]/gu, '')
    .replace(/\s+/gu, ' ')
    .trim();
  if (cleaned.length === 0) {
    return `被 Git Hook 或远端规则拦截，${fallbackActionLabel}未生效`;
  }
  return cleaned.length > 150 ? `${cleaned.slice(0, 149)}…` : cleaned;
}

const NOISE_FALLBACK_REASONS: ReadonlySet<string> = new Set([
  'superseded',
  'no_ui_subscribers',
  'daemon_stopped',
  'requester_disconnected',
  'client_disconnected',
  'resolved_in_terminal',
  'resolved_externally',
  'daemon_no_handler',
]);

function isNoiseFallbackReason(reason: string | undefined): boolean {
  const trimmed = nonEmpty(reason);
  if (trimmed === undefined) return false;
  if (NOISE_FALLBACK_REASONS.has(trimmed)) return true;
  return trimmed.startsWith('foreground_host:') || trimmed.startsWith('daemon_handler_error:');
}

interface SessionAlwaysAllowEntry {
  readonly ruleKey: string;
  readonly sessionId: string;
  readonly agentType: string;
  readonly projectName: string;
  readonly toolName: string;
  readonly pattern: string;
  readonly displayLabel: string;
  hitCount: number;
  readonly createdAt: number;
}

/** 一条挂起中的交互请求（hook 在阻塞等回答，Daemon 记着怎么收口）。 */
interface PendingInteractionEntry {
  readonly request: InteractionRequest;
  readonly resolve: (response: InteractionResponse) => void;
  readonly deadlineAt: number;
  timer?: ReturnType<typeof setTimeout>;
  /** 该请求临时把哪个会话置成了 `waiting_user`（处理完要恢复现场）。 */
  readonly sessionKey?: string;
  previousLiveState?: LifecycleState;
  previousWaitingPrompt?: string;
  previousIsActive?: boolean;
}

interface InFlightDeferralEntry {
  readonly token: symbol;
  readonly sessionId: string;
  readonly agentId?: string;
  readonly toolUseId?: string;
  readonly toolName?: string;
  readonly kind: InteractionRequest['kind'];
  cancelledReason?: string;
}

function isDisallowedAlwaysAllowSourceValue(source: string | undefined): boolean {
  return source === 'security_guard' || source === 'immune_guard';
}

function hasDisallowedAlwaysAllowSource(request: InteractionRequest): boolean {
  if (isDisallowedAlwaysAllowSourceValue(request.policyRuleSource)) {
    return true;
  }
  if (
    Array.isArray(request.policyRuleSources) &&
    request.policyRuleSources.some((source) => isDisallowedAlwaysAllowSourceValue(source))
  ) {
    return true;
  }
  if (request.prePushInlineMutation?.matched === true) {
    return true;
  }
  const rawCommand = nonEmpty(request.command);
  if (rawCommand !== undefined && matchPrePushInlineMutationCommand(rawCommand) !== undefined) {
    return true;
  }
  return false;
}

function isHighRiskGitPushCommand(rawCommand: string): boolean {
  const sanitized = stripSafeShellHeredocs(rawCommand);
  const statements = splitShellStatements(sanitized);
  for (const statement of statements) {
    const segments = splitShellPipeSegments(statement);
    for (const segment of segments) {
      const tokens = tokenizeShellSegment(segment);
      if (tokens.length === 0) continue;
      const { cleanTokens } = extractShellRedirections(tokens);
      if (cleanTokens.length === 0) continue;
      const { innerTokens } = unwrapCommandPrefix(cleanTokens);
      if (innerTokens.length === 0) continue;
      const gitCmd = parseGitCommandTokens(innerTokens);
      if (gitCmd.subcommand !== 'push') continue;
      const details = parseGitPushDetails(gitCmd.subArgs);
      if (details.isDryRun) continue;
      if (
        details.targetsProtectedBranch ||
        details.isDelete ||
        details.isForce ||
        details.isMirror ||
        details.isCrossBranchMergeToProtected
      ) {
        return true;
      }
    }
  }
  return false;
}

function hasPolicySource(request: InteractionRequest, target: string): boolean {
  if (request.policyRuleSource === target) return true;
  return Array.isArray(request.policyRuleSources) && request.policyRuleSources.includes(target);
}

/** 交互请求转成一句话「在等什么」，既是 headline 也是 waitingPrompt。 */
export function interactionPromptOf(request: InteractionRequest): string {
  if (request.kind === 'question') {
    const first = request.questions?.[0]?.question;
    const question = nonEmpty(first);
    return question === undefined ? '等待你回答问题' : `等待你回答 · ${collapse(question).slice(0, 60)}`;
  }
  const detail =
    nonEmpty(request.brief?.headline) ?? nonEmpty(request.command) ?? nonEmpty(request.reason);
  return detail === undefined ? '等待你确认操作' : `等待你确认 · ${collapse(detail).slice(0, 60)}`;
}

export interface PersistDenyRuleCallbackResult {
  readonly ok: boolean;
  readonly ruleId?: string;
  readonly alreadyExists?: boolean;
  readonly filePath?: string;
  readonly error?: string;
}

export interface InteractionBrokerOptions {
  readonly findSession: (request: InteractionRequest) => SessionRecord | undefined;
  readonly getSessionByKey: (key: string) => SessionRecord | undefined;
  readonly onSessionUpdated: (record: SessionRecord) => void;
  readonly broadcast: (message: IpcServerMessage) => void;
  readonly now: () => number;
  readonly log: (message: string) => void;
  readonly shouldDeferToForeground?: (
    request: InteractionRequest,
  ) => Promise<ForegroundDeferralDecision> | ForegroundDeferralDecision;
  readonly onPersistDenyRule?: (
    request: InteractionRequest,
    response: InteractionResponse,
  ) => PersistDenyRuleCallbackResult | undefined;
  readonly onAuditChanged?: (
    snapshot: ApprovalAuditSnapshot,
    lastRuleNotice?: string,
  ) => void;
  readonly initialAuditRecords?: readonly ApprovalAuditRecord[];
  readonly onAuditRecord?: (record: ApprovalAuditRecord) => void;
  readonly onLiveCorrection?: (input: LiveCorrectionEventInput) => void;
  readonly getActivePeerMutations?: (
    request: InteractionRequest,
  ) => readonly ActivePeerMutation[];
  readonly hasActiveWaveCheckpoint?: (cwd: string) => boolean;
  readonly onRequestEnqueued?: (request: InteractionRequest) => void;
  readonly onRequestSettled?: (requestId: string, response: InteractionResponse) => void;
  readonly hasRemoteFallbackSubscribers?: () => boolean;
}

/**
 * v0.9+ 阻塞式 Hook ⇄ UI 交互总线协调器：
 * 管理挂起队列、0-Token 决策简报自动注入、安全可控的会话级同类放行、
 * 近期审批审计账本（50 条环形缓存）、TTL 超时回退与停机兜底。
 */
export class InteractionBroker {
  private readonly pendingInteractions = new Map<string, PendingInteractionEntry>();
  private readonly inFlightDeferrals = new Map<string, InFlightDeferralEntry>();
  /** sessionId → (ruleKey → 结构化始终允许规则)。 */
  private readonly sessionAlwaysAllowed = new Map<string, Map<string, SessionAlwaysAllowEntry>>();
  /** sessionId → 最近一次经用户放行的命令（用于关联随后的失败回执）。 */
  private readonly recentApprovedExecutions = new Map<string, RecentApprovedExecution>();
  /** sessionId → 最近一次已放行命令执行失败回执（重试审批时展示给用户）。 */
  private readonly sessionRecentFailures = new Map<string, RecentFailureReceipt>();
  private readonly auditRecords: ApprovalAuditRecord[] = [];
  private auditSeq = 0;
  private readonly options: InteractionBrokerOptions;

  constructor(options: InteractionBrokerOptions) {
    this.options = options;
    if (options.initialAuditRecords !== undefined && options.initialAuditRecords.length > 0) {
      this.hydrateAuditRecords(options.initialAuditRecords);
    }
  }

  /** 所有未过期的挂起交互请求（按 createdAt 升序）：重连的 UI 靠它重建确认卡。 */
  getPendingInteractions(): readonly InteractionRequest[] {
    const now = this.options.now();
    return [...this.pendingInteractions.values()]
      .filter((entry) => entry.deadlineAt > now)
      .map((entry) => entry.request)
      .sort(
        (left, right) =>
          left.createdAt - right.createdAt || left.requestId.localeCompare(right.requestId),
      );
  }

  /** 指定会话当前是否仍有未过期的挂起交互请求（防 watchdog 误收口合法等待态）。 */
  hasPendingForSession(
    record: Pick<SessionRecord, 'key' | 'sessionId' | 'aliases'>,
  ): boolean {
    const now = this.options.now();
    for (const entry of this.pendingInteractions.values()) {
      if (entry.deadlineAt <= now) continue;
      if (
        entry.sessionKey === record.key ||
        entry.request.sessionId === record.sessionId ||
        record.aliases.has(entry.request.sessionId)
      ) {
        return true;
      }
    }
    return false;
  }

  /** 清理指定会话的 always_allow 记忆（session_end 或会话移除时回收）。 */
  clearSessionAlwaysAllowed(sessionId: string): void {
    const normalized = nonEmpty(sessionId);
    if (normalized === undefined) return;
    this.recentApprovedExecutions.delete(normalized);
    this.sessionRecentFailures.delete(normalized);
    const existed = this.sessionAlwaysAllowed.delete(normalized);
    if (existed) {
      this.emitAuditChanged();
    }
  }

  /**
   * 关联已放行命令的实际执行结果（来自 Pi beacon `tool_end` 或 JSONL `action_finished`）：
   * - 若刚放行的提交/推送/合并被 Git Hook 或远端拦截失败：立刻推送失败回执 Toast，并缓存供下次重试审批卡展示；
   * - 若执行成功：自动清空旧失败回执。
   */
  recordApprovedToolOutcome(input: {
    readonly sessionId: string;
    readonly toolUseId?: string;
    readonly toolName?: string;
    readonly isError: boolean;
    readonly errorMessage?: string;
    readonly outputSummary?: string;
    readonly nowMs?: number;
  }): void {
    const sessionId = nonEmpty(input.sessionId);
    if (sessionId === undefined) return;
    const now = input.nowMs ?? this.options.now();
    const pending = this.recentApprovedExecutions.get(sessionId);
    if (pending === undefined) return;
    if (now - pending.approvedAt > APPROVED_EXECUTION_MATCH_TTL_MS) {
      this.recentApprovedExecutions.delete(sessionId);
      return;
    }

    const incomingCallId = nonEmpty(input.toolUseId);
    const incomingTool = nonEmpty(input.toolName)?.toLowerCase();
    const pendingTool = pending.toolName.trim().toLowerCase();
    const callMatches =
      pending.toolUseId !== undefined && incomingCallId !== undefined
        ? pending.toolUseId === incomingCallId
        : incomingTool === undefined ||
          incomingTool === pendingTool ||
          ((incomingTool === 'bash' || incomingTool === 'shell' || incomingTool === 'run_command') &&
            (pendingTool === 'bash' || pendingTool === 'shell' || pendingTool === 'run_command'));
    if (!callMatches) {
      return;
    }

    const combinedText = nonEmpty(input.errorMessage) ?? nonEmpty(input.outputSummary);
    const hasHookFailureInOutput =
      combinedText !== undefined && OUTPUT_GIT_HOOK_FAILURE_RE.test(combinedText);
    const didFail = input.isError === true || hasHookFailureInOutput;

    this.recentApprovedExecutions.delete(sessionId);

    if (!didFail) {
      this.sessionRecentFailures.delete(sessionId);
      return;
    }

    const reason = clipFailureReason(combinedText, pending.actionLabel);
    const label = `上次${pending.actionLabel}失败`;
    while (this.sessionRecentFailures.size >= MAX_ALWAYS_ALLOW_SESSIONS) {
      const oldest = this.sessionRecentFailures.keys().next();
      if (oldest.done === true) break;
      this.sessionRecentFailures.delete(oldest.value);
    }
    this.sessionRecentFailures.set(sessionId, {
      label,
      reason,
      ts: now,
    });
    const shortToastReason = reason.length > 72 ? `${reason.slice(0, 71)}…` : reason;
    this.emitAuditChanged(`刚放行的${pending.actionLabel}失败：${shortToastReason}`);
  }

  private rememberApprovedExecution(request: InteractionRequest): void {
    if (request.kind !== 'permission') return;
    const sessionId = nonEmpty(request.sessionId);
    if (sessionId === undefined) return;
    while (this.recentApprovedExecutions.size >= MAX_ALWAYS_ALLOW_SESSIONS) {
      const oldest = this.recentApprovedExecutions.keys().next();
      if (oldest.done === true) break;
      this.recentApprovedExecutions.delete(oldest.value);
    }
    const toolUseId = nonEmpty(request.toolUseId);
    const command = nonEmpty(request.command);
    this.recentApprovedExecutions.set(sessionId, {
      sessionId,
      ...(toolUseId === undefined ? {} : { toolUseId }),
      toolName: request.toolName,
      actionLabel: classifyApprovedActionLabel(command),
      ...(command === undefined ? {} : { command }),
      approvedAt: this.options.now(),
    });
  }

  /** 获取审批决策审计账本与当前生效的会话豁免规则快照。 */
  getApprovalAuditSnapshot(
    extraPolicyRecords?: readonly ApprovalAuditRecord[],
  ): ApprovalAuditSnapshot {
    const mergedById = new Map<string, ApprovalAuditRecord>();
    for (const record of this.auditRecords) {
      mergedById.set(record.id, record);
    }
    if (extraPolicyRecords !== undefined) {
      for (const record of extraPolicyRecords) {
        if (!mergedById.has(record.id)) {
          mergedById.set(record.id, record);
        }
      }
    }
    const records = [...mergedById.values()]
      .sort((a, b) => b.ts - a.ts || b.id.localeCompare(a.id))
      .slice(0, MAX_AUDIT_RECORDS);

    const activeRules: SessionAlwaysAllowRuleSummary[] = [];
    for (const rules of this.sessionAlwaysAllowed.values()) {
      for (const entry of rules.values()) {
        activeRules.push({
          ruleKey: entry.ruleKey,
          sessionId: entry.sessionId,
          agentType: entry.agentType,
          projectName: entry.projectName,
          toolName: entry.toolName,
          pattern: entry.pattern,
          displayLabel: entry.displayLabel,
          hitCount: entry.hitCount,
          createdAt: entry.createdAt,
        });
      }
    }
    activeRules.sort(
      (a, b) => b.createdAt - a.createdAt || a.ruleKey.localeCompare(b.ruleKey),
    );

    return {
      records,
      activeRules,
      ts: this.options.now(),
    };
  }

  /** 撤销单条（按 sessionId + ruleKey）或全部会话豁免规则，并广播审计更新。 */
  revokeAlwaysAllowRule(
    params: {
      readonly sessionId?: string;
      readonly ruleKey?: string;
      readonly clearAll?: boolean;
    },
    options?: { readonly silent?: boolean },
  ): ApprovalAuditSnapshot {
    let removedCount = 0;
    const sid = nonEmpty(params.sessionId);
    const rk = nonEmpty(params.ruleKey);

    if (params.clearAll === true) {
      if (sid !== undefined) {
        const existing = this.sessionAlwaysAllowed.get(sid);
        if (existing !== undefined) {
          removedCount = existing.size;
          this.sessionAlwaysAllowed.delete(sid);
        }
      } else {
        for (const rules of this.sessionAlwaysAllowed.values()) {
          removedCount += rules.size;
        }
        this.sessionAlwaysAllowed.clear();
      }
    } else if (sid !== undefined && rk !== undefined) {
      const rules = this.sessionAlwaysAllowed.get(sid);
      if (rules !== undefined && rules.delete(rk)) {
        removedCount = 1;
        if (rules.size === 0) {
          this.sessionAlwaysAllowed.delete(sid);
        }
      }
    } else if (sid !== undefined) {
      const rules = this.sessionAlwaysAllowed.get(sid);
      if (rules !== undefined) {
        removedCount = rules.size;
        this.sessionAlwaysAllowed.delete(sid);
      }
    } else if (rk !== undefined) {
      for (const [sessionKey, rules] of [...this.sessionAlwaysAllowed.entries()]) {
        if (rules.delete(rk)) {
          removedCount += 1;
          if (rules.size === 0) {
            this.sessionAlwaysAllowed.delete(sessionKey);
          }
        }
      }
    }

    if (options?.silent !== true) {
      const notice =
        removedCount > 0
          ? params.clearAll === true
            ? '已清除全部会话豁免规则'
            : '已撤销会话豁免规则'
          : undefined;
      this.emitAuditChanged(notice);
    }

    return this.getApprovalAuditSnapshot();
  }

  /** 供 Daemon 补录策略命中等外部审批审计事件。 */
  recordExternalAuditEvent(record: ApprovalAuditRecord): void {
    if (this.auditRecords.some((existing) => existing.id === record.id)) {
      return;
    }
    this.pushAuditRecord(record);
    this.emitAuditChanged();
  }

  /**
   * hook 发起阻塞式交互请求（权限确认 / 提问），等灵动岛回执。
   * 自动注入 0-Token 决策简报；若安全命中本次会话 `always_allow` 记忆，直接秒回放行；
   * 没有任何 UI 订阅者或命中前台宿主退让策略时必须 **零延迟** 回退原生弹窗，绝不干等超时。
   */
  async handleRequest(
    request: InteractionRequest,
    context: {
      readonly hasSubscribers: boolean;
      readonly isRequesterAlive?: () => boolean;
    },
  ): Promise<InteractionResponse> {
    const isRequesterAlive = context.isRequesterAlive;
    const baseEnriched = this.enrichRequestWithBrief(request);
    const recentFailure =
      baseEnriched.kind === 'permission' && nonEmpty(baseEnriched.sessionId) !== undefined
        ? this.sessionRecentFailures.get(baseEnriched.sessionId.trim())
        : undefined;
    const hasFreshFailure =
      recentFailure !== undefined &&
      this.options.now() - recentFailure.ts <= FAILURE_RECEIPT_TTL_MS;
    if (recentFailure !== undefined && !hasFreshFailure) {
      this.sessionRecentFailures.delete(baseEnriched.sessionId.trim());
    }
    const enriched: InteractionRequest =
      hasFreshFailure && recentFailure !== undefined && baseEnriched.previousFailureReason === undefined
        ? {
            ...baseEnriched,
            previousFailureLabel: recentFailure.label,
            previousFailureReason: recentFailure.reason,
          }
        : baseEnriched;
    if (isRequesterAlive !== undefined && !isRequesterAlive()) {
      return {
        requestId: enriched.requestId,
        action: 'fallback_native',
        reason: 'requester_disconnected',
      };
    }
    const matchedRule = this.matchesSessionAlwaysAllowed(enriched);
    if (matchedRule !== undefined) {
      this.rememberApprovedExecution(enriched);
      this.options.log(
        `交互请求命中会话级 always_allow 规则（${matchedRule.pattern}），自动放行（${enriched.sessionId} / ${enriched.toolName}）`,
      );
      this.recordDecisionAudit(enriched, 'auto_allow', {
        matchedPattern: matchedRule.pattern,
        reason: '已命中本次会话始终允许规则',
      });
      this.emitAuditChanged();
      return {
        requestId: enriched.requestId,
        action: 'allow',
        reason: '已命中本次会话始终允许规则',
      };
    }
    if (!context.hasSubscribers && !(this.options.hasRemoteFallbackSubscribers?.() ?? false)) {
      return {
        requestId: enriched.requestId,
        action: 'fallback_native',
        reason: 'no_ui_subscribers',
      };
    }
    if (this.options.shouldDeferToForeground !== undefined) {
      const previousDeferral = this.inFlightDeferrals.get(enriched.requestId);
      if (previousDeferral !== undefined && previousDeferral.cancelledReason === undefined) {
        previousDeferral.cancelledReason = 'superseded';
      }
      const token = Symbol(enriched.requestId);
      const deferralEntry: InFlightDeferralEntry = {
        token,
        sessionId: enriched.sessionId,
        ...(nonEmpty(enriched.agentId) === undefined ? {} : { agentId: nonEmpty(enriched.agentId) }),
        ...(nonEmpty(enriched.toolUseId) === undefined
          ? {}
          : { toolUseId: nonEmpty(enriched.toolUseId) }),
        ...(nonEmpty(enriched.toolName) === undefined
          ? {}
          : { toolName: nonEmpty(enriched.toolName) }),
        kind: enriched.kind,
      };
      this.inFlightDeferrals.set(enriched.requestId, deferralEntry);
      let decision: ForegroundDeferralDecision | undefined;
      try {
        decision = await this.options.shouldDeferToForeground(enriched);
      } catch {
        decision = undefined;
      } finally {
        if (this.inFlightDeferrals.get(enriched.requestId)?.token === token) {
          this.inFlightDeferrals.delete(enriched.requestId);
        }
      }
      if (deferralEntry.cancelledReason !== undefined) {
        return {
          requestId: enriched.requestId,
          action: 'fallback_native',
          reason: deferralEntry.cancelledReason,
        };
      }
      if (isRequesterAlive !== undefined && !isRequesterAlive()) {
        return {
          requestId: enriched.requestId,
          action: 'fallback_native',
          reason: 'requester_disconnected',
        };
      }
      if (decision?.defer === true) {
        this.options.log(
          `交互请求已前台退让（${enriched.agentType} / ${enriched.toolName}）：${decision.reason}`,
        );
        return {
          requestId: enriched.requestId,
          action: 'fallback_native',
          reason: `foreground_host:${decision.reason}`,
        };
      }
      if (decision !== undefined) {
        this.options.log(
          `交互请求未前台退让（${enriched.agentType} / ${enriched.toolName} / session=${enriched.sessionId}）：${decision.reason}`,
        );
      }
    }
    return this.enqueue(
      enriched,
      isRequesterAlive === undefined ? undefined : { isRequesterAlive },
    );
  }

  /** 入队挂起请求，按需设置超时定时器（expiresAt <= 0 时无限等待），同步会话 `waiting_user` 并广播 `interaction_prompt`。 */
  enqueue(
    request: InteractionRequest,
    options?: { readonly isRequesterAlive?: () => boolean },
  ): Promise<InteractionResponse> {
    const enriched = this.enrichRequestWithBrief(request);
    const fallback = (reason: string): InteractionResponse => ({
      requestId: enriched.requestId,
      action: 'fallback_native',
      reason,
    });
    if (options?.isRequesterAlive !== undefined && !options.isRequesterAlive()) {
      return Promise.resolve(fallback('requester_disconnected'));
    }

    // 同一 requestId 重复上报（hook 重试）：先把旧的收口，绝不遗留悬挂 Promise。
    if (this.pendingInteractions.has(enriched.requestId)) {
      this.settle(enriched.requestId, fallback('superseded'));
    }

    // 重放去重：同 session / kind / toolName 且 (toolUseId 匹配，或双方均无 toolUseId 且 command 相同) 的挂起项先收口。
    // 带不同非空 toolUseId 的并发工具调用必须允许共存，不能仅凭 command 相同互相覆盖。
    const incomingToolUseId = nonEmpty(enriched.toolUseId);
    const incomingCommand = nonEmpty(enriched.command);
    for (const [existingId, existingEntry] of [...this.pendingInteractions.entries()]) {
      const prev = existingEntry.request;
      if (
        prev.sessionId !== enriched.sessionId ||
        prev.kind !== enriched.kind ||
        prev.toolName !== enriched.toolName
      ) {
        continue;
      }
      const prevToolUseId = nonEmpty(prev.toolUseId);
      const toolUseMatches =
        incomingToolUseId !== undefined && prevToolUseId === incomingToolUseId;
      const commandMatches =
        incomingToolUseId === undefined &&
        prevToolUseId === undefined &&
        incomingCommand !== undefined &&
        nonEmpty(prev.command) === incomingCommand;
      if (toolUseMatches || commandMatches) {
        this.settle(existingId, {
          requestId: existingId,
          action: 'fallback_native',
          reason: 'superseded',
        });
      }
    }

    return new Promise<InteractionResponse>((resolve) => {
      const now = this.options.now();
      const hasExplicitDeadline = Number.isFinite(enriched.expiresAt) && enriched.expiresAt > 0;
      const ttl = hasExplicitDeadline
        ? Math.max(
            MIN_INTERACTION_TTL_MS,
            Math.min(
              MAX_SAFE_TIMEOUT_MS,
              enriched.expiresAt - now > 0 ? enriched.expiresAt - now : MIN_INTERACTION_TTL_MS,
            ),
          )
        : undefined;
      const deadlineAt = ttl !== undefined ? now + ttl : Number.POSITIVE_INFINITY;

      const record = this.options.findSession(enriched);
      const entry: PendingInteractionEntry = {
        request: enriched,
        resolve,
        deadlineAt,
        ...(record === undefined
          ? {}
          : {
              sessionKey: record.key,
              previousLiveState: record.liveState,
              previousWaitingPrompt: record.waitingPrompt,
              previousIsActive: record.isActive,
            }),
      };
      // 先入队再广播：UI 的回执必须先能找到挂起项。
      this.pendingInteractions.set(enriched.requestId, entry);

      if (ttl !== undefined) {
        const timer = setTimeout(() => {
          this.options.log(`交互请求超时回退（${enriched.requestId}）：${enriched.toolName}`);
          this.settle(enriched.requestId, fallback('timeout'));
        }, ttl);
        if (typeof timer.unref === 'function') timer.unref();
        entry.timer = timer;
      }

      this.applyWaitingUserState(record, enriched);
      this.options.broadcast({
        type: 'interaction_prompt',
        request: enriched,
        ts: this.options.now(),
      });
      try {
        this.options.onRequestEnqueued?.(enriched);
      } catch {
        // Fail-open: never break interaction queueing on notification callback
      }
    });
  }

  /** UI 回执（或 IPC 层代报的 requester_disconnected 清理）。 */
  handleResponse(response: InteractionResponse): void {
    if (!this.pendingInteractions.has(response.requestId)) {
      const inFlight = this.inFlightDeferrals.get(response.requestId);
      if (inFlight !== undefined && inFlight.cancelledReason === undefined) {
        inFlight.cancelledReason = nonEmpty(response.reason) ?? 'requester_disconnected';
        return;
      }
      this.options.log(`交互回执找不到挂起项（${response.requestId}），已忽略`);
      return;
    }
    this.settle(response.requestId, response);
  }

  /** 按会话或客户端标识取消其名下所有挂起请求（断连清理时使用）。 */
  cancelForClient(clientSessionId: string, reason = 'client_disconnected'): number {
    let cancelled = 0;
    for (const entry of this.inFlightDeferrals.values()) {
      if (entry.sessionId === clientSessionId && entry.cancelledReason === undefined) {
        entry.cancelledReason = reason;
        cancelled += 1;
      }
    }
    for (const [requestId, entry] of [...this.pendingInteractions.entries()]) {
      if (entry.request.sessionId !== clientSessionId && entry.sessionKey !== clientSessionId) {
        continue;
      }
      this.settle(requestId, {
        requestId,
        action: 'fallback_native',
        reason,
      });
      cancelled += 1;
    }
    return cancelled;
  }

  /** 按外部事件（如 Codex Desktop serverRequest/resolved）消解单条挂起请求；不存在则幂等无操作。 */
  cancelExternalRequest(requestId: string, reason = 'resolved_externally'): boolean {
    const inFlight = this.inFlightDeferrals.get(requestId);
    if (inFlight !== undefined && inFlight.cancelledReason === undefined) {
      inFlight.cancelledReason = reason;
      return true;
    }
    if (!this.pendingInteractions.has(requestId)) {
      return false;
    }
    this.settle(requestId, {
      requestId,
      action: 'fallback_native',
      reason,
    });
    return true;
  }

  /**
   * 焦点切回前台面板时复检挂起的原生问答（仅 `kind === 'question'` 且 `origin === 'host_native_prompt'`）：
   * 避免因切 App 或 1.2s AX 轮询空窗截留后，用户切回 Antigravity 仍卡在「No answer provided」不出原生问题卡。
   */
  async recheckPendingForegroundDeferrals(): Promise<number> {
    const check = this.options.shouldDeferToForeground;
    if (check === undefined || this.pendingInteractions.size === 0) {
      return 0;
    }
    const candidates = [...this.pendingInteractions.entries()].filter(
      ([, entry]) =>
        entry.request.kind === 'question' &&
        entry.request.origin === 'host_native_prompt',
    );
    if (candidates.length === 0) {
      return 0;
    }
    let deferredCount = 0;
    for (const [requestId, entry] of candidates) {
      if (this.pendingInteractions.get(requestId) !== entry) {
        continue;
      }
      let decision: ForegroundDeferralDecision | undefined;
      try {
        decision = await check(entry.request);
      } catch {
        decision = undefined;
      }
      if (decision?.defer !== true) {
        continue;
      }
      if (this.pendingInteractions.get(requestId) !== entry) {
        continue;
      }
      this.options.log(
        `挂起问答随前台切回自动退让（${entry.request.agentType} / ${entry.request.toolName}）：${decision.reason}`,
      );
      this.settle(requestId, {
        requestId,
        action: 'fallback_native',
        reason: `foreground_host_returned:${decision.reason}`,
      });
      deferredCount += 1;
    }
    return deferredCount;
  }

  /**
   * 孤儿权限与提问清理：用户在终端直接放行或结束轮次后，beacon 收到 tool_end /
   * agent_settled / user_prompt_submit / session_end，立即收口匹配的挂起卡。
   */
  resolveOrphanForActivity(input: {
    readonly sessionId: string;
    readonly agentId?: string;
    readonly toolUseId?: string;
    readonly toolName?: string;
    readonly eventKind: BeaconEventKind;
  }): number {
    if (!ORPHAN_DRAIN_EVENT_KINDS.has(input.eventKind)) {
      return 0;
    }
    const incomingAgentId = nonEmpty(input.agentId) ?? '';
    const incomingToolUseId = nonEmpty(input.toolUseId);
    const incomingToolName = nonEmpty(input.toolName)?.toLowerCase();
    const isBoundaryEvent = TURN_OR_SESSION_BOUNDARY_KINDS.has(input.eventKind);
    let settled = 0;

    for (const entry of this.inFlightDeferrals.values()) {
      if (entry.cancelledReason !== undefined) continue;
      if (entry.sessionId !== input.sessionId) continue;
      if ((entry.agentId ?? '') !== incomingAgentId) continue;
      const matchedByToolUseId =
        incomingToolUseId !== undefined &&
        entry.toolUseId !== undefined &&
        entry.toolUseId === incomingToolUseId;
      if (entry.kind === 'question') {
        if (!isBoundaryEvent && !matchedByToolUseId) continue;
      } else if (entry.kind === 'permission') {
        if (
          incomingToolUseId !== undefined &&
          entry.toolUseId !== undefined &&
          entry.toolUseId !== incomingToolUseId
        ) {
          continue;
        }
        if (!matchedByToolUseId && incomingToolName !== undefined) {
          const entryToolName = entry.toolName?.toLowerCase();
          if (entryToolName !== undefined && entryToolName !== incomingToolName) continue;
        }
      } else {
        continue;
      }
      entry.cancelledReason = 'resolved_in_terminal';
      settled += 1;
    }

    for (const [requestId, entry] of [...this.pendingInteractions.entries()]) {
      if (entry.request.sessionId !== input.sessionId) continue;
      const entryAgentId = nonEmpty(entry.request.agentId) ?? '';
      if (entryAgentId !== incomingAgentId) continue;

      const entryToolUseId = nonEmpty(entry.request.toolUseId);
      if (entry.request.kind === 'question') {
        const matchedByToolUseId =
          incomingToolUseId !== undefined &&
          entryToolUseId !== undefined &&
          entryToolUseId === incomingToolUseId;
        if (!isBoundaryEvent && !matchedByToolUseId) {
          continue;
        }
      } else if (entry.request.kind === 'permission') {
        if (
          incomingToolUseId !== undefined &&
          entryToolUseId !== undefined &&
          entryToolUseId !== incomingToolUseId
        ) {
          continue;
        }
        const matchedByToolUseId =
          incomingToolUseId !== undefined &&
          entryToolUseId !== undefined &&
          entryToolUseId === incomingToolUseId;
        if (!matchedByToolUseId && incomingToolName !== undefined) {
          const entryToolName = nonEmpty(entry.request.toolName)?.toLowerCase();
          if (entryToolName !== undefined && entryToolName !== incomingToolName) {
            continue;
          }
        }
      } else {
        continue;
      }

      this.settle(requestId, {
        requestId,
        action: 'fallback_native',
        reason: 'resolved_in_terminal',
      });
      settled += 1;
    }
    if (input.eventKind === 'session_end') {
      this.clearSessionAlwaysAllowed(input.sessionId);
    }
    return settled;
  }

  /** 停机：所有挂起交互统一 resolve 为 fallback_native，绝不留悬挂 Promise。 */
  clearAll(reason = 'daemon_stopped'): void {
    for (const entry of this.inFlightDeferrals.values()) {
      if (entry.cancelledReason === undefined) {
        entry.cancelledReason = reason;
      }
    }
    for (const requestId of [...this.pendingInteractions.keys()]) {
      this.settle(requestId, {
        requestId,
        action: 'fallback_native',
        reason,
      });
    }
    this.sessionAlwaysAllowed.clear();
  }

  /** 唯一的收口出口：清定时器 → 出队 → 安全记录豁免/落盘/审计 → 恢复现场 → 广播 → resolve Promise。 */
  private settle(requestId: string, response: InteractionResponse): InteractionResponse {
    const entry = this.pendingInteractions.get(requestId);
    if (entry === undefined) {
      return response;
    }
    this.pendingInteractions.delete(requestId);
    if (entry.timer !== undefined) {
      clearTimeout(entry.timer);
      entry.timer = undefined;
    }

    let effectiveResponse = response;
    let lastRuleNotice: string | undefined;
    let shouldEmitAudit = false;
    const responseDiffFileCount =
      typeof response.diffFileCount === 'number' &&
      Number.isFinite(response.diffFileCount) &&
      response.diffFileCount >= 0
        ? Math.trunc(response.diffFileCount)
        : undefined;
    const responseHasPrePushWarning =
      typeof response.hasPrePushWarning === 'boolean' ? response.hasPrePushWarning : undefined;
    const responseAuditMeta = {
      ...(responseDiffFileCount === undefined ? {} : { diffFileCount: responseDiffFileCount }),
      ...(responseHasPrePushWarning === undefined
        ? {}
        : { hasPrePushWarning: responseHasPrePushWarning }),
    };

    if (entry.request.kind === 'permission') {
      const brief = entry.request.brief ?? this.analyzeBriefForRequest(entry.request);

      if (response.action === 'always_allow') {
        this.rememberApprovedExecution(entry.request);
        const disallowedSource = hasDisallowedAlwaysAllowSource(entry.request);
        if (brief.riskLevel === 'high' || disallowedSource) {
          // 安全铁律：高危操作、凭据/免疫护栏及推送前内联改文件严禁记入任何同类放行规则，强制降级为单次 allow。
          effectiveResponse = { ...response, action: 'allow' };
          lastRuleNotice = disallowedSource
            ? '安全/免疫护栏或推送前内联改文件不可设为同类始终允许，已降级为仅放行本次'
            : '高危操作不可设为同类始终允许，已降级为仅放行本次';
          this.recordDecisionAudit(entry.request, 'allow', {
            reason:
              nonEmpty(response.reason) ??
              (disallowedSource
                ? '安全/免疫护栏不可设为始终允许，已降级为单次放行'
                : '高危操作降级为单次放行'),
            ...responseAuditMeta,
          });
          shouldEmitAudit = true;
        } else {
          const recordedRule = this.recordSessionAlwaysAllowed(entry.request);
          if (recordedRule !== undefined) {
            this.recordDecisionAudit(entry.request, 'always_allow', {
              matchedPattern: recordedRule.pattern,
              reason: nonEmpty(response.reason),
              ...responseAuditMeta,
            });
            lastRuleNotice = `已添加会话豁免：${recordedRule.displayLabel}`;
          } else {
            this.recordDecisionAudit(entry.request, 'allow', {
              reason: nonEmpty(response.reason),
              ...responseAuditMeta,
            });
          }
          shouldEmitAudit = true;
        }
      } else if (response.action === 'allow') {
        this.rememberApprovedExecution(entry.request);
        this.recordDecisionAudit(entry.request, 'allow', {
          reason: nonEmpty(response.reason),
          ...responseAuditMeta,
        });
        shouldEmitAudit = true;
      } else if (response.action === 'deny') {
        let recordedDenyRule = false;
        if (response.persistDenyRule === true && this.options.onPersistDenyRule !== undefined) {
          let persistResult: PersistDenyRuleCallbackResult | undefined;
          try {
            persistResult = this.options.onPersistDenyRule(entry.request, response);
          } catch (error) {
            persistResult = {
              ok: false,
              error: error instanceof Error ? error.message : String(error),
            };
          }
          const matchedPattern =
            nonEmpty(response.denyRulePattern) ??
            nonEmpty(brief.denyRuleSuggestion?.regexPattern);
          const denyReason =
            nonEmpty(response.reason) ?? nonEmpty(brief.denyRuleSuggestion?.reason);
          if (persistResult?.ok === true) {
            recordedDenyRule = true;
            const label =
              nonEmpty(brief.denyRuleSuggestion?.displayLabel) ??
              matchedPattern ??
              nonEmpty(entry.request.command)?.slice(0, 32) ??
              entry.request.toolName;
            lastRuleNotice = persistResult.alreadyExists
              ? `拦截底线已存在：${label}`
              : `已写入拦截底线：${label}`;
            this.recordDecisionAudit(entry.request, 'deny_and_rule', {
              ...(matchedPattern === undefined ? {} : { matchedPattern }),
              ...(nonEmpty(persistResult.ruleId) === undefined
                ? {}
                : { ruleId: persistResult.ruleId }),
              ...(denyReason === undefined ? {} : { reason: denyReason }),
              ...responseAuditMeta,
            });
          } else {
            if (nonEmpty(persistResult?.error) !== undefined) {
              lastRuleNotice = `拦截规则写入失败：${persistResult!.error}`;
            }
            this.recordDecisionAudit(entry.request, 'deny', {
              reason: nonEmpty(response.reason),
              ...responseAuditMeta,
            });
          }
        } else {
          this.recordDecisionAudit(entry.request, 'deny', {
            reason: nonEmpty(response.reason),
            ...responseAuditMeta,
          });
        }
        if (this.options.onLiveCorrection !== undefined) {
          const command = nonEmpty(entry.request.command);
          const reason =
            nonEmpty(response.reason) ??
            (recordedDenyRule ? nonEmpty(brief.denyRuleSuggestion?.reason) : undefined);
          const title = nonEmpty(brief.headline) ?? entry.request.toolName;
          const cwd = nonEmpty(entry.request.cwd);
          const projectName = nonEmpty(entry.request.projectName);
          const sessionId = nonEmpty(entry.request.sessionId);
          try {
            this.options.onLiveCorrection({
              kind: recordedDenyRule ? 'approval_deny_rule' : 'approval_deny',
              agent: entry.request.agentType,
              ...(cwd === undefined ? {} : { cwd }),
              ...(projectName === undefined ? {} : { projectName }),
              title,
              ...(command === undefined ? {} : { command }),
              ...(reason === undefined ? {} : { reason }),
              ...(sessionId === undefined ? {} : { sessionId }),
            });
          } catch {
            // Fail-open: never block approval settle on correction logging
          }
        }
        shouldEmitAudit = true;
      } else if (response.action === 'fallback_native') {
        if (response.reason === 'timeout') {
          this.recordDecisionAudit(entry.request, 'timeout', {
            reason: 'timeout',
            ...responseAuditMeta,
          });
          shouldEmitAudit = true;
        } else if (!isNoiseFallbackReason(response.reason)) {
          this.recordDecisionAudit(entry.request, 'fallback_native', {
            reason: nonEmpty(response.reason),
            ...responseAuditMeta,
          });
          shouldEmitAudit = true;
        }
      }
    }

    this.restoreSessionAfterInteraction(entry);
    this.options.broadcast({
      type: 'interaction_resolved',
      requestId,
      action: effectiveResponse.action,
      ts: this.options.now(),
    });
    if (shouldEmitAudit) {
      this.emitAuditChanged(lastRuleNotice);
    }
    try {
      this.options.onRequestSettled?.(requestId, effectiveResponse);
    } catch {
      // Fail-open: never break interaction settle on notification callback
    }
    entry.resolve(effectiveResponse);
    return effectiveResponse;
  }

  private resolvePolicyGateAlwaysAllowSpec(
    request: InteractionRequest,
    brief: ApprovalDecisionBrief,
  ): { readonly pattern: string; readonly displayLabel: string } | undefined {
    // 安全铁律：high 风险、跨 Agent 冲突及凭据/免疫护栏/推送前内联改文件绝不归类为会话级同类免审
    if (
      brief.riskLevel === 'high' ||
      (brief.activeConflicts?.length ?? 0) > 0 ||
      hasDisallowedAlwaysAllowSource(request)
    ) {
      return undefined;
    }
    const rawCommand = nonEmpty(request.command);
    if (rawCommand === undefined) {
      return undefined;
    }

    if (
      hasPolicySource(request, 'headless_git') ||
      hasPolicySource(request, 'git_push_release')
    ) {
      const pushReleaseMatch = matchGitPushOrReleaseCommand(rawCommand);
      const headlessMatch = matchHeadlessGitWriteGuard(rawCommand);
      // 严禁把发版/线上变更或 PR/主干直推/删除/强推/镜像推纳入普通 git 免审桶
      if (pushReleaseMatch?.kind === 'release_deploy') {
        return undefined;
      }
      if (pushReleaseMatch?.kind === 'merge_master') {
        if (/\b(?:gh\s+pr|glab\s+mr)\s+merge\b/u.test(rawCommand)) {
          return undefined;
        }
        if (/\bgit(?:\s+-C\s+\S+)?\s+push\b/u.test(rawCommand)) {
          return undefined;
        }
        return {
          pattern: 'policy_gate:git_merge',
          displayLabel: '本会话同类免审：本地分支 git merge',
        };
      }
      if (headlessMatch?.kind === 'git_push' || pushReleaseMatch?.kind === 'git_push') {
        if (isHighRiskGitPushCommand(rawCommand)) {
          return undefined;
        }
        return {
          pattern: 'policy_gate:git_push',
          displayLabel: '本会话同类免审：非强推 git push',
        };
      }
      if (headlessMatch?.kind === 'git_commit') {
        return {
          pattern: 'policy_gate:git_commit',
          displayLabel: '本会话同类免审：后台 git commit',
        };
      }
      return undefined;
    }

    if (hasPolicySource(request, 'command_guard')) {
      const label = nonEmpty(request.policyRuleLabel);
      if (label === undefined) {
        return undefined;
      }
      const originScope = request.policyRuleOriginScope ?? 'unknown';
      const normalizedReason = nonEmpty(request.reason) ? collapse(request.reason!) : '';
      const scopeTarget = originScope === 'global' ? 'global' : (nonEmpty(request.cwd) ?? '');
      const patternHash = createHash('sha256')
        .update(`${scopeTarget}\0${normalizedReason}`)
        .digest('hex')
        .slice(0, 8);
      return {
        pattern: `policy_gate:command_guard:${originScope}:${label}:${patternHash}`,
        displayLabel: `本会话同类免审：${label}`,
      };
    }

    return undefined;
  }

  private matchesSessionAlwaysAllowed(
    request: InteractionRequest,
  ): SessionAlwaysAllowEntry | undefined {
    if (request.kind !== 'permission') return undefined;
    const sessionId = nonEmpty(request.sessionId);
    if (sessionId === undefined) return undefined;
    const rules = this.sessionAlwaysAllowed.get(sessionId);
    if (rules === undefined || rules.size === 0) return undefined;

    const brief = request.brief ?? this.analyzeBriefForRequest(request);
    if (
      brief.riskLevel === 'high' ||
      (brief.activeConflicts?.length ?? 0) > 0 ||
      hasDisallowedAlwaysAllowSource(request)
    ) {
      return undefined;
    }

    const incomingToolKey = request.toolName.trim().toLowerCase();
    const rawCommand = nonEmpty(request.command);
    const collapsedCommand = rawCommand === undefined ? '' : collapse(rawCommand);
    const incomingPolicyGate = this.resolvePolicyGateAlwaysAllowSpec(request, brief);
    const highRiskPush = rawCommand !== undefined && isHighRiskGitPushCommand(rawCommand);

    for (const entry of rules.values()) {
      let matched = false;
      if (entry.pattern === 'policy_gate:git_push' && highRiskPush) {
        matched = false;
      } else if (entry.pattern.startsWith('policy_gate:')) {
        matched =
          incomingToolKey === entry.toolName.trim().toLowerCase() &&
          incomingPolicyGate?.pattern === entry.pattern;
      } else if (entry.pattern.endsWith(' *')) {
        matched = matchesAllowPattern(
          { toolName: request.toolName, command: request.command, cwd: request.cwd },
          entry.toolName,
          entry.pattern,
        );
      } else if (incomingToolKey === entry.toolName.trim().toLowerCase()) {
        matched = collapsedCommand === entry.pattern;
      }
      if (matched) {
        entry.hitCount += 1;
        return entry;
      }
    }
    return undefined;
  }

  private recordSessionAlwaysAllowed(
    request: InteractionRequest,
  ): SessionAlwaysAllowEntry | undefined {
    const sessionId = nonEmpty(request.sessionId);
    if (sessionId === undefined) return undefined;

    const brief = request.brief ?? this.analyzeBriefForRequest(request);
    // 安全铁律：high 风险、跨 Agent 写冲突及凭据/免疫护栏/推送前内联改文件绝不记录任何同类放行规则
    if (
      brief.riskLevel === 'high' ||
      (brief.activeConflicts?.length ?? 0) > 0 ||
      hasDisallowedAlwaysAllowSource(request)
    ) {
      return undefined;
    }

    const rawCommand = nonEmpty(request.command);
    const collapsedCommand = rawCommand === undefined ? '' : collapse(rawCommand);
    const allowPattern = brief.riskLevel === 'low' ? brief.allowPattern : undefined;
    const policyGateRule =
      allowPattern === undefined
        ? this.resolvePolicyGateAlwaysAllowSpec(request, brief)
        : undefined;
    const pattern = allowPattern?.pattern ?? policyGateRule?.pattern ?? collapsedCommand;
    const displayLabel =
      allowPattern?.displayLabel ??
      policyGateRule?.displayLabel ??
      (collapsedCommand.length > 0 ? collapsedCommand.slice(0, 48) : request.toolName.trim());
    const toolKey = request.toolName.trim().toLowerCase();
    const ruleKey = `${toolKey}::${pattern}`;

    let rules = this.sessionAlwaysAllowed.get(sessionId);
    if (rules === undefined) {
      while (this.sessionAlwaysAllowed.size >= MAX_ALWAYS_ALLOW_SESSIONS) {
        const oldest = this.sessionAlwaysAllowed.keys().next();
        if (oldest.done === true) break;
        this.sessionAlwaysAllowed.delete(oldest.value);
      }
      rules = new Map<string, SessionAlwaysAllowEntry>();
      this.sessionAlwaysAllowed.set(sessionId, rules);
    } else {
      // 刷新 LRU 顺序
      this.sessionAlwaysAllowed.delete(sessionId);
      this.sessionAlwaysAllowed.set(sessionId, rules);
    }

    const existing = rules.get(ruleKey);
    if (existing !== undefined) {
      rules.delete(ruleKey);
      rules.set(ruleKey, existing);
      return existing;
    }

    while (rules.size >= MAX_ALWAYS_ALLOW_RULES_PER_SESSION) {
      const oldestRule = rules.keys().next();
      if (oldestRule.done === true) break;
      rules.delete(oldestRule.value);
    }

    const entry: SessionAlwaysAllowEntry = {
      ruleKey,
      sessionId,
      agentType: request.agentType,
      projectName: request.projectName,
      toolName: request.toolName,
      pattern,
      displayLabel,
      hitCount: 0,
      createdAt: this.options.now(),
    };
    rules.set(ruleKey, entry);
    return entry;
  }

  private hydrateAuditRecords(initialRecords: readonly ApprovalAuditRecord[]): void {
    const deduped = new Map<string, ApprovalAuditRecord>();
    for (const record of initialRecords) {
      if (deduped.has(record.id)) {
        deduped.delete(record.id);
      }
      deduped.set(record.id, record);
      const match = /^audit:.+:(\d+)$/u.exec(record.id);
      if (match !== null) {
        const seq = Number(match[1]);
        if (Number.isSafeInteger(seq) && seq > this.auditSeq) {
          this.auditSeq = seq;
        }
      }
    }
    const ordered = [...deduped.values()].sort(
      (a, b) => a.ts - b.ts || a.id.localeCompare(b.id),
    );
    const bounded =
      ordered.length > MAX_AUDIT_RECORDS ? ordered.slice(-MAX_AUDIT_RECORDS) : ordered;
    this.auditRecords.push(...bounded);
  }

  private recordDecisionAudit(
    request: InteractionRequest,
    outcome: ApprovalAuditOutcome,
    extra?: {
      readonly matchedPattern?: string;
      readonly ruleId?: string;
      readonly reason?: string;
      readonly diffFileCount?: number;
      readonly hasPrePushWarning?: boolean;
    },
  ): void {
    const brief = request.brief ?? this.analyzeBriefForRequest(request);
    this.auditSeq += 1;
    const ts = this.options.now();
    const requestId = nonEmpty(request.requestId);
    const sessionId = nonEmpty(request.sessionId);
    const command = nonEmpty(request.command);
    const policyRuleLabel = nonEmpty(request.policyRuleLabel);
    const policyRuleSource = nonEmpty(request.policyRuleSource);
    const reason = nonEmpty(extra?.reason);
    const matchedPattern = nonEmpty(extra?.matchedPattern);
    const ruleId = nonEmpty(extra?.ruleId);
    const diffFileCount =
      typeof extra?.diffFileCount === 'number' &&
      Number.isFinite(extra.diffFileCount) &&
      extra.diffFileCount >= 0
        ? Math.trunc(extra.diffFileCount)
        : undefined;
    const hasPrePushWarning =
      typeof extra?.hasPrePushWarning === 'boolean' ? extra.hasPrePushWarning : undefined;

    this.pushAuditRecord({
      id: `audit:${request.requestId}:${this.auditSeq}`,
      ts,
      ...(requestId === undefined ? {} : { requestId }),
      ...(sessionId === undefined ? {} : { sessionId }),
      agentType: request.agentType,
      projectName: request.projectName,
      cwd: request.cwd,
      toolName: request.toolName,
      ...(command === undefined ? {} : { command }),
      headline: brief.headline,
      riskLevel: brief.riskLevel,
      outcome,
      ...(policyRuleLabel === undefined ? {} : { policyRuleLabel }),
      ...(policyRuleSource === undefined ? {} : { policyRuleSource }),
      ...(matchedPattern === undefined ? {} : { matchedPattern }),
      ...(ruleId === undefined ? {} : { ruleId }),
      ...(reason === undefined ? {} : { reason }),
      ...(diffFileCount === undefined ? {} : { diffFileCount }),
      ...(hasPrePushWarning === undefined ? {} : { hasPrePushWarning }),
    });
  }

  private pushAuditRecord(record: ApprovalAuditRecord): void {
    this.auditRecords.push(record);
    if (this.auditRecords.length > MAX_AUDIT_RECORDS) {
      this.auditRecords.splice(0, this.auditRecords.length - MAX_AUDIT_RECORDS);
    }
    try {
      this.options.onAuditRecord?.(record);
    } catch {
      // Fail-open: never break approval handling on audit persistence error
    }
  }

  private emitAuditChanged(lastRuleNotice?: string): void {
    const snapshot = this.getApprovalAuditSnapshot();
    if (this.options.onAuditChanged !== undefined) {
      this.options.onAuditChanged(snapshot, lastRuleNotice);
      return;
    }
    this.options.broadcast({
      type: 'approval_audit_update',
      audit: snapshot,
      ...(lastRuleNotice === undefined ? {} : { lastRuleNotice }),
      ts: this.options.now(),
    });
  }

  private analyzeBriefForRequest(request: InteractionRequest): ApprovalDecisionBrief {
    const activePeerMutations = this.options.getActivePeerMutations?.(request);
    const hasActiveWaveCheckpoint =
      request.cwd.trim().length > 0
        ? this.options.hasActiveWaveCheckpoint?.(request.cwd)
        : undefined;
    return analyzeApprovalRequest({
      toolName: request.toolName,
      command: request.command,
      reason: request.reason,
      cwd: request.cwd,
      requestSessionId: request.sessionId,
      ...(activePeerMutations === undefined ? {} : { activePeerMutations }),
      ...(hasActiveWaveCheckpoint === undefined ? {} : { hasActiveWaveCheckpoint }),
    });
  }

  private enrichRequestWithBrief(request: InteractionRequest): InteractionRequest {
    if (request.kind !== 'permission') {
      return request;
    }
    const activePeerMutations = this.options.getActivePeerMutations?.(request);
    if (request.brief === undefined) {
      const hasActiveWaveCheckpoint =
        request.cwd.trim().length > 0
          ? this.options.hasActiveWaveCheckpoint?.(request.cwd)
          : undefined;
      const brief = analyzeApprovalRequest({
        toolName: request.toolName,
        command: request.command,
        reason: request.reason,
        cwd: request.cwd,
        requestSessionId: request.sessionId,
        ...(activePeerMutations === undefined ? {} : { activePeerMutations }),
        ...(hasActiveWaveCheckpoint === undefined ? {} : { hasActiveWaveCheckpoint }),
      });
      return { ...request, brief };
    }
    if (
      request.brief.activeConflicts === undefined &&
      activePeerMutations !== undefined &&
      activePeerMutations.length > 0
    ) {
      const brief = applyApprovalPeerConflicts(request.brief, {
        toolName: request.toolName,
        command: request.command,
        reason: request.reason,
        cwd: request.cwd,
        requestSessionId: request.sessionId,
        activePeerMutations,
      });
      if (brief !== request.brief) {
        return { ...request, brief };
      }
    }
    return request;
  }

  /** 把对应会话临时置为 `waiting_user`（顶部卡片一眼看出是在等人）。 */
  private applyWaitingUserState(record: SessionRecord | undefined, request: InteractionRequest): void {
    if (record === undefined) {
      return;
    }
    if (request.terminal !== undefined) {
      record.terminal = request.terminal;
    }
    record.isActive = true;
    record.liveState = 'waiting_user';
    record.waitingPrompt = interactionPromptOf(request);
    this.options.onSessionUpdated(record);
  }

  /** 查找同一会话下尚未过期的其他挂起交互（优先按 createdAt 最早项续期 waitingPrompt）。 */
  private findRemainingPendingForRecord(
    record: Pick<SessionRecord, 'key' | 'sessionId' | 'aliases'>,
  ): PendingInteractionEntry | undefined {
    const now = this.options.now();
    let best: PendingInteractionEntry | undefined;
    for (const entry of this.pendingInteractions.values()) {
      if (entry.deadlineAt <= now) continue;
      const matches =
        entry.sessionKey === record.key ||
        entry.request.sessionId === record.sessionId ||
        record.aliases.has(entry.request.sessionId);
      if (!matches) continue;
      if (
        best === undefined ||
        entry.request.createdAt < best.request.createdAt ||
        (entry.request.createdAt === best.request.createdAt &&
          entry.request.requestId.localeCompare(best.request.requestId) < 0)
      ) {
        best = entry;
      }
    }
    return best;
  }

  /** 只恢复「还停在我们置的 waiting_user」的会话，别把后续新状态抹掉；若仍有挂起项则保持 waiting_user。 */
  private restoreSessionAfterInteraction(entry: PendingInteractionEntry): void {
    const key = entry.sessionKey;
    if (key === undefined) {
      return;
    }
    const record = this.options.getSessionByKey(key);
    if (record === undefined || record.liveState !== 'waiting_user') {
      return;
    }
    const remaining = this.findRemainingPendingForRecord(record);
    if (remaining !== undefined) {
      if (
        remaining.previousLiveState === 'waiting_user' &&
        entry.previousLiveState !== undefined &&
        entry.previousLiveState !== 'waiting_user'
      ) {
        remaining.previousLiveState = entry.previousLiveState;
        remaining.previousWaitingPrompt = entry.previousWaitingPrompt;
        remaining.previousIsActive = entry.previousIsActive;
      }
      record.liveState = 'waiting_user';
      record.waitingPrompt = interactionPromptOf(remaining.request);
      this.options.onSessionUpdated(record);
      return;
    }
    const hadPreExistingWait = entry.previousLiveState === 'waiting_user';
    record.liveState =
      entry.previousLiveState !== undefined && !hadPreExistingWait
        ? entry.previousLiveState
        : 'thinking';
    record.waitingPrompt = hadPreExistingWait ? undefined : entry.previousWaitingPrompt;
    if (entry.previousIsActive !== undefined) {
      record.isActive = entry.previousIsActive;
    }
    this.options.onSessionUpdated(record);
  }
}
