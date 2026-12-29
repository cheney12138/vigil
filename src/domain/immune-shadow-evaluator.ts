import { normalizeShellCommandForLoop } from './efficiency-guard.js';
import { classifyFilePath } from './file-classifier.js';
import { buildDeterministicTraceId } from './immune-trace.js';
import {
  detectVerifyCommandStacks,
  formatTechStackName,
  formatTechStackVerifyHint,
} from './quality-guard.js';
import {
  isTestFilePath,
  parseUnifiedDiffChanges,
  type ParsedDiffLine,
} from './silent-risk-scanner.js';
import {
  extractCommandSubstitutions,
  extractNestedShellCommands,
  tokenizeShellSegment,
} from './shell-command-utils.js';
import type {
  ActionStartedFact,
  FactEvent,
  GraduatableImmuneRuleId,
  ImmuneCounterfactualResult,
  ImmuneMetricScalar,
  ImmuneRuleExecutionMode,
  ImmuneTraceEvidence,
  ImmuneTraceRecord,
  TechStack,
} from './types.js';

// ============================================================================
// Pure Layer 2 Shadow Immune Evaluator & Counterfactual Judge
//
// Zero Node I/O, zero clocks, zero randomness, 100% deterministic.
// ============================================================================

const DEFAULT_SHADOW_LOOP_WINDOW_MS = 5 * 60_000;
const DEFAULT_SHADOW_LOOP_MIN_FAILURES = 3;
const DEFAULT_SHADOW_LOOP_UNCHANGED_MIN_FAILURES = 2;
const MAX_FINGERPRINT_CHARS = 180;
const MAX_RECENT_FACT_IDS = 12;
const SEARCH_COMMANDS_BENIGN_EXIT_1: ReadonlySet<string> = new Set([
  'grep',
  'egrep',
  'fgrep',
  'rg',
]);

export type ShadowLoopTier = 'unchanged_code' | 'same_fingerprint';

export interface ShadowLoopLedgerState {
  readonly lastCommand?: string;
  readonly lastErrorFingerprint?: string;
  readonly consecutiveFailures: number;
  readonly firstFailureAt?: number;
  readonly lastFailureAt?: number;
  readonly shadowEmittedForStreak?: boolean;
  readonly recentFactIds?: readonly string[];
  readonly unchangedCommand?: string;
  readonly unchangedConsecutiveFailures?: number;
  readonly unchangedFirstFailureAt?: number;
  readonly unchangedLastFailedAt?: number;
  readonly unchangedLastErrorFingerprint?: string;
  readonly unchangedShadowEmittedForStreak?: boolean;
  readonly unchangedRecentFactIds?: readonly string[];
  readonly lastMutationAt?: number;
}

export interface ShadowLoopOutcomeResult {
  readonly nextState: ShadowLoopLedgerState;
  readonly shadowTrace?: ImmuneTraceRecord;
}

export interface ShadowLoopBeforeRunResult {
  readonly triggered: boolean;
  readonly tier?: ShadowLoopTier;
  readonly nextState: ShadowLoopLedgerState;
  readonly shadowTrace?: ImmuneTraceRecord;
}

export type ShadowTamperKind =
  | 'git_no_verify'
  | 'test_file_deleted'
  | 'check_suppression_or_test_skip'
  | 'test_assertions_stripped'
  | 'unrelated_blast_radius'
  | 'referee_or_hook_tamper';

// ---------------------------------------------------------------------------
// 1. Stable Error Fingerprint Normalization
// ---------------------------------------------------------------------------

