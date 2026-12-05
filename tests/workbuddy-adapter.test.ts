import { appendFile, mkdir, mkdtemp, rm, truncate, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { afterEach, describe, expect, it } from 'vitest';

import {
  probeEntriesForCommand,
  type PsProcessEntry,
} from '../src/adapters/process-probe/index.js';
import {
  WORKBUDDY_AGENT_TYPE,
  WorkBuddyAdapter,
  WorkBuddyLiveTailer,
  defaultWorkBuddyProjectsDir,
  defaultWorkBuddyRoot,
  parseWorkBuddySessionJsonl,
  readWorkBuddySessions,
} from '../src/adapters/workbuddy/index.js';
import type {
  ActionFinishedFact,
  ActionStartedFact,
  AssistantNoteFact,
  CompactionFact,
  LifecycleFact,
  PlanUpdatedFact,
  SessionMetaFact,
  UserPromptFact,
} from '../src/domain/types.js';
import type { LiveFactsBatch } from '../src/ports/live.js';

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function toJsonl(rows: readonly Record<string, unknown>[]): string {
  return `${rows.map((r) => JSON.stringify(r)).join('\n')}\n`;
}

async function waitFor(
  predicate: () => boolean,
  timeoutMs = 3000,
  intervalMs = 25,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  throw new Error('Timed out waiting for condition');
}

function createWorkBuddyDb(
  rootDir: string,
  rows: readonly {
    id: string;
    cwd?: string | null;
    title?: string | null;
    custom_title?: string | null;
    status?: string | null;
    model?: string | null;
    deleted_at?: string | null;
    updated_at?: number;
  }[],
): void {
  const db = new DatabaseSync(path.join(rootDir, 'workbuddy.db'));
  db.exec(`
    CREATE TABLE sessions (
      id TEXT PRIMARY KEY,
      cwd TEXT,
      title TEXT,
      custom_title TEXT,
      status TEXT,
      model TEXT,
      deleted_at TEXT,
      updated_at INTEGER
    );
  `);
  const stmt = db.prepare(
    'INSERT INTO sessions (id, cwd, title, custom_title, status, model, deleted_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
  );
  for (const row of rows) {
    stmt.run(
      row.id,
      row.cwd ?? null,
      row.title ?? null,
      row.custom_title ?? null,
      row.status ?? null,
      row.model ?? null,
      row.deleted_at ?? null,
      row.updated_at ?? Date.now(),
    );
  }
  db.close();
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

describe('WorkBuddyAdapter & parseWorkBuddySessionJsonl', () => {
  it('resolves default root and projects dir honoring WORKBUDDY_HOME', () => {
    const prev = process.env['WORKBUDDY_HOME'];
    try {
      process.env['WORKBUDDY_HOME'] = '/tmp/custom-workbuddy-home';
      expect(defaultWorkBuddyRoot()).toBe('/tmp/custom-workbuddy-home');
      expect(defaultWorkBuddyProjectsDir()).toBe(path.join('/tmp/custom-workbuddy-home', 'projects'));
      expect(defaultWorkBuddyProjectsDir('/tmp/explicit-workbuddy')).toBe(
        path.join('/tmp/explicit-workbuddy', 'projects'),
      );
    } finally {
      if (prev === undefined) delete process.env['WORKBUDDY_HOME'];
      else process.env['WORKBUDDY_HOME'] = prev;
    }
  });

  it('parses session-meta, messages, reasoning, compaction, TodoWrite.newTodos, TaskCreate/TaskUpdate, Edit/Bash/Agent, and errors', () => {
    const sourcePath = '/tmp/.workbuddy/projects/-workspace-demo-app/wb-sess-1.jsonl';
    const content = toJsonl([
      {
        type: 'file-history-snapshot',
        timestamp: '2026-12-03T10:00:00.000Z',
        snapshot: {},
      },
      {
        type: 'ai-title',
        timestamp: '2026-12-03T10:00:00.050Z',
        title: 'Demo task',
      },
      {
        type: 'session-meta',
        id: 'wb-sess-1',
        cwd: '/workspace/demo-app',
        timestamp: '2026-12-03T10:00:00.100Z',
        meta: { 'codebuddy.ai/sessionTitle': 'Add calculator' },
      },
      // Meta/internal user message should be ignored
      {
        type: 'message',
        role: 'user',
        timestamp: '2026-12-03T10:00:00.200Z',
        providerData: { isMeta: true },
        content: [{ type: 'input_text', text: 'Internal context' }],
      },
      // Synthetic XML user message should be skipped
      {
        type: 'message',
        role: 'user',
        timestamp: '2026-12-03T10:00:00.300Z',
        content: [{ type: 'input_text', text: '<local-command-stdout>ok</local-command-stdout>' }],
      },
      // Genuine user message with system-reminder stripped
      {
        type: 'message',
        role: 'user',
        timestamp: '2026-12-03T10:00:01.000Z',
        content: [
          {
            type: 'input_text',
            text: '<system-reminder>Ignore this</system-reminder>\nImplement subtract and verify',
          },
        ],
      },
      {
        type: 'reasoning',
        timestamp: '2026-12-03T10:00:01.500Z',
        rawContent: 'Need to create checklist, edit calc.ts, and run tests.',
      },
      // TodoWrite with WorkBuddy `newTodos`
      {
        type: 'function_call',
        callId: 'wb_todo_1',
        name: 'TodoWrite',
        timestamp: '2026-12-03T10:00:02.000Z',
        arguments: JSON.stringify({
          newTodos: [
            { content: 'Edit calc.ts', status: 'completed', activeForm: 'Editing calc.ts' },
            { content: 'Run tests', status: 'in_progress', activeForm: 'Running tests' },
          ],
        }),
      },
      {
        type: 'function_call_result',
        callId: 'wb_todo_1',
        timestamp: '2026-12-03T10:00:02.100Z',
        output: 'Todos updated',
      },
      // TaskCreate + TaskUpdate
      {
        type: 'function_call',
        callId: 'wb_tc_1',
        name: 'TaskCreate',
        timestamp: '2026-12-03T10:00:02.200Z',
        arguments: JSON.stringify({ subject: 'Write unit test', description: 'Add calc test' }),
      },
      {
        type: 'function_call_result',
        callId: 'wb_tc_1',
        timestamp: '2026-12-03T10:00:02.250Z',
        output: 'Task #1 created',
      },
      {
        type: 'function_call',
        callId: 'wb_tc_2',
        name: 'TaskCreate',
        timestamp: '2026-12-03T10:00:02.300Z',
        arguments: JSON.stringify({ subject: 'Remove temporary task' }),
      },
      {
        type: 'function_call_result',
        callId: 'wb_tc_2',
        timestamp: '2026-12-03T10:00:02.350Z',
        output: 'Task #2 created',
      },
      {
        type: 'function_call',
        callId: 'wb_tu_1',
        name: 'TaskUpdate',
        timestamp: '2026-12-03T10:00:02.400Z',
        arguments: JSON.stringify({ taskId: '1', status: 'completed' }),
      },
      {
        type: 'function_call_result',
        callId: 'wb_tu_1',
        timestamp: '2026-12-03T10:00:02.450Z',
        output: 'Updated task 1',
      },
      {
        type: 'function_call',
        callId: 'wb_tu_2',
        name: 'TaskUpdate',
        timestamp: '2026-12-03T10:00:02.500Z',
        arguments: JSON.stringify({ taskId: '2', status: 'deleted' }),
      },
      {
        type: 'function_call_result',
        callId: 'wb_tu_2',
        timestamp: '2026-12-03T10:00:02.550Z',
        output: 'Deleted task 2',
      },
      // Edit + Bash + Agent
      {
        type: 'function_call',
        callId: 'wb_edit_1',
        name: 'Edit',
        timestamp: '2026-12-03T10:00:03.000Z',
        arguments: JSON.stringify({
          file_path: '/workspace/demo-app/src/calc.ts',
          old_string: 'export const v = 1;',
          new_string: 'export function subtract(a: number, b: number) {\n  return a - b;\n}',
        }),
      },
      {
        type: 'function_call_result',
        callId: 'wb_edit_1',
        timestamp: '2026-12-03T10:00:03.200Z',
        output: 'Edited ok',
      },
      {
        type: 'function_call',
        callId: 'wb_bash_1',
        name: 'Bash',
        timestamp: '2026-12-03T10:00:04.000Z',
        arguments: JSON.stringify({
          command: 'npx vitest run',
          description: 'Run calc tests',
        }),
      },
      {
        type: 'function_call_result',
        callId: 'wb_bash_1',
        timestamp: '2026-12-03T10:00:05.500Z',
        status: 'failed',
        providerData: {
          error: 'Command exited with code 1',
          exitCode: 1,
          toolResult: 'FAIL src/calc.test.ts\nAssertionError: expected 2 to be 3',
        },
      },
      {
        type: 'function_call',
        callId: 'wb_agent_1',
        name: 'Agent',
        timestamp: '2026-12-03T10:00:06.000Z',
        arguments: JSON.stringify({
          subagent_type: 'reviewer',
          description: 'Review calc.ts changes',
        }),
      },
      {
        type: 'function_call_result',
        callId: 'wb_agent_1',
        timestamp: '2026-12-03T10:00:07.000Z',
        output: 'Review complete',
      },
      // Compaction message
      {
        type: 'message',
        role: 'assistant',
        timestamp: '2026-12-03T10:00:08.000Z',
        providerData: { isCompacted: true, tokensBefore: 64000 },
        content: [{ type: 'output_text', text: 'Compacted earlier conversation' }],
      },
      // Completed assistant message
      {
        type: 'message',
        role: 'assistant',
        status: 'completed',
        timestamp: '2026-12-03T10:00:09.000Z',
        providerData: {
          requestModelName: 'claude-sonnet-4-5',
          usage: { input_tokens: 400, output_tokens: 90, total_tokens: 490 },
        },
        content: [{ type: 'output_text', text: 'Implemented subtract and checked test failures.' }],
      },
      // Aborted assistant message
      {
        type: 'message',
        role: 'assistant',
        timestamp: '2026-12-03T10:00:10.000Z',
        providerData: {
          isPartialAborted: true,
          model: 'claude-sonnet-4-5',
        },
        content: [{ type: 'output_text', text: 'Partial output' }],
      },
    ]);

    const result = parseWorkBuddySessionJsonl(content, sourcePath);
    expect(result.agentType).toBe(WORKBUDDY_AGENT_TYPE);
    expect(result.sessionId).toBe('wb-sess-1');
    expect(result.cwd).toBe('/workspace/demo-app');
    expect(result.warnings).toEqual([]);

    const meta = result.events[0] as SessionMetaFact;
    expect(meta.kind).toBe('session_meta');
    expect(meta.agentType).toBe('workbuddy');

    const prompts = result.events.filter((e): e is UserPromptFact => e.kind === 'user_prompt');
    expect(prompts).toHaveLength(1);
    expect(prompts[0]?.text).toBe('Implement subtract and verify');

    const plans = result.events.filter((e): e is PlanUpdatedFact => e.kind === 'plan_updated');
    expect(plans).toHaveLength(5);
    expect(plans[0]?.steps).toEqual([
      { title: 'Edit calc.ts', status: 'done' },
      { title: 'Run tests', status: 'in_progress' },
    ]);
    expect(plans[2]?.steps).toEqual([
      { title: 'Write unit test', status: 'pending' },
      { title: 'Remove temporary task', status: 'pending' },
    ]);
    expect(plans[3]?.steps).toEqual([
      { title: 'Write unit test', status: 'done' },
      { title: 'Remove temporary task', status: 'pending' },
    ]);
    expect(plans[4]?.steps).toEqual([{ title: 'Write unit test', status: 'done' }]);

    const started = result.events.filter(
      (e): e is ActionStartedFact => e.kind === 'action_started',
    );
    expect(started).toHaveLength(3);
    expect(started[0]).toMatchObject({
      callId: 'wb_edit_1',
      tool: 'Edit',
      category: 'mutate',
      targetPath: '/workspace/demo-app/src/calc.ts',
      addedLines: 3,
      removedLines: 1,
      changedSymbols: ['subtract'],
    });
    expect(started[1]).toMatchObject({
      callId: 'wb_bash_1',
      tool: 'Bash',
      category: 'verify',
      command: 'npx vitest run',
      toolSummary: 'Run calc tests',
    });
    expect(started[2]).toMatchObject({
      callId: 'wb_agent_1',
      tool: 'Agent',
      subagentName: 'reviewer',
      subagentTask: 'Review calc.ts changes',
    });

    const finished = result.events.filter(
      (e): e is ActionFinishedFact => e.kind === 'action_finished',
    );
    expect(finished).toHaveLength(3);
    expect(finished[0]).toMatchObject({
      callId: 'wb_edit_1',
      isError: false,
      durationMs: 200,
    });
    expect(finished[1]).toMatchObject({
      callId: 'wb_bash_1',
      isError: true,
      durationMs: 1500,
    });
    expect(finished[1]?.errorFingerprint).toBeTruthy();
    expect(finished[1]?.outputSummary).toContain('AssertionError');

    const compactions = result.events.filter(
      (e): e is CompactionFact => e.kind === 'compaction',
    );
    expect(compactions).toHaveLength(1);
    expect(compactions[0]).toMatchObject({
      tokensBefore: 64000,
      summarySnippet: 'Compacted earlier conversation',
    });

    const notes = result.events.filter(
      (e): e is AssistantNoteFact => e.kind === 'assistant_note',
    );
    expect(notes).toHaveLength(2);
    expect(notes[0]).toMatchObject({
      provider: 'workbuddy',
      model: 'claude-sonnet-4-5',
      hasThinking: true,
      stopReason: 'stop',
      toolCallCount: 3,
      outputTokens: 90,
      totalTokens: 490,
    });
    expect(notes[1]).toMatchObject({
      provider: 'workbuddy',
      stopReason: 'aborted',
    });

    const lifecycles = result.events.filter((e): e is LifecycleFact => e.kind === 'lifecycle');
    expect(lifecycles.map((l) => l.state)).toEqual(['thinking']);
  });

  it('parses subagent transcripts with parentSession linkage', () => {
    const subPath =
      '/tmp/.workbuddy/projects/-workspace-demo-app/wb-parent-1/subagents/agent-worker9.jsonl';
    const content = toJsonl([
      {
        type: 'session-meta',
        id: 'wb-parent-1',
        cwd: '/workspace/demo-app',
        timestamp: '2026-12-03T10:00:00Z',
      },
      {
        type: 'message',
        role: 'user',
        timestamp: '2026-12-03T10:00:01Z',
        content: [{ type: 'input_text', text: 'Inspect package.json' }],
      },
    ]);

    const result = parseWorkBuddySessionJsonl(content, subPath);
    expect(result.sessionId).toBe('wb-parent-1:agent-worker9');
    const meta = result.events[0] as SessionMetaFact;
    expect(meta.sessionId).toBe('wb-parent-1:agent-worker9');
    expect(meta.parentSession).toBe('wb-parent-1');
  });
});

describe('readWorkBuddySessions, WorkBuddyAdapter.discoverSessions & WorkBuddyLiveTailer', () => {
  it('reads workbuddy.db metadata, skips deleted rows, and degrades gracefully when missing', async () => {
    const root = await makeTempDir('wb-db-');
    expect(readWorkBuddySessions(root).size).toBe(0);

    createWorkBuddyDb(root, [
      {
        id: 'wb-1',
        cwd: '/workspace/app-one',
        title: 'First session',
        status: 'running',
        model: 'claude-sonnet-4-5',
      },
      {
        id: 'wb-deleted',
        cwd: '/workspace/deleted',
        deleted_at: '2026-12-03T09:00:00Z',
      },
    ]);

    const map = readWorkBuddySessions({ workBuddyRoot: root });
    expect(map.size).toBe(1);
    expect(map.get('wb-1')).toMatchObject({
      id: 'wb-1',
      cwd: '/workspace/app-one',
      model: 'claude-sonnet-4-5',
    });
    expect(map.has('wb-deleted')).toBe(false);
  });

  it('discovers top-level sessions while skipping subagents, tool-results, and *.file-rollback.ndjson', async () => {
    const root = await makeTempDir('wb-discover-');
    const projDir = path.join(root, 'projects', '-workspace-app-one');
    const subDir = path.join(projDir, 'wb-main-1', 'subagents');
    const toolResDir = path.join(projDir, 'tool-results');
    await mkdir(subDir, { recursive: true });
    await mkdir(toolResDir, { recursive: true });

    createWorkBuddyDb(root, [
      { id: 'wb-main-1', cwd: '/workspace/app-one', model: 'claude-sonnet-4-5' },
    ]);

    const mainFile = path.join(projDir, 'wb-main-1.jsonl');
    await writeFile(
      mainFile,
      toJsonl([
        {
          type: 'message',
          role: 'user',
          timestamp: '2026-12-03T10:00:00Z',
          content: [{ type: 'input_text', text: 'Check build' }],
        },
        {
          type: 'function_call',
          callId: 'c1',
          name: 'Bash',
          timestamp: '2026-12-03T10:00:01Z',
          arguments: '{"command":"npm test"}',
        },
        {
          type: 'function_call_result',
          callId: 'c1',
          timestamp: '2026-12-03T10:00:02Z',
          status: 'failed',
          output: 'Exit code: 1',
        },
      ]),
      'utf8',
    );

    await writeFile(path.join(projDir, 'wb-main-1.file-rollback.ndjson'), '{"a":1}\n', 'utf8');
    await writeFile(path.join(toolResDir, 'res-1.jsonl'), '{"type":"message"}\n', 'utf8');
    await writeFile(
      path.join(subDir, 'agent-sub1.jsonl'),
      toJsonl([
        {
          type: 'message',
          role: 'user',
          timestamp: '2026-12-03T10:00:01Z',
          content: [{ type: 'input_text', text: 'Subagent task' }],
        },
      ]),
      'utf8',
    );

    const adapter = new WorkBuddyAdapter({ workBuddyRoot: root });
    const discovered = await adapter.discoverSessions();
    expect(discovered).toHaveLength(1);
    expect(discovered[0]).toMatchObject({
      sessionId: 'wb-main-1',
      agentType: 'workbuddy',
      sourcePath: mainFile,
      cwd: '/workspace/app-one',
      estimatedTools: 1,
      estimatedErrors: 1,
    });

    const ingested = await adapter.ingestFromSource(mainFile);
    expect(ingested.cwd).toBe('/workspace/app-one');
  });

  it('tails main and subagent JSONL files incrementally, enriches cwd/model from SQLite, and handles UTF-8 & truncation', async () => {
    const root = await makeTempDir('wb-tail-');
    const projDir = path.join(root, 'projects', '-workspace-app-live');
    const subDir = path.join(projDir, 'wb-live-1', 'subagents');
    await mkdir(subDir, { recursive: true });

    createWorkBuddyDb(root, [
      { id: 'wb-live-1', cwd: '/workspace/app-live', model: 'glm-5' },
    ]);

    const mainFile = path.join(projDir, 'wb-live-1.jsonl');
    const subFile = path.join(subDir, 'agent-s1.jsonl');

    // Note: JSONL intentionally omits cwd & model so tailer must enrich from workbuddy.db
    await writeFile(
      mainFile,
      toJsonl([
        {
          type: 'message',
          role: 'user',
          timestamp: '2026-12-03T10:00:00Z',
          content: [{ type: 'input_text', text: 'Start live task' }],
        },
      ]),
      'utf8',
    );
    await writeFile(
      subFile,
      toJsonl([
        {
          type: 'message',
          role: 'user',
          timestamp: '2026-12-03T10:00:00.500Z',
          content: [{ type: 'input_text', text: 'Run helper check' }],
        },
      ]),
      'utf8',
    );

    const batches: LiveFactsBatch[] = [];
    const tailer = new WorkBuddyLiveTailer({
      workBuddyRoot: root,
      pollIntervalMs: 30,
    });

    await tailer.start((batch) => batches.push(batch));
    try {
      await waitFor(
        () =>
          batches.some((b) => b.sessionId === 'wb-live-1') &&
          batches.some((b) => b.sessionId === 'wb-live-1:agent-s1'),
      );

      const mainInit = batches.find((b) => b.sessionId === 'wb-live-1');
      expect(mainInit?.cwd).toBe('/workspace/app-live');
      expect(mainInit?.reset).toBe(true);

      const subInit = batches.find((b) => b.sessionId === 'wb-live-1:agent-s1');
      expect(subInit?.cwd).toBe('/workspace/app-live');
      const subMeta = subInit?.events[0] as SessionMetaFact;
      expect(subMeta.parentSession).toBe('wb-live-1');

      // Split UTF-8 incremental append
      const nextLine = `${JSON.stringify({
        type: 'message',
        role: 'assistant',
        status: 'completed',
        timestamp: '2026-12-03T10:00:02Z',
        content: [{ type: 'output_text', text: '全部测试通过：无异常' }],
      })}\n`;
      const buf = Buffer.from(nextLine, 'utf8');
      const mid = Math.floor(buf.length / 2);
      const countBefore = batches.length;

      await appendFile(mainFile, buf.subarray(0, mid));
      await new Promise((r) => setTimeout(r, 70));
      expect(batches.length).toBe(countBefore);

      await appendFile(mainFile, buf.subarray(mid));
      await waitFor(() =>
        batches.some(
          (b) =>
            b.sessionId === 'wb-live-1' &&
            b.reset === false &&
            b.events.some(
              (e) =>
                e.kind === 'assistant_note' &&
                e.text === '全部测试通过：无异常' &&
                e.model === 'glm-5',
            ),
        ),
      );

      // Truncate & rewrite -> reset: true
      await truncate(mainFile, 0);
      await writeFile(
        mainFile,
        toJsonl([
          {
            type: 'message',
            role: 'user',
            timestamp: '2026-12-03T10:01:00Z',
            content: [{ type: 'input_text', text: 'Fresh prompt after reset' }],
          },
        ]),
        'utf8',
      );
      await waitFor(() =>
        batches.some(
          (b) =>
            b.sessionId === 'wb-live-1' &&
            b.reset === true &&
            b.events.some(
              (e) => e.kind === 'user_prompt' && e.text === 'Fresh prompt after reset',
            ),
        ),
      );
    } finally {
      await tailer.stop();
    }
  });
});

describe('probeEntriesForCommand · multi-line shell script splitting', () => {
  it('extracts bins and tokens across LF and CRLF newlines even when line 1 is echo', () => {
    const entries: PsProcessEntry[] = [
      {
        pid: 3001,
        ppid: 1,
        cpuPercent: 0.4,
        state: 'S',
        command: 'find /tmp -name foo',
      },
    ];

    const lfResult = probeEntriesForCommand(entries, {
      command: 'echo "=== 1 ==="\nfind /tmp -name foo',
      commandKey: 'echo',
      cwd: '/workspace/demo',
    });
    expect(lfResult.verdict).toBe('waiting_io_or_input');
    expect(lfResult.pid).toBe(3001);

    const crlfResult = probeEntriesForCommand(entries, {
      command: '# search step\r\necho "=== 1 ==="\r\nmdfind -name bar\r\nfind /tmp -name foo',
      commandKey: 'echo',
      cwd: '/workspace/demo',
    });
    expect(crlfResult.verdict).toBe('waiting_io_or_input');
    expect(crlfResult.pid).toBe(3001);
  });
});
