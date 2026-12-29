import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { UnixSocketClient, UnixSocketServer } from '../../src/adapters/ipc/index.js';
import { multicaExternalTaskProvider } from '../../src/adapters/multica/provider.js';
import { MulticaOrchestratorBridge } from '../../src/adapters/orchestrator/multica-bridge.js';
import { LiveDaemon } from '../../src/app/live-daemon.js';
import {
  clearExternalTaskProviders,
  parseExternalTaskPromptMeta,
  parseExternalTaskWorkdirPath,
  registerExternalTaskProvider,
  resetExternalTaskProviders,
  resolveProjectNameFromCwd,
} from '../../src/domain/external-task.js';
import { detectExecutionSurface } from '../../src/domain/headless-control.js';
import { SessionEngine } from '../../src/domain/session-engine.js';
import type {
  ExternalTaskProviderParser,
  SessionProjection,
  TurnProjection,
} from '../../src/domain/types.js';
import { buildWorkspaceSummaries, type WorkWaveSessionInput } from '../../src/domain/work-wave.js';
import type {
  IpcServerMessage,
  LiveIngestionPort,
  OrchestratorBridgePort,
  OrchestratorCommentRequest,
  SemanticDiagnoserPort,
} from '../../src/ports/index.js';

const TS = 1_736_100_000_000;
const tempDirs: string[] = [];
const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()?.();
  }
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop()!, { recursive: true, force: true });
  }
  resetExternalTaskProviders([multicaExternalTaskProvider]);
});

async function collectTsFiles(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true });
  const files: string[] = [];
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...(await collectTsFiles(full)));
    } else if (entry.isFile() && entry.name.endsWith('.ts')) {
      files.push(full);
    }
  }
  return files;
}

function makeTurn(overrides: Partial<TurnProjection> = {}): TurnProjection {
  return {
    id: 'turn-1',
    turnIndex: 0,
    startedAt: TS,
    endedAt: TS + 10_000,
    isRunning: false,
    userPrompt: '修复告警链路',
    dominantPhase: 'mutating',
    episodeIds: ['ep-1'],
    representativeEpisodeId: 'ep-1',
    microSteps: [],
    actionCount: 2,
    mutationCount: 1,
    verifyPassCount: 1,
    verifyFailCount: 0,
    touchedFiles: ['src/index.ts'],
    inspectedFiles: [],
    evidenceLevel: 'verified_pass',
    health: 'healthy',
    ruleAlerts: [],
    timeline: [],
    codeChanges: [],
    ...overrides,
  };
}

function makeProjection(cwd: string, overrides: Partial<SessionProjection> = {}): SessionProjection {
  return {
    sessionId: 'sess-linear-1',
    cwd,
    agentType: 'pi',
    lifecycleState: 'idle',
    episodes: [],
    turns: [makeTurn()],
    alerts: [],
    annotations: [],
    pendingL2Triggers: [],
    summary: {
      totalTurns: 1,
      totalFacts: 2,
      totalActions: 2,
      totalMutations: 1,
      totalVerifies: 1,
      verifyPassCount: 1,
      verifyFailCount: 0,
      probeCount: 0,
      errorCount: 0,
      compactionCount: 0,
      uniqueTouchedFiles: ['src/index.ts'],
      overallHealth: 'healthy',
    },
    ...overrides,
  };
}

