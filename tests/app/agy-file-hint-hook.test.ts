import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import type { Socket } from 'node:net';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import agentPulseBeacon from '../../extensions/pi/agent-pulse-beacon.js';
import { upsertProjectFileHintSync } from '../../src/adapters/managed-artifacts/fs-file-hint-store.js';
import {
  AGY_CODE_RULE_PRE_TOOL_MATCHER,
  AGY_FILE_HINT_POST_TOOL_MATCHER,
  HOOK_MATCHER,
  buildHookCommand,
  handleAgyPostToolUse,
  handleAgyPreInvocation,
  installAgyHook,
  isAgyHookInstalled,
} from '../../src/app/agy-hook.js';
import { buildVigilHookCommand } from '../../src/app/config-file-editor.js';
import { LiveDaemon } from '../../src/app/live-daemon.js';
import { SessionEngine } from '../../src/domain/index.js';
import type {
  IpcServerHandlers,
  IpcServerMessage,
  IpcServerPort,
  L2DiagnosisRequest,
  LiveFactsBatch,
  LiveIngestionPort,
  SemanticAnnotation,
  SemanticDiagnoserPort,
} from '../../src/ports/index.js';

const BASE_TS = 1_765_000_000_000;
const tempDirs: string[] = [];
const cleanups: Array<() => Promise<void> | void> = [];

async function makeTempDir(prefix = 'vigil-agy-file-hint-'): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

class FakeIngestion implements LiveIngestionPort {
  onBatch: ((batch: LiveFactsBatch) => void) | undefined;
  async start(onBatch: (batch: LiveFactsBatch) => void): Promise<void> {
    this.onBatch = onBatch;
  }
  async stop(): Promise<void> {
    this.onBatch = undefined;
  }
}

class NoopIpc implements IpcServerPort {
  readonly socketPath = '/tmp/noop-agy-file-hint.sock';
  async start(_handlers: IpcServerHandlers): Promise<void> {}
  broadcast(_message: IpcServerMessage): void {}
  async stop(): Promise<void> {}
}

class NoopDiagnoser implements SemanticDiagnoserPort {
  readonly name = 'noop-diagnoser';
  async diagnose(request: L2DiagnosisRequest): Promise<SemanticAnnotation> {
    return {
      id: `noop:${request.sessionId}`,
      targetEpisodeId: request.episode.id,
      verdict: 'uncertain',
      confidence: 'low',
      citedFactIds: [],
      verificationStatus: 'degraded_offline',
      oneLineSummary: 'offline',
      createdAt: BASE_TS,
    };
  }
}

afterEach(async () => {
  delete process.env.AGENT_PULSE_SOCKET_PATH;
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn !== undefined) {
      await fn();
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  }
});

interface TestEnv {
  readonly root: string;
  readonly homeDir: string;
  readonly repoA: string;
  readonly repoB: string;
  readonly stateDir: string;
  readonly dbPath: string;
}

async function setupEnv(): Promise<TestEnv> {
  const root = await makeTempDir();
  const homeDir = path.join(root, 'home');
  const repoA = path.join(root, 'repo-a');
  const repoB = path.join(root, 'repo-b');
  const stateDir = path.join(root, 'guard-state');
  const dbPath = path.join(root, 'smartflow', 'trace.db');

  await mkdir(homeDir, { recursive: true });
  await mkdir(path.join(repoA, 'src', 'app'), { recursive: true });
  await mkdir(path.join(repoB, 'src', 'billing'), { recursive: true });
  await mkdir(path.dirname(dbPath), { recursive: true });

  await writeFile(path.join(repoA, 'src', 'app', 'payment.ts'), 'export const p = 1;\n');
  await writeFile(path.join(repoB, 'src', 'billing', 'invoice.ts'), 'export const i = 1;\n');

  upsertProjectFileHintSync(
    repoA,
    {
      id: 'rule-payment-idempotency',
      assetId: 'asset-hint-payment',
      title: '支付幂等键不可省略',
      category: 'engineering_redline',
      files: ['src/app/payment.ts'],
      reminder: '修改支付逻辑前必须校验 idempotencyKey 是否透传到网关层。',
      antiPattern: '直接用订单号充当幂等键',
      enabled: true,
      createdAt: 1000,
      updatedAt: 2000,
    },
    { homeDir },
  );

  upsertProjectFileHintSync(
    repoB,
    {
      id: 'rule-billing-rounding',
      assetId: 'asset-hint-billing',
      title: '金额必须用整数分计算',
      category: 'engineering_redline',
      files: ['src/billing/invoice.ts'],
      reminder: '禁止用浮点数直接累加金额，统一转为整数分。',
      enabled: true,
      createdAt: 1000,
      updatedAt: 2000,
    },
    { homeDir },
  );

  return { root, homeDir, repoA, repoB, stateDir, dbPath };
}

