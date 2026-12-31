import { classifyAction, normalizeErrorFingerprint } from './action-classifier.js';
import { isSyntheticKeepaliveFact } from './cache-warmth.js';
import { isVerificationOutputFeature } from './code-change-analyzer.js';
import type {
  Episode,
  FactEvent,
  HealthLevel,
  L2DiagnosisRequest,
  L2TriggerReason,
  RuleAlert,
  RuleAlertCode,
  SemanticAnnotation,
  TurnProjection,
} from './types.js';

// ---------------------------------------------------------------------------
// Thresholds
// ---------------------------------------------------------------------------

export interface AnomalyThresholds {
  /** Yellow light: consecutive mutations with zero probe/verify in between. */
  unverifiedMutationWatch: number;
  /** Red light: same, but worse. */
  unverifiedMutationAlert: number;
  /** Consecutive identical error fingerprints. */
  errorLoopAlert: number;
  /** Yellow light: same file rewritten N times without a green verify. */
  fileChurnWatch: number;
  /** Red light: same file rewritten N times without a green verify. */
  fileChurnAlert: number;
  /** Yellow light: new write directories beyond the exploration focus set. */
  scopeDriftWatchDirs: number;
  /** Yellow light: same file/range read N times. */
  duplicateReadWatch: number;
}

export const DEFAULT_ANOMALY_THRESHOLDS: AnomalyThresholds = Object.freeze({
  unverifiedMutationWatch: 6,
  unverifiedMutationAlert: 12,
  errorLoopAlert: 4,
  fileChurnWatch: 6,
  fileChurnAlert: 10,
  scopeDriftWatchDirs: 3,
  duplicateReadWatch: 3,
});

const SEVERITY_RANK: Readonly<Record<RuleAlert['severity'], number>> = {
  watch: 1,
  alert: 2,
};

const RECENT_FACT_WINDOW = 24;
const MAX_PENDING_TRIGGERS = 32;

// ---------------------------------------------------------------------------
// Layer 3 guardrail: verify an LLM annotation against Layer 1 + Layer 2 facts
// ---------------------------------------------------------------------------

function sameAnnotation(annotation: SemanticAnnotation, patch: Partial<SemanticAnnotation>): SemanticAnnotation {
  return { ...annotation, ...patch };
}

/**
 * Deterministic anti-hallucination guard for probabilistic annotations.
 *
 * Never mutates Layer 1/2 — it only labels the annotation itself:
 *  - `degraded_offline` is passed through untouched (no LLM, no judgment);
 *  - empty / unknown `citedFactIds` => `rejected_hallucination`;
 *  - a `grounded_progress` claim on an episode (or, when the annotation targets a
 *    turn, on the whole turn) with zero verification evidence (no passing verify,
 *    no runtime probe) => `rejected_hallucination`;
 *  - otherwise => `accepted`.
 *
 * The optional `turns` argument is fully backwards compatible: when omitted (or
 * when the targeted turn is not present) the episode-level check is used as before.
 * Turn-level checking is what stops a "mutation in one episode, verification in
 * the next" turn from being wrongly rejected as hallucinated progress.
 */
export function verifyAnnotation(
  annotation: SemanticAnnotation,
  factsById: ReadonlyMap<string, FactEvent>,
  episodes: readonly Episode[],
  turns?: readonly TurnProjection[],
  knownFactIds?: ReadonlySet<string>,
): SemanticAnnotation {
  if (annotation.verificationStatus === 'degraded_offline') {
    return annotation;
  }

  const cited = annotation.citedFactIds;
  if (cited.length === 0) {
    return sameAnnotation(annotation, {
      verificationStatus: 'rejected_hallucination',
      rejectionReason: '批注未引用任何 FactEvent ID，无法回溯证据。',
    });
  }

  const unknown = cited.filter(
    (factId) => !factsById.has(factId) && !(knownFactIds?.has(factId) ?? false),
  );
  if (unknown.length > 0) {
    return sameAnnotation(annotation, {
      verificationStatus: 'rejected_hallucination',
      rejectionReason: `批注引用了不存在的 FactEvent：${unknown.slice(0, 3).join(', ')}。`,
    });
  }

  if (annotation.verdict === 'grounded_progress') {
    const turn =
      annotation.targetTurnId === undefined || turns === undefined
        ? undefined
        : turns.find((candidate) => candidate.id === annotation.targetTurnId);
    if (turn !== undefined) {
      if (
        turn.deliveryReceipt?.verdict === 'failing_exit' ||
        turn.deliveryReceipt?.verdict === 'unverified_mutation'
      ) {
        return sameAnnotation(annotation, {
          verificationStatus: 'rejected_hallucination',
          rejectionReason: `轮次 ${turn.id} 当前交付状态为 ${turn.deliveryReceipt.verdict}，无法支撑 grounded_progress。`,
        });
      }
      if (turn.evidenceLevel === 'failing_loop' || turn.evidenceLevel === 'unverified_mutation') {
        return sameAnnotation(annotation, {
          verificationStatus: 'rejected_hallucination',
          rejectionReason: `轮次 ${turn.id} 当前实证等级为 ${turn.evidenceLevel}，无法支撑 grounded_progress。`,
        });
      }
      // Turn-level verdict: the loop may have been closed by a *later* episode of
      // the same turn, so judge the whole turn, not just the representative episode.
      const turnMutatedWithoutEvidence =
        turn.mutationCount > 0 && turn.verifyPassCount === 0 && turn.probeCount === 0;
      if (turnMutatedWithoutEvidence) {
        return sameAnnotation(annotation, {
          verificationStatus: 'rejected_hallucination',
          rejectionReason: `轮次 ${turn.id} 有 ${turn.mutationCount} 次修改但零验证通过、零运行时探测，无法支撑 grounded_progress。`,
        });
      }
      if (turn.verifyFailCount > 0 && turn.verifyPassCount === 0 && turn.probeCount === 0) {
        return sameAnnotation(annotation, {
          verificationStatus: 'rejected_hallucination',
          rejectionReason: `轮次 ${turn.id} 校验失败且零验证通过，无法支撑 grounded_progress。`,
        });
      }
    } else {
      const episode = episodes.find((candidate) => candidate.id === annotation.targetEpisodeId);
      if (episode !== undefined) {
        if (
          episode.evidenceLevel === 'failing_loop' ||
          episode.evidenceLevel === 'unverified_mutation'
        ) {
          return sameAnnotation(annotation, {
            verificationStatus: 'rejected_hallucination',
            rejectionReason: `Episode ${episode.id} 当前实证等级为 ${episode.evidenceLevel}，无法支撑 grounded_progress。`,
          });
        }
        if (episode.ruleAlerts.some((alert) => alert.code === 'error_loop' && alert.resolved !== true)) {
          return sameAnnotation(annotation, {
            verificationStatus: 'rejected_hallucination',
            rejectionReason: `Episode ${episode.id} 存在未解决的 error_loop，无法支撑 grounded_progress。`,
          });
        }
        const mutatedWithoutEvidence =
          episode.mutationCount > 0 && episode.verifyPassCount === 0 && episode.probeCount === 0;
        if (mutatedWithoutEvidence) {
          return sameAnnotation(annotation, {
            verificationStatus: 'rejected_hallucination',
            rejectionReason: `Episode ${episode.id} 有 ${episode.mutationCount} 次修改但零验证通过、零运行时探测，无法支撑 grounded_progress。`,
          });
        }
        if (episode.verifyFailCount > 0 && episode.verifyPassCount === 0 && episode.probeCount === 0) {
          return sameAnnotation(annotation, {
            verificationStatus: 'rejected_hallucination',
            rejectionReason: `Episode ${episode.id} 校验失败且零验证通过，无法支撑 grounded_progress。`,
          });
        }
      }
    }
  }

  return sameAnnotation(annotation, {
    verificationStatus: 'accepted',
    rejectionReason: undefined,
  });
}

