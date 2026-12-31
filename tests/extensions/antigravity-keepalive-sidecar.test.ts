import { execFile } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

import { afterEach, describe, expect, it } from 'vitest';

// @ts-expect-error -- standalone Node ESM sidecar script
import {
  processQueueOnce,
  resolveAgentApiExecutable,
  SIDECAR_VERSION,
  writeHeartbeat,
} from '../../extensions/antigravity-keepalive/sidecars/keepalive/keepalive-sidecar.mjs';

const execFileAsync = promisify(execFile);
const tempDirs: string[] = [];

async function makeTempDir(prefix = 'vigil-agy-sidecar-'): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function writeJson(filePath: string, data: unknown): Promise<void> {
  await mkdir(path.dirname(filePath), { recursive: true });
  await writeFile(filePath, JSON.stringify(data), 'utf8');
}

function enabledPolicy(overrides: Record<string, unknown> = {}) {
  return {
    version: 1,
    updatedAt: Date.now(),
    enabled: true,
    pauseOnBattery: true,
    hostPresence: {
      isSleeping: false,
      isScreenLocked: false,
      isLowPowerMode: false,
      isOnBattery: false,
    },
    ...overrides,
  };
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

describe('Antigravity keepalive sidecar bundle', () => {
  it('plugin.json 与 sidecar.json 符合最小零污染插件契约', async () => {
    const pluginRoot = path.resolve('extensions/antigravity-keepalive');
    const pluginJson = JSON.parse(
      await readFile(path.join(pluginRoot, 'plugin.json'), 'utf8'),
    ) as Record<string, unknown>;
    expect(pluginJson.name).toBe('vigil-keepalive');
    expect(pluginJson.displayName).toBe('Vigil Keepalive Sidecar');
    expect(pluginJson.version).toBe('0.1.0');
    expect(pluginJson.mcpServers).toBeUndefined();
    expect(pluginJson.hooks).toBeUndefined();
    expect(pluginJson.rules).toBeUndefined();

    const sidecarJson = JSON.parse(
      await readFile(path.join(pluginRoot, 'sidecars/keepalive/sidecar.json'), 'utf8'),
    ) as Record<string, unknown>;
    expect(sidecarJson.command).toBe('node');
    expect(sidecarJson.args).toEqual(['keepalive-sidecar.mjs']);
    expect(sidecarJson.restart_policy).toBe('always');
    expect(sidecarJson.agent_permissions).toEqual({ allows_user_interactions: false });
  });

  it('resolveAgentApiExecutable 按 env -> PATH -> ~/.gemini/antigravity/bin 顺序查找可执行文件', async () => {
    const root = await makeTempDir();
    const envExe = path.join(root, 'env-agentapi');
    const pathDir = path.join(root, 'bin');
    const pathExe = path.join(pathDir, 'agentapi');
    const homeDir = path.join(root, 'home');
    const homeExe = path.join(homeDir, '.gemini', 'antigravity', 'bin', 'agentapi');

    await mkdir(pathDir, { recursive: true });
    await mkdir(path.dirname(homeExe), { recursive: true });
    await writeFile(envExe, '#!/bin/sh\nexit 0\n', 'utf8');
    await writeFile(pathExe, '#!/bin/sh\nexit 0\n', 'utf8');
    await writeFile(homeExe, '#!/bin/sh\nexit 0\n', 'utf8');
    await chmod(pathExe, 0o755);
    await chmod(homeExe, 0o755);

    // envExe 不可执行时跳过，回退到 PATH
    expect(
      resolveAgentApiExecutable({ ANTIGRAVITY_AGENTAPI_EXE: envExe, PATH: pathDir }, homeDir),
    ).toEqual({ available: true, cmd: pathExe, baseArgs: [] });

    await chmod(envExe, 0o755);
    expect(
      resolveAgentApiExecutable({ ANTIGRAVITY_AGENTAPI_EXE: envExe, PATH: pathDir }, homeDir),
    ).toEqual({ available: true, cmd: envExe, baseArgs: [] });

    expect(resolveAgentApiExecutable({ PATH: '' }, homeDir)).toEqual({
      available: true,
      cmd: homeExe,
      baseArgs: [],
    });

    expect(resolveAgentApiExecutable({ PATH: '' }, path.join(root, 'empty-home'))).toEqual({
      available: false,
      cmd: null,
      baseArgs: [],
    });
  });

  it('writeHeartbeat 原子写入心跳文件', async () => {
    const baseDir = await makeTempDir();
    const now = 1_700_000_000_000;
    const hb = writeHeartbeat(baseDir, {
      env: { ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:4242' },
      agentapi: { available: true, cmd: '/usr/local/bin/agentapi' },
      now,
    });
    expect(hb.version).toBe(SIDECAR_VERSION);
    expect(hb.agentapiAvailable).toBe(true);
    expect(hb.hasLsAddress).toBe(true);
    expect(hb.updatedAt).toBe(now);

    const disk = JSON.parse(
      await readFile(path.join(baseDir, 'keepalive-sidecar-heartbeat.json'), 'utf8'),
    ) as Record<string, unknown>;
    expect(disk).toEqual(hb);
  });

  it('严格按 createdAt 顺序每次最多执行 1 条，并校验 policy / deadline / prompt / conversationId', async () => {
    const baseDir = await makeTempDir();
    const now = 1_700_000_100_000;
    const queueDir = path.join(baseDir, 'keepalive-queue');
    const receiptsDir = path.join(baseDir, 'keepalive-receipts');

    const calls: Array<{ cmd: string; args: string[] }> = [];
    const execAgentApi = async (cmd: string, args: string[]) => {
      calls.push({ cmd, args });
      return { ok: true, exitCode: 0, error: null };
    };

    // 1. 策略禁用 -> policy_guard
    await writeJson(path.join(baseDir, 'keepalive-policy.json'), enabledPolicy({ enabled: false }));
    await writeJson(path.join(queueDir, 'q1.json'), {
      requestId: 'req-policy',
      conversationId: 'conv-1',
      nonce: 'n1',
      prompt: '[vigil-keepalive:n1] ping',
      createdAt: now - 5_000,
      deadlineMs: now + 30_000,
    });
    const r1 = await processQueueOnce(baseDir, {
      now,
      execAgentApi,
      agentapi: { available: true, cmd: '/bin/agentapi' },
      hasLsAddress: true,
    });
    expect(r1?.skippedReason).toBe('policy_guard');
    expect(calls).toHaveLength(0);

    // 2. 主机睡眠 -> policy_guard
    await writeJson(
      path.join(baseDir, 'keepalive-policy.json'),
      enabledPolicy({ hostPresence: { isSleeping: true } }),
    );
    await writeJson(path.join(queueDir, 'q2.json'), {
      requestId: 'req-sleep',
      conversationId: 'conv-1',
      nonce: 'n2',
      prompt: '[vigil-keepalive:n2] ping',
      createdAt: now - 4_000,
      deadlineMs: now + 30_000,
    });
    const r2 = await processQueueOnce(baseDir, {
      now,
      execAgentApi,
      agentapi: { available: true, cmd: '/bin/agentapi' },
      hasLsAddress: true,
    });
    expect(r2?.skippedReason).toBe('policy_guard');
    expect(calls).toHaveLength(0);

    // 2b. 当前会话在 pausedSessionIds 中 -> policy_guard；其他未暂停会话不受影响
    await writeJson(
      path.join(baseDir, 'keepalive-policy.json'),
      enabledPolicy({ pausedSessionIds: ['conv-paused'] }),
    );
    await writeJson(path.join(queueDir, 'q2b.json'), {
      requestId: 'req-paused-session',
      conversationId: 'conv-paused',
      nonce: 'n2b',
      prompt: '[vigil-keepalive:n2b] ping',
      createdAt: now - 3_500,
      deadlineMs: now + 30_000,
    });
    const r2b = await processQueueOnce(baseDir, {
      now,
      execAgentApi,
      agentapi: { available: true, cmd: '/bin/agentapi' },
      hasLsAddress: true,
    });
    expect(r2b?.skippedReason).toBe('policy_guard');
    expect(calls).toHaveLength(0);

    await writeJson(path.join(queueDir, 'q2c.json'), {
      requestId: 'req-unpaused-session',
      conversationId: 'conv-other',
      nonce: 'n2c',
      prompt: '[vigil-keepalive:n2c] ping',
      createdAt: now - 3_400,
      deadlineMs: now + 30_000,
    });
    const r2c = await processQueueOnce(baseDir, {
      now,
      execAgentApi,
      agentapi: { available: true, cmd: '/bin/agentapi' },
      hasLsAddress: true,
    });
    expect(r2c?.ok).toBe(true);
    expect(calls).toEqual([
      { cmd: '/bin/agentapi', args: ['send-message', 'conv-other', '[vigil-keepalive:n2c] ping'] },
    ]);
    calls.length = 0;

    // 3. 过期 deadline -> deadline_missed
    await writeJson(path.join(baseDir, 'keepalive-policy.json'), enabledPolicy());
    await writeJson(path.join(queueDir, 'q3.json'), {
      requestId: 'req-expired',
      conversationId: 'conv-1',
      nonce: 'n3',
      prompt: '[vigil-keepalive:n3] ping',
      createdAt: now - 3_000,
      deadlineMs: now - 1,
    });
    const r3 = await processQueueOnce(baseDir, {
      now,
      execAgentApi,
      agentapi: { available: true, cmd: '/bin/agentapi' },
      hasLsAddress: true,
    });
    expect(r3?.skippedReason).toBe('deadline_missed');
    expect(calls).toHaveLength(0);

    // 4. 非法 prompt / conversationId -> invalid_request
    await writeJson(path.join(queueDir, 'q4.json'), {
      requestId: 'req-bad',
      conversationId: '../escape',
      nonce: 'n4',
      prompt: 'not-a-keepalive-prompt',
      createdAt: now - 2_000,
      deadlineMs: now + 30_000,
    });
    const r4 = await processQueueOnce(baseDir, {
      now,
      execAgentApi,
      agentapi: { available: true, cmd: '/bin/agentapi' },
      hasLsAddress: true,
    });
    expect(r4?.skippedReason).toBe('invalid_request');
    expect(calls).toHaveLength(0);

    // 5. 两条合法请求：第一次只消费 createdAt 更早的那条
    await writeJson(path.join(queueDir, 'later.json'), {
      requestId: 'req-later',
      conversationId: 'conv-2',
      nonce: 'n-later',
      prompt: '[vigil-keepalive:n-later] ping',
      createdAt: now - 500,
      deadlineMs: now + 30_000,
    });
    await writeJson(path.join(queueDir, 'earlier.json'), {
      requestId: 'req-earlier',
      conversationId: 'conv-1',
      nonce: 'n-earlier',
      prompt: '[vigil-keepalive:n-earlier] ping',
      createdAt: now - 1_500,
      deadlineMs: now + 30_000,
    });

    const r5 = await processQueueOnce(baseDir, {
      now,
      execAgentApi,
      agentapi: { available: true, cmd: '/bin/agentapi' },
      hasLsAddress: true,
    });
    expect(r5).toMatchObject({
      requestId: 'req-earlier',
      conversationId: 'conv-1',
      nonce: 'n-earlier',
      ok: true,
      exitCode: 0,
      error: null,
    });
    expect(calls).toEqual([
      { cmd: '/bin/agentapi', args: ['send-message', 'conv-1', '[vigil-keepalive:n-earlier] ping'] },
    ]);
    expect(await readdir(queueDir)).toEqual(['later.json']);

    // 6. 写入超过 1 小时的旧回执，下一 tick 应被自动清理
    await writeJson(path.join(receiptsDir, 'stale.json'), {
      requestId: 'stale',
      sentAt: now - 3_600_001,
    });
    const r6 = await processQueueOnce(baseDir, {
      now,
      execAgentApi,
      agentapi: { available: true, cmd: '/bin/agentapi' },
      hasLsAddress: true,
    });
    expect(r6?.requestId).toBe('req-later');
    const remainingReceipts = await readdir(receiptsDir);
    expect(remainingReceipts).not.toContain('stale.json');
    expect(remainingReceipts).toContain('req-earlier.json');
    expect(remainingReceipts).toContain('req-later.json');
  });

  it('缺少 agentapi 或 LS 地址时跳过并写入 agentapi_unavailable 回执', async () => {
    const baseDir = await makeTempDir();
    const now = 1_700_000_200_000;
    await writeJson(path.join(baseDir, 'keepalive-policy.json'), enabledPolicy());
    await writeJson(path.join(baseDir, 'keepalive-queue', 'q.json'), {
      requestId: 'req-no-ls',
      conversationId: 'conv-1',
      nonce: 'n-no-ls',
      prompt: '[vigil-keepalive:n-no-ls] ping',
      createdAt: now - 100,
      deadlineMs: now + 30_000,
    });
    const r = await processQueueOnce(baseDir, {
      now,
      agentapi: { available: true, cmd: '/bin/agentapi' },
      hasLsAddress: false,
    });
    expect(r?.skippedReason).toBe('agentapi_unavailable');
  });

  it('CLI --data-dir --once 可独立拉起并通过 execFile 调用 fake agentapi', async () => {
    const baseDir = await makeTempDir();
    const now = Date.now();
    const fakeBin = path.join(baseDir, 'fake-agentapi');
    const logPath = path.join(baseDir, 'invocations.txt');
    await writeFile(
      fakeBin,
      `#!/bin/sh\nprintf '%s\\n' "$@" > "${logPath}"\n`,
      'utf8',
    );
    await chmod(fakeBin, 0o755);

    await writeJson(path.join(baseDir, 'keepalive-policy.json'), enabledPolicy());
    await writeJson(path.join(baseDir, 'keepalive-queue', 'cli.json'), {
      requestId: 'req-cli',
      conversationId: 'conv-cli-1',
      nonce: 'nonce-cli',
      prompt: '[vigil-keepalive:nonce-cli] keep warm',
      createdAt: now - 50,
      deadlineMs: now + 60_000,
    });

    const scriptPath = path.resolve(
      'extensions/antigravity-keepalive/sidecars/keepalive/keepalive-sidecar.mjs',
    );
    await execFileAsync(process.execPath, [scriptPath, '--data-dir', baseDir, '--once'], {
      env: {
        ...process.env,
        ANTIGRAVITY_AGENTAPI_EXE: fakeBin,
        ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:9999',
      },
    });

    const loggedArgs = (await readFile(logPath, 'utf8')).trim().split('\n');
    expect(loggedArgs).toEqual([
      'send-message',
      'conv-cli-1',
      '[vigil-keepalive:nonce-cli] keep warm',
    ]);
    const receipt = JSON.parse(
      await readFile(path.join(baseDir, 'keepalive-receipts', 'req-cli.json'), 'utf8'),
    ) as Record<string, unknown>;
    expect(receipt.ok).toBe(true);
    expect(receipt.exitCode).toBe(0);
    const hb = JSON.parse(
      await readFile(path.join(baseDir, 'keepalive-sidecar-heartbeat.json'), 'utf8'),
    ) as Record<string, unknown>;
    expect(hb.agentapiAvailable).toBe(true);
    expect(hb.hasLsAddress).toBe(true);
  });

  it('ANTIGRAVITY_AGENTAPI_EXE 指向 language_server 主二进制时自动前置 agentapi 子命令', async () => {
    const baseDir = await makeTempDir();
    const now = Date.now();
    const fakeLs = path.join(baseDir, 'language_server');
    const logPath = path.join(baseDir, 'ls-invocations.txt');
    await writeFile(fakeLs, `#!/bin/sh\nprintf '%s\\n' "$@" > "${logPath}"\n`, 'utf8');
    await chmod(fakeLs, 0o755);

    const resolved = resolveAgentApiExecutable({ ANTIGRAVITY_AGENTAPI_EXE: fakeLs }, baseDir);
    expect(resolved).toEqual({
      available: true,
      cmd: fakeLs,
      baseArgs: ['agentapi'],
    });

    await writeJson(path.join(baseDir, 'keepalive-policy.json'), enabledPolicy());
    await writeJson(path.join(baseDir, 'keepalive-queue', 'ls.json'), {
      requestId: 'req-ls',
      conversationId: 'conv-ls-1',
      nonce: 'nonce-ls',
      prompt: '[vigil-keepalive:nonce-ls] keep warm',
      createdAt: now - 50,
      deadlineMs: now + 60_000,
    });

    const receipt = await processQueueOnce(baseDir, {
      now,
      env: { ANTIGRAVITY_AGENTAPI_EXE: fakeLs, ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:9999' },
      homeDir: baseDir,
      hasLsAddress: true,
    });
    expect(receipt?.ok).toBe(true);
    const loggedArgs = (await readFile(logPath, 'utf8')).trim().split('\n');
    expect(loggedArgs).toEqual([
      'agentapi',
      'send-message',
      'conv-ls-1',
      '[vigil-keepalive:nonce-ls] keep warm',
    ]);
  });
});
