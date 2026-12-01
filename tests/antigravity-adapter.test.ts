import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { CompositeLiveIngestion } from '../src/adapters/composite-ingestion.js';
import { LiveDaemon } from '../src/app/live-daemon.js';
import {
  AntigravityTranscriptParser,
  cleanAgyUserContent,
  decodeAgyArgValue,
  parseAntigravityTranscript,
} from '../src/adapters/antigravity/parser.js';
import {
  readAntigravityConversations,
  parseWorkspaceCwd,
} from '../src/adapters/antigravity/db-reader.js';
import { AntigravityLiveTailer } from '../src/adapters/antigravity/live-tailer.js';
import { classifyAction, normalizeErrorFingerprint } from '../src/domain/action-classifier.js';
import { SessionEngine, buildWorkspaceSummaries } from '../src/domain/index.js';
import type {
  ActionFinishedFact,
  ActionStartedFact,
  AssistantNoteFact,
  FactEvent,
  PlanUpdatedFact,
} from '../src/domain/types.js';
import type {
  IpcServerPort,
  LiveFactsBatch,
  LiveIngestionPort,
} from '../src/ports/live.js';
import type { SemanticDiagnoserPort } from '../src/ports/index.js';
import type { SemanticAnnotation } from '../src/domain/types.js';

/**
 * Antigravity 只读适配器测试。
 *
 * 全部以 **真实 AGY 磁盘格式** 为蓝本：transcript.jsonl 是 append-only 步骤日志，
 * tool_call args 的每个值被再次 JSON 字符串化，GENERIC 行按顺序与 tool_call 配对。
 * 数据库部分用临时 SQLite 文件（创建 → 读 → 改状态 → 再读），不触真实 ~/.gemini。
 */

type Json = Record<string, unknown>;

const CONV = 'conv-0001';
const CWD = '/Users/dev/proj';
const TS = '2026-01-01T10:00:00Z';

// ============================================================================
// Fixture 构造（紧贴真实 transcript.jsonl 行格式）
// ============================================================================

function userInput(content: string, source = 'USER_EXPLICIT', step = 0): Json {
  return { step_index: step, source, type: 'USER_INPUT', status: 'DONE', created_at: TS, content };
}

function planner(
  step: number,
  toolCalls: readonly Json[],
  extra: Json = {},
): Json {
  return {
    step_index: step,
    source: 'MODEL',
    type: 'PLANNER_RESPONSE',
    status: 'DONE',
    created_at: TS,
    content: '',
    tool_calls: toolCalls,
    ...extra,
  };
}

function generic(step: number, content: string, extra: Json = {}): Json {
  return {
    step_index: step,
    source: 'MODEL',
    type: 'GENERIC',
    status: 'DONE',
    created_at: TS,
    content,
    ...extra,
  };
}

/** AGY 的真实参数形态：每个值（字符串 / 数组 / 布尔…）都是「JSON 字符串化一次」。 */
function agyArgs(entries: readonly (readonly [string, unknown])[]): Json {
  const args: Json = {};
  for (const [key, value] of entries) {
    args[key] = JSON.stringify(value);
  }
  return args;
}

function toJsonl(rows: readonly Json[]): string {
  return `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`;
}

function parse(rows: readonly Json[]): {
  events: readonly FactEvent[];
  parser: AntigravityTranscriptParser;
  warnings: readonly string[];
} {
  const parser = new AntigravityTranscriptParser({ sessionId: CONV, cwd: CWD });
  const result = parser.feed(toJsonl(rows));
  return { events: result.events, parser, warnings: result.warnings };
}

const started = (events: readonly FactEvent[]): readonly ActionStartedFact[] =>
  events.filter((event): event is ActionStartedFact => event.kind === 'action_started');

const finished = (events: readonly FactEvent[]): readonly ActionFinishedFact[] =>
  events.filter((event): event is ActionFinishedFact => event.kind === 'action_finished');

// ============================================================================
// 1) double-JSON args 解包
// ============================================================================

describe('decodeAgyArgValue', () => {
  it('解开一层 JSON 字符串（字符串 / 数组 / 布尔 / 数字）', () => {
    expect(decodeAgyArgValue('"/Users/dev/a.ts"')).toBe('/Users/dev/a.ts');
    expect(decodeAgyArgValue(JSON.stringify([{ path: 'a.ts' }]))).toEqual([
      { path: 'a.ts' },
    ]);
    expect(decodeAgyArgValue('true')).toBe(true);
    expect(decodeAgyArgValue('5000')).toBe(5000);
  });

  it('只解一层：解完仍是字符串就停在字符串', () => {
    expect(decodeAgyArgValue('"\\"/Users/dev/b.ts\\""')).toBe('"/Users/dev/b.ts"');
  });

  it('不是 JSON（普通文本 / 被截断的超长 edits）原样返回，不抛异常', () => {
    expect(decodeAgyArgValue('Inspect uploaded zip')).toBe('Inspect uploaded zip');
    const truncated = '[{"hunks":[{"replacement":"aaa';
    expect(decodeAgyArgValue(truncated)).toBe(truncated);
    expect(decodeAgyArgValue(undefined)).toBeUndefined();
  });

  it('run_command 的 CommandLine 解包后落到 command 字段', () => {
    const command = 'hc run --task wave-1 && npm run typecheck';
    const { events } = parse([
      planner(1, [{ name: 'run_command', args: agyArgs([['CommandLine', command]]) }]),
      generic(2, 'Command exited with code 0.'),
    ]);
    const [fact] = started(events);
    expect(fact?.command).toBe(command);
    expect(fact?.category).toBe('verify');
  });
});

// ============================================================================
// 2) USER_INPUT 标签清理
// ============================================================================

describe('USER_INPUT 清洗', () => {
  it('剥掉 CONTEXT_SUMMARY / ADDITIONAL_METADATA / USER_REQUEST 包装', () => {
    const raw = [
      '<USER_REQUEST>',
      '把这个卡片的间距改一下',
      '</USER_REQUEST>',
      '<ADDITIONAL_METADATA>',
      'The current local time is: 2026-01-01T10:00:00+08:00.',
      '</ADDITIONAL_METADATA>',
      '<CONTEXT_SUMMARY>',
      '早前对话的摘要，长得很',
      '</CONTEXT_SUMMARY>',
    ].join('\n');
    expect(cleanAgyUserContent(raw)).toBe('把这个卡片的间距改一下');

    const { events } = parse([userInput(raw)]);
    expect(events).toHaveLength(1);
    const [prompt] = events;
    expect(prompt?.kind).toBe('user_prompt');
    expect(prompt?.kind === 'user_prompt' ? prompt.text : '').toBe('把这个卡片的间距改一下');
  });

  it('忽略 /compact 与清洗后为空的行', () => {
    const { events } = parse([
      userInput('<USER_REQUEST>\n/compact\n</USER_REQUEST>', 'USER_EXPLICIT', 0),
      userInput('<ADDITIONAL_METADATA>only metadata</ADDITIONAL_METADATA>', 'USER_EXPLICIT', 1),
      userInput('系统注入的输入不算用户意图', 'SYSTEM', 2),
    ]);
    expect(events).toHaveLength(0);
  });
});

// ============================================================================
// 3) update_steps / update_focus 过滤
// ============================================================================

