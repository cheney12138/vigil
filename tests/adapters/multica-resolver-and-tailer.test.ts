import { mkdir, mkdtemp, rm, utimes, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { AntigravityLiveTailer } from '../../src/adapters/antigravity/live-tailer.js';
import { MulticaIssueResolver } from '../../src/adapters/multica/issue-resolver.js';
import { multicaExternalTaskProvider } from '../../src/adapters/multica/provider.js';
import { PiLiveTailer } from '../../src/adapters/pi-jsonl/live-tailer.js';
import { parsePsOutput, probeEntriesForCommand } from '../../src/adapters/process-probe/index.js';
import { LiveDaemon } from '../../src/app/live-daemon.js';
import { registerExternalTaskProvider } from '../../src/domain/external-task.js';
import type {
  FactEvent,
  L2DiagnosisRequest,
  SemanticAnnotation,
  SessionProjection,
} from '../../src/domain/types.js';
import type {
  ExternalTaskResolverPort,
  IpcServerHandlers,
  IpcServerMessage,
  IpcServerPort,
  LiveFactsBatch,
  LiveIngestionPort,
  SemanticDiagnoserPort,
  SessionEnginePort,
} from '../../src/ports/index.js';

beforeEach(() => {
  registerExternalTaskProvider(multicaExternalTaskProvider);
});

const tmpDirs: string[] = [];

async function makeTmpDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

afterAll(async () => {
  await Promise.all(tmpDirs.map((dir) => rm(dir, { recursive: true, force: true })));
});

describe('process-probe · 避免同目录常驻脚本误命中', () => {
  it('cd /repo && mcak dev 不会被后台持有该目录的 node/zsh 进程误判为 alive', () => {
    const psRaw = [
      '  101     1   0.1 S    /bin/zsh -c cd /Users/dev/demo-repo && node /Users/dev/demo-repo/dist/server.js',
      '  102   101   0.3 S    node /Users/dev/demo-repo/dist/server.js --watch',
    ].join('\n');
    const entries = parsePsOutput(psRaw);

    const result = probeEntriesForCommand(entries, {
      command: 'cd /Users/dev/demo-repo && /opt/homebrew/bin/mcak dev',
      commandKey: 'mcak',
      cwd: '/Users/dev/demo-repo',
    });
    expect(result.verdict).toBe('not_found');
  });

  it('bash ./scripts/build.sh 仍能通过子参数匹配命中运行中的脚本进程', () => {
    const psRaw = [
      '  201     1   0.2 S    /bin/bash ./scripts/build.sh --release',
      '  202   201  18.0 R    tsc --noEmit',
    ].join('\n');
    const entries = parsePsOutput(psRaw);

    const result = probeEntriesForCommand(entries, {
      command: './scripts/build.sh --release',
      commandKey: 'build.sh',
    });
    expect(result.verdict).toBe('active_build_tree');
  });

  it('Maven Java 编译进程 (plexus.classworlds / CPU 116.3%) 即使父 shell 已 exec 替换为 java 也识别为 active_build_tree，绝不误报 cpu_spin_runaway', () => {
    const mvnCmd =
      'cd /workspace/order-service && mvn -q -o compile -pl order-common,order-biz -am -DskipTests 2>&1 | grep -E "ERROR|error:" | head -10; echo "exit=${PIPESTATUS[0]}"';
    const psRaw = [
      '  301     1 116.3 R    /Library/Java/JavaVirtualMachines/jdk-17.jdk/Contents/Home/bin/java -Xmx2g -Dmaven.multiModuleProjectDirectory=/workspace/order-service -classpath /opt/homebrew/Cellar/maven/3.9.6/libexec/boot/plexus-classworlds-2.7.0.jar org.codehaus.plexus.classworlds.launcher.Launcher -q -o compile -pl order-common,order-biz -am -DskipTests',
    ].join('\n');
    const entries = parsePsOutput(psRaw);

    const result = probeEntriesForCommand(entries, {
      command: mvnCmd,
      commandKey: 'mvn compile',
      cwd: '/workspace/order-service',
    });
    expect(result.verdict).toBe('active_build_tree');
    expect(result.detail).toContain('mvn');
  });

  it('GradleDaemon Java 编译进程在高 CPU 时识别为 active_build_tree', () => {
    const psRaw = [
      '  401     1 148.5 R    /usr/bin/java -Xmx4g -cp /Users/dev/.gradle/wrapper/dists/gradle-8.5/lib/gradle-launcher-8.5.jar org.gradle.launcher.daemon.bootstrap.GradleDaemon 8.5',
    ].join('\n');
    const entries = parsePsOutput(psRaw);

    const result = probeEntriesForCommand(entries, {
      command: 'cd /workspace/order-service && ./gradlew build',
      commandKey: 'gradlew build',
      cwd: '/workspace/order-service',
    });
    expect(result.verdict).toBe('active_build_tree');
    expect(result.detail).toContain('gradle');
  });
});

describe('AntigravityLiveTailer · isRunning 优先调度与容量提升', () => {
  it('DB 中存在大量闲置会话时，isRunning=true 的会话不会被挤出监听上限', async () => {
    const root = await makeTmpDir('agy-priority-');
    const dbPath = path.join(root, 'conversation_summaries.db');
    const db = new DatabaseSync(dbPath);
    db.exec(`
      CREATE TABLE conversation_summaries (
        conversation_id TEXT PRIMARY KEY,
        title TEXT,
        status TEXT,
        not_fully_idle INTEGER,
        last_modified_time INTEGER,
        workspace_uris TEXT,
        parent_conversation_id TEXT,
        killed INTEGER DEFAULT 0
      );
    `);

    const nowMs = Date.now();
    // 插入 15 条更新时间戳很近的 IDLE 会话
    const insert = db.prepare(`
      INSERT INTO conversation_summaries (
        conversation_id, title, status, not_fully_idle, last_modified_time, workspace_uris, parent_conversation_id, killed
      ) VALUES (?, ?, ?, ?, ?, ?, ?, 0)
    `);
    for (let i = 0; i < 15; i += 1) {
      const id = `idle-conv-${i}`;
      insert.run(
        id,
        `Idle ${i}`,
        'CASCADE_RUN_STATUS_IDLE',
        0,
        nowMs - i * 1000,
        JSON.stringify([`file:///Users/dev/proj-${i}`]),
        '',
      );
    }
    // 插入 1 条时间戳较旧但正在 RUNNING 的主会话
    const runningId = 'running-conv-oldest';
    insert.run(
      runningId,
      'Running Oldest',
      'CASCADE_RUN_STATUS_RUNNING',
      1,
      nowMs - 600_000,
      JSON.stringify(['file:///Users/dev/proj-running']),
      '',
    );
    db.close();

    // 只写 running 会话的 transcript，容量上限设为 5（远小于 16），验证 running 会话一定能进入前 5
    const logDir = path.join(root, 'brain', runningId, '.system_generated', 'logs');
    await mkdir(logDir, { recursive: true });
    await writeFile(
      path.join(logDir, 'transcript.jsonl'),
      `${JSON.stringify({ type: 'user_message', timestamp: nowMs, text: '执行构建' })}\n`,
      'utf8',
    );

    const batches: LiveFactsBatch[] = [];
    const tailer = new AntigravityLiveTailer({
      antigravityRoot: root,
      dbPath,
      maxActiveConversations: 5,
      pollIntervalMs: 5000,
      now: () => nowMs,
    });
    await tailer.start((batch) => batches.push(batch));
    await tailer.stop();

    expect(batches.some((b) => b.sessionId === runningId)).toBe(true);
  });

  it('DB 标记 isRunning=true 但 transcript.jsonl 超过 45 分钟未写入时，视作僵尸状态收敛为 idle', async () => {
    const root = await makeTmpDir('agy-stale-running-');
    const dbPath = path.join(root, 'conversation_summaries.db');
    const db = new DatabaseSync(dbPath);
    db.exec(`
      CREATE TABLE conversation_summaries (
        conversation_id TEXT PRIMARY KEY,
        title TEXT,
        status TEXT,
        not_fully_idle INTEGER,
        last_modified_time INTEGER,
        workspace_uris TEXT,
        parent_conversation_id TEXT,
        killed INTEGER DEFAULT 0
      );
    `);

    const nowMs = Date.now();
    const convId = 'stale-running-conv';
    db.prepare(`
      INSERT INTO conversation_summaries (
        conversation_id, title, status, not_fully_idle, last_modified_time, workspace_uris, parent_conversation_id, killed
      ) VALUES (?, ?, ?, ?, ?, ?, ?, 0)
    `).run(
      convId,
      'Stale Running',
      'CASCADE_RUN_STATUS_RUNNING',
      1,
      nowMs - 60 * 60 * 1000,
      JSON.stringify(['file:///Users/dev/proj-stale']),
      '',
    );
    db.close();

    const logDir = path.join(root, 'brain', convId, '.system_generated', 'logs');
    await mkdir(logDir, { recursive: true });
    const transcriptPath = path.join(logDir, 'transcript.jsonl');
    await writeFile(
      transcriptPath,
      `${JSON.stringify({ type: 'user_message', timestamp: nowMs - 60 * 60 * 1000, text: '历史僵尸任务' })}\n`,
      'utf8',
    );
    const staleDate = new Date(nowMs - 60 * 60 * 1000);
    await utimes(transcriptPath, staleDate, staleDate);

    const batches: LiveFactsBatch[] = [];
    const tailer = new AntigravityLiveTailer({
      antigravityRoot: root,
      dbPath,
      pollIntervalMs: 5000,
      now: () => nowMs,
    });
    await tailer.start((batch) => batches.push(batch));
    await tailer.stop();

    expect(batches).toHaveLength(1);
    const lastEvent = batches[0]!.events.at(-1);
    expect(lastEvent?.kind).toBe('lifecycle');
    expect(lastEvent?.kind === 'lifecycle' ? lastEvent.state : undefined).toBe('idle');
  });
});

describe('PiLiveTailer · 多目录发现（含 multica/pi-sessions 形态）', () => {
  it('同时扫描多个根目录并静默忽略不存在的目录', async () => {
    const root = await makeTmpDir('pi-multi-root-');
    const piDir = path.join(root, 'pi-sessions');
    const multicaDir = path.join(root, 'multica-pi-sessions');
    const missingDir = path.join(root, 'does-not-exist');
    await mkdir(piDir, { recursive: true });
    await mkdir(multicaDir, { recursive: true });

    const ts = '2026-01-01T10:00:00.000Z';
    const makeFile = async (dir: string, id: string, cwd: string): Promise<void> => {
      const content = [
        JSON.stringify({ type: 'session', version: 3, id, timestamp: ts, cwd }),
        JSON.stringify({
          type: 'message',
          id: 'm1',
          parentId: null,
          timestamp: ts,
          message: { role: 'user', content: [{ type: 'text', text: 'hello' }], timestamp: Date.parse(ts) },
        }),
      ].join('\n');
      await writeFile(path.join(dir, `${id}.jsonl`), `${content}\n`, 'utf8');
    };

    await makeFile(piDir, 'sess-pi', '/Users/dev/proj-a');
    await makeFile(
      multicaDir,
      'sess-multica',
      '/Users/dev/multica_workspaces/11111111-2222-3333-4444-555555555555/abc123/workdir',
    );

    const batches: LiveFactsBatch[] = [];
    const tailer = new PiLiveTailer({
      sessionsRoots: [piDir, multicaDir, missingDir],
      pollIntervalMs: 5000,
    });
    await tailer.start((b) => batches.push(b));
    await tailer.stop();

    const ids = batches.map((b) => b.sessionId).sort();
    expect(ids).toEqual(['sess-multica', 'sess-pi']);
  });
});

describe('MulticaIssueResolver · 只读 CLI 与本地兜底解析', () => {
  const WS_ID = '11111111-2222-3333-4444-555555555555';
  const ROOT_ID = 'aaaa1111-bbbb-2222-cccc-333333333100';
  const CHILD_ID = 'aaaa1111-bbbb-2222-cccc-333333333101';
  const SIBLING_ID = 'aaaa1111-bbbb-2222-cccc-333333333102';

  it('从本地兜底文件补齐 issueId，上溯根需求并拉取扁平 issueTree，绝不泄露 config token', async () => {
    const tmp = await makeTmpDir('multica-resolver-');
    const taskDir = path.join(tmp, 'multica_workspaces', WS_ID, 'abc123def');
    const workdir = path.join(taskDir, 'workdir');
    await mkdir(path.join(workdir, '.agent_context'), { recursive: true });
    await writeFile(
      path.join(workdir, '.agent_context', 'issue_context.md'),
      `**Issue ID:** ${CHILD_ID}\n`,
      'utf8',
    );
    await writeFile(
      path.join(taskDir, '.gc_meta.json'),
      JSON.stringify({ issue_id: CHILD_ID, workspace_id: WS_ID }),
      'utf8',
    );
    const configPath = path.join(tmp, 'config.json');
    await writeFile(
      configPath,
      JSON.stringify({
        app_url: 'https://multica.example.com/',
        workspace_id: WS_ID,
        token: 'SECRET_SHOULD_NEVER_APPEAR',
      }),
      'utf8',
    );

    const execCli = vi.fn(async (args: readonly string[]) => {
      if (args[0] === 'workspace' && args[1] === 'list') {
        return JSON.stringify([{ id: WS_ID, slug: 'demo-ws' }]);
      }
      if (args[0] === 'issue' && args[1] === 'get') {
        const id = args[2];
        if (id === CHILD_ID) {
          return JSON.stringify({
            id: CHILD_ID,
            identifier: 'TRA-101',
            title: '子任务 A',
            status: 'in_progress',
            status_category: 'started',
            parent_issue_id: ROOT_ID,
            assignee: { name: 'DevUser' },
          });
        }
        if (id === ROOT_ID) {
          return JSON.stringify({
            id: ROOT_ID,
            identifier: 'TRA-100',
            title: '根需求',
            status: 'in_progress',
            status_category: 'started',
          });
        }
      }
      if (args[0] === 'issue' && args[1] === 'tree') {
        // 扁平数组缺少 depth，验证按 parent_issue_id 计算 depth 并稳定排序
        return JSON.stringify({
          issues: [
            {
              id: SIBLING_ID,
              identifier: 'TRA-102',
              title: '子任务 B',
              status: 'todo',
              status_category: 'todo',
              parent_issue_id: ROOT_ID,
            },
            {
              id: CHILD_ID,
              identifier: 'TRA-101',
              title: '子任务 A',
              status: 'in_progress',
              status_category: 'started',
              parent_issue_id: ROOT_ID,
            },
          ],
        });
      }
      throw new Error(`unexpected cli args: ${args.join(' ')}`);
    });

    const resolver = new MulticaIssueResolver({ configPath, execCli });
    const [ctx1, ctx2] = await Promise.all([
      resolver.resolveTaskContext({ cwd: workdir }),
      resolver.resolveTaskContext({ cwd: workdir }),
    ]);

    expect(ctx1).toBeDefined();
    expect(ctx2).toEqual(ctx1);
    // 并发去重 + 缓存：workspace list / root get / child get / tree 各应只调一次
    expect(execCli).toHaveBeenCalledTimes(4);
    expect(ctx1?.workspaceSlug).toBe('demo-ws');
    expect(ctx1?.identifier).toBe('TRA-101');
    expect(ctx1?.rootIdentifier).toBe('TRA-100');
    expect(ctx1?.rootTitle).toBe('根需求');
    expect(ctx1?.assignee).toBe('DevUser');
    expect(ctx1?.issueUrl).toBe(`https://multica.example.com/demo-ws/issues/${CHILD_ID}`);
    expect(ctx1?.rootIssueUrl).toBe(`https://multica.example.com/demo-ws/issues/${ROOT_ID}`);
    expect(ctx1?.issueTree?.map((n) => `${n.identifier}:${n.depth}`)).toEqual([
      'TRA-100:0',
      'TRA-101:1',
      'TRA-102:1',
    ]);
    expect(JSON.stringify(ctx1)).not.toContain('SECRET_SHOULD_NEVER_APPEAR');
  });

  it('支持嵌套 children 树形返回并在 CLI 异常时优雅降级返回 undefined', async () => {
    const tmp = await makeTmpDir('multica-nested-');
    const configPath = path.join(tmp, 'missing-config.json');

    const nestedExec = vi.fn(async (args: readonly string[]) => {
      if (args[0] === 'workspace') {
        throw new Error('cli offline');
      }
      if (args[0] === 'issue' && args[1] === 'get') {
        return JSON.stringify({
          id: ROOT_ID,
          identifier: 'TRA-100',
          title: '根需求',
          status: 'done',
          status_category: 'completed',
        });
      }
      if (args[0] === 'issue' && args[1] === 'tree') {
        return JSON.stringify({
          id: ROOT_ID,
          identifier: 'TRA-100',
          title: '根需求',
          children: [
            {
              id: CHILD_ID,
              identifier: 'TRA-101',
              title: '子任务',
              parent_issue_id: ROOT_ID,
            },
          ],
        });
      }
      throw new Error('unknown');
    });

    const resolver = new MulticaIssueResolver({ configPath, execCli: nestedExec });
    const ctx = await resolver.resolveTaskContext({
      cwd: `/Users/dev/multica_workspaces/${WS_ID}/abc123def/workdir`,
      issueId: ROOT_ID,
    });
    expect(ctx?.rootIdentifier).toBe('TRA-100');
    expect(ctx?.issueUrl).toBeUndefined();
    expect(ctx?.issueTree?.map((n) => `${n.identifier}:${n.depth}`)).toEqual([
      'TRA-100:0',
      'TRA-101:1',
    ]);

    const failingResolver = new MulticaIssueResolver({
      configPath,
      execCli: async () => {
        throw new Error('ENOENT multica');
      },
    });
    const failed = await failingResolver.resolveTaskContext({
      cwd: `/Users/dev/multica_workspaces/${WS_ID}/abc123def/workdir`,
      issueId: ROOT_ID,
    });
    expect(failed).toBeUndefined();
  });
});

describe('LiveDaemon · Multica 异步解析与实时广播', () => {
  it('收到 Multica 会话 batch 后同步提取上下文，异步解析完成后更新 projectName 并广播 workspaces', async () => {
    const WS_ID = '11111111-2222-3333-4444-555555555555';
    const ROOT_ID = 'aaaa1111-bbbb-2222-cccc-333333333100';
    const ISSUE_ID = 'aaaa1111-bbbb-2222-cccc-333333333101';
    const CWD = `/Users/dev/multica_workspaces/${WS_ID}/abc123def/workdir`;

    let onBatchCb: ((batch: LiveFactsBatch) => void) | undefined;
    const ingestion: LiveIngestionPort = {
      async start(onBatch) {
        onBatchCb = onBatch;
      },
      async stop() {
        onBatchCb = undefined;
      },
    };

    const messages: IpcServerMessage[] = [];
    const ipc: IpcServerPort = {
      socketPath: '/tmp/test-multica.sock',
      async start(_handlers: IpcServerHandlers) {},
      broadcast(msg) {
        messages.push(msg);
      },
      async stop() {},
    };

    const diagnoser: SemanticDiagnoserPort = {
      name: 'noop',
      async diagnose(_req: L2DiagnosisRequest): Promise<SemanticAnnotation> {
        throw new Error('unused');
      },
    };

    const createEngine = (): SessionEnginePort => {
      const events: FactEvent[] = [];
      let promptText = '';
      return {
        append(e) {
          events.push(e);
        },
        appendAll(list) {
          for (const e of list) {
            events.push(e);
            if (e.kind === 'user_prompt') promptText = e.text;
          }
        },
        attachAnnotation(a) {
          return a;
        },
        getFactById(id) {
          return events.find((e) => e.id === id);
        },
        getProjection(): SessionProjection {
          return {
            sessionId: 'sess-multica-1',
            cwd: CWD,
            agentType: 'pi',
            lifecycleState: 'executing_tool',
            currentTurnPrompt: promptText,
            episodes: [],
            turns: [
              {
                id: 't1',
                turnIndex: 0,
                startedAt: 1000,
                isRunning: true,
                userPrompt: promptText,
                dominantPhase: 'mutating',
                episodeIds: [],
                microSteps: [],
                actionCount: 1,
                mutationCount: 0,
                verifyPassCount: 0,
                verifyFailCount: 0,
                touchedFiles: [],
                inspectedFiles: [],
                evidenceLevel: 'static_only',
                health: 'healthy',
                ruleAlerts: [],
                timeline: [],
                codeChanges: [],
              },
            ],
            alerts: [],
            annotations: [],
            pendingL2Triggers: [],
            summary: {
              totalTurns: 1,
              totalFacts: events.length,
              totalActions: 1,
              totalMutations: 0,
              totalVerifies: 0,
              verifyPassCount: 0,
              verifyFailCount: 0,
              probeCount: 0,
              errorCount: 0,
              compactionCount: 0,
              uniqueTouchedFiles: [],
              overallHealth: 'healthy',
            },
          };
        },
      };
    };

    const externalTaskResolver: ExternalTaskResolverPort = {
      provider: 'multica',
      providerLabel: 'Multica',
      async resolveTaskContext(input) {
        expect(input.issueId).toBe(ISSUE_ID);
        return {
          provider: 'multica',
          providerLabel: 'Multica',
          workspaceId: WS_ID,
          workspaceSlug: 'demo-ws',
          taskShortId: 'abc123def',
          issueId: ISSUE_ID,
          identifier: 'TRA-101',
          title: '实现 Multica 需求聚合',
          rootIssueId: ROOT_ID,
          rootIdentifier: 'TRA-100',
          rootTitle: 'Vigil 需求视图',
          issueTree: [
            { id: ROOT_ID, identifier: 'TRA-100', title: 'Vigil 需求视图', depth: 0 },
            {
              id: ISSUE_ID,
              identifier: 'TRA-101',
              title: '实现 Multica 需求聚合',
              status: 'todo',
              statusCategory: 'todo',
              parentIssueId: ROOT_ID,
              depth: 1,
            },
          ],
        };
      },
    };

    const daemon = new LiveDaemon({
      ingestion,
      ipc,
      diagnoser,
      createEngine,
      externalTaskResolvers: [externalTaskResolver],
      enableCommandSlo: false,
    });

    await daemon.start();
    onBatchCb?.({
      sessionId: 'sess-multica-1',
      agentType: 'pi',
      cwd: CWD,
      sourcePath: `${CWD}/sess.jsonl`,
      reset: true,
      warnings: [],
      events: [
        {
          kind: 'user_prompt',
          id: 'p1',
          parentId: null,
          ts: 1000,
          text: [
            'You are running as a local coding agent for a Multica workspace.',
            `Your assigned issue ID is: ${ISSUE_ID}`,
            '**Turn mode: Ownership.**',
            `Start by running \`multica issue get ${ISSUE_ID}\`.`,
          ].join('\n'),
        },
      ],
    });

    // 等待异步 resolver 完成并广播第二次 session_update
    await new Promise((resolve) => setTimeout(resolve, 20));
    await daemon.stop();

    const updates = messages.filter(
      (m): m is Extract<IpcServerMessage, { type: 'session_update' }> =>
        m.type === 'session_update',
    );
    expect(updates.length).toBeGreaterThanOrEqual(2);
    const last = updates[updates.length - 1]!;
    expect(last.session.projectName).toBe('TRA-100');
    expect(last.session.externalTask?.rootIdentifier).toBe('TRA-100');
    expect(last.workspaces?.[0]?.id).toBe('multica:TRA-100');
    expect(last.workspaces?.[0]?.projectName).toBe('TRA-100');
    expect(last.workspaces?.[0]?.externalTaskRequirement?.rootTitle).toBe('Vigil 需求视图');
    expect(last.workspaces?.[0]?.waves[0]?.title).toBe('实现 Multica 需求聚合');
  });
});
