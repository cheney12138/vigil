import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createConnection } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import { AntigravityTranscriptParser } from '../../src/adapters/antigravity/parser.js';
import {
  persistGuardConfigFieldsSync,
  readCacheKeepaliveConfigSync,
} from '../../src/adapters/headless-steering/fs-steering-store.js';
import { UnixSocketServer } from '../../src/adapters/ipc/unix-socket-server.js';
import {
  AntigravitySidecarChannel,
  CACHE_KEEPALIVE_AUDIT_SKIP_THROTTLE_MS,
  DEFAULT_HOST_PRESENCE_STATE,
  FsKeepaliveAuditStore,
  defaultAgyKeepaliveTargetDir,
  detectAgyKeepaliveSidecarStatus,
  installAgyKeepaliveSidecar,
  readKeepalivePolicySync,
  resolveKeepaliveHeartbeatPath,
  resolveKeepalivePolicyPath,
  resolveKeepaliveQueueDir,
  resolveKeepaliveReceiptsDir,
  writeKeepalivePolicySync,
} from '../../src/adapters/keepalive/index.js';
import { parsePiSessionJsonl } from '../../src/adapters/pi-jsonl/parser.js';
import { DEFAULT_CACHE_KEEPALIVE_CONFIG } from '../../src/domain/cache-warmth.js';
import type {
  AssistantNoteFact,
  CacheKeepaliveAuditRecord,
  UserPromptFact,
} from '../../src/domain/types.js';
import type { KeepaliveDispatchTarget } from '../../src/ports/cache-keepalive.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeTarget(overrides?: Partial<KeepaliveDispatchTarget>): KeepaliveDispatchTarget {
  return {
    sessionId: 'conv-abc-123',
    agentType: 'antigravity',
    cwd: '/Users/dev/project',
    model: 'gemini-3-pro',
    capability: 'native_turn',
    ttlMs: 300_000,
    remainingMs: 25_000,
    latestContextTokens: 150_000,
    pingIndex: 1,
    maxPings: 2,
    requestedAt: 1_000_000,
    ...overrides,
  };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('fs-keepalive-store', () => {
  it('writes flat + nested policy snapshot atomically and reads back cleanly', () => {
    const homeDir = makeTempDir('vigil-ka-store-');
    const policyPath = writeKeepalivePolicySync(
      {
        config: {
          ...DEFAULT_CACHE_KEEPALIVE_CONFIG,
          enabled: true,
          maxPingsPerIdleWindow: 99,
          minContextTokens: 500,
          pauseOnBattery: false,
        },
        hostPresence: {
          isSleeping: false,
          isScreenLocked: true,
          isLowPowerMode: false,
          isOnBattery: true,
        },
        pausedSessionIds: ['s1', 's1', 's2', ''],
        activePings: 1,
        maxConcurrentPings: 1,
        sidecarAvailable: true,
        updatedAt: 123_456,
      },
      { homeDir },
    );

    expect(policyPath).toBe(resolveKeepalivePolicyPath({ homeDir }));
    const raw = JSON.parse(readFileSync(policyPath, 'utf8')) as Record<string, unknown>;
    expect(raw['enabled']).toBe(true);
    expect(raw['maxPingsPerIdleWindow']).toBe(6);
    expect(raw['minContextTokens']).toBe(10_000);
    expect(raw['pauseOnBattery']).toBe(false);
    expect((raw['config'] as Record<string, unknown>)['enabled']).toBe(true);
    expect(raw['pausedSessionIds']).toEqual(['s1', 's2']);

    const parsed = readKeepalivePolicySync({ homeDir });
    expect(parsed.config.enabled).toBe(true);
    expect(parsed.config.maxPingsPerIdleWindow).toBe(6);
    expect(parsed.config.minContextTokens).toBe(10_000);
    expect(parsed.config.pauseOnBattery).toBe(false);
    expect(parsed.hostPresence.isScreenLocked).toBe(true);
    expect(parsed.pausedSessionIds).toEqual(['s1', 's2']);
    expect(parsed.sidecarAvailable).toBe(true);
    expect(parsed.updatedAt).toBe(123_456);
  });

  it('defaults to enabled when missing or corrupt while honoring explicit enabled=false', () => {
    const homeDir = makeTempDir('vigil-ka-corrupt-');
    expect(readKeepalivePolicySync({ homeDir }).config.enabled).toBe(true);
    expect(readKeepalivePolicySync({ homeDir }).hostPresence).toEqual(DEFAULT_HOST_PRESENCE_STATE);

    const p = resolveKeepalivePolicyPath({ homeDir });
    mkdirSync(join(homeDir, '.agentpulse'), { recursive: true });
    writeFileSync(p, JSON.stringify({ enabled: false }), 'utf8');
    expect(readKeepalivePolicySync({ homeDir }).config.enabled).toBe(false);

    writeFileSync(p, '{broken json', 'utf8');
    expect(readKeepalivePolicySync({ homeDir }).config.enabled).toBe(true);
  });
});