describe('纯状态工具过滤', () => {
  it('update_steps / update_focus 不发 action 事实，但仍占位消耗自己的 GENERIC', () => {
    const { events, parser } = parse([
      planner(
        1,
        [
          { name: 'update_steps', args: agyArgs([['steps', [{ status: 'pending', title: 'x' }]]]) },
          { name: 'update_focus', args: agyArgs([['focus', 'Inspecting live daemon']]) },
        ],
        { thinking: 'planning' },
      ),
      generic(2, 'Steps updated'),
      generic(3, 'Focus updated'),
      // 后续真实工具：如果队列错位，这条 GENERIC 会去配 update_focus 而丢掉 finished。
      planner(4, [{ name: 'read_file', args: agyArgs([['Path', '/Users/dev/proj/a.ts']]) }]),
      generic(5, 'Showing lines 1-10 of 10'),
    ]);

    const actions = started(events);
    expect(actions).toHaveLength(1);
    expect(actions[0]?.tool).toBe('read_file');
    expect(actions[0]?.targetPath).toBe('/Users/dev/proj/a.ts');
    expect(actions[0]?.category).toBe('inspect');
    expect(finished(events)).toHaveLength(1);
    expect(parser.pendingToolCount).toBe(0);

    // focus 被抽出来交给 tailer 转成 lifecycle（不污染动作数）
    expect(parser.takePendingFocus()).toEqual({ detail: 'Inspecting live daemon', ts: Date.parse(TS) });
  });
});

// ============================================================================
// 4) mcp_agy-fast_fast_apply_edits 多文件
// ============================================================================

describe('apply_edits 多文件路径', () => {
  it('为每个文件发一条 action_started，并用唯一 GENERIC 一起收尾', () => {
    const edits = [
      { hunks: [{ startLine: 1, endLine: 2, replacement: 'a' }], path: 'src/a.ts' },
      { create: 'export const b = 1;\n', path: 'src/b.ts' },
      { hunks: [{ startLine: 5, endLine: 6, replacement: 'c' }], path: '/Users/dev/proj/src/c.ts' },
    ];
    const { events, parser } = parse([
      planner(1, [
        {
          name: 'mcp_agy-fast_fast_apply_edits',
          args: agyArgs([
            ['cwd', CWD],
            ['edits', edits],
            ['bestEffort', true],
          ]),
        },
      ]),
      generic(2, 'Applied 3 edits'),
    ]);

    const actions = started(events);
    expect(actions.map((fact) => fact.targetPath)).toEqual([
      '/Users/dev/proj/src/a.ts',
      '/Users/dev/proj/src/b.ts',
      '/Users/dev/proj/src/c.ts',
    ]);
    expect(new Set(actions.map((fact) => fact.category))).toEqual(new Set(['mutate']));
    // 每个文件一个 callId，但都指向同一个工具调用批次
    expect(actions[0]?.callId).toBe(`${CONV}:s1#0#0`);
    expect(actions[2]?.callId).toBe(`${CONV}:s1#0#2`);

    const results = finished(events);
    expect(results).toHaveLength(3);
    expect(results.map((fact) => fact.callId)).toEqual(actions.map((fact) => fact.callId));
    expect(results.every((fact) => fact.isError === false)).toBe(true);
    expect(parser.pendingToolCount).toBe(0);
  });

  it('截断的 apply_edits 里 hunk 的 "target" 不会被误识别为改动文件路径', () => {
    // 真实形态：edits 被 AGY 截断（JSON 不可解析），hunk 的 target 是源码片段而非路径。
    const truncated =
      '[{"hunks":[{"startLine":1,"endLine":2,"target":"cp \\"$BIN\\" \\"$APP/MacOS/$APP_NAME\\""}],"path":"scripts/build-app.sh"},{"hunks":[{"replacement":"tail';
    const { events } = parse([
      planner(1, [
        {
          name: 'mcp_agy-fast_fast_apply_edits',
          args: { cwd: JSON.stringify(CWD), edits: JSON.stringify(truncated) },
        },
      ]),
      generic(2, 'Applied 1 edit'),
    ]);

    const actions = started(events);
    expect(actions).toHaveLength(1);
    expect(actions[0]?.category).toBe('mutate');
    expect(actions[0]?.targetPath).toBe(`${CWD}/scripts/build-app.sh`);
    expect(actions[0]?.targetPath).not.toContain('$APP_NAME');
    expect(finished(events)).toHaveLength(1);
  });

  it('edits 被 AGY 截断（JSON 不可解析）时仍能记一条 mutate，且不崩', () => {
    const truncated = '[{"hunks":[{"endLine":5,"replacement":"aaa';
    const { events } = parse([
      planner(1, [
        {
          name: 'mcp_agy-fast_fast_apply_edits',
          args: { cwd: JSON.stringify(CWD), edits: JSON.stringify(truncated) },
        },
      ]),
      generic(2, 'Applied 1 edit'),
    ]);
    const actions = started(events);
    expect(actions).toHaveLength(1);
    expect(actions[0]?.category).toBe('mutate');
    expect(actions[0]?.targetPath).toBeUndefined();
    expect(finished(events)).toHaveLength(1);
  });
});

// ============================================================================
// 5) run_command / run_checks 归类 + GENERIC 配对
// ============================================================================

describe('命令归类与 GENERIC 配对', () => {
  it('run_command：hc run 保持原始命令，npm run typecheck 归 verify', () => {
    const { events } = parse([
      planner(1, [
        { name: 'run_command', args: agyArgs([['CommandLine', 'hc run --task wave-1']]) },
        { name: 'run_command', args: agyArgs([['CommandLine', 'npm run typecheck']]) },
      ]),
      generic(2, 'Command exited with code 0.'),
      generic(3, 'Command exited with code 0.'),
    ]);
    const actions = started(events);
    expect(actions).toHaveLength(2);
    expect(actions[0]?.command).toBe('hc run --task wave-1');
    expect(actions[0]?.category).toBe(classifyAction('run_command', { command: 'hc run --task wave-1' }));
    expect(actions[1]?.category).toBe('verify');
    expect(finished(events).map((fact) => fact.callId)).toEqual(actions.map((fact) => fact.callId));
  });

  it('GENERIC 报错：status/error/exit code 三种信号都算 isError 并产生指纹', () => {
    const { events } = parse([
      planner(1, [
        { name: 'run_command', args: agyArgs([['CommandLine', 'npm test']]) },
        { name: 'run_command', args: agyArgs([['CommandLine', 'npm test']]) },
        { name: 'run_command', args: agyArgs([['CommandLine', 'npm test']]) },
      ]),
      generic(2, 'Created At: 2026-01-01T10:00:00+08:00\nCompleted At: 2026-01-01T10:00:09+08:00\nCommand exited with code 1.\n\nCommand output:\nAssertionError: expected 1 to be 2'),
      generic(3, '', { status: 'ERROR', error: 'Tool crashed' }),
      generic(4, 'Command exited with code 0.'),
    ]);

    const results = finished(events);
    expect(results).toHaveLength(3);
    expect(results[0]?.isError).toBe(true);
    expect(results[0]?.durationMs).toBe(9000);
    // 噪音头（Created At / Completed At）不进摘要
    expect(results[0]?.errorSummary?.startsWith('Command exited with code 1.')).toBe(true);
    expect(results[0]?.errorFingerprint).toBe(
      normalizeErrorFingerprint(results[0]?.errorSummary ?? ''),
    );
    expect(results[1]?.isError).toBe(true);
    expect(results[1]?.errorSummary).toBe('Tool crashed');
    expect(results[2]?.isError).toBe(false);
    expect(results[2]?.errorSummary).toBeUndefined();
  });

  it('run_checks：多条命令取最高优先级分类（verify）', () => {
    const { events } = parse([
      planner(1, [
        {
          name: 'mcp_agy-fast_fast_run_checks',
          args: agyArgs([
            ['cwd', CWD],
            [
              'commands',
              [
                { name: 'grep', command: 'grep -rn "foo" src/' },
                { name: 'ts', command: 'npm run typecheck && npm test' },
              ],
            ],
          ]),
        },
      ]),
      generic(2, 'all checks passed'),
    ]);
    const [fact] = started(events);
    expect(fact?.category).toBe('verify');
    expect(fact?.command).toContain('npm run typecheck');
  });

  it('GENERIC 多了不会崩，队列空了就忽略', () => {
    const { events, parser, warnings } = parse([
      planner(1, [{ name: 'read_file', args: agyArgs([['Path', '/Users/dev/proj/a.ts']]) }]),
      generic(2, 'ok'),
      generic(3, 'orphan result'),
    ]);
    expect(finished(events)).toHaveLength(1);
    expect(parser.pendingToolCount).toBe(0);
    expect(warnings).toHaveLength(0);
  });
});

