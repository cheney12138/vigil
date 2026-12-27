import { appendFile, mkdir, mkdtemp, rm, unlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { afterAll, describe, expect, it } from 'vitest';

import { PiLiveTailer } from '../src/adapters/pi-jsonl/live-tailer.js';
import type { LiveFactsBatch } from '../src/ports/live.js';

// ============================================================================
// Fixture 构造工具（紧贴 Pi v3 真实行格式）
// ============================================================================

type Json = Record<string, unknown>;

const TS0 = '2026-01-01T10:00:00.000Z';
const POLL_MS = 20;

function toJsonl(rows: readonly Json[]): string {
  return `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`;
}

function header(overrides: Json = {}): Json {
  return {
    type: 'session',
    version: 3,
    id: 'sess-live',
    timestamp: TS0,
    cwd: '/work/liveproj',
    ...overrides,
  };
}

function userEntry(id: string, parentId: string | null, text: string, ts = TS0): Json {
  return {
    type: 'message',
    id,
    parentId,
    timestamp: ts,
    message: { role: 'user', content: [{ type: 'text', text }], timestamp: Date.parse(ts) },
  };
}

function assistantEntry(id: string, parentId: string | null, content: readonly Json[]): Json {
  return {
    type: 'message',
    id,
    parentId,
    timestamp: TS0,
    message: {
      role: 'assistant',
      content,
      api: 'openai-completions',
      provider: 'test',
      model: 'test/model-x',
      stopReason: 'toolUse',
      timestamp: Date.parse(TS0),
    },
  };
}

function toolResultEntry(
  id: string,
  parentId: string | null,
  callId: string,
  toolName: string,
  text: string,
): Json {
  return {
    type: 'message',
    id,
    parentId,
    timestamp: TS0,
    message: {
      role: 'toolResult',
      toolCallId: callId,
      toolName,
      content: [{ type: 'text', text }],
      isError: false,
    },
  };
}

// ============================================================================
// 临时目录 & 异步等待
// ============================================================================

const tmpDirs: string[] = [];

async function makeTmpDir(prefix = 'agentpulse-live-'): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

afterAll(async () => {
  await Promise.all(tmpDirs.map((dir) => rm(dir, { recursive: true, force: true })));
});

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

async function waitFor(predicate: () => boolean, label: string, timeoutMs = 4000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await sleep(10);
  }
  throw new Error(`等待超时：${label}`);
}

/** 建一个 `--tmp-live-proj--` 形态的会话目录 + 文件名，返回文件路径。 */
async function makeSessionFile(
  root: string,
  dirName: string,
  fileName: string,
  content: string,
): Promise<string> {
  const dir = path.join(root, dirName);
  await mkdir(dir, { recursive: true });
  const file = path.join(dir, fileName);
  await writeFile(file, content, 'utf8');
  return file;
}

function kindsOf(batch: LiveFactsBatch | undefined): string[] {
  return (batch?.events ?? []).map((event) => event.kind);
}

// ============================================================================
// 1. 首次加载
// ============================================================================