describe('AntigravitySidecarChannel', () => {
  it('checks heartbeat freshness and capabilities accurately', () => {
    const homeDir = makeTempDir('vigil-ka-hb-');
    let now = 1_000_000;
    const channel = new AntigravitySidecarChannel({ homeDir, now: () => now });
    const hbPath = resolveKeepaliveHeartbeatPath({ homeDir });
    mkdirSync(join(homeDir, '.agentpulse'), { recursive: true });

    expect(channel.isSidecarHealthy(now)).toBe(false);

    writeFileSync(
      hbPath,
      JSON.stringify({ agentapiAvailable: true, hasLsAddress: false, updatedAt: now }),
      'utf8',
    );
    expect(channel.isSidecarHealthy(now)).toBe(false);

    writeFileSync(
      hbPath,
      JSON.stringify({ agentapiAvailable: true, hasLsAddress: true, updatedAt: now - 31_000 }),
      'utf8',
    );
    expect(channel.isSidecarHealthy(now)).toBe(false);

    writeFileSync(
      hbPath,
      JSON.stringify({ agentapiAvailable: true, hasLsAddress: true, updatedAt: now - 5_000 }),
      'utf8',
    );
    expect(channel.isSidecarHealthy(now)).toBe(true);
    expect(channel.canHandle(makeTarget({ agentType: 'antigravity' }))).toBe(true);
    expect(channel.canHandle(makeTarget({ agentType: 'agy' }))).toBe(true);
    expect(channel.canHandle(makeTarget({ agentType: 'pi' }))).toBe(false);
  });

  it('enqueues valid probe file and resolves receipt cleanly', async () => {
    const homeDir = makeTempDir('vigil-ka-dispatch-');
    const hbPath = resolveKeepaliveHeartbeatPath({ homeDir });
    const queueDir = resolveKeepaliveQueueDir({ homeDir });
    const receiptsDir = resolveKeepaliveReceiptsDir({ homeDir });
    mkdirSync(join(homeDir, '.agentpulse'), { recursive: true });
    let now = 2_000_000;
    writeFileSync(
      hbPath,
      JSON.stringify({ agentapiAvailable: true, hasLsAddress: true, updatedAt: now }),
      'utf8',
    );

    const channel = new AntigravitySidecarChannel({
      homeDir,
      now: () => now,
      receiptTimeoutMs: 2_000,
      pollIntervalMs: 50,
      sleep: async (ms) => {
        // Simulate sidecar consuming the queue request and writing a receipt.
        const queued = existsSync(queueDir)
          ? readdirSync(queueDir).filter((name) => name.endsWith('.json'))
          : [];
        if (queued.length === 1) {
          const req = JSON.parse(
            readFileSync(join(queueDir, queued[0]!), 'utf8'),
          ) as { requestId: string; conversationId: string; nonce: string; prompt: string };
          expect(req.prompt).toBe(`[vigil-keepalive:${req.nonce}] Reply OK only.`);
          mkdirSync(receiptsDir, { recursive: true });
          writeFileSync(
            join(receiptsDir, `${req.requestId}.json`),
            JSON.stringify({
              requestId: req.requestId,
              conversationId: req.conversationId,
              nonce: req.nonce,
              ok: true,
              exitCode: 0,
              sentAt: now + ms,
            }),
            'utf8',
          );
        }
        now += ms;
      },
    });

    const result = await channel.dispatch(makeTarget({ requestedAt: now }));
    expect(result.ok).toBe(true);
    expect(result.outcome).toBe('hit');
    expect(result.channel).toBe('antigravity-sidecar');
  });

  it('returns timeout error and cleans up queue file when no receipt arrives', async () => {
    const homeDir = makeTempDir('vigil-ka-timeout-');
    const hbPath = resolveKeepaliveHeartbeatPath({ homeDir });
    const queueDir = resolveKeepaliveQueueDir({ homeDir });
    mkdirSync(join(homeDir, '.agentpulse'), { recursive: true });
    let now = 3_000_000;
    writeFileSync(
      hbPath,
      JSON.stringify({ agentapiAvailable: true, hasLsAddress: true, updatedAt: now }),
      'utf8',
    );

    const channel = new AntigravitySidecarChannel({
      homeDir,
      now: () => now,
      receiptTimeoutMs: 500,
      pollIntervalMs: 100,
      sleep: async (ms) => {
        now += ms;
      },
    });

    const result = await channel.dispatch(makeTarget({ requestedAt: now }));
    expect(result.ok).toBe(false);
    expect(result.outcome).toBe('error');
    expect(result.errorMessage).toBe('timeout');
    const remaining = existsSync(queueDir)
      ? readdirSync(queueDir).filter((n) => n.endsWith('.json'))
      : [];
    expect(remaining).toHaveLength(0);
  });
});