// ============================================================================
// 6) 最终 PLANNER_RESPONSE 闭合 Turn
// ============================================================================

describe('收尾 assistant_note', () => {
  it('无 tool_calls 且有内容时发 assistant_note（stopReason=stop）闭合 Turn', () => {
    const { events } = parse([
      userInput('把 logo 换成新的'),
      planner(1, [{ name: 'run_command', args: agyArgs([['CommandLine', 'npm test']]) }], { thinking: 'x' }),
      generic(2, 'Command exited with code 0.'),
      planner(3, [], { content: '改好了，测试通过。', thinking: 'done', model: 'gemini-4-neon-high' }),
      // 纯 thinking 无内容：不该产生事实
      planner(4, [], { content: '   ' }),
    ]);

    const notes = events.filter((event) => event.kind === 'assistant_note');
    expect(notes).toHaveLength(1);
    const note = notes[0];
    expect(note?.kind === 'assistant_note' ? note.text : '').toBe('改好了，测试通过。');
    expect(note?.kind === 'assistant_note' ? note.stopReason : undefined).toBe('stop');
    expect(note?.kind === 'assistant_note' ? note.hasThinking : undefined).toBe(true);
    expect(note?.kind === 'assistant_note' ? note.model : undefined).toBe('gemini-4-neon-high');
  });

  it('CHECKPOINT 发 compaction 事实', () => {
    const { events } = parse([
      {
        step_index: 9,
        source: 'SYSTEM',
        type: 'CHECKPOINT',
        status: 'DONE',
        created_at: TS,
        tokens_before: 120_000,
        content: 'compressed earlier turns',
      },
    ]);
    expect(events).toHaveLength(1);
    const [fact] = events;
    expect(fact?.kind).toBe('compaction');
    expect(fact?.kind === 'compaction' ? fact.tokensBefore : undefined).toBe(120_000);
  });

  it('事实链 parentId 连续（首条为 null）', () => {
    const { events } = parse([
      userInput('hi'),
      planner(1, [{ name: 'read_file', args: agyArgs([['Path', '/Users/dev/proj/a.ts']]) }]),
      generic(2, 'ok'),
    ]);
    expect(events[0]?.parentId).toBeNull();
    for (let index = 1; index < events.length; index += 1) {
      expect(events[index]?.parentId).toBe(events[index - 1]?.id);
    }
  });
});

// ============================================================================
// 7) 临时 SQLite DB：只读读取 + 状态切换
// ============================================================================

interface TempAgy {
  root: string;
  dbPath: string;
  transcriptPath: string;
}

async function makeTempAgy(conversationId: string): Promise<TempAgy> {
  const root = await mkdtemp(path.join(os.tmpdir(), 'agy-adapter-'));
  const brainDir = path.join(root, 'brain', conversationId, '.system_generated', 'logs');
  await mkdir(brainDir, { recursive: true });
  return {
    root,
    dbPath: path.join(root, 'conversation_summaries.db'),
    transcriptPath: path.join(brainDir, 'transcript.jsonl'),
  };
}

