import { appendFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { afterAll, describe, expect, it } from 'vitest';

import { AntigravityLiveTailer } from '../../src/adapters/antigravity/live-tailer.js';
import { extractChecksCommands } from '../../src/adapters/antigravity/parser.js';
import { classifyAction, normalizeErrorFingerprint } from '../../src/domain/action-classifier.js';
import { evaluateCommandSlo } from '../../src/domain/command-slo.js';
import type { ActionStartedFact, FactEvent } from '../../src/domain/types.js';
import type { LiveFactsBatch } from '../../src/ports/live.js';

type Json = Record<string, unknown>;

const CWD = '/Users/dev/proj';
const TS = '2026-12-11T08:00:00Z';
const TRUNCATED_COMMANDS_ARG =
  '[{"command":"./scripts/check-architecture.sh","name":"arch-check"},{"command":"./scripts/te...';

const tempRoots: string[] = [];

afterAll(async () => {
  for (const root of tempRoots) {
    await rm(root, { recursive: true, force: true });
  }
});

interface TempAgyEnv {
  readonly root: string;
  readonly dbPath: string;
  readonly transcriptPath: string;
  readonly fullTranscriptPath: string;
}

async function makeTempAgy(conversationId: string): Promise<TempAgyEnv> {
  const root = await mkdtemp(path.join(os.tmpdir(), 'agy-truncated-tool-calls-'));
  tempRoots.push(root);
  const logsDir = path.join(root, 'brain', conversationId, '.system_generated', 'logs');
  await mkdir(logsDir, { recursive: true });
  return {
    root,
    dbPath: path.join(root, 'conversation_summaries.db'),
    transcriptPath: path.join(logsDir, 'transcript.jsonl'),
    fullTranscriptPath: path.join(logsDir, 'transcript_full.jsonl'),
  };
}

function seedSummariesDb(dbPath: string, conversationId: string): void {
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
  const nowStr = new Date().toISOString().replace('T', ' ').replace('Z', '+00:00');
  db.prepare(
    `INSERT INTO conversation_summaries
     (conversation_id, title, status, not_fully_idle, last_modified_time, workspace_uris, parent_conversation_id, killed)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    conversationId,
    'Truncated tool_calls test',
    'CASCADE_RUN_STATUS_RUNNING',
    1,
    nowStr,
    JSON.stringify([`file://${CWD}`]),
    '',
    0,
  );
  db.close();
}

function userInput(content: string, stepIndex?: number): Json {
  return {
    ...(stepIndex === undefined ? {} : { step_index: stepIndex }),
    source: 'USER_EXPLICIT',
    type: 'USER_INPUT',
    status: 'DONE',
    created_at: TS,
    content,
  };
}

function planner(
  toolCalls: readonly Json[],
  options?: { stepIndex?: number; truncatedFields?: readonly string[] },
): Json {
  return {
    ...(options?.stepIndex === undefined ? {} : { step_index: options.stepIndex }),
    source: 'MODEL',
    type: 'PLANNER_RESPONSE',
    status: 'DONE',
    created_at: TS,
    content: '',
    tool_calls: toolCalls,
    ...(options?.truncatedFields === undefined ? {} : { truncated_fields: options.truncatedFields }),
  };
}

function generic(content: string, stepIndex?: number): Json {
  return {
    ...(stepIndex === undefined ? {} : { step_index: stepIndex }),
    source: 'MODEL',
    type: 'GENERIC',
    status: 'DONE',
    created_at: TS,
    content,
  };
}

function toJsonl(rows: readonly Json[]): string {
  return `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`;
}

function startedActions(events: readonly FactEvent[]): readonly ActionStartedFact[] {
  return events.filter((event): event is ActionStartedFact => event.kind === 'action_started');
}

function fullRunChecksCall(): Json {
  return {
    name: 'mcp_agy-fast_fast_run_checks',
    args: {
      commands: JSON.stringify([
        { command: './scripts/check-architecture.sh', name: 'arch-check' },
        { command: './scripts/test-video-export.sh', name: 'video-export-test' },
      ]),
    },
  };
}

function compactTruncatedRunChecksCall(): Json {
  return {
    name: 'mcp_agy-fast_fast_run_checks',
    args: {
      commands: TRUNCATED_COMMANDS_ARG,
    },
  };
}

describe('Antigravity truncated tool_calls hydration & fallback', () => {
  it('replayFull 按 step_index 补读 transcript_full.jsonl，还原完整 run_checks 命令并命中 T3_build_test SLO', async () => {
    const convId = 'conv-trunc-replay';
    const env = await makeTempAgy(convId);
    seedSummariesDb(env.dbPath, convId);

    await writeFile(
      env.transcriptPath,
      toJsonl([
        userInput('运行架构检查和视频导出测试', 0),
        planner([compactTruncatedRunChecksCall()], {
          stepIndex: 1,
          truncatedFields: ['tool_calls'],
        }),
      ]),
    );

    await writeFile(
      env.fullTranscriptPath,
      toJsonl([
        userInput('运行架构检查和视频导出测试', 0),
        planner([fullRunChecksCall()], { stepIndex: 1 }),
      ]),
    );

    const batches: LiveFactsBatch[] = [];
    const tailer = new AntigravityLiveTailer({
      antigravityRoot: env.root,
      dbPath: env.dbPath,
      pollIntervalMs: 60_000,
      classifyAction,
      normalizeErrorFingerprint,
    });

    await tailer.start((batch) => batches.push(batch));
    await tailer.stop();

    expect(batches).toHaveLength(1);
    const actions = startedActions(batches[0]!.events);
    expect(actions).toHaveLength(1);
    const command = actions[0]?.command ?? '';
    expect(command).toContain('./scripts/check-architecture.sh');
    expect(command).toContain('./scripts/test-video-export.sh');

    const slo = evaluateCommandSlo(command, CWD);
    expect(slo.commandKey).toContain('test-video-export.sh');
    expect(slo.tier).toBe('T3_build_test');
    expect(slo.effectiveTimeoutMs).toBe(240_000);
  });

  it('readIncremental 增量追加截断行时同样按需补读 transcript_full.jsonl，并支持无 step_index 时回退 1-based 行号', async () => {
    const convId = 'conv-trunc-incremental';
    const env = await makeTempAgy(convId);
    seedSummariesDb(env.dbPath, convId);

    await writeFile(env.transcriptPath, toJsonl([userInput('先初始化对话')]));
    await writeFile(env.fullTranscriptPath, toJsonl([userInput('先初始化对话')]));

    const batches: LiveFactsBatch[] = [];
    const tailer = new AntigravityLiveTailer({
      antigravityRoot: env.root,
      dbPath: env.dbPath,
      pollIntervalMs: 60_000,
      classifyAction,
      normalizeErrorFingerprint,
    });

    await tailer.start((batch) => batches.push(batch));
    expect(batches).toHaveLength(1);

    // 增量追加一条带 step_index 的截断行与一条无 step_index 的截断行（第 3 行）
    const incCompactRows = [
      planner([compactTruncatedRunChecksCall()], {
        stepIndex: 10,
        truncatedFields: ['tool_calls'],
      }),
      generic('first done', 11),
      planner([compactTruncatedRunChecksCall()], {
        truncatedFields: ['tool_calls'],
      }),
    ];
    const incFullRows = [
      planner([fullRunChecksCall()], { stepIndex: 10 }),
      generic('first done', 11),
      planner([fullRunChecksCall()]),
    ];

    await appendFile(env.transcriptPath, toJsonl(incCompactRows));
    await appendFile(env.fullTranscriptPath, toJsonl(incFullRows));

    await tailer.pollOnce();
    await tailer.stop();

    expect(batches).toHaveLength(2);
    const actions = startedActions(batches[1]!.events);
    expect(actions).toHaveLength(2);
    for (const action of actions) {
      expect(action.command).toContain('./scripts/check-architecture.sh');
      expect(action.command).toContain('./scripts/test-video-export.sh');
    }
  });

  it('缺少 transcript_full.jsonl 时静默降级不抛错，且 extractChecksCommands 兜底提取已露头命令', async () => {
    const convId = 'conv-trunc-no-full';
    const env = await makeTempAgy(convId);
    seedSummariesDb(env.dbPath, convId);

    await writeFile(
      env.transcriptPath,
      toJsonl([
        userInput('执行批量检查', 0),
        planner([compactTruncatedRunChecksCall()], {
          stepIndex: 1,
          truncatedFields: ['tool_calls'],
        }),
      ]),
    );

    const batches: LiveFactsBatch[] = [];
    const tailer = new AntigravityLiveTailer({
      antigravityRoot: env.root,
      dbPath: env.dbPath,
      pollIntervalMs: 60_000,
      classifyAction,
      normalizeErrorFingerprint,
    });

    await expect(tailer.start((batch) => batches.push(batch))).resolves.toBeUndefined();
    await tailer.stop();

    expect(batches).toHaveLength(1);
    const actions = startedActions(batches[0]!.events);
    expect(actions).toHaveLength(1);
    expect(actions[0]?.command).toBe('./scripts/check-architecture.sh\n./scripts/te');
  });

  it('extractChecksCommands 兼顾正常完整 JSON 数组与各类截断原始串', () => {
    expect(
      extractChecksCommands({
        commands: [
          { command: './scripts/check-architecture.sh', name: 'arch' },
          { command: './scripts/test-video-export.sh', name: 'test' },
        ],
      }),
    ).toBe('./scripts/check-architecture.sh\n./scripts/test-video-export.sh');

    expect(
      extractChecksCommands({
        commands: TRUNCATED_COMMANDS_ARG,
      }),
    ).toBe('./scripts/check-architecture.sh\n./scripts/te');

    expect(
      extractChecksCommands({
        commands: '[{"command":"npm run lint","name":"lint"},{"command":"npm run test:e2e…\n<truncated 120 bytes>',
      }),
    ).toBe('npm run lint\nnpm run test:e2e');

    expect(
      extractChecksCommands({
        commands: '[{"command":"echo \\"hi\\"","name":"say"},{"command":"./scripts/build',
      }),
    ).toBe('echo "hi"\n./scripts/build');
  });

  it('replayFull 超出 maxFullTranscriptBytes 时仅从尾部窗口干净行边界重放', async () => {
    const convId = 'conv-tail-window';
    const env = await makeTempAgy(convId);
    seedSummariesDb(env.dbPath, convId);

    const rows: Json[] = [];
    for (let i = 0; i < 40; i += 1) {
      rows.push(userInput(`历史消息-${i}-${'x'.repeat(200)}`, i));
    }
    rows.push(userInput('最新有效消息', 40));

    await writeFile(env.transcriptPath, toJsonl(rows));

    const batches: LiveFactsBatch[] = [];
    const tailer = new AntigravityLiveTailer({
      antigravityRoot: env.root,
      dbPath: env.dbPath,
      pollIntervalMs: 60_000,
      maxFullTranscriptBytes: 2048,
      tailWindowBytes: 1024,
      classifyAction,
      normalizeErrorFingerprint,
    });

    await tailer.start((batch) => batches.push(batch));
    await tailer.stop();

    expect(batches).toHaveLength(1);
    const prompts = batches[0]!.events
      .filter((event) => event.kind === 'user_prompt')
      .map((event) => event.text);
    expect(prompts).toContain('最新有效消息');
    expect(prompts).not.toContain(`历史消息-0-${'x'.repeat(200)}`);
  });
});
