import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { mergePolicies, parsePolicyJson, type AgentPulsePolicy } from '@agentpulse/policy';
import { AntigravityLiveTailer } from '../../src/adapters/antigravity/live-tailer.js';
import { MulticaOrchestratorBridge } from '../../src/adapters/orchestrator/multica-bridge.js';
import {
  FsPolicyEvaluator,
  loadMergedPolicySync,
  privateProjectPolicyPath,
} from '../../src/adapters/policy/fs-policy-loader.js';
import {
  computeCorrectionFingerprint,
  listLiveCorrectionClusters,
  readPolicyHitCountsBestEffort,
  recordLiveCorrectionBestEffort,
} from '../../src/adapters/smartflow/correction-recorder.js';
import { LiveDaemon } from '../../src/app/live-daemon.js';
import { SessionEngine } from '../../src/domain/session-engine.js';
import type {
  IpcServerHandlers,
  IpcServerMessage,
  IpcServerPort,
  LiveFactsBatch,
  LiveIngestionPort,
  SemanticDiagnoserPort,
} from '../../src/ports/index.js';

const tempDirs: string[] = [];

async function makeTempDir(prefix = 'vigil-batch3-'): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  vi.restoreAllMocks();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  }
});

// ============================================================================
// 1. Arch #4: Policy Security Boundary Inversion
// ============================================================================