function createSummariesDb(dbPath: string): DatabaseSync {
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE conversation_summaries (
      conversation_id text PRIMARY KEY,
      title text,
      status text,
      not_fully_idle numeric,
      last_modified_time datetime,
      workspace_uris text,
      parent_conversation_id text,
      killed numeric
    );
  `);
  return db;
}

/** AGY 真实的 datetime 文本形态：`2026-11-30 08:35:58.212837+00:00`。 */
function agyTimestamp(date: Date): string {
  return `${date.toISOString().replace('T', ' ').replace('Z', '+00:00')}`;
}

const tempRoots: string[] = [];

afterAll(async () => {
  for (const root of tempRoots) {
    await rm(root, { recursive: true, force: true });
  }
});

describe('db-reader（只读）', () => {
  it('读 workspace_uris 首条 file:// URI 为 cwd，并把 RUNNING 识别为 isRunning', async () => {
    const temp = await makeTempAgy(CONV);
    tempRoots.push(temp.root);
    const db = createSummariesDb(temp.dbPath);
    const now = new Date();
    db.prepare(
      `INSERT INTO conversation_summaries
       (conversation_id, title, status, not_fully_idle, last_modified_time, workspace_uris, parent_conversation_id, killed)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      CONV,
      '优化交互',
      'CASCADE_RUN_STATUS_RUNNING',
      1,
      agyTimestamp(now),
      JSON.stringify(['file:///Users/dev/proj', 'file:///Users/dev/other']),
      '',
      0,
    );
    db.prepare(
      `INSERT INTO conversation_summaries
       (conversation_id, title, status, not_fully_idle, last_modified_time, workspace_uris, parent_conversation_id, killed)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run('conv-killed', '被删掉的', 'CASCADE_RUN_STATUS_IDLE', 0, agyTimestamp(now), '[]', '', 1);
    db.close();

    const metas = readAntigravityConversations({ dbPath: temp.dbPath });
    expect(metas).toHaveLength(1);
    expect(metas[0]).toMatchObject({
      conversationId: CONV,
      title: '优化交互',
      cwd: '/Users/dev/proj',
      status: 'CASCADE_RUN_STATUS_RUNNING',
      isRunning: true,
    });
    expect(metas[0]?.lastModifiedAt).toBeGreaterThan(0);

    // 状态切到 IDLE 后重新读取：isRunning 必须翻转
    const writer = new DatabaseSync(temp.dbPath);
    writer
      .prepare(
        `UPDATE conversation_summaries SET status = ?, not_fully_idle = ? WHERE conversation_id = ?`,
      )
      .run('CASCADE_RUN_STATUS_IDLE', 0, CONV);
    writer.close();

    const after = readAntigravityConversations({ dbPath: temp.dbPath });
    expect(after[0]?.isRunning).toBe(false);
  });

  it('数据库不存在 / 损坏时优雅返回空数组，不抛异常', () => {
    expect(readAntigravityConversations({ dbPath: '/definitely/not/here.db' })).toEqual([]);
  });

  it('workspace_uris 解析：取首条 file://，decodeURIComponent', () => {
    expect(parseWorkspaceCwd('["file:///Users/dev/my%20proj"]')).toBe('/Users/dev/my proj');
    expect(parseWorkspaceCwd('["file:///Users/dev/a","file:///Users/dev/b"]')).toBe('/Users/dev/a');
    expect(parseWorkspaceCwd('not json')).toBe('');
  });
});

// ============================================================================
// 8) 增量尾随 + CompositeLiveIngestion
// ============================================================================

const POLL_MS = 60_000; // 只靠 pollOnce()，避免定时器带来时序抖动

describe('AntigravityLiveTailer', () => {
  let temp: TempAgy;

  beforeAll(async () => {
    temp = await makeTempAgy(CONV);
    tempRoots.push(temp.root);
  });

  async function seedDb(status: string, notFullyIdle: number): Promise<void> {
    const db = createSummariesDb(temp.dbPath);
    db.prepare(
      `INSERT INTO conversation_summaries
       (conversation_id, title, status, not_fully_idle, last_modified_time, workspace_uris, parent_conversation_id, killed)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      CONV,
      'AGY 主控会话',
      status,
      notFullyIdle,
      agyTimestamp(new Date()),
      JSON.stringify([`file://${CWD}`]),
      '',
      0,
    );
    db.close();
  }

  async function updateDbStatus(status: string, notFullyIdle: number): Promise<void> {
    const db = new DatabaseSync(temp.dbPath);
    db.prepare(
      `UPDATE conversation_summaries SET status = ?, not_fully_idle = ?, last_modified_time = ? WHERE conversation_id = ?`,
    ).run(status, notFullyIdle, agyTimestamp(new Date()), CONV);
    db.close();
  }

  it('首次回放 emit session_meta + reset，按 DB 状态补 executing_tool；增量只读新行', async () => {
    // 首屏：用户提问 + 一个尚未收尾的 run_command（AGY 正在 `hc wait` 之类）
    await writeFile(
      temp.transcriptPath,
      toJsonl([
        userInput('帮我把 worker 派出去', 'USER_EXPLICIT', 0),
        planner(1, [{ name: 'run_command', args: agyArgs([['CommandLine', 'hc run --task wave-1']]) }]),
      ]),
    );
    await seedDb('CASCADE_RUN_STATUS_RUNNING', 1);

    const batches: LiveFactsBatch[] = [];
    const tailer = new AntigravityLiveTailer({
      antigravityRoot: temp.root,
      dbPath: temp.dbPath,
      pollIntervalMs: POLL_MS,
      classifyAction,
      normalizeErrorFingerprint,
    });
    await tailer.start((batch) => batches.push(batch));
    await tailer.pollOnce();

    expect(batches).toHaveLength(1);
    const first = batches[0]!;
    expect(first.sessionId).toBe(CONV);
    expect(first.agentType).toBe('antigravity');
    expect(first.cwd).toBe(CWD);
    expect(first.reset).toBe(true);
    expect(first.events[0]?.kind).toBe('session_meta');
    expect(first.events[0]?.kind === 'session_meta' ? first.events[0].cwd : undefined).toBe(CWD);
    // 首屏链首事实挂在 session_meta 下
    expect(first.events[1]?.parentId).toBe(first.events[0]?.id);
    expect(started(first.events)).toHaveLength(1);
    const firstLifecycle = first.events.at(-1);
    expect(firstLifecycle?.kind).toBe('lifecycle');
    expect(firstLifecycle?.kind === 'lifecycle' ? firstLifecycle.state : undefined).toBe(
      'executing_tool',
    );
    expect(firstLifecycle?.kind === 'lifecycle' ? firstLifecycle.detail : undefined).toBe(
      'run_command',
    );

    // 增量：追加 GENERIC 收尾该工具 → 只读新行，reset=false，状态回到 thinking
    await writeFile(
      temp.transcriptPath,
      toJsonl([
        userInput('帮我把 worker 派出去', 'USER_EXPLICIT', 0),
        planner(1, [{ name: 'run_command', args: agyArgs([['CommandLine', 'hc run --task wave-1']]) }]),
        generic(2, 'worker finished'),
      ]),
    );
    await tailer.pollOnce();

    expect(batches.length).toBe(2);
    const second = batches[1]!;
    expect(second.reset).toBe(false);
    expect(second.events.some((event) => event.kind === 'session_meta')).toBe(false);
    const finishedFacts = finished(second.events);
    expect(finishedFacts).toHaveLength(1);
    expect(finishedFacts[0]?.tool).toBe('run_command');
    expect(finishedFacts[0]?.isError).toBe(false);
    // 工具全部收尾（DB 仍在跑）→ 补一条 thinking，而不是继续报 executing_tool
    const secondLifecycles = second.events.filter((event) => event.kind === 'lifecycle');
    expect(secondLifecycles).toHaveLength(1);
    expect(secondLifecycles[0]?.kind === 'lifecycle' ? secondLifecycles[0].state : undefined).toBe(
      'thinking',
    );

    // DB 翻成 IDLE：即使 transcript 没有任何新行，也必须补一条 idle（权威状态同步）
    await updateDbStatus('CASCADE_RUN_STATUS_IDLE', 0);
    await tailer.pollOnce();

    expect(batches.length).toBe(3);
    const third = batches[2]!;
    expect(third.reset).toBe(false);
    expect(third.events).toHaveLength(1);
    const idle = third.events[0];
    expect(idle?.kind).toBe('lifecycle');
    expect(idle?.kind === 'lifecycle' ? idle.state : undefined).toBe('idle');

    // 状态已经是 idle，再次轮询不得重复发 lifecycle（避免事实膨胀）
    await tailer.pollOnce();
    expect(batches.length).toBe(3);

    // 停止后不再产生新批次
    await tailer.stop();
  });

  it('update_focus 与重启运行并存时，只发一条 executing_tool（focus 不得把状态降级成 thinking）', async () => {
    const conv3 = 'conv-focus';
    const temp3 = await makeTempAgy(conv3);
    tempRoots.push(temp3.root);
    const db = createSummariesDb(temp3.dbPath);
    db.prepare(
      `INSERT INTO conversation_summaries
       (conversation_id, title, status, not_fully_idle, last_modified_time, workspace_uris, parent_conversation_id, killed)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      conv3,
      'focus 会话',
      'CASCADE_RUN_STATUS_RUNNING',
      1,
      agyTimestamp(new Date()),
      JSON.stringify([`file://${CWD}`]),
      '',
      0,
    );
    db.close();

    await writeFile(
      temp3.transcriptPath,
      toJsonl([
        userInput('把 worker 派出去并盯着', 'USER_EXPLICIT', 0),
        planner(1, [
          { name: 'update_focus', args: agyArgs([['focus', 'Waiting for workers to finish']]) },
          { name: 'run_command', args: agyArgs([['CommandLine', 'hc wait --all']]) },
        ]),
      ]),
    );

    const batches: LiveFactsBatch[] = [];
    const tailer = new AntigravityLiveTailer({
      antigravityRoot: temp3.root,
      dbPath: temp3.dbPath,
      pollIntervalMs: POLL_MS,
    });
    await tailer.start((batch) => batches.push(batch));

    expect(batches).toHaveLength(1);
    const lifecycles = batches[0]!.events.filter((event) => event.kind === 'lifecycle');
    expect(lifecycles).toHaveLength(1);
    const only = lifecycles[0];
    expect(only?.kind === 'lifecycle' ? only.state : undefined).toBe('executing_tool');
    expect(only?.kind === 'lifecycle' ? only.detail : undefined).toBe('focus · Waiting for workers to finish');
    await tailer.stop();
  });

  it('DB 不可用时兜底扫描 brain/ 目录，并从 SYSTEM_MESSAGE / 工具参数推断 cwd', async () => {
    const conv2 = 'conv-fallback';
    const temp2 = await makeTempAgy(conv2);
    tempRoots.push(temp2.root);
    await writeFile(
      temp2.transcriptPath,
      toJsonl([
        {
          step_index: 0,
          source: 'SYSTEM',
          type: 'SYSTEM_MESSAGE',
          status: 'DONE',
          created_at: TS,
          content: 'Workspace: /Users/dev/fallback-proj',
        },
        userInput('跑一下测试'),
        planner(1, [{ name: 'run_command', args: agyArgs([['CommandLine', 'npm test']]) }]),
        generic(2, 'Command exited with code 0.'),
      ]),
    );

    const batches: LiveFactsBatch[] = [];
    const tailer = new AntigravityLiveTailer({
      antigravityRoot: temp2.root,
      dbPath: path.join(temp2.root, 'missing.db'),
      pollIntervalMs: POLL_MS,
    });
    await tailer.start((batch) => batches.push(batch));

    expect(batches).toHaveLength(1);
    const batch = batches[0]!;
    expect(batch.cwd).toBe('/Users/dev/fallback-proj');
    expect(batch.reset).toBe(true);
    // 状态未知（没有 DB）：不发 lifecycle 猜测
    expect(batch.events.some((event) => event.kind === 'lifecycle')).toBe(false);
    expect(finished(batch.events)).toHaveLength(1);
    await tailer.stop();
  });

  it('buildSessionMeta 与 AntigravityLiveTailer 透传 parentConversationId 为 session_meta.parentSession', async () => {
    const parser = new AntigravityTranscriptParser({ sessionId: 'child-conv', cwd: CWD });
    const metaWithParent = parser.buildSessionMeta(1_700_000_000_000, CWD, 'parent-conv');
    expect(metaWithParent.parentSession).toBe('parent-conv');
    const metaWithoutParent = parser.buildSessionMeta(1_700_000_000_000, CWD, '');
    expect(metaWithoutParent.parentSession).toBeUndefined();

    const childConv = 'conv-child-hydro';
    const childTemp = await makeTempAgy(childConv);
    tempRoots.push(childTemp.root);
    const db = createSummariesDb(childTemp.dbPath);
    db.prepare(
      `INSERT INTO conversation_summaries
       (conversation_id, title, status, not_fully_idle, last_modified_time, workspace_uris, parent_conversation_id, killed)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      childConv,
      'Hydrogen 子任务',
      'CASCADE_RUN_STATUS_RUNNING',
      1,
      agyTimestamp(new Date()),
      JSON.stringify([`file://${CWD}`]),
      '',
      0,
    );
    db.close();

    await writeFile(
      childTemp.transcriptPath,
      toJsonl([userInput('You are fixing bug 1', 'USER_EXPLICIT', 0)]),
    );

    const batches: LiveFactsBatch[] = [];
    const tailer = new AntigravityLiveTailer({
      antigravityRoot: childTemp.root,
      dbPath: childTemp.dbPath,
      pollIntervalMs: POLL_MS,
    });
    await tailer.start((b) => batches.push(b));
    expect(batches).toHaveLength(1);
    const firstMeta = batches[0]!.events.find((e) => e.kind === 'session_meta');
    expect(firstMeta?.kind === 'session_meta' ? firstMeta.parentSession : undefined).toBeUndefined();

    // 后续 DB 中补全了 parent_conversation_id → 增量补发 session_meta.parentSession
    const dbUpdate = new DatabaseSync(childTemp.dbPath);
    dbUpdate
      .prepare(`UPDATE conversation_summaries SET parent_conversation_id = ? WHERE conversation_id = ?`)
      .run('conv-parent-main', childConv);
    dbUpdate.close();

    await tailer.pollOnce();
    expect(batches).toHaveLength(2);
    expect(batches[1]!.reset).toBe(false);
    const updatedMeta = batches[1]!.events.find((e) => e.kind === 'session_meta');
    expect(updatedMeta?.kind === 'session_meta' ? updatedMeta.parentSession : undefined).toBe(
      'conv-parent-main',
    );
    await tailer.stop();
  });
});

