import { mkdir, mkdtemp, readFile, rm, utimes, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

// @ts-expect-error -- JS/untyped Pi extension with @ts-nocheck
import agentPulseBeacon, {
  PI_BEACON_VERSION,
  clearSessionAlwaysAllow,
  evaluatePiCommandGuards,
  extractPiSubagentType,
  formatPiAskAnswerReason,
  hasEffectivePiAskAnswers,
  loadRepoCommandGuardsSync,
  parsePiAskQuestions,
} from '../extensions/pi/agent-pulse-beacon.ts';
import { UnixSocketServer } from '../src/adapters/ipc/unix-socket-server.js';
import { parsePiSessionJsonl } from '../src/adapters/pi-jsonl/parser.js';
import { discoverPiSessions } from '../src/adapters/pi-jsonl/session-discovery.js';
import type { BeaconEvent, InteractionRequest, InteractionResponse } from '../src/ports/live.js';

const tempDirs: string[] = [];
const cleanups: Array<() => Promise<void> | void> = [];
const originalSocketEnv = process.env.AGENT_PULSE_SOCKET_PATH;
const originalParentSessionEnv = process.env.PI_SUBAGENT_PARENT_SESSION;

async function makeTempDir(prefix = 'vigil-pi-beacon-'): Promise<string> {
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

function makePiMock(cwd = '/work/demo', sessionId = 'pi-test-session') {
  const handlers = new Map<string, (event: unknown, ctx: unknown) => unknown>();
  const pi = {
    on: (name: string, handler: (event: unknown, ctx: unknown) => unknown) => {
      handlers.set(name, handler);
    },
    registerTool: () => undefined,
  };
  agentPulseBeacon(pi);
  const ctx = {
    sessionManager: {
      getSessionId: () => sessionId,
      getSessionFile: () => `/tmp/${sessionId}.jsonl`,
      getCwd: () => cwd,
    },
  };
  return { handlers, ctx };
}

afterEach(async () => {
  vi.restoreAllMocks();
  if (originalSocketEnv === undefined) {
    delete process.env.AGENT_PULSE_SOCKET_PATH;
  } else {
    process.env.AGENT_PULSE_SOCKET_PATH = originalSocketEnv;
  }
  if (originalParentSessionEnv === undefined) {
    delete process.env.PI_SUBAGENT_PARENT_SESSION;
  } else {
    process.env.PI_SUBAGENT_PARENT_SESSION = originalParentSessionEnv;
  }
  for (const fn of cleanups.splice(0).reverse()) {
    try {
      await fn();
    } catch {
      /* ignore */
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

// ============================================================================
// 1. Pure helpers & SourceRegistry fingerprints
// ============================================================================

describe('Pi beacon — 纯辅助函数与版本号', () => {
  it('保留版本标识与 SourceRegistry 必需指纹', async () => {
    expect(PI_BEACON_VERSION).toBe(2);
    const content = await readFile(
      path.resolve(process.cwd(), 'extensions/pi/agent-pulse-beacon.ts'),
      'utf8',
    );
    expect(content).toContain('// vigil-pi-beacon-version: 2');
    for (const marker of [
      'agentPulseBeacon',
      'UPDATE_STEPS_TOOL_NAME',
      'requestBashPermission',
      'socketIsOwnedByUser',
    ]) {
      expect(content).toContain(marker);
    }
  });

  it('parsePiAskQuestions 兼容单题对象与 questions 数组', () => {
    expect(
      parsePiAskQuestions({
        question: '选择目标环境？',
        options: ['staging', { label: 'production', description: '线上' }],
        multi: false,
      }),
    ).toEqual([
      {
        question: '选择目标环境？',
        options: ['staging', 'production'],
        isMultiSelect: false,
      },
    ]);

    expect(
      parsePiAskQuestions({
        questions: [
          {
            id: 'checks',
            question: '需要运行哪些检查？',
            options: [{ label: 'typecheck' }, { label: 'vitest' }],
            multi: true,
          },
          {
            question: '附加说明',
          },
        ],
      }),
    ).toEqual([
      {
        question: '需要运行哪些检查？',
        options: ['typecheck', 'vitest'],
        isMultiSelect: true,
      },
      {
        question: '附加说明',
        options: [],
        isMultiSelect: false,
      },
    ]);

    expect(parsePiAskQuestions({})).toEqual([]);
    expect(parsePiAskQuestions(null)).toEqual([]);
  });

  it('hasEffectivePiAskAnswers 与 formatPiAskAnswerReason 正确区分有效作答与跳过', () => {
    const questions = [
      { question: '选数据库？', options: ['Postgres', 'SQLite'], isMultiSelect: false },
      { question: '启用缓存？', options: ['是', '否'], isMultiSelect: true },
    ];

    expect(hasEffectivePiAskAnswers([])).toBe(false);
    expect(hasEffectivePiAskAnswers([{ questionIndex: 0, selectedOptions: [], skipped: true }])).toBe(
      false,
    );
    expect(
      hasEffectivePiAskAnswers([{ questionIndex: 0, selectedOptions: ['Postgres'] }]),
    ).toBe(true);
    expect(
      hasEffectivePiAskAnswers([{ questionIndex: 0, selectedOptions: [], customText: '用 MySQL' }]),
    ).toBe(true);

    const formatted = formatPiAskAnswerReason(questions, [
      { questionIndex: 0, selectedOptions: ['Postgres'], customText: '优先连接池' },
      { questionIndex: 1, selectedOptions: ['是', '否'] },
    ]);
    expect(formatted.startsWith('User already answered via Vigil notch. Do NOT ask again. Their answers:\n')).toBe(
      true,
    );
    expect(formatted).toContain('1. 选数据库？: Postgres (优先连接池)');
    expect(formatted).toContain('2. 启用缓存？: 是, 否');
  });

  it('extractPiSubagentType 解析 <active_agent name="..."/> 并解码实体', () => {
    expect(extractPiSubagentType('<active_agent name="researcher" />\nYou are...')).toBe(
      'researcher',
    );
    expect(extractPiSubagentType('<active_agent name="qa &amp; review"/>')).toBe('qa & review');
    expect(extractPiSubagentType('plain system prompt')).toBeUndefined();
    expect(extractPiSubagentType(undefined)).toBeUndefined();
  });
});

// ============================================================================
// 2. `ask` tool interception over Unix Socket
// ============================================================================

describe('Pi beacon — ask 工具灵动岛问答拦截', () => {
  it('用户回答单题/多题后返回 { block: true, reason } 且成对发送 ui_prompt_start/end', async () => {
    const dir = await makeTempDir();
    const socketPath = path.join(dir, 'pulse.sock');
    process.env.AGENT_PULSE_SOCKET_PATH = socketPath;

    const receivedBeacons: BeaconEvent[] = [];
    const receivedRequests: InteractionRequest[] = [];
    const server = new UnixSocketServer({ socketPath });
    await server.start({
      getSnapshot: () => [],
      onBeacon: (event) => receivedBeacons.push(event),
      onInteractionRequest: async (request): Promise<InteractionResponse> => {
        receivedRequests.push(request);
        return {
          requestId: request.requestId,
          action: 'answer',
          answers: [
            { questionIndex: 0, selectedOptions: ['Postgres'] },
            { questionIndex: 1, selectedOptions: [], customText: '开启 Redis' },
          ],
        };
      },
    });
    cleanups.push(() => server.stop());

    const { handlers, ctx } = makePiMock(dir, 'pi-ask-1');
    const toolCall = handlers.get('tool_call')!;

    const decision = (await toolCall(
      {
        toolName: 'ask',
        toolCallId: 'call-ask-1',
        input: {
          questions: [
            { question: '使用哪个数据库？', options: ['Postgres', 'SQLite'], multi: false },
            { question: '缓存方案？', options: ['内存', 'Redis'], multi: true },
          ],
        },
      },
      ctx,
    )) as { block?: boolean; reason?: string } | undefined;

    expect(decision?.block).toBe(true);
    expect(decision?.reason).toContain('User already answered via Vigil notch. Do NOT ask again.');
    expect(decision?.reason).toContain('1. 使用哪个数据库？: Postgres');
    expect(decision?.reason).toContain('2. 缓存方案？: 开启 Redis');

    expect(receivedRequests).toHaveLength(1);
    expect(receivedRequests[0]?.kind).toBe('question');
    expect(receivedRequests[0]?.questions).toEqual([
      { question: '使用哪个数据库？', options: ['Postgres', 'SQLite'], isMultiSelect: false },
      { question: '缓存方案？', options: ['内存', 'Redis'], isMultiSelect: true },
    ]);

    await waitFor(
      () => receivedBeacons.filter((b) => b.kind === 'ui_prompt_end').length === 1,
      'ui_prompt_start and ui_prompt_end',
    );
    expect(receivedBeacons.map((b) => b.kind)).toEqual(['ui_prompt_start', 'ui_prompt_end']);
  });

  it('兼容大小写 ask_question 单题入参，并支持 deny 拒绝', async () => {
    const dir = await makeTempDir();
    const socketPath = path.join(dir, 'pulse.sock');
    process.env.AGENT_PULSE_SOCKET_PATH = socketPath;

    const receivedBeacons: BeaconEvent[] = [];
    const server = new UnixSocketServer({ socketPath });
    await server.start({
      getSnapshot: () => [],
      onBeacon: (event) => receivedBeacons.push(event),
      onInteractionRequest: async (request): Promise<InteractionResponse> => ({
        requestId: request.requestId,
        action: 'deny',
        reason: '不要继续提问',
      }),
    });
    cleanups.push(() => server.stop());

    const { handlers, ctx } = makePiMock(dir, 'pi-ask-deny');
    const decision = (await handlers.get('tool_call')!(
      {
        toolName: 'ASK_QUESTION',
        toolCallId: 'call-ask-2',
        input: { question: '继续吗？', options: ['是', '否'] },
      },
      ctx,
    )) as { block?: boolean; reason?: string } | undefined;

    expect(decision).toEqual({ block: true, reason: '不要继续提问' });
    await waitFor(() => receivedBeacons.length === 2, 'prompt start/end on deny');
    expect(receivedBeacons.map((b) => b.kind)).toEqual(['ui_prompt_start', 'ui_prompt_end']);
  });

  it('跳过、fallback_native 或 Daemon 离线时返回 undefined 退回原生 TUI', async () => {
    const dir = await makeTempDir();
    const missingSocket = path.join(dir, 'missing.sock');
    process.env.AGENT_PULSE_SOCKET_PATH = missingSocket;

    const { handlers, ctx } = makePiMock(dir, 'pi-ask-fallback');
    const toolCall = handlers.get('tool_call')!;

    // 1. Daemon 离线
    const offline = await toolCall(
      {
        toolName: 'ask',
        toolCallId: 'call-offline',
        input: { question: '选择端口？', options: ['3000', '8080'] },
      },
      ctx,
    );
    expect(offline).toBeUndefined();

    // 2. Daemon 在线但用户跳过 / fallback_native
    const socketPath = path.join(dir, 'live.sock');
    process.env.AGENT_PULSE_SOCKET_PATH = socketPath;
    let mode: 'skip' | 'fallback' = 'skip';
    const receivedBeacons: BeaconEvent[] = [];
    const server = new UnixSocketServer({ socketPath });
    await server.start({
      getSnapshot: () => [],
      onBeacon: (event) => receivedBeacons.push(event),
      onInteractionRequest: async (request): Promise<InteractionResponse> => {
        if (mode === 'skip') {
          return {
            requestId: request.requestId,
            action: 'answer',
            answers: [{ questionIndex: 0, selectedOptions: [], skipped: true }],
          };
        }
        return { requestId: request.requestId, action: 'fallback_native' };
      },
    });
    cleanups.push(() => server.stop());

    const skipped = await toolCall(
      {
        toolName: 'ask',
        toolCallId: 'call-skip',
        input: { question: '跳过测试？', options: ['A', 'B'] },
      },
      ctx,
    );
    expect(skipped).toBeUndefined();

    mode = 'fallback';
    const fellBack = await toolCall(
      {
        toolName: 'ask',
        toolCallId: 'call-fb',
        input: { question: '回退测试？', options: ['A', 'B'] },
      },
      ctx,
    );
    expect(fellBack).toBeUndefined();

    await waitFor(() => receivedBeacons.length === 4, 'two paired start/end beacons');
    expect(receivedBeacons.map((b) => b.kind)).toEqual([
      'ui_prompt_start',
      'ui_prompt_end',
      'ui_prompt_start',
      'ui_prompt_end',
    ]);
  });
});

// ============================================================================
// 3. `.agentpulse/rules.json` commandGuards & subagentType
// ============================================================================

describe('Pi beacon — .agentpulse/rules.json commandGuards 与 subagentType', () => {
  it('evaluatePiCommandGuards 遵循 deny 优先于 confirm 并忽略失效规则', () => {
    const rules = [
      { id: 'c1', pattern: 'deploy', action: 'confirm', reason: '需要审批部署' },
      { id: 'd1', pattern: 'deploy\\s+--prod', action: 'deny', reason: '禁止直推生产' },
      { id: 'off', pattern: '.*', action: 'deny', reason: 'disabled', enabled: false },
      { id: 'bad', pattern: '[unclosed', action: 'deny', reason: 'bad regex' },
    ];

    expect(evaluatePiCommandGuards('deploy --staging', rules)?.rule.id).toBe('c1');
    expect(evaluatePiCommandGuards('deploy --prod', rules)?.rule.id).toBe('d1');
    expect(evaluatePiCommandGuards('npm test', rules)).toBeUndefined();
  });

  it('bash 命中 rules.json deny 直接拦截，命中 confirm 走灵动岛且支持 always_allow', async () => {
    const dir = await makeTempDir();
    const isolatedHome = await makeTempDir();
    const prevHome = process.env.HOME;
    process.env.HOME = isolatedHome;
    cleanups.push(() => {
      if (prevHome === undefined) {
        delete process.env.HOME;
      } else {
        process.env.HOME = prevHome;
      }
    });
    await mkdir(path.join(dir, '.agentpulse'), { recursive: true });
    await writeFile(
      path.join(dir, '.agentpulse', 'rules.json'),
      JSON.stringify({
        version: 1,
        commandGuards: [
          {
            id: 'forbid-force-push',
            pattern: '\\bgit\\s+push\\b.*--force',
            action: 'deny',
            reason: '严禁强推远端分支',
          },
          {
            id: 'confirm-npm-publish',
            pattern: '\\bnpm\\s+publish\\b',
            action: 'confirm',
            reason: '发包需要确认',
          },
        ],
      }),
      'utf8',
    );

    expect(loadRepoCommandGuardsSync(dir)).toHaveLength(2);
    expect(loadRepoCommandGuardsSync(path.join(dir, 'non-existent'))).toEqual([]);

    const socketPath = path.join(dir, 'pulse.sock');
    process.env.AGENT_PULSE_SOCKET_PATH = socketPath;

    const receivedRequests: InteractionRequest[] = [];
    const server = new UnixSocketServer({ socketPath });
    await server.start({
      getSnapshot: () => [],
      onBeacon: () => undefined,
      onInteractionRequest: async (request): Promise<InteractionResponse> => {
        receivedRequests.push(request);
        return { requestId: request.requestId, action: 'always_allow' };
      },
    });
    cleanups.push(() => server.stop());

    const sessionId = 'pi-guard-session';
    clearSessionAlwaysAllow(sessionId);
    const { handlers, ctx } = makePiMock(dir, sessionId);
    const toolCall = handlers.get('tool_call')!;

    // 1. deny 直接拦截，不走 socket
    const denyRes = (await toolCall(
      {
        toolName: 'bash',
        toolCallId: 'call-deny',
        input: { command: 'git push --force origin main' },
      },
      ctx,
    )) as { block?: boolean; reason?: string } | undefined;
    expect(denyRes?.block).toBe(true);
    expect(denyRes?.reason).toContain('forbid-force-push');
    expect(denyRes?.reason).toContain('严禁强推远端分支');
    expect(receivedRequests).toHaveLength(0);

    // 2. confirm 第一次走灵动岛并拿到 always_allow
    const firstConfirm = await toolCall(
      {
        toolName: 'bash',
        toolCallId: 'call-pub-1',
        input: { command: 'npm publish --dry-run' },
      },
      ctx,
    );
    expect(firstConfirm).toBeUndefined();
    expect(receivedRequests).toHaveLength(1);
    expect(receivedRequests[0]?.kind).toBe('permission');
    expect(receivedRequests[0]?.reason).toContain('confirm-npm-publish');

    // 3. 同会话再次命中 confirm 规则，仍由 Daemon 仲裁（不在 Pi 内存按 ruleId 缓存旁路）
    const secondConfirm = await toolCall(
      {
        toolName: 'bash',
        toolCallId: 'call-pub-2',
        input: { command: 'npm publish --tag beta' },
      },
      ctx,
    );
    expect(secondConfirm).toBeUndefined();
    expect(receivedRequests).toHaveLength(2);

    // 4. deny 规则永远不会被 always_allow 绕过
    const stillDenied = (await toolCall(
      {
        toolName: 'bash',
        toolCallId: 'call-deny-2',
        input: { command: 'git push --force origin main' },
      },
      ctx,
    )) as { block?: boolean; reason?: string } | undefined;
    expect(stillDenied?.block).toBe(true);

    // 5. session_shutdown 清理会话状态后继续正常向 Daemon 请求仲裁
    handlers.get('session_shutdown')?.({ reason: 'exit' }, ctx);
    const afterShutdown = await toolCall(
      {
        toolName: 'bash',
        toolCallId: 'call-pub-3',
        input: { command: 'npm publish' },
      },
      ctx,
    );
    expect(afterShutdown).toBeUndefined();
    expect(receivedRequests).toHaveLength(3);
  });

  it('before_agent_start 在 PI_SUBAGENT_PARENT_SESSION 存在时提取 subagentType 并附加到后续 beacon', async () => {
    const dir = await makeTempDir();
    const socketPath = path.join(dir, 'pulse.sock');
    process.env.AGENT_PULSE_SOCKET_PATH = socketPath;
    process.env.PI_SUBAGENT_PARENT_SESSION = 'parent-sess-99';

    const receivedBeacons: BeaconEvent[] = [];
    const server = new UnixSocketServer({ socketPath });
    await server.start({
      getSnapshot: () => [],
      onBeacon: (event) => receivedBeacons.push(event),
    });
    cleanups.push(() => server.stop());

    const { handlers, ctx } = makePiMock(dir, 'child-sess-1');
    handlers.get('before_agent_start')?.(
      {
        prompt: 'Inspect parser.ts',
        systemPrompt: '<active_agent name="code-reviewer" />\nBe thorough.',
      },
      ctx,
    );
    handlers.get('tool_execution_start')?.(
      {
        toolName: 'read',
        toolCallId: 'c1',
        args: { path: 'src/adapters/pi-jsonl/parser.ts' },
      },
      ctx,
    );

    await waitFor(() => receivedBeacons.length === 2, 'child beacons with subagentType');
    expect(receivedBeacons[0]?.kind).toBe('user_prompt_submit');
    expect(receivedBeacons[0]?.parentSessionId).toBe('parent-sess-99');
    expect(receivedBeacons[0]?.subagentType).toBe('code-reviewer');
    expect(receivedBeacons[1]?.kind).toBe('tool_start');
    expect(receivedBeacons[1]?.subagentType).toBe('code-reviewer');

    handlers.get('session_shutdown')?.({ reason: 'done' }, ctx);
  });
});

// ============================================================================
// 4. `pi-jsonl/parser.ts` session_info & model_change
// ============================================================================

describe('parsePiSessionJsonl — session_info 与 model_change 解析', () => {
  const TS0 = '2026-01-01T10:00:00.000Z';

  it('从 active branch 的 session_info 提取最新的 sessionTitle（忽略废弃分支）', () => {
    const content = [
      JSON.stringify({ type: 'session', version: 3, id: 'sess-info', timestamp: TS0, cwd: '/w' }),
      JSON.stringify({ type: 'session_info', id: 'si0', parentId: null, timestamp: TS0, name: '初始标题' }),
      JSON.stringify({
        type: 'session_info',
        id: 'si-old',
        parentId: 'si0',
        timestamp: TS0,
        title: '废弃分支标题',
      }),
      JSON.stringify({
        type: 'session_info',
        id: 'si-active',
        parentId: 'si0',
        timestamp: TS0,
        title: '修复 Pi 扩展与解析器',
      }),
      JSON.stringify({
        type: 'message',
        id: 'u1',
        parentId: 'si-active',
        timestamp: TS0,
        message: { role: 'user', content: [{ type: 'text', text: '继续' }] },
      }),
    ].join('\n');

    const result = parsePiSessionJsonl(content);
    expect(result.sessionTitle).toBe('修复 Pi 扩展与解析器');
    expect(result.events.map((e) => e.kind)).toEqual(['session_meta', 'user_prompt']);
  });

  it('在仅存在 model_change 尚未出现 assistant 消息时捕捉 model 与 provider，并支持后续 assistant 继承', () => {
    const onlyModelChange = [
      JSON.stringify({ type: 'session', version: 3, id: 'sess-mc', timestamp: TS0, cwd: '/w' }),
      JSON.stringify({
        type: 'model_change',
        id: 'mc1',
        parentId: null,
        timestamp: TS0,
        provider: 'anthropic',
        modelId: 'claude-sonnet-4-5',
      }),
      JSON.stringify({
        type: 'message',
        id: 'u1',
        parentId: 'mc1',
        timestamp: TS0,
        message: { role: 'user', content: '你好' },
      }),
    ].join('\n');

    const preAssistant = parsePiSessionJsonl(onlyModelChange);
    expect(preAssistant.model).toBe('claude-sonnet-4-5');
    expect(preAssistant.provider).toBe('anthropic');
    expect(preAssistant.events.map((e) => e.kind)).toEqual(['session_meta', 'user_prompt']);

    const withAssistantAndSwitch = [
      onlyModelChange,
      JSON.stringify({
        type: 'message',
        id: 'a1',
        parentId: 'u1',
        timestamp: TS0,
        message: { role: 'assistant', content: [{ type: 'text', text: '收到' }], stopReason: 'stop' },
      }),
      JSON.stringify({
        type: 'model_change',
        id: 'mc2',
        parentId: 'a1',
        timestamp: TS0,
        provider: 'openai',
        modelId: 'gpt-5',
      }),
    ].join('\n');

    const switched = parsePiSessionJsonl(withAssistantAndSwitch);
    const note = switched.events.find((e) => e.kind === 'assistant_note');
    expect(note?.kind === 'assistant_note' ? note.model : undefined).toBe('claude-sonnet-4-5');
    expect(note?.kind === 'assistant_note' ? note.provider : undefined).toBe('anthropic');
    expect(switched.model).toBe('gpt-5');
    expect(switched.provider).toBe('openai');
  });
});

// ============================================================================
// 5. `discoverPiSessions` multi-root discovery
// ============================================================================

describe('discoverPiSessions — 多目录发现（~/.pi/agent/sessions 与 ~/.multica/pi-sessions）', () => {
  it('默认同时扫描 ~/.pi/agent/sessions 与 ~/.multica/pi-sessions 并按 mtime 倒序', async () => {
    const fakeHome = await makeTempDir('vigil-fake-home-');
    const piDir = path.join(fakeHome, '.pi', 'agent', 'sessions', '--tmp-pi-proj--');
    const multicaDir = path.join(fakeHome, '.multica', 'pi-sessions', 'run-123');
    await mkdir(piDir, { recursive: true });
    await mkdir(multicaDir, { recursive: true });

    const piFile = path.join(piDir, '2026-01-01T10-00-00-000Z_sess-pi.jsonl');
    const multicaFile = path.join(multicaDir, '2026-01-02T10-00-00-000Z_sess-multica.jsonl');

    await writeFile(
      piFile,
      JSON.stringify({ type: 'session', version: 3, id: 'sess-pi', cwd: '/tmp/pi-proj' }) + '\n',
      'utf8',
    );
    await writeFile(
      multicaFile,
      JSON.stringify({ type: 'session', version: 3, id: 'sess-multica', cwd: '/tmp/multica-proj' }) +
        '\n',
      'utf8',
    );

    await utimes(piFile, new Date('2026-01-01T10:00:00Z'), new Date('2026-01-01T10:00:00Z'));
    await utimes(multicaFile, new Date('2026-01-02T10:00:00Z'), new Date('2026-01-02T10:00:00Z'));

    vi.spyOn(os, 'homedir').mockReturnValue(fakeHome);

    const discovered = await discoverPiSessions();
    expect(discovered.map((s) => s.sessionId)).toEqual(['sess-multica', 'sess-pi']);
    expect(discovered[0]?.sourcePath).toBe(multicaFile);
    expect(discovered[1]?.sourcePath).toBe(piFile);

    // 显式指定单一 sessionsRoot 时只扫描该目录，不混入另一个目录
    const scoped = await discoverPiSessions({
      sessionsRoot: path.join(fakeHome, '.pi', 'agent', 'sessions'),
    });
    expect(scoped.map((s) => s.sessionId)).toEqual(['sess-pi']);
  });
});
