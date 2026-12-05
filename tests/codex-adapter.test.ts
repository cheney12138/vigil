import { mkdir, mkdtemp, rm, truncate, writeFile, appendFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { afterEach, describe, expect, it } from 'vitest';

import {
  CODEX_AGENT_TYPE,
  CodexAdapter,
  CodexLiveTailer,
  defaultCodexRoot,
  defaultCodexSessionsDir,
  parseCodexRolloutJsonl,
  readCodexParentEdges,
} from '../src/adapters/codex/index.js';
import type {
  ActionFinishedFact,
  ActionStartedFact,
  AssistantNoteFact,
  CompactionFact,
  FactEvent,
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

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

describe('CodexAdapter & parseCodexRolloutJsonl', () => {
  it('resolves default root and sessions dir honoring CODEX_HOME', () => {
    const prev = process.env['CODEX_HOME'];
    try {
      process.env['CODEX_HOME'] = '/tmp/custom-codex-home';
      expect(defaultCodexRoot()).toBe('/tmp/custom-codex-home');
      expect(defaultCodexSessionsDir()).toBe(path.join('/tmp/custom-codex-home', 'sessions'));
      expect(defaultCodexSessionsDir('/tmp/explicit-codex')).toBe(
        path.join('/tmp/explicit-codex', 'sessions'),
      );
    } finally {
      if (prev === undefined) delete process.env['CODEX_HOME'];
      else process.env['CODEX_HOME'] = prev;
    }
  });

  it('parses full rollout including shell unwrapping, apply_patch stats, update_plan, spawn_agent, tokens, errors and compaction', () => {
    const sourcePath = '/tmp/codex/sessions/2026/12/03/rollout-2026-12-03T10-00-00-sid-1.jsonl';
    const content = toJsonl([
      {
        timestamp: '2026-12-03T10:00:00.000Z',
        type: 'session_meta',
        payload: {
          id: 'codex-session-1',
          cwd: '/workspace/demo-app',
          parent_thread_id: 'parent-thread-0',
        },
      },
      {
        timestamp: '2026-12-03T10:00:01.000Z',
        type: 'turn_context',
        payload: {
          model: 'gpt-5-codex',
          cwd: '/workspace/demo-app',
        },
      },
      {
        timestamp: '2026-12-03T10:00:02.000Z',
        type: 'event_msg',
        payload: {
          type: 'task_started',
        },
      },
      {
        timestamp: '2026-12-03T10:00:02.100Z',
        type: 'event_msg',
        payload: {
          type: 'user_message',
          message: '<environment_context><cwd>/workspace/demo-app</cwd></environment_context>',
        },
      },
      {
        timestamp: '2026-12-03T10:00:02.200Z',
        type: 'event_msg',
        payload: {
          type: 'user_message',
          message: 'Implement addNumbers and run tests',
        },
      },
      // Duplicate user message from response_item should be deduplicated
      {
        timestamp: '2026-12-03T10:00:02.250Z',
        type: 'response_item',
        payload: {
          type: 'message',
          role: 'user',
          content: [{ type: 'input_text', text: 'Implement addNumbers and run tests' }],
        },
      },
      {
        timestamp: '2026-12-03T10:00:03.000Z',
        type: 'response_item',
        payload: {
          type: 'reasoning',
          summary: [{ type: 'summary_text', text: 'Plan the edit and tests.' }],
        },
      },
      {
        timestamp: '2026-12-03T10:00:03.500Z',
        type: 'response_item',
        payload: {
          type: 'function_call',
          call_id: 'call_plan_1',
          name: 'update_plan',
          arguments: JSON.stringify({
            plan: [
              { step: 'Edit math.ts', status: 'completed' },
              { step: 'Run vitest', status: 'in_progress' },
              { title: 'Report results', status: 'pending' },
            ],
          }),
        },
      },
      {
        timestamp: '2026-12-03T10:00:03.600Z',
        type: 'response_item',
        payload: {
          type: 'function_call_output',
          call_id: 'call_plan_1',
          output: 'Plan updated',
        },
      },
      {
        timestamp: '2026-12-03T10:00:04.000Z',
        type: 'response_item',
        payload: {
          type: 'custom_tool_call',
          call_id: 'call_patch_1',
          name: 'apply_patch',
          input: [
            '*** Begin Patch',
            '*** Update File: src/math.ts',
            '@@ -1,3 +1,5 @@',
            '-export function oldSum() { return 0; }',
            '+export function addNumbers(a: number, b: number) {',
            '+  return a + b;',
            '+}',
            '*** End Patch',
          ].join('\n'),
        },
      },
      {
        timestamp: '2026-12-03T10:00:04.200Z',
        type: 'response_item',
        payload: {
          type: 'custom_tool_call_output',
          call_id: 'call_patch_1',
          output: JSON.stringify({ output: 'Success. Updated src/math.ts', metadata: { exit_code: 0 } }),
        },
      },
      {
        timestamp: '2026-12-03T10:00:05.000Z',
        type: 'response_item',
        payload: {
          type: 'function_call',
          call_id: 'call_shell_1',
          name: 'exec_command',
          arguments: JSON.stringify({
            cmd: ['/bin/zsh', '-lc', 'npm run test'],
            workdir: '/workspace/demo-app',
          }),
        },
      },
      {
        timestamp: '2026-12-03T10:00:06.500Z',
        type: 'response_item',
        payload: {
          type: 'function_call_output',
          call_id: 'call_shell_1',
          output: JSON.stringify({
            output: 'FAIL tests/math.test.ts\nAssertionError: expected 3 to be 4 at /tmp/run-123/math.test.ts:12:5',
            metadata: { exit_code: 1, duration_seconds: 1.5 },
          }),
        },
      },
      {
        timestamp: '2026-12-03T10:00:07.000Z',
        type: 'response_item',
        payload: {
          type: 'function_call',
          call_id: 'call_spawn_1',
          name: 'spawn_agent',
          arguments: JSON.stringify({
            role: 'Test Fixer',
            prompt: 'Fix the failing assertion in math.test.ts\nSecond line ignored',
          }),
        },
      },
      {
        timestamp: '2026-12-03T10:00:08.000Z',
        type: 'response_item',
        payload: {
          type: 'function_call_output',
          call_id: 'call_spawn_1',
          output: 'Subagent finished',
        },
      },
      {
        timestamp: '2026-12-03T10:00:09.000Z',
        type: 'event_msg',
        payload: {
          type: 'agent_message',
          message: 'Updated math.ts and checked test results.',
        },
      },
      {
        timestamp: '2026-12-03T10:00:09.100Z',
        type: 'event_msg',
        payload: {
          type: 'token_count',
          info: {
            last_token_usage: {
              input_tokens: 1000,
              output_tokens: 240,
              reasoning_output_tokens: 80,
              total_tokens: 1320,
            },
          },
        },
      },
      // Duplicate assistant response_item should be ignored since agent_message already ran
      {
        timestamp: '2026-12-03T10:00:09.200Z',
        type: 'response_item',
        payload: {
          type: 'message',
          role: 'assistant',
          content: [{ type: 'output_text', text: 'Updated math.ts and checked test results.' }],
        },
      },
      {
        timestamp: '2026-12-03T10:00:09.300Z',
        type: 'event_msg',
        payload: {
          type: 'task_complete',
          last_agent_message: 'Updated math.ts and checked test results.',
        },
      },
      {
        timestamp: '2026-12-03T10:00:10.000Z',
        type: 'compacted',
        payload: {
          message: 'Compacted earlier history',
          tokens_before: 42000,
        },
      },
    ]);

    const result = parseCodexRolloutJsonl(content, sourcePath);
    expect(result.agentType).toBe(CODEX_AGENT_TYPE);
    expect(result.sessionId).toBe('codex-session-1');
    expect(result.cwd).toBe('/workspace/demo-app');
    expect(result.warnings).toEqual([]);

    const meta = result.events[0] as SessionMetaFact;
    expect(meta.kind).toBe('session_meta');
    expect(meta.parentSession).toBe('parent-thread-0');
    expect(meta.parentId).toBeNull();

    const prompts = result.events.filter((e): e is UserPromptFact => e.kind === 'user_prompt');
    expect(prompts).toHaveLength(1);
    expect(prompts[0]?.text).toBe('Implement addNumbers and run tests');

    const plans = result.events.filter((e): e is PlanUpdatedFact => e.kind === 'plan_updated');
    expect(plans).toHaveLength(1);
    expect(plans[0]?.steps).toEqual([
      { title: 'Edit math.ts', status: 'done' },
      { title: 'Run vitest', status: 'in_progress' },
      { title: 'Report results', status: 'pending' },
    ]);

    const started = result.events.filter(
      (e): e is ActionStartedFact => e.kind === 'action_started',
    );
    expect(started).toHaveLength(3);
    expect(started[0]).toMatchObject({
      tool: 'apply_patch',
      category: 'mutate',
      targetPath: 'src/math.ts',
      addedLines: 3,
      removedLines: 1,
      changedSymbols: ['addNumbers'],
    });
    expect(started[1]).toMatchObject({
      tool: 'exec_command',
      category: 'verify',
      command: 'npm run test',
    });
    expect(started[2]).toMatchObject({
      tool: 'spawn_agent',
      category: 'other',
      subagentName: 'Test Fixer',
      subagentTask: 'Fix the failing assertion in math.test.ts',
    });

    const finished = result.events.filter(
      (e): e is ActionFinishedFact => e.kind === 'action_finished',
    );
    expect(finished).toHaveLength(3);
    expect(finished[0]?.isError).toBe(false);
    expect(finished[1]).toMatchObject({
      callId: 'call_shell_1',
      tool: 'exec_command',
      isError: true,
      durationMs: 1500,
    });
    expect(finished[1]?.errorFingerprint).toBeTruthy();
    expect(finished[1]?.outputSummary).toContain('AssertionError: expected 3 to be 4');

    const notes = result.events.filter(
      (e): e is AssistantNoteFact => e.kind === 'assistant_note',
    );
    expect(notes).toHaveLength(1);
    expect(notes[0]).toMatchObject({
      provider: 'openai',
      model: 'gpt-5-codex',
      hasThinking: true,
      outputTokens: 240,
      totalTokens: 1320,
      toolCallCount: 3,
    });

    const lifecycles = result.events.filter(
      (e): e is LifecycleFact => e.kind === 'lifecycle',
    );
    expect(lifecycles.map((l) => l.state)).toEqual(['thinking', 'idle']);

    const compactions = result.events.filter(
      (e): e is CompactionFact => e.kind === 'compaction',
    );
    expect(compactions).toHaveLength(1);
    expect(compactions[0]).toMatchObject({
      tokensBefore: 42000,
      summarySnippet: 'Compacted earlier history',
    });

    // Verify contiguous parentId chain
    for (let i = 1; i < result.events.length; i += 1) {
      expect(result.events[i]?.parentId).toBe(result.events[i - 1]?.id);
    }
  });

  it('falls back to response_item messages and task_complete.last_agent_message when event_msg messages are absent', () => {
    const content = toJsonl([
      {
        timestamp: '2026-12-03T10:00:00Z',
        type: 'session_meta',
        payload: { id: 'legacy-codex-1', cwd: '/workspace/demo-app' },
      },
      {
        timestamp: '2026-12-03T10:00:01Z',
        type: 'response_item',
        payload: {
          type: 'message',
          role: 'developer',
          content: [{ type: 'input_text', text: 'System instructions' }],
        },
      },
      {
        timestamp: '2026-12-03T10:00:02Z',
        type: 'response_item',
        payload: {
          type: 'message',
          role: 'user',
          content: [{ type: 'input_text', text: 'Check build status' }],
        },
      },
      {
        timestamp: '2026-12-03T10:00:03Z',
        type: 'event_msg',
        payload: {
          type: 'task_complete',
          last_agent_message: 'Build passed cleanly.',
        },
      },
      {
        timestamp: '2026-12-03T10:00:04Z',
        type: 'event_msg',
        payload: {
          type: 'turn_aborted',
          reason: 'Interrupted by user',
        },
      },
    ]);

    const result = parseCodexRolloutJsonl(content, '/tmp/rollout-legacy.jsonl');
    const prompts = result.events.filter((e): e is UserPromptFact => e.kind === 'user_prompt');
    expect(prompts).toHaveLength(1);
    expect(prompts[0]?.text).toBe('Check build status');

    const notes = result.events.filter(
      (e): e is AssistantNoteFact => e.kind === 'assistant_note',
    );
    expect(notes).toHaveLength(2);
    expect(notes[0]?.stopReason).toBe('stop');
    expect(notes[0]?.text).toBe('Build passed cleanly.');
    expect(notes[1]?.stopReason).toBe('aborted');
    expect(notes[1]?.errorMessage).toBe('Interrupted by user');

    const lifecycles = result.events.filter((e): e is LifecycleFact => e.kind === 'lifecycle');
    expect(lifecycles.map((l) => l.state)).toEqual(['idle', 'aborted']);
  });
});

describe('readCodexParentEdges & CodexAdapter.discoverSessions', () => {
  it('reads thread_spawn_edges from state_5.sqlite and degrades gracefully when missing', async () => {
    const root = await makeTempDir('codex-db-');
    expect(readCodexParentEdges(root).size).toBe(0);

    const dbPath = path.join(root, 'state_5.sqlite');
    const db = new DatabaseSync(dbPath);
    db.exec(
      'CREATE TABLE thread_spawn_edges (child_thread_id TEXT PRIMARY KEY, parent_thread_id TEXT NOT NULL);',
    );
    db.prepare(
      'INSERT INTO thread_spawn_edges (child_thread_id, parent_thread_id) VALUES (?, ?)',
    ).run('child-1', 'parent-1');
    db.close();

    const edges = readCodexParentEdges({ codexRoot: root });
    expect(edges.get('child-1')).toBe('parent-1');
  });

  it('discovers rollout sessions under YYYY/MM/DD directories', async () => {
    const root = await makeTempDir('codex-discover-');
    const dayDir = path.join(root, 'sessions', '2026', '12', '03');
    await mkdir(dayDir, { recursive: true });

    const f1 = path.join(dayDir, 'rollout-2026-12-03T10-00-00-s1.jsonl');
    await writeFile(
      f1,
      toJsonl([
        {
          timestamp: '2026-12-03T10:00:00Z',
          type: 'session_meta',
          payload: { id: 's1', cwd: '/workspace/demo-app' },
        },
        {
          timestamp: '2026-12-03T10:00:01Z',
          type: 'response_item',
          payload: { type: 'function_call', call_id: 'c1', name: 'exec_command', arguments: '{}' },
        },
        {
          timestamp: '2026-12-03T10:00:02Z',
          type: 'response_item',
          payload: {
            type: 'function_call_output',
            call_id: 'c1',
            output: JSON.stringify({ output: 'err', metadata: { exit_code: 1 } }),
          },
        },
      ]),
      'utf8',
    );

    const adapter = new CodexAdapter({ codexRoot: root });
    const discovered = await adapter.discoverSessions();
    expect(discovered).toHaveLength(1);
    expect(discovered[0]).toMatchObject({
      sessionId: 's1',
      agentType: 'codex',
      sourcePath: f1,
      cwd: '/workspace/demo-app',
      estimatedTools: 1,
      estimatedErrors: 1,
    });

    const ingested = await adapter.ingestFromSource(f1);
    expect(ingested.sessionId).toBe('s1');
  });
});

describe('CodexLiveTailer', () => {
  it('tails incremental appends (including split UTF-8), links parent edges from SQLite, and resets on truncation', async () => {
    const root = await makeTempDir('codex-tail-');
    const dayDir = path.join(root, 'sessions', '2026', '12', '03');
    await mkdir(dayDir, { recursive: true });

    const db = new DatabaseSync(path.join(root, 'state_5.sqlite'));
    db.exec(
      'CREATE TABLE thread_spawn_edges (child_thread_id TEXT PRIMARY KEY, parent_thread_id TEXT NOT NULL);',
    );
    db.prepare(
      'INSERT INTO thread_spawn_edges (child_thread_id, parent_thread_id) VALUES (?, ?)',
    ).run('child-live-1', 'parent-live-0');
    db.close();

    const filePath = path.join(dayDir, 'rollout-2026-12-03T10-00-00-child-live-1.jsonl');
    await writeFile(
      filePath,
      toJsonl([
        {
          timestamp: '2026-12-03T10:00:00Z',
          type: 'session_meta',
          payload: { id: 'child-live-1', cwd: '/workspace/demo-app' },
        },
      ]),
      'utf8',
    );

    const batches: LiveFactsBatch[] = [];
    const tailer = new CodexLiveTailer({
      codexRoot: root,
      pollIntervalMs: 30,
    });

    await tailer.start((batch) => batches.push(batch));
    try {
      await waitFor(() => batches.length >= 1);
      expect(batches[0]?.reset).toBe(true);
      expect(batches[0]?.sessionId).toBe('child-live-1');
      const meta = batches[0]?.events[0] as SessionMetaFact;
      expect(meta.parentSession).toBe('parent-live-0');

      // Append a split UTF-8 line in two halves across poll cycles
      const fullLine = `${JSON.stringify({
        timestamp: '2026-12-03T10:00:02Z',
        type: 'event_msg',
        payload: { type: 'user_message', message: '修复中文编码问题' },
      })}\n`;
      const buf = Buffer.from(fullLine, 'utf8');
      const mid = Math.floor(buf.length / 2);
      await appendFile(filePath, buf.subarray(0, mid));
      await new Promise((r) => setTimeout(r, 70));
      expect(batches).toHaveLength(1);

      await appendFile(filePath, buf.subarray(mid));
      await waitFor(() => batches.length >= 2);
      expect(batches[1]?.reset).toBe(false);
      expect(batches[1]?.events.some((e) => e.kind === 'user_prompt' && e.text === '修复中文编码问题')).toBe(
        true,
      );

      // Truncate and rewrite -> reset: true
      await truncate(filePath, 0);
      await writeFile(
        filePath,
        toJsonl([
          {
            timestamp: '2026-12-03T10:01:00Z',
            type: 'session_meta',
            payload: { id: 'child-live-1', cwd: '/workspace/demo-app' },
          },
          {
            timestamp: '2026-12-03T10:01:01Z',
            type: 'event_msg',
            payload: { type: 'user_message', message: 'Reset line' },
          },
        ]),
        'utf8',
      );
      await waitFor(() => batches.some((b, idx) => idx >= 2 && b.reset === true));
      const resetBatch = batches.slice(2).find((b) => b.reset === true);
      expect(resetBatch?.events.some((e: FactEvent) => e.kind === 'user_prompt' && e.text === 'Reset line')).toBe(
        true,
      );
    } finally {
      await tailer.stop();
    }
  });

  it('supports watchFile, local_shell_call/web_search_call, and custom classifyAction with unwrapped shell command', async () => {
    const root = await makeTempDir('codex-watch-');
    const customFile = path.join(root, 'custom-rollout.jsonl');
    await writeFile(
      customFile,
      toJsonl([
        {
          timestamp: '2026-12-03T10:00:00Z',
          type: 'session_meta',
          payload: {
            id: 'watch-1',
            cwd: '/workspace/demo-app',
            source: { subagent: { thread_spawn: { parent_thread_id: 'root-thread-1' } } },
          },
        },
        {
          timestamp: '2026-12-03T10:00:01Z',
          type: 'response_item',
          payload: {
            type: 'local_shell_call',
            call_id: 'ls_1',
            action: { type: 'exec', command: ['bash', '-c', 'cargo test'] },
          },
        },
        {
          timestamp: '2026-12-03T10:00:02Z',
          type: 'response_item',
          payload: {
            type: 'web_search_call',
            call_id: 'ws_1',
            action: { type: 'search', query: 'vitest docs' },
          },
        },
      ]),
      'utf8',
    );

    const seenClassifyCommands: Array<unknown> = [];
    const batches: LiveFactsBatch[] = [];
    const tailer = new CodexLiveTailer({
      codexRoot: root,
      pollIntervalMs: 50,
      classifyAction: (tool, args) => {
        if (tool === 'local_shell') seenClassifyCommands.push(args?.['command']);
        return tool === 'local_shell' ? 'verify' : 'other';
      },
    });

    await tailer.watchFile(customFile);
    await tailer.start((batch) => batches.push(batch));
    try {
      await waitFor(() => batches.length >= 1);
      expect(seenClassifyCommands).toEqual(['cargo test']);
      const meta = batches[0]?.events[0] as SessionMetaFact;
      expect(meta.parentSession).toBe('root-thread-1');
      const started = batches[0]?.events.filter(
        (e): e is ActionStartedFact => e.kind === 'action_started',
      );
      expect(started?.map((s) => s.tool)).toEqual(['local_shell', 'web_search']);
      expect(started?.[0]?.command).toBe('cargo test');
    } finally {
      await tailer.stop();
    }
  });

  it('parses event_msg plan_update, turn_failed, and extracts <USER_REQUEST> inner text cleanly', () => {
    const content = toJsonl([
      {
        timestamp: '2026-12-03T10:00:00Z',
        type: 'session_meta',
        payload: { id: 'codex-parity-1', cwd: '/workspace/demo-app' },
      },
      {
        timestamp: '2026-12-03T10:00:01Z',
        type: 'event_msg',
        payload: {
          type: 'user_message',
          message:
            '<environment_context><cwd>/workspace/demo-app</cwd></environment_context>\n<USER_REQUEST>\nFix plan_update and turn_failed handling\n</USER_REQUEST>',
        },
      },
      {
        timestamp: '2026-12-03T10:00:02Z',
        type: 'event_msg',
        payload: {
          type: 'plan_update',
          plan: [
            { step: 'Update parser', status: 'completed' },
            { title: 'Run vitest', status: 'in_progress' },
          ],
        },
      },
      {
        timestamp: '2026-12-03T10:00:03Z',
        type: 'event_msg',
        payload: {
          type: 'turn_failed',
          error: { message: 'Upstream stream disconnected' },
        },
      },
    ]);

    const result = parseCodexRolloutJsonl(content, '/tmp/rollout-parity.jsonl');
    const prompts = result.events.filter((e): e is UserPromptFact => e.kind === 'user_prompt');
    expect(prompts).toHaveLength(1);
    expect(prompts[0]?.text).toBe('Fix plan_update and turn_failed handling');

    const plans = result.events.filter((e): e is PlanUpdatedFact => e.kind === 'plan_updated');
    expect(plans).toHaveLength(1);
    expect(plans[0]?.steps).toEqual([
      { title: 'Update parser', status: 'done' },
      { title: 'Run vitest', status: 'in_progress' },
    ]);

    const notes = result.events.filter(
      (e): e is AssistantNoteFact => e.kind === 'assistant_note',
    );
    expect(notes).toHaveLength(1);
    expect(notes[0]).toMatchObject({
      stopReason: 'error',
      errorMessage: 'Upstream stream disconnected',
    });

    const lifecycles = result.events.filter((e): e is LifecycleFact => e.kind === 'lifecycle');
    expect(lifecycles).toHaveLength(1);
    expect(lifecycles[0]).toMatchObject({
      state: 'aborted',
      detail: 'Upstream stream disconnected',
    });
  });
});