describe('CompositeLiveIngestion', () => {
  it('并发启动多个子源、转发所有 batch、stop 用 allSettled 容错', async () => {
    const seen: string[] = [];
    const started: string[] = [];
    const stopped: string[] = [];

    const source = (
      name: string,
      failStart = false,
      failStop = false,
    ): LiveIngestionPort => ({
      async start(onBatch) {
        if (failStart) throw new Error(`${name} start boom`);
        started.push(name);
        onBatch({
          sessionId: `${name}-session`,
          agentType: name,
          cwd: '/Users/dev/proj',
          sourcePath: `/tmp/${name}.jsonl`,
          events: [],
          warnings: [],
        });
      },
      async stop() {
        stopped.push(name);
        if (failStop) throw new Error(`${name} stop boom`);
      },
    });

    const logs: string[] = [];
    const composite = new CompositeLiveIngestion(
      [source('pi'), source('antigravity', false, true), source('broken', true)],
      { onLog: (message) => logs.push(message) },
    );

    await composite.start((batch) => seen.push(`${batch.agentType}:${batch.sessionId}`));
    await expect(composite.stop()).resolves.toBeUndefined();

    expect(composite.sourceCount).toBe(3);
    expect(started).toEqual(['pi', 'antigravity']);
    expect(seen.sort()).toEqual(['antigravity:antigravity-session', 'pi:pi-session']);
    expect(stopped.sort()).toEqual(['antigravity', 'pi']);
    expect(logs.some((message) => message.includes('start boom'))).toBe(true);
    expect(logs.some((message) => message.includes('stop boom'))).toBe(true);
  });

  it('空子源列表也是合法配置', async () => {
    const composite = new CompositeLiveIngestion([]);
    await expect(composite.start(() => undefined)).resolves.toBeUndefined();
    await expect(composite.stop()).resolves.toBeUndefined();
  });
});

// ============================================================================
// 9) 整段解析入口（parseAntigravityTranscript）冒烟
// ============================================================================

describe('parseAntigravityTranscript', () => {
  it('整段解析返回 cwd / events / warnings', () => {
    const content = toJsonl([
      {
        step_index: 0,
        source: 'SYSTEM',
        type: 'SYSTEM_MESSAGE',
        status: 'DONE',
        created_at: TS,
        content: 'Workspace: /Users/dev/from-system-msg',
      },
      userInput('hi'),
    ]);
    const result = parseAntigravityTranscript(content, { sessionId: CONV });
    expect(result.sessionId).toBe(CONV);
    expect(result.cwd).toBe('/Users/dev/from-system-msg');
    expect(result.events.map((event) => event.kind)).toEqual(['user_prompt']);
    expect(result.warnings).toEqual([]);
  });

  it('损坏行只产生 warning，不中断后续行', () => {
    const content = `${JSON.stringify(userInput('hi'))}\n{not json}\n`;
    const result = parseAntigravityTranscript(content, { sessionId: CONV, cwd: CWD });
    expect(result.events).toHaveLength(1);
    expect(result.warnings).toHaveLength(1);
  });
});

// ============================================================================
// 10) Daemon 侧：AGY 在等 Pi worker 时不能被误判 stalled
// ============================================================================

