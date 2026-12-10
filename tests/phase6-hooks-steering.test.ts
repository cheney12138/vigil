import { createHash, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { handleAgyPreToolUse } from '../src/app/agy-hook.js';
import { handleClaudeHook } from '../src/app/claude-hook.js';
import { handleCodexHook } from '../src/app/codex-hook.js';
import { handleCopilotHook } from '../src/app/copilot-hook.js';
import type { InteractionRequest, RuntimeGuardrailHint } from '../src/ports/index.js';
// @ts-expect-error -- JS/untyped Pi extension with @ts-nocheck
import agentPulseBeacon from '../extensions/pi/agent-pulse-beacon.ts';

const tempDirs: string[] = [];
const prevHomeEnv = process.env.HOME;
const prevSocketEnv = process.env.AGENT_PULSE_SOCKET_PATH;

async function makeTempDir(prefix = 'vigil-phase6-steer-'): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function normalizeCwdKey(cwd: string): string {
  const normalized = cwd.replace(/\\/gu, '/').trim();
  if (normalized.length <= 1) return normalized;
  return normalized.replace(/\/+$/u, '');
}

function normalizeSid(sessionId?: string): string | undefined {
  const trimmed = sessionId?.trim();
  if (!trimmed || trimmed.toLowerCase() === 'unknown') return undefined;
  return trimmed;
}

function steeringFilePath(
  steeringDir: string,
  cwd: string,
  mode: 'hard_brake' | 'soft_inject',
  sessionId?: string,
): string {
  const cwdHash = createHash('sha256').update(normalizeCwdKey(cwd)).digest('hex').slice(0, 16);
  const normSid = normalizeSid(sessionId);
  const ext = mode === 'soft_inject' ? '.soft.json' : '.json';
  if (normSid !== undefined) {
    const sidHash = createHash('sha256').update(normSid).digest('hex').slice(0, 16);
    return path.join(steeringDir, `${cwdHash}__sid_${sidHash}${ext}`);
  }
  return path.join(steeringDir, `${cwdHash}${ext}`);
}

async function writeSteeringSlot(params: {
  readonly steeringDir: string;
  readonly cwd: string;
  readonly sessionId?: string;
  readonly mode: 'hard_brake' | 'soft_inject';
  readonly message: string;
}): Promise<string> {
  await mkdir(params.steeringDir, { recursive: true });
  const filePath = steeringFilePath(params.steeringDir, params.cwd, params.mode, params.sessionId);
  const now = Date.now();
  const payload = {
    id: randomUUID(),
    cwd: normalizeCwdKey(params.cwd),
    ...(params.sessionId !== undefined ? { sessionId: params.sessionId } : {}),
    mode: params.mode,
    message: params.message,
    createdAt: now,
    expiresAt: now + 15 * 60 * 1000,
  };
  await writeFile(filePath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
  return filePath;
}

afterEach(async () => {
  if (prevHomeEnv === undefined) delete process.env.HOME;
  else process.env.HOME = prevHomeEnv;

  if (prevSocketEnv === undefined) delete process.env.AGENT_PULSE_SOCKET_PATH;
  else process.env.AGENT_PULSE_SOCKET_PATH = prevSocketEnv;

  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  }
});

describe('Phase 6A: 常规交互式会话实时纠偏 / 急停 + 无窗防乱推护栏零扩面', () => {
  it('1. Claude Hook（常规非无窗 cwd）：soft_inject 走无阻塞 additionalContext，hard_brake 走 deny，git commit 不触发无窗护栏', async () => {
    const fakeHome = await makeTempDir();
    const interactiveCwd = path.join(fakeHome, 'projects', 'my-app');
    const steeringDir = path.join(fakeHome, '.agentpulse', 'steering');
    const emptyPolicyPath = path.join(fakeHome, 'missing-rules.json');
    await mkdir(interactiveCwd, { recursive: true });

    await writeSteeringSlot({
      steeringDir,
      cwd: interactiveCwd,
      sessionId: 'cl-int-1',
      mode: 'soft_inject',
      message: '请补充边界测试',
    });

    const softRes = await handleClaudeHook(
      {
        hook_event_name: 'PreToolUse',
        session_id: 'cl-int-1',
        cwd: interactiveCwd,
        tool_name: 'Read',
        tool_input: { file_path: 'src/index.ts' },
      },
      {
        homeDir: fakeHome,
        steeringDir,
        globalPolicyPath: emptyPolicyPath,
        sendBeacon: () => undefined,
      },
    );
    expect(softRes.stdoutJson).toEqual({
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        additionalContext: expect.stringContaining('请补充边界测试'),
      },
    });

    await writeSteeringSlot({
      steeringDir,
      cwd: interactiveCwd,
      sessionId: 'cl-int-1',
      mode: 'hard_brake',
      message: '立即停止重构',
    });

    const brakeRes = await handleClaudeHook(
      {
        hook_event_name: 'PreToolUse',
        session_id: 'cl-int-1',
        cwd: interactiveCwd,
        tool_name: 'Bash',
        tool_input: { command: 'npm test' },
      },
      {
        homeDir: fakeHome,
        steeringDir,
        globalPolicyPath: emptyPolicyPath,
        sendBeacon: () => undefined,
      },
    );
    expect(brakeRes.stdoutJson).toMatchObject({
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'deny',
        permissionDecisionReason: expect.stringContaining('立即停止重构'),
      },
    });

    const interactions: InteractionRequest[] = [];
    const gitCommitRes = await handleClaudeHook(
      {
        hook_event_name: 'PreToolUse',
        session_id: 'cl-int-1',
        cwd: interactiveCwd,
        tool_name: 'Bash',
        tool_input: { command: 'git commit -m "test"' },
      },
      {
        homeDir: fakeHome,
        steeringDir,
        globalPolicyPath: emptyPolicyPath,
        sendBeacon: () => undefined,
        requestInteraction: async (req) => {
          interactions.push(req);
          return { requestId: req.requestId, action: 'deny' };
        },
      },
    );
    expect(gitCommitRes).toEqual({});
    expect(interactions).toHaveLength(0);
  });

  it('2. Codex Hook（常规非无窗 cwd）：soft_inject 与 runtimeHint 正常拼接，hard_brake 走 deny，git commit 不触发无窗护栏', async () => {
    const fakeHome = await makeTempDir();
    const interactiveCwd = path.join(fakeHome, 'projects', 'codex-app');
    const steeringDir = path.join(fakeHome, '.agentpulse', 'steering');
    const emptyPolicyPath = path.join(fakeHome, 'missing-rules.json');
    const configTomlPath = path.join(fakeHome, 'missing-config.toml');
    await mkdir(interactiveCwd, { recursive: true });

    await writeSteeringSlot({
      steeringDir,
      cwd: interactiveCwd,
      sessionId: 'cx-int-1',
      mode: 'soft_inject',
      message: '只改 domain 层',
    });

    const softRes = await handleCodexHook(
      {
        hook_event_name: 'PreToolUse',
        session_id: 'cx-int-1',
        cwd: interactiveCwd,
        tool_name: 'write_file',
        tool_input: {
          filePath: path.join(interactiveCwd, 'src', 'a.ts'),
          content: 'export const a = 1;',
        },
      },
      {
        homeDir: fakeHome,
        steeringDir,
        globalPolicyPath: emptyPolicyPath,
        configTomlPath,
        policy: { version: 1, commandGuards: [], codeRules: [], deliveryContracts: [] },
        sendBeaconWithHint: (): RuntimeGuardrailHint => ({
          kind: 'file_conflict',
          message: '[Vigil 并发协同提醒] 另一个会话正在修改 a.ts',
        }),
      },
    );
    const ctxText = (softRes.stdoutJson?.hookSpecificOutput as { additionalContext?: string })
      ?.additionalContext;
    expect(ctxText).toContain('只改 domain 层');
    expect(ctxText).toContain('[Vigil 并发协同提醒] 另一个会话正在修改 a.ts');

    await writeSteeringSlot({
      steeringDir,
      cwd: interactiveCwd,
      sessionId: 'cx-int-1',
      mode: 'hard_brake',
      message: '停止当前提交计划',
    });

    const brakeRes = await handleCodexHook(
      {
        hook_event_name: 'PreToolUse',
        session_id: 'cx-int-1',
        cwd: interactiveCwd,
        tool_name: 'shell_command',
        tool_input: { command: ['zsh', '-lc', 'npm test'] },
      },
      {
        homeDir: fakeHome,
        steeringDir,
        globalPolicyPath: emptyPolicyPath,
        configTomlPath,
        sendBeacon: () => undefined,
      },
    );
    expect(brakeRes.stdoutJson).toMatchObject({
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'deny',
        permissionDecisionReason: expect.stringContaining('停止当前提交计划'),
      },
    });

    const interactions: InteractionRequest[] = [];
    const gitCommitRes = await handleCodexHook(
      {
        hook_event_name: 'PreToolUse',
        session_id: 'cx-int-1',
        cwd: interactiveCwd,
        tool_name: 'shell_command',
        tool_input: { command: ['zsh', '-lc', 'git commit -m "test"'] },
      },
      {
        homeDir: fakeHome,
        steeringDir,
        globalPolicyPath: emptyPolicyPath,
        configTomlPath,
        sendBeacon: () => undefined,
        requestInteraction: async (req) => {
          interactions.push(req);
          return { requestId: req.requestId, action: 'deny' };
        },
      },
    );
    expect(gitCommitRes).toEqual({});
    expect(interactions).toHaveLength(0);
  });

  it('3. AGY Hook（常规 cwd）：hard_brake 走 deny；仅放 .soft.json 时不被误删或误阻断，git commit 不触发无窗护栏', async () => {
    const fakeHome = await makeTempDir();
    const interactiveCwd = path.join(fakeHome, 'projects', 'agy-app');
    const steeringDir = path.join(fakeHome, '.agentpulse', 'steering');
    const emptyPolicyPath = path.join(fakeHome, 'missing-rules.json');
    await mkdir(interactiveCwd, { recursive: true });

    const softPath = await writeSteeringSlot({
      steeringDir,
      cwd: interactiveCwd,
      sessionId: 'agy-int-1',
      mode: 'soft_inject',
      message: '软提示不应被 AGY 消费',
    });

    const softSkipRes = await handleAgyPreToolUse(
      {
        conversationId: 'agy-int-1',
        workspacePaths: [interactiveCwd],
        toolCall: { name: 'run_command', args: { CommandLine: 'git commit -m "test"' } },
      },
      {
        homeDir: fakeHome,
        steeringDir,
        globalPolicyPath: emptyPolicyPath,
        guardConfigPath: path.join(fakeHome, 'missing-guard.json'),
      },
    );
    expect(softSkipRes).toEqual({ decision: 'ask' });
    expect(existsSync(softPath)).toBe(true);

    // 验证独立 hard_brake 槽消费后文件移除
    const brakePath = await writeSteeringSlot({
      steeringDir,
      cwd: interactiveCwd,
      sessionId: 'agy-int-2',
      mode: 'hard_brake',
      message: 'AGY 紧急叫停',
    });

    const brakeRes = await handleAgyPreToolUse(
      {
        conversationId: 'agy-int-2',
        workspacePaths: [interactiveCwd],
        toolCall: { name: 'run_command', args: { CommandLine: 'npm test' } },
      },
      {
        homeDir: fakeHome,
        steeringDir,
        globalPolicyPath: emptyPolicyPath,
      },
    );
    expect(brakeRes).toEqual({
      decision: 'deny',
      reason: expect.stringContaining('AGY 紧急叫停'),
    });
    expect(existsSync(brakePath)).toBe(false);
    // 另一会话与同目录 soft_inject 均未被消费
    expect(existsSync(softPath)).toBe(true);

    // 共存场景：agy-int-1 再入队 hard_brake，消费 hard_brake 后剩余 soft_inject 仍不被下次 AGY 调用误吞
    await writeSteeringSlot({
      steeringDir,
      cwd: interactiveCwd,
      sessionId: 'agy-int-1',
      mode: 'hard_brake',
      message: 'AGY 二次紧急叫停',
    });
    const coexistBrake = await handleAgyPreToolUse(
      {
        conversationId: 'agy-int-1',
        workspacePaths: [interactiveCwd],
        toolCall: { name: 'run_command', args: { CommandLine: 'npm test' } },
      },
      {
        homeDir: fakeHome,
        steeringDir,
        globalPolicyPath: emptyPolicyPath,
      },
    );
    expect(coexistBrake).toEqual({
      decision: 'deny',
      reason: expect.stringContaining('AGY 二次紧急叫停'),
    });
    const afterBrakeFollowUp = await handleAgyPreToolUse(
      {
        conversationId: 'agy-int-1',
        workspacePaths: [interactiveCwd],
        toolCall: { name: 'run_command', args: { CommandLine: 'npm test' } },
      },
      {
        homeDir: fakeHome,
        steeringDir,
        globalPolicyPath: emptyPolicyPath,
      },
    );
    expect(afterBrakeFollowUp).toEqual({ decision: 'ask' });
  });

  it('4. Copilot Hook（常规 cwd）：hard_brake 走 deny；仅放 .soft.json 时不被误删或误阻断，git commit 不触发无窗护栏', async () => {
    const fakeHome = await makeTempDir();
    const interactiveCwd = path.join(fakeHome, 'projects', 'copilot-app');
    const steeringDir = path.join(fakeHome, '.agentpulse', 'steering');
    const emptyPolicyPath = path.join(fakeHome, 'missing-rules.json');
    await mkdir(interactiveCwd, { recursive: true });

    const softPath = await writeSteeringSlot({
      steeringDir,
      cwd: interactiveCwd,
      sessionId: 'cp-int-1',
      mode: 'soft_inject',
      message: '软提示不应被 Copilot 消费',
    });

    const softSkipRes = await handleCopilotHook(
      {
        sessionId: 'cp-int-1',
        cwd: interactiveCwd,
        toolName: 'bash',
        toolArgs: { command: 'git commit -m "test"' },
      },
      {
        eventName: 'preToolUse',
        homeDir: fakeHome,
        steeringDir,
        globalPolicyPath: emptyPolicyPath,
        sendBeacon: () => undefined,
      },
    );
    expect(softSkipRes.stdoutJson).toEqual({ permissionDecision: 'allow' });
    expect(existsSync(softPath)).toBe(true);

    const brakePath = await writeSteeringSlot({
      steeringDir,
      cwd: interactiveCwd,
      sessionId: 'cp-int-2',
      mode: 'hard_brake',
      message: 'Copilot 紧急叫停',
    });

    const brakeRes = await handleCopilotHook(
      {
        sessionId: 'cp-int-2',
        cwd: interactiveCwd,
        toolName: 'bash',
        toolArgs: { command: 'npm test' },
      },
      {
        eventName: 'preToolUse',
        homeDir: fakeHome,
        steeringDir,
        globalPolicyPath: emptyPolicyPath,
        sendBeacon: () => undefined,
      },
    );
    expect(brakeRes.stdoutJson).toMatchObject({
      permissionDecision: 'deny',
      permissionDecisionReason: expect.stringContaining('Copilot 紧急叫停'),
    });
    expect(existsSync(brakePath)).toBe(false);
    expect(existsSync(softPath)).toBe(true);

    // 共存场景：cp-int-1 再入队 hard_brake，消费后剩余 soft_inject 仍不被下次 Copilot 调用误吞
    await writeSteeringSlot({
      steeringDir,
      cwd: interactiveCwd,
      sessionId: 'cp-int-1',
      mode: 'hard_brake',
      message: 'Copilot 二次紧急叫停',
    });
    const coexistBrake = await handleCopilotHook(
      {
        sessionId: 'cp-int-1',
        cwd: interactiveCwd,
        toolName: 'bash',
        toolArgs: { command: 'npm test' },
      },
      {
        eventName: 'preToolUse',
        homeDir: fakeHome,
        steeringDir,
        globalPolicyPath: emptyPolicyPath,
        sendBeacon: () => undefined,
      },
    );
    expect(coexistBrake.stdoutJson).toMatchObject({
      permissionDecision: 'deny',
      permissionDecisionReason: expect.stringContaining('Copilot 二次紧急叫停'),
    });
    const afterBrakeFollowUp = await handleCopilotHook(
      {
        sessionId: 'cp-int-1',
        cwd: interactiveCwd,
        toolName: 'bash',
        toolArgs: { command: 'npm test' },
      },
      {
        eventName: 'preToolUse',
        homeDir: fakeHome,
        steeringDir,
        globalPolicyPath: emptyPolicyPath,
        sendBeacon: () => undefined,
      },
    );
    expect(afterBrakeFollowUp.stdoutJson).toEqual({ permissionDecision: 'allow' });
  });

  it('5. Pi Beacon（常规 cwd）：定向 sessionId 槽精准命中 soft_inject（steer 无阻塞）与 hard_brake（block），不误消费其他会话定向槽，git commit 不触发无窗护栏', async () => {
    const fakeHome = await makeTempDir();
    const interactiveCwd = path.join(fakeHome, 'projects', 'pi-app');
    const steeringDir = path.join(fakeHome, '.agentpulse', 'steering');
    await mkdir(interactiveCwd, { recursive: true });
    process.env.HOME = fakeHome;
    process.env.AGENT_PULSE_SOCKET_PATH = path.join(fakeHome, 'missing.sock');

    const sentMessages: Array<{
      msg: { customType?: string; content?: string; display?: boolean };
      options?: unknown;
    }> = [];
    const handlers = new Map<string, (event: unknown, ctx: unknown) => unknown>();
    agentPulseBeacon({
      on: (name: string, fn: (event: unknown, ctx: unknown) => unknown) => handlers.set(name, fn),
      registerTool: () => undefined,
      sendMessage: (
        msg: { customType?: string; content?: string; display?: boolean },
        options?: unknown,
      ) => {
        sentMessages.push({ msg, options });
      },
    });

    const toolCall = handlers.get('tool_call');
    if (!toolCall) throw new Error('Pi beacon did not register tool_call');

    const ctxA = {
      sessionManager: {
        getSessionId: () => 'pi-target-A',
        getSessionFile: () => '/tmp/pi-target-A.jsonl',
        getCwd: () => interactiveCwd,
      },
    };

    const softPathA = await writeSteeringSlot({
      steeringDir,
      cwd: interactiveCwd,
      sessionId: 'pi-target-A',
      mode: 'soft_inject',
      message: 'A 会话请先跑单测',
    });
    const softPathB = await writeSteeringSlot({
      steeringDir,
      cwd: interactiveCwd,
      sessionId: 'pi-target-B',
      mode: 'soft_inject',
      message: 'B 会话的私有纠偏',
    });
    const brakePathB = await writeSteeringSlot({
      steeringDir,
      cwd: interactiveCwd,
      sessionId: 'pi-target-B',
      mode: 'hard_brake',
      message: 'B 会话的私有急停',
    });

    // 会话 A 命中自身 soft_inject，走 pi.sendMessage + deliverAs: 'steer' 无阻塞放行
    const softResA = await toolCall(
      { toolName: 'bash', toolCallId: 'p1', input: { command: 'git commit -m "test"' } },
      ctxA,
    );
    expect(softResA).toBeUndefined();
    expect(sentMessages).toHaveLength(1);
    expect(sentMessages[0]?.msg).toMatchObject({
      customType: 'vigil-headless-steering',
      display: false,
      content: expect.stringContaining('A 会话请先跑单测'),
    });
    expect(sentMessages[0]?.options).toEqual({ deliverAs: 'steer' });
    expect(existsSync(softPathA)).toBe(false);
    // 绝不误消费同目录会话 B 的定向槽
    expect(existsSync(softPathB)).toBe(true);
    expect(existsSync(brakePathB)).toBe(true);

    // 会话 A 定向 hard_brake -> block: true，仍不碰会话 B 槽位
    const brakePathA = await writeSteeringSlot({
      steeringDir,
      cwd: interactiveCwd,
      sessionId: 'pi-target-A',
      mode: 'hard_brake',
      message: 'A 会话紧急叫停',
    });
    const brakeResA = (await toolCall(
      { toolName: 'read', toolCallId: 'p2', input: { path: 'README.md' } },
      ctxA,
    )) as { block?: boolean; reason?: string } | undefined;
    expect(brakeResA?.block).toBe(true);
    expect(brakeResA?.reason).toContain('A 会话紧急叫停');
    expect(existsSync(brakePathA)).toBe(false);
    expect(existsSync(softPathB)).toBe(true);
    expect(existsSync(brakePathB)).toBe(true);
  });
});