describe('PiLiveTailer — 首次加载', () => {
  it('启动时全量解析活跃会话并发射 reset=true 的首批事实', async () => {
    const root = await makeTmpDir();
    const file = await makeSessionFile(
      root,
      '--tmp-live-proj--',
      '2026-01-01T10-00-00-000Z_sess-live.jsonl',
      toJsonl([header(), userEntry('u1', null, '先看一下仓库结构')]),
    );

    const batches: LiveFactsBatch[] = [];
    const tailer = new PiLiveTailer({ sessionsRoot: root, pollIntervalMs: POLL_MS });
    await tailer.start((batch) => batches.push(batch));

    try {
      expect(batches).toHaveLength(1);
      const first = batches[0];
      expect(first?.reset).toBe(true);
      expect(first?.sessionId).toBe('sess-live');
      expect(first?.cwd).toBe('/work/liveproj');
      expect(first?.agentType).toBe('pi');
      expect(first?.sourcePath).toBe(file);
      expect(first?.warnings).toEqual([]);
      expect(kindsOf(first)).toEqual(['session_meta', 'user_prompt']);
      expect(first?.events[1]?.parentId).toBe(first?.events[0]?.id);
    } finally {
      await tailer.stop();
    }
  });

  it('目录不存在时不崩溃且不发射事实', async () => {
    const batches: LiveFactsBatch[] = [];
    const tailer = new PiLiveTailer({
      sessionsRoot: path.join(os.tmpdir(), 'agentpulse-missing-root-xyz'),
      pollIntervalMs: POLL_MS,
    });
    await tailer.start((batch) => batches.push(batch));
    await sleep(80);
    try {
      expect(batches).toEqual([]);
    } finally {
      await tailer.stop();
    }
  });

  it('maxActiveFiles 限制自动发现的会话数量（按 mtime 取最新）', async () => {
    const root = await makeTmpDir();
    await makeSessionFile(
      root,
      '--tmp-live-a--',
      '2026-01-01T10-00-00-000Z_sess-a.jsonl',
      toJsonl([header({ id: 'sess-a' }), userEntry('u1', null, 'A')]),
    );
    await sleep(15);
    await makeSessionFile(
      root,
      '--tmp-live-b--',
      '2026-01-01T10-00-01-000Z_sess-b.jsonl',
      toJsonl([header({ id: 'sess-b' }), userEntry('u1', null, 'B')]),
    );

    const batches: LiveFactsBatch[] = [];
    const tailer = new PiLiveTailer({
      sessionsRoot: root,
      pollIntervalMs: POLL_MS,
      maxActiveFiles: 1,
    });
    await tailer.start((batch) => batches.push(batch));
    await sleep(80);
    try {
      expect(batches).toHaveLength(1);
      expect(batches[0]?.sessionId).toBe('sess-b');
    } finally {
      await tailer.stop();
    }
  });

  it('跳过 subagent-artifacts/*_transcript.jsonl 与独立 *_transcript.jsonl，仅尾随真实会话文件', async () => {
    const root = await makeTmpDir();
    await makeSessionFile(
      root,
      'subagent-artifacts',
      '11111111-2222-3333-4444-555555555555_reviewer-local_0_transcript.jsonl',
      toJsonl([userEntry('u1', null, 'phantom transcript')]),
    );
    await makeSessionFile(
      root,
      '--tmp-live-proj--',
      '2026-01-01T10-00-00-000Z_worker_0_transcript.jsonl',
      toJsonl([userEntry('u1', null, 'standalone transcript')]),
    );
    const mainFile = await makeSessionFile(
      root,
      '--tmp-live-proj--',
      '2026-01-01T10-00-00-000Z_sess-real-main.jsonl',
      toJsonl([header({ id: 'sess-real-main' }), userEntry('u1', null, '主会话')]),
    );
    const subagentDir = path.join('--tmp-live-proj--', 'run-0');
    const subagentFile = await makeSessionFile(
      root,
      subagentDir,
      'session.jsonl',
      toJsonl([
        header({ id: 'sess-real-subagent', parentSession: mainFile }),
        userEntry('u1', null, '子代理会话'),
      ]),
    );

    const batches: LiveFactsBatch[] = [];
    const tailer = new PiLiveTailer({ sessionsRoot: root, pollIntervalMs: POLL_MS });
    await tailer.start((batch) => batches.push(batch));

    try {
      await sleep(80);
      const sessionIds = batches.map((batch) => batch.sessionId).sort();
      expect(sessionIds).toEqual(['sess-real-main', 'sess-real-subagent']);
      const sourcePaths = batches.map((batch) => batch.sourcePath).sort();
      expect(sourcePaths).toEqual([mainFile, subagentFile].sort());
    } finally {
      await tailer.stop();
    }
  });
});

// ============================================================================
// 2. 增量追加（不重复发旧事实，事实链连续）
// ============================================================================