describe('LiveDaemon · Antigravity 等待 worker 不算 stalled', () => {
  const TS0 = 1_800_000_000_000;
  const SHARED_CWD = '/Users/dev/shared-proj';

  function metaFact(sessionId: string, agentType: string, ts: number): FactEvent {
    return {
      kind: 'session_meta',
      id: `${sessionId}:meta`,
      parentId: null,
      ts,
      sessionId,
      cwd: SHARED_CWD,
      agentType,
    };
  }

  function lifecycleFact(
    sessionId: string,
    state: 'idle' | 'thinking' | 'executing_tool',
    ts: number,
  ): FactEvent {
    return {
      kind: 'lifecycle',
      id: `${sessionId}:lifecycle:${ts}:${state}`,
      parentId: `${sessionId}:meta`,
      ts,
      state,
    };
  }

  function actionFact(sessionId: string, callId: string, ts: number): FactEvent {
    return {
      kind: 'action_started',
      id: `${sessionId}:${callId}`,
      parentId: `${sessionId}:meta`,
      ts,
      callId,
      tool: 'run_command',
      category: 'verify',
      command: 'npm run typecheck',
    };
  }

  function batch(
    sessionId: string,
    agentType: string,
    events: readonly FactEvent[],
    reset: boolean,
  ): LiveFactsBatch {
    return {
      sessionId,
      agentType,
      cwd: SHARED_CWD,
      sourcePath: `/tmp/${sessionId}.jsonl`,
      events,
      reset,
      warnings: [],
    };
  }

  it('同 cwd 还有活着的 Pi worker 时 AGY 保持 executing_tool，worker 收工后才标 stalled', () => {
    const clock = { value: TS0 };
    const diagnoser: SemanticDiagnoserPort = {
      name: 'fake-diagnoser',
      async diagnose(request): Promise<SemanticAnnotation> {
        return {
          id: `ann:${request.episode.id}`,
          targetEpisodeId: request.episode.id,
          verdict: 'uncertain',
          confidence: 'low',
          citedFactIds: [],
          verificationStatus: 'degraded_offline',
          oneLineSummary: 'fake',
          createdAt: TS0,
        };
      },
    };
    const ipc: IpcServerPort = {
      socketPath: '/tmp/agentpulse-test.sock',
      async start() {},
      broadcast() {},
      async stop() {},
    };
    const daemon = new LiveDaemon({
      ingestion: {
        async start() {},
        async stop() {},
      },
      ipc,
      diagnoser,
      createEngine: () => new SessionEngine(),
      now: () => clock.value,
    });

    // AGY 正在 `hc wait`（DB 说 RUNNING，但 transcript 已经没有新行了）
    daemon.handleBatch(
      batch('agy-1', 'antigravity', [metaFact('agy-1', 'antigravity', TS0), lifecycleFact('agy-1', 'executing_tool', TS0)], true),
    );
    // 同 cwd 的 Pi worker 在干活
    daemon.handleBatch(
      batch('pi-1', 'pi', [metaFact('pi-1', 'pi', TS0), actionFact('pi-1', 'call-1', TS0)], true),
    );

    const snapshotOf = (sessionId: string): string =>
      daemon.getSnapshots().find((snapshot) => snapshot.sessionId === sessionId)?.liveState ?? 'missing';

    expect(snapshotOf('agy-1')).toBe('executing_tool');

    // 超过 stallTimeoutMs（默认 90s）：worker 又出了新动作，AGY 依然没有新行
    clock.value = TS0 + 200_000;
    daemon.handleBatch(
      batch('pi-1', 'pi', [actionFact('pi-1', 'call-2', clock.value)], false),
    );
    daemon.checkStalled();
    expect(snapshotOf('agy-1')).toBe('executing_tool');
    expect(snapshotOf('pi-1')).toBe('executing_tool');

    // worker 收工（idle）→ AGY 再没有任何同 cwd 的忙碌会话，这时才该判 stalled
    daemon.handleBatch(
      batch('pi-1', 'pi', [lifecycleFact('pi-1', 'idle', clock.value)], false),
    );
    daemon.checkStalled();
    expect(snapshotOf('agy-1')).toBe('stalled');
    expect(snapshotOf('pi-1')).toBe('idle');
  });
});

// ============================================================================
// 12) v0.7：0-Token 代码改动统计（edit_file / write_file / apply_edits）
// ============================================================================

describe('edit_file / write_file 的 0-Token 改动统计', () => {
  it('edit_file 用 Target / Replacement 计算行数增量与符号', () => {
    const { events } = parse([
      planner(1, [
        {
          name: 'edit_file',
          args: agyArgs([
            ['Path', 'src/auth.ts'],
            ['Target', 'function login() {\n  return 500;\n}'],
            ['Replacement', 'function login() {\n  return 200;\n}'],
          ]),
        },
      ]),
      generic(2, 'File edited successfully'),
    ]);

    const [action] = started(events);
    expect(action?.targetPath).toBe(`${CWD}/src/auth.ts`);
    expect(action?.addedLines).toBe(1);
    expect(action?.removedLines).toBe(1);
    expect(action?.changedSymbols).toContain('login');
  });

  it('write_file 把 Content 当作全新文件统计', () => {
    const { events } = parse([
      planner(1, [
        {
          name: 'write_file',
          args: agyArgs([
            ['Path', 'src/view.ts'],
            ['Content', 'export function beta() {\n  return 2;\n}'],
          ]),
        },
      ]),
      generic(2, 'File written'),
    ]);

    const [action] = started(events);
    expect(action?.targetPath).toBe(`${CWD}/src/view.ts`);
    expect(action?.addedLines).toBe(3);
    expect(action?.removedLines).toBe(0);
    expect(action?.changedSymbols).toContain('beta');
  });

  it('mcp_agy-fast_fast_write_file 单文件形态也能拿到路径与统计', () => {
    const { events } = parse([
      planner(1, [
        {
          name: 'mcp_agy-fast_fast_write_file',
          args: agyArgs([
            ['Path', 'src/fresh.ts'],
            ['Content', 'export function delta() {\n  return 4;\n}'],
          ]),
        },
      ]),
      generic(2, 'Wrote 1 file'),
    ]);

    const [action] = started(events);
    expect(action?.targetPath).toBe(`${CWD}/src/fresh.ts`);
    expect(action?.addedLines).toBe(3);
    expect(action?.changedSymbols).toContain('delta');
  });
});

describe('apply_edits 的逐文件统计累加', () => {
  it('同一文件多个 hunk 必顶累加行数，并合并符号', () => {
    const edits = [
      {
        path: 'src/a.ts',
        hunks: [
          { startLine: 1, endLine: 1, target: 'const a = 1;', replacement: 'const a = 2;\nconst extra = 3;' },
          {
            startLine: 5,
            endLine: 7,
            target: 'function gamma() {\n  return 1;\n}',
            replacement: 'function gamma() {\n  return 2;\n}',
          },
        ],
      },
    ];

    const { events } = parse([
      planner(1, [
        { name: 'mcp_agy-fast_fast_apply_edits', args: agyArgs([['cwd', CWD], ['edits', edits]]) },
      ]),
      generic(2, 'Applied 2 edits'),
    ]);

    const [action] = started(events);
    expect(action?.targetPath).toBe(`${CWD}/src/a.ts`);
    // hunk1: 删 1 增 2；hunk2: 删 1 增 1
    expect(action?.addedLines).toBe(3);
    expect(action?.removedLines).toBe(2);
    expect(action?.changedSymbols).toContain('gamma');
  });

  it('edits[].create 的全新文件内容也计入 addedLines', () => {
    const edits = [{ path: 'src/b.ts', create: 'export function beta() {\n  return 1;\n}' }];

    const { events } = parse([
      planner(1, [
        { name: 'mcp_agy-fast_fast_apply_edits', args: agyArgs([['cwd', CWD], ['edits', edits]]) },
      ]),
      generic(2, 'Created 1 file'),
    ]);

    const [action] = started(events);
    expect(action?.targetPath).toBe(`${CWD}/src/b.ts`);
    expect(action?.addedLines).toBe(3);
    expect(action?.removedLines).toBe(0);
    expect(action?.changedSymbols).toContain('beta');
  });

  it('多文件时每个文件各带自己的统计', () => {
    const edits = [
      { path: 'src/a.ts', create: 'export function alpha() {\n  return 1;\n}' },
      { path: 'src/b.ts', create: 'export function beta() {\n  return 2;\n}\nexport function betaTwo() {\n  return 3;\n}' },
    ];

    const { events } = parse([
      planner(1, [
        { name: 'mcp_agy-fast_fast_apply_edits', args: agyArgs([['cwd', CWD], ['edits', edits]]) },
      ]),
      generic(2, 'Applied 2 edits'),
    ]);

    const actions = started(events);
    expect(actions).toHaveLength(2);
    expect(actions[0]?.addedLines).toBe(3);
    expect(actions[1]?.addedLines).toBe(6);
    expect(actions[0]?.changedSymbols).toContain('alpha');
    expect(actions[1]?.changedSymbols).toEqual(expect.arrayContaining(['beta', 'betaTwo']));
  });

  it('截断的 edits 不会伪造统计（保持 category=mutate 即可）', () => {
    const truncated = '[{"hunks":[{"endLine":5,"replacement":"aaa';
    const { events } = parse([
      planner(1, [
        {
          name: 'mcp_agy-fast_fast_apply_edits',
          args: { cwd: JSON.stringify(CWD), edits: JSON.stringify(truncated) },
        },
      ]),
      generic(2, 'Applied 1 edit'),
    ]);

    const [action] = started(events);
    expect(action?.category).toBe('mutate');
    expect(action?.addedLines).toBeUndefined();
    expect(action?.removedLines).toBeUndefined();
    expect(action?.changedSymbols).toBeUndefined();
  });
});

