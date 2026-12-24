import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { afterAll, describe, expect, it } from 'vitest';

import {
  parseAntigravityTimestamp,
  readAntigravityConversations,
  readAntigravityConversationsDetailed,
} from '../../src/adapters/antigravity/db-reader.js';
import { AntigravityLiveTailer } from '../../src/adapters/antigravity/live-tailer.js';
import {
  AntigravityTranscriptParser,
  extractInferredSwarmParentDetail,
  extractParentWakeupMessage,
} from '../../src/adapters/antigravity/parser.js';
import type { LiveFactsBatch } from '../../src/ports/live.js';

const CWD = '/Users/dev/agentBuild';
const PARENT_ID = 'coord-main-0001';
const tempRoots: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempRoots.push(dir);
  return dir;
}

function agyTimestamp(ms: number): string {
  return new Date(ms).toISOString().replace('T', ' ').replace('Z', '+00:00');
}

function createSummariesTable(db: DatabaseSync, withAgentName: boolean): void {
  const agentNameCol = withAgentName ? 'agent_name text,' : '';
  db.exec(`
    CREATE TABLE conversation_summaries (
      conversation_id text primary key,
      title text,
      ${agentNameCol}
      status text,
      not_fully_idle numeric,
      last_modified_time datetime,
      workspace_uris text,
      parent_conversation_id text,
      killed numeric default 0
    );
  `);
}

async function writeTranscript(root: string, conversationId: string, rows: readonly object[]): Promise<void> {
  const logDir = path.join(root, 'brain', conversationId, '.system_generated', 'logs');
  await mkdir(logDir, { recursive: true });
  await writeFile(
    path.join(logDir, 'transcript.jsonl'),
    `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`,
    'utf8',
  );
}

afterAll(async () => {
  for (const root of tempRoots) {
    await rm(root, { recursive: true, force: true });
  }
});