describe('PiLiveTailer — 增量追加', () => {
  it('只发射新增事实（reset=false），并与上一批尾部事实接成连续链', async () => {
    const root = await makeTmpDir();
    const file = await makeSessionFile(
      root,
      '--tmp-live-proj--',
      '2026-01-01T10-00-00-000Z_sess-live.jsonl',
      toJsonl([header(), userEntry('u1', null, '修一下类型错误')]),
    );

    const batches: LiveFactsBatch[] = [];
    const tailer = new PiLiveTailer({ sessionsRoot: root, pollIntervalMs: POLL_MS });
    await tailer.start((batch) => batches.push(batch));

    try {
      expect(batches).toHaveLength(1);
      const firstLastFactId = batches[0]?.events.at(-1)?.id;

      await appendFile(
        file,
        toJsonl([
          assistantEntry('a1', 'u1', [
            {
              type: 'toolCall',
              id: 'call-read',
              name: 'read',
              arguments: { path: '/work/liveproj/src/a.ts' },
            },
          ]),
          toolResultEntry('r1', 'a1', 'call-read', 'read', '文件内容'),
        ]),
        'utf8',
      );

      await waitFor(() => batches.length >= 2, '第二批增量事实');

      const incremental = batches[1];
      expect(incremental?.reset).toBe(false);
      expect(incremental?.sessionId).toBe('sess-live');
      expect(incremental?.sourcePath).toBe(file);
      expect(kindsOf(incremental)).toEqual([
        'assistant_note',
        'action_started',
        'action_finished',
      ]);
      // 不重复发旧事实，且第一条新事实接在旧链尾部。
      expect(incremental?.events[0]?.parentId).toBe(firstLastFactId);
      expect(incremental?.events[1]?.parentId).toBe(incremental?.events[0]?.id);

      const started = incremental?.events[1];
      expect(started?.kind === 'action_started' ? started.category : undefined).toBe('inspect');

      // 全量事实 id 唯一（无重复发射）。
      const allIds = batches.flatMap((batch) => batch.events.map((event) => event.id));
      expect(new Set(allIds).size).toBe(allIds.length);

      // 再追加一段纯用户输入，验证多次增量仍连续。
      const secondLastFactId = batches[1]?.events.at(-1)?.id;
      await appendFile(file, toJsonl([userEntry('u2', 'r1', '继续')]), 'utf8');
      await waitFor(() => batches.length >= 3, '第三批增量事实');

      expect(batches[2]?.reset).toBe(false);
      expect(kindsOf(batches[2])).toEqual(['user_prompt']);
      expect(batches[2]?.events[0]?.parentId).toBe(secondLastFactId);
      expect(batches[2]?.events[0]?.kind === 'user_prompt' ? batches[2].events[0].text : '').toBe(
        '继续',
      );
    } finally {
      await tailer.stop();
    }
  });

  it('没有新内容时不发射空批次', async () => {
    const root = await makeTmpDir();
    await makeSessionFile(
      root,
      '--tmp-live-proj--',
      '2026-01-01T10-00-00-000Z_sess-live.jsonl',
      toJsonl([header(), userEntry('u1', null, '一')]),
    );

    const batches: LiveFactsBatch[] = [];
    const tailer = new PiLiveTailer({ sessionsRoot: root, pollIntervalMs: POLL_MS });
    await tailer.start((batch) => batches.push(batch));
    await sleep(120);
    try {
      expect(batches).toHaveLength(1);
    } finally {
      await tailer.stop();
    }
  });
});

// ============================================================================
// 3. 半行分片写入拼接
// ============================================================================

