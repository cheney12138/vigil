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
  extractSubagentKillSignal,
  isOutsideWorkspaceApprovalTarget,
  parseAntigravityTranscript,
} from '../src/adapters/antigravity/parser.js';
import {
  readAntigravityConversations,
  parseWorkspaceCwd,
} from '../src/adapters/antigravity/db-reader.js';
import { AntigravityLiveTailer } from '../src/adapters/antigravity/live-tailer.js';
import { classifyAction, normalizeErrorFingerprint } from '../src/domain/action-classifier.js';
import { SessionEngine, buildWorkspaceSummaries, evaluateStopAttribution } from '../src/domain/index.js';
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
    // 噪音头（Created At / Completed At / Command exited with code N）在有真实输出时不进摘要
    expect(results[0]?.errorSummary).toBe('AssertionError: expected 1 to be 2');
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

  it('PLANNER_RESPONSE 的 input_tokens + cache_read_tokens + output_tokens 汇总到 AssistantNoteFact.totalTokens / outputTokens', () => {
    const { events } = parse([
      userInput('统计 token 用量'),
      planner(1, [{ name: 'read_file', args: agyArgs([['Path', '/Users/dev/proj/a.ts']]) }], {
        content: '先读取文件。',
        model: 'gemini-4-pro',
        input_tokens: 1200,
        cache_read_tokens: 3400,
        output_tokens: 150,
      }),
      generic(2, 'file content'),
      planner(3, [], {
        content: '读取完成。',
        model: 'gemini-4-pro',
        input_tokens: 500,
        cache_read_tokens: 4000,
        output_tokens: 80,
      }),
      planner(4, [], {
        status: 'ERROR',
        content: '流式中断',
        error: 'stream interrupted',
        model: 'gemini-4-pro',
        input_tokens: 100,
        cache_read_tokens: 200,
        output_tokens: 20,
      }),
    ]);

    const notes = events.filter(
      (event): event is AssistantNoteFact => event.kind === 'assistant_note',
    );
    expect(notes).toHaveLength(3);
    expect(notes[0]?.totalTokens).toBe(4750);
    expect(notes[0]?.outputTokens).toBe(150);
    expect(notes[1]?.totalTokens).toBe(4580);
    expect(notes[1]?.outputTokens).toBe(80);
    expect(notes[2]?.stopReason).toBe('error');
    expect(notes[2]?.totalTokens).toBe(320);
    expect(notes[2]?.outputTokens).toBe(20);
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

  it('buildSessionMeta 与 AntigravityLiveTailer 透传 parentConversationId 为 session_meta.parentSession 并按 title 透传 subagentType', async () => {
    const parser = new AntigravityTranscriptParser({ sessionId: 'child-conv', cwd: CWD });
    const metaWithParent = parser.buildSessionMeta(1_700_000_000_000, CWD, 'parent-conv', 'Codebase Researcher');
    expect(metaWithParent.parentSession).toBe('parent-conv');
    expect(metaWithParent.subagentType).toBe('Codebase Researcher');
    const metaWithoutParent = parser.buildSessionMeta(1_700_000_000_000, CWD, '', '   ');
    expect(metaWithoutParent.parentSession).toBeUndefined();
    expect(metaWithoutParent.subagentType).toBeUndefined();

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
    expect(firstMeta?.kind === 'session_meta' ? firstMeta.subagentType : undefined).toBeUndefined();

    // 后续 DB 中补全了 parent_conversation_id → 增量补发 session_meta.parentSession 与 subagentType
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
    expect(updatedMeta?.kind === 'session_meta' ? updatedMeta.subagentType : undefined).toBe(
      'Hydrogen 子任务',
    );

    // 后续 DB 中更新了更具体的 title → 再次补发 session_meta.subagentType
    const dbRename = new DatabaseSync(childTemp.dbPath);
    dbRename
      .prepare(`UPDATE conversation_summaries SET title = ? WHERE conversation_id = ?`)
      .run('macOS Harness Workshop 增量优化', childConv);
    dbRename.close();

    await tailer.pollOnce();
    expect(batches).toHaveLength(3);
    const renamedMeta = batches[2]!.events.find((e) => e.kind === 'session_meta');
    expect(renamedMeta?.kind === 'session_meta' ? renamedMeta.subagentType : undefined).toBe(
      'macOS Harness Workshop 增量优化',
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

  it('fast_run_checks 在 status=DONE 下部分检查失败时必须判为 isError=true，绝不误判为验证通过', () => {
    const { events } = parse([
      planner(1, [
        {
          name: 'mcp_agy-fast_fast_run_checks',
          args: agyArgs([
            [
              'commands',
              [
                { name: 'build', command: 'npm run typecheck && npm run build' },
                { name: 'vitest', command: 'npx vitest run' },
              ],
            ],
          ]),
        },
      ]),
      generic(
        2,
        [
          'Duration: 48s',
          'Checks: 1/2 passed, 1 failed (wall: 47497ms)',
          '- [PASS 34162ms] build',
          '## [FAIL (exit 1) 47497ms] vitest',
          'FAIL  tests/app/worktree-clobber-pretool-guard.test.ts',
        ].join('\n'),
      ),
    ]);

    const [result] = finished(events);
    expect(result?.isError).toBe(true);
    expect(result?.outputSummary).toContain('FAIL');
    expect(result?.outputSummary).not.toContain('项检查通过');
    expect(result?.errorFingerprint).toBeDefined();
  });

  it('fast_run_checks 全部通过时正常输出「N/N 项检查通过」且 isError=false', () => {
    const { events } = parse([
      planner(1, [
        {
          name: 'mcp_agy-fast_fast_run_checks',
          args: agyArgs([['commands', [{ name: 'purity', command: 'npm run check:purity' }, { name: 'test', command: 'npm test' }]]]),
        },
      ]),
      generic(2, 'Duration: 5s\nChecks: 2/2 passed (wall: 5000ms)\n- [PASS] purity\n- [PASS] test'),
    ]);

    const [result] = finished(events);
    expect(result?.isError).toBe(false);
    expect(result?.outputSummary).toBe('2/2 项检查通过');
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

  it('解析 ERROR_MESSAGE 连续重试 EOF 停机为网络波动中断且 retryable=true，并在后续恢复时自动清除', () => {
    const errorRows: Json[] = [
      userInput('修复构建脚本', 'USER_EXPLICIT', 1000),
      ...Array.from({ length: 7 }, (_, i) => ({
        step_index: 1001 + i,
        source: 'SYSTEM',
        type: 'ERROR_MESSAGE',
        status: 'DONE',
        created_at: `2026-01-01T10:00:0${i + 1}Z`,
        error: `API error (attempt ${i + 1}): request failed: Post "https://api.example.com": EOF`,
      })),
    ];

    const stopped = parse(errorRows);
    const errNotes = stopped.events.filter(
      (event): event is AssistantNoteFact =>
        event.kind === 'assistant_note' && event.stopReason === 'error',
    );
    expect(errNotes).toHaveLength(7);
    expect(errNotes[6]?.errorMessage).toContain('API error (attempt 7)');
    expect(errNotes[6]?.errorMessage).toContain('EOF');

    const engine = new SessionEngine();
    engine.append({
      kind: 'session_meta',
      id: `${CONV}:meta-err`,
      parentId: null,
      ts: Date.parse(TS),
      sessionId: CONV,
      cwd: CWD,
      agentType: 'antigravity',
    });
    engine.appendAll(stopped.events);

    const stoppedProj = engine.getProjection();
    expect(stoppedProj.lifecycleState).toBe('aborted');
    expect(stoppedProj.turns[0]?.stopAttribution?.kind).toBe('llm_api_error');
    expect(stoppedProj.turns[0]?.stopAttribution?.label).toBe('网络波动中断');
    expect(stoppedProj.turns[0]?.stopAttribution?.retryable).toBe(true);

    // 紧跟一条正常 PLANNER_RESPONSE 恢复 → stopAttribution 应自动清除为 undefined
    const recovered = parse([
      ...errorRows,
      planner(1008, [], {
        created_at: '2026-01-01T10:00:10Z',
        content: '已重新连接并完成构建脚本修复。',
      }),
    ]);

    const recoveredEngine = new SessionEngine();
    recoveredEngine.append({
      kind: 'session_meta',
      id: `${CONV}:meta-rec`,
      parentId: null,
      ts: Date.parse(TS),
      sessionId: CONV,
      cwd: CWD,
      agentType: 'antigravity',
    });
    recoveredEngine.appendAll(recovered.events);

    const recoveredProj = recoveredEngine.getProjection();
    expect(recoveredProj.lifecycleState).toBe('idle');
    expect(recoveredProj.turns[0]?.stopAttribution).toBeUndefined();
  });

  it('解析 status=ERROR 的 PLANNER_RESPONSE 且不把半截 tool_calls 推入队列', () => {
    const { events, parser } = parse([
      userInput('检查文件', 'USER_EXPLICIT', 10),
      {
        step_index: 12,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'ERROR',
        created_at: '2026-01-01T10:00:05Z',
        model: 'gemini-4',
        thinking: '正在分析',
        content: '正在读取',
        error: 'stream reading error: unexpected EOF',
        tool_calls: [
          { name: 'read_file', args: agyArgs([['Path', `${CWD}/src/a.ts`]]) },
        ],
      },
    ]);

    expect(started(events)).toHaveLength(0);
    expect(parser.pendingToolCount).toBe(0);

    const notes = events.filter(
      (event): event is AssistantNoteFact => event.kind === 'assistant_note',
    );
    expect(notes).toHaveLength(1);
    expect(notes[0]?.stopReason).toBe('error');
    expect(notes[0]?.text).toBe('正在读取');
    expect(notes[0]?.hasThinking).toBe(true);
    expect(notes[0]?.model).toBe('gemini-4');
    expect(notes[0]?.errorMessage).toBe('stream reading error: unexpected EOF');

    const engine = new SessionEngine();
    engine.append({
      kind: 'session_meta',
      id: `${CONV}:meta-stream`,
      parentId: null,
      ts: Date.parse(TS),
      sessionId: CONV,
      cwd: CWD,
      agentType: 'antigravity',
    });
    engine.appendAll(events);

    const proj = engine.getProjection();
    expect(proj.turns[0]?.lastErrorMessage).toBe('stream reading error: unexpected EOF');
    expect(proj.turns[0]?.stopAttribution?.kind).toBe('llm_api_error');
    expect(proj.turns[0]?.stopAttribution?.label).toBe('网络波动中断');
    expect(proj.turns[0]?.stopAttribution?.retryable).toBe(true);

    // 后续重试恢复并开始执行工具（action_started）→ lastErrorMessage 应自动清空
    const retryEvents = parse([
      planner(13, [{ name: 'read_file', args: agyArgs([['Path', `${CWD}/src/a.ts`]]) }], {
        created_at: '2026-01-01T10:00:08Z',
      }),
    ]).events;
    engine.appendAll(retryEvents);
    const recoveredProj = engine.getProjection();
    expect(recoveredProj.turns[0]?.lastErrorMessage).toBeUndefined();
  });
});

// ============================================================================
// 16) 工作区外路径审批提示（requiresApprovalHint）
// ============================================================================

describe('isOutsideWorkspaceApprovalTarget 与跨工作区文件审批提示', () => {
  it('工作区内路径与 AGY brain/builtin 免审目录返回 false，spill /tmp 等跨工作区绝对路径返回 true', () => {
    expect(isOutsideWorkspaceApprovalTarget('/Users/dev/proj/src/a.ts', CWD)).toBe(false);
    expect(isOutsideWorkspaceApprovalTarget('/Users/dev/proj/', CWD)).toBe(false);
    expect(
      isOutsideWorkspaceApprovalTarget('/Users/dev/.gemini/antigravity/brain/conv-1/plan.md', CWD),
    ).toBe(false);
    expect(
      isOutsideWorkspaceApprovalTarget('/Users/dev/.gemini/antigravity/builtin/skills/foo/SKILL.md', CWD),
    ).toBe(false);

    expect(
      isOutsideWorkspaceApprovalTarget('/Users/dev/.gemini/cache/agy-fast/spills/spill-123.txt', CWD),
    ).toBe(true);
    expect(isOutsideWorkspaceApprovalTarget('/tmp/output.log', CWD)).toBe(true);
    expect(isOutsideWorkspaceApprovalTarget('/Users/dev/other-proj/src/b.ts', CWD)).toBe(true);
    expect(isOutsideWorkspaceApprovalTarget('/tmp/output.log', '/Users/dev/.gemini/antigravity')).toBe(false);
  });

  it('read_file / edit_file / write_file / list_dir 访问工作区外路径时标记 requiresApprovalHint', () => {
    const { events } = parse([
      planner(1, [
        { name: 'read_file', args: agyArgs([['Path', '/Users/dev/.gemini/cache/agy-fast/spills/spill-1.txt']]) },
        { name: 'read_file', args: agyArgs([['Path', `${CWD}/.gitignore`]]) },
        { name: 'read_file', args: agyArgs([['Path', '/Users/dev/.gemini/antigravity/brain/conv-1/task.md']]) },
        { name: 'write_file', args: agyArgs([['Path', '/tmp/report.md']]) },
        { name: 'list_dir', args: agyArgs([['Path', '/Users/dev/other-proj']]) },
      ]),
    ]);

    const actions = started(events);
    expect(actions).toHaveLength(5);
    expect(actions[0]?.requiresApprovalHint).toBe(true);
    expect(actions[1]?.requiresApprovalHint).toBeUndefined();
    expect(actions[2]?.requiresApprovalHint).toBeUndefined();
    expect(actions[3]?.requiresApprovalHint).toBe(true);
    expect(actions[4]?.requiresApprovalHint).toBe(true);
  });

  it('apply_edits 与 inspect 工具在任意目标路径跨工作区时标记 requiresApprovalHint，且搜索模式串 /api/v1 不误报', () => {
    const { events } = parse([
      planner(1, [
        {
          name: 'mcp_agy-fast_fast_apply_edits',
          args: agyArgs([
            ['cwd', CWD],
            [
              'edits',
              [
                { path: 'src/a.ts', hunks: [{ replacement: 'a' }] },
                { path: '/Users/dev/other-proj/src/b.ts', hunks: [{ replacement: 'b' }] },
              ],
            ],
          ]),
        },
        {
          name: 'mcp_agy-fast_fast_write_file',
          args: agyArgs([['Path', '/tmp/external.ts'], ['Content', 'export const x = 1;']]),
        },
        {
          name: 'mcp_agy-fast_fast_read_slices',
          args: agyArgs([
            ['cwd', CWD],
            ['slices', [{ path: '/Users/dev/.gemini/cache/agy-fast/spills/spill-2.txt', ranges: [[1, 20]] }]],
          ]),
        },
        {
          name: 'mcp_agy-fast_fast_batch_search',
          args: agyArgs([
            ['cwd', CWD],
            ['queries', [{ type: 'text', pattern: '/api/v1/users' }]],
          ]),
        },
      ]),
    ]);

    const actions = started(events);
    expect(actions).toHaveLength(5);
    // 多文件 apply_edits 两条均标记 requiresApprovalHint
    expect(actions[0]?.requiresApprovalHint).toBe(true);
    expect(actions[1]?.requiresApprovalHint).toBe(true);
    // 单文件 fast_write_file 跨工作区
    expect(actions[2]?.requiresApprovalHint).toBe(true);
    // read_slices 读取 spill 文件
    expect(actions[3]?.requiresApprovalHint).toBe(true);
    // batch_search 在工作区内搜 /api/v1/users 不误报
    expect(actions[4]?.requiresApprovalHint).toBeUndefined();
  });
});

// ============================================================================
// 17) 多轮复用子代理：send_message 唤醒切分独立 Turn
// ============================================================================

describe('多轮复用子代理 send_message 唤醒消息解析', () => {
  const PARENT_ID = '41dd608d-e0bb-45af-8a9d-f4fe385407b3';
  const CHILD_ID = '92ddd211-1111-4222-8333-444455556666';

  function wakeupSystemMessage(
    step: number,
    createdAt: string,
    sender: string,
    body: string,
  ): Json {
    return {
      step_index: step,
      source: 'SYSTEM',
      type: 'SYSTEM_MESSAGE',
      status: 'DONE',
      created_at: createdAt,
      content: [
        'The following is a <SYSTEM_MESSAGE> not actually sent by the user. It is provided by the system as important information to pay attention to.',
        '',
        '<SYSTEM_MESSAGE>',
        `[Message] timestamp=${createdAt} sender=${sender} priority=MESSAGE_PRIORITY_HIGH content=${body}`,
        '</SYSTEM_MESSAGE>',
      ].join('\n'),
    };
  }

  it('带 parentSessionId 的子代理收到父会话多条 [Message] 时切分为多个独立 user_prompt 与 Turn', () => {
    const parser = new AntigravityTranscriptParser({
      sessionId: CHILD_ID,
      parentSessionId: PARENT_ID,
      cwd: CWD,
    });
    const rows: Json[] = [
      userInput('初始任务：梳理 parser 结构', 'USER_EXPLICIT', 0),
      planner(1, [{ name: 'read_file', args: agyArgs([['Path', `${CWD}/src/a.ts`]]) }], {
        created_at: '2026-01-01T10:01:00Z',
      }),
      generic(2, 'ok', { created_at: '2026-01-01T10:01:01Z' }),
      planner(3, [], { created_at: '2026-01-01T10:01:05Z', content: '已完成第一轮梳理。' }),
      wakeupSystemMessage(
        4,
        '2026-01-01T11:50:00Z',
        PARENT_ID,
        '第二轮任务：修复 work-wave.ts 多轮归属',
      ),
      planner(5, [{ name: 'edit_file', args: agyArgs([['Path', `${CWD}/src/b.ts`], ['Target', 'a'], ['Replacement', 'b']]) }], {
        created_at: '2026-01-01T11:50:10Z',
      }),
      generic(6, 'edited', { created_at: '2026-01-01T11:50:11Z' }),
      wakeupSystemMessage(
        7,
        '2026-01-01T12:10:00Z',
        PARENT_ID,
        '第三轮任务：补齐单测并验证\n请跑 vitest',
      ),
      planner(8, [{ name: 'run_command', args: agyArgs([['CommandLine', 'npx vitest run']]) }], {
        created_at: '2026-01-01T12:10:05Z',
      }),
    ];

    const { events } = parser.feed(toJsonl(rows));
    const prompts = events.filter((event) => event.kind === 'user_prompt');
    expect(prompts.map((p) => p.text)).toEqual([
      '初始任务：梳理 parser 结构',
      '第二轮任务：修复 work-wave.ts 多轮归属',
      '第三轮任务：补齐单测并验证\n请跑 vitest',
    ]);
    expect(prompts.map((p) => p.ts)).toEqual([
      Date.parse(TS),
      Date.parse('2026-01-01T11:50:00Z'),
      Date.parse('2026-01-01T12:10:00Z'),
    ]);

    const engine = new SessionEngine();
    engine.append(parser.buildSessionMeta(Date.parse(TS), CWD, PARENT_ID, 'Codebase Worker'));
    engine.appendAll(events);
    const proj = engine.getProjection();
    expect(proj.turns).toHaveLength(3);
    expect(proj.turns[0]?.userPrompt).toBe('初始任务：梳理 parser 结构');
    expect(proj.turns[0]?.isRunning).toBe(false);
    expect(proj.turns[1]?.userPrompt).toBe('第二轮任务：修复 work-wave.ts 多轮归属');
    expect(proj.turns[1]?.startedAt).toBe(Date.parse('2026-01-01T11:50:10Z'));
    expect(proj.turns[2]?.userPrompt).toBe('第三轮任务：补齐单测并验证 请跑 vitest');
    expect(proj.turns[2]?.startedAt).toBe(Date.parse('2026-01-01T12:10:05Z'));
    expect(proj.turns[2]?.isRunning).toBe(true);
  });

  it('主控会话（无 parentSessionId）收到子代理回报的 [Message] 时绝不生成虚假 user_prompt', () => {
    const { events } = parse([
      userInput('主控初始任务', 'USER_EXPLICIT', 0),
      wakeupSystemMessage(1, '2026-01-01T10:05:00Z', CHILD_ID, '子代理已修复完毕并回报结果'),
      planner(2, [], { created_at: '2026-01-01T10:05:10Z', content: '收到子代理回报。' }),
    ]);

    const prompts = events.filter((event) => event.kind === 'user_prompt');
    expect(prompts).toHaveLength(1);
    expect(prompts[0]?.text).toBe('主控初始任务');
  });

  it('背景任务通知 Task id "..." finished 仍走原路径，不被误切为 user_prompt', () => {
    const parser = new AntigravityTranscriptParser({
      sessionId: CHILD_ID,
      parentSessionId: PARENT_ID,
      cwd: CWD,
    });
    const rows: Json[] = [
      userInput('执行后台任务', 'USER_EXPLICIT', 0),
      planner(
        1,
        [{ name: 'run_command', args: agyArgs([['CommandLine', 'npm test']]) }],
        { created_at: '2026-01-01T10:00:05Z' },
      ),
      generic(2, 'Tool is running as a background task with task id: bg-task-1', {
        status: 'RUNNING',
        created_at: '2026-01-01T10:00:06Z',
      }),
      {
        step_index: 3,
        source: 'SYSTEM',
        type: 'SYSTEM_MESSAGE',
        status: 'DONE',
        created_at: '2026-01-01T10:00:20Z',
        content: [
          '<SYSTEM_MESSAGE>',
          'Task id "bg-task-1" finished with exit code 0',
          `[Message] timestamp=2026-01-01T10:00:20Z sender=${PARENT_ID} content=ignored`,
          '</SYSTEM_MESSAGE>',
        ].join('\n'),
      },
    ];

    const { events } = parser.feed(toJsonl(rows));
    const prompts = events.filter((event) => event.kind === 'user_prompt');
    expect(prompts).toHaveLength(1);
    const done = finished(events);
    expect(done).toHaveLength(1);
    expect(done[0]?.isError).toBe(false);
  });

  it('run_command(BypassSandbox: true) 后收到 GENERIC RUNNING 后台任务提示时，发出带 approvedCallIds 的 LifecycleFact', () => {
    const parser = new AntigravityTranscriptParser({
      sessionId: CONV,
      cwd: CWD,
    });
    const rows: Json[] = [
      userInput('执行提权后台构建', 'USER_EXPLICIT', 0),
      planner(
        1,
        [
          {
            name: 'run_command',
            args: agyArgs([
              ['CommandLine', 'cd macos && mcak dev'],
              ['BypassSandbox', true],
            ]),
          },
        ],
        { created_at: '2026-01-01T10:00:05Z' },
      ),
      generic(2, 'Tool is running as a background task with task id: bg-task-bypass', {
        status: 'RUNNING',
        created_at: '2026-01-01T10:00:06Z',
      }),
    ];

    const { events } = parser.feed(toJsonl(rows));
    const startedActions = events.filter(
      (event): event is ActionStartedFact => event.kind === 'action_started',
    );
    expect(startedActions).toHaveLength(1);
    expect(startedActions[0]?.requiresApprovalHint).toBe(true);

    const lifecycles = events.filter((event) => event.kind === 'lifecycle');
    expect(lifecycles).toHaveLength(1);
    expect(lifecycles[0]?.state).toBe('executing_tool');
    expect(lifecycles[0]?.approvedCallIds).toEqual([startedActions[0]!.callId]);
  });

  it('AntigravityLiveTailer 将 DB 中的 parentConversationId 传给解析器以切分唤醒轮次', async () => {
    const childTemp = await makeTempAgy(CHILD_ID);
    tempRoots.push(childTemp.root);

    const db = createSummariesDb(childTemp.dbPath);
    db.prepare(
      `INSERT INTO conversation_summaries
       (conversation_id, title, status, not_fully_idle, last_modified_time, workspace_uris, parent_conversation_id, killed)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      CHILD_ID,
      'TS Bugfix Worker',
      'CASCADE_RUN_STATUS_RUNNING',
      1,
      agyTimestamp(new Date()),
      JSON.stringify([`file://${CWD}`]),
      PARENT_ID,
      0,
    );
    db.close();

    await writeFile(
      childTemp.transcriptPath,
      toJsonl([
        userInput('第一轮任务', 'USER_EXPLICIT', 0),
        planner(1, [], { created_at: '2026-01-01T10:01:00Z', content: '第一轮完成' }),
        wakeupSystemMessage(2, '2026-01-01T11:50:00Z', PARENT_ID, '第二轮唤醒任务'),
      ]),
      'utf8',
    );

    const batches: LiveFactsBatch[] = [];
    const tailer = new AntigravityLiveTailer({
      antigravityRoot: childTemp.root,
      dbPath: childTemp.dbPath,
      pollIntervalMs: 60_000,
    });
    await tailer.start((batch) => {
      batches.push(batch);
    });
    await tailer.stop();

    const allEvents = batches.flatMap((b) => b.events);
    const prompts = allEvents.filter((event) => event.kind === 'user_prompt');
    expect(prompts.map((p) => p.text)).toEqual(['第一轮任务', '第二轮唤醒任务']);
  });

  it('AntigravityLiveTailer 在存在未完成后台 run_command 时，超过 45m STALE_RUNNING_TRANSCRIPT_MS 仍保持 executing_tool', async () => {
    const convId = '11111111-2222-3333-4444-555555555555';
    const temp = await makeTempAgy(convId);
    tempRoots.push(temp.root);

    const baseNow = Date.now();
    const db = createSummariesDb(temp.dbPath);
    db.prepare(
      `INSERT INTO conversation_summaries
       (conversation_id, title, status, not_fully_idle, last_modified_time, workspace_uris, parent_conversation_id, killed)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      convId,
      'Long Running Command',
      'CASCADE_RUN_STATUS_RUNNING',
      1,
      agyTimestamp(new Date(baseNow)),
      JSON.stringify([`file://${CWD}`]),
      null,
      0,
    );
    db.close();

    await writeFile(
      temp.transcriptPath,
      toJsonl([
        userInput('运行后台测试', 'USER_EXPLICIT', 0),
        planner(
          1,
          [{ name: 'run_command', args: agyArgs([['CommandLine', './scripts/test-all.sh']]) }],
          { created_at: new Date(baseNow).toISOString() },
        ),
        generic(2, 'Tool is running as a background task with task id: bg-task-hang', {
          status: 'RUNNING',
          created_at: new Date(baseNow + 1_000).toISOString(),
        }),
      ]),
      'utf8',
    );

    const batches: LiveFactsBatch[] = [];
    const tailer = new AntigravityLiveTailer({
      antigravityRoot: temp.root,
      dbPath: temp.dbPath,
      pollIntervalMs: 60_000,
      now: () => baseNow + 55 * 60 * 1000,
    });
    await tailer.start((batch) => {
      batches.push(batch);
    });
    await tailer.stop();

    const lastLifecycle = batches
      .flatMap((b) => b.events)
      .filter((event) => event.kind === 'lifecycle')
      .at(-1);
    expect(lastLifecycle).toMatchObject({ kind: 'lifecycle', state: 'executing_tool' });
  });

  it('AntigravityLiveTailer 在 pendingToolCount 为 0 且超过 45m STALE_RUNNING_TRANSCRIPT_MS 时仍回落为 idle', async () => {
    const convId = '66666666-7777-8888-9999-000000000000';
    const temp = await makeTempAgy(convId);
    tempRoots.push(temp.root);

    const baseNow = Date.now();
    const db = createSummariesDb(temp.dbPath);
    db.prepare(
      `INSERT INTO conversation_summaries
       (conversation_id, title, status, not_fully_idle, last_modified_time, workspace_uris, parent_conversation_id, killed)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      convId,
      'Stale Running Conversation',
      'CASCADE_RUN_STATUS_RUNNING',
      1,
      agyTimestamp(new Date(baseNow)),
      JSON.stringify([`file://${CWD}`]),
      null,
      0,
    );
    db.close();

    await writeFile(
      temp.transcriptPath,
      toJsonl([
        userInput('已结束的对话', 'USER_EXPLICIT', 0),
        planner(1, [], { created_at: new Date(baseNow).toISOString(), content: '已完成' }),
      ]),
      'utf8',
    );

    const batches: LiveFactsBatch[] = [];
    const tailer = new AntigravityLiveTailer({
      antigravityRoot: temp.root,
      dbPath: temp.dbPath,
      pollIntervalMs: 60_000,
      now: () => baseNow + 55 * 60 * 1000,
    });
    await tailer.start((batch) => {
      batches.push(batch);
    });
    await tailer.stop();

    const lastLifecycle = batches
      .flatMap((b) => b.events)
      .filter((event) => event.kind === 'lifecycle')
      .at(-1);
    expect(lastLifecycle).toMatchObject({ kind: 'lifecycle', state: 'idle' });
  });

  it('run_command 运行 bash Tools/regress.sh 时经 classifyAction 归类为 verify 并提取测试摘要', () => {
    const parser = new AntigravityTranscriptParser({
      sessionId: 'agy-regress',
      cwd: CWD,
    });
    const { events } = parser.feed(
      toJsonl([
        userInput('运行回归测试', 'USER_EXPLICIT', 0),
        planner(1, [
          { name: 'run_command', args: agyArgs([['CommandLine', 'bash Tools/regress.sh']]) },
        ]),
        generic(2, 'Swift 测试 161/161 通过\nCommand exited with code 0'),
      ]),
    );

    const started = events.find((e) => e.kind === 'action_started');
    const done = finished(events);
    expect(started?.kind === 'action_started' ? started.category : undefined).toBe('verify');
    expect(done).toHaveLength(1);
    expect(done[0]?.isError).toBe(false);
    expect(done[0]?.outputSummary).toBe('Swift 测试 161/161 通过');
  });

  it('解析 manage_subagents({ Action: "kill", ConversationIds }) 与 kill_all，并过滤 list/失败回执', () => {
    const parser = new AntigravityTranscriptParser({ sessionId: 'agy-orch-kill', cwd: CWD });
    const { events } = parser.feed(
      toJsonl([
        userInput('派发子任务后中止部分', 'USER_EXPLICIT', 0),
        planner(
          1,
          [
            {
              name: 'manage_subagents',
              args: agyArgs([['Action', 'list']]),
            },
          ],
          { created_at: '2026-01-01T10:00:05Z' },
        ),
        generic(2, 'You have 2 active subagent(s)', { created_at: '2026-01-01T10:00:06Z' }),
        planner(
          3,
          [
            {
              name: 'manage_subagents',
              args: agyArgs([
                ['Action', 'kill'],
                ['ConversationIds', ['sub-1', 'sub-2']],
              ]),
            },
          ],
          { created_at: '2026-01-01T10:01:00Z' },
        ),
        generic(
          4,
          'Successfully killed 2 subagent(s) and their descendants.\nKilled roles: Worker A, Worker B',
          { created_at: '2026-01-01T10:01:02Z' },
        ),
        planner(
          5,
          [
            {
              name: 'manage_subagents',
              args: agyArgs([['Action', 'kill_all']]),
            },
          ],
          { created_at: '2026-01-01T10:02:00Z' },
        ),
        generic(
          6,
          'Successfully killed 1 subagent(s) and their descendants.',
          { created_at: '2026-01-01T10:02:03Z' },
        ),
        planner(
          7,
          [
            {
              name: 'manage_subagents',
              args: agyArgs([
                ['Action', 'kill'],
                ['ConversationIds', ['sub-err']],
              ]),
            },
          ],
          { created_at: '2026-01-01T10:03:00Z' },
        ),
        generic(8, 'failed to kill subagent', {
          status: 'ERROR',
          error: 'failed to kill subagent',
          created_at: '2026-01-01T10:03:01Z',
        }),
      ]),
    );

    const signals = events
      .map((event) => extractSubagentKillSignal(event))
      .filter((signal) => signal !== undefined);
    expect(signals).toEqual([
      {
        ts: Date.parse('2026-01-01T10:01:02Z'),
        killedSubagentIds: ['sub-1', 'sub-2'],
      },
      {
        ts: Date.parse('2026-01-01T10:02:03Z'),
        killedAllSubagents: true,
      },
    ]);

    const done = finished(events);
    expect(done[1]?.outputSummary).toBe('已终止子任务: sub-1, sub-2');
    expect(done[2]?.outputSummary).toBe('已终止全部子任务');
    expect(done[3]?.isError).toBe(true);
  });

  it('LiveDaemon 收到主控 manage_subagents kill / kill_all 后同步收口对应子会话且永不超时变 stalled', () => {
    const T0 = Date.parse('2026-01-01T10:00:00Z');
    const clock = { value: T0 };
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
          createdAt: T0,
        };
      },
    };
    const ipc: IpcServerPort = {
      socketPath: '/tmp/agentpulse-kill-test.sock',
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
      stallTimeoutMs: 60_000,
    });

    const parentParser = new AntigravityTranscriptParser({ sessionId: 'agy-parent-1', cwd: CWD });
    const child1Parser = new AntigravityTranscriptParser({
      sessionId: 'agy-child-1',
      parentSessionId: 'agy-parent-1',
      cwd: CWD,
    });
    const child2Parser = new AntigravityTranscriptParser({
      sessionId: 'agy-child-2',
      parentSessionId: 'agy-parent-1',
      cwd: CWD,
    });

    // 1. 主控启动并派发两个子任务
    const pInit = parentParser.feed(
      toJsonl([
        userInput('派发两个子任务', 'USER_EXPLICIT', 0),
        planner(
          1,
          [
            { name: 'invoke_subagent', args: agyArgs([['Role', 'Worker 1'], ['Prompt', 'A']]) },
            { name: 'invoke_subagent', args: agyArgs([['Role', 'Worker 2'], ['Prompt', 'B']]) },
          ],
          { created_at: '2026-01-01T10:00:01Z' },
        ),
        generic(2, 'Subagent Worker 1 started in background.', {
          created_at: '2026-01-01T10:00:02Z',
        }),
        generic(3, 'Subagent Worker 2 started in background.', {
          created_at: '2026-01-01T10:00:03Z',
        }),
      ]),
    );
    daemon.handleBatch({
      sessionId: 'agy-parent-1',
      agentType: 'antigravity',
      cwd: CWD,
      sourcePath: '/tmp/agy-parent-1.jsonl',
      events: [
        parentParser.buildSessionMeta(T0, CWD),
        ...pInit.events,
        parentParser.createLifecycleFact('thinking', undefined, T0 + 1_000),
      ],
      reset: true,
      warnings: [],
    });

    const c1Init = child1Parser.feed(
      toJsonl([
        userInput('子任务 1', 'USER_EXPLICIT', 0),
        planner(1, [{ name: 'run_command', args: agyArgs([['CommandLine', 'npm test']]) }], {
          created_at: '2026-01-01T10:00:05Z',
        }),
      ]),
    );
    daemon.handleBatch({
      sessionId: 'agy-child-1',
      agentType: 'antigravity',
      cwd: CWD,
      sourcePath: '/tmp/agy-child-1.jsonl',
      events: [
        child1Parser.buildSessionMeta(T0 + 5_000, CWD, 'agy-parent-1', 'Worker 1'),
        ...c1Init.events,
        child1Parser.createLifecycleFact('executing_tool', 'npm test', T0 + 5_000),
      ],
      reset: true,
      warnings: [],
    });

    const c2Init = child2Parser.feed(
      toJsonl([
        userInput('子任务 2', 'USER_EXPLICIT', 0),
        planner(1, [{ name: 'read_file', args: agyArgs([['Path', `${CWD}/src/a.ts`]]) }], {
          created_at: '2026-01-01T10:00:06Z',
        }),
      ]),
    );
    daemon.handleBatch({
      sessionId: 'agy-child-2',
      agentType: 'antigravity',
      cwd: CWD,
      sourcePath: '/tmp/agy-child-2.jsonl',
      events: [
        child2Parser.buildSessionMeta(T0 + 6_000, CWD, 'agy-parent-1', 'Worker 2'),
        ...c2Init.events,
        child2Parser.createLifecycleFact('executing_tool', 'read_file', T0 + 6_000),
      ],
      reset: true,
      warnings: [],
    });

    // 2. 用户 steering 插入新消息，主控 kill agy-child-1（保留 agy-child-2）
    clock.value = T0 + 20_000;
    const pKill = parentParser.feed(
      toJsonl([
        {
          step_index: 2,
          source: 'USER_EXPLICIT',
          type: 'USER_INPUT',
          status: 'DONE',
          created_at: '2026-01-01T10:00:18Z',
          content: '停掉 worker 1，保留 worker 2',
        },
        planner(
          3,
          [
            {
              name: 'manage_subagents',
              args: agyArgs([
                ['Action', 'kill'],
                ['ConversationIds', ['agy-child-1']],
              ]),
            },
          ],
          { created_at: '2026-01-01T10:00:19Z' },
        ),
        generic(4, 'Successfully killed 1 subagent(s) and their descendants.', {
          created_at: '2026-01-01T10:00:20Z',
        }),
      ]),
    );
    daemon.handleBatch({
      sessionId: 'agy-parent-1',
      agentType: 'antigravity',
      cwd: CWD,
      sourcePath: '/tmp/agy-parent-1.jsonl',
      events: [
        ...pKill.events,
        parentParser.createLifecycleFact('thinking', undefined, T0 + 20_000),
      ],
      reset: false,
      warnings: [],
    });

    const snap = (id: string) => daemon.getSnapshots().find((s) => s.sessionId === id);
    expect(snap('agy-child-1')?.liveState).toBe('aborted');
    expect(snap('agy-child-2')?.liveState).toBe('executing_tool');

    // 3. 推进时钟越过 stallTimeoutMs（期间 child-2 继续活跃），child-1 保持 aborted 绝不变 stalled
    clock.value = T0 + 120_000;
    const c2Tick = child2Parser.feed(
      toJsonl([
        generic(2, 'ok', { created_at: '2026-01-01T10:01:55Z' }),
        planner(3, [{ name: 'read_file', args: agyArgs([['Path', `${CWD}/src/b.ts`]]) }], {
          created_at: '2026-01-01T10:01:58Z',
        }),
      ]),
    );
    daemon.handleBatch({
      sessionId: 'agy-child-2',
      agentType: 'antigravity',
      cwd: CWD,
      sourcePath: '/tmp/agy-child-2.jsonl',
      events: [
        ...c2Tick.events,
        child2Parser.createLifecycleFact('executing_tool', 'read_file', T0 + 118_000),
      ],
      reset: false,
      warnings: [],
    });
    daemon.checkStalled();

    expect(snap('agy-child-1')?.liveState).toBe('aborted');
    expect(snap('agy-child-2')?.liveState).toBe('executing_tool');

    const workspaces = daemon.getWorkspaces();
    expect(workspaces).toHaveLength(1);
    const ws = workspaces[0]!;
    expect(ws.waves.filter((w) => w.isRunning)).toHaveLength(1);
    expect(ws.activeAlertBanner).toBeUndefined();
    expect(ws.health).toBe('healthy');

    // 4. 再发 kill_all，剩余子任务 child-2 也同步收口为 aborted
    clock.value = T0 + 130_000;
    const pKillAll = parentParser.feed(
      toJsonl([
        planner(
          4,
          [{ name: 'manage_subagents', args: agyArgs([['Action', 'kill_all']]) }],
          { created_at: '2026-01-01T10:02:09Z' },
        ),
        generic(5, 'Successfully killed 1 subagent(s) and their descendants.', {
          created_at: '2026-01-01T10:02:10Z',
        }),
      ]),
    );
    daemon.handleBatch({
      sessionId: 'agy-parent-1',
      agentType: 'antigravity',
      cwd: CWD,
      sourcePath: '/tmp/agy-parent-1.jsonl',
      events: [
        ...pKillAll.events,
        parentParser.createLifecycleFact('idle', 'AGY 空闲', T0 + 130_000),
      ],
      reset: false,
      warnings: [],
    });

    clock.value = T0 + 300_000;
    daemon.checkStalled();
    expect(snap('agy-child-2')?.liveState).toBe('aborted');
    expect(daemon.getWorkspaces()[0]?.isBusy).toBe(false);
    expect(daemon.getWorkspaces()[0]?.activeAlertBanner).toBeUndefined();
  });
});

// ============================================================================
// 19) Carbon 审计修复：readRange、batch_search cwd 误判、静默 tool_calls token 保留
// ============================================================================

describe('Carbon 审计数据质量修复', () => {
  it('read_file / view_file 提取 StartLine/EndLine/ByteOffset 到 readRange，read_slices 汇总切片范围并避开 cwd', () => {
    const { events } = parse([
      userInput('分段读取大文件'),
      planner(1, [
        {
          name: 'read_file',
          args: agyArgs([
            ['Path', `${CWD}/src/big.ts`],
            ['StartLine', 1],
            ['EndLine', 200],
          ]),
        },
        {
          name: 'read_file',
          args: agyArgs([
            ['Path', `${CWD}/src/big.ts`],
            ['StartLine', 201],
            ['EndLine', 400],
          ]),
        },
        {
          name: 'view_file',
          args: agyArgs([
            ['Path', `${CWD}/src/big.ts`],
            ['StartLine', 100],
            ['EndLine', 250],
            ['ByteOffset', 4096],
          ]),
        },
        {
          name: 'mcp_agy-fast_fast_read_slices',
          args: agyArgs([
            ['cwd', CWD],
            ['slices', [{ path: 'src/slice.ts', ranges: [[10, 40], [80, 120]] }]],
          ]),
        },
        {
          name: 'mcp_agy-fast_fast_read_slices',
          args: agyArgs([
            ['cwd', CWD],
            ['lineRanges', ['src/slice.ts:130-180']],
          ]),
        },
      ]),
    ]);

    const actions = started(events);
    expect(actions).toHaveLength(5);
    expect(actions[0]?.targetPath).toBe(`${CWD}/src/big.ts`);
    expect(actions[0]?.readRange).toBe('1-200');
    expect(actions[1]?.targetPath).toBe(`${CWD}/src/big.ts`);
    expect(actions[1]?.readRange).toBe('201-400');
    expect(actions[2]?.targetPath).toBe(`${CWD}/src/big.ts`);
    expect(actions[2]?.readRange).toBe('100-250#b4096');
    expect(actions[3]?.targetPath).toBe(`${CWD}/src/slice.ts`);
    expect(actions[3]?.readRange).toBe('10-40,80-120');
    expect(actions[4]?.targetPath).toBe(`${CWD}/src/slice.ts`);
    expect(actions[4]?.readRange).toBe('130-180');
  });

  it('batch_search / grep_search / find_by_name 不将工作区 cwd 当作 targetPath，连续多次搜索不误报 duplicate_read', () => {
    const { events } = parse([
      userInput('检索代码'),
      planner(1, [
        {
          name: 'mcp_agy-fast_fast_batch_search',
          args: agyArgs([
            ['cwd', CWD],
            ['queries', [{ type: 'text', pattern: 'foo' }]],
          ]),
        },
      ]),
      generic(2, 'match 1'),
      planner(3, [
        {
          name: 'mcp_agy-fast_fast_batch_search',
          args: agyArgs([
            ['cwd', CWD],
            ['queries', [{ type: 'text', pattern: 'bar' }]],
          ]),
        },
      ]),
      generic(4, 'match 2'),
      planner(5, [
        {
          name: 'mcp_agy-fast_fast_batch_search',
          args: agyArgs([
            ['cwd', CWD],
            ['queries', [{ type: 'text', pattern: 'baz' }]],
          ]),
        },
      ]),
      generic(6, 'match 3'),
      planner(7, [
        {
          name: 'grep_search',
          args: agyArgs([
            ['path', CWD],
            ['query', 'qux'],
          ]),
        },
        {
          name: 'find_by_name',
          args: agyArgs([
            ['path', `${CWD}/src/target.ts`],
          ]),
        },
      ]),
    ]);

    const actions = started(events);
    expect(actions).toHaveLength(5);
    expect(actions[0]?.targetPath).toBeUndefined();
    expect(actions[1]?.targetPath).toBeUndefined();
    expect(actions[2]?.targetPath).toBeUndefined();
    expect(actions[3]?.targetPath).toBeUndefined();
    expect(actions[4]?.targetPath).toBe(`${CWD}/src/target.ts`);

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
    const dupAlerts = engine.getProjection().alerts.filter((a) => a.code === 'duplicate_read');
    expect(dupAlerts).toHaveLength(0);
  });

  it('静默 tool_calls-only PLANNER_RESPONSE（content 为空）仍保留 model 与 token 用量到 assistant_note', () => {
    const { events } = parse([
      userInput('检查文件'),
      planner(
        1,
        [{ name: 'read_file', args: agyArgs([['Path', `${CWD}/src/a.ts`]]) }],
        {
          content: '',
          model: 'gemini-4-neon-high',
          input_tokens: 1500,
          cache_read_tokens: 2500,
          output_tokens: 120,
        },
      ),
      generic(2, 'file body'),
      planner(3, [], {
        content: '完成。',
        model: 'gemini-4-neon-high',
        input_tokens: 200,
        cache_read_tokens: 3800,
        output_tokens: 50,
      }),
    ]);

    const notes = events.filter(
      (event): event is AssistantNoteFact => event.kind === 'assistant_note',
    );
    expect(notes).toHaveLength(2);
    expect(notes[0]).toMatchObject({
      text: '',
      stopReason: 'tool_use',
      model: 'gemini-4-neon-high',
      outputTokens: 120,
      totalTokens: 4120,
    });
    expect(notes[1]).toMatchObject({
      text: '完成。',
      stopReason: 'stop',
      model: 'gemini-4-neon-high',
      outputTokens: 50,
      totalTokens: 4050,
    });
  });

  it('在 stripAgyOutputNoise 前判定 sandboxBlocked：纯沙箱 EPERM 标 sandboxBlocked: true，真实编译错不标', () => {
    const sandboxNotice =
      'There were sandbox errors that may or may not be related to the failure. If you think the failure is because of running in the sandbox, you can run the command again with `BypassSandbox` set to true.';

    const { events: epermEvents } = parse([
      userInput('修复服务并跑测试'),
      planner(1, [{ name: 'edit_file', args: agyArgs([['Path', `${CWD}/src/server.ts`], ['Target', 'a'], ['Replacement', 'b']]) }]),
      generic(2, 'Edited src/server.ts'),
      planner(3, [{ name: 'run_command', args: agyArgs([['CommandLine', 'npx vitest run']]) }]),
      generic(
        4,
        `Command exited with code 1.\n\n${sandboxNotice}\n\nCommand output:\nError: connect EPERM 127.0.0.1:8080`,
        { status: 'ERROR' },
      ),
    ]);

    const epermFinished = finished(epermEvents);
    expect(epermFinished[1]?.isError).toBe(true);
    expect(epermFinished[1]?.sandboxBlocked).toBe(true);

    const epermEngine = new SessionEngine();
    epermEngine.append({
      kind: 'session_meta',
      id: `${CONV}:meta1`,
      parentId: null,
      ts: Date.parse(TS),
      sessionId: CONV,
      cwd: CWD,
      agentType: 'antigravity',
    });
    epermEngine.appendAll(epermEvents);
    const epermReceipt = epermEngine.getProjection().turns[0]?.deliveryReceipt;
    expect(epermReceipt?.verdict).toBe('unverified_mutation');
    expect(epermReceipt?.sandboxBlocked).toBe(true);

    // Real TS compile error with AGY sandbox wrapper must NOT set sandboxBlocked and must stay failing_exit
    const { events: compileEvents } = parse([
      userInput('修复类型并编译'),
      planner(1, [{ name: 'edit_file', args: agyArgs([['Path', `${CWD}/src/a.ts`], ['Target', 'a'], ['Replacement', 'b']]) }]),
      generic(2, 'Edited src/a.ts'),
      planner(3, [{ name: 'run_command', args: agyArgs([['CommandLine', 'npm run typecheck']]) }]),
      generic(
        4,
        `Command exited with code 1.\n\n${sandboxNotice}\n\nCommand output:\nsrc/a.ts(3,1): error TS2304: Cannot find name 'Missing'.`,
        { status: 'ERROR' },
      ),
    ]);
    const compileFinished = finished(compileEvents);
    expect(compileFinished[1]?.isError).toBe(true);
    expect(compileFinished[1]?.sandboxBlocked).toBeUndefined();

    const compileEngine = new SessionEngine();
    compileEngine.append({
      kind: 'session_meta',
      id: `${CONV}:meta2`,
      parentId: null,
      ts: Date.parse(TS),
      sessionId: CONV,
      cwd: CWD,
      agentType: 'antigravity',
    });
    compileEngine.appendAll(compileEvents);
    const compileReceipt = compileEngine.getProjection().turns[0]?.deliveryReceipt;
    expect(compileReceipt?.verdict).toBe('failing_exit');
    expect(compileReceipt?.sandboxBlocked).toBeUndefined();
  });

  it('AntigravityLiveTailer.resolveTargets 在 activeWindowMs 与 maxActiveConversations 裁剪时仍保留在途子代理的父会话', async () => {
    const rootTemp = await makeTempAgy('agy-parent-aged');
    tempRoots.push(rootTemp.root);
    const childDir = path.join(rootTemp.root, 'brain', 'agy-child-live', '.system_generated', 'logs');
    await mkdir(childDir, { recursive: true });
    const childTranscript = path.join(childDir, 'transcript.jsonl');

    const nowMs = Date.parse('2026-01-02T12:00:00Z');
    const agedParentTime = agyTimestamp(new Date(nowMs - 48 * 60 * 60 * 1000)); // 48h ago (outside 1h window)
    const activeChildTime = agyTimestamp(new Date(nowMs - 10_000));

    const db = createSummariesDb(rootTemp.dbPath);
    db.prepare(
      `INSERT INTO conversation_summaries
       (conversation_id, title, status, not_fully_idle, last_modified_time, workspace_uris, parent_conversation_id, killed)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      'agy-parent-aged',
      '老父会话',
      'CASCADE_RUN_STATUS_IDLE',
      0,
      agedParentTime,
      JSON.stringify([`file://${CWD}`]),
      '',
      0,
    );
    db.prepare(
      `INSERT INTO conversation_summaries
       (conversation_id, title, status, not_fully_idle, last_modified_time, workspace_uris, parent_conversation_id, killed)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      'agy-child-live',
      '活跃子代理',
      'CASCADE_RUN_STATUS_RUNNING',
      1,
      activeChildTime,
      JSON.stringify([`file://${CWD}-other`]),
      'agy-parent-aged',
      0,
    );
    db.close();

    await writeFile(
      rootTemp.transcriptPath,
      toJsonl([userInput('老父会话任务', 'USER_EXPLICIT', 0)]),
    );
    await writeFile(
      childTranscript,
      toJsonl([userInput('活跃子任务', 'USER_EXPLICIT', 0)]),
    );

    const batches: LiveFactsBatch[] = [];
    const tailer = new AntigravityLiveTailer({
      antigravityRoot: rootTemp.root,
      dbPath: rootTemp.dbPath,
      activeWindowMs: 60 * 60 * 1000, // 1h window excludes agedParentTime
      maxActiveConversations: 1, // cap 1 even if parent were in window
      pollIntervalMs: POLL_MS,
      now: () => nowMs,
    });
    await tailer.start((batch) => batches.push(batch));

    const emittedIds = new Set(batches.map((b) => b.sessionId));
    expect(emittedIds.has('agy-child-live')).toBe(true);
    expect(emittedIds.has('agy-parent-aged')).toBe(true);
    await tailer.stop();
  });

  it('空正文但带长 thinking 的终态 PLANNER_RESPONSE 发射空 AssistantNoteFact 并被归因为 llm_thinking_only_stop', () => {
    const thinking = '分析完三处代码准备输出...'.repeat(20);
    const { events } = parse([
      userInput('帮我定位为什么没有输出'),
      planner(1, [], {
        status: 'DONE',
        content: '\n',
        thinking,
        output_tokens: 2399,
        model: 'gemini-4-neon-xhigh',
      }),
    ]);

    const notes = events.filter(
      (event): event is AssistantNoteFact => event.kind === 'assistant_note',
    );
    expect(notes).toHaveLength(1);
    expect(notes[0]).toMatchObject({
      text: '',
      hasThinking: true,
      toolCallCount: 0,
      stopReason: 'stop',
      outputTokens: 2399,
      model: 'gemini-4-neon-xhigh',
    });
    expect(notes[0]?.thinkingLength).toBeGreaterThan(5);

    const attribution = evaluateStopAttribution({ facts: events, isRunning: false });
    expect(attribution).toMatchObject({
      kind: 'llm_thinking_only_stop',
      severity: 'amber',
      blame: 'llm',
    });
  });

  it('空正文且无 thinking 但带 output_tokens 的终态 PLANNER_RESPONSE 被归因为 llm_empty_stop', () => {
    const { events } = parse([
      userInput('继续执行'),
      planner(1, [], {
        status: 'DONE',
        content: '',
        output_tokens: 12,
        model: 'gemini-4-neon-xhigh',
      }),
    ]);

    const notes = events.filter(
      (event): event is AssistantNoteFact => event.kind === 'assistant_note',
    );
    expect(notes).toHaveLength(1);
    expect(notes[0]).toMatchObject({
      text: '',
      hasThinking: false,
      toolCallCount: 0,
      stopReason: 'stop',
      outputTokens: 12,
    });

    const attribution = evaluateStopAttribution({ facts: events, isRunning: false });
    expect(attribution).toMatchObject({
      kind: 'llm_empty_stop',
      severity: 'amber',
      blame: 'llm',
    });
  });

  it('RUNNING / PENDING 空正文思考占位 PLANNER_RESPONSE 绝不发射 stopReason=stop 终态 note', () => {
    const { events } = parse([
      userInput('执行中'),
      planner(1, [], {
        status: 'RUNNING',
        content: '',
        thinking: 'still thinking',
      }),
      planner(2, [], {
        status: 'PENDING',
        content: '   ',
        output_tokens: 15,
      }),
    ]);

    const notes = events.filter(
      (event): event is AssistantNoteFact => event.kind === 'assistant_note',
    );
    expect(notes).toHaveLength(0);
    expect(evaluateStopAttribution({ facts: events, isRunning: false })).toBeUndefined();
  });
});

// ============================================================================
// Antigravity /compact 实时压缩态识别
// ============================================================================

describe('Antigravity /compact 实时压缩态识别', () => {
  it('parser 收到 /compact 后标记 isCompacting，跨过 PreInvocation SYSTEM_MESSAGE，并在 CHECKPOINT 或后续步骤清除', () => {
    const parser = new AntigravityTranscriptParser({ sessionId: 'conv-compact-parser', cwd: CWD });
    expect(parser.isCompacting).toBe(false);

    const compactRes = parser.feed(
      toJsonl([
        userInput('<USER_REQUEST>\n/compact \n</USER_REQUEST>', 'USER_EXPLICIT', 10),
      ]),
    );
    expect(compactRes.events).toHaveLength(0);
    expect(parser.isCompacting).toBe(true);

    // PreInvocation 注入的 SYSTEM_MESSAGE 不得误清压缩态
    parser.feed(
      toJsonl([
        {
          step_index: 11,
          source: 'SYSTEM_SDK',
          type: 'SYSTEM_MESSAGE',
          status: 'DONE',
          created_at: TS,
          content: 'The following system message was injected by a PreInvocation hook',
        },
      ]),
    );
    expect(parser.isCompacting).toBe(true);

    // CHECKPOINT 落盘后发 compaction 事实并清除 isCompacting
    const checkpointRes = parser.feed(
      toJsonl([
        {
          step_index: 12,
          source: 'SYSTEM',
          type: 'CHECKPOINT',
          status: 'DONE',
          created_at: TS,
          input_tokens: 3333,
          cache_read_tokens: 403004,
          output_tokens: 6125,
          content: '# Resuming from a compaction',
        },
      ]),
    );
    expect(checkpointRes.events.some((event) => event.kind === 'compaction')).toBe(true);
    expect(parser.isCompacting).toBe(false);

    // 带参数的 /compact 同样进入压缩态，并可被新用户输入或 PLANNER_RESPONSE 清除
    parser.feed(toJsonl([userInput('<USER_REQUEST>\n/compact 保留架构讨论\n</USER_REQUEST>', 'USER_EXPLICIT', 13)]));
    expect(parser.isCompacting).toBe(true);
    parser.feed(toJsonl([userInput('继续开发', 'USER_EXPLICIT', 14)]));
    expect(parser.isCompacting).toBe(false);
  });

  it('AntigravityLiveTailer 在 /compact 运行期发 compacting 而非 thinking，并兼容 transcript/DB 乱序与收尾清理', async () => {
    const convId = 'conv-compact-tailer';
    const tempCompact = await makeTempAgy(convId);
    tempRoots.push(tempCompact.root);

    const db = createSummariesDb(tempCompact.dbPath);
    db.prepare(
      `INSERT INTO conversation_summaries
       (conversation_id, title, status, not_fully_idle, last_modified_time, workspace_uris, parent_conversation_id, killed)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      convId,
      'AGY compact test',
      'CASCADE_RUN_STATUS_IDLE',
      0,
      agyTimestamp(new Date()),
      JSON.stringify([`file://${CWD}`]),
      '',
      0,
    );
    db.close();

    const setStatus = (status: string, notFullyIdle: number): void => {
      const writer = new DatabaseSync(tempCompact.dbPath);
      writer
        .prepare(
          `UPDATE conversation_summaries SET status = ?, not_fully_idle = ?, last_modified_time = ? WHERE conversation_id = ?`,
        )
        .run(status, notFullyIdle, agyTimestamp(new Date()), convId);
      writer.close();
    };

    const lines: Record<string, unknown>[] = [
      userInput('修一个 UI 细节', 'USER_EXPLICIT', 1),
      planner(2, [], { status: 'DONE', content: '已修好并热重载。' }),
    ];
    await writeFile(tempCompact.transcriptPath, toJsonl(lines), 'utf8');

    const batches: LiveFactsBatch[] = [];
    const tailer = new AntigravityLiveTailer({
      antigravityRoot: tempCompact.root,
      dbPath: tempCompact.dbPath,
      pollIntervalMs: POLL_MS,
      classifyAction,
      normalizeErrorFingerprint,
    });
    await tailer.start((batch) => batches.push(batch));
    await tailer.pollOnce();
    try {
      // 1) 初始已空闲
      expect(batches.at(-1)?.events.at(-1)).toMatchObject({ kind: 'lifecycle', state: 'idle' });

      // 2) 竞态 A：transcript 先写入 /compact，DB 下一拍才切 RUNNING
      lines.push(userInput('<USER_REQUEST>\n/compact \n</USER_REQUEST>', 'USER_EXPLICIT', 3));
      await writeFile(tempCompact.transcriptPath, toJsonl(lines), 'utf8');
      await tailer.pollOnce();

      setStatus('CASCADE_RUN_STATUS_RUNNING', 1);
      await tailer.pollOnce();
      const compactLifecycle = batches
        .at(-1)
        ?.events.filter((event) => event.kind === 'lifecycle')
        .at(-1);
      expect(compactLifecycle).toMatchObject({
        kind: 'lifecycle',
        state: 'compacting',
        detail: '压缩上下文',
      });

      // 端到端验证 WorkWave 投影：liveState 为 compacting 且当前步骤文案为「压缩上下文中」
      const engine = new SessionEngine();
      for (const batch of batches) {
        engine.appendAll(batch.events);
      }
      const projection = engine.getProjection();
      expect(projection.lifecycleState).toBe('compacting');
      const workspaces = buildWorkspaceSummaries(
        [
          {
            sessionId: convId,
            agentType: 'antigravity',
            cwd: CWD,
            projectName: path.basename(CWD),
            liveState: 'compacting',
            lastActivityAt: Date.now(),
            headline: '压缩上下文',
            projection,
          },
        ],
        Date.now(),
      );
      const wave = workspaces[0]?.waves[0];
      expect(wave?.isRunning).toBe(true);
      expect(wave?.workers[0]?.liveState).toBe('compacting');
      expect(wave?.currentStepLabel).toBe('压缩上下文中');

      // 3) CHECKPOINT 落盘且 DB 切回 IDLE：发 compaction + idle，且清空挂起态
      lines.push({
        step_index: 4,
        source: 'SYSTEM',
        type: 'CHECKPOINT',
        status: 'DONE',
        created_at: TS,
        input_tokens: 3333,
        cache_read_tokens: 403004,
        output_tokens: 6125,
        content: '# Resuming from a compaction',
      });
      await writeFile(tempCompact.transcriptPath, toJsonl(lines), 'utf8');
      setStatus('CASCADE_RUN_STATUS_IDLE', 0);
      await tailer.pollOnce();
      const settledBatch = batches.at(-1)?.events ?? [];
      expect(settledBatch.some((event) => event.kind === 'compaction')).toBe(true);
      expect(settledBatch.at(-1)).toMatchObject({ kind: 'lifecycle', state: 'idle' });

      // 4) 竞态 B：随后新对话 DB 先切 RUNNING（尚未落盘 USER_INPUT），必须报 thinking 而非残留 compacting
      setStatus('CASCADE_RUN_STATUS_RUNNING', 1);
      await tailer.pollOnce();
      expect(batches.at(-1)?.events.at(-1)).toMatchObject({ kind: 'lifecycle', state: 'thinking' });

      // 随后若该轮确实是又一次 /compact，补齐落盘后立即从 thinking 切到 compacting
      lines.push(userInput('<USER_REQUEST>\n/compact\n</USER_REQUEST>', 'USER_EXPLICIT', 5));
      await writeFile(tempCompact.transcriptPath, toJsonl(lines), 'utf8');
      await tailer.pollOnce();
      expect(batches.at(-1)?.events.at(-1)).toMatchObject({
        kind: 'lifecycle',
        state: 'compacting',
        detail: '压缩上下文',
      });
    } finally {
      await tailer.stop();
    }
  });
});
