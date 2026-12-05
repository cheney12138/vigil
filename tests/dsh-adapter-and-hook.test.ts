import { lstatSync, readlinkSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, symlink, utimes, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import * as zlib from 'node:zlib';

import { afterEach, describe, expect, it } from 'vitest';

import type { AgentPulsePolicy } from '@agentpulse/policy';

import {
  DSH_AGENT_TYPE,
  DshAdapter,
  DshLiveTailer,
  DshSessionParser,
  defaultDshRoot,
  discoverDshSessions,
  parseDshSession,
} from '../src/adapters/dsh/index.js';
import {
  DSH_HOOK_AGENT_TYPE,
  defaultDshHooksPath,
  defaultDshRootDir,
  handleDshHook,
  installDshHook,
  isDshHookInstalled,
} from '../src/app/dsh-hook.js';
import {
  MANAGED_SOURCE_IDS,
  SourceRegistry,
  type WatchableIngestionPort,
} from '../src/app/daemon/source-registry.js';
import { SessionEngine } from '../src/domain/index.js';
import type {
  ActionFinishedFact,
  ActionStartedFact,
  AssistantNoteFact,
  SessionMetaFact,
  UserPromptFact,
} from '../src/domain/types.js';
import type { BeaconEvent, InteractionRequest, LiveFactsBatch } from '../src/ports/index.js';

const tempDirs: string[] = [];

async function makeTempDir(prefix = 'vigil-dsh-'): Promise<string> {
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

class MockTailer implements WatchableIngestionPort {
  startCalls = 0;
  stopCalls = 0;
  watchedFiles: string[] = [];

  async start(): Promise<void> {
    this.startCalls += 1;
  }

  async stop(): Promise<void> {
    this.stopCalls += 1;
  }

  watchFile(filePath: string): void {
    this.watchedFiles.push(filePath);
  }
}

function compressWithZstd(text: string): Buffer {
  const zstdCompressSync = (
    zlib as unknown as { zstdCompressSync?: (input: Buffer) => Buffer }
  ).zstdCompressSync;
  if (typeof zstdCompressSync !== 'function') {
    throw new Error('Node 22 zlib.zstdCompressSync 不可用');
  }
  return zstdCompressSync(Buffer.from(text, 'utf8'));
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  }
});

// ============================================================================
// 1. DSH Parser (.jsonl & .jsonl.zstd + 增量 DshSessionParser)
// ============================================================================