describe('PiLiveTailer — 半行分片', () => {
  it('未以换行结尾的半行先不解析，补上换行后拼成完整事实', async () => {
    const root = await makeTmpDir();
    const file = await makeSessionFile(
      root,
      '--tmp-live-proj--',
      '2026-01-01T10-00-00-000Z_sess-live.jsonl',
      toJsonl([header(), userEntry('u1', null, '根提示')]),
    );

    const batches: LiveFactsBatch[] = [];
    const tailer = new PiLiveTailer({ sessionsRoot: root, pollIntervalMs: POLL_MS });
    await tailer.start((batch) => batches.push(batch));

    try {
      expect(batches).toHaveLength(1);

      const fullLine = JSON.stringify(userEntry('u2', 'u1', '半行分片写入'));
      const splitAt = Math.floor(fullLine.length / 2);
      await appendFile(file, fullLine.slice(0, splitAt), 'utf8');
      await sleep(120);
      expect(batches).toHaveLength(1);

      await appendFile(file, `${fullLine.slice(splitAt)}\n`, 'utf8');
      await waitFor(() => batches.length >= 2, '半行补齐后的批次');

      expect(batches[1]?.reset).toBe(false);
      expect(kindsOf(batches[1])).toEqual(['user_prompt']);
      expect(
        batches[1]?.events[0]?.kind === 'user_prompt' ? batches[1].events[0].text : undefined,
      ).toBe('半行分片写入');
    } finally {
      await tailer.stop();
    }
  });

  it('分片点落在多字节字符中间时也不产生乱码', async () => {
    const root = await makeTmpDir();
    const file = await makeSessionFile(
      root,
      '--tmp-live-proj--',
      '2026-01-01T10-00-00-000Z_sess-live.jsonl',
      toJsonl([header(), userEntry('u1', null, '根提示')]),
    );

    const batches: LiveFactsBatch[] = [];
    const tailer = new PiLiveTailer({ sessionsRoot: root, pollIntervalMs: POLL_MS });
    await tailer.start((batch) => batches.push(batch));

    try {
      const lineBuffer = Buffer.from(
        `${JSON.stringify(userEntry('u2', 'u1', '中文分片不换乱码'))}\n`,
        'utf8',
      );
      const markerIndex = lineBuffer.indexOf(Buffer.from('中', 'utf8'));
      // 「中」占 3 字节：在它内部切一刀，模拟写入分片切断多字节字符。
      const splitAt = markerIndex + 1;
      expect(splitAt).toBeGreaterThan(0);

      await appendFile(file, lineBuffer.subarray(0, splitAt));
      await sleep(120);
      expect(batches).toHaveLength(1);

      await appendFile(file, lineBuffer.subarray(splitAt));
      await waitFor(() => batches.length >= 2, '多字节分片补齐后的批次');

      expect(batches[1]?.reset).toBe(false);
      expect(
        batches[1]?.events[0]?.kind === 'user_prompt' ? batches[1].events[0].text : undefined,
      ).toBe('中文分片不换乱码');
    } finally {
      await tailer.stop();
    }
  });
});

// ============================================================================
// 4. 文件发现 & watchFile 显式接入
// ============================================================================

describe('PiLiveTailer — 文件发现与显式接入', () => {
  it('运行中新出现的活跃 .jsonl 会被自动发现并全量发射', async () => {
    const root = await makeTmpDir();
    await makeSessionFile(
      root,
      '--tmp-live-a--',
      '2026-01-01T10-00-00-000Z_sess-a.jsonl',
      toJsonl([header({ id: 'sess-a' }), userEntry('u1', null, 'A')]),
    );

    const batches: LiveFactsBatch[] = [];
    const tailer = new PiLiveTailer({ sessionsRoot: root, pollIntervalMs: POLL_MS });
    await tailer.start((batch) => batches.push(batch));

    try {
      expect(batches).toHaveLength(1);

      const newFile = await makeSessionFile(
        root,
        '--tmp-live-b--',
        '2026-01-02T10-00-00-000Z_sess-b.jsonl',
        toJsonl([header({ id: 'sess-b' }), userEntry('u1', null, 'B')]),
      );

      await waitFor(
        () => batches.some((batch) => batch.sourcePath === newFile),
        '新文件被自动发现',
      );

      const discovered = batches.find((batch) => batch.sourcePath === newFile);
      expect(discovered?.reset).toBe(true);
      expect(discovered?.sessionId).toBe('sess-b');
      expect(kindsOf(discovered)).toEqual(['session_meta', 'user_prompt']);
    } finally {
      await tailer.stop();
    }
  });

  it('watchFile 可把 sessionsRoot 之外的文件立即纳入监控并读一次', async () => {
    const root = await makeTmpDir();
    const sessionsRoot = path.join(root, 'sessions');
    await mkdir(sessionsRoot, { recursive: true });
    const externalDir = path.join(root, 'external');
    await mkdir(externalDir, { recursive: true });
    const external = path.join(externalDir, '2026-01-03T10-00-00-000Z_sess-ext.jsonl');
    await writeFile(
      external,
      toJsonl([header({ id: 'sess-ext' }), userEntry('u1', null, '外部会话')]),
      'utf8',
    );

    const batches: LiveFactsBatch[] = [];
    const tailer = new PiLiveTailer({ sessionsRoot, pollIntervalMs: POLL_MS });
    await tailer.start((batch) => batches.push(batch));

    try {
      expect(batches).toEqual([]);

      await tailer.watchFile(external);
      expect(batches).toHaveLength(1);
      expect(batches[0]?.sourcePath).toBe(external);
      expect(batches[0]?.reset).toBe(true);
      expect(batches[0]?.sessionId).toBe('sess-ext');

      // 显式接入后的增量同样生效。
      await appendFile(external, toJsonl([userEntry('u2', 'u1', '外部增量')]), 'utf8');
      await waitFor(() => batches.length >= 2, 'watchFile 后的增量批次');
      expect(batches[1]?.reset).toBe(false);
      expect(kindsOf(batches[1])).toEqual(['user_prompt']);
    } finally {
      await tailer.stop();
    }
  });

  it('watchFile 在 start 之前调用时会在 start 后立即读取', async () => {
    const root = await makeTmpDir();
    const file = path.join(root, 'pending.jsonl');
    await writeFile(file, toJsonl([header({ id: 'sess-pending' })]), 'utf8');

    const batches: LiveFactsBatch[] = [];
    const tailer = new PiLiveTailer({
      sessionsRoot: path.join(root, 'no-sessions'),
      pollIntervalMs: POLL_MS,
    });
    await tailer.watchFile(file);
    await tailer.start((batch) => batches.push(batch));

    try {
      expect(batches).toHaveLength(1);
      expect(batches[0]?.sessionId).toBe('sess-pending');
      expect(batches[0]?.reset).toBe(true);
    } finally {
      await tailer.stop();
    }
  });
});

