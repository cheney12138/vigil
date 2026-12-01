import { symlinkSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import type { Server, Socket } from 'node:net';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  defaultCliDistPath,
  extractQuestions,
  formatAnswersReason,
  handleAgyPreToolUse,
  installAgyHook,
  isDangerousCommand,
  sendInteractionRequest,
} from '../src/app/agy-hook.js';
import type {
  InteractionQuestionItem,
  InteractionRequest,
  InteractionResponse,
} from '../src/ports/index.js';

// ============================================================================
// 测试脚手架
// ============================================================================

const tempDirs: string[] = [];
const servers: Server[] = [];
const sockets: Socket[] = [];

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'agentpulse-agy-'));
  tempDirs.push(dir);
  return dir;
}

async function tempSocketPath(): Promise<string> {
  return path.join(await tempDir(), 'pulse.sock');
}

afterEach(async () => {
  vi.restoreAllMocks();
  for (const socket of sockets.splice(0)) {
    try {
      socket.destroy();
    } catch {
      /* 忽略 */
    }
  }
  for (const server of servers.splice(0)) {
    await new Promise<void>((resolve) => {
      try {
        server.close(() => resolve());
      } catch {
        resolve();
      }
    });
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir === undefined) continue;
    await rm(dir, { recursive: true, force: true });
  }
});

interface RawServer {
  readonly requests: InteractionRequest[];
  readonly connections: Socket[];
}

/**
 * 起一个只讲 interaction 协议的假 Daemon。
 * responder 返回 undefined 表示「永远不回」（用于超时用例）。
 */
