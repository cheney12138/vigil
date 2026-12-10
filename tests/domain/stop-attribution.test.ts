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
    expect(attr?.label).toBe('模型未执行动作提前结束');
    expect(attr?.reason).toContain('1 tokens');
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
    expect(attr?.label).toBe('模型未执行动作提前结束');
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
    expect(netErr?.completedBeforeStop).toBeUndefined();
  });

  it('downgrades tail 503 after verified_pass deliveryReceipt to amber completedBeforeStop with retryable=false', () => {
    const facts: FactEvent[] = [
      { id: 'f1', parentId: null, ts: TS, kind: 'user_prompt', text: '修复并跑测试' },
      {
        id: 'f2',
        parentId: 'f1',
        ts: TS + 100,
        kind: 'action_started',
        callId: 'c1',
        tool: 'edit',
        category: 'mutate',
        targetPath: 'src/a.ts',
      },
      {
        id: 'f3',
        parentId: 'f2',
        ts: TS + 200,
        kind: 'action_finished',
        callId: 'c1',
        tool: 'edit',
        isError: false,
      },
      {
        id: 'f4',
        parentId: 'f3',
        ts: TS + 300,
        kind: 'action_started',
        callId: 'c2',
        tool: 'bash',
        category: 'verify',
        command: 'npm test',
      },
      {
        id: 'f5',
        parentId: 'f4',
        ts: TS + 400,
        kind: 'action_finished',
        callId: 'c2',
        tool: 'bash',
        isError: false,
      },
      {
        id: 'f6',
        parentId: 'f5',
        ts: TS + 500,
        kind: 'assistant_note',
        text: '',
        hasThinking: false,
        stopReason: 'error',
        model: 'anthropic/claude-opus-4',
        errorMessage: 'API error: HTTP 503 upstream unavailable',
      },
    ];

    const attr = evaluateStopAttribution({
      facts,
      isRunning: false,
      deliveryReceipt: {
        verdict: 'verified_pass',
        summary: '已通过 npm test',
        mutatedSourceFiles: 1,
      },
    });
    expect(attr).toBeDefined();
    expect(attr?.kind).toBe('llm_api_error');
    expect(attr?.severity).toBe('amber');
    expect(attr?.completedBeforeStop).toBe(true);
    expect(attr?.irreversibleCommand).toBeUndefined();
    expect(attr?.retryable).toBe(false);
    expect(attr?.label).toBe('网络波动（改动已通过校验）');
    expect(attr?.reason).toContain('本轮改动已实测通过');
    expect(attr?.resumePrompt).toContain('本轮改动已通过校验');
    expect(attr?.resumePrompt).toContain('无需从头重做');
  });

  it('downgrades tail 503 after succeeded irreversible command (mcak release / git push) to amber, while keeping --dry-run and failed commands red', () => {
    const makePushFacts = (command: string, isError: boolean): FactEvent[] => [
      { id: 'f1', parentId: null, ts: TS, kind: 'user_prompt', text: '发版并推送' },
      {
        id: 'f2',
        parentId: 'f1',
        ts: TS + 100,
        kind: 'action_started',
        callId: 'c1',
        tool: 'bash',
        category: 'mutate',
        command,
      },
      {
        id: 'f3',
        parentId: 'f2',
        ts: TS + 200,
        kind: 'action_finished',
        callId: 'c1',
        tool: 'bash',
        isError,
      },
      {
        id: 'f4',
        parentId: 'f3',
        ts: TS + 300,
        kind: 'assistant_note',
        text: '',
        hasThinking: false,
        stopReason: 'error',
        model: 'openai/gpt-5',
        errorMessage: 'HTTP 503 stream reading error',
      },
    ];

    const releaseAttr = evaluateStopAttribution({
      facts: makePushFacts('mcak release 0.1.3', false),
      isRunning: false,
    });
    expect(releaseAttr?.severity).toBe('amber');
    expect(releaseAttr?.completedBeforeStop).toBe(true);
    expect(releaseAttr?.irreversibleCommand).toBe('mcak release 0.1.3');
    expect(releaseAttr?.retryable).toBe(false);
    expect(releaseAttr?.label).toBe('输出提前中断（改动已保存）');
    expect(releaseAttr?.reason).toContain('`mcak release 0.1.3`');
    expect(releaseAttr?.resumePrompt).toContain('切勿重复执行已完成的推送/发版等不可逆操作');

    const pushAttr = evaluateStopAttribution({
      facts: makePushFacts('cd /repo && git push origin main', false),
      isRunning: false,
    });
    expect(pushAttr?.severity).toBe('amber');
    expect(pushAttr?.completedBeforeStop).toBe(true);
    expect(pushAttr?.irreversibleCommand).toBe('git push origin main');
    expect(pushAttr?.retryable).toBe(false);

    const dryRunAttr = evaluateStopAttribution({
      facts: makePushFacts('git push --dry-run origin main', false),
      isRunning: false,
    });
    expect(dryRunAttr?.severity).toBe('red');
    expect(dryRunAttr?.completedBeforeStop).toBeUndefined();
    expect(dryRunAttr?.irreversibleCommand).toBeUndefined();
    expect(dryRunAttr?.retryable).toBe(true);

    const shortDryRunAttr = evaluateStopAttribution({
      facts: makePushFacts('git push -n origin main', false),
      isRunning: false,
    });
    expect(shortDryRunAttr?.severity).toBe('red');
    expect(shortDryRunAttr?.completedBeforeStop).toBeUndefined();
    expect(shortDryRunAttr?.retryable).toBe(true);

    const failedPushAttr = evaluateStopAttribution({
      facts: makePushFacts('git push origin main', true),
      isRunning: false,
    });
    expect(failedPushAttr?.severity).toBe('red');
    expect(failedPushAttr?.completedBeforeStop).toBeUndefined();
    expect(failedPushAttr?.irreversibleCommand).toBeUndefined();
    expect(failedPushAttr?.retryable).toBe(true);
  });

  it('keeps mid-turn 503 without verified_pass or irreversible command as red and retryable=true', () => {
    const facts: FactEvent[] = [
      { id: 'f1', parentId: null, ts: TS, kind: 'user_prompt', text: '改代码' },
      {
        id: 'f2',
        parentId: 'f1',
        ts: TS + 100,
        kind: 'action_started',
        callId: 'c1',
        tool: 'edit',
        category: 'mutate',
        targetPath: 'src/a.ts',
      },
      {
        id: 'f3',
        parentId: 'f2',
        ts: TS + 200,
        kind: 'action_finished',
        callId: 'c1',
        tool: 'edit',
        isError: false,
      },
      {
        id: 'f4',
        parentId: 'f3',
        ts: TS + 300,
        kind: 'assistant_note',
        text: '',
        hasThinking: false,
        stopReason: 'error',
        errorMessage: 'API error (attempt 1): HTTP 503',
      },
    ];
    const attr = evaluateStopAttribution({
      facts,
      isRunning: false,
      deliveryReceipt: {
        verdict: 'unverified_mutation',
        summary: '未验证修改',
        mutatedSourceFiles: 1,
      },
    });
    expect(attr?.severity).toBe('red');
    expect(attr?.retryable).toBe(true);
    expect(attr?.completedBeforeStop).toBeUndefined();
    expect(attr?.label).toBe('网络波动中断');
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

  it('retains trailing recovery assistant_note stranded after transient error in SessionEngine and updates endedAt', () => {
    const engine = new SessionEngine();
    engine.appendAll([
      {
        id: 'm1',
        parentId: null,
        ts: TS,
        kind: 'session_meta',
        sessionId: 'sess-503-recover',
        agentType: 'pi',
        cwd: CWD,
      },
      { id: 'u1', parentId: null, ts: TS + 1_000, kind: 'user_prompt', text: '修复问题并验证' },
      {
        id: 'a1-start',
        parentId: 'u1',
        ts: TS + 2_000,
        kind: 'action_started',
        callId: 'call-1',
        tool: 'bash',
        category: 'verify',
        command: 'npm test',
      },
      {
        id: 'a1-end',
        parentId: 'a1-start',
        ts: TS + 3_000,
        kind: 'action_finished',
        callId: 'call-1',
        tool: 'bash',
        isError: false,
      },
      {
        id: 'n1-err',
        parentId: 'a1-end',
        ts: TS + 4_000,
        kind: 'assistant_note',
        text: '',
        hasThinking: false,
        stopReason: 'error',
        errorMessage: 'API error (attempt 1): HTTP 503',
      },
      {
        id: 'n2-recover',
        parentId: 'n1-err',
        ts: TS + 8_000,
        kind: 'assistant_note',
        text: '测试全部通过，已完成交付。',
        hasThinking: false,
        stopReason: 'stop',
        outputTokens: 24,
        totalTokens: 12_000,
      },
    ]);

    const projection = engine.getProjection();
    expect(projection.turns).toHaveLength(1);
    const turn = projection.turns[0]!;
    expect(turn.stopAttribution).toBeUndefined();
    expect(turn.endedAt).toBe(TS + 8_000);
    expect(turn.assistantSummary).toContain('测试全部通过');
    expect(turn.telemetry?.llmCalls).toBe(1);
    expect(turn.telemetry?.outputTokens).toBe(24);
  });

  it('keeps turn facts strictly isolated per turnIndex when merging prompt slices', () => {
    const engine = new SessionEngine();
    engine.appendAll([
      {
        id: 'm1',
        parentId: null,
        ts: TS,
        kind: 'session_meta',
        sessionId: 'sess-two-turns',
        agentType: 'pi',
        cwd: CWD,
      },
      { id: 'u1', parentId: null, ts: TS + 1_000, kind: 'user_prompt', text: '第一轮' },
      {
        id: 'a1-start',
        parentId: 'u1',
        ts: TS + 2_000,
        kind: 'action_started',
        callId: 'call-1',
        tool: 'bash',
        category: 'verify',
        command: 'npm test',
      },
      {
        id: 'a1-end',
        parentId: 'a1-start',
        ts: TS + 3_000,
        kind: 'action_finished',
        callId: 'call-1',
        tool: 'bash',
        isError: false,
      },
      {
        id: 'n1-ok',
        parentId: 'a1-end',
        ts: TS + 4_000,
        kind: 'assistant_note',
        text: '第一轮完成',
        hasThinking: false,
        stopReason: 'stop',
      },
      { id: 'u2', parentId: 'n1-ok', ts: TS + 10_000, kind: 'user_prompt', text: '第二轮' },
      {
        id: 'a2-start',
        parentId: 'u2',
        ts: TS + 11_000,
        kind: 'action_started',
        callId: 'call-2',
        tool: 'edit',
        category: 'mutate',
        targetPath: 'src/x.ts',
      },
      {
        id: 'a2-end',
        parentId: 'a2-start',
        ts: TS + 12_000,
        kind: 'action_finished',
        callId: 'call-2',
        tool: 'edit',
        isError: false,
      },
      {
        id: 'n2-err',
        parentId: 'a2-end',
        ts: TS + 13_000,
        kind: 'assistant_note',
        text: '',
        hasThinking: false,
        stopReason: 'error',
        errorMessage: 'HTTP 503',
      },
    ]);

    const projection = engine.getProjection();
    expect(projection.turns).toHaveLength(2);
    expect(projection.turns[0]?.stopAttribution).toBeUndefined();
    expect(projection.turns[0]?.endedAt).toBe(TS + 4_000);
    expect(projection.turns[1]?.stopAttribution?.kind).toBe('llm_api_error');
    expect(projection.turns[1]?.stopAttribution?.severity).toBe('red');
    expect(projection.turns[1]?.endedAt).toBe(TS + 13_000);
  });
});