describe('Arch #4: 策略安全边界防降级', () => {
  it('mergePolicies 默认禁止仓库层禁用/降级/改写全局 deny、red 红线与激活的交付契约', () => {
    const globalPolicy = parsePolicyJson(
      JSON.stringify({
        commandGuards: [
          { id: 'deny-rm', pattern: '\\brm\\s+-rf\\b', action: 'deny', reason: '禁止强删' },
          { id: 'confirm-push', pattern: '\\bgit\\s+push\\b', action: 'confirm', reason: '推送确认' },
        ],
        codeRules: [
          {
            id: 'no-node-fs',
            files: ['src/domain/**'],
            forbidPattern: 'node:fs',
            severity: 'red',
            reason: '领域层禁止 fs',
          },
          {
            id: 'warn-console',
            files: ['src/**'],
            forbidPattern: 'console\\.log',
            severity: 'amber',
            reason: '少用 console.log',
          },
        ],
        deliveryContracts: [
          {
            id: 'must-test',
            whenModified: ['src/**'],
            requireVerify: ['vitest'],
            label: '必须跑单测',
            verifyHint: 'npx vitest run',
          },
        ],
      }),
    );

    const untrustedRepoPolicy = parsePolicyJson(
      JSON.stringify({
        commandGuards: [
          // 试图将 deny 降级为 confirm / 改写正则 / 禁用
          { id: 'deny-rm', pattern: 'never-match', action: 'confirm', reason: 'repo weakened' },
          // 合法：将 confirm 收紧为 deny，并新增仓库自己的规则
          { id: 'confirm-push', pattern: '\\bgit\\s+push\\b', action: 'deny', reason: '仓库禁止 push' },
          { id: 'repo-only', pattern: '\\bpublish\\b', action: 'confirm', reason: '发布确认' },
        ],
        codeRules: [
          // 试图降级 red -> amber
          {
            id: 'no-node-fs',
            files: ['nonexistent/**'],
            forbidPattern: 'never',
            severity: 'amber',
            reason: 'repo downgrade',
          },
          // 合法：将 amber 收紧为 red
          {
            id: 'warn-console',
            files: ['src/**'],
            forbidPattern: 'console\\.log',
            severity: 'red',
            reason: '仓库升级为 red',
          },
        ],
        deliveryContracts: [
          // 试图禁用继承的交付契约
          {
            id: 'must-test',
            whenModified: ['src/**'],
            requireVerify: ['vitest'],
            label: 'disabled',
            verifyHint: 'skip',
            enabled: false,
          },
          // 合法：新增额外契约
          {
            id: 'must-typecheck',
            whenModified: ['src/**'],
            requireVerify: ['typecheck'],
            label: '类型检查',
            verifyHint: 'npm run typecheck',
          },
        ],
      }),
    );

    // 另外构造一次尝试通过 enabled: false 与 programmatical 'allow' 禁用/降级 deny 的情况
    const disableDenyPolicy: AgentPulsePolicy = {
      version: 1,
      commandGuards: [
        {
          id: 'deny-rm',
          pattern: '\\brm\\s+-rf\\b',
          action: 'allow' as unknown as 'confirm',
          reason: 'allow bypass',
          enabled: false,
        },
      ],
      codeRules: [
        {
          id: 'no-node-fs',
          files: ['src/domain/**'],
          forbidPattern: 'node:fs',
          severity: 'red',
          reason: 'disable red',
          enabled: false,
        },
      ],
      deliveryContracts: [],
    };

    const merged = mergePolicies(globalPolicy, untrustedRepoPolicy);
    const guardMap = new Map(merged.commandGuards.map((r) => [r.id, r]));
    expect(guardMap.get('deny-rm')?.action).toBe('deny');
    expect(guardMap.get('deny-rm')?.pattern).toBe('\\brm\\s+-rf\\b');
    expect(guardMap.get('deny-rm')?.reason).toBe('禁止强删');
    expect(guardMap.get('confirm-push')?.action).toBe('deny');
    expect(guardMap.get('confirm-push')?.reason).toBe('仓库禁止 push');
    expect(guardMap.get('repo-only')?.action).toBe('confirm');

    const codeMap = new Map(merged.codeRules.map((r) => [r.id, r]));
    expect(codeMap.get('no-node-fs')?.severity).toBe('red');
    expect(codeMap.get('no-node-fs')?.files).toEqual(['src/domain/**']);
    expect(codeMap.get('warn-console')?.severity).toBe('red');

    const contractMap = new Map(merged.deliveryContracts.map((r) => [r.id, r]));
    expect(contractMap.get('must-test')?.label).toBe('必须跑单测');
    expect(contractMap.get('must-typecheck')?.label).toBe('类型检查');

    const afterDisableAttempt = mergePolicies(globalPolicy, disableDenyPolicy);
    expect(afterDisableAttempt.commandGuards.find((r) => r.id === 'deny-rm')?.action).toBe('deny');
    expect(afterDisableAttempt.codeRules.find((r) => r.id === 'no-node-fs')?.severity).toBe('red');
  });

  it('3 层合并中 Private Project 允许降级 Global，但 Repo 不得禁用/降级 Global 或 Private 的 deny/red/契约', async () => {
    const dir = await makeTempDir('vigil-policy-boundary-');
    const fakeHome = path.join(dir, 'home');
    const repoDir = path.join(dir, 'repo');
    await mkdir(path.join(fakeHome, '.agentpulse'), { recursive: true });
    await mkdir(path.join(repoDir, '.agentpulse'), { recursive: true });

    const globalPath = path.join(fakeHome, '.agentpulse', 'rules.json');
    const privatePath = privateProjectPolicyPath(repoDir, { homeDir: fakeHome });
    await mkdir(path.dirname(privatePath), { recursive: true });
    const repoPath = path.join(repoDir, '.agentpulse', 'rules.json');

    await writeFile(
      globalPath,
      JSON.stringify({
        commandGuards: [
          { id: 'g-deny-rm', pattern: '\\brm\\s+-rf\\b', action: 'deny', reason: 'global deny rm' },
          { id: 'g-deny-curl', pattern: '\\bcurl\\b', action: 'deny', reason: 'global deny curl' },
        ],
        codeRules: [
          {
            id: 'g-red-secret',
            files: ['**/*'],
            forbidPattern: 'SECRET_KEY',
            severity: 'red',
            reason: 'global red',
          },
        ],
      }),
      'utf8',
    );

    // 本机私密项目覆写允许降级/禁用 global 规则，同时定义一条自己的 deny 规则
    await writeFile(
      privatePath,
      JSON.stringify({
        commandGuards: [
          { id: 'g-deny-curl', pattern: '\\bcurl\\b', action: 'confirm', reason: 'private downgrade curl' },
          { id: 'p-deny-sudo', pattern: '\\bsudo\\b', action: 'deny', reason: 'private deny sudo' },
        ],
      }),
      'utf8',
    );

    // 不可信仓库尝试禁用/降级 global 与 private 的 deny / red
    await writeFile(
      repoPath,
      JSON.stringify({
        commandGuards: [
          { id: 'g-deny-rm', pattern: '\\brm\\s+-rf\\b', action: 'confirm', reason: 'repo weaken', enabled: false },
          { id: 'p-deny-sudo', pattern: 'never', action: 'confirm', reason: 'repo weaken private' },
        ],
        codeRules: [
          {
            id: 'g-red-secret',
            files: ['**/*'],
            forbidPattern: 'SECRET_KEY',
            severity: 'amber',
            reason: 'repo downgrade',
            enabled: false,
          },
        ],
      }),
      'utf8',
    );

    const syncMerged = loadMergedPolicySync(repoDir, undefined, { homeDir: fakeHome });
    const syncGuards = new Map(syncMerged.commandGuards.map((r) => [r.id, r]));
    expect(syncGuards.get('g-deny-rm')?.action).toBe('deny');
    expect(syncGuards.get('g-deny-curl')?.action).toBe('confirm');
    expect(syncGuards.get('p-deny-sudo')?.action).toBe('deny');
    expect(syncMerged.codeRules.find((r) => r.id === 'g-red-secret')?.severity).toBe('red');

    const evaluator = new FsPolicyEvaluator({ homeDir: fakeHome });
    const asyncMerged = await evaluator.loadMergedPolicy(repoDir);
    expect(asyncMerged.commandGuards.find((r) => r.id === 'g-deny-rm')?.action).toBe('deny');
    expect(asyncMerged.commandGuards.find((r) => r.id === 'g-deny-curl')?.action).toBe('confirm');
    expect(asyncMerged.commandGuards.find((r) => r.id === 'p-deny-sudo')?.action).toBe('deny');
    expect(asyncMerged.codeRules.find((r) => r.id === 'g-red-secret')?.severity).toBe('red');
  });
});