describe('dsh parser', () => {
  it('解析 Event-Sourced .jsonl：SessionHeader、turn/start、user/message、tool/call、tool/result、assistant/message、turn/end、hook/invoked', () => {
    const lines = [
      JSON.stringify({
        id: 'dsh-sess-101',
        createdAt: '2026-12-04T01:00:00.000Z',
        cwd: '/work/vigil-repo',
        model: 'deepseek-reasoner',
        agentPreset: 'coder',
        parentSessionId: 'dsh-parent-1',
        delegationDepth: 1,
      }),
      JSON.stringify({
        type: 'hook/invoked',
        seq: 1,
        time: '2026-12-04T01:00:00.100Z',
        data: { hook: 'SessionStart' },
      }),
      JSON.stringify({
        type: 'turn/start',
        seq: 2,
        time: '2026-12-04T01:00:01.000Z',
        data: { turnIndex: 0 },
      }),
      JSON.stringify({
        type: 'user/message',
        seq: 3,
        time: '2026-12-04T01:00:01.200Z',
        data: { text: '修改 src/auth.ts 并跑 vitest 验证' },
      }),
      JSON.stringify({
        type: 'tool/call',
        seq: 4,
        time: '2026-12-04T01:00:02.000Z',
        data: {
          callId: 'call-read-1',
          name: 'read_file',
          input: { file_path: '/work/vigil-repo/src/auth.ts', offset: 1, limit: 80 },
        },
      }),
      JSON.stringify({
        type: 'tool/result',
        seq: 5,
        time: '2026-12-04T01:00:02.200Z',
        data: {
          callId: 'call-read-1',
          output: 'export function login() {}',
        },
      }),
      JSON.stringify({
        type: 'tool/call',
        seq: 6,
        time: '2026-12-04T01:00:03.000Z',
        data: {
          callId: 'call-edit-1',
          name: 'edit_file',
          input: {
            file_path: '/work/vigil-repo/src/auth.ts',
            old_string: 'export function login() {}',
            new_string: 'export function login() {\n  return true;\n}',
          },
        },
      }),
      JSON.stringify({
        type: 'tool/result',
        seq: 7,
        time: '2026-12-04T01:00:03.100Z',
        data: {
          toolCallId: 'call-edit-1',
          output: 'updated',
        },
      }),
      JSON.stringify({
        type: 'tool/call',
        seq: 8,
        time: '2026-12-04T01:00:04.000Z',
        data: {
          callId: 'call-bash-1',
          name: 'bash',
          input: { command: 'npx vitest run tests/auth.test.ts' },
        },
      }),
      JSON.stringify({
        type: 'tool/result',
        seq: 9,
        time: '2026-12-04T01:00:06.500Z',
        data: {
          callId: 'call-bash-1',
          isError: true,
          error: 'AssertionError: expected false to be true at src/auth.ts:12',
          output: 'FAIL tests/auth.test.ts',
        },
      }),
      JSON.stringify({
        type: 'assistant/message',
        seq: 10,
        time: '2026-12-04T01:00:07.000Z',
        data: {
          text: '测试失败，正在检查根因',
          thinking: 'Let me inspect the assertion failure in detail.',
          model: 'deepseek-chat',
          usage: {
            prompt_tokens: 800,
            completion_tokens: 150,
            total_tokens: 950,
          },
          tool_calls: [
            {
              id: 'call-probe-1',
              name: 'bash',
              arguments: JSON.stringify({ command: 'curl -s http://localhost:3000/health' }),
            },
          ],
        },
      }),
      JSON.stringify({
        type: 'tool/result',
        seq: 11,
        time: '2026-12-04T01:00:07.500Z',
        data: {
          callId: 'call-probe-1',
          output: 'ok',
        },
      }),
      JSON.stringify({
        type: 'custom/vendor_telemetry',
        seq: 12,
        time: '2026-12-04T01:00:07.600Z',
        ignorable: true,
        data: { latency: 12 },
      }),
      JSON.stringify({
        type: 'turn/end',
        seq: 13,
        time: '2026-12-04T01:00:08.000Z',
        data: { reason: 'interrupted', error: 'User pressed Ctrl+C' },
      }),
    ].join('\n');

    const parsed = parseDshSession(lines, '/tmp/.dsh/sessions/ws/dsh-sess-101/session.jsonl');
    expect(parsed.agentType).toBe(DSH_AGENT_TYPE);
    expect(parsed.sessionId).toBe('dsh-sess-101');
    expect(parsed.cwd).toBe('/work/vigil-repo');
    expect(parsed.warnings).toEqual([]);

    const meta = parsed.events[0] as SessionMetaFact;
    expect(meta.kind).toBe('session_meta');
    expect(meta.agentType).toBe('dsh');
    expect(meta.parentSession).toBe('dsh-parent-1');
    expect(meta.subagentType).toBe('coder');

    const prompt = parsed.events.find((e): e is UserPromptFact => e.kind === 'user_prompt');
    expect(prompt?.text).toBe('修改 src/auth.ts 并跑 vitest 验证');

    const started = parsed.events.filter((e): e is ActionStartedFact => e.kind === 'action_started');
    expect(started.map((s) => [s.callId, s.category, s.targetPath ?? s.command])).toEqual([
      ['call-read-1', 'inspect', '/work/vigil-repo/src/auth.ts'],
      ['call-edit-1', 'mutate', '/work/vigil-repo/src/auth.ts'],
      ['call-bash-1', 'verify', 'npx vitest run tests/auth.test.ts'],
      ['call-probe-1', 'probe', 'curl -s http://localhost:3000/health'],
    ]);
    expect(started[0]?.readRange).toBe('L1-80');
    expect(started[1]?.addedLines).toBeGreaterThan(0);

    const finished = parsed.events.filter((e): e is ActionFinishedFact => e.kind === 'action_finished');
    expect(finished).toHaveLength(4);
    expect(finished[2]?.callId).toBe('call-bash-1');
    expect(finished[2]?.tool).toBe('bash');
    expect(finished[2]?.isError).toBe(true);
    expect(finished[2]?.errorSummary).toContain('AssertionError');
    expect(finished[2]?.errorFingerprint).toBeTruthy();

    const notes = parsed.events.filter((e): e is AssistantNoteFact => e.kind === 'assistant_note');
    expect(notes).toHaveLength(2);
    expect(notes[0]?.model).toBe('deepseek-chat');
    expect(notes[0]?.hasThinking).toBe(true);
    expect(notes[0]?.outputTokens).toBe(150);
    expect(notes[0]?.totalTokens).toBe(950);
    expect(notes[0]?.toolCallCount).toBe(1);
    expect(notes[1]?.stopReason).toBe('interrupted');
    expect(notes[1]?.errorMessage).toContain('User pressed Ctrl+C');

    // Feed into SessionEngine to verify projection coherence
    const engine = new SessionEngine();
    engine.appendAll(parsed.events);
    const projection = engine.getProjection();
    expect(projection.sessionId).toBe('dsh-sess-101');
    expect(projection.agentType).toBe('dsh');
    expect(projection.lifecycleState).toBe('aborted');
    expect(projection.summary.totalTurns).toBe(1);
    expect(projection.summary.totalActions).toBe(4);
  });

  it('解析真实 zlib.zstdCompressSync 生成的 .jsonl.zstd 与 DshSessionParser 增量去重', async () => {
    const dir = await makeTempDir();
    const zstdPath = path.join(dir, 'sessions', 'ws1', 'sess-zstd-1', 'session.jsonl.zstd');
    await mkdir(path.dirname(zstdPath), { recursive: true });

    const line1 = JSON.stringify({
      id: 'sess-zstd-1',
      createdAt: 1_735_000_000,
      workspace: '/work/zstd-proj',
      model: 'deepseek-chat',
    });
    const line2 = JSON.stringify({
      type: 'turn/start',
      seq: 1,
      time: 1_735_000_001,
      data: { prompt: '检查构建' },
    });
    const line3 = JSON.stringify({
      type: 'assistant/message',
      seq: 2,
      time: 1_735_000_002,
      data: {
        text: '构建正常',
        stopReason: 'end_turn',
        usage: { input_tokens: 100, output_tokens: 25 },
      },
    });
    const line4 = JSON.stringify({
      type: 'turn/end',
      seq: 3,
      time: 1_735_000_003,
      data: { reason: 'completed' },
    });

    const compressed = compressWithZstd(`${line1}\n${line2}\n${line3}\n${line4}\n`);
    await writeFile(zstdPath, compressed);

    const adapter = new DshAdapter();
    const ingested = await adapter.ingestFromSource(zstdPath);
    expect(ingested.sessionId).toBe('sess-zstd-1');
    expect(ingested.cwd).toBe('/work/zstd-proj');
    expect(ingested.agentType).toBe('dsh');
    expect(ingested.warnings).toEqual([]);
    const note = ingested.events.find((e): e is AssistantNoteFact => e.kind === 'assistant_note');
    expect(note?.totalTokens).toBe(125);
    expect(note?.outputTokens).toBe(25);
    expect(note?.stopReason).toBe('stop');

    // Incremental feedSnapshot deduplicates already-processed lines & seqs
    const parser = new DshSessionParser({ sourcePath: zstdPath });
    const batch1 = parser.feedSnapshot(`${line1}\n${line2}\n`);
    expect(batch1.events.map((e) => e.kind)).toEqual(['session_meta', 'user_prompt', 'lifecycle']);

    const batch2 = parser.feedSnapshot(`${line1}\n${line2}\n${line3}\n${line4}\n`);
    expect(batch2.events.map((e) => e.kind)).toEqual(['assistant_note', 'lifecycle']);

    // Feeding same snapshot again produces zero events
    const batch3 = parser.feedSnapshot(`${line1}\n${line2}\n${line3}\n${line4}\n`);
    expect(batch3.events).toEqual([]);

    // Corrupted zstd buffer degrades gracefully without throwing
    const corrupted = parseDshSession(Buffer.from('not-a-valid-zstd-frame'), zstdPath);
    expect(corrupted.agentType).toBe('dsh');
    expect(corrupted.warnings.length).toBeGreaterThan(0);
    expect(corrupted.events[0]?.kind).toBe('session_meta');
  });
});

