import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createConnection } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import {
  FsAgentContextSync,
  FsAutoCompactAuditStore,
  FsAutoCompactStateStore,
  FsContextPolicyStore,
  FsHarnessWindowProbe,
  computeCodexAutoCompactLimit,
} from '../../src/adapters/context-policy/index.js';
import { backfillHeadlessAutoCompactAudit } from '../../src/adapters/context-policy/auto-compact-backfill.js';
import { UnixSocketServer } from '../../src/adapters/ipc/unix-socket-server.js';
import { FsArtifactRegistry } from '../../src/adapters/managed-artifacts/fs-artifact-registry.js';
import { FsHandbookStore } from '../../src/adapters/managed-artifacts/fs-handbook-store.js';
import {
  deleteJsonProperty,
  deleteTomlRootKey,
  readJsonProperty,
  readTomlRootIntegerKey,
  upsertJsonProperty,
  upsertTomlRootIntegerKey,
  writeTextFilePreservingSymlink,
} from '../../src/adapters/shared/surgical-config-editor.js';
import { LiveDaemon } from '../../src/app/live-daemon.js';
import {
  CODEX_DEFAULT_EFFECTIVE_WINDOW,
  SessionEngine,
  createDefaultContextPolicyConfig,
} from '../../src/domain/index.js';
import type {
  CompactionFact,
  ContextPolicySnapshot,
  FactEvent,
  ImmuneCounterfactualResult,
  ImmuneRuleAuditStats,
  ImmuneTraceQueryOptions,
  ImmuneTraceRecord,
  ImmuneUserFeedback,
  SessionAutoCompactStatus,
} from '../../src/domain/types.js';
import type {
  ImmuneTraceStorePort,
  IpcServerMessage,
  L2DiagnosisRequest,
  LiveFactsBatch,
  LiveIngestionPort,
  SemanticAnnotation,
  SemanticDiagnoserPort,
} from '../../src/ports/index.js';

const tempDirs: string[] = [];
const cleanupFns: Array<() => Promise<void> | void> = [];

function makeTempDir(prefix = 'vigil-context-policy-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

class ControlledIngestion implements LiveIngestionPort {
  onBatch: ((batch: LiveFactsBatch) => void) | undefined;
  async start(onBatch: (batch: LiveFactsBatch) => void): Promise<void> {
    this.onBatch = onBatch;
  }
  async stop(): Promise<void> {}
}

class NoopDiagnoser implements SemanticDiagnoserPort {
  readonly name = 'noop';
  async diagnose(request: L2DiagnosisRequest): Promise<SemanticAnnotation> {
    return {
      id: `ann:${request.episode.id}`,
      targetEpisodeId: request.episode.id,
      verdict: 'uncertain',
      confidence: 'low',
      citedFactIds: [],
      verificationStatus: 'degraded_offline',
      oneLineSummary: 'noop',
      createdAt: Date.now(),
    };
  }
}

class InMemoryImmuneTraceStore implements ImmuneTraceStorePort {
  readonly records = new Map<string, ImmuneTraceRecord>();

  record(entry: ImmuneTraceRecord): void {
    if (!this.records.has(entry.traceId)) {
      this.records.set(entry.traceId, entry);
    }
  }

  getById(traceId: string): ImmuneTraceRecord | undefined {
    return this.records.get(traceId);
  }

  listRecent(options?: ImmuneTraceQueryOptions): readonly ImmuneTraceRecord[] {
    let list = [...this.records.values()];
    if (options?.sessionId !== undefined) {
      list = list.filter((r) => r.sessionId === options.sessionId);
    }
    if (options?.category !== undefined) {
      list = list.filter((r) => r.category === options.category);
    }
    if (options?.ruleId !== undefined) {
      list = list.filter((r) => r.ruleId === options.ruleId);
    }
    return list;
  }

  queryStalePendingCounterfactuals(): readonly ImmuneTraceRecord[] {
    return [];
  }

  updateCounterfactual(traceId: string, result: ImmuneCounterfactualResult): boolean {
    const existing = this.records.get(traceId);
    if (existing === undefined) return false;
    this.records.set(traceId, { ...existing, counterfactual: result });
    return true;
  }

  updateUserFeedback(
    traceId: string,
    feedback: ImmuneUserFeedback,
    note?: string,
    feedbackAt?: number,
  ): boolean {
    const existing = this.records.get(traceId);
    if (existing === undefined) return false;
    this.records.set(traceId, {
      ...existing,
      userFeedback: feedback,
      ...(note !== undefined ? { feedbackNote: note } : {}),
      ...(feedbackAt !== undefined ? { feedbackAt } : {}),
    });
    return true;
  }

  summarizeByRule(): readonly ImmuneRuleAuditStats[] {
    return [];
  }
}

async function sendIpcAndCollect(
  socketPath: string,
  messages: readonly Record<string, unknown>[],
  predicate: (received: readonly IpcServerMessage[]) => boolean,
): Promise<readonly IpcServerMessage[]> {
  return new Promise((resolve, reject) => {
    const socket = createConnection(socketPath);
    socket.setEncoding('utf8');
    let buffer = '';
    const received: IpcServerMessage[] = [];
    const timer = setTimeout(() => {
      socket.destroy();
      reject(
        new Error(
          `IPC 超时，已收到消息：${received.map((m) => m.type).join(', ')}`,
        ),
      );
    }, 4000);

    socket.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });

    socket.on('connect', () => {
      for (const msg of messages) {
        socket.write(`${JSON.stringify(msg)}\n`);
      }
    });

    socket.on('data', (chunk: string) => {
      buffer += chunk;
      let idx = buffer.indexOf('\n');
      while (idx !== -1) {
        const line = buffer.slice(0, idx).trim();
        buffer = buffer.slice(idx + 1);
        if (line.length > 0) {
          const parsed = JSON.parse(line) as IpcServerMessage;
          received.push(parsed);
          if (predicate(received)) {
            clearTimeout(timer);
            socket.end();
            resolve(received);
            return;
          }
        }
        idx = buffer.indexOf('\n');
      }
    });
  });
}

