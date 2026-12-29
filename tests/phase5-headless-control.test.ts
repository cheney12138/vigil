import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { multicaExternalTaskProvider } from '../src/adapters/multica/provider.js';
import { registerExternalTaskProvider } from '../src/domain/external-task.js';

import {
  clearHeadlessSteeringSync,
  consumeHeadlessSteeringSync,
  enqueueHeadlessSteeringSync,
  isHeadlessGitGuardEnabledSync,
  peekHeadlessSteeringSync,
  persistGuardConfigFieldsSync,
} from '../src/adapters/headless-steering/fs-steering-store.js';
import { UnixSocketClient, UnixSocketServer } from '../src/adapters/ipc/index.js';
import { MulticaOrchestratorBridge } from '../src/adapters/orchestrator/multica-bridge.js';
import { handleClaudeHook } from '../src/app/claude-hook.js';
import { handleCodexHook } from '../src/app/codex-hook.js';
import { LiveDaemon } from '../src/app/live-daemon.js';
import {
  SessionEngine,
  buildWorkspaceSummaries,
  detectExecutionSurface,
  formatHeadlessSteeringMessage,
  isHeadlessOrchestratedWorkdir,
  matchHeadlessGitWriteGuard,
} from '../src/domain/index.js';
import type {
  InteractionRequest,
  InteractionResponse,
  IpcServerMessage,
  LiveIngestionPort,
  OrchestratorBridgePort,
  OrchestratorCommentRequest,
  SemanticDiagnoserPort,
} from '../src/ports/index.js';
// @ts-expect-error -- JS/untyped Pi extension with @ts-nocheck
import agentPulseBeacon, {
  consumeHeadlessSteeringSync as piConsumeHeadlessSteeringSync,
  isHeadlessGitGuardEnabledSync as piIsHeadlessGitGuardEnabledSync,
  isHeadlessOrchestratedCwd as piIsHeadlessOrchestratedCwd,
  matchHeadlessGitWriteGuard as piMatchHeadlessGitWriteGuard,
} from '../extensions/pi/agent-pulse-beacon.ts';

const tempDirs: string[] = [];
const cleanups: Array<() => Promise<void> | void> = [];
const prevSocketEnv = process.env.AGENT_PULSE_SOCKET_PATH;
const prevHomeEnv = process.env.HOME;

beforeEach(() => {
  registerExternalTaskProvider(multicaExternalTaskProvider);
});

const MULTICA_WORKDIR =
  '/Users/dev/multica_workspaces/019d57d5-a8b9-7e10-810e-a76f9eb2953c/a1b2c3d4/workdir';
const INTERACTIVE_REPO = '/Users/dev/agentBuild';