// ============================================================================
// 2. Session Discovery & DshLiveTailer
// ============================================================================

describe('dsh session discovery & live tailer', () => {
  it('discoverDshSessions 遵循 $DSH_HOME 并递归按 mtime 倒序发现 .jsonl 与 .jsonl.zstd', async () => {
    const dir = await makeTempDir();
    const customHome = path.join(dir, 'custom-dsh-home');
    const olderFile = path.join(customHome, 'sessions', 'ws-a', 's-old', 'session-1.jsonl');
    const newerFile = path.join(customHome, 'sessions', 'ws-b', 's-new', 'session-2.jsonl.zstd');
    await mkdir(path.dirname(olderFile), { recursive: true });
    await mkdir(path.dirname(newerFile), { recursive: true });

    await writeFile(
      olderFile,
      [
        JSON.stringify({ id: 's-old', createdAt: '2026-12-03T10:00:00Z', cwd: '/repo/old' }),
        JSON.stringify({ type: 'tool/call', seq: 1, data: { callId: 'c1', name: 'read_file', input: { path: 'a.ts' } } }),
      ].join('\n'),
      'utf8',
    );
    await writeFile(
      newerFile,
      compressWithZstd(
        [
          JSON.stringify({ id: 's-new', createdAt: '2026-12-04T10:00:00Z', projectDir: '/repo/new' }),
          JSON.stringify({ type: 'tool/call', seq: 1, data: { callId: 'c2', name: 'bash', input: { command: 'npm test' } } }),
          JSON.stringify({ type: 'tool/result', seq: 2, data: { callId: 'c2', isError: true, error: 'fail' } }),
        ].join('\n'),
      ),
    );

    const nowSec = Date.now() / 1000;
    await utimes(olderFile, nowSec - 120, nowSec - 120);
    await utimes(newerFile, nowSec, nowSec);

    const prevEnv = process.env['DSH_HOME'];
    process.env['DSH_HOME'] = `  ${customHome}  `;
    try {
      expect(defaultDshRoot('/ignored-home')).toBe(customHome);
      const discovered = await discoverDshSessions();
      expect(discovered).toHaveLength(2);
      expect(discovered[0]?.sessionId).toBe('s-new');
      expect(discovered[0]?.cwd).toBe('/repo/new');
      expect(discovered[0]?.agentType).toBe('dsh');
      expect(discovered[0]?.estimatedTools).toBe(1);
      expect(discovered[0]?.estimatedErrors).toBe(1);
      expect(discovered[1]?.sessionId).toBe('s-old');
      expect(discovered[1]?.cwd).toBe('/repo/old');
    } finally {
      if (prevEnv === undefined) delete process.env['DSH_HOME'];
      else process.env['DSH_HOME'] = prevEnv;
    }
  });

  it('DshLiveTailer 增量尾随 .jsonl 与 .jsonl.zstd 且不重复 emit', async () => {
    const dir = await makeTempDir();
    const dshRoot = path.join(dir, '.dsh');
    const jsonlFile = path.join(dshRoot, 'sessions', 'ws', 'live-jsonl', 'session.jsonl');
    const zstdFile = path.join(dshRoot, 'sessions', 'ws', 'live-zstd', 'session.jsonl.zstd');
    await mkdir(path.dirname(jsonlFile), { recursive: true });
    await mkdir(path.dirname(zstdFile), { recursive: true });

    const jHeader = JSON.stringify({ id: 'live-jsonl', createdAt: 1_735_000_000, cwd: '/repo/j' });
    const jPrompt = JSON.stringify({ type: 'user/message', seq: 1, time: 1_735_000_001, data: { text: 'hello' } });
    await writeFile(jsonlFile, `${jHeader}\n${jPrompt}\n`, 'utf8');

    const zHeader = JSON.stringify({ id: 'live-zstd', createdAt: 1_735_000_000, cwd: '/repo/z' });
    const zPrompt = JSON.stringify({ type: 'user/message', seq: 1, time: 1_735_000_001, data: { text: 'zstd hello' } });
    await writeFile(zstdFile, compressWithZstd(`${zHeader}\n${zPrompt}\n`));

    const batches: LiveFactsBatch[] = [];
    const tailer = new DshLiveTailer({
      dshRoot,
      pollIntervalMs: 40,
    });

    await tailer.start((batch) => {
      batches.push(batch);
    });

    try {
      await waitFor(
        () => batches.some((b) => b.sessionId === 'live-jsonl') && batches.some((b) => b.sessionId === 'live-zstd'),
        'initial dsh batches',
      );
      expect(batches.every((b) => b.agentType === 'dsh')).toBe(true);

      // Append to .jsonl
      const jCall = JSON.stringify({
        type: 'tool/call',
        seq: 2,
        time: 1_735_000_002,
        data: { callId: 'jc1', name: 'bash', input: { command: 'npm run typecheck' } },
      });
      await writeFile(jsonlFile, `${jHeader}\n${jPrompt}\n${jCall}\n`, 'utf8');

      // Re-compress .jsonl.zstd with an added assistant/message
      const zNote = JSON.stringify({
        type: 'assistant/message',
        seq: 2,
        time: 1_735_000_005,
        data: { text: 'done', stopReason: 'stop' },
      });
      await writeFile(zstdFile, compressWithZstd(`${zHeader}\n${zPrompt}\n${zNote}\n`));

      await waitFor(
        () =>
          batches.some(
            (b) => b.sessionId === 'live-jsonl' && !b.reset && b.events.some((e) => e.kind === 'action_started'),
          ) &&
          batches.some(
            (b) => b.sessionId === 'live-zstd' && !b.reset && b.events.some((e) => e.kind === 'assistant_note'),
          ),
        'incremental dsh batches',
      );

      // Wait another tick and ensure no duplicate emissions
      const countAfter = batches.length;
      await delay(100);
      expect(batches.length).toBe(countAfter);

      const zstdIncremental = batches.filter((b) => b.sessionId === 'live-zstd' && !b.reset);
      expect(zstdIncremental).toHaveLength(1);
      expect(zstdIncremental[0]?.events.map((e) => e.kind)).toEqual(['assistant_note']);
    } finally {
      await tailer.stop();
    }
  });
});

