import type {
  L2DiagnosisRequest,
  L2TriggerReason,
  SessionProjection,
  WorkspaceGroundTruth,
} from '../domain/types.js';
import type {
  EventIngestionPort,
  GroundTruthPort,
  SemanticDiagnoserPort,
  SessionEnginePort,
} from '../ports/index.js';

/**
 * Output of one offline replay run.
 *
 * The projection is always the deterministic Layer 2 state. Annotations produced
 * during the run are visible through `projection.annotations` (the engine owns
 * verification), never merged into Layer 1 facts.
 *
 * `groundTruth` is optional and purely additive: it is a *read-only* snapshot of
 * the real workspace captured after the replay, used by the report to compare
 * "what the log claims changed" against "what actually changed on disk".
 */
export interface ReplayResult {
  readonly sourcePath: string;
  readonly projection: SessionProjection;
  readonly warnings: readonly string[];
  readonly groundTruth?: WorkspaceGroundTruth;
}

export interface ReplayServiceDeps {
  readonly ingestion: EventIngestionPort;
  readonly diagnoser: SemanticDiagnoserPort;
  readonly createEngine: () => SessionEnginePort;
  /** Optional read-only workspace ground truth (e.g. `git status` / `git diff --stat`). */
  readonly groundTruth?: GroundTruthPort;
  /** Hard budget on L2 model calls per replay (default 8). Keeps long sessions cheap. */
  readonly maxL2Calls?: number;
  /** How many L2 diagnoses may run in flight at once (default 3). */
  readonly concurrency?: number;
}

/** Hard stop for pathological engines that keep emitting brand new L2 triggers. */
const MAX_L2_ROUNDS = 128;

/** Default L2 budget: a 94-turn session must never fan out into 100 LLM requests. */
const DEFAULT_MAX_L2_CALLS = 8;

const DEFAULT_CONCURRENCY = 3;

/** Episodes with 1-2 actions are too thin to be worth a model call. */
const MICRO_EPISODE_ACTION_LIMIT = 2;

/**
 * Scheduling priority: an explicit alert review always wins over the generic
 * "episode closed" narrative request for the *same* episode.
 */
const TRIGGER_PRIORITY: Readonly<Record<L2TriggerReason, number>> = {
  alert_review: 0,
  manual_request: 1,
  episode_closed: 2,
};

function triggerPriority(trigger: L2DiagnosisRequest): number {
  return TRIGGER_PRIORITY[trigger.reason] ?? 3;
}

function compareTriggers(left: L2DiagnosisRequest, right: L2DiagnosisRequest): number {
  const priority = triggerPriority(left) - triggerPriority(right);
  if (priority !== 0) {
    return priority;
  }
  const time = left.episode.startedAt - right.episode.startedAt;
  if (time !== 0) {
    return time;
  }
  if (left.episode.id === right.episode.id) {
    return 0;
  }
  return left.episode.id < right.episode.id ? -1 : 1;
}

interface TriggerSelection {
  readonly selected: readonly L2DiagnosisRequest[];
  /** Candidates left out of this round (budget or micro-phase filtering). */
  readonly dropped: number;
  /** True when the L2 budget is what forced the truncation. */
  readonly budgetLimited: boolean;
}

/**
 * Choose which pending L2 requests to actually diagnose this round.
 *
 * Strategy (deterministic, no clocks, no randomness):
 *  1. Dedupe by target episode, keeping `alert_review` over `episode_closed`.
 *  2. Alert reviews / manual requests first (highest diagnostic value).
 *  3. Then closed episodes in chronological order; 1-2 action micro phases are
 *     skipped whenever the session has more phases than the L2 budget.
 *  4. When still over budget, keep the *most recent* core phases (the part of
 *     the story a human is actively asking about), then emit them in
 *     chronological order so the narrative still reads left-to-right.
 */
function selectTriggers(options: {
  readonly pending: readonly L2DiagnosisRequest[];
  readonly handled: ReadonlySet<string>;
  readonly remaining: number;
  readonly maxCalls: number;
  readonly totalEpisodes: number;
}): TriggerSelection {
  const { pending, handled, remaining, maxCalls, totalEpisodes } = options;

  const bestByEpisode = new Map<string, L2DiagnosisRequest>();
  for (const trigger of pending) {
    if (handled.has(trigger.episode.id)) {
      continue;
    }
    const existing = bestByEpisode.get(trigger.episode.id);
    if (existing === undefined || compareTriggers(trigger, existing) < 0) {
      bestByEpisode.set(trigger.episode.id, trigger);
    }
  }

  const candidates = [...bestByEpisode.values()];
  if (candidates.length === 0) {
    return { selected: [], dropped: 0, budgetLimited: false };
  }
  if (remaining <= 0) {
    return { selected: [], dropped: candidates.length, budgetLimited: true };
  }

  const important = candidates.filter((trigger) => triggerPriority(trigger) < 2).sort(compareTriggers);
  const closed = candidates.filter((trigger) => triggerPriority(trigger) >= 2);
  const keepMicroPhases = totalEpisodes <= maxCalls;
  const coreClosed = keepMicroPhases
    ? closed
    : closed.filter((trigger) => trigger.episode.actionCount > MICRO_EPISODE_ACTION_LIMIT);

  const ordered = [...important, ...coreClosed.sort(compareTriggers)];
  if (ordered.length <= remaining) {
    return {
      selected: ordered,
      dropped: candidates.length - ordered.length,
      budgetLimited: false,
    };
  }

  const selectedImportant = important.slice(0, remaining);
  const leftover = Math.max(0, remaining - selectedImportant.length);
  const recentCore = [...coreClosed]
    .sort((left, right) => right.episode.startedAt - left.episode.startedAt)
    .slice(0, leftover)
    .sort(compareTriggers);

  const selected = [...selectedImportant, ...recentCore];
  return {
    selected,
    dropped: candidates.length - selected.length,
    budgetLimited: true,
  };
}