// ============================================================================
// 5. /tree 分支回跳 & 文件截断 → reset=true 全量重放
// ============================================================================

describe('PiLiveTailer — 安全降级全量重放', () => {
  it('parentId 回跳到非最新叶子（/tree 切分支）触发 reset=true 重放', async () => {
    const root = await makeTmpDir();
    const file = await makeSessionFile(
      root,
      '--tmp-live-proj--',
      '2026-01-01T10-00-00-000Z_sess-live.jsonl',
      toJsonl([
        header(),
        userEntry('u1', null, '根提示'),
        userEntry('u2', 'u1', '被废弃的旧分支'),
      ]),
    );

    const batches: LiveFactsBatch[] = [];
    const tailer = new PiLiveTailer({ sessionsRoot: root, pollIntervalMs: POLL_MS });
    await tailer.start((batch) => batches.push(batch));

    try {
      expect(batches).toHaveLength(1);
      expect(batches[0]?.reset).toBe(true);

      // parentId 回跳到 u1（非最新叶子 u2）：/tree 切分支。
      await appendFile(file, toJsonl([userEntry('u3', 'u1', '切换后的新分支')]), 'utf8');
      await waitFor(() => batches.length >= 2, '/tree 切分支后的重放批次');

      const replay = batches[1];
      expect(replay?.reset).toBe(true);
      expect(kindsOf(replay)).toEqual(['session_meta', 'user_prompt', 'user_prompt']);
      const texts = (replay?.events ?? [])
        .filter((event) => event.kind === 'user_prompt')
        .map((event) => (event.kind === 'user_prompt' ? event.text : ''));
      expect(texts).toEqual(['根提示', '切换后的新分支']);

      // branch_summary 行同样触发全量重放。
      await appendFile(
        file,
        toJsonl([
          {
            type: 'branch_summary',
            id: 'b1',
            parentId: 'u3',
            timestamp: TS0,
            fromId: 'u2',
            summary: '从旧分支切回',
          },
        ]),
        'utf8',
      );
      await waitFor(() => batches.length >= 3, 'branch_summary 后的重放批次');

      const branchReplay = batches[2];
      expect(branchReplay?.reset).toBe(true);
      expect(kindsOf(branchReplay)).toEqual([
        'session_meta',
        'user_prompt',
        'user_prompt',
        'branch_switched',
      ]);
    } finally {
      await tailer.stop();
    }
  });

  it('文件被截断（size < 已消费偏移）触发 reset=true 全量重放', async () => {
    const root = await makeTmpDir();
    const file = await makeSessionFile(
      root,
      '--tmp-live-proj--',
      '2026-01-01T10-00-00-000Z_sess-live.jsonl',
      toJsonl([
        header(),
        userEntry('u1', null, '第一段很长的提示内容用来撑大文件体积'),
        userEntry('u2', 'u1', '第二段同样很长的提示内容继续撑大文件体积'),
      ]),
    );

    const batches: LiveFactsBatch[] = [];
    const tailer = new PiLiveTailer({ sessionsRoot: root, pollIntervalMs: POLL_MS });
    await tailer.start((batch) => batches.push(batch));

    try {
      expect(batches).toHaveLength(1);
      expect(kindsOf(batches[0])).toEqual(['session_meta', 'user_prompt', 'user_prompt']);

      await writeFile(file, toJsonl([header(), userEntry('u1', null, '重写后只剩一条')]), 'utf8');
      await waitFor(() => batches.length >= 2, '截断后的重放批次');

      const replay = batches[1];
      expect(replay?.reset).toBe(true);
      expect(kindsOf(replay)).toEqual(['session_meta', 'user_prompt']);
      const texts = (replay?.events ?? [])
        .filter((event) => event.kind === 'user_prompt')
        .map((event) => (event.kind === 'user_prompt' ? event.text : ''));
      expect(texts).toEqual(['重写后只剩一条']);
    } finally {
      await tailer.stop();
    }
  });

  it('文件被删除后优雅忽略，不崩溃也不再发射', async () => {
    const root = await makeTmpDir();
    const file = await makeSessionFile(
      root,
      '--tmp-live-proj--',
      '2026-01-01T10-00-00-000Z_sess-live.jsonl',
      toJsonl([header(), userEntry('u1', null, '一')]),
    );

    const batches: LiveFactsBatch[] = [];
    const tailer = new PiLiveTailer({ sessionsRoot: root, pollIntervalMs: POLL_MS });
    await tailer.start((batch) => batches.push(batch));

    try {
      expect(batches).toHaveLength(1);
      await unlink(file);
      await sleep(120);
      expect(batches).toHaveLength(1);
    } finally {
      await tailer.stop();
    }
  });
});

