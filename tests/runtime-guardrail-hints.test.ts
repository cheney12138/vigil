import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createConnection, createServer } from 'node:net';
import type { Server, Socket } from 'node:net';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import {
  isRuntimeGuardrailHintsEnabledSync,
  persistGuardConfigFieldsSync,
} from '../src/adapters/headless-steering/fs-steering-store.js';
import { UnixSocketServer } from '../src/adapters/ipc/unix-socket-server.js';
import type { TrapMemoryPort } from '../src/adapters/smartflow/trap-memory.js';
import { handleClaudeHook, sendBeaconWithHint } from '../src/app/claude-hook.js';
import { handleCodexHook } from '../src/app/codex-hook.js';
import { LiveDaemon } from '../src/app/live-daemon.js';
import { handleWorkBuddyHook } from '../src/app/workbuddy-hook.js';
import { SessionEngine } from '../src/domain/index.js';
import type { HistoricalTrapMatch } from '../src/domain/types.js';
import type {
  BeaconEvent,
  IpcServerHandlers,
  IpcServerMessage,
  IpcServerPort,
  L2DiagnosisRequest,
  LiveFactsBatch,
  LiveIngestionPort,
  SemanticAnnotation,
  SemanticDiagnoserPort,
} from '../src/ports/index.js';

const BASE_TS = 1_765_000_000_000;
const tempDirs: string[] = [];
const cleanups: Array<() => Promise<void> | void> = [];

async function makeTempDir(prefix = 'vigil-guardrail-hints-'): Promise<string> {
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
  emit(batch: LiveFactsBatch): void {
    this.onBatch?.(batch);
  }
}