describe('Antigravity Swarm worker 漏显与标题解析回归测试', () => {
  it('(a) DB 超过 limit 行且 running worker 为 Go 零值时间戳 0001-01-01 时仍全部排在前面被发现并透传 agentName', async () => {
    const root = await makeTempDir('agy-swarm-limit-');
    const dbPath = path.join(root, 'conversation_summaries.db');
    const db = new DatabaseSync(dbPath);
    createSummariesTable(db, true);

    const nowMs = Date.parse('2026-12-16T10:00:00Z');
    const insert = db.prepare(`
      INSERT INTO conversation_summaries (
        conversation_id, title, agent_name, status, not_fully_idle, last_modified_time, workspace_uris, parent_conversation_id, killed
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0)
    `);

    // 先插入 40 条较新的历史 IDLE 会话，远超 limit=10
    for (let i = 0; i < 40; i += 1) {
      insert.run(
        `idle-history-${i}`,
        `历史会话 ${i}`,
        '',
        'CASCADE_RUN_STATUS_IDLE',
        0,
        agyTimestamp(nowMs - (i + 1) * 60_000),
        JSON.stringify([`file://${CWD}`]),
        '',
      );
    }

    // 主控正在运行
    insert.run(
      PARENT_ID,
      'Swarm Coordinator',
      '',
      'CASCADE_RUN_STATUS_RUNNING',
      1,
      agyTimestamp(nowMs - 5_000),
      JSON.stringify([`file://${CWD}`]),
      '',
    );

    // 3 个新拉起的并行 Swarm worker：title 尚为空，last_modified_time 为 Go 零值
    const workerSpecs = [
      { id: 'worker-1', name: 'harness-limits-reviewer' },
      { id: 'worker-2', name: 'db-query-optimizer' },
      { id: 'worker-3', name: 'ui-card-verifier' },
    ] as const;

    for (const worker of workerSpecs) {
      insert.run(
        worker.id,
        '',
        worker.name,
        'CASCADE_RUN_STATUS_RUNNING',
        1,
        '0001-01-01 00:00:00+00:00',
        JSON.stringify([`file://${CWD}`]),
        PARENT_ID,
      );
    }
    db.close();

    expect(parseAntigravityTimestamp('0001-01-01 00:00:00+00:00')).toBeLessThanOrEqual(0);

    const metas = readAntigravityConversations({ dbPath, limit: 10 });
    expect(metas).toHaveLength(10);
    const runningIds = metas.filter((m) => m.isRunning).map((m) => m.conversationId);
    expect(runningIds).toEqual(expect.arrayContaining([PARENT_ID, 'worker-1', 'worker-2', 'worker-3']));

    const worker1Meta = metas.find((m) => m.conversationId === 'worker-1');
    expect(worker1Meta?.agentName).toBe('harness-limits-reviewer');
    expect(worker1Meta?.lastModifiedAt).toBeLessThanOrEqual(0);

    // 验证 AntigravityLiveTailer 全部发现这 3 个 worker，且 session_meta.subagentType 回退为 agentName
    await writeTranscript(root, PARENT_ID, [
      { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', created_at: '2026-12-16T09:59:55Z', content: '启动 3 个并行 worker' },
    ]);
    for (const worker of workerSpecs) {
      await writeTranscript(root, worker.id, [
        {
          step_index: 0,
          source: 'SYSTEM',
          type: 'SYSTEM_MESSAGE',
          status: 'DONE',
          created_at: '2026-12-16T10:00:00Z',
          content: [
            'The following is a <SYSTEM_MESSAGE> not actually sent by the user.',
            '',
            '<SYSTEM_MESSAGE>',
            `[Message] timestamp=2026-12-16T10:00:00Z sender=${PARENT_ID} priority=MESSAGE_PRIORITY_HIGH content=You have just started. Your assignment (recorded on the board as #34 for @${worker.name}):`,
            '',
            `我是 ${worker.name} 的真实任务`,
            '</SYSTEM_MESSAGE>',
          ].join('\n'),
        },
      ]);
    }

    const batches: LiveFactsBatch[] = [];
    const tailer = new AntigravityLiveTailer({
      antigravityRoot: root,
      dbPath,
      maxActiveConversations: 10,
      pollIntervalMs: 60_000,
      now: () => nowMs,
    });
    await tailer.start((batch) => batches.push(batch));
    await tailer.stop();

    for (const worker of workerSpecs) {
      const batch = batches.find((b) => b.sessionId === worker.id);
      expect(batch, `missing batch for ${worker.id}`).toBeDefined();
      const metaFact = batch!.events.find((e) => e.kind === 'session_meta');
      expect(metaFact?.kind === 'session_meta' ? metaFact.parentSession : undefined).toBe(PARENT_ID);
      expect(metaFact?.kind === 'session_meta' ? metaFact.subagentType : undefined).toBe(worker.name);

      const promptFact = batch!.events.find((e) => e.kind === 'user_prompt');
      expect(promptFact?.kind === 'user_prompt' ? promptFact.text : undefined).toBe(
        `我是 ${worker.name} 的真实任务`,
      );
    }
  });

  it('(b) conversation_summaries 含/不含 agent_name 列均正常工作（兼容旧 schema 与空白 trim）', async () => {
    const root = await makeTempDir('agy-schema-compat-');

    const legacyDbPath = path.join(root, 'legacy.db');
    const legacyDb = new DatabaseSync(legacyDbPath);
    createSummariesTable(legacyDb, false);
    legacyDb
      .prepare(
        `INSERT INTO conversation_summaries
         (conversation_id, title, status, not_fully_idle, last_modified_time, workspace_uris, parent_conversation_id, killed)
         VALUES (?, ?, ?, ?, ?, ?, ?, 0)`,
      )
      .run(
        'legacy-conv',
        'Legacy Title',
        'CASCADE_RUN_STATUS_IDLE',
        0,
        agyTimestamp(Date.parse('2026-12-16T08:00:00Z')),
        JSON.stringify([`file://${CWD}`]),
        '',
      );
    legacyDb.close();

    const legacyMetas = readAntigravityConversations({ dbPath: legacyDbPath });
    expect(legacyMetas).toHaveLength(1);
    expect(legacyMetas[0]).toMatchObject({
      conversationId: 'legacy-conv',
      title: 'Legacy Title',
      cwd: CWD,
      isRunning: false,
    });
    expect(legacyMetas[0]?.agentName).toBeUndefined();

    const modernDbPath = path.join(root, 'modern.db');
    const modernDb = new DatabaseSync(modernDbPath);
    createSummariesTable(modernDb, true);
    const insertModern = modernDb.prepare(
      `INSERT INTO conversation_summaries
       (conversation_id, title, agent_name, status, not_fully_idle, last_modified_time, workspace_uris, parent_conversation_id, killed)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0)`,
    );
    insertModern.run(
      'swarm-worker-a',
      '',
      '  harness-limits-reviewer  ',
      'CASCADE_RUN_STATUS_RUNNING',
      1,
      '0001-01-01 00:00:00+00:00',
      JSON.stringify([`file://${CWD}`]),
      PARENT_ID,
    );
    insertModern.run(
      'swarm-worker-empty-name',
      'Custom Title',
      '   ',
      'CASCADE_RUN_STATUS_IDLE',
      0,
      agyTimestamp(Date.parse('2026-12-16T09:00:00Z')),
      JSON.stringify([`file://${CWD}`]),
      PARENT_ID,
    );
    modernDb.close();

    const modernMetas = readAntigravityConversations({ dbPath: modernDbPath });
    expect(modernMetas).toHaveLength(2);
    expect(modernMetas[0]?.conversationId).toBe('swarm-worker-a');
    expect(modernMetas[0]?.agentName).toBe('harness-limits-reviewer');
    expect(modernMetas[1]?.conversationId).toBe('swarm-worker-empty-name');
    expect(modernMetas[1]?.agentName).toBeUndefined();
  });

  it('(c) extractParentWakeupMessage 剥离 Swarm 样板头、保留真实任务并兼容普通 invoke_subagent 与多 SYSTEM_MESSAGE 拼接', () => {
    const swarmContent = [
      'The following is a <SYSTEM_MESSAGE> not actually sent by the user. It is provided by the system as important information to pay attention to.',
      '',
      '<SYSTEM_MESSAGE>',
      `[Message] timestamp=2026-12-16T09:36:32Z sender=${PARENT_ID} priority=MESSAGE_PRIORITY_HIGH content=You have just started. Your assignment (recorded on the board as #34 for @foo):`,
      '',
      '你是【前端卡片修复工程师】。',
      '请核查 worker.roleTitle 展示。',
      '</SYSTEM_MESSAGE>',
    ].join('\n');

    expect(extractParentWakeupMessage(swarmContent, PARENT_ID)).toBe(
      '你是【前端卡片修复工程师】。\n请核查 worker.roleTitle 展示。',
    );

    // 同一 step 拼了 sender=system 通知 + sender=parentId 派单时，仍能命中父会话块并剥离前缀
    const dualBlockContent = [
      '<SYSTEM_MESSAGE>',
      '[Message] timestamp=2026-12-16T09:36:32Z sender=system priority=MESSAGE_PRIORITY_HIGH content=[swarm] new board message #34',
      '</SYSTEM_MESSAGE>',
      swarmContent,
    ].join('');
    expect(extractParentWakeupMessage(dualBlockContent, PARENT_ID)).toBe(
      '你是【前端卡片修复工程师】。\n请核查 worker.roleTitle 展示。',
    );

    // 普通 invoke_subagent 消息不受影响
    const normalWakeup = [
      '<SYSTEM_MESSAGE>',
      `[Message] timestamp=2026-12-16T09:40:00Z sender=${PARENT_ID} priority=MESSAGE_PRIORITY_HIGH content=第二轮任务：请跑 npx vitest run`,
      '</SYSTEM_MESSAGE>',
    ].join('\n');
    expect(extractParentWakeupMessage(normalWakeup, PARENT_ID)).toBe(
      '第二轮任务：请跑 npx vitest run',
    );

    // 若 DB 既无 title 也无 agent_name，Parser 提取到的 @workerName 仍可由 LiveTailer 兜底填成 subagentType
    const parser = new AntigravityTranscriptParser({
      sessionId: 'worker-no-db-name',
      parentSessionId: PARENT_ID,
      cwd: CWD,
    });
    const { events } = parser.feed(
      `${JSON.stringify({
        step_index: 0,
        source: 'SYSTEM',
        type: 'SYSTEM_MESSAGE',
        status: 'DONE',
        created_at: '2026-12-16T09:36:32Z',
        content: swarmContent,
      })}\n`,
    );
    expect(parser.detectedWorkerName).toBe('foo');
    const prompt = events.find((e) => e.kind === 'user_prompt');
    expect(prompt?.kind === 'user_prompt' ? prompt.text : undefined).toBe(
      '你是【前端卡片修复工程师】。\n请核查 worker.roleTitle 展示。',
    );
  });

  it('(d) DB 健康为空（全部 killed=1）或瞬态 SQLITE_BUSY 锁表时绝不回退 discoverFromBrain 复活已杀 worker，且锁解除后下轮自动重试', async () => {
    const root = await makeTempDir('agy-db-lock-');
    const dbPath = path.join(root, 'conversation_summaries.db');
    const nowMs = Date.parse('2026-12-24T04:00:00Z');

    // 1) missing DB
    expect(readAntigravityConversationsDetailed({ dbPath })).toEqual({
      status: 'missing',
      metas: [],
    });

    // 2) 创建含 1 个 alive + 1 个 killed 会话的 DB，同时两者 brain transcript 均新鲜存在
    const db = new DatabaseSync(dbPath);
    createSummariesTable(db, true);
    db.prepare(
      `INSERT INTO conversation_summaries
       (conversation_id, title, agent_name, status, not_fully_idle, last_modified_time, workspace_uris, parent_conversation_id, killed)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      'alive-coord',
      'Alive Coordinator',
      '',
      'CASCADE_RUN_STATUS_RUNNING',
      1,
      agyTimestamp(nowMs - 1_000),
      JSON.stringify([`file://${CWD}`]),
      '',
      0,
    );
    db.prepare(
      `INSERT INTO conversation_summaries
       (conversation_id, title, agent_name, status, not_fully_idle, last_modified_time, workspace_uris, parent_conversation_id, killed)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      'killed-worker',
      'Killed Worker',
      'fix-views',
      'CASCADE_RUN_STATUS_IDLE',
      0,
      agyTimestamp(nowMs - 1_000),
      JSON.stringify([`file://${CWD}`]),
      'alive-coord',
      1,
    );
    db.close();

    await writeTranscript(root, 'alive-coord', [
      {
        step_index: 0,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        status: 'DONE',
        created_at: new Date(nowMs - 1_000).toISOString(),
        content: 'coord start',
      },
    ]);
    await writeTranscript(root, 'killed-worker', [
      {
        step_index: 0,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        status: 'DONE',
        created_at: new Date(nowMs - 1_000).toISOString(),
        content: 'killed worker task',
      },
    ]);

    const batches: LiveFactsBatch[] = [];
    const tailer = new AntigravityLiveTailer({
      antigravityRoot: root,
      dbPath,
      pollIntervalMs: 60_000,
      now: () => nowMs,
    });
    await tailer.start((batch) => batches.push(batch));

    // 首轮仅发现 alive-coord，不复活 killed-worker
    expect(batches.map((b) => b.sessionId)).toEqual(['alive-coord']);

    // 3) 把 alive-coord 也标成 killed=1 → DB 健康但空，仍绝不从 brain/ 复活任何会话
    const killer = new DatabaseSync(dbPath);
    killer.prepare('UPDATE conversation_summaries SET killed = 1 WHERE conversation_id = ?').run('alive-coord');
    killer.close();

    const emptyHealthy = readAntigravityConversationsDetailed({ dbPath });
    expect(emptyHealthy.status).toBe('ok');
    expect(emptyHealthy.metas).toEqual([]);

    batches.length = 0;
    await tailer.pollOnce();
    expect(batches).toEqual([]);
    await tailer.stop();

    // 4) 模拟瞬态 SQLITE_BUSY：先正常读出 alive-coord（建立 lastGoodDbMetas），随后施加 EXCLUSIVE 锁并修改 DB 文件 mtime
    const lockDbPath = path.join(root, 'lock_summaries.db');
    const setupDb = new DatabaseSync(lockDbPath);
    createSummariesTable(setupDb, true);
    setupDb
      .prepare(
        `INSERT INTO conversation_summaries
         (conversation_id, title, agent_name, status, not_fully_idle, last_modified_time, workspace_uris, parent_conversation_id, killed)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0)`,
      )
      .run(
        'alive-coord',
        'Alive Coordinator',
        '',
        'CASCADE_RUN_STATUS_RUNNING',
        1,
        agyTimestamp(nowMs - 1_000),
        JSON.stringify([`file://${CWD}`]),
        '',
      );
    setupDb.close();

    const lockBatches: LiveFactsBatch[] = [];
    const lockTailer = new AntigravityLiveTailer({
      antigravityRoot: root,
      dbPath: lockDbPath,
      pollIntervalMs: 60_000,
      now: () => nowMs,
    });
    await lockTailer.start((batch) => lockBatches.push(batch));
    expect(lockBatches.map((b) => b.sessionId)).toEqual(['alive-coord']);

    // 持 EXCLUSIVE 写锁并更新一条记录，触发 stat gate 变化 + SQLITE_BUSY
    const locker = new DatabaseSync(lockDbPath);
    locker.exec('BEGIN EXCLUSIVE;');
    locker
      .prepare('UPDATE conversation_summaries SET status = ?, not_fully_idle = ? WHERE conversation_id = ?')
      .run('CASCADE_RUN_STATUS_IDLE', 0, 'alive-coord');

    const busyResult = readAntigravityConversationsDetailed({ dbPath: lockDbPath });
    expect(busyResult.status).toBe('error');

    // 瞬态错误下：保留 lastGoodDbMetas（仍不复活 killed-worker），且不缓存签名
    lockBatches.length = 0;
    await lockTailer.pollOnce();
    expect(lockBatches.some((b) => b.sessionId === 'killed-worker')).toBe(false);

    // 释放锁提交修改后，下轮 pollOnce 必须自动重试并观测到 IDLE 状态
    locker.exec('COMMIT;');
    locker.close();

    await lockTailer.pollOnce();
    const idleBatch = lockBatches.find((b) => b.sessionId === 'alive-coord');
    expect(idleBatch?.events.some((e) => e.kind === 'lifecycle' && e.state === 'idle')).toBe(true);
    expect(lockBatches.some((b) => b.sessionId === 'killed-worker')).toBe(false);
    await lockTailer.stop();

    // 5) 首轮即遇 EXCLUSIVE 锁（无 lastGoodDbMetas）时也绝不回退 discoverFromBrain
    const firstLockDbPath = path.join(root, 'first_lock.db');
    const firstSetup = new DatabaseSync(firstLockDbPath);
    createSummariesTable(firstSetup, true);
    firstSetup.close();

    const firstLocker = new DatabaseSync(firstLockDbPath);
    firstLocker.exec('BEGIN EXCLUSIVE;');
    const firstLockBatches: LiveFactsBatch[] = [];
    const firstLockTailer = new AntigravityLiveTailer({
      antigravityRoot: root,
      dbPath: firstLockDbPath,
      pollIntervalMs: 60_000,
      now: () => nowMs,
    });
    try {
      await firstLockTailer.start((batch) => firstLockBatches.push(batch));
      expect(firstLockBatches).toEqual([]);
    } finally {
      firstLocker.exec('ROLLBACK;');
      firstLocker.close();
      await firstLockTailer.stop();
    }
  });

  it('(e) 未传 parentSessionId 时从 Swarm 派单 SYSTEM_MESSAGE 自动推断 parentSessionId 与 workerName（普通消息绝不误判）', async () => {
    const swarmContent = [
      'The following is a <SYSTEM_MESSAGE> not actually sent by the user.',
      '',
      '<SYSTEM_MESSAGE>',
      `[Message] timestamp=2026-12-24T04:00:00Z sender=${PARENT_ID} priority=MESSAGE_PRIORITY_HIGH content=You have just started. Your assignment (recorded on the board as #145 for @fix-agy-orphan-views):`,
      '',
      '请修复 phantom Views top-level tab bug。',
      '</SYSTEM_MESSAGE>',
    ].join('\n');

    expect(extractInferredSwarmParentDetail(swarmContent, 'worker-self')).toEqual({
      parentSessionId: PARENT_ID,
      workerName: 'fix-agy-orphan-views',
      text: '请修复 phantom Views top-level tab bug。',
    });

    // 非 Swarm 样板的普通消息（主控会话收到的回报等）绝不误推断
    const normalMsg = [
      '<SYSTEM_MESSAGE>',
      `[Message] timestamp=2026-12-24T04:01:00Z sender=some-worker priority=MESSAGE_PRIORITY_HIGH content=[done] 已经修好了`,
      '</SYSTEM_MESSAGE>',
    ].join('\n');
    expect(extractInferredSwarmParentDetail(normalMsg, 'coord-self')).toBeUndefined();

    // sender 为 system / user / selfSessionId 时绝不误推断
    const selfMsg = swarmContent.replace(`sender=${PARENT_ID}`, 'sender=worker-self');
    expect(extractInferredSwarmParentDetail(selfMsg, 'worker-self')).toBeUndefined();
    const systemMsg = swarmContent.replace(`sender=${PARENT_ID}`, 'sender=system');
    expect(extractInferredSwarmParentDetail(systemMsg, 'worker-self')).toBeUndefined();
    const userMsg = swarmContent.replace(`sender=${PARENT_ID}`, 'sender=user');
    expect(extractInferredSwarmParentDetail(userMsg, 'worker-self')).toBeUndefined();

    // AntigravityTranscriptParser 未传 parentSessionId 时自动推断
    const parser = new AntigravityTranscriptParser({
      sessionId: 'worker-inferred',
      cwd: CWD,
    });
    const { events } = parser.feed(
      `${JSON.stringify({
        step_index: 0,
        source: 'SYSTEM',
        type: 'SYSTEM_MESSAGE',
        status: 'DONE',
        created_at: '2026-12-24T04:00:00Z',
        content: swarmContent,
      })}\n`,
    );
    expect(parser.detectedParentSessionId).toBe(PARENT_ID);
    expect(parser.detectedWorkerName).toBe('fix-agy-orphan-views');
    const prompt = events.find((e) => e.kind === 'user_prompt');
    expect(prompt?.kind === 'user_prompt' ? prompt.text : undefined).toBe(
      '请修复 phantom Views top-level tab bug。',
    );

    // 主控会话 feeding 非 Swarm 消息时 detectedParentSessionId 保持 undefined
    const coordParser = new AntigravityTranscriptParser({
      sessionId: 'coord-self',
      cwd: CWD,
    });
    const coordRes = coordParser.feed(
      `${JSON.stringify({
        step_index: 0,
        source: 'SYSTEM',
        type: 'SYSTEM_MESSAGE',
        status: 'DONE',
        created_at: '2026-12-24T04:01:00Z',
        content: normalMsg,
      })}\n`,
    );
    expect(coordParser.detectedParentSessionId).toBeUndefined();
    expect(coordRes.events.some((e) => e.kind === 'user_prompt')).toBe(false);
  });

  it('(f) 兜底 cwd 从深层文件路径向上解析至最近 Git 根目录（含 .git 目录与 worktree .git 文件），绝不生成 Views 伪顶层 Tab', async () => {
    const root = await makeTempDir('agy-git-root-');
    const repoDir = path.join(root, 'fake-repo');
    const viewsDir = path.join(repoDir, 'macos', 'Sources', 'AgentPulseNotch', 'Views');
    const viewFile = path.join(viewsDir, 'NotchContentView.swift');
    await mkdir(path.join(repoDir, '.git'), { recursive: true });
    await mkdir(viewsDir, { recursive: true });
    await writeFile(viewFile, 'struct NotchContentView {}\n', 'utf8');

    const wtDir = path.join(root, 'fake-worktree');
    const wtSubDir = path.join(wtDir, 'macos', 'Sources', 'AgentPulseNotch', 'Views');
    const wtViewFile = path.join(wtSubDir, 'BarView.swift');
    await mkdir(wtSubDir, { recursive: true });
    await writeFile(path.join(wtDir, '.git'), 'gitdir: /somewhere/else\n', 'utf8');
    await writeFile(wtViewFile, 'struct BarView {}\n', 'utf8');

    const nowMs = Date.now();
    await writeTranscript(root, 'worker-git-dir', [
      {
        step_index: 0,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: new Date(nowMs - 1_000).toISOString(),
        tool_calls: [{ name: 'read_file', args: { Path: JSON.stringify(viewFile) } }],
      },
      {
        step_index: 1,
        source: 'MODEL',
        type: 'GENERIC',
        status: 'DONE',
        created_at: new Date(nowMs - 500).toISOString(),
        content: 'ok',
      },
    ]);
    await writeTranscript(root, 'worker-git-wt', [
      {
        step_index: 0,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: new Date(nowMs - 1_000).toISOString(),
        tool_calls: [{ name: 'read_file', args: { Path: JSON.stringify(wtViewFile) } }],
      },
      {
        step_index: 1,
        source: 'MODEL',
        type: 'GENERIC',
        status: 'DONE',
        created_at: new Date(nowMs - 500).toISOString(),
        content: 'ok',
      },
    ]);

    const batches: LiveFactsBatch[] = [];
    const tailer = new AntigravityLiveTailer({
      antigravityRoot: root,
      dbPath: path.join(root, 'missing.db'),
      pollIntervalMs: 60_000,
      now: () => nowMs,
    });
    await tailer.start((batch) => batches.push(batch));
    await tailer.stop();

    const dirBatch = batches.find((b) => b.sessionId === 'worker-git-dir');
    const wtBatch = batches.find((b) => b.sessionId === 'worker-git-wt');
    expect(dirBatch?.cwd).toBe(repoDir);
    expect(path.basename(dirBatch?.cwd ?? '')).toBe('fake-repo');
    expect(wtBatch?.cwd).toBe(wtDir);
    expect(path.basename(wtBatch?.cwd ?? '')).toBe('fake-worktree');
  });
});