describe('Antigravity PostToolUse -> PreInvocation 实时递纸条', () => {
  it('read_file 命中 file-hints.json 时 PostToolUse 返回 {}（无 overwriteResult），PreInvocation 吐出合法协议结构，二次同会话 edit_file 去重', async () => {
    const env = await setupEnv();
    const targetFile = path.join(env.repoA, 'src', 'app', 'payment.ts');
    const sessionId = 'agy-conv-1';

    // 1. PostToolUse (read_file) -> 暂存且永远返回 {}
    const postRes1 = handleAgyPostToolUse(
      {
        conversationId: sessionId,
        workspacePaths: [env.repoA],
        toolCall: {
          name: 'read_file',
          args: { Path: targetFile },
        },
      },
      {
        now: () => BASE_TS,
        homeDir: env.homeDir,
        guardStateDir: env.stateDir,
        policyDbPath: env.dbPath,
      },
    );
    expect(postRes1).toEqual({});
    expect('overwriteResult' in postRes1).toBe(false);

    // 2. PreInvocation -> 消费并返回严格符合 Antigravity PreInvocationHookResult 的对象
    const preRes1 = handleAgyPreInvocation(
      {
        conversationId: sessionId,
        workspacePaths: [env.repoA],
      },
      {
        now: () => BASE_TS + 1000,
        homeDir: env.homeDir,
        guardStateDir: env.stateDir,
        policyDbPath: env.dbPath,
      },
    );
    expect(Object.keys(preRes1).sort()).toEqual(['injectSteps', 'terminationBehavior']);
    expect('additionalContext' in preRes1).toBe(false);
    expect(preRes1.terminationBehavior).toBe('');
    expect(Array.isArray(preRes1.injectSteps)).toBe(true);
    const injectSteps = preRes1.injectSteps as Array<{
      systemMessage?: { systemMessage?: string };
    }>;
    expect(injectSteps).toHaveLength(1);
    expect(injectSteps[0]?.systemMessage?.systemMessage).toContain('【Vigil 项目避坑提醒');
    expect(injectSteps[0]?.systemMessage?.systemMessage).toContain('支付幂等键不可省略');

    // 3. 同一会话紧接着 edit_file 同一文件 -> 去重生效，PreInvocation 返回 {}
    const postRes2 = handleAgyPostToolUse(
      {
        conversationId: sessionId,
        workspacePaths: [env.repoA],
        toolCall: {
          name: 'edit_file',
          args: { file_path: targetFile },
        },
      },
      {
        now: () => BASE_TS + 2000,
        homeDir: env.homeDir,
        guardStateDir: env.stateDir,
        policyDbPath: env.dbPath,
      },
    );
    expect(postRes2).toEqual({});

    const preRes2 = handleAgyPreInvocation(
      {
        conversationId: sessionId,
        workspacePaths: [env.repoA],
      },
      {
        now: () => BASE_TS + 3000,
        homeDir: env.homeDir,
        guardStateDir: env.stateDir,
        policyDbPath: env.dbPath,
      },
    );
    expect(preRes2).toEqual({});
  });

  it('多 root workspacePaths 场景能准确挑出包含目标文件的项目 cwd', async () => {
    const env = await setupEnv();
    const billingFile = path.join(env.repoB, 'src', 'billing', 'invoice.ts');
    const sessionId = 'agy-conv-multi-root';

    const postRes = handleAgyPostToolUse(
      {
        conversationId: sessionId,
        workspacePaths: [env.repoA, env.repoB],
        toolCall: {
          name: 'mcp_agy-fast_fast_read_slices',
          args: {
            lineRanges: [`${billingFile}:1-20`],
          },
        },
      },
      {
        now: () => BASE_TS + 5000,
        homeDir: env.homeDir,
        guardStateDir: env.stateDir,
        policyDbPath: env.dbPath,
      },
    );
    expect(postRes).toEqual({});

    const preRes = handleAgyPreInvocation(
      {
        conversationId: sessionId,
        workspacePaths: [env.repoA, env.repoB],
      },
      {
        now: () => BASE_TS + 6000,
        homeDir: env.homeDir,
        guardStateDir: env.stateDir,
        policyDbPath: env.dbPath,
      },
    );
    const injectSteps = preRes.injectSteps as Array<{
      systemMessage?: { systemMessage?: string };
    }>;
    expect(injectSteps).toHaveLength(1);
    expect(injectSteps[0]?.systemMessage?.systemMessage).toContain('金额必须用整数分计算');
  });

  it('异常或未匹配场景严格 fail-open 返回 {}', async () => {
    const env = await setupEnv();
    expect(handleAgyPostToolUse(null)).toEqual({});
    expect(
      handleAgyPostToolUse(
        {
          conversationId: 'agy-conv-noop',
          workspacePaths: [env.repoA],
          toolCall: { name: 'run_command', args: { command: 'npm test' } },
        },
        { homeDir: env.homeDir, guardStateDir: env.stateDir },
      ),
    ).toEqual({});
    expect(
      handleAgyPreInvocation(
        { conversationId: 'agy-conv-noop', workspacePaths: [env.repoA] },
        { homeDir: env.homeDir, guardStateDir: env.stateDir },
      ),
    ).toEqual({});
  });

  it('installAgyHook 写入 PreToolUse、PostToolUse（分组）和 PreInvocation（扁平），并完整保留第三方键', async () => {
    const dir = await makeTempDir();
    const hooksJsonPath = path.join(dir, 'hooks.json');
    const thirdParty = {
      enabled: true,
      PreInvocation: [
        {
          type: 'command',
          command: '"/usr/local/bin/node" "/tmp/compact-reminder-hook.mjs"',
          timeout: 15,
        },
      ],
      Stop: [
        {
          type: 'command',
          command: '"/usr/local/bin/node" "/tmp/compact-reminder-hook.mjs"',
          timeout: 15,
        },
      ],
    };
    await writeFile(
      hooksJsonPath,
      JSON.stringify({ 'context-compact-reminder': thirdParty }, null, 2),
      'utf8',
    );

    const cliDistPath = '/opt/agent-pulse/dist/app/cli.js';
    const nodeExecutable = '/opt/homebrew/bin/node';
    const result = await installAgyHook({
      hooksJsonPath,
      cliDistPath,
      nodeExecutable,
    });
    expect(result.installed).toBe(true);
    expect(result.changed).toBe(true);
    expect(isAgyHookInstalled({ hooksJsonPath })).toBe(true);

    const written = JSON.parse(await readFile(hooksJsonPath, 'utf8')) as Record<string, unknown>;
    expect(written['context-compact-reminder']).toEqual(thirdParty);
    expect(written['agent-pulse']).toEqual({
      PreToolUse: [
        {
          matcher: HOOK_MATCHER,
          hooks: [
            {
              type: 'command',
              timeout: 86400,
              command: buildHookCommand(cliDistPath, nodeExecutable),
            },
          ],
        },
        {
          matcher: AGY_CODE_RULE_PRE_TOOL_MATCHER,
          hooks: [
            {
              type: 'command',
              timeout: 86400,
              command: buildHookCommand(cliDistPath, nodeExecutable),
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
              command: buildVigilHookCommand(cliDistPath, 'hook agy-post-tool', nodeExecutable),
            },
          ],
        },
      ],
      PreInvocation: [
        {
          type: 'command',
          timeout: 5,
          command: buildVigilHookCommand(cliDistPath, 'hook agy-pre-invocation', nodeExecutable),
        },
      ],
    });
  });
});