// ============================================================================
// 12.1) v0.8：GENERIC 「lines +N」回填每文件 diffLines
// ============================================================================

describe('apply_edits 的 GENERIC 行数回填 diffLines', () => {
  it('action_started 拿不到行数时，从「- path: …, lines +N」回填每文件 diffLines', () => {
    // hunks 只有 startLine/endLine（没有 target/replacement）→ 拿不到增删行数。
    const edits = [
      { path: 'src/a.ts', hunks: [{ startLine: 1, endLine: 1 }] },
      { path: 'src/b.ts', hunks: [{ startLine: 2, endLine: 2 }] },
      { path: 'src/c.ts', hunks: [{ startLine: 3, endLine: 3 }] },
    ];

    const { events } = parse([
      planner(1, [
        { name: 'mcp_agy-fast_fast_apply_edits', args: agyArgs([['cwd', CWD], ['edits', edits]]) },
      ]),
      generic(
        2,
        [
          'Applied edits to 3 file(s):',
          '- src/a.ts: updated (1 match), lines +6',
          '- src/b.ts: created, lines +230',
          '- src/c.ts: updated (2 matches), lines -4',
          '',
        ].join('\n'),
      ),
    ]);

    const actions = started(events);
    // 截断导致参数侧完全没有行数。
    expect(actions.map((action) => action.addedLines)).toEqual([undefined, undefined, undefined]);
    expect(actions.map((action) => action.removedLines)).toEqual([undefined, undefined, undefined]);

    const results = finished(events);
    expect(results.map((result) => result.callId)).toEqual(actions.map((action) => action.callId));
    // 正数=净增，负数=净删。
    expect(results.map((result) => result.diffLines)).toEqual([6, 230, -4]);
  });

  it('输出里没有 lines 明细时 diffLines 保持缺省', () => {
    const edits = [{ path: 'src/a.ts', hunks: [{ startLine: 1, endLine: 1 }] }];
    const { events } = parse([
      planner(1, [
        { name: 'mcp_agy-fast_fast_apply_edits', args: agyArgs([['cwd', CWD], ['edits', edits]]) },
      ]),
      generic(2, 'Applied 1 edit'),
    ]);

    const [result] = finished(events);
    expect(result?.diffLines).toBeUndefined();
  });
});

// ============================================================================
// 13) v0.7：GENERIC 结果 → 具象一行 outputSummary
// ============================================================================

describe('GENERIC 结果的 0-Token 摘要', () => {
  it('apply_edits 带 verify 时输出「校验通过」', () => {
    const edits = [{ path: 'src/a.ts', create: 'export function alpha() {\n  return 1;\n}' }];
    const { events } = parse([
      planner(1, [
        { name: 'mcp_agy-fast_fast_apply_edits', args: agyArgs([['cwd', CWD], ['edits', edits], ['verify', true]]) },
      ]),
      generic(
        2,
        ['Created At: 2026-01-01T10:00:00Z', 'Completed At: 2026-01-01T10:00:02Z', 'Command output:', 'Verify [PASS] src/a.ts', ''].join('\n'),
      ),
    ]);

    const [result] = finished(events);
    expect(result?.isError).toBe(false);
    expect(result?.outputSummary).toBe('校验通过');
  });

  it('测试输出 → 「测试 N 项通过」', () => {
    const { events } = parse([
      planner(1, [{ name: 'mcp_agy-fast_fast_run_checks', args: agyArgs([['commands', [{ name: 'test', command: 'npm test' }]]]) }]),
      generic(2, 'Tests  394 passed (394)'),
    ]);

    const [result] = finished(events);
    expect(result?.outputSummary).toBe('测试 394 项通过');
  });

  it('失败结果取编译错误首行（带 TS 码）', () => {
    const { events } = parse([
      planner(1, [{ name: 'mcp_agy-fast_fast_run_checks', args: agyArgs([['commands', [{ name: 'typecheck', command: 'npm run typecheck' }]]]) }]),
      generic(
        2,
        ['Created At: 2026-01-01T10:00:00Z', 'Completed At: 2026-01-01T10:00:01Z', 'src/domain/types.ts(12,3): error TS2399: Duplicate identifier', ''].join('\n'),
        { status: 'ERROR' },
      ),
    ]);

    const [result] = finished(events);
    expect(result?.isError).toBe(true);
    expect(result?.outputSummary).toContain('TS2399');
    // 既有 errorSummary / errorFingerprint 不回归
    expect(result?.errorSummary).toContain('TS2399');
    expect(result?.errorFingerprint).toBeDefined();
  });

  it('普通成功输出（无验证信号）不伪造 outputSummary', () => {
    const { events } = parse([
      planner(1, [{ name: 'run_command', args: agyArgs([['CommandLine', 'ls -la src']]) }]),
      generic(2, 'total 8\ndrwxr-xr-x 3 dev staff 96 src'),
    ]);

    const [result] = finished(events);
    expect(result?.outputSummary).toBeUndefined();
  });
});

// ============================================================================
// 14) v1.0：长任务 0-Token 进度透视（中途播报 / update_steps / 截断增量抑制）
// ============================================================================

