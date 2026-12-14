import { EventEmitter } from 'node:events';
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { PassThrough } from 'node:stream';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { readAntigravityConversations } from '../../src/adapters/antigravity/db-reader.js';
import { parseClaudeSessionJsonl } from '../../src/adapters/claude-code/parser.js';
import {
  CodexAppServerBridge,
  type CodexAppServerProcess,
} from '../../src/adapters/codex/app-server-bridge.js';
import {
  readCodexDesktopThreads,
  readCodexParentEdges,
} from '../../src/adapters/codex/db-reader.js';
import { parseCodexRolloutJsonl } from '../../src/adapters/codex/parser.js';
import {
  clearAdapterHealth,
  getAdapterHealthStatus,
} from '../../src/adapters/shared/adapter-health.js';
import { readWorkBuddySessions } from '../../src/adapters/workbuddy/db-reader.js';
import { SourceRegistry } from '../../src/app/daemon/source-registry.js';
import { SessionEngine } from '../../src/domain/session-engine.js';
import type { AdapterHealthStatus } from '../../src/ports/live.js';

const tempDirs: string[] = [];
const chmodRestoreQueue: Array<() => Promise<void>> = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

class MockAppServerProcess extends EventEmitter implements CodexAppServerProcess {
  readonly stdin = new PassThrough();
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  readonly sentMessages: Array<Record<string, unknown>> = [];
  private stdinBuffer = '';

  constructor() {
    super();
    this.stdin.on('data', (chunk: Buffer | string) => {
      this.stdinBuffer += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
      let nl = this.stdinBuffer.indexOf('\n');
      while (nl >= 0) {
        const line = this.stdinBuffer.slice(0, nl).trim();
        this.stdinBuffer = this.stdinBuffer.slice(nl + 1);
        if (line.length > 0) {
          this.sentMessages.push(JSON.parse(line) as Record<string, unknown>);
        }
        nl = this.stdinBuffer.indexOf('\n');
      }
    });
  }

  pushFromServer(payload: Record<string, unknown>): void {
    this.stdout.write(`${JSON.stringify(payload)}\n`);
  }

  kill(): boolean {
    return true;
  }
}

beforeEach(() => {
  clearAdapterHealth();
});