// ============================================================================
// 6. stop() 生命周期
// ============================================================================

describe('PiLiveTailer — stop()', () => {
  it('stop() 后不再发射事件，且可重复调用', async () => {
    const root = await makeTmpDir();
    const file = await makeSessionFile(
      root,
      '--tmp-live-proj--',
      '2026-01-01T10-00-00-000Z_sess-live.jsonl',
      toJsonl([header(), userEntry('u1', null, '一')]),
    );

    const batches: LiveFactsBatch[] = [];
    const tailer = new PiLiveTailer({ sessionsRoot: root, pollIntervalMs: POLL_MS });
    await tailer.start((batch) => batches.push(batch));

    expect(batches).toHaveLength(1);
    await tailer.stop();
    await tailer.stop();

    await appendFile(file, toJsonl([userEntry('u2', 'u1', '停止之后的写入')]), 'utf8');
    await sleep(150);

    expect(batches).toHaveLength(1);

    // stop() 之后 start() 可以重新开始监听（不残留旧状态）。
    const restarted: LiveFactsBatch[] = [];
    await tailer.start((batch) => restarted.push(batch));
    try {
      expect(restarted.length).toBeGreaterThanOrEqual(1);
      expect(restarted[0]?.reset).toBe(true);
      const texts = (restarted[0]?.events ?? [])
        .filter((event) => event.kind === 'user_prompt')
        .map((event) => (event.kind === 'user_prompt' ? event.text : ''));
      expect(texts).toEqual(['一', '停止之后的写入']);
    } finally {
      await tailer.stop();
    }
  });

  it('caps per-file seenEntryIds (4096) and callIndex (1024) with FIFO eviction', async () => {
    const root = await makeTmpDir();
    const file = path.join(root, 'long-session.jsonl');
    const rows: Json[] = [header({ id: 'sess-fifo' })];

    let parent: string | null = null;
    for (let i = 0; i < 4150; i += 1) {
      const id = `u-${i}`;
      rows.push(userEntry(id, parent, `m-${i}`));
      parent = id;
    }
    for (let i = 0; i < 1050; i += 1) {
      const id = `a-${i}`;
      rows.push(
        assistantEntry(id, parent, [
          { type: 'toolCall', id: `call-${i}`, name: 'read_file', arguments: { path: `f-${i}.ts` } },
        ]),
      );
      parent = id;
    }
    await writeFile(file, toJsonl(rows), 'utf8');

    const batches: LiveFactsBatch[] = [];
    const tailer = new PiLiveTailer({ sessionsRoot: root, pollIntervalMs: POLL_MS });
    try {
      await tailer.start((batch) => batches.push(batch));
      expect(batches.length).toBeGreaterThanOrEqual(1);

      const trackedMap = (tailer as unknown as {
        tracked: Map<string, { seenEntryIds: Set<string>; callIndex: Map<string, string> }>;
      }).tracked;
      const cursor = trackedMap.get(path.resolve(file));
      expect(cursor).toBeDefined();
      expect(cursor!.seenEntryIds.size).toBe(4096);
      expect(cursor!.seenEntryIds.has('u-0')).toBe(false);
      expect(cursor!.seenEntryIds.has('a-1049')).toBe(true);
      expect(cursor!.callIndex.size).toBe(1024);
      expect(cursor!.callIndex.has('call-0')).toBe(false);
      expect(cursor!.callIndex.has('call-1049')).toBe(true);
    } finally {
      await tailer.stop();
    }
  });

  it('超过 maxFullReplayBytes 的大文件仅回放首行头 + 尾窗，保留 sessionId/cwd 且后续增量衔接正常', async () => {
    const root = await makeTmpDir();
    const rows: Json[] = [header({ id: 'sess-huge-tail', cwd: '/tmp/huge-proj' })];
    let parent: string | null = null;
    for (let i = 0; i < 60; i += 1) {
      const id = `u-${i}`;
      rows.push(userEntry(id, parent, `历史长消息 ${i}：${'x'.repeat(240)}`));
      parent = id;
    }
    const file = await makeSessionFile(
      root,
      '--tmp-huge-proj--',
      '2026-01-01T10-00-00-000Z_sess-huge-tail.jsonl',
      toJsonl(rows),
    );

    const batches: LiveFactsBatch[] = [];
    const tailer = new PiLiveTailer({
      sessionsRoot: root,
      pollIntervalMs: POLL_MS,
      maxFullReplayBytes: 4096,
      tailWindowBytes: 2048,
    });
    try {
      await tailer.start((batch) => batches.push(batch));
      expect(batches.length).toBeGreaterThanOrEqual(1);
      const initial = batches[0]!;
      expect(initial.reset).toBe(true);
      expect(initial.sessionId).toBe('sess-huge-tail');
      expect(initial.cwd).toBe('/tmp/huge-proj');
      expect(initial.warnings).toEqual([]);
      const prompts = initial.events
        .filter((ev) => ev.kind === 'user_prompt')
        .map((ev) => (ev.kind === 'user_prompt' ? ev.text : ''));
      // 跳过早期历史，保留尾部最新消息
      expect(prompts.some((t) => t.startsWith('历史长消息 0：'))).toBe(false);
      expect(prompts.some((t) => t.startsWith('历史长消息 59：'))).toBe(true);

      // 后续增量追加仍可正常衔接
      await appendFile(file, toJsonl([userEntry('u-60', 'u-59', '增量新消息 60')]), 'utf8');
      await waitFor(() => batches.length >= 2, '大文件尾窗后增量批次');
      expect(batches[1]?.reset).toBe(false);
      expect(
        batches[1]?.events.some(
          (ev) => ev.kind === 'user_prompt' && ev.text === '增量新消息 60',
        ),
      ).toBe(true);
    } finally {
      await tailer.stop();
    }
  });
});
