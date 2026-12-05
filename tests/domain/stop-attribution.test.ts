import { describe, expect, it } from 'vitest';

import { parsePiSessionJsonl } from '../../src/adapters/pi-jsonl/parser.js';
import {
  SessionEngine,
  buildNotchPillState,
  buildWorkspaceSummaries,
  evaluateStopAttribution,
} from '../../src/domain/index.js';
import {
  isNetworkDisconnectError,
  isTransientRetryableError,
} from '../../src/domain/stop-attribution.js';
import type { AssistantNoteFact, FactEvent } from '../../src/domain/types.js';

const TS = 1_735_000_000_000;
const CWD = '/Users/dev/agent-pulse';

function toJsonl(entries: readonly Record<string, unknown>[]): string {
  return entries.map((entry) => JSON.stringify(entry)).join('\n');
}

describe('evaluateStopAttribution', () => {
  it('detects 1-token empty stop after toolResult as llm_empty_stop', () => {
    const facts: FactEvent[] = [
      { id: 'f1', parentId: null, ts: TS, kind: 'user_prompt', text: '修复登录接口' },
      {
        id: 'f2',
        parentId: 'f1',
        ts: TS + 100,
        kind: 'action_started',
        callId: 'c1',
        tool: 'read',
        category: 'inspect',
        targetPath: 'src/auth.ts',
      },
      {
        id: 'f3',
        parentId: 'f2',
        ts: TS + 200,
        kind: 'action_finished',
        callId: 'c1',
        tool: 'read',
        isError: false,
      },
      {
        id: 'f4',
        parentId: 'f3',
        ts: TS + 300,
        kind: 'assistant_note',
        text: '',
        hasThinking: true,
        stopReason: 'stop',
        model: 'catpaw-cli/deepseek-v4.1-flash',
        provider: 'catpaw-cli',
        thinkingLength: 0,
        toolCallCount: 0,
        outputTokens: 1,
        totalTokens: 280_269,
      },
    ];

    const attr = evaluateStopAttribution({ facts, isRunning: false });
    expect(attr).toBeDefined();
    expect(attr?.kind).toBe('llm_empty_stop');
    expect(attr?.blame).toBe('llm');
    expect(attr?.severity).toBe('amber');
    expect(attr?.label).toBe('LLM 空回早停');
    expect(attr?.reason).toContain('1 tok');
    expect(attr?.reason).toContain('deepseek-v4.1-flash');
    expect(attr?.reason).toContain('280K 上下文');
    expect(attr?.resumePrompt).toContain('工具返回后');
    expect(attr?.outputTokens).toBe(1);
    expect(attr?.totalTokens).toBe(280_269);
  });

  it('detects thinking-only stop after toolResult as llm_thinking_only_stop', () => {
    const facts: FactEvent[] = [
      { id: 'f1', parentId: null, ts: TS, kind: 'user_prompt', text: '分析性能' },
      {
        id: 'f2',
        parentId: 'f1',
        ts: TS + 100,
        kind: 'action_started',
        callId: 'c1',
        tool: 'bash',
        category: 'probe',
        command: 'npm test',
      },
      {
        id: 'f3',
        parentId: 'f2',
        ts: TS + 200,
        kind: 'action_finished',
        callId: 'c1',
        tool: 'bash',
        isError: false,
      },
      {
        id: 'f4',
        parentId: 'f3',
        ts: TS + 300,
        kind: 'assistant_note',
        text: '',
        hasThinking: true,
        stopReason: 'stop',
        model: 'anthropic/claude-opus-4',
        thinkingLength: 2215,
        toolCallCount: 0,
        outputTokens: 412,
        totalTokens: 120_400,
      },
    ];

    const attr = evaluateStopAttribution({ facts, isRunning: false });
    expect(attr).toBeDefined();
    expect(attr?.kind).toBe('llm_thinking_only_stop');
    expect(attr?.blame).toBe('llm');
    expect(attr?.severity).toBe('amber');
    expect(attr?.label).toBe('LLM 思考后空回');
    expect(attr?.reason).toContain('2215 字');
    expect(attr?.reason).toContain('claude-opus-4');
    expect(attr?.reason).toContain('120K 上下文');
    expect(attr?.resumePrompt).toContain('只思考未输出');
  });

  it('unwraps JSON-wrapped upstream API error messages for stopReason=error', () => {
    const facts: FactEvent[] = [
      {
        id: 'f1',
        parentId: null,
        ts: TS,
        kind: 'assistant_note',
        text: '',
        hasThinking: false,
        stopReason: 'error',
        model: 'catpaw-cli/deepseek-v4.1-flash',
        provider: 'catpaw-cli',
        errorMessage:
          '{"error":{"message":"工具参数不是完整 JSON 对象","type":"upstream_error"},"type":"error"}',
      },
    ];

    const attr = evaluateStopAttribution({ facts, isRunning: false });
    expect(attr).toBeDefined();
    expect(attr?.kind).toBe('llm_api_error');
    expect(attr?.blame).toBe('llm');
    expect(attr?.severity).toBe('red');
    expect(attr?.label).toBe('LLM 接口报错');
    expect(attr?.reason).toBe('LLM 接口报错（deepseek-v4.1-flash）：工具参数不是完整 JSON 对象');
    expect(attr?.errorMessage).toBe('工具参数不是完整 JSON 对象');
    expect(attr?.resumePrompt).toContain('工具参数不是完整 JSON 对象');
  });

  it('detects max-tokens truncation when stopReason=length', () => {
    const facts: FactEvent[] = [
      {
        id: 'f1',
        parentId: null,
        ts: TS,
        kind: 'assistant_note',
        text: '部分代码片段...',
        hasThinking: false,
        stopReason: 'length',
        model: 'openai/gpt-5',
        outputTokens: 8192,
        totalTokens: 64_100,
      },
    ];

    const attr = evaluateStopAttribution({ facts, isRunning: false });
    expect(attr).toBeDefined();
    expect(attr?.kind).toBe('llm_max_tokens');
    expect(attr?.blame).toBe('llm');
    expect(attr?.severity).toBe('amber');
    expect(attr?.label).toBe('LLM 输出截断');
    expect(attr?.reason).toContain('gpt-5');
    expect(attr?.reason).toContain('64K 上下文');
  });

  it('attributes stopReason=aborted to user_aborted with blame=user', () => {
    const facts: FactEvent[] = [
      {
        id: 'f1',
        parentId: null,
        ts: TS,
        kind: 'assistant_note',
        text: '',
        hasThinking: false,
        stopReason: 'aborted',
        model: 'catpaw-cli/deepseek-v4.1-flash',
      },
    ];

    const attr = evaluateStopAttribution({ facts, isRunning: false });
    expect(attr).toBeDefined();
    expect(attr?.kind).toBe('user_aborted');
    expect(attr?.blame).toBe('user');
    expect(attr?.severity).toBe('amber');
    expect(attr?.label).toBe('主动中断');
    expect(attr?.reason).toBe('任务已手动中止（非 LLM 报错）');
  });

  it('returns undefined for normal replies, running turns, minimal fixtures without telemetry, or continued execution', () => {
    const normalReply: FactEvent[] = [
      {
        id: 'f1',
        parentId: null,
        ts: TS,
        kind: 'assistant_note',
        text: '已完成修复并通过全部测试。',
        hasThinking: true,
        stopReason: 'stop',
        thinkingLength: 100,
        toolCallCount: 0,
        outputTokens: 50,
      },
    ];
    expect(evaluateStopAttribution({ facts: normalReply, isRunning: false })).toBeUndefined();

    const emptyRunning: FactEvent[] = [
      {
        id: 'f1',
        parentId: null,
        ts: TS,
        kind: 'assistant_note',
        text: '',
        hasThinking: false,
        stopReason: 'error',
        errorMessage: 'boom',
      },
    ];
    expect(evaluateStopAttribution({ facts: emptyRunning, isRunning: true })).toBeUndefined();

    const syntheticMinimal: FactEvent[] = [
      {
        id: 'f1',
        parentId: null,
        ts: TS,
        kind: 'assistant_note',
        text: '',
        hasThinking: false,
        stopReason: 'stop',
      },
    ];
    expect(evaluateStopAttribution({ facts: syntheticMinimal, isRunning: false })).toBeUndefined();

    const continuedAfterNote: FactEvent[] = [
      {
        id: 'f1',
        parentId: null,
        ts: TS,
        kind: 'assistant_note',
        text: '',
        hasThinking: false,
        stopReason: 'stop',
        toolCallCount: 0,
        outputTokens: 1,
      },
      {
        id: 'f2',
        parentId: 'f1',
        ts: TS + 100,
        kind: 'action_started',
        callId: 'c1',
        tool: 'read',
        category: 'inspect',
      },
    ];
    expect(evaluateStopAttribution({ facts: continuedAfterNote, isRunning: false })).toBeUndefined();

    const recoveredWithPlan: FactEvent[] = [
      {
        id: 'f1',
        parentId: null,
        ts: TS,
        kind: 'assistant_note',
        text: '',
        hasThinking: false,
        stopReason: 'error',
        errorMessage: 'API error (attempt 1): EOF',
      },
      {
        id: 'f2',
        parentId: 'f1',
        ts: TS + 100,
        kind: 'plan_updated',
        steps: [{ title: '继续执行', status: 'in_progress' }],
      },
    ];
    expect(evaluateStopAttribution({ facts: recoveredWithPlan, isRunning: false })).toBeUndefined();

    const recoveredWithUserPrompt: FactEvent[] = [
      {
        id: 'f1',
        parentId: null,
        ts: TS,
        kind: 'assistant_note',
        text: '',
        hasThinking: false,
        stopReason: 'error',
        errorMessage: 'API error (attempt 1): EOF',
      },
      {
        id: 'f2',
        parentId: 'f1',
        ts: TS + 100,
        kind: 'user_prompt',
        text: '继续',
      },
    ];
    expect(
      evaluateStopAttribution({ facts: recoveredWithUserPrompt, isRunning: false }),
    ).toBeUndefined();
  });

  it('classifies transient network/stream errors as retryable with 网络波动中断 label and permanent auth/context errors as non-retryable', () => {
    expect(isTransientRetryableError('API error (attempt 7): request failed: Post "https://api.example.com": EOF')).toBe(true);
    expect(isNetworkDisconnectError('stream reading error: unexpected EOF')).toBe(true);
    expect(isTransientRetryableError('401 Authentication expired')).toBe(false);
    expect(isTransientRetryableError('context length exceeded')).toBe(false);
    expect(isNetworkDisconnectError('401 Authentication expired')).toBe(false);

    const authErr = evaluateStopAttribution({
      facts: [
        {
          id: 'f-auth',
          parentId: null,
          ts: TS,
          kind: 'assistant_note',
          text: '',
          hasThinking: false,
          stopReason: 'error',
          model: 'anthropic/claude-opus-4',
          errorMessage: '401 Authentication expired',
        },
      ],
      isRunning: false,
    });
    expect(authErr?.kind).toBe('llm_api_error');
    expect(authErr?.label).toBe('LLM 接口报错');
    expect(authErr?.retryable).toBe(false);

    const ctxErr = evaluateStopAttribution({
      facts: [
        {
          id: 'f-ctx',
          parentId: null,
          ts: TS,
          kind: 'assistant_note',
          text: '',
          hasThinking: false,
          stopReason: 'error',
          errorMessage: 'context length exceeded',
        },
      ],
      isRunning: false,
    });
    expect(ctxErr?.kind).toBe('llm_api_error');
    expect(ctxErr?.label).toBe('LLM 接口报错');
    expect(ctxErr?.retryable).toBe(false);

    const netErr = evaluateStopAttribution({
      facts: [
        {
          id: 'f-net',
          parentId: null,
          ts: TS,
          kind: 'assistant_note',
          text: '',
          hasThinking: false,
          stopReason: 'error',
          errorMessage: 'stream reading error: unexpected EOF',
        },
      ],
      isRunning: false,
    });
    expect(netErr?.kind).toBe('llm_api_error');
    expect(netErr?.label).toBe('网络波动中断');
    expect(netErr?.reason).toContain('网络或流连接中断');
    expect(netErr?.retryable).toBe(true);
  });
});