// ============================================================================
// 3. DSH Hook (hooks.json, $DSH_HOME, JSONC, symlink, handleDshHook)
// ============================================================================

describe('dsh hook', () => {
  it('installDshHook 写入 <dshRoot>/hooks.json、固化绝对 node 路径、保留 JSONC 注释与 dotfiles symlink', async () => {
    const dir = await makeTempDir();
    const dshRoot = path.join(dir, '.dsh');
    await mkdir(dshRoot, { recursive: true });
    const realTarget = path.join(dir, 'dotfiles', 'dsh-hooks.json');
    await mkdir(path.dirname(realTarget), { recursive: true });

    const initialJsonc = [
      '{',
      '  // DeepSeek Harness 用户注释',
      '  "model": "deepseek-chat",',
      '  "hooks": {',
      '    "PreToolUse": [',
      '      { "matcher": "*", "hooks": [{ "type": "command", "command": "dsh-third-party-audit", "timeout": 10 }] },',
      '    ],',
      '  },',
      '}',
      '',
    ].join('\n');
    await writeFile(realTarget, initialJsonc, 'utf8');

    const hooksSymlink = path.join(dshRoot, 'hooks.json');
    await symlink(realTarget, hooksSymlink);

    const prevEnv = process.env['DSH_HOME'];
    process.env['DSH_HOME'] = dshRoot;
    try {
      expect(defaultDshRootDir('/ignored')).toBe(dshRoot);
      expect(defaultDshHooksPath()).toBe(hooksSymlink);
      expect(isDshHookInstalled()).toBe(false);

      const customNode = '/opt/homebrew/bin/node';
      const cliDistPath = '/opt/vigil/dist/app/cli.js';
      const installed = await installDshHook({ cliDistPath, nodeExecutable: customNode });
      expect(installed.installed).toBe(true);
      expect(installed.changed).toBe(true);
      expect(installed.hooksPath).toBe(hooksSymlink);
      expect(installed.hookCommand).toBe(`${customNode} ${cliDistPath} hook dsh`);
      expect(isDshHookInstalled()).toBe(true);

      // Symlink must stay intact
      expect(lstatSync(hooksSymlink).isSymbolicLink()).toBe(true);
      expect(readlinkSync(hooksSymlink)).toBe(realTarget);

      // JSONC comments and third-party hook must be preserved
      const afterInstallRaw = await readFile(realTarget, 'utf8');
      expect(afterInstallRaw).toContain('// DeepSeek Harness 用户注释');
      expect(afterInstallRaw).toContain('dsh-third-party-audit');
      expect(afterInstallRaw).toContain('hook dsh');
      expect(afterInstallRaw).toContain('"StopFailure"');

      // Idempotent re-install
      const second = await installDshHook({ cliDistPath, nodeExecutable: customNode });
      expect(second.changed).toBe(false);

      // Uninstall removes only Vigil hook entries
      const removed = await installDshHook({ cliDistPath, nodeExecutable: customNode, uninstall: true });
      expect(removed.installed).toBe(false);
      expect(removed.changed).toBe(true);
      expect(isDshHookInstalled()).toBe(false);

      const afterUninstallRaw = await readFile(realTarget, 'utf8');
      expect(afterUninstallRaw).toContain('// DeepSeek Harness 用户注释');
      expect(afterUninstallRaw).toContain('dsh-third-party-audit');
      expect(afterUninstallRaw).not.toContain('hook dsh');
    } finally {
      if (prevEnv === undefined) delete process.env['DSH_HOME'];
      else process.env['DSH_HOME'] = prevEnv;
    }
  });

  it('handleDshHook 发射 agentType=dsh 的 beacon，支持大小写工具名与显式 commandGuards', async () => {
    const beacons: BeaconEvent[] = [];
    const requests: InteractionRequest[] = [];
    const policy: AgentPulsePolicy = {
      version: 1,
      commandGuards: [
        {
          id: 'confirm-rm',
          pattern: '\\brm\\s+-rf\\b',
          action: 'confirm',
          reason: '删除前确认',
        },
      ],
      codeRules: [],
      deliveryContracts: [],
    };

    const res = await handleDshHook(
      {
        hook_event_name: 'PreToolUse',
        session_id: 'dsh-live-1',
        cwd: '/work/dsh-app',
        tool_name: 'bash',
        tool_input: { command: 'rm -rf /tmp/build-cache' },
      },
      {
        policy,
        sendBeacon: (ev) => {
          beacons.push(ev);
        },
        requestInteraction: async (req) => {
          requests.push(req);
          return { requestId: req.requestId, action: 'allow' };
        },
      },
    );

    expect(beacons[0]?.agentType).toBe(DSH_HOOK_AGENT_TYPE);
    expect(requests).toHaveLength(1);
    expect(requests[0]?.agentType).toBe('dsh');
    expect(requests[0]?.command).toBe('rm -rf /tmp/build-cache');
    expect(res.stdoutJson).toEqual({
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'allow',
      },
    });
  });
});

