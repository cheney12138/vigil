import { appendFile, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { parseAntigravityTranscript } from '../../src/adapters/antigravity/parser.js';
import { parseClaudeSessionJsonl } from '../../src/adapters/claude-code/parser.js';
import { parseCodexRolloutJsonl } from '../../src/adapters/codex/parser.js';
import { PiLiveTailer } from '../../src/adapters/pi-jsonl/live-tailer.js';
import { parsePiSessionJsonl } from '../../src/adapters/pi-jsonl/parser.js';
import type {
  AssistantNoteFact,
  CompactionFact,
  UserPromptFact,
} from '../../src/domain/types.js';
import type { LiveFactsBatch } from '../../src/ports/live.js';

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

    it('emits timestampAnchor="start", thinkingLength, and modelContextWindow on PLANNER_RESPONSE notes (error, progress, stop)', () => {
      const content = toJsonl([
        {
          step_index: 1,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          created_at: '2026-12-07T02:00:01Z',
          model: 'gemini-4-pro',
          thinking: '  deep reasoning step  ',
          content: 'Running tool check',
          tool_calls: [{ id: 'tc-1', name: 'read_file', arguments_json: '{"Path":"/work/demo/a.ts"}' }],
        },
        {
          step_index: 2,
          source: 'MODEL',
          type: 'GENERIC',
          status: 'DONE',
          created_at: '2026-12-07T02:00:02Z',
          content: 'ok',
        },
        {
          step_index: 3,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          status: 'ERROR',
          created_at: '2026-12-07T02:00:03Z',
          model: 'gemini-4-pro',
          thinking: 'retry reasoning',
          context_window: 500000,
          content: 'Partial output',
          error: 'rate limited',
        },
        {
          step_index: 4,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          created_at: '2026-12-07T02:00:04Z',
          model: 'gemini-4-flash',
          model_context_window: 256000,
          thinking: '   ',
          content: 'Final summary',
        },
      ]);

      const { events } = parseAntigravityTranscript(content, {
        sessionId: 'agy-planner-hygiene',
        cwd: '/work/demo',
        resolveModelContextWindow: (model) => (model === 'gemini-4-pro' ? 1_000_000 : undefined),
      });
      const notes = events.filter((e): e is AssistantNoteFact => e.kind === 'assistant_note');
      expect(notes).toHaveLength(3);

      // progressNote: resolved via resolveModelContextWindow
      expect(notes[0]?.stopReason).toBe('tool_use');
      expect(notes[0]?.timestampAnchor).toBe('start');
      expect(notes[0]?.thinkingLength).toBe('deep reasoning step'.length);
      expect(notes[0]?.modelContextWindow).toBe(1_000_000);

      // errorNote: explicit context_window overrides resolver
      expect(notes[1]?.stopReason).toBe('error');
      expect(notes[1]?.timestampAnchor).toBe('start');
      expect(notes[1]?.thinkingLength).toBe('retry reasoning'.length);
      expect(notes[1]?.modelContextWindow).toBe(500_000);

      // final note: explicit model_context_window, whitespace thinking omitted
      expect(notes[2]?.stopReason).toBe('stop');
      expect(notes[2]?.timestampAnchor).toBe('start');
      expect(notes[2]?.thinkingLength).toBeUndefined();
      expect(notes[2]?.modelContextWindow).toBe(256_000);
    });

    it('defaults 1M native models to AGY 512K harness cap, keeps smaller models untouched, and auto-expands to native 1M once observed prompt tokens exceed 512K', () => {
      const content = toJsonl([
        {
          step_index: 1,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          created_at: '2026-12-07T02:00:01Z',
          model: 'gemini-4-neon-high',
          input_tokens: 3_300,
          cache_read_tokens: 210_000,
          output_tokens: 100,
          content: 'Within 512K harness cap',
        },
        {
          step_index: 2,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          created_at: '2026-12-07T02:00:05Z',
          model: 'claude-sonnet-4-5',
          input_tokens: 2_000,
          cache_read_tokens: 80_000,
          output_tokens: 100,
          content: 'Native 200K model should not be inflated to 512K',
        },
        {
          step_index: 3,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          created_at: '2026-12-07T02:00:10Z',
          model: 'gemini-4-neon-high',
          input_tokens: 4_000,
          cache_read_tokens: 540_000,
          output_tokens: 120,
          content: 'Exceeded 512K cap -> lift back to native 1M',
        },
        {
          step_index: 4,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          created_at: '2026-12-07T02:00:15Z',
          model: 'gemini-4-neon-high',
          input_tokens: 1_000,
          cache_read_tokens: 45_000,
          output_tokens: 80,
          content: 'After compaction in lifted session -> stays at native 1M',
        },
      ]);

      const { events } = parseAntigravityTranscript(content, {
        sessionId: 'agy-512k-adaptive',
        cwd: '/work/demo',
      });
      const notes = events.filter((e): e is AssistantNoteFact => e.kind === 'assistant_note');
      expect(notes).toHaveLength(4);
      expect(notes[0]?.modelContextWindow).toBe(512_000);
      expect(notes[1]?.modelContextWindow).toBeUndefined();
      expect(notes[2]?.modelContextWindow).toBe(1_000_000);
      expect(notes[3]?.modelContextWindow).toBe(1_000_000);
    });

    it('derives CHECKPOINT tokensBefore from input_tokens + cache_read_tokens when tokens_before is absent, and prefers explicit tokens_before', () => {
      const content = toJsonl([
        {
          step_index: 1,
          source: 'SYSTEM',
          type: 'CHECKPOINT',
          status: 'DONE',
          created_at: '2026-12-07T02:00:00Z',
          content: 'Derived compaction',
          input_tokens: 1200,
          cache_read_tokens: 48000,
        },
        {
          step_index: 2,
          source: 'SYSTEM',
          type: 'CHECKPOINT',
          status: 'DONE',
          created_at: '2026-12-07T02:01:00Z',
          content: 'Explicit compaction',
          tokens_before: 75000,
          input_tokens: 100,
          cache_read_tokens: 200,
        },
        {
          step_index: 3,
          source: 'SYSTEM',
          type: 'CHECKPOINT',
          status: 'DONE',
          created_at: '2026-12-07T02:02:00Z',
          content: 'Zero usage compaction',
          input_tokens: 0,
          cache_read_tokens: 0,
        },
      ]);

      const { events } = parseAntigravityTranscript(content, {
        sessionId: 'agy-ckpt-1',
        cwd: '/work/demo',
      });
      const compactions = events.filter((e): e is CompactionFact => e.kind === 'compaction');
      expect(compactions).toHaveLength(3);
      expect(compactions[0]?.tokensBefore).toBe(49200);
      expect(compactions[1]?.tokensBefore).toBe(75000);
      expect(compactions[2]?.tokensBefore).toBeUndefined();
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

    it('populates AssistantNoteFact.modelContextWindow via resolveModelContextWindow(model, provider) and prefers explicit message field', () => {
      const content = toJsonl([
        {
          type: 'session',
          version: 3,
          id: 'pi-ctx-1',
          timestamp: '2026-12-07T02:00:00.000Z',
          cwd: '/work/demo',
        },
        {
          type: 'message',
          id: 'u1',
          parentId: null,
          timestamp: '2026-12-07T02:00:01.000Z',
          message: { role: 'user', content: [{ type: 'text', text: 'Hi' }] },
        },
        {
          type: 'message',
          id: 'a1',
          parentId: 'u1',
          timestamp: '2026-12-07T02:00:02.000Z',
          message: {
            role: 'assistant',
            provider: 'custom-openai',
            model: 'gpt-5-mini',
            stopReason: 'stop',
            content: [{ type: 'text', text: 'Resolved via callback' }],
          },
        },
        {
          type: 'message',
          id: 'a2',
          parentId: 'a1',
          timestamp: '2026-12-07T02:00:03.000Z',
          message: {
            role: 'assistant',
            provider: 'custom-openai',
            model: 'gpt-5-mini',
            contextWindow: 300000,
            stopReason: 'stop',
            content: [{ type: 'text', text: 'Explicit overrides callback' }],
          },
        },
      ]);

      const { events } = parsePiSessionJsonl(content, '/tmp/pi-ctx-1.jsonl', {
        resolveModelContextWindow: (model, provider) =>
          provider === 'custom-openai' && model === 'gpt-5-mini' ? 128000 : undefined,
      });
      const notes = events.filter((e): e is AssistantNoteFact => e.kind === 'assistant_note');
      expect(notes).toHaveLength(2);
      expect(notes[0]?.modelContextWindow).toBe(128000);
      expect(notes[1]?.modelContextWindow).toBe(300000);
    });
  });

  describe('PiLiveTailer models.json contextWindow integration', () => {
    const tempDirs: string[] = [];

    afterEach(async () => {
      while (tempDirs.length > 0) {
        const dir = tempDirs.pop();
        if (dir !== undefined) {
          await rm(dir, { recursive: true, force: true });
        }
      }
    });

    it('reads custom contextWindow from models.json (provider-scoped & model-only fallback) on initial replay and incremental append', async () => {
      const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'vigil-pi-models-'));
      tempDirs.push(tempRoot);
      const sessionsRoot = path.join(tempRoot, 'sessions');
      const sessionFile = path.join(tempRoot, 'live-session.jsonl');
      const modelsJsonPath = path.join(tempRoot, 'models.json');

      await writeFile(
        modelsJsonPath,
        JSON.stringify({
          providers: {
            anthropic: {
              apiKey: 'secret-should-never-leak',
              models: [{ id: 'shared-model', contextWindow: 200000 }],
            },
            'Custom-Provider': {
              apiKey: 'another-secret',
              models: [
                { id: 'Shared-Model', contextWindow: 1048576 },
                { id: 'Fallback-Only', contextWindow: 65536 },
              ],
            },
          },
        }),
        'utf8',
      );

      await writeFile(
        sessionFile,
        toJsonl([
          {
            type: 'session',
            version: 3,
            id: 'pi-live-ctx',
            timestamp: '2026-12-07T02:00:00.000Z',
            cwd: '/work/demo',
          },
          {
            type: 'message',
            id: 'u1',
            parentId: null,
            timestamp: '2026-12-07T02:00:01.000Z',
            message: { role: 'user', content: [{ type: 'text', text: 'Start' }] },
          },
          {
            type: 'message',
            id: 'a1',
            parentId: 'u1',
            timestamp: '2026-12-07T02:00:02.000Z',
            message: {
              role: 'assistant',
              provider: 'custom-provider',
              model: 'shared-model',
              stopReason: 'stop',
              content: [{ type: 'text', text: 'Provider-scoped match' }],
            },
          },
        ]),
        'utf8',
      );

      const batches: LiveFactsBatch[] = [];
      const tailer = new PiLiveTailer({
        sessionsRoot,
        modelsJsonPath,
        pollIntervalMs: 25,
      });

      try {
        await tailer.start((batch) => {
          batches.push(batch);
        });
        await tailer.watchFile(sessionFile);

        const initialNotes = batches
          .flatMap((b) => b.events)
          .filter((e): e is AssistantNoteFact => e.kind === 'assistant_note');
        expect(initialNotes).toHaveLength(1);
        expect(initialNotes[0]?.modelContextWindow).toBe(1048576);

        // Append an incremental line that matches via model-only fallback (unknown provider)
        await appendFile(
          sessionFile,
          toJsonl([
            {
              type: 'message',
              id: 'a2',
              parentId: 'a1',
              timestamp: '2026-12-07T02:00:03.000Z',
              message: {
                role: 'assistant',
                provider: 'other-provider',
                model: 'fallback-only',
                stopReason: 'stop',
                content: [{ type: 'text', text: 'Model-only fallback match' }],
              },
            },
          ]),
          'utf8',
        );

        await new Promise<void>((resolve) => {
          const deadline = Date.now() + 2000;
          const check = (): void => {
            const notes = batches
              .flatMap((b) => b.events)
              .filter((e): e is AssistantNoteFact => e.kind === 'assistant_note');
            if (notes.length >= 2 || Date.now() >= deadline) {
              resolve();
              return;
            }
            setTimeout(check, 20);
          };
          check();
        });

        const allNotes = batches
          .flatMap((b) => b.events)
          .filter((e): e is AssistantNoteFact => e.kind === 'assistant_note');
        expect(allNotes).toHaveLength(2);
        expect(allNotes[1]?.modelContextWindow).toBe(65536);
      } finally {
        await tailer.stop();
      }
    });

    it('matches routed model prefixes (e.g. catpaw-cli/deepseek-v4.1-flash) against provider-scoped and global bare IDs in models.json', async () => {
      const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'vigil-pi-models-routed-'));
      tempDirs.push(tempRoot);
      const sessionsRoot = path.join(tempRoot, 'sessions');
      const sessionFile = path.join(tempRoot, 'routed-session.jsonl');
      const modelsJsonPath = path.join(tempRoot, 'models.json');

      await writeFile(
        modelsJsonPath,
        JSON.stringify({
          providers: {
            catboss: {
              models: [{ id: 'friday-personal/deepseek-v4.1-flash', contextWindow: 1048576 }],
            },
          },
        }),
        'utf8',
      );

      await writeFile(
        sessionFile,
        toJsonl([
          {
            type: 'session',
            version: 3,
            id: 'pi-routed-ctx',
            timestamp: '2026-12-08T13:20:00.000Z',
            cwd: '/work/exp-strategy-dashboard',
          },
          {
            type: 'message',
            id: 'u1',
            parentId: null,
            timestamp: '2026-12-08T13:20:01.000Z',
            message: { role: 'user', content: [{ type: 'text', text: 'check' }] },
          },
          {
            type: 'message',
            id: 'a1',
            parentId: 'u1',
            timestamp: '2026-12-08T13:20:02.000Z',
            message: {
              role: 'assistant',
              provider: 'catboss',
              model: 'catpaw-cli/deepseek-v4.1-flash',
              stopReason: 'stop',
              usage: { input: 257, output: 837, cacheRead: 125312, totalTokens: 126406 },
              content: [{ type: 'text', text: 'ok' }],
            },
          },
        ]),
        'utf8',
      );

      const batches: LiveFactsBatch[] = [];
      const tailer = new PiLiveTailer({
        sessionsRoot,
        modelsJsonPath,
        pollIntervalMs: 25,
      });

      try {
        await tailer.start((batch) => {
          batches.push(batch);
        });
        await tailer.watchFile(sessionFile);

        const notes = batches
          .flatMap((b) => b.events)
          .filter((e): e is AssistantNoteFact => e.kind === 'assistant_note');
        expect(notes).toHaveLength(1);
        expect(notes[0]?.modelContextWindow).toBe(1048576);
      } finally {
        await tailer.stop();
      }
    });
  });
});
