import { mkdir, mkdtemp, rm, utimes, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { ClaudeCodeLiveTailer } from '../../src/adapters/claude-code/live-tailer.js';
import { CodexLiveTailer } from '../../src/adapters/codex/live-tailer.js';
import { CopilotLiveTailer } from '../../src/adapters/copilot/live-tailer.js';
import { DshLiveTailer } from '../../src/adapters/dsh/live-tailer.js';
import { PiLiveTailer } from '../../src/adapters/pi-jsonl/live-tailer.js';
import { WorkBuddyLiveTailer } from '../../src/adapters/workbuddy/live-tailer.js';
import type { LiveFactsBatch } from '../../src/ports/live.js';

const tempRoots: string[] = [];

async function makeTempDir(prefix = 'agentpulse-tailer-'): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempRoots.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempRoots.length > 0) {
    const dir = tempRoots.pop();
    if (dir !== undefined) {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

async function writeWithMtime(filePath: string, content: string, mtimeMs: number): Promise<void> {
  await mkdir(path.dirname(filePath), { recursive: true });
  await writeFile(filePath, content, 'utf8');
  const d = new Date(mtimeMs);
  await utimes(filePath, d, d);
}

function claudeLine(sessionId: string, tsIso: string, text: string): string {
  return (
    JSON.stringify({
      type: 'user',
      sessionId,
      cwd: '/work/proj',
      timestamp: tsIso,
      uuid: `u-${sessionId}`,
      message: { role: 'user', content: text },
    }) + '\n'
  );
}

function codexLine(sessionId: string, tsIso: string, text: string): string {
  return (
    [
      JSON.stringify({
        type: 'session_meta',
        timestamp: tsIso,
        payload: { id: sessionId, cwd: '/work/proj' },
      }),
      JSON.stringify({
        type: 'response_item',
        timestamp: tsIso,
        payload: {
          type: 'message',
          role: 'user',
          content: [{ type: 'input_text', text }],
        },
      }),
    ].join('\n') + '\n'
  );
}

function copilotLine(sessionId: string, tsIso: string, text: string): string {
  return (
    [
      JSON.stringify({
        type: 'session.start',
        timestamp: tsIso,
        data: { sessionId, context: { cwd: '/work/proj' } },
      }),
      JSON.stringify({
        type: 'user.message',
        timestamp: tsIso,
        data: { content: text },
      }),
    ].join('\n') + '\n'
  );
}

function dshLine(sessionId: string, tsIso: string, text: string): string {
  return (
    [
      JSON.stringify({
        type: 'session_header',
        session_id: sessionId,
        cwd: '/work/proj',
        timestamp: tsIso,
      }),
      JSON.stringify({
        type: 'user_message',
        seq: 1,
        timestamp: tsIso,
        content: text,
      }),
    ].join('\n') + '\n'
  );
}

function piLine(sessionId: string, tsMs: number, text: string): string {
  return (
    [
      JSON.stringify({
        type: 'session',
        version: 3,
        id: sessionId,
        cwd: '/work/proj',
        timestamp: tsMs,
      }),
      JSON.stringify({
        type: 'message',
        id: `m-${sessionId}`,
        parentId: null,
        timestamp: tsMs + 1,
        message: { role: 'user', content: [{ type: 'text', text }] },
      }),
    ].join('\n') + '\n'
  );
}

function workBuddyLine(sessionId: string, tsIso: string, text: string): string {
  return (
    JSON.stringify({
      type: 'user',
      sessionId,
      cwd: '/work/proj',
      timestamp: tsIso,
      uuid: `u-${sessionId}`,
      message: { role: 'user', content: text },
    }) + '\n'
  );
}

interface TailerHarness {
  readonly name: string;
  readonly create: (
    root: string,
    opts: { now: () => number; maxActiveFiles: number; activeWindowMs: number; pollIntervalMs: number },
  ) => {
    start: (onBatch: (batch: LiveFactsBatch) => void) => Promise<void>;
    stop: () => Promise<void>;
    wake: () => void;
    watchFile: (filePath: string) => Promise<void>;
    tick?: () => Promise<void>;
    trackedSize: () => number;
  };
  readonly filePath: (root: string, id: string) => string;
  readonly content: (id: string, tsMs: number, text: string) => string;
}

const HARNESSES: readonly TailerHarness[] = [
  {
    name: 'ClaudeCodeLiveTailer',
    create: (root, opts) => {
      const t = new ClaudeCodeLiveTailer({ projectsDir: root, ...opts });
      return {
        start: (cb) => t.start(cb),
        stop: () => t.stop(),
        wake: () => t.wake(),
        watchFile: (f) => t.watchFile(f),
        tick: () => (t as unknown as { tick: () => Promise<void> }).tick(),
        trackedSize: () => (t as unknown as { tracked: Map<string, unknown> }).tracked.size,
      };
    },
    filePath: (root, id) => path.join(root, 'proj', `${id}.jsonl`),
    content: (id, ts, text) => claudeLine(id, new Date(ts).toISOString(), text),
  },
  {
    name: 'CodexLiveTailer',
    create: (root, opts) => {
      const t = new CodexLiveTailer({ codexRoot: root, sessionsDir: path.join(root, 'sessions'), ...opts });
      return {
        start: (cb) => t.start(cb),
        stop: () => t.stop(),
        wake: () => t.wake(),
        watchFile: (f) => t.watchFile(f),
        tick: () => (t as unknown as { tick: () => Promise<void> }).tick(),
        trackedSize: () => (t as unknown as { tracked: Map<string, unknown> }).tracked.size,
      };
    },
    filePath: (root, id) => path.join(root, 'sessions', '2026', '01', '01', `rollout-${id}.jsonl`),
    content: (id, ts, text) => codexLine(id, new Date(ts).toISOString(), text),
  },
  {
    name: 'CopilotLiveTailer',
    create: (root, opts) => {
      const t = new CopilotLiveTailer({ sessionStateDir: root, ...opts });
      return {
        start: (cb) => t.start(cb),
        stop: () => t.stop(),
        wake: () => t.wake(),
        watchFile: (f) => t.watchFile(f),
        tick: () => (t as unknown as { tick: () => Promise<void> }).tick(),
        trackedSize: () => (t as unknown as { tracked: Map<string, unknown> }).tracked.size,
      };
    },
    filePath: (root, id) => path.join(root, id, 'events.jsonl'),
    content: (id, ts, text) => copilotLine(id, new Date(ts).toISOString(), text),
  },
  {
    name: 'DshLiveTailer',
    create: (root, opts) => {
      const t = new DshLiveTailer({ sessionsDir: root, ...opts });
      return {
        start: (cb) => t.start(cb),
        stop: () => t.stop(),
        wake: () => t.wake(),
        watchFile: (f) => t.watchFile(f),
        tick: () => (t as unknown as { tick: () => Promise<void> }).tick(),
        trackedSize: () => (t as unknown as { tracked: Map<string, unknown> }).tracked.size,
      };
    },
    filePath: (root, id) => path.join(root, `${id}.jsonl`),
    content: (id, ts, text) => dshLine(id, new Date(ts).toISOString(), text),
  },
  {
    name: 'PiLiveTailer',
    create: (root, opts) => {
      const t = new PiLiveTailer({ sessionsRoot: root, ...opts });
      return {
        start: (cb) => t.start(cb),
        stop: () => t.stop(),
        wake: () => t.wake(),
        watchFile: (f) => t.watchFile(f),
        tick: () => (t as unknown as { tick: () => Promise<void> }).tick(),
        trackedSize: () => (t as unknown as { tracked: Map<string, unknown> }).tracked.size,
      };
    },
    filePath: (root, id) => path.join(root, 'proj', `${id}.jsonl`),
    content: (id, ts, text) => piLine(id, ts, text),
  },
  {
    name: 'WorkBuddyLiveTailer',
    create: (root, opts) => {
      const t = new WorkBuddyLiveTailer({
        workBuddyRoot: root,
        projectsDir: path.join(root, 'projects'),
        ...opts,
      });
      return {
        start: (cb) => t.start(cb),
        stop: () => t.stop(),
        wake: () => t.wake(),
        watchFile: (f) => t.watchFile(f),
        tick: () => (t as unknown as { tick: () => Promise<void> }).tick(),
        trackedSize: () => (t as unknown as { tracked: Map<string, unknown> }).tracked.size,
      };
    },
    filePath: (root, id) => path.join(root, 'projects', 'proj', `${id}.jsonl`),
    content: (id, ts, text) => workBuddyLine(id, new Date(ts).toISOString(), text),
  },
];

describe('LiveTailer 游标驱逐与自适应目录扫描节流', () => {
  for (const h of HARNESSES) {
    it(`${h.name}: 满 16 槽后静默老游标 (>=60s) 被第 17 个新会话抢占，60s 内热文件不抖动`, async () => {
      const root = await makeTempDir();
      let nowMs = 1_760_000_000_000;
      const seenPaths = new Set<string>();
      const tailer = h.create(root, {
        now: () => nowMs,
        maxActiveFiles: 16,
        activeWindowMs: 12 * 60 * 60 * 1000,
        pollIntervalMs: 60_000,
      });

      // Seed 16 files quiet for 90s..105s (oldest is s-00).
      for (let i = 0; i < 16; i += 1) {
        const id = `s-${String(i).padStart(2, '0')}`;
        const mtime = nowMs - (105_000 - i * 1_000);
        await writeWithMtime(h.filePath(root, id), h.content(id, mtime, `msg-${i}`), mtime);
      }

      await tailer.start((batch) => {
        if (batch.sourcePath !== undefined) {
          seenPaths.add(path.resolve(batch.sourcePath));
        }
      });
      try {
        expect(tailer.trackedSize()).toBe(16);

        // Add 17th newer file -> must evict oldest quiet cursor s-00 and ingest s-16.
        const f16 = path.resolve(h.filePath(root, 's-16'));
        await writeWithMtime(f16, h.content('s-16', nowMs, 'msg-16'), nowMs);
        tailer.wake();
        await tailer.tick!();

        expect(tailer.trackedSize()).toBe(16);
        expect(seenPaths.has(f16)).toBe(true);

        // Now make all 16 files hot (<60s old), and verify a 17th candidate does NOT evict hot files.
        const hotRoot = await makeTempDir();
        const hotSeen = new Map<string, number>();
        const hotTailer = h.create(hotRoot, {
          now: () => nowMs,
          maxActiveFiles: 2,
          activeWindowMs: 12 * 60 * 60 * 1000,
          pollIntervalMs: 60_000,
        });
        const h0 = path.resolve(h.filePath(hotRoot, 'hot-0'));
        const h1 = path.resolve(h.filePath(hotRoot, 'hot-1'));
        const h2 = path.resolve(h.filePath(hotRoot, 'hot-2'));
        await writeWithMtime(h0, h.content('hot-0', nowMs - 10_000, 'h0'), nowMs - 10_000);
        await writeWithMtime(h1, h.content('hot-1', nowMs - 5_000, 'h1'), nowMs - 5_000);
        await hotTailer.start((batch) => {
          if (batch.sourcePath !== undefined && batch.reset) {
            const k = path.resolve(batch.sourcePath);
            hotSeen.set(k, (hotSeen.get(k) ?? 0) + 1);
          }
        });
        try {
          expect(hotTailer.trackedSize()).toBe(2);
          await writeWithMtime(h2, h.content('hot-2', nowMs, 'h2'), nowMs);
          hotTailer.wake();
          await hotTailer.tick!();

          expect(hotTailer.trackedSize()).toBe(2);
          expect(hotSeen.has(h2)).toBe(false);
          expect(hotSeen.get(h0) ?? 0).toBeLessThanOrEqual(1);
          expect(hotSeen.get(h1) ?? 0).toBeLessThanOrEqual(1);
        } finally {
          await hotTailer.stop();
        }
      } finally {
        await tailer.stop();
      }
    });
  }

  it('目录扫描节流：tracked.size > 0 时未到间隔跳过扫盘，wake() 立即穿透节流', async () => {
    const root = await makeTempDir();
    let nowMs = 1_760_000_000_000;
    const seen = new Set<string>();
    const tailer = new ClaudeCodeLiveTailer({
      projectsDir: root,
      now: () => nowMs,
      maxActiveFiles: 16,
      activeWindowMs: 12 * 60 * 60 * 1000,
      pollIntervalMs: 800,
    });

    const f1 = path.resolve(path.join(root, 'proj', 'first.jsonl'));
    const f2 = path.resolve(path.join(root, 'proj', 'second.jsonl'));
    await writeWithMtime(f1, claudeLine('first', new Date(nowMs).toISOString(), 'one'), nowMs);

    await tailer.start((batch) => {
      if (batch.sourcePath !== undefined) seen.add(path.resolve(batch.sourcePath));
    });
    try {
      expect(seen.has(f1)).toBe(true);

      // Write f2 only 800ms later (< min(4000, 800*5) = 4000ms): tick should skip discovery.
      nowMs += 800;
      await writeWithMtime(f2, claudeLine('second', new Date(nowMs).toISOString(), 'two'), nowMs);
      await (tailer as unknown as { tick: () => Promise<void> }).tick();
      expect(seen.has(f2)).toBe(false);

      // Calling wake() resets lastDiscoveryAtMs = 0 so next tick discovers immediately.
      tailer.wake();
      await (tailer as unknown as { tick: () => Promise<void> }).tick();
      expect(seen.has(f2)).toBe(true);
    } finally {
      await tailer.stop();
    }
  });
});