describe('v1.0 长任务 0-Token 进度透视（Antigravity 解析 + 投影闭环）', () => {
  it('PLANNER_RESPONSE 同时带 content 和 tool_calls 时发 tool_use 播报，不闭合 turn，收尾回复才写 assistantSummary', () => {
    const { events } = parse([
      userInput('实现长任务进度透视'),
      planner(
        1,
        [{ name: 'read_file', args: agyArgs([['Path', `${CWD}/src/a.ts`]]) }],
        {
          content: '**正在排查** `parser.ts` 的截断问题',
          thinking: 'inspecting',
          model: 'gemini-4',
        },
      ),
      generic(2, 'Showing lines 1-20'),
    ]);

    const notes = events.filter(
      (event): event is AssistantNoteFact => event.kind === 'assistant_note',
    );
    expect(notes).toHaveLength(1);
    expect(notes[0]?.stopReason).toBe('tool_use');
    expect(notes[0]?.hasThinking).toBe(true);
    expect(notes[0]?.model).toBe('gemini-4');
    expect(started(events)).toHaveLength(1);

    // 投喂给 SessionEngine + buildWorkspaceSummaries：仍在运行中
    const engine = new SessionEngine();
    engine.append({
      kind: 'session_meta',
      id: `${CONV}:meta`,
      parentId: null,
      ts: Date.parse(TS),
      sessionId: CONV,
      cwd: CWD,
      agentType: 'antigravity',
    });
    engine.appendAll(events);

    const runningProj = engine.getProjection();
    expect(runningProj.lifecycleState).toBe('thinking');
    expect(runningProj.episodes).toHaveLength(1);
    expect(runningProj.episodes[0]?.endedAt).toBeUndefined();
    expect(runningProj.turns).toHaveLength(1);
    expect(runningProj.turns[0]?.isRunning).toBe(true);
    expect(runningProj.turns[0]?.liveProgressNote).toBe('正在排查 parser.ts 的截断问题');
    expect(runningProj.turns[0]?.assistantSummary).toBeUndefined();

    const runningWave = buildWorkspaceSummaries([
      {
        sessionId: CONV,
        agentType: 'antigravity',
        cwd: CWD,
        projectName: 'proj',
        liveState: runningProj.lifecycleState,
        lastActivityAt: Date.parse(TS) + 1000,
        headline: 'thinking',
        projection: runningProj,
      },
    ])[0]?.waves[0];
    expect(runningWave?.isRunning).toBe(true);
    expect(runningWave?.liveProgressNote).toBe('正在排查 parser.ts 的截断问题');

    // 最终无 tool_calls 的 PLANNER_RESPONSE 到来 → 写 assistantSummary 并正常闭合
    const finalRes = parse([
      userInput('实现长任务进度透视'),
      planner(
        1,
        [{ name: 'read_file', args: agyArgs([['Path', `${CWD}/src/a.ts`]]) }],
        { content: '**正在排查** `parser.ts` 的截断问题' },
      ),
      generic(2, 'Showing lines 1-20'),
      planner(3, [], { content: '已完成进度透视改造并验证通过。' }),
    ]);

    const doneEngine = new SessionEngine();
    doneEngine.append({
      kind: 'session_meta',
      id: `${CONV}:meta2`,
      parentId: null,
      ts: Date.parse(TS),
      sessionId: CONV,
      cwd: CWD,
      agentType: 'antigravity',
    });
    doneEngine.appendAll(finalRes.events);

    const doneProj = doneEngine.getProjection();
    expect(doneProj.lifecycleState).toBe('idle');
    expect(doneProj.episodes[0]?.endedAt).toBeDefined();
    expect(doneProj.turns[0]?.isRunning).toBe(false);
    expect(doneProj.turns[0]?.assistantSummary).toBe('已完成进度透视改造并验证通过');

    const doneWave = buildWorkspaceSummaries([
      {
        sessionId: CONV,
        agentType: 'antigravity',
        cwd: CWD,
        projectName: 'proj',
        liveState: doneProj.lifecycleState,
        lastActivityAt: Date.parse(TS) + 2000,
        headline: 'idle',
        projection: doneProj,
      },
    ])[0]?.waves[0];
    expect(doneWave?.isRunning).toBe(false);
    expect(doneWave?.liveProgressNote).toBeUndefined();
    expect(doneWave?.summary).toBe('已完成进度透视改造并验证通过');
  });

  it('update_steps 发出 plan_updated、不计入 actionCount，并填充 TurnProjection 与 WorkWave 的 planSteps', () => {
    const initialSteps = [
      { status: 'in_progress', title: '梳理类型契约' },
      { status: 'pending', title: '修改 parser' },
      { status: 'unknown_status', title: '补充单测' },
      { status: 'pending', title: '   ' },
    ];
    const updatedSteps = [
      { status: 'done', title: '梳理类型契约' },
      { status: 'in_progress', title: '修改 parser' },
      { status: 'pending', title: '补充单测' },
    ];

    const { events, parser } = parse([
      userInput('实现检查清单'),
      planner(1, [{ name: 'update_steps', args: agyArgs([['steps', initialSteps]]) }]),
      generic(2, 'Steps updated'),
      planner(3, [{ name: 'read_file', args: agyArgs([['Path', `${CWD}/src/a.ts`]]) }]),
      generic(4, 'ok'),
      planner(5, [{ name: 'update_steps', args: agyArgs([['steps', updatedSteps]]) }]),
      generic(6, 'Steps updated'),
    ]);

    const planFacts = events.filter(
      (event): event is PlanUpdatedFact => event.kind === 'plan_updated',
    );
    expect(planFacts).toHaveLength(2);
    expect(planFacts[0]?.steps).toEqual([
      { status: 'in_progress', title: '梳理类型契约' },
      { status: 'pending', title: '修改 parser' },
      { status: 'pending', title: '补充单测' },
    ]);
    expect(started(events)).toHaveLength(1);
    expect(parser.pendingToolCount).toBe(0);

    const engine = new SessionEngine();
    engine.append({
      kind: 'session_meta',
      id: `${CONV}:meta-plan`,
      parentId: null,
      ts: Date.parse(TS),
      sessionId: CONV,
      cwd: CWD,
      agentType: 'antigravity',
    });
    engine.appendAll(events);

    const proj = engine.getProjection();
    expect(proj.turns[0]?.actionCount).toBe(1);
    expect(proj.turns[0]?.planSteps).toEqual(updatedSteps);

    const wave = buildWorkspaceSummaries([
      {
        sessionId: CONV,
        agentType: 'antigravity',
        cwd: CWD,
        projectName: 'proj',
        liveState: proj.lifecycleState,
        lastActivityAt: Date.parse(TS) + 1000,
        headline: 'thinking',
        projection: proj,
      },
    ])[0]?.waves[0];
    expect(wave?.planSteps).toEqual(updatedSteps);
  });

  it('截断的 write_file / fast_write_file 不发射伪造 addedLines=2 或 bogus symbols，且保留 targetPath 供 GENERIC 回填', () => {
    const truncatedContent = '"/* export function fakeSymbol() {}\\n<truncated 1290 bytes>';
    const { events } = parse([
      planner(
        1,
        [
          {
            name: 'write_file',
            args: {
              Path: JSON.stringify(`${CWD}/src/large.ts`),
              Content: truncatedContent,
            },
          },
          {
            name: 'mcp_agy-fast_fast_write_file',
            args: {
              Path: JSON.stringify(`${CWD}/src/fast-large.ts`),
              Content: truncatedContent,
            },
          },
        ],
        { truncated_fields: ['tool_calls'] },
      ),
      generic(2, 'File written'),
      generic(3, '- src/fast-large.ts: created, lines +180'),
    ]);

    const actions = started(events);
    expect(actions).toHaveLength(2);
    expect(actions[0]?.targetPath).toBe(`${CWD}/src/large.ts`);
    expect(actions[0]?.addedLines).toBeUndefined();
    expect(actions[0]?.removedLines).toBeUndefined();
    expect(actions[0]?.changedSymbols).toBeUndefined();

    expect(actions[1]?.targetPath).toBe(`${CWD}/src/fast-large.ts`);
    expect(actions[1]?.addedLines).toBeUndefined();
    expect(actions[1]?.removedLines).toBeUndefined();
    expect(actions[1]?.changedSymbols).toBeUndefined();

    const results = finished(events);
    expect(results[1]?.diffLines).toBe(180);
  });
});
