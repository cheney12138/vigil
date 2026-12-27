import type { TrapMemoryPort } from '../../adapters/smartflow/trap-memory.js';
import type {
  ActionStartedFact,
  FactEvent,
  HistoricalTrapMatch,
  WorkspaceHistoricalTrapInput,
} from '../../domain/types.js';
import { errorMessage, nonEmpty, normalizeCwdKey } from './session-helpers.js';

const MAX_LOOKUP_CACHE_ENTRIES = 128;

const COMMAND_TOOL_NAMES: ReadonlySet<string> = new Set([
  'bash',
  'shell',
  'exec_command',
  'run_command',
  'execute_command',
  'command',
]);

export interface TrapLookupTrackerOptions {
  readonly memory: TrapMemoryPort;
  readonly onLog?: (message: string) => void;
}

interface CachedLookupResult {
  readonly match: HistoricalTrapMatch | undefined;
}

function sliceLatestTurnFacts(facts: readonly FactEvent[]): readonly FactEvent[] {
  for (let index = facts.length - 1; index >= 0; index -= 1) {
    if (facts[index]?.kind === 'user_prompt') {
      return facts.slice(index);
    }
  }
  return facts;
}

function isQualifyingCommandAction(
  started: ActionStartedFact | undefined,
  finishedTool: string,
): boolean {
  if (started !== undefined) {
    if (started.category === 'verify') {
      return true;
    }
    if (nonEmpty(started.command) !== undefined) {
      return true;
    }
    if (started.category === 'mutate' || started.category === 'inspect') {
      return false;
    }
  }
  const lower = (started?.tool ?? finishedTool).trim().toLowerCase();
  return COMMAND_TOOL_NAMES.has(lower);
}

function isSameMatch(
  existing: WorkspaceHistoricalTrapInput | undefined,
  waveId: string,
  match: HistoricalTrapMatch,
): boolean {
  if (existing === undefined || existing.waveId !== waveId) {
    return false;
  }
  return (
    existing.match.fingerprint === match.fingerprint &&
    existing.match.fixSummary === match.fixSummary &&
    existing.match.occurrenceCount === match.occurrenceCount
  );
}

/**
 * In-memory, bounded-cache tracker that recalls historical SmartFlow traps when
 * an active or failing workspace wave hits a command/verify error.
 *
 * Lookups happen synchronously on fact-batch ingestion (`observeFacts`), so
 * `LiveDaemon.getWorkspaces()` stays <0.1ms and purely reads `getHistoricalTrapMap()`.
 */
export class TrapLookupTracker {
  private readonly memory: TrapMemoryPort;
  private readonly onLog?: (message: string) => void;
  private readonly byCwd = new Map<string, WorkspaceHistoricalTrapInput>();
  private readonly lookupCache = new Map<string, CachedLookupResult>();
  private closed = false;

  constructor(options: TrapLookupTrackerOptions) {
    this.memory = options.memory;
    if (options.onLog !== undefined) {
      this.onLog = options.onLog;
    }
  }

  observeFacts(
    cwd: string,
    waveId: string,
    projectName: string,
    facts: readonly FactEvent[],
    isWavePassing: boolean,
  ): boolean {
    if (this.closed) {
      return false;
    }
    const cwdKey = normalizeCwdKey(cwd);
    if (cwdKey.length === 0) {
      return false;
    }

    const callMap = new Map<string, ActionStartedFact>();
    for (const fact of facts) {
      if (fact.kind === 'action_started') {
        callMap.set(fact.callId, fact);
      }
    }

    const turnFacts = sliceLatestTurnFacts(facts);
    for (let index = turnFacts.length - 1; index >= 0; index -= 1) {
      const fact = turnFacts[index];
      if (fact === undefined || fact.kind !== 'action_finished') {
        continue;
      }
      const started = callMap.get(fact.callId);

      // A passing verify after earlier actions means no unrecovered error remains.
      if (!fact.isError) {
        if (started?.category === 'verify') {
          if (isWavePassing || this.byCwd.has(cwdKey)) {
            return this.byCwd.delete(cwdKey);
          }
          return false;
        }
        continue;
      }

      if (!isQualifyingCommandAction(started, fact.tool)) {
        continue;
      }

      const errorText = nonEmpty(fact.errorSummary) ?? nonEmpty(fact.outputSummary);
      if (errorText === undefined) {
        continue;
      }

      const cacheKey = `${cwdKey}::${fact.id}`;
      let match: HistoricalTrapMatch | undefined;
      const cached = this.lookupCache.get(cacheKey);
      if (cached !== undefined) {
        // Refresh insertion order for LRU behavior.
        this.lookupCache.delete(cacheKey);
        this.lookupCache.set(cacheKey, cached);
        match = cached.match;
      } else {
        try {
          match = this.memory.lookup({
            toolName: started?.tool ?? fact.tool,
            ...(started?.command === undefined ? {} : { command: started.command }),
            errorText,
            projectName,
          });
        } catch (error) {
          this.onLog?.(`trap memory lookup failed for ${cwdKey}: ${errorMessage(error)}`);
          match = undefined;
        }
        this.setCache(cacheKey, { match });
      }

      if (match === undefined) {
        return this.byCwd.delete(cwdKey);
      }
      const existing = this.byCwd.get(cwdKey);
      if (isSameMatch(existing, waveId, match)) {
        return false;
      }
      this.byCwd.set(cwdKey, { waveId, match });
      return true;
    }

    const existing = this.byCwd.get(cwdKey);
    if (existing !== undefined && (isWavePassing || existing.waveId !== waveId)) {
      return this.byCwd.delete(cwdKey);
    }
    return false;
  }

  getHistoricalTrapMap(): ReadonlyMap<string, WorkspaceHistoricalTrapInput> {
    return this.byCwd;
  }

  prune(activeCwdKeys: ReadonlySet<string>): void {
    for (const cwdKey of this.byCwd.keys()) {
      if (!activeCwdKeys.has(cwdKey)) {
        this.byCwd.delete(cwdKey);
      }
    }
  }

  close(): void {
    if (this.closed) {
      return;
    }
    this.closed = true;
    this.byCwd.clear();
    this.lookupCache.clear();
    try {
      this.memory.close();
    } catch {
      // Ignore close errors on shutdown.
    }
  }

  private setCache(key: string, value: CachedLookupResult): void {
    if (this.lookupCache.has(key)) {
      this.lookupCache.delete(key);
    } else if (this.lookupCache.size >= MAX_LOOKUP_CACHE_ENTRIES) {
      const oldest = this.lookupCache.keys().next();
      if (oldest.done !== true) {
        this.lookupCache.delete(oldest.value);
      }
    }
    this.lookupCache.set(key, value);
  }
}