describe('Pi Beacon & LiveDaemon 实时递纸条与并发读零误报', () => {
  it('LiveDaemon 在并发读文件时不误报 file_conflict，而是准确返回多行 file_hint；Pi read 触发 vigil-runtime-hint', async () => {
    const env = await setupEnv();
    let clock = BASE_TS;
    const daemon = new LiveDaemon({
      ingestion: new FakeIngestion(),
      ipc: new NoopIpc(),
      diagnoser: new NoopDiagnoser(),
      createEngine: () => new SessionEngine(),
      homeDir: env.homeDir,
      policyDbPath: env.dbPath,
      runtimeGuardrailHintsEnabled: true,
      now: () => clock,
    } as ConstructorParameters<typeof LiveDaemon>[0] & { policyDbPath?: string });
    await daemon.start();
    cleanups.push(() => daemon.stop());

    // 会话 1 (Pi) 正在编辑 payment.ts（Daemon Gate 1.5 仅服务 pi）
    const editHint = daemon.handleBeacon({
      kind: 'tool_start',
      agentType: 'pi',
      sessionId: 'sess-editor',
      cwd: env.repoA,
      ts: clock,
      toolName: 'edit_file',
      targetPath: 'src/app/payment.ts',
    });
    expect(editHint?.kind).toBe('file_hint');

    // 会话 2 (Pi) 并发 read 同一个 payment.ts -> 绝不能误判为 file_conflict，应命中 file_hint 且保留换行
    clock += 1000;
    const readHint = daemon.handleBeacon({
      kind: 'tool_start',
      agentType: 'pi',
      sessionId: 'sess-reader-pi',
      cwd: env.repoA,
      ts: clock,
      toolName: 'read',
      targetPath: 'src/app/payment.ts',
    });
    expect(readHint?.kind).toBe('file_hint');
    expect(readHint?.message).toContain('【Vigil 项目避坑提醒');
    expect(readHint?.message).toContain('\n');

    // 同一 Pi 会话再次 edit payment.ts（此时 sess-editor 仍在编辑）-> 触发 file_conflict（因为这是写操作）
    clock += 1000;
    const conflictHint = daemon.handleBeacon({
      kind: 'tool_start',
      agentType: 'pi',
      sessionId: 'sess-reader-pi',
      cwd: env.repoA,
      ts: clock,
      toolName: 'edit',
      targetPath: 'src/app/payment.ts',
    });
    expect(conflictHint?.kind).toBe('file_conflict');

    // 验证 Pi Beacon 对 read 工具执行 tool_execution_start 会走 sendBeaconWithHint 并注入 vigil-runtime-hint
    const hintSocketPath = path.join(env.root, 'pi-read-hint.sock');
    process.env.AGENT_PULSE_SOCKET_PATH = hintSocketPath;
    const hintSockets = new Set<Socket>();
    const hintServer = createServer((socket) => {
      hintSockets.add(socket);
      socket.on('close', () => hintSockets.delete(socket));
      socket.setEncoding('utf8');
      socket.on('data', () => {
        socket.write(
          `${JSON.stringify({
            type: 'ack',
            requestType: 'beacon',
            ok: true,
            runtimeHint: {
              kind: 'file_hint',
              message: '【Vigil 项目避坑提醒 · payment.ts】\n- 支付幂等键不可省略',
            },
          })}\n`,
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
        getSessionId: () => 'pi-read-1',
        getSessionFile: () => '/tmp/pi-read-1.jsonl',
        getCwd: () => env.repoA,
      },
    };
    await handlers.get('tool_execution_start')?.(
      { toolName: 'read', toolCallId: 'r1', args: { path: 'src/app/payment.ts' } },
      ctx,
    );
    expect(sentMessages).toEqual([
      {
        customType: 'vigil-runtime-hint',
        content: '【Vigil 项目避坑提醒 · payment.ts】\n- 支付幂等键不可省略',
        display: false,
      },
    ]);
  });
});