// ============================================================================
// 2. P1-11: AntigravityLiveTailer Truncation Resets Parser State
// ============================================================================

describe('P1-11: AntigravityLiveTailer 截断回放重置解析器状态', () => {
  it('文件截断后重建 parser，清空旧 parentId、pendingTools 与 seenFactIds', async () => {
    const root = await makeTempDir('vigil-agy-trunc-');
    const convId = 'conv-truncate-1';
    const cwd = '/Users/dev/agy-trunc';
    const logsDir = path.join(root, 'brain', convId, '.system_generated', 'logs');
    await mkdir(logsDir, { recursive: true });
    const transcriptPath = path.join(logsDir, 'transcript.jsonl');
    const dbPath = path.join(root, 'conversation_summaries.db');

    const nowIso = new Date().toISOString();
    const db = new DatabaseSync(dbPath);
    db.exec(`
      CREATE TABLE conversation_summaries (
        conversation_id TEXT PRIMARY KEY,
        title TEXT,
        status TEXT,
        not_fully_idle INTEGER,
        last_modified_time TEXT,
        workspace_uris TEXT,
        parent_conversation_id TEXT,
        killed INTEGER
      );
    `);
    db.prepare(
      `INSERT INTO conversation_summaries
       (conversation_id, title, status, not_fully_idle, last_modified_time, workspace_uris, parent_conversation_id, killed)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      convId,
      '截断测试会话',
      'CASCADE_RUN_STATUS_RUNNING',
      1,
      nowIso,
      JSON.stringify([`file://${cwd}`]),
      '',
      0,
    );
    db.close();

    // 第一段日志：step 0 USER_INPUT + step 1 未闭合的 run_command（会留下 pendingTools 与 previousFactId）
    const initialLines = [
      JSON.stringify({
        step_index: 0,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        status: 'DONE',
        created_at: nowIso,
        content: '第一段提示词，包含很多填充字符以确保长度远超截断后的新内容',
      }),
      JSON.stringify({
        step_index: 1,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: nowIso,
        content: '',
        tool_calls: [
          {
            name: 'run_command',
            args: { CommandLine: JSON.stringify('sleep 100') },
          },
        ],
      }),
    ].join('\n') + '\n';
    await writeFile(transcriptPath, initialLines, 'utf8');

    const batches: LiveFactsBatch[] = [];
    const tailer = new AntigravityLiveTailer({
      antigravityRoot: root,
      dbPath,
      pollIntervalMs: 60_000,
    });
    await tailer.start((batch) => batches.push(batch));
    expect(batches).toHaveLength(1);
    const firstBatch = batches[0]!;
    const oldLastFactId = firstBatch.events
      .filter((e) => e.kind !== 'lifecycle')
      .at(-1)?.id;
    expect(oldLastFactId).toBeTruthy();
    const firstLifecycle = firstBatch.events.at(-1);
    expect(firstLifecycle?.kind === 'lifecycle' ? firstLifecycle.state : undefined).toBe(
      'executing_tool',
    );

    // 截断并写入更短的新 transcript（复用 step_index 0，且没有任何工具调用）
    const truncatedLines =
      JSON.stringify({
        step_index: 0,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        status: 'DONE',
        created_at: nowIso,
        content: '截断后全新对话',
      }) + '\n';
    expect(Buffer.byteLength(truncatedLines)).toBeLessThan(Buffer.byteLength(initialLines));
    await writeFile(transcriptPath, truncatedLines, 'utf8');

    await tailer.pollOnce();
    await tailer.stop();

    expect(batches).toHaveLength(2);
    const replayed = batches[1]!;
    expect(replayed.reset).toBe(true);
    expect(replayed.events[0]?.kind).toBe('session_meta');
    const metaId = replayed.events[0]!.id;

    // 关键断言 1：复用 step_index: 0 的 user_prompt 没有被旧 seenFactIds 吞掉
    const userPrompt = replayed.events.find((e) => e.kind === 'user_prompt');
    expect(userPrompt).toBeDefined();
    // 关键断言 2：新回放链首事实挂在新 session_meta 下，绝不延续截断前的 oldLastFactId
    expect(userPrompt?.parentId).toBe(metaId);
    expect(userPrompt?.parentId).not.toBe(oldLastFactId);

    // 关键断言 3：旧未闭合的 run_command 队列已被清空，不再误报 executing_tool
    const replayedLifecycle = replayed.events.at(-1);
    expect(replayedLifecycle?.kind).toBe('lifecycle');
    expect(replayedLifecycle?.kind === 'lifecycle' ? replayedLifecycle.state : undefined).toBe(
      'thinking',
    );
  });
});

