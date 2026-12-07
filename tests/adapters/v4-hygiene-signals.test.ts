import { describe, expect, it } from 'vitest';

import { parseAntigravityTranscript } from '../../src/adapters/antigravity/parser.js';
import { parseClaudeSessionJsonl } from '../../src/adapters/claude-code/parser.js';
import { parseCodexRolloutJsonl } from '../../src/adapters/codex/parser.js';
import { parsePiSessionJsonl } from '../../src/adapters/pi-jsonl/parser.js';
import type { AssistantNoteFact, UserPromptFact } from '../../src/domain/types.js';

function toJsonl(rows: readonly Record<string, unknown>[]): string {
  return `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`;
}

describe('V4 Session Hygiene Signal Extraction across all 4 host adapters', () => {
  describe('Antigravity adapter', () => {
    it('extracts UserPromptFact.imageCount from USER_INPUT media attachments and ignores non-image media', () => {
      const content = toJsonl([
        {
          step_index: 1,
          source: 'USER_EXPLICIT',
          type: 'USER_INPUT',
          status: 'DONE',
          created_at: '2026-12-07T02:00:00Z',
          content: 'Inspect these screenshots',
          media: [
            { mime_type: 'image/png', uri: 'file:///tmp/a.png' },
            { uri: 'file:///tmp/b.WEBP' },
            { uri: 'media://inline-blob-1', inline_data: 'abc' },
            { mime_type: 'application/pdf', uri: 'file:///tmp/spec.pdf' },
            { uri: 'file:///tmp/recording.mp4' },
          ],
        },
        {
          step_index: 2,
          source: 'USER_EXPLICIT',
          type: 'USER_INPUT',
          status: 'DONE',
          created_at: '2026-12-07T02:01:00Z',
          content: '',
          media: [{ mime_type: 'image/jpeg', uri: 'file:///tmp/only-img.jpg' }],
        },
        {
          step_index: 3,
          source: 'USER_EXPLICIT',
          type: 'USER_INPUT',
          status: 'DONE',
          created_at: '2026-12-07T02:02:00Z',
          content: 'Plain text prompt',
        },
      ]);

      const { events } = parseAntigravityTranscript(content, {
        sessionId: 'agy-img-1',
        cwd: '/work/demo',
      });
      const prompts = events.filter((e): e is UserPromptFact => e.kind === 'user_prompt');
      expect(prompts).toHaveLength(3);
      expect(prompts[0]?.imageCount).toBe(3);
      expect(prompts[0]?.text).toBe('Inspect these screenshots');
      expect(prompts[1]?.imageCount).toBe(1);
      expect(prompts[2]?.imageCount).toBeUndefined();
    });

    it('extracts uncachedInputTokens, explicit 0 cacheReadTokens, and cacheWriteTokens while preserving totalTokens/outputTokens', () => {
      const content = toJsonl([
        {
          step_index: 1,
          source: 'USER_EXPLICIT',
          type: 'USER_INPUT',
          status: 'DONE',
          created_at: '2026-12-07T02:00:00Z',
          content: 'Turn 1',
        },
        {
          step_index: 2,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          created_at: '2026-12-07T02:00:02Z',
          content: 'Cold start response',
          model: 'gemini-4-pro',
          input_tokens: 1800,
          cache_read_tokens: 0,
          output_tokens: 120,
        },
        {
          step_index: 3,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          created_at: '2026-12-07T02:00:05Z',
          content: 'Warm cache response',
          model: 'gemini-4-pro',
          input_tokens: 400,
          cache_read_tokens: 3600,
          cache_creation_input_tokens: 250,
          output_tokens: 80,
        },
        {
          step_index: 4,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          created_at: '2026-12-07T02:00:08Z',
          content: 'Output only telemetry',
          model: 'gemini-4-pro',
          output_tokens: 50,
        },
      ]);

      const { events } = parseAntigravityTranscript(content, {
        sessionId: 'agy-tok-1',
        cwd: '/work/demo',
      });
      const notes = events.filter((e): e is AssistantNoteFact => e.kind === 'assistant_note');
      expect(notes).toHaveLength(3);

      expect(notes[0]?.outputTokens).toBe(120);
      expect(notes[0]?.totalTokens).toBe(1920);
      expect(notes[0]?.uncachedInputTokens).toBe(1800);
      expect(notes[0]?.cacheReadTokens).toBe(0);
      expect(notes[0]?.cacheWriteTokens).toBeUndefined();

      expect(notes[1]?.outputTokens).toBe(80);
      expect(notes[1]?.totalTokens).toBe(4080);
      expect(notes[1]?.uncachedInputTokens).toBe(650);
      expect(notes[1]?.cacheReadTokens).toBe(3600);
      expect(notes[1]?.cacheWriteTokens).toBe(250);

      expect(notes[2]?.outputTokens).toBe(50);
      expect(notes[2]?.totalTokens).toBe(50);
      expect(notes[2]?.uncachedInputTokens).toBeUndefined();
      expect(notes[2]?.cacheReadTokens).toBeUndefined();
      expect(notes[2]?.cacheWriteTokens).toBeUndefined();
    });
  });

  describe('Claude Code adapter', () => {
    it('extracts UserPromptFact.imageCount from user content image blocks and AssistantNoteFact cache telemetry', () => {
      const content = toJsonl([
        {
          type: 'user',
          sessionId: 'claude-v4-1',
          cwd: '/work/demo',
          timestamp: '2026-12-07T02:00:00Z',
          message: {
            role: 'user',
            content: [
              { type: 'text', text: 'Check these 2 images' },
              { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'x' } },
              { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'y' } },
            ],
          },
        },
        {
          type: 'assistant',
          sessionId: 'claude-v4-1',
          timestamp: '2026-12-07T02:00:02Z',
          message: {
            id: 'msg_1',
            model: 'claude-sonnet-4-5',
            stop_reason: 'tool_use',
            content: [
              { type: 'tool_use', id: 'toolu_1', name: 'Read', input: { file_path: '/work/demo/a.ts' } },
            ],
            usage: {
              input_tokens: 300,
              cache_creation_input_tokens: 1200,
              cache_read_input_tokens: 0,
              output_tokens: 90,
            },
          },
        },
        {
          type: 'user',
          sessionId: 'claude-v4-1',
          timestamp: '2026-12-07T02:00:03Z',
          message: {
            role: 'user',
            content: [
              {
                type: 'tool_result',
                tool_use_id: 'toolu_1',
                content: [{ type: 'image', source: { type: 'base64', data: 'tool-img' } }],
              },
            ],
          },
        },
        {
          type: 'assistant',
          sessionId: 'claude-v4-1',
          timestamp: '2026-12-07T02:00:05Z',
          message: {
            id: 'msg_2',
            model: 'claude-sonnet-4-5',
            stop_reason: 'end_turn',
            content: [{ type: 'text', text: 'Done' }],
            usage: {
              input_tokens: 100,
              cache_read_input_tokens: 5000,
              output_tokens: 45,
            },
          },
        },
      ]);

      const { events } = parseClaudeSessionJsonl(content, '/tmp/claude-v4-1.jsonl');
      const prompts = events.filter((e): e is UserPromptFact => e.kind === 'user_prompt');
      expect(prompts).toHaveLength(1);
      expect(prompts[0]?.imageCount).toBe(2);

      const notes = events.filter((e): e is AssistantNoteFact => e.kind === 'assistant_note');
      expect(notes).toHaveLength(2);

      expect(notes[0]?.outputTokens).toBe(90);
      expect(notes[0]?.totalTokens).toBe(1590);
      expect(notes[0]?.uncachedInputTokens).toBe(1500);
      expect(notes[0]?.cacheReadTokens).toBe(0);
      expect(notes[0]?.cacheWriteTokens).toBe(1200);

      expect(notes[1]?.outputTokens).toBe(45);
      expect(notes[1]?.totalTokens).toBe(5145);
      expect(notes[1]?.uncachedInputTokens).toBe(100);
      expect(notes[1]?.cacheReadTokens).toBe(5000);
      expect(notes[1]?.cacheWriteTokens).toBeUndefined();
    });
  });

  describe('Codex adapter', () => {
    it('extracts imageCount, uncachedInputTokens (subtracting cached_input_tokens), cacheReadTokens, and modelContextWindow', () => {
      const content = toJsonl([
        {
          timestamp: '2026-12-07T02:00:00.000Z',
          type: 'session_meta',
          payload: { id: 'codex-v4-1', cwd: '/work/demo' },
        },
        {
          timestamp: '2026-12-07T02:00:01.000Z',
          type: 'turn_context',
          payload: { model: 'gpt-5-codex', cwd: '/work/demo' },
        },
        // Turn 1: response_item user message with input_image + token_count arriving AFTER agent_message
        {
          timestamp: '2026-12-07T02:00:02.000Z',
          type: 'response_item',
          payload: {
            type: 'message',
            role: 'user',
            content: [
              { type: 'input_text', text: 'Look at this UI' },
              { type: 'input_image', image_url: 'data:image/png;base64,aaa' },
              { type: 'image', image_url: 'data:image/png;base64,bbb' },
            ],
          },
        },
        {
          timestamp: '2026-12-07T02:00:03.000Z',
          type: 'event_msg',
          payload: { type: 'agent_message', message: 'Reviewed the UI.' },
        },
        {
          timestamp: '2026-12-07T02:00:03.100Z',
          type: 'event_msg',
          payload: {
            type: 'token_count',
            info: {
              model_context_window: 258400,
              last_token_usage: {
                input_tokens: 10000,
                cached_input_tokens: 8200,
                output_tokens: 300,
                total_tokens: 10300,
              },
            },
          },
        },
        // Turn 2: event_msg user_message followed by response_item carrying input_image, and token_count BEFORE agent_message
        {
          timestamp: '2026-12-07T02:00:05.000Z',
          type: 'event_msg',
          payload: { type: 'user_message', message: 'Follow-up screenshot' },
        },
        {
          timestamp: '2026-12-07T02:00:05.050Z',
          type: 'response_item',
          payload: {
            type: 'message',
            role: 'user',
            content: [
              { type: 'input_text', text: 'Follow-up screenshot' },
              { type: 'input_image', image_url: 'data:image/png;base64,ccc' },
            ],
          },
        },
        {
          timestamp: '2026-12-07T02:00:06.000Z',
          type: 'event_msg',
          payload: {
            type: 'token_count',
            info: {
              model_context_window: 258400,
              last_token_usage: {
                input_tokens: 1200,
                cached_input_tokens: 2000, // clamped to input_tokens
                output_tokens: 100,
                total_tokens: 1300,
              },
            },
          },
        },
        {
          timestamp: '2026-12-07T02:00:06.200Z',
          type: 'event_msg',
          payload: { type: 'agent_message', message: 'All fixed.' },
        },
      ]);

      const { events } = parseCodexRolloutJsonl(content, '/tmp/codex-v4-1.jsonl');
      const prompts = events.filter((e): e is UserPromptFact => e.kind === 'user_prompt');
      expect(prompts).toHaveLength(2);
      expect(prompts[0]?.imageCount).toBe(2);
      expect(prompts[1]?.imageCount).toBe(1);

      const notes = events.filter((e): e is AssistantNoteFact => e.kind === 'assistant_note');
      expect(notes).toHaveLength(2);

      expect(notes[0]?.outputTokens).toBe(300);
      expect(notes[0]?.totalTokens).toBe(10300);
      expect(notes[0]?.cacheReadTokens).toBe(8200);
      expect(notes[0]?.uncachedInputTokens).toBe(1800);
      expect(notes[0]?.modelContextWindow).toBe(258400);

      expect(notes[1]?.outputTokens).toBe(100);
      expect(notes[1]?.totalTokens).toBe(1300);
      expect(notes[1]?.cacheReadTokens).toBe(1200);
      expect(notes[1]?.uncachedInputTokens).toBe(0);
      expect(notes[1]?.modelContextWindow).toBe(258400);
    });
  });

  describe('Pi JSONL adapter', () => {
    it('extracts UserPromptFact.imageCount and AssistantNoteFact cache telemetry from message.usage', () => {
      const content = toJsonl([
        {
          type: 'session',
          version: 3,
          id: 'pi-v4-1',
          timestamp: '2026-12-07T02:00:00.000Z',
          cwd: '/work/demo',
        },
        {
          type: 'message',
          id: 'u1',
          parentId: null,
          timestamp: '2026-12-07T02:00:01.000Z',
          message: {
            role: 'user',
            content: [
              { type: 'text', text: 'Analyze chart' },
              { type: 'image', data: 'png-bytes', mimeType: 'image/png' },
            ],
          },
        },
        {
          type: 'message',
          id: 'a1',
          parentId: 'u1',
          timestamp: '2026-12-07T02:00:02.000Z',
          message: {
            role: 'assistant',
            model: 'claude-sonnet-4-5',
            provider: 'anthropic',
            stopReason: 'stop',
            content: [{ type: 'text', text: 'Chart analyzed.' }],
            usage: {
              input: 500,
              output: 140,
              cacheRead: 3200,
              cacheWrite: 800,
              totalTokens: 4640,
            },
          },
        },
        {
          type: 'message',
          id: 'u2',
          parentId: 'a1',
          timestamp: '2026-12-07T02:00:03.000Z',
          message: {
            role: 'user',
            content: [{ type: 'text', text: 'Next step' }],
          },
        },
        {
          type: 'message',
          id: 'a2',
          parentId: 'u2',
          timestamp: '2026-12-07T02:00:04.000Z',
          message: {
            role: 'assistant',
            model: 'claude-sonnet-4-5',
            provider: 'anthropic',
            stopReason: 'stop',
            content: [{ type: 'text', text: 'Done.' }],
            usage: {
              input: 900,
              output: 60,
              totalTokens: 960,
            },
          },
        },
      ]);

      const { events } = parsePiSessionJsonl(content, '/tmp/pi-v4-1.jsonl');
      const prompts = events.filter((e): e is UserPromptFact => e.kind === 'user_prompt');
      expect(prompts).toHaveLength(2);
      expect(prompts[0]?.imageCount).toBe(1);
      expect(prompts[1]?.imageCount).toBeUndefined();

      const notes = events.filter((e): e is AssistantNoteFact => e.kind === 'assistant_note');
      expect(notes).toHaveLength(2);

      expect(notes[0]?.outputTokens).toBe(140);
      expect(notes[0]?.totalTokens).toBe(4640);
      expect(notes[0]?.uncachedInputTokens).toBe(1300);
      expect(notes[0]?.cacheReadTokens).toBe(3200);
      expect(notes[0]?.cacheWriteTokens).toBe(800);

      expect(notes[1]?.outputTokens).toBe(60);
      expect(notes[1]?.totalTokens).toBe(960);
      expect(notes[1]?.uncachedInputTokens).toBe(900);
      expect(notes[1]?.cacheReadTokens).toBe(0);
      expect(notes[1]?.cacheWriteTokens).toBeUndefined();
    });
  });
});
