import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const DEFAULT_INITIAL_DELAY_MS = 30_000;
const DEFAULT_INTERVAL_MS = 15 * 60 * 1000;
const DEFAULT_SETTLED_DELAY_MS = 60_000;
const DEFAULT_MIN_COOLDOWN_MS = 5 * 60 * 1000;
const DEFAULT_LOOKBACK_DAYS = 14;
const DEFAULT_SYNC_TIMEOUT_MS = 30_000;
const DEFAULT_MINE_TIMEOUT_MS = 45_000;
const DEFAULT_COMPACT_INTERVAL_MS = 24 * 60 * 60 * 1000;
const DEFAULT_COMPACT_RETAIN_DAYS = 45;
const DEFAULT_COMPACT_TIMEOUT_MS = 180_000;
const DEFAULT_COMPACT_FAILURE_COOLDOWN_MS = 2 * 60 * 60 * 1000;
const DEFAULT_STARTUP_COMPACT_DELAY_MS = 60_000;
const DEFAULT_COMPACT_BUSY_DEFER_MS = 5 * 60 * 1000;
const MAX_COMPACT_BUSY_DEFERRALS = 12;

export interface SmartFlowSyncSummary {
  readonly syncedFiles: number;
  readonly newTurns: number;
  readonly newInvocations: number;
  readonly agySyncedFiles: number;
  readonly agyNewInvocations: number;
  readonly minedTraps?: number;
  readonly durationMs: number;
}

export interface SmartFlowBackgroundSyncerOptions {
  readonly cliPath?: string;
  readonly initialDelayMs?: number;
  readonly intervalMs?: number;
  readonly minCooldownMs?: number;
  readonly lookbackDays?: number;
  readonly syncTimeoutMs?: number;
  readonly mineTimeoutMs?: number;
  readonly compactIntervalMs?: number;
  readonly compactRetainDays?: number;
  readonly compactTimeoutMs?: number;
  readonly compactFailureCooldownMs?: number;
  readonly enableAutoCompact?: boolean;
  readonly maintenanceStatePath?: string | null;
  readonly isDaemonBusy?: () => boolean;
  readonly startupCompactDelayMs?: number;
  readonly runner?: (args: readonly string[], timeoutMs: number) => Promise<string>;
  readonly onSynced?: (summary: SmartFlowSyncSummary) => void;
  readonly onIdleAfterSync?: (summary: SmartFlowSyncSummary) => Promise<void> | void;
  readonly onError?: (detail: string) => void;
}

function resolveDefaultCliPath(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  const candidates = [
    resolve(here, '../../../../apps/smartflow-cli/dist/index.js'),
    resolve(here, '../../../apps/smartflow-cli/dist/index.js'),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      return candidate;
    }
  }
  return candidates[1] ?? resolve(here, '../../../apps/smartflow-cli/dist/index.js');
}

function resolveMaintenanceStatePath(
  explicitPath: string | null | undefined,
): string | null {
  if (explicitPath === null) {
    return null;
  }
  if (typeof explicitPath === 'string' && explicitPath.trim().length > 0) {
    return resolve(explicitPath);
  }
  if (process.env['VITEST'] === 'true') {
    return null;
  }
  return join(homedir(), '.smartflow', 'maintenance-state.json');
}