afterEach(async () => {
  while (cleanupFns.length > 0) {
    const fn = cleanupFns.pop();
    if (fn !== undefined) {
      await fn();
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

// ============================================================================
// 1. Surgical Config Editor (TOML root-table, JSONC comments, symlinks, locks)
// ============================================================================

describe('surgical-config-editor', () => {
  it('inserts Codex TOML root key strictly BEFORE the first table header and preserves comments', () => {
    const original = [
      '# Codex user settings',
      '# keep this top comment intact',
      '',
      '[features]',
      'codex_hooks = true',
      '',
      '[hooks.state]',
      '# inside subtable, never pollute this!',
      'notify_url = "http://localhost:9000"',
      '',
    ].join('\n');

    const updated = upsertTomlRootIntegerKey(original, 'model_auto_compact_token_limit', 242_400);
    expect(readTomlRootIntegerKey(updated, 'model_auto_compact_token_limit')).toBe(242_400);

    const firstTableIdx = updated.indexOf('[features]');
    const keyIdx = updated.indexOf('model_auto_compact_token_limit = 242400');
    expect(keyIdx).toBeGreaterThan(-1);
    expect(keyIdx).toBeLessThan(firstTableIdx);
    expect(updated).toContain('# inside subtable, never pollute this!');

    // Re-updating in place keeps value before [features] and leaves subtables intact
    const modified = upsertTomlRootIntegerKey(updated, 'model_auto_compact_token_limit', 200_000);
    expect(readTomlRootIntegerKey(modified, 'model_auto_compact_token_limit')).toBe(200_000);
    expect(modified.indexOf('model_auto_compact_token_limit = 200000')).toBeLessThan(
      modified.indexOf('[features]'),
    );

    // Deleting restores exact root cleanliness while keeping tables and comments
    const deleted = deleteTomlRootKey(modified, 'model_auto_compact_token_limit');
    expect(readTomlRootIntegerKey(deleted, 'model_auto_compact_token_limit')).toBeUndefined();
    expect(deleted).toContain('[hooks.state]');
    expect(deleted).toContain('codex_hooks = true');
    expect(deleted).toContain('# keep this top comment intact');
  });

  it('ignores model_auto_compact_token_limit if mistakenly placed inside [hooks.state]', () => {
    const pollutedToml = [
      '[hooks.state]',
      'model_auto_compact_token_limit = 111111',
      '',
    ].join('\n');

    expect(readTomlRootIntegerKey(pollutedToml, 'model_auto_compact_token_limit')).toBeUndefined();
    const fixed = upsertTomlRootIntegerKey(pollutedToml, 'model_auto_compact_token_limit', 240_000);
    expect(readTomlRootIntegerKey(fixed, 'model_auto_compact_token_limit')).toBe(240_000);
    expect(fixed.indexOf('model_auto_compact_token_limit = 240000')).toBeLessThan(
      fixed.indexOf('[hooks.state]'),
    );
  });

  it('edits JSONC top-level and double-slash nested properties losslessly preserving comments', () => {
    const jsonc = [
      '{',
      '  // Claude / Pi comment',
      '  "compaction": {',
      '    /* preserve global reserveTokens */',
      '    "reserveTokens": 16384,',
      '  },',
      '}',
      '',
    ].join('\n');

    const withOverride = upsertJsonProperty(
      jsonc,
      ['compaction', 'modelOverrides', 'catboss/catpaw-cli/glm-5.4', 'reserveTokens'],
      540_000,
    );
    expect(readJsonProperty(withOverride, ['compaction', 'reserveTokens'])).toBe(16_384);
    expect(
      readJsonProperty(withOverride, [
        'compaction',
        'modelOverrides',
        'catboss/catpaw-cli/glm-5.4',
        'reserveTokens',
      ]),
    ).toBe(540_000);
    expect(withOverride).toContain('// Claude / Pi comment');
    expect(withOverride).toContain('/* preserve global reserveTokens */');

    const pruned = deleteJsonProperty(
      withOverride,
      ['compaction', 'modelOverrides', 'catboss/catpaw-cli/glm-5.4', 'reserveTokens'],
      { pruneEmptyParents: true },
    );
    expect(
      readJsonProperty(pruned, ['compaction', 'modelOverrides']),
    ).toBeUndefined();
    expect(readJsonProperty(pruned, ['compaction', 'reserveTokens'])).toBe(16_384);
    expect(pruned).toContain('/* preserve global reserveTokens */');
  });

  it('preserves symlink target, file mode, and obeys Pi settings.json.lock backoff without removing locks', async () => {
    const dir = makeTempDir();
    const realTarget = join(dir, 'dotfiles-settings.json');
    const symlinkPath = join(dir, 'settings.json');
    writeFileSync(realTarget, '{"theme":"dark"}\n', 'utf8');
    chmodSync(realTarget, 0o640);
    symlinkSync(realTarget, symlinkPath);

    // 1. Persistent lock should fail without deleting the lock directory
    const lockPath = `${realTarget}.lock`;
    mkdirSync(lockPath);
    await expect(
      writeTextFilePreservingSymlink(symlinkPath, '{"theme":"light"}\n', {
        waitForLock: true,
        lockRetryDelaysMs: [5, 5],
      }),
    ).rejects.toThrow(/lock/u);
    expect(existsSync(lockPath)).toBe(true);

    // 2. Lock released after short delay -> succeeds, preserves symlink & 0o640 mode
    setTimeout(() => {
      rmSync(lockPath, { recursive: true, force: true });
    }, 15);
    await writeTextFilePreservingSymlink(symlinkPath, '{"theme":"light"}\n', {
      waitForLock: true,
      lockRetryDelaysMs: [10, 20, 30],
    });
    expect(lstatSync(symlinkPath).isSymbolicLink()).toBe(true);
    expect(readFileSync(realTarget, 'utf8')).toBe('{"theme":"light"}\n');
    expect(statSync(realTarget).mode & 0o777).toBe(0o640);
  });
});

// ============================================================================
// 2. Policy Store & Auto-Compact State Store (VITEST Isolation, TTL, LRU, Fallback)
// ============================================================================

describe('FsContextPolicyStore & FsAutoCompactStateStore', () => {
  it('isolates in memory under VITEST when no homeDir/filePath is passed and handles corrupt disk fallback', () => {
    const memPolicyStore = new FsContextPolicyStore();
    expect(memPolicyStore.memoryOnly).toBe(true);
    const updated = memPolicyStore.updatePolicy((curr) => ({
      ...curr,
      updatedAt: 12345,
    }));
    expect(updated.surfaces.headless_orchestrated.triggerCapTokens).toBe(460_000);
    expect(updated.surfaces.interactive.preset).toBe('native_default');

    const homeDir = makeTempDir();
    const policyPath = join(homeDir, '.agentpulse', 'context-policy.json');
    mkdirSync(join(homeDir, '.agentpulse'), { recursive: true });
    writeFileSync(policyPath, '{corrupted json', 'utf8');

    const diskStore = new FsContextPolicyStore({ homeDir, now: () => 50_000 });
    expect(diskStore.memoryOnly).toBe(false);
    const fallback = diskStore.getPolicy();
    expect(fallback).toEqual(createDefaultContextPolicyConfig(0));

    diskStore.savePolicy({
      ...fallback,
      updatedAt: 50_000,
    });
    expect(statSync(policyPath).mode & 0o777).toBe(0o600);

    const memAutoStore = new FsAutoCompactStateStore();
    expect(memAutoStore.memoryOnly).toBe(true);
  });

  it('evicts entries past 14-day TTL and enforces 256-entry LRU cap by updatedAt', () => {
    const homeDir = makeTempDir();
    let fakeNow = 1_000_000_000;
    const store = new FsAutoCompactStateStore({
      homeDir,
      now: () => fakeNow,
    });

    const staleStatus: SessionAutoCompactStatus = {
      sessionId: 'stale-sess',
      circuitState: 'cooldown',
      circuitBroken: false,
      attemptCount: 1,
      consecutiveLowYieldCount: 0,
      consecutiveFailureCount: 0,
      currentTurnIndex: 2,
      updatedAt: fakeNow - 15 * 86_400_000,
    };
    store.saveSessionStatus(staleStatus);

    for (let i = 0; i < 260; i += 1) {
      store.saveSessionStatus({
        sessionId: `sess-${String(i).padStart(3, '0')}`,
        circuitState: 'armed',
        circuitBroken: false,
        attemptCount: 0,
        consecutiveLowYieldCount: 0,
        consecutiveFailureCount: 0,
        currentTurnIndex: i,
        updatedAt: fakeNow + i,
      });
    }

    const reloaded = new FsAutoCompactStateStore({
      homeDir,
      now: () => fakeNow,
    });
    expect(reloaded.getSessionStatus('stale-sess')).toBeUndefined();
    expect(reloaded.getAllSessionStatuses().size).toBe(256);
    // Oldest 4 fresh sessions (0..3) evicted, newest kept
    expect(reloaded.getSessionStatus('sess-000')).toBeUndefined();
    expect(reloaded.getSessionStatus('sess-003')).toBeUndefined();
    expect(reloaded.getSessionStatus('sess-004')).toBeDefined();
    expect(reloaded.getSessionStatus('sess-259')).toBeDefined();
  });
});

// ============================================================================
// 3. Harness Window Probe (Pi, Codex, Claude, Tier 3)
// ============================================================================

describe('FsHarnessWindowProbe', () => {
  it('probes Pi models.json double-slash keys, Codex models_cache defaults, Claude env override, and Tier 3 observe_only', async () => {
    const homeDir = makeTempDir();

    // Pi fixtures
    mkdirSync(join(homeDir, '.pi', 'agent'), { recursive: true });
    writeFileSync(
      join(homeDir, '.pi', 'agent', 'settings.json'),
      JSON.stringify({
        defaultProvider: 'catboss',
        defaultModel: 'catpaw-cli/glm-5.4',
        compaction: { enabled: true, reserveTokens: 16384 },
      }),
      'utf8',
    );
    writeFileSync(
      join(homeDir, '.pi', 'agent', 'models.json'),
      JSON.stringify({
        providers: {
          catboss: {
            models: [
              { id: 'catpaw-cli/glm-5.4', name: 'GLM 5.4', contextWindow: 1_000_000 },
              { id: 'small-fast', name: 'Small', contextWindow: 128_000 },
            ],
          },
          openai: {
            models: [{ id: 'gpt-5.4', contextWindow: 1_050_000 }],
          },
        },
      }),
      'utf8',
    );

    // Codex fixtures
    mkdirSync(join(homeDir, '.codex'), { recursive: true });
    writeFileSync(
      join(homeDir, '.codex', 'config.toml'),
      'model = "gpt-5.4"\n[features]\ncodex_hooks = true\n',
      'utf8',
    );
    writeFileSync(
      join(homeDir, '.codex', 'models_cache.json'),
      JSON.stringify({
        models: [
          {
            slug: 'gpt-5.4',
            context_window: 272_000,
            effective_context_window_percent: 95,
            auto_compact_token_limit: 258_400,
          },
        ],
      }),
      'utf8',
    );

    // Claude fixtures with env override
    mkdirSync(join(homeDir, '.claude'), { recursive: true });
    writeFileSync(
      join(homeDir, '.claude', 'settings.json'),
      JSON.stringify({
        env: { CLAUDE_AUTOCOMPACT_PCT_OVERRIDE: '80' },
        autoCompactWindow: 493_000,
      }),
      'utf8',
    );

    // Tier 3 fixture
    mkdirSync(join(homeDir, '.copilot'), { recursive: true });

    const probe = new FsHarnessWindowProbe({
      homeDir,
      env: { CLAUDE_CODE_AUTO_COMPACT_WINDOW: '600000' },
    });

    const piInfo = await probe.probeAgentDetailed('pi');
    expect(piInfo.installed).toBe(true);
    expect(piInfo.modelLabel).toBe('catpaw-cli/glm-5.4');
    expect(piInfo.piActiveModelKey).toBe('catboss/catpaw-cli/glm-5.4');
    expect(piInfo.modelPhysicalWindow).toBe(1_000_000);
    expect(piInfo.piLargeModels.map((m) => m.key)).toEqual([
      'catboss/catpaw-cli/glm-5.4',
      'openai/gpt-5.4',
    ]);

    const codexInfo = await probe.probeAgentDetailed('codex');
    expect(codexInfo.installed).toBe(true);
    expect(codexInfo.modelPhysicalWindow).toBe(272_000);
    expect(codexInfo.harnessEffectiveWindow).toBe(CODEX_DEFAULT_EFFECTIVE_WINDOW);

    const claudeInfo = await probe.probeAgentDetailed('claude-code');
    expect(claudeInfo.installed).toBe(true);
    expect(claudeInfo.externalConfiguredTokens).toBe(493_000);
    expect(claudeInfo.externalEnvOverrideVar).toBe('CLAUDE_CODE_AUTO_COMPACT_WINDOW');
    expect(claudeInfo.externalEnvOverrideValue).toBe('600000');

    const copilotInfo = await probe.probeAgent('copilot');
    expect(copilotInfo.installed).toBe(true);
    const workbuddyInfo = await probe.probeAgent('workbuddy');
    expect(workbuddyInfo.installed).toBe(false);
  });
});

// ============================================================================
// 4. Three-Way Config Sync, Rollback & Anti-Clobber (Codex, Claude, Pi)
// ============================================================================

describe('FsAgentContextSync', () => {
  function setupRichHome(env: NodeJS.ProcessEnv = {}): {
    homeDir: string;
    sync: FsAgentContextSync;
    codexTomlPath: string;
    claudeSettingsPath: string;
    piSettingsPath: string;
  } {
    const homeDir = makeTempDir();
    mkdirSync(join(homeDir, '.codex'), { recursive: true });
    mkdirSync(join(homeDir, '.claude'), { recursive: true });
    mkdirSync(join(homeDir, '.pi', 'agent'), { recursive: true });

    const codexTomlPath = join(homeDir, '.codex', 'config.toml');
    writeFileSync(
      codexTomlPath,
      [
        '# Codex config',
        'model = "gpt-5.4"',
        '',
        '[hooks.state]',
        'notify = true',
        '',
      ].join('\n'),
      'utf8',
    );
    writeFileSync(
      join(homeDir, '.codex', 'models_cache.json'),
      JSON.stringify({
        models: [
          {
            slug: 'gpt-5.4',
            context_window: 272_000,
            effective_context_window_percent: 95,
          },
        ],
      }),
      'utf8',
    );

    const claudeSettingsPath = join(homeDir, '.claude', 'settings.json');
    writeFileSync(
      claudeSettingsPath,
      ['{', '  // User Claude settings', '  "theme": "dark"', '}', ''].join('\n'),
      'utf8',
    );

    const piSettingsPath = join(homeDir, '.pi', 'agent', 'settings.json');
    writeFileSync(
      piSettingsPath,
      [
        '{',
        '  // User Pi settings',
        '  "defaultProvider": "catboss",',
        '  "defaultModel": "catpaw-cli/glm-5.4",',
        '  "compaction": {',
        '    "enabled": true,',
        '    "reserveTokens": 16384',
        '  }',
        '}',
        '',
      ].join('\n'),
      'utf8',
    );
    writeFileSync(
      join(homeDir, '.pi', 'agent', 'models.json'),
      JSON.stringify({
        providers: {
          catboss: {
            models: [
              { id: 'catpaw-cli/glm-5.4', contextWindow: 1_000_000 },
              { id: 'small-128k', contextWindow: 128_000 },
            ],
          },
        },
      }),
      'utf8',
    );

    const probe = new FsHarnessWindowProbe({ homeDir, env });
    const sync = new FsAgentContextSync({
      homeDir,
      env,
      probe,
      lockRetryDelaysMs: [5, 5],
    });
    return { homeDir, sync, codexTomlPath, claudeSettingsPath, piSettingsPath };
  }

  it('syncs Codex root TOML cleanly, never touches forbidden keys, enforces 3-way conflict/drift & rollback', async () => {
    const { sync, codexTomlPath } = setupRichHome();
    const policy = createDefaultContextPolicyConfig(1000);

    // 1. Pre-existing unmanaged limit triggers conflict_preexisting
    writeFileSync(
      codexTomlPath,
      ['model = "gpt-5.4"', 'model_auto_compact_token_limit = 180000', '', '[hooks.state]', 'notify = true', ''].join('\n'),
      'utf8',
    );
    const conflictRes = await sync.applyAgentPolicy({
      sourceId: 'codex',
      preset: 'balanced',
      policy,
    });
    expect(conflictRes.ok).toBe(false);
    expect(conflictRes.syncStatus).toBe('conflict_preexisting');
    expect(readTomlRootIntegerKey(readFileSync(codexTomlPath, 'utf8'), 'model_auto_compact_token_limit')).toBe(
      180_000,
    );

    // 2. Force takeover succeeds, writes 193_800 (258_400 * 75%) cleanly, clamps edge bounds, does not write model_context_window or compact_prompt
    expect(computeCodexAutoCompactLimit(460_000, 258_400)).toBe(242_400);
    expect(computeCodexAutoCompactLimit(80_000, 258_400)).toBe(120_000);
    const applied = await sync.applyAgentPolicy({
      sourceId: 'codex',
      preset: 'balanced',
      policy,
      forceTakeover: true,
    });
    expect(applied.ok).toBe(true);
    expect(applied.syncStatus).toBe('synced');
    const tomlAfterTakeover = readFileSync(codexTomlPath, 'utf8');
    expect(readTomlRootIntegerKey(tomlAfterTakeover, 'model_auto_compact_token_limit')).toBe(193_800);
    expect(tomlAfterTakeover.indexOf('model_auto_compact_token_limit')).toBeLessThan(
      tomlAfterTakeover.indexOf('[hooks.state]'),
    );
    expect(tomlAfterTakeover).not.toContain('model_context_window');
    expect(tomlAfterTakeover).not.toContain('compact_prompt');

    // 3. External edit triggers drifted_external_edit and halts overwrite
    writeFileSync(
      codexTomlPath,
      tomlAfterTakeover.replace('193800', '195000'),
      'utf8',
    );
    const driftRes = await sync.applyAgentPolicy({
      sourceId: 'codex',
      preset: 'spacious',
      policy,
    });
    expect(driftRes.ok).toBe(false);
    expect(driftRes.syncStatus).toBe('drifted_external_edit');
    expect(readTomlRootIntegerKey(readFileSync(codexTomlPath, 'utf8'), 'model_auto_compact_token_limit')).toBe(
      195_000,
    );

    const driftSnap = await sync.inspectSnapshot(policy);
    const codexDriftView = driftSnap.agents.find((a) => a.sourceId === 'codex')!;
    expect(codexDriftView.syncStatus).toBe('drifted_external_edit');
    expect(codexDriftView.limitExplanation).toContain('Codex');

    // 4. adoptExternalConfig accepts 195_000 & clears drift
    const adoptRes = await sync.adoptExternalConfig('codex');
    expect(adoptRes.ok).toBe(true);
    expect(adoptRes.adoptedPreset).toBe('balanced');
    const afterAdopt = await sync.inspectSnapshot({
      ...policy,
      agentOverrides: {
        codex: { preset: 'balanced', syncExternalConfig: true },
      },
    });
    expect(afterAdopt.agents.find((a) => a.sourceId === 'codex')?.syncStatus).toBe('synced');

    // 5. Rollback restores original pre-takeover previousValue (180_000)
    const resetRes = await sync.resetAgentToBackup('codex');
    expect(resetRes.ok).toBe(true);
    expect(readTomlRootIntegerKey(readFileSync(codexTomlPath, 'utf8'), 'model_auto_compact_token_limit')).toBe(
      180_000,
    );
  });

  it('syncs Claude autoCompactWindow (493K for balanced), detects env override, and preserves JSONC comments on rollback', async () => {
    const { homeDir, sync, claudeSettingsPath } = setupRichHome();
    const policy = createDefaultContextPolicyConfig(1000);

    const res = await sync.applyAgentPolicy({
      sourceId: 'claude-code',
      preset: 'balanced',
      policy,
    });
    expect(res.ok).toBe(true);
    expect(res.syncStatus).toBe('synced');

    const rawAfter = readFileSync(claudeSettingsPath, 'utf8');
    expect(readJsonProperty(rawAfter, 'autoCompactWindow')).toBe(493_000);
    expect(rawAfter).toContain('// User Claude settings');
    expect(rawAfter).not.toContain('CLAUDE_AUTOCOMPACT_PCT_OVERRIDE');

    const snap = await sync.inspectSnapshot({
      ...policy,
      agentOverrides: {
        'claude-code': { preset: 'balanced', syncExternalConfig: true },
      },
    });
    const claudeView = snap.agents.find((a) => a.sourceId === 'claude-code')!;
    expect(claudeView.statusNote).toContain('460K');
    expect(claudeView.statusNote).toContain('167K');

    // Rollback deletes autoCompactWindow cleanly and preserves user comment
    await sync.resetAgentToBackup('claude-code');
    const rawRolledBack = readFileSync(claudeSettingsPath, 'utf8');
    expect(readJsonProperty(rawRolledBack, 'autoCompactWindow')).toBeUndefined();
    expect(readJsonProperty(rawRolledBack, 'theme')).toBe('dark');
    expect(rawRolledBack).toContain('// User Claude settings');

    // Env override probe surfaces env_overridden and avoids clobbering disk
    const envSync = new FsAgentContextSync({
      homeDir,
      env: { CLAUDE_CODE_AUTO_COMPACT_WINDOW: '550000' },
      probe: new FsHarnessWindowProbe({
        homeDir,
        env: { CLAUDE_CODE_AUTO_COMPACT_WINDOW: '550000' },
      }),
    });
    const envApply = await envSync.applyAgentPolicy({
      sourceId: 'claude-code',
      preset: 'balanced',
      policy,
    });
    expect(envApply.syncStatus).toBe('env_overridden');
    const envSnap = await envSync.inspectSnapshot({
      ...policy,
      agentOverrides: {
        'claude-code': { preset: 'balanced', syncExternalConfig: true },
      },
    });
    expect(envSnap.agents.find((a) => a.sourceId === 'claude-code')?.syncStatus).toBe('env_overridden');
    expect(envSnap.agents.find((a) => a.sourceId === 'claude-code')?.statusNote).toContain(
      'CLAUDE_CODE_AUTO_COMPACT_WINDOW',
    );
  });

  it('syncs Pi interactive per-model double-slash overrides leaving global reserveTokens untouched, and honors headless no-write', async () => {
    const { sync, piSettingsPath } = setupRichHome();
    const policy = createDefaultContextPolicyConfig(1000);

    // Inspecting default (headless=balanced, interactive=native_default) does NOT touch Pi settings.json
    const defaultSnap = await sync.inspectSnapshot(policy);
    const piDefault = defaultSnap.agents.find((a) => a.sourceId === 'pi')!;
    expect(piDefault.syncStatus).toBe('native_default');
    expect(piDefault.headlessAutoCompactTokens).toBe(460_000);
    expect(
      readJsonProperty(readFileSync(piSettingsPath, 'utf8'), ['compaction', 'modelOverrides']),
    ).toBeUndefined();

    // Selecting interactive Pi preset writes exact double-slash modelOverride key and NEVER touches global reserveTokens
    const applyPi = await sync.applyAgentPolicy({
      sourceId: 'pi',
      preset: 'balanced',
      policy,
    });
    expect(applyPi.ok).toBe(true);
    expect(applyPi.syncStatus).toBe('synced');

    const rawPi = readFileSync(piSettingsPath, 'utf8');
    expect(readJsonProperty(rawPi, ['compaction', 'reserveTokens'])).toBe(16_384);
    expect(
      readJsonProperty(rawPi, [
        'compaction',
        'modelOverrides',
        'catboss/catpaw-cli/glm-5.4',
        'reserveTokens',
      ]),
    ).toBe(540_000);
    // Small 128k model (< 400k) is skipped
    expect(
      readJsonProperty(rawPi, ['compaction', 'modelOverrides', 'catboss/small-128k']),
    ).toBeUndefined();
    expect(rawPi).toContain('// User Pi settings');

    // Rollback cleans Vigil's override and restores clean settings.json
    await sync.resetAgentToBackup('pi');
    const rolledPi = readFileSync(piSettingsPath, 'utf8');
    expect(readJsonProperty(rolledPi, ['compaction', 'reserveTokens'])).toBe(16_384);
    expect(readJsonProperty(rolledPi, ['compaction', 'modelOverrides'])).toBeUndefined();
  });

  it('tracks context_policy in FsArtifactRegistry and rolls back cleanly on external_only / purge_local_data', async () => {
    const { homeDir, sync, codexTomlPath, claudeSettingsPath } = setupRichHome();
    const policyStore = new FsContextPolicyStore({ homeDir });
    const stateStore = new FsAutoCompactStateStore({ homeDir });
    const policy = createDefaultContextPolicyConfig(1000);
    policyStore.savePolicy({
      ...policy,
      agentOverrides: {
        codex: { preset: 'balanced', syncExternalConfig: true },
        'claude-code': { preset: 'balanced', syncExternalConfig: true },
      },
    });
    stateStore.saveSessionStatus({
      sessionId: 'pi-s1',
      circuitState: 'armed',
      circuitBroken: false,
      attemptCount: 1,
      consecutiveLowYieldCount: 0,
      consecutiveFailureCount: 0,
      currentTurnIndex: 2,
      updatedAt: 1000,
    });

    await sync.applyAgentPolicy({ sourceId: 'codex', preset: 'balanced', policy });
    await sync.applyAgentPolicy({ sourceId: 'claude-code', preset: 'balanced', policy });

    const handbookStore = new FsHandbookStore({ homeDir });
    const registry = new FsArtifactRegistry({ homeDir, handbookStore });

    const snap = await registry.inspectSnapshot();
    const ctxItems = snap.items.filter((i) => i.category === 'context_policy');
    expect(ctxItems.map((i) => i.id).sort()).toEqual([
      'context-policy:claude-code',
      'context-policy:codex',
      'context-policy:global',
    ]);

    // external_only rolls back external configs while keeping ~/.agentpulse/context-policy.json
    const extRes = await registry.uninstallAll('external_only');
    expect(extRes.ok).toBe(true);
    expect(readTomlRootIntegerKey(readFileSync(codexTomlPath, 'utf8'), 'model_auto_compact_token_limit')).toBeUndefined();
    expect(readJsonProperty(readFileSync(claudeSettingsPath, 'utf8'), 'autoCompactWindow')).toBeUndefined();
    expect(existsSync(join(homeDir, '.agentpulse', 'context-policy.json'))).toBe(true);

    // purge_local_data deletes local policy & state files too
    const purgeRes = await registry.uninstallAll('purge_local_data');
    expect(purgeRes.ok).toBe(true);
    expect(existsSync(join(homeDir, '.agentpulse', 'context-policy.json'))).toBe(false);
    expect(existsSync(join(homeDir, '.agentpulse', 'context-sync-ledger.json'))).toBe(false);
    expect(existsSync(join(homeDir, '.agentpulse', 'auto-compact-state.json'))).toBe(false);
  });
});

// ============================================================================
// 5. Daemon & IPC Integration: 4 RPCs + Beacon compact_end Enrichment & Dedup
// ============================================================================

describe('LiveDaemon & UnixSocketServer context-policy & auto-compact integration', () => {
  async function startWiredDaemon(options?: {
    withExistingCodexLimit?: number;
  }): Promise<{
    homeDir: string;
    socketPath: string;
    ingestion: ControlledIngestion;
    daemon: LiveDaemon;
    server: UnixSocketServer;
    traceStore: InMemoryImmuneTraceStore;
    wakeEvents: Array<{ agentType: string; sessionPath?: string }>;
    codexTomlPath: string;
  }> {
    const homeDir = makeTempDir('vigil-ctx-daemon-');
    mkdirSync(join(homeDir, '.codex'), { recursive: true });
    mkdirSync(join(homeDir, '.claude'), { recursive: true });
    mkdirSync(join(homeDir, '.pi', 'agent'), { recursive: true });

    const codexTomlPath = join(homeDir, '.codex', 'config.toml');
    writeFileSync(
      codexTomlPath,
      [
        'model = "gpt-5.4"',
        ...(options?.withExistingCodexLimit !== undefined
          ? [`model_auto_compact_token_limit = ${options.withExistingCodexLimit}`]
          : []),
        '',
        '[hooks.state]',
        'notify = true',
        '',
      ].join('\n'),
      'utf8',
    );
    writeFileSync(
      join(homeDir, '.codex', 'models_cache.json'),
      JSON.stringify({
        models: [
          {
            slug: 'gpt-5.4',
            context_window: 272_000,
            effective_context_window_percent: 95,
          },
        ],
      }),
      'utf8',
    );
    writeFileSync(
      join(homeDir, '.pi', 'agent', 'models.json'),
      JSON.stringify({
        providers: {
          catboss: {
            models: [{ id: 'catpaw-cli/glm-5.4', contextWindow: 1_000_000 }],
          },
        },
      }),
      'utf8',
    );
    writeFileSync(
      join(homeDir, '.pi', 'agent', 'settings.json'),
      JSON.stringify({
        defaultProvider: 'catboss',
        defaultModel: 'catpaw-cli/glm-5.4',
        compaction: { enabled: true, reserveTokens: 16_384 },
      }),
      'utf8',
    );

    const socketPath = join(homeDir, 'pulse.sock');
    const server = new UnixSocketServer({ socketPath });
    const ingestion = new ControlledIngestion();
    const traceStore = new InMemoryImmuneTraceStore();
    const wakeEvents: Array<{ agentType: string; sessionPath?: string }> = [];
    const createdEngines: SessionEngine[] = [];

    const daemon = new LiveDaemon({
      ingestion,
      ipc: server,
      diagnoser: new NoopDiagnoser(),
      createEngine: () => {
        const engine = new SessionEngine();
        createdEngines.push(engine);
        return engine;
      },
      homeDir,
      immuneTraceStore: traceStore,
      onWakeTailer: (agentType, sessionPath) => {
        wakeEvents.push({
          agentType,
          ...(sessionPath === undefined ? {} : { sessionPath }),
        });
      },
    });
    await daemon.start();
    cleanupFns.push(async () => {
      await daemon.stop();
    });

    return {
      homeDir,
      socketPath,
      ingestion,
      daemon,
      server,
      traceStore,
      wakeEvents,
      createdEngines,
      codexTomlPath,
    };
  }

  it('serves contextPolicy in initial snapshot and handles all 4 context_policy_* RPCs end-to-end', async () => {
    const { socketPath, codexTomlPath } = await startWiredDaemon({
      withExistingCodexLimit: 185_000,
    });

    // 1. Initial subscribe includes contextPolicy; context_policy_get works
    const subMsgs = await sendIpcAndCollect(
      socketPath,
      [{ type: 'subscribe' }, { type: 'context_policy_get' }],
      (msgs) =>
        msgs.some((m) => m.type === 'snapshot') &&
        msgs.some((m) => m.type === 'ack' && m.requestType === 'context_policy_get'),
    );
    const snapMsg = subMsgs.find((m) => m.type === 'snapshot') as
      | Extract<IpcServerMessage, { type: 'snapshot' }>
      | undefined;
    expect(snapMsg?.contextPolicy?.headlessDefaultPreset).toBe('balanced');

    // 2. Update headless_default -> spacious
    const headlessUpdate = await sendIpcAndCollect(
      socketPath,
      [{ type: 'context_policy_update', target: 'headless_default', preset: 'spacious' }],
      (msgs) =>
        msgs.some((m) => m.type === 'context_policy_snapshot') &&
        msgs.some((m) => m.type === 'ack' && m.requestType === 'context_policy_update'),
    );
    const afterHeadless = (
      headlessUpdate.find((m) => m.type === 'context_policy_snapshot') as {
        readonly snapshot: ContextPolicySnapshot;
      }
    ).snapshot;
    expect(afterHeadless.headlessDefaultPreset).toBe('spacious');
    expect(afterHeadless.agents.find((a) => a.sourceId === 'pi')?.headlessAutoCompactTokens).toBe(640_000);

    // 3. Update Codex without forceTakeover -> conflict_preexisting
    const conflictUpdate = await sendIpcAndCollect(
      socketPath,
      [{ type: 'context_policy_update', target: 'agent', sourceId: 'codex', preset: 'balanced' }],
      (msgs) =>
        msgs.some((m) => m.type === 'context_policy_snapshot') &&
        msgs.some((m) => m.type === 'ack' && m.requestType === 'context_policy_update'),
    );
    const conflictSnap = (
      conflictUpdate.find((m) => m.type === 'context_policy_snapshot') as {
        readonly snapshot: ContextPolicySnapshot;
      }
    ).snapshot;
    expect(conflictSnap.agents.find((a) => a.sourceId === 'codex')?.syncStatus).toBe('conflict_preexisting');

    // 4. Force takeover -> synced & TOML updated cleanly
    const takeoverMsgs = await sendIpcAndCollect(
      socketPath,
      [
        {
          type: 'context_policy_update',
          target: 'agent',
          sourceId: 'codex',
          preset: 'balanced',
          forceTakeover: true,
        },
      ],
      (msgs) =>
        msgs.some((m) => m.type === 'context_policy_snapshot') &&
        msgs.some((m) => m.type === 'ack' && m.requestType === 'context_policy_update'),
    );
    const syncedSnap = (
      takeoverMsgs.find((m) => m.type === 'context_policy_snapshot') as {
        readonly snapshot: ContextPolicySnapshot;
      }
    ).snapshot;
    expect(syncedSnap.agents.find((a) => a.sourceId === 'codex')?.syncStatus).toBe('synced');
    expect(readTomlRootIntegerKey(readFileSync(codexTomlPath, 'utf8'), 'model_auto_compact_token_limit')).toBe(
      193_800,
    );

    // 5. External edit -> adopt_external adopts 190_000
    const raw = readFileSync(codexTomlPath, 'utf8');
    writeFileSync(codexTomlPath, raw.replace('193800', '190000'), 'utf8');
    const adoptMsgs = await sendIpcAndCollect(
      socketPath,
      [{ type: 'context_policy_adopt_external', sourceId: 'codex' }],
      (msgs) =>
        msgs.some((m) => m.type === 'context_policy_snapshot') &&
        msgs.some((m) => m.type === 'ack' && m.requestType === 'context_policy_adopt_external'),
    );
    const adoptedSnap = (
      adoptMsgs.find((m) => m.type === 'context_policy_snapshot') as {
        readonly snapshot: ContextPolicySnapshot;
      }
    ).snapshot;
    expect(adoptedSnap.agents.find((a) => a.sourceId === 'codex')?.syncStatus).toBe('synced');

    // 6. Reset agent -> restores original 185_000 and sets native_default
    const resetMsgs = await sendIpcAndCollect(
      socketPath,
      [{ type: 'context_policy_reset_agent', sourceId: 'codex' }],
      (msgs) =>
        msgs.some((m) => m.type === 'context_policy_snapshot') &&
        msgs.some((m) => m.type === 'ack' && m.requestType === 'context_policy_reset_agent'),
    );
    const resetSnap = (
      resetMsgs.find((m) => m.type === 'context_policy_snapshot') as {
        readonly snapshot: ContextPolicySnapshot;
      }
    ).snapshot;
    expect(resetSnap.agents.find((a) => a.sourceId === 'codex')?.syncStatus).toBe('native_default');
    expect(readTomlRootIntegerKey(readFileSync(codexTomlPath, 'utf8'), 'model_auto_compact_token_limit')).toBe(
      185_000,
    );
  });

  it('enriches CompactionFact cleanly in BOTH Beacon->JSONL and JSONL->Beacon orders without double-counting, records skipped/broken without ledger pollution, and passes budget to hygiene', async () => {
    const { homeDir, socketPath, ingestion, daemon, wakeEvents, createdEngines } =
      await startWiredDaemon();
    const workdir = join(homeDir, 'work', 'headless-repo');
    mkdirSync(workdir, { recursive: true });

    const session1 = 'pi-headless-1';
    const session2 = 'pi-headless-2';
    const t0 = Date.now() - 10_000;

    // Seed session1 turn + Beacon compact_end BEFORE JSONL CompactionFact arrives
    const startFacts1: FactEvent[] = [
      {
        kind: 'user_prompt',
        id: 'u1',
        parentId: null,
        ts: t0,
        text: 'execute long headless task',
      },
      {
        kind: 'usage',
        id: 'use1',
        parentId: 'u1',
        ts: t0 + 1000,
        contextTokens: 205_000,
        contextWindowTokens: 1_000_000,
      },
    ];
    ingestion.onBatch?.({
      source: 'pi-jsonl',
      sessionId: session1,
      agentType: 'pi',
      cwd: workdir,
      events: startFacts1,
    });

    await sendIpcAndCollect(
      socketPath,
      [
        {
          type: 'beacon',
          event: {
            kind: 'compact_end',
            agentType: 'pi',
            sessionId: session1,
            cwd: workdir,
            ts: t0 + 5_000,
            compaction: {
              triggerSource: 'vigil_auto',
              outcome: 'succeeded',
              tokensBefore: 470_000,
              tokensAfter: 135_000,
              thresholdTokens: 460_000,
              durationMs: 1200,
            },
          },
        },
      ],
      (msgs) => msgs.some((m) => m.type === 'ack' && m.requestType === 'beacon'),
    );

    // Beacon compact_end triggered tailer wake immediately
    expect(wakeEvents.some((w) => w.agentType === 'pi')).toBe(true);

    // JSONL tailer emits CompactionFact 1.5s later without triggerSource='vigil_auto' or tokensAfter
    const jsonlCompact1: CompactionFact = {
      kind: 'compaction',
      id: 'cmp1',
      parentId: 'use1',
      ts: t0 + 6_500,
      tokensBefore: 470_000,
    };
    ingestion.onBatch?.({
      source: 'pi-jsonl',
      sessionId: session1,
      agentType: 'pi',
      cwd: workdir,
      events: [jsonlCompact1],
    });

    const snap1 = daemon.getSnapshots().find((s) => s.sessionId === session1)!;
    // CRITICAL: compactionCount must stay 1, never 2!
    expect(snap1.projection.summary.compactionCount).toBe(1);
    expect(snap1.projection.hygieneTelemetry?.compactionCount).toBe(1);
    expect(snap1.projection.hygieneTelemetry?.postCompactionFloorTokens).toBe(135_000);
    expect(snap1.projection.hygieneTelemetry?.lastPreCompactionTokens).toBe(470_000);
    const enrichedCompact1 = createdEngines
      .map((e) => e.getFactById('cmp1'))
      .findLast((f): f is CompactionFact => f?.kind === 'compaction')!;
    expect(enrichedCompact1.triggerSource).toBe('vigil_auto');
    expect(enrichedCompact1.tokensBefore).toBe(470_000);
    expect(enrichedCompact1.tokensAfter).toBe(135_000);
    expect(enrichedCompact1.thresholdTokens).toBe(460_000);

    // WorkWave gets AutoCompactReceipt attached & hygiene respects 460K budget (no false red alert at 205K)
    const workspaces1 = daemon.getWorkspaces();
    const ws1 = workspaces1.find((w) => w.waves.some((wv) => wv.primarySessionId === session1));
    const wave1 = ws1?.waves.find((wv) => wv.primarySessionId === session1);
    expect(wave1?.autoCompactReceipt).toMatchObject({
      triggerSource: 'vigil_auto',
      tokensBefore: 470_000,
      tokensAfter: 135_000,
      reclaimedTokens: 335_000,
    });
    expect(
      wave1?.sessionHygiene === undefined ||
        wave1.sessionHygiene.level === 'healthy' ||
        wave1.sessionHygiene.decision?.suppressedReason === 'auto_compact_managed' ||
        wave1.sessionHygiene.decision?.suppressedReason === 'post_compaction_grace',
    ).toBe(true);

    // Reverse order for session2: JSONL CompactionFact BEFORE Beacon compact_end
    const t2 = Date.now() - 4_000;
    ingestion.onBatch?.({
      source: 'pi-jsonl',
      sessionId: session2,
      agentType: 'pi',
      cwd: workdir,
      events: [
        { kind: 'user_prompt', id: 'u2', parentId: null, ts: t2, text: 'second wave' },
        {
          kind: 'compaction',
          id: 'cmp2',
          parentId: 'u2',
          ts: t2 + 1000,
          tokensBefore: 465_000,
        },
      ],
    });
    await sendIpcAndCollect(
      socketPath,
      [
        {
          type: 'beacon',
          event: {
            kind: 'compact_end',
            agentType: 'pi',
            sessionId: session2,
            cwd: workdir,
            ts: t2 + 2_200,
            compaction: {
              triggerSource: 'vigil_auto',
              outcome: 'succeeded',
              tokensBefore: 465_000,
              tokensAfter: 145_000,
              thresholdTokens: 460_000,
            },
          },
        },
      ],
      (msgs) => msgs.some((m) => m.type === 'ack' && m.requestType === 'beacon'),
    );

    const snap2 = daemon.getSnapshots().find((s) => s.sessionId === session2)!;
    expect(snap2.projection.summary.compactionCount).toBe(1);
    expect(snap2.projection.hygieneTelemetry?.postCompactionFloorTokens).toBe(145_000);
    const enrichedCompact2 = createdEngines
      .map((e) => e.getFactById('cmp2'))
      .findLast((f): f is CompactionFact => f?.kind === 'compaction');
    expect(enrichedCompact2?.triggerSource).toBe('vigil_auto');
    expect(enrichedCompact2?.tokensAfter).toBe(145_000);

    // Send compact_skipped -> updates AutoCompactStateStore, does NOT pollute SessionEngine totalFacts!
    const totalFactsBeforeSkip = snap2.projection.summary.totalFacts;
    await sendIpcAndCollect(
      socketPath,
      [
        {
          type: 'beacon',
          event: {
            kind: 'compact_skipped',
            agentType: 'pi',
            sessionId: session2,
            cwd: workdir,
            ts: t2 + 4_000,
            compaction: {
              triggerSource: 'vigil_auto',
              outcome: 'circuit_broken',
              skipReason: 'circuit_broken_floor_saturated',
              tokensBefore: 470_000,
              thresholdTokens: 460_000,
            },
          },
        },
      ],
      (msgs) => msgs.some((m) => m.type === 'ack' && m.requestType === 'beacon'),
    );

    const snap2AfterSkip = daemon.getSnapshots().find((s) => s.sessionId === session2)!;
    expect(snap2AfterSkip.projection.summary.totalFacts).toBe(totalFactsBeforeSkip);
    const stateStore = new FsAutoCompactStateStore({ homeDir });
    const status2 = stateStore.getSessionStatus(session2);
    expect(status2?.circuitBroken).toBe(true);
    expect(status2?.circuitReason).toBe('floor_saturated');
  });

  it('persists auto-compact audit JSONL with dedupe, skip throttling, rolling trim, corrupt-line recovery, and clear', () => {
    // 1. VITEST default isolation uses pure memory mode
    const memStore = new FsAutoCompactAuditStore();
    expect(memStore.memoryOnly).toBe(true);
    expect(
      memStore.record({
        id: 'm-1',
        ts: 1_736_200_000_000,
        sessionId: 'sess-mem',
        agentType: 'pi',
        triggerSource: 'vigil_auto',
        outcome: 'succeeded',
        tokensBefore: 480_000,
        tokensAfter: 120_000,
      }),
    ).toBe(true);
    expect(memStore.getSnapshot({ nowMs: 1_736_200_001_000 }).records).toHaveLength(1);

    // 2. Disk-backed store with corrupt line recovery, dedupe, throttling, trim, and clear
    const homeDir = makeTempDir();
    const auditFile = join(homeDir, '.agentpulse', 'auto-compact-audit.jsonl');
    mkdirSync(join(homeDir, '.agentpulse'), { recursive: true, mode: 0o700 });
    writeFileSync(auditFile, '{corrupt json line\n\n', { mode: 0o600 });

    const baseTs = 1_736_200_000_000;
    const store = new FsAutoCompactAuditStore({ homeDir, maxEntries: 3, now: () => baseTs + 120_000 });
    expect(store.memoryOnly).toBe(false);
    expect(store.filePath).toBe(auditFile);

    // Record 1: succeeded
    expect(
      store.record({
        id: 'a-1',
        ts: baseTs,
        sessionId: 's-1',
        agentType: 'pi',
        triggerSource: 'vigil_auto',
        outcome: 'succeeded',
        tokensBefore: 500_000,
        tokensAfter: 100_000,
        durationMs: 3_000,
      }),
    ).toBe(true);
    // Dedupe by id
    expect(
      store.record({
        id: 'a-1',
        ts: baseTs + 50_000,
        sessionId: 's-1',
        agentType: 'pi',
        triggerSource: 'vigil_auto',
        outcome: 'succeeded',
      }),
    ).toBe(false);
    // Dedupe by (sessionId, outcome) within 2s
    expect(
      store.record({
        id: 'a-1-dup',
        ts: baseTs + 1_500,
        sessionId: 's-1',
        agentType: 'pi',
        triggerSource: 'vigil_auto',
        outcome: 'succeeded',
      }),
    ).toBe(false);

    // Record 2: throttled skip
    expect(
      store.record({
        id: 's-cd-1',
        ts: baseTs + 5_000,
        sessionId: 's-1',
        agentType: 'pi',
        triggerSource: 'vigil_auto',
        outcome: 'skipped',
        skipReason: 'turn_or_time_cooldown',
      }),
    ).toBe(true);
    // Within 60s -> throttled
    expect(
      store.record({
        id: 's-cd-2',
        ts: baseTs + 30_000,
        sessionId: 's-1',
        agentType: 'pi',
        triggerSource: 'vigil_auto',
        outcome: 'skipped',
        skipReason: 'turn_or_time_cooldown',
      }),
    ).toBe(false);

    // Record 3: timed_out (outside 2s window of other outcomes)
    expect(
      store.record({
        id: 't-1',
        ts: baseTs + 70_000,
        sessionId: 's-1',
        agentType: 'pi',
        triggerSource: 'vigil_auto',
        outcome: 'timed_out',
        timedOut: true,
        errorMessage: 'E'.repeat(300),
      }),
    ).toBe(true);

    // Record 4: triggers maxEntries=3 rolling trim & atomic rewrite
    expect(
      store.record({
        id: 's-cd-3',
        ts: baseTs + 80_000,
        sessionId: 's-1',
        agentType: 'pi',
        triggerSource: 'vigil_auto',
        outcome: 'skipped',
        skipReason: 'turn_or_time_cooldown',
      }),
    ).toBe(true);

    const reloaded = new FsAutoCompactAuditStore({ homeDir, maxEntries: 3, now: () => baseTs + 120_000 });
    const snap = reloaded.getSnapshot();
    expect(snap.records.map((r) => r.id)).toEqual(['s-cd-3', 't-1', 's-cd-1']);
    expect(snap.records.find((r) => r.id === 't-1')?.errorMessage?.length).toBe(240);
    expect(statSync(auditFile).mode & 0o777).toBe(0o600);

    reloaded.clear();
    expect(reloaded.getSnapshot().records).toHaveLength(0);
    expect(readFileSync(auditFile, 'utf8')).toBe('');
  });

  it('serves autoCompactAudit in snapshot and handles auto_compact_audit_get / clear over UnixSocketServer', async () => {
    const homeDir = makeTempDir();
    const socketPath = join(homeDir, 'audit.sock');
    const workdir = join(homeDir, 'work');
    mkdirSync(workdir, { recursive: true });

    const ipc = new UnixSocketServer({ socketPath });
    const ingestion = new ControlledIngestion();
    const daemon = new LiveDaemon({
      ingestion,
      ipc,
      createEngine: () => new SessionEngine(),
      diagnoser: new NoopDiagnoser(),
      homeDir,
    });
    await daemon.start();
    try {
      const now = Date.now();
      await sendIpcAndCollect(
        socketPath,
        [
          {
            type: 'beacon',
            event: {
              kind: 'compact_end',
              agentType: 'pi',
              sessionId: 'audit-e2e-1',
              cwd: workdir,
              ts: now,
              compaction: {
                triggerSource: 'vigil_auto',
                outcome: 'failed',
                timedOut: true,
                errorMessage: 'auto-compact timed out after 30000ms',
                tokensBefore: 485_000,
                thresholdTokens: 460_000,
                durationMs: 30_000,
                circuitState: 'backoff',
              },
            },
          },
        ],
        (msgs) => msgs.some((m) => m.type === 'ack' && m.requestType === 'beacon'),
      );

      const getMsgs = await sendIpcAndCollect(
        socketPath,
        [{ type: 'get_snapshot' }, { type: 'auto_compact_audit_get', windowDays: 14, limit: 20 }],
        (msgs) => msgs.some((m) => m.type === 'ack' && m.requestType === 'auto_compact_audit_get'),
      );
      const snapMsg = getMsgs.find((m) => m.type === 'snapshot');
      expect(snapMsg && snapMsg.type === 'snapshot' ? snapMsg.autoCompactAudit?.summary.timedOutCount : undefined).toBe(1);
      const auditMsg = getMsgs.find((m) => m.type === 'auto_compact_audit_snapshot');
      expect(auditMsg?.type).toBe('auto_compact_audit_snapshot');
      if (auditMsg?.type === 'auto_compact_audit_snapshot') {
        expect(auditMsg.snapshot.summary.timedOutCount).toBe(1);
        expect(auditMsg.snapshot.records[0]?.outcome).toBe('timed_out');
        expect(auditMsg.snapshot.records[0]?.timedOut).toBe(true);
        expect(auditMsg.snapshot.records[0]?.circuitState).toBe('backoff');
      }

      const clearMsgs = await sendIpcAndCollect(
        socketPath,
        [{ type: 'subscribe' }, { type: 'auto_compact_audit_clear' }],
        (msgs) =>
          msgs.some((m) => m.type === 'ack' && m.requestType === 'auto_compact_audit_clear') &&
          msgs.filter((m) => m.type === 'auto_compact_audit_snapshot').length >= 2,
      );
      const auditBroadcasts = clearMsgs.filter(
        (m): m is Extract<typeof m, { type: 'auto_compact_audit_snapshot' }> =>
          m.type === 'auto_compact_audit_snapshot',
      );
      // 首帧 subscribe 推送带 1 条记录，随后 clear 广播清空后的空快照
      expect(auditBroadcasts.length).toBeGreaterThanOrEqual(2);
      expect(auditBroadcasts[0]?.snapshot.records).toHaveLength(1);
      const clearedBroadcast = auditBroadcasts[auditBroadcasts.length - 1];
      expect(clearedBroadcast?.snapshot.records).toHaveLength(0);
      expect(clearedBroadcast?.snapshot.summary.totalTriggered).toBe(0);
    } finally {
      await daemon.stop();
    }
  });

  it('backfills headless auto-compact audit from state and multica pi-sessions with dedupe and idempotency', async () => {
    const homeDir = makeTempDir('vigil-backfill-');
    const multicaDir = join(homeDir, '.multica', 'pi-sessions');
    const runDir = join(multicaDir, 'run-42');
    mkdirSync(runDir, { recursive: true });
    const stateStorePath = join(homeDir, '.agentpulse', 'auto-compact-state.json');
    mkdirSync(join(homeDir, '.agentpulse'), { recursive: true });

    const nowMs = Date.parse('2026-12-26T12:00:00.000Z');
    const overlapTs = nowMs - 2 * 3_600_000;
    const nativeTs = nowMs - 3_600_000;
    const stateOnlyTs = nowMs - 30 * 60_000;
    const staleTs = nowMs - 45 * 86_400_000;

    // Top-level JSONL with:
    // 1) compaction overlapping auto-compact-state.json (within 15s) -> merged as vigil_auto
    // 2) stale compaction outside 30-day window -> ignored
    const overlapJsonlPath = join(multicaDir, '2026-12-26_sess-overlap.jsonl');
    writeFileSync(
      overlapJsonlPath,
      [
        JSON.stringify({ type: 'session', id: 'sess-overlap', cwd: '/Users/dev/work/billing-svc' }),
        JSON.stringify({
          type: 'compaction',
          id: 'c-stale',
          timestamp: new Date(staleTs).toISOString(),
          fromHook: false,
          tokensBefore: 150_000,
        }),
        JSON.stringify({
          type: 'compaction',
          id: 'c-overlap',
          timestamp: new Date(overlapTs + 4_000).toISOString(),
          fromHook: true,
          tokensBefore: 470_000,
        }),
        JSON.stringify({
          type: 'message',
          message: {
            role: 'assistant',
            usage: { input: 20_000, cacheRead: 95_000, cacheWrite: 5_000 },
          },
        }),
      ].join('\n') + '\n',
      'utf8',
    );

    // 1-level nested run-*/session.jsonl with native compaction (fromHook: false)
    // and following assistant message usage (input + cacheRead + cacheWrite = 82_000)
    const nestedJsonlPath = join(runDir, 'session.jsonl');
    writeFileSync(
      nestedJsonlPath,
      [
        JSON.stringify({ type: 'session', id: 'sess-native', cwd: '/Users/dev/work/search-api' }),
        JSON.stringify({
          type: 'compaction',
          id: 'c-native-1',
          timestamp: new Date(nativeTs).toISOString(),
          fromHook: false,
          tokensBefore: 260_000,
        }),
        JSON.stringify({
          type: 'message',
          message: {
            role: 'assistant',
            usage: { input: 10_000, cacheRead: 70_000, cacheWrite: 2_000 },
          },
        }),
      ].join('\n') + '\n',
      'utf8',
    );

    // State ledger with overlapping sess-overlap + state-only sess-state-only
    writeFileSync(
      stateStorePath,
      JSON.stringify({
        schemaVersion: 1,
        sessions: {
          'sess-overlap': {
            sessionId: 'sess-overlap',
            circuitState: 'cooldown',
            circuitBroken: false,
            attemptCount: 1,
            consecutiveLowYieldCount: 0,
            consecutiveFailureCount: 0,
            currentTurnIndex: 14,
            lastAttemptTurnIndex: 14,
            lastAttemptAt: overlapTs,
            lastSucceededAt: overlapTs,
            lastTokensBefore: 480_000,
            lastTokensAfter: 110_000,
            lastThresholdTokens: 460_000,
            updatedAt: overlapTs,
          },
          'sess-state-only': {
            sessionId: 'sess-state-only',
            circuitState: 'cooldown',
            circuitBroken: false,
            attemptCount: 2,
            consecutiveLowYieldCount: 0,
            consecutiveFailureCount: 0,
            currentTurnIndex: 9,
            lastAttemptTurnIndex: 9,
            lastAttemptAt: stateOnlyTs,
            lastSucceededAt: stateOnlyTs,
            lastTokensBefore: 500_000,
            lastTokensAfter: 140_000,
            lastThresholdTokens: 460_000,
            updatedAt: stateOnlyTs,
          },
        },
      }),
      'utf8',
    );

    const auditStore = new FsAutoCompactAuditStore({ homeDir, now: () => nowMs });
    // Pre-seed a live beacon record within 15s of sess-state-only to verify cross-source dedupe
    expect(
      auditStore.record({
        id: 'compact_audit:sess-state-only:vigil_auto:live',
        ts: stateOnlyTs + 3_000,
        sessionId: 'sess-state-only',
        agentType: 'pi',
        triggerSource: 'vigil_auto',
        outcome: 'succeeded',
        tokensBefore: 500_000,
        tokensAfter: 140_000,
      }),
    ).toBe(true);

    const firstRun = await backfillHeadlessAutoCompactAudit({
      auditStore,
      stateStorePath,
      multicaPiSessionsDir: multicaDir,
      windowDays: 30,
      nowMs,
    });
    expect(firstRun.scannedFiles).toBe(2);
    expect(firstRun.addedCount).toBe(2);

    const snapAfterFirst = auditStore.getSnapshot({ windowDays: 30, nowMs });
    expect(snapAfterFirst.records).toHaveLength(3);

    // Overlap entry merged into single vigil_auto record with exact state metrics + JSONL projectName
    const overlapRec = snapAfterFirst.records.find((r) => r.sessionId === 'sess-overlap');
    expect(overlapRec).toBeDefined();
    expect(overlapRec?.triggerSource).toBe('vigil_auto');
    expect(overlapRec?.tokensBefore).toBe(480_000);
    expect(overlapRec?.tokensAfter).toBe(110_000);
    expect(overlapRec?.thresholdTokens).toBe(460_000);
    expect(overlapRec?.turnIndex).toBe(14);
    expect(overlapRec?.projectName).toBe('billing-svc');
    expect(overlapRec?.reclaimedTokens).toBe(370_000);

    // Native entry backfilled with fromHook: false -> harness_native and post-compaction usage tokensAfter
    const nativeRec = snapAfterFirst.records.find((r) => r.sessionId === 'sess-native');
    expect(nativeRec).toBeDefined();
    expect(nativeRec?.triggerSource).toBe('harness_native');
    expect(nativeRec?.tokensBefore).toBe(260_000);
    expect(nativeRec?.tokensAfter).toBe(82_000);
    expect(nativeRec?.reclaimedTokens).toBe(178_000);
    expect(nativeRec?.projectName).toBe('search-api');

    // Second run must be strictly idempotent (0 new records)
    const secondRun = await backfillHeadlessAutoCompactAudit({
      auditStore,
      stateStorePath,
      multicaPiSessionsDir: multicaDir,
      windowDays: 30,
      nowMs,
    });
    expect(secondRun.addedCount).toBe(0);
    expect(auditStore.getSnapshot({ windowDays: 30, nowMs }).records).toHaveLength(3);
  });
});