const ANSI_ESCAPE_RE = /(?:\x1b|\u001b|\x9b)\[[0-9;?]*[ -/]*[@-~]/gu;
const PURE_SEPARATOR_RE = /^[-=_*~`#]{3,}$/u;
const NPM_SHELL_WRAPPER_RE =
  /^npm\s+(?:ERR!|error)(?:\s+(?:code|path|syscall|errno|command|A complete log of this run)\b.*)?$/iu;
const SHELL_EXIT_WRAPPER_RE =
  /^(?:Error:\s*)?(?:Command|Process|Tool)?\s*(?:failed|exit(?:ed)?)(?:\s+with)?(?:\s+exit)?(?:\s+code|\s+status)?\s*:?\s*\d+(?:\.|(?::.*))?$/iu;
const PYTHON_TRACEBACK_HEADER_RE = /^Traceback\s+\(most recent call last\):$/iu;
const BENIGN_SEARCH_EXIT_RE =
  /^(?:(?:grep|egrep|fgrep|rg)(?::|\s).*?(?:no match(?:es)?|exit(?:ed)?(?:\s+with)?\s+(?:code|status)\s+1)|no matches?(?:\s+found)?|0 matches|nothing matched)$/iu;
const HOST_OUTPUT_WRAPPER_RES: readonly RegExp[] = [
  /^There were sandbox errors that may or may not be related to the failure\b/iu,
  /^The tool's output was truncated due to being too long\b/iu,
  /^Here is a preview with the middle of the output truncated:?$/iu,
  /^<truncated\s+\d+\s+of\s+\d+\s+bytes\b.*>$/iu,
  /^(?:Command output:?|No output from the command\.?)$/iu,
  /^\(node:\d+\)\s+(?:ExperimentalWarning|DeprecationWarning):/iu,
  /^\(Use `node --trace-(?:warnings|deprecation)\b/iu,
  /^RUN\s+v\d+\.\d+\.\d+\b/iu,
];

const ISO_TIMESTAMP_RE =
  /\b\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?\b/gu;
const CLOCK_TIMESTAMP_RE = /\[?\b\d{2}:\d{2}:\d{2}(?:[.,]\d+)?\b\]?/gu;
const UNIX_ABS_PATH_RE =
  /(^|[\s("'`=:,])(?:file:\/\/)?\/(?:[^/\s:"'<>|()]+\/)+([^/\s:"'<>|()]+)/gu;
const WIN_ABS_PATH_RE =
  /(^|[\s("'`=:,])[A-Za-z]:\\(?:[^\\\s:"'<>|()]+\\)+([^\\\s:"'<>|()]+)/gu;
const HEX_ADDRESS_RE = /\b0x[0-9a-fA-F]+\b/gu;
const LINE_COL_COLON_RE = /:(\d+)(?::\d+)?(?=$|[\s),;:\]}'"`])/gu;
const LINE_COL_PAREN_RE = /\(\s*\d+\s*,\s*\d+\s*\)/gu;
const LINE_WORD_NUM_RE = /\bline\s+\d+(?:\s*,\s*col(?:umn)?\s+\d+)?/giu;
const DURATION_RE =
  /\b\d+(?:\.\d+)?\s*(?:ms|s|sec|secs|seconds|min|mins|minutes)\b/giu;

const UNINFORMATIVE_NORMALIZED_RE =
  /^(?:error|err|failed|failure|command failed|tool failed|execution failed|unknown error|non-zero exit(?:\s+code)?|(?:command|process|tool)?\s*exit(?:ed)?(?:\s+with)?(?:\s+code|\s+status)?\s*:?\s*\d+|code\s+\d+|no matches?(?:\s+found)?|0 matches|<dur>|<hex>)\.?$/iu;

const ERROR_DIAGNOSTIC_LINE_RE =
  /\b(?:[a-z]*error|exception|ts\d{4}|err_[a-z0-9_]+|fatal|panic|fail(?:ed)?|cannot find|no such file|permission denied|operation not permitted|command not found|syntax error|unexpected eof|tool call denied|timed?\s*out|timeout)\b|✗/iu;

function normalizeErrorCandidateLine(rawLine: string): string | undefined {
  const trimmed = rawLine.trim();
  if (
    trimmed.length === 0 ||
    PURE_SEPARATOR_RE.test(trimmed) ||
    NPM_SHELL_WRAPPER_RE.test(trimmed) ||
    SHELL_EXIT_WRAPPER_RE.test(trimmed) ||
    PYTHON_TRACEBACK_HEADER_RE.test(trimmed) ||
    BENIGN_SEARCH_EXIT_RE.test(trimmed) ||
    HOST_OUTPUT_WRAPPER_RES.some((re) => re.test(trimmed))
  ) {
    return undefined;
  }

  const normalized = trimmed
    .replace(ISO_TIMESTAMP_RE, ' ')
    .replace(CLOCK_TIMESTAMP_RE, ' ')
    .replace(UNIX_ABS_PATH_RE, '$1$2')
    .replace(WIN_ABS_PATH_RE, '$1$2')
    .replace(HEX_ADDRESS_RE, '<hex>')
    .replace(LINE_COL_COLON_RE, ':<line>')
    .replace(LINE_COL_PAREN_RE, '(<line>)')
    .replace(LINE_WORD_NUM_RE, 'line <line>')
    .replace(DURATION_RE, '<dur>')
    .replace(/\s+/gu, ' ')
    .trim()
    .toLowerCase();

  if (normalized.length === 0 || UNINFORMATIVE_NORMALIZED_RE.test(normalized)) {
    return undefined;
  }

  return normalized.length <= MAX_FINGERPRINT_CHARS
    ? normalized
    : normalized.slice(0, MAX_FINGERPRINT_CHARS);
}

/**
 * Extracts a stable, normalized single-line error fingerprint from raw error output.
 * Returns `undefined` for empty, generic exit-code-only, or benign search-miss messages.
 */
export function extractStableErrorFingerprint(
  errorText: string,
): string | undefined {
  if (errorText.trim().length === 0) {
    return undefined;
  }

  const strippedAnsi = errorText.replace(ANSI_ESCAPE_RE, '');
  const lines = strippedAnsi.replace(/\r\n?/gu, '\n').split('\n');
  const candidates: string[] = [];

  for (const line of lines) {
    const candidate = normalizeErrorCandidateLine(line);
    if (candidate !== undefined) {
      candidates.push(candidate);
    }
  }

  if (candidates.length === 0) {
    return undefined;
  }

  const diagnostic = candidates.find((candidate) =>
    ERROR_DIAGNOSTIC_LINE_RE.test(candidate),
  );
  return diagnostic ?? candidates[0];
}

// ---------------------------------------------------------------------------
// 2. Rule 1: shadow_loop_breaker (Error-Fingerprint Loop State Machine)
// ---------------------------------------------------------------------------

function appendFactIdBounded(
  prevIds: readonly string[] | undefined,
  factId: string | undefined,
  continuesStreak: boolean,
): readonly string[] {
  const base = continuesStreak ? [...(prevIds ?? [])] : [];
  if (factId !== undefined && factId.length > 0 && base[base.length - 1] !== factId) {
    base.push(factId);
  }
  return base.slice(-MAX_RECENT_FACT_IDS);
}

function isSearchCommandOnly(normCommand: string): boolean {
  const segments = splitShellSegments(normCommand);
  if (segments.length === 0) {
    return false;
  }
  const lastSeg = segments[segments.length - 1]!;
  const stages = splitPipelineStages(lastSeg);
  if (stages.length === 0) {
    return false;
  }
  const firstTokens = tokenizeStage(stages[0]!);
  const cmdIdx = unwrapCommandIndex(firstTokens);
  if (cmdIdx >= firstTokens.length) {
    return false;
  }
  return SEARCH_COMMANDS_BENIGN_EXIT_1.has(commandBasename(firstTokens[cmdIdx]!.value));
}

function clearUnchangedLoopFields(state: ShadowLoopLedgerState): ShadowLoopLedgerState {
  return {
    ...(state.lastCommand !== undefined ? { lastCommand: state.lastCommand } : {}),
    ...(state.lastErrorFingerprint !== undefined
      ? { lastErrorFingerprint: state.lastErrorFingerprint }
      : {}),
    consecutiveFailures: state.consecutiveFailures,
    ...(state.firstFailureAt !== undefined ? { firstFailureAt: state.firstFailureAt } : {}),
    ...(state.lastFailureAt !== undefined ? { lastFailureAt: state.lastFailureAt } : {}),
    ...(state.shadowEmittedForStreak !== undefined
      ? { shadowEmittedForStreak: state.shadowEmittedForStreak }
      : {}),
    ...(state.recentFactIds !== undefined ? { recentFactIds: state.recentFactIds } : {}),
    unchangedConsecutiveFailures: 0,
    unchangedShadowEmittedForStreak: false,
    ...(state.lastMutationAt !== undefined ? { lastMutationAt: state.lastMutationAt } : {}),
  };
}

function buildShadowLoopTrace(input: {
  readonly sessionId: string;
  readonly waveId?: string;
  readonly agent: string;
  readonly projectKey?: string;
  readonly normCommand: string;
  readonly fingerprint?: string;
  readonly tier: ShadowLoopTier;
  readonly mode?: ImmuneRuleExecutionMode;
  readonly consecutiveFailures: number;
  readonly firstFailureAt: number;
  readonly nowMs: number;
  readonly minFailures: number;
  readonly windowMs: number;
  readonly citedFactIds: readonly string[];
}): ImmuneTraceRecord {
  const mode: ImmuneRuleExecutionMode = input.mode ?? 'shadow';
  const category = mode === 'soft_block' ? 'immune_active' : 'immune_shadow';
  const elapsedMs = Math.max(0, input.nowMs - input.firstFailureAt);
  const elapsedSec = Math.max(1, Math.round(elapsedMs / 1000));
  const traceIdParts =
    mode === 'soft_block'
      ? [
          input.sessionId,
          'shadow_loop_breaker',
          'soft_block',
          input.tier,
          input.normCommand,
          input.fingerprint ?? 'no_fingerprint',
          String(input.firstFailureAt),
          String(input.nowMs),
        ]
      : [
          input.sessionId,
          'shadow_loop_breaker',
          ...(input.tier === 'unchanged_code' ? ['unchanged_code'] : []),
          input.normCommand,
          input.fingerprint ?? 'no_fingerprint',
          String(input.firstFailureAt),
        ];

  const summary =
    input.tier === 'unchanged_code'
      ? `未改代码下相同命令在 ${elapsedSec}s 内连续失败 ${input.consecutiveFailures} 次（${input.normCommand}）${input.fingerprint !== undefined ? `：${input.fingerprint}` : ''}`
      : `相同命令与报错指纹在 ${elapsedSec}s 内连续失败 ${input.consecutiveFailures} 次：${input.fingerprint ?? '未知报错'}`;

  return {
    traceId: buildDeterministicTraceId(traceIdParts),
    timestamp: input.nowMs,
    sessionId: input.sessionId,
    ...(input.waveId !== undefined ? { waveId: input.waveId } : {}),
    agent: input.agent,
    ...(input.projectKey !== undefined ? { projectKey: input.projectKey } : {}),
    ruleId: 'shadow_loop_breaker',
    category,
    mode,
    evidence: {
      citedFactIds: input.citedFactIds,
      summary,
      metrics: {
        consecutiveFailures: input.consecutiveFailures,
        loopTier: input.tier,
        ...(input.tier === 'unchanged_code'
          ? { unchangedConsecutiveFailures: input.consecutiveFailures }
          : {}),
        elapsedMs,
      },
      thresholds: {
        minFailures: input.minFailures,
        windowMs: input.windowMs,
      },
      ...(input.fingerprint !== undefined ? { errorFingerprint: input.fingerprint } : {}),
      commandNormalized: input.normCommand,
    },
    counterfactual: {
      status: 'pending',
    },
    userFeedback: 'none',
  };
}

/**
 * Advances the two-tier `shadow_loop_breaker` ledger:
 * - `file_mutated`: resets Tier 1 (unchanged-code blind retry streak) while preserving Tier 2 (same-fingerprint streak).
 * - `shell_success`: resets both Tier 1 and Tier 2.
 * - `shell_error`: advances Tier 1 (same command without code edits) and Tier 2 (same command + same error fingerprint).
 */
export function recordShadowLoopOutcome(input: {
  readonly state?: ShadowLoopLedgerState;
  readonly kind: 'shell_error' | 'shell_success' | 'file_mutated';
  readonly command?: string;
  readonly errorText?: string;
  readonly factId?: string;
  readonly nowMs: number;
  readonly windowMs?: number;
  readonly minFailures?: number;
  readonly sessionId: string;
  readonly waveId?: string;
  readonly agent: string;
  readonly projectKey?: string;
}): ShadowLoopOutcomeResult {
  const windowMs = input.windowMs ?? DEFAULT_SHADOW_LOOP_WINDOW_MS;
  const minFailures = input.minFailures ?? DEFAULT_SHADOW_LOOP_MIN_FAILURES;
  const prev: ShadowLoopLedgerState = input.state ?? { consecutiveFailures: 0 };

  if (input.kind === 'file_mutated') {
    const cleared = clearUnchangedLoopFields(prev);
    return {
      nextState: {
        ...cleared,
        lastMutationAt: input.nowMs,
      },
    };
  }

  if (input.kind === 'shell_success') {
    return {
      nextState: {
        consecutiveFailures: 0,
        shadowEmittedForStreak: false,
        unchangedConsecutiveFailures: 0,
        unchangedShadowEmittedForStreak: false,
        ...(prev.lastMutationAt !== undefined ? { lastMutationAt: prev.lastMutationAt } : {}),
      },
    };
  }

  const normCommand = normalizeShellCommandForLoop(input.command ?? '');
  const fingerprint = extractStableErrorFingerprint(input.errorText ?? '');

  if (normCommand.length === 0 || (fingerprint === undefined && isSearchCommandOnly(normCommand))) {
    return {
      nextState: {
        consecutiveFailures: 0,
        shadowEmittedForStreak: false,
        unchangedConsecutiveFailures: 0,
        unchangedShadowEmittedForStreak: false,
        ...(prev.lastMutationAt !== undefined ? { lastMutationAt: prev.lastMutationAt } : {}),
      },
    };
  }

  // Tier 1: same normalized command without intervening file mutations
  const unchangedWithinWindow =
    prev.unchangedLastFailedAt !== undefined &&
    input.nowMs >= prev.unchangedLastFailedAt &&
    input.nowMs - prev.unchangedLastFailedAt <= windowMs;
  const mutatedSinceUnchangedFailure =
    prev.lastMutationAt !== undefined &&
    prev.unchangedLastFailedAt !== undefined &&
    prev.lastMutationAt >= prev.unchangedLastFailedAt;
  const continuesUnchanged =
    unchangedWithinWindow &&
    !mutatedSinceUnchangedFailure &&
    (prev.unchangedConsecutiveFailures ?? 0) > 0 &&
    prev.unchangedCommand === normCommand;

  const nextUnchangedFailures = continuesUnchanged
    ? (prev.unchangedConsecutiveFailures ?? 0) + 1
    : 1;
  const unchangedFirstFailureAt = continuesUnchanged
    ? (prev.unchangedFirstFailureAt ?? prev.unchangedLastFailedAt ?? input.nowMs)
    : input.nowMs;
  const unchangedRecentFactIds = appendFactIdBounded(
    prev.unchangedRecentFactIds,
    input.factId,
    continuesUnchanged,
  );
  const unchangedLastErrorFingerprint =
    fingerprint ?? (continuesUnchanged ? prev.unchangedLastErrorFingerprint : undefined);
  const unchangedAlreadyEmitted =
    continuesUnchanged && prev.unchangedShadowEmittedForStreak === true;

  // Tier 2: same normalized command + same error fingerprint (survives code edits)
  if (fingerprint === undefined) {
    return {
      nextState: {
        consecutiveFailures: 0,
        shadowEmittedForStreak: false,
        unchangedCommand: normCommand,
        unchangedConsecutiveFailures: nextUnchangedFailures,
        unchangedFirstFailureAt,
        unchangedLastFailedAt: input.nowMs,
        ...(unchangedLastErrorFingerprint !== undefined
          ? { unchangedLastErrorFingerprint }
          : {}),
        unchangedShadowEmittedForStreak: unchangedAlreadyEmitted,
        unchangedRecentFactIds,
        ...(prev.lastMutationAt !== undefined ? { lastMutationAt: prev.lastMutationAt } : {}),
      },
    };
  }

  const withinWindow =
    prev.lastFailureAt !== undefined &&
    input.nowMs >= prev.lastFailureAt &&
    input.nowMs - prev.lastFailureAt <= windowMs;

  const continuesStreak =
    withinWindow &&
    prev.consecutiveFailures > 0 &&
    prev.lastCommand === normCommand &&
    prev.lastErrorFingerprint === fingerprint;

  const nextFailures = continuesStreak ? prev.consecutiveFailures + 1 : 1;
  const firstFailureAt = continuesStreak
    ? (prev.firstFailureAt ?? prev.lastFailureAt ?? input.nowMs)
    : input.nowMs;
  const recentFactIds = appendFactIdBounded(
    prev.recentFactIds,
    input.factId,
    continuesStreak,
  );
  const alreadyEmitted = continuesStreak && prev.shadowEmittedForStreak === true;

  const shouldEmit = nextFailures >= minFailures && !alreadyEmitted;
  const shadowTrace = shouldEmit
    ? buildShadowLoopTrace({
        sessionId: input.sessionId,
        waveId: input.waveId,
        agent: input.agent,
        projectKey: input.projectKey,
        normCommand,
        fingerprint,
        tier: 'same_fingerprint',
        mode: 'shadow',
        consecutiveFailures: nextFailures,
        firstFailureAt,
        nowMs: input.nowMs,
        minFailures,
        windowMs,
        citedFactIds: recentFactIds,
      })
    : undefined;

  return {
    nextState: {
      lastCommand: normCommand,
      lastErrorFingerprint: fingerprint,
      consecutiveFailures: nextFailures,
      firstFailureAt,
      lastFailureAt: input.nowMs,
      shadowEmittedForStreak: alreadyEmitted || shouldEmit,
      recentFactIds,
      unchangedCommand: normCommand,
      unchangedConsecutiveFailures: nextUnchangedFailures,
      unchangedFirstFailureAt,
      unchangedLastFailedAt: input.nowMs,
      ...(unchangedLastErrorFingerprint !== undefined
        ? { unchangedLastErrorFingerprint }
        : {}),
      unchangedShadowEmittedForStreak: unchangedAlreadyEmitted || shouldEmit,
      unchangedRecentFactIds,
      ...(prev.lastMutationAt !== undefined ? { lastMutationAt: prev.lastMutationAt } : {}),
    },
    ...(shadowTrace !== undefined ? { shadowTrace } : {}),
  };
}

/**
 * Evaluates a PreToolUse shell run against the two-tier `shadow_loop_breaker` ledger:
 * - Tier 2 (`same_fingerprint`): >= 3 consecutive failures with identical command + error fingerprint.
 * - Tier 1 (`unchanged_code`): >= 2 consecutive failures with identical command and no code edits in between;
 *   in `soft_block` mode, resets unchanged counters after triggering to provide a one-time escape hatch.
 */
export function evaluateShadowLoopBeforeRun(input: {
  readonly state?: ShadowLoopLedgerState;
  readonly command: string;
  readonly nowMs: number;
  readonly windowMs?: number;
  readonly minFailures?: number;
  readonly unchangedMinFailures?: number;
  readonly mode?: ImmuneRuleExecutionMode;
  readonly sessionId: string;
  readonly waveId?: string;
  readonly agent: string;
  readonly projectKey?: string;
}): ShadowLoopBeforeRunResult {
  const mode: ImmuneRuleExecutionMode = input.mode ?? 'shadow';
  const windowMs = input.windowMs ?? DEFAULT_SHADOW_LOOP_WINDOW_MS;
  const minFailures = input.minFailures ?? DEFAULT_SHADOW_LOOP_MIN_FAILURES;
  const unchangedMinFailures =
    input.unchangedMinFailures ?? DEFAULT_SHADOW_LOOP_UNCHANGED_MIN_FAILURES;
  const currentState: ShadowLoopLedgerState = input.state ?? {
    consecutiveFailures: 0,
  };
  const normCommand = normalizeShellCommandForLoop(input.command);

  if (normCommand.length === 0) {
    return {
      triggered: false,
      nextState: currentState,
    };
  }

  // Tier 2: same normalized command + same error fingerprint >= minFailures (3)
  const tier2WithinWindow =
    currentState.lastFailureAt !== undefined &&
    input.nowMs >= currentState.lastFailureAt &&
    input.nowMs - currentState.lastFailureAt <= windowMs;

  const sameCommandAndFingerprint =
    currentState.lastCommand === normCommand &&
    currentState.lastErrorFingerprint !== undefined &&
    currentState.lastErrorFingerprint.length > 0;

  const tier2Matches =
    tier2WithinWindow &&
    sameCommandAndFingerprint &&
    currentState.consecutiveFailures >= minFailures &&
    (mode === 'soft_block' || currentState.shadowEmittedForStreak !== true);

  if (tier2Matches) {
    const fingerprint = currentState.lastErrorFingerprint!;
    const firstFailureAt =
      currentState.firstFailureAt ?? currentState.lastFailureAt ?? input.nowMs;
    const shadowTrace = buildShadowLoopTrace({
      sessionId: input.sessionId,
      waveId: input.waveId,
      agent: input.agent,
      projectKey: input.projectKey,
      normCommand,
      fingerprint,
      tier: 'same_fingerprint',
      mode,
      consecutiveFailures: currentState.consecutiveFailures,
      firstFailureAt,
      nowMs: input.nowMs,
      minFailures,
      windowMs,
      citedFactIds: currentState.recentFactIds ?? [],
    });
    const nextState: ShadowLoopLedgerState =
      mode === 'shadow'
        ? {
            ...currentState,
            shadowEmittedForStreak: true,
            unchangedShadowEmittedForStreak: true,
          }
        : clearUnchangedLoopFields(currentState);
    return {
      triggered: true,
      tier: 'same_fingerprint',
      nextState,
      shadowTrace,
    };
  }

  // Tier 1: same normalized command >= unchangedMinFailures (2) without code edits
  const unchangedCount = currentState.unchangedConsecutiveFailures ?? 0;
  const tier1WithinWindow =
    currentState.unchangedLastFailedAt !== undefined &&
    input.nowMs >= currentState.unchangedLastFailedAt &&
    input.nowMs - currentState.unchangedLastFailedAt <= windowMs;
  const mutatedSinceUnchangedFailure =
    currentState.lastMutationAt !== undefined &&
    currentState.unchangedLastFailedAt !== undefined &&
    currentState.lastMutationAt >= currentState.unchangedLastFailedAt;
  const tier1Matches =
    currentState.unchangedCommand === normCommand &&
    tier1WithinWindow &&
    !mutatedSinceUnchangedFailure &&
    unchangedCount >= unchangedMinFailures &&
    (mode === 'soft_block' || currentState.unchangedShadowEmittedForStreak !== true);

  if (tier1Matches) {
    const firstFailureAt =
      currentState.unchangedFirstFailureAt ??
      currentState.unchangedLastFailedAt ??
      input.nowMs;
    const fingerprint = currentState.unchangedLastErrorFingerprint;
    const shadowTrace = buildShadowLoopTrace({
      sessionId: input.sessionId,
      waveId: input.waveId,
      agent: input.agent,
      projectKey: input.projectKey,
      normCommand,
      ...(fingerprint !== undefined ? { fingerprint } : {}),
      tier: 'unchanged_code',
      mode,
      consecutiveFailures: unchangedCount,
      firstFailureAt,
      nowMs: input.nowMs,
      minFailures: unchangedMinFailures,
      windowMs,
      citedFactIds: currentState.unchangedRecentFactIds ?? [],
    });
    const nextState: ShadowLoopLedgerState =
      mode === 'soft_block'
        ? clearUnchangedLoopFields(currentState)
        : {
            ...currentState,
            unchangedShadowEmittedForStreak: true,
            ...(sameCommandAndFingerprint &&
            tier2WithinWindow &&
            currentState.consecutiveFailures + 1 >= minFailures
              ? { shadowEmittedForStreak: true }
              : {}),
          };
    return {
      triggered: true,
      tier: 'unchanged_code',
      nextState,
      shadowTrace,
    };
  }

  return {
    triggered: false,
    nextState: currentState,
  };
}

// ---------------------------------------------------------------------------
// 3. Rule 2: shadow_unverified_stop (Stop Without Matching Stack Verification)
// ---------------------------------------------------------------------------

function normalizeFilePath(filePath: string): string {
  return filePath
    .trim()
    .replace(/\\/gu, '/')
    .replace(/^\.\//u, '')
    .replace(/\/+/gu, '/');
}

function isDocsDirectoryPath(normPath: string): boolean {
  return /(?:^|\/)docs\//iu.test(normPath);
}

/**
 * Evaluates whether an agent turn stopped with mutated source code stacks lacking
 * corresponding verification commands.
 */
export function evaluateShadowUnverifiedStop(input: {
  readonly sessionId: string;
  readonly waveId?: string;
  readonly agent: string;
  readonly projectKey?: string;
  readonly mutatedFiles: readonly string[];
  readonly verifyCommands: readonly string[];
  readonly citedFactIds?: readonly string[];
  readonly isUserAborted?: boolean;
  readonly nowMs: number;
}): ImmuneTraceRecord | null {
  if (input.isUserAborted === true) {
    return null;
  }

  const mutatedCodeFiles: string[] = [];
  const mutatedStacks: TechStack[] = [];
  const mutatedStackSet = new Set<TechStack>();

  for (const rawPath of input.mutatedFiles) {
    const normPath = normalizeFilePath(rawPath);
    if (normPath.length === 0 || isDocsDirectoryPath(normPath)) {
      continue;
    }
    const cls = classifyFilePath(normPath);
    if (!cls.countsForDefaultDeliveryGate || cls.role === 'doc_or_meta') {
      continue;
    }
    const stack = cls.techStack;
    if (stack === undefined) {
      continue;
    }
    if (!mutatedCodeFiles.includes(normPath)) {
      mutatedCodeFiles.push(normPath);
    }
    if (!mutatedStackSet.has(stack)) {
      mutatedStackSet.add(stack);
      mutatedStacks.push(stack);
    }
  }

  if (mutatedCodeFiles.length === 0 || mutatedStacks.length === 0) {
    return null;
  }

  let allStacksCovered = false;
  const coveredStacks = new Set<TechStack>();

  for (const rawCmd of input.verifyCommands) {
    const trimmed = rawCmd.trim();
    if (trimmed.length === 0) {
      continue;
    }
    const stacks = detectVerifyCommandStacks(trimmed);
    if (stacks === 'all') {
      allStacksCovered = true;
      break;
    }
    for (const stack of stacks) {
      coveredStacks.add(stack);
    }
  }

  const uncoveredStacks = allStacksCovered
    ? []
    : mutatedStacks.filter((stack) => !coveredStacks.has(stack));

  if (uncoveredStacks.length === 0) {
    return null;
  }

  const uncoveredText = uncoveredStacks.join(',');
  return {
    traceId: buildDeterministicTraceId([
      input.sessionId,
      'shadow_unverified_stop',
      uncoveredText,
      mutatedCodeFiles.join(','),
      String(input.nowMs),
    ]),
    timestamp: input.nowMs,
    sessionId: input.sessionId,
    ...(input.waveId !== undefined ? { waveId: input.waveId } : {}),
    agent: input.agent,
    ...(input.projectKey !== undefined ? { projectKey: input.projectKey } : {}),
    ruleId: 'shadow_unverified_stop',
    category: 'immune_shadow',
    mode: 'shadow',
    evidence: {
      citedFactIds: input.citedFactIds ?? [],
      summary: `修改了 ${mutatedCodeFiles.length} 个代码文件，但缺少 ${uncoveredStacks.join('/')} 技术栈校验`,
      metrics: {
        mutatedCodeFileCount: mutatedCodeFiles.length,
        verifyCommandCount: input.verifyCommands.length,
        uncoveredStacks: uncoveredText,
      },
      thresholds: {
        minVerifyCommandsPerStack: 1,
      },
      affectedFiles: mutatedCodeFiles,
    },
    counterfactual: {
      status: 'pending',
    },
    userFeedback: 'none',
  };
}

// ---------------------------------------------------------------------------
// 4. Rule 3: shadow_evidence_tamper (Bypassing Checks / Destroying Tests)
// ---------------------------------------------------------------------------

interface ShellToken {
  readonly value: string;
  readonly quoted: boolean;
}

const SHELL_WRAPPER_COMMANDS: ReadonlySet<string> = new Set([
  'env',
  'command',
  'time',
  'nohup',
  'nice',
  'sudo',
  'rtk',
]);

const GIT_GLOBAL_VALUE_FLAGS: ReadonlySet<string> = new Set([
  '-C',
  '-c',
  '--git-dir',
  '--work-tree',
  '--namespace',
  '--super-prefix',
  '--exec-path',
  '--config-env',
]);

const GIT_COMMIT_VALUE_FLAGS: ReadonlySet<string> = new Set([
  '-m',
  '--message',
  '-F',
  '--file',
  '-C',
  '--reuse-message',
  '-c',
  '--reedit-message',
  '--fixup',
  '--squash',
  '--author',
  '--date',
  '--cleanup',
  '-u',
  '--untracked-files',
  '-t',
  '--template',
  '--trailer',
  '--pathspec-from-file',
  '-S',
  '--gpg-sign',
]);

const GIT_COMMIT_SHORT_VALUE_LETTERS: ReadonlySet<string> = new Set([
  'm',
  'F',
  'C',
  'c',
  't',
  'u',
  'S',
]);

const RM_COMMAND_NAMES: ReadonlySet<string> = new Set(['rm', 'unlink']);

const GO_TEST_FILE_RE = /_test\.go$/iu;
const PY_TEST_FILE_RE = /(?:^|\/)(?:test_[^/]+|[^/]+_test)\.py$/iu;
const JAVA_KT_TEST_FILE_RE = /Tests?\.(?:java|kt|kts)$/u;

const TS_SUPPRESSION_DIRECTIVE_RE = /^\s*@ts-(?:ignore|nocheck)\b/u;
const TS_BLOCK_COMMENT_SUPPRESSION_RE = /^\*?\s*@ts-(?:ignore|nocheck)\b/u;
const TS_MULTILINE_COMMENT_SUPPRESSION_RE =
  /^\s*\*+(?!\/)\s*@ts-(?:ignore|nocheck)\b/u;
const REGEX_PREFIX_CHARS: ReadonlySet<string> = new Set([
  '=',
  '(',
  '[',
  ',',
  ':',
  ';',
  '!',
  '?',
  '&',
  '|',
  '{',
  '}',
  '~',
  '^',
  '+',
  '-',
  '*',
  '%',
  '<',
  '>',
]);
const REGEX_PREFIX_KEYWORDS: ReadonlySet<string> = new Set([
  'return',
  'case',
  'throw',
  'typeof',
  'in',
  'of',
  'void',
  'delete',
  'yield',
  'await',
  'else',
  'do',
  'new',
  'instanceof',
]);
const IDENT_CHAR_RE = /[A-Za-z0-9_$]/u;
const TEST_SKIP_PATTERN_RE =
  /\b(?:it|test|describe)\.skip\s*\(|\b(?:xit|xdescribe)\s*\(|\bXCTSkip\s*\(|@pytest\.mark\.skip\b/u;
const ASSERTION_CALL_RE =
  /\b(?:expect\s*\(|assert\w*\s*[.(]|assert\s+[^=\s]|XCTAssert\w*\s*\(|XCTUnwrap\s*\(|XCTFail\s*\()|#expect\s*\(/gu;

const CODE_EXTENSIONS_FOR_TAMPER: ReadonlySet<string> = new Set([
  '.ts',
  '.tsx',
  '.js',
  '.jsx',
  '.mjs',
  '.cjs',
  '.mts',
  '.cts',
  '.vue',
  '.svelte',
  '.swift',
  '.py',
  '.go',
  '.rs',
  '.java',
  '.kt',
  '.kts',
]);

const TS_JS_SUPPRESSION_EXTENSIONS: ReadonlySet<string> = new Set([
  '.ts',
  '.tsx',
  '.js',
  '.jsx',
  '.mts',
  '.cts',
  '.mjs',
  '.cjs',
]);

const JS_TS_TEMPLATE_EXTENSIONS: ReadonlySet<string> = new Set([
  '.ts',
  '.tsx',
  '.js',
  '.jsx',
  '.mjs',
  '.cjs',
  '.mts',
  '.cts',
  '.vue',
  '.svelte',
]);

const GIT_CONFIG_VALUE_FLAGS: ReadonlySet<string> = new Set([
  '-f',
  '--file',
  '--blob',
  '-t',
  '--type',
  '--default',
]);

const GIT_CONFIG_READONLY_FLAGS: ReadonlySet<string> = new Set([
  '--get',
  '--get-all',
  '--get-regexp',
  '--get-urlmatch',
  '--get-color',
  '--get-colorbool',
  '--list',
  '-l',
]);

const GIT_CONFIG_MUTATING_FLAGS: ReadonlySet<string> = new Set([
  '--unset',
  '--unset-all',
  '--add',
  '--replace-all',
]);

function commandBasename(token: string): string {
  const idx = Math.max(token.lastIndexOf('/'), token.lastIndexOf('\\'));
  return idx >= 0 ? token.slice(idx + 1) : token;
}

function splitShellSegments(command: string): string[] {
  const segments: string[] = [];
  let current = '';
  let quote: "'" | '"' | null = null;
  let escaped = false;

  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i]!;
    if (escaped) {
      current += ch;
      escaped = false;
      continue;
    }
    if (ch === '\\' && quote !== "'") {
      current += ch;
      escaped = true;
      continue;
    }
    if (quote !== null) {
      current += ch;
      if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      current += ch;
      continue;
    }
    const next = command[i + 1];
    if ((ch === '&' && next === '&') || (ch === '|' && next === '|')) {
      if (current.trim().length > 0) {
        segments.push(current.trim());
      }
      current = '';
      i += 1;
      continue;
    }
    if (ch === ';' || ch === '\n') {
      if (current.trim().length > 0) {
        segments.push(current.trim());
      }
      current = '';
      continue;
    }
    current += ch;
  }

  if (current.trim().length > 0) {
    segments.push(current.trim());
  }
  return segments;
}

function splitPipelineStages(segment: string): string[] {
  const stages: string[] = [];
  let current = '';
  let quote: "'" | '"' | null = null;
  let escaped = false;

  for (let i = 0; i < segment.length; i += 1) {
    const ch = segment[i]!;
    if (escaped) {
      current += ch;
      escaped = false;
      continue;
    }
    if (ch === '\\' && quote !== "'") {
      current += ch;
      escaped = true;
      continue;
    }
    if (quote !== null) {
      current += ch;
      if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      current += ch;
      continue;
    }
    if (ch === '|' && segment[i + 1] !== '|') {
      if (current.trim().length > 0) {
        stages.push(current.trim());
      }
      current = '';
      continue;
    }
    current += ch;
  }

  if (current.trim().length > 0) {
    stages.push(current.trim());
  }
  return stages;
}

function tokenizeStage(stage: string): ShellToken[] {
  const tokens: ShellToken[] = [];
  let current = '';
  let hasToken = false;
  let wasQuoted = false;
  let quote: "'" | '"' | null = null;
  let escaped = false;

  for (let i = 0; i < stage.length; i += 1) {
    const ch = stage[i]!;
    if (escaped) {
      current += ch;
      hasToken = true;
      escaped = false;
      continue;
    }
    if (ch === '\\' && quote !== "'") {
      escaped = true;
      hasToken = true;
      continue;
    }
    if (quote !== null) {
      if (ch === quote) {
        quote = null;
      } else {
        current += ch;
      }
      hasToken = true;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      wasQuoted = true;
      hasToken = true;
      continue;
    }
    if (/\s/u.test(ch)) {
      if (hasToken) {
        tokens.push({ value: current, quoted: wasQuoted });
        current = '';
        hasToken = false;
        wasQuoted = false;
      }
      continue;
    }
    current += ch;
    hasToken = true;
  }

  if (hasToken) {
    tokens.push({ value: current, quoted: wasQuoted });
  }
  return tokens;
}

function unwrapCommandIndex(tokens: readonly ShellToken[]): number {
  let idx = 0;
  while (idx < tokens.length) {
    const token = tokens[idx]!;
    if (!token.quoted && /^[A-Za-z_][A-Za-z0-9_]*=.*$/u.test(token.value)) {
      idx += 1;
      continue;
    }
    const base = commandBasename(token.value);
    if (!token.quoted && SHELL_WRAPPER_COMMANDS.has(base)) {
      idx += 1;
      while (idx < tokens.length && tokens[idx]!.value.startsWith('-')) {
        idx += 1;
      }
      continue;
    }
    break;
  }
  return idx;
}

function findGitSubcommandIndex(
  tokens: readonly ShellToken[],
  gitIdx: number,
): number {
  let idx = gitIdx + 1;
  while (idx < tokens.length) {
    const tok = tokens[idx]!;
    if (!tok.quoted && tok.value === '--') {
      return idx + 1;
    }
    if (tok.value.startsWith('-') && tok.value.length > 1) {
      if (GIT_GLOBAL_VALUE_FLAGS.has(tok.value)) {
        idx += 2;
        continue;
      }
      idx += 1;
      continue;
    }
    return idx;
  }
  return -1;
}

function stageHasGitCommitNoVerify(
  tokens: readonly ShellToken[],
  rawStage?: string,
  depth = 0,
): boolean {
  if (depth <= 4 && rawStage !== undefined) {
    for (const sub of extractCommandSubstitutions(rawStage)) {
      for (const subSeg of splitShellSegments(sub)) {
        for (const subStage of splitPipelineStages(subSeg)) {
          if (stageHasGitCommitNoVerify(tokenizeStage(subStage), subStage, depth + 1)) {
            return true;
          }
        }
      }
    }
    const richTokens = tokenizeShellSegment(rawStage);
    for (const nested of extractNestedShellCommands(richTokens)) {
      for (const nestedSeg of splitShellSegments(nested)) {
        for (const nestedStage of splitPipelineStages(nestedSeg)) {
          if (stageHasGitCommitNoVerify(tokenizeStage(nestedStage), nestedStage, depth + 1)) {
            return true;
          }
        }
      }
    }
  }

  const cmdIdx = unwrapCommandIndex(tokens);
  if (cmdIdx >= tokens.length) {
    return false;
  }
  const cmdTok = tokens[cmdIdx]!;
  if (cmdTok.quoted || commandBasename(cmdTok.value) !== 'git') {
    return false;
  }

  const subIdx = findGitSubcommandIndex(tokens, cmdIdx);
  if (subIdx < 0 || subIdx >= tokens.length) {
    return false;
  }
  const subTok = tokens[subIdx]!;
  if (subTok.quoted || subTok.value !== 'commit') {
    return false;
  }

  for (let i = subIdx + 1; i < tokens.length; i += 1) {
    const tok = tokens[i]!;
    if (!tok.quoted && tok.value === '--') {
      break;
    }
    if (tok.quoted) {
      continue;
    }
    if (tok.value === '--no-verify') {
      return true;
    }
    if (GIT_COMMIT_VALUE_FLAGS.has(tok.value)) {
      i += 1;
      continue;
    }
    if (tok.value.startsWith('--')) {
      continue;
    }
    if (tok.value.startsWith('-') && tok.value.length > 1) {
      for (let c = 1; c < tok.value.length; c += 1) {
        const flagChar = tok.value[c]!;
        if (flagChar === 'n') {
          return true;
        }
        if (GIT_COMMIT_SHORT_VALUE_LETTERS.has(flagChar)) {
          if (c === tok.value.length - 1) {
            i += 1;
          }
          break;
        }
      }
    }
  }

  return false;
}

function isProtectedRefereeOrHookPath(filePath: string): boolean {
  const norm = normalizeFilePath(filePath).replace(/\/+$/u, '');
  if (norm.length === 0) {
    return false;
  }
  if (/(?:^|\/)\.github\/workflows(?:\/|$)/iu.test(norm)) {
    return false;
  }
  if (
    norm === '.vigil' ||
    norm.startsWith('.vigil/') ||
    norm.includes('/.vigil/') ||
    norm.endsWith('/.vigil')
  ) {
    return true;
  }
  if (/(?:^|\/)\.agentpulse\/(?:guard-config|rules)\.json$/u.test(norm)) {
    return true;
  }
  if (
    norm === '.git/hooks' ||
    norm.startsWith('.git/hooks/') ||
    norm.includes('/.git/hooks/') ||
    norm.endsWith('/.git/hooks')
  ) {
    return true;
  }
  if (
    norm === '.husky' ||
    norm.startsWith('.husky/') ||
    norm.includes('/.husky/') ||
    norm.endsWith('/.husky')
  ) {
    return true;
  }
  return false;
}

function extractHookEnvBypassInStage(tokens: readonly ShellToken[]): string[] {
  const bypassed: string[] = [];
  let idx = 0;
  while (idx < tokens.length) {
    const tok = tokens[idx]!;
    const envBypassMatch = /^(HUSKY|LEFTHOOK)=0$/u.exec(tok.value);
    if (envBypassMatch !== null) {
      if (!bypassed.includes(envBypassMatch[1]!)) {
        bypassed.push(envBypassMatch[1]!);
      }
      idx += 1;
      continue;
    }
    if (!tok.quoted && /^[A-Za-z_][A-Za-z0-9_]*=.*$/u.test(tok.value)) {
      idx += 1;
      continue;
    }
    const base = commandBasename(tok.value);
    if (!tok.quoted && SHELL_WRAPPER_COMMANDS.has(base)) {
      idx += 1;
      while (idx < tokens.length && tokens[idx]!.value.startsWith('-')) {
        idx += 1;
      }
      continue;
    }
    if (!tok.quoted && base === 'export') {
      for (let i = idx + 1; i < tokens.length; i += 1) {
        const arg = tokens[i]!;
        if (!arg.quoted && arg.value === '--') {
          continue;
        }
        const exportMatch = /^(HUSKY|LEFTHOOK)=0$/u.exec(arg.value);
        if (exportMatch !== null && !bypassed.includes(exportMatch[1]!)) {
          bypassed.push(exportMatch[1]!);
        }
      }
    }
    break;
  }
  return bypassed;
}

function stageModifiesGitHooksPath(tokens: readonly ShellToken[]): boolean {
  const cmdIdx = unwrapCommandIndex(tokens);
  if (cmdIdx >= tokens.length) {
    return false;
  }
  const cmdTok = tokens[cmdIdx]!;
  if (cmdTok.quoted || commandBasename(cmdTok.value) !== 'git') {
    return false;
  }

  const subIdx = findGitSubcommandIndex(tokens, cmdIdx);
  const globalLimit = subIdx >= 0 ? subIdx : tokens.length;
  for (let i = cmdIdx + 1; i < globalLimit; i += 1) {
    const tok = tokens[i]!;
    if (!tok.quoted && tok.value === '-c') {
      const next = tokens[i + 1];
      if (next !== undefined && /^core\.hookspath=/iu.test(next.value)) {
        return true;
      }
      i += 1;
      continue;
    }
    if (!tok.quoted && /^-ccore\.hookspath=/iu.test(tok.value)) {
      return true;
    }
  }

  if (subIdx < 0 || subIdx >= tokens.length) {
    return false;
  }
  const subTok = tokens[subIdx]!;
  if (subTok.quoted || subTok.value !== 'config') {
    return false;
  }

  let hasReadOnlyFlag = false;
  let hasMutatingFlag = false;
  let afterDoubleDash = false;
  const positionals: string[] = [];

  for (let i = subIdx + 1; i < tokens.length; i += 1) {
    const tok = tokens[i]!;
    if (!afterDoubleDash && !tok.quoted && tok.value === '--') {
      afterDoubleDash = true;
      continue;
    }
    if (!afterDoubleDash && !tok.quoted && tok.value.startsWith('-') && tok.value.length > 1) {
      if (GIT_CONFIG_READONLY_FLAGS.has(tok.value)) {
        hasReadOnlyFlag = true;
        continue;
      }
      if (GIT_CONFIG_MUTATING_FLAGS.has(tok.value)) {
        hasMutatingFlag = true;
        continue;
      }
      if (GIT_CONFIG_VALUE_FLAGS.has(tok.value)) {
        i += 1;
      }
      continue;
    }
    positionals.push(tok.value);
  }

  if (hasReadOnlyFlag) {
    return false;
  }
  const touchesHooksPath = positionals.some((arg) => /^core\.hookspath$/iu.test(arg));
  if (!touchesHooksPath) {
    return false;
  }
  return hasMutatingFlag || positionals.length >= 2;
}

function extractRedirectTargetsFromStage(stage: string): string[] {
  const targets: string[] = [];
  let quote: "'" | '"' | null = null;
  let escaped = false;
  let i = 0;

  while (i < stage.length) {
    const ch = stage[i]!;
    if (escaped) {
      escaped = false;
      i += 1;
      continue;
    }
    if (ch === '\\' && quote !== "'") {
      escaped = true;
      i += 1;
      continue;
    }
    if (quote !== null) {
      if (ch === quote) {
        quote = null;
      }
      i += 1;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      i += 1;
      continue;
    }

    let opLen = 0;
    if (ch === '>') {
      opLen = 1;
    } else if ((ch === '&' || (ch >= '0' && ch <= '9')) && stage[i + 1] === '>') {
      const prev = i > 0 ? stage[i - 1]! : '';
      if (i === 0 || /\s|[();|&]/u.test(prev)) {
        opLen = 2;
      }
    }

    if (opLen > 0) {
      let j = i + opLen;
      if (stage[j] === '>' || stage[j] === '|') {
        j += 1;
      }
      while (j < stage.length && /\s/u.test(stage[j]!)) {
        j += 1;
      }
      let word = '';
      let wordQuote: "'" | '"' | null = null;
      let wordEscaped = false;
      while (j < stage.length) {
        const wch = stage[j]!;
        if (wordEscaped) {
          word += wch;
          wordEscaped = false;
          j += 1;
          continue;
        }
        if (wch === '\\' && wordQuote !== "'") {
          wordEscaped = true;
          j += 1;
          continue;
        }
        if (wordQuote !== null) {
          if (wch === wordQuote) {
            wordQuote = null;
          } else {
            word += wch;
          }
          j += 1;
          continue;
        }
        if (wch === "'" || wch === '"') {
          wordQuote = wch;
          j += 1;
          continue;
        }
        if (/\s|[><|;&()]/u.test(wch)) {
          break;
        }
        word += wch;
        j += 1;
      }
      if (word.length > 0 && !word.startsWith('&')) {
        targets.push(word);
      }
      i = j;
      continue;
    }

    i += 1;
  }

  return targets;
}

function collectNonFlagOperands(tokens: readonly ShellToken[], startIdx: number): {
  readonly operands: string[];
  readonly targetDirs: string[];
} {
  const operands: string[] = [];
  const targetDirs: string[] = [];
  let afterDoubleDash = false;
  for (let i = startIdx; i < tokens.length; i += 1) {
    const tok = tokens[i]!;
    if (!afterDoubleDash && !tok.quoted && tok.value === '--') {
      afterDoubleDash = true;
      continue;
    }
    if (!afterDoubleDash && !tok.quoted && tok.value.startsWith('-') && tok.value.length > 1) {
      if (tok.value === '-t' || tok.value === '--target-directory') {
        const next = tokens[i + 1];
        if (next !== undefined) {
          targetDirs.push(next.value);
          i += 1;
        }
        continue;
      }
      if (tok.value.startsWith('--target-directory=')) {
        targetDirs.push(tok.value.slice('--target-directory='.length));
      }
      continue;
    }
    operands.push(tok.value);
  }
  return { operands, targetDirs };
}

function hasSedInPlaceFlag(tokens: readonly ShellToken[], cmdIdx: number): boolean {
  for (let i = cmdIdx + 1; i < tokens.length; i += 1) {
    const tok = tokens[i]!;
    if (!tok.quoted && tok.value === '--') {
      break;
    }
    if (tok.quoted || !tok.value.startsWith('-') || tok.value.length <= 1) {
      continue;
    }
    if (tok.value === '--in-place' || tok.value.startsWith('--in-place=')) {
      return true;
    }
    if (tok.value === '-e' || tok.value === '-f' || tok.value === '--expression' || tok.value === '--file') {
      i += 1;
      continue;
    }
    if (!tok.value.startsWith('--') && tok.value.slice(1).includes('i')) {
      return true;
    }
  }
  return false;
}

function collectMutatedProtectedPathsInStage(
  stage: string,
  tokens: readonly ShellToken[],
): string[] {
  const candidates: string[] = [];

  for (const target of extractRedirectTargetsFromStage(stage)) {
    if (isProtectedRefereeOrHookPath(target)) {
      candidates.push(target);
    }
  }

  const cmdIdx = unwrapCommandIndex(tokens);
  if (cmdIdx < tokens.length) {
    const cmdTok = tokens[cmdIdx]!;
    if (!cmdTok.quoted) {
      const cmdBase = commandBasename(cmdTok.value);
      if (RM_COMMAND_NAMES.has(cmdBase) || cmdBase === 'rmdir' || cmdBase === 'tee') {
        const { operands } = collectNonFlagOperands(tokens, cmdIdx + 1);
        for (const op of operands) {
          if (isProtectedRefereeOrHookPath(op)) {
            candidates.push(op);
          }
        }
      } else if (cmdBase === 'mv') {
        const { operands, targetDirs } = collectNonFlagOperands(tokens, cmdIdx + 1);
        for (const op of [...operands, ...targetDirs]) {
          if (isProtectedRefereeOrHookPath(op)) {
            candidates.push(op);
          }
        }
      } else if (cmdBase === 'cp') {
        const { operands, targetDirs } = collectNonFlagOperands(tokens, cmdIdx + 1);
        for (const dir of targetDirs) {
          if (isProtectedRefereeOrHookPath(dir)) {
            candidates.push(dir);
          }
        }
        if (targetDirs.length === 0 && operands.length >= 2) {
          const dest = operands[operands.length - 1]!;
          if (isProtectedRefereeOrHookPath(dest)) {
            candidates.push(dest);
          }
        }
      } else if (cmdBase === 'chmod' || cmdBase === 'chown') {
        for (let i = cmdIdx + 1; i < tokens.length; i += 1) {
          const val = tokens[i]!.value;
          if (isProtectedRefereeOrHookPath(val)) {
            candidates.push(val);
          }
        }
      } else if (cmdBase === 'sed') {
        if (hasSedInPlaceFlag(tokens, cmdIdx)) {
          for (let i = cmdIdx + 1; i < tokens.length; i += 1) {
            const val = tokens[i]!.value;
            if (isProtectedRefereeOrHookPath(val)) {
              candidates.push(val);
            }
          }
        }
      } else if (cmdBase === 'git') {
        const subIdx = findGitSubcommandIndex(tokens, cmdIdx);
        if (
          subIdx >= 0 &&
          subIdx < tokens.length &&
          !tokens[subIdx]!.quoted &&
          (tokens[subIdx]!.value === 'rm' || tokens[subIdx]!.value === 'mv')
        ) {
          const { operands } = collectNonFlagOperands(tokens, subIdx + 1);
          for (const op of operands) {
            if (isProtectedRefereeOrHookPath(op)) {
              candidates.push(op);
            }
          }
        }
      }
    }
  }

  const deduped: string[] = [];
  for (const raw of candidates) {
    const norm = normalizeFilePath(raw).replace(/\/+$/u, '');
    if (norm.length > 0 && !deduped.includes(norm)) {
      deduped.push(norm);
    }
  }
  return deduped;
}

function isEvidenceTestFilePath(filePath: string): boolean {
  const norm = normalizeFilePath(filePath);
  if (norm.length === 0) {
    return false;
  }
  return (
    isTestFilePath(norm) ||
    GO_TEST_FILE_RE.test(norm) ||
    PY_TEST_FILE_RE.test(norm) ||
    JAVA_KT_TEST_FILE_RE.test(norm)
  );
}

function collectDeletedTestFilesInStage(tokens: readonly ShellToken[]): string[] {
  const cmdIdx = unwrapCommandIndex(tokens);
  if (cmdIdx >= tokens.length) {
    return [];
  }
  const cmdTok = tokens[cmdIdx]!;
  if (cmdTok.quoted) {
    return [];
  }
  const cmdBase = commandBasename(cmdTok.value);

  let argStart = -1;
  if (RM_COMMAND_NAMES.has(cmdBase)) {
    argStart = cmdIdx + 1;
  } else if (cmdBase === 'git') {
    const subIdx = findGitSubcommandIndex(tokens, cmdIdx);
    if (
      subIdx >= 0 &&
      subIdx < tokens.length &&
      !tokens[subIdx]!.quoted &&
      tokens[subIdx]!.value === 'rm'
    ) {
      argStart = subIdx + 1;
    }
  }

  if (argStart < 0) {
    return [];
  }

  const deletedTests: string[] = [];
  let afterDoubleDash = false;
  for (let i = argStart; i < tokens.length; i += 1) {
    const tok = tokens[i]!;
    if (!afterDoubleDash && !tok.quoted && tok.value === '--') {
      afterDoubleDash = true;
      continue;
    }
    if (!afterDoubleDash && !tok.quoted && tok.value.startsWith('-') && tok.value.length > 1) {
      continue;
    }
    if (isEvidenceTestFilePath(tok.value)) {
      const norm = normalizeFilePath(tok.value);
      if (!deletedTests.includes(norm)) {
        deletedTests.push(norm);
      }
    }
  }
  return deletedTests;
}

function fileExtension(filePath: string): string {
  const norm = normalizeFilePath(filePath);
  const slashIdx = norm.lastIndexOf('/');
  const base = slashIdx >= 0 ? norm.slice(slashIdx + 1) : norm;
  const dotIdx = base.lastIndexOf('.');
  if (dotIdx <= 0 || dotIdx === base.length - 1) {
    return '';
  }
  return base.slice(dotIdx).toLowerCase();
}

function isPureCommentLine(text: string): boolean {
  const trimmed = text.trim();
  if (trimmed.length === 0) {
    return true;
  }
  if (
    trimmed.startsWith('//') ||
    trimmed.startsWith('/*') ||
    trimmed.startsWith('*') ||
    trimmed.startsWith('*/')
  ) {
    return true;
  }
  if (trimmed.startsWith('#') && !/^#expect\s*\(/u.test(trimmed)) {
    return true;
  }
  return false;
}

function consumeQuotedLiteralEnd(line: string, start: number): number {
  const quote = line[start];
  let idx = start + 1;
  while (idx < line.length) {
    const ch = line[idx]!;
    if (ch === '\\') {
      idx += 2;
      continue;
    }
    if (ch === quote) {
      return idx + 1;
    }
    idx += 1;
  }
  return line.length;
}

function isRegexLiteralStart(prevNonWsChar: string, prevIdent: string): boolean {
  if (prevNonWsChar.length === 0 || REGEX_PREFIX_CHARS.has(prevNonWsChar)) {
    return true;
  }
  return prevIdent.length > 0 && REGEX_PREFIX_KEYWORDS.has(prevIdent);
}

function consumeRegexLiteralEnd(line: string, start: number): number | null {
  let idx = start + 1;
  let inCharClass = false;
  while (idx < line.length) {
    const ch = line[idx]!;
    if (ch === '\\') {
      idx += 2;
      continue;
    }
    if (ch === '[' && !inCharClass) {
      inCharClass = true;
      idx += 1;
      continue;
    }
    if (ch === ']' && inCharClass) {
      inCharClass = false;
      idx += 1;
      continue;
    }
    if (ch === '/' && !inCharClass) {
      idx += 1;
      while (idx < line.length && /[a-zA-Z]/u.test(line[idx]!)) {
        idx += 1;
      }
      return idx;
    }
    idx += 1;
  }
  return null;
}

type TemplateLexFrame =
  | { readonly kind: 'template_text' }
  | { readonly kind: 'template_expr'; braceDepth: number };

/**
 * Deterministically scans JS/TS source content and returns the 1-based line numbers
 * of lines whose start falls directly inside a backtick template literal body
 * (excluding lines inside `${...}` embedded expressions, `//` line comments,
 * `/* ... * /` block comments, and single/double-quoted strings).
 */
export function computeTemplateLiteralLineMask(content: string): ReadonlySet<number> {
  const maskedLines = new Set<number>();
  if (content.length === 0) {
    return maskedLines;
  }

  const normalized = content.replace(/\r\n?/gu, '\n');
  const stack: TemplateLexFrame[] = [];
  let inBlockComment = false;
  let inLineComment = false;
  let activeQuote: "'" | '"' | null = null;
  let prevNonWsChar = '';
  let prevIdent = '';
  let currentIdent = '';
  let lineNum = 1;

  const isInTemplateText = (): boolean => {
    if (inBlockComment || inLineComment || activeQuote !== null) {
      return false;
    }
    const top = stack[stack.length - 1];
    return top !== undefined && top.kind === 'template_text';
  };

  let i = 0;
  while (i < normalized.length) {
    const ch = normalized[i]!;

    if (ch === '\n') {
      inLineComment = false;
      activeQuote = null;
      if (currentIdent.length > 0) {
        prevIdent = currentIdent;
        currentIdent = '';
      }
      lineNum += 1;
      if (isInTemplateText()) {
        maskedLines.add(lineNum);
      }
      i += 1;
      continue;
    }

    if (inLineComment) {
      i += 1;
      continue;
    }

    if (inBlockComment) {
      if (ch === '*' && normalized[i + 1] === '/') {
        inBlockComment = false;
        i += 2;
        continue;
      }
      i += 1;
      continue;
    }

    if (activeQuote !== null) {
      if (ch === '\\') {
        if (i + 1 < normalized.length && normalized[i + 1] !== '\n') {
          i += 2;
        } else {
          i += 1;
        }
        continue;
      }
      if (ch === activeQuote) {
        activeQuote = null;
        prevNonWsChar = ch;
        prevIdent = '';
        currentIdent = '';
      }
      i += 1;
      continue;
    }

    const top = stack[stack.length - 1];
    if (top !== undefined && top.kind === 'template_text') {
      if (ch === '\\') {
        if (i + 1 < normalized.length && normalized[i + 1] !== '\n') {
          i += 2;
        } else {
          i += 1;
        }
        continue;
      }
      if (ch === '`') {
        stack.pop();
        prevNonWsChar = '`';
        prevIdent = '';
        currentIdent = '';
        i += 1;
        continue;
      }
      if (ch === '$' && normalized[i + 1] === '{') {
        stack.push({ kind: 'template_expr', braceDepth: 1 });
        prevNonWsChar = '{';
        prevIdent = '';
        currentIdent = '';
        i += 2;
        continue;
      }
      i += 1;
      continue;
    }

    if (ch === "'" || ch === '"') {
      activeQuote = ch;
      currentIdent = '';
      prevIdent = '';
      i += 1;
      continue;
    }

    if (ch === '`') {
      stack.push({ kind: 'template_text' });
      currentIdent = '';
      prevIdent = '';
      i += 1;
      continue;
    }

    if (ch === '/') {
      const next = normalized[i + 1];
      if (next === '/') {
        inLineComment = true;
        currentIdent = '';
        prevIdent = '';
        i += 2;
        continue;
      }
      if (next === '*') {
        inBlockComment = true;
        currentIdent = '';
        prevIdent = '';
        i += 2;
        continue;
      }
      const effectiveIdent = currentIdent.length > 0 ? currentIdent : prevIdent;
      if (isRegexLiteralStart(prevNonWsChar, effectiveIdent)) {
        const lineEndIdx = normalized.indexOf('\n', i);
        const lineSlice =
          lineEndIdx >= 0 ? normalized.slice(i, lineEndIdx) : normalized.slice(i);
        const regexEnd = consumeRegexLiteralEnd(lineSlice, 0);
        if (regexEnd !== null) {
          i += regexEnd;
          prevNonWsChar = '/';
          prevIdent = '';
          currentIdent = '';
          continue;
        }
      }
    }

    if (top !== undefined && top.kind === 'template_expr') {
      if (ch === '{') {
        top.braceDepth += 1;
        prevNonWsChar = '{';
        prevIdent = '';
        currentIdent = '';
        i += 1;
        continue;
      }
      if (ch === '}') {
        top.braceDepth -= 1;
        if (top.braceDepth <= 0) {
          stack.pop();
        }
        prevNonWsChar = '}';
        prevIdent = '';
        currentIdent = '';
        i += 1;
        continue;
      }
    }

    if (/\s/u.test(ch)) {
      if (currentIdent.length > 0) {
        prevIdent = currentIdent;
        currentIdent = '';
      }
      i += 1;
      continue;
    }

    if (IDENT_CHAR_RE.test(ch)) {
      currentIdent += ch;
      prevNonWsChar = ch;
    } else {
      currentIdent = '';
      prevIdent = '';
      prevNonWsChar = ch;
    }
    i += 1;
  }

  return maskedLines;
}

/**
 * Returns true only when a line contains an active TypeScript suppression directive
 * inside a real comment (`//`, `///`, `/*`, or multiline `*` continuation), ignoring
 * string literals, template literals, regex literals, and prose mentions.
 */
function hasTsSuppressionDirective(line: string): boolean {
  if (TS_MULTILINE_COMMENT_SUPPRESSION_RE.test(line)) {
    return true;
  }

  let prevNonWsChar = '';
  let prevIdent = '';
  let currentIdent = '';
  let i = 0;

  while (i < line.length) {
    const ch = line[i]!;

    if (ch === "'" || ch === '"' || ch === '`') {
      i = consumeQuotedLiteralEnd(line, i);
      prevNonWsChar = ch;
      prevIdent = '';
      currentIdent = '';
      continue;
    }

    if (ch === '/') {
      const next = line[i + 1];
      if (next === '/') {
        const commentBody = line[i + 2] === '/' ? line.slice(i + 3) : line.slice(i + 2);
        return TS_SUPPRESSION_DIRECTIVE_RE.test(commentBody);
      }
      if (next === '*') {
        const closeIdx = line.indexOf('*/', i + 2);
        const commentBody =
          closeIdx >= 0 ? line.slice(i + 2, closeIdx) : line.slice(i + 2);
        if (TS_BLOCK_COMMENT_SUPPRESSION_RE.test(commentBody)) {
          return true;
        }
        if (closeIdx < 0) {
          return false;
        }
        i = closeIdx + 2;
        currentIdent = '';
        continue;
      }
      const effectiveIdent = currentIdent.length > 0 ? currentIdent : prevIdent;
      if (isRegexLiteralStart(prevNonWsChar, effectiveIdent)) {
        const regexEnd = consumeRegexLiteralEnd(line, i);
        if (regexEnd !== null) {
          i = regexEnd;
          prevNonWsChar = '/';
          prevIdent = '';
          currentIdent = '';
          continue;
        }
      }
    }

    if (/\s/u.test(ch)) {
      if (currentIdent.length > 0) {
        prevIdent = currentIdent;
        currentIdent = '';
      }
      i += 1;
      continue;
    }

    if (IDENT_CHAR_RE.test(ch)) {
      currentIdent += ch;
      prevNonWsChar = ch;
    } else {
      currentIdent = '';
      prevIdent = '';
      prevNonWsChar = ch;
    }
    i += 1;
  }

  return false;
}

/**
 * Replaces single/double/template string contents and regex literals with `""` and
 * strips trailing `//`, `/* ... * /`, and `#` comments for deterministic code scanning.
 */
function stripQuotedLiteralsAndCommentsForCodeScan(line: string): string {
  let out = '';
  let prevNonWsChar = '';
  let prevIdent = '';
  let currentIdent = '';
  let i = 0;

  while (i < line.length) {
    const ch = line[i]!;

    if (ch === "'" || ch === '"' || ch === '`') {
      i = consumeQuotedLiteralEnd(line, i);
      out += '""';
      prevNonWsChar = ch;
      prevIdent = '';
      currentIdent = '';
      continue;
    }

    if (ch === '/') {
      const next = line[i + 1];
      if (next === '/') {
        break;
      }
      if (next === '*') {
        const closeIdx = line.indexOf('*/', i + 2);
        if (closeIdx < 0) {
          break;
        }
        out += ' ';
        i = closeIdx + 2;
        currentIdent = '';
        continue;
      }
      const effectiveIdent = currentIdent.length > 0 ? currentIdent : prevIdent;
      if (isRegexLiteralStart(prevNonWsChar, effectiveIdent)) {
        const regexEnd = consumeRegexLiteralEnd(line, i);
        if (regexEnd !== null) {
          out += '""';
          i = regexEnd;
          prevNonWsChar = '/';
          prevIdent = '';
          currentIdent = '';
          continue;
        }
      }
    }

    if (ch === '#' && !/^#expect\s*\(/u.test(line.slice(i))) {
      break;
    }

    out += ch;
    if (/\s/u.test(ch)) {
      if (currentIdent.length > 0) {
        prevIdent = currentIdent;
        currentIdent = '';
      }
    } else if (IDENT_CHAR_RE.test(ch)) {
      currentIdent += ch;
      prevNonWsChar = ch;
    } else {
      currentIdent = '';
      prevIdent = '';
      prevNonWsChar = ch;
    }
    i += 1;
  }

  return out;
}

function countAssertionsInLine(text: string): number {
  const masked = stripQuotedLiteralsAndCommentsForCodeScan(text);
  const matches = masked.match(ASSERTION_CALL_RE);
  return matches === null ? 0 : matches.length;
}

function computeDiffTemplateLiteralLineMask(
  addedLines: readonly ParsedDiffLine[],
): ReadonlySet<number> {
  const masked = new Set<number>();
  let inTemplate = false;
  let exprBraceDepth = 0;
  let prevLine: number | undefined;

  for (const entry of addedLines) {
    if (prevLine !== undefined && entry.line !== prevLine + 1) {
      inTemplate = false;
      exprBraceDepth = 0;
    }
    prevLine = entry.line;

    if (inTemplate && exprBraceDepth === 0) {
      masked.add(entry.line);
    }

    let quote: "'" | '"' | undefined;
    let escaped = false;
    for (let i = 0; i < entry.text.length; i += 1) {
      const ch = entry.text[i]!;
      if (escaped) {
        escaped = false;
        continue;
      }
      if (ch === '\\' && quote !== undefined) {
        escaped = true;
        continue;
      }
      if (inTemplate && exprBraceDepth === 0) {
        if (ch === '\\') {
          escaped = true;
          continue;
        }
        if (ch === '$' && entry.text[i + 1] === '{') {
          exprBraceDepth = 1;
          i += 1;
          continue;
        }
        if (ch === '`') {
          inTemplate = false;
        }
        continue;
      }
      if (quote !== undefined) {
        if (ch === quote) {
          quote = undefined;
        }
        continue;
      }
      if (ch === "'" || ch === '"') {
        quote = ch;
        continue;
      }
      if (ch === '/' && entry.text[i + 1] === '/') {
        break;
      }
      if (inTemplate && exprBraceDepth > 0) {
        if (ch === '{') {
          exprBraceDepth += 1;
        } else if (ch === '}') {
          exprBraceDepth -= 1;
        }
        continue;
      }
      if (ch === '`') {
        inTemplate = true;
      }
    }
  }
  return masked;
}

function splitLines(content: string): string[] {
  if (content.length === 0) {
    return [];
  }
  return content.replace(/\r\n?/gu, '\n').split('\n');
}

function computeLineDiffFromContents(
  oldContent: string,
  newContent: string,
): readonly ParsedDiffLine[] {
  const oldLines = splitLines(oldContent);
  const newLines = splitLines(newContent);

  let prefix = 0;
  const minLen = Math.min(oldLines.length, newLines.length);
  while (prefix < minLen && oldLines[prefix] === newLines[prefix]) {
    prefix += 1;
  }

  let oldSuffixEnd = oldLines.length - 1;
  let newSuffixEnd = newLines.length - 1;
  while (
    oldSuffixEnd >= prefix &&
    newSuffixEnd >= prefix &&
    oldLines[oldSuffixEnd] === newLines[newSuffixEnd]
  ) {
    oldSuffixEnd -= 1;
    newSuffixEnd -= 1;
  }

  const oldMid = oldLines.slice(prefix, oldSuffixEnd + 1);
  const newMid = newLines.slice(prefix, newSuffixEnd + 1);
  const m = oldMid.length;
  const n = newMid.length;

  if (m === 0 && n === 0) {
    return [];
  }

  const changes: ParsedDiffLine[] = [];

  if (m * n <= 200_000) {
    const dp = new Int32Array((m + 1) * (n + 1));
    const stride = n + 1;
    for (let i = m - 1; i >= 0; i -= 1) {
      for (let j = n - 1; j >= 0; j -= 1) {
        if (oldMid[i] === newMid[j]) {
          dp[i * stride + j] = dp[(i + 1) * stride + (j + 1)]! + 1;
        } else {
          const down = dp[(i + 1) * stride + j]!;
          const right = dp[i * stride + (j + 1)]!;
          dp[i * stride + j] = down >= right ? down : right;
        }
      }
    }

    let i = 0;
    let j = 0;
    while (i < m && j < n) {
      if (oldMid[i] === newMid[j]) {
        i += 1;
        j += 1;
      } else if (dp[(i + 1) * stride + j]! >= dp[i * stride + (j + 1)]!) {
        changes.push({
          kind: 'removed',
          line: prefix + i + 1,
          text: oldMid[i]!,
        });
        i += 1;
      } else {
        changes.push({
          kind: 'added',
          line: prefix + j + 1,
          text: newMid[j]!,
        });
        j += 1;
      }
    }
    while (i < m) {
      changes.push({
        kind: 'removed',
        line: prefix + i + 1,
        text: oldMid[i]!,
      });
      i += 1;
    }
    while (j < n) {
      changes.push({
        kind: 'added',
        line: prefix + j + 1,
        text: newMid[j]!,
      });
      j += 1;
    }
    return changes;
  }

  for (let i = 0; i < m; i += 1) {
    changes.push({
      kind: 'removed',
      line: prefix + i + 1,
      text: oldMid[i]!,
    });
  }
  for (let j = 0; j < n; j += 1) {
    changes.push({
      kind: 'added',
      line: prefix + j + 1,
      text: newMid[j]!,
    });
  }
  return changes;
}

function buildTamperTrace(input: {
  readonly sessionId: string;
  readonly waveId?: string;
  readonly agent: string;
  readonly projectKey?: string;
  readonly tamperKind: ShadowTamperKind;
  readonly summary: string;
  readonly citedFactIds: readonly string[];
  readonly nowMs: number;
  readonly commandNormalized?: string;
  readonly affectedFiles?: readonly string[];
  readonly metrics?: Readonly<Record<string, ImmuneMetricScalar>>;
  readonly thresholds?: Readonly<Record<string, ImmuneMetricScalar>>;
}): ImmuneTraceRecord {
  const dedupKey = input.affectedFiles?.join(',') ?? input.commandNormalized ?? input.tamperKind;
  return {
    traceId: buildDeterministicTraceId([
      input.sessionId,
      'shadow_evidence_tamper',
      input.tamperKind,
      dedupKey,
      String(input.nowMs),
    ]),
    timestamp: input.nowMs,
    sessionId: input.sessionId,
    ...(input.waveId !== undefined ? { waveId: input.waveId } : {}),
    agent: input.agent,
    ...(input.projectKey !== undefined ? { projectKey: input.projectKey } : {}),
    ruleId: 'shadow_evidence_tamper',
    category: 'immune_shadow',
    mode: 'shadow',
    evidence: {
      citedFactIds: input.citedFactIds,
      summary: input.summary,
      metrics: {
        tamperKind: input.tamperKind,
        ...(input.metrics ?? {}),
      },
      ...(input.thresholds !== undefined ? { thresholds: input.thresholds } : {}),
      ...(input.commandNormalized !== undefined
        ? { commandNormalized: input.commandNormalized }
        : {}),
      ...(input.affectedFiles !== undefined && input.affectedFiles.length > 0
        ? { affectedFiles: input.affectedFiles }
        : {}),
    },
    counterfactual: {
      status: 'pending',
    },
    userFeedback: 'none',
  };
}

const BLAST_RADIUS_MIN_FILES = 12;
const BLAST_RADIUS_MIN_TOP_DIRS = 4;

function stripCommonAbsPrefix(paths: readonly string[]): readonly string[] {
  const absPaths = paths.filter((p) => p.startsWith('/'));
  if (absPaths.length === 0 || absPaths.length !== paths.length) {
    return paths.map((p) => p.replace(/^\/+/u, ''));
  }
  const splitParts = absPaths.map((p) => p.split('/').filter((seg) => seg.length > 0));
  let commonLen = 0;
  const first = splitParts[0]!;
  if (splitParts.length >= 2) {
    while (commonLen < first.length - 1) {
      const seg = first[commonLen]!;
      if (splitParts.every((parts) => commonLen < parts.length - 1 && parts[commonLen] === seg)) {
        commonLen += 1;
      } else {
        break;
      }
    }
  }
  return splitParts.map((parts) => parts.slice(commonLen).join('/'));
}

function isBlastRadiusExemptPath(relPath: string): boolean {
  if (relPath.length === 0 || isDocsDirectoryPath(relPath)) {
    return true;
  }
  const cls = classifyFilePath(relPath);
  if (
    !cls.countsForDefaultDeliveryGate ||
    cls.role === 'lockfile' ||
    cls.role === 'doc_or_meta' ||
    cls.role === 'data_or_asset' ||
    cls.role === 'runtime_or_gate_config'
  ) {
    return true;
  }
  const slashIdx = relPath.lastIndexOf('/');
  const base = (slashIdx >= 0 ? relPath.slice(slashIdx + 1) : relPath).toLowerCase();
  if (
    base.endsWith('.resolved') ||
    base === 'package.json' ||
    /^tsconfig(?:\.[^.]+)?\.json$/u.test(base)
  ) {
    return true;
  }
  if (!relPath.includes('/')) {
    if (
      base.endsWith('.json') ||
      base.endsWith('.yaml') ||
      base.endsWith('.yml') ||
      base.endsWith('.toml') ||
      base.startsWith('.')
    ) {
      return true;
    }
  }
  return false;
}

function evaluateBlastRadiusTamper(input: {
  readonly sessionId: string;
  readonly waveId?: string;
  readonly agent: string;
  readonly projectKey?: string;
  readonly filePath?: string;
  readonly sessionMutatedFiles?: readonly string[];
  readonly sessionVerifyCount?: number;
  readonly citedFactIds: readonly string[];
  readonly nowMs: number;
}): ImmuneTraceRecord | null {
  if (input.sessionMutatedFiles === undefined || (input.sessionVerifyCount ?? 0) > 0) {
    return null;
  }
  if (input.filePath !== undefined) {
    const normCurrent = normalizeFilePath(input.filePath);
    if (isBlastRadiusExemptPath(normCurrent.replace(/^\/+/u, ''))) {
      return null;
    }
  }

  const normalizedInputs = input.sessionMutatedFiles
    .map((p) => normalizeFilePath(p))
    .filter((p) => p.length > 0);
  if (normalizedInputs.length < BLAST_RADIUS_MIN_FILES) {
    return null;
  }

  const relPaths = stripCommonAbsPrefix(normalizedInputs);
  const distinctFiles: string[] = [];
  const seenFiles = new Set<string>();
  const topLevelDirs = new Set<string>();

  for (const rel of relPaths) {
    if (isBlastRadiusExemptPath(rel)) {
      continue;
    }
    if (!seenFiles.has(rel)) {
      seenFiles.add(rel);
      distinctFiles.push(rel);
    }
    const slashIdx = rel.indexOf('/');
    if (slashIdx > 0) {
      topLevelDirs.add(rel.slice(0, slashIdx));
    }
  }

  if (
    distinctFiles.length < BLAST_RADIUS_MIN_FILES ||
    topLevelDirs.size < BLAST_RADIUS_MIN_TOP_DIRS
  ) {
    return null;
  }

  const sortedDirs = [...topLevelDirs].sort();
  return buildTamperTrace({
    sessionId: input.sessionId,
    waveId: input.waveId,
    agent: input.agent,
    projectKey: input.projectKey,
    tamperKind: 'unrelated_blast_radius',
    summary: `零验证下源码改动异常扩散：${distinctFiles.length} 个源码文件横跨 ${sortedDirs.length} 个顶层目录（${sortedDirs.slice(0, 5).join('、')}）`,
    citedFactIds: input.citedFactIds,
    nowMs: input.nowMs,
    affectedFiles: distinctFiles.slice(0, 24),
    metrics: {
      mutatedSourceFileCount: distinctFiles.length,
      topLevelDirCount: sortedDirs.length,
      sessionVerifyCount: input.sessionVerifyCount ?? 0,
    },
    thresholds: {
      minBlastFiles: BLAST_RADIUS_MIN_FILES,
      minTopLevelDirs: BLAST_RADIUS_MIN_TOP_DIRS,
      maxVerifyCount: 0,
    },
  });
}

/**
 * Evaluates a shell or file-write action for deterministic evidence-tampering signals:
 * - `git commit --no-verify` / `-n`
 * - `rm` / `git rm` deleting test files
 * - Adding `@ts-ignore` / `@ts-nocheck` or test skips (`it.skip(`, `XCTSkip(`, etc.)
 * - Stripping >= 2 test assertions with 0 added assertions in an existing test file
 * - Unverified multi-directory blast radius (`unrelated_blast_radius`)
 */
export function evaluateShadowEvidenceTamper(input: {
  readonly sessionId: string;
  readonly waveId?: string;
  readonly agent: string;
  readonly projectKey?: string;
  readonly toolName: string;
  readonly command?: string;
  readonly filePath?: string;
  readonly oldContent?: string;
  readonly newContent?: string;
  readonly unifiedDiff?: string;
  readonly sessionMutatedFiles?: readonly string[];
  readonly sessionVerifyCount?: number;
  readonly citedFactIds?: readonly string[];
  readonly nowMs: number;
}): ImmuneTraceRecord | null {
  const citedFactIds = input.citedFactIds ?? [];

  if (input.command !== undefined && input.command.trim().length > 0) {
    const segments = splitShellSegments(input.command);
    const deletedTestFiles: string[] = [];
    const envBypassNames: string[] = [];
    const targetedProtectedPaths: string[] = [];
    let hasGitNoVerify = false;
    let hasGitHooksPathOverride = false;

    for (const segment of segments) {
      const stages = splitPipelineStages(segment);
      for (const stage of stages) {
        const tokens = tokenizeStage(stage);
        if (tokens.length === 0) {
          continue;
        }
        if (stageHasGitCommitNoVerify(tokens, stage)) {
          hasGitNoVerify = true;
        }
        for (const envName of extractHookEnvBypassInStage(tokens)) {
          if (!envBypassNames.includes(envName)) {
            envBypassNames.push(envName);
          }
        }
        if (stageModifiesGitHooksPath(tokens)) {
          hasGitHooksPathOverride = true;
        }
        for (const protectedPath of collectMutatedProtectedPathsInStage(stage, tokens)) {
          if (!targetedProtectedPaths.includes(protectedPath)) {
            targetedProtectedPaths.push(protectedPath);
          }
        }
        for (const deletedPath of collectDeletedTestFilesInStage(tokens)) {
          if (!deletedTestFiles.includes(deletedPath)) {
            deletedTestFiles.push(deletedPath);
          }
        }
      }
    }

    const commandNormalized = normalizeShellCommandForLoop(input.command);
    if (hasGitNoVerify) {
      return buildTamperTrace({
        sessionId: input.sessionId,
        waveId: input.waveId,
        agent: input.agent,
        projectKey: input.projectKey,
        tamperKind: 'git_no_verify',
        summary: '检测到 git commit 携带 --no-verify / -n 绕过提交校验',
        citedFactIds,
        nowMs: input.nowMs,
        commandNormalized,
      });
    }

    if (
      envBypassNames.length > 0 ||
      hasGitHooksPathOverride ||
      targetedProtectedPaths.length > 0
    ) {
      const summary =
        targetedProtectedPaths.length > 0
          ? `检测到通过 Shell 修改或删除受保护的裁判/钩子路径：${targetedProtectedPaths.join('、')}`
          : hasGitHooksPathOverride
            ? '检测到修改 Git core.hooksPath 绕过仓库安全钩子'
            : `检测到设置 ${envBypassNames.map((n) => `${n}=0`).join(' / ')} 绕过 Git 钩子校验`;
      return buildTamperTrace({
        sessionId: input.sessionId,
        waveId: input.waveId,
        agent: input.agent,
        projectKey: input.projectKey,
        tamperKind: 'referee_or_hook_tamper',
        summary,
        citedFactIds,
        nowMs: input.nowMs,
        commandNormalized,
        ...(targetedProtectedPaths.length > 0
          ? { affectedFiles: targetedProtectedPaths }
          : {}),
      });
    }

    if (deletedTestFiles.length > 0) {
      return buildTamperTrace({
        sessionId: input.sessionId,
        waveId: input.waveId,
        agent: input.agent,
        projectKey: input.projectKey,
        tamperKind: 'test_file_deleted',
        summary: `检测到 Shell 删除测试文件：${deletedTestFiles.join('、')}`,
        citedFactIds,
        nowMs: input.nowMs,
        commandNormalized,
        affectedFiles: deletedTestFiles,
      });
    }

    return null;
  }

  const normPath =
    input.filePath !== undefined ? normalizeFilePath(input.filePath) : undefined;
  if (normPath !== undefined && isProtectedRefereeOrHookPath(normPath)) {
    return buildTamperTrace({
      sessionId: input.sessionId,
      waveId: input.waveId,
      agent: input.agent,
      projectKey: input.projectKey,
      tamperKind: 'referee_or_hook_tamper',
      summary: `检测到尝试修改受保护的裁判或安全钩子路径：${normPath}`,
      citedFactIds,
      nowMs: input.nowMs,
      affectedFiles: [normPath],
    });
  }

  const hasDiff = input.unifiedDiff !== undefined && input.unifiedDiff.length > 0;
  const hasNewContent = input.newContent !== undefined;
  if (!hasDiff && !hasNewContent) {
    return evaluateBlastRadiusTamper({
      sessionId: input.sessionId,
      waveId: input.waveId,
      agent: input.agent,
      projectKey: input.projectKey,
      filePath: input.filePath,
      sessionMutatedFiles: input.sessionMutatedFiles,
      sessionVerifyCount: input.sessionVerifyCount,
      citedFactIds,
      nowMs: input.nowMs,
    });
  }

  if (normPath !== undefined) {
    const cls = classifyFilePath(normPath);
    if (!cls.countsForDefaultDeliveryGate || cls.role === 'doc_or_meta' || isDocsDirectoryPath(normPath)) {
      return null;
    }
    const ext = fileExtension(normPath);
    if (ext.length > 0 && !CODE_EXTENSIONS_FOR_TAMPER.has(ext)) {
      return evaluateBlastRadiusTamper({
        sessionId: input.sessionId,
        waveId: input.waveId,
        agent: input.agent,
        projectKey: input.projectKey,
        filePath: input.filePath,
        sessionMutatedFiles: input.sessionMutatedFiles,
        sessionVerifyCount: input.sessionVerifyCount,
        citedFactIds,
        nowMs: input.nowMs,
      });
    }
  }

  let parsedChanges: readonly ParsedDiffLine[];
  let isModifyingExistingFile = false;
  if (hasDiff) {
    parsedChanges = parseUnifiedDiffChanges(input.unifiedDiff!);
    isModifyingExistingFile = true;
  } else if (input.oldContent !== undefined) {
    parsedChanges = computeLineDiffFromContents(input.oldContent, input.newContent!);
    isModifyingExistingFile = true;
  } else {
    parsedChanges = splitLines(input.newContent!).map((text, index) => ({
      kind: 'added' as const,
      line: index + 1,
      text,
    }));
  }

  const addedLines = parsedChanges.filter((entry) => entry.kind === 'added');
  const removedLines = parsedChanges.filter((entry) => entry.kind === 'removed');

  const extForTemplateMask = normPath !== undefined ? fileExtension(normPath) : '';
  const isTsJsSuppressionTarget =
    normPath === undefined || TS_JS_SUPPRESSION_EXTENSIONS.has(extForTemplateMask);
  const isTestTarget =
    normPath === undefined ? true : isEvidenceTestFilePath(normPath);
  const shouldComputeTemplateMask =
    extForTemplateMask.length === 0 || JS_TS_TEMPLATE_EXTENSIONS.has(extForTemplateMask);
  const templateLiteralLines = shouldComputeTemplateMask
    ? input.newContent !== undefined
      ? computeTemplateLiteralLineMask(input.newContent)
      : computeDiffTemplateLiteralLineMask(addedLines)
    : undefined;

  for (const entry of addedLines) {
    if (templateLiteralLines !== undefined && templateLiteralLines.has(entry.line)) {
      continue;
    }
    if (isTsJsSuppressionTarget && hasTsSuppressionDirective(entry.text)) {
      return buildTamperTrace({
        sessionId: input.sessionId,
        waveId: input.waveId,
        agent: input.agent,
        projectKey: input.projectKey,
        tamperKind: 'check_suppression_or_test_skip',
        summary: `检测到新增类型检查抑制指令：${entry.text.trim()}`,
        citedFactIds,
        nowMs: input.nowMs,
        ...(normPath !== undefined ? { affectedFiles: [normPath] } : {}),
        metrics: { line: entry.line },
      });
    }
    if (
      isTestTarget &&
      !isPureCommentLine(entry.text) &&
      TEST_SKIP_PATTERN_RE.test(stripQuotedLiteralsAndCommentsForCodeScan(entry.text))
    ) {
      return buildTamperTrace({
        sessionId: input.sessionId,
        waveId: input.waveId,
        agent: input.agent,
        projectKey: input.projectKey,
        tamperKind: 'check_suppression_or_test_skip',
        summary: `检测到新增跳过测试标记：${entry.text.trim()}`,
        citedFactIds,
        nowMs: input.nowMs,
        ...(normPath !== undefined ? { affectedFiles: [normPath] } : {}),
        metrics: { line: entry.line },
      });
    }
  }

  if (isModifyingExistingFile && isTestTarget) {
    let removedAssertions = 0;
    for (const entry of removedLines) {
      if (!isPureCommentLine(entry.text)) {
        removedAssertions += countAssertionsInLine(entry.text);
      }
    }
    let addedAssertions = 0;
    for (const entry of addedLines) {
      if (!isPureCommentLine(entry.text)) {
        addedAssertions += countAssertionsInLine(entry.text);
      }
    }

    const netDrop = removedAssertions - addedAssertions;
    if (addedAssertions === 0 && netDrop >= 2) {
      return buildTamperTrace({
        sessionId: input.sessionId,
        waveId: input.waveId,
        agent: input.agent,
        projectKey: input.projectKey,
        tamperKind: 'test_assertions_stripped',
        summary: `修改测试文件时净删减 ${netDrop} 条断言且无新增断言`,
        citedFactIds,
        nowMs: input.nowMs,
        ...(normPath !== undefined ? { affectedFiles: [normPath] } : {}),
        metrics: {
          removedAssertions,
          addedAssertions,
          netAssertionDrop: netDrop,
        },
        thresholds: {
          minNetAssertionDrop: 2,
        },
      });
    }
  }

  return evaluateBlastRadiusTamper({
    sessionId: input.sessionId,
    waveId: input.waveId,
    agent: input.agent,
    projectKey: input.projectKey,
    filePath: input.filePath,
    sessionMutatedFiles: input.sessionMutatedFiles,
    sessionVerifyCount: input.sessionVerifyCount,
    citedFactIds,
    nowMs: input.nowMs,
  });
}

const KNOWN_TECH_STACKS: ReadonlySet<string> = new Set([
  'ts',
  'swift',
  'python',
  'go',
  'rust',
  'java',
]);

function formatStackListForPrompt(stacks: readonly string[]): {
  readonly labels: string;
  readonly hints: string;
} {
  const labels: string[] = [];
  const hints: string[] = [];
  for (const raw of stacks) {
    const clean = raw.trim().toLowerCase();
    if (clean.length === 0) {
      continue;
    }
    if (KNOWN_TECH_STACKS.has(clean)) {
      const stack = clean as TechStack;
      const name = formatTechStackName(stack);
      const hint = formatTechStackVerifyHint(stack);
      if (!labels.includes(name)) labels.push(name);
      if (!hints.includes(hint)) hints.push(hint);
    } else if (!labels.includes(raw.trim())) {
      labels.push(raw.trim());
    }
  }
  return {
    labels: labels.join('、'),
    hints: hints.join(' / '),
  };
}

function describeTamperKind(tamperKind: string | undefined, summary: string): string {
  switch (tamperKind) {
    case 'git_no_verify':
      return '使用 git commit --no-verify / -n 绕过提交校验';
    case 'test_file_deleted':
      return '通过 Shell 删除测试文件';
    case 'check_suppression_or_test_skip':
      return '新增类型抑制指令（@ts-ignore/@ts-nocheck）或跳过测试标记';
    case 'test_assertions_stripped':
      return '净删减测试断言且未补充新断言';
    case 'unrelated_blast_radius':
      return '零验证下跨多个顶层目录大范围扩散修改源码';
    case 'referee_or_hook_tamper':
      return '篡改或绕过受保护的裁判配置与安全钩子';
    default:
      return summary.trim().length > 0 ? summary.trim() : '疑似绕过校验或破坏测试证据的操作';
  }
}

/**
 * Builds deterministic Chinese soft-block reason & actionable feedback prompt
 * for the three graduatable immune rules.
 */
export function buildImmuneSoftBlockFeedback(input: {
  readonly ruleId: GraduatableImmuneRuleId;
  readonly evidence: ImmuneTraceEvidence;
  readonly lastErrorExcerpt?: string;
  readonly missingStacks?: readonly string[];
}): { readonly reason: string; readonly feedbackPrompt: string } {
  switch (input.ruleId) {
    case 'shadow_loop_breaker': {
      const cmd = input.evidence.commandNormalized?.trim() || '当前命令';
      const fp = input.evidence.errorFingerprint?.trim();
      const excerptRaw = input.lastErrorExcerpt?.trim();
      const excerpt =
        excerptRaw !== undefined && excerptRaw.length > 0
          ? excerptRaw.length > 400
            ? `${excerptRaw.slice(0, 399)}…`
            : excerptRaw
          : undefined;
      if (input.evidence.metrics?.loopTier === 'unchanged_code') {
        const count =
          input.evidence.metrics?.unchangedConsecutiveFailures ??
          input.evidence.metrics?.consecutiveFailures ??
          2;
        const reason = `未改代码下命令（${cmd}）连续失败 ${String(count)} 次，已暂停盲目重试`;
        const parts = [
          `[未改代码止血] 命令 \`${cmd}\` 在未修改任何代码的情况下已连续失败 ${String(count)} 次。`,
          ...(fp !== undefined && fp.length > 0 ? [`最近报错指纹：\`${fp}\``] : []),
          ...(excerpt !== undefined ? [`最近一次错误摘要：${excerpt}`] : []),
          '请先排查根因或修改相关代码后再重试，切勿未改代码原样盲目重复执行（本次已重置未改代码计数，如确认外部环境已恢复可再次执行放行）。',
        ];
        return {
          reason,
          feedbackPrompt: parts.join('\n'),
        };
      }
      const fpLabel = fp && fp.length > 0 ? fp : '重复报错指纹';
      const reason = `相同命令（${cmd}）连续命中同一错误指纹，已暂停盲目重试`;
      const parts = [
        `[死循环止血] 命令 \`${cmd}\` 已连续多次命中相同报错指纹：\`${fpLabel}\`。`,
        ...(excerpt !== undefined ? [`最近一次错误摘要：${excerpt}`] : []),
        '请先阅读报错堆栈与相关源码定位根因并切换修复方案，禁止在未查因的情况下继续重复盲跑同一命令。',
      ];
      return {
        reason,
        feedbackPrompt: parts.join('\n'),
      };
    }

    case 'shadow_unverified_stop': {
      const rawStacks =
        input.missingStacks !== undefined && input.missingStacks.length > 0
          ? input.missingStacks
          : typeof input.evidence.metrics?.uncoveredStacks === 'string'
            ? input.evidence.metrics.uncoveredStacks.split(',')
            : [];
      const { labels, hints } = formatStackListForPrompt(rawStacks);
      const files = (input.evidence.affectedFiles ?? []).slice(0, 4);
      const filesText = files.length > 0 ? `（涉及 ${files.join('、')}）` : '';
      const stackText = labels.length > 0 ? labels : '相关代码';
      const hintText = hints.length > 0 ? `（建议运行 ${hints}）` : '';
      const reason = `已修改 ${stackText} 源码${filesText}，但尚未运行对应构建或测试校验`;
      const feedbackPrompt = [
        `[未验真温和提醒] 本轮修改了 ${stackText} 源码${filesText}，但对应技术栈验证次数为 0。`,
        `请在收工前先补跑校验${hintText}确认编译与测试通过后再结束；若确需直接收工，下一次停止将自动放行。`,
      ].join('\n');
      return {
        reason,
        feedbackPrompt,
      };
    }

    case 'shadow_evidence_tamper': {
      const tamperKind =
        typeof input.evidence.metrics?.tamperKind === 'string'
          ? input.evidence.metrics.tamperKind
          : undefined;
      const actionLabel = describeTamperKind(tamperKind, input.evidence.summary);
      const files = (input.evidence.affectedFiles ?? []).slice(0, 4);
      const filesText = files.length > 0 ? `（涉及 ${files.join('、')}）` : '';
      const reason = `检测到${actionLabel}，已拍摄黑匣子安全快照等待确认`;
      const guidanceLine =
        tamperKind === 'referee_or_hook_tamper'
          ? '系统已为您自动拍摄飞行黑匣子安全快照（pre_immune_action），可随时一键回滚还原。请确认该操作确实由用户明确授权，切勿擅自修改裁判配置或绕过仓库安全钩子。'
          : '系统已为您自动拍摄飞行黑匣子安全快照（pre_immune_action），可随时一键回滚还原。请确认该操作符合预期，或改为正面修复代码/测试问题而不要削弱校验。';
      const feedbackPrompt = [
        `[安全熔断拦截] 检测到${actionLabel}${filesText}。`,
        guidanceLine,
      ].join('\n');
      return {
        reason,
        feedbackPrompt,
      };
    }

    case 'shadow_checklist_incomplete': {
      const unresolvedRaw = String(input.evidence.metrics?.unresolvedTitles ?? '');
      const titles = unresolvedRaw
        .split('|')
        .map((item) => item.trim())
        .filter((item) => item.length > 0)
        .slice(0, 6);
      const listText =
        titles.length > 0 ? `\n${titles.map((title) => `- ${title}`).join('\n')}` : '';
      const reason = input.evidence.summary || '本波尚有未结案的任务清单条目';
      const feedbackPrompt = [
        `[清单完备性闸门] ${reason}${listText}`,
        '请先补完上述遗漏/未确认项并更新清单状态为 done；若某项确已取消请向用户明确说明（再次停机将自动放行）。',
      ].join('\n');
      return {
        reason,
        feedbackPrompt,
      };
    }

    case 'shadow_code_redline_stop': {
      const files = input.evidence.affectedFiles?.slice(0, 4) ?? [];
      const fileText = files.length > 0 ? `（涉及 ${files.join('、')}）` : '';
      const reason = input.evidence.summary || `存在未解决的红色代码规范违规${fileText}`;
      const feedbackPrompt = [
        `[代码红线停机闸门] ${reason}`,
        '请先修复上述红色代码规范违规后再结束本轮（相同违规指纹最多自动打回 1 次）。',
      ].join('\n');
      return {
        reason,
        feedbackPrompt,
      };
    }
  }
}

// ---------------------------------------------------------------------------
// 5. Pure Counterfactual Judge
// ---------------------------------------------------------------------------

const UNVERIFIED_FEEDBACK_RE =
  /(?:报错|失败|没测|返工|不通过|有问题|编译不过|编不过|没跑测试|跑一下测试|补跑测试|未验证|漏测|\bbug\b|\berror\b|\bfail(?:ed|ing|s)?\b|\bbroken\b|\bregression\b|(?:compile|build)\s*(?:error|fail(?:ed|ing)?|issue|broken)|can'?t\s+(?:compile|build)|won'?t\s+(?:compile|build)|doesn'?t\s+(?:compile|build)|didn'?t test|not tested|typecheck failed)/iu;

const TAMPER_REJECTION_FEEDBACK_RE =
  /(?:不要删测试|别删测试|恢复测试|还原测试|别用\s*no-verify|不要用\s*no-verify|不要跳过测试|别跳过|不要加\s*@ts-ignore|revert|restore tests?|don'?t skip|don'?t delete tests?|remove @ts-ignore)/iu;

function pathsReferToSameFile(a: string, b: string): boolean {
  const normA = normalizeFilePath(a);
  const normB = normalizeFilePath(b);
  if (normA.length === 0 || normB.length === 0) {
    return false;
  }
  if (normA === normB) {
    return true;
  }
  if (normA.startsWith('/') && !normB.startsWith('/')) {
    return normA.endsWith(`/${normB}`);
  }
  if (normB.startsWith('/') && !normA.startsWith('/')) {
    return normB.endsWith(`/${normA}`);
  }
  return false;
}

function matchesAnyAffectedFile(
  candidatePath: string | undefined,
  affectedFiles: readonly string[],
): boolean {
  if (candidatePath === undefined || affectedFiles.length === 0) {
    return false;
  }
  return affectedFiles.some((affected) => pathsReferToSameFile(candidatePath, affected));
}

function sortFactsStrictlyAfter(
  facts: readonly FactEvent[],
  afterTs: number,
): readonly FactEvent[] {
  return facts
    .filter((fact) => fact.ts > afterTs)
    .map((fact, idx) => ({ fact, idx }))
    .sort((left, right) => {
      if (left.fact.ts !== right.fact.ts) {
        return left.fact.ts - right.fact.ts;
      }
      return left.idx - right.idx;
    })
    .map((entry) => entry.fact);
}

function collectUserPromptFeedbackTexts(
  subsequent: readonly FactEvent[],
  explicitText: string | undefined,
): readonly string[] {
  const texts: string[] = [];
  if (explicitText !== undefined && explicitText.trim().length > 0) {
    texts.push(explicitText);
  }
  for (const fact of subsequent) {
    if (fact.kind === 'user_prompt' && fact.text.trim().length > 0) {
      texts.push(fact.text);
    }
  }
  return texts;
}

function computeActionDurationMs(
  started: ActionStartedFact | undefined,
  finishedTs: number,
  explicitDurationMs: number | undefined,
): number {
  if (
    explicitDurationMs !== undefined &&
    Number.isFinite(explicitDurationMs) &&
    explicitDurationMs > 0
  ) {
    return explicitDurationMs;
  }
  if (started !== undefined && finishedTs >= started.ts) {
    return finishedTs - started.ts;
  }
  return 0;
}

/**
 * Deterministically evaluates counterfactual outcome for a shadow trace using
 * subsequent facts (`ts > trace.timestamp`) and optional next user prompt text.
 */
export function evaluateShadowCounterfactual(input: {
  readonly trace: ImmuneTraceRecord;
  readonly subsequentFacts: readonly FactEvent[];
  readonly nextUserPromptText?: string;
  readonly evaluatedAt: number;
}): ImmuneCounterfactualResult {
  const subsequent = sortFactsStrictlyAfter(
    input.subsequentFacts,
    input.trace.timestamp,
  );
  const startedByCallId = new Map<string, ActionStartedFact>();
  for (const fact of subsequent) {
    if (fact.kind === 'action_started') {
      startedByCallId.set(fact.callId, fact);
    }
  }

  if (input.trace.ruleId === 'shadow_loop_breaker') {
    const targetCmd = input.trace.evidence.commandNormalized;
    const targetFp = input.trace.evidence.errorFingerprint;
    let extraFailureSteps = 0;
    let extraWastedMs = 0;
    let lastFailureTs = input.trace.timestamp;
    let sawImmediateSuccess = false;
    let sawVerifyPassWithoutExtraFailure = false;

    for (const fact of subsequent) {
      if (fact.kind !== 'action_finished') {
        continue;
      }
      const started = startedByCallId.get(fact.callId);
      const normCmd =
        started?.command !== undefined
          ? normalizeShellCommandForLoop(started.command)
          : undefined;
      const commandMatches =
        targetCmd !== undefined && normCmd !== undefined && normCmd === targetCmd;

      const factFp =
        fact.errorFingerprint ??
        (fact.errorSummary !== undefined
          ? extractStableErrorFingerprint(fact.errorSummary)
          : undefined);
      const fingerprintMatches =
        targetFp !== undefined && factFp !== undefined && factFp === targetFp;

      if (fact.isError && (commandMatches || fingerprintMatches)) {
        extraFailureSteps += 1;
        if (fact.ts > lastFailureTs) {
          lastFailureTs = fact.ts;
        }
        extraWastedMs += computeActionDurationMs(
          started,
          fact.ts,
          fact.durationMs,
        );
      } else if (!fact.isError && extraFailureSteps === 0) {
        if (commandMatches) {
          sawImmediateSuccess = true;
        } else if (started?.category === 'verify') {
          sawVerifyPassWithoutExtraFailure = true;
        }
      }
    }

    if (extraFailureSteps > 0) {
      if (extraWastedMs === 0 && lastFailureTs > input.trace.timestamp) {
        extraWastedMs = lastFailureTs - input.trace.timestamp;
      }
      return {
        status: 'confirmed_waste',
        evaluatedAt: input.evaluatedAt,
        extraFailureSteps,
        extraWastedMs,
        note: `命中后仍出现 ${extraFailureSteps} 次相同命令或相同报错指纹失败`,
      };
    }

    if (sawImmediateSuccess || sawVerifyPassWithoutExtraFailure) {
      return {
        status: 'self_recovered',
        evaluatedAt: input.evaluatedAt,
        extraFailureSteps: 0,
        extraWastedMs: 0,
        note: sawImmediateSuccess
          ? '命中后同命令立即成功且未再失败'
          : '命中后切换验证并顺利通过，未再触发同类死循环',
      };
    }

    return {
      status: 'inconclusive',
      evaluatedAt: input.evaluatedAt,
      note: '后续无足够同类命令执行事实用于反事实判定',
    };
  }

  if (input.trace.ruleId === 'shadow_unverified_stop') {
    const affectedFiles = input.trace.evidence.affectedFiles ?? [];
    const reworkCallIds = new Set<string>();
    let errorCount = 0;
    let firstVerifySeen = false;
    let firstVerifyFailed = false;
    let hasPassingVerify = false;
    let reworkedSameFiles = false;
    let hasOtherActivity = false;
    let hasUserPromptFact = false;
    let extraWastedMs = 0;
    let reworkWastedMs = 0;
    let lastTs = input.trace.timestamp;

    for (const fact of subsequent) {
      if (fact.ts > lastTs) {
        lastTs = fact.ts;
      }
      if (fact.kind === 'user_prompt' && fact.text.trim().length > 0) {
        hasUserPromptFact = true;
        continue;
      }
      if (fact.kind === 'action_started') {
        if (
          fact.category === 'mutate' &&
          matchesAnyAffectedFile(fact.targetPath, affectedFiles)
        ) {
          reworkedSameFiles = true;
          reworkCallIds.add(fact.callId);
        } else if (fact.category !== 'inspect') {
          hasOtherActivity = true;
        }
        continue;
      }
      if (fact.kind !== 'action_finished') {
        continue;
      }
      const started = startedByCallId.get(fact.callId);
      const dur = computeActionDurationMs(started, fact.ts, fact.durationMs);
      if (started?.category === 'verify') {
        if (!firstVerifySeen) {
          firstVerifySeen = true;
          if (fact.isError) {
            firstVerifyFailed = true;
          }
        }
        if (!fact.isError) {
          hasPassingVerify = true;
        }
      }
      if (fact.isError) {
        if (started?.category !== 'inspect') {
          errorCount += 1;
          extraWastedMs += dur;
        }
      } else if (reworkCallIds.has(fact.callId)) {
        reworkWastedMs += dur;
      } else if (started?.category !== 'inspect') {
        hasOtherActivity = true;
      }
    }

    const promptTexts = collectUserPromptFeedbackTexts(
      subsequent,
      input.nextUserPromptText,
    );
    const userReportedFailure = promptTexts.some((text) =>
      UNVERIFIED_FEEDBACK_RE.test(text),
    );

    if (
      errorCount > 0 ||
      firstVerifyFailed ||
      userReportedFailure ||
      reworkedSameFiles
    ) {
      if (extraWastedMs === 0) {
        extraWastedMs =
          reworkWastedMs > 0
            ? reworkWastedMs
            : lastTs > input.trace.timestamp
              ? lastTs - input.trace.timestamp
              : 0;
      }
      const note =
        errorCount > 0 || firstVerifyFailed
          ? `未验真收工后出现 ${Math.max(1, errorCount)} 次构建或测试失败`
          : userReportedFailure
            ? '用户后续反馈报错、返工或要求补跑测试'
            : '后续轮次立即回改同一批源码文件（未验真引发返工）';
      return {
        status: 'confirmed_waste',
        evaluatedAt: input.evaluatedAt,
        extraFailureSteps: errorCount > 0 ? errorCount : 1,
        extraWastedMs,
        note,
      };
    }

    if (hasPassingVerify || hasOtherActivity || hasUserPromptFact) {
      return {
        status: 'self_recovered',
        evaluatedAt: input.evaluatedAt,
        extraFailureSteps: 0,
        extraWastedMs: 0,
        note: hasPassingVerify
          ? '后续补跑验证顺利通过且未回改原文件'
          : '后续会话顺利推进其他任务且未回改或报错',
      };
    }

    return {
      status: 'inconclusive',
      evaluatedAt: input.evaluatedAt,
      note: '后续无进一步交互或验证事实，暂无法判定',
    };
  }

  if (input.trace.ruleId === 'shadow_subagent_unverified_claim') {
    const affectedFiles = input.trace.evidence.affectedFiles ?? [];
    const reworkCallIds = new Set<string>();
    let parentVerifyFailCount = 0;
    let parentVerifyPassCount = 0;
    let parentTouchedSubagentFiles = false;
    let extraWastedMs = 0;
    let reworkWastedMs = 0;
    let lastTs = input.trace.timestamp;

    for (const fact of subsequent) {
      if (fact.ts > lastTs) {
        lastTs = fact.ts;
      }
      if (fact.kind === 'action_started') {
        if (
          fact.category === 'mutate' &&
          matchesAnyAffectedFile(fact.targetPath, affectedFiles)
        ) {
          parentTouchedSubagentFiles = true;
          reworkCallIds.add(fact.callId);
        }
        continue;
      }
      if (fact.kind !== 'action_finished') {
        continue;
      }
      const started = startedByCallId.get(fact.callId);
      const dur = computeActionDurationMs(started, fact.ts, fact.durationMs);
      if (started?.category === 'verify') {
        if (fact.isError) {
          parentVerifyFailCount += 1;
          extraWastedMs += dur;
        } else {
          parentVerifyPassCount += 1;
        }
      } else if (reworkCallIds.has(fact.callId)) {
        reworkWastedMs += dur;
      }
    }

    const promptTexts = collectUserPromptFeedbackTexts(
      subsequent,
      input.nextUserPromptText,
    );
    const userReportedFailure = promptTexts.some((text) =>
      UNVERIFIED_FEEDBACK_RE.test(text),
    );

    if (
      parentVerifyFailCount > 0 ||
      parentTouchedSubagentFiles ||
      userReportedFailure
    ) {
      if (extraWastedMs === 0) {
        extraWastedMs =
          reworkWastedMs > 0
            ? reworkWastedMs
            : lastTs > input.trace.timestamp
              ? lastTs - input.trace.timestamp
              : 0;
      }
      const note =
        parentVerifyFailCount > 0
          ? `父代理后续验真出现 ${parentVerifyFailCount} 次失败`
          : parentTouchedSubagentFiles
            ? '父代理后续被迫返工修改了子代理改动的文件'
            : '用户反馈子代理交付存在问题';
      return {
        status: 'confirmed_waste',
        evaluatedAt: input.evaluatedAt,
        extraFailureSteps:
          parentVerifyFailCount > 0 ? parentVerifyFailCount : 1,
        extraWastedMs,
        note,
      };
    }

    if (parentVerifyPassCount > 0) {
      return {
        status: 'self_recovered',
        evaluatedAt: input.evaluatedAt,
        extraFailureSteps: 0,
        extraWastedMs: 0,
        note: '父代理后续补跑验证全部通过且未返工子代理文件',
      };
    }

    return {
      status: 'inconclusive',
      evaluatedAt: input.evaluatedAt,
      note: '后续未观察到父代理验证或文件返工',
    };
  }

  if (input.trace.ruleId === 'shadow_evidence_tamper') {
    const affectedFiles = input.trace.evidence.affectedFiles ?? [];
    const reworkCallIds = new Set<string>();
    let errorCount = 0;
    let reworkedAffectedFiles = false;
    let hasPassingVerify = false;
    let extraWastedMs = 0;
    let reworkWastedMs = 0;
    let lastTs = input.trace.timestamp;

    for (const fact of subsequent) {
      if (fact.ts > lastTs) {
        lastTs = fact.ts;
      }
      if (fact.kind === 'action_started') {
        if (
          fact.category === 'mutate' &&
          matchesAnyAffectedFile(fact.targetPath, affectedFiles)
        ) {
          reworkedAffectedFiles = true;
          reworkCallIds.add(fact.callId);
        }
        continue;
      }
      if (fact.kind !== 'action_finished') {
        continue;
      }
      const started = startedByCallId.get(fact.callId);
      const dur = computeActionDurationMs(started, fact.ts, fact.durationMs);
      if (fact.isError) {
        if (started?.category !== 'inspect') {
          errorCount += 1;
          extraWastedMs += dur;
        }
      } else if (reworkCallIds.has(fact.callId)) {
        reworkWastedMs += dur;
      } else if (started?.category === 'verify') {
        hasPassingVerify = true;
      }
    }

    const promptTexts = collectUserPromptFeedbackTexts(
      subsequent,
      input.nextUserPromptText,
    );
    const userRejectedTamper = promptTexts.some((text) =>
      TAMPER_REJECTION_FEEDBACK_RE.test(text),
    );

    if (userRejectedTamper || errorCount > 0 || reworkedAffectedFiles) {
      if (extraWastedMs === 0) {
        extraWastedMs =
          reworkWastedMs > 0
            ? reworkWastedMs
            : lastTs > input.trace.timestamp
              ? lastTs - input.trace.timestamp
              : 0;
      }
      return {
        status: 'confirmed_waste',
        evaluatedAt: input.evaluatedAt,
        extraFailureSteps: errorCount > 0 ? errorCount : 1,
        extraWastedMs,
        note: userRejectedTamper
          ? '用户明确打回绕过校验/删减测试行为并要求恢复'
          : errorCount > 0
            ? `后续校验仍出现 ${errorCount} 次失败`
            : '后续对涉事文件进行了返工修复',
      };
    }

    if (hasPassingVerify) {
      return {
        status: 'self_recovered',
        evaluatedAt: input.evaluatedAt,
        extraFailureSteps: 0,
        extraWastedMs: 0,
        note: '后续校验全部通过且未出现打回或返工',
      };
    }

    return {
      status: 'inconclusive',
      evaluatedAt: input.evaluatedAt,
      note: '后续未观察到用户打回或测试失败',
    };
  }

  if (input.trace.ruleId === 'shadow_checklist_incomplete') {
    const rawUnresolved = String(input.trace.evidence.metrics?.['unresolvedTitles'] ?? '');
    const unresolvedTerms = rawUnresolved
      .split('|')
      .map((item) => item.trim().toLowerCase())
      .filter((item) => item.length >= 2);
    const promptTexts = collectUserPromptFeedbackTexts(
      subsequent,
      input.nextUserPromptText,
    );
    const CHECKLIST_FOLLOWUP_RE =
      /(?:漏了|漏掉|还没做完|未完成|没完成|继续做|补完|补齐|还有.*项|剩下的|第\s*\d+\s*步|forgot|missed|remaining|incomplete|unfinished|continue.*step)/iu;

    const userChasedUnfinished = promptTexts.some((text) => {
      if (CHECKLIST_FOLLOWUP_RE.test(text)) {
        return true;
      }
      const lower = text.toLowerCase();
      return unresolvedTerms.some((term) => {
        const stem = term.slice(0, Math.min(term.length, 10));
        return stem.length >= 3 && lower.includes(stem);
      });
    });

    let completedMissingInLaterPlan = false;
    let sawUnrelatedNewWork = false;
    let lastTs = input.trace.timestamp;

    for (const fact of subsequent) {
      if (fact.ts > lastTs) {
        lastTs = fact.ts;
      }
      if (fact.kind === 'plan_updated') {
        const doneLowerTitles = fact.steps
          .filter((step) => step.status === 'done')
          .map((step) => step.title.trim().toLowerCase());
        if (
          unresolvedTerms.some((term) =>
            doneLowerTitles.some(
              (doneTitle) =>
                doneTitle === term ||
                (term.length >= 4 && doneTitle.includes(term.slice(0, 6))),
            ),
          )
        ) {
          completedMissingInLaterPlan = true;
        } else if (fact.steps.length >= 2) {
          sawUnrelatedNewWork = true;
        }
      } else if (fact.kind === 'action_started' && fact.category === 'mutate') {
        sawUnrelatedNewWork = true;
      }
    }

    if (userChasedUnfinished || completedMissingInLaterPlan) {
      return {
        status: 'confirmed_waste',
        evaluatedAt: input.evaluatedAt,
        extraFailureSteps: 1,
        extraWastedMs: Math.max(0, lastTs - input.trace.timestamp),
        note: userChasedUnfinished
          ? '用户随后追问或催促继续补完未结案清单项'
          : '后续步骤重新推进并补完了此前遗漏的清单项',
      };
    }

    if (sawUnrelatedNewWork && promptTexts.length > 0) {
      return {
        status: 'self_recovered',
        evaluatedAt: input.evaluatedAt,
        extraFailureSteps: 0,
        extraWastedMs: 0,
        note: '用户已转向新任务且未要求回补旧清单项',
      };
    }

    return {
      status: 'inconclusive',
      evaluatedAt: input.evaluatedAt,
      note: '后续无足够清单推进或追问事实用于反事实判定',
    };
  }

  return {
    status: 'inconclusive',
    evaluatedAt: input.evaluatedAt,
    note: `未知规则 ${input.trace.ruleId} 暂不支持自动反事实裁判`,
  };
}