// ---------------------------------------------------------------------------
// L1 rule evaluation
// ---------------------------------------------------------------------------

interface AlertDraft {
  readonly code: RuleAlertCode;
  readonly severity: RuleAlert['severity'];
  readonly episodeId: string;
  readonly title: string;
  readonly detail: string;
  readonly factIds: readonly string[];
  readonly metricValue: number;
  readonly threshold: number;
  readonly detectedAt: number;
  readonly resolved?: boolean;
}

export interface AnomalyEvaluationInput {
  readonly sessionId: string;
  readonly userPrompt: string;
  readonly facts: readonly FactEvent[];
  readonly episodes: readonly Episode[];
  readonly now?: number;
  readonly recentWindowSize?: number;
  readonly archivedExploredDirs?: ReadonlySet<string>;
}

export interface AnomalyEvaluationResult {
  readonly alerts: readonly RuleAlert[];
  readonly health: HealthLevel;
  readonly triggers: readonly L2DiagnosisRequest[];
}

export interface AnomalyEngineOptions {
  readonly thresholds?: Partial<AnomalyThresholds>;
}

/**
 * An L2 request is stored as a *spec* and materialized on read, so the payload
 * always reflects the final ledger state regardless of ingestion order
 * (batch replay vs incremental streaming).
 */
interface PendingTriggerSpec {
  readonly key: string;
  readonly reason: L2TriggerReason;
  readonly episodeId: string;
}

function dirnameOf(filePath: string): string {
  const normalized = filePath.replace(/\\/g, '/');
  const index = normalized.lastIndexOf('/');
  if (index <= 0) {
    return index === 0 ? '/' : '.';
  }
  return normalized.slice(0, index);
}

function alertKey(code: RuleAlertCode, episodeId: string): string {
  return `${code}:${episodeId}`;
}

function healthOf(alerts: readonly RuleAlert[]): HealthLevel {
  let health: HealthLevel = 'healthy';
  for (const alert of alerts) {
    if (alert.resolved) {
      continue;
    }
    if (alert.severity === 'alert') {
      return 'alert';
    }
    health = 'watch';
  }
  return health;
}

function isBenignSearchExit(tool: string, category: string | undefined, summary: string | undefined): boolean {
  if (category !== 'inspect' && tool !== 'grep') {
    return false;
  }
  const text = (summary ?? '').trim();
  if (text.length === 0) {
    return true;
  }
  if (/^\(no output\)\s*command exited with code 1$/i.test(text)) {
    return true;
  }
  if (/\*\*\s*build succeeded\s*\*\*/i.test(text) && !/\berror:/i.test(text)) {
    return true;
  }
  return false;
}

function isShellExecToolName(tool: string): boolean {
  const lowerTool = tool.trim().toLowerCase();
  return (
    lowerTool === 'bash' ||
    lowerTool === 'run_command' ||
    lowerTool === 'run_shell_command' ||
    lowerTool === 'shell' ||
    lowerTool === 'exec_command' ||
    lowerTool === 'mcp_agy-fast_fast_run_checks' ||
    lowerTool === 'mcp_agy_fast_fast_run_checks'
  );
}