async function makeTempDir(prefix = 'vigil-phase5-'): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function waitFor(probe: () => boolean, label: string, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!probe()) {
    if (Date.now() > deadline) {
      throw new Error(`timeout waiting for ${label}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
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

function createPiToolCallHandler(cwd: string, sessionId = 'pi-headless-test') {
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

  if (prevHomeEnv === undefined) delete process.env.HOME;
  else process.env.HOME = prevHomeEnv;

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
// 1. 纯领域执行面识别 & 无窗 Git 写操作护栏
// ============================================================================

describe('Phase 5 纯领域：detectExecutionSurface 与 matchHeadlessGitWriteGuard', () => {
  it('正确识别 multica_workspaces 与普通交互项目目录', () => {
    expect(isHeadlessOrchestratedWorkdir(MULTICA_WORKDIR)).toBe(true);
    expect(
      isHeadlessOrchestratedWorkdir('multica_workspaces/ws-12345678/task-abcdef/workdir'),
    ).toBe(true);
    expect(isHeadlessOrchestratedWorkdir(INTERACTIVE_REPO)).toBe(false);
    expect(isHeadlessOrchestratedWorkdir('/Users/dev/my_multica_workspaces_notes')).toBe(false);

    expect(detectExecutionSurface({ cwd: MULTICA_WORKDIR })).toBe('headless_orchestrated');
    expect(detectExecutionSurface({ cwd: INTERACTIVE_REPO })).toBe('interactive');
    expect(detectExecutionSurface({ cwd: INTERACTIVE_REPO, hasExternalTask: true })).toBe(
      'headless_orchestrated',
    );
    expect(detectExecutionSurface({ cwd: INTERACTIVE_REPO, headlessEnvFlag: true })).toBe(
      'headless_orchestrated',
    );
  });

  it('精确匹配 git push / git commit 及其链式/前置变量/全局参数形态，放行只读与 dry-run 与 echo', () => {
    expect(matchHeadlessGitWriteGuard('git push')?.kind).toBe('git_push');
    expect(matchHeadlessGitWriteGuard('git commit -m "feat: x"')?.kind).toBe('git_commit');
    expect(matchHeadlessGitWriteGuard('git commit -n -m "bypass hook"')?.kind).toBe('git_commit');
    expect(matchHeadlessGitWriteGuard('FOO=1 git -C /tmp/repo push origin main')?.kind).toBe(
      'git_push',
    );
    expect(matchHeadlessGitWriteGuard('npm test && git commit -m x && git push')?.kind).toBe(
      'git_push',
    );
    expect(matchHeadlessGitWriteGuard('npm test && git commit -m "wip"')?.kind).toBe('git_commit');

    expect(matchHeadlessGitWriteGuard('git status')).toBeUndefined();
    expect(matchHeadlessGitWriteGuard('git diff HEAD~1')).toBeUndefined();
    expect(matchHeadlessGitWriteGuard('git log --oneline -n 5')).toBeUndefined();
    expect(matchHeadlessGitWriteGuard('git show HEAD')).toBeUndefined();
    expect(matchHeadlessGitWriteGuard('git branch -a')).toBeUndefined();
    expect(matchHeadlessGitWriteGuard('git push --dry-run origin main')).toBeUndefined();
    expect(matchHeadlessGitWriteGuard('git push -n origin main')).toBeUndefined();
    expect(matchHeadlessGitWriteGuard('git push --help')).toBeUndefined();
    expect(matchHeadlessGitWriteGuard('git commit --dry-run -m "x"')).toBeUndefined();
    expect(matchHeadlessGitWriteGuard('git commit --help')).toBeUndefined();
    expect(matchHeadlessGitWriteGuard('echo "git push"')).toBeUndefined();
    expect(matchHeadlessGitWriteGuard('grep "git commit" src/app.ts')).toBeUndefined();

    // P0/P1 comment, -opushoption, env -S, timeout float, bash --rcfile / -c --, eval, xargs
    expect(matchHeadlessGitWriteGuard("# don't break\ngit push origin main")?.kind).toBe('git_push');
    expect(matchHeadlessGitWriteGuard('git push -opushoption origin main')?.kind).toBe('git_push');
    expect(matchHeadlessGitWriteGuard('env -S "git push origin main"')?.kind).toBe('git_push');
    expect(matchHeadlessGitWriteGuard('timeout 0.5 git push origin main')?.kind).toBe('git_push');
    expect(matchHeadlessGitWriteGuard('bash --rcfile /dev/null -c "git push"')?.kind).toBe('git_push');
    expect(matchHeadlessGitWriteGuard('bash -c -- "git push"')?.kind).toBe('git_push');
    expect(matchHeadlessGitWriteGuard('eval "git push"')?.kind).toBe('git_push');
    expect(matchHeadlessGitWriteGuard('echo main | xargs -I{} git push origin {}')?.kind).toBe('git_push');
  });
});

// ============================================================================
// 2. Steering 原子存储 & Guard Config 合并持久化
// ============================================================================

describe('Phase 5 存储：fs-steering-store 原子排队、单次消费、TTL 与 session 过滤', () => {
  it('支持 enqueue -> peek -> 原子单次 consume -> 二次 consume 返回 undefined', async () => {
    const dir = await makeTempDir();
    const steeringDir = path.join(dir, 'steering');

    const enqueued = enqueueHeadlessSteeringSync({
      cwd: `${MULTICA_WORKDIR}/`,
      mode: 'soft_inject',
      message: '请只修改 domain 层，不要碰 UI',
      nowMs: 1_000,
      steeringDir,
    });
    expect(enqueued.mode).toBe('soft_inject');

    const peeked = peekHeadlessSteeringSync(MULTICA_WORKDIR, { nowMs: 2_000, steeringDir });
    expect(peeked?.id).toBe(enqueued.id);
    expect(peeked?.message).toBe('请只修改 domain 层，不要碰 UI');

    const consumed = consumeHeadlessSteeringSync(MULTICA_WORKDIR, {
      nowMs: 3_000,
      steeringDir,
    });
    expect(consumed?.id).toBe(enqueued.id);
    expect(consumed?.formattedHookMessage).toBe(
      formatHeadlessSteeringMessage({
        mode: 'soft_inject',
        message: '请只修改 domain 层，不要碰 UI',
      }),
    );

    // 原子单次消费：二次消费与 peek 均返回 undefined
    expect(
      consumeHeadlessSteeringSync(MULTICA_WORKDIR, { nowMs: 4_000, steeringDir }),
    ).toBeUndefined();
    expect(peekHeadlessSteeringSync(MULTICA_WORKDIR, { nowMs: 4_000, steeringDir })).toBeUndefined();
  });

  it('校验 TTL 过期、sessionId 过滤与主动 clear', async () => {
    const dir = await makeTempDir();
    const steeringDir = path.join(dir, 'steering');

    enqueueHeadlessSteeringSync({
      cwd: MULTICA_WORKDIR,
      sessionId: 'sess-target',
      mode: 'hard_brake',
      message: '立即停手',
      ttlMs: 5_000,
      nowMs: 10_000,
      steeringDir,
    });

    // 非目标 sessionId 不消费
    expect(
      consumeHeadlessSteeringSync(MULTICA_WORKDIR, {
        sessionId: 'sess-other',
        nowMs: 11_000,
        steeringDir,
      }),
    ).toBeUndefined();

    // 过期后自动失效并清理
    expect(
      peekHeadlessSteeringSync(MULTICA_WORKDIR, { nowMs: 15_001, steeringDir }),
    ).toBeUndefined();
    expect(
      consumeHeadlessSteeringSync(MULTICA_WORKDIR, {
        sessionId: 'sess-target',
        nowMs: 15_001,
        steeringDir,
      }),
    ).toBeUndefined();

    // 重新入队后 clear 成功移除
    enqueueHeadlessSteeringSync({
      cwd: MULTICA_WORKDIR,
      mode: 'soft_inject',
      message: '测试撤销',
      nowMs: 20_000,
      steeringDir,
    });
    expect(clearHeadlessSteeringSync(MULTICA_WORKDIR, { steeringDir })).toBe(true);
    expect(clearHeadlessSteeringSync(MULTICA_WORKDIR, { steeringDir })).toBe(false);
    expect(peekHeadlessSteeringSync(MULTICA_WORKDIR, { nowMs: 21_000, steeringDir })).toBeUndefined();
  });

  it('guard-config.json 中 headlessGitGuardEnabled 默认为 true 且合并写入不覆盖旧字段', async () => {
    const fakeHome = await makeTempDir();
    expect(isHeadlessGitGuardEnabledSync(fakeHome)).toBe(true);

    persistGuardConfigFieldsSync({ dangerousCommandGuardEnabled: true }, fakeHome);
    expect(isHeadlessGitGuardEnabledSync(fakeHome)).toBe(true);

    persistGuardConfigFieldsSync({ headlessGitGuardEnabled: false }, fakeHome);
    expect(isHeadlessGitGuardEnabledSync(fakeHome)).toBe(false);

    const saved = JSON.parse(
      await readFile(path.join(fakeHome, '.agentpulse', 'guard-config.json'), 'utf8'),
    ) as { dangerousCommandGuardEnabled?: boolean; headlessGitGuardEnabled?: boolean };
    expect(saved.dangerousCommandGuardEnabled).toBe(true);
    expect(saved.headlessGitGuardEnabled).toBe(false);
  });
});

// ============================================================================
// 3. MulticaOrchestratorBridge 适配器
// ============================================================================

describe('Phase 5 适配器：MulticaOrchestratorBridge', () => {
  it('通过 stdin 安全传递多行中文内容并校验 issueId 合法性', async () => {
    const calls: Array<{ args: readonly string[]; stdinText: string; timeoutMs: number }> = [];
    const bridge = new MulticaOrchestratorBridge({
      execCli: async (args, stdinText, timeoutMs) => {
        calls.push({ args, stdinText, timeoutMs });
        return { stdout: '{"ok":true}', stderr: '' };
      },
    });

    expect(bridge.canHandle({ cwd: MULTICA_WORKDIR })).toBe(true);
    expect(bridge.canHandle({ cwd: INTERACTIVE_REPO })).toBe(false);
    expect(bridge.canHandle({ cwd: INTERACTIVE_REPO, issueId: 'VIG-42' })).toBe(true);

    const multiLineContent = '第一行：停止修改前端\n第二行：请补齐单测并返回结果 🚀';
    const okResult = await bridge.postFollowUpComment({
      provider: 'multica',
      issueId: '019d57d5-a8b9-7e10-810e-a76f9eb2953c',
      content: multiLineContent,
      cwd: MULTICA_WORKDIR,
    });
    expect(okResult.ok).toBe(true);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.args).toEqual([
      'issue',
      'comment',
      'add',
      '019d57d5-a8b9-7e10-810e-a76f9eb2953c',
      '--workspace-id',
      '019d57d5-a8b9-7e10-810e-a76f9eb2953c',
      '--content-stdin',
      '--output',
      'json',
    ]);
    expect(calls[0]?.stdinText).toBe(multiLineContent);

    // 显式传 workspaceId 时优先透传 --workspace-id（不依赖本机默认 config.json）
    const explicitWsRes = await bridge.postFollowUpComment({
      provider: 'multica',
      issueId: 'VIG-1874',
      content: '继续排查',
      workspaceId: '11111111-2222-3333-4444-555555555555',
    });
    expect(explicitWsRes.ok).toBe(true);
    expect(calls[1]?.args).toEqual([
      'issue',
      'comment',
      'add',
      'VIG-1874',
      '--workspace-id',
      '11111111-2222-3333-4444-555555555555',
      '--content-stdin',
      '--output',
      'json',
    ]);

    // 注入/非法 issueId 直接拒绝，不调用 CLI
    const badResult = await bridge.postFollowUpComment({
      provider: 'multica',
      issueId: 'abc; rm -rf /',
      content: 'test',
    });
    expect(badResult.ok).toBe(false);
    expect(badResult.error).toBe('INVALID_ISSUE_ID');
    expect(calls).toHaveLength(2);

    const emptyResult = await bridge.postFollowUpComment({
      provider: 'multica',
      issueId: 'VIG-12',
      content: '   ',
    });
    expect(emptyResult.ok).toBe(false);
    expect(emptyResult.error).toBe('EMPTY_CONTENT');
  });
});

// ============================================================================
// 4. 严格隔离红线（交互式 GUI/TUI 零干扰 vs 无窗托管全面生效）
// ============================================================================

describe('Phase 5 隔离红线：Claude / Codex / Pi Hook 与 WorkWave', () => {
  it('交互式目录完全跳过 P7 无窗防乱推护栏（且支持 Phase 6A 主动纠偏）；无窗 Multica 目录完整触发 P7 门禁与 S4 纠偏', async () => {
    const fakeHome = await makeTempDir();
    const emptyPolicyPath = path.join(fakeHome, 'missing-rules.json');

    const interactiveInteractions: InteractionRequest[] = [];
    const claudeInteractive = await handleClaudeHook(
      {
        hook_event_name: 'PreToolUse',
        session_id: 'claude-interactive',
        cwd: INTERACTIVE_REPO,
        tool_name: 'Bash',
        tool_input: { command: 'git push origin main' },
      },
      {
        homeDir: fakeHome,
        globalPolicyPath: emptyPolicyPath,
        sendBeacon: async () => true,
        requestInteraction: async (req) => {
          interactiveInteractions.push(req);
          return { requestId: req.requestId, action: 'allow' };
        },
      },
    );
    expect(claudeInteractive).toEqual({});
    expect(interactiveInteractions).toHaveLength(0);

    // Phase 6A：用户在常规交互式会话主动下发实时急停时应准确消费，且仍不触发 P7 弹窗
    enqueueHeadlessSteeringSync({
      cwd: INTERACTIVE_REPO,
      sessionId: 'claude-interactive',
      mode: 'hard_brake',
      message: '交互式会话主动急停',
      steeringDir: path.join(fakeHome, '.agentpulse', 'steering'),
    });
    const claudeInteractiveBrake = await handleClaudeHook(
      {
        hook_event_name: 'PreToolUse',
        session_id: 'claude-interactive',
        cwd: INTERACTIVE_REPO,
        tool_name: 'Bash',
        tool_input: { command: 'git status' },
      },
      {
        homeDir: fakeHome,
        globalPolicyPath: emptyPolicyPath,
        sendBeacon: async () => true,
        requestInteraction: async (req) => {
          interactiveInteractions.push(req);
          return { requestId: req.requestId, action: 'allow' };
        },
      },
    );
    expect(claudeInteractiveBrake.stdoutJson).toMatchObject({
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'deny',
        permissionDecisionReason: expect.stringContaining('交互式会话主动急停'),
      },
    });
    expect(interactiveInteractions).toHaveLength(0);

    const codexInteractive = await handleCodexHook(
      {
        hook_event_name: 'PreToolUse',
        session_id: 'codex-interactive',
        cwd: INTERACTIVE_REPO,
        tool_name: 'shell_command',
        tool_input: { command: ['zsh', '-lc', 'git commit -m "wip"'] },
      },
      {
        homeDir: fakeHome,
        globalPolicyPath: emptyPolicyPath,
        codexRoot: path.join(fakeHome, '.codex'),
        sendBeacon: async () => true,
        requestInteraction: async (req) => {
          interactiveInteractions.push(req);
          return { requestId: req.requestId, action: 'allow' };
        },
      },
    );
    expect(codexInteractive).toEqual({});
    expect(interactiveInteractions).toHaveLength(0);

    // 无窗目录：1) Claude PreToolUse 触发 P7 并把拒绝理由回注模型
    const claudeRequests: InteractionRequest[] = [];
    const claudePushDeny = await handleClaudeHook(
      {
        hook_event_name: 'PreToolUse',
        session_id: 'claude-headless',
        cwd: MULTICA_WORKDIR,
        tool_name: 'Bash',
        tool_input: { command: 'git push origin main' },
      },
      {
        homeDir: fakeHome,
        globalPolicyPath: emptyPolicyPath,
        sendBeacon: async () => true,
        requestInteraction: async (req) => {
          claudeRequests.push(req);
          return {
            requestId: req.requestId,
            action: 'deny',
            reason: '请先跑完单测再 push',
          };
        },
      },
    );
    expect(claudeRequests).toHaveLength(1);
    expect(claudeRequests[0]?.origin).toBe('vigil_policy_hook');
    expect(claudeRequests[0]?.policyRuleLabel).toBe('无窗防乱推护栏');
    expect(claudePushDeny.stdoutJson).toEqual({
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'deny',
        permissionDecisionReason: '请先跑完单测再 push',
      },
    });

    // 2) Claude S4 soft_inject + hard_brake
    enqueueHeadlessSteeringSync({
      cwd: MULTICA_WORKDIR,
      sessionId: 'claude-headless',
      mode: 'soft_inject',
      message: '先补单测',
      steeringDir: path.join(fakeHome, '.agentpulse', 'steering'),
    });
    const claudeSoft = await handleClaudeHook(
      {
        hook_event_name: 'PreToolUse',
        session_id: 'claude-headless',
        cwd: MULTICA_WORKDIR,
        tool_name: 'Read',
        tool_input: { file_path: 'src/index.ts' },
      },
      {
        homeDir: fakeHome,
        globalPolicyPath: emptyPolicyPath,
        sendBeacon: async () => true,
      },
    );
    expect(claudeSoft.stdoutJson).toEqual({
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        additionalContext: formatHeadlessSteeringMessage({
          mode: 'soft_inject',
          message: '先补单测',
        }),
      },
    });

    enqueueHeadlessSteeringSync({
      cwd: MULTICA_WORKDIR,
      sessionId: 'claude-headless',
      mode: 'hard_brake',
      message: '方向错了立即停手',
      steeringDir: path.join(fakeHome, '.agentpulse', 'steering'),
    });
    const claudeBrake = await handleClaudeHook(
      {
        hook_event_name: 'PreToolUse',
        session_id: 'claude-headless',
        cwd: MULTICA_WORKDIR,
        tool_name: 'Bash',
        tool_input: { command: 'ls -la' },
      },
      {
        homeDir: fakeHome,
        globalPolicyPath: emptyPolicyPath,
        sendBeacon: async () => true,
      },
    );
    expect(claudeBrake.stdoutJson).toEqual({
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'deny',
        permissionDecisionReason: formatHeadlessSteeringMessage({
          mode: 'hard_brake',
          message: '方向错了立即停手',
        }),
      },
    });

    // 3) Codex PreToolUse 在无窗目录放行本地 git commit，仅拦截外发 git push（避免与 push 重复审核）
    const codexRequests: InteractionRequest[] = [];
    const codexCommitAllow = await handleCodexHook(
      {
        hook_event_name: 'PreToolUse',
        session_id: 'codex-headless',
        cwd: MULTICA_WORKDIR,
        tool_name: 'shell_command',
        tool_input: { command: ['zsh', '-lc', 'git commit -m "wip"'] },
      },
      {
        homeDir: fakeHome,
        globalPolicyPath: emptyPolicyPath,
        codexRoot: path.join(fakeHome, '.codex'),
        sendBeacon: async () => true,
        requestInteraction: async (req) => {
          codexRequests.push(req);
          return { requestId: req.requestId, action: 'deny', reason: '不应弹窗' };
        },
      },
    );
    expect(codexRequests).toHaveLength(0);
    expect(codexCommitAllow).toEqual({});

    const codexPushDeny = await handleCodexHook(
      {
        hook_event_name: 'PreToolUse',
        session_id: 'codex-headless',
        cwd: MULTICA_WORKDIR,
        tool_name: 'shell_command',
        tool_input: { command: ['zsh', '-lc', 'git push origin main'] },
      },
      {
        homeDir: fakeHome,
        globalPolicyPath: emptyPolicyPath,
        codexRoot: path.join(fakeHome, '.codex'),
        sendBeacon: async () => true,
        requestInteraction: async (req) => {
          codexRequests.push(req);
          return { requestId: req.requestId, action: 'deny', reason: '不要推送到远端主分支' };
        },
      },
    );
    expect(codexRequests).toHaveLength(1);
    expect(codexRequests[0]?.origin).toBe('vigil_policy_hook');
    expect(codexRequests[0]?.policyRuleLabel).toBe('无窗防乱推护栏');
    expect(codexPushDeny.stdoutJson).toEqual({
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'deny',
        permissionDecisionReason: '不要推送到远端主分支',
      },
    });
  });

  it('Pi beacon 仅在无窗目录消费 S4 与触发 P7；WorkWave 仅在无窗标记 executionSurface', async () => {
    const fakeHome = await makeTempDir();
    const socketPath = path.join(fakeHome, 'vigil.sock');
    process.env.HOME = fakeHome;
    process.env.AGENT_PULSE_SOCKET_PATH = socketPath;

    expect(piIsHeadlessOrchestratedCwd(INTERACTIVE_REPO)).toBe(false);
    expect(piIsHeadlessOrchestratedCwd(MULTICA_WORKDIR)).toBe(true);
    expect(piIsHeadlessGitGuardEnabledSync({ homeDir: fakeHome })).toBe(true);
    expect(piMatchHeadlessGitWriteGuard('git push')?.kind).toBe('git_push');

    const { requests } = await startFakeInteractionServer(socketPath, (req) => ({
      requestId: req.requestId,
      action: 'deny',
      reason: '无窗推远端被人工拦截',
    }));

    // Pi 交互式目录：git push 零延迟放行
    const interactivePi = createPiToolCallHandler(INTERACTIVE_REPO, 'pi-int-1');
    const interactiveRes = await interactivePi.toolCall(
      { toolName: 'bash', toolCallId: 'call-1', input: { command: 'git push origin main' } },
      interactivePi.ctx,
    );
    expect(interactiveRes).toBeUndefined();
    expect(requests).toHaveLength(0);

    // Pi 无窗目录：先验证 S4 消费，再验证 P7 拦截
    enqueueHeadlessSteeringSync({
      cwd: MULTICA_WORKDIR,
      sessionId: 'pi-hl-1',
      mode: 'soft_inject',
      message: '注意保留兼容字段',
      steeringDir: path.join(fakeHome, '.agentpulse', 'steering'),
    });
    const headlessPi = createPiToolCallHandler(MULTICA_WORKDIR, 'pi-hl-1');
    const steerRes = await headlessPi.toolCall(
      { toolName: 'read', toolCallId: 'call-2', input: { path: 'README.md' } },
      headlessPi.ctx,
    );
    expect(steerRes).toEqual({
      block: true,
      reason: formatHeadlessSteeringMessage({
        mode: 'soft_inject',
        message: '注意保留兼容字段',
      }),
    });
    expect(piConsumeHeadlessSteeringSync(MULTICA_WORKDIR, 'pi-hl-1', { homeDir: fakeHome })).toBeUndefined();

    // 无窗目录先执行本地 git commit 再执行 git push，仅在 git push 时弹窗一次
    const commitRes = await headlessPi.toolCall(
      { toolName: 'bash', toolCallId: 'call-commit', input: { command: 'git commit -m "wip"' } },
      headlessPi.ctx,
    );
    expect(commitRes).toBeUndefined();
    expect(requests).toHaveLength(0);

    const pushRes = await headlessPi.toolCall(
      { toolName: 'bash', toolCallId: 'call-3', input: { command: 'git push origin main' } },
      headlessPi.ctx,
    );
    expect(requests).toHaveLength(1);
    expect(requests[0]?.origin).toBe('vigil_policy_hook');
    expect(requests[0]?.policyRuleLabel).toBe('无窗防乱推护栏');
    expect(pushRes).toEqual({
      block: true,
      reason: '无窗推远端被人工拦截',
    });

    // 复合命令 git commit && git push 仍触发 git_push 门禁
    const compoundRes = await headlessPi.toolCall(
      {
        toolName: 'bash',
        toolCallId: 'call-compound',
        input: { command: 'git commit -m "x" && git push origin main' },
      },
      headlessPi.ctx,
    );
    expect(requests).toHaveLength(2);
    expect(requests[1]?.origin).toBe('vigil_policy_hook');
    expect(requests[1]?.policyRuleLabel).toBe('无窗防乱推护栏');
    expect(compoundRes).toEqual({
      block: true,
      reason: '无窗推远端被人工拦截',
    });

    // WorkWave: 交互式 wave 不带 executionSurface，无窗 wave 带 executionSurface 与 pendingHeadlessSteering
    const interactiveEngine = new SessionEngine();
    interactiveEngine.appendAll([
      {
        id: 'f1',
        parentId: null,
        ts: 1000,
        kind: 'session_meta',
        sessionId: 's-int',
        cwd: INTERACTIVE_REPO,
        agentType: 'claude-code',
      },
      { id: 'f2', parentId: 'f1', ts: 1100, kind: 'user_prompt', text: 'fix bug' },
      {
        id: 'f3',
        parentId: 'f2',
        ts: 1200,
        kind: 'action_started',
        callId: 'c1',
        tool: 'Read',
        category: 'inspect',
      },
    ]);
    const headlessEngine = new SessionEngine();
    headlessEngine.appendAll([
      {
        id: 'h1',
        parentId: null,
        ts: 2000,
        kind: 'session_meta',
        sessionId: 's-hl',
        cwd: MULTICA_WORKDIR,
        agentType: 'claude-code',
      },
      { id: 'h2', parentId: 'h1', ts: 2100, kind: 'user_prompt', text: 'solve issue' },
      {
        id: 'h3',
        parentId: 'h2',
        ts: 2200,
        kind: 'action_started',
        callId: 'c2',
        tool: 'Edit',
        category: 'mutate',
      },
    ]);

    const steeringSummary = {
      id: 'steer-1',
      mode: 'soft_inject' as const,
      message: '请只改后端',
      createdAt: 2300,
    };
    const workspaces = buildWorkspaceSummaries(
      [
        {
          sessionId: 's-int',
          agentType: 'claude-code',
          cwd: INTERACTIVE_REPO,
          projectName: 'agentBuild',
          isActive: true,
          lastActivityAt: 1200,
          liveState: 'executing_tool',
          headline: 'Reading',
          projection: interactiveEngine.getProjection(),
        },
        {
          sessionId: 's-hl',
          agentType: 'claude-code',
          cwd: MULTICA_WORKDIR,
          projectName: 'workdir',
          isActive: true,
          lastActivityAt: 2200,
          liveState: 'executing_tool',
          headline: 'Editing',
          projection: headlessEngine.getProjection(),
        },
      ],
      {
        pendingSteeringByCwd: new Map([[MULTICA_WORKDIR, steeringSummary]]),
      },
    );

    const intWs = workspaces.find((w) => w.cwd === INTERACTIVE_REPO);
    const hlWs = workspaces.find((w) => w.cwd === MULTICA_WORKDIR);
    expect(intWs?.waves[0]?.executionSurface).toBeUndefined();
    expect(intWs?.waves[0]?.pendingHeadlessSteering).toBeUndefined();
    expect(hlWs?.waves[0]?.executionSurface).toBe('headless_orchestrated');
    expect(hlWs?.waves[0]?.pendingHeadlessSteering).toEqual(steeringSummary);
  });
});

// ============================================================================
// 5. UnixSocketServer + LiveDaemon IPC 路由闭环
// ============================================================================

describe('Phase 5 IPC 路由：UnixSocketServer + LiveDaemon', () => {
  it('路由 headless_steer_enqueue / clear、orchestrator_post_comment 与 headlessGitGuardEnabled 配置', async () => {
    const dir = await makeTempDir();
    const socketPath = path.join(dir, 'daemon.sock');
    const guardConfigPath = path.join(dir, 'guard-config.json');
    const steeringDir = path.join(dir, 'steering');
    await mkdir(steeringDir, { recursive: true });

    const postedComments: OrchestratorCommentRequest[] = [];
    const mockBridge: OrchestratorBridgePort = {
      provider: 'multica',
      canHandle: ({ cwd, issueId }) => Boolean(issueId) || Boolean(cwd?.includes('multica_workspaces')),
      postFollowUpComment: async (req) => {
        postedComments.push(req);
        return {
          ok: true,
          provider: 'multica',
          issueId: req.issueId,
          summary: '已回写纠偏评论，等待平台唤醒重跑',
        };
      },
    };

    let onBatchCb: ((batch: {
      sessionId: string;
      agentType: string;
      cwd: string;
      sourcePath: string;
      events: ReturnType<SessionEngine['getProjection']> extends never ? never : readonly never[];
      warnings: readonly string[];
    }) => void) | undefined;
    const noopIngestion: LiveIngestionPort = {
      start: async (cb) => {
        onBatchCb = cb as typeof onBatchCb;
      },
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
      steeringDir,
      orchestratorBridges: [mockBridge],
    });
    await daemon.start();
    cleanups.push(() => daemon.stop());

    // 注入一个运行中的无窗会话，验证 snapshot 上 Wave 自动挂载/摘除 pendingHeadlessSteering
    void onBatchCb;
    daemon.handleBeacon({
      kind: 'session_start',
      agentType: 'claude-code',
      sessionId: 'headless-ipc-1',
      sessionPath: path.join(dir, 'headless-ipc-1.jsonl'),
      cwd: MULTICA_WORKDIR,
      ts: 1_000,
    });
    await writeFile(path.join(dir, 'headless-ipc-1.jsonl'), '', 'utf8');
    daemon.handleBeacon({
      kind: 'tool_start',
      agentType: 'claude-code',
      sessionId: 'headless-ipc-1',
      cwd: MULTICA_WORKDIR,
      toolName: 'Bash',
      toolCallId: 'tc-1',
      commandSnippet: 'npm test',
      ts: 1_100,
    });

    const client = new UnixSocketClient({ socketPath, reconnect: false });
    const received: IpcServerMessage[] = [];
    client.onMessage((msg) => received.push(msg));
    await client.connect();
    cleanups.push(() => client.close());
    client.send({ type: 'subscribe' });

    // 1. headless_steer_enqueue
    client.send({
      type: 'headless_steer_enqueue',
      requestId: 'req-enqueue-1',
      cwd: MULTICA_WORKDIR,
      mode: 'soft_inject',
      message: '不要改 Swift 代码',
    });
    await waitFor(
      () =>
        received.some(
          (m) =>
            m.type === 'headless_control_result' &&
            m.requestId === 'req-enqueue-1' &&
            m.action === 'steer_enqueue' &&
            m.ok,
        ),
      'steer_enqueue result',
    );
    expect(peekHeadlessSteeringSync(MULTICA_WORKDIR, { steeringDir })?.message).toBe(
      '不要改 Swift 代码',
    );
    await waitFor(
      () =>
        received.some(
          (m) =>
            m.type === 'snapshot' &&
            m.workspaces?.some((w) =>
              w.waves.some((wave) => wave.pendingHeadlessSteering?.message === '不要改 Swift 代码'),
            ),
        ),
      'snapshot with pendingHeadlessSteering',
    );

    // 2. headless_steer_clear
    received.length = 0;
    client.send({
      type: 'headless_steer_clear',
      requestId: 'req-clear-1',
      cwd: MULTICA_WORKDIR,
    });
    await waitFor(
      () =>
        received.some(
          (m) =>
            m.type === 'headless_control_result' &&
            m.requestId === 'req-clear-1' &&
            m.action === 'steer_clear' &&
            m.ok,
        ),
      'steer_clear result',
    );
    expect(peekHeadlessSteeringSync(MULTICA_WORKDIR, { steeringDir })).toBeUndefined();

    // 3. orchestrator_post_comment
    received.length = 0;
    client.send({
      type: 'orchestrator_post_comment',
      requestId: 'req-comment-1',
      provider: 'multica',
      issueId: '019d57d5-a8b9-7e10-810e-a76f9eb2953c',
      cwd: MULTICA_WORKDIR,
      content: '请补充单元测试后重新推送',
    });
    await waitFor(
      () =>
        received.some(
          (m) =>
            m.type === 'headless_control_result' &&
            m.requestId === 'req-comment-1' &&
            m.action === 'post_comment' &&
            m.ok,
        ),
      'post_comment result',
    );
    expect(postedComments).toHaveLength(1);
    expect(postedComments[0]?.content).toBe('请补充单元测试后重新推送');

    // 4. runtime_guardrail_config 仅下发 headlessGitGuardEnabled: false
    received.length = 0;
    client.send({
      type: 'runtime_guardrail_config',
      headlessGitGuardEnabled: false,
    });
    await waitFor(
      () =>
        received.some(
          (m) => m.type === 'ack' && m.requestType === 'runtime_guardrail_config' && m.ok,
        ),
      'runtime_guardrail_config ack',
    );
    expect(isHeadlessGitGuardEnabledSync(dir, guardConfigPath)).toBe(false);

    // 5. headless_steer_enqueue 放行纯图附件、去重截断至 8 条，并拒绝空消息且无有效附件
    received.length = 0;
    client.send({
      type: 'headless_steer_enqueue',
      requestId: 'req-enqueue-empty-invalid',
      cwd: MULTICA_WORKDIR,
      mode: 'soft_inject',
      message: '   ',
      attachments: ['   ', 123 as unknown as string],
    });
    await waitFor(
      () =>
        received.some(
          (m) =>
            m.type === 'headless_control_result' &&
            m.requestId === 'req-enqueue-empty-invalid' &&
            m.action === 'steer_enqueue' &&
            !m.ok,
        ),
      'invalid empty steer_enqueue rejected',
    );

    received.length = 0;
    client.send({
      type: 'headless_steer_enqueue',
      requestId: 'req-enqueue-img-only',
      cwd: MULTICA_WORKDIR,
      sessionId: 'headless-ipc-1',
      mode: 'soft_inject',
      message: '   ',
      attachments: [
        ' /tmp/att-1.png ',
        '/tmp/att-1.png',
        '',
        '/tmp/att-2.jpg',
        '/tmp/att-3.webp',
        '/tmp/att-4.gif',
        '/tmp/att-5.png',
        '/tmp/att-6.png',
        '/tmp/att-7.png',
        '/tmp/att-8.png',
        '/tmp/att-9.png',
      ],
    });
    await waitFor(
      () =>
        received.some(
          (m) =>
            m.type === 'headless_control_result' &&
            m.requestId === 'req-enqueue-img-only' &&
            m.action === 'steer_enqueue' &&
            m.ok,
        ),
      'image-only steer_enqueue result',
    );
    const consumedImgOnly = consumeHeadlessSteeringSync(MULTICA_WORKDIR, {
      sessionId: 'headless-ipc-1',
      steeringDir,
    });
    expect(consumedImgOnly?.message).toBe('（见附图）');
    expect(consumedImgOnly?.attachments).toEqual([
      '/tmp/att-1.png',
      '/tmp/att-2.jpg',
      '/tmp/att-3.webp',
      '/tmp/att-4.gif',
      '/tmp/att-5.png',
      '/tmp/att-6.png',
      '/tmp/att-7.png',
      '/tmp/att-8.png',
    ]);
    expect(consumedImgOnly?.formattedHookMessage).toContain('- /tmp/att-1.png');
    expect(consumedImgOnly?.formattedHookMessage).not.toContain('/tmp/att-9.png');
  });
});
