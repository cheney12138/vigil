import { describe, expect, it } from 'vitest';

import { parseAntigravityTranscript } from '../../src/adapters/antigravity/parser.js';
import { parseClaudeSessionJsonl } from '../../src/adapters/claude-code/parser.js';
import { parseCodexRolloutJsonl } from '../../src/adapters/codex/parser.js';
import { parseCopilotSession } from '../../src/adapters/copilot/parser.js';
import { parseDshSession } from '../../src/adapters/dsh/parser.js';
import { parsePiSessionJsonl } from '../../src/adapters/pi-jsonl/parser.js';
import { parseWorkBuddySessionJsonl } from '../../src/adapters/workbuddy/parser.js';
import { SessionEngine, evaluateStopAttribution } from '../../src/domain/index.js';
import type { FactEvent, TurnProjection } from '../../src/domain/index.js';

const BASE_TS = 1_735_100_000_000;
const CWD = '/Users/dev/agentBuild';

function toJsonl(entries: readonly Record<string, unknown>[]): string {
  return entries.map((entry) => JSON.stringify(entry)).join('\n');
}

function projectLastTurn(events: readonly FactEvent[]): TurnProjection {
  const engine = new SessionEngine();
  engine.appendAll(events);
  const projection = engine.getProjection();
  expect(projection.turns.length).toBeGreaterThan(0);
  return projection.turns[projection.turns.length - 1]!;
}

function withAntigravityMeta(sessionId: string, events: readonly FactEvent[]): FactEvent[] {
  return [
    {
      id: `${sessionId}:meta`,
      parentId: null,
      ts: BASE_TS,
      kind: 'session_meta',
      sessionId,
      cwd: CWD,
      agentType: 'antigravity',
    },
    ...events,
  ];
}