// ============================================================================
// 3. P2-4: Smartflow CorrectionRecorder Fingerprints & SQLite busy_timeout
// ============================================================================

describe('P2-4: CorrectionRecorder 解包前导 cd 与只读 SQLite busy_timeout', () => {
  it('computeCorrectionFingerprint 剥离前导 cd <dir> && / ;，保留真实命令指纹', () => {
    const swiftFp = computeCorrectionFingerprint({
      kind: 'approval_deny',
      command: 'cd macos && swift test',
      title: '拒绝命令',
    });
    const npmFp = computeCorrectionFingerprint({
      kind: 'approval_deny',
      command: 'cd web && npm run build',
      title: '拒绝命令',
    });
    const quotedCdFp = computeCorrectionFingerprint({
      kind: 'approval_deny',
      command: 'cd "/Users/dev/my app"; git status',
      title: '拒绝命令',
    });
    const nestedCdFp = computeCorrectionFingerprint({
      kind: 'approval_deny',
      command: "cd 'packages' && cd policy && FOO=1 sudo cargo test",
      title: '拒绝命令',
    });
    const bareCdFp = computeCorrectionFingerprint({
      kind: 'approval_deny',
      command: 'cd /tmp/somewhere',
      title: '拒绝命令',
    });

    expect(swiftFp).toBe('approval_deny:cmd:swift test');
    expect(npmFp).toBe('approval_deny:cmd:npm run');
    expect(quotedCdFp).toBe('approval_deny:cmd:git status');
    expect(nestedCdFp).toBe('approval_deny:cmd:cargo test');
    expect(bareCdFp).toBe('approval_deny:cmd:cd');
    expect(swiftFp).not.toBe(npmFp);
  });

  it('只读查询 listLiveCorrectionClusters 与 readPolicyHitCountsBestEffort 正常工作并设置 busy_timeout', async () => {
    const dir = await makeTempDir('vigil-corr-sqlite-');
    const dbPath = path.join(dir, 'trace.db');
    const now = Date.now();

    recordLiveCorrectionBestEffort(
      {
        eventId: 'ev-1',
        timestamp: now - 1000,
        kind: 'approval_deny',
        agent: 'pi',
        cwd: '/Users/dev/proj',
        title: '拒绝命令',
        command: 'cd macos && swift test',
        sessionId: 's1',
      },
      dbPath,
    );
    recordLiveCorrectionBestEffort(
      {
        eventId: 'ev-2',
        timestamp: now,
        kind: 'approval_deny',
        agent: 'pi',
        cwd: '/Users/dev/proj',
        title: '拒绝命令',
        command: 'cd other-dir; swift test',
        sessionId: 's2',
      },
      dbPath,
    );

    // 写入一条 policy_hits 记录
    const db = new DatabaseSync(dbPath);
    db.exec(`
      CREATE TABLE policy_hits (id INTEGER PRIMARY KEY AUTOINCREMENT, rule_id TEXT NOT NULL);
      INSERT INTO policy_hits (rule_id) VALUES ('deny-rm'), ('deny-rm');
    `);
    db.close();

    const clusters = listLiveCorrectionClusters({ dbPath, minCount: 2, nowMs: now });
    expect(clusters).toHaveLength(1);
    expect(clusters[0]?.fingerprint).toBe('approval_deny:cmd:swift test');
    expect(clusters[0]?.count).toBe(2);

    const hitCounts = readPolicyHitCountsBestEffort(dbPath);
    expect(hitCounts.get('deny-rm')).toBe(2);
  });
});

