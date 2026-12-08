import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import {
  defaultGuardConfigPath,
  isDangerousCommandGuardEnabledSync,
  isSafeTempCleanupCommand,
  setDangerousCommandGuardEnabledSync,
} from '../src/app/guard-config.js';
import { handleAgyPreToolUse } from '../src/app/agy-hook.js';
import { isPiBeaconInstalled } from '../src/app/daemon/source-registry.js';
import { LiveDaemon } from '../src/app/live-daemon.js';
import { SessionEngine } from '../src/domain/index.js';
import { UnixSocketClient, UnixSocketServer } from '../src/adapters/ipc/index.js';
import type {
  InteractionRequest,
  InteractionResponse,
  IpcServerMessage,
  LiveIngestionPort,
  SemanticDiagnoserPort,
} from '../src/ports/index.js';
// @ts-expect-error -- JS/untyped Pi extension with @ts-nocheck
import agentPulseBeacon, {
  isDangerousBashCommand,
  isDangerousCommandGuardEnabledSync as isPiGuardEnabledSync,
  isSafeTempCleanupCommand as isPiSafeTempCleanupCommand,
} from '../extensions/pi/agent-pulse-beacon.ts';

const tempDirs: string[] = [];
const cleanups: Array<() => Promise<void> | void> = [];
const prevSocketEnv = process.env.AGENT_PULSE_SOCKET_PATH;
const prevGuardEnv = process.env.VIGIL_DANGEROUS_COMMAND_GUARD;