async function startRawInteractionServer(
  socketPath: string,
  responder: (request: InteractionRequest) => InteractionResponse | undefined,
): Promise<RawServer> {
  const requests: InteractionRequest[] = [];
  const connections: Socket[] = [];
  const server = createServer((socket) => {
    connections.push(socket);
    sockets.push(socket);
    socket.setEncoding('utf8');
    let buffer = '';
    socket.on('error', () => {
      /* 客户端断开属预期 */
    });
    socket.on('data', (chunk: string) => {
      buffer += chunk;
      let index = buffer.indexOf('\n');
      while (index !== -1) {
        const line = buffer.slice(0, index).trim();
        buffer = buffer.slice(index + 1);
        index = buffer.indexOf('\n');
        if (line.length === 0) continue;
        const parsed = JSON.parse(line) as { type?: string; request?: InteractionRequest };
        if (parsed.type !== 'interaction_request' || parsed.request === undefined) continue;
        requests.push(parsed.request);
        const response = responder(parsed.request);
        if (response === undefined) continue;
        socket.write(
          `${JSON.stringify({ type: 'interaction_result', response, ts: Date.now() })}\n`,
        );
      }
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(socketPath, () => {
      server.removeListener('error', reject);
      resolve();
    });
  });
  servers.push(server);
  return { requests, connections };
}

function makeRequest(overrides: Partial<InteractionRequest> = {}): InteractionRequest {
  const now = Date.now();
  return {
    requestId: 'req-fixed-1',
    kind: 'permission',
    agentType: 'antigravity',
    sessionId: 'sess-agy',
    cwd: '/work/demo',
    projectName: 'demo',
    toolName: 'run_command',
    createdAt: now,
    expiresAt: now + 90_000,
    command: 'rm -rf /tmp/x',
    ...overrides,
  };
}

function commandPayload(command: string, name = 'run_command'): unknown {
  return { toolCall: { name, args: { command } } };
}

function questionPayload(questions: unknown): unknown {
  return { toolCall: { name: 'ask_question', args: { questions } } };
}

// ============================================================================
// 1. isDangerousCommand
// ============================================================================

describe('isDangerousCommand', () => {
  const dangerous = [
    'rm -rf /tmp/build',
    'rm -fr ./node_modules',
    'rm -R dist',
    'rm --recursive dist',
    'sudo rm /etc/hosts',
    'sudo -u root cat /etc/shadow',
    'chmod 777 ./run.sh',
    'chmod -R 777 ./public',
    'chown -R me:staff /usr/local',
    'git push --force origin main',
    'git push -f origin main',
    'git push --force-with-lease origin main',
    'git reset --hard HEAD~3',
    'mkfs.ext4 /dev/sda1',
    'dd if=/dev/zero of=/dev/sda bs=1m',
    'kill -9 12345',
  ];

  const safe = [
    'npm test',
    'npm run typecheck',
    'git status',
    'git commit -m "fix: 文案"',
    'git push origin feat/agy-hook',
    'hc run 3',
    'python3 -m pytest -q',
    'rm file.txt',
    'chmod 644 ./index.html',
    'ls -la',
    '',
    '   ',
  ];

  it('命中高危模式', () => {
    for (const command of dangerous) {
      expect(isDangerousCommand(command), command).toBe(true);
    }
  });

  it('不误伤日常命令', () => {
    for (const command of safe) {
      expect(isDangerousCommand(command), command).toBe(false);
    }
  });
});

// ============================================================================
// 2. formatAnswersReason
// ============================================================================

describe('formatAnswersReason', () => {
  const single: InteractionQuestionItem = {
    question: '选择部署环境？',
    options: ['预发', '生产'],
    isMultiSelect: false,
  };

  it('单选 + 自定义补充文本', () => {
    const text = formatAnswersReason(
      [single],
      [{ questionIndex: 0, selectedOptions: ['预发'], customText: '先跑 10 分钟观察' }],
    );
    expect(text).toContain('用户已在 AgentPulse 灵动岛直接回答了以下问题');
    expect(text).toContain('无需再次调用 ask_question');
    expect(text).toContain('1. 问题：选择部署环境？');
    expect(text).toContain('   回答：预发（补充：先跑 10 分钟观察）');
  });

  it('多选按「、」拼接并标注多选', () => {
    const multi: InteractionQuestionItem = {
      question: '需要跑哪些检查？',
      options: ['lint', 'typecheck', 'test'],
      isMultiSelect: true,
    };
    const text = formatAnswersReason(
      [multi],
      [{ questionIndex: 0, selectedOptions: ['lint', 'test'] }],
    );
    expect(text).toContain('1. 问题：需要跑哪些检查？（多选）');
    expect(text).toContain('   回答：lint、test');
  });

  it('多题按序号逐条输出，未作答的题给出兜底提示', () => {
    const second: InteractionQuestionItem = {
      question: '是否同时更新文档？',
      options: ['是', '否'],
      isMultiSelect: false,
    };
    const text = formatAnswersReason(
      [single, second],
      [{ questionIndex: 0, selectedOptions: ['生产'] }],
    );
    expect(text).toContain('1. 问题：选择部署环境？');
    expect(text).toContain('   回答：生产');
    expect(text).toContain('2. 问题：是否同时更新文档？');
    expect(text).toContain('   回答：（用户未作答，请按你的最佳判断继续）');
  });

  it('跳过 / 空白答案都有清晰兜底文案', () => {
    const skipped = formatAnswersReason(
      [single],
      [{ questionIndex: 0, selectedOptions: [], skipped: true, customText: '晚点再说' }],
    );
    expect(skipped).toContain('（用户在灵动岛选择了跳过，请按你的最佳判断继续）（补充：晚点再说）');

    const empty = formatAnswersReason([single], []);
    expect(empty).toContain('（用户未作答，请按你的最佳判断继续）');
  });
});

// ============================================================================
// 3. handleAgyPreToolUse：快速放行通道
// ============================================================================

describe('handleAgyPreToolUse 快速放行', () => {
  it('非 ask_question / run_command 的工具 0ms 放行，绝不连 socket', async () => {
    let called = 0;
    const deps = {
      requestInteraction: async (): Promise<InteractionResponse> => {
        called += 1;
        return { requestId: 'x', action: 'allow' };
      },
    };

    for (const name of ['read_file', 'write_file', 'list_dir', 'browser_action', '']) {
      const decision = await handleAgyPreToolUse(
        { toolCall: { name, args: { path: '/tmp/a.ts' } } },
        deps,
      );
      expect(decision).toEqual({ decision: 'allow' });
    }
    expect(called).toBe(0);
  });

  it('普通 run_command 不进确认通道', async () => {
    let called = 0;
    const deps = {
      requestInteraction: async (): Promise<InteractionResponse> => {
        called += 1;
        return { requestId: 'x', action: 'deny' };
      },
    };
    for (const command of ['npm test', 'git status', 'hc run 3', 'ls -la']) {
      await expect(handleAgyPreToolUse(commandPayload(command), deps)).resolves.toEqual({
        decision: 'allow',
      });
    }
    expect(called).toBe(0);
  });

  it('payload 畸形（null / 字符串 / 缺字段）一律安全放行', async () => {
    await expect(handleAgyPreToolUse(null)).resolves.toEqual({ decision: 'allow' });
    await expect(handleAgyPreToolUse('not-json-ish')).resolves.toEqual({ decision: 'allow' });
    await expect(handleAgyPreToolUse({})).resolves.toEqual({ decision: 'allow' });
    await expect(handleAgyPreToolUse({ toolCall: {} })).resolves.toEqual({ decision: 'allow' });
  });
});

// ============================================================================
// 4. handleAgyPreToolUse：高危命令通道
// ============================================================================

describe('handleAgyPreToolUse 高危命令确认', () => {
  it('allow → 放行，并带上正确的请求字段', async () => {
    const seen: InteractionRequest[] = [];
    const decision = await handleAgyPreToolUse(commandPayload('rm -rf /tmp/build'), {
      sessionId: 'sess-agy-1',
      cwd: '/work/demo',
      now: () => 1_700_000_000_000,
      requestInteraction: async (request): Promise<InteractionResponse> => {
        seen.push(request);
        return { requestId: request.requestId, action: 'allow' };
      },
    });

    expect(decision).toEqual({ decision: 'allow' });
    expect(seen).toHaveLength(1);
    const [request] = seen;
    if (request === undefined) throw new Error('unreachable');
    expect(request.kind).toBe('permission');
    expect(request.agentType).toBe('antigravity');
    expect(request.toolName).toBe('run_command');
    expect(request.command).toBe('rm -rf /tmp/build');
    expect(request.reason).toBe('高危终端命令确认');
    expect(request.sessionId).toBe('sess-agy-1');
    expect(request.cwd).toBe('/work/demo');
    expect(request.projectName).toBe('demo');
    expect(request.createdAt).toBe(1_700_000_000_000);
    expect(request.expiresAt).toBe(1_700_000_090_000);
  });

  it('deny → 拒绝并透传用户理由；缺理由时用默认中文文案', async () => {
    const denied = await handleAgyPreToolUse(commandPayload('sudo reboot'), {
      requestInteraction: async (request) => ({
        requestId: request.requestId,
        action: 'deny',
        reason: '生产机器不许重启',
      }),
    });
    expect(denied).toEqual({ decision: 'deny', reason: '生产机器不许重启' });

    const deniedDefault = await handleAgyPreToolUse(commandPayload('sudo reboot'), {
      requestInteraction: async (request) => ({
        requestId: request.requestId,
        action: 'deny',
      }),
    });
    expect(deniedDefault).toEqual({
      decision: 'deny',
      reason: '用户在 AgentPulse 灵动岛拒绝了该命令执行',
    });
  });

  it('fallback_native → ask（交回 AGY 原生确认框）', async () => {
    const decision = await handleAgyPreToolUse(commandPayload('git push --force origin main'), {
      requestInteraction: async (request) => ({
        requestId: request.requestId,
        action: 'fallback_native',
      }),
    });
    expect(decision).toEqual({ decision: 'ask' });
  });

  it('socket 请求抛异常 → 降级为 ask，绝不卡死 AGY', async () => {
    const decision = await handleAgyPreToolUse(commandPayload('mkfs.ext4 /dev/sda1'), {
      requestInteraction: async () => {
        throw new Error('socket 挂了');
      },
    });
    expect(decision).toEqual({ decision: 'ask' });
  });

  it('stringified args 也能正确识别命令', async () => {
    const decision = await handleAgyPreToolUse(
      { toolCall: { name: 'run_command', args: JSON.stringify({ command: 'kill -9 999' }) } },
      {
        requestInteraction: async (request) => ({
          requestId: request.requestId,
          action: 'allow',
        }),
      },
    );
    expect(decision).toEqual({ decision: 'allow' });
  });

  it('从 payload.workspacePaths 与 conversationId 解析真实项目名（即使 process.cwd 为 ~/.gemini/config）', async () => {
    vi.spyOn(process, 'cwd').mockReturnValue('/Users/alice/.gemini/config');
    const seen: InteractionRequest[] = [];
    const decision = await handleAgyPreToolUse(
      {
        conversationId: 'conv-123',
        workspacePaths: ['/Users/alice/.gemini/config', '/Users/alice/work/agentBuild'],
        toolCall: { name: 'run_command', args: { command: 'rm -rf /tmp/x' } },
      },
      {
        requestInteraction: async (request) => {
          seen.push(request);
          return { requestId: request.requestId, action: 'allow' };
        },
      },
    );

    expect(decision).toEqual({ decision: 'allow' });
    expect(seen).toHaveLength(1);
    expect(seen[0]!.cwd).toBe('/Users/alice/work/agentBuild');
    expect(seen[0]!.projectName).toBe('agentBuild');
    expect(seen[0]!.sessionId).toBe('conv-123');
  });

  it('支持 workspaceUris file:// 解码，且兜底绝不返回 config', async () => {
    vi.spyOn(process, 'cwd').mockReturnValue('/Users/alice/.gemini/config');
    const seen: InteractionRequest[] = [];

    await handleAgyPreToolUse(
      {
        conversation_id: 'conv-uri',
        workspaceUris: ['file:///Users/alice/work/My%20Project/'],
        toolCall: { name: 'ask_question', args: { questions: [{ question: '继续？', options: ['是'] }] } },
      },
      {
        requestInteraction: async (request) => {
          seen.push(request);
          return { requestId: request.requestId, action: 'fallback_native' };
        },
      },
    );
    expect(seen[0]!.cwd).toBe('/Users/alice/work/My Project');
    expect(seen[0]!.projectName).toBe('My Project');
    expect(seen[0]!.sessionId).toBe('conv-uri');

    // 无 workspacePaths 且 process.cwd 为 ~/.gemini/config → 回退为空 cwd + 'Antigravity'（绝非 'config'）
    await handleAgyPreToolUse(
      {
        toolCall: { name: 'run_command', args: { command: 'rm -rf /tmp/x' } },
      },
      {
        requestInteraction: async (request) => {
          seen.push(request);
          return { requestId: request.requestId, action: 'allow' };
        },
      },
    );
    expect(seen[1]!.cwd).toBe('');
    expect(seen[1]!.projectName).toBe('Antigravity');

    // 兜底从 parsed.args 提取项目路径
    await handleAgyPreToolUse(
      {
        toolCall: {
          name: 'run_command',
          args: { command: 'cd /Users/alice/work/demo-app && rm -rf dist' },
        },
      },
      {
        requestInteraction: async (request) => {
          seen.push(request);
          return { requestId: request.requestId, action: 'allow' };
        },
      },
    );
    expect(seen[2]!.cwd).toBe('/Users/alice/work/demo-app');
    expect(seen[2]!.projectName).toBe('demo-app');
  });

  it('Daemon 离线（socket 不存在）→ ask，且立即返回', async () => {
    const socketPath = path.join(os.tmpdir(), `agentpulse-agy-missing-${process.pid}.sock`);
    const startedAt = Date.now();
    const decision = await handleAgyPreToolUse(commandPayload('rm -rf /'), { socketPath });
    expect(decision).toEqual({ decision: 'ask' });
    expect(Date.now() - startedAt).toBeLessThan(2000);
  });
});

// ============================================================================
// 5. handleAgyPreToolUse：ask_question 通道
// ============================================================================

describe('handleAgyPreToolUse ask_question', () => {
  it('extractQuestions 兼容 is_multi_select / isMultiSelect 与对象型 options', () => {
    const questions = extractQuestions({
      questions: [
        { question: '选环境', options: ['预发', '生产'], is_multi_select: true },
        { question: '选检查', options: [{ label: 'lint' }, { text: 'test' }], isMultiSelect: false },
        { text: '裸文本问题' },
        { options: ['无题干'] },
      ],
    });
    expect(questions).toEqual([
      { question: '选环境', options: ['预发', '生产'], isMultiSelect: true },
      { question: '选检查', options: ['lint', 'test'], isMultiSelect: false },
      { question: '裸文本问题', options: [], isMultiSelect: false },
    ]);
  });

  it('answer（单选 + 补充文本）→ deny + 可直接回灌的中文回答', async () => {
    const decision = await handleAgyPreToolUse(
      questionPayload([
        { question: '选择部署环境？', options: ['预发', '生产'], is_multi_select: false },
      ]),
      {
        requestInteraction: async (request) => {
          expect(request.kind).toBe('question');
          expect(request.toolName).toBe('ask_question');
          expect(request.agentType).toBe('antigravity');
          expect(request.expiresAt - request.createdAt).toBe(120_000);
          expect(request.questions).toHaveLength(1);
          return {
            requestId: request.requestId,
            action: 'answer',
            answers: [
              { questionIndex: 0, selectedOptions: ['预发'], customText: '先观察十分钟' },
            ],
          };
        },
      },
    );

    expect(decision.decision).toBe('deny');
    if (decision.decision !== 'deny') throw new Error('unreachable');
    expect(decision.reason).toContain('1. 问题：选择部署环境？');
    expect(decision.reason).toContain('   回答：预发（补充：先观察十分钟）');
  });

  it('answer（多选 + 多题 + 跳过）→ 全部整理进 reason', async () => {
    const decision = await handleAgyPreToolUse(
      questionPayload([
        { question: '跑哪些检查？', options: ['lint', 'typecheck', 'test'], is_multi_select: true },
        { question: '是否写文档？', options: ['是', '否'], is_multi_select: false },
      ]),
      {
        requestInteraction: async (request) => ({
          requestId: request.requestId,
          action: 'answer',
          answers: [
            { questionIndex: 0, selectedOptions: ['lint', 'test'] },
            { questionIndex: 1, selectedOptions: [], skipped: true },
          ],
        }),
      },
    );

    expect(decision.decision).toBe('deny');
    if (decision.decision !== 'deny') throw new Error('unreachable');
    expect(decision.reason).toContain('1. 问题：跑哪些检查？（多选）');
    expect(decision.reason).toContain('   回答：lint、test');
    expect(decision.reason).toContain('2. 问题：是否写文档？');
    expect(decision.reason).toContain('（用户在灵动岛选择了跳过，请按你的最佳判断继续）');
  });

  it('answer 但答案为空 → 退回 allow（让 AGY 原生弹窗兜底）', async () => {
    const decision = await handleAgyPreToolUse(
      questionPayload([{ question: '选一个', options: ['A', 'B'] }]),
      {
        requestInteraction: async (request) => ({
          requestId: request.requestId,
          action: 'answer',
          answers: [],
        }),
      },
    );
    expect(decision).toEqual({ decision: 'allow' });
  });

  it('fallback_native / 无人作答 → allow（零死锁退回原生问答）', async () => {
    const decision = await handleAgyPreToolUse(
      questionPayload([{ question: '选一个', options: ['A', 'B'] }]),
      {
        requestInteraction: async (request) => ({
          requestId: request.requestId,
          action: 'fallback_native',
        }),
      },
    );
    expect(decision).toEqual({ decision: 'allow' });
  });

  it('问题为空（解析不出结构）→ 直接 allow，不发起阻塞请求', async () => {
    let called = 0;
    const decision = await handleAgyPreToolUse(
      { toolCall: { name: 'ask_question', args: { questions: [] } } },
      {
        requestInteraction: async () => {
          called += 1;
          return { requestId: 'x', action: 'answer', answers: [] };
        },
      },
    );
    expect(decision).toEqual({ decision: 'allow' });
    expect(called).toBe(0);
  });

  it('stringified args + Daemon 离线 → allow', async () => {
    const socketPath = path.join(os.tmpdir(), `agentpulse-agy-missing-q-${process.pid}.sock`);
    const decision = await handleAgyPreToolUse(
      {
        toolCall: {
          name: 'ask_question',
          args: JSON.stringify({ questions: [{ question: '继续吗？', options: ['继续'] }] }),
        },
      },
      { socketPath },
    );
    expect(decision).toEqual({ decision: 'allow' });
  });

  it('socket 请求抛异常 → allow（绝不卡住 AGY）', async () => {
    const decision = await handleAgyPreToolUse(
      questionPayload([{ question: '继续吗？', options: ['继续'] }]),
      {
        requestInteraction: async () => {
          throw new Error('boom');
        },
      },
    );
    expect(decision).toEqual({ decision: 'allow' });
  });
});

// ============================================================================
// 6. sendInteractionRequest：真实 Unix Socket 往返
// ============================================================================

describe('sendInteractionRequest', () => {
  it('收到匹配 requestId 的 interaction_result 后 resolve', async () => {
    const socketPath = await tempSocketPath();
    const fake = await startRawInteractionServer(socketPath, (request) => ({
      requestId: request.requestId,
      action: 'deny',
      reason: '别动生产库',
    }));

    const response = await sendInteractionRequest(socketPath, makeRequest(), 3000);
    expect(response.action).toBe('deny');
    expect(response.reason).toBe('别动生产库');
    expect(fake.requests).toHaveLength(1);
    expect(fake.requests[0]?.requestId).toBe('req-fixed-1');
    expect(fake.requests[0]?.command).toBe('rm -rf /tmp/x');
  });

  it('requestId 不匹配的结果被忽略，不会串台', async () => {
    const socketPath = await tempSocketPath();
    await startRawInteractionServer(socketPath, () => ({
      requestId: 'someone-else',
      action: 'allow',
    }));

    const response = await sendInteractionRequest(socketPath, makeRequest(), 250);
    expect(response.action).toBe('fallback_native');
    expect(response.requestId).toBe('req-fixed-1');
  });

  it('超时 → fallback_native 并销毁连接', async () => {
    const socketPath = await tempSocketPath();
    const fake = await startRawInteractionServer(socketPath, () => undefined);

    const startedAt = Date.now();
    const response = await sendInteractionRequest(socketPath, makeRequest(), 200);
    expect(response.action).toBe('fallback_native');
    expect(Date.now() - startedAt).toBeLessThan(3000);
    expect(fake.requests).toHaveLength(1);
  });

  it('socket 不存在 / 符号链接 → 立即 fallback_native（防劫持）', async () => {
    const dir = await tempDir();
    const missing = path.join(dir, 'nope.sock');
    const startedAt = Date.now();
    expect((await sendInteractionRequest(missing, makeRequest(), 5000)).action).toBe(
      'fallback_native',
    );
    expect(Date.now() - startedAt).toBeLessThan(1000);

    const realPath = path.join(dir, 'real.sock');
    await startRawInteractionServer(realPath, (request) => ({
      requestId: request.requestId,
      action: 'allow',
    }));
    const linkPath = path.join(dir, 'link.sock');
    symlinkSync(realPath, linkPath);
    expect((await sendInteractionRequest(linkPath, makeRequest(), 5000)).action).toBe(
      'fallback_native',
    );
  });
});

// ============================================================================
// 7. installAgyHook：读写 ~/.gemini/config/hooks.json
// ============================================================================

describe('installAgyHook', () => {
  const codeislandHooks = {
    Stop: [
      {
        type: 'command',
        timeout: 5,
        command: '/Users/me/.codeisland/codeisland-bridge --event Stop',
      },
    ],
    PreToolUse: [
      {
        hooks: [
          { type: 'command', timeout: 30, command: '/Users/me/.codeisland/codeisland-bridge' },
        ],
        matcher: '*',
      },
    ],
  };

  async function seed(hooks: Record<string, unknown>): Promise<string> {
    const dir = await tempDir();
    const filePath = path.join(dir, 'hooks.json');
    await writeFile(filePath, `${JSON.stringify({ codeisland: hooks }, null, 2)}\n`, 'utf8');
    return filePath;
  }

  it('默认 cliDistPath 指向编译产物 dist/app/cli.js', () => {
    expect(defaultCliDistPath()).toMatch(/dist[/\\]app[/\\]cli\.js$/);
  });

  it('安装只新增 "agent-pulse"，"codeisland" 原样保留', async () => {
    const filePath = await seed(codeislandHooks);
    const result = await installAgyHook({
      hooksJsonPath: filePath,
      cliDistPath: '/opt/agent-pulse/dist/app/cli.js',
    });

    expect(result.installed).toBe(true);
    expect(result.changed).toBe(true);
    expect(result.hookCommand).toBe('node /opt/agent-pulse/dist/app/cli.js hook pre-tool');

    const written = JSON.parse(await readFile(filePath, 'utf8')) as Record<string, unknown>;
    expect(written.codeisland).toEqual(codeislandHooks);
    expect(written['agent-pulse']).toEqual({
      PreToolUse: [
        {
          matcher: 'ask_question|run_command',
          hooks: [
            {
              type: 'command',
              timeout: 130,
              command: 'node /opt/agent-pulse/dist/app/cli.js hook pre-tool',
            },
          ],
        },
      ],
    });
  });

  it('重复安装幂等（changed=false，不再写盘）', async () => {
    const filePath = await seed(codeislandHooks);
    await installAgyHook({ hooksJsonPath: filePath, cliDistPath: '/x/dist/app/cli.js' });
    const before = await readFile(filePath, 'utf8');

    const again = await installAgyHook({
      hooksJsonPath: filePath,
      cliDistPath: '/x/dist/app/cli.js',
    });
    expect(again.changed).toBe(false);
    expect(await readFile(filePath, 'utf8')).toBe(before);
  });

  it('--uninstall 只删 "agent-pulse"，其它键完好', async () => {
    const filePath = await seed(codeislandHooks);
    await installAgyHook({ hooksJsonPath: filePath, cliDistPath: '/x/dist/app/cli.js' });

    const result = await installAgyHook({
      hooksJsonPath: filePath,
      cliDistPath: '/x/dist/app/cli.js',
      uninstall: true,
    });
    expect(result).toMatchObject({ installed: false, changed: true });

    const written = JSON.parse(await readFile(filePath, 'utf8')) as Record<string, unknown>;
    expect(Object.keys(written)).toEqual(['codeisland']);
    expect(written.codeisland).toEqual(codeislandHooks);
  });

  it('未安装时 --uninstall 是 no-op（文件不存在也不报错）', async () => {
    const dir = await tempDir();
    const filePath = path.join(dir, 'hooks.json');

    const result = await installAgyHook({ hooksJsonPath: filePath, uninstall: true });
    expect(result.changed).toBe(false);
    await expect(readFile(filePath, 'utf8')).rejects.toThrow();

    const seeded = await seed(codeislandHooks);
    const noop = await installAgyHook({ hooksJsonPath: seeded, uninstall: true });
    expect(noop.changed).toBe(false);
    expect(JSON.parse(await readFile(seeded, 'utf8'))).toEqual({ codeisland: codeislandHooks });
  });

  it('文件不存在时安装会创建目录与文件', async () => {
    const dir = await tempDir();
    const filePath = path.join(dir, 'nested', 'config', 'hooks.json');
    const result = await installAgyHook({
      hooksJsonPath: filePath,
      cliDistPath: '/x/dist/app/cli.js',
    });
    expect(result.changed).toBe(true);
    const written = JSON.parse(await readFile(filePath, 'utf8')) as Record<string, unknown>;
    expect(Object.keys(written)).toEqual(['agent-pulse']);
  });

  it('非法 JSON 直接报错并且不破坏原文件', async () => {
    const dir = await tempDir();
    const filePath = path.join(dir, 'hooks.json');
    const broken = '{ "codeisland": [ this is not json ';
    await writeFile(filePath, broken, 'utf8');

    await expect(
      installAgyHook({ hooksJsonPath: filePath, cliDistPath: '/x/dist/app/cli.js' }),
    ).rejects.toThrow(/无法解析/);
    expect(await readFile(filePath, 'utf8')).toBe(broken);
  });

  it('路径含空格时给命令加引号', async () => {
    const filePath = await seed({});
    const result = await installAgyHook({
      hooksJsonPath: filePath,
      cliDistPath: '/Users/me/My Repo/dist/app/cli.js',
    });
    expect(result.hookCommand).toBe('node "/Users/me/My Repo/dist/app/cli.js" hook pre-tool');
    const written = JSON.parse(await readFile(filePath, 'utf8')) as {
      'agent-pulse': { PreToolUse: { hooks: { command: string }[] }[] };
    };
    expect(written['agent-pulse'].PreToolUse[0]?.hooks[0]?.command).toBe(
      'node "/Users/me/My Repo/dist/app/cli.js" hook pre-tool',
    );
  });
});

// ============================================================================
// 8. 目录创建兜底（mkdir 在原子写内部被调用，这里只做一次显式回归）
// ============================================================================

describe('installAgyHook 原子写', () => {
  it('残留 .tmp 文件不会污染目录（写成功后只剩 hooks.json）', async () => {
    const dir = await tempDir();
    const filePath = path.join(dir, 'hooks.json');
    await mkdir(dir, { recursive: true });
    await installAgyHook({ hooksJsonPath: filePath, cliDistPath: '/x/dist/app/cli.js' });
    const { readdir } = await import('node:fs/promises');
    expect(await readdir(dir)).toEqual(['hooks.json']);
  });
});