describe('Pi JSONL -> SessionEngine -> WorkWave stopAttribution end-to-end', () => {
  it('extracts Layer 1 telemetry from Pi assistant lines and propagates stopAttribution to WorkWave and NotchPillState', () => {
    const jsonl = toJsonl([
      {
        type: 'session',
        version: 3,
        id: 'sess-empty-stop',
        timestamp: '2026-12-01T08:00:00.000Z',
        cwd: CWD,
      },
      {
        type: 'message',
        id: 'u1',
        parentId: null,
        timestamp: '2026-12-01T08:00:01.000Z',
        message: { role: 'user', content: [{ type: 'text', text: '检查 auth.ts' }] },
      },
      {
        type: 'message',
        id: 'a1',
        parentId: 'u1',
        timestamp: '2026-12-01T08:00:02.000Z',
        message: {
          role: 'assistant',
          provider: 'catpaw-cli',
          model: 'catpaw-cli/deepseek-v4.1-flash',
          stopReason: 'toolUse',
          content: [
            { type: 'thinking', thinking: '先读取文件' },
            { type: 'toolCall', id: 'call-1', name: 'read', arguments: { path: 'src/auth.ts' } },
          ],
          usage: { output: 42, totalTokens: 10_000 },
        },
      },
      {
        type: 'message',
        id: 't1',
        parentId: 'a1',
        timestamp: '2026-12-01T08:00:03.000Z',
        message: {
          role: 'toolResult',
          toolCallId: 'call-1',
          toolName: 'read',
          isError: false,
          content: [{ type: 'text', text: 'export const ok = true;' }],
        },
      },
      {
        type: 'message',
        id: 'a2',
        parentId: 't1',
        timestamp: '2026-12-01T08:00:04.000Z',
        message: {
          role: 'assistant',
          provider: 'catpaw-cli',
          model: 'catpaw-cli/deepseek-v4.1-flash',
          stopReason: 'stop',
          content: [{ type: 'thinking', thinking: ' ' }],
          usage: { output: 1, totalTokens: 280_269 },
        },
      },
    ]);

    const parsed = parsePiSessionJsonl(jsonl);
    expect(parsed.warnings).toEqual([]);

    const notes = parsed.events.filter(
      (event): event is AssistantNoteFact => event.kind === 'assistant_note',
    );
    expect(notes).toHaveLength(2);
    expect(notes[0]?.toolCallCount).toBe(1);
    expect(notes[0]?.thinkingLength).toBe(5);
    expect(notes[0]?.provider).toBe('catpaw-cli');

    const finalNote = notes[1];
    expect(finalNote?.thinkingLength).toBe(0);
    expect(finalNote?.toolCallCount).toBe(0);
    expect(finalNote?.outputTokens).toBe(1);
    expect(finalNote?.totalTokens).toBe(280_269);
    expect(finalNote?.provider).toBe('catpaw-cli');

    const engine = new SessionEngine();
    engine.appendAll(parsed.events);
    const projection = engine.getProjection();
    expect(projection.turns).toHaveLength(1);
    expect(projection.turns[0]?.stopAttribution?.kind).toBe('llm_empty_stop');

    const workspaces = buildWorkspaceSummaries([
      {
        sessionId: projection.sessionId,
        agentType: projection.agentType,
        cwd: projection.cwd,
        projectName: 'agent-pulse',
        liveState: projection.lifecycleState,
        lastActivityAt: TS + 4_000,
        headline: '空闲',
        projection,
      },
    ]);

    expect(workspaces).toHaveLength(1);
    const wave = workspaces[0]?.waves[0];
    expect(wave?.stopAttribution?.kind).toBe('llm_empty_stop');
    expect(wave?.health).toBe('watch');

    const pill = buildNotchPillState(workspaces);
    expect(pill.isBouncing).toBe(false);
    expect(pill.dotTone).toBe('watch');
  });

  it('extracts errorMessage from Pi assistant JSONL and drives alert health + red notch dotTone', () => {
    const jsonl = toJsonl([
      {
        type: 'session',
        version: 3,
        id: 'sess-api-err',
        timestamp: '2026-12-01T08:00:00.000Z',
        cwd: CWD,
      },
      {
        type: 'message',
        id: 'u1',
        parentId: null,
        timestamp: '2026-12-01T08:00:01.000Z',
        message: { role: 'user', content: [{ type: 'text', text: '跑一下测试' }] },
      },
      {
        type: 'message',
        id: 'a1',
        parentId: 'u1',
        timestamp: '2026-12-01T08:00:02.000Z',
        message: {
          role: 'assistant',
          provider: 'catpaw-cli',
          model: 'catpaw-cli/deepseek-v4.1-flash',
          stopReason: 'toolUse',
          content: [
            { type: 'toolCall', id: 'call-1', name: 'bash', arguments: { command: 'npm test' } },
          ],
        },
      },
      {
        type: 'message',
        id: 't1',
        parentId: 'a1',
        timestamp: '2026-12-01T08:00:03.000Z',
        message: {
          role: 'toolResult',
          toolCallId: 'call-1',
          toolName: 'bash',
          isError: false,
          content: [{ type: 'text', text: 'ok' }],
        },
      },
      {
        type: 'message',
        id: 'a2',
        parentId: 't1',
        timestamp: '2026-12-01T08:00:04.000Z',
        message: {
          role: 'assistant',
          provider: 'catpaw-cli',
          model: 'catpaw-cli/deepseek-v4.1-flash',
          stopReason: 'error',
          errorMessage:
            '{"error":{"message":"工具参数不是完整 JSON 对象","type":"upstream_error"},"type":"error"}',
          content: [],
          usage: { output: 0, totalTokens: 55_000 },
        },
      },
    ]);

    const parsed = parsePiSessionJsonl(jsonl);
    const engine = new SessionEngine();
    engine.appendAll(parsed.events);
    const projection = engine.getProjection();
    expect(projection.turns[0]?.stopAttribution?.kind).toBe('llm_api_error');
    expect(projection.turns[0]?.stopAttribution?.errorMessage).toBe('工具参数不是完整 JSON 对象');

    const workspaces = buildWorkspaceSummaries([
      {
        sessionId: projection.sessionId,
        agentType: projection.agentType,
        cwd: projection.cwd,
        projectName: 'agent-pulse',
        liveState: projection.lifecycleState,
        lastActivityAt: TS + 4_000,
        headline: '已中断',
        projection,
      },
    ]);

    expect(workspaces[0]?.waves[0]?.stopAttribution?.kind).toBe('llm_api_error');
    expect(workspaces[0]?.waves[0]?.health).toBe('alert');
    expect(buildNotchPillState(workspaces).dotTone).toBe('alert');
  });
});
