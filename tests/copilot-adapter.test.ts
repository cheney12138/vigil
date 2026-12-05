import { mkdir, mkdtemp, rm, utimes, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import {
  COPILOT_AGENT_TYPE,
  CopilotAdapter,
  CopilotLiveTailer,
  CopilotSessionParser,
  defaultCopilotRoot,
  defaultCopilotSessionStateDir,
  discoverCopilotSessions,
  parseCopilotSession,
} from '../src/adapters/copilot/index.js';
import { SessionEngine } from '../src/domain/index.js';
import type {
  ActionFinishedFact,
  ActionStartedFact,
  AssistantNoteFact,
  LifecycleFact,
  SessionMetaFact,
  UserPromptFact,
} from '../src/domain/types.js';
import type { LiveFactsBatch } from '../src/ports/index.js';

const tempDirs: string[] = [];

async function makeTempDir(prefix = 'vigil-copilot-'): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor<T>(
  probe: () => T | undefined | null | false,
  label: string,
  timeoutMs = 3000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const val = probe();
    if (val) return val;
    if (Date.now() > deadline) {
      throw new Error(`等待「${label}」超时（${timeoutMs}ms）`);
    }
    await delay(15);
  }
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  }
});

describe('copilot parser', () => {
  it('解析 events.jsonl：session.start、user.message、tool.execution_start/complete、assistant.message、session.task_complete', () => {
    const lines = [
      JSON.stringify({
        type: 'session.start',
        id: 'evt-1',
        timestamp: '2026-12-04T10:00:00.000Z',
        data: {
          sessionId: 'copilot-sess-1',
          selectedModel: 'claude-sonnet-4.5',
          context: {
            cwd: '/work/copilot-repo',
            branch: 'main',
          },
        },
      }),
      JSON.stringify({
        type: 'user.message',
        id: 'evt-2',
        timestamp: '2026-12-04T10:00:01.000Z',
        data: {
          content: 'Fix the failing unit test in src/index.ts',
        },
      }),
      JSON.stringify({
        type: 'tool.execution_start',
        id: 'evt-3',
        timestamp: '2026-12-04T10:00:02.000Z',
        data: {
          toolCallId: 'call-1',
          toolName: 'edit',
          arguments: JSON.stringify({
            path: 'src/index.ts',
            old_str: 'return false;',
            new_str: 'export function fixed() {\n  return true;\n}',
          }),
        },
      }),
      JSON.stringify({
        type: 'tool.execution_complete',
        id: 'evt-4',
        timestamp: '2026-12-04T10:00:03.500Z',
        data: {
          toolCallId: 'call-1',
          success: true,
          result: { content: 'File updated successfully' },
        },
      }),
      JSON.stringify({
        type: 'tool.execution_start',
        id: 'evt-5',
        timestamp: '2026-12-04T10:00:04.000Z',
        data: {
          toolCallId: 'call-2',
          toolName: 'bash',
          toolArgs: { command: 'npm test', description: 'Run unit tests' },
        },
      }),
      JSON.stringify({
        type: 'tool.execution_complete',
        id: 'evt-6',
        timestamp: '2026-12-04T10:00:06.000Z',
        data: {
          toolCallId: 'call-2',
          success: false,
          error: { message: 'AssertionError: expected 1 to be 2' },
        },
      }),
      JSON.stringify({
        type: 'assistant.message',
        id: 'evt-7',
        timestamp: '2026-12-04T10:00:07.000Z',
        data: {
          content: 'I updated src/index.ts and ran tests.',
          reasoningText: 'Checking test failure cause',
          usage: {
            inputTokens: 1200,
            outputTokens: 320,
            cacheReadTokens: 400,
          },
          stopReason: 'end_turn',
        },
      }),
      JSON.stringify({
        type: 'unknown.future_event',
        id: 'evt-8',
        timestamp: '2026-12-04T10:00:08.000Z',
        data: { foo: 'bar' },
      }),
      JSON.stringify({
        type: 'session.task_complete',
        id: 'evt-9',
        timestamp: '2026-12-04T10:00:09.000Z',
        data: { reason: 'completed' },
      }),
    ].join('\n');

    const parsed = parseCopilotSession(
      lines,
      '/tmp/.copilot/session-state/copilot-sess-1/events.jsonl',
    );

    expect(parsed.sessionId).toBe('copilot-sess-1');
    expect(parsed.cwd).toBe('/work/copilot-repo');
    expect(parsed.agentType).toBe(COPILOT_AGENT_TYPE);
    expect(parsed.warnings).toEqual([]);

    const meta = parsed.events[0] as SessionMetaFact;
    expect(meta.kind).toBe('session_meta');
    expect(meta.agentType).toBe('copilot');
    expect(meta.cwd).toBe('/work/copilot-repo');

    const prompt = parsed.events.find((e): e is UserPromptFact => e.kind === 'user_prompt');
    expect(prompt?.text).toBe('Fix the failing unit test in src/index.ts');

    const calls = parsed.events.filter((e): e is ActionStartedFact => e.kind === 'action_started');
    expect(calls).toHaveLength(2);
    expect(calls[0]?.tool).toBe('edit');
    expect(calls[0]?.category).toBe('mutate');
    expect(calls[0]?.targetPath).toBe('src/index.ts');
    expect(calls[0]?.addedLines).toBeGreaterThan(0);
    expect(calls[1]?.tool).toBe('bash');
    expect(calls[1]?.command).toBe('npm test');
    expect(calls[1]?.toolSummary).toBe('Run unit tests');

    const results = parsed.events.filter(
      (e): e is ActionFinishedFact => e.kind === 'action_finished',
    );
    expect(results).toHaveLength(2);
    expect(results[0]?.isError).toBe(false);
    expect(results[0]?.durationMs).toBe(1500);
    expect(results[1]?.isError).toBe(true);
    expect(results[1]?.errorSummary).toContain('AssertionError');

    const note = parsed.events.find((e): e is AssistantNoteFact => e.kind === 'assistant_note');
    expect(note?.text).toBe('I updated src/index.ts and ran tests.');
    expect(note?.hasThinking).toBe(true);
    expect(note?.model).toBe('claude-sonnet-4.5');
    expect(note?.outputTokens).toBe(320);
    expect(note?.totalTokens).toBe(1920);
    expect(note?.stopReason).toBe('stop');

    const lifecycles = parsed.events.filter((e): e is LifecycleFact => e.kind === 'lifecycle');
    expect(lifecycles[lifecycles.length - 1]?.state).toBe('idle');

    // Feed into SessionEngine to ensure full Layer 2 projection compatibility
    const engine = new SessionEngine();
    engine.appendAll(parsed.events);
    const projection = engine.getProjection();
    expect(projection.sessionId).toBe('copilot-sess-1');
    expect(projection.agentType).toBe('copilot');
    expect(projection.turns).toHaveLength(1);
  });

  it('兼容下划线事件与字段、session.error、assistant.message 內嵌 toolRequests 去重及异常行兜底', () => {
    const parser = new CopilotSessionParser({
      sourcePath: '/tmp/.copilot/session-state/fallback-uuid/events.jsonl',
    });

    const batch = [
      '{not-json',
      JSON.stringify({
        type: 'session_start',
        ts: 1764840000,
        session_id: 'copilot-snake-1',
        cwd: '/work/snake-repo',
        model: 'gpt-5',
      }),
      JSON.stringify({
        type: 'user_message',
        ts: 1764840001,
        prompt: 'Check status',
      }),
      JSON.stringify({
        type: 'assistant_message',
        ts: 1764840002,
        text: 'Running tool',
        tool_requests: [
          {
            tool_call_id: 'tc-dedup',
            name: 'view',
            arguments: { path: 'README.md', view_range: [1, 20] },
          },
        ],
      }),
      // Same toolCallId from tool_execution_start should be deduplicated
      JSON.stringify({
        type: 'tool_execution_start',
        ts: 1764840002,
        tool_call_id: 'tc-dedup',
        tool_name: 'view',
        tool_args: { path: 'README.md' },
      }),
      JSON.stringify({
        type: 'tool_execution_complete',
        ts: 1764840003,
        tool_call_id: 'tc-dedup',
        is_error: false,
        output: 'ok',
      }),
      JSON.stringify({
        type: 'session.error',
        ts: 1764840004,
        data: { message: 'Rate limit exceeded' },
      }),
    ].join('\n');

    const res = parser.feed(batch);
    expect(res.warnings).toHaveLength(1);
    expect(parser.knownSessionId).toBe('copilot-snake-1');
    expect(parser.knownCwd).toBe('/work/snake-repo');

    const calls = res.events.filter((e): e is ActionStartedFact => e.kind === 'action_started');
    expect(calls).toHaveLength(1);
    expect(calls[0]?.readRange).toBe('L1-20');

    const lastLifecycle = [...res.events]
      .reverse()
      .find((e): e is LifecycleFact => e.kind === 'lifecycle');
    expect(lastLifecycle?.state).toBe('aborted');
  });
});

