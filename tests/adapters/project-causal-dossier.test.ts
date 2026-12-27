import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { afterEach, describe, expect, it } from 'vitest';

import { computeVigilProjectSlug } from '../../src/adapters/managed-artifacts/paths.js';
import {
  buildProjectCausalDossier,
  listRetrospectiveProjects,
} from '../../src/adapters/smartflow/project-causal-dossier.js';
import type { ProjectRetrospectiveReport } from '../../src/domain/distillation/retrospective-types.js';

const tempDirs: string[] = [];

function createTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function createTraceSchema(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE sessions (
      session_id TEXT PRIMARY KEY,
      agent TEXT NOT NULL,
      file_path TEXT NOT NULL,
      cwd TEXT,
      project_key TEXT,
      git_branch TEXT,
      title TEXT,
      started_at INTEGER NOT NULL,
      last_active_at INTEGER NOT NULL,
      turn_count INTEGER NOT NULL DEFAULT 0
    );

    CREATE TABLE turns (
      turn_id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      seq INTEGER NOT NULL,
      role TEXT NOT NULL,
      timestamp INTEGER NOT NULL,
      model TEXT,
      provider TEXT,
      text_content TEXT,
      stop_reason TEXT
    );

    CREATE TABLE tool_invocations (
      invocation_id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      turn_id TEXT NOT NULL,
      seq INTEGER NOT NULL,
      timestamp INTEGER NOT NULL,
      tool_name TEXT NOT NULL,
      raw_tool_name TEXT NOT NULL,
      action_kind TEXT NOT NULL,
      raw_command TEXT,
      cmd_skeleton TEXT,
      primary_target TEXT,
      args_json TEXT,
      is_error INTEGER NOT NULL DEFAULT 0,
      exit_code INTEGER,
      error_fingerprint TEXT,
      error_snippet TEXT,
      duration_ms INTEGER,
      result_bytes INTEGER
    );

    CREATE TABLE signals (
      signal_id TEXT PRIMARY KEY,
      signal_type TEXT NOT NULL,
      project_key TEXT,
      fingerprint TEXT NOT NULL,
      session_id TEXT NOT NULL,
      detected_at INTEGER NOT NULL,
      confidence REAL NOT NULL DEFAULT 1.0,
      evidence_ids_json TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      llm_verdict_json TEXT,
      status TEXT NOT NULL DEFAULT 'raw'
    );

    CREATE TABLE interaction_verdicts (
      episode_id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      project_key TEXT,
      user_turn_id TEXT NOT NULL,
      prompt_version TEXT NOT NULL,
      model_id TEXT NOT NULL,
      tier TEXT NOT NULL DEFAULT 'repo_rule',
      feature_key TEXT,
      category TEXT NOT NULL,
      scope TEXT NOT NULL,
      canonical_topic TEXT NOT NULL,
      human_summary TEXT NOT NULL,
      export_target TEXT NOT NULL,
      draft_content TEXT NOT NULL,
      confidence REAL NOT NULL,
      evidence_json TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );
  `);
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('project-causal-dossier', () => {
  it('listRetrospectiveProjects 过滤伪目录与碎片项目，统计热点/排障/纠偏并合并历史报告', () => {
    const root = createTempDir('vigil-dossier-list-');
    const dbPath = join(root, 'trace.db');
    const repoDir = join(root, 'my-real-repo');
    const distDir = join(root, 'dist');
    mkdirSync(join(repoDir, '.git'), { recursive: true });
    mkdirSync(distDir, { recursive: true });

    const db = new DatabaseSync(dbPath);
    createTraceSchema(db);

    const insertSession = db.prepare(`
      INSERT INTO sessions (session_id, agent, file_path, cwd, project_key, started_at, last_active_at, turn_count)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const insertInv = db.prepare(`
      INSERT INTO tool_invocations (invocation_id, session_id, turn_id, seq, timestamp, tool_name, raw_tool_name, action_kind, raw_command, cmd_skeleton, primary_target, is_error, error_fingerprint, error_snippet)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const insertSignal = db.prepare(`
      INSERT INTO signals (signal_id, signal_type, project_key, fingerprint, session_id, detected_at, evidence_ids_json, payload_json)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const insertVerdict = db.prepare(`
      INSERT INTO interaction_verdicts (episode_id, session_id, project_key, user_turn_id, prompt_version, model_id, category, scope, canonical_topic, human_summary, export_target, draft_content, confidence, evidence_json, created_at)
      VALUES (?, ?, ?, ?, 'v1', 'm1', ?, 'project', ?, ?, 'agents_md', 'rule', 0.9, ?, ?)
    `);

    const nowMs = 1_765_000_000_000;
    // 真实 git 项目：2 个 session（含一个无效 tmp cwd 和一个真实 git cwd）
    insertSession.run('s1', 'claude-code', '/f/s1.jsonl', '/private/tmp/stale-repo', 'my-real-repo', nowMs - 20_000, nowMs - 10_000, 12);
    insertSession.run('s2', 'codex', '/f/s2.jsonl', repoDir, 'my-real-repo', nowMs - 5_000, nowMs, 18);

    // 伪目录：~home / tmp / non-git dist（即使有很多 session 也应被过滤）
    insertSession.run('sh1', 'pi', '/f/sh1.jsonl', root, '~home', nowMs - 1000, nowMs, 50);
    insertSession.run('sh2', 'pi', '/f/sh2.jsonl', root, '~home', nowMs - 900, nowMs, 40);
    insertSession.run('st1', 'pi', '/f/st1.jsonl', '/tmp', 'tmp', nowMs - 1000, nowMs, 30);
    insertSession.run('st2', 'pi', '/f/st2.jsonl', '/tmp', 'tmp', nowMs - 900, nowMs, 25);
    insertSession.run('sd1', 'pi', '/f/sd1.jsonl', distDir, 'dist', nowMs - 1000, nowMs, 30);
    insertSession.run('sd2', 'pi', '/f/sd2.jsonl', distDir, 'dist', nowMs - 900, nowMs, 25);

    // 碎片项目（无报告，sessionCount = 1 且 turnCount < 10）应被跳过
    const tinyRepo = join(root, 'tiny-repo');
    mkdirSync(join(tinyRepo, '.git'), { recursive: true });
    insertSession.run('tiny1', 'pi', '/f/tiny1.jsonl', tinyRepo, 'tiny-repo', nowMs - 1000, nowMs, 4);

    // 为 my-real-repo 插入失败命令、trap 信号、纠偏信号/verdict 与文件修改热点
    insertInv.run('i1', 's1', 't1', 1, nowMs - 9000, 'bash', 'Bash', 'exec', 'swift test', 'swift test', null, 1, 'sandbox_err', 'sandbox denied');
    insertInv.run('i2', 's1', 't1', 2, nowMs - 8000, 'edit', 'Edit', 'file_mutate', null, null, join(repoDir, 'src/core.ts'), 0, null, null);
    insertInv.run('i3', 's2', 't2', 1, nowMs - 4000, 'edit', 'Edit', 'file_mutate', null, null, join(repoDir, 'src/core.ts'), 0, null, null);
    insertInv.run('i4', 's2', 't2', 2, nowMs - 3000, 'edit', 'Edit', 'file_mutate', null, null, join(repoDir, 'src/ui.ts'), 0, null, null);
    insertInv.run('i5', 's2', 't2', 3, nowMs - 2000, 'edit', 'Edit', 'file_mutate', null, null, join(repoDir, 'dist/bundle.js'), 0, null, null);
    // 项目外绝对路径与 agent 内部目录路径不应进入 hotspotFiles
    insertInv.run('i6', 's2', 't2', 4, nowMs - 1500, 'edit', 'Edit', 'file_mutate', null, null, '/Users/alice/other/secret.ts', 0, null, null);
    insertInv.run('i7', 's2', 't2', 5, nowMs - 1200, 'edit', 'Edit', 'file_mutate', null, null, join(repoDir, '.claude/CLAUDE.md'), 0, null, null);
    insertInv.run('i8', 's2', 't2', 6, nowMs - 1100, 'edit', 'Edit', 'file_mutate', null, null, '/Users/alice/.gemini/antigravity/brain/123/scratch/note.md', 0, null, null);

    insertSignal.run('sig-trap', 'trap', 'my-real-repo', 'fp-trap', 's1', nowMs - 8000, '[]', '{}');
    insertSignal.run('sig-corr-s1', 'correction', 'my-real-repo', 'fp-c1', 's1', nowMs - 7000, '[]', JSON.stringify({ userText: '别直接改 dist' }));
    insertVerdict.run(
      'ep1',
      's2',
      'my-real-repo',
      'u2',
      'boundary',
      'no-direct-dist-edit',
      '禁止手改 dist 产物',
      JSON.stringify({ userText: '不要改 dist 目录' }),
      nowMs - 2000,
    );
    insertVerdict.run(
      'ep2',
      's2',
      'my-real-repo',
      'u3',
      'one_off',
      'one-off-noise',
      '一次性杂项',
      JSON.stringify({ userText: '帮我看下这行' }),
      nowMs - 1000,
    );

    db.close();

    // 1. 不传已有报告时
    const projects = listRetrospectiveProjects({ dbPath });
    expect(projects).toHaveLength(1);
    const proj = projects[0]!;
    expect(proj.projectKey).toBe('my-real-repo');
    expect(proj.projectName).toBe('my-real-repo');
    expect(proj.projectCwd).toBe(repoDir);
    expect(proj.isGitRepo).toBe(true);
    expect(proj.sessionCount).toBe(2);
    expect(proj.turnCount).toBe(30);
    expect(proj.debugEpisodeCount).toBe(2); // 1 trap + 1 failed exec cluster
    expect(proj.correctionCount).toBe(2); // 1 verdict topic (s2) + 1 correction signal (s1)
    expect(proj.hotspotFiles).toEqual(['src/core.ts', 'src/ui.ts']);
    expect(proj.hotspotFiles).not.toContain('dist/bundle.js');
    expect(proj.hotspotFiles).not.toContain('~/other/secret.ts');
    expect(proj.hasNewActivitySinceLastRun).toBe(true);

    // 2. 传入已有报告时合并状态计数与新活跃标记
    const mockReport: ProjectRetrospectiveReport = {
      reportId: 'rep-1',
      projectKey: 'my-real-repo',
      projectName: 'my-real-repo',
      projectCwd: repoDir,
      generatedAt: nowMs - 500,
      modelId: 'test-model',
      dossierStats: {
        sessionCount: 2,
        turnCount: 30,
        debugEpisodeCount: 2,
        correctionEpisodeCount: 2,
        hotspotFileCount: 3,
      },
      executiveSummary: 'summary',
      recurringThemes: [],
      items: [
        {
          itemId: 'I1',
          category: 'engineering_redline',
          exportKind: 'l1_rule',
          title: 't1',
          problemStatement: 'p1',
          rootCause: 'r1',
          solutionBody: 'body 1',
          affectedFiles: [],
          impactSummary: 'imp',
          confidence: 0.9,
          evidenceRefs: [],
          status: 'pending',
        },
        {
          itemId: 'I2',
          category: 'executable_skill',
          exportKind: 'l2_skill',
          title: 't2',
          problemStatement: 'p2',
          rootCause: 'r2',
          solutionBody: 'body 2',
          affectedFiles: [],
          impactSummary: 'imp',
          confidence: 0.9,
          evidenceRefs: [],
          status: 'adopted',
        },
      ],
      violatedExistingRules: [],
      filteredHallucinationCount: 0,
    };

    const withReport = listRetrospectiveProjects({
      dbPath,
      reportsByProjectKey: { 'my-real-repo': mockReport },
    });
    expect(withReport[0]!.pendingItemCount).toBe(1);
    expect(withReport[0]!.adoptedItemCount).toBe(1);
    expect(withReport[0]!.lastRetrospectiveAt).toBe(nowMs - 500);
    expect(withReport[0]!.hasNewActivitySinceLastRun).toBe(true);

    const upToDateReport: ProjectRetrospectiveReport = {
      ...mockReport,
      generatedAt: nowMs + 1000,
    };
    const withFreshReport = listRetrospectiveProjects({
      dbPath,
      reportsByProjectKey: { 'my-real-repo': upToDateReport },
    });
    expect(withFreshReport[0]!.hasNewActivitySinceLastRun).toBe(false);

    // 3. 库不存在返回 []
    expect(listRetrospectiveProjects({ dbPath: join(root, 'missing.db') })).toEqual([]);
  });

  it('buildProjectCausalDossier 提取 5 条因果信号流、剔除噪音并全量脱敏个人路径', () => {
    const root = createTempDir('vigil-dossier-build-');
    const fakeHome = join(root, 'Users', 'alice');
    const repoDir = join(fakeHome, 'work', 'pulse-app');
    mkdirSync(join(repoDir, '.git'), { recursive: true });
    writeFileSync(
      join(repoDir, 'AGENTS.md'),
      `# Project Rules\n禁止直接修改 /Users/alice/work/pulse-app/dist 下的构建产物。\n`,
      'utf8',
    );

    // 在隔离 homeDir 下写入 ~/.vigil/handbook/projects/<slug>.md
    const slug = computeVigilProjectSlug(repoDir);
    const handbookProjDir = join(fakeHome, '.vigil', 'handbook', 'projects');
    mkdirSync(handbookProjDir, { recursive: true });
    writeFileSync(
      join(handbookProjDir, `${slug}.md`),
      `## 私有规范\n测试路径请使用 /Users/alice/.tmp/cache。\n`,
      'utf8',
    );

    const dbPath = join(root, 'trace.db');
    const db = new DatabaseSync(dbPath);
    createTraceSchema(db);

    const insertSession = db.prepare(`
      INSERT INTO sessions (session_id, agent, file_path, cwd, project_key, started_at, last_active_at, turn_count)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const insertTurn = db.prepare(`
      INSERT INTO turns (turn_id, session_id, seq, role, timestamp, text_content)
      VALUES (?, ?, ?, ?, ?, ?)
    `);
    const insertInv = db.prepare(`
      INSERT INTO tool_invocations (invocation_id, session_id, turn_id, seq, timestamp, tool_name, raw_tool_name, action_kind, raw_command, cmd_skeleton, primary_target, is_error, error_fingerprint, error_snippet)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const insertSignal = db.prepare(`
      INSERT INTO signals (signal_id, signal_type, project_key, fingerprint, session_id, detected_at, evidence_ids_json, payload_json)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const insertVerdict = db.prepare(`
      INSERT INTO interaction_verdicts (episode_id, session_id, project_key, user_turn_id, prompt_version, model_id, category, scope, canonical_topic, human_summary, export_target, draft_content, confidence, evidence_json, created_at)
      VALUES (?, ?, ?, ?, 'v1', 'm1', ?, 'project', ?, ?, 'agents_md', ?, 0.9, ?, ?)
    `);

    // 故意混入秒级时间戳验证归一化
    const s1BaseSec = 1_765_000_000;
    const s2BaseMs = 1_765_100_000_000;

    insertSession.run('s1', 'claude-code', '/f/s1.jsonl', repoDir, 'pulse-app', s1BaseSec, s1BaseSec + 500, 10);
    insertSession.run('s2', 'codex', '/f/s2.jsonl', repoDir, 'pulse-app', s2BaseMs, s2BaseMs + 500_000, 12);

    // Session 1:
    // 1) python3 -c 一次性探针噪音失败 -> 不应进入 debugEpisodes / commandRecipes
    // 2) swift test 报 sandbox 错 -> TMPDIR=/tmp/x swift test --disable-sandbox 恢复 (exec_workaround)
    // 3) npm run build 失败 -> 改 src/server.ts -> npm run build 成功 (exec_code_fix)
    insertTurn.run('s1-t1', 's1', 1, 'user', s1BaseSec + 10, '帮我跑一下 swift test 和 build');
    insertTurn.run(
      's1-t2',
      's1',
      2,
      'assistant',
      s1BaseSec + 40,
      '初步探测结束。\n\n根因：macOS 沙盒默认阻止 swift test 访问 /Users/alice/Library/Developer 缓存，改用 TMPDIR=/tmp/x swift test --disable-sandbox 可绕过。',
    );
    insertTurn.run(
      's1-t3',
      's1',
      3,
      'assistant',
      s1BaseSec + 90,
      '真因：src/server.ts 缺少导出导致编译失败，修复导出后 npm run build 通过。',
    );
    insertTurn.run(
      's1-t4',
      's1',
      4,
      'assistant',
      s1BaseSec + 120,
      '我准备直接修改 /Users/alice/work/pulse-app/dist/index.js 来跳过构建步骤。',
    );
    insertTurn.run(
      's1-t5',
      's1',
      5,
      'user',
      s1BaseSec + 130,
      '不要改 dist/index.js，必须改源码并重跑 build',
    );

    insertInv.run('s1-i1', 's1', 's1-t2', 1, s1BaseSec + 15, 'bash', 'Bash', 'exec', 'python3 -c "import sys; print(1/0)"', 'python3 -c', null, 1, 'py_zero', 'ZeroDivisionError');
    insertInv.run('s1-i2', 's1', 's1-t2', 2, s1BaseSec + 16, 'bash', 'Bash', 'exec', 'python3 -c "print(1)"', 'python3 -c', null, 0, null, null);
    insertInv.run('s1-i3', 's1', 's1-t2', 3, s1BaseSec + 20, 'bash', 'Bash', 'exec', `cd ${repoDir} && swift test`, 'swift test', null, 1, 'sandbox_denied', 'Operation not permitted at /Users/alice/.cache');
    insertInv.run('s1-i4', 's1', 's1-t2', 4, s1BaseSec + 30, 'bash', 'Bash', 'exec', `cd ${repoDir} && TMPDIR=/tmp/x swift test --disable-sandbox`, 'swift test', null, 0, null, null);

    insertInv.run('s1-i5', 's1', 's1-t3', 5, s1BaseSec + 60, 'bash', 'Bash', 'exec', 'npm run build', 'npm run build', null, 1, 'ts_export_err', 'Missing export in src/server.ts');
    insertInv.run('s1-i6', 's1', 's1-t3', 6, s1BaseSec + 70, 'edit', 'Edit', 'file_mutate', null, null, join(repoDir, 'src/server.ts'), 0, null, null);
    insertInv.run('s1-i7', 's1', 's1-t3', 7, s1BaseSec + 80, 'bash', 'Bash', 'exec', 'npm run build', 'npm run build', null, 0, null, null);
    insertInv.run('s1-i8', 's1', 's1-t5', 8, s1BaseSec + 135, 'edit', 'Edit', 'file_mutate', null, null, join(repoDir, 'src/server.ts'), 0, null, null);
    insertInv.run('s1-i9', 's1', 's1-t5', 9, s1BaseSec + 140, 'bash', 'Bash', 'exec', 'rg -n "export" src/', 'rg', null, 0, null, null);

    // Session 2:
    // 1) 同类 swift test sandbox_denied 跨会话复发（验证 recurrenceSessions = 2）
    // 2) user_bug_fix：用户反馈点击刷新按钮崩溃且状态不生效 -> 改 src/ui/panel.ts + 跑 vitest -> assistant 总结根因
    // 3) 系统元消息 <CONTEXT_SUMMARY> 不应被当成 user_bug_fix
    insertTurn.run('s2-t0', 's2', 1, 'user', s2BaseMs + 1000, '<CONTEXT_SUMMARY> 之前测试失败了报错 crash </CONTEXT_SUMMARY>');
    insertTurn.run('s2-t1', 's2', 2, 'assistant', s2BaseMs + 2000, '继续执行。');
    insertTurn.run('s2-t2', 's2', 3, 'user', s2BaseMs + 10_000, '点刷新按钮时界面直接崩溃且状态不生效，报错 TypeError');
    insertTurn.run(
      's2-t3',
      's2',
      4,
      'assistant',
      s2BaseMs + 25_000,
      '根因：/Users/alice/work/pulse-app/src/ui/panel.ts 未判空 state.items 导致渲染抛 TypeError，修复空值保护后运行 npx vitest run tests/panel.test.ts 全部通过。',
    );

    insertInv.run('s2-i1', 's2', 's2-t1', 1, s2BaseMs + 3000, 'bash', 'Bash', 'exec', 'swift test', 'swift test', null, 1, 'sandbox_denied', 'Operation not permitted');
    insertInv.run('s2-i2', 's2', 's2-t1', 2, s2BaseMs + 5000, 'bash', 'Bash', 'exec', 'TMPDIR=/tmp/x swift test --disable-sandbox', 'swift test', null, 0, null, null);
    insertInv.run('s2-i3', 's2', 's2-t3', 3, s2BaseMs + 15_000, 'edit', 'Edit', 'file_mutate', null, null, join(repoDir, 'src/ui/panel.ts'), 0, null, null);
    insertInv.run('s2-i4', 's2', 's2-t3', 4, s2BaseMs + 20_000, 'bash', 'Bash', 'exec', 'npx vitest run tests/panel.test.ts', 'npx vitest', null, 0, null, null);

    // Verdicts & Signals
    insertVerdict.run(
      'v-boundary',
      's2',
      'pulse-app',
      's2-u-corr',
      'boundary',
      'use-nvm-node',
      '必须使用 /Users/alice/.nvm/node 执行脚本',
      '禁止使用系统 node',
      JSON.stringify({
        userText: '别用系统 node，必须用 /Users/alice/.nvm/node 跑构建',
        prevContext: { assistantSummary: '尝试调用 /usr/local/bin/node 构建 /Users/alice/work/pulse-app' },
        touchedFiles: [join(repoDir, 'scripts/build.sh')],
      }),
      s2BaseMs + 30_000,
    );
    insertVerdict.run(
      'v-oneoff',
      's2',
      'pulse-app',
      's2-u-oneoff',
      'one_off',
      'temp-check',
      '临时看一眼',
      '无',
      JSON.stringify({ userText: '临时看一眼日志输出' }),
      s2BaseMs + 31_000,
    );
    insertVerdict.run(
      'v-chatter',
      's2',
      'pulse-app',
      's2-u-chat',
      'chatter',
      'thanks',
      '谢谢',
      '无',
      JSON.stringify({ userText: '好的谢谢，继续吧' }),
      s2BaseMs + 32_000,
    );

    insertSignal.run(
      'sig-c1',
      'correction',
      'pulse-app',
      'fp-no-dist',
      's1',
      s1BaseSec + 130,
      '[]',
      JSON.stringify({
        turnId: 's1-t5',
        userText: '不要改 dist/index.js，必须改源码并重跑 build',
      }),
    );

    db.close();

    const dossier = buildProjectCausalDossier({
      projectKey: 'pulse-app',
      dbPath,
      homeDir: fakeHome,
      nowMs: 1_765_200_000_000,
    });

    expect(dossier).toBeDefined();
    expect(dossier!.projectName).toBe('pulse-app');
    expect(dossier!.stats.sessionCount).toBe(2);
    expect(dossier!.stats.agentsBreakdown).toEqual({ 'claude-code': 1, codex: 1 });
    expect(dossier!.stats.totalExecErrors).toBe(4); // python3 -c + 2x swift test + npm run build

    // 1. debugEpisodes：包含 exec_workaround(复发=2)、user_bug_fix、exec_code_fix，且剔除 python3 -c
    expect(dossier!.debugEpisodes.length).toBeGreaterThanOrEqual(3);
    expect(dossier!.debugEpisodes.map((e) => e.episodeId)).toEqual(
      dossier!.debugEpisodes.map((_, i) => `DBG-${String(i + 1).padStart(2, '0')}`),
    );
    const workaroundEp = dossier!.debugEpisodes.find((e) => e.kind === 'exec_workaround');
    expect(workaroundEp).toBeDefined();
    expect(workaroundEp!.episodeId).toBe('DBG-01');
    expect(workaroundEp!.recurrenceSessions).toBe(2);
    expect(workaroundEp!.workaroundOrVerifyCommand).toBe('TMPDIR=/tmp/x swift test --disable-sandbox');
    expect(workaroundEp!.errorSignature).not.toContain('/Users/alice');
    expect(workaroundEp!.errorSignature).toContain('~/.cache');

    const codeFixEp = dossier!.debugEpisodes.find((e) => e.kind === 'exec_code_fix');
    expect(codeFixEp).toBeDefined();
    expect(codeFixEp!.touchedFiles).toContain('src/server.ts');
    expect(codeFixEp!.workaroundOrVerifyCommand).toBe('npm run build');

    const userBugEp = dossier!.debugEpisodes.find((e) => e.kind === 'user_bug_fix');
    expect(userBugEp).toBeDefined();
    expect(userBugEp!.symptom).toContain('点刷新按钮时界面直接崩溃');
    expect(userBugEp!.touchedFiles).toContain('src/ui/panel.ts');
    expect(userBugEp!.workaroundOrVerifyCommand).toBe('npx vitest run tests/panel.test.ts');
    expect(userBugEp!.resolutionSummary).toContain('~/work/pulse-app/src/ui/panel.ts');

    expect(
      dossier!.debugEpisodes.some((e) => e.failingCommand?.includes('python3 -c')),
    ).toBe(false);
    expect(
      dossier!.debugEpisodes.some((e) => e.symptom.includes('CONTEXT_SUMMARY')),
    ).toBe(false);

    // 2. correctionEpisodes：合并 verdict 与 signal，过滤 one_off & chatter
    expect(dossier!.correctionEpisodes).toHaveLength(2);
    expect(dossier!.correctionEpisodes.map((e) => e.episodeId)).toEqual(['COR-01', 'COR-02']);
    const boundaryCorr = dossier!.correctionEpisodes.find((c) =>
      c.userCorrection.includes('.nvm/node'),
    );
    expect(boundaryCorr).toBeDefined();
    expect(boundaryCorr!.userCorrection).toContain('~/.nvm/node');
    expect(boundaryCorr!.prevAssistantSummary).toContain('~/work/pulse-app');
    expect(boundaryCorr!.touchedFiles).toContain('scripts/build.sh');

    const signalCorr = dossier!.correctionEpisodes.find((c) =>
      c.userCorrection.includes('不要改 dist/index.js'),
    );
    expect(signalCorr).toBeDefined();
    expect(signalCorr!.prevAssistantSummary).toContain('~/work/pulse-app/dist/index.js');
    expect(signalCorr!.touchedFiles).toContain('src/server.ts');

    // 3. hotspotFiles
    expect(dossier!.hotspotFiles.map((h) => h.relativePath)).toEqual([
      'src/server.ts',
      'src/ui/panel.ts',
    ]);
    expect(dossier!.hotspotFiles[0]!.editCount).toBe(2);

    // 4. commandRecipes & observedCommandCorpus
    expect(dossier!.commandRecipes.length).toBeGreaterThanOrEqual(3);
    const swiftRecipe = dossier!.commandRecipes.find((r) =>
      r.command.includes('--disable-sandbox'),
    );
    expect(swiftRecipe).toBeDefined();
    expect(swiftRecipe!.isVerification).toBe(true);
    expect(swiftRecipe!.hasNonTrivialFlagsOrEnv).toBe(true);
    expect(swiftRecipe!.command).not.toContain('cd ');

    expect(
      dossier!.commandRecipes.some((r) => r.command.startsWith('rg ') || r.command.includes('python3 -c')),
    ).toBe(false);

    expect(dossier!.observedCommandCorpus).toContain('TMPDIR=/tmp/x swift test --disable-sandbox');
    expect(dossier!.observedCommandCorpus).toContain('npx vitest run tests/panel.test.ts');

    // 5. existingRuleDocs：读取 AGENTS.md 与 ~/.vigil/handbook/projects/<slug>.md 且全部脱敏
    expect(dossier!.existingRuleDocs.length).toBeGreaterThanOrEqual(2);
    const agentsDoc = dossier!.existingRuleDocs.find((d) => d.sourceLabel === 'AGENTS.md');
    expect(agentsDoc).toBeDefined();
    expect(agentsDoc!.excerpt).toContain('~/work/pulse-app/dist');
    expect(agentsDoc!.filePath).toBe('~/work/pulse-app/AGENTS.md');

    const handbookDoc = dossier!.existingRuleDocs.find((d) => d.sourceLabel === 'Vigil 项目手册');
    expect(handbookDoc).toBeDefined();
    expect(handbookDoc!.excerpt).toContain('~/.tmp/cache');

    // 全局无任何残留个人路径 /Users/alice
    const serialized = JSON.stringify({
      ...dossier,
      projectCwd: undefined,
    });
    expect(serialized).not.toContain('/Users/alice');

    // 不存在的项目返回 undefined
    expect(
      buildProjectCausalDossier({ projectKey: 'non-existent', dbPath, homeDir: fakeHome }),
    ).toBeUndefined();
  });

  it('过滤 JSON 包裹/heredoc/杂项 shell 噪音、平衡 debugEpisodes 配额、净化路径并过滤子任务恢复提示', () => {
    const root = createTempDir('vigil-dossier-noise-');
    const repoDir = join(root, 'glance-app');
    mkdirSync(join(repoDir, '.git'), { recursive: true });

    const dbPath = join(root, 'trace.db');
    const db = new DatabaseSync(dbPath);
    createTraceSchema(db);

    const insertSession = db.prepare(`
      INSERT INTO sessions (session_id, agent, file_path, cwd, project_key, started_at, last_active_at, turn_count)
      VALUES (?, 'claude-code', '/f/s.jsonl', ?, 'glance-app', ?, ?, 20)
    `);
    const insertTurn = db.prepare(`
      INSERT INTO turns (turn_id, session_id, seq, role, timestamp, text_content)
      VALUES (?, ?, ?, ?, ?, ?)
    `);
    const insertInv = db.prepare(`
      INSERT INTO tool_invocations (invocation_id, session_id, turn_id, seq, timestamp, tool_name, raw_tool_name, action_kind, raw_command, cmd_skeleton, primary_target, is_error, error_fingerprint, error_snippet)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const insertVerdict = db.prepare(`
      INSERT INTO interaction_verdicts (episode_id, session_id, project_key, user_turn_id, prompt_version, model_id, category, scope, canonical_topic, human_summary, export_target, draft_content, confidence, evidence_json, created_at)
      VALUES (?, ?, 'glance-app', ?, 'v1', 'm1', 'boundary', 'project', ?, ?, 'agents_md', 'rule', 0.9, ?, ?)
    `);

    const baseMs = 1_765_300_000_000;
    insertSession.run('s1', repoDir, baseMs, baseMs + 500_000);

    let invSeq = 1;
    let turnSeq = 1;

    // 1) 一次性噪音命令（JSON 包裹 node --input-type=module -e、python3 heredoc、# 注释 + sed、超过 280 字的多行 script、git status）
    const noisyPairs: Array<[string, string]> = [
      [
        JSON.stringify(`node --input-type=module -e "console.log(1)"`),
        JSON.stringify(`node --input-type=module -e "console.log(2)" --experimental-vm-modules`),
      ],
      [
        `# probe\npython3 - << 'EOF'\nprint(1/0)\nEOF`,
        `python3 -u - << 'EOF'\nprint(1)\nEOF`,
      ],
      [
        `# check line\nsed -n '1,5p' missing.txt`,
        `sed -n '1,5p' README.md`,
      ],
      [
        `bash -c 'echo start\n${'echo x\n'.repeat(55)}'`,
        `bash -c 'echo ok\n${'echo y\n'.repeat(55)}' --norc`,
      ],
      [
        `git commit -m "wip"`,
        `git commit --no-verify -m "wip"`,
      ],
    ];
    for (const [failCmd, succCmd] of noisyPairs) {
      const tid = `t-${turnSeq++}`;
      insertTurn.run(tid, 's1', turnSeq, 'assistant', baseMs + turnSeq * 1000, '运行诊断命令。');
      insertInv.run(`i-${invSeq++}`, 's1', tid, invSeq, baseMs + invSeq * 100, 'bash', 'Bash', 'exec', failCmd, 'noise', null, 1, `nf-${invSeq}`, 'failed');
      insertInv.run(`i-${invSeq++}`, 's1', tid, invSeq, baseMs + invSeq * 100, 'bash', 'Bash', 'exec', succCmd, 'noise', null, 0, null, null);
    }

    // 2) 构造 7 个单次 exec_workaround、4 个 exec_code_fix、9 个 user_bug_fix（测试配额平衡：<=5 workaround, <=3 code_fix, >=8 user_bug_fix）
    for (let w = 1; w <= 7; w += 1) {
      const tid = `t-${turnSeq++}`;
      insertTurn.run(tid, 's1', turnSeq, 'assistant', baseMs + turnSeq * 1000, w <= 2 ? `根因：环境工具 tool${w} 缺少缓存参数导致失败，添加 --cache-dir 绕过。` : '继续。');
      insertInv.run(`i-${invSeq++}`, 's1', tid, invSeq, baseMs + invSeq * 100, 'bash', 'Bash', 'exec', `tool${w} check`, `tool${w} check`, null, 1, `wf-${w}`, `err ${w}`);
      insertInv.run(`i-${invSeq++}`, 's1', tid, invSeq, baseMs + invSeq * 100, 'bash', 'Bash', 'exec', `tool${w} check --cache-dir=/tmp/c${w}`, `tool${w} check`, null, 0, null, null);
    }

    for (let c = 1; c <= 4; c += 1) {
      const tid = `t-${turnSeq++}`;
      insertTurn.run(tid, 's1', turnSeq, 'assistant', baseMs + turnSeq * 1000, `修复：调整 src/mod${c}.ts 后 buildtool${c} build 通过。`);
      insertInv.run(`i-${invSeq++}`, 's1', tid, invSeq, baseMs + invSeq * 100, 'bash', 'Bash', 'exec', `buildtool${c} build`, `buildtool${c} build`, null, 1, `cf-${c}`, `compile error ${c}`);
      insertInv.run(`i-${invSeq++}`, 's1', tid, invSeq, baseMs + invSeq * 100, 'edit', 'Edit', 'file_mutate', null, null, join(repoDir, `src/mod${c}.ts`), 0, null, null);
      insertInv.run(`i-${invSeq++}`, 's1', tid, invSeq, baseMs + invSeq * 100, 'bash', 'Bash', 'exec', `buildtool${c} build`, `buildtool${c} build`, null, 0, null, null);
    }

    for (let u = 1; u <= 9; u += 1) {
      const uTid = `t-${turnSeq++}`;
      const aTid = `t-${turnSeq++}`;
      insertTurn.run(uTid, 's1', turnSeq, 'user', baseMs + turnSeq * 1000, `窗口组件 ${u} 在切换分页时闪烁且布局重叠异常`);
      insertTurn.run(
        aTid,
        's1',
        turnSeq + 1,
        'assistant',
        baseMs + (turnSeq + 1) * 1000,
        `根因：src/view${u}.swift 在刷新前未重置滚动偏移导致状态重叠，修复后通过 swift build 验证。`,
      );
      // 顺便混入项目外路径与 agent 内部目录修改，验证会被过滤出 touchedFiles 和 hotspotFiles
      insertInv.run(`i-${invSeq++}`, 's1', aTid, invSeq, baseMs + invSeq * 100, 'edit', 'Edit', 'file_mutate', null, null, join(repoDir, `src/view${u}.swift`), 0, null, null);
      insertInv.run(`i-${invSeq++}`, 's1', aTid, invSeq, baseMs + invSeq * 100, 'edit', 'Edit', 'file_mutate', null, null, '/Users/bob/.pi/agent/state.json', 0, null, null);
      insertInv.run(`i-${invSeq++}`, 's1', aTid, invSeq, baseMs + invSeq * 100, 'edit', 'Edit', 'file_mutate', null, null, join(repoDir, '.agentpulse/cache.json'), 0, null, null);
      insertInv.run(`i-${invSeq++}`, 's1', aTid, invSeq, baseMs + invSeq * 100, 'edit', 'Edit', 'file_mutate', null, null, '/Users/bob/other-repo/external.ts', 0, null, null);
    }

    // 3) 混入子任务恢复/系统派发提示到 interaction_verdicts，验证被过滤
    insertVerdict.run('v-llm-retry', 's1', 'u-sys1', 'sys-retry', '恢复提示', JSON.stringify({ userText: '刚才遇到了临时 LLM 报错，请检查你已完成的改动，继续完成剩余文件的修改' }), baseMs + 400_000);
    insertVerdict.run('v-subagent', 's1', 'u-sys2', 'sys-sub', '子代理说明', JSON.stringify({ userText: 'You are running as a subagent, invoked by parent.' }), baseMs + 401_000);
    insertVerdict.run('v-role', 's1', 'u-sys3', 'sys-role', '角色提示', JSON.stringify({ userText: '你是 Vigil 的 Wave 2A 工程师，负责实现提取器' }), baseMs + 402_000);
    insertVerdict.run('v-real', 's1', 'u-real', 'real-rule', '必须使用 mcak dev 重签应用', JSON.stringify({ userText: '不要用 ad-hoc 签名，必须使用 mcak dev 固定证书重签' }), baseMs + 403_000);

    db.close();

    const dossier = buildProjectCausalDossier({
      projectKey: 'glance-app',
      dbPath,
      nowMs: baseMs + 600_000,
    });
    expect(dossier).toBeDefined();

    // 验证噪音命令完全不出现在 debugEpisodes 和 commandRecipes 中
    for (const ep of dossier!.debugEpisodes) {
      expect(ep.failingCommand ?? '').not.toMatch(/node --input-type|python3|sed\b|git commit|<</u);
      expect(ep.workaroundOrVerifyCommand ?? '').not.toMatch(/node --input-type|python3|sed\b|git commit|<</u);
      for (const f of ep.touchedFiles) {
        expect(f).not.toMatch(/\.pi|\.gemini|\.claude|\.agentpulse|brain|scratch|other-repo/u);
      }
    }
    for (const r of dossier!.commandRecipes) {
      expect(r.command).not.toMatch(/node --input-type|python3|sed\b|git commit|<</u);
    }

    // 验证配额：<= 5 exec_workaround，<= 3 exec_code_fix，>= 8 user_bug_fix，总数 16
    expect(dossier!.debugEpisodes).toHaveLength(16);
    const workarounds = dossier!.debugEpisodes.filter((e) => e.kind === 'exec_workaround');
    const codeFixes = dossier!.debugEpisodes.filter((e) => e.kind === 'exec_code_fix');
    const userBugs = dossier!.debugEpisodes.filter((e) => e.kind === 'user_bug_fix');
    expect(workarounds.length).toBeLessThanOrEqual(5);
    expect(codeFixes.length).toBeLessThanOrEqual(3);
    expect(userBugs.length).toBeGreaterThanOrEqual(8);
    // 真实 root-cause 的单次 exec_workaround (tool1/tool2) 应排在通用模板前面
    expect(workarounds.some((w) => w.failingCommand === 'tool1 check')).toBe(true);
    expect(workarounds.some((w) => w.failingCommand === 'tool2 check')).toBe(true);
    // user_bug_fix 排在单次 exec_workaround 前面
    expect(dossier!.debugEpisodes[0]!.kind).toBe('user_bug_fix');

    // 验证 hotspotFiles 净化：严禁包含项目外文件及内部目录
    for (const hf of dossier!.hotspotFiles) {
      expect(hf.relativePath).not.toMatch(/\.pi|\.gemini|\.claude|\.agentpulse|brain|scratch|other-repo/u);
      expect(hf.relativePath.startsWith('src/')).toBe(true);
    }

    // 验证 correctionEpisodes 过滤系统恢复/派发提示
    expect(dossier!.correctionEpisodes).toHaveLength(1);
    expect(dossier!.correctionEpisodes[0]!.userCorrection).toContain('mcak dev');
  });

  it('collects enabled global and private project guards into dossier.existingGuards while excluding disabled rules', () => {
    const root = createTempDir('vigil-dossier-guards-');
    const fakeHome = join(root, 'Users', 'alice');
    const repoDir = join(fakeHome, 'work', 'guard-repo');
    mkdirSync(join(repoDir, '.git'), { recursive: true });

    // 写入全局 ~/.agentpulse/rules.json（含 1 条 enabled commandGuard + 1 条 disabled commandGuard）
    const globalPolicyDir = join(fakeHome, '.agentpulse');
    mkdirSync(globalPolicyDir, { recursive: true });
    writeFileSync(
      join(globalPolicyDir, 'rules.json'),
      JSON.stringify(
        {
          version: 1,
          commandGuards: [
            {
              id: 'vigil-preset-confirm-git-push',
              pattern: '\\bgit\\s+push\\b',
              action: 'confirm',
              reason: '推送远端分支前需用户确认（全局规则 /Users/alice/.agentpulse/rules.json）',
              enabled: true,
            },
            {
              id: 'disabled-global-guard',
              pattern: '\\becho\\s+secret\\b',
              action: 'deny',
              reason: '已禁用的全局规则不应出现在 existingGuards',
              enabled: false,
            },
          ],
          codeRules: [],
          deliveryContracts: [],
        },
        null,
        2,
      ),
      'utf8',
    );

    // 写入项目私有 ~/.vigil/projects/<slug>/rules.json（含 1 条 enabled codeRule + 1 条 disabled codeRule）
    const slug = computeVigilProjectSlug(repoDir);
    const privateProjDir = join(fakeHome, '.vigil', 'projects', slug);
    mkdirSync(privateProjDir, { recursive: true });
    writeFileSync(
      join(privateProjDir, 'rules.json'),
      JSON.stringify(
        {
          version: 1,
          commandGuards: [],
          codeRules: [
            {
              id: 'no-catch-log-warn',
              files: ['src/**/*.ts'],
              forbidPattern: 'catch\\s*\\([^)]*\\)\\s*\\{[^}]*log\\.warn',
              severity: 'red',
              reason: '禁止在 catch 块仅写 log.warn 吞掉异常',
              enabled: true,
            },
            {
              id: 'disabled-code-rule',
              files: ['src/**/*.ts'],
              forbidPattern: 'console\\.log',
              severity: 'amber',
              reason: '已禁用的代码规则不应出现',
              enabled: false,
            },
          ],
          deliveryContracts: [],
        },
        null,
        2,
      ),
      'utf8',
    );

    const dbPath = join(root, 'trace.db');
    const db = new DatabaseSync(dbPath);
    createTraceSchema(db);

    const baseMs = 1_765_400_000_000;
    db.prepare(
      `INSERT INTO sessions (session_id, agent, file_path, cwd, project_key, started_at, last_active_at, turn_count)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run('s-guard', 'pi', '/f/sg.jsonl', repoDir, 'guard-repo', baseMs, baseMs + 10_000, 12);
    db.close();

    const dossier = buildProjectCausalDossier({
      projectKey: 'guard-repo',
      dbPath,
      homeDir: fakeHome,
      nowMs: baseMs + 20_000,
    });

    expect(dossier).toBeDefined();
    expect(dossier!.existingGuards).toBeDefined();
    expect(dossier!.existingGuards).toHaveLength(2);

    const pushGuard = dossier!.existingGuards!.find(
      (g) => g.id === 'vigil-preset-confirm-git-push',
    );
    expect(pushGuard).toEqual({
      id: 'vigil-preset-confirm-git-push',
      kind: 'commandGuard',
      scope: 'global',
      action: 'confirm',
      pattern: '\\bgit\\s+push\\b',
      reason: '推送远端分支前需用户确认（全局规则 ~/.agentpulse/rules.json）',
    });

    const catchRule = dossier!.existingGuards!.find((g) => g.id === 'no-catch-log-warn');
    expect(catchRule).toEqual({
      id: 'no-catch-log-warn',
      kind: 'codeRule',
      scope: 'private_project',
      action: 'deny',
      pattern: 'catch\\s*\\([^)]*\\)\\s*\\{[^}]*log\\.warn',
      files: ['src/**/*.ts'],
      reason: '禁止在 catch 块仅写 log.warn 吞掉异常',
    });

    expect(
      dossier!.existingGuards!.some(
        (g) => g.id === 'disabled-global-guard' || g.id === 'disabled-code-rule',
      ),
    ).toBe(false);
  });

  it('bounds turns/invocations queries and truncates oversized text columns', () => {
    const root = createTempDir('vigil-dossier-bounds-');
    const dbPath = join(root, 'trace.db');
    const repoDir = join(root, 'bounded-repo');
    mkdirSync(join(repoDir, '.git'), { recursive: true });

    const db = new DatabaseSync(dbPath);
    createTraceSchema(db);
    const baseMs = 1_765_500_000_000;
    db.prepare(
      `INSERT INTO sessions (session_id, agent, file_path, cwd, project_key, started_at, last_active_at, turn_count)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run('s-old', 'pi', '/f/old.jsonl', repoDir, 'bounded-repo', baseMs - 10_000, baseMs - 5_000, 100);
    db.prepare(
      `INSERT INTO sessions (session_id, agent, file_path, cwd, project_key, started_at, last_active_at, turn_count)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run('s-new', 'pi', '/f/new.jsonl', repoDir, 'bounded-repo', baseMs, baseMs + 10_000, 100);

    const insertTurn = db.prepare(
      `INSERT INTO turns (turn_id, session_id, seq, role, timestamp, text_content)
       VALUES (?, ?, ?, ?, ?, ?)`,
    );
    const insertInv = db.prepare(
      `INSERT INTO tool_invocations (invocation_id, session_id, turn_id, seq, timestamp, tool_name, raw_tool_name, action_kind, raw_command, cmd_skeleton, primary_target, is_error, error_fingerprint, error_snippet)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );

    db.exec('BEGIN');
    for (let i = 0; i < 4200; i += 1) {
      const sid = i < 200 ? 's-old' : 's-new';
      insertTurn.run(
        `t-${i}`,
        sid,
        i,
        i % 2 === 0 ? 'user' : 'assistant',
        baseMs + i,
        `turn-${i}-` + 'x'.repeat(2500),
      );
    }
    for (let i = 0; i < 6200; i += 1) {
      const sid = i < 200 ? 's-old' : 's-new';
      insertInv.run(
        `inv-${i}`,
        sid,
        't-0',
        i,
        baseMs + i,
        'bash',
        'Bash',
        'exec',
        i === 6199 ? `swift build --release ${'z'.repeat(1500)}` : 'npm test',
        'npm test',
        null,
        i === 6199 ? 1 : 0,
        i === 6199 ? 'err_fp' : null,
        i === 6199 ? `build failed ${'e'.repeat(900)}` : null,
      );
    }
    db.exec('COMMIT');
    db.close();

    const dossier = buildProjectCausalDossier({
      projectKey: 'bounded-repo',
      dbPath,
      nowMs: baseMs + 20_000,
    });

    expect(dossier).toBeDefined();
    // Only the newest 6000 invocations are scanned (all in s-new -> 1 error).
    expect(dossier!.stats.totalExecErrors).toBe(1);
    expect(Buffer.byteLength(JSON.stringify(dossier), 'utf8')).toBeLessThanOrEqual(40_000);
  });
});
