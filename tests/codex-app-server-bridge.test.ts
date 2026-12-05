import { EventEmitter } from 'node:events';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { DatabaseSync } from 'node:sqlite';

import { afterEach, describe, expect, it } from 'vitest';

import {
  CODEX_APP_BUNDLE_ID,
  CODEX_APP_SESSION_PREFIX,
  CODEX_DESKTOP_TERMINAL_HINT,
  CodexAppServerBridge,
  readCodexDesktopThreads,
  type CodexAppServerProcess,
} from '../src/adapters/codex/index.js';
import type {
  BeaconEvent,
  InteractionRequest,
  InteractionResponse,
} from '../src/ports/live.js';

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function waitFor(
  predicate: () => boolean,
  timeoutMs = 3000,
  intervalMs = 15,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  throw new Error('Timed out waiting for condition');
}

class MockAppServerProcess extends EventEmitter implements CodexAppServerProcess {
  readonly stdin = new PassThrough();
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  readonly sentMessages: Array<Record<string, unknown>> = [];
  readonly killSignals: Array<NodeJS.Signals | number | undefined> = [];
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

  pushRawLine(line: string): void {
    this.stdout.write(`${line}\n`);
  }

  kill(signal?: NodeJS.Signals | number): boolean {
    this.killSignals.push(signal);
    return true;
  }