describe('Multi-host stop-attribution consistency (7 hosts)', () => {
  describe('1. Antigravity (parseAntigravityTranscript)', () => {
    it('clears stopAttribution when mid-turn 503 ERROR_MESSAGE recovers with PLANNER_RESPONSE DONE', () => {
      const jsonl = toJsonl([
        {
          step_index: 1,
          type: 'USER_INPUT',
          source: 'USER_EXPLICIT',
          created_at: new Date(BASE_TS + 1_000).toISOString(),
          content: '修复构建脚本',
        },
        {
          step_index: 2,
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          created_at: new Date(BASE_TS + 1_500).toISOString(),
          tool_calls: [
            {
              name: 'read_file',
              args: { Path: `${CWD}/package.json` },
            },
          ],
        },
        {
          step_index: 3,
          type: 'GENERIC',
          status: 'DONE',
          created_at: new Date(BASE_TS + 1_800).toISOString(),
          content: '{"name":"agent-pulse"}',
        },
        {
          step_index: 4,
          type: 'ERROR_MESSAGE',
          status: 'DONE',
          created_at: new Date(BASE_TS + 2_000).toISOString(),
          error: 'API error (attempt 1): HTTP 503 Service Unavailable',
        },
        {
          step_index: 5,
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          created_at: new Date(BASE_TS + 5_000).toISOString(),
          model: 'gemini-2.5-pro',
          content: '已完成构建脚本修复。',
          output_tokens: 32,
          input_tokens: 1200,
        },
      ]);

      const parsed = parseAntigravityTranscript(jsonl, { sessionId: 'agy-recover', cwd: CWD });
      const turn = projectLastTurn(withAntigravityMeta('agy-recover', parsed.events));

      expect(turn.stopAttribution).toBeUndefined();
      expect(turn.endedAt).toBe(BASE_TS + 5_000);
    });

    it('attributes unrecovered tail 503 after verified_pass as amber completedBeforeStop=true, retryable=false', () => {
      const jsonl = toJsonl([
        {
          step_index: 1,
          type: 'USER_INPUT',
          source: 'USER_EXPLICIT',
          created_at: new Date(BASE_TS + 1_000).toISOString(),
          content: '修改并跑测试',
        },
        {
          step_index: 2,
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          created_at: new Date(BASE_TS + 2_000).toISOString(),
          tool_calls: [
            {
              name: 'edit_file',
              args: {
                Path: `${CWD}/src/a.ts`,
                Target: 'const a = 1;',
                Replacement: 'const a = 2;',
              },
            },
          ],
        },
        {
          step_index: 3,
          type: 'GENERIC',
          status: 'DONE',
          created_at: new Date(BASE_TS + 3_000).toISOString(),
          content: `Edited ${CWD}/src/a.ts`,
        },
        {
          step_index: 4,
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          created_at: new Date(BASE_TS + 4_000).toISOString(),
          tool_calls: [
            {
              name: 'run_command',
              args: { CommandLine: 'npm test' },
            },
          ],
        },
        {
          step_index: 5,
          type: 'GENERIC',
          status: 'DONE',
          created_at: new Date(BASE_TS + 5_000).toISOString(),
          content: 'Test Files  1 passed (1)\nTests  3 passed (3)',
        },
        {
          step_index: 6,
          type: 'ERROR_MESSAGE',
          status: 'DONE',
          created_at: new Date(BASE_TS + 6_000).toISOString(),
          error: 'HTTP 503 Service Unavailable',
        },
      ]);

      const parsed = parseAntigravityTranscript(jsonl, { sessionId: 'agy-verified-503', cwd: CWD });
      const turn = projectLastTurn(withAntigravityMeta('agy-verified-503', parsed.events));

      expect(turn.deliveryReceipt?.verdict).toBe('verified_pass');
      expect(turn.stopAttribution?.kind).toBe('llm_api_error');
      expect(turn.stopAttribution?.severity).toBe('amber');
      expect(turn.stopAttribution?.completedBeforeStop).toBe(true);
      expect(turn.stopAttribution?.retryable).toBe(false);
    });

    it('attributes unrecovered mid-turn 503 without verified_pass as red retryable=true', () => {
      const jsonl = toJsonl([
        {
          step_index: 1,
          type: 'USER_INPUT',
          source: 'USER_EXPLICIT',
          created_at: new Date(BASE_TS + 1_000).toISOString(),
          content: '重构模块并测试',
        },
        {
          step_index: 2,
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          created_at: new Date(BASE_TS + 2_000).toISOString(),
          tool_calls: [
            {
              name: 'edit_file',
              args: {
                Path: `${CWD}/src/b.ts`,
                Target: 'const b = 1;',
                Replacement: 'const b = 2;',
              },
            },
          ],
        },
        {
          step_index: 3,
          type: 'GENERIC',
          status: 'DONE',
          created_at: new Date(BASE_TS + 3_000).toISOString(),
          content: `Edited ${CWD}/src/b.ts`,
        },
        {
          step_index: 4,
          type: 'ERROR_MESSAGE',
          status: 'DONE',
          created_at: new Date(BASE_TS + 4_000).toISOString(),
          error: 'HTTP 503 Service Unavailable',
        },
      ]);

      const parsed = parseAntigravityTranscript(jsonl, { sessionId: 'agy-mid-503', cwd: CWD });
      const turn = projectLastTurn(withAntigravityMeta('agy-mid-503', parsed.events));

      expect(turn.stopAttribution?.kind).toBe('llm_api_error');
      expect(turn.stopAttribution?.severity).toBe('red');
      expect(turn.stopAttribution?.retryable).toBe(true);
    });
  });

  describe('2. Pi (parsePiSessionJsonl)', () => {
    it('attributes 503 error, aborted, and length stopReasons consistently', () => {
      const baseHeader = {
        type: 'session',
        id: 'pi-sess-1',
        cwd: CWD,
        timestamp: new Date(BASE_TS).toISOString(),
      };
      const userEntry = {
        type: 'message',
        id: 'u1',
        parentId: null,
        timestamp: new Date(BASE_TS + 1_000).toISOString(),
        message: { role: 'user', content: [{ type: 'text', text: '分析日志' }] },
      };

      const errTurn = projectLastTurn(
        parsePiSessionJsonl(
          toJsonl([
            baseHeader,
            userEntry,
            {
              type: 'message',
              id: 'a1',
              parentId: 'u1',
              timestamp: new Date(BASE_TS + 2_000).toISOString(),
              message: {
                role: 'assistant',
                model: 'anthropic/claude-opus-4',
                provider: 'anthropic',
                stopReason: 'error',
                errorMessage: 'HTTP 503 Service Unavailable',
                content: [],
              },
            },
          ]),
        ).events,
      );
      expect(errTurn.stopAttribution?.kind).toBe('llm_api_error');
      expect(errTurn.stopAttribution?.severity).toBe('red');
      expect(errTurn.stopAttribution?.retryable).toBe(true);

      const abortParsed = parsePiSessionJsonl(
        toJsonl([
          baseHeader,
          userEntry,
          {
            type: 'message',
            id: 'a2-tool',
            parentId: 'u1',
            timestamp: new Date(BASE_TS + 1_500).toISOString(),
            message: {
              role: 'assistant',
              model: 'anthropic/claude-opus-4',
              provider: 'anthropic',
              stopReason: 'toolUse',
              content: [
                { type: 'toolCall', id: 'pi-c1', name: 'read', arguments: { path: 'src/a.ts' } },
              ],
            },
          },
          {
            type: 'message',
            id: 't2-res',
            parentId: 'a2-tool',
            timestamp: new Date(BASE_TS + 1_800).toISOString(),
            message: {
              role: 'toolResult',
              toolCallId: 'pi-c1',
              toolName: 'read',
              isError: false,
              content: [{ type: 'text', text: 'ok' }],
            },
          },
          {
            type: 'message',
            id: 'a2',
            parentId: 't2-res',
            timestamp: new Date(BASE_TS + 2_000).toISOString(),
            message: {
              role: 'assistant',
              model: 'anthropic/claude-opus-4',
              provider: 'anthropic',
              stopReason: 'aborted',
              content: [{ type: 'text', text: '部分输出' }],
            },
          },
        ]),
      );
      const abortTurn = projectLastTurn(abortParsed.events);
      expect(abortTurn.stopAttribution?.kind).toBe('user_aborted');
      expect(abortTurn.stopAttribution?.severity).toBe('amber');

      const lengthParsed = parsePiSessionJsonl(
        toJsonl([
          baseHeader,
          userEntry,
          {
            type: 'message',
            id: 'a3-tool',
            parentId: 'u1',
            timestamp: new Date(BASE_TS + 1_500).toISOString(),
            message: {
              role: 'assistant',
              model: 'anthropic/claude-opus-4',
              provider: 'anthropic',
              stopReason: 'toolUse',
              content: [
                { type: 'toolCall', id: 'pi-c2', name: 'read', arguments: { path: 'src/a.ts' } },
              ],
            },
          },
          {
            type: 'message',
            id: 't3-res',
            parentId: 'a3-tool',
            timestamp: new Date(BASE_TS + 1_800).toISOString(),
            message: {
              role: 'toolResult',
              toolCallId: 'pi-c2',
              toolName: 'read',
              isError: false,
              content: [{ type: 'text', text: 'ok' }],
            },
          },
          {
            type: 'message',
            id: 'a3',
            parentId: 't3-res',
            timestamp: new Date(BASE_TS + 2_000).toISOString(),
            message: {
              role: 'assistant',
              model: 'anthropic/claude-opus-4',
              provider: 'anthropic',
              stopReason: 'length',
              content: [{ type: 'text', text: '输出截断...' }],
            },
          },
          {
            type: 'message',
            id: 'u2',
            parentId: 'a3',
            timestamp: new Date(BASE_TS + 3_000).toISOString(),
            message: { role: 'user', content: [{ type: 'text', text: '继续' }] },
          },
        ]),
      );
      const lengthDirect = evaluateStopAttribution({ facts: lengthParsed.events.slice(0, -1), isRunning: false });
      expect(lengthDirect?.kind).toBe('llm_max_tokens');
      expect(lengthDirect?.severity).toBe('amber');
      const engine = new SessionEngine();
      engine.appendAll(lengthParsed.events);
      const lengthTurn = engine.getProjection().turns[0];
      expect(lengthTurn?.stopAttribution?.kind).toBe('llm_max_tokens');
      expect(lengthTurn?.stopAttribution?.severity).toBe('amber');
    });
  });

  describe('3. Claude Code (parseClaudeSessionJsonl)', () => {
    it('attributes isApiErrorMessage as llm_api_error and max_tokens as llm_max_tokens', () => {
      const sourcePath = '/Users/dev/.claude/projects/repo/claude-sess-1.jsonl';
      const userLine = {
        type: 'user',
        cwd: CWD,
        sessionId: 'claude-sess-1',
        timestamp: new Date(BASE_TS + 1_000).toISOString(),
        message: { role: 'user', content: '排查认证问题' },
      };

      const apiErrTurn = projectLastTurn(
        parseClaudeSessionJsonl(
          toJsonl([
            userLine,
            {
              type: 'assistant',
              cwd: CWD,
              sessionId: 'claude-sess-1',
              isApiErrorMessage: true,
              timestamp: new Date(BASE_TS + 2_000).toISOString(),
              message: {
                model: 'claude-opus-4-1',
                stop_reason: null,
                content: [{ type: 'text', text: 'HTTP 503 Service Unavailable' }],
              },
            },
          ]),
          sourcePath,
        ).events,
      );
      expect(apiErrTurn.stopAttribution?.kind).toBe('llm_api_error');
      expect(apiErrTurn.stopAttribution?.severity).toBe('red');
      expect(apiErrTurn.stopAttribution?.retryable).toBe(true);

      const maxTokensTurn = projectLastTurn(
        parseClaudeSessionJsonl(
          toJsonl([
            userLine,
            {
              type: 'assistant',
              cwd: CWD,
              sessionId: 'claude-sess-1',
              timestamp: new Date(BASE_TS + 2_000).toISOString(),
              message: {
                model: 'claude-opus-4-1',
                stop_reason: 'max_tokens',
                content: [{ type: 'text', text: '很长的输出...' }],
              },
            },
            {
              type: 'system',
              subtype: 'turn_duration',
              cwd: CWD,
              sessionId: 'claude-sess-1',
              timestamp: new Date(BASE_TS + 2_100).toISOString(),
              durationMs: 1100,
            },
          ]),
          sourcePath,
        ).events,
      );
      expect(maxTokensTurn.stopAttribution?.kind).toBe('llm_max_tokens');
      expect(maxTokensTurn.stopAttribution?.severity).toBe('amber');
    });
  });

  describe('4. Codex (parseCodexRolloutJsonl)', () => {
    it('attributes turn_aborted as user_aborted and turn_failed network disconnect as llm_api_error retryable=true', () => {
      const sourcePath = '/Users/dev/.codex/sessions/rollout-codex-1.jsonl';
      const metaLine = {
        type: 'session_meta',
        timestamp: new Date(BASE_TS).toISOString(),
        payload: { id: 'codex-sess-1', cwd: CWD },
      };
      const userLine = {
        type: 'event_msg',
        timestamp: new Date(BASE_TS + 1_000).toISOString(),
        payload: { type: 'user_message', message: '运行测试并修复' },
      };

      const abortTurn = projectLastTurn(
        parseCodexRolloutJsonl(
          toJsonl([
            metaLine,
            userLine,
            {
              type: 'response_item',
              timestamp: new Date(BASE_TS + 1_500).toISOString(),
              payload: {
                type: 'function_call',
                call_id: 'cx-call-1',
                name: 'read_file',
                arguments: JSON.stringify({ path: 'src/a.ts' }),
              },
            },
            {
              type: 'response_item',
              timestamp: new Date(BASE_TS + 1_800).toISOString(),
              payload: {
                type: 'function_call_output',
                call_id: 'cx-call-1',
                output: 'ok',
              },
            },
            {
              type: 'event_msg',
              timestamp: new Date(BASE_TS + 2_000).toISOString(),
              payload: { type: 'turn_aborted', reason: 'interrupted by user' },
            },
          ]),
          sourcePath,
        ).events,
      );
      expect(abortTurn.stopAttribution?.kind).toBe('user_aborted');
      expect(abortTurn.stopAttribution?.severity).toBe('amber');

      const failedTurn = projectLastTurn(
        parseCodexRolloutJsonl(
          toJsonl([
            metaLine,
            userLine,
            {
              type: 'event_msg',
              timestamp: new Date(BASE_TS + 2_000).toISOString(),
              payload: {
                type: 'turn_failed',
                error: { message: 'stream reading error: unexpected EOF' },
              },
            },
          ]),
          sourcePath,
        ).events,
      );
      expect(failedTurn.stopAttribution?.kind).toBe('llm_api_error');
      expect(failedTurn.stopAttribution?.severity).toBe('red');
      expect(failedTurn.stopAttribution?.retryable).toBe(true);
    });
  });

  describe('5. WorkBuddy (parseWorkBuddySessionJsonl)', () => {
    it('attributes error providerData as llm_api_error and isPartialAborted as user_aborted', () => {
      const sourcePath = '/Users/dev/.workbuddy/sessions/wb-sess-1.jsonl';
      const metaLine = {
        type: 'session-meta',
        sessionId: 'wb-sess-1',
        cwd: CWD,
        timestamp: BASE_TS,
      };
      const userLine = {
        type: 'message',
        role: 'user',
        timestamp: BASE_TS + 1_000,
        content: [{ type: 'text', text: '整理代码结构' }],
      };

      const errTurn = projectLastTurn(
        parseWorkBuddySessionJsonl(
          toJsonl([
            metaLine,
            userLine,
            {
              type: 'message',
              role: 'assistant',
              timestamp: BASE_TS + 2_000,
              content: [],
              providerData: {
                model: 'deepseek-v3',
                error: 'HTTP 503 Service Unavailable',
              },
            },
          ]),
          sourcePath,
        ).events,
      );
      expect(errTurn.stopAttribution?.kind).toBe('llm_api_error');
      expect(errTurn.stopAttribution?.severity).toBe('red');
      expect(errTurn.stopAttribution?.retryable).toBe(true);

      const abortTurn = projectLastTurn(
        parseWorkBuddySessionJsonl(
          toJsonl([
            metaLine,
            userLine,
            {
              type: 'function_call',
              callId: 'wb-call-1',
              name: 'Read',
              timestamp: BASE_TS + 1_500,
              arguments: JSON.stringify({ file_path: `${CWD}/src/a.ts` }),
            },
            {
              type: 'function_call_result',
              callId: 'wb-call-1',
              timestamp: BASE_TS + 1_800,
              output: 'ok',
            },
            {
              type: 'message',
              role: 'assistant',
              timestamp: BASE_TS + 2_000,
              content: [{ type: 'text', text: '部分输出' }],
              providerData: {
                model: 'deepseek-v3',
                isPartialAborted: true,
              },
            },
          ]),
          sourcePath,
        ).events,
      );
      expect(abortTurn.stopAttribution?.kind).toBe('user_aborted');
      expect(abortTurn.stopAttribution?.severity).toBe('amber');
    });
  });

  describe('6. Copilot (parseCopilotSession)', () => {
    it('attributes session.error and error stopReason as llm_api_error', () => {
      const sourcePath = '/Users/dev/.copilot/session-state/copilot-sess-1/events.jsonl';
      const startLine = {
        type: 'session.start',
        timestamp: new Date(BASE_TS).toISOString(),
        data: { sessionId: 'copilot-sess-1', cwd: CWD, selectedModel: 'gpt-4.1' },
      };
      const userLine = {
        type: 'user.message',
        timestamp: new Date(BASE_TS + 1_000).toISOString(),
        data: { content: '检查依赖更新' },
      };

      const sessionErrTurn = projectLastTurn(
        parseCopilotSession(
          toJsonl([
            startLine,
            userLine,
            {
              type: 'session.error',
              timestamp: new Date(BASE_TS + 2_000).toISOString(),
              data: { message: 'HTTP 503 Service Unavailable' },
            },
          ]),
          sourcePath,
        ).events,
      );
      expect(sessionErrTurn.stopAttribution?.kind).toBe('llm_api_error');
      expect(sessionErrTurn.stopAttribution?.severity).toBe('red');
      expect(sessionErrTurn.stopAttribution?.retryable).toBe(true);

      const msgErrTurn = projectLastTurn(
        parseCopilotSession(
          toJsonl([
            startLine,
            userLine,
            {
              type: 'assistant.message',
              timestamp: new Date(BASE_TS + 2_000).toISOString(),
              data: {
                stopReason: 'error',
                error: 'HTTP 429 Too Many Requests',
                content: '',
              },
            },
          ]),
          sourcePath,
        ).events,
      );
      expect(msgErrTurn.stopAttribution?.kind).toBe('llm_api_error');
      expect(msgErrTurn.stopAttribution?.retryable).toBe(true);
    });
  });

  describe('7. DeepSeek Harness / dsh (parseDshSession)', () => {
    it('maps error, aborted, and max_tokens/length stopReasons consistently', () => {
      const sourcePath = '/Users/dev/.dsh/sessions/dsh-sess-1.jsonl';
      const headerLine = {
        type: 'session/start',
        sessionId: 'dsh-sess-1',
        cwd: CWD,
        time: BASE_TS,
        model: 'deepseek-chat',
      };
      const userLine = {
        type: 'user/message',
        time: BASE_TS + 1_000,
        data: { content: '总结改动' },
      };

      const errTurn = projectLastTurn(
        parseDshSession(
          toJsonl([
            headerLine,
            userLine,
            {
              type: 'assistant/message',
              time: BASE_TS + 2_000,
              data: {
                stopReason: 'error',
                error: 'HTTP 503 Service Unavailable',
                content: '',
              },
            },
          ]),
          sourcePath,
        ).events,
      );
      expect(errTurn.stopAttribution?.kind).toBe('llm_api_error');
      expect(errTurn.stopAttribution?.severity).toBe('red');
      expect(errTurn.stopAttribution?.retryable).toBe(true);

      const abortTurn = projectLastTurn(
        parseDshSession(
          toJsonl([
            headerLine,
            userLine,
            {
              type: 'tool/call',
              time: BASE_TS + 1_500,
              data: { callId: 'dsh-c1', name: 'read_file', input: { path: 'src/a.ts' } },
            },
            {
              type: 'tool/result',
              time: BASE_TS + 1_800,
              data: { callId: 'dsh-c1', name: 'read_file', output: 'ok' },
            },
            {
              type: 'turn/end',
              time: BASE_TS + 2_000,
              data: { reason: 'aborted' },
            },
          ]),
          sourcePath,
        ).events,
      );
      expect(abortTurn.stopAttribution?.kind).toBe('user_aborted');
      expect(abortTurn.stopAttribution?.severity).toBe('amber');

      const lengthTurn = projectLastTurn(
        parseDshSession(
          toJsonl([
            headerLine,
            userLine,
            {
              type: 'assistant/message',
              time: BASE_TS + 2_000,
              data: {
                stop_reason: 'max_tokens',
                content: '截断输出...',
              },
            },
            {
              type: 'turn/end',
              time: BASE_TS + 2_100,
              data: { reason: 'completed' },
            },
          ]),
          sourcePath,
        ).events,
      );
      expect(lengthTurn.stopAttribution?.kind).toBe('llm_max_tokens');
      expect(lengthTurn.stopAttribution?.severity).toBe('amber');
    });
  });
});
