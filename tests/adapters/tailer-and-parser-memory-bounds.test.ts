import { mkdtempSync, rmSync, writeFileSync, mkdirSync, utimesSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';

import { afterEach, describe, expect, it } from 'vitest';

import type { LiveFactsBatch } from '../../src/ports/live.js';
import {
  DEFAULT_INITIAL_REPLAY_TAIL_BYTES,
  DEFAULT_MAX_INITIAL_REPLAY_BYTES,
  readFileLinesChunked,
  readLeadingLines,
  resolveInitialReplayOffset,
} from '../../src/adapters/shared/chunked-file-reader.js';
import { AntigravityLiveTailer } from '../../src/adapters/antigravity/live-tailer.js';
import { AntigravityTranscriptParser } from '../../src/adapters/antigravity/parser.js';
import { ClaudeCodeLiveTailer } from '../../src/adapters/claude-code/live-tailer.js';
import { ClaudeCodeSessionParser } from '../../src/adapters/claude-code/parser.js';
import { CodexLiveTailer } from '../../src/adapters/codex/live-tailer.js';
import { CodexRolloutParser } from '../../src/adapters/codex/parser.js';
import { CopilotSessionParser } from '../../src/adapters/copilot/parser.js';
import { DshLiveTailer } from '../../src/adapters/dsh/live-tailer.js';
import { DshSessionParser } from '../../src/adapters/dsh/parser.js';
import { WorkBuddySessionParser } from '../../src/adapters/workbuddy/parser.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('chunked-file-reader tail-window helpers', () => {
  it('resolveInitialReplayOffset returns 0 for small/boundary files and fileSize-2MB for 10MB', () => {
    expect(resolveInitialReplayOffset(0)).toBe(0);
    expect(resolveInitialReplayOffset(-100)).toBe(0);
    expect(resolveInitialReplayOffset(Number.NaN)).toBe(0);
    expect(resolveInitialReplayOffset(1024)).toBe(0);
    expect(resolveInitialReplayOffset(DEFAULT_MAX_INITIAL_REPLAY_BYTES)).toBe(0);

    const tenMb = 10 * 1024 * 1024;
    expect(resolveInitialReplayOffset(tenMb)).toBe(tenMb - DEFAULT_INITIAL_REPLAY_TAIL_BYTES);
    expect(resolveInitialReplayOffset(tenMb, 4 * 1024 * 1024, 1 * 1024 * 1024)).toBe(
      tenMb - 1 * 1024 * 1024,
    );
  });

  it('readFileLinesChunked discards the first partial line when startOffset > 0 and preserves UTF-8', async () => {
    const dir = makeTempDir('vigil-chunked-');
    const file = path.join(dir, 'sample.jsonl');
    writeFileSync(file, 'line-one-prefix-中文\nsecond-line-你好\nthird-line-世界\n', 'utf8');

    const lines: string[] = [];
    const res = await readFileLinesChunked(file, (line) => lines.push(line), {
      startOffset: 6,
      discardPartialFirstLine: true,
    });

    expect(lines).toEqual(['second-line-你好', 'third-line-世界']);
    expect(res.nextOffset).toBe(Buffer.byteLength('line-one-prefix-中文\nsecond-line-你好\nthird-line-世界\n', 'utf8'));
  });

  it('readLeadingLines returns at most maxLines complete non-empty lines', async () => {
    const dir = makeTempDir('vigil-leading-');
    const file = path.join(dir, 'lead.jsonl');
    writeFileSync(file, '\n{"a":1}\n\n{"b":2}\n{"c":3}\n{"d":4}\n', 'utf8');

    const lines = await readLeadingLines(file, 2, 1024);
    expect(lines).toEqual(['{"a":1}', '{"b":2}']);
  });
});

