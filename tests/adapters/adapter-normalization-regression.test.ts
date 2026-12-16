import { describe, expect, it } from 'vitest';

import { parseAntigravityTranscript } from '../../src/adapters/antigravity/parser.js';
import {
  ClaudeCodeSessionParser,
  parseClaudeSessionJsonl,
} from '../../src/adapters/claude-code/parser.js';
import { parseCopilotSession } from '../../src/adapters/copilot/parser.js';
import { parseDshSession } from '../../src/adapters/dsh/parser.js';
import { parsePiSessionJsonl } from '../../src/adapters/pi-jsonl/parser.js';
import type {
  ActionStartedFact,
  AssistantNoteFact,
  CompactionFact,
} from '../../src/domain/types.js';

function toJsonl(rows: readonly Record<string, unknown>[]): string {
  return `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`;
}

describe('Multi-host adapter normalization regressions', () => {
  describe('Claude Code parser', () => {
    it('coalesces multi-line streaming chunks with same message.id into a single assistant_note and emits it before action_started', () => {
      const content = toJsonl([
        {
          type: 'user',
          sessionId: 'cc-dedup-1',
          cwd: '/work/demo',
          timestamp: '2026-12-15T10:00:00.000Z',
          message: { role: 'user', content: [{ type: 'text', text: 'Inspect files' }] },
        },
        {
          type: 'assistant',
          sessionId: 'cc-dedup-1',
          timestamp: '2026-12-15T10:00:01.000Z',
          message: {
            id: 'msg_stream_1',
            model: 'claude-sonnet-4-6',
            stop_reason: null,
            content: [{ type: 'thinking', thinking: 'First check a.ts and b.ts' }],
            usage: {
              input_tokens: 300,
              cache_creation_input_tokens: 2000,
              cache_read_input_tokens: 0,
              output_tokens: 12,
            },
          },
        },
        {
          type: 'assistant',
          sessionId: 'cc-dedup-1',
          timestamp: '2026-12-15T10:00:01.500Z',
          message: {
            id: 'msg_stream_1',
            model: 'claude-sonnet-4-6',
            stop_reason: null,
            content: [{ type: 'text', text: 'Reading the files now.' }],
            usage: {
              input_tokens: 300,
              cache_creation_input_tokens: 2000,
              cache_read_input_tokens: 0,
              output_tokens: 35,
            },
          },
        },
        {
          type: 'assistant',
          sessionId: 'cc-dedup-1',
          timestamp: '2026-12-15T10:00:02.000Z',
          message: {
            id: 'msg_stream_1',
            model: 'claude-sonnet-4-6',
            stop_reason: 'tool_use',
            content: [
              { type: 'tool_use', id: 'toolu_a', name: 'Read', input: { file_path: '/work/demo/a.ts' } },
              { type: 'tool_use', id: 'toolu_b', name: 'Read', input: { file_path: '/work/demo/b.ts' } },
            ],
            usage: {
              input_tokens: 300,
              cache_creation_input_tokens: 2000,
              cache_read_input_tokens: 0,
              output_tokens: 80,
            },
          },
        },
      ]);

      const { events } = parseClaudeSessionJsonl(content, '/tmp/cc-dedup-1.jsonl');
      const notes = events.filter((e): e is AssistantNoteFact => e.kind === 'assistant_note');
      const started = events.filter((e): e is ActionStartedFact => e.kind === 'action_started');

      expect(notes).toHaveLength(1);
      expect(started).toHaveLength(2);
      expect(notes[0]).toMatchObject({
        hasThinking: true,
        text: 'Reading the files now.',
        stopReason: 'tool_use',
        toolCallCount: 2,
        uncachedInputTokens: 2300,
        cacheReadTokens: 0,
        cacheWriteTokens: 2000,
        outputTokens: 80,
        totalTokens: 2380,
      });

      const noteIndex = events.findIndex((e) => e.kind === 'assistant_note');
      const firstActionIndex = events.findIndex((e) => e.kind === 'action_started');
      expect(noteIndex).toBeGreaterThan(-1);
      expect(firstActionIndex).toBeGreaterThan(noteIndex);
    });

    it('deduplicates usage-bearing assistant_note across incremental feed() calls sharing message.id while keeping new tool_use facts', () => {
      const parser = new ClaudeCodeSessionParser({ sourcePath: '/tmp/cc-inc-1.jsonl' });

      const batch1 = parser.feed(
        toJsonl([
          {
            type: 'user',
            sessionId: 'cc-inc-1',
            cwd: '/work/demo',
            timestamp: '2026-12-15T10:00:00.000Z',
            message: { role: 'user', content: [{ type: 'text', text: 'Run check' }] },
          },
          {
            type: 'assistant',
            sessionId: 'cc-inc-1',
            timestamp: '2026-12-15T10:00:01.000Z',
            message: {
              id: 'msg_inc_1',
              model: 'claude-sonnet-4-6',
              content: [{ type: 'thinking', thinking: 'Checking...' }],
              usage: {
                input_tokens: 500,
                cache_creation_input_tokens: 1000,
                cache_read_input_tokens: 0,
                output_tokens: 20,
              },
            },
          },
        ]),
      );

      const batch2 = parser.feed(
        toJsonl([
          {
            type: 'assistant',
            sessionId: 'cc-inc-1',
            timestamp: '2026-12-15T10:00:02.000Z',
            message: {
              id: 'msg_inc_1',
              model: 'claude-sonnet-4-6',
              stop_reason: 'tool_use',
              content: [
                {
                  type: 'tool_use',
                  id: 'toolu_inc_1',
                  name: 'Bash',
                  input: { command: 'npm test' },
                },
              ],
              usage: {
                input_tokens: 500,
                cache_creation_input_tokens: 1000,
                cache_read_input_tokens: 0,
                output_tokens: 60,
              },
            },
          },
        ]),
      );

      const allEvents = [...batch1.events, ...batch2.events];
      const notes = allEvents.filter((e): e is AssistantNoteFact => e.kind === 'assistant_note');
      const started = allEvents.filter((e): e is ActionStartedFact => e.kind === 'action_started');

      expect(notes).toHaveLength(1);
      expect(started).toHaveLength(1);
      expect(allEvents.findIndex((e) => e.kind === 'assistant_note')).toBeLessThan(
        allEvents.findIndex((e) => e.kind === 'action_started'),
      );
    });
  });

  describe('Antigravity parser', () => {
    it('includes cacheWriteTokens in totalTokens and filters 0-token / undefined-token CHECKPOINT steps', () => {
      const content = toJsonl([
        {
          step_index: 1,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          created_at: '2026-12-15T10:00:01.000Z',
          model: 'gemini-4-pro',
          input_tokens: 400,
          cache_read_tokens: 3600,
          cache_write_tokens: 250,
          output_tokens: 80,
          content: 'Done.',
        },
        {
          step_index: 2,
          source: 'SYSTEM',
          type: 'CHECKPOINT',
          status: 'DONE',
          created_at: '2026-12-15T10:00:02.000Z',
          content: 'Empty metadata checkpoint',
        },
        {
          step_index: 3,
          source: 'SYSTEM',
          type: 'CHECKPOINT',
          status: 'DONE',
          created_at: '2026-12-15T10:00:03.000Z',
          tokens_before: 0,
          input_tokens: 0,
          cache_read_tokens: 0,
          content: 'Explicit 0-token checkpoint',
        },
        {
          step_index: 4,
          source: 'SYSTEM',
          type: 'CHECKPOINT',
          status: 'DONE',
          created_at: '2026-12-15T10:00:04.000Z',
          input_tokens: 5000,
          cache_read_tokens: 95000,
          content: 'Real compaction',
        },
      ]);

      const { events } = parseAntigravityTranscript(content, {
        sessionId: 'agy-norm-1',
        cwd: '/work/demo',
      });
      const notes = events.filter((e): e is AssistantNoteFact => e.kind === 'assistant_note');
      const compactions = events.filter((e): e is CompactionFact => e.kind === 'compaction');

      expect(notes).toHaveLength(1);
      expect(notes[0]?.uncachedInputTokens).toBe(650);
      expect(notes[0]?.cacheReadTokens).toBe(3600);
      expect(notes[0]?.cacheWriteTokens).toBe(250);
      expect(notes[0]?.totalTokens).toBe(4330);

      expect(compactions).toHaveLength(1);
      expect(compactions[0]?.tokensBefore).toBe(100000);
    });
  });

  describe('Pi JSONL parser', () => {
    it('emits assistant_note before action_started when assistant message contains toolCall parts', () => {
      const content = toJsonl([
        {
          type: 'session',
          version: 3,
          id: 'pi-order-1',
          timestamp: '2026-12-15T10:00:00.000Z',
          cwd: '/work/demo',
        },
        {
          type: 'message',
          id: 'u1',
          parentId: null,
          timestamp: '2026-12-15T10:00:01.000Z',
          message: { role: 'user', content: [{ type: 'text', text: 'Read file' }] },
        },
        {
          type: 'message',
          id: 'a1',
          parentId: 'u1',
          timestamp: '2026-12-15T10:00:02.000Z',
          message: {
            role: 'assistant',
            provider: 'anthropic',
            model: 'claude-sonnet-4-6',
            stopReason: 'toolUse',
            content: [
              { type: 'text', text: 'Let me read a.ts' },
              { type: 'toolCall', id: 'call_pi_1', name: 'read', arguments: { path: 'a.ts' } },
            ],
            usage: {
              input: 500,
              cacheRead: 3000,
              output: 50,
              totalTokens: 3550,
            },
          },
        },
      ]);

      const { events } = parsePiSessionJsonl(content, '/tmp/pi-order-1.jsonl');
      const noteIndex = events.findIndex((e) => e.kind === 'assistant_note');
      const actionIndex = events.findIndex((e) => e.kind === 'action_started');

      expect(noteIndex).toBeGreaterThan(-1);
      expect(actionIndex).toBeGreaterThan(noteIndex);
      const note = events[noteIndex] as AssistantNoteFact;
      const action = events[actionIndex] as ActionStartedFact;
      expect(note.toolCallCount).toBe(1);
      expect(action.parentId).toBe(note.id);
    });
  });

  describe('Copilot & DSH parsers', () => {
    it('avoids double-counting cached_tokens in OpenAI/Responses usage, populates cache split fields, and emits assistant_note before action_started in Copilot', () => {
      const content = toJsonl([
        {
          type: 'session.start',
          timestamp: '2026-12-15T10:00:00.000Z',
          data: { sessionId: 'copilot-norm-1', context: { cwd: '/work/demo' } },
        },
        {
          type: 'user.message',
          timestamp: '2026-12-15T10:00:01.000Z',
          data: { content: 'Inspect repo' },
        },
        {
          type: 'assistant.message',
          timestamp: '2026-12-15T10:00:02.000Z',
          data: {
            model: 'gpt-5',
            content: 'Checking file',
            stopReason: 'tool_use',
            usage: {
              prompt_tokens: 10000,
              completion_tokens: 200,
              prompt_tokens_details: { cached_tokens: 8200 },
            },
            toolRequests: [
              { toolCallId: 'cop-call-1', name: 'view', arguments: { path: 'README.md' } },
            ],
          },
        },
        {
          type: 'assistant.message',
          timestamp: '2026-12-15T10:00:03.000Z',
          data: {
            model: 'gpt-5',
            content: 'Responses API format',
            usage: {
              input_tokens: 6000,
              output_tokens: 150,
              input_tokens_details: { cached_tokens: 4500 },
            },
          },
        },
        {
          type: 'assistant.message',
          timestamp: '2026-12-15T10:00:04.000Z',
          data: {
            model: 'gpt-5',
            content: 'No cache telemetry',
            usage: {
              prompt_tokens: 500,
              completion_tokens: 50,
            },
          },
        },
      ]);

      const { events } = parseCopilotSession(content, '/tmp/copilot-norm-1.jsonl');
      const notes = events.filter((e): e is AssistantNoteFact => e.kind === 'assistant_note');

      expect(notes).toHaveLength(3);
      // 1) OpenAI Chat Completions: prompt_tokens already includes cached_tokens -> 10000 + 200 = 10200 (not 18400)
      expect(notes[0]?.totalTokens).toBe(10200);
      expect(notes[0]?.uncachedInputTokens).toBe(1800);
      expect(notes[0]?.cacheReadTokens).toBe(8200);
      expect(notes[0]?.toolCallCount).toBe(1);

      // 2) OpenAI Responses API: input_tokens + input_tokens_details.cached_tokens -> 6000 + 150 = 6150 (not 10650)
      expect(notes[1]?.totalTokens).toBe(6150);
      expect(notes[1]?.uncachedInputTokens).toBe(1500);
      expect(notes[1]?.cacheReadTokens).toBe(4500);

      // 3) No cache telemetry fields -> uncachedInputTokens / cacheReadTokens omitted
      expect(notes[2]?.totalTokens).toBe(550);
      expect(notes[2]?.uncachedInputTokens).toBeUndefined();
      expect(notes[2]?.cacheReadTokens).toBeUndefined();

      const firstNoteIdx = events.findIndex((e) => e.kind === 'assistant_note');
      const firstActionIdx = events.findIndex((e) => e.kind === 'action_started');
      expect(firstNoteIdx).toBeGreaterThan(-1);
      expect(firstActionIdx).toBeGreaterThan(firstNoteIdx);
    });

    it('avoids double-counting DeepSeek prompt_cache_hit_tokens / cached_tokens in DSH and populates cache split fields', () => {
      const content = toJsonl([
        {
          id: 'dsh-norm-1',
          createdAt: '2026-12-15T10:00:00.000Z',
          cwd: '/work/demo',
          model: 'deepseek-chat',
        },
        {
          type: 'user/message',
          seq: 1,
          time: '2026-12-15T10:00:01.000Z',
          data: { text: 'Analyze logs' },
        },
        {
          type: 'assistant/message',
          seq: 2,
          time: '2026-12-15T10:00:02.000Z',
          data: {
            text: 'Running tool',
            model: 'deepseek-chat',
            usage: {
              prompt_tokens: 50000,
              completion_tokens: 300,
              prompt_cache_hit_tokens: 45000,
              prompt_cache_miss_tokens: 5000,
            },
            tool_calls: [{ id: 'dsh-call-1', name: 'bash', arguments: { command: 'ls' } }],
          },
        },
        {
          type: 'assistant/message',
          seq: 3,
          time: '2026-12-15T10:00:03.000Z',
          data: {
            text: 'Anthropic schema fallback',
            model: 'claude-sonnet-4-6',
            usage: {
              input_tokens: 400,
              cache_read_input_tokens: 3600,
              cache_creation_input_tokens: 250,
              output_tokens: 80,
            },
          },
        },
        {
          type: 'assistant/message',
          seq: 4,
          time: '2026-12-15T10:00:04.000Z',
          data: {
            text: 'Plain usage without cache fields',
            model: 'deepseek-chat',
            usage: {
              prompt_tokens: 900,
              completion_tokens: 100,
            },
          },
        },
      ]);

      const { events } = parseDshSession(content, '/tmp/dsh-norm-1.jsonl');
      const notes = events.filter((e): e is AssistantNoteFact => e.kind === 'assistant_note');

      expect(notes).toHaveLength(3);
      // 1) DeepSeek: 50000 + 300 = 50300 (NOT 95300)
      expect(notes[0]?.totalTokens).toBe(50300);
      expect(notes[0]?.uncachedInputTokens).toBe(5000);
      expect(notes[0]?.cacheReadTokens).toBe(45000);
      expect(notes[0]?.toolCallCount).toBe(1);

      // 2) Anthropic additive schema: 400 + 3600 + 250 + 80 = 4330
      expect(notes[1]?.totalTokens).toBe(4330);
      expect(notes[1]?.uncachedInputTokens).toBe(650);
      expect(notes[1]?.cacheReadTokens).toBe(3600);
      expect(notes[1]?.cacheWriteTokens).toBe(250);

      // 3) No cache telemetry
      expect(notes[2]?.totalTokens).toBe(1000);
      expect(notes[2]?.uncachedInputTokens).toBeUndefined();
      expect(notes[2]?.cacheReadTokens).toBeUndefined();

      const firstNoteIdx = events.findIndex((e) => e.kind === 'assistant_note');
      const firstActionIdx = events.findIndex((e) => e.kind === 'action_started');
      expect(firstNoteIdx).toBeGreaterThan(-1);
      expect(firstActionIdx).toBeGreaterThan(firstNoteIdx);
    });
  });
});