/** Run `worker` over `items` in fixed-size batches, preserving order. */
async function runWithConcurrency<T>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T) => Promise<void>,
): Promise<void> {
  for (let start = 0; start < items.length; start += concurrency) {
    const batch = items.slice(start, start + concurrency);
    await Promise.all(batch.map((item) => worker(item)));
  }
}

/**
 * Application service: replay a recorded agent session through the ports.
 *
 * Deliberately I/O free — everything external arrives through the injected ports,
 * which keeps this orchestrator unit-testable without touching the filesystem.
 */
export class ReplayService {
  private readonly deps: ReplayServiceDeps;

  constructor(deps: ReplayServiceDeps) {
    this.deps = deps;
  }

  async replayFile(sourcePath: string): Promise<ReplayResult> {
    const data = await this.deps.ingestion.ingestFromSource(sourcePath);
    const warnings: string[] = [...data.warnings];

    const engine = this.deps.createEngine();
    engine.appendAll(data.events);

    const maxCalls = Math.max(0, normalizePositive(this.deps.maxL2Calls, DEFAULT_MAX_L2_CALLS));
    const concurrency = Math.max(1, normalizePositive(this.deps.concurrency, DEFAULT_CONCURRENCY));

    const handled = new Set<string>();
    let issued = 0;
    let budgetWarned = false;

    for (let round = 0; round < MAX_L2_ROUNDS; round += 1) {
      const projection = engine.getProjection();
      const selection = selectTriggers({
        pending: projection.pendingL2Triggers,
        handled,
        remaining: maxCalls - issued,
        maxCalls,
        totalEpisodes: projection.episodes.length,
      });

      if (selection.selected.length === 0) {
        warnBudget(selection, warnings, issued, () => budgetWarned, () => {
          budgetWarned = true;
        });
        break;
      }

      for (const trigger of selection.selected) {
        handled.add(trigger.episode.id);
      }
      issued += selection.selected.length;

      await runWithConcurrency(selection.selected, concurrency, async (trigger) => {
        try {
          const annotation = await this.deps.diagnoser.diagnose(trigger);
          const stored = engine.attachAnnotation(annotation);
          if (stored.verificationStatus === 'rejected_hallucination') {
            const reason = stored.rejectionReason ?? 'cited facts contradict Layer 2 evidence';
            warnings.push(
              `annotation ${stored.id} for episode ${stored.targetEpisodeId} rejected by kernel: ${reason}`,
            );
          }
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          warnings.push(
            `diagnoser "${this.deps.diagnoser.name}" failed for episode ${trigger.episode.id}: ${message}`,
          );
        }
      });

      warnBudget(selection, warnings, issued, () => budgetWarned, () => {
        budgetWarned = true;
      });
    }

    const projection = engine.getProjection();
    const groundTruth = await this.inspectGroundTruth(projection, warnings);

    return {
      sourcePath,
      projection,
      warnings,
      ...(groundTruth === undefined ? {} : { groundTruth }),
    };
  }

  /** Optional read-only workspace check; failures degrade to a warning. */
  private async inspectGroundTruth(
    projection: SessionProjection,
    warnings: string[],
  ): Promise<WorkspaceGroundTruth | undefined> {
    const port = this.deps.groundTruth;
    if (port === undefined) {
      return undefined;
    }
    const cwd = projection.cwd;
    if (cwd.length === 0) {
      warnings.push('ground truth inspection skipped: session has no cwd recorded');
      return undefined;
    }
    try {
      return await port.inspect(cwd);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      warnings.push(`ground truth inspection failed for ${cwd}: ${message}`);
      return undefined;
    }
  }
}

function warnBudget(
  selection: TriggerSelection,
  warnings: string[],
  issued: number,
  isWarned: () => boolean,
  markWarned: () => void,
): void {
  if (!selection.budgetLimited || selection.dropped <= 0 || isWarned()) {
    return;
  }
  markWarned();
  warnings.push(
    `已按上限截断 L2 语义诊断至 ${issued} 个关键阶段（本轮另有 ${selection.dropped} 个阶段未送诊断，可用 --max-llm 调整上限）`,
  );
}

function normalizePositive(value: number | undefined, fallback: number): number {
  if (value === undefined || !Number.isFinite(value)) {
    return fallback;
  }
  return value;
}
