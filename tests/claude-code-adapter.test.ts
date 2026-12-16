import { appendFile, mkdir, mkdtemp, rm, truncate, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import {
  CLAUDE_CODE_AGENT_TYPE,
  ClaudeCodeAdapter,
  ClaudeCodeLiveTailer,
  defaultClaudeProjectsDir,
  defaultClaudeRoot,
  parseClaudeSessionJsonl,
} from '../src/adapters/claude-code/index.js';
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

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

describe('ClaudeCodeAdapter & parseClaudeSessionJsonl', () => {
  it('resolves default root and projects dir honoring CLAUDE_CONFIG_DIR', () => {
    const prev = process.env['CLAUDE_CONFIG_DIR'];
    try {
      process.env['CLAUDE_CONFIG_DIR'] = '/tmp/custom-claude-dir';
      expect(defaultClaudeRoot()).toBe('/tmp/custom-claude-dir');
      expect(defaultClaudeProjectsDir()).toBe(path.join('/tmp/custom-claude-dir', 'projects'));
      expect(defaultClaudeProjectsDir('/tmp/explicit-claude')).toBe(
        path.join('/tmp/explicit-claude', 'projects'),
      );
    } finally {
      if (prev === undefined) delete process.env['CLAUDE_CONFIG_DIR'];
      else process.env['CLAUDE_CONFIG_DIR'] = prev;
    }
  });

  it('parses main Claude Code session with noise filtering, deduplicated tool_use, TodoWrite, Edit/Write, Bash, Agent, toolUseResult errors, and compaction', () => {
    const sourcePath = '/tmp/claude/projects/-workspace-demo-app/main-session-1.jsonl';
    const content = toJsonl([
      // Noise & cwd backfill via attachment
      { type: 'queue-operation', operation: 'enqueue', timestamp: '2026-12-03T10:00:00Z' },
      {
        type: 'attachment',
        sessionId: 'main-session-1',
        timestamp: '2026-12-03T10:00:00.100Z',
        attachment: { snapshot: { workingDirectory: '/workspace/demo-app' } },
      },
      { type: 'progress', sessionId: 'main-session-1', timestamp: '2026-12-03T10:00:00.200Z' },
      // Sidechain inside main session file should be skipped
      {
        type: 'user',
        isSidechain: true,
        sessionId: 'main-session-1',
        timestamp: '2026-12-03T10:00:00.300Z',
        message: { role: 'user', content: 'Sidechain noise' },
      },
      // Synthetic command XML user entry should be skipped
      {
        type: 'user',
        sessionId: 'main-session-1',
        timestamp: '2026-12-03T10:00:00.400Z',
        message: {
          role: 'user',
          content: '<command-name>/clear</command-name><local-command-stdout></local-command-stdout>',
        },
      },
      // Genuine human prompt
      {
        type: 'user',
        sessionId: 'main-session-1',
        cwd: '/workspace/demo-app',
        timestamp: '2026-12-03T10:00:01.000Z',
        message: {
          role: 'user',
          content: [
            { type: 'text', text: '<system-reminder>Ignore this</system-reminder>\nAdd multiply helper and verify' },
          ],
        },
      },
      // Empty <synthetic> placeholder should be skipped
      {
        type: 'assistant',
        sessionId: 'main-session-1',
        timestamp: '2026-12-03T10:00:01.500Z',
        message: { id: 'msg_syn', model: '<synthetic>', content: [] },
      },
      // Streaming assistant line 1: thinking + TodoWrite + Edit
      {
        type: 'assistant',
        sessionId: 'main-session-1',
        timestamp: '2026-12-03T10:00:02.000Z',
        message: {
          id: 'msg_1',
          model: 'claude-sonnet-4-5',
          content: [
            { type: 'thinking', thinking: 'Let me plan the changes carefully.' },
            {
              type: 'tool_use',
              id: 'toolu_todo',
              name: 'TodoWrite',
              input: {
                todos: [
                  { content: 'Update math.ts', status: 'in_progress' },
                  { content: 'Run tests', status: 'pending' },
                ],
              },
            },
            {
              type: 'tool_use',
              id: 'toolu_edit',
              name: 'Edit',
              input: {
                file_path: '/workspace/demo-app/src/math.ts',
                old_string: 'export const x = 1;',
                new_string: 'export function multiply(a: number, b: number) {\n  return a * b;\n}',
              },
            },
          ],
          usage: { input_tokens: 500, output_tokens: 120, cache_read_input_tokens: 200 },
        },
      },
      // Streaming assistant line 2 repeating toolu_edit id + adding Bash + Agent
      {
        type: 'assistant',
        sessionId: 'main-session-1',
        timestamp: '2026-12-03T10:00:03.000Z',
        message: {
          id: 'msg_1',
          model: 'claude-sonnet-4-5',
          stop_reason: 'tool_use',
          content: [
            {
              type: 'tool_use',
              id: 'toolu_edit',
              name: 'Edit',
              input: {
                file_path: '/workspace/demo-app/src/math.ts',
                old_string: 'export const x = 1;',
                new_string: 'export function multiply(a: number, b: number) {\n  return a * b;\n}',
              },
            },
            {
              type: 'tool_use',
              id: 'toolu_bash',
              name: 'Bash',
              input: {
                command: 'npm test',
                description: 'Run test suite',
                dangerouslyDisableSandbox: true,
              },
            },
            {
              type: 'tool_use',
              id: 'toolu_agent',
              name: 'Agent',
              input: {
                subagent_type: 'verifier',
                description: 'Verify math exports',
                prompt: 'Double check all callers',
              },
            },
          ],
        },
      },
      // Tool results (TodoWrite result should be suppressed, Edit succeeds, Bash fails via interrupted)
      {
        type: 'user',
        sessionId: 'main-session-1',
        timestamp: '2026-12-03T10:00:04.000Z',
        message: {
          role: 'user',
          content: [
            { type: 'tool_result', tool_use_id: 'toolu_todo', content: 'Todos modified' },
            { type: 'tool_result', tool_use_id: 'toolu_edit', content: 'Edited ok' },
          ],
        },
      },
      {
        type: 'user',
        sessionId: 'main-session-1',
        timestamp: '2026-12-03T10:00:05.000Z',
        toolUseResult: {
          interrupted: true,
          stderr: 'TS2304: Cannot find name multiply at /tmp/build/math.ts:4:10',
          stdout: '',
        },
        message: {
          role: 'user',
          content: [
            { type: 'tool_result', tool_use_id: 'toolu_bash', is_error: false, content: '' },
          ],
        },
      },
      // System compact boundary & turn_duration
      {
        type: 'system',
        subtype: 'compact_boundary',
        sessionId: 'main-session-1',
        timestamp: '2026-12-03T10:00:06.000Z',
        compactMetadata: { preTokens: 85000 },
        content: 'Conversation compacted',
      },
      {
        type: 'assistant',
        sessionId: 'main-session-1',
        timestamp: '2026-12-03T10:00:07.000Z',
        message: {
          id: 'msg_2',
          model: 'claude-sonnet-4-5',
          stop_reason: 'end_turn',
          content: [{ type: 'text', text: 'Done adding multiply.' }],
          usage: { input_tokens: 100, output_tokens: 45 },
        },
      },
      {
        type: 'system',
        subtype: 'turn_duration',
        sessionId: 'main-session-1',
        timestamp: '2026-12-03T10:00:08.000Z',
      },
    ]);

    const result = parseClaudeSessionJsonl(content, sourcePath);
    expect(result.agentType).toBe(CLAUDE_CODE_AGENT_TYPE);
    expect(result.sessionId).toBe('main-session-1');
    expect(result.cwd).toBe('/workspace/demo-app');
    expect(result.warnings).toEqual([]);

    const meta = result.events[0] as SessionMetaFact;
    expect(meta.kind).toBe('session_meta');
    expect(meta.cwd).toBe('/workspace/demo-app');

    const prompts = result.events.filter((e): e is UserPromptFact => e.kind === 'user_prompt');
    expect(prompts).toHaveLength(1);
    expect(prompts[0]?.text).toBe('Add multiply helper and verify');

    const plans = result.events.filter((e): e is PlanUpdatedFact => e.kind === 'plan_updated');
    expect(plans).toHaveLength(1);
    expect(plans[0]?.steps).toEqual([
      { title: 'Update math.ts', status: 'in_progress' },
      { title: 'Run tests', status: 'pending' },
    ]);

    // toolu_edit must NOT be duplicated
    const started = result.events.filter(
      (e): e is ActionStartedFact => e.kind === 'action_started',
    );
    expect(started).toHaveLength(3);
    expect(started[0]).toMatchObject({
      callId: 'toolu_edit',
      tool: 'Edit',
      category: 'mutate',
      targetPath: '/workspace/demo-app/src/math.ts',
      addedLines: 3,
      removedLines: 1,
      changedSymbols: ['multiply'],
    });
    expect(started[1]).toMatchObject({
      callId: 'toolu_bash',
      tool: 'Bash',
      category: 'verify',
      command: 'npm test',
      toolSummary: 'Run test suite',
      requiresApprovalHint: true,
    });
    expect(started[2]).toMatchObject({
      callId: 'toolu_agent',
      tool: 'Agent',
      subagentName: 'verifier',
      subagentTask: 'Verify math exports',
    });

    // TodoWrite tool_result must NOT produce an ActionFinishedFact
    const finished = result.events.filter(
      (e): e is ActionFinishedFact => e.kind === 'action_finished',
    );
    expect(finished).toHaveLength(2);
    expect(finished[0]).toMatchObject({
      callId: 'toolu_edit',
      tool: 'Edit',
      isError: false,
      durationMs: 2000,
    });
    expect(finished[1]).toMatchObject({
      callId: 'toolu_bash',
      tool: 'Bash',
      isError: true,
      durationMs: 2000,
    });
    expect(finished[1]?.errorFingerprint).toBeTruthy();
    expect(finished[1]?.outputSummary).toContain('TS2304');

    // Streaming lines sharing message.id (`msg_1`) coalesce into 1 assistant_note
    const notes = result.events.filter(
      (e): e is AssistantNoteFact => e.kind === 'assistant_note',
    );
    expect(notes).toHaveLength(2);
    expect(notes[0]).toMatchObject({
      provider: 'anthropic',
      model: 'claude-sonnet-4-5',
      hasThinking: true,
      stopReason: 'tool_use',
      toolCallCount: 3,
      outputTokens: 120,
      totalTokens: 820,
    });
    expect(notes[1]).toMatchObject({
      stopReason: 'stop',
      text: 'Done adding multiply.',
      outputTokens: 45,
      totalTokens: 145,
    });

    const compactions = result.events.filter(
      (e): e is CompactionFact => e.kind === 'compaction',
    );
    expect(compactions).toHaveLength(1);
    expect(compactions[0]).toMatchObject({
      tokensBefore: 85000,
      summarySnippet: 'Conversation compacted',
    });

    const lifecycles = result.events.filter((e): e is LifecycleFact => e.kind === 'lifecycle');
    expect(lifecycles.map((l) => l.state)).toEqual(['thinking', 'idle']);
  });

  it('parses subagent agent-*.jsonl with parentSession linkage and does not drop isSidechain lines', () => {
    const subagentPath =
      '/tmp/claude/projects/-workspace-demo-app/parent-uuid-99/subagents/agent-abc123.jsonl';
    const content = toJsonl([
      {
        type: 'user',
        isSidechain: true,
        sessionId: 'parent-uuid-99',
        agentId: 'abc123',
        cwd: '/workspace/demo-app',
        timestamp: '2026-12-03T10:00:00Z',
        message: { role: 'user', content: 'Inspect package.json' },
      },
      {
        type: 'assistant',
        isSidechain: true,
        sessionId: 'parent-uuid-99',
        agentId: 'abc123',
        timestamp: '2026-12-03T10:00:01Z',
        message: {
          id: 'msg_sub_1',
          model: 'claude-haiku-4-5',
          stop_reason: 'max_tokens',
          content: [{ type: 'text', text: 'Inspected.' }],
        },
      },
    ]);

    const result = parseClaudeSessionJsonl(content, subagentPath);
    expect(result.sessionId).toBe('parent-uuid-99:agent-abc123');
    const meta = result.events[0] as SessionMetaFact;
    expect(meta.sessionId).toBe('parent-uuid-99:agent-abc123');
    expect(meta.parentSession).toBe('parent-uuid-99');

    const prompts = result.events.filter((e): e is UserPromptFact => e.kind === 'user_prompt');
    expect(prompts).toHaveLength(1);
    expect(prompts[0]?.text).toBe('Inspect package.json');

    const notes = result.events.filter((e): e is AssistantNoteFact => e.kind === 'assistant_note');
    expect(notes).toHaveLength(1);
    expect(notes[0]?.stopReason).toBe('length');
  });
});

describe('ClaudeCodeAdapter.discoverSessions & ClaudeCodeLiveTailer', () => {
  it('discovers top-level sessions while skipping subagents and claude-mem-observer-sessions', async () => {
    const root = await makeTempDir('claude-discover-');
    const projectDir = path.join(root, 'projects', '-workspace-demo-app');
    const subagentsDir = path.join(projectDir, 'sess-1', 'subagents');
    const observerDir = path.join(root, 'projects', 'claude-mem-observer-sessions');

    await mkdir(subagentsDir, { recursive: true });
    await mkdir(observerDir, { recursive: true });

    const mainFile = path.join(projectDir, 'sess-1.jsonl');
    await writeFile(
      mainFile,
      toJsonl([
        {
          type: 'user',
          sessionId: 'sess-1',
          cwd: '/workspace/demo-app',
          timestamp: '2026-12-03T10:00:00Z',
          message: { role: 'user', content: 'Hello' },
        },
        {
          type: 'assistant',
          sessionId: 'sess-1',
          timestamp: '2026-12-03T10:00:01Z',
          message: {
            content: [{ type: 'tool_use', id: 't1', name: 'Read', input: { file_path: 'a.ts' } }],
          },
        },
        {
          type: 'user',
          sessionId: 'sess-1',
          timestamp: '2026-12-03T10:00:02Z',
          message: {
            role: 'user',
            content: [{ type: 'tool_result', tool_use_id: 't1', is_error: true, content: 'ENOENT' }],
          },
        },
      ]),
      'utf8',
    );

    await writeFile(
      path.join(subagentsDir, 'agent-a1.jsonl'),
      toJsonl([
        {
          type: 'user',
          isSidechain: true,
          sessionId: 'sess-1',
          cwd: '/workspace/demo-app',
          timestamp: '2026-12-03T10:00:01Z',
          message: { role: 'user', content: 'Subagent task' },
        },
      ]),
      'utf8',
    );

    await writeFile(
      path.join(observerDir, 'obs-1.jsonl'),
      toJsonl([{ type: 'user', sessionId: 'obs-1', cwd: '/tmp', message: { content: 'Noise' } }]),
      'utf8',
    );

    const adapter = new ClaudeCodeAdapter({ claudeRoot: root });
    const discovered = await adapter.discoverSessions();
    expect(discovered).toHaveLength(1);
    expect(discovered[0]).toMatchObject({
      sessionId: 'sess-1',
      agentType: 'claude-code',
      sourcePath: mainFile,
      cwd: '/workspace/demo-app',
      estimatedTools: 1,
      estimatedErrors: 1,
    });
  });

  it('tails both main and subagent JSONL files incrementally, handles split UTF-8 and truncation resets', async () => {
    const root = await makeTempDir('claude-tail-');
    const projectDir = path.join(root, 'projects', '-workspace-demo-app');
    const subagentsDir = path.join(projectDir, 'sess-live-1', 'subagents');
    await mkdir(subagentsDir, { recursive: true });

    const mainFile = path.join(projectDir, 'sess-live-1.jsonl');
    const subFile = path.join(subagentsDir, 'agent-worker1.jsonl');

    await writeFile(
      mainFile,
      toJsonl([
        {
          type: 'user',
          sessionId: 'sess-live-1',
          cwd: '/workspace/demo-app',
          timestamp: '2026-12-03T10:00:00Z',
          message: { role: 'user', content: 'Start main task' },
        },
      ]),
      'utf8',
    );

    await writeFile(
      subFile,
      toJsonl([
        {
          type: 'user',
          isSidechain: true,
          sessionId: 'sess-live-1',
          cwd: '/workspace/demo-app',
          timestamp: '2026-12-03T10:00:00.500Z',
          message: { role: 'user', content: 'Start subagent task' },
        },
      ]),
      'utf8',
    );

    const batches: LiveFactsBatch[] = [];
    const tailer = new ClaudeCodeLiveTailer({
      claudeRoot: root,
      pollIntervalMs: 30,
    });

    await tailer.start((batch) => batches.push(batch));
    try {
      await waitFor(
        () =>
          batches.some((b) => b.sessionId === 'sess-live-1') &&
          batches.some((b) => b.sessionId === 'sess-live-1:agent-worker1'),
      );

      const subInit = batches.find((b) => b.sessionId === 'sess-live-1:agent-worker1');
      expect(subInit?.reset).toBe(true);
      const subMeta = subInit?.events[0] as SessionMetaFact;
      expect(subMeta.parentSession).toBe('sess-live-1');

      // Append split UTF-8 assistant line to mainFile
      const appendLine = `${JSON.stringify({
        type: 'assistant',
        sessionId: 'sess-live-1',
        timestamp: '2026-12-03T10:00:02Z',
        message: {
          id: 'msg_utf8',
          model: 'claude-sonnet-4-5',
          stop_reason: 'end_turn',
          content: [{ type: 'text', text: '处理完成：一切正常' }],
        },
      })}\n`;
      const buf = Buffer.from(appendLine, 'utf8');
      const mid = Math.floor(buf.length / 2);
      const countBefore = batches.length;

      await appendFile(mainFile, buf.subarray(0, mid));
      await new Promise((r) => setTimeout(r, 70));
      expect(batches.length).toBe(countBefore);

      await appendFile(mainFile, buf.subarray(mid));
      await waitFor(() =>
        batches.some(
          (b) =>
            b.sessionId === 'sess-live-1' &&
            b.reset === false &&
            b.events.some((e) => e.kind === 'assistant_note' && e.text === '处理完成：一切正常'),
        ),
      );

      // Truncate mainFile -> reset: true
      await truncate(mainFile, 0);
      await writeFile(
        mainFile,
        toJsonl([
          {
            type: 'user',
            sessionId: 'sess-live-1',
            cwd: '/workspace/demo-app',
            timestamp: '2026-12-03T10:02:00Z',
            message: { role: 'user', content: 'Fresh prompt after truncation' },
          },
        ]),
        'utf8',
      );
      await waitFor(() =>
        batches.some(
          (b) =>
            b.sessionId === 'sess-live-1' &&
            b.reset === true &&
            b.events.some(
              (e) => e.kind === 'user_prompt' && e.text === 'Fresh prompt after truncation',
            ),
        ),
      );
    } finally {
      await tailer.stop();
    }
  });

  it('handles MultiEdit, Write, ignores summary nodes, api error notes, stop_hook_summary, and watchFile', async () => {
    const root = await makeTempDir('claude-extra-');
    const extraFile = path.join(root, 'extra-session.jsonl');
    await writeFile(
      extraFile,
      toJsonl([
        {
          type: 'user',
          sessionId: 'extra-1',
          cwd: '/workspace/demo-app',
          timestamp: '2026-12-03T10:00:00Z',
          message: { role: 'user', content: 'Refactor utils' },
        },
        {
          type: 'assistant',
          sessionId: 'extra-1',
          timestamp: '2026-12-03T10:00:01Z',
          message: {
            id: 'msg_me',
            model: 'claude-sonnet-4-5',
            content: [
              {
                type: 'tool_use',
                id: 'tu_multi',
                name: 'MultiEdit',
                input: {
                  file_path: '/workspace/demo-app/src/utils.ts',
                  edits: [
                    { old_string: 'const a = 1;', new_string: 'export function helperA() { return 1; }' },
                    { old_string: 'const b = 2;', new_string: 'export function helperB() { return 2; }' },
                  ],
                },
              },
              {
                type: 'tool_use',
                id: 'tu_write',
                name: 'Write',
                input: {
                  file_path: '/workspace/demo-app/src/new-file.ts',
                  content: 'export class Greeter {\n  greet() { return "hi"; }\n}',
                },
              },
            ],
          },
        },
        {
          type: 'summary',
          sessionId: 'extra-1',
          timestamp: '2026-12-03T10:00:02Z',
          summary: 'Refactored helperA and helperB into utils.ts',
        },
        {
          type: 'assistant',
          sessionId: 'extra-1',
          isApiErrorMessage: true,
          timestamp: '2026-12-03T10:00:03Z',
          message: {
            id: 'msg_err',
            model: '<synthetic>',
            content: [{ type: 'text', text: 'API Rate limit exceeded' }],
          },
        },
        {
          type: 'system',
          subtype: 'stop_hook_summary',
          sessionId: 'extra-1',
          timestamp: '2026-12-03T10:00:04Z',
        },
      ]),
      'utf8',
    );

    const batches: LiveFactsBatch[] = [];
    const tailer = new ClaudeCodeLiveTailer({ claudeRoot: root, pollIntervalMs: 50 });
    await tailer.start((batch) => batches.push(batch));
    try {
      await tailer.watchFile(extraFile);
      await waitFor(() => batches.some((b) => b.sessionId === 'extra-1'));
      const batch = batches.find((b) => b.sessionId === 'extra-1')!;
      const started = batch.events.filter(
        (e): e is ActionStartedFact => e.kind === 'action_started',
      );
      expect(started).toHaveLength(2);
      expect(started[0]).toMatchObject({
        tool: 'MultiEdit',
        addedLines: 2,
        removedLines: 2,
        changedSymbols: ['helperA', 'helperB'],
      });
      expect(started[1]).toMatchObject({
        tool: 'Write',
        addedLines: 3,
        removedLines: 0,
        changedSymbols: ['Greeter'],
      });

      const compactions = batch.events.filter(
        (e): e is CompactionFact => e.kind === 'compaction',
      );
      expect(compactions).toHaveLength(0);

      const notes = batch.events.filter(
        (e): e is AssistantNoteFact => e.kind === 'assistant_note',
      );
      expect(notes[1]).toMatchObject({
        stopReason: 'error',
        errorMessage: 'API Rate limit exceeded',
      });

      const lifecycles = batch.events.filter((e): e is LifecycleFact => e.kind === 'lifecycle');
      expect(lifecycles.map((l) => l.state)).toEqual(['thinking', 'idle']);
    } finally {
      await tailer.stop();
    }
  });

  it('tracks stateful TaskCreate/TaskUpdate/TaskList/TaskGet into PlanUpdatedFact and normalizes <command-name> prompts', () => {
    const content = toJsonl([
      {
        type: 'user',
        sessionId: 'claude-tasks-1',
        cwd: '/workspace/demo-app',
        timestamp: '2026-12-03T10:00:00Z',
        message: {
          role: 'user',
          content:
            '<command-message>review</command-message>\n<command-name>/review</command-name>\n<command-args>src/parser.ts</command-args>\n<system-reminder>ignore</system-reminder>',
        },
      },
      {
        type: 'user',
        sessionId: 'claude-tasks-1',
        timestamp: '2026-12-03T10:00:00.500Z',
        message: {
          role: 'user',
          content:
            '<command-name>/review</command-name><local-command-caveat>ignore caveat</local-command-caveat>',
        },
      },
      {
        type: 'assistant',
        sessionId: 'claude-tasks-1',
        timestamp: '2026-12-03T10:00:01Z',
        message: {
          id: 'msg_t1',
          model: 'claude-sonnet-4-5',
          content: [
            {
              type: 'tool_use',
              id: 'tu_tc_1',
              name: 'TaskCreate',
              input: { subject: 'Inspect parser', description: 'Check edge cases' },
            },
            {
              type: 'tool_use',
              id: 'tu_tc_2',
              name: 'TaskCreate',
              input: { subject: 'Temp task' },
            },
            {
              type: 'tool_use',
              id: 'tu_tl_1',
              name: 'TaskList',
              input: {},
            },
          ],
        },
      },
      {
        type: 'user',
        sessionId: 'claude-tasks-1',
        timestamp: '2026-12-03T10:00:02Z',
        toolUseResult: { task: { id: '1' } },
        message: {
          role: 'user',
          content: [
            { type: 'tool_result', tool_use_id: 'tu_tc_1', content: 'Task #1 created' },
            { type: 'tool_result', tool_use_id: 'tu_tc_2', content: 'Task #2 created' },
            { type: 'tool_result', tool_use_id: 'tu_tl_1', content: '2 tasks' },
          ],
        },
      },
      {
        type: 'assistant',
        sessionId: 'claude-tasks-1',
        timestamp: '2026-12-03T10:00:03Z',
        message: {
          id: 'msg_t2',
          model: 'claude-sonnet-4-5',
          content: [
            {
              type: 'tool_use',
              id: 'tu_tu_1',
              name: 'TaskUpdate',
              input: { taskId: '1', status: 'in_progress' },
            },
            {
              type: 'tool_use',
              id: 'tu_tu_2',
              name: 'TaskUpdate',
              input: { taskId: '1', status: 'completed' },
            },
            {
              type: 'tool_use',
              id: 'tu_tu_3',
              name: 'TaskUpdate',
              input: { taskId: '2', status: 'deleted' },
            },
            {
              type: 'tool_use',
              id: 'tu_tg_1',
              name: 'TaskGet',
              input: { taskId: '1' },
            },
          ],
        },
      },
      {
        type: 'user',
        sessionId: 'claude-tasks-1',
        timestamp: '2026-12-03T10:00:04Z',
        message: {
          role: 'user',
          content: [
            { type: 'tool_result', tool_use_id: 'tu_tu_1', content: 'ok' },
            { type: 'tool_result', tool_use_id: 'tu_tu_2', content: 'ok' },
            { type: 'tool_result', tool_use_id: 'tu_tu_3', content: 'deleted' },
            { type: 'tool_result', tool_use_id: 'tu_tg_1', content: 'task 1' },
          ],
        },
      },
    ]);

    const result = parseClaudeSessionJsonl(content, '/tmp/claude-tasks-1.jsonl');
    const prompts = result.events.filter((e): e is UserPromptFact => e.kind === 'user_prompt');
    expect(prompts.map((p) => p.text)).toEqual(['/review src/parser.ts', '/review']);

    const plans = result.events.filter((e): e is PlanUpdatedFact => e.kind === 'plan_updated');
    expect(plans).toHaveLength(5);
    expect(plans[1]?.steps).toEqual([
      { title: 'Inspect parser', status: 'pending' },
      { title: 'Temp task', status: 'pending' },
    ]);
    expect(plans[2]?.steps).toEqual([
      { title: 'Inspect parser', status: 'in_progress' },
      { title: 'Temp task', status: 'pending' },
    ]);
    expect(plans[3]?.steps).toEqual([
      { title: 'Inspect parser', status: 'done' },
      { title: 'Temp task', status: 'pending' },
    ]);
    expect(plans[4]?.steps).toEqual([{ title: 'Inspect parser', status: 'done' }]);

    // Silent task state tools must not emit action_started / action_finished
    expect(result.events.filter((e) => e.kind === 'action_started')).toHaveLength(0);
    expect(result.events.filter((e) => e.kind === 'action_finished')).toHaveLength(0);
  });

  it('does not emit compaction for type="summary" resume/title nodes while emitting compaction for compact_boundary', () => {
    const content = toJsonl([
      {
        type: 'summary',
        sessionId: 'claude-comp-1',
        timestamp: '2026-12-03T10:00:00Z',
        summary: 'Resumed session title summary',
      },
      {
        type: 'user',
        sessionId: 'claude-comp-1',
        cwd: '/workspace/demo-app',
        timestamp: '2026-12-03T10:00:01Z',
        message: { role: 'user', content: 'Continue working' },
      },
      {
        type: 'system',
        subtype: 'compact_boundary',
        sessionId: 'claude-comp-1',
        timestamp: '2026-12-03T10:00:02Z',
        content: 'Conversation compacted',
        compactMetadata: { preTokens: 145000 },
      },
    ]);

    const result = parseClaudeSessionJsonl(content, '/tmp/claude-comp-1.jsonl');
    const compactions = result.events.filter(
      (e): e is CompactionFact => e.kind === 'compaction',
    );
    expect(compactions).toHaveLength(1);
    expect(compactions[0]).toMatchObject({
      tokensBefore: 145000,
      summarySnippet: 'Conversation compacted',
    });
  });
});