function readLastCompactAtMs(statePath: string): number {
  try {
    if (!existsSync(statePath)) {
      return 0;
    }
    const raw = readFileSync(statePath, 'utf8');
    const parsed = JSON.parse(raw) as unknown;
    if (isRecord(parsed)) {
      const value = parsed['lastCompactAtMs'];
      if (typeof value === 'number' && Number.isFinite(value) && value >= 0) {
        return value;
      }
    }
  } catch {
    // Missing or corrupt maintenance state triggers startup compact once idle
  }
  return 0;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function asFiniteNumber(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

function parseJsonPayload(stdout: string): unknown {
  const braceIndex = stdout.indexOf('{');
  if (braceIndex < 0) {
    throw new Error('SmartFlow CLI output did not contain JSON');
  }
  return JSON.parse(stdout.slice(braceIndex)) as unknown;
}

function extractSyncFields(payload: unknown): {
  readonly syncedFiles: number;
  readonly newTurns: number;
  readonly newInvocations: number;
  readonly agySyncedFiles: number;
  readonly agyNewInvocations: number;
} {
  const root = isRecord(payload) ? payload : {};
  const totals = isRecord(root.totals) ? root.totals : {};
  const syncedFiles = asFiniteNumber(totals.syncedFiles, 0);
  const newTurns = asFiniteNumber(totals.newTurns, 0);
  const newInvocations = asFiniteNumber(totals.newInvocations, 0);

  let agySyncedFiles = 0;
  let agyNewInvocations = 0;
  if (Array.isArray(root.byAgent)) {
    for (const row of root.byAgent) {
      if (isRecord(row) && row.agent === 'antigravity') {
        agySyncedFiles = asFiniteNumber(row.syncedFiles, 0);
        agyNewInvocations = asFiniteNumber(row.newInvocations, 0);
        break;
      }
    }
  }

  return {
    syncedFiles,
    newTurns,
    newInvocations,
    agySyncedFiles,
    agyNewInvocations,
  };
}

function extractMinedTraps(payload: unknown): number | undefined {
  const root = isRecord(payload) ? payload : {};
  const discovered = isRecord(root.discovered) ? root.discovered : {};
  return typeof discovered.trap === 'number' && Number.isFinite(discovered.trap)
    ? discovered.trap
    : undefined;
}

/**
 * Periodically invokes the SmartFlow CLI (`sync` + `mine`) in a child process
 * so trace ingestion and deterministic trap mining stay fresh without blocking
 * the Daemon event loop.
 */
export class SmartFlowBackgroundSyncer {
  private readonly options: SmartFlowBackgroundSyncerOptions;
  private readonly cliPath: string;
  private readonly usingDefaultRunner: boolean;
  private readonly initialDelayMs: number;
  private readonly intervalMs: number;
  private readonly minCooldownMs: number;
  private readonly lookbackDays: number;
  private readonly syncTimeoutMs: number;
  private readonly mineTimeoutMs: number;
  private readonly compactIntervalMs: number;
  private readonly compactRetainDays: number;
  private readonly compactTimeoutMs: number;
  private readonly compactFailureCooldownMs: number;
  private readonly enableAutoCompact: boolean;
  private readonly maintenanceStatePath: string | null;
  private readonly startupCompactDelayMs: number;
  private readonly runner: (args: readonly string[], timeoutMs: number) => Promise<string>;

  private initialTimer: ReturnType<typeof setTimeout> | undefined;
  private intervalTimer: ReturnType<typeof setInterval> | undefined;
  private debounceTimer: ReturnType<typeof setTimeout> | undefined;
  private startupCompactTimer: ReturnType<typeof setTimeout> | undefined;
  private startupCompactDeferrals = 0;
  private activeChild: ChildProcess | undefined;
  private inFlightPromise: Promise<SmartFlowSyncSummary | undefined> | undefined;
  private compactInFlight: Promise<boolean> | undefined;
  private lastCompletedAtMs: number | undefined;
  private lastCompactAtMs: number;
  private lastCompactFailureAtMs: number | undefined;
  private stopped = false;

  constructor(options: SmartFlowBackgroundSyncerOptions = {}) {
    this.options = options;
    this.cliPath = options.cliPath ?? resolveDefaultCliPath();
    this.usingDefaultRunner = options.runner === undefined;
    this.initialDelayMs = options.initialDelayMs ?? DEFAULT_INITIAL_DELAY_MS;
    this.intervalMs = options.intervalMs ?? DEFAULT_INTERVAL_MS;
    this.minCooldownMs =
      options.minCooldownMs !== undefined && Number.isFinite(options.minCooldownMs)
        ? Math.max(0, options.minCooldownMs)
        : DEFAULT_MIN_COOLDOWN_MS;
    this.lookbackDays = options.lookbackDays ?? DEFAULT_LOOKBACK_DAYS;
    this.syncTimeoutMs = options.syncTimeoutMs ?? DEFAULT_SYNC_TIMEOUT_MS;
    this.mineTimeoutMs = options.mineTimeoutMs ?? DEFAULT_MINE_TIMEOUT_MS;
    this.compactIntervalMs =
      options.compactIntervalMs !== undefined &&
      Number.isFinite(options.compactIntervalMs) &&
      options.compactIntervalMs > 0
        ? Math.floor(options.compactIntervalMs)
        : DEFAULT_COMPACT_INTERVAL_MS;
    this.compactRetainDays =
      options.compactRetainDays !== undefined &&
      Number.isFinite(options.compactRetainDays) &&
      options.compactRetainDays >= 1
        ? Math.floor(options.compactRetainDays)
        : DEFAULT_COMPACT_RETAIN_DAYS;
    this.compactTimeoutMs =
      options.compactTimeoutMs !== undefined &&
      Number.isFinite(options.compactTimeoutMs) &&
      options.compactTimeoutMs > 0
        ? Math.floor(options.compactTimeoutMs)
        : DEFAULT_COMPACT_TIMEOUT_MS;
    this.compactFailureCooldownMs =
      options.compactFailureCooldownMs !== undefined &&
      Number.isFinite(options.compactFailureCooldownMs) &&
      options.compactFailureCooldownMs >= 0
        ? Math.floor(options.compactFailureCooldownMs)
        : DEFAULT_COMPACT_FAILURE_COOLDOWN_MS;
    this.enableAutoCompact = options.enableAutoCompact ?? true;
    this.maintenanceStatePath = resolveMaintenanceStatePath(options.maintenanceStatePath);
    this.startupCompactDelayMs =
      options.startupCompactDelayMs !== undefined &&
      Number.isFinite(options.startupCompactDelayMs) &&
      options.startupCompactDelayMs >= 0
        ? Math.floor(options.startupCompactDelayMs)
        : DEFAULT_STARTUP_COMPACT_DELAY_MS;
    this.lastCompactAtMs =
      this.maintenanceStatePath === null
        ? Date.now()
        : readLastCompactAtMs(this.maintenanceStatePath);
    this.runner = options.runner ?? ((args, timeoutMs) => this.runCli(args, timeoutMs));
  }

  start(): void {
    if (this.stopped) {
      return;
    }
    if (this.initialTimer !== undefined || this.intervalTimer !== undefined) {
      return;
    }

    this.initialTimer = setTimeout(() => {
      this.initialTimer = undefined;
      void this.runOnce();
    }, this.initialDelayMs);
    if (typeof this.initialTimer.unref === 'function') {
      this.initialTimer.unref();
    }

    this.intervalTimer = setInterval(() => {
      void this.runOnce();
    }, this.intervalMs);
    if (typeof this.intervalTimer.unref === 'function') {
      this.intervalTimer.unref();
    }

    this.scheduleStartupCompactCheck();
  }

  scheduleStartupCompactCheck(): void {
    if (this.stopped || !this.enableAutoCompact) {
      return;
    }
    if (this.startupCompactTimer !== undefined) {
      return;
    }
    this.startupCompactDeferrals = 0;
    this.scheduleStartupCompactTimer(this.startupCompactDelayMs);
  }

  scheduleDebouncedSync(delayMs = 45_000): void {
    if (this.stopped) {
      return;
    }
    if (this.debounceTimer !== undefined) {
      return;
    }
    const safeDelay = Number.isFinite(delayMs) ? Math.max(0, delayMs) : 45_000;
    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = undefined;
      void this.runOnce();
    }, safeDelay);
    if (typeof this.debounceTimer.unref === 'function') {
      this.debounceTimer.unref();
    }
  }

  scheduleSettledSync(delayMs = DEFAULT_SETTLED_DELAY_MS): void {
    if (this.stopped || this.debounceTimer !== undefined || this.inFlightPromise !== undefined) {
      return;
    }
    const safeDelay = Number.isFinite(delayMs) ? Math.max(0, delayMs) : DEFAULT_SETTLED_DELAY_MS;
    const remainingCooldownMs =
      this.lastCompletedAtMs !== undefined
        ? Math.max(0, this.minCooldownMs - (Date.now() - this.lastCompletedAtMs))
        : 0;
    const effectiveDelay = Math.max(safeDelay, remainingCooldownMs);
    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = undefined;
      void this.runOnce();
    }, effectiveDelay);
    if (typeof this.debounceTimer.unref === 'function') {
      this.debounceTimer.unref();
    }
  }

  stop(): void {
    this.stopped = true;
    if (this.initialTimer !== undefined) {
      clearTimeout(this.initialTimer);
      this.initialTimer = undefined;
    }
    if (this.intervalTimer !== undefined) {
      clearInterval(this.intervalTimer);
      this.intervalTimer = undefined;
    }
    if (this.debounceTimer !== undefined) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = undefined;
    }
    if (this.startupCompactTimer !== undefined) {
      clearTimeout(this.startupCompactTimer);
      this.startupCompactTimer = undefined;
    }
    if (this.activeChild !== undefined) {
      try {
        this.activeChild.kill('SIGTERM');
      } catch {
        // Ignore kill failures on an already-exited child process
      }
      this.activeChild = undefined;
    }
  }

  runOnce(): Promise<SmartFlowSyncSummary | undefined> {
    if (this.stopped || this.inFlightPromise !== undefined) {
      return Promise.resolve(undefined);
    }
    if (this.usingDefaultRunner && !existsSync(this.cliPath)) {
      return Promise.resolve(undefined);
    }
    if (this.debounceTimer !== undefined) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = undefined;
    }

    const promise = this.executeRunOnce().finally(() => {
      if (this.inFlightPromise === promise) {
        this.inFlightPromise = undefined;
      }
    });
    this.inFlightPromise = promise;
    return promise;
  }

  runOrWait(): Promise<SmartFlowSyncSummary | undefined> {
    if (this.inFlightPromise !== undefined) {
      return this.inFlightPromise;
    }
    return this.runOnce();
  }

  async runCompactNow(): Promise<boolean> {
    if (this.stopped) {
      return false;
    }
    if (this.usingDefaultRunner && !existsSync(this.cliPath)) {
      return false;
    }
    if (this.compactInFlight !== undefined) {
      return this.compactInFlight;
    }

    const promise = (async (): Promise<boolean> => {
      let succeeded = false;
      try {
        await this.runner(
          ['compact', '--retain-days', String(this.compactRetainDays), '--json'],
          this.compactTimeoutMs,
        );
        succeeded = true;
        return true;
      } catch (error) {
        if (!this.stopped) {
          const detail = error instanceof Error ? error.message : String(error);
          try {
            this.options.onError?.(`smartflow compact error: ${detail}`);
          } catch {
            // Never allow error callback exceptions to escape background syncer
          }
        }
        return false;
      } finally {
        if (succeeded && !this.stopped) {
          this.lastCompactAtMs = Date.now();
          this.lastCompactFailureAtMs = undefined;
          this.persistMaintenanceState();
        } else if (!succeeded && !this.stopped) {
          this.lastCompactFailureAtMs = Date.now();
        }
      }
    })().finally(() => {
      if (this.compactInFlight === promise) {
        this.compactInFlight = undefined;
      }
    });

    this.compactInFlight = promise;
    return promise;
  }

  private async executeRunOnce(): Promise<SmartFlowSyncSummary | undefined> {
    const startedAt = Date.now();
    try {
      const syncStdout = await this.runner(
        ['sync', '--days', String(this.lookbackDays), '--json'],
        this.syncTimeoutMs,
      );
      if (this.stopped) {
        return undefined;
      }

      const parsedSync = parseJsonPayload(syncStdout);
      const { syncedFiles, newTurns, newInvocations, agySyncedFiles, agyNewInvocations } =
        extractSyncFields(parsedSync);

      let minedTraps: number | undefined;
      if (syncedFiles > 0 || newInvocations > 0) {
        const mineStdout = await this.runner(['mine', '--json'], this.mineTimeoutMs);
        if (this.stopped) {
          return undefined;
        }
        const parsedMine = parseJsonPayload(mineStdout);
        minedTraps = extractMinedTraps(parsedMine);
      }

      const summary: SmartFlowSyncSummary = {
        syncedFiles,
        newTurns,
        newInvocations,
        agySyncedFiles,
        agyNewInvocations,
        ...(minedTraps === undefined ? {} : { minedTraps }),
        durationMs: Math.max(0, Date.now() - startedAt),
      };

      if (syncedFiles > 0 || newInvocations > 0) {
        this.options.onSynced?.(summary);
      }
      if (!this.stopped && this.options.onIdleAfterSync !== undefined) {
        try {
          await this.options.onIdleAfterSync(summary);
        } catch (idleError) {
          const detail = idleError instanceof Error ? idleError.message : String(idleError);
          this.options.onError?.(`idle semantic judge error: ${detail}`);
        }
      }
      if (
        !this.stopped &&
        this.enableAutoCompact &&
        Date.now() - this.lastCompactAtMs >= this.compactIntervalMs &&
        !this.isCompactInFailureCooldown() &&
        !this.isDaemonCurrentlyBusy()
      ) {
        await this.runCompactNow();
      }
      return summary;
    } catch (error) {
      if (!this.stopped) {
        const detail = error instanceof Error ? error.message : String(error);
        try {
          this.options.onError?.(detail);
        } catch {
          // Never allow error callback exceptions to escape background syncer
        }
      }
      return undefined;
    } finally {
      this.lastCompletedAtMs = Date.now();
    }
  }

  private scheduleStartupCompactTimer(delayMs: number): void {
    if (this.stopped || !this.enableAutoCompact) {
      return;
    }
    this.startupCompactTimer = setTimeout(() => {
      this.startupCompactTimer = undefined;
      void this.handleStartupCompactCheck();
    }, delayMs);
    if (typeof this.startupCompactTimer.unref === 'function') {
      this.startupCompactTimer.unref();
    }
  }

  private async handleStartupCompactCheck(): Promise<void> {
    if (this.stopped || !this.enableAutoCompact) {
      return;
    }
    if (Date.now() - this.lastCompactAtMs < this.compactIntervalMs) {
      return;
    }
    if (this.isCompactInFailureCooldown()) {
      return;
    }
    if (this.isDaemonCurrentlyBusy()) {
      if (this.startupCompactDeferrals < MAX_COMPACT_BUSY_DEFERRALS && !this.stopped) {
        this.startupCompactDeferrals += 1;
        this.scheduleStartupCompactTimer(DEFAULT_COMPACT_BUSY_DEFER_MS);
      }
      return;
    }
    await this.runCompactNow();
  }

  private isCompactInFailureCooldown(nowMs: number = Date.now()): boolean {
    if (this.lastCompactFailureAtMs === undefined || this.compactFailureCooldownMs <= 0) {
      return false;
    }
    return nowMs - this.lastCompactFailureAtMs < this.compactFailureCooldownMs;
  }

  private isDaemonCurrentlyBusy(): boolean {
    try {
      return this.options.isDaemonBusy?.() === true;
    } catch {
      return false;
    }
  }

  private persistMaintenanceState(): void {
    if (this.maintenanceStatePath === null) {
      return;
    }
    const targetPath = this.maintenanceStatePath;
    const tmpPath = `${targetPath}.${process.pid}.${Date.now()}.tmp`;
    try {
      mkdirSync(dirname(targetPath), { recursive: true });
      writeFileSync(tmpPath, `${JSON.stringify({ lastCompactAtMs: this.lastCompactAtMs })}\n`, 'utf8');
      renameSync(tmpPath, targetPath);
    } catch {
      // Fail-open on maintenance state persistence errors
    }
  }

  private runCli(args: readonly string[], timeoutMs: number): Promise<string> {
    return new Promise<string>((resolvePromise, rejectPromise) => {
      const child = spawn(process.execPath, [this.cliPath, ...args], {
        stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...process.env, NODE_OPTIONS: '--no-warnings' },
      });
      this.activeChild = child;

      const stdoutChunks: Buffer[] = [];
      const stderrChunks: Buffer[] = [];
      let settled = false;
      let timedOut = false;

      const finish = (error?: Error, stdout?: string): void => {
        if (settled) {
          return;
        }
        settled = true;
        clearTimeout(timer);
        if (this.activeChild === child) {
          this.activeChild = undefined;
        }
        if (error !== undefined) {
          rejectPromise(error);
        } else {
          resolvePromise(stdout ?? '');
        }
      };

      const timer = setTimeout(() => {
        timedOut = true;
        try {
          child.kill('SIGTERM');
        } catch {
          // Ignore kill failures on an already-exited child process
        }
        finish(new Error(`smartflow ${args[0] ?? 'cli'} timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      if (typeof timer.unref === 'function') {
        timer.unref();
      }

      child.stdout?.on('data', (chunk: Buffer | string) => {
        stdoutChunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
      });
      child.stderr?.on('data', (chunk: Buffer | string) => {
        stderrChunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
      });
      child.on('error', (error) => {
        finish(error);
      });
      child.on('close', (code, signal) => {
        if (settled) {
          return;
        }
        const stdout = Buffer.concat(stdoutChunks).toString('utf8');
        if (code === 0 && !timedOut) {
          finish(undefined, stdout);
          return;
        }
        const stderr = Buffer.concat(stderrChunks).toString('utf8').trim();
        const reason = signal !== null ? `signal ${signal}` : `exit code ${String(code)}`;
        const detail = stderr.length > 0 ? `: ${stderr.slice(0, 300)}` : '';
        finish(new Error(`smartflow ${args[0] ?? 'cli'} failed (${reason})${detail}`));
      });
    });
  }
}
