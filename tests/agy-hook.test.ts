import { symlinkSync } from 'node:fs';
import { lstat, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import type { Server, Socket } from 'node:net';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import type { AgentPulsePolicy } from '@agentpulse/policy';

import {
  enqueueHeadlessSteeringSync,
  isAgyIslandQuestionReplyEnabledSync,
  persistGuardConfigFieldsSync,
} from '../src/adapters/headless-steering/fs-steering-store.js';
import { UnixSocketClient, UnixSocketServer } from '../src/adapters/ipc/index.js';
import { FsHandbookStore } from '../src/adapters/managed-artifacts/fs-handbook-store.js';
import {
  AGY_CODE_RULE_PRE_TOOL_MATCHER,
  AGY_FILE_HINT_POST_TOOL_MATCHER,
  HOOK_MATCHER,
  buildHookCommand,
  defaultCliDistPath,
  extractQuestions,
  formatAnswersReason,
  handleAgyPreInvocation,
  handleAgyPreToolUse,
  installAgyHook,
  isAgyHookInstalled,
  isDangerousCommand,
  sendInteractionRequest,
} from '../src/app/agy-hook.js';
import { buildVigilHookCommand, parseJsoncObject } from '../src/app/config-file-editor.js';
import { LiveDaemon } from '../src/app/live-daemon.js';
import { SessionEngine, resolveWaveSteeringCapabilities } from '../src/domain/index.js';
import type {
  InteractionQuestionItem,
  InteractionRequest,
  InteractionResponse,
  IpcServerMessage,
  LiveIngestionPort,
  SemanticDiagnoserPort,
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

const CONFIRM_POLICY: AgentPulsePolicy = {
  version: 1,
  commandGuards: [
    {
      id: 'guard-danger',
      pattern: '\\b(?:rm\\s+-rf|sudo|git\\s+push|mkfs|kill\\s+-9)\\b',
      action: 'confirm',
      reason: '高危终端命令需要门禁确认',
    },
    {
      id: 'block-pkill-9',
      pattern: '\\bpkill\\s+-9\\b',
      action: 'deny',
      reason: '禁止使用 pkill -9',
    },
  ],
  codeRules: [],
  deliveryContracts: [],
};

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

  it('不误拦本地脚本 heredoc JSON 负载，同时严格拦截代码执行型 heredoc 与命令替换', () => {
    const safeScriptData = [
      "cd /tmp/ws && python3 scripts/flow_save.py task-1 - <<'EOF'",
      '{"flow_notes": "真跑须 rm -rf node_modules/@types/minimatch"}',
      'EOF',
    ].join('\n');
    expect(isDangerousCommand(safeScriptData)).toBe(false);

    const execPayloads = [
      "bash <<'EOF'\nrm -rf /var/tmp/x\nEOF",
      "python3 - <<'EOF'\nrm -rf /var/tmp/x\nEOF",
      "cd /tmp && bash <<'EOF'\nrm -rf /var/tmp/x\nEOF",
      'echo "$(rm -rf /var/tmp/x)"',
    ];
    for (const cmd of execPayloads) {
      expect(isDangerousCommand(cmd), cmd).toBe(true);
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
    expect(text).toContain('用户已在 Vigil 灵动岛直接回答了以下问题');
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
// 3. handleAgyPreToolUse：未命中拦截时返回 ask 交回宿主原生权限引擎
// ============================================================================

describe('handleAgyPreToolUse 退回原生权限（ask）', () => {
  it('非 ask_question / run_command 的工具 0ms 返回 ask（不连 socket，也不静默 bypass 原生确认）', async () => {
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
      expect(decision).toEqual({ decision: 'ask' });
    }
    expect(called).toBe(0);
  });

  it('普通 run_command 不进确认通道，返回 ask 交由 AGY 原生策略处理', async () => {
    let called = 0;
    const emptyDir = await tempDir();
    const deps = {
      cwd: emptyDir,
      globalPolicyPath: path.join(emptyDir, 'missing-global-rules.json'),
      requestInteraction: async (): Promise<InteractionResponse> => {
        called += 1;
        return { requestId: 'x', action: 'deny' };
      },
    };
    for (const command of ['npm test', 'git status', 'hc run 3', 'ls -la']) {
      await expect(handleAgyPreToolUse(commandPayload(command), deps)).resolves.toEqual({
        decision: 'ask',
      });
    }
    expect(called).toBe(0);
  });

  it('未命中 rules.json 显式红线且默认关闭内置高危拦截时，高危命令也 0ms 返回 ask 交回 AGY 原生确认框且绝不连 socket', async () => {
    let called = 0;
    const emptyDir = await tempDir();
    const deps = {
      cwd: emptyDir,
      globalPolicyPath: path.join(emptyDir, 'missing-global-rules.json'),
      guardConfigPath: path.join(emptyDir, 'missing-guard-config.json'),
      requestInteraction: async (): Promise<InteractionResponse> => {
        called += 1;
        return { requestId: 'x', action: 'deny' };
      },
    };
    for (const command of [
      'rm -rf /tmp/build',
      'rm -rf "$(dirname "$TMPDB")"',
      'sudo reboot',
      'git push --force origin main',
    ]) {
      await expect(handleAgyPreToolUse(commandPayload(command), deps)).resolves.toEqual({
        decision: 'ask',
      });
    }
    expect(called).toBe(0);
  });

  it('payload 畸形（null / 字符串 / 缺字段）一律安全退回 ask', async () => {
    await expect(handleAgyPreToolUse(null)).resolves.toEqual({ decision: 'ask' });
    await expect(handleAgyPreToolUse('not-json-ish')).resolves.toEqual({ decision: 'ask' });
    await expect(handleAgyPreToolUse({})).resolves.toEqual({ decision: 'ask' });
    await expect(handleAgyPreToolUse({ toolCall: {} })).resolves.toEqual({ decision: 'ask' });
  });
});

// ============================================================================
// 4. handleAgyPreToolUse：显式 commandGuards 门禁通道
// ============================================================================

describe('handleAgyPreToolUse 显式 commandGuards 门禁确认', () => {
  it('action=deny → 直接拦截，不发起灵动岛交互', async () => {
    let called = 0;
    const decision = await handleAgyPreToolUse(commandPayload('pkill -9 node'), {
      cwd: '/work/demo',
      policy: CONFIRM_POLICY,
      requestInteraction: async () => {
        called += 1;
        return { requestId: 'x', action: 'allow' };
      },
    });
    expect(decision).toEqual({
      decision: 'deny',
      reason: '【仓库安全拦截】禁止使用 pkill -9',
    });
    expect(called).toBe(0);
  });

  it('allow → 放行，并带上正确的请求字段', async () => {
    const seen: InteractionRequest[] = [];
    const decision = await handleAgyPreToolUse(commandPayload('rm -rf /tmp/build'), {
      sessionId: 'sess-agy-1',
      cwd: '/work/demo',
      policy: CONFIRM_POLICY,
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
    expect(request.reason).toBe('【仓库安全确认】高危终端命令需要门禁确认');
    expect(request.sessionId).toBe('sess-agy-1');
    expect(request.cwd).toBe('/work/demo');
    expect(request.projectName).toBe('demo');
    expect(request.createdAt).toBe(1_700_000_000_000);
    expect(request.expiresAt).toBe(0);
  });

  it('deny → 拒绝并透传用户理由；缺理由时用默认中文文案', async () => {
    const denied = await handleAgyPreToolUse(commandPayload('sudo reboot'), {
      policy: CONFIRM_POLICY,
      requestInteraction: async (request) => ({
        requestId: request.requestId,
        action: 'deny',
        reason: '生产机器不许重启',
      }),
    });
    expect(denied).toEqual({ decision: 'deny', reason: '生产机器不许重启' });

    const deniedDefault = await handleAgyPreToolUse(commandPayload('sudo reboot'), {
      policy: CONFIRM_POLICY,
      requestInteraction: async (request) => ({
        requestId: request.requestId,
        action: 'deny',
      }),
    });
    expect(deniedDefault).toEqual({
      decision: 'deny',
      reason: '用户在 Vigil 灵动岛拒绝了该命令执行',
    });
  });

  it('fallback_native → ask（交回 AGY 原生确认框）', async () => {
    const decision = await handleAgyPreToolUse(commandPayload('git push --force origin main'), {
      policy: CONFIRM_POLICY,
      requestInteraction: async (request) => ({
        requestId: request.requestId,
        action: 'fallback_native',
      }),
    });
    expect(decision).toEqual({ decision: 'ask' });
  });

  it('socket 请求抛异常 → 降级为 ask，绝不卡死 AGY', async () => {
    const decision = await handleAgyPreToolUse(commandPayload('mkfs.ext4 /dev/sda1'), {
      policy: CONFIRM_POLICY,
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
        policy: CONFIRM_POLICY,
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
        policy: CONFIRM_POLICY,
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
        policy: CONFIRM_POLICY,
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
        policy: CONFIRM_POLICY,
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
    const decision = await handleAgyPreToolUse(commandPayload('rm -rf /'), {
      socketPath,
      policy: CONFIRM_POLICY,
    });
    expect(decision).toEqual({ decision: 'ask' });
    expect(Date.now() - startedAt).toBeLessThan(2000);
  });

  it('真实 Unix socket 往返命中显式门禁规则并返回决策', async () => {
    const socketPath = await tempSocketPath();
    const fake = await startRawInteractionServer(socketPath, (request) => ({
      requestId: request.requestId,
      action: 'deny',
      reason: '真实 socket 拒绝',
    }));
    const decision = await handleAgyPreToolUse(commandPayload('rm -rf /tmp/build'), {
      socketPath,
      cwd: '/work/demo',
      policy: CONFIRM_POLICY,
    });
    expect(decision).toEqual({ decision: 'deny', reason: '真实 socket 拒绝' });
    expect(fake.requests).toHaveLength(1);
    expect(fake.requests[0]?.reason).toBe('【仓库安全确认】高危终端命令需要门禁确认');
  });

  it('命中命令工具名别名（runCommand / run-command / run_terminal_cmd）同样拦截', async () => {
    for (const alias of ['runCommand', 'run-command', 'run_terminal_cmd']) {
      const seen: InteractionRequest[] = [];
      const decision = await handleAgyPreToolUse(commandPayload('rm -rf /tmp/alias', alias), {
        cwd: '/work/demo',
        policy: CONFIRM_POLICY,
        requestInteraction: async (request) => {
          seen.push(request);
          return { requestId: request.requestId, action: 'always_allow' };
        },
      });
      expect(decision).toEqual({ decision: 'allow' });
      expect(seen).toHaveLength(1);
      expect(seen[0]?.toolName).toBe(alias);
    }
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
          expect(request.expiresAt).toBe(0);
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

  it('deny → 直接拒绝并透传理由；缺理由时用默认中文文案', async () => {
    const withReason = await handleAgyPreToolUse(
      questionPayload([{ question: '继续？', options: ['是', '否'] }]),
      {
        requestInteraction: async (request) => ({
          requestId: request.requestId,
          action: 'deny',
          reason: '用户取消了本次操作',
        }),
      },
    );
    expect(withReason).toEqual({ decision: 'deny', reason: '用户取消了本次操作' });

    const defaultReason = await handleAgyPreToolUse(
      questionPayload([{ question: '继续？', options: ['是', '否'] }]),
      {
        requestInteraction: async (request) => ({
          requestId: request.requestId,
          action: 'deny',
        }),
      },
    );
    expect(defaultReason).toEqual({
      decision: 'deny',
      reason: '用户在 Vigil 灵动岛拒绝了该提问',
    });
  });

  it('answer 但答案为空 → allow（放行交回 AGY 原生问答弹窗，避免 ask 触发 permission check 冲突）', async () => {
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

  it('socket 请求抛异常 → allow（绝不卡住 AGY 或误触发 permission check）', async () => {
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

  it('支持问答工具名别名（askQuestion / ask-question）', async () => {
    for (const alias of ['askQuestion', 'ask-question']) {
      const decision = await handleAgyPreToolUse(
        {
          toolCall: {
            name: alias,
            args: { questions: [{ question: '确认继续？', options: ['是'] }] },
          },
        },
        {
          requestInteraction: async (request) => ({
            requestId: request.requestId,
            action: 'answer',
            answers: [{ questionIndex: 0, selectedOptions: ['是'] }],
          }),
        },
      );
      expect(decision.decision).toBe('deny');
      if (decision.decision !== 'deny') throw new Error('unreachable');
      expect(decision.reason).toContain('   回答：是');
    }
  });

  it('deps.agyIslandQuestionReplyEnabled: false → 0ms 直接 allow 且绝不触发 requestor', async () => {
    let called = 0;
    const decision = await handleAgyPreToolUse(
      questionPayload([{ question: '选择发布方式？', options: ['灰度', '全量'] }]),
      {
        agyIslandQuestionReplyEnabled: false,
        requestInteraction: async () => {
          called += 1;
          return {
            requestId: 'unexpected',
            action: 'deny',
            reason: '不应被调用',
          };
        },
      },
    );
    expect(decision).toEqual({ decision: 'allow' });
    expect(called).toBe(0);
  });

  it('隔离 guard-config.json 写入 agyIslandQuestionReplyEnabled: false 后直接 allow，改回 true 后恢复灵动岛问答', async () => {
    const dir = await tempDir();
    const guardConfigPath = path.join(dir, 'guard-config.json');
    let called = 0;
    const requestInteraction = async (request: InteractionRequest): Promise<InteractionResponse> => {
      called += 1;
      return {
        requestId: request.requestId,
        action: 'answer',
        answers: [{ questionIndex: 0, selectedOptions: ['预发'] }],
      };
    };

    // 1. 默认缺省 guard-config.json 时保持开启（走灵动岛问答）
    expect(isAgyIslandQuestionReplyEnabledSync(undefined, guardConfigPath)).toBe(true);

    // 2. 写入 false：0ms 放行，不触发 requestor
    persistGuardConfigFieldsSync({ agyIslandQuestionReplyEnabled: false }, undefined, guardConfigPath);
    expect(isAgyIslandQuestionReplyEnabledSync(undefined, guardConfigPath)).toBe(false);

    const allowDecision = await handleAgyPreToolUse(
      questionPayload([{ question: '选择环境？', options: ['预发', '生产'] }]),
      { guardConfigPath, requestInteraction },
    );
    expect(allowDecision).toEqual({ decision: 'allow' });
    expect(called).toBe(0);

    // 3. 改回 true：恢复灵动岛问答（deny + reason）
    persistGuardConfigFieldsSync({ agyIslandQuestionReplyEnabled: true }, undefined, guardConfigPath);
    expect(isAgyIslandQuestionReplyEnabledSync(undefined, guardConfigPath)).toBe(true);

    const denyDecision = await handleAgyPreToolUse(
      questionPayload([{ question: '选择环境？', options: ['预发', '生产'] }]),
      { guardConfigPath, requestInteraction },
    );
    expect(denyDecision.decision).toBe('deny');
    if (denyDecision.decision !== 'deny') throw new Error('unreachable');
    expect(denyDecision.reason).toContain('   回答：预发');
    expect(called).toBe(1);
  });

  it('IPC runtime_guardrail_config 单独下发 agyIslandQuestionReplyEnabled: false 持久化到隔离 guard-config.json 并返回 ack', async () => {
    const dir = await tempDir();
    const socketPath = path.join(dir, 'daemon.sock');
    const guardConfigPath = path.join(dir, 'guard-config.json');

    const noopIngestion: LiveIngestionPort = {
      start: async () => undefined,
      stop: async () => undefined,
    };
    const noopDiagnoser: SemanticDiagnoserPort = {
      name: 'noop',
      diagnose: async () => {
        throw new Error('unused');
      },
    };

    const server = new UnixSocketServer({ socketPath });
    const daemon = new LiveDaemon({
      ingestion: noopIngestion,
      ipc: server,
      diagnoser: noopDiagnoser,
      createEngine: () => new SessionEngine(),
      enableCodexAppServer: false,
      runtimeStateStore: null,
      homeDir: dir,
      guardConfigPath,
    });
    await daemon.start();
    const client = new UnixSocketClient({ socketPath, reconnect: false });
    const received: IpcServerMessage[] = [];
    client.onMessage((msg) => received.push(msg));
    await client.connect();

    try {
      client.send({
        type: 'runtime_guardrail_config',
        agyIslandQuestionReplyEnabled: false,
      });

      const deadline = Date.now() + 3000;
      while (
        !received.some(
          (m) => m.type === 'ack' && m.requestType === 'runtime_guardrail_config' && m.ok,
        )
      ) {
        if (Date.now() > deadline) {
          throw new Error('timeout waiting for runtime_guardrail_config ack');
        }
        await new Promise((r) => setTimeout(r, 15));
      }

      expect(isAgyIslandQuestionReplyEnabledSync(dir, guardConfigPath)).toBe(false);
      const raw = JSON.parse(await readFile(guardConfigPath, 'utf8')) as {
        agyIslandQuestionReplyEnabled?: unknown;
      };
      expect(raw.agyIslandQuestionReplyEnabled).toBe(false);
    } finally {
      await client.close();
      await daemon.stop();
    }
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

  it('timeoutMs <= 0 时不挂客户端超时定时器，等待服务端响应正常返回', async () => {
    const socketPath = await tempSocketPath();
    await startRawInteractionServer(socketPath, (request) => ({
      requestId: request.requestId,
      action: 'allow',
    }));

    const response = await sendInteractionRequest(
      socketPath,
      makeRequest({ expiresAt: 0 }),
      0,
    );
    expect(response.action).toBe('allow');
    expect(response.requestId).toBe('req-fixed-1');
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

  it('HOOK_MATCHER 覆盖全部问答与命令工具别名', () => {
    expect(HOOK_MATCHER).toBe(
      'ask_question|askQuestion|ask-question|run_command|runCommand|run-command|run_terminal_cmd|Bash|bash|Shell|shell',
    );
    const regex = new RegExp(`^(?:${HOOK_MATCHER})$`);
    for (const tool of [
      'ask_question',
      'askQuestion',
      'ask-question',
      'run_command',
      'runCommand',
      'run-command',
      'run_terminal_cmd',
      'Bash',
      'bash',
      'Shell',
      'shell',
    ]) {
      expect(regex.test(tool), tool).toBe(true);
    }
    expect(regex.test('read_file')).toBe(false);
  });

  it('buildHookCommand 固化绝对 node 路径，并安全转义含空格路径', () => {
    expect(buildHookCommand('/opt/agent-pulse/dist/app/cli.js')).toBe(
      buildVigilHookCommand('/opt/agent-pulse/dist/app/cli.js', 'hook pre-tool'),
    );
    expect(buildHookCommand('/opt/agent-pulse/dist/app/cli.js', '/opt/homebrew/bin/node')).toBe(
      '/opt/homebrew/bin/node /opt/agent-pulse/dist/app/cli.js hook pre-tool',
    );
    expect(
      buildHookCommand('/Users/me/My Repo/dist/app/cli.js', '/Users/me/My Node/node'),
    ).toBe('"/Users/me/My Node/node" "/Users/me/My Repo/dist/app/cli.js" hook pre-tool');
  });

  it('安装只新增 "agent-pulse"，"codeisland" 原样保留，且固化绝对 node 路径与扩展 matcher', async () => {
    const filePath = await seed(codeislandHooks);
    const result = await installAgyHook({
      hooksJsonPath: filePath,
      cliDistPath: '/opt/agent-pulse/dist/app/cli.js',
      nodeExecutable: '/opt/homebrew/bin/node',
    });

    expect(result.installed).toBe(true);
    expect(result.changed).toBe(true);
    expect(result.hookCommand).toBe(
      '/opt/homebrew/bin/node /opt/agent-pulse/dist/app/cli.js hook pre-tool',
    );

    const written = JSON.parse(await readFile(filePath, 'utf8')) as Record<string, unknown>;
    expect(written.codeisland).toEqual(codeislandHooks);
    expect(written['agent-pulse']).toEqual({
      PreToolUse: [
        {
          matcher: HOOK_MATCHER,
          hooks: [
            {
              type: 'command',
              timeout: 86400,
              command: '/opt/homebrew/bin/node /opt/agent-pulse/dist/app/cli.js hook pre-tool',
            },
          ],
        },
        {
          matcher: AGY_CODE_RULE_PRE_TOOL_MATCHER,
          hooks: [
            {
              type: 'command',
              timeout: 86400,
              command: '/opt/homebrew/bin/node /opt/agent-pulse/dist/app/cli.js hook pre-tool',
            },
          ],
        },
      ],
      PostToolUse: [
        {
          matcher: AGY_FILE_HINT_POST_TOOL_MATCHER,
          hooks: [
            {
              type: 'command',
              timeout: 5,
              command: '/opt/homebrew/bin/node /opt/agent-pulse/dist/app/cli.js hook agy-post-tool',
            },
          ],
        },
      ],
      PreInvocation: [
        {
          type: 'command',
          timeout: 5,
          command: '/opt/homebrew/bin/node /opt/agent-pulse/dist/app/cli.js hook agy-pre-invocation',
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
      nodeExecutable: '/Users/me/My Node/node',
    });
    expect(result.hookCommand).toBe(
      '"/Users/me/My Node/node" "/Users/me/My Repo/dist/app/cli.js" hook pre-tool',
    );
    const written = JSON.parse(await readFile(filePath, 'utf8')) as {
      'agent-pulse': { PreToolUse: { hooks: { command: string }[] }[] };
    };
    expect(written['agent-pulse'].PreToolUse[0]?.hooks[0]?.command).toBe(
      '"/Users/me/My Node/node" "/Users/me/My Repo/dist/app/cli.js" hook pre-tool',
    );
  });

  it('JSONC 注释与尾逗号在安装和卸载后完整保留', async () => {
    const dir = await tempDir();
    const filePath = path.join(dir, 'hooks.json');
    const jsonc = `{
  // 用户手写行注释
  "codeisland": {
    /* 块注释保留 */
    "Stop": [
      {
        "type": "command",
        "command": "/Users/me/.codeisland/bridge",
      },
    ],
  },
}
`;
    await writeFile(filePath, jsonc, 'utf8');

    const installed = await installAgyHook({
      hooksJsonPath: filePath,
      cliDistPath: '/opt/agent-pulse/dist/app/cli.js',
      nodeExecutable: '/opt/homebrew/bin/node',
    });
    expect(installed.changed).toBe(true);
    expect(isAgyHookInstalled({ hooksJsonPath: filePath })).toBe(true);

    const afterInstall = await readFile(filePath, 'utf8');
    expect(afterInstall).toContain('// 用户手写行注释');
    expect(afterInstall).toContain('/* 块注释保留 */');
    expect(parseJsoncObject(afterInstall).codeisland).toEqual({
      Stop: [{ type: 'command', command: '/Users/me/.codeisland/bridge' }],
    });

    const uninstalled = await installAgyHook({
      hooksJsonPath: filePath,
      uninstall: true,
    });
    expect(uninstalled.changed).toBe(true);
    expect(isAgyHookInstalled({ hooksJsonPath: filePath })).toBe(false);

    const afterUninstall = await readFile(filePath, 'utf8');
    expect(afterUninstall).toContain('// 用户手写行注释');
    expect(afterUninstall).toContain('/* 块注释保留 */');
    expect(parseJsoncObject(afterUninstall)['agent-pulse']).toBeUndefined();
  });

  it('穿透 symlink 写入真实目标文件，绝不破坏 dotfiles 软链接', async () => {
    const dir = await tempDir();
    const realFile = path.join(dir, 'dotfiles-hooks.json');
    const linkFile = path.join(dir, 'hooks.json');
    await writeFile(realFile, '{\n  // dotfiles 注释\n  "codeisland": {}\n}\n', 'utf8');
    await symlink(realFile, linkFile);

    await installAgyHook({
      hooksJsonPath: linkFile,
      cliDistPath: '/opt/agent-pulse/dist/app/cli.js',
      nodeExecutable: '/opt/homebrew/bin/node',
    });

    const linkStats = await lstat(linkFile);
    expect(linkStats.isSymbolicLink()).toBe(true);
    const realContent = await readFile(realFile, 'utf8');
    expect(realContent).toContain('// dotfiles 注释');
    expect(parseJsoncObject(realContent)['agent-pulse']).toBeDefined();
    expect(isAgyHookInstalled({ hooksJsonPath: linkFile })).toBe(true);

    await installAgyHook({
      hooksJsonPath: linkFile,
      uninstall: true,
    });
    expect((await lstat(linkFile)).isSymbolicLink()).toBe(true);
    expect(isAgyHookInstalled({ hooksJsonPath: linkFile })).toBe(false);
  });

  it('isAgyHookInstalled 要求完整现代条目，旧版仅 PreToolUse 返回 false，升级后返回 true', async () => {
    const dir = await tempDir();

    const missingPath = path.join(dir, 'missing.json');
    expect(isAgyHookInstalled({ hooksJsonPath: missingPath })).toBe(false);

    // 仅含旧版 PreToolUse -> 必须判为 false 以触发升级
    const legacyPath = path.join(dir, 'legacy-hooks.json');
    await writeFile(
      legacyPath,
      JSON.stringify({
        'context-compact-reminder': { enabled: true },
        'agent-pulse': {
          PreToolUse: [
            {
              matcher: 'ask_question|run_command',
              hooks: [{ type: 'command', command: 'node /opt/cli.js hook pre-tool' }],
            },
          ],
        },
      }),
      'utf8',
    );
    expect(isAgyHookInstalled({ hooksJsonPath: legacyPath })).toBe(false);

    // 缺失 replace_file_content/write_to_file 或缺失 run_command 的半旧版 -> 也返回 false
    const halfUpdatedPath = path.join(dir, 'half-updated-hooks.json');
    await writeFile(
      halfUpdatedPath,
      JSON.stringify({
        'agent-pulse': {
          PreToolUse: [
            {
              matcher: HOOK_MATCHER,
              hooks: [{ type: 'command', command: 'node /opt/cli.js hook pre-tool' }],
            },
            {
              matcher: 'edit_file|write_file|mcp_agy-fast_fast_apply_edits',
              hooks: [{ type: 'command', command: 'node /opt/cli.js hook pre-tool' }],
            },
          ],
          PostToolUse: [
            {
              matcher: 'read_file|view_file|edit_file|write_file',
              hooks: [{ type: 'command', command: 'node /opt/cli.js hook agy-post-tool' }],
            },
          ],
          PreInvocation: [{ type: 'command', command: 'node /opt/cli.js hook agy-pre-invocation' }],
        },
      }),
      'utf8',
    );
    expect(isAgyHookInstalled({ hooksJsonPath: halfUpdatedPath })).toBe(false);

    // 完整现代版（兼容裸 node 与绝对路径 node）-> 返回 true
    const modernBarePath = path.join(dir, 'modern-bare-hooks.json');
    await writeFile(
      modernBarePath,
      JSON.stringify({
        'agent-pulse': {
          PreToolUse: [
            {
              matcher: HOOK_MATCHER,
              hooks: [{ type: 'command', command: 'node /opt/cli.js hook pre-tool' }],
            },
            {
              matcher: AGY_CODE_RULE_PRE_TOOL_MATCHER,
              hooks: [{ type: 'command', command: 'node /opt/cli.js hook pre-tool' }],
            },
          ],
          PostToolUse: [
            {
              matcher: AGY_FILE_HINT_POST_TOOL_MATCHER,
              hooks: [{ type: 'command', command: 'node /opt/cli.js hook agy-post-tool' }],
            },
          ],
          PreInvocation: [{ type: 'command', command: 'node /opt/cli.js hook agy-pre-invocation' }],
        },
      }),
      'utf8',
    );
    expect(isAgyHookInstalled({ hooksJsonPath: modernBarePath })).toBe(true);

    const absPath = path.join(dir, 'abs-hooks.json');
    await writeFile(
      absPath,
      JSON.stringify({
        'agent-pulse': {
          PreToolUse: [
            {
              matcher: HOOK_MATCHER,
              hooks: [
                {
                  type: 'command',
                  command: '/opt/homebrew/bin/node "/Users/me/My Repo/cli.js" hook pre-tool',
                },
              ],
            },
            {
              matcher: AGY_CODE_RULE_PRE_TOOL_MATCHER,
              hooks: [
                {
                  type: 'command',
                  command: '/opt/homebrew/bin/node "/Users/me/My Repo/cli.js" hook pre-tool',
                },
              ],
            },
          ],
          PostToolUse: [
            {
              matcher: AGY_FILE_HINT_POST_TOOL_MATCHER,
              hooks: [
                {
                  type: 'command',
                  command: '/opt/homebrew/bin/node "/Users/me/My Repo/cli.js" hook agy-post-tool',
                },
              ],
            },
          ],
          PreInvocation: [
            {
              type: 'command',
              command:
                '/opt/homebrew/bin/node "/Users/me/My Repo/cli.js" hook agy-pre-invocation',
            },
          ],
        },
      }),
      'utf8',
    );
    expect(isAgyHookInstalled({ hooksJsonPath: absPath })).toBe(true);

    // 旧版文件修改 PreToolUse 若显式配置了 5s 短超时，必须判为 false 以触发升级到 86400s
    const shortTimeoutFilePreToolPath = path.join(dir, 'short-timeout-file-pretool-hooks.json');
    await writeFile(
      shortTimeoutFilePreToolPath,
      JSON.stringify({
        'agent-pulse': {
          PreToolUse: [
            {
              matcher: HOOK_MATCHER,
              hooks: [{ type: 'command', timeout: 86400, command: 'node /opt/cli.js hook pre-tool' }],
            },
            {
              matcher: AGY_CODE_RULE_PRE_TOOL_MATCHER,
              hooks: [{ type: 'command', timeout: 5, command: 'node /opt/cli.js hook pre-tool' }],
            },
          ],
          PostToolUse: [
            {
              matcher: AGY_FILE_HINT_POST_TOOL_MATCHER,
              hooks: [{ type: 'command', timeout: 5, command: 'node /opt/cli.js hook agy-post-tool' }],
            },
          ],
          PreInvocation: [
            { type: 'command', timeout: 5, command: 'node /opt/cli.js hook agy-pre-invocation' },
          ],
        },
      }),
      'utf8',
    );
    expect(isAgyHookInstalled({ hooksJsonPath: shortTimeoutFilePreToolPath })).toBe(false);
    await installAgyHook({
      hooksJsonPath: shortTimeoutFilePreToolPath,
      cliDistPath: '/opt/cli.js',
    });
    expect(isAgyHookInstalled({ hooksJsonPath: shortTimeoutFilePreToolPath })).toBe(true);

    const unrelatedPath = path.join(dir, 'unrelated-hooks.json');
    await writeFile(
      unrelatedPath,
      JSON.stringify({
        'agent-pulse': {
          PreToolUse: [{ hooks: [{ type: 'command', command: 'python3 other.py' }] }],
        },
      }),
      'utf8',
    );
    expect(isAgyHookInstalled({ hooksJsonPath: unrelatedPath })).toBe(false);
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

// ============================================================================
// 9. BypassSandbox: true 去重（避免 Vigil confirm 卡片 + AGY 原生 GUI 双重弹窗）
// ============================================================================

describe('handleAgyPreToolUse BypassSandbox 去重', () => {
  const isolatedSocketPath = path.join(os.tmpdir(), 'agentpulse-agy-bypass-isolated.sock');

  it('BypassSandbox: true 命中 confirm 规则时直接退回 ask 交由 AGY 单次确认，不弹灵动岛卡片', async () => {
    let called = 0;
    const decision = await handleAgyPreToolUse(
      {
        tool_name: 'run_command',
        tool_input: {
          CommandLine: 'git push origin main',
          BypassSandbox: true,
        },
        cwd: '/Users/dev/agentBuild',
      },
      {
        socketPath: isolatedSocketPath,
        sendBeacon: () => undefined,
        policy: CONFIRM_POLICY,
        requestInteraction: async () => {
          called += 1;
          return { action: 'allow' };
        },
      },
    );

    expect(decision).toEqual({ decision: 'ask' });
    expect(called).toBe(0);
  });

  it('BypassSandbox: true 命中 deny 规则时仍照常前置秒拒，不放给 AGY 原生弹窗', async () => {
    let called = 0;
    const decision = await handleAgyPreToolUse(
      {
        tool_name: 'run_command',
        tool_input: {
          CommandLine: 'pkill -9 Vigil',
          BypassSandbox: true,
        },
        cwd: '/Users/dev/agentBuild',
      },
      {
        socketPath: isolatedSocketPath,
        sendBeacon: () => undefined,
        policy: CONFIRM_POLICY,
        requestInteraction: async () => {
          called += 1;
          return { action: 'allow' };
        },
      },
    );

    expect(decision.decision).toBe('deny');
    expect(decision.reason).toBe('【仓库安全拦截】禁止使用 pkill -9');
    expect(decision.reason).not.toContain('block-pkill-9');
    expect(called).toBe(0);
  });

  it('BypassSandbox 为 false 或未传时，confirm 规则仍正常弹 Vigil 灵动岛卡片', async () => {
    let called = 0;
    const decision = await handleAgyPreToolUse(
      {
        tool_name: 'run_command',
        tool_input: {
          CommandLine: 'git push origin main',
          BypassSandbox: false,
        },
        cwd: '/Users/dev/agentBuild',
      },
      {
        socketPath: isolatedSocketPath,
        sendBeacon: () => undefined,
        policy: CONFIRM_POLICY,
        requestInteraction: async () => {
          called += 1;
          return { action: 'allow' };
        },
      },
    );

    expect(decision).toEqual({ decision: 'allow' });
    expect(called).toBe(1);
  });

  it('BypassSandbox: true 且开启内置高危拦截时同样退回 ask，避免双重弹窗，并透传安全快照 beacon', async () => {
    let called = 0;
    const sentBeacons: unknown[] = [];
    const decision = await handleAgyPreToolUse(
      {
        tool_name: 'run_command',
        tool_input: {
          CommandLine: 'rm -rf /tmp/demo-build',
          BypassSandbox: true,
        },
        cwd: '/Users/dev/agentBuild',
      },
      {
        policy: { version: 1, commandGuards: [], codeRules: [], deliveryContracts: [] },
        dangerousCommandGuardEnabled: true,
        sendBeacon: (event) => {
          sentBeacons.push(event);
        },
        requestInteraction: async () => {
          called += 1;
          return { action: 'allow' };
        },
      },
    );

    expect(decision).toEqual({ decision: 'ask' });
    expect(called).toBe(0);
    expect(sentBeacons).toHaveLength(1);
    expect(sentBeacons[0]).toMatchObject({
      kind: 'tool_start',
      requiresSafetyCheckpoint: true,
    });
  });
});

// ============================================================================
// 10. handleAgyPreToolUse：Antigravity 写文件工具 codeRules 硬拦截
// ============================================================================

describe('handleAgyPreToolUse 写文件工具 codeRules 硬拦截', () => {
  const JAVA_CATCH_LOG_WARN_POLICY: AgentPulsePolicy = {
    version: 1,
    commandGuards: [],
    deliveryContracts: [],
    codeRules: [
      {
        id: 'java-catch-no-log-warn',
        files: ['**/*.java'],
        forbidPattern: 'catch\\s*\\([^)]*\\)[^{]*\\{[^}]*\\blog\\.warn\\s*\\(',
        severity: 'red',
        reason: 'Java catch 块禁止使用 log.warn 吞掉或降级异常',
        fixHint: '请改用 log.error("...", e) 完整记录异常堆栈。',
      },
    ],
  };

  it('AGY_CODE_RULE_PRE_TOOL_MATCHER 覆盖 edit_file / write_file / replace_file_content / write_to_file / mcp_agy-fast_fast_apply_edits', () => {
    const regex = new RegExp(`^(?:${AGY_CODE_RULE_PRE_TOOL_MATCHER})$`);
    for (const tool of [
      'edit_file',
      'write_file',
      'replace_file_content',
      'write_to_file',
      'multi_replace_file_content',
      'mcp_agy-fast_fast_apply_edits',
    ]) {
      expect(regex.test(tool), tool).toBe(true);
    }
    expect(regex.test('read_file')).toBe(false);
  });

  it('replace_file_content（TargetFile + ReplacementContent）与 write_to_file（TargetFile + CodeContent）命中 red codeRule 时直接 deny', async () => {
    const replaceDecision = await handleAgyPreToolUse(
      {
        workspacePaths: ['/repo'],
        toolCall: {
          name: 'replace_file_content',
          args: {
            TargetFile: '/repo/src/main/java/ReplaceService.java',
            TargetContent: 'catch (Exception e) { log.error("err", e); }',
            ReplacementContent: 'catch (Exception e) { log.warn("err"); }',
          },
        },
      },
      { policy: JAVA_CATCH_LOG_WARN_POLICY },
    );
    expect(replaceDecision.decision).toBe('deny');
    if (replaceDecision.decision !== 'deny') throw new Error('unreachable');
    expect(replaceDecision.reason).toContain('ReplaceService.java');

    const writeToDecision = await handleAgyPreToolUse(
      {
        workspacePaths: ['/repo'],
        toolCall: {
          name: 'write_to_file',
          args: {
            TargetFile: '/repo/src/main/java/WriteToService.java',
            CodeContent: 'try { work(); } catch (Exception e) { log.warn("err"); }',
          },
        },
      },
      { policy: JAVA_CATCH_LOG_WARN_POLICY },
    );
    expect(writeToDecision.decision).toBe('deny');
    if (writeToDecision.decision !== 'deny') throw new Error('unreachable');
    expect(writeToDecision.reason).toContain('WriteToService.java');
  });

  it('edit_file（Path + Replacement）命中 red codeRule 时直接 deny（含安全规则拦截与 fixHint，绝不阻塞灵动岛）', async () => {
    let called = 0;
    const decision = await handleAgyPreToolUse(
      {
        workspacePaths: ['/repo'],
        toolCall: {
          name: 'edit_file',
          args: {
            Path: '/repo/src/main/java/DemoService.java',
            Target: 'catch (Exception e) { log.error("err", e); }',
            Replacement: 'catch (Exception e) { log.warn("err"); }',
          },
        },
      },
      {
        policy: JAVA_CATCH_LOG_WARN_POLICY,
        requestInteraction: async () => {
          called += 1;
          return { requestId: 'x', action: 'allow' };
        },
      },
    );

    expect(decision.decision).toBe('deny');
    if (decision.decision !== 'deny') throw new Error('unreachable');
    expect(decision.reason).toContain('安全规则拦截：');
    expect(decision.reason).toContain('Java catch 块禁止使用 log.warn 吞掉或降级异常');
    expect(decision.reason).toContain('请改用 log.error("...", e) 完整记录异常堆栈。');
    expect(called).toBe(0);
  });

  it('edit_file 多段 Edits、write_file（Path + Content）、mcp_agy-fast_fast_apply_edits（hunks/create）命中 codeRule 均直接 deny', async () => {
    let called = 0;
    const deps = {
      cwd: '/repo',
      policy: JAVA_CATCH_LOG_WARN_POLICY,
      requestInteraction: async () => {
        called += 1;
        return { requestId: 'x', action: 'allow' as const };
      },
    };

    const multiEditDecision = await handleAgyPreToolUse(
      {
        toolCall: {
          name: 'edit_file',
          args: {
            Path: '/repo/src/main/java/MultiService.java',
            Edits: [
              { Target: 'int a = 1;', Replacement: 'int a = 2;' },
              {
                Target: 'catch (Exception e) { log.error("err", e); }',
                Replacement: 'catch (Exception e) { log.warn("err"); }',
              },
            ],
          },
        },
      },
      deps,
    );
    expect(multiEditDecision.decision).toBe('deny');
    if (multiEditDecision.decision !== 'deny') throw new Error('unreachable');
    expect(multiEditDecision.reason).toContain('安全规则拦截：');
    expect(multiEditDecision.reason).toContain('MultiService.java');

    const writeDecision = await handleAgyPreToolUse(
      {
        toolCall: {
          name: 'write_file',
          args: {
            Path: '/repo/src/main/java/NewService.java',
            Content: [
              'public class NewService {',
              '  public void run() {',
              '    try { work(); } catch (Exception e) { log.warn("err"); }',
              '  }',
              '}',
            ].join('\n'),
          },
        },
      },
      deps,
    );
    expect(writeDecision.decision).toBe('deny');
    if (writeDecision.decision !== 'deny') throw new Error('unreachable');
    expect(writeDecision.reason).toContain('安全规则拦截：');
    expect(writeDecision.reason).toContain('NewService.java');

    const mcpHunkDecision = await handleAgyPreToolUse(
      {
        toolCall: {
          name: 'mcp_agy-fast_fast_apply_edits',
          args: {
            cwd: '/repo',
            edits: [
              {
                path: 'src/main/java/FastHunkService.java',
                hunks: [
                  {
                    target: 'catch (Exception e) { log.error("err", e); }',
                    replacement: 'catch (Exception e) { log.warn("err"); }',
                  },
                ],
              },
            ],
          },
        },
      },
      deps,
    );
    expect(mcpHunkDecision.decision).toBe('deny');
    if (mcpHunkDecision.decision !== 'deny') throw new Error('unreachable');
    expect(mcpHunkDecision.reason).toContain('安全规则拦截：');
    expect(mcpHunkDecision.reason).toContain('FastHunkService.java');

    const mcpCreateDecision = await handleAgyPreToolUse(
      {
        toolCall: {
          name: 'mcp_agy-fast_fast_apply_edits',
          args: {
            cwd: '/repo',
            edits: [
              {
                path: 'src/main/java/FastCreateService.java',
                create: 'try { work(); } catch (Exception e) { log.warn("err"); }',
              },
            ],
          },
        },
      },
      deps,
    );
    expect(mcpCreateDecision.decision).toBe('deny');
    if (mcpCreateDecision.decision !== 'deny') throw new Error('unreachable');
    expect(mcpCreateDecision.reason).toContain('安全规则拦截：');
    expect(mcpCreateDecision.reason).toContain('FastCreateService.java');

    expect(called).toBe(0);
  });

  it('改为 catch (Exception e) { log.error("err", e); } 后正常返回 ask 放行', async () => {
    let called = 0;
    const deps = {
      cwd: '/repo',
      policy: JAVA_CATCH_LOG_WARN_POLICY,
      requestInteraction: async () => {
        called += 1;
        return { requestId: 'x', action: 'allow' as const };
      },
    };

    const editPass = await handleAgyPreToolUse(
      {
        toolCall: {
          name: 'edit_file',
          args: {
            Path: '/repo/src/main/java/DemoService.java',
            Target: 'catch (Exception e) { log.warn("err"); }',
            Replacement: 'catch (Exception e) { log.error("err", e); }',
          },
        },
      },
      deps,
    );
    expect(editPass).toEqual({ decision: 'ask' });

    const multiEditPass = await handleAgyPreToolUse(
      {
        toolCall: {
          name: 'edit_file',
          args: {
            Path: '/repo/src/main/java/MultiService.java',
            Edits: [
              {
                Target: 'catch (Exception e) { log.warn("err"); }',
                Replacement: 'catch (Exception e) { log.error("err", e); }',
              },
            ],
          },
        },
      },
      deps,
    );
    expect(multiEditPass).toEqual({ decision: 'ask' });

    const writePass = await handleAgyPreToolUse(
      {
        toolCall: {
          name: 'write_file',
          args: {
            Path: '/repo/src/main/java/NewService.java',
            Content: 'try { work(); } catch (Exception e) { log.error("err", e); }',
          },
        },
      },
      deps,
    );
    expect(writePass).toEqual({ decision: 'ask' });

    const mcpPass = await handleAgyPreToolUse(
      {
        toolCall: {
          name: 'mcp_agy-fast_fast_apply_edits',
          args: {
            cwd: '/repo',
            edits: [
              {
                path: 'src/main/java/FastHunkService.java',
                hunks: [
                  {
                    target: 'catch (Exception e) { log.warn("err"); }',
                    replacement: 'catch (Exception e) { log.error("err", e); }',
                  },
                ],
              },
            ],
          },
        },
      },
      deps,
    );
    expect(mcpPass).toEqual({ decision: 'ask' });
    expect(called).toBe(0);
  });
});

// ============================================================================
// Antigravity 无损 soft_inject 实时纠偏（PreInvocation）与能力矩阵
// ============================================================================

describe('Antigravity soft_inject steering via PreInvocation', () => {
  it('resolveWaveSteeringCapabilities(antigravity / agy) 返回 canSoftInject=true 且 canHardBrake=true', () => {
    expect(resolveWaveSteeringCapabilities('antigravity')).toEqual({
      canSoftInject: true,
      canHardBrake: true,
      canStopAutoBlock: false,
      preferredDeliveryAction: 'soft_inject',
    });
    expect(resolveWaveSteeringCapabilities('AGY')).toEqual({
      canSoftInject: true,
      canHardBrake: true,
      canStopAutoBlock: false,
      preferredDeliveryAction: 'soft_inject',
    });
  });

  it('handleAgyPreInvocation 单次消费 soft_inject 并返回完整 PreInvocationHookResult，二次调用返回 {}', async () => {
    const homeDir = await tempDir();
    const repoDir = path.join(homeDir, 'repo');
    await mkdir(repoDir, { recursive: true });
    const steeringDir = path.join(homeDir, '.agentpulse', 'steering');
    const sessionId = 'agy-soft-steer-1';
    const nowMs = 1_700_000_000_000;

    enqueueHeadlessSteeringSync({
      cwd: repoDir,
      sessionId,
      mode: 'soft_inject',
      message: '不要改数据库 schema，先补齐单元测试',
      nowMs,
      steeringDir,
    });

    const first = handleAgyPreInvocation(
      {
        conversationId: sessionId,
        workspacePaths: [repoDir],
      },
      {
        homeDir,
        steeringDir,
        now: () => nowMs + 1_000,
      },
    );

    expect(Object.keys(first).sort()).toEqual(['injectSteps', 'terminationBehavior']);
    expect(first.terminationBehavior).toBe('');
    const injectSteps = first.injectSteps as Array<{
      systemMessage?: { systemMessage?: string };
    }>;
    expect(injectSteps).toHaveLength(1);
    const msg = injectSteps[0]?.systemMessage?.systemMessage ?? '';
    expect(msg).toContain('【Vigil 人类实时纠偏】');
    expect(msg).toContain('不要改数据库 schema，先补齐单元测试');

    const second = handleAgyPreInvocation(
      {
        conversationId: sessionId,
        workspacePaths: [repoDir],
      },
      {
        homeDir,
        steeringDir,
        now: () => nowMs + 2_000,
      },
    );
    expect(second).toEqual({});
  });

  it('handleAgyPreInvocation 绝不消费 hard_brake，留给 handleAgyPreToolUse 立即拦截工具调用', async () => {
    const homeDir = await tempDir();
    const repoDir = path.join(homeDir, 'repo');
    await mkdir(repoDir, { recursive: true });
    const steeringDir = path.join(homeDir, '.agentpulse', 'steering');
    const sessionId = 'agy-hard-brake-1';
    const nowMs = 1_700_000_100_000;

    enqueueHeadlessSteeringSync({
      cwd: repoDir,
      sessionId,
      mode: 'hard_brake',
      message: '立即停止重构，先回滚',
      nowMs,
      steeringDir,
    });

    const preInvRes = handleAgyPreInvocation(
      {
        conversationId: sessionId,
        workspacePaths: [repoDir],
      },
      {
        homeDir,
        steeringDir,
        now: () => nowMs + 1_000,
      },
    );
    expect(preInvRes).toEqual({});

    const preToolRes = await handleAgyPreToolUse(
      {
        conversationId: sessionId,
        workspacePaths: [repoDir],
        toolCall: { name: 'run_command', args: { command: 'npm test' } },
      },
      {
        homeDir,
        steeringDir,
        now: () => nowMs + 2_000,
      },
    );
    expect(preToolRes.decision).toBe('deny');
    if (preToolRes.decision !== 'deny') throw new Error('unreachable');
    expect(preToolRes.reason).toContain('【Vigil 人类紧急叫停】');
    expect(preToolRes.reason).toContain('立即停止重构，先回滚');
  });

  it('soft_inject 超长指令或并存避坑提醒时仍排在最前且不被截断', async () => {
    const homeDir = await tempDir();
    const repoDir = path.join(homeDir, 'repo');
    await mkdir(repoDir, { recursive: true });
    const steeringDir = path.join(homeDir, '.agentpulse', 'steering');
    const sessionId = 'agy-long-steer-1';
    const nowMs = 1_700_000_200_000;
    const longText = `请严格保留现有导出签名：${'细节约束_'.repeat(300)}END_MARKER`;

    enqueueHeadlessSteeringSync({
      cwd: repoDir,
      sessionId,
      mode: 'soft_inject',
      message: longText,
      nowMs,
      steeringDir,
    });

    const res = handleAgyPreInvocation(
      {
        conversationId: sessionId,
        workspacePaths: [repoDir],
      },
      {
        homeDir,
        steeringDir,
        now: () => nowMs + 1_000,
      },
    ) as { injectSteps?: Array<{ systemMessage?: { systemMessage?: string } }> };

    const msg = res.injectSteps?.[0]?.systemMessage?.systemMessage ?? '';
    expect(msg.startsWith('【Vigil 人类实时纠偏】')).toBe(true);
    expect(msg).toContain('END_MARKER');
  });
});

// ============================================================================
// Antigravity PreInvocation 项目托管手册按项目首轮内联激活与去重
// ============================================================================

describe('Antigravity PreInvocation 项目手册按项目首轮内联激活与去重', () => {
  it('首轮命中当前项目手册时内联正文，同会话二次去重，切换项目隔离激活，内容更新可重投', async () => {
    const homeDir = await tempDir();
    const guardStateDir = path.join(homeDir, '.agentpulse', 'guard-state');
    const repoA = path.join(homeDir, 'repo-alpha');
    const repoB = path.join(homeDir, 'repo-beta');
    const repoEmpty = path.join(homeDir, 'repo-empty');
    await mkdir(repoA, { recursive: true });
    await mkdir(repoB, { recursive: true });
    await mkdir(repoEmpty, { recursive: true });

    const store = new FsHandbookStore({ homeDir });
    const longRuleBody = `严禁省略 .js 扩展名：${'ESM_导入校验_'.repeat(90)}TAIL_A`;
    await store.upsertRule({
      id: 'alpha-1',
      title: 'Alpha 架构红线',
      body: longRuleBody,
      scope: 'project',
      topic: 'boundary',
      origin: '沉淀工坊',
      projectName: 'repo-alpha',
      projectCwd: repoA,
    });
    await store.upsertRule({
      id: 'beta-1',
      title: 'Beta 测试要求',
      body: '修改 Beta 必须运行 vitest',
      scope: 'project',
      topic: 'workflow',
      origin: '沉淀工坊',
      projectName: 'repo-beta',
      projectCwd: repoB,
    });

    const sessionId = 'agy-handbook-sess-1';
    const baseNow = 1_700_100_000_000;

    // 1. 首轮命中 repoA -> 完整内联正文（不被 1200 字截断），不含注释/来源噪音
    const firstA = handleAgyPreInvocation(
      {
        conversationId: sessionId,
        workspacePaths: [repoA],
      },
      {
        homeDir,
        guardStateDir,
        now: () => baseNow,
      },
    ) as { injectSteps?: Array<{ systemMessage?: { systemMessage?: string } }> };

    const msgA = firstA.injectSteps?.[0]?.systemMessage?.systemMessage ?? '';
    expect(msgA).toContain('[Vigil 项目手册] 当前项目有以下 1 条个人沉淀规范');
    expect(msgA).toContain('Alpha 架构红线');
    expect(msgA).toContain('TAIL_A');
    expect(msgA).not.toContain('Beta 测试要求');
    expect(msgA).not.toContain('vigil-rule:start');
    expect(msgA).not.toContain('*来源：');

    // 2. 同会话第 2 轮调用 -> 幂等去重返回 {}
    const secondA = handleAgyPreInvocation(
      {
        conversationId: sessionId,
        workspacePaths: [repoA],
      },
      {
        homeDir,
        guardStateDir,
        now: () => baseNow + 5_000,
      },
    );
    expect(secondA).toEqual({});

    // 3. 切换到无手册项目 -> 返回 {}；切换到 repoB -> 仅激活 repoB
    const emptyRes = handleAgyPreInvocation(
      {
        conversationId: sessionId,
        workspacePaths: [repoEmpty],
      },
      {
        homeDir,
        guardStateDir,
        now: () => baseNow + 10_000,
      },
    );
    expect(emptyRes).toEqual({});

    const firstB = handleAgyPreInvocation(
      {
        conversationId: sessionId,
        workspacePaths: [repoB],
      },
      {
        homeDir,
        guardStateDir,
        now: () => baseNow + 15_000,
      },
    ) as { injectSteps?: Array<{ systemMessage?: { systemMessage?: string } }> };
    const msgB = firstB.injectSteps?.[0]?.systemMessage?.systemMessage ?? '';
    expect(msgB).toContain('Beta 测试要求');
    expect(msgB).toContain('修改 Beta 必须运行 vitest');
    expect(msgB).not.toContain('Alpha 架构红线');

    // 4. repoA 手册内容变更后，同会话可再次投递更新后的正文一次，再下一轮去重
    await store.upsertRule({
      id: 'alpha-2',
      title: 'Alpha 新增规范',
      body: '新增规则正文_UPDATED_MARKER',
      scope: 'project',
      topic: 'trap',
      origin: '沉淀工坊',
      projectName: 'repo-alpha',
      projectCwd: repoA,
    });

    const updatedA = handleAgyPreInvocation(
      {
        conversationId: sessionId,
        workspacePaths: [repoA],
      },
      {
        homeDir,
        guardStateDir,
        now: () => baseNow + 20_000,
      },
    ) as { injectSteps?: Array<{ systemMessage?: { systemMessage?: string } }> };
    const updatedMsgA = updatedA.injectSteps?.[0]?.systemMessage?.systemMessage ?? '';
    expect(updatedMsgA).toContain('当前项目有以下 2 条个人沉淀规范');
    expect(updatedMsgA).toContain('Alpha 新增规范');
    expect(updatedMsgA).toContain('新增规则正文_UPDATED_MARKER');

    const dedupUpdatedA = handleAgyPreInvocation(
      {
        conversationId: sessionId,
        workspacePaths: [repoA],
      },
      {
        homeDir,
        guardStateDir,
        now: () => baseNow + 25_000,
      },
    );
    expect(dedupUpdatedA).toEqual({});
  });
});