describe('copilot session discovery & live tailer', () => {
  it('支持 $COPILOT_HOME 与 sessionStateDir 发现会话，不存在目录安静返回空列表', async () => {
    const dir = await makeTempDir();
    const missing = await discoverCopilotSessions({
      sessionStateDir: path.join(dir, 'nonexistent'),
    });
    expect(missing).toEqual([]);

    const customHome = path.join(dir, 'custom-copilot');
    const s1File = path.join(customHome, 'session-state', 'sess-a', 'events.jsonl');
    const s2File = path.join(customHome, 'session-state', 'sess-b', 'events.jsonl');
    await mkdir(path.dirname(s1File), { recursive: true });
    await mkdir(path.dirname(s2File), { recursive: true });

    await writeFile(
      s1File,
      [
        JSON.stringify({
          type: 'session.start',
          timestamp: '2026-12-04T09:00:00.000Z',
          data: { sessionId: 'sess-a', context: { cwd: '/work/a' } },
        }),
        JSON.stringify({
          type: 'tool.execution_start',
          data: { toolCallId: 'c1', toolName: 'bash', arguments: { command: 'ls' } },
        }),
      ].join('\n') + '\n',
      'utf8',
    );
    await writeFile(
      s2File,
      JSON.stringify({
        type: 'session.start',
        timestamp: '2026-12-04T10:00:00.000Z',
        data: { sessionId: 'sess-b', context: { cwd: '/work/b' } },
      }) + '\n',
      'utf8',
    );

    const oldTime = new Date('2026-12-04T09:00:00.000Z');
    const newTime = new Date('2026-12-04T10:00:00.000Z');
    await utimes(s1File, oldTime, oldTime);
    await utimes(s2File, newTime, newTime);

    const prevEnv = process.env['COPILOT_HOME'];
    process.env['COPILOT_HOME'] = customHome;
    try {
      expect(defaultCopilotRoot('/ignored')).toBe(customHome);
      expect(defaultCopilotSessionStateDir()).toBe(path.join(customHome, 'session-state'));

      const adapter = new CopilotAdapter();
      const discovered = await adapter.discoverSessions({ limit: 10 });
      expect(discovered).toHaveLength(2);
      expect(discovered[0]?.sessionId).toBe('sess-b');
      expect(discovered[0]?.agentType).toBe('copilot');
      expect(discovered[1]?.sessionId).toBe('sess-a');
      expect(discovered[1]?.estimatedTools).toBe(1);
    } finally {
      if (prevEnv === undefined) delete process.env['COPILOT_HOME'];
      else process.env['COPILOT_HOME'] = prevEnv;
    }
  });

  it('CopilotLiveTailer 增量 tail events.jsonl，目录不存在时安静等待不报错', async () => {
    const dir = await makeTempDir();
    const copilotRoot = path.join(dir, '.copilot');
    const eventsFile = path.join(copilotRoot, 'session-state', 'live-1', 'events.jsonl');

    const batches: LiveFactsBatch[] = [];
    const tailer = new CopilotLiveTailer({
      copilotRoot,
      pollIntervalMs: 40,
    });

    // Directory does not exist yet — should start cleanly without throwing
    await tailer.start((batch) => batches.push(batch));
    try {
      await mkdir(path.dirname(eventsFile), { recursive: true });
      await writeFile(
        eventsFile,
        [
          JSON.stringify({
            type: 'session.start',
            timestamp: '2026-12-04T11:00:00.000Z',
            data: { sessionId: 'live-1', context: { cwd: '/work/live' } },
          }),
          JSON.stringify({
            type: 'user.message',
            timestamp: '2026-12-04T11:00:01.000Z',
            data: { content: 'Initial prompt' },
          }),
        ].join('\n') + '\n',
        'utf8',
      );

      const firstBatch = await waitFor(() => batches[0], 'initial copilot batch');
      expect(firstBatch.agentType).toBe('copilot');
      expect(firstBatch.sessionId).toBe('live-1');
      expect(firstBatch.reset).toBe(true);
      expect(firstBatch.events.some((e) => e.kind === 'user_prompt')).toBe(true);

      // Append incremental tool execution
      await writeFile(
        eventsFile,
        [
          JSON.stringify({
            type: 'session.start',
            timestamp: '2026-12-04T11:00:00.000Z',
            data: { sessionId: 'live-1', context: { cwd: '/work/live' } },
          }),
          JSON.stringify({
            type: 'user.message',
            timestamp: '2026-12-04T11:00:01.000Z',
            data: { content: 'Initial prompt' },
          }),
          JSON.stringify({
            type: 'tool.execution_start',
            timestamp: '2026-12-04T11:00:02.000Z',
            data: { toolCallId: 'c1', toolName: 'view', arguments: { path: 'package.json' } },
          }),
        ].join('\n') + '\n',
        'utf8',
      );

      const secondBatch = await waitFor(() => batches[1], 'incremental copilot batch');
      expect(secondBatch.agentType).toBe('copilot');
      expect(secondBatch.reset).toBe(false);
      expect(secondBatch.events.some((e) => e.kind === 'action_started')).toBe(true);
    } finally {
      await tailer.stop();
    }
  });
});