describe('parsers synthetic keepalive handling', () => {
  it('parses Pi appendUsage("cache_warm", ...) entries into synthetic AssistantNoteFact', () => {
    const jsonl = [
      JSON.stringify({
        type: 'session',
        id: 'pi-sess-1',
        cwd: '/Users/dev/repo',
        timestamp: '2026-12-30T00:00:00.000Z',
      }),
      JSON.stringify({
        type: 'usage',
        id: 'u-ignored',
        parentId: null,
        timestamp: '2026-12-30T00:01:00.000Z',
        kind: 'other',
        usage: { input: 10, cacheRead: 100 },
      }),
      JSON.stringify({
        type: 'usage',
        id: 'u-warm-1',
        parentId: 'u-ignored',
        timestamp: '2026-12-30T00:04:30.000Z',
        kind: 'cache_warm',
        provider: 'anthropic',
        model: 'claude-sonnet-4-6',
        usage: { input: 5, cacheRead: 140_000, cacheWrite: 20 },
        note: 'extension override',
      }),
    ].join('\n');

    const parsed = parsePiSessionJsonl(jsonl);
    const notes = parsed.events.filter((e): e is AssistantNoteFact => e.kind === 'assistant_note');
    expect(notes).toHaveLength(1);
    const note = notes[0]!;
    expect(note.synthetic).toBe('cache_keepalive');
    expect(note.hasThinking).toBe(false);
    expect(note.text).toBe('');
    expect(note.provider).toBe('anthropic');
    expect(note.model).toBe('claude-sonnet-4-6');
    expect(note.uncachedInputTokens).toBe(25);
    expect(note.cacheReadTokens).toBe(140_000);
    expect(note.cacheWriteTokens).toBe(20);
  });

  it('stamps synthetic cache_keepalive on AGY [vigil-keepalive:] prompt and paired reply only', () => {
    const parser = new AntigravityTranscriptParser({
      sessionId: 'agy-1',
      cwd: '/Users/dev/repo',
    });

    const realStart = parser.feedLine(
      JSON.stringify({
        step_index: 1,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        status: 'DONE',
        created_at: '2026-12-30T00:00:00.000Z',
        content: 'Fix the failing test',
      }),
    );
    const realTs = parser.lastTimestamp;
    expect((realStart.events[0] as UserPromptFact).synthetic).toBeUndefined();

    const probe = parser.feedLine(
      JSON.stringify({
        step_index: 2,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        status: 'DONE',
        created_at: '2026-12-30T00:04:30.000Z',
        content: '[vigil-keepalive:deadbeef] Reply OK only.',
      }),
    );
    expect(probe.events).toHaveLength(1);
    expect((probe.events[0] as UserPromptFact).synthetic).toBe('cache_keepalive');
    expect(parser.lastTimestamp).toBe(realTs);
    // While [vigil-keepalive:] is still pending, isKeepaliveRecent stays true even >20s later or under clock skew.
    const probeMs = Date.parse('2026-12-30T00:04:30.000Z');
    expect(parser.isKeepaliveRecent(probeMs + 60_000)).toBe(true);
    expect(parser.isKeepaliveRecent(probeMs - 60_000)).toBe(true);

    const ack = parser.feedLine(
      JSON.stringify({
        step_index: 3,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-30T00:04:31.000Z',
        content: 'OK',
        model: 'gemini-3-pro',
        input_tokens: 120,
        cache_read_tokens: 180_000,
        output_tokens: 2,
      }),
    );
    expect(ack.events).toHaveLength(1);
    const ackNote = ack.events[0] as AssistantNoteFact;
    expect(ackNote.synthetic).toBe('cache_keepalive');
    expect(ackNote.cacheReadTokens).toBe(180_000);
    expect(ackNote.uncachedInputTokens).toBe(120);
    expect(parser.lastTimestamp).toBe(realTs);
    expect(parser.isKeepaliveRecent(probeMs + 60_000)).toBe(false);

    const nextReal = parser.feedLine(
      JSON.stringify({
        step_index: 4,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        status: 'DONE',
        created_at: '2026-12-30T00:05:00.000Z',
        content: 'Now continue',
      }),
    );
    expect((nextReal.events[0] as UserPromptFact).synthetic).toBeUndefined();
  });
});