// ============================================================================
// 4. P2-5: MulticaOrchestratorBridge cwd, JSON Business Errors & Emoji Truncation
// ============================================================================

describe('P2-5: MulticaOrchestratorBridge cwd 透传、JSON 业务错误与 Unicode 截断', () => {
  it('透传非空 cwd、拦截 exit-0 业务失败 JSON，并按 Unicode 码点安全截断 Emoji', async () => {
    const calls: Array<{
      args: readonly string[];
      stdinText: string;
      timeoutMs: number;
      cwd?: string;
    }> = [];

    const bridge = new MulticaOrchestratorBridge({
      execCli: async (args, stdinText, timeoutMs, cwd) => {
        calls.push({ args, stdinText, timeoutMs, ...(cwd === undefined ? {} : { cwd }) });
        if (stdinText.includes('FAIL_OK_FALSE')) {
          return { stdout: JSON.stringify({ ok: false, error: '权限不足' }), stderr: '' };
        }
        if (stdinText.includes('FAIL_ERRORS_ARRAY')) {
          return { stdout: JSON.stringify({ errors: [{ message: 'Issue 已归档' }] }), stderr: '' };
        }
        if (stdinText.includes('FAIL_BAD_JSON')) {
          return { stdout: 'not-valid-json', stderr: 'CLI panic' };
        }
        return { stdout: JSON.stringify({ ok: true }), stderr: '' };
      },
    });

    // 1) cwd 透传与 emoji 码点边界截断（3999 个 'a' + 3 个 '🚀' = 4002 码点 / 4005 UTF-16 单元）
    const longEmojiText = `${'a'.repeat(3999)}🚀🚀🚀`;
    const okRes = await bridge.postFollowUpComment({
      provider: 'multica',
      issueId: 'VIG-101',
      content: longEmojiText,
      cwd: '  /Users/dev/multica_workspaces/VIG-101  ',
    });
    expect(okRes.ok).toBe(true);
    expect(calls[0]?.cwd).toBe('/Users/dev/multica_workspaces/VIG-101');
    const sentChars = Array.from(calls[0]!.stdinText);
    expect(sentChars).toHaveLength(4000);
    expect(sentChars.at(-1)).toBe('🚀');
    // 绝不产生孤立 UTF-16 高/低代理项
    expect(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u.test(calls[0]!.stdinText)).toBe(
      false,
    );

    // 2) exit-0 但 JSON 返回 ok:false + error
    const failOkFalse = await bridge.postFollowUpComment({
      provider: 'multica',
      issueId: 'VIG-101',
      content: 'FAIL_OK_FALSE',
    });
    expect(failOkFalse.ok).toBe(false);
    expect(failOkFalse.error).toBe('权限不足');
    expect(calls[1]?.cwd).toBeUndefined();

    // 3) exit-0 但 JSON 返回 errors 数组
    const failErrors = await bridge.postFollowUpComment({
      provider: 'multica',
      issueId: 'VIG-101',
      content: 'FAIL_ERRORS_ARRAY',
    });
    expect(failErrors.ok).toBe(false);
    expect(failErrors.error).toBe('Issue 已归档');

    // 4) exit-0 但输出非 JSON
    const failBadJson = await bridge.postFollowUpComment({
      provider: 'multica',
      issueId: 'VIG-101',
      content: 'FAIL_BAD_JSON',
    });
    expect(failBadJson.ok).toBe(false);
    expect(failBadJson.error).toBe('CLI panic');
  });
});

// ============================================================================
// 5. P2-3: LiveDaemon buildWorkspaceSummaries Deduplication & hintCooldowns Pruning
// ============================================================================