async function makeTempDir(prefix = 'vigil-guard-'): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function startFakeInteractionServer(
  socketPath: string,
  responder: (request: InteractionRequest) => InteractionResponse,
): Promise<{ readonly requests: InteractionRequest[] }> {
  const requests: InteractionRequest[] = [];
  const server = createServer((socket) => {
    socket.setEncoding('utf8');
    let buffer = '';
    socket.on('error', () => {
      /* ignore */
    });
    socket.on('data', (chunk: string) => {
      buffer += chunk;
      let idx = buffer.indexOf('\n');
      while (idx !== -1) {
        const line = buffer.slice(0, idx).trim();
        buffer = buffer.slice(idx + 1);
        idx = buffer.indexOf('\n');
        if (!line) continue;
        const parsed = JSON.parse(line) as { type?: string; request?: InteractionRequest };
        if (parsed.type !== 'interaction_request' || !parsed.request) continue;
        requests.push(parsed.request);
        const response = responder(parsed.request);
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
  cleanups.push(
    () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
      }),
  );
  return { requests };
}

function createPiToolCallHandler(cwd: string, sessionId = 'pi-guard-test') {
  const handlers = new Map<string, (event: unknown, ctx: unknown) => unknown>();
  agentPulseBeacon({
    on: (name: string, handler: (event: unknown, ctx: unknown) => unknown) => {
      handlers.set(name, handler);
    },
    registerTool: () => undefined,
  });
  const ctx = {
    sessionManager: {
      getSessionId: () => sessionId,
      getSessionFile: () => `/tmp/${sessionId}.jsonl`,
      getCwd: () => cwd,
    },
  };
  const toolCall = handlers.get('tool_call');
  if (!toolCall) throw new Error('Pi beacon did not register tool_call');
  return { toolCall, ctx };
}

afterEach(async () => {
  if (prevSocketEnv === undefined) delete process.env.AGENT_PULSE_SOCKET_PATH;
  else process.env.AGENT_PULSE_SOCKET_PATH = prevSocketEnv;

  if (prevGuardEnv === undefined) delete process.env.VIGIL_DANGEROUS_COMMAND_GUARD;
  else process.env.VIGIL_DANGEROUS_COMMAND_GUARD = prevGuardEnv;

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
// 1. guard-config.json 持久化与环境变量覆写
// ============================================================================

describe('guard-config 持久化与开关判定', () => {
  it('文件缺失或损坏时默认返回 false；原子写入 true/false 与环境变量覆写正确生效', async () => {
    const fakeHome = await makeTempDir();
    const configPath = defaultGuardConfigPath(fakeHome);
    expect(configPath).toBe(path.join(fakeHome, '.agentpulse', 'guard-config.json'));

    // 缺失文件 -> false
    expect(isDangerousCommandGuardEnabledSync({ homeDir: fakeHome, env: {} })).toBe(false);

    // 持久化开启 -> true
    setDangerousCommandGuardEnabledSync(true, { homeDir: fakeHome });
    expect(isDangerousCommandGuardEnabledSync({ homeDir: fakeHome, env: {} })).toBe(true);

    const saved = JSON.parse(await readFile(configPath, 'utf8')) as {
      dangerousCommandGuardEnabled?: unknown;
      updatedAt?: unknown;
    };
    expect(saved.dangerousCommandGuardEnabled).toBe(true);
    expect(typeof saved.updatedAt).toBe('number');

    // 环境变量可显式覆写配置文件
    expect(
      isDangerousCommandGuardEnabledSync({
        homeDir: fakeHome,
        env: { VIGIL_DANGEROUS_COMMAND_GUARD: '0' },
      }),
    ).toBe(false);
    expect(
      isDangerousCommandGuardEnabledSync({
        homeDir: fakeHome,
        env: { VIGIL_DANGEROUS_COMMAND_GUARD: 'false' },
      }),
    ).toBe(false);

    // 持久化关闭 -> false，环境变量 '1' / 'true' 可开启
    setDangerousCommandGuardEnabledSync(false, { homeDir: fakeHome });
    expect(isDangerousCommandGuardEnabledSync({ homeDir: fakeHome, env: {} })).toBe(false);
    expect(
      isDangerousCommandGuardEnabledSync({
        homeDir: fakeHome,
        env: { VIGIL_DANGEROUS_COMMAND_GUARD: '1' },
      }),
    ).toBe(true);
    expect(
      isDangerousCommandGuardEnabledSync({
        homeDir: fakeHome,
        env: { VIGIL_DANGEROUS_COMMAND_GUARD: 'true' },
      }),
    ).toBe(true);

    // 损坏 JSON 或字段非布尔 -> fail-safe false
    await writeFile(configPath, '{broken json', 'utf8');
    expect(isDangerousCommandGuardEnabledSync({ configPath, env: {} })).toBe(false);
    await writeFile(configPath, JSON.stringify({ dangerousCommandGuardEnabled: 'yes' }), 'utf8');
    expect(isDangerousCommandGuardEnabledSync({ configPath, env: {} })).toBe(false);
  });
});

// ============================================================================
// 2. isSafeTempCleanupCommand 精确路径豁免与越界防御
// ============================================================================

describe('isSafeTempCleanupCommand (/tmp & $TMPDIR 安全子目录豁免)', () => {
  const SAFE_TEMP_CLEANUPS = [
    'rm -rf /tmp/drill-work',
    'rm -rf /tmp/a/b/c/',
    'rm -fr /tmp/foo /tmp/bar',
    'rm --recursive -f /tmp/build-cache',
    'rm -rf "${TMPDIR}/bar"',
    'rm -rf "$TMPDIR/bar"',
    'rm -rf ${TMPDIR%/}/drill-123',
    'W=/tmp/drill-work && rm -rf $W',
    'W=/tmp/drill-work && rm -rf "$W"',
    'W="${TMPDIR}/drill-work" && mkdir -p "$W" && rm -rf "$W" 2>/dev/null || true',
    'export W=/tmp/drill-work; rm -rf "${W}/sub"',
  ];

  const UNSAFE_COMMANDS = [
    'rm -rf /tmp',
    'rm -rf /tmp/',
    'rm -rf /tmp/.',
    'rm -rf /tmp/..',
    'rm -rf /tmp/../etc',
    'rm -rf /tmp/foo/../../etc',
    'rm -rf /tmp/*',
    'rm -rf "$TMPDIR"',
    'rm -rf "$TMPDIR/"',
    'rm -rf "$TMPDIR/../etc"',
    'rm -rf /',
    'rm -rf ~',
    'rm -rf ~/work',
    'rm -rf $HOME/tmp',
    'rm -rf ./src',
    'rm -rf /var/log/app',
    'rm -rf /tmp/foo /etc/bar',
    'rm -rf /tmp/foo && rm -rf ./src',
    'W=/tmp && rm -rf $W',
    'W=/tmp/foo && W=/etc && rm -rf "$W"',
    'TMPDIR=/etc && rm -rf "$TMPDIR/foo"',
    'rm -rf /tmp/$(whoami)',
    'sudo rm -rf /tmp/foo',
    'rm -rf /tmp/foo && git reset --hard',
    'rm -rf /tmp/foo && bash -c "rm -rf /"',
    'ls -la',
  ];

  it('app 与 Pi beacon 双端一致豁免安全 /tmp 与 $TMPDIR 子目录清理', () => {
    for (const cmd of SAFE_TEMP_CLEANUPS) {
      expect(isSafeTempCleanupCommand(cmd), `app: ${cmd}`).toBe(true);
      expect(isPiSafeTempCleanupCommand(cmd), `pi: ${cmd}`).toBe(true);
      expect(isDangerousBashCommand(cmd), `pi dangerous: ${cmd}`).toBe(false);
    }
  });

  it('app 与 Pi beacon 严格拒绝根目录、路径穿越、越界目录与混合高危命令', () => {
    for (const cmd of UNSAFE_COMMANDS) {
      expect(isSafeTempCleanupCommand(cmd), `app: ${cmd}`).toBe(false);
      expect(isPiSafeTempCleanupCommand(cmd), `pi: ${cmd}`).toBe(false);
    }
  });

  it('带单引号字面量 heredoc（含函数括号与撇号）后跟 /tmp 清理可安全豁免；heredoc 内藏高危命令仍拦截', () => {
    const safeHeredoc = [
      "cd /Users/dev/proj && python3 - <<'EOF'",
      "# don't fail on apostrophe or parens",
      "import sys; sys.path.insert(0, '.')",
      "print({'ok': True})",
      'EOF',
      'rm -rf /tmp/r1 /tmp/r2 /tmp/r3',
    ].join('\n');
    expect(isSafeTempCleanupCommand(safeHeredoc)).toBe(true);
    expect(isPiSafeTempCleanupCommand(safeHeredoc)).toBe(true);
    expect(isDangerousBashCommand(safeHeredoc)).toBe(false);

    const dangerousInHeredoc = [
      "python3 - <<'EOF'",
      "os.system('rm -rf /')",
      'EOF',
      'rm -rf /tmp/r1',
    ].join('\n');
    expect(isSafeTempCleanupCommand(dangerousInHeredoc)).toBe(false);
    expect(isPiSafeTempCleanupCommand(dangerousInHeredoc)).toBe(false);

    const unclosedHeredoc = [
      "python3 - <<'EOF'",
      'print(1)',
      'rm -rf /tmp/r1',
    ].join('\n');
    expect(isSafeTempCleanupCommand(unclosedHeredoc)).toBe(false);
    expect(isPiSafeTempCleanupCommand(unclosedHeredoc)).toBe(false);
  });
});

// ============================================================================
// 3. Pi Beacon：默认关闭 + 开启后豁免 /tmp + 自定义 rules.json 照常生效
// ============================================================================

describe('Pi beacon 高危拦截开关与来源标注', () => {
  it('默认关闭态下遇到 rm -rf ./src 零阻塞返回 undefined，且不发 interaction_request', async () => {
    const dir = await makeTempDir();
    const socketPath = path.join(dir, 'pulse.sock');
    process.env.AGENT_PULSE_SOCKET_PATH = socketPath;
    delete process.env.VIGIL_DANGEROUS_COMMAND_GUARD;
    // 确保即便本机无配置或为测试目录也不开启
    process.env.VIGIL_DANGEROUS_COMMAND_GUARD = '0';

    const fake = await startFakeInteractionServer(socketPath, (req) => ({
      requestId: req.requestId,
      action: 'deny',
    }));

    const { toolCall, ctx } = createPiToolCallHandler(dir, 'pi-off');
    const result = await toolCall(
      { toolName: 'bash', toolCallId: 'c1', input: { command: 'rm -rf ./src' } },
      ctx,
    );
    expect(result).toBeUndefined();
    expect(fake.requests).toHaveLength(0);
  });

  it('默认关闭态下用户自配 .agentpulse/rules.json 仍然照常生效', async () => {
    const dir = await makeTempDir();
    await mkdir(path.join(dir, '.agentpulse'), { recursive: true });
    await writeFile(
      path.join(dir, '.agentpulse', 'rules.json'),
      JSON.stringify({
        version: 1,
        commandGuards: [
          {
            id: 'forbid-drop-db',
            pattern: 'dropdb\\s+',
            action: 'deny',
            reason: '禁止删库',
          },
        ],
      }),
      'utf8',
    );
    process.env.VIGIL_DANGEROUS_COMMAND_GUARD = '0';

    const { toolCall, ctx } = createPiToolCallHandler(dir, 'pi-rules');
    const result = await toolCall(
      { toolName: 'bash', toolCallId: 'c2', input: { command: 'dropdb prod' } },
      ctx,
    );
    expect(result).toEqual({
      block: true,
      reason: '【仓库红线拦截 · forbid-drop-db】禁止删库',
    });
  });

  it('开启态下豁免 /tmp 安全清理，拦截危险删除并携带「Vigil 高危拦截（非 Pi 原生弹窗）」', async () => {
    const dir = await makeTempDir();
    const socketPath = path.join(dir, 'pulse.sock');
    process.env.AGENT_PULSE_SOCKET_PATH = socketPath;
    process.env.VIGIL_DANGEROUS_COMMAND_GUARD = '1';

    const fake = await startFakeInteractionServer(socketPath, (req) => ({
      requestId: req.requestId,
      action: 'allow',
    }));

    const { toolCall, ctx } = createPiToolCallHandler(dir, 'pi-on');

    // 安全 /tmp 清理：豁免放行，不连 socket
    const safeRes = await toolCall(
      {
        toolName: 'bash',
        toolCallId: 'c-safe',
        input: { command: 'W=/tmp/drill-work && rm -rf "$W"' },
      },
      ctx,
    );
    expect(safeRes).toBeUndefined();
    expect(fake.requests).toHaveLength(0);

    // 危险删除：走 Vigil 灵动岛确认并标明来源
    const dangerRes = await toolCall(
      { toolName: 'bash', toolCallId: 'c-danger', input: { command: 'rm -rf ./src' } },
      ctx,
    );
    expect(dangerRes).toBeUndefined();
    expect(fake.requests).toHaveLength(1);
    expect(fake.requests[0]?.reason).toBe('Vigil 高危拦截（非 Pi 原生弹窗）');
    expect(fake.requests[0]?.origin).toBe('vigil_policy_hook');
    expect(fake.requests[0]?.presentationMode).toBe('policy_gate');
    expect(fake.requests[0]?.policyRuleLabel).toBe('内置高危命令门禁');
  });

  it('Pi beacon 源码包含 isDangerousCommandGuardEnabledSync 且老版本指纹触发升级检测', async () => {
    const dir = await makeTempDir();
    const legacyTarget = path.join(dir, 'agent-pulse-beacon.ts');
    await writeFile(
      legacyTarget,
      '// old beacon\nagentPulseBeacon\nUPDATE_STEPS_TOOL_NAME\nrequestBashPermission\nsocketIsOwnedByUser\n',
      'utf8',
    );
    // 即便 sourcePath 不存在，缺少 isDangerousCommandGuardEnabledSync 指纹也应返回 false 以触发自动升级
    expect(
      isPiBeaconInstalled({
        sourcePath: path.join(dir, 'non-existent-source.ts'),
        targetPath: legacyTarget,
      }),
    ).toBe(false);
    expect(typeof isPiGuardEnabledSync).toBe('function');
  });
});

// ============================================================================
// 4. AGY Hook：默认关闭 + 开启后豁免 /tmp 与标明来源
// ============================================================================

describe('AGY hook 高危拦截开关与来源标注', () => {
  it('默认关闭内置高危弹窗；开启后豁免 /tmp 并按规则拦截标明「Vigil 高危拦截（非宿主原生弹窗）」', async () => {
    const dir = await makeTempDir();
    const guardConfigPath = path.join(dir, 'guard-config.json');
    const seen: InteractionRequest[] = [];

    // 1. 默认关闭（配置文件不存在）：遇到 rm -rf ./src 直接 ask，不弹窗
    const offDecision = await handleAgyPreToolUse(
      { toolCall: { name: 'run_command', args: { command: 'rm -rf ./src' } } },
      {
        cwd: dir,
        globalPolicyPath: path.join(dir, 'missing-rules.json'),
        guardConfigPath,
        requestInteraction: async (req) => {
          seen.push(req);
          return { requestId: req.requestId, action: 'allow' };
        },
      },
    );
    expect(offDecision).toEqual({ decision: 'ask' });
    expect(seen).toHaveLength(0);

    // 2. 开启开关写入 guard-config.json：豁免 /tmp 清理，拦截危险删除
    setDangerousCommandGuardEnabledSync(true, { configPath: guardConfigPath });

    const safeTempDecision = await handleAgyPreToolUse(
      {
        toolCall: {
          name: 'run_command',
          args: { command: 'W=/tmp/drill-work && rm -rf $W' },
        },
      },
      {
        cwd: dir,
        globalPolicyPath: path.join(dir, 'missing-rules.json'),
        guardConfigPath,
        requestInteraction: async (req) => {
          seen.push(req);
          return { requestId: req.requestId, action: 'allow' };
        },
      },
    );
    expect(safeTempDecision).toEqual({ decision: 'ask' });
    expect(seen).toHaveLength(0);

    const dangerDecision = await handleAgyPreToolUse(
      { toolCall: { name: 'run_command', args: { command: 'rm -rf ./src' } } },
      {
        cwd: dir,
        globalPolicyPath: path.join(dir, 'missing-rules.json'),
        guardConfigPath,
        requestInteraction: async (req) => {
          seen.push(req);
          return { requestId: req.requestId, action: 'deny', reason: '不要删源码' };
        },
      },
    );
    expect(dangerDecision).toEqual({ decision: 'deny', reason: '不要删源码' });
    expect(seen).toHaveLength(1);
    expect(seen[0]?.reason).toBe('Vigil 高危拦截（非宿主原生弹窗）');
  });
});

// ============================================================================
// 5. IPC runtime_guardrail_config 同步 guard-config.json
// ============================================================================

describe('IPC runtime_guardrail_config 同步 dangerousCommandGuardEnabled', () => {
  it('支持同时或单独下发 dangerousCommandGuardEnabled 并向后兼容旧版 { enabled }', async () => {
    const dir = await makeTempDir();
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
    cleanups.push(() => daemon.stop());

    const client = new UnixSocketClient({ socketPath, reconnect: false });
    const received: IpcServerMessage[] = [];
    client.onMessage((msg) => received.push(msg));
    await client.connect();
    cleanups.push(() => client.close());

    // 1. 仅传 dangerousCommandGuardEnabled: true
    client.send({
      type: 'runtime_guardrail_config',
      dangerousCommandGuardEnabled: true,
    });
    await viWaitFor(
      () =>
        received.some(
          (m) => m.type === 'ack' && m.requestType === 'runtime_guardrail_config' && m.ok,
        ),
      'ack 1',
    );
    expect(isDangerousCommandGuardEnabledSync({ configPath: guardConfigPath, env: {} })).toBe(true);

    // 2. 同时传 enabled + dangerousCommandGuardEnabled: false
    received.length = 0;
    client.send({
      type: 'runtime_guardrail_config',
      enabled: true,
      dangerousCommandGuardEnabled: false,
    });
    await viWaitFor(
      () =>
        received.some(
          (m) => m.type === 'ack' && m.requestType === 'runtime_guardrail_config' && m.ok,
        ),
      'ack 2',
    );
    expect(daemon.isRuntimeGuardrailHintsEnabled()).toBe(true);
    expect(isDangerousCommandGuardEnabledSync({ configPath: guardConfigPath, env: {} })).toBe(
      false,
    );
  });
});

async function viWaitFor(probe: () => boolean, label: string, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!probe()) {
    if (Date.now() > deadline) {
      throw new Error(`timeout waiting for ${label}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
}