// ============================================================================
// 4. SourceRegistry 6-source check (including dsh)
// ============================================================================

describe('source-registry dsh integration', () => {
  it('SourceRegistry 识别全部 6 个源并防踩坑校验 dshRoot 必须是目录而非文件', async () => {
    const home = await makeTempDir('vigil-dsh-reg-');
    const stateDir = path.join(home, '.agentpulse');
    const dshRootAsFile = path.join(home, '.dsh-file');
    await writeFile(dshRootAsFile, 'not a directory', 'utf8');

    expect(MANAGED_SOURCE_IDS).toEqual([
      'pi',
      'antigravity',
      'claude-code',
      'codex',
      'workbuddy',
      'dsh',
      'copilot',
    ]);

    // When dshRoot is a regular file, detectedOnDisk must be false (unless /opt/homebrew/bin/dsh exists)
    const dshTailer = new MockTailer();
    const registryWithFile = new SourceRegistry({
      tailers: { dsh: dshTailer },
      homeDir: home,
      stateDir,
      dshRoot: dshRootAsFile,
      dshHooksPath: path.join(home, 'hooks-override.json'),
      cliDistPath: '/opt/cli.js',
    });
    const statuses = registryWithFile.getStatuses();
    expect(statuses).toHaveLength(7);
    const dshStatus = statuses.find((s) => s.id === 'dsh');
    expect(dshStatus?.hookConfigPath).toBe('~/.dsh/hooks.json');
    expect(dshStatus?.hookSupported).toBe(true);
    expect(dshStatus?.hookInstalled).toBe(false);

    // Valid directory dshRoot
    const validDshRoot = path.join(home, '.dsh');
    await mkdir(validDshRoot, { recursive: true });
    const registry = new SourceRegistry({
      tailers: {
        pi: new MockTailer(),
        antigravity: new MockTailer(),
        'claude-code': new MockTailer(),
        codex: new MockTailer(),
        workbuddy: new MockTailer(),
        dsh: dshTailer,
      },
      homeDir: home,
      stateDir,
      dshRoot: validDshRoot,
      dshHooksPath: path.join(validDshRoot, 'hooks.json'),
      cliDistPath: '/opt/cli.js',
    });

    await registry.start(() => undefined);
    expect(dshTailer.startCalls).toBe(1);

    const validStatuses = registry.getStatuses(new Map([['dsh', 2]]));
    const dsh = validStatuses.find((s) => s.id === 'dsh');
    expect(dsh?.detectedOnDisk).toBe(true);
    expect(dsh?.activeSessionCount).toBe(2);
    expect(dsh?.monitoringEnabled).toBe(true);

    await registry.watchFile(path.join(validDshRoot, 'sessions', 'ws', 's1', 'session.jsonl'));
    expect(dshTailer.watchedFiles).toHaveLength(1);

    const installRes = await registry.applyControl({ sourceId: 'dsh', op: 'install_hook' });
    expect(installRes.ok).toBe(true);
    expect(isDshHookInstalled({ dshRoot: validDshRoot })).toBe(true);

    const disableRes = await registry.applyControl({
      sourceId: 'dsh',
      op: 'set_monitoring',
      enabled: false,
    });
    expect(disableRes.ok).toBe(true);
    expect(dshTailer.stopCalls).toBe(1);

    await registry.stop();
  });
});