class NoopIpc implements IpcServerPort {
  readonly socketPath = '/tmp/noop-guardrail.sock';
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

function makeFakeTrapMemory(match: HistoricalTrapMatch | undefined): TrapMemoryPort {
  return {
    lookup: () => match,
    close: () => {},
  };
}

async function sendIpcAndReadReply(
  socketPath: string,
  payload: unknown,
): Promise<IpcServerMessage> {
  return new Promise<IpcServerMessage>((resolve, reject) => {
    const socket = createConnection(socketPath);
    socket.setEncoding('utf8');
    let buffer = '';
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error('IPC reply timeout'));
    }, 2000);
    socket.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    socket.on('data', (chunk: string) => {
      buffer += chunk;
      const idx = buffer.indexOf('\n');
      if (idx === -1) return;
      clearTimeout(timer);
      const line = buffer.slice(0, idx).trim();
      socket.destroy();
      resolve(JSON.parse(line) as IpcServerMessage);
    });
    socket.once('connect', () => {
      socket.write(`${JSON.stringify(payload)}\n`);
    });
  });
}

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn !== undefined) {
      await fn();
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

describe('LiveDaemon runtime guardrail hints', () => {
  it('默认关闭（runtimeGuardrailHintsEnabled === false），即使并发写同文件或连续报错也返回 undefined', async () => {
    let clock = BASE_TS;
    const trapMatch: HistoricalTrapMatch = {
      fingerprint: 'fp-vitest',
      projectName: 'repo',
      solvedAt: BASE_TS - 60_000,
      cmdPrefix: 'npm test',
      errorSnippet: 'ERR_MODULE_NOT_FOUND',
      fixSummary: '补齐 ESM .js 后缀后重跑 vitest',
      editedFiles: ['src/app/cli.ts'],
      suggestionPrompt: '检查导入路径后缀',
      occurrenceCount: 2,
    };
    const ingestion = new FakeIngestion();
    const daemon = new LiveDaemon({
      ingestion,
      ipc: new NoopIpc(),
      diagnoser: new NoopDiagnoser(),
      createEngine: () => new SessionEngine(),
      trapMemory: makeFakeTrapMemory(trapMatch),
      now: () => clock,
    });
    await daemon.start();
    cleanups.push(() => daemon.stop());

    expect(daemon.isRuntimeGuardrailHintsEnabled()).toBe(false);

    // 预热 trapTracker
    ingestion.emit({
      sessionId: 'sess-seed',
      agentType: 'claude-code',
      cwd: '/repo',
      sourcePath: '/tmp/sess-seed.jsonl',
      events: [
        { kind: 'user_prompt', id: 'u1', parentId: null, ts: clock, text: 'run test' },
        {
          kind: 'action_started',
          id: 'a1',
          parentId: 'u1',
          ts: clock + 10,
          callId: 'c1',
          tool: 'Bash',
          category: 'verify',
          command: 'npm test',
        },
        {
          kind: 'action_finished',
          id: 'f1',
          parentId: 'a1',
          ts: clock + 20,
          callId: 'c1',
          tool: 'Bash',
          isError: true,
          errorSummary: 'ERR_MODULE_NOT_FOUND',
        },
      ],
      warnings: [],
    });

    // 两个活跃会话修改同一文件，依然返回 undefined
    expect(
      daemon.handleBeacon({
        kind: 'tool_start',
        agentType: 'claude-code',
        sessionId: 's1',
        sessionPath: '/tmp/s1.jsonl',
        cwd: '/repo',
        ts: clock + 100,
        toolName: 'Edit',
        targetPath: '/repo/src/shared.ts',
      }),
    ).toBeUndefined();

    expect(
      daemon.handleBeacon({
        kind: 'tool_start',
        agentType: 'codex',
        sessionId: 's2',
        sessionPath: '/tmp/s2.jsonl',
        cwd: '/repo',
        ts: clock + 200,
        toolName: 'apply_patch',
        targetPath: 'src/shared.ts',
      }),
    ).toBeUndefined();

    // 同一会话连续两次工具报错，关闭状态下仍返回 undefined
    expect(
      daemon.handleBeacon({
        kind: 'tool_end',
        agentType: 'claude-code',
        sessionId: 's1',
        cwd: '/repo',
        ts: clock + 300,
        toolName: 'Bash',
        isError: true,
      }),
    ).toBeUndefined();
    expect(
      daemon.handleBeacon({
        kind: 'tool_end',
        agentType: 'claude-code',
        sessionId: 's1',
        cwd: '/repo',
        ts: clock + 400,
        toolName: 'Bash',
        isError: true,
      }),
    ).toBeUndefined();
  });

  it('开启后对同文件并发修改触发 file_conflict 软提醒，并遵守 2 分钟冷却与路径归一', async () => {
    let clock = BASE_TS;
    const daemon = new LiveDaemon({
      ingestion: new FakeIngestion(),
      ipc: new NoopIpc(),
      diagnoser: new NoopDiagnoser(),
      createEngine: () => new SessionEngine(),
      now: () => clock,
    });
    await daemon.start();
    cleanups.push(() => daemon.stop());

    daemon.setRuntimeGuardrailHintsEnabled(true);
    expect(daemon.isRuntimeGuardrailHintsEnabled()).toBe(true);

    // s1 修改相对路径 ./src/core.ts
    const first = daemon.handleBeacon({
      kind: 'tool_start',
      agentType: 'claude-code',
      sessionId: 's1',
      sessionPath: '/tmp/s1.jsonl',
      cwd: '/repo',
      ts: clock,
      toolName: 'Edit',
      targetPath: './src/core.ts',
    });
    expect(first).toBeUndefined();

    // s2 以绝对路径修改同一个 /repo/src/core.ts -> 触发 file_conflict
    clock += 1000;
    const conflict = daemon.handleBeacon({
      kind: 'tool_start',
      agentType: 'codex',
      sessionId: 's2',
      sessionPath: '/tmp/s2.jsonl',
      cwd: '/repo',
      ts: clock,
      toolName: 'apply_patch',
      targetPath: '/repo/src/core.ts',
    });
    expect(conflict).toBeDefined();
    expect(conflict?.kind).toBe('file_conflict');
    expect(conflict?.message).toContain('claude-code');
    expect(conflict?.message).toContain('core.ts');
    expect(conflict?.message.length).toBeLessThanOrEqual(200);
    expect(conflict?.message).not.toMatch(/[\r\n]/u);

    // 冷却期内同一 (s2, /repo/src/core.ts) 立即再次调用不再重复轰炸
    clock += 5000;
    const suppressed = daemon.handleBeacon({
      kind: 'tool_start',
      agentType: 'codex',
      sessionId: 's2',
      cwd: '/repo',
      ts: clock,
      toolName: 'write_file',
      targetPath: '/repo/src/core.ts',
    });
    expect(suppressed).toBeUndefined();

    // 超过 2 分钟后，若 s1 仍然活跃且刚刚再次碰了该文件，冷却解除后可再次提醒
    clock += 120_000;
    daemon.handleBeacon({
      kind: 'tool_start',
      agentType: 'claude-code',
      sessionId: 's1',
      cwd: '/repo',
      ts: clock - 1000,
      toolName: 'Edit',
      targetPath: '/repo/src/core.ts',
    });
    const afterCooldown = daemon.handleBeacon({
      kind: 'tool_start',
      agentType: 'codex',
      sessionId: 's2',
      cwd: '/repo',
      ts: clock,
      toolName: 'edit_file',
      targetPath: 'src/core.ts',
    });
    expect(afterCooldown?.kind).toBe('file_conflict');

    // 若 s1 已结束（agent_settled -> idle），则 s3 修改同一文件不触发并发冲突
    clock += 5000;
    daemon.handleBeacon({
      kind: 'agent_settled',
      agentType: 'claude-code',
      sessionId: 's1',
      cwd: '/repo',
      ts: clock,
    });
    daemon.handleBeacon({
      kind: 'agent_settled',
      agentType: 'codex',
      sessionId: 's2',
      cwd: '/repo',
      ts: clock,
    });
    const noConflictWhenIdle = daemon.handleBeacon({
      kind: 'tool_start',
      agentType: 'pi',
      sessionId: 's3',
      sessionPath: '/tmp/s3.jsonl',
      cwd: '/repo',
      ts: clock + 500,
      toolName: 'edit',
      targetPath: '/repo/src/core.ts',
    });
    expect(noConflictWhenIdle).toBeUndefined();
  });

  it('父会话 10 分钟前改过文件、父会话刚派发前改过文件不误报，父在子启动后再改则触发，且审批并发提示过滤长轮次过期文件', async () => {
    let clock = BASE_TS;
    const ingestion = new FakeIngestion();
    const daemon = new LiveDaemon({
      ingestion,
      ipc: new NoopIpc(),
      diagnoser: new NoopDiagnoser(),
      createEngine: () => new SessionEngine(),
      now: () => clock,
    });
    await daemon.start();
    cleanups.push(() => daemon.stop());
    daemon.setRuntimeGuardrailHintsEnabled(true);

    // 1) 父会话 10 分钟前修改 old.ts，之后一直只做只读活动（Read）
    const parentEditTs = clock;
    ingestion.emit({
      sessionId: 'parent-long',
      agentType: 'antigravity',
      cwd: '/repo',
      sourcePath: '/tmp/parent-long.jsonl',
      events: [
        {
          kind: 'user_prompt',
          id: 'p-prompt',
          parentId: null,
          ts: parentEditTs,
          text: '长轮次父会话',
        },
        {
          kind: 'action_started',
          id: 'p-edit-old',
          parentId: 'p-prompt',
          ts: parentEditTs + 1000,
          callId: 'c-old',
          tool: 'Edit',
          category: 'mutate',
          targetPath: '/repo/src/old.ts',
        },
        {
          kind: 'action_finished',
          id: 'p-edit-old-end',
          parentId: 'p-edit-old',
          ts: parentEditTs + 2000,
          callId: 'c-old',
          tool: 'Edit',
          isError: false,
        },
      ],
    });
    clock += 10 * 60 * 1000;
    daemon.handleBeacon({
      kind: 'tool_start',
      agentType: 'antigravity',
      sessionId: 'parent-long',
      sessionPath: '/tmp/parent-long.jsonl',
      cwd: '/repo',
      ts: clock,
      toolName: 'Read',
      targetPath: '/repo/src/readme.txt',
    });

    // 子会话此时编辑 old.ts -> 不得因为父会话在同一个长 turn 中 10 分钟前改过 old.ts 而误报
    const childOldEdit = daemon.handleBeacon({
      kind: 'tool_start',
      agentType: 'antigravity',
      sessionId: 'child-after-10m',
      parentSessionId: 'parent-long',
      sessionPath: '/tmp/child-after-10m.jsonl',
      cwd: '/repo',
      ts: clock + 1000,
      toolName: 'Edit',
      targetPath: '/repo/src/old.ts',
    });
    expect(childOldEdit).toBeUndefined();

    // 1.5) 审批前采集同工作区并发改动：也不得把 10 分钟前已过期的 old.ts 算作活跃并发冲突
    const approvalPromise = daemon.handleInteractionRequest(
      {
        requestId: 'req-stale-check',
        kind: 'permission',
        agentType: 'antigravity',
        sessionId: 'child-after-10m',
        cwd: '/repo',
        projectName: 'repo',
        toolName: 'Edit',
        command: '/repo/src/old.ts',
        reason: 'Edit old.ts',
        createdAt: clock + 1500,
        expiresAt: clock + 61_500,
      },
      { hasSubscribers: true },
    );
    await Promise.resolve();
    const pending = daemon.getPendingInteractions();
    expect(pending).toHaveLength(1);
    expect(pending[0]?.brief?.activeConflicts ?? []).toEqual([]);
    daemon.handleInteractionResponse({ requestId: 'req-stale-check', action: 'allow' });
    await approvalPromise;

    // 2) 父会话在派发子会话前 10 秒刚修改 delegate.ts -> 属于顺序委派，子会话接手编辑不误报
    clock += 10_000;
    daemon.handleBeacon({
      kind: 'tool_start',
      agentType: 'antigravity',
      sessionId: 'parent-long',
      cwd: '/repo',
      ts: clock,
      toolName: 'Edit',
      targetPath: '/repo/src/delegate.ts',
    });
    daemon.handleBeacon({
      kind: 'tool_end',
      agentType: 'antigravity',
      sessionId: 'parent-long',
      cwd: '/repo',
      ts: clock + 500,
      toolName: 'Edit',
    });
    clock += 10_000;
    daemon.handleBeacon({
      kind: 'session_start',
      agentType: 'antigravity',
      sessionId: 'child-seq',
      parentSessionId: 'parent-long',
      sessionPath: '/tmp/child-seq.jsonl',
      cwd: '/repo',
      ts: clock,
    });
    clock += 1000;
    const childSeqEdit = daemon.handleBeacon({
      kind: 'tool_start',
      agentType: 'antigravity',
      sessionId: 'child-seq',
      parentSessionId: 'parent-long',
      cwd: '/repo',
      ts: clock,
      toolName: 'Edit',
      targetPath: '/repo/src/delegate.ts',
    });
    expect(childSeqEdit).toBeUndefined();

    // 3) 若父会话在子会话已经启动并修改之后再次写入同一文件 -> 触发 file_conflict！
    clock += 1000;
    const parentAfterChild = daemon.handleBeacon({
      kind: 'tool_start',
      agentType: 'antigravity',
      sessionId: 'parent-long',
      cwd: '/repo',
      ts: clock,
      toolName: 'Edit',
      targetPath: '/repo/src/delegate.ts',
    });
    expect(parentAfterChild?.kind).toBe('file_conflict');
    expect(parentAfterChild?.message).toContain('delegate.ts');
  });

  it('连续 2 次失败且存在历史避坑记录时触发 trap_recall，遵守 5 分钟冷却，且成功 tool_end 会清零连败计数', async () => {
    let clock = BASE_TS;
    const trapMatch: HistoricalTrapMatch = {
      fingerprint: 'fp-build-esm',
      projectName: 'repo',
      solvedAt: BASE_TS - 120_000,
      cmdPrefix: 'npm run build',
      errorSnippet: 'TS2307 cannot find module',
      fixSummary: '先执行 npm run build:workspaces 生成声明文件',
      fixCommand: 'npm run build:workspaces',
      editedFiles: ['tsconfig.json', 'src/app/cli.ts'],
      suggestionPrompt: '先构建工作区依赖',
      occurrenceCount: 3,
    };
    const ingestion = new FakeIngestion();
    const daemon = new LiveDaemon({
      ingestion,
      ipc: new NoopIpc(),
      diagnoser: new NoopDiagnoser(),
      createEngine: () => new SessionEngine(),
      trapMemory: makeFakeTrapMemory(trapMatch),
      now: () => clock,
    });
    await daemon.start();
    cleanups.push(() => daemon.stop());
    daemon.setRuntimeGuardrailHintsEnabled(true);

    // 通过 JSONL batch 让 trapTracker 为 /repo 装载历史避坑条目
    ingestion.emit({
      sessionId: 'sess-history',
      agentType: 'claude-code',
      cwd: '/repo',
      sourcePath: '/tmp/sess-history.jsonl',
      events: [
        { kind: 'user_prompt', id: 'u1', parentId: null, ts: clock, text: 'build' },
        {
          kind: 'action_started',
          id: 'a1',
          parentId: 'u1',
          ts: clock + 10,
          callId: 'call-1',
          tool: 'Bash',
          category: 'verify',
          command: 'npm run build',
        },
        {
          kind: 'action_finished',
          id: 'f1',
          parentId: 'a1',
          ts: clock + 20,
          callId: 'call-1',
          tool: 'Bash',
          isError: true,
          errorSummary: 'TS2307 cannot find module',
        },
      ],
      warnings: [],
    });

    // 第 1 次错误：streak = 1，不触发
    clock += 1000;
    expect(
      daemon.handleBeacon({
        kind: 'tool_end',
        agentType: 'claude-code',
        sessionId: 'sess-work',
        sessionPath: '/tmp/sess-work.jsonl',
        cwd: '/repo',
        ts: clock,
        toolName: 'Bash',
        isError: true,
      }),
    ).toBeUndefined();

    // 第 2 次错误：streak = 2，触发 trap_recall
    clock += 1000;
    const recalled = daemon.handleBeacon({
      kind: 'tool_end',
      agentType: 'claude-code',
      sessionId: 'sess-work',
      cwd: '/repo',
      ts: clock,
      toolName: 'Bash',
      isError: true,
    });
    expect(recalled).toBeDefined();
    expect(recalled?.kind).toBe('trap_recall');
    expect(recalled?.message).toContain('[Vigil 历史避坑召回]');
    expect(recalled?.message).toContain('npm run build:workspaces');
    expect(recalled?.message).toContain('tsconfig.json');
    expect(recalled?.message.length).toBeLessThanOrEqual(200);
    expect(recalled?.message).not.toMatch(/[\r\n]/u);

    // 第 3 次错误（5 分钟冷却内）：被抑制
    clock += 30_000;
    expect(
      daemon.handleBeacon({
        kind: 'tool_end',
        agentType: 'claude-code',
        sessionId: 'sess-work',
        cwd: '/repo',
        ts: clock,
        toolName: 'Bash',
        isError: true,
      }),
    ).toBeUndefined();

    // 一次成功的 tool_end 重置连败计数为 0
    clock += 300_000;
    expect(
      daemon.handleBeacon({
        kind: 'tool_end',
        agentType: 'claude-code',
        sessionId: 'sess-work',
        cwd: '/repo',
        ts: clock,
        toolName: 'Bash',
        isError: false,
      }),
    ).toBeUndefined();

    // 冷却期已过，但重置后首次报错 streak = 1，不触发
    clock += 1000;
    expect(
      daemon.handleBeacon({
        kind: 'tool_end',
        agentType: 'claude-code',
        sessionId: 'sess-work',
        cwd: '/repo',
        ts: clock,
        toolName: 'Bash',
        isError: true,
      }),
    ).toBeUndefined();

    // 再次连续第 2 次报错且已过 5 分钟冷却，重新触发 trap_recall
    clock += 1000;
    const recalledAgain = daemon.handleBeacon({
      kind: 'tool_end',
      agentType: 'claude-code',
      sessionId: 'sess-work',
      cwd: '/repo',
      ts: clock,
      toolName: 'Bash',
      isError: true,
    });
    expect(recalledAgain?.kind).toBe('trap_recall');
  });
});

describe('End-to-end IPC + Hooks runtime guardrail hints', () => {
  it('UnixSocketServer + LiveDaemon + runtime_guardrail_config + Claude/WorkBuddy/Codex Hooks 端到端闭环且零污染 UserPromptSubmit', async () => {
    const dir = await makeTempDir();
    const sockPath = path.join(dir, 'pulse.sock');
    const trapMatch: HistoricalTrapMatch = {
      fingerprint: 'fp-e2e',
      projectName: 'repo',
      solvedAt: BASE_TS - 10_000,
      cmdPrefix: 'npm run typecheck',
      errorSnippet: 'Cannot find name foo',
      fixSummary: '先导出 foo 类型后再运行 typecheck',
      editedFiles: ['src/types.ts'],
      suggestionPrompt: '检查导出',
      occurrenceCount: 2,
    };

    const ingestion = new FakeIngestion();
    const server = new UnixSocketServer({ socketPath: sockPath });
    const daemon = new LiveDaemon({
      ingestion,
      ipc: server,
      diagnoser: new NoopDiagnoser(),
      createEngine: () => new SessionEngine(),
      trapMemory: makeFakeTrapMemory(trapMatch),
    });
    await daemon.start();
    cleanups.push(() => daemon.stop());

    // 1) 通过 IPC runtime_guardrail_config 开启护栏提示
    const badCfg = await sendIpcAndReadReply(sockPath, {
      type: 'runtime_guardrail_config',
      enabled: 'yes',
    });
    expect(badCfg.type).toBe('error');

    const enableAck = await sendIpcAndReadReply(sockPath, {
      type: 'runtime_guardrail_config',
      enabled: true,
    });
    expect(enableAck).toMatchObject({
      type: 'ack',
      requestType: 'runtime_guardrail_config',
      ok: true,
    });
    expect(daemon.isRuntimeGuardrailHintsEnabled()).toBe(true);

    // 2) UserPromptSubmit / SessionStart / 正常 PostToolUse 永不注入 additionalContext
    const sessionStartRes = await handleClaudeHook(
      {
        hook_event_name: 'SessionStart',
        session_id: 'claude-s1',
        transcript_path: '/tmp/claude-s1.jsonl',
        cwd: '/repo',
      },
      { socketPath: sockPath },
    );
    expect(sessionStartRes.stdoutJson).toBeUndefined();

    const promptRes = await handleClaudeHook(
      {
        hook_event_name: 'UserPromptSubmit',
        session_id: 'claude-s1',
        cwd: '/repo',
        prompt: 'help me edit src/index.ts',
      },
      { socketPath: sockPath },
    );
    expect(promptRes.stdoutJson).toBeUndefined();

    // 3) claude-s1 正在修改 /repo/src/index.ts；随后 claude-s2 Edit 同文件 -> 注入非阻塞 additionalContext（绝无 permissionDecision）
    const editS1 = await handleClaudeHook(
      {
        hook_event_name: 'PreToolUse',
        session_id: 'claude-s1',
        transcript_path: '/tmp/claude-s1.jsonl',
        cwd: '/repo',
        tool_name: 'Edit',
        tool_input: { file_path: '/repo/src/index.ts', old_string: 'a', new_string: 'b' },
      },
      { socketPath: sockPath },
    );
    expect(editS1.stdoutJson).toBeUndefined();

    const editS2 = await handleClaudeHook(
      {
        hook_event_name: 'PreToolUse',
        session_id: 'claude-s2',
        transcript_path: '/tmp/claude-s2.jsonl',
        cwd: '/repo',
        tool_name: 'Edit',
        tool_input: { file_path: 'src/index.ts', old_string: 'c', new_string: 'd' },
      },
      { socketPath: sockPath },
    );
    expect(editS2.stdoutJson).toEqual({
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        additionalContext: expect.stringContaining('[Vigil 并发协同提醒]'),
      },
    });
    expect(
      (editS2.stdoutJson?.hookSpecificOutput as Record<string, unknown>).permissionDecision,
    ).toBeUndefined();

    // WorkBuddy 复用同一链路：第 3 个会话 Write 同一文件同样获得非阻塞软提醒
    const wbWrite = await handleWorkBuddyHook(
      {
        hook_event_name: 'PreToolUse',
        session_id: 'wb-s3',
        transcript_path: '/tmp/wb-s3.jsonl',
        cwd: '/repo',
        tool_name: 'Write',
        tool_input: { file_path: '/repo/src/index.ts', content: 'x' },
      },
      { socketPath: sockPath },
    );
    expect(wbWrite.stdoutJson).toEqual({
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        additionalContext: expect.stringContaining('index.ts'),
      },
    });

    // Codex PreToolUse apply_patch 同文件也获得非阻塞软提醒；Codex 正常 PostToolUse 永不注入
    const codexPatch = await handleCodexHook(
      {
        hook_event_name: 'PreToolUse',
        session_id: 'codex-s4',
        transcript_path: '/tmp/codex-s4.jsonl',
        cwd: '/repo',
        tool_name: 'apply_patch',
        tool_input: { file_path: '/repo/src/index.ts' },
      },
      { socketPath: sockPath },
    );
    expect(codexPatch.stdoutJson).toEqual({
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        additionalContext: expect.stringContaining('[Vigil 并发协同提醒]'),
      },
    });

    const normalPost = await handleClaudeHook(
      {
        hook_event_name: 'PostToolUse',
        session_id: 'claude-s1',
        cwd: '/repo',
        tool_name: 'Edit',
        tool_input: { file_path: '/repo/src/index.ts' },
      },
      { socketPath: sockPath },
    );
    expect(normalPost.stdoutJson).toBeUndefined();

    // 4) 注入历史避坑，验证 PostToolUseFailure 在第 2 次失败时回传 trap_recall additionalContext
    const now = Date.now();
    ingestion.emit({
      sessionId: 'claude-s1',
      agentType: 'claude-code',
      cwd: '/repo',
      sourcePath: '/tmp/claude-s1.jsonl',
      events: [
        { kind: 'user_prompt', id: 'u-trap', parentId: null, ts: now, text: 'typecheck' },
        {
          kind: 'action_started',
          id: 'a-trap',
          parentId: 'u-trap',
          ts: now + 1,
          callId: 'c-trap',
          tool: 'Bash',
          category: 'verify',
          command: 'npm run typecheck',
        },
        {
          kind: 'action_finished',
          id: 'f-trap',
          parentId: 'a-trap',
          ts: now + 2,
          callId: 'c-trap',
          tool: 'Bash',
          isError: true,
          errorSummary: 'Cannot find name foo',
        },
      ],
      warnings: [],
    });

    const fail1 = await handleClaudeHook(
      {
        hook_event_name: 'PostToolUseFailure',
        session_id: 'claude-s2',
        cwd: '/repo',
        tool_name: 'Bash',
        tool_input: { command: 'npm run typecheck' },
      },
      { socketPath: sockPath },
    );
    expect(fail1.stdoutJson).toBeUndefined();

    const fail2 = await handleClaudeHook(
      {
        hook_event_name: 'PostToolUseFailure',
        session_id: 'claude-s2',
        cwd: '/repo',
        tool_name: 'Bash',
        tool_input: { command: 'npm run typecheck' },
      },
      { socketPath: sockPath },
    );
    expect(fail2.stdoutJson).toEqual({
      hookSpecificOutput: {
        hookEventName: 'PostToolUseFailure',
        additionalContext: expect.stringContaining('[Vigil 历史避坑召回]'),
      },
    });

    // Codex PostToolUse is_error: true 连败 2 次同样触发 trap_recall
    const codexFail1 = await handleCodexHook(
      {
        hook_event_name: 'PostToolUse',
        session_id: 'codex-s4',
        cwd: '/repo',
        tool_name: 'Bash',
        is_error: true,
        tool_input: { command: 'npm run typecheck' },
      },
      { socketPath: sockPath },
    );
    expect(codexFail1.stdoutJson).toBeUndefined();

    const codexFail2 = await handleCodexHook(
      {
        hook_event_name: 'PostToolUse',
        session_id: 'codex-s4',
        cwd: '/repo',
        tool_name: 'Bash',
        is_error: true,
        tool_input: { command: 'npm run typecheck' },
      },
      { socketPath: sockPath },
    );
    expect(codexFail2.stdoutJson).toEqual({
      hookSpecificOutput: {
        hookEventName: 'PostToolUse',
        additionalContext: expect.stringContaining('[Vigil 历史避坑召回]'),
      },
    });
  });

  it('sendBeaconWithHint 在 Daemon 离线或超时时严格在 <= 150ms 门限下静默回退 undefined', async () => {
    const dir = await makeTempDir();
    const missingSock = path.join(dir, 'missing.sock');
    const event: BeaconEvent = {
      kind: 'tool_start',
      agentType: 'claude-code',
      sessionId: 's-offline',
      cwd: '/repo',
      ts: Date.now(),
      toolName: 'Edit',
      targetPath: '/repo/a.ts',
    };

    // 1) Daemon 离线：立即返回 undefined
    await expect(sendBeaconWithHint(missingSock, event)).resolves.toBeUndefined();

    // 2) Daemon 慢响应（不回 ack）：硬超时 cap <= 150ms 后静默放行
    const slowSock = path.join(dir, 'slow.sock');
    const slowSockets: Socket[] = [];
    const slowServer: Server = createServer((sock) => {
      slowSockets.push(sock);
      // 故意不回复任何 ack，测试客户端超时兜底
    });
    await new Promise<void>((resolve) => slowServer.listen(slowSock, resolve));
    cleanups.push(
      () =>
        new Promise<void>((resolve) => {
          for (const s of slowSockets) s.destroy();
          slowServer.close(() => resolve());
        }),
    );

    const startedAt = Date.now();
    // 即便调用方传入 500ms，也必须被 Math.min(150, timeoutMs) 封顶
    const hint = await sendBeaconWithHint(slowSock, event, 500);
    const elapsedMs = Date.now() - startedAt;
    expect(hint).toBeUndefined();
    expect(elapsedMs).toBeLessThan(350);
  });

  it('isRuntimeGuardrailHintsEnabledSync / persistGuardConfigFieldsSync 与 LiveDaemon 重启恢复', async () => {
    const fakeHome = await makeTempDir('vigil-guard-persist-');
    const guardConfigPath = path.join(fakeHome, '.agentpulse', 'guard-config.json');

    // 1) 缺失文件默认返回 false
    expect(isRuntimeGuardrailHintsEnabledSync(fakeHome)).toBe(false);
    expect(isRuntimeGuardrailHintsEnabledSync(undefined, guardConfigPath)).toBe(false);

    // 2) 损坏或非布尔字段安全返回 false
    await writeFile(
      path.join(fakeHome, 'broken.json'),
      '{not-json',
      'utf8',
    );
    expect(
      isRuntimeGuardrailHintsEnabledSync(undefined, path.join(fakeHome, 'broken.json')),
    ).toBe(false);
    await writeFile(
      path.join(fakeHome, 'nonbool.json'),
      JSON.stringify({ runtimeGuardrailHintsEnabled: 'yes' }),
      'utf8',
    );
    expect(
      isRuntimeGuardrailHintsEnabledSync(undefined, path.join(fakeHome, 'nonbool.json')),
    ).toBe(false);

    // 3) 合并写入保留原有开关字段
    persistGuardConfigFieldsSync(
      { dangerousCommandGuardEnabled: true, headlessGitGuardEnabled: false },
      fakeHome,
    );
    expect(isRuntimeGuardrailHintsEnabledSync(fakeHome)).toBe(false);
    persistGuardConfigFieldsSync({ runtimeGuardrailHintsEnabled: true }, fakeHome);
    expect(isRuntimeGuardrailHintsEnabledSync(fakeHome)).toBe(true);
    const saved = JSON.parse(await readFile(guardConfigPath, 'utf8')) as Record<string, unknown>;
    expect(saved.dangerousCommandGuardEnabled).toBe(true);
    expect(saved.headlessGitGuardEnabled).toBe(false);
    expect(saved.runtimeGuardrailHintsEnabled).toBe(true);

    // 4) LiveDaemon 启动读取、运行时切换持久化、重启恢复
    const freshHome = await makeTempDir('vigil-daemon-restart-');
    const daemon1 = new LiveDaemon({
      ingestion: new FakeIngestion(),
      ipc: new NoopIpc(),
      diagnoser: new NoopDiagnoser(),
      createEngine: () => new SessionEngine(),
      homeDir: freshHome,
    });
    await daemon1.start();
    expect(daemon1.isRuntimeGuardrailHintsEnabled()).toBe(false);
    daemon1.setRuntimeGuardrailHintsEnabled(true);
    expect(daemon1.isRuntimeGuardrailHintsEnabled()).toBe(true);
    expect(isRuntimeGuardrailHintsEnabledSync(freshHome)).toBe(true);
    await daemon1.stop();

    const daemon2 = new LiveDaemon({
      ingestion: new FakeIngestion(),
      ipc: new NoopIpc(),
      diagnoser: new NoopDiagnoser(),
      createEngine: () => new SessionEngine(),
      homeDir: freshHome,
    });
    await daemon2.start();
    expect(daemon2.isRuntimeGuardrailHintsEnabled()).toBe(true);

    daemon2.setRuntimeGuardrailHintsEnabled(false);
    expect(isRuntimeGuardrailHintsEnabledSync(freshHome)).toBe(false);
    await daemon2.stop();

    const daemon3 = new LiveDaemon({
      ingestion: new FakeIngestion(),
      ipc: new NoopIpc(),
      diagnoser: new NoopDiagnoser(),
      createEngine: () => new SessionEngine(),
      homeDir: freshHome,
    });
    await daemon3.start();
    expect(daemon3.isRuntimeGuardrailHintsEnabled()).toBe(false);
    await daemon3.stop();

    // 5) 显式 options.runtimeGuardrailHintsEnabled 优先级高于磁盘文件
    persistGuardConfigFieldsSync({ runtimeGuardrailHintsEnabled: true }, freshHome);
    const daemonOverride = new LiveDaemon({
      ingestion: new FakeIngestion(),
      ipc: new NoopIpc(),
      diagnoser: new NoopDiagnoser(),
      createEngine: () => new SessionEngine(),
      homeDir: freshHome,
      runtimeGuardrailHintsEnabled: false,
    });
    await daemonOverride.start();
    expect(daemonOverride.isRuntimeGuardrailHintsEnabled()).toBe(false);
    await daemonOverride.stop();
  });
});