describe('guard-config persistence & IPC server keepalive wiring', () => {
  it('persists and clamps cacheKeepalive config fields in guard-config.json', () => {
    const homeDir = makeTempDir('vigil-ka-guard-');
    expect(readCacheKeepaliveConfigSync(homeDir)).toEqual(DEFAULT_CACHE_KEEPALIVE_CONFIG);

    persistGuardConfigFieldsSync(
      {
        cacheKeepaliveEnabled: true,
        cacheKeepaliveMaxPings: 12,
        cacheKeepalivePauseOnBattery: false,
        cacheKeepaliveMinContextTokens: 250_000,
      },
      homeDir,
    );
    expect(readCacheKeepaliveConfigSync(homeDir)).toMatchObject({
      enabled: true,
      maxPingsPerIdleWindow: 6,
      pauseOnBattery: false,
      minContextTokens: 250_000,
    });
  });

  it('forwards runtime_guardrail_config keepalive fields, host_presence_update, and session toggle over IPC', async () => {
    const dir = makeTempDir('vigil-ka-ipc-');
    const socketPath = join(dir, 'vigil.sock');
    const received: Record<string, unknown> = {};
    const server = new UnixSocketServer({ socketPath });

    await server.start({
      getSnapshot: () => [],
      onBeacon: () => undefined,
      onRuntimeGuardrailConfig: (_enabled, extra) => {
        received['guardrail'] = extra;
      },
      onHostPresenceUpdate: (state) => {
        received['presence'] = state;
      },
      onCacheKeepaliveSessionToggle: (req) => {
        received['toggle'] = req;
      },
    });

    try {
      const client = createConnection(socketPath);
      await new Promise<void>((resolve, reject) => {
        client.once('connect', resolve);
        client.once('error', reject);
      });

      const replies: Array<Record<string, unknown>> = [];
      client.on('data', (chunk) => {
        for (const line of chunk.toString('utf8').split('\n')) {
          if (line.trim().length > 0) {
            replies.push(JSON.parse(line) as Record<string, unknown>);
          }
        }
      });

      client.write(
        `${JSON.stringify({
          type: 'runtime_guardrail_config',
          cacheKeepaliveEnabled: true,
          cacheKeepaliveMaxPings: 4,
          cacheKeepalivePauseOnBattery: false,
          cacheKeepaliveMinContextTokens: 120_000,
        })}\n`,
      );
      client.write(
        `${JSON.stringify({
          type: 'host_presence_update',
          isSleeping: false,
          isScreenLocked: true,
          isLowPowerMode: false,
          isOnBattery: true,
        })}\n`,
      );
      client.write(
        `${JSON.stringify({
          type: 'cache_keepalive_session_toggle',
          sessionId: 'sess-42',
          paused: true,
        })}\n`,
      );

      await new Promise((resolve) => setTimeout(resolve, 100));
      client.end();

      expect(received['guardrail']).toMatchObject({
        cacheKeepaliveEnabled: true,
        cacheKeepaliveMaxPings: 4,
        cacheKeepalivePauseOnBattery: false,
        cacheKeepaliveMinContextTokens: 120_000,
      });
      expect(received['presence']).toEqual({
        isSleeping: false,
        isScreenLocked: true,
        isLowPowerMode: false,
        isOnBattery: true,
      });
      expect(received['toggle']).toEqual({
        sessionId: 'sess-42',
        paused: true,
      });
      expect(
        replies.some((r) => r['requestType'] === 'runtime_guardrail_config' && r['ok'] === true),
      ).toBe(true);
      expect(
        replies.some(
          (r) => r['requestType'] === 'cache_keepalive_session_toggle' && r['ok'] === true,
        ),
      ).toBe(true);
    } finally {
      await server.stop();
    }
  });

  it('routes cache_keepalive_audit_get and cache_keepalive_audit_clear over IPC', async () => {
    const dir = makeTempDir('vigil-ka-audit-ipc-');
    const socketPath = join(dir, 'vigil.sock');
    const store = new FsKeepaliveAuditStore({ homeDir: dir, now: () => 1_700_000_000_000 });
    store.append({
      id: 'ka-ipc-1',
      ts: 1_700_000_000_000 - 10_000,
      sessionId: 'sess-ipc',
      agentType: 'antigravity',
      capability: 'native_turn',
      outcome: 'hit',
      cacheReadTokens: 120_000,
      estimatedSavedTokens: 108_000,
    });
    const server = new UnixSocketServer({ socketPath });
    let lastGetOpts: { windowDays?: number; limit?: number } | undefined;
    let cleared = false;

    await server.start({
      getSnapshot: () => [],
      onBeacon: () => undefined,
      getCacheKeepaliveAuditSnapshot: (opts) => store.getSnapshot(opts),
      onCacheKeepaliveAuditGet: (opts) => {
        lastGetOpts = opts;
        return store.getSnapshot(opts);
      },
      onCacheKeepaliveAuditClear: () => {
        cleared = true;
        store.clear();
        return store.getSnapshot();
      },
    });

    try {
      const client = createConnection(socketPath);
      await new Promise<void>((resolve, reject) => {
        client.once('connect', resolve);
        client.once('error', reject);
      });
      const replies: Array<Record<string, unknown>> = [];
      client.on('data', (chunk) => {
        for (const line of chunk.toString('utf8').split('\n')) {
          if (line.trim().length > 0) {
            replies.push(JSON.parse(line) as Record<string, unknown>);
          }
        }
      });

      client.write(
        `${JSON.stringify({ type: 'cache_keepalive_audit_get', windowDays: 7, limit: 20 })}\n`,
      );
      client.write(
        `${JSON.stringify({ type: 'cache_keepalive_audit_get', windowDays: -1 })}\n`,
      );
      await new Promise((resolve) => setTimeout(resolve, 100));

      expect(lastGetOpts).toEqual({ windowDays: 7, limit: 20 });
      const snapMsg = replies.find((r) => r['type'] === 'cache_keepalive_audit_snapshot');
      expect(snapMsg).toBeDefined();
      expect(
        ((snapMsg?.['snapshot'] as Record<string, unknown>)['summary'] as Record<string, unknown>)[
          'warmedCount'
        ],
      ).toBe(1);
      expect(
        replies.some((r) => r['requestType'] === 'cache_keepalive_audit_get' && r['ok'] === false),
      ).toBe(true);

      client.write(`${JSON.stringify({ type: 'cache_keepalive_audit_clear' })}\n`);
      await new Promise((resolve) => setTimeout(resolve, 100));
      client.end();

      expect(cleared).toBe(true);
      expect(
        replies.some((r) => r['requestType'] === 'cache_keepalive_audit_clear' && r['ok'] === true),
      ).toBe(true);
    } finally {
      await server.stop();
    }
  });
});