afterEach(async () => {
  vi.useRealTimers();
  clearAdapterHealth();
  while (chmodRestoreQueue.length > 0) {
    const restore = chmodRestoreQueue.pop();
    if (restore !== undefined) {
      await restore().catch(() => undefined);
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

describe('Adapter Health Anti-Silent-Blindness Probe', () => {
  it('leaves adapterHealth undefined when DB files do not exist (ENOENT)', async () => {
    const dir = await makeTempDir('health-enoent-');

    expect(
      readAntigravityConversations({ dbPath: path.join(dir, 'missing-agy.db') }),
    ).toEqual([]);
    expect(getAdapterHealthStatus('antigravity')).toBeUndefined();

    expect(readCodexParentEdges(path.join(dir, 'missing-codex')).size).toBe(0);
    expect(readCodexDesktopThreads(path.join(dir, 'missing-codex'))).toEqual([]);
    expect(getAdapterHealthStatus('codex')).toBeUndefined();

    expect(readWorkBuddySessions(path.join(dir, 'missing-wb')).size).toBe(0);
    expect(getAdapterHealthStatus('workbuddy')).toBeUndefined();
  });

  it('immediately reports schema_mismatch (SQLITE_SCHEMA_DRIFT) on drifted SQLite tables while degrading gracefully', async () => {
    const dir = await makeTempDir('health-schema-');

    // 1. Antigravity missing expected columns
    const agyDbPath = path.join(dir, 'conversation_summaries.db');
    const agyDb = new DatabaseSync(agyDbPath);
    agyDb.exec('CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY);');
    agyDb.close();

    const seenHealth: AdapterHealthStatus[] = [];
    expect(
      readAntigravityConversations({
        dbPath: agyDbPath,
        onHealth: (status) => seenHealth.push(status),
      }),
    ).toEqual([]);
    const agyHealth = getAdapterHealthStatus('antigravity');
    expect(agyHealth).toMatchObject({
      state: 'schema_mismatch',
      code: 'SQLITE_SCHEMA_DRIFT',
      consecutiveFailures: 1,
    });
    expect(agyHealth?.degradedSince).toBeTypeOf('number');
    expect(seenHealth).toEqual([agyHealth]);

    // 2. Codex missing `id` column in `threads` (PRAGMA returns rows without `id`)
    const codexDir = path.join(dir, 'codex');
    await mkdir(codexDir, { recursive: true });
    const codexDb = new DatabaseSync(path.join(codexDir, 'state_5.sqlite'));
    codexDb.exec('CREATE TABLE threads (title TEXT);');
    codexDb.close();

    expect(readCodexDesktopThreads(codexDir)).toEqual([]);
    expect(getAdapterHealthStatus('codex')).toMatchObject({
      state: 'schema_mismatch',
      code: 'SQLITE_SCHEMA_DRIFT',
      consecutiveFailures: 1,
    });

    // Missing `thread_spawn_edges` also reports schema_mismatch cleanly
    clearAdapterHealth('codex');
    expect(readCodexParentEdges(codexDir).size).toBe(0);
    expect(getAdapterHealthStatus('codex')).toMatchObject({
      state: 'schema_mismatch',
      code: 'SQLITE_SCHEMA_DRIFT',
      consecutiveFailures: 1,
    });

    // 3. WorkBuddy missing `sessions` table
    const wbDir = path.join(dir, 'workbuddy');
    await mkdir(wbDir, { recursive: true });
    const wbDb = new DatabaseSync(path.join(wbDir, 'workbuddy.db'));
    wbDb.exec('CREATE TABLE unrelated (x INTEGER);');
    wbDb.close();

    expect(readWorkBuddySessions(wbDir).size).toBe(0);
    expect(getAdapterHealthStatus('workbuddy')).toMatchObject({
      state: 'schema_mismatch',
      code: 'SQLITE_SCHEMA_DRIFT',
      consecutiveFailures: 1,
    });
  });

  it('immediately reports permission_denied (DB_PERMISSION_DENIED) when DB exists but is unreadable', async () => {
    const dir = await makeTempDir('health-perm-');
    const wbDbPath = path.join(dir, 'workbuddy.db');
    const db = new DatabaseSync(wbDbPath);
    db.exec('CREATE TABLE sessions (id TEXT PRIMARY KEY);');
    db.close();

    await chmod(wbDbPath, 0o000);
    chmodRestoreQueue.push(() => chmod(wbDbPath, 0o644));

    // When running as root in some CI environments chmod 000 may still be readable; guard cleanly.
    const rootUid = typeof process.getuid === 'function' && process.getuid() === 0;
    const res = readWorkBuddySessions(dir);
    expect(res.size).toBe(0);
    if (!rootUid) {
      expect(getAdapterHealthStatus('workbuddy')).toMatchObject({
        state: 'permission_denied',
        code: 'DB_PERMISSION_DENIED',
        consecutiveFailures: 1,
      });
    }
  });

  it('triggers degraded only on the 3rd consecutive transient read failure and clears on recovery', async () => {
    const dir = await makeTempDir('health-transient-');
    const agyDbPath = path.join(dir, 'conversation_summaries.db');
    await writeFile(agyDbPath, 'corrupt-sqlite-bytes', 'utf8');

    // Failure 1 -> still healthy (grace window against single-tick lock)
    expect(readAntigravityConversations({ dbPath: agyDbPath })).toEqual([]);
    expect(getAdapterHealthStatus('antigravity')).toMatchObject({
      state: 'healthy',
      consecutiveFailures: 1,
    });

    // Failure 2 -> still healthy
    expect(readAntigravityConversations({ dbPath: agyDbPath })).toEqual([]);
    expect(getAdapterHealthStatus('antigravity')).toMatchObject({
      state: 'healthy',
      consecutiveFailures: 2,
    });

    // Failure 3 -> transitions to degraded
    expect(readAntigravityConversations({ dbPath: agyDbPath })).toEqual([]);
    const degraded = getAdapterHealthStatus('antigravity');
    expect(degraded).toMatchObject({
      state: 'degraded',
      code: 'SQLITE_READ_ERROR',
      consecutiveFailures: 3,
    });
    expect(degraded?.degradedSince).toBeTypeOf('number');

    // Replace with valid DB -> recovers to healthy and clears degradedSince/code
    await rm(agyDbPath, { force: true });
    const validDb = new DatabaseSync(agyDbPath);
    validDb.exec(`
      CREATE TABLE conversation_summaries (
        conversation_id TEXT PRIMARY KEY,
        title TEXT,
        status TEXT,
        not_fully_idle INTEGER,
        last_modified_time TEXT,
        workspace_uris TEXT,
        parent_conversation_id TEXT,
        killed INTEGER
      );
    `);
    validDb
      .prepare(
        'INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      )
      .run(
        'conv-recovered',
        'Recovered',
        'CASCADE_RUN_STATUS_IDLE',
        0,
        '2026-12-03T10:00:00.000Z',
        '["file:///tmp/demo"]',
        '',
        0,
      );
    validDb.close();

    const metas = readAntigravityConversations({ dbPath: agyDbPath });
    expect(metas).toHaveLength(1);
    const recovered = getAdapterHealthStatus('antigravity');
    expect(recovered?.state).toBe('healthy');
    expect(recovered?.consecutiveFailures).toBe(0);
    expect(recovered?.lastHealthyAt).toBeTypeOf('number');
    expect(recovered?.degradedSince).toBeUndefined();
    expect(recovered?.code).toBeUndefined();
  });

  it('surfaces adapterHealth in SourceRegistry.getStatuses() only when reported', async () => {
    const dir = await makeTempDir('health-registry-');
    const homeDir = path.join(dir, 'home');
    const stateDir = path.join(dir, 'state');
    await mkdir(homeDir, { recursive: true });
    await mkdir(stateDir, { recursive: true });

    const registry = new SourceRegistry({
      homeDir,
      stateDir,
      tailers: {},
    });

    const cleanStatuses = registry.getStatuses();
    expect(cleanStatuses.find((s) => s.id === 'antigravity')?.adapterHealth).toBeUndefined();

    const agyDbPath = path.join(dir, 'bad-agy.db');
    const agyDb = new DatabaseSync(agyDbPath);
    agyDb.exec('CREATE TABLE wrong_table (id TEXT);');
    agyDb.close();
    readAntigravityConversations({ dbPath: agyDbPath });

    const updatedStatuses = registry.getStatuses();
    const agyStatus = updatedStatuses.find((s) => s.id === 'antigravity');
    const piStatus = updatedStatuses.find((s) => s.id === 'pi');
    expect(agyStatus?.adapterHealth).toMatchObject({
      state: 'schema_mismatch',
      code: 'SQLITE_SCHEMA_DRIFT',
    });
    expect(piStatus?.adapterHealth).toBeUndefined();
  });
});

describe('CodexAppServerBridge polling suppression & RPC health', () => {
  it('performs 0 ps/isDesktopRunning probes when uninstalled, uses 60s backoff, and wakes immediately on wakeNow()', async () => {
    vi.useFakeTimers();

    let installed = false;
    const isDesktopRunningSpy = vi.fn(async () => true);
    const spawned: MockAppServerProcess[] = [];

    const bridge = new CodexAppServerBridge({
      codexBinary: '/mock/codex',
      pollIntervalMs: 5_000,
      uninstalledBackoffMs: 60_000,
      detectInstalled: () => installed,
      isDesktopRunning: isDesktopRunningSpy,
      spawnProcess: () => {
        const proc = new MockAppServerProcess();
        spawned.push(proc);
        return proc;
      },
      onBeacon: () => undefined,
      onInteractionRequest: async (req) => ({ requestId: req.requestId, action: 'fallback_native' }),
    });

    await bridge.start();
    try {
      expect(isDesktopRunningSpy).toHaveBeenCalledTimes(0);
      expect(spawned).toHaveLength(0);

      // Advance 55s (< 60s backoff): still 0 probes
      await vi.advanceTimersByTimeAsync(55_000);
      expect(isDesktopRunningSpy).toHaveBeenCalledTimes(0);

      // Advance past 60s backoff: still uninstalled -> 0 probes
      await vi.advanceTimersByTimeAsync(6_000);
      expect(isDesktopRunningSpy).toHaveBeenCalledTimes(0);

      // Codex gets installed / Hook fires -> wakeNow() probes immediately without waiting 60s
      installed = true;
      bridge.wakeNow();
      await vi.advanceTimersByTimeAsync(0);

      expect(isDesktopRunningSpy).toHaveBeenCalledTimes(1);
      expect(spawned).toHaveLength(1);
    } finally {
      await bridge.stop();
    }
  });

  it('reports RPC_PROTOCOL_MISMATCH on initialize error and clears to healthy on handshake success', async () => {
    const procs: MockAppServerProcess[] = [];

    const bridge = new CodexAppServerBridge({
      codexBinary: '/mock/codex',
      pollIntervalMs: 60_000,
      reconnectBaseDelayMs: 20,
      reconnectMaxDelayMs: 50,
      isDesktopRunning: async () => true,
      spawnProcess: () => {
        const proc = new MockAppServerProcess();
        procs.push(proc);
        return proc;
      },
      onBeacon: () => undefined,
      onInteractionRequest: async (req) => ({ requestId: req.requestId, action: 'fallback_native' }),
    });

    await bridge.start();
    try {
      expect(procs).toHaveLength(1);
      await vi.waitFor(() => {
        expect(procs[0]!.sentMessages.length).toBeGreaterThanOrEqual(1);
      });
      const initId1 = procs[0]!.sentMessages[0]!['id'];
      procs[0]!.pushFromServer({
        jsonrpc: '2.0',
        id: initId1,
        error: { code: -32600, message: 'Unsupported protocol version' },
      });

      await vi.waitFor(() => {
        expect(getAdapterHealthStatus('codex')?.state).toBe('degraded');
      });
      expect(getAdapterHealthStatus('codex')).toMatchObject({
        state: 'degraded',
        code: 'RPC_PROTOCOL_MISMATCH',
      });

      // Wait for reconnect attempt and complete valid handshake -> clears to healthy
      await vi.waitFor(() => {
        expect(procs.length).toBeGreaterThanOrEqual(2);
        expect(procs[1]!.sentMessages.length).toBeGreaterThanOrEqual(1);
      });
      procs[1]!.pushFromServer({
        jsonrpc: '2.0',
        id: procs[1]!.sentMessages[0]!['id'],
        result: { userAgent: 'codex-desktop/2.0' },
      });

      await vi.waitFor(() => {
        expect(bridge.isConnected()).toBe(true);
      });
      expect(getAdapterHealthStatus('codex')).toMatchObject({
        state: 'healthy',
        consecutiveFailures: 0,
      });
    } finally {
      await bridge.stop();
    }
  });
});

describe('Sanitized Real-Log Contract Regression Fixtures (Phase 3.3 #1)', () => {
  it('projects Codex rollout-*.jsonl turns and tool calls intact even when SQLite schema is drifted', async () => {
    const dir = await makeTempDir('fixture-codex-');
    const badDb = new DatabaseSync(path.join(dir, 'state_5.sqlite'));
    badDb.exec('CREATE TABLE threads (broken_col TEXT);');
    badDb.close();

    // Even with drifted SQLite schema, DB reader degrades gracefully and flags schema_mismatch
    expect(readCodexDesktopThreads(dir)).toEqual([]);
    expect(getAdapterHealthStatus('codex')?.state).toBe('schema_mismatch');

    const rolloutFixture = [
      {
        timestamp: '2026-12-10T09:00:00.000Z',
        type: 'session_meta',
        payload: { id: 'codex-fixture-1', cwd: '/workspace/vigil-demo' },
      },
      {
        timestamp: '2026-12-10T09:00:00.100Z',
        type: 'turn_context',
        payload: { model: 'gpt-5-codex', cwd: '/workspace/vigil-demo' },
      },
      {
        timestamp: '2026-12-10T09:00:01.000Z',
        type: 'event_msg',
        payload: { type: 'user_message', message: 'Fix failing unit test in math.ts' },
      },
      {
        timestamp: '2026-12-10T09:00:02.000Z',
        type: 'response_item',
        payload: {
          type: 'function_call',
          call_id: 'call_read_1',
          name: 'exec_command',
          arguments: JSON.stringify({ cmd: 'npx vitest run tests/math.test.ts' }),
        },
      },
      {
        timestamp: '2026-12-10T09:00:03.000Z',
        type: 'response_item',
        payload: {
          type: 'function_call_output',
          call_id: 'call_read_1',
          output: JSON.stringify({ output: '1 passed', metadata: { exit_code: 0 } }),
        },
      },
      {
        timestamp: '2026-12-10T09:00:04.000Z',
        type: 'response_item',
        payload: {
          type: 'message',
          role: 'assistant',
          content: [{ type: 'output_text', text: 'Verified math.test.ts passes.' }],
        },
      },
    ]
      .map((line) => JSON.stringify(line))
      .join('\n');

    const ingested = parseCodexRolloutJsonl(
      rolloutFixture,
      path.join(dir, 'sessions', '2026', '12', '10', 'rollout-2026-12-10T09-00-00-codex-fixture-1.jsonl'),
    );

    const engine = new SessionEngine();
    engine.appendAll(ingested.events);
    const projection = engine.getProjection();

    expect(projection.sessionId).toBe('codex-fixture-1');
    expect(projection.turns.length).toBeGreaterThanOrEqual(1);
    expect(ingested.events.some((e) => e.kind === 'action_started' && e.category === 'verify')).toBe(true);
    expect(ingested.events.some((e) => e.kind === 'action_finished' && e.isError === false)).toBe(true);
  });

  it('projects Claude Code JSONL turns and tool calls intact via parseClaudeSessionJsonl', () => {
    const claudeFixture = [
      {
        type: 'user',
        sessionId: 'claude-fixture-1',
        cwd: '/workspace/vigil-demo',
        timestamp: '2026-12-10T10:00:00.000Z',
        message: { role: 'user', content: [{ type: 'text', text: 'Inspect config and run typecheck' }] },
      },
      {
        type: 'assistant',
        sessionId: 'claude-fixture-1',
        timestamp: '2026-12-10T10:00:01.000Z',
        message: {
          id: 'msg_fixture_1',
          model: 'claude-sonnet-4-5',
          stop_reason: 'tool_use',
          content: [
            {
              type: 'tool_use',
              id: 'toolu_bash_1',
              name: 'Bash',
              input: { command: 'npm run typecheck' },
            },
          ],
          usage: { input_tokens: 100, output_tokens: 40 },
        },
      },
      {
        type: 'user',
        sessionId: 'claude-fixture-1',
        timestamp: '2026-12-10T10:00:02.000Z',
        message: {
          role: 'user',
          content: [
            { type: 'tool_result', tool_use_id: 'toolu_bash_1', content: 'Found 0 errors', is_error: false },
          ],
        },
      },
      {
        type: 'assistant',
        sessionId: 'claude-fixture-1',
        timestamp: '2026-12-10T10:00:03.000Z',
        message: {
          id: 'msg_fixture_2',
          model: 'claude-sonnet-4-5',
          stop_reason: 'end_turn',
          content: [{ type: 'text', text: 'Typecheck passed cleanly.' }],
          usage: { input_tokens: 150, output_tokens: 25 },
        },
      },
    ]
      .map((line) => JSON.stringify(line))
      .join('\n');

    const ingested = parseClaudeSessionJsonl(
      claudeFixture,
      '/tmp/.claude/projects/-workspace-vigil-demo/claude-fixture-1.jsonl',
    );

    const engine = new SessionEngine();
    engine.appendAll(ingested.events);
    const projection = engine.getProjection();

    expect(projection.sessionId).toBe('claude-fixture-1');
    expect(projection.turns.length).toBeGreaterThanOrEqual(1);
    expect(ingested.events.some((e) => e.kind === 'action_started' && e.tool === 'Bash')).toBe(true);
    expect(ingested.events.some((e) => e.kind === 'action_finished' && e.isError === false)).toBe(true);
    expect(ingested.events.some((e) => e.kind === 'assistant_note')).toBe(true);
  });
});