const HARD_SECURITY_DENIAL_PATTERN =
  /(?:\brm\s+-[a-zA-Z]*r[a-zA-Z]*f|\brm\s+-[a-zA-Z]*f[a-zA-Z]*r|\bgit\s+push\b|\bsudo\b|\b(?:safety|security)\s+policy\b|\bpolicy\s+(?:hard[-_\s]?deny|violation|forbidden|block(?:ed)?)\b|\bhard[-_\s]?deny\b|\bdangerous\s+command\b|\b(?:forbidden|prohibited|unauthorized|secret\s+access)\b|\b(?:secret|credential|private[_\s-]?key|api[_\s-]?key|id_rsa)\b|(?:^|[\s/'"])\.(?:ssh|env)(?:$|[\s/'".]))/i;

/**
 * Identify benign third-party pre-tool hook soft blocks (e.g. read quota guards
 * or confirmation prompts) so they do not falsely trigger `error_loop`, while
 * preserving hard security denials on high-risk commands.
 */
export function isBenignPluginPreToolHookBlock(
  errorSummary: string | undefined,
  category?: string,
  tool?: string,
): boolean {
  const text = (errorSummary ?? '').trim();
  if (text.length === 0) {
    return false;
  }
  const hasPreToolHookDenial = /(?:tool call denied|blocked|denied) by pre-tool hook/i.test(text);
  if (!hasPreToolHookDenial) {
    return false;
  }
  if (
    /(?:用户已在\s*Vigil\s*灵动岛直接回答|已在\s*Vigil\s*灵动岛(?:直接)?(?:回答|确认|回复)|无需再次调用\s*ask_question)/iu.test(
      text,
    )
  ) {
    return true;
  }
  if (HARD_SECURITY_DENIAL_PATTERN.test(text)) {
    return false;
  }
  const lowerCategory = category?.trim().toLowerCase();
  if (lowerCategory === 'read') {
    return true;
  }
  if (lowerCategory === 'inspect' && tool !== undefined && !isShellExecToolName(tool)) {
    return true;
  }
  if (/\b(?:read quota guard|quota guard|billion[-_\s]?context)\b/i.test(text)) {
    return true;
  }
  if (/\bre-call\b/i.test(text) && /\bonce more\b/i.test(text)) {
    return true;
  }
  if (/\b(?:if full read is strictly required|read targeted|use this outline)\b/i.test(text)) {
    return true;
  }
  return false;
}

const BENIGN_UPSTREAM_RETRY_PATTERNS: readonly RegExp[] = [
  /\bapi\s+error\s*\(attempt\s+\d+\)/iu,
  /\bno\s+capacity\s+available\b/iu,
  /\b(?:http\s+503|status\s+503|503\s+service\s+unavailable|service\s+unavailable|temporarily\s+unavailable|overloaded_error)\b/iu,
  /\b(?:http\s+429|rate[_ ]limit(?:ed)?|too\s+many\s+requests)\b/iu,
];

/**
 * Identify transient upstream LLM/provider capacity or rate-limit retries so they
 * do not falsely trigger code `error_loop` alerts.
 */
export function isBenignUpstreamRetryError(errorSummary: string | undefined): boolean {
  const text = (errorSummary ?? '').trim();
  if (text.length === 0) {
    return false;
  }
  return BENIGN_UPSTREAM_RETRY_PATTERNS.some((pattern) => pattern.test(text));
}

function extractCommandDirs(command: string | undefined): string[] {
  if (!command) {
    return [];
  }
  const dirs: string[] = [];
  const tokenRegex = /(?:^|[\s"'=])((?:\/|\.{1,2}\/)?[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)+)/g;
  let match: RegExpExecArray | null;
  while ((match = tokenRegex.exec(command)) !== null) {
    const token = match[1];
    if (!token || token.startsWith('http://') || token.startsWith('https://')) {
      continue;
    }
    const clean = token.replace(/['"`),;:]+$/g, '');
    if (clean.length === 0) {
      continue;
    }
    dirs.push(clean);
    dirs.push(dirnameOf(clean));
  }
  return dirs;
}

const EMPTY_EXPLORED_DIRS: readonly string[] = [];
const exploredDirsCache = new WeakMap<FactEvent, readonly string[]>();

/**
 * Pure deterministic extractor of explored directory paths from an `inspect`
 * or `probe` action fact (memoized per frozen `FactEvent` via `WeakMap`).
 */
export function extractExploredDirsFromFact(fact: FactEvent): readonly string[] {
  if (fact.kind !== 'action_started') {
    return EMPTY_EXPLORED_DIRS;
  }
  if (fact.category !== 'inspect' && fact.category !== 'probe') {
    return EMPTY_EXPLORED_DIRS;
  }
  const cached = exploredDirsCache.get(fact);
  if (cached !== undefined) {
    return cached;
  }
  const dirs: string[] = [];
  if (fact.targetPath !== undefined && fact.targetPath.length > 0) {
    dirs.push(dirnameOf(fact.targetPath));
  }
  for (const cmdDir of extractCommandDirs(fact.command)) {
    dirs.push(cmdDir);
  }
  const frozen = Object.freeze(dirs);
  exploredDirsCache.set(fact, frozen);
  return frozen;
}

function isExemptDriftDir(dir: string): boolean {
  const normalized = dir.replace(/\\/g, '/').toLowerCase();
  return /(^|\/)(tests?|__tests__|spec|specs|scripts|docs)(\/|$)/.test(normalized);
}

function isDirExplored(targetDir: string, explored: ReadonlySet<string>): boolean {
  if (explored.has(targetDir)) {
    return true;
  }
  const normTarget = targetDir.replace(/\\/g, '/');
  for (const candidate of explored) {
    const normCand = candidate.replace(/\\/g, '/').replace(/\/+$/, '');
    if (normCand.length <= 1) {
      continue;
    }
    if (normTarget.endsWith(`/${normCand}`) || normTarget === normCand) {
      return true;
    }
    if (normTarget.startsWith(`${normCand}/`) || normTarget.includes(`/${normCand}/`)) {
      return true;
    }
  }
  return false;
}

function isGenericErrorFingerprint(fingerprint: string): boolean {
  return (
    fingerprint.length === 0 ||
    fingerprint === 'unknown' ||
    /^(?:command )?exited with code <n>$/.test(fingerprint) ||
    /^exit code <n>$/.test(fingerprint)
  );
}

interface CallMeta {
  readonly category: string;
  readonly tool: string;
  readonly command?: string;
  readonly startedOrder: number;
}

const MAX_REGISTERED_ALERTS = 256;
const MAX_EMITTED_TRIGGER_KEYS = 512;

/**
 * Deterministic Layer 1 anomaly engine.
 *
 * Rules are recomputed from the append-only fact ledger on every evaluation
 * (pure function of the ledger), while the alert registry and the L2 trigger
 * dedupe keys are stateful so repeated evaluation never duplicates output.
 */
export class AnomalyEngine {
  private readonly thresholds: AnomalyThresholds;
  private readonly registry = new Map<string, RuleAlert>();
  private readonly emittedTriggerKeys = new Set<string>();
  private pendingSpecs: PendingTriggerSpec[] = [];
  private lastInput: AnomalyEvaluationInput | undefined;
  private lastHealth: HealthLevel = 'healthy';

  constructor(options?: AnomalyEngineOptions) {
    this.thresholds = { ...DEFAULT_ANOMALY_THRESHOLDS, ...(options?.thresholds ?? {}) };
  }

  getThresholds(): AnomalyThresholds {
    return { ...this.thresholds };
  }

  getHealth(): HealthLevel {
    return this.lastHealth;
  }

  getAlerts(): readonly RuleAlert[] {
    return [...this.registry.values()].sort(compareAlerts);
  }

  /** Materialized from the latest ledger state; deterministic across repeated reads. */
  getPendingTriggers(): readonly L2DiagnosisRequest[] {
    const input = this.lastInput;
    if (input === undefined) {
      return [];
    }
    const alerts = this.getAlerts();
    const requests: L2DiagnosisRequest[] = [];
    for (const spec of this.pendingSpecs) {
      const request = this.buildRequest(spec, alerts, input);
      if (request !== undefined) {
        requests.push(request);
      }
    }
    return requests.sort(compareTriggers);
  }

  consumePendingTriggers(): readonly L2DiagnosisRequest[] {
    const pending = this.getPendingTriggers();
    this.pendingSpecs = [];
    return pending;
  }

  /** Gate: L2 may only run on yellow/red review, episode close, or explicit request. */
  shouldTriggerL2(reason: L2TriggerReason = 'manual_request'): boolean {
    switch (reason) {
      case 'manual_request':
      case 'episode_closed':
        return true;
      case 'alert_review':
        return this.lastHealth !== 'healthy';
      default:
        return false;
    }
  }

  reset(): void {
    this.registry.clear();
    this.emittedTriggerKeys.clear();
    this.pendingSpecs = [];
    this.lastInput = undefined;
    this.lastHealth = 'healthy';
  }

  evaluate(input: AnomalyEvaluationInput): AnomalyEvaluationResult {
    this.lastInput = input;
    const facts = input.facts;
    const episodes = input.episodes;
    const factEpisode = new Map<string, string>();
    for (const episode of episodes) {
      for (const factId of episode.factIds) {
        factEpisode.set(factId, episode.id);
      }
    }

    const windowSize = input.recentWindowSize;
    const windowStart =
      windowSize !== undefined &&
      Number.isFinite(windowSize) &&
      windowSize > 0 &&
      facts.length > windowSize
        ? facts.length - Math.floor(windowSize)
        : 0;
    const windowFacts = windowStart > 0 ? facts.slice(windowStart) : facts;

    const callInfo = new Map<string, CallMeta>();
    const unmatchedFinishedCallIds = new Set<string>();
    for (let index = 0; index < windowFacts.length; index += 1) {
      const fact = windowFacts[index];
      if (fact === undefined) {
        continue;
      }
      if (fact.kind === 'action_started') {
        callInfo.set(fact.callId, {
          category: fact.category,
          tool: fact.tool,
          ...(fact.command === undefined ? {} : { command: fact.command }),
          startedOrder: index,
        });
      } else if (fact.kind === 'action_finished' && !callInfo.has(fact.callId)) {
        unmatchedFinishedCallIds.add(fact.callId);
      }
    }

    let prefixExploredDirs: Set<string> | undefined;
    if (windowStart > 0) {
      for (let index = 0; index < windowStart; index += 1) {
        const fact = facts[index];
        if (fact === undefined || fact.kind !== 'action_started') {
          continue;
        }
        if (fact.category === 'inspect' || fact.category === 'probe') {
          const dirs = extractExploredDirsFromFact(fact);
          if (dirs.length > 0) {
            if (prefixExploredDirs === undefined) {
              prefixExploredDirs = new Set<string>();
            }
            for (const dir of dirs) {
              prefixExploredDirs.add(dir);
            }
          }
        }
        if (unmatchedFinishedCallIds.has(fact.callId)) {
          callInfo.set(fact.callId, {
            category: fact.category,
            tool: fact.tool,
            ...(fact.command === undefined ? {} : { command: fact.command }),
            startedOrder: -1,
          });
          unmatchedFinishedCallIds.delete(fact.callId);
        }
      }
    }

    const drafts: AlertDraft[] = [
      ...this.ruleUnverifiedMutationStreak(windowFacts, factEpisode, callInfo),
      ...this.ruleErrorLoop(windowFacts, factEpisode, callInfo),
      ...this.ruleFileChurn(windowFacts, factEpisode, callInfo),
      ...this.ruleScopeDrift(windowFacts, factEpisode, input.archivedExploredDirs, prefixExploredDirs),
      ...this.ruleDuplicateRead(windowFacts, factEpisode),
    ];

    const lastGreenVerifyTs = findLastGreenVerifyTs(windowFacts, callInfo);
    const resolvedCodes = new Set<RuleAlertCode>([
      'unverified_mutation_streak',
      'file_churn',
      'error_loop',
      'scope_drift',
    ]);

    const escalated: RuleAlert[] = [];
    for (const draft of drafts) {
      const resolved =
        draft.resolved ??
        (resolvedCodes.has(draft.code) &&
          lastGreenVerifyTs !== undefined &&
          lastGreenVerifyTs > draft.detectedAt);
      const effectiveDraft: AlertDraft = resolved ? { ...draft, resolved: true } : draft;
      const key = alertKey(effectiveDraft.code, effectiveDraft.episodeId);
      const existing = this.registry.get(key);
      if (existing === undefined) {
        const alert = toRuleAlert(key, effectiveDraft);
        this.registry.set(key, alert);
        if (!alert.resolved) {
          escalated.push(alert);
        }
        continue;
      }
      const isEscalation =
        !effectiveDraft.resolved &&
        SEVERITY_RANK[effectiveDraft.severity] > SEVERITY_RANK[existing.severity];
      const keepExistingMetric =
        !isEscalation &&
        effectiveDraft.severity === existing.severity &&
        effectiveDraft.metricValue < existing.metricValue;
      const refreshed: RuleAlert =
        keepExistingMetric
          ? existing.resolved || !effectiveDraft.resolved
            ? existing
            : { ...existing, resolved: true }
          : SEVERITY_RANK[effectiveDraft.severity] >= SEVERITY_RANK[existing.severity]
            ? toRuleAlert(key, effectiveDraft)
            : { ...existing, ...(effectiveDraft.resolved ? { resolved: true } : {}) };
      this.registry.set(key, refreshed);
      if (isEscalation) {
        escalated.push(refreshed);
      }
    }

    // Also update any previously registered alerts that have now been resolved by a newer green verify.
    if (lastGreenVerifyTs !== undefined) {
      for (const [key, alert] of this.registry) {
        if (!alert.resolved && resolvedCodes.has(alert.code) && lastGreenVerifyTs > alert.detectedAt) {
          this.registry.set(key, { ...alert, resolved: true });
        }
      }
    }

    this.pruneRegistry();

    const alerts = this.getAlerts();
    this.lastHealth = healthOf(alerts);

    const episodeById = new Set<string>();
    for (const episode of episodes) {
      episodeById.add(episode.id);
    }

    // One review request per episode (not per rule, not per severity): the payload
    // is materialized from the latest state, so escalations refresh it instead of
    // flooding the L2 queue with near-identical requests.
    const specs: PendingTriggerSpec[] = [];
    for (const alert of escalated) {
      if (!episodeById.has(alert.episodeId)) {
        continue;
      }
      const key = `alert_review:${alert.episodeId}`;
      if (this.emittedTriggerKeys.has(key) || specs.some((spec) => spec.key === key)) {
        continue;
      }
      specs.push({ key, reason: 'alert_review', episodeId: alert.episodeId });
    }
    for (const episode of episodes) {
      if (episode.endedAt === undefined) {
        continue;
      }
      const key = `episode_closed:${episode.id}`;
      if (this.emittedTriggerKeys.has(key)) {
        continue;
      }
      specs.push({
        key,
        reason: 'episode_closed',
        episodeId: episode.id,
      });
    }

    const fresh: PendingTriggerSpec[] = [];
    for (const spec of specs) {
      if (this.emittedTriggerKeys.has(spec.key)) {
        continue;
      }
      this.emittedTriggerKeys.add(spec.key);
      this.pendingSpecs.push(spec);
      fresh.push(spec);
    }
    if (this.pendingSpecs.length > MAX_PENDING_TRIGGERS) {
      this.pendingSpecs = this.pendingSpecs.slice(-MAX_PENDING_TRIGGERS);
    }
    if (this.emittedTriggerKeys.size > MAX_EMITTED_TRIGGER_KEYS) {
      for (const key of this.emittedTriggerKeys) {
        const sepIdx = key.indexOf(':');
        const epId = sepIdx >= 0 ? key.slice(sepIdx + 1) : '';
        if (!episodeById.has(epId)) {
          this.emittedTriggerKeys.delete(key);
        }
      }
    }

    const triggers: L2DiagnosisRequest[] = [];
    for (const spec of fresh) {
      const request = this.buildRequest(spec, alerts, input);
      if (request !== undefined) {
        triggers.push(request);
      }
    }
    return { alerts, health: this.lastHealth, triggers };
  }

  private pruneRegistry(): void {
    if (this.registry.size <= MAX_REGISTERED_ALERTS) {
      return;
    }
    for (const [key, alert] of this.registry) {
      if (alert.resolved) {
        this.registry.delete(key);
        if (this.registry.size <= MAX_REGISTERED_ALERTS) {
          return;
        }
      }
    }
    while (this.registry.size > MAX_REGISTERED_ALERTS) {
      const oldestKey = this.registry.keys().next().value;
      if (oldestKey === undefined) {
        break;
      }
      this.registry.delete(oldestKey);
    }
  }

  private buildRequest(
    spec: PendingTriggerSpec,
    alerts: readonly RuleAlert[],
    input: AnomalyEvaluationInput,
  ): L2DiagnosisRequest | undefined {
    const episode = input.episodes.find((candidate) => candidate.id === spec.episodeId);
    if (episode === undefined) {
      return undefined;
    }
    return {
      sessionId: input.sessionId,
      userPrompt: input.userPrompt,
      episode,
      recentFacts: input.facts.slice(-RECENT_FACT_WINDOW),
      alerts: alerts.filter((alert) => alert.episodeId === spec.episodeId),
      reason: spec.reason,
    };
  }

  // --- rule 1: unverified_mutation_streak ---------------------------------

  private ruleUnverifiedMutationStreak(
    facts: readonly FactEvent[],
    factEpisode: ReadonlyMap<string, string>,
    callInfo: ReadonlyMap<string, CallMeta>,
  ): AlertDraft[] {
    const watch = this.thresholds.unverifiedMutationWatch;
    const alertAt = this.thresholds.unverifiedMutationAlert;
    const peaks = new Map<string, { severity: RuleAlert['severity']; metric: number; factIds: string[]; detectedAt: number }>();

    let streak = 0;
    let window: string[] = [];

    for (const fact of facts) {
      if (fact.kind === 'action_finished') {
        if (!fact.isError) {
          const category = callInfo.get(fact.callId)?.category;
          if (category === 'probe' || category === 'verify') {
            streak = 0;
            window = [];
          }
        }
        continue;
      }
      if (fact.kind !== 'action_started') {
        continue;
      }
      if (fact.category === 'mutate') {
        streak += 1;
        window.push(fact.id);
        if (streak < watch) {
          continue;
        }
        const episodeId = factEpisode.get(fact.id);
        if (episodeId === undefined) {
          continue;
        }
        const severity: RuleAlert['severity'] = streak >= alertAt ? 'alert' : 'watch';
        const previous = peaks.get(episodeId);
        if (previous === undefined || streak >= previous.metric) {
          peaks.set(episodeId, { severity, metric: streak, factIds: [...window], detectedAt: fact.ts });
        }
        continue;
      }
    }

    const drafts: AlertDraft[] = [];
    for (const [episodeId, peak] of peaks) {
      drafts.push({
        code: 'unverified_mutation_streak',
        severity: peak.severity,
        episodeId,
        title: '连续修改无实证',
        detail: `连续 ${peak.metric} 次修改动作之间没有任何校验或测试证据。`,
        factIds: peak.factIds,
        metricValue: peak.metric,
        threshold: peak.severity === 'alert' ? alertAt : watch,
        detectedAt: peak.detectedAt,
      });
    }
    return drafts;
  }

  // --- rule 2: error_loop --------------------------------------------------

  private ruleErrorLoop(
    facts: readonly FactEvent[],
    factEpisode: ReadonlyMap<string, string>,
    callInfo: ReadonlyMap<string, CallMeta>,
  ): AlertDraft[] {
    const limit = this.thresholds.errorLoopAlert;
    const peaks = new Map<
      string,
      { metric: number; factIds: string[]; detectedAt: number; resolved: boolean }
    >();
    const activePeakEpisodes = new Set<string>();

    let lastFingerprint: string | undefined;
    let lastErrorTool: string | undefined;
    let lastErrorCategory: string | undefined;
    let lastErrorCommand: string | undefined;
    let lastRawDetail: string | undefined;
    let lastErrorWasShellOrVerify = false;
    let mutatedSinceLastError = false;
    let currentStepFirstFinishedOrder = -1;
    let count = 0;
    let group: string[] = [];

    for (let order = 0; order < facts.length; order += 1) {
      const fact = facts[order];
      if (fact === undefined || isSyntheticKeepaliveFact(fact)) {
        continue;
      }
      if (fact.kind === 'user_prompt' || fact.kind === 'compaction') {
        lastFingerprint = undefined;
        lastErrorTool = undefined;
        lastErrorCategory = undefined;
        lastErrorCommand = undefined;
        lastRawDetail = undefined;
        lastErrorWasShellOrVerify = false;
        mutatedSinceLastError = false;
        currentStepFirstFinishedOrder = -1;
        count = 0;
        group = [];
        activePeakEpisodes.clear();
        continue;
      }
      if (fact.kind === 'action_started') {
        if (fact.category === 'mutate') {
          mutatedSinceLastError = true;
        }
        continue;
      }
      if (fact.kind !== 'action_finished') {
        continue;
      }
      const info = callInfo.get(fact.callId);
      if (!fact.isError) {
        // Reset when a non-read-only verify/probe succeeds, when a meaningful same-category
        // shell command succeeds, or when a non-shell/non-verify tool succeeds after its own error;
        // read-only shell commands (ls/cat/git status/rg/find/etc.) never clear build/test loops.
        const isReadOnlyShell =
          isShellExecToolName(fact.tool) &&
          (info?.category === 'inspect' ||
            (info?.command !== undefined &&
              classifyAction('bash', { command: info.command }) === 'inspect'));
        const sameCategory =
          info?.category !== undefined &&
          lastErrorCategory !== undefined &&
          info.category === lastErrorCategory;
        const failedFamily = inferVerifyFamilyFromCommand(lastErrorCommand);
        const passedFamily = inferVerifyFamilyFromCommand(info?.command);
        const verifyFamilyMatches =
          failedFamily === undefined || passedFamily === undefined || failedFamily === passedFamily;
        const resetsLoop =
          (!isReadOnlyShell &&
            verifyFamilyMatches &&
            (info?.category === 'verify' || info?.category === 'probe')) ||
          (lastErrorTool !== undefined &&
            (!lastErrorWasShellOrVerify
              ? fact.tool === lastErrorTool
              : isShellExecToolName(fact.tool) &&
                (lastErrorCategory === 'inspect'
                  ? sameCategory && fact.tool === lastErrorTool
                  : !isReadOnlyShell &&
                    verifyFamilyMatches &&
                    (sameCategory ||
                      lastErrorCategory === 'other' ||
                      info?.category === 'other'))));
        if (resetsLoop) {
          lastFingerprint = undefined;
          lastErrorTool = undefined;
          lastErrorCategory = undefined;
          lastErrorCommand = undefined;
          lastRawDetail = undefined;
          lastErrorWasShellOrVerify = false;
          mutatedSinceLastError = false;
          currentStepFirstFinishedOrder = -1;
          count = 0;
          group = [];
          for (const epId of activePeakEpisodes) {
            const peak = peaks.get(epId);
            if (peak !== undefined) {
              peak.resolved = true;
            }
          }
          activePeakEpisodes.clear();
        }
        continue;
      }
      if (isBenignSearchExit(fact.tool, info?.category, fact.errorSummary)) {
        continue;
      }
      if (isBenignPluginPreToolHookBlock(fact.errorSummary, info?.category, fact.tool)) {
        continue;
      }
      if (isBenignUpstreamRetryError(fact.errorSummary)) {
        continue;
      }
      const rawFingerprint =
        fact.errorFingerprint !== undefined && fact.errorFingerprint.length > 0
          ? fact.errorFingerprint
          : normalizeErrorFingerprint(fact.errorSummary ?? '');
      const baseFingerprint = rawFingerprint.length > 0 ? rawFingerprint : 'unknown';
      const outputFingerprint =
        isGenericErrorFingerprint(baseFingerprint) &&
        fact.outputSummary !== undefined &&
        fact.outputSummary.trim().length > 0
          ? normalizeErrorFingerprint(fact.outputSummary)
          : '';
      const effectiveBaseFingerprint =
        outputFingerprint.length > 0 && !isGenericErrorFingerprint(outputFingerprint)
          ? outputFingerprint
          : baseFingerprint;
      const fingerprint =
        isGenericErrorFingerprint(effectiveBaseFingerprint) &&
        info?.command !== undefined &&
        info.command.trim().length > 0
          ? `${effectiveBaseFingerprint}::${info.tool}::${info.command.trim().slice(0, 80)}`
          : effectiveBaseFingerprint;
      const rawDetail = normalizeRawErrorDetail(fact.errorSummary, fact.outputSummary);
      const errorIsShellOrVerify = isShellExecToolName(fact.tool) || info?.category === 'verify';
      const isTddProgressAfterEdit =
        fingerprint === lastFingerprint &&
        mutatedSinceLastError &&
        errorIsShellOrVerify &&
        lastRawDetail !== undefined &&
        rawDetail.length > 0 &&
        rawDetail !== lastRawDetail;
      if (fingerprint !== lastFingerprint || isTddProgressAfterEdit) {
        activePeakEpisodes.clear();
        lastFingerprint = fingerprint;
        lastErrorTool = fact.tool;
        lastErrorCategory = info?.category;
        lastErrorCommand = info?.command;
        lastRawDetail = rawDetail;
        lastErrorWasShellOrVerify = errorIsShellOrVerify;
        mutatedSinceLastError = false;
        currentStepFirstFinishedOrder = order;
        count = 1;
        group = [fact.id];
      } else if (
        info !== undefined &&
        info.startedOrder >= 0 &&
        currentStepFirstFinishedOrder >= 0 &&
        info.startedOrder < currentStepFirstFinishedOrder
      ) {
        // Same-batch parallel call dispatched before the model observed the previous error:
        // keep it in evidence, but count the whole parallel batch as 1 attempt.
        group.push(fact.id);
      } else {
        lastErrorTool = fact.tool;
        lastErrorCategory = info?.category;
        lastErrorCommand = info?.command;
        lastRawDetail = rawDetail;
        lastErrorWasShellOrVerify = errorIsShellOrVerify;
        mutatedSinceLastError = false;
        currentStepFirstFinishedOrder = order;
        count += 1;
        group.push(fact.id);
      }
      if (count < limit) {
        continue;
      }
      const episodeId = factEpisode.get(fact.id);
      if (episodeId === undefined) {
        continue;
      }
      const previous = peaks.get(episodeId);
      if (previous === undefined || count >= previous.metric) {
        peaks.set(episodeId, {
          metric: count,
          factIds: [...group],
          detectedAt: fact.ts,
          resolved: false,
        });
        activePeakEpisodes.add(episodeId);
      }
    }

    const drafts: AlertDraft[] = [];
    for (const [episodeId, peak] of peaks) {
      drafts.push({
        code: 'error_loop',
        severity: 'alert',
        episodeId,
        title: '同一错误反复出现',
        detail: `同一错误指纹连续出现 ${peak.metric} 次，疑似试错原地打转。`,
        factIds: peak.factIds,
        metricValue: peak.metric,
        threshold: limit,
        detectedAt: peak.detectedAt,
        ...(peak.resolved ? { resolved: true } : {}),
      });
    }
    return drafts;
  }

  // --- rule 3: file_churn --------------------------------------------------

  private ruleFileChurn(
    facts: readonly FactEvent[],
    factEpisode: ReadonlyMap<string, string>,
    callInfo: ReadonlyMap<string, CallMeta>,
  ): AlertDraft[] {
    const watch = this.thresholds.fileChurnWatch;
    const alertAt = this.thresholds.fileChurnAlert;

    interface ChurnEntry {
      count: number;
      factIds: string[];
      episodeId: string | undefined;
      path: string;
      detectedAt: number;
    }

    const counts = new Map<string, ChurnEntry>();
    // Per (episode, path) peaks survive the "green verify" reset, so the rule is
    // monotone in the ledger: an incident that already happened stays reported
    // and batch vs incremental ingestion converge on the same alert set.
    const peaks = new Map<string, ChurnEntry>();
    for (const fact of facts) {
      if (fact.kind === 'action_finished') {
        const meta = callInfo.get(fact.callId);
        if (meta?.category === 'verify' && !fact.isError) {
          const verifyStack = inferVerifyStackFromCommand(meta.command);
          if (verifyStack !== undefined) {
            for (const [key, entry] of counts) {
              const fileStack = inferFileStack(entry.path);
              if (fileStack === undefined || fileStack === verifyStack) {
                counts.delete(key);
              }
            }
          } else {
            // Do NOT wipe all languages' churn counts when verify command stack is unknown.
            for (const [key, entry] of counts) {
              if (inferFileStack(entry.path) === undefined) {
                counts.delete(key);
              }
            }
          }
        }
        continue;
      }
      if (fact.kind !== 'action_started' || fact.category !== 'mutate') {
        continue;
      }
      const path = fact.targetPath;
      if (path === undefined || path.length === 0) {
        continue;
      }
      const episodeId = factEpisode.get(fact.id);
      const key = `${episodeId ?? 'unknown'}::${path}`;
      const entry: ChurnEntry =
        counts.get(key) ?? { count: 0, factIds: [], episodeId, path, detectedAt: fact.ts };
      entry.count += 1;
      entry.factIds.push(fact.id);
      entry.detectedAt = fact.ts;
      counts.set(key, entry);

      const peak = peaks.get(key);
      if (peak === undefined || entry.count > peak.count) {
        peaks.set(key, {
          count: entry.count,
          factIds: [...entry.factIds],
          episodeId: entry.episodeId,
          path: entry.path,
          detectedAt: entry.detectedAt,
        });
      }
    }

    const worstPerEpisode = new Map<string, ChurnEntry>();
    for (const peak of peaks.values()) {
      if (peak.count < watch || peak.episodeId === undefined) {
        continue;
      }
      const existing = worstPerEpisode.get(peak.episodeId);
      if (existing === undefined || peak.count > existing.count) {
        worstPerEpisode.set(peak.episodeId, peak);
      }
    }

    const drafts: AlertDraft[] = [];
    for (const [episodeId, entry] of worstPerEpisode) {
      const severity: RuleAlert['severity'] = entry.count >= alertAt ? 'alert' : 'watch';
      drafts.push({
        code: 'file_churn',
        severity,
        episodeId,
        title: '单文件反复改写',
        detail: `${entry.path} 在成功验证前被连续改写 ${entry.count} 次（其间无通过验证）。`,
        factIds: entry.factIds,
        metricValue: entry.count,
        threshold: severity === 'alert' ? alertAt : watch,
        detectedAt: entry.detectedAt,
      });
    }
    return drafts;
  }

  // --- rule 4: scope_drift -------------------------------------------------

  private ruleScopeDrift(
    facts: readonly FactEvent[],
    factEpisode: ReadonlyMap<string, string>,
    archivedExploredDirs?: ReadonlySet<string>,
    prefixExploredDirs?: ReadonlySet<string>,
  ): AlertDraft[] {
    const watch = this.thresholds.scopeDriftWatchDirs;
    const explored = new Set<string>(archivedExploredDirs);
    if (prefixExploredDirs !== undefined) {
      for (const dir of prefixExploredDirs) {
        explored.add(dir);
      }
    }
    const exploredLookupCache = new Map<string, boolean>();
    const drift = new Map<string, { count: number; factIds: string[]; episodeId?: string; detectedAt: number }>();
    const resolvedDrafts: AlertDraft[] = [];

    const flushDrift = (resolved: boolean): void => {
      if (drift.size < watch) {
        drift.clear();
        return;
      }
      let totalWrites = 0;
      const factIds: string[] = [];
      let detectedAt = 0;
      let firstDriftAt = Number.POSITIVE_INFINITY;
      let episodeId: string | undefined;
      for (const entry of drift.values()) {
        totalWrites += entry.count;
        factIds.push(...entry.factIds);
        if (entry.detectedAt > detectedAt) {
          detectedAt = entry.detectedAt;
        }
        if (entry.detectedAt < firstDriftAt) {
          firstDriftAt = entry.detectedAt;
          episodeId = entry.episodeId ?? episodeId;
        }
      }
      const metric = drift.size;
      drift.clear();
      if (episodeId === undefined) {
        return;
      }
      const severity: RuleAlert['severity'] = metric >= watch * 2 ? 'alert' : 'watch';
      resolvedDrafts.push({
        code: 'scope_drift',
        severity,
        episodeId,
        title: '改动溢出探索范围',
        detail: `首次写入发生在 ${metric} 个从未探索过的目录（共 ${totalWrites} 次写入）。`,
        factIds,
        metricValue: metric,
        threshold: watch,
        detectedAt,
        ...(resolved ? { resolved: true } : {}),
      });
    };

    for (const fact of facts) {
      if (isSyntheticKeepaliveFact(fact)) {
        continue;
      }
      if (fact.kind === 'user_prompt') {
        flushDrift(true);
        continue;
      }
      if (fact.kind !== 'action_started') {
        continue;
      }
      if (fact.category === 'inspect' || fact.category === 'probe') {
        for (const dir of extractExploredDirsFromFact(fact)) {
          if (!explored.has(dir)) {
            explored.add(dir);
            exploredLookupCache.clear();
          }
        }
        continue;
      }
      if (fact.category !== 'mutate') {
        continue;
      }
      const path = fact.targetPath;
      if (path === undefined || path.length === 0) {
        continue;
      }
      const dir = dirnameOf(path);
      if (isExemptDriftDir(dir)) {
        continue;
      }
      let dirExplored = exploredLookupCache.get(dir);
      if (dirExplored === undefined) {
        dirExplored = isDirExplored(dir, explored);
        exploredLookupCache.set(dir, dirExplored);
      }
      if (dirExplored) {
        continue;
      }
      const entry = drift.get(dir) ?? { count: 0, factIds: [], detectedAt: fact.ts };
      entry.count += 1;
      entry.factIds.push(fact.id);
      entry.detectedAt = fact.ts;
      const episodeId = factEpisode.get(fact.id);
      if (episodeId !== undefined) {
        entry.episodeId = episodeId;
      }
      drift.set(dir, entry);
    }

    flushDrift(false);
    return resolvedDrafts;
  }

  // --- rule 5: duplicate_read ---------------------------------------------

  private ruleDuplicateRead(
    facts: readonly FactEvent[],
    factEpisode: ReadonlyMap<string, string>,
  ): AlertDraft[] {
    const watch = this.thresholds.duplicateReadWatch;
    const counts = new Map<
      string,
      { count: number; factIds: string[]; episodeId?: string; detectedAt: number; label: string }
    >();
    const resolvedKeys = new Map<
      string,
      { count: number; factIds: string[]; episodeId?: string; detectedAt: number; label: string; resolved: boolean }
    >();

    for (const fact of facts) {
      if (isSyntheticKeepaliveFact(fact)) {
        continue;
      }
      if (fact.kind === 'user_prompt' || fact.kind === 'compaction') {
        for (const [k, entry] of counts) {
          if (entry.count >= watch && entry.episodeId !== undefined) {
            resolvedKeys.set(k, { ...entry, resolved: true });
          }
        }
        counts.clear();
        continue;
      }
      if (fact.kind !== 'action_started') {
        continue;
      }
      if (fact.category === 'mutate') {
        const mutatedPath = fact.targetPath;
        if (mutatedPath !== undefined && mutatedPath.length > 0) {
          const prefix = `${mutatedPath}::`;
          for (const [k, entry] of counts) {
            if (k.startsWith(prefix)) {
              if (entry.count >= watch && entry.episodeId !== undefined) {
                resolvedKeys.set(k, { ...entry, resolved: true });
              }
              counts.delete(k);
            }
          }
        }
        continue;
      }
      if (fact.category !== 'inspect') {
        continue;
      }
      const path = fact.targetPath;
      if (path === undefined || path.length === 0) {
        continue;
      }
      const range = fact.readRange ?? '';
      const key = `${path}::${range}`;
      const label = range.length > 0 ? `${path} [${range}]` : path;
      const entry = counts.get(key) ?? { count: 0, factIds: [], detectedAt: fact.ts, label };
      entry.count += 1;
      entry.factIds.push(fact.id);
      entry.detectedAt = fact.ts;
      const episodeId = factEpisode.get(fact.id);
      if (entry.episodeId === undefined && episodeId !== undefined) {
        entry.episodeId = episodeId;
      }
      counts.set(key, entry);
      if (entry.count >= watch && entry.episodeId !== undefined) {
        resolvedKeys.delete(key);
      }
    }

    const drafts: AlertDraft[] = [];
    for (const entry of counts.values()) {
      if (entry.count < watch || entry.episodeId === undefined) {
        continue;
      }
      const severity: RuleAlert['severity'] = entry.count >= watch * 2 ? 'alert' : 'watch';
      drafts.push({
        code: 'duplicate_read',
        severity,
        episodeId: entry.episodeId,
        title: '同区间重复读取',
        detail: `${entry.label} 被重复读取 ${entry.count} 次，疑似上下文失忆或重复检索。`,
        factIds: entry.factIds,
        metricValue: entry.count,
        threshold: watch,
        detectedAt: entry.detectedAt,
      });
    }
    for (const [key, entry] of resolvedKeys) {
      if (counts.has(key) || entry.episodeId === undefined) {
        continue;
      }
      const severity: RuleAlert['severity'] = entry.count >= watch * 2 ? 'alert' : 'watch';
      drafts.push({
        code: 'duplicate_read',
        severity,
        episodeId: entry.episodeId,
        title: '同区间重复读取',
        detail: `${entry.label} 被重复读取 ${entry.count} 次，疑似上下文失忆或重复检索。`,
        factIds: entry.factIds,
        metricValue: entry.count,
        threshold: watch,
        detectedAt: entry.detectedAt,
        resolved: true,
      });
    }
    return drafts;
  }
}

function normalizeRawErrorDetail(errorSummary?: string, outputSummary?: string): string {
  const combined = `${errorSummary ?? ''}\n${outputSummary ?? ''}`
    .replace(/\u001b\[[0-9;?]*[A-Za-z]/g, ' ')
    .replace(/\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:[.,]\d+)?(?:Z|[+-]\d{2}:?\d{2})?/g, ' ')
    .replace(/\b\d{1,2}:\d{2}:\d{2}(?:[.,]\d+)?\b/g, ' ')
    .replace(/\b\d+(?:\.\d+)?\s*(?:ms|s)\b/gi, ' ')
    .replace(/\(\s*\d+\s*,\s*\d+\s*\)/g, '(<n>,<n>)')
    .replace(/(?::\d+){1,2}\b/g, '')
    .replace(/\bline\s+\d+\b/gi, 'line <n>')
    .replace(/\bcol(?:umn)?\s+\d+\b/gi, 'col <n>')
    .replace(/\s+/g, ' ')
    .trim();
  return combined.slice(0, 240);
}

function inferVerifyFamilyFromCommand(
  command: string | undefined,
): 'test' | 'typecheck' | 'build' | 'lint' | 'http' | undefined {
  if (command === undefined || command.trim().length === 0) {
    return undefined;
  }
  const lower = command.toLowerCase();
  if (/\b(?:curl|wget|httpie)\b/.test(lower)) return 'http';
  if (/\b(?:eslint|biome|prettier|golangci-lint|ruff|flake8|swiftlint|ktlint|checkstyle)\b|\blint\b/.test(lower)) {
    return 'lint';
  }
  if (/\b(?:tsc|typecheck|mypy|pyright|go\s+vet)\b/.test(lower)) return 'typecheck';
  if (
    /\b(?:vitest|jest|mocha|pytest|cargo\s+test|go\s+test|swift\s+test|npm\s+test|pnpm\s+test|yarn\s+test)\b/.test(lower) ||
    /\bmvnw?\b[^;&|\n]*\btest\b/.test(lower) ||
    /\bgradlew?\b[^;&|\n]*(?::|\s)test\b/.test(lower)
  ) {
    return 'test';
  }
  if (
    /\b(?:npm\s+run\s+build|pnpm\s+build|yarn\s+build|xcodebuild|swift\s+build|go\s+build|cargo\s+build)\b/.test(lower) ||
    /\bmvnw?\b[^;&|\n]*\b(?:compile|package|verify)\b/.test(lower) ||
    /\bgradlew?\b[^;&|\n]*(?::|\s)(?:build|compile|assemble)\b/.test(lower)
  ) {
    return 'build';
  }
  return undefined;
}

function inferVerifyStackFromCommand(command: string | undefined): string | undefined {
  if (command === undefined || command.trim().length === 0) {
    return undefined;
  }
  const lower = command.toLowerCase();
  if (/\b(?:swift|xcodebuild|mcak)\b/.test(lower)) return 'swift';
  if (/\b(?:pytest|mypy|ruff|pyright|python3?|flake8)\b/.test(lower)) return 'python';
  if (/\bgo\s+(?:test|build|vet|run)\b|\bgolangci-lint\b/.test(lower)) return 'go';
  if (/\b(?:mvn|mvnw|gradle|gradlew|javac|ktlint)\b/.test(lower)) return 'java';
  if (/\bcargo\b/.test(lower)) return 'rust';
  if (/\b(?:vitest|jest|mocha|tsc|typecheck|npm|pnpm|yarn|bun|eslint|biome|oxlint|vite|tsx|tsup|rollup|webpack|node)\b/.test(lower)) return 'ts';
  return undefined;
}

function inferFileStack(filePath: string): string | undefined {
  const lower = filePath.toLowerCase();
  if (lower.endsWith('.swift')) return 'swift';
  if (/\.(?:ts|tsx|js|jsx|mjs|cjs|mts|cts)$/.test(lower)) return 'ts';
  if (lower.endsWith('.py')) return 'python';
  if (lower.endsWith('.go')) return 'go';
  if (/\.(?:java|kt|kts)$/.test(lower)) return 'java';
  if (lower.endsWith('.rs')) return 'rust';
  return undefined;
}

function findLastGreenVerifyTs(
  facts: readonly FactEvent[],
  callInfo: ReadonlyMap<string, CallMeta>,
): number | undefined {
  let lastTs: number | undefined;
  for (const fact of facts) {
    if (fact.kind !== 'action_finished' || fact.isError) {
      continue;
    }
    const category = callInfo.get(fact.callId)?.category;
    if (
      category === 'verify' ||
      (category === 'probe' && isVerificationOutputFeature(fact.outputSummary))
    ) {
      if (lastTs === undefined || fact.ts > lastTs) {
        lastTs = fact.ts;
      }
    }
  }
  return lastTs;
}

function toRuleAlert(key: string, draft: AlertDraft): RuleAlert {
  return {
    id: `alert:${key}`,
    code: draft.code,
    severity: draft.severity,
    episodeId: draft.episodeId,
    title: draft.title,
    detail: draft.detail,
    factIds: [...draft.factIds],
    metricValue: draft.metricValue,
    threshold: draft.threshold,
    detectedAt: draft.detectedAt,
    ...(draft.resolved ? { resolved: true } : {}),
  };
}

function compareAlerts(left: RuleAlert, right: RuleAlert): number {
  if (left.detectedAt !== right.detectedAt) {
    return left.detectedAt - right.detectedAt;
  }
  if (left.code !== right.code) {
    return left.code < right.code ? -1 : 1;
  }
  return left.episodeId < right.episodeId ? -1 : left.episodeId > right.episodeId ? 1 : 0;
}

const TRIGGER_REASON_RANK: Readonly<Record<L2TriggerReason, number>> = {
  alert_review: 0,
  episode_closed: 1,
  manual_request: 2,
};

/** Deterministic queue order, independent of ingestion order. */
function compareTriggers(left: L2DiagnosisRequest, right: L2DiagnosisRequest): number {
  const rank = TRIGGER_REASON_RANK[left.reason] - TRIGGER_REASON_RANK[right.reason];
  if (rank !== 0) {
    return rank;
  }
  if (left.episode.id !== right.episode.id) {
    return left.episode.id < right.episode.id ? -1 : 1;
  }
  const leftSignature = left.alerts
    .map((alert) => alert.code)
    .sort()
    .join('+');
  const rightSignature = right.alerts
    .map((alert) => alert.code)
    .sort()
    .join('+');
  return leftSignature < rightSignature ? -1 : leftSignature > rightSignature ? 1 : 0;
}