describe('FsKeepaliveAuditStore', () => {
  function makeAuditRecord(
    overrides: Partial<CacheKeepaliveAuditRecord> & { id: string; ts: number },
  ): CacheKeepaliveAuditRecord {
    return {
      sessionId: 'sess-1',
      agentType: 'antigravity',
      capability: 'native_turn',
      outcome: 'dispatched',
      ...overrides,
    };
  }

  it('persists JSONL safely, ignores corrupt lines, deduplicates 2s same-outcome, and throttles skips by 5m per (sessionId, guardReason)', () => {
    const homeDir = makeTempDir('vigil-ka-audit-store-');
    const baseTs = 1_700_000_000_000;
    const store = new FsKeepaliveAuditStore({ homeDir, now: () => baseTs + 10_000 });

    expect(store.memoryOnly).toBe(false);
    expect(store.append(makeAuditRecord({ id: 'r1', ts: baseTs, outcome: 'dispatched' }))).toBe(true);
    // Exact duplicate id
    expect(store.append(makeAuditRecord({ id: 'r1', ts: baseTs + 10_000, outcome: 'dispatched' }))).toBe(false);
    // Same (sessionId, outcome) within 2s
    expect(store.append(makeAuditRecord({ id: 'r2', ts: baseTs + 1_500, outcome: 'dispatched' }))).toBe(false);
    // Same outcome outside 2s succeeds
    expect(store.append(makeAuditRecord({ id: 'r3', ts: baseTs + 3_000, outcome: 'dispatched' }))).toBe(true);

    // 5-minute throttle for skipped records per (sessionId, guardReason)
    expect(
      store.append(
        makeAuditRecord({ id: 's1', ts: baseTs, outcome: 'skipped', guardReason: 'host_on_battery' }),
      ),
    ).toBe(true);
    expect(
      store.append(
        makeAuditRecord({
          id: 's2',
          ts: baseTs + 60_000,
          outcome: 'skipped',
          guardReason: 'host_on_battery',
        }),
      ),
    ).toBe(false);
    // Different guardReason on same session is NOT blocked
    expect(
      store.append(
        makeAuditRecord({
          id: 's3',
          ts: baseTs + 1_000,
          outcome: 'skipped',
          guardReason: 'cost_unprofitable',
        }),
      ),
    ).toBe(true);
    // Same guardReason after 5m is allowed
    expect(
      store.append(
        makeAuditRecord({
          id: 's4',
          ts: baseTs + CACHE_KEEPALIVE_AUDIT_SKIP_THROTTLE_MS,
          outcome: 'skipped',
          guardReason: 'host_on_battery',
        }),
      ),
    ).toBe(true);

    // Inject a corrupt line and reload from disk
    const existing = readFileSync(store.filePath, 'utf8');
    writeFileSync(store.filePath, `${existing}{not json\n{"bad":true}\n`, 'utf8');

    const reloaded = new FsKeepaliveAuditStore({
      homeDir,
      now: () => baseTs + CACHE_KEEPALIVE_AUDIT_SKIP_THROTTLE_MS + 1_000,
    });
    const snap = reloaded.getSnapshot();
    expect(snap.summary.totalRecords).toBe(5);
    expect(snap.summary.warmedCount).toBe(2);
    expect(snap.summary.skippedCount).toBe(3);
    expect(snap.summary.skipReasonCounts).toEqual({
      host_on_battery: 2,
      cost_unprofitable: 1,
    });

    reloaded.clear();
    expect(reloaded.getSnapshot().summary.totalRecords).toBe(0);
  });

  it('defaults to memory-only isolation in Vitest when no path is provided and trims above maxEntries', () => {
    const isolated = new FsKeepaliveAuditStore({ now: () => 1_000_000 });
    expect(isolated.memoryOnly).toBe(true);

    const homeDir = makeTempDir('vigil-ka-audit-trim-');
    const trimmed = new FsKeepaliveAuditStore({ homeDir, maxEntries: 3, now: () => 100_000 });
    for (let i = 0; i < 5; i += 1) {
      expect(
        trimmed.append(
          makeAuditRecord({ id: `t-${i}`, ts: 10_000 + i * 5_000, outcome: 'hit', cacheReadTokens: 1_000 }),
        ),
      ).toBe(true);
    }
    const snap = trimmed.getSnapshot();
    expect(snap.summary.totalRecords).toBe(3);
    expect(snap.records.map((r) => r.id)).toEqual(['t-4', 't-3', 't-2']);
  });
});