  simulateExit(code: number | null = 1): void {
    this.emit('exit', code, null);
  }
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

describe('CodexAppServerBridge', () => {
  it('completes initialize -> initialized -> thread/list handshake and hydrates active threads', async () => {
    const spawned: Array<{ binary: string; args: readonly string[]; proc: MockAppServerProcess }> =
      [];
    const beacons: BeaconEvent[] = [];

    const bridge = new CodexAppServerBridge({
      codexBinary: '/mock/codex',
      pollIntervalMs: 60_000,
      isDesktopRunning: async () => true,
      spawnProcess: (binary, args) => {
        const proc = new MockAppServerProcess();
        spawned.push({ binary, args, proc });
        return proc;
      },
      onBeacon: (event) => beacons.push(event),
      onInteractionRequest: async (req) => ({ requestId: req.requestId, action: 'fallback_native' }),
    });

    await bridge.start();
    try {
      expect(spawned).toHaveLength(1);
      expect(spawned[0]?.args).toEqual(['app-server']);
      const proc = spawned[0]!.proc;

      await waitFor(() => proc.sentMessages.length >= 1);
      const initReq = proc.sentMessages[0]!;
      expect(initReq['method']).toBe('initialize');
      expect(initReq['params']).toMatchObject({
        clientInfo: { name: 'vigil', version: '0.1.0' },
      });

      proc.pushFromServer({
        jsonrpc: '2.0',
        id: initReq['id'],
        result: { userAgent: 'codex-desktop/1.0' },
      });

      await waitFor(() => proc.sentMessages.length >= 3);
      expect(proc.sentMessages[1]).toMatchObject({
        jsonrpc: '2.0',
        method: 'initialized',
      });
      expect(proc.sentMessages[2]?.['method']).toBe('thread/list');
      expect(bridge.isConnected()).toBe(true);

      proc.pushFromServer({
        jsonrpc: '2.0',
        id: proc.sentMessages[2]!['id'],
        result: {
          data: [
            {
              id: 'thread-active-1',
              cwd: '/workspace/proj-a',
              path: '/tmp/rollout-active-1.jsonl',
              archived: false,
              status: { type: 'active', activeFlags: [] },
            },
            {
              id: 'thread-archived-2',
              cwd: '/workspace/proj-b',
              archived: true,
              status: { type: 'idle' },
            },
          ],
        },
      });

      await waitFor(() => beacons.length >= 2);
      expect(bridge.getActiveThreadIds()).toEqual(['thread-active-1']);
      expect(beacons[0]).toMatchObject({
        kind: 'session_start',
        agentType: 'codex',
        sessionId: `${CODEX_APP_SESSION_PREFIX}thread-active-1`,
        cwd: '/workspace/proj-a',
        sessionPath: '/tmp/rollout-active-1.jsonl',
        terminal: CODEX_DESKTOP_TERMINAL_HINT,
      });
      expect(beacons[1]).toMatchObject({
        kind: 'user_prompt_submit',
        sessionId: `${CODEX_APP_SESSION_PREFIX}thread-active-1`,
      });
    } finally {
      await bridge.stop();
    }
  });

  it('maps thread/started, thread/status/changed, and thread/closed to isolated codexapp Beacons', async () => {
    const proc = new MockAppServerProcess();
    const beacons: BeaconEvent[] = [];

    const bridge = new CodexAppServerBridge({
      codexBinary: '/mock/codex',
      pollIntervalMs: 60_000,
      isDesktopRunning: async () => true,
      spawnProcess: () => proc,
      onBeacon: (event) => beacons.push(event),
      onInteractionRequest: async (req) => ({ requestId: req.requestId, action: 'fallback_native' }),
    });

    await bridge.start();
    try {
      await waitFor(() => proc.sentMessages.length >= 1);
      proc.pushFromServer({ jsonrpc: '2.0', id: proc.sentMessages[0]!['id'], result: {} });
      await waitFor(() => proc.sentMessages.length >= 3);

      // Ignore malformed line gracefully
      proc.pushRawLine('{not valid json');

      proc.pushFromServer({
        jsonrpc: '2.0',
        method: 'thread/started',
        params: {
          thread: {
            id: 'thr-42',
            cwd: '/Users/dev/my-app',
            path: '/Users/dev/.codex/sessions/rollout-thr-42.jsonl',
            status: { type: 'idle' },
          },
        },
      });

      proc.pushFromServer({
        jsonrpc: '2.0',
        method: 'thread/status/changed',
        params: {
          threadId: 'thr-42',
          status: { type: 'active', activeFlags: [] },
        },
      });

      proc.pushFromServer({
        jsonrpc: '2.0',
        method: 'thread/status/changed',
        params: {
          threadId: 'thr-42',
          status: { type: 'active', activeFlags: ['waitingOnApproval'] },
        },
      });

      proc.pushFromServer({
        jsonrpc: '2.0',
        method: 'thread/status/changed',
        params: {
          threadId: 'thr-42',
          status: { type: 'active', activeFlags: ['waitingOnUserInput'] },
        },
      });

      proc.pushFromServer({
        jsonrpc: '2.0',
        method: 'thread/status/changed',
        params: {
          threadId: 'thr-42',
          status: { type: 'idle' },
        },
      });

      proc.pushFromServer({
        jsonrpc: '2.0',
        method: 'thread/closed',
        params: { threadId: 'thr-42' },
      });

      await waitFor(() => beacons.length >= 6);
      expect(beacons.map((b) => b.kind)).toEqual([
        'session_start',
        'user_prompt_submit',
        'ui_prompt_start',
        'ui_prompt_start',
        'agent_settled',
        'session_end',
      ]);
      for (const beacon of beacons) {
        expect(beacon.sessionId).toBe('codexapp:thr-42');
        expect(beacon.agentType).toBe('codex');
        expect(beacon.cwd).toBe('/Users/dev/my-app');
        expect(beacon.sessionPath).toBe('/Users/dev/.codex/sessions/rollout-thr-42.jsonl');
        expect(beacon.terminal).toEqual({
          termProgram: 'Codex',
          termBundleId: CODEX_APP_BUNDLE_ID,
        });
      }
      expect(bridge.getActiveThreadIds()).toEqual([]);
    } finally {
      await bridge.stop();
    }
  });

  it('routes item/tool/requestUserInput to InteractionRequest and writes back JSON-RPC answers and skips', async () => {
    const proc = new MockAppServerProcess();
    const beacons: BeaconEvent[] = [];
    const requests: InteractionRequest[] = [];
    let nextHandler: (req: InteractionRequest) => Promise<InteractionResponse> = async (req) => ({
      requestId: req.requestId,
      action: 'answer',
      answers: [
        {
          questionIndex: 0,
          selectedOptions: ['Refactor — Clean up first'],
        },
        {
          questionIndex: 1,
          selectedOptions: [],
          customText: 'Use vitest',
        },
      ],
    });

    const bridge = new CodexAppServerBridge({
      codexBinary: '/mock/codex',
      pollIntervalMs: 60_000,
      isDesktopRunning: async () => true,
      spawnProcess: () => proc,
      onBeacon: (event) => beacons.push(event),
      onInteractionRequest: (req) => {
        requests.push(req);
        return nextHandler(req);
      },
    });

    await bridge.start();
    try {
      await waitFor(() => proc.sentMessages.length >= 1);
      proc.pushFromServer({ jsonrpc: '2.0', id: proc.sentMessages[0]!['id'], result: {} });
      await waitFor(() => proc.sentMessages.length >= 3);

      proc.pushFromServer({
        jsonrpc: '2.0',
        method: 'thread/started',
        params: {
          thread: { id: 't-209', cwd: '/repo/demo' },
        },
      });

      proc.pushFromServer({
        jsonrpc: '2.0',
        id: 'req-user-1',
        method: 'item/tool/requestUserInput',
        params: {
          threadId: 't-209',
          turnId: 'turn-1',
          itemId: 'item-1',
          questions: [
            {
              id: 'approach',
              header: 'Plan',
              question: 'Which approach should I take?',
              options: [
                { label: 'Refactor', description: 'Clean up first' },
                { label: 'Patch', description: 'Minimal change' },
              ],
            },
            {
              id: 'test_runner',
              question: 'Preferred test command?',
            },
          ],
        },
      });

      await waitFor(() => proc.sentMessages.some((m) => m['id'] === 'req-user-1'));
      expect(requests[0]).toMatchObject({
        kind: 'question',
        agentType: 'codex',
        sessionId: 'codexapp:t-209',
        cwd: '/repo/demo',
        projectName: 'demo',
        toolName: 'request_user_input',
        toolUseId: 'item-1',
        terminal: CODEX_DESKTOP_TERMINAL_HINT,
        questions: [
          {
            question: 'Which approach should I take?',
            options: ['Refactor — Clean up first', 'Patch — Minimal change'],
            isMultiSelect: false,
          },
          {
            question: 'Preferred test command?',
            options: [],
            isMultiSelect: false,
          },
        ],
      });

      const answerMsg = proc.sentMessages.find((m) => m['id'] === 'req-user-1');
      expect(answerMsg).toEqual({
        jsonrpc: '2.0',
        id: 'req-user-1',
        result: {
          answers: {
            approach: { answers: ['Refactor'] },
            test_runner: { answers: ['Use vitest'] },
          },
        },
      });

      // Verify deny/skip replies with empty answers object instead of hanging thread
      nextHandler = async (req) => ({
        requestId: req.requestId,
        action: 'deny',
        reason: 'skipped',
      });
      proc.pushFromServer({
        jsonrpc: '2.0',
        id: 77,
        method: 'item/tool/requestUserInput',
        params: {
          threadId: 't-209',
          questions: [{ id: 'q1', question: 'Continue?' }],
        },
      });

      await waitFor(() => proc.sentMessages.some((m) => m['id'] === 77));
      expect(proc.sentMessages.find((m) => m['id'] === 77)).toEqual({
        jsonrpc: '2.0',
        id: 77,
        result: { answers: {} },
      });
      expect(beacons.some((b) => b.kind === 'ui_prompt_end')).toBe(true);
    } finally {
      await bridge.stop();
    }
  });

  it('handles commandExecution & fileChange approvals and clears pending on serverRequest/resolved', async () => {
    const proc = new MockAppServerProcess();
    const resolvedExternally: Array<{ requestId: string; sessionId: string }> = [];
    let resolveDeferredPrompt: ((res: InteractionResponse) => void) | undefined;

    const bridge = new CodexAppServerBridge({
      codexBinary: '/mock/codex',
      pollIntervalMs: 60_000,
      isDesktopRunning: async () => true,
      spawnProcess: () => proc,
      onBeacon: () => undefined,
      onInteractionResolvedExternally: (requestId, sessionId) => {
        resolvedExternally.push({ requestId, sessionId });
      },
      onInteractionRequest: async (req) => {
        if (req.toolName === 'exec_command' && req.command?.includes('git status')) {
          return { requestId: req.requestId, action: 'always_allow' };
        }
        if (req.toolName === 'apply_patch') {
          return { requestId: req.requestId, action: 'deny' };
        }
        // Hold open until serverRequest/resolved fires
        return new Promise<InteractionResponse>((resolve) => {
          resolveDeferredPrompt = resolve;
        });
      },
    });

    await bridge.start();
    try {
      await waitFor(() => proc.sentMessages.length >= 1);
      proc.pushFromServer({ jsonrpc: '2.0', id: proc.sentMessages[0]!['id'], result: {} });
      await waitFor(() => proc.sentMessages.length >= 3);

      proc.pushFromServer({
        jsonrpc: '2.0',
        id: 'appr-cmd-1',
        method: 'item/commandExecution/requestApproval',
        params: {
          threadId: 't-appr',
          itemId: 'cmd-item-1',
          command: ['zsh', '-lc', 'git status'],
          cwd: '/repo/app',
          reason: 'Run git status',
        },
      });

      await waitFor(() => proc.sentMessages.some((m) => m['id'] === 'appr-cmd-1'));
      expect(proc.sentMessages.find((m) => m['id'] === 'appr-cmd-1')).toEqual({
        jsonrpc: '2.0',
        id: 'appr-cmd-1',
        result: { decision: 'acceptForSession' },
      });

      proc.pushFromServer({
        jsonrpc: '2.0',
        id: 'appr-file-1',
        method: 'item/fileChange/requestApproval',
        params: {
          threadId: 't-appr',
          itemId: 'file-item-1',
          grantRoot: '/repo/app/src',
        },
      });

      await waitFor(() => proc.sentMessages.some((m) => m['id'] === 'appr-file-1'));
      expect(proc.sentMessages.find((m) => m['id'] === 'appr-file-1')).toEqual({
        jsonrpc: '2.0',
        id: 'appr-file-1',
        result: { decision: 'decline' },
      });

      // Now send a request that stays pending until serverRequest/resolved cancels it
      proc.pushFromServer({
        jsonrpc: '2.0',
        id: 'ext-req-99',
        method: 'item/tool/requestUserInput',
        params: {
          threadId: 't-appr',
          questions: [{ id: 'q1', question: 'Confirm?' }],
        },
      });

      await waitFor(() => resolveDeferredPrompt !== undefined);

      proc.pushFromServer({
        jsonrpc: '2.0',
        method: 'serverRequest/resolved',
        params: {
          threadId: 't-appr',
          requestId: 'ext-req-99',
        },
      });

      await waitFor(() => resolvedExternally.length === 1);
      expect(resolvedExternally[0]?.sessionId).toBe('codexapp:t-appr');

      // Even if the UI promise settles later, bridge must NOT reply to an externally resolved request
      resolveDeferredPrompt?.({ requestId: resolvedExternally[0]!.requestId, action: 'deny' });
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(proc.sentMessages.some((m) => m['id'] === 'ext-req-99')).toBe(false);
    } finally {
      await bridge.stop();
    }
  });

  it('does not spawn when Desktop is stopped, tears down when Desktop exits, and reconnects on crash', async () => {
    let desktopRunning = false;
    const spawned: MockAppServerProcess[] = [];
    const beacons: BeaconEvent[] = [];
    const resolvedExternally: string[] = [];

    const bridge = new CodexAppServerBridge({
      codexBinary: '/mock/codex',
      pollIntervalMs: 30,
      reconnectBaseDelayMs: 25,
      reconnectMaxDelayMs: 100,
      isDesktopRunning: async () => desktopRunning,
      spawnProcess: () => {
        const proc = new MockAppServerProcess();
        spawned.push(proc);
        return proc;
      },
      onBeacon: (event) => beacons.push(event),
      onInteractionResolvedExternally: (requestId) => resolvedExternally.push(requestId),
      onInteractionRequest: () => new Promise<InteractionResponse>(() => undefined),
    });

    await bridge.start();
    try {
      await new Promise((resolve) => setTimeout(resolve, 70));
      expect(spawned).toHaveLength(0);
      expect(bridge.hasProcess()).toBe(false);

      // Desktop launches -> spawns app-server
      desktopRunning = true;
      await waitFor(() => spawned.length === 1);
      const firstProc = spawned[0]!;
      await waitFor(() => firstProc.sentMessages.length >= 1);
      firstProc.pushFromServer({ jsonrpc: '2.0', id: firstProc.sentMessages[0]!['id'], result: {} });
      await waitFor(() => bridge.isConnected());

      // Simulate unexpected crash while Desktop is still running -> backoff reconnect
      firstProc.pushFromServer({
        jsonrpc: '2.0',
        id: 'pending-before-crash',
        method: 'item/tool/requestUserInput',
        params: { threadId: 't-life', questions: [{ id: 'q1', question: 'Stay?' }] },
      });
      await waitFor(() => beacons.some((b) => b.kind === 'ui_prompt_start'));

      firstProc.simulateExit(1);
      await waitFor(() => resolvedExternally.length === 1);
      await waitFor(() => spawned.length === 2);

      const secondProc = spawned[1]!;
      await waitFor(() => secondProc.sentMessages.length >= 1);
      secondProc.pushFromServer({
        jsonrpc: '2.0',
        id: secondProc.sentMessages[0]!['id'],
        result: {},
      });
      await waitFor(() => bridge.isConnected());

      // Desktop exits -> bridge stops child process & emits session_end
      desktopRunning = false;
      await waitFor(() => secondProc.killSignals.includes('SIGTERM'));
      expect(bridge.hasProcess()).toBe(false);
      expect(beacons.some((b) => b.kind === 'session_end' && b.sessionId === 'codexapp:t-life')).toBe(
        true,
      );
    } finally {
      await bridge.stop();
    }
  });
});

describe('readCodexDesktopThreads', () => {
  it('reads threads safely from latest state_*.sqlite with dynamic schema tolerance and filters cli/archived', async () => {
    const root = await makeTempDir('codex-desktop-db-');

    // Non-existent db gracefully returns []
    expect(readCodexDesktopThreads(root)).toEqual([]);

    // Older state_3.sqlite should be superseded by state_5.sqlite
    const oldDb = new DatabaseSync(path.join(root, 'state_3.sqlite'));
    oldDb.exec('CREATE TABLE threads (id TEXT PRIMARY KEY); INSERT INTO threads VALUES (\'old-1\');');
    oldDb.close();

    const dbPath = path.join(root, 'state_5.sqlite');
    const db = new DatabaseSync(dbPath);
    db.exec(`
      CREATE TABLE threads (
        id TEXT PRIMARY KEY,
        title TEXT,
        cwd TEXT,
        rollout_path TEXT,
        updated_at INTEGER,
        created_at INTEGER,
        source TEXT,
        archived INTEGER,
        model TEXT
      );
    `);

    const nowSec = Math.floor(Date.now() / 1000);
    const insert = db.prepare(`
      INSERT INTO threads (id, title, cwd, rollout_path, updated_at, created_at, source, archived, model)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    insert.run(
      'desk-1',
      'Fix bridge',
      '/repo/a',
      '/tmp/rollout-desk-1.jsonl',
      nowSec - 10,
      nowSec - 100,
      'vscode',
      0,
      'gpt-5-codex',
    );
    insert.run(
      'desk-2',
      'Subagent thread',
      '/repo/b',
      '/tmp/rollout-desk-2.jsonl',
      nowSec - 5,
      nowSec - 50,
      '{"subagent":{"thread_spawn":{"parent_thread_id":"desk-1"}}}',
      0,
      null,
    );
    insert.run('desk-stale', 'Old thread', '/repo/old', '/tmp/old.jsonl', nowSec - 7200, nowSec - 8000, 'appServer', 0, null);
    insert.run('desk-archived', 'Archived', '/repo/c', '/tmp/arch.jsonl', nowSec - 1, nowSec - 10, 'vscode', 1, null);
    insert.run('cli-1', 'CLI thread', '/repo/cli', '/tmp/cli.jsonl', nowSec - 1, nowSec - 10, 'cli', 0, null);
    db.close();

    const recent = readCodexDesktopThreads(root, { activeWithinMs: 60_000, limit: 10 });
    expect(recent.map((r) => r.id)).toEqual(['desk-2', 'desk-1']);
    expect(recent[0]).toMatchObject({
      id: 'desk-2',
      sessionId: 'codexapp:desk-2',
      title: 'Subagent thread',
      cwd: '/repo/b',
      rolloutPath: '/tmp/rollout-desk-2.jsonl',
      archived: false,
    });
    expect(recent[1]).toMatchObject({
      id: 'desk-1',
      sessionId: 'codexapp:desk-1',
      title: 'Fix bridge',
      model: 'gpt-5-codex',
      updatedAt: (nowSec - 10) * 1000,
      createdAt: (nowSec - 100) * 1000,
    });

    const limited = readCodexDesktopThreads(root, { limit: 1 });
    expect(limited.map((r) => r.id)).toEqual(['desk-2']);
  });

  it('adapts to minimal/alternate columns (`name`, `path`) and degrades cleanly on missing table or corrupt db', async () => {
    const root = await makeTempDir('codex-desktop-schema-');
    const dbPath = path.join(root, 'state_5.sqlite');
    const db = new DatabaseSync(dbPath);
    db.exec(`
      CREATE TABLE threads (
        id TEXT PRIMARY KEY,
        name TEXT,
        cwd TEXT,
        path TEXT,
        updated_at_ms INTEGER
      );
    `);
    const nowMs = Date.now();
    db.prepare(
      'INSERT INTO threads (id, name, cwd, path, updated_at_ms) VALUES (?, ?, ?, ?, ?)',
    ).run('alt-1', 'Alt Title', '/repo/alt', '/tmp/alt.jsonl', nowMs);
    db.close();

    const rows = readCodexDesktopThreads(root);
    expect(rows).toEqual([
      {
        id: 'alt-1',
        sessionId: 'codexapp:alt-1',
        title: 'Alt Title',
        cwd: '/repo/alt',
        rolloutPath: '/tmp/alt.jsonl',
        archived: false,
        updatedAt: nowMs,
      },
    ]);

    // Missing `threads` table -> []
    const noTableRoot = await makeTempDir('codex-no-table-');
    const noTableDb = new DatabaseSync(path.join(noTableRoot, 'state_5.sqlite'));
    noTableDb.exec('CREATE TABLE other (x INTEGER);');
    noTableDb.close();
    expect(readCodexDesktopThreads(noTableRoot)).toEqual([]);

    // Corrupt sqlite file -> []
    const corruptRoot = await makeTempDir('codex-corrupt-');
    await mkdir(corruptRoot, { recursive: true });
    await writeFile(path.join(corruptRoot, 'state_5.sqlite'), 'not-a-sqlite-file', 'utf8');
    expect(readCodexDesktopThreads(corruptRoot)).toEqual([]);
  });
});
