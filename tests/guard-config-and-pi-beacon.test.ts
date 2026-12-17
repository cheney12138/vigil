import { spawn } from 'node:child_process';
import { existsSync, truncateSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';

import { evaluateCommandGuards, type AgentPulsePolicy } from '@agentpulse/policy';
import { afterEach, describe, expect, it } from 'vitest';

import { enqueueHeadlessSteeringSync } from '../src/adapters/headless-steering/fs-steering-store.js';
import {
  defaultGuardConfigPath,
  isDangerousCommand,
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
  buildSteeringPiMessageContent,
  consumeHeadlessSteeringSync as consumePiHeadlessSteeringSync,
  evaluatePiCommandGuards,
  HINT_BEACON_TIMEOUT_MS,
  isDangerousBashCommand,
  isDangerousCommandGuardEnabledSync as isPiGuardEnabledSync,
  isSafeTempCleanupCommand as isPiSafeTempCleanupCommand,
  recordPiPolicyHitBestEffort,
  sendBeaconWithHint,
} from '../extensions/pi/agent-pulse-beacon.ts';

const tempDirs: string[] = [];
const cleanups: Array<() => Promise<void> | void> = [];
const prevSocketEnv = process.env.AGENT_PULSE_SOCKET_PATH;
const prevGuardEnv = process.env.VIGIL_DANGEROUS_COMMAND_GUARD;
const prevPolicyDbEnv = process.env.AGENT_PULSE_POLICY_DB_PATH;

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

  if (prevPolicyDbEnv === undefined) delete process.env.AGENT_PULSE_POLICY_DB_PATH;
  else process.env.AGENT_PULSE_POLICY_DB_PATH = prevPolicyDbEnv;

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
  it('默认关闭内置高危弹窗；开启后豁免 /tmp 并按规则拦截标明「高危命令安全确认」', async () => {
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
    expect(seen[0]?.reason).toBe('高危命令安全确认');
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

// ============================================================================
// 6. Pi Beacon policy_hits 落库、soft_inject 非阻塞转向与 runtimeHint
// ============================================================================

describe('Pi beacon — policy_hits 落库、soft_inject 与 runtimeHint', () => {
  it('recordPiPolicyHitBestEffort 写入临时 SQLite policy_hits 表并在目录不存在时静默 fail-open', async () => {
    const dir = await makeTempDir('vigil-pi-policy-db-');
    const dbPath = path.join(dir, 'trace.db');
    const missingDirDb = path.join(dir, 'missing-subdir', 'trace.db');

    expect(
      await recordPiPolicyHitBestEffort(
        {
          agent: 'pi',
          ruleId: 'missing-dir-rule',
          ruleKind: 'command_guard',
          decision: 'deny',
        },
        missingDirDb,
      ),
    ).toBe(false);

    const written = await recordPiPolicyHitBestEffort(
      {
        hitId: 'hit-pi-1',
        timestamp: 1_765_000_123_000,
        agent: 'pi',
        projectKey: 'demo-repo',
        ruleId: 'no-force-push',
        ruleKind: 'command_guard',
        decision: 'deny',
        toolName: 'bash',
        target: 'git push --force origin main',
        assetId: 'asset-guard-1',
      },
      dbPath,
    );
    expect(written).toBe(true);

    const db = new DatabaseSync(dbPath);
    try {
      const rows = db
        .prepare(
          'SELECT hit_id, timestamp, agent, project_key, rule_id, rule_kind, decision, tool_name, target, asset_id FROM policy_hits',
        )
        .all() as Array<Record<string, unknown>>;
      expect(rows).toEqual([
        {
          hit_id: 'hit-pi-1',
          timestamp: 1_765_000_123_000,
          agent: 'pi',
          project_key: 'demo-repo',
          rule_id: 'no-force-push',
          rule_kind: 'command_guard',
          decision: 'deny',
          tool_name: 'bash',
          target: 'git push --force origin main',
          asset_id: 'asset-guard-1',
        },
      ]);
    } finally {
      db.close();
    }
  });

  it('Pi tool_call 命中 command_guard (deny / allow / confirm) 与 file_guard (deny) 时自动写入 policy_hits', async () => {
    const dir = await makeTempDir('vigil-pi-hits-');
    const fakeHome = path.join(dir, 'home');
    const repoDir = path.join(dir, 'my-repo');
    const dbPath = path.join(dir, 'trace.db');
    const socketPath = path.join(dir, 'pulse.sock');
    const prevHome = process.env.HOME;
    const prevVigilHome = process.env.VIGIL_HOME;
    await mkdir(fakeHome, { recursive: true });
    await mkdir(path.join(repoDir, '.agentpulse'), { recursive: true });
    process.env.HOME = fakeHome;
    process.env.VIGIL_HOME = path.join(fakeHome, '.vigil');
    process.env.AGENT_PULSE_POLICY_DB_PATH = dbPath;
    process.env.AGENT_PULSE_SOCKET_PATH = socketPath;
    process.env.VIGIL_DANGEROUS_COMMAND_GUARD = '0';

    try {
      await writeFile(
        path.join(repoDir, '.agentpulse', 'rules.json'),
        JSON.stringify({
          commandGuards: [
            {
              id: 'forbid-dropdb',
              pattern: '^dropdb\\b',
              action: 'deny',
              reason: '禁止删库',
              assetId: 'asset-cmd-deny',
            },
            {
              id: 'confirm-publish',
              pattern: '^npm publish\\b',
              action: 'confirm',
              reason: '发布前需确认',
              assetId: 'asset-cmd-confirm',
            },
          ],
          codeRules: [
            {
              id: 'protect-env',
              files: ['.env'],
              protectPath: true,
              severity: 'red',
              reason: '禁止写入 .env',
              assetId: 'asset-file-deny',
            },
          ],
        }),
        'utf8',
      );

      let interactionDecision: 'allow' | 'deny' = 'allow';
      await startFakeInteractionServer(socketPath, (req) => ({
        requestId: req.requestId,
        action: interactionDecision,
        ...(interactionDecision === 'deny' ? { reason: '禁止发布' } : {}),
      }));

      const { toolCall, ctx } = createPiToolCallHandler(repoDir, 'pi-policy-sess');

      // 1. file_guard deny
      const fileDeny = await toolCall(
        { toolName: 'write', toolCallId: 'f1', input: { path: '.env', content: 'A=1' } },
        ctx,
      );
      expect(fileDeny).toMatchObject({ block: true });

      // 2. command_guard deny
      const cmdDeny = await toolCall(
        { toolName: 'bash', toolCallId: 'c1', input: { command: 'dropdb prod' } },
        ctx,
      );
      expect(cmdDeny).toMatchObject({ block: true });

      // 3. command_guard confirm -> allow
      interactionDecision = 'allow';
      const cmdAllow = await toolCall(
        { toolName: 'bash', toolCallId: 'c2', input: { command: 'npm publish' } },
        ctx,
      );
      expect(cmdAllow).toBeUndefined();

      // 4. command_guard confirm -> offline fallback -> confirm
      process.env.AGENT_PULSE_SOCKET_PATH = path.join(dir, 'offline.sock');
      const cmdConfirmFallback = await toolCall(
        { toolName: 'bash', toolCallId: 'c3', input: { command: 'npm publish --dry-run' } },
        ctx,
      );
      expect(cmdConfirmFallback).toBeUndefined();

      const db = new DatabaseSync(dbPath);
      try {
        const rows = db
          .prepare(
            'SELECT agent, project_key, rule_id, rule_kind, decision, tool_name, asset_id FROM policy_hits ORDER BY rowid ASC',
          )
          .all() as Array<Record<string, unknown>>;
        expect(rows).toEqual([
          {
            agent: 'pi',
            project_key: 'my-repo',
            rule_id: 'protect-env',
            rule_kind: 'code_rule',
            decision: 'deny',
            tool_name: 'write',
            asset_id: 'asset-file-deny',
          },
          {
            agent: 'pi',
            project_key: 'my-repo',
            rule_id: 'forbid-dropdb',
            rule_kind: 'command_guard',
            decision: 'deny',
            tool_name: 'bash',
            asset_id: 'asset-cmd-deny',
          },
          {
            agent: 'pi',
            project_key: 'my-repo',
            rule_id: 'confirm-publish',
            rule_kind: 'command_guard',
            decision: 'allow',
            tool_name: 'bash',
            asset_id: 'asset-cmd-confirm',
          },
          {
            agent: 'pi',
            project_key: 'my-repo',
            rule_id: 'confirm-publish',
            rule_kind: 'command_guard',
            decision: 'confirm',
            tool_name: 'bash',
            asset_id: 'asset-cmd-confirm',
          },
        ]);
      } finally {
        db.close();
      }
    } finally {
      if (prevHome === undefined) delete process.env.HOME;
      else process.env.HOME = prevHome;
      if (prevVigilHome === undefined) delete process.env.VIGIL_HOME;
      else process.env.VIGIL_HOME = prevVigilHome;
    }
  });

  it('提供 pi.sendMessage 时 soft_inject 通过非阻塞 steer 注入而不中断工具，hard_brake 仍物理阻断；runtimeHint 在 <=120ms 内 fail-open', async () => {
    const dir = await makeTempDir('vigil-pi-steer-');
    const headlessDir = path.join(
      dir,
      'multica_workspaces',
      'ws-66666666',
      'task66',
      'workdir',
    );
    const steeringDir = path.join(dir, '.agentpulse', 'steering');
    const prevHome = process.env.HOME;
    await mkdir(headlessDir, { recursive: true });
    process.env.HOME = dir;

    try {
      const sentMessages: Array<{ customType?: string; content?: string; display?: boolean }> = [];
      const handlers = new Map<string, (event: unknown, ctx: unknown) => unknown>();
      agentPulseBeacon({
        on: (name: string, fn: (event: unknown, ctx: unknown) => unknown) => handlers.set(name, fn),
        registerTool: () => undefined,
        sendMessage: (msg: { customType?: string; content?: string; display?: boolean }) => {
          sentMessages.push(msg);
        },
      });
      const ctx = {
        sessionManager: {
          getSessionId: () => 'pi-steer-1',
          getSessionFile: () => '/tmp/pi-steer-1.jsonl',
          getCwd: () => headlessDir,
        },
      };
      const toolCall = handlers.get('tool_call')!;

      // 1) soft_inject + pi.sendMessage -> 不阻断工具，且注入自定义消息
      enqueueHeadlessSteeringSync({
        cwd: headlessDir,
        sessionId: 'pi-steer-1',
        mode: 'soft_inject',
        message: '优先使用现有 helper',
        steeringDir,
      });
      const softRes = await toolCall(
        { toolName: 'read', toolCallId: 's1', input: { path: 'README.md' } },
        ctx,
      );
      expect(softRes).toBeUndefined();
      expect(sentMessages).toHaveLength(1);
      expect(sentMessages[0]).toMatchObject({
        customType: 'vigil-headless-steering',
        display: false,
      });
      expect(sentMessages[0]?.content).toContain('优先使用现有 helper');

      // 2) hard_brake -> 强制 block: true，不走 sendMessage
      enqueueHeadlessSteeringSync({
        cwd: headlessDir,
        sessionId: 'pi-steer-1',
        mode: 'hard_brake',
        message: '立即停止修改',
        steeringDir,
      });
      const brakeRes = (await toolCall(
        { toolName: 'read', toolCallId: 's2', input: { path: 'README.md' } },
        ctx,
      )) as { block?: boolean; reason?: string } | undefined;
      expect(brakeRes?.block).toBe(true);
      expect(brakeRes?.reason).toContain('立即停止修改');
      expect(sentMessages).toHaveLength(1);

      // 3) runtimeHint 闭环 + 超时 <= 120ms fail-open
      expect(HINT_BEACON_TIMEOUT_MS).toBeLessThanOrEqual(120);
      const hintSocketPath = path.join(dir, 'hint.sock');
      process.env.AGENT_PULSE_SOCKET_PATH = hintSocketPath;
      const hintSockets = new Set<import('node:net').Socket>();
      const hintServer = createServer((socket) => {
        hintSockets.add(socket);
        socket.on('close', () => hintSockets.delete(socket));
        socket.setEncoding('utf8');
        socket.on('data', () => {
          socket.write(
            JSON.stringify({
              type: 'ack',
              requestType: 'beacon',
              ok: true,
              runtimeHint: {
                kind: 'file_conflict',
                message: '[Vigil 并发协同提醒] 另一个会话正在修改 shared.ts',
              },
            }) + '\n',
          );
        });
      });
      await new Promise<void>((resolve) => hintServer.listen(hintSocketPath, resolve));
      cleanups.push(
        () =>
          new Promise<void>((resolve) => {
            for (const s of hintSockets) s.destroy();
            hintServer.close(() => resolve());
          }),
      );

      await handlers.get('tool_execution_start')?.(
        { toolName: 'edit', toolCallId: 'e1', args: { path: 'src/shared.ts' } },
        ctx,
      );
      expect(sentMessages).toHaveLength(2);
      expect(sentMessages[1]).toEqual({
        customType: 'vigil-runtime-hint',
        content: '[Vigil 并发协同提醒] 另一个会话正在修改 shared.ts',
        display: false,
      });

      // 慢响应 socket 不阻塞工具调用，<= 120ms 超时返回 undefined
      const slowSock = path.join(dir, 'slow-hint.sock');
      const slowSockets = new Set<import('node:net').Socket>();
      const slowServer = createServer((socket) => {
        slowSockets.add(socket);
        socket.on('close', () => slowSockets.delete(socket));
        /* 故意不回 ack */
      });
      await new Promise<void>((resolve) => slowServer.listen(slowSock, resolve));
      cleanups.push(
        () =>
          new Promise<void>((resolve) => {
            for (const s of slowSockets) s.destroy();
            slowServer.close(() => resolve());
          }),
      );
      process.env.AGENT_PULSE_SOCKET_PATH = slowSock;

      const t0 = Date.now();
      const timedOut = await sendBeaconWithHint({ kind: 'tool_start', sessionId: 'pi-steer-1' }, 500);
      expect(timedOut).toBeUndefined();
      expect(Date.now() - t0).toBeLessThan(280);

      // 回归验证：无 TTY 的独立子进程在仅挂起 await sendBeaconWithHint（且服务端沉默不回 ack）时，
      // 绝不能因 timer + socket 同时 unref 导致 Node 事件循环直接静默 exit 0 跳过后续代码！
      const beaconUrl = pathToFileURL(path.resolve('extensions/pi/agent-pulse-beacon.ts')).href;
      const childResult = await new Promise<{ code: number | null; stdout: string; stderr: string }>(
        (resolve) => {
          const child = spawn(
            process.execPath,
            [
              '--input-type=module',
              '-e',
              `import { sendBeaconWithHint } from ${JSON.stringify(beaconUrl)};
const hint = await sendBeaconWithHint({ kind: 'tool_start', sessionId: 'headless-silent-exit' }, 60);
process.stdout.write('RESOLVED:' + String(hint));`,
            ],
            {
              env: { ...process.env, AGENT_PULSE_SOCKET_PATH: slowSock },
              stdio: ['ignore', 'pipe', 'pipe'],
            },
          );
          let stdout = '';
          let stderr = '';
          child.stdout.on('data', (chunk) => {
            stdout += String(chunk);
          });
          child.stderr.on('data', (chunk) => {
            stderr += String(chunk);
          });
          child.on('close', (code) => resolve({ code, stdout, stderr }));
        },
      );
      expect(childResult.code).toBe(0);
      expect(childResult.stdout).toBe('RESOLVED:undefined');
    } finally {
      if (prevHome === undefined) delete process.env.HOME;
      else process.env.HOME = prevHome;
    }
  });

  it('evaluatePiCommandGuards 不误伤提示词变量赋值与 heredoc，但拦截 eval/命令替换绕过', () => {
    const rules = [
      {
        id: 'deny-force-push',
        pattern: '\\bgit\\s+push\\b[^\\n]*(?:--force\\b|-f\\b)',
        action: 'deny',
        reason: '禁止强推',
      },
      {
        id: 'confirm-git-push',
        pattern: '\\bgit\\s+push\\b',
        action: 'confirm',
        reason: '推送前需确认',
      },
    ];

    const promptCmd =
      "MSG='不要执行 git reset、git clean、git push，不要修改任何业务代码。'; printf '%s' \"$MSG\" | wc -c | xargs printf \"字节数=%s\\n\"; nocode send cli-2ad1rc4zu9dagz18 \"$MSG\" 2>&1 | tail -6";
    expect(evaluatePiCommandGuards(promptCmd, rules)).toBeUndefined();

    expect(
      evaluatePiCommandGuards("MSG='git push --force origin main'; eval \"$MSG\"", rules)?.rule.id,
    ).toBe('deny-force-push');
    expect(
      evaluatePiCommandGuards('MSG="$(git push --force origin main)"; nocode send id "$MSG"', rules)?.rule.id,
    ).toBe('deny-force-push');
  });

  it('精确区分脚本文件 stdin heredoc 数据与解释器代码执行 heredoc（双端全覆盖）', () => {
    const policy: AgentPulsePolicy = {
      version: 1,
      codeRules: [],
      deliveryContracts: [],
      commandGuards: [
        {
          id: 'deny-rm-rf',
          pattern: '\\brm\\s+(?:-[a-zA-Z]*[rR][a-zA-Z]*|--recursive)\\b',
          action: 'deny',
          reason: '禁止 rm -rf',
        },
      ],
    };

    const nonExecHeredocCommands = [
      [
        "cd /tmp/ws && python3 scripts/flow_save.py task-1 - <<'EOF'",
        '{"flow_notes": "真跑须 rm -rf node_modules/@types/minimatch"}',
        'EOF',
      ].join('\n'),
      [
        "python3 -W ignore scripts/flow_save.py - <<'EOF'",
        '{"notes": "rm -rf /var/tmp/x"}',
        'EOF',
      ].join('\n'),
      [
        "env FOO=1 timeout 10s python3 -X utf8 scripts/flow_save.py <<'EOF'",
        '{"notes": "rm -rf /var/tmp/x"}',
        'EOF',
      ].join('\n'),
      [
        "node scripts/save.mjs <<'EOF'",
        '{"notes": "rm -rf /var/tmp/x"}',
        'EOF',
      ].join('\n'),
      [
        "bash -o pipefail scripts/upload.sh <<'EOF'",
        'rm -rf /var/tmp/x',
        'EOF',
      ].join('\n'),
      [
        "python3 -c 'import sys; print(len(sys.stdin.read()))' <<'EOF'",
        'rm -rf /var/tmp/x',
        'EOF',
      ].join('\n'),
    ];

    for (const cmd of nonExecHeredocCommands) {
      expect(isDangerousCommand(cmd), `isDangerousCommand: ${cmd}`).toBe(false);
      expect(isDangerousBashCommand(cmd), `isDangerousBashCommand: ${cmd}`).toBe(false);
      expect(evaluateCommandGuards(cmd, policy), `evaluateCommandGuards: ${cmd}`).toBeUndefined();
      expect(
        evaluatePiCommandGuards(cmd, policy.commandGuards),
        `evaluatePiCommandGuards: ${cmd}`,
      ).toBeUndefined();
    }

    const dangerousCommands = [
      "bash <<'EOF'\nrm -rf /var/tmp/x\nEOF",
      "python3 - <<'EOF'\nrm -rf /var/tmp/x\nEOF",
      "cd /tmp && bash <<'EOF'\nrm -rf /var/tmp/x\nEOF",
      "bash -s arg1 <<'EOF'\nrm -rf /var/tmp/x\nEOF",
      "node <<'EOF'\nrequire('child_process').execSync('rm -rf /var/tmp/x')\nEOF",
      'echo "$(rm -rf /var/tmp/x)"',
      'rm -rf node_modules/@types/minimatch',
    ];

    for (const cmd of dangerousCommands) {
      expect(isDangerousCommand(cmd), `isDangerousCommand: ${cmd}`).toBe(true);
      expect(isDangerousBashCommand(cmd), `isDangerousBashCommand: ${cmd}`).toBe(true);
      expect(evaluateCommandGuards(cmd, policy)?.rule.id, `evaluateCommandGuards: ${cmd}`).toBe(
        'deny-rm-rf',
      );
      expect(
        evaluatePiCommandGuards(cmd, policy.commandGuards)?.rule.id,
        `evaluatePiCommandGuards: ${cmd}`,
      ).toBe('deny-rm-rf');
    }
  });
});

// ============================================================================
// 7. Pi Beacon 跨 CWD 消费与活跃运行期实时 soft_inject 轮询/工具结束刷新
// ============================================================================

describe('Pi beacon — 跨 CWD 消费与活跃运行期实时 steering 注入', () => {
  it('Pi beacon consumeHeadlessSteeringSync 支持跨 CWD 按 sessionId 消费并隔离其他 sessionId', async () => {
    const dir = await makeTempDir('vigil-pi-cross-cwd-');
    const steeringDir = path.join(dir, 'steering');
    const repoCwd = '/work/project/train_mrn_app_grabticket';
    const multicaWorkdir = '/multica_workspaces/ws1/49b9b99e/workdir';

    const enqueued = enqueueHeadlessSteeringSync({
      cwd: repoCwd,
      sessionId: 'sess-multica-1',
      mode: 'soft_inject',
      message: '跨目录实时纠偏',
      nowMs: 10_000,
      steeringDir,
    });

    // 不同 sessionId 不可消费
    expect(
      consumePiHeadlessSteeringSync(multicaWorkdir, {
        callerSessionId: 'sess-multica-2',
        nowMs: 10_100,
        steeringDir,
      }),
    ).toBeUndefined();

    // 相同 sessionId 可跨目录消费
    const consumed = consumePiHeadlessSteeringSync(multicaWorkdir, {
      callerSessionId: 'sess-multica-1',
      nowMs: 10_200,
      steeringDir,
    });
    expect(consumed?.id).toBe(enqueued.id);
    expect(consumed?.formattedHookMessage).toContain('跨目录实时纠偏');

    // 二次消费应为空
    expect(
      consumePiHeadlessSteeringSync(repoCwd, {
        callerSessionId: 'sess-multica-1',
        nowMs: 10_300,
        steeringDir,
      }),
    ).toBeUndefined();
  });

  it('活跃运行期通过定时轮询与 tool_execution_end 立即 steer 注入 soft_inject，agent_end 停止轮询且保留 hard_brake 给 tool_call', async () => {
    const dir = await makeTempDir('vigil-pi-live-steer-');
    const steeringDir = path.join(dir, 'steering');
    const repoCwd = '/work/project/train_mrn_app_grabticket';
    const multicaWorkdir = path.join(dir, 'multica_workspaces', 'ws1', '49b9b99e', 'workdir');
    await mkdir(multicaWorkdir, { recursive: true });
    await mkdir(steeringDir, { recursive: true });

    const sentMessages: Array<{
      msg: { customType?: string; content?: string; display?: boolean };
      options?: { deliverAs?: string };
    }> = [];
    const handlers = new Map<string, (event: unknown, ctx: unknown) => unknown>();
    agentPulseBeacon(
      {
        on: (name: string, fn: (event: unknown, ctx: unknown) => unknown) => handlers.set(name, fn),
        registerTool: () => undefined,
        sendMessage: (
          msg: { customType?: string; content?: string; display?: boolean },
          options?: { deliverAs?: string },
        ) => {
          sentMessages.push({ msg, options });
        },
      },
      {
        steeringDir,
        steeringPollIntervalMs: 30,
      },
    );

    const ctx = {
      sessionManager: {
        getSessionId: () => 'pi-live-1',
        getSessionFile: () => '/tmp/pi-live-1.jsonl',
        getCwd: () => multicaWorkdir,
      },
    };
    cleanups.push(() => {
      handlers.get('agent_end')?.({ aborted: false }, ctx);
    });

    // 1. 启动活跃运行轮询（不触发 tool_call）
    handlers.get('before_agent_start')?.({ prompt: '开始执行任务' }, ctx);

    enqueueHeadlessSteeringSync({
      cwd: repoCwd,
      sessionId: 'pi-live-1',
      mode: 'soft_inject',
      message: '轮询即时注入指令',
      steeringDir,
    });

    await viWaitFor(() => sentMessages.length === 1, 'live poller soft_inject');
    expect(sentMessages[0]?.msg).toMatchObject({
      customType: 'vigil-headless-steering',
      display: false,
    });
    expect(sentMessages[0]?.msg.content).toContain('轮询即时注入指令');
    expect(sentMessages[0]?.options).toEqual({ deliverAs: 'steer' });

    // 2. hard_brake + soft_inject 并存时，tool_execution_end 立即刷新 soft_inject，同时保留 hard_brake
    enqueueHeadlessSteeringSync({
      cwd: repoCwd,
      sessionId: 'pi-live-1',
      mode: 'hard_brake',
      message: '紧急停止下一次工具调用',
      steeringDir,
    });
    enqueueHeadlessSteeringSync({
      cwd: repoCwd,
      sessionId: 'pi-live-1',
      mode: 'soft_inject',
      message: '工具结束后立刻纠偏',
      steeringDir,
    });

    await handlers.get('tool_execution_end')?.(
      { toolName: 'subagent', toolCallId: 'sub-1', isError: false },
      ctx,
    );
    expect(sentMessages).toHaveLength(2);
    expect(sentMessages[1]?.msg.content).toContain('工具结束后立刻纠偏');
    expect(sentMessages[1]?.options).toEqual({ deliverAs: 'steer' });

    // hard_brake 完好保留，在下次 tool_call 时物理拦截
    const brakeResult = (await handlers.get('tool_call')?.(
      { toolName: 'read', toolCallId: 'r-1', input: { path: 'README.md' } },
      ctx,
    )) as { block?: boolean; reason?: string } | undefined;
    expect(brakeResult?.block).toBe(true);
    expect(brakeResult?.reason).toContain('紧急停止下一次工具调用');
    expect(sentMessages).toHaveLength(2);

    // 3. agent_end 停止轮询，后续入队不会再被轮询消费
    handlers.get('agent_end')?.({ aborted: false }, ctx);
    enqueueHeadlessSteeringSync({
      cwd: repoCwd,
      sessionId: 'pi-live-1',
      mode: 'soft_inject',
      message: '结束后不应被轮询消费',
      steeringDir,
    });
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(sentMessages).toHaveLength(2);
    expect(
      consumePiHeadlessSteeringSync(repoCwd, {
        callerSessionId: 'pi-live-1',
        steeringDir,
      })?.message,
    ).toBe('结束后不应被轮询消费');
  });

  it('buildSteeringPiMessageContent 构造多模态图片内容、校验大小与 MIME 映射，并在无有效图片时回退纯文本', async () => {
    const dir = await makeTempDir('vigil-pi-steer-content-');
    const pngPath = path.join(dir, 'shot.png');
    const jpgPath = path.join(dir, 'photo.JPEG');
    const webpPath = path.join(dir, 'anim.webp');
    const gifPath = path.join(dir, 'clip.gif');
    const fallbackPath = path.join(dir, 'unknown.bmp');
    const oversizedPath = path.join(dir, 'huge.png');
    const missingPath = path.join(dir, 'does-not-exist.png');

    await writeFile(pngPath, 'png-bytes', 'utf8');
    await writeFile(jpgPath, 'jpg-bytes', 'utf8');
    await writeFile(webpPath, 'webp-bytes', 'utf8');
    await writeFile(gifPath, 'gif-bytes', 'utf8');
    await writeFile(fallbackPath, 'bmp-bytes', 'utf8');
    await writeFile(oversizedPath, '', 'utf8');
    truncateSync(oversizedPath, 20 * 1024 * 1024 + 1);

    // 无有效图片时直接返回字符串
    expect(buildSteeringPiMessageContent('plain text', undefined)).toBe('plain text');
    expect(buildSteeringPiMessageContent('plain text', [])).toBe('plain text');
    expect(buildSteeringPiMessageContent('plain text', [missingPath, oversizedPath, dir])).toBe(
      'plain text',
    );

    const content = buildSteeringPiMessageContent('请按截图修复', [
      pngPath,
      jpgPath,
      webpPath,
      gifPath,
      fallbackPath,
      missingPath,
      oversizedPath,
    ]);
    expect(content).toEqual([
      { type: 'text', text: '请按截图修复' },
      { type: 'image', data: Buffer.from('png-bytes', 'utf8').toString('base64'), mimeType: 'image/png' },
      { type: 'image', data: Buffer.from('jpg-bytes', 'utf8').toString('base64'), mimeType: 'image/jpeg' },
      { type: 'image', data: Buffer.from('webp-bytes', 'utf8').toString('base64'), mimeType: 'image/webp' },
      { type: 'image', data: Buffer.from('gif-bytes', 'utf8').toString('base64'), mimeType: 'image/gif' },
      { type: 'image', data: Buffer.from('bmp-bytes', 'utf8').toString('base64'), mimeType: 'image/png' },
    ]);
  });

  it('tryFlushSoftSteeringLive 消费带图 steering 时传入多模态内容，且仅安全清理托管临时附件', async () => {
    const dir = await makeTempDir('vigil-pi-live-img-');
    const steeringDir = path.join(dir, 'steering');
    const repoCwd = '/work/project/train_mrn_app_grabticket';
    const multicaWorkdir = path.join(dir, 'multica_workspaces', 'ws1', '49b9b99e', 'workdir');
    await mkdir(multicaWorkdir, { recursive: true });
    await mkdir(steeringDir, { recursive: true });

    const managedTempDir = path.join(os.homedir(), '.agentpulse', 'comment-attachments');
    await mkdir(managedTempDir, { recursive: true });
    const managedTempImg = path.join(managedTempDir, `test-steer-${process.pid}-${Date.now()}.png`);
    const traversalEscapedOutside = path.join(
      managedTempDir,
      '..',
      `keep-outside-${process.pid}-${Date.now()}.png`,
    );
    const resolvedOutside = path.resolve(traversalEscapedOutside);
    const externalUserImg = path.join(dir, 'user-screenshot.jpg');

    await writeFile(managedTempImg, 'managed-png', 'utf8');
    await writeFile(resolvedOutside, 'outside-png', 'utf8');
    await writeFile(externalUserImg, 'user-jpg', 'utf8');

    cleanups.push(async () => {
      await rm(managedTempImg, { force: true });
      await rm(resolvedOutside, { force: true });
    });

    const sentMessages: Array<{
      msg: { customType?: string; content?: unknown; display?: boolean };
      options?: { deliverAs?: string };
    }> = [];
    const handlers = new Map<string, (event: unknown, ctx: unknown) => unknown>();
    agentPulseBeacon(
      {
        on: (name: string, fn: (event: unknown, ctx: unknown) => unknown) => handlers.set(name, fn),
        registerTool: () => undefined,
        sendMessage: (
          msg: { customType?: string; content?: unknown; display?: boolean },
          options?: { deliverAs?: string },
        ) => {
          sentMessages.push({ msg, options });
        },
      },
      {
        steeringDir,
        steeringPollIntervalMs: 30,
      },
    );

    const ctx = {
      sessionManager: {
        getSessionId: () => 'pi-img-1',
        getSessionFile: () => '/tmp/pi-img-1.jsonl',
        getCwd: () => multicaWorkdir,
      },
    };
    cleanups.push(() => {
      handlers.get('agent_end')?.({ aborted: false }, ctx);
    });

    handlers.get('before_agent_start')?.({ prompt: '开始执行' }, ctx);

    enqueueHeadlessSteeringSync({
      cwd: repoCwd,
      sessionId: 'pi-img-1',
      mode: 'soft_inject',
      message: '   ',
      attachments: [managedTempImg, externalUserImg, traversalEscapedOutside],
      steeringDir,
    });

    await viWaitFor(() => sentMessages.length === 1, 'multimodal soft_inject flushed');
    expect(sentMessages[0]?.msg.customType).toBe('vigil-headless-steering');
    expect(sentMessages[0]?.msg.display).toBe(false);
    expect(sentMessages[0]?.options).toEqual({ deliverAs: 'steer' });

    const content = sentMessages[0]?.msg.content as Array<{
      type: string;
      text?: string;
      data?: string;
      mimeType?: string;
    }>;
    expect(Array.isArray(content)).toBe(true);
    expect(content[0]?.type).toBe('text');
    expect(content[0]?.text).toContain('（见附图）');
    expect(content.slice(1)).toEqual([
      {
        type: 'image',
        data: Buffer.from('managed-png', 'utf8').toString('base64'),
        mimeType: 'image/png',
      },
      {
        type: 'image',
        data: Buffer.from('user-jpg', 'utf8').toString('base64'),
        mimeType: 'image/jpeg',
      },
      {
        type: 'image',
        data: Buffer.from('outside-png', 'utf8').toString('base64'),
        mimeType: 'image/png',
      },
    ]);

    // 托管临时目录下的文件被安全删除；目录穿越与外部原图绝不删除
    expect(existsSync(managedTempImg)).toBe(false);
    expect(existsSync(externalUserImg)).toBe(true);
    expect(existsSync(resolvedOutside)).toBe(true);

    // hard_brake 带图时 block reason 包含路径提示，且不删除外部原图
    enqueueHeadlessSteeringSync({
      cwd: repoCwd,
      sessionId: 'pi-img-1',
      mode: 'hard_brake',
      message: '按图回退',
      attachments: [externalUserImg],
      steeringDir,
    });
    const brakeResult = (await handlers.get('tool_call')?.(
      { toolName: 'read', toolCallId: 'r-img-1', input: { path: 'README.md' } },
      ctx,
    )) as { block?: boolean; reason?: string } | undefined;
    expect(brakeResult?.block).toBe(true);
    expect(brakeResult?.reason).toContain('按图回退');
    expect(brakeResult?.reason).toContain(externalUserImg);
    expect(existsSync(externalUserImg)).toBe(true);
  });
});