describe('fs-keepalive-sidecar-installer', () => {
  it('installs idempotently with absolute nodeExecutable, upgrades cleanly, and never touches config.json', async () => {
    const homeDir = makeTempDir('vigil-ka-inst-home-');
    const geminiConfigDir = join(homeDir, '.gemini', 'config');
    mkdirSync(geminiConfigDir, { recursive: true });
    const configJsonPath = join(geminiConfigDir, 'config.json');
    const originalConfigJson = '{"plugins":{"other":{"enabled":true}}}\n';
    writeFileSync(configJsonPath, originalConfigJson, 'utf8');

    const first = await installAgyKeepaliveSidecar({
      homeDir,
      nodeExecutable: '/opt/homebrew/bin/node',
    });
    expect(first.installed).toBe(true);
    expect(first.changed).toBe(true);
    expect(first.targetDir).toBe(defaultAgyKeepaliveTargetDir(homeDir));

    const manifest = JSON.parse(
      readFileSync(join(first.targetDir, 'sidecars', 'keepalive', 'sidecar.json'), 'utf8'),
    ) as Record<string, unknown>;
    expect(manifest['command']).toBe('/opt/homebrew/bin/node');
    expect(existsSync(join(first.targetDir, 'plugin.json'))).toBe(true);
    expect(existsSync(join(first.targetDir, 'README.md'))).toBe(true);
    expect(existsSync(join(first.targetDir, 'sidecars', 'keepalive', 'keepalive-sidecar.mjs'))).toBe(true);
    expect(readFileSync(configJsonPath, 'utf8')).toBe(originalConfigJson);

    const second = await installAgyKeepaliveSidecar({
      homeDir,
      nodeExecutable: '/opt/homebrew/bin/node',
    });
    expect(second.installed).toBe(true);
    expect(second.changed).toBe(false);

    const upgraded = await installAgyKeepaliveSidecar({
      homeDir,
      nodeExecutable: '/usr/local/bin/node',
    });
    expect(upgraded.installed).toBe(true);
    expect(upgraded.changed).toBe(true);
    const upgradedManifest = JSON.parse(
      readFileSync(join(first.targetDir, 'sidecars', 'keepalive', 'sidecar.json'), 'utf8'),
    ) as Record<string, unknown>;
    expect(upgradedManifest['command']).toBe('/usr/local/bin/node');
    expect(readFileSync(configJsonPath, 'utf8')).toBe(originalConfigJson);
  });

  it('refuses to uninstall or overwrite a foreign plugin directory and removes valid vigil-keepalive cleanly', async () => {
    const homeDir = makeTempDir('vigil-ka-uninst-');
    const targetDir = defaultAgyKeepaliveTargetDir(homeDir);
    mkdirSync(targetDir, { recursive: true });
    writeFileSync(
      join(targetDir, 'plugin.json'),
      JSON.stringify({ name: 'foreign-plugin' }),
      'utf8',
    );

    await expect(installAgyKeepaliveSidecar({ homeDir, uninstall: true })).rejects.toThrow(
      /Refusing to remove/,
    );
    expect(existsSync(join(targetDir, 'plugin.json'))).toBe(true);

    await expect(
      installAgyKeepaliveSidecar({ homeDir, nodeExecutable: '/opt/homebrew/bin/node' }),
    ).rejects.toThrow(/Refusing to overwrite/);

    // Replace with valid vigil-keepalive and uninstall cleanly
    rmSync(targetDir, { recursive: true, force: true });
    await installAgyKeepaliveSidecar({ homeDir, nodeExecutable: '/opt/homebrew/bin/node' });
    const removed = await installAgyKeepaliveSidecar({ homeDir, uninstall: true });
    expect(removed.installed).toBe(false);
    expect(removed.changed).toBe(true);
    expect(existsSync(targetDir)).toBe(false);

    const noop = await installAgyKeepaliveSidecar({ homeDir, uninstall: true });
    expect(noop.installed).toBe(false);
    expect(noop.changed).toBe(false);
  });

  it('detects all 4 sidecar statuses accurately across installation and heartbeat states', async () => {
    const homeDir = makeTempDir('vigil-ka-status-');
    const baseDir = join(homeDir, '.agentpulse');
    const nowMs = 1_700_000_000_000;

    // 1. not_applicable (no ~/.gemini/config)
    expect(detectAgyKeepaliveSidecarStatus({ homeDir, baseDir, nowMs }).status).toBe(
      'not_applicable',
    );

    // 2. not_installed (~/.gemini/config exists, plugin not installed)
    mkdirSync(join(homeDir, '.gemini', 'config'), { recursive: true });
    expect(detectAgyKeepaliveSidecarStatus({ homeDir, baseDir, nowMs }).status).toBe(
      'not_installed',
    );

    // 3. installed_inactive (plugin installed, heartbeat missing / stale / incomplete)
    await installAgyKeepaliveSidecar({ homeDir, nodeExecutable: '/opt/homebrew/bin/node' });
    expect(detectAgyKeepaliveSidecarStatus({ homeDir, baseDir, nowMs }).status).toBe(
      'installed_inactive',
    );

    mkdirSync(baseDir, { recursive: true });
    const hbPath = join(baseDir, 'keepalive-sidecar-heartbeat.json');
    writeFileSync(
      hbPath,
      JSON.stringify({ agentapiAvailable: true, hasLsAddress: true, updatedAt: nowMs - 31_000 }),
      'utf8',
    );
    expect(detectAgyKeepaliveSidecarStatus({ homeDir, baseDir, nowMs }).status).toBe(
      'installed_inactive',
    );

    writeFileSync(
      hbPath,
      JSON.stringify({ agentapiAvailable: true, hasLsAddress: false, updatedAt: nowMs - 1_000 }),
      'utf8',
    );
    expect(detectAgyKeepaliveSidecarStatus({ homeDir, baseDir, nowMs }).status).toBe(
      'installed_inactive',
    );

    // 4. running (fresh heartbeat + agentapiAvailable + hasLsAddress)
    writeFileSync(
      hbPath,
      JSON.stringify({ agentapiAvailable: true, hasLsAddress: true, updatedAt: nowMs - 5_000 }),
      'utf8',
    );
    const runningInfo = detectAgyKeepaliveSidecarStatus({ homeDir, baseDir, nowMs });
    expect(runningInfo.status).toBe('running');
    expect(runningInfo.installed).toBe(true);
    expect(runningInfo.heartbeatFresh).toBe(true);
    expect(runningInfo.agentapiAvailable).toBe(true);
    expect(runningInfo.hasLsAddress).toBe(true);
  });

  it('routes cache_keepalive_sidecar_install over IPC and broadcasts updated snapshot', async () => {
    const dir = makeTempDir('vigil-ka-sidecar-ipc-');
    const socketPath = join(dir, 'vigil.sock');
    const calls: Array<{ uninstall?: boolean }> = [];
    const server = new UnixSocketServer({ socketPath });

    await server.start({
      getSnapshot: () => [],
      onBeacon: () => undefined,
      onCacheKeepaliveSidecarInstall: async (opts) => {
        calls.push(opts);
        return {
          ok: true,
          message: opts.uninstall ? 'removed' : 'installed',
          snapshot: {
            windowDays: 7,
            generatedAt: 1_700_000_000_000,
            agySidecarStatus: opts.uninstall ? 'not_installed' : 'installed_inactive',
            agySidecarTargetDir: join(dir, 'vigil-keepalive'),
            summary: {
              windowDays: 7,
              totalRecords: 0,
              warmedCount: 0,
              verifiedHitCount: 0,
              missColdCount: 0,
              skippedCount: 0,
              failedCount: 0,
              totalCacheReadTokens: 0,
              estimatedSavedTokens: 0,
              skipReasonCounts: {},
            },
            records: [],
          },
        };
      },
    });

    try {
      const client = createConnection(socketPath);
      await new Promise<void>((resolve, reject) => {
        client.once('connect', resolve);
        client.once('error', reject);
      });
      const replies: Array<Record<string, unknown>> = [];
      client.on('data', (chunk) => {
        for (const line of chunk.toString('utf8').split('\n')) {
          if (line.trim().length > 0) {
            replies.push(JSON.parse(line) as Record<string, unknown>);
          }
        }
      });

      client.write(`${JSON.stringify({ type: 'subscribe' })}\n`);
      client.write(`${JSON.stringify({ type: 'cache_keepalive_sidecar_install' })}\n`);
      client.write(
        `${JSON.stringify({ type: 'cache_keepalive_sidecar_install', uninstall: true })}\n`,
      );
      client.write(
        `${JSON.stringify({ type: 'cache_keepalive_sidecar_install', uninstall: 'yes' })}\n`,
      );
      await new Promise((resolve) => setTimeout(resolve, 120));
      client.end();

      expect(calls).toEqual([{}, { uninstall: true }]);
      expect(
        replies.some(
          (r) =>
            r['type'] === 'cache_keepalive_audit_snapshot' &&
            (r['snapshot'] as Record<string, unknown>)['agySidecarStatus'] === 'installed_inactive',
        ),
      ).toBe(true);
      expect(
        replies.some(
          (r) =>
            r['requestType'] === 'cache_keepalive_sidecar_install' &&
            r['ok'] === true &&
            r['message'] === 'installed',
        ),
      ).toBe(true);
      expect(
        replies.some(
          (r) => r['requestType'] === 'cache_keepalive_sidecar_install' && r['ok'] === false,
        ),
      ).toBe(true);
    } finally {
      await server.stop();
    }
  });
});