describe('large JSONL tail-window replay preserves line-1 metadata', () => {
  it('ClaudeCodeLiveTailer >4MB replay preserves sessionId/cwd and skips middle events', async () => {
    const dir = makeTempDir('vigil-claude-tail-');
    const projectsDir = path.join(dir, 'projects');
    const projDir = path.join(projectsDir, '-work-demo');
    mkdirSync(projDir, { recursive: true });
    const file = path.join(projDir, 'file-fallback-id.jsonl');

    const header = JSON.stringify({
      type: 'attachment',
      sessionId: 'claude-header-session-99',
      cwd: '/work/claude-demo-repo',
      timestamp: '2026-12-30T01:00:00.000Z',
    });
    const padding = 'x'.repeat(2048);
    const earlyMarkerLine = JSON.stringify({
      type: 'user',
      sessionId: 'claude-header-session-99',
      timestamp: '2026-12-30T01:00:01.000Z',
      message: { role: 'user', content: `MIDDLE_MARKER_SKIP_ME ${padding}` },
    });
    const fillerLine = JSON.stringify({
      type: 'user',
      sessionId: 'claude-header-session-99',
      timestamp: '2026-12-30T01:00:02.000Z',
      message: { role: 'user', content: `FILLER_LINE ${padding}` },
    });
    const tailLine = JSON.stringify({
      type: 'user',
      timestamp: '2026-12-30T01:10:00.000Z',
      message: { role: 'user', content: 'TAIL_MARKER_KEEP_ME' },
    });

    const parts: string[] = [header, earlyMarkerLine];
    let bytes = Buffer.byteLength(header, 'utf8') + Buffer.byteLength(earlyMarkerLine, 'utf8') + 2;
    // Build > 4.5 MB file so earlyMarkerLine is far before the 2 MB tail window.
    while (bytes < 4.5 * 1024 * 1024) {
      parts.push(fillerLine);
      bytes += Buffer.byteLength(fillerLine, 'utf8') + 1;
    }
    parts.push(tailLine);
    writeFileSync(file, `${parts.join('\n')}\n`, 'utf8');

    const batches: LiveFactsBatch[] = [];
    const tailer = new ClaudeCodeLiveTailer({
      projectsDir,
      pollIntervalMs: 60_000,
    });
    await tailer.start((batch) => batches.push(batch));
    await tailer.stop();

    expect(batches.length).toBeGreaterThanOrEqual(1);
    const allEvents = batches.flatMap((b) => b.events);
    expect(batches[0]!.sessionId).toBe('claude-header-session-99');
    expect(batches[0]!.cwd).toBe('/work/claude-demo-repo');
    const promptTexts = allEvents
      .filter((e) => e.kind === 'user_prompt')
      .map((e) => (e.kind === 'user_prompt' ? e.text : ''));
    expect(promptTexts.some((t) => t.includes('TAIL_MARKER_KEEP_ME'))).toBe(true);
    expect(promptTexts.some((t) => t.includes('MIDDLE_MARKER_SKIP_ME'))).toBe(false);
    // Ensure we didn't parse the whole 4.5MB middle (~2000+ middle events).
    expect(promptTexts.length).toBeLessThan(1200);
  });

  it('CodexLiveTailer >4MB replay preserves session_meta sessionId/cwd and skips middle events', async () => {
    const dir = makeTempDir('vigil-codex-tail-');
    const sessionsDir = path.join(dir, 'sessions');
    mkdirSync(sessionsDir, { recursive: true });
    const file = path.join(sessionsDir, 'rollout-2026-12-30-fallback.jsonl');

    const header = JSON.stringify({
      timestamp: '2026-12-30T01:00:00.000Z',
      type: 'session_meta',
      payload: {
        id: 'codex-header-session-42',
        cwd: '/work/codex-demo-repo',
        model: 'gpt-5-codex',
      },
    });
    const padding = 'y'.repeat(2048);
    const earlyMarkerLine = JSON.stringify({
      timestamp: '2026-12-30T01:00:01.000Z',
      type: 'response_item',
      payload: {
        type: 'message',
        role: 'user',
        content: [{ type: 'input_text', text: `CODEX_MIDDLE_SKIP ${padding}` }],
      },
    });
    const fillerLine = JSON.stringify({
      timestamp: '2026-12-30T01:00:02.000Z',
      type: 'response_item',
      payload: {
        type: 'message',
        role: 'user',
        content: [{ type: 'input_text', text: `CODEX_FILLER ${padding}` }],
      },
    });
    const tailLine = JSON.stringify({
      timestamp: '2026-12-30T01:10:00.000Z',
      type: 'response_item',
      payload: {
        type: 'message',
        role: 'user',
        content: [{ type: 'input_text', text: 'CODEX_TAIL_KEEP' }],
      },
    });

    const parts: string[] = [header, earlyMarkerLine];
    let bytes = Buffer.byteLength(header, 'utf8') + Buffer.byteLength(earlyMarkerLine, 'utf8') + 2;
    while (bytes < 4.5 * 1024 * 1024) {
      parts.push(fillerLine);
      bytes += Buffer.byteLength(fillerLine, 'utf8') + 1;
    }
    parts.push(tailLine);
    writeFileSync(file, `${parts.join('\n')}\n`, 'utf8');

    const batches: LiveFactsBatch[] = [];
    const tailer = new CodexLiveTailer({
      codexRoot: dir,
      sessionsDir,
      pollIntervalMs: 60_000,
    });
    await tailer.start((batch) => batches.push(batch));
    await tailer.stop();

    expect(batches.length).toBeGreaterThanOrEqual(1);
    const allEvents = batches.flatMap((b) => b.events);
    expect(batches[0]!.sessionId).toBe('codex-header-session-42');
    expect(batches[0]!.cwd).toBe('/work/codex-demo-repo');
    expect(allEvents[0]?.kind).toBe('session_meta');
    const promptTexts = allEvents
      .filter((e) => e.kind === 'user_prompt')
      .map((e) => (e.kind === 'user_prompt' ? e.text : ''));
    expect(promptTexts.some((t) => t.includes('CODEX_TAIL_KEEP'))).toBe(true);
    expect(promptTexts.some((t) => t.includes('CODEX_MIDDLE_SKIP'))).toBe(false);
    expect(promptTexts.length).toBeLessThan(1200);
  });
});

