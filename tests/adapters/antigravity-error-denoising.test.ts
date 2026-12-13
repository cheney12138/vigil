import { describe, expect, it } from 'vitest';

import { AntigravityTranscriptParser } from '../../src/adapters/antigravity/parser.js';
import { SessionEngine } from '../../src/domain/index.js';
import type { ActionFinishedFact, FactEvent } from '../../src/domain/types.js';

type Json = Record<string, unknown>;

const CONV = 'conv-agy-denoise';
const CWD = '/Users/dev/agentBuild';
const TS = '2026-12-07T10:35:54+08:00';

const SANDBOX_BOILERPLATE =
  'There were sandbox errors that may or may not be related to the failure. If you think the failure is because of running in the sandbox, you can run the command again with `BypassSandbox` set to true to request explicit user permission.';

function userInput(content: string, step = 0): Json {
  return { step_index: step, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', created_at: TS, content };
}

function planner(step: number, toolCalls: readonly Json[]): Json {
  return {
    step_index: step,
    source: 'MODEL',
    type: 'PLANNER_RESPONSE',
    status: 'DONE',
    created_at: TS,
    content: '',
    tool_calls: toolCalls,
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

function agyArgs(entries: readonly (readonly [string, unknown])[]): Json {
  const args: Json = {};
  for (const [key, value] of entries) {
    args[key] = JSON.stringify(value);
  }
  return args;
}

function parseRows(rows: readonly Json[]): readonly FactEvent[] {
  const parser = new AntigravityTranscriptParser({ sessionId: CONV, cwd: CWD });
  return parser.feed(`${rows.map((row) => JSON.stringify(row)).join('\n')}\n`).events;
}

function finishedActions(events: readonly FactEvent[]): readonly ActionFinishedFact[] {
  return events.filter((event): event is ActionFinishedFact => event.kind === 'action_finished');
}

function sandboxFailureOutput(commandOutput: string, exitCode = 1): string {
  return [
    'Created At: 2026-12-07T10:35:54+08:00',
    'Completed At: 2026-12-07T10:36:01+08:00',
    `Command exited with code ${exitCode}.`,
    '',
    SANDBOX_BOILERPLATE,
    '',
    'Command output:',
    commandOutput,
  ].join('\n');
}

function evaluateSession(events: readonly FactEvent[]) {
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
  return engine.getProjection();
}

describe('Antigravity sandboxed run_command error denoising', () => {
  it('extracts distinct fingerprints and readable summaries for 3 different sandboxed errors and avoids false error_loop', () => {
    const events = parseRows([
      userInput('验证三个 node 脚本', 0),
      planner(1, [{ name: 'run_command', args: agyArgs([['CommandLine', 'node -e "new A()"']]) }]),
      generic(
        2,
        sandboxFailureOutput(
          'file:///Users/dev/agentBuild/[eval1]:1\n  new A()\n  ^\n\nTypeError: a is not a constructor\n    at file:///Users/dev/agentBuild/[eval1]:1:1',
        ),
      ),
      planner(3, [{ name: 'run_command', args: agyArgs([['CommandLine', 'node -e "import {x} from \'./m.js\'"']]) }]),
      generic(
        4,
        sandboxFailureOutput(
          'file:///Users/dev/agentBuild/[eval2]:1\nSyntaxError: export not found: x\n    at ModuleJob._instantiate',
        ),
      ),
      planner(5, [{ name: 'run_command', args: agyArgs([['CommandLine', 'node missing.mjs']]) }]),
      generic(
        6,
        sandboxFailureOutput(
          "node:internal/modules/esm/resolve:265\n    throw new ERR_MODULE_NOT_FOUND(packageName, fileURLToPath(base));\n          ^\n\nError [ERR_MODULE_NOT_FOUND]: Cannot find module '/Users/dev/agentBuild/missing.mjs' imported from /Users/dev/agentBuild/",
        ),
      ),
    ]);

    const results = finishedActions(events);
    expect(results).toHaveLength(3);
    expect(results.every((item) => item.isError)).toBe(true);

    const summaries = results.map((item) => item.errorSummary ?? '');
    for (const summary of summaries) {
      expect(summary).not.toContain('Command exited with code 1.');
      expect(summary).not.toContain('There were sandbox errors');
      expect(summary).not.toContain('BypassSandbox');
    }
    expect(summaries[0]).toContain('TypeError: a is not a constructor');
    expect(summaries[1]).toContain('SyntaxError: export not found: x');
    expect(summaries[2]).toContain('Error [ERR_MODULE_NOT_FOUND]: Cannot find module');

    const fingerprints = results.map((item) => item.errorFingerprint);
    expect(new Set(fingerprints).size).toBe(3);

    const projection = evaluateSession(events);
    expect(projection.alerts.filter((alert) => alert.code === 'error_loop')).toEqual([]);
  });

  it('produces identical fingerprints and still fires error_loop for 4 consecutive identical sandboxed errors', () => {
    const events = parseRows([
      userInput('修复 parseLine 报错', 0),
      planner(1, [{ name: 'run_command', args: agyArgs([['CommandLine', 'node eval1.mjs']]) }]),
      generic(
        2,
        sandboxFailureOutput(
          'file:///Users/dev/agentBuild/eval1.mjs:18\n  allFacts.push(...parser.parseLine(l));\n                          ^\n\nTypeError: foo is not a function',
        ),
      ),
      planner(3, [{ name: 'run_command', args: agyArgs([['CommandLine', 'node eval1.mjs']]) }]),
      generic(
        4,
        sandboxFailureOutput(
          'file:///Users/dev/agentBuild/eval1.mjs:21\n  allFacts.push(...parser.parseLine(l));\n                          ^\n\nTypeError: foo is not a function',
        ),
      ),
      planner(5, [{ name: 'run_command', args: agyArgs([['CommandLine', 'node eval1.mjs']]) }]),
      generic(
        6,
        sandboxFailureOutput(
          'file:///Users/dev/agentBuild/eval1.mjs:25\n  allFacts.push(...parser.parseLine(l));\n                          ^\n\nTypeError: foo is not a function',
        ),
      ),
      planner(7, [{ name: 'run_command', args: agyArgs([['CommandLine', 'node eval1.mjs']]) }]),
      generic(
        8,
        sandboxFailureOutput(
          'file:///Users/dev/agentBuild/eval1.mjs:29\n  allFacts.push(...parser.parseLine(l));\n                          ^\n\nTypeError: foo is not a function',
        ),
      ),
    ]);

    const results = finishedActions(events);
    expect(results).toHaveLength(4);
    expect(results.map((item) => item.errorFingerprint)).toEqual([
      'foo is not a function',
      'foo is not a function',
      'foo is not a function',
      'foo is not a function',
    ]);

    const projection = evaluateSession(events);
    const loop = projection.alerts.find((alert) => alert.code === 'error_loop');
    expect(loop).toBeDefined();
    expect(loop?.metricValue).toBe(4);
  });

  it('preserves Command exited with code 1. fallback when sandboxed command produces empty output', () => {
    const events = parseRows([
      userInput('运行空输出失败命令', 0),
      planner(1, [{ name: 'run_command', args: agyArgs([['CommandLine', 'test -f /tmp/missing']]) }]),
      generic(2, sandboxFailureOutput('   \n  ')),
    ]);

    const [result] = finishedActions(events);
    expect(result?.isError).toBe(true);
    expect(result?.errorSummary).toBe('Command exited with code 1.');
    expect(result?.errorFingerprint).toBe('command exited with code <n>');
  });

  it('treats Vigil Dynamic Island ask_question custom answer relay as success without red failure timeline step', () => {
    const relayError =
      'tool call denied by pre-tool hook: 用户已在 Vigil 灵动岛直接回答了以下问题，请直接基于这些回答继续执行，无需再次调用 ask_question：\n1. 问题：是否保留兼容字段？\n   回答：（补充：只保留新版字段）';
    const events = parseRows([
      userInput('帮我确认方案', 0),
      planner(1, [
        {
          name: 'ask_question',
          args: agyArgs([['questions', [{ question: '是否保留兼容字段？', options: ['保留', '不保留'] }]]]),
        },
      ]),
      generic(2, '', { status: 'ERROR', error: relayError }),
    ]);

    const [result] = finishedActions(events);
    expect(result?.tool).toBe('ask_question');
    expect(result?.isError).toBe(false);
    expect(result?.errorSummary).toBeUndefined();
    expect(result?.outputSummary).toBe('已在灵动岛回复：（补充：只保留新版字段）');

    const projection = evaluateSession(events);
    const failedTimelineSteps = (projection.turns ?? [])
      .flatMap((turn) => turn.timeline ?? [])
      .filter((step) => step.status === 'fail');
    expect(failedTimelineSteps).toHaveLength(0);
  });

  it('still marks genuine ask_question delivery failure or explicit denial as error', () => {
    const events = parseRows([
      userInput('帮我确认方案', 0),
      planner(1, [
        {
          name: 'ask_question',
          args: agyArgs([['questions', [{ question: '是否继续？', options: ['是', '否'] }]]]),
        },
      ]),
      generic(2, '', {
        status: 'ERROR',
        error: 'tool call denied by pre-tool hook: 用户在 Vigil 灵动岛拒绝了该提问',
      }),
    ]);

    const [result] = finishedActions(events);
    expect(result?.isError).toBe(true);
    expect(result?.errorSummary).toContain('拒绝了该提问');

    const projection = evaluateSession(events);
    const failedTimelineSteps = (projection.turns ?? [])
      .flatMap((turn) => turn.timeline ?? [])
      .filter((step) => step.status === 'fail');
    expect(failedTimelineSteps).toHaveLength(1);
    expect(failedTimelineSteps[0]?.detail).toContain('拒绝了该提问');
  });
});