describe('M8.3 外部任务接口通用化与纯度守卫', () => {
  it('1. 架构纯度守卫：src/domain/ 与 src/ports/ 下所有 .ts 文件 0 处匹配 /multica/i', async () => {
    const rootDir = path.resolve(import.meta.dirname, '..', '..');
    const domainFiles = await collectTsFiles(path.join(rootDir, 'src', 'domain'));
    const portFiles = await collectTsFiles(path.join(rootDir, 'src', 'ports'));
    const allFiles = [...domainFiles, ...portFiles];
    expect(allFiles.length).toBeGreaterThan(0);

    const violations: string[] = [];
    for (const filePath of allFiles) {
      const content = await readFile(filePath, 'utf8');
      if (/multica/iu.test(content)) {
        violations.push(path.relative(rootDir, filePath));
      }
    }
    expect(violations).toEqual([]);
  });

  it('2. 多平台解耦证明：清空后仅注册模拟 linearProvider 即可端到端驱动解析、表面识别与工作区聚合', () => {
    const LINEAR_WORKDIR_RE =
      /(?:^|\/)linear_workspaces\/([a-z0-9-]+)\/([a-z0-9-]+)\/workdir(?:\/([^/]+))?(?:\/|$)/i;
    const LINEAR_PROMPT_RE = /^\[Linear\s+Issue:\s*([A-Z]+-\d+)\]\s*(.+)$/im;

    const linearProvider: ExternalTaskProviderParser = {
      provider: 'linear',
      providerLabel: 'Linear',
      agentTypeDisplayLabel: 'Linear (Pi)',
      defaultWorkdirProjectName: 'Linear 工作区',
      opaqueWorkdirSegments: ['linear_workspaces'],
      excludedRepoSegments: ['linear_workspaces'],
      isGenericPromptSummary: (summary) => summary.trim() === '执行 Linear 任务',
      parseWorkdirPath(cwd) {
        const normalized = cwd.replace(/\\/gu, '/').replace(/\/+$/u, '').trim();
        const match = LINEAR_WORKDIR_RE.exec(normalized);
        if (match === null) return undefined;
        return {
          provider: 'linear',
          providerLabel: 'Linear',
          workspaceId: match[1]!,
          taskShortId: match[2]!,
          ...(match[3] !== undefined && match[3].length > 0 ? { subRepo: match[3] } : {}),
        };
      },
      extractWorkspaceRefFromText(text) {
        const match = /linear_workspaces\/([a-z0-9-]+)\/([a-z0-9-]+)/iu.exec(text);
        if (match === null) return undefined;
        return { provider: 'linear', workspaceId: match[1]!, taskShortId: match[2]! };
      },
      parsePromptMeta(raw) {
        const match = LINEAR_PROMPT_RE.exec(raw.trim());
        if (match === null) return undefined;
        const identifier = match[1]!;
        return {
          provider: 'linear',
          providerLabel: 'Linear',
          issueId: identifier,
          identifier,
          triggerKind: 'run',
          triggerSummary: match[2]!.trim(),
        };
      },
      isHeadlessWorkdir(cwd) {
        return LINEAR_WORKDIR_RE.test(cwd.replace(/\\/gu, '/'));
      },
      matchesStructuredHeadlessPrompt(prompt) {
        return LINEAR_PROMPT_RE.test(prompt.trim());
      },
    };

    clearExternalTaskProviders();
    registerExternalTaskProvider(linearProvider);

    const linearWorkdir = '/Users/dev/linear_workspaces/team-eng/eng-42/workdir';
    const linearSubRepoWorkdir = `${linearWorkdir}/billing-service`;
    const multicaWorkdir =
      '/Users/dev/multica_workspaces/11111111-2222-3333-4444-555555555555/abc123/workdir';

    expect(parseExternalTaskWorkdirPath(linearWorkdir)).toEqual({
      provider: 'linear',
      providerLabel: 'Linear',
      workspaceId: 'team-eng',
      taskShortId: 'eng-42',
    });
    expect(parseExternalTaskWorkdirPath(linearSubRepoWorkdir)).toEqual({
      provider: 'linear',
      providerLabel: 'Linear',
      workspaceId: 'team-eng',
      taskShortId: 'eng-42',
      subRepo: 'billing-service',
    });
    // 未注册 multicaExternalTaskProvider 时不识别 multica 路径
    expect(parseExternalTaskWorkdirPath(multicaWorkdir)).toBeUndefined();

    const promptMeta = parseExternalTaskPromptMeta('[Linear Issue: ENG-42] 修复重试队列死循环');
    expect(promptMeta).toEqual({
      provider: 'linear',
      providerLabel: 'Linear',
      issueId: 'ENG-42',
      identifier: 'ENG-42',
      triggerKind: 'run',
      triggerSummary: '修复重试队列死循环',
    });

    expect(detectExecutionSurface({ cwd: linearWorkdir })).toBe('headless_orchestrated');
    expect(
      detectExecutionSurface({
        cwd: '/Users/dev/projects/local-app',
        currentTurnPrompt: '[Linear Issue: ENG-42] 检查构建',
      }),
    ).toBe('headless_orchestrated');
    expect(detectExecutionSurface({ cwd: multicaWorkdir })).toBe('interactive');

    expect(resolveProjectNameFromCwd(linearWorkdir)).toBe('Linear 工作区');
    expect(resolveProjectNameFromCwd(linearSubRepoWorkdir)).toBe('billing-service');

    const sess: WorkWaveSessionInput = {
      sessionId: 'sess-linear-1',
      agentType: 'pi',
      cwd: linearWorkdir,
      projectName: 'workdir',
      liveState: 'idle',
      lastActivityAt: TS,
      headline: '已完成',
      externalTask: {
        provider: 'linear',
        providerLabel: 'Linear',
        workspaceId: 'team-eng',
        taskShortId: 'eng-42',
        issueId: 'ENG-42',
        identifier: 'ENG-42',
        title: '修复重试队列死循环',
      },
      projection: makeProjection(linearWorkdir, {
        turns: [makeTurn({ userPrompt: '执行 Linear 任务' })],
      }),
    };

    const summaries = buildWorkspaceSummaries([sess]);
    expect(summaries).toHaveLength(1);
    const ws = summaries[0]!;
    expect(ws.id).toBe('linear:ENG-42');
    expect(ws.projectName).toBe('ENG-42');
    expect(ws.externalTaskRequirement?.provider).toBe('linear');
    expect(ws.externalTaskRequirement?.providerLabel).toBe('Linear');
    expect(ws.waves[0]?.title).toBe('修复重试队列死循环');
    expect(ws.waves[0]?.executionSurface).toBe('headless_orchestrated');
  });

  it('3. MulticaOrchestratorBridge 评论附件：透传重复 --attachment、纯图兜底文案、并仅安全清理临时目录附件', async () => {
    const tempAttachmentDir = path.join(os.homedir(), '.agentpulse', 'comment-attachments');
    await mkdir(tempAttachmentDir, { recursive: true });
    const uniqueSuffix = `${process.pid}-${Date.now()}`;
    const tempImg1 = path.join(tempAttachmentDir, `test-att-1-${uniqueSuffix}.png`);
    const tempImg2 = path.join(tempAttachmentDir, `test-att-2-${uniqueSuffix}.png`);
    await writeFile(tempImg1, 'png-1', 'utf8');
    await writeFile(tempImg2, 'png-2', 'utf8');

    const externalDir = await mkdtemp(path.join(os.tmpdir(), 'vigil-user-att-'));
    tempDirs.push(externalDir);
    const userImg = path.join(externalDir, 'keep-me.png');
    await writeFile(userImg, 'keep', 'utf8');

    cleanups.push(async () => {
      await rm(tempImg1, { force: true });
      await rm(tempImg2, { force: true });
    });

    const cliCalls: Array<{ args: readonly string[]; stdinText: string }> = [];
    const bridge = new MulticaOrchestratorBridge({
      execCli: async (args, stdinText) => {
        cliCalls.push({ args, stdinText });
        return { stdout: JSON.stringify({ ok: true }), stderr: '' };
      },
    });

    // canHandle 拒绝非 multica provider
    expect(bridge.canHandle({ provider: 'linear', issueId: 'ENG-42' })).toBe(false);
    expect(bridge.canHandle({ provider: 'multica', issueId: 'TRA-101' })).toBe(true);

    // 纯图片评论（content 为空）自动补全「（见附图）」，去重并透传 --attachment，并在 finally 中删除临时附件但不删外部文件
    const imgOnlyRes = await bridge.postFollowUpComment({
      provider: 'multica',
      issueId: 'TRA-101',
      content: '   ',
      attachments: [tempImg1, tempImg1, userImg, tempImg2],
    });
    expect(imgOnlyRes.ok).toBe(true);
    expect(cliCalls).toHaveLength(1);
    expect(cliCalls[0]!.stdinText).toBe('（见附图）');
    expect(cliCalls[0]!.args).toEqual([
      'issue',
      'comment',
      'add',
      'TRA-101',
      '--attachment',
      tempImg1,
      '--attachment',
      userImg,
      '--attachment',
      tempImg2,
      '--content-stdin',
      '--output',
      'json',
    ]);

    expect(existsSync(tempImg1)).toBe(false);
    expect(existsSync(tempImg2)).toBe(false);
    expect(existsSync(userImg)).toBe(true);
  });

  it('3b. MulticaOrchestratorBridge 纯非图片附件评论：补全「（见附件）」、透传 --attachment 且不删用户原文件', async () => {
    const externalDir = await mkdtemp(path.join(os.tmpdir(), 'vigil-user-doc-att-'));
    tempDirs.push(externalDir);
    const userLog = path.join(externalDir, 'error.log');
    const userDoc = path.join(externalDir, 'notes.md');
    await writeFile(userLog, 'boom', 'utf8');
    await writeFile(userDoc, '# notes', 'utf8');

    const cliCalls: Array<{ args: readonly string[]; stdinText: string }> = [];
    const bridge = new MulticaOrchestratorBridge({
      execCli: async (args, stdinText) => {
        cliCalls.push({ args, stdinText });
        return { stdout: JSON.stringify({ ok: true }), stderr: '' };
      },
    });

    const res = await bridge.postFollowUpComment({
      provider: 'multica',
      issueId: 'TRA-102',
      content: '   ',
      attachments: [userLog, userDoc],
    });
    expect(res.ok).toBe(true);
    expect(cliCalls).toHaveLength(1);
    expect(cliCalls[0]!.stdinText).toBe('（见附件）');
    expect(cliCalls[0]!.args).toEqual([
      'issue',
      'comment',
      'add',
      'TRA-102',
      '--attachment',
      userLog,
      '--attachment',
      userDoc,
      '--content-stdin',
      '--output',
      'json',
    ]);
    expect(existsSync(userLog)).toBe(true);
    expect(existsSync(userDoc)).toBe(true);
  });

  it('4. IPC orchestrator_post_comment 支持纯图片附件与 attachments 透传', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'vigil-ipc-att-'));
    tempDirs.push(dir);
    const socketPath = path.join(dir, 'daemon.sock');

    const posted: OrchestratorCommentRequest[] = [];
    const mockBridge: OrchestratorBridgePort = {
      provider: 'multica',
      canHandle: ({ provider }) => provider === 'multica',
      postFollowUpComment: async (req) => {
        posted.push(req);
        return {
          ok: true,
          provider: 'multica',
          issueId: req.issueId,
          summary: 'ok',
        };
      },
    };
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
      orchestratorBridges: [mockBridge],
    });
    await daemon.start();
    cleanups.push(() => daemon.stop());

    const client = new UnixSocketClient({ socketPath, reconnect: false });
    const received: IpcServerMessage[] = [];
    client.onMessage((msg) => received.push(msg));
    await client.connect();
    cleanups.push(() => client.close());

    client.send({
      type: 'orchestrator_post_comment',
      requestId: 'req-att-1',
      provider: 'multica',
      issueId: 'TRA-99',
      content: '',
      attachments: ['/tmp/a.png', '/tmp/a.png', '  ', '/tmp/b.png'],
    });

    await vi.waitFor(() => {
      expect(
        received.some(
          (m) =>
            m.type === 'headless_control_result' &&
            m.requestId === 'req-att-1' &&
            m.action === 'post_comment' &&
            m.ok,
        ),
      ).toBe(true);
    });

    expect(posted).toHaveLength(1);
    expect(posted[0]).toEqual({
      provider: 'multica',
      issueId: 'TRA-99',
      content: '',
      attachments: ['/tmp/a.png', '/tmp/b.png'],
    });
  });
});