describe('AntigravityLiveTailer and DshLiveTailer memory guards', () => {
  it('AntigravityLiveTailer defaults maxActiveConversations to 12', async () => {
    const root = makeTempDir('vigil-agy-cap-');
    const brain = path.join(root, 'brain');
    const nowSec = Date.now() / 1000;

    for (let i = 0; i < 16; i += 1) {
      const convDir = path.join(brain, `conv-${String(i).padStart(2, '0')}`, '.system_generated', 'logs');
      mkdirSync(convDir, { recursive: true });
      const transcript = path.join(convDir, 'transcript.jsonl');
      writeFileSync(
        transcript,
        `${JSON.stringify({
          step_index: 0,
          source: 'USER_EXPLICIT',
          type: 'USER_INPUT',
          status: 'DONE',
          created_at: '2026-12-30T01:00:00Z',
          content: `hello ${i}`,
        })}\n`,
        'utf8',
      );
      utimesSync(transcript, nowSec - i, nowSec - i);
    }

    const seenSessions = new Set<string>();
    const metas = Array.from({ length: 16 }, (_, i) => ({
      conversationId: `conv-${String(i).padStart(2, '0')}`,
      cwd: '/work/demo-repo',
      title: `Conv ${i}`,
      isRunning: false,
      lastModifiedAt: Date.now() - i * 1000,
    }));
    const tailer = new AntigravityLiveTailer({
      antigravityRoot: root,
      dbPath: path.join(root, 'missing.db'),
      readConversations: () => metas,
      pollIntervalMs: 60_000,
    });
    await tailer.start((batch) => seenSessions.add(batch.sessionId));
    await tailer.stop();

    expect(seenSessions.size).toBe(12);
  });

  it('DshLiveTailer skips oversized .jsonl.zstd files and respects decompression cooldown', async () => {
    const zstdCompressSync = (zlib as unknown as { zstdCompressSync?: (input: Uint8Array) => Buffer })
      .zstdCompressSync;
    const dir = makeTempDir('vigil-dsh-zstd-');
    const sessionsDir = path.join(dir, 'sessions');
    mkdirSync(sessionsDir, { recursive: true });

    // Oversize guard test (works even with arbitrary bytes because size check precedes decompression)
    const bigFile = path.join(sessionsDir, 'oversize.jsonl.zstd');
    writeFileSync(bigFile, Buffer.alloc(128, 0x41));
    const logs: string[] = [];
    const oversizeTailer = new DshLiveTailer({
      dshRoot: dir,
      sessionsDir,
      maxZstdFileBytes: 64,
      pollIntervalMs: 60_000,
      onLog: (msg) => logs.push(msg),
    });
    const oversizeBatches: LiveFactsBatch[] = [];
    await oversizeTailer.start((b) => oversizeBatches.push(b));
    await oversizeTailer.stop();

    expect(oversizeBatches).toHaveLength(0);
    expect(logs.some((l) => l.includes('超过上限'))).toBe(true);

    // Cooldown guard test (only when runtime supports zstd)
    if (typeof zstdCompressSync === 'function') {
      rmSync(bigFile, { force: true });
      const file = path.join(sessionsDir, 'cool.jsonl.zstd');
      const line1 = JSON.stringify({
        type: 'user/message',
        seq: 1,
        time: 1_735_000_001,
        data: { text: 'first zstd msg' },
      });
      const line2 = JSON.stringify({
        type: 'user/message',
        seq: 2,
        time: 1_735_000_002,
        data: { text: 'second zstd msg' },
      });
      writeFileSync(file, zstdCompressSync(Buffer.from(`${line1}\n`, 'utf8')));

      let fakeNow = 10_000;
      const batches: LiveFactsBatch[] = [];
      const tailer = new DshLiveTailer({
        dshRoot: dir,
        sessionsDir,
        pollIntervalMs: 60_000,
        zstdDecompressCooldownMs: 3_000,
        now: () => fakeNow,
      });
      await tailer.start((b) => batches.push(b));
      expect(batches).toHaveLength(1);

      // Update file within cooldown window -> should NOT decompress yet
      fakeNow = 11_000;
      writeFileSync(file, zstdCompressSync(Buffer.from(`${line1}\n${line2}\n`, 'utf8')));
      utimesSync(file, 2000, 2000);
      tailer.watchFile(file);
      await (tailer as unknown as { tick: () => Promise<void> }).tick();
      expect(batches).toHaveLength(1);

      // Advance past cooldown -> should decompress and emit line2
      fakeNow = 14_000;
      await (tailer as unknown as { tick: () => Promise<void> }).tick();
      expect(batches).toHaveLength(2);
      expect(
        batches[1]!.events.some(
          (e) => e.kind === 'user_prompt' && e.text.includes('second zstd msg'),
        ),
      ).toBe(true);
      await tailer.stop();
    }
  });
});