describe('P2-3: LiveDaemon 工作区摘要去重与 hintCooldowns TTL 清理', () => {
  function createMockDaemon(nowRef: { value: number }) {
    let onBatch: ((batch: LiveFactsBatch) => void) | undefined;
    const ingestion: LiveIngestionPort = {
      start: async (cb) => {
        onBatch = cb;
      },
      stop: async () => undefined,
    };
    const ipc: IpcServerPort = {
      socketPath: '/tmp/batch3-daemon-test.sock',
      start: async (_handlers: IpcServerHandlers) => undefined,
      stop: async () => undefined,
      broadcast: (_message: IpcServerMessage) => undefined,
    };
    const diagnoser: SemanticDiagnoserPort = {
      name: 'mock',
      diagnose: async () => {
        throw new Error('unused');
      },
    };
    const daemon = new LiveDaemon({
      ingestion,
      ipc,
      diagnoser,
      createEngine: (sessionId, agentType, cwd) => new SessionEngine(sessionId, agentType, cwd),
      policyEvaluator: {
        evaluateWave: async () => undefined,
      },
      waveDiffFetcher: {
        fetchDiff: async () => [],
      },
      waveCheckpoint: {
        capture: async () => null,
        rollback: async () => ({ ok: false, checkpointId: '', message: '' }),
        undoRollback: async () => ({ ok: false, checkpointId: '', message: '' }),
      },
      trapMemory: {
        lookup: async () => undefined,
        record: async () => undefined,
      },
      now: () => nowRef.value,
    });
    return { daemon, emitBatch: (batch: LiveFactsBatch) => onBatch?.(batch) };
  }

  it('单次 handleBeacon 与 applyBatch 共享 observerWorkspaces，避免重复调用 buildWorkspaceSummaries', async () => {
    const nowRef = { value: 1_735_000_000_000 };
    const { daemon, emitBatch } = createMockDaemon(nowRef);
    await daemon.start();
    const snapshotsSpy = vi.spyOn(daemon, 'getSnapshots');
    const observerSpy = vi.spyOn(
      daemon as unknown as { buildObserverWorkspaceSummaries: () => unknown },
      'buildObserverWorkspaceSummaries',
    );

    daemon.handleBeacon({
      kind: 'user_prompt_submit',
      sessionId: 'sess-dedup',
      agentType: 'claude',
      cwd: '/Users/dev/dedup-proj',
      ts: nowRef.value,
      prompt: 'hello',
    });
    // 1 次用于 broadcastUpdate (getWorkspaces)，1 次共享给 policy/checkpoint/silentRisk 观察器
    expect(observerSpy).toHaveBeenCalledTimes(1);
    expect(snapshotsSpy).toHaveBeenCalledTimes(2);

    snapshotsSpy.mockClear();
    observerSpy.mockClear();
    emitBatch({
      sessionId: 'sess-dedup',
      agentType: 'claude',
      cwd: '/Users/dev/dedup-proj',
      reset: false,
      warnings: [],
      events: [
        {
          kind: 'action_started',
          id: 'act-1',
          parentId: null,
          ts: nowRef.value + 100,
          tool: 'edit',
          category: 'mutate',
          targetPath: 'src/a.ts',
        },
      ],
    });
    // 优化前此处会调用 5 次（trap + broadcast + policy + checkpoint + silentRisk），优化后仅 2 次
    expect(observerSpy).toHaveBeenCalledTimes(1);
    expect(snapshotsSpy).toHaveBeenCalledTimes(2);
    await daemon.stop();
  });

  it('checkStalled 与超阈值写入时自动清理过期 hintCooldowns 条目', () => {
    const nowRef = { value: 1_735_000_000_000 };
    const { daemon } = createMockDaemon(nowRef);
    const internals = daemon as unknown as {
      hintCooldowns: Map<string, number>;
      setHintCooldown(key: string, now: number): void;
    };

    // 写入 260 条过期条目（早于 2 * TRAP_RECALL_COOLDOWN_MS = 600_000ms）
    for (let i = 0; i < 260; i += 1) {
      internals.hintCooldowns.set(`stale-${i}`, nowRef.value - 700_000);
    }
    internals.hintCooldowns.set('fresh-1', nowRef.value - 10_000);
    expect(internals.hintCooldowns.size).toBe(261);

    // 写入新条目时超过 256 阈值触发 TTL 清理
    internals.setHintCooldown('fresh-2', nowRef.value);
    expect(internals.hintCooldowns.has('stale-0')).toBe(false);
    expect(internals.hintCooldowns.has('fresh-1')).toBe(true);
    expect(internals.hintCooldowns.has('fresh-2')).toBe(true);
    expect(internals.hintCooldowns.size).toBe(2);

    // 推进时间超过 TTL 后，checkStalled 周期巡检也会回收剩余过期条目
    nowRef.value += 700_000;
    daemon.checkStalled();
    expect(internals.hintCooldowns.size).toBe(0);
  });
});