describe('parser seenFactIds bounded at 4096 across all 6 parsers', () => {
  const TOTAL_FACTS = 4_500;

  function getSeenSet(parser: unknown): Set<string> {
    return (parser as { seenFactIds: Set<string> }).seenFactIds;
  }

  function callUniqueId(parser: unknown, id: string): string {
    return (parser as { uniqueId: (base: string) => string }).uniqueId(id);
  }

  it('AntigravityTranscriptParser caps seenFactIds at 4096 and deduplicates recent IDs', () => {
    const parser = new AntigravityTranscriptParser({ sessionId: 'agy-1', cwd: '/repo' });
    const lines: string[] = [];
    for (let i = 0; i < TOTAL_FACTS; i += 1) {
      lines.push(
        JSON.stringify({
          step_index: i,
          source: 'USER_EXPLICIT',
          type: 'USER_INPUT',
          status: 'DONE',
          created_at: '2026-12-30T01:00:00Z',
          content: `msg ${i}`,
        }),
      );
    }
    parser.feed(lines.join('\n'));
    const seen = getSeenSet(parser);
    expect(seen.size).toBe(4096);
    expect(seen.has('agy-1:meta')).toBe(false);
    const recent = `recent-id`;
    expect(callUniqueId(parser, recent)).toBe('recent-id');
    expect(callUniqueId(parser, recent)).toBe('recent-id~2');
    expect(seen.size).toBe(4096);
  });

  it('ClaudeCodeSessionParser caps seenFactIds at 4096 and deduplicates recent IDs', () => {
    const parser = new ClaudeCodeSessionParser({ sourcePath: '/tmp/claude.jsonl' });
    const lines: string[] = [];
    for (let i = 0; i < TOTAL_FACTS; i += 1) {
      lines.push(
        JSON.stringify({
          type: 'user',
          sessionId: 'cl-1',
          timestamp: '2026-12-30T01:00:00.000Z',
          message: { role: 'user', content: `msg ${i}` },
        }),
      );
    }
    parser.feed(lines.join('\n'));
    const seen = getSeenSet(parser);
    expect(seen.size).toBe(4096);
    expect(callUniqueId(parser, 'dup')).toBe('dup');
    expect(callUniqueId(parser, 'dup')).toBe('dup~2');
    expect(seen.size).toBe(4096);
  });

  it('CodexRolloutParser caps seenFactIds at 4096 and deduplicates recent IDs', () => {
    const parser = new CodexRolloutParser({ sourcePath: '/tmp/rollout.jsonl' });
    const lines: string[] = [
      JSON.stringify({
        timestamp: '2026-12-30T01:00:00.000Z',
        type: 'session_meta',
        payload: { id: 'cx-1', cwd: '/repo' },
      }),
    ];
    for (let i = 0; i < TOTAL_FACTS; i += 1) {
      lines.push(
        JSON.stringify({
          timestamp: '2026-12-30T01:00:01.000Z',
          type: 'response_item',
          payload: {
            type: 'message',
            role: 'user',
            content: [{ type: 'input_text', text: `msg ${i}` }],
          },
        }),
      );
    }
    parser.feed(lines.join('\n'));
    const seen = getSeenSet(parser);
    expect(seen.size).toBe(4096);
    expect(callUniqueId(parser, 'dup')).toBe('dup');
    expect(callUniqueId(parser, 'dup')).toBe('dup~2');
    expect(seen.size).toBe(4096);
  });

  it('CopilotSessionParser caps seenFactIds at 4096 and deduplicates recent IDs', () => {
    const parser = new CopilotSessionParser({ sourcePath: '/tmp/events.jsonl' });
    const lines: string[] = [
      JSON.stringify({
        type: 'session.start',
        id: 'evt-0',
        timestamp: '2026-12-30T01:00:00.000Z',
        data: { sessionId: 'cp-1', context: { cwd: '/repo' } },
      }),
    ];
    for (let i = 0; i < TOTAL_FACTS; i += 1) {
      lines.push(
        JSON.stringify({
          type: 'user.message',
          id: `evt-${i + 1}`,
          timestamp: '2026-12-30T01:00:01.000Z',
          data: { content: `msg ${i}` },
        }),
      );
    }
    parser.feed(lines.join('\n'));
    const seen = getSeenSet(parser);
    expect(seen.size).toBe(4096);
    expect(callUniqueId(parser, 'dup')).toBe('dup');
    expect(callUniqueId(parser, 'dup')).toBe('dup~2');
    expect(seen.size).toBe(4096);
  });

  it('DshSessionParser caps seenFactIds at 4096 and deduplicates recent IDs', () => {
    const parser = new DshSessionParser({ sourcePath: '/tmp/dsh.jsonl' });
    const lines: string[] = [];
    for (let i = 0; i < TOTAL_FACTS; i += 1) {
      lines.push(
        JSON.stringify({
          type: 'user/message',
          seq: i + 1,
          time: 1_735_000_000 + i,
          data: { text: `msg ${i}` },
        }),
      );
    }
    parser.feed(lines.join('\n'));
    const seen = getSeenSet(parser);
    expect(seen.size).toBe(4096);
    expect(callUniqueId(parser, 'dup')).toBe('dup');
    expect(callUniqueId(parser, 'dup')).toBe('dup~2');
    expect(seen.size).toBe(4096);
  });

  it('WorkBuddySessionParser caps seenFactIds at 4096 and deduplicates recent IDs', () => {
    const parser = new WorkBuddySessionParser({ sourcePath: '/tmp/wb.jsonl' });
    const lines: string[] = [];
    for (let i = 0; i < TOTAL_FACTS; i += 1) {
      lines.push(
        JSON.stringify({
          type: 'message',
          role: 'user',
          timestamp: '2026-12-30T01:00:00.000Z',
          content: [{ type: 'input_text', text: `msg ${i}` }],
        }),
      );
    }
    parser.feed(lines.join('\n'));
    const seen = getSeenSet(parser);
    expect(seen.size).toBe(4096);
    expect(callUniqueId(parser, 'dup')).toBe('dup');
    expect(callUniqueId(parser, 'dup')).toBe('dup~2');
    expect(seen.size).toBe(4096);
  });
});
