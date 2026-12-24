import { existsSync, lstatSync, readlinkSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { afterEach, describe, expect, it } from 'vitest';

import { FsHandbookStore } from '../src/adapters/managed-artifacts/fs-handbook-store.js';
import {
  vigilHandbookSkillPath,
  vigilProjectHandbookPath,
  vigilProjectMetaPath,
  vigilProjectPolicyPath,
} from '../src/adapters/managed-artifacts/paths.js';
import { loadMergedPolicySync } from '../src/adapters/policy/fs-policy-loader.js';
import { SqliteAssetWorkbenchAdapter } from '../src/adapters/smartflow/asset-workbench.js';

const tempDirs: string[] = [];

async function makeTempDir(prefix = 'vigil-workbench-iso-'): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function createTraceDb(dbPath: string): DatabaseSync {
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE sessions (
      session_id TEXT PRIMARY KEY,
      agent TEXT NOT NULL,
      project_key TEXT,
      cwd TEXT,
      started_at INTEGER,
      last_active_at INTEGER
    );
    CREATE TABLE interaction_verdicts (
      episode_id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      project_key TEXT,
      user_turn_id TEXT NOT NULL,
      prompt_version TEXT,
      model_id TEXT,
      tier TEXT,
      feature_key TEXT,
      category TEXT,
      scope TEXT,
      canonical_topic TEXT NOT NULL,
      human_summary TEXT NOT NULL,
      export_target TEXT,
      draft_content TEXT,
      confidence REAL,
      evidence_json TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );
  `);
  return db;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  }
});

describe('SqliteAssetWorkbenchAdapter Vigil isolation & corpus deduplication', () => {
  it('defaults to Vigil isolated handbook & private policy without dirtying repo Git files', async () => {
    const home = await makeTempDir();
    const repoDir = path.join(home, 'work', 'core-repo');
    await mkdir(path.join(repoDir, '.git'), { recursive: true });
    await mkdir(path.join(home, '.smartflow'), { recursive: true });
    await mkdir(path.join(home, '.gemini', 'config'), { recursive: true });
    await mkdir(path.join(home, '.agents'), { recursive: true });

    // 1) Antigravity ~/.gemini/config/AGENTS.md covered rule -> should be deduped
    await writeFile(
      path.join(home, '.gemini', 'config', 'AGENTS.md'),
      '- **Antigravity 规则**：所有工具调用参数必须使用绝对路径\n',
      'utf8',
    );

    // 2) Pre-existing rule in ~/.vigil/handbook/ -> should also be deduped
    const handbookStore = new FsHandbookStore({ homeDir: home });
    await handbookStore.upsertRule({
      id: 'existing-handbook-rule',
      title: '单元测试严禁读取真实 HOME',
      body: '所有单测必须使用隔离的 mkdtemp 临时目录，严禁污染真实用户目录',
      scope: 'project',
      topic: 'boundary',
      origin: '沉淀工坊',
      projectName: 'core-repo',
      projectCwd: repoDir,
    });

    await writeFile(
      path.join(home, '.smartflow', 'config.json'),
      JSON.stringify({
        workspaces: {
          pin: [repoDir],
        },
      }),
      'utf8',
    );

    const dbPath = path.join(home, '.smartflow', 'trace.db');
    const db = createTraceDb(dbPath);
    const now = Date.now();

    db.prepare(
      'INSERT INTO sessions (session_id, agent, project_key, cwd, started_at, last_active_at) VALUES (?, ?, ?, ?, ?, ?)',
    ).run('s1', 'claude', 'core-repo', repoDir, now - 10_000, now);
    db.prepare(
      'INSERT INTO sessions (session_id, agent, project_key, cwd, started_at, last_active_at) VALUES (?, ?, ?, ?, ?, ?)',
    ).run('s2', 'codex', 'core-repo', repoDir, now - 5_000, now);

    const insertVerdict = db.prepare(
      `INSERT INTO interaction_verdicts
       (episode_id, session_id, project_key, user_turn_id, tier, category, scope, canonical_topic, human_summary, export_target, draft_content, confidence, evidence_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );

    // Covered by ~/.gemini/config/AGENTS.md
    insertVerdict.run(
      'ep-agy-1',
      's1',
      null,
      't1',
      'global_stage',
      'boundary',
      'global',
      '工具调用绝对路径',
      '所有工具调用参数必须使用绝对路径',
      'GLOBAL_AGENTS_MD',
      '所有工具调用参数必须使用绝对路径',
      0.95,
      JSON.stringify({
        episodeId: 'ep-agy-1',
        sessionId: 's1',
        timestamp: now - 4000,
        userText: '工具调用参数必须使用绝对路径',
      }),
      now - 4000,
    );

    // Covered by ~/.vigil/handbook/projects/<slug>.md
    insertVerdict.run(
      'ep-hb-1',
      's1',
      'core-repo',
      't2',
      'repo_rule',
      'boundary',
      'project',
      '单测严禁读取真实 HOME',
      '所有单测必须使用隔离的 mkdtemp 临时目录，严禁污染真实用户目录',
      'REPO_AGENTS_MD',
      '所有单测必须使用隔离的 mkdtemp 临时目录，严禁污染真实用户目录',
      0.94,
      JSON.stringify({
        episodeId: 'ep-hb-1',
        sessionId: 's1',
        timestamp: now - 3500,
        userText: '单测用 mkdtemp',
      }),
      now - 3500,
    );

    // New uncovered project L1 rule (pure domain guideline, not auto-compiled to L3)
    insertVerdict.run(
      'ep-proj-l1-pure-1',
      's1',
      'core-repo',
      't3b',
      'repo_rule',
      'domain_context',
      'project',
      '领域事件统一以 FactEvent 命名',
      '项目核心领域层事件结构统一命名为 FactEvent，禁止混用别名',
      'REPO_AGENTS_MD',
      '项目核心领域层事件结构统一命名为 FactEvent，禁止混用别名',
      0.91,
      JSON.stringify({
        episodeId: 'ep-proj-l1-pure-1',
        sessionId: 's1',
        timestamp: now - 3200,
        userText: '统一叫 FactEvent',
      }),
      now - 3200,
    );
    insertVerdict.run(
      'ep-proj-l1-pure-2',
      's2',
      'core-repo',
      't4b',
      'repo_rule',
      'domain_context',
      'project',
      '领域事件统一以 FactEvent 命名',
      '项目核心领域层事件结构统一命名为 FactEvent，禁止混用别名',
      'REPO_AGENTS_MD',
      '项目核心领域层事件结构统一命名为 FactEvent，禁止混用别名',
      0.92,
      JSON.stringify({
        episodeId: 'ep-proj-l1-pure-2',
        sessionId: 's2',
        timestamp: now - 2700,
        userText: '别混用事件名，统一 FactEvent',
      }),
      now - 2700,
    );

    // New uncovered project delivery contract (auto-compiled from L1_RULE -> L3_HOOK)
    insertVerdict.run(
      'ep-proj-l1-1',
      's1',
      'core-repo',
      't3',
      'repo_rule',
      'human_sop',
      'project',
      '提交前运行 check:purity',
      '修改领域层后必须执行 npm run check:purity 校验',
      'REPO_AGENTS_MD',
      '修改领域层后必须执行 npm run check:purity 校验',
      0.91,
      JSON.stringify({
        episodeId: 'ep-proj-l1-1',
        sessionId: 's1',
        timestamp: now - 3000,
        userText: '跑 npm run check:purity',
      }),
      now - 3000,
    );
    insertVerdict.run(
      'ep-proj-l1-2',
      's2',
      'core-repo',
      't4',
      'repo_rule',
      'human_sop',
      'project',
      '提交前运行 check:purity',
      '修改领域层后必须执行 npm run check:purity 校验',
      'REPO_AGENTS_MD',
      '修改领域层后必须执行 npm run check:purity 校验',
      0.93,
      JSON.stringify({
        episodeId: 'ep-proj-l1-2',
        sessionId: 's2',
        timestamp: now - 2500,
        userText: '必须跑 npm run check:purity',
      }),
      now - 2500,
    );

    // New uncovered global L1 rule
    insertVerdict.run(
      'ep-glob-l1-1',
      's1',
      null,
      't5',
      'global_stage',
      'boundary',
      'global',
      '禁止泄露生产密钥',
      '任何日志文件禁止打印 API Token 或私钥原文',
      'GLOBAL_AGENTS_MD',
      '任何日志文件禁止打印 API Token 或私钥原文',
      0.95,
      JSON.stringify({
        episodeId: 'ep-glob-l1-1',
        sessionId: 's1',
        timestamp: now - 2000,
        userText: '禁止打印 API Token',
      }),
      now - 2000,
    );
    insertVerdict.run(
      'ep-glob-l1-2',
      's2',
      null,
      't6',
      'global_stage',
      'boundary',
      'global',
      '禁止泄露生产密钥',
      '任何日志文件禁止打印 API Token 或私钥原文',
      'GLOBAL_AGENTS_MD',
      '任何日志文件禁止打印 API Token 或私钥原文',
      0.96,
      JSON.stringify({
        episodeId: 'ep-glob-l1-2',
        sessionId: 's2',
        timestamp: now - 1500,
        userText: '日志不得包含私钥原文',
      }),
      now - 1500,
    );

    // New uncovered project L3_HOOK rule
    insertVerdict.run(
      'ep-proj-l3-1',
      's1',
      'core-repo',
      't7',
      'repo_rule',
      'boundary',
      'project',
      '禁止强推主分支',
      '严禁未经确认执行 git push --force',
      'L3_HOOK',
      '严禁未经确认执行 git push --force',
      0.94,
      JSON.stringify({
        episodeId: 'ep-proj-l3-1',
        sessionId: 's1',
        timestamp: now - 1000,
        userText: '禁止 git push --force',
      }),
      now - 1000,
    );
    insertVerdict.run(
      'ep-proj-l3-2',
      's2',
      'core-repo',
      't8',
      'repo_rule',
      'boundary',
      'project',
      '禁止强推主分支',
      '严禁未经确认执行 git push --force',
      'L3_HOOK',
      '严禁未经确认执行 git push --force',
      0.95,
      JSON.stringify({
        episodeId: 'ep-proj-l3-2',
        sessionId: 's2',
        timestamp: now - 500,
        userText: '不得强推 git push --force',
      }),
      now - 500,
    );
    db.close();

    const workbench = new SqliteAssetWorkbenchAdapter({ dbPath, homeDir: home });
    const defaultCandidates = workbench.listCandidates();
    expect(
      defaultCandidates.find((c) => c.title.includes('check:purity'))?.exportKind,
    ).toBe('l1_rule');

    workbench.updateDistillPolicy({ autoDeliveryContractsEnabled: true });
    const candidates = workbench.listCandidates();

    // Antigravity ~/.gemini/config/AGENTS.md & ~/.vigil/handbook/ rules are deduped
    expect(candidates.some((c) => c.title.includes('绝对路径'))).toBe(false);
    expect(candidates.some((c) => c.title.includes('mkdtemp'))).toBe(false);

    // Project L1 candidate defaults to vigil:handbook:project
    const projL1 = candidates.find(
      (c) => c.scope === 'project' && c.exportKind === 'l1_rule',
    );
    expect(projL1).toBeDefined();
    expect(projL1?.targetOptions?.[0]?.id).toBe('vigil:handbook:project');
    expect(projL1?.targetPath).toBe(vigilProjectHandbookPath(repoDir, { homeDir: home }));
    expect(projL1?.targetOptions?.some((o) => o.id === 'repo:agents')).toBe(true);

    // Global L1 candidate defaults to vigil:handbook:global
    const globL1 = candidates.find(
      (c) => c.scope === 'global' && c.exportKind === 'l1_rule',
    );
    expect(globL1).toBeDefined();
    expect(globL1?.targetOptions?.[0]?.id).toBe('vigil:handbook:global');
    expect(globL1?.targetPath).toBe(
      path.join(home, '.vigil', 'handbook', 'rules', 'boundary.md'),
    );

    // Project L3_HOOK candidates default to vigil:policy:project, retain repo:policy
    const projL3List = candidates.filter(
      (c) => c.scope === 'project' && c.exportKind === 'l3_hook',
    );
    const projL3 = projL3List.find((c) => c.title.includes('git push --force'));
    const projContract = projL3List.find((c) => c.title.includes('check:purity'));
    expect(projL3).toBeDefined();
    expect(projContract).toBeDefined();
    expect(projL3?.targetOptions?.[0]?.id).toBe('vigil:policy:project');
    expect(projL3?.targetPath).toBe(vigilProjectPolicyPath(repoDir, { homeDir: home }));
    expect(projL3?.targetOptions?.[1]?.id).toBe('repo:policy');

    // Promote defaults without targetOptionId -> zero repo Git files created!
    const resProjL1 = workbench.applyDecision({
      candidateId: projL1!.id,
      action: 'promote',
    });
    expect(resProjL1.ok).toBe(true);

    const resGlobL1 = workbench.applyDecision({
      candidateId: globL1!.id,
      action: 'promote',
    });
    expect(resGlobL1.ok).toBe(true);

    const resProjL3 = workbench.applyDecision({
      candidateId: projL3!.id,
      action: 'promote',
    });
    expect(resProjL3.ok).toBe(true);

    const resProjContract = workbench.applyDecision({
      candidateId: projContract!.id,
      action: 'promote',
    });
    expect(resProjContract.ok).toBe(false);
    expect(resProjContract.message).toContain('已停用悬空交付契约写入');

    // Repo remains completely clean!
    expect(existsSync(path.join(repoDir, 'AGENTS.md'))).toBe(false);
    expect(existsSync(path.join(repoDir, 'CLAUDE.md'))).toBe(false);
    expect(existsSync(path.join(repoDir, '.agentpulse', 'rules.json'))).toBe(false);

    // Vigil handbook & policy & meta files created properly
    expect(existsSync(vigilHandbookSkillPath({ homeDir: home }))).toBe(true);
    expect(existsSync(vigilProjectMetaPath(repoDir, { homeDir: home }))).toBe(true);
    const projHandbookContent = await readFile(
      vigilProjectHandbookPath(repoDir, { homeDir: home }),
      'utf8',
    );
    expect(projHandbookContent).toContain('FactEvent');

    const globalBoundaryContent = await readFile(
      path.join(home, '.vigil', 'handbook', 'rules', 'boundary.md'),
      'utf8',
    );
    expect(globalBoundaryContent).toContain('API Token');

    // Private project policy automatically picked up by FsPolicyLoader; deliveryContracts are no longer written to rules.json
    const mergedPolicy = loadMergedPolicySync(repoDir, undefined, { homeDir: home });
    expect(mergedPolicy.commandGuards.length).toBe(1);
    expect(mergedPolicy.commandGuards[0]?.assetId).toBe(projL3!.id);
    expect(mergedPolicy.deliveryContracts).toHaveLength(0);
    const writtenPolicy = JSON.parse(
      await readFile(vigilProjectPolicyPath(repoDir, { homeDir: home }), 'utf8'),
    ) as { deliveryContracts?: unknown[] };
    expect(writtenPolicy.deliveryContracts ?? []).toHaveLength(0);

    // Symlink distributed to existing ~/.agents/skills/vigil-handbook
    const agentsSkillLink = path.join(home, '.agents', 'skills', 'vigil-handbook');
    expect(lstatSync(agentsSkillLink).isSymbolicLink()).toBe(true);

    // Candidates promoted into Vigil handbook/policy are no longer listed; rejected deliveryContract is not promoted
    const remainingIds = workbench.listCandidates().map((c) => c.id);
    expect(remainingIds).not.toContain(projL1!.id);
    expect(remainingIds).not.toContain(globL1!.id);
    expect(remainingIds).not.toContain(projL3!.id);
    expect(remainingIds).toEqual([projContract!.id]);
  });

  it('preserves symlinks when explicitly exporting to repo AGENTS.md', async () => {
    const home = await makeTempDir();
    const repoDir = path.join(home, 'work', 'symlink-repo');
    const dotfilesDir = path.join(home, 'dotfiles');
    await mkdir(path.join(repoDir, '.git'), { recursive: true });
    await mkdir(dotfilesDir, { recursive: true });
    await mkdir(path.join(home, '.smartflow'), { recursive: true });

    const realAgentsPath = path.join(dotfilesDir, 'AGENTS.md');
    const repoAgentsLink = path.join(repoDir, 'AGENTS.md');
    await writeFile(realAgentsPath, '# AGENTS.md\n\n- 现有规则\n', 'utf8');
    await symlink(realAgentsPath, repoAgentsLink);

    await writeFile(
      path.join(home, '.smartflow', 'config.json'),
      JSON.stringify({ workspaces: { pin: [repoDir] } }),
      'utf8',
    );

    const dbPath = path.join(home, '.smartflow', 'trace.db');
    const db = createTraceDb(dbPath);
    const now = Date.now();
    db.prepare(
      'INSERT INTO sessions (session_id, agent, project_key, cwd, started_at, last_active_at) VALUES (?, ?, ?, ?, ?, ?)',
    ).run('s1', 'claude', 'symlink-repo', repoDir, now - 5000, now);
    db.prepare(
      'INSERT INTO sessions (session_id, agent, project_key, cwd, started_at, last_active_at) VALUES (?, ?, ?, ?, ?, ?)',
    ).run('s2', 'claude', 'symlink-repo', repoDir, now - 3000, now);

    const insertVerdict = db.prepare(
      `INSERT INTO interaction_verdicts
       (episode_id, session_id, project_key, user_turn_id, tier, category, scope, canonical_topic, human_summary, export_target, draft_content, confidence, evidence_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    insertVerdict.run(
      'ep-sym-1',
      's1',
      'symlink-repo',
      't1',
      'repo_rule',
      'boundary',
      'project',
      '保持软链接原子写',
      '写入仓库配置文件时必须保留 dotfiles 软链接',
      'REPO_AGENTS_MD',
      '写入仓库配置文件时必须保留 dotfiles 软链接',
      0.92,
      JSON.stringify({
        episodeId: 'ep-sym-1',
        sessionId: 's1',
        timestamp: now - 2000,
        userText: '保留 dotfiles 软链接',
      }),
      now - 2000,
    );
    insertVerdict.run(
      'ep-sym-2',
      's2',
      'symlink-repo',
      't2',
      'repo_rule',
      'boundary',
      'project',
      '保持软链接原子写',
      '写入仓库配置文件时必须保留 dotfiles 软链接',
      'REPO_AGENTS_MD',
      '写入仓库配置文件时必须保留 dotfiles 软链接',
      0.93,
      JSON.stringify({
        episodeId: 'ep-sym-2',
        sessionId: 's2',
        timestamp: now - 1000,
        userText: '必须保留 dotfiles 软链接',
      }),
      now - 1000,
    );
    db.close();

    const workbench = new SqliteAssetWorkbenchAdapter({ dbPath, homeDir: home });
    const [candidate] = workbench.listCandidates();
    expect(candidate).toBeDefined();

    const promoteRes = workbench.applyDecision({
      candidateId: candidate!.id,
      action: 'promote',
      targetOptionId: 'repo:agents',
    });
    expect(promoteRes.ok).toBe(true);

    // Symlink intact and real target updated!
    expect(lstatSync(repoAgentsLink).isSymbolicLink()).toBe(true);
    expect(readlinkSync(repoAgentsLink)).toBe(realAgentsPath);
    const content = await readFile(realAgentsPath, 'utf8');
    expect(content).toContain('保留 dotfiles 软链接');
  });

  it('enforces Project-First ownership for single-project global_stage verdicts and gates non-core origins', async () => {
    const home = await makeTempDir();
    const coreRepoA = path.join(home, 'work', 'core-alpha');
    const coreRepoB = path.join(home, 'work', 'core-beta');
    const tempScratchDir = path.join(home, 'scratch-tmp-dir');
    await mkdir(path.join(coreRepoA, '.git'), { recursive: true });
    await mkdir(path.join(coreRepoB, '.git'), { recursive: true });
    await mkdir(tempScratchDir, { recursive: true });
    await mkdir(path.join(home, '.smartflow'), { recursive: true });

    await writeFile(
      path.join(home, '.smartflow', 'config.json'),
      JSON.stringify({
        workspaces: {
          pin: [coreRepoA, coreRepoB],
        },
      }),
      'utf8',
    );

    const dbPath = path.join(home, '.smartflow', 'trace.db');
    const db = createTraceDb(dbPath);
    const now = Date.now();

    const insertSession = db.prepare(
      'INSERT INTO sessions (session_id, agent, project_key, cwd, started_at, last_active_at) VALUES (?, ?, ?, ?, ?, ?)',
    );
    insertSession.run('s-a1', 'claude', 'core-alpha', coreRepoA, now - 10_000, now);
    insertSession.run('s-a2', 'codex', 'core-alpha', coreRepoA, now - 9_000, now);
    insertSession.run('s-b1', 'claude', 'core-beta', coreRepoB, now - 8_000, now);
    insertSession.run('s-tmp1', 'claude', 'scratch-tmp-dir', tempScratchDir, now - 7_000, now);
    insertSession.run('s-tmp2', 'codex', 'scratch-tmp-dir', tempScratchDir, now - 6_000, now);

    const insertVerdict = db.prepare(
      `INSERT INTO interaction_verdicts
       (episode_id, session_id, project_key, user_turn_id, tier, category, scope, canonical_topic, human_summary, export_target, draft_content, confidence, evidence_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );

    // 1) Single core project verdicts mislabeled as global_stage/global -> forced to project
    insertVerdict.run(
      'ep-single-core-1',
      's-a1',
      'core-alpha',
      't1',
      'global_stage',
      'boundary',
      'global',
      'alpha-strict-boundary',
      '核心仓 Alpha 模块改动前必须先核对接口契约',
      'GLOBAL_AGENTS_MD',
      '核心仓 Alpha 模块改动前必须先核对接口契约',
      0.93,
      JSON.stringify({
        episodeId: 'ep-single-core-1',
        sessionId: 's-a1',
        timestamp: now - 5_000,
        userText: 'Alpha 改动前核对接口契约',
      }),
      now - 5_000,
    );
    insertVerdict.run(
      'ep-single-core-2',
      's-a2',
      'core-alpha',
      't2',
      'global_stage',
      'boundary',
      'global',
      'alpha-strict-boundary',
      '核心仓 Alpha 模块改动前必须先核对接口契约',
      'GLOBAL_AGENTS_MD',
      '核心仓 Alpha 模块改动前必须先核对接口契约',
      0.94,
      JSON.stringify({
        episodeId: 'ep-single-core-2',
        sessionId: 's-a2',
        timestamp: now - 4_500,
        userText: 'Alpha 一定要先核对接口契约',
      }),
      now - 4_500,
    );

    // 2) Single non-core/temp project verdicts mislabeled as global_stage -> must NOT leak to global
    insertVerdict.run(
      'ep-temp-1',
      's-tmp1',
      'scratch-tmp-dir',
      't3',
      'global_stage',
      'boundary',
      'global',
      'temp-dir-leak-check',
      '临时目录脚本禁止自动上传测试日志',
      'GLOBAL_AGENTS_MD',
      '临时目录脚本禁止自动上传测试日志',
      0.95,
      JSON.stringify({
        episodeId: 'ep-temp-1',
        sessionId: 's-tmp1',
        timestamp: now - 4_000,
        userText: '临时脚本别上传日志',
      }),
      now - 4_000,
    );
    insertVerdict.run(
      'ep-temp-2',
      's-tmp2',
      'scratch-tmp-dir',
      't4',
      'global_stage',
      'boundary',
      'global',
      'temp-dir-leak-check',
      '临时目录脚本禁止自动上传测试日志',
      'GLOBAL_AGENTS_MD',
      '临时目录脚本禁止自动上传测试日志',
      0.96,
      JSON.stringify({
        episodeId: 'ep-temp-2',
        sessionId: 's-tmp2',
        timestamp: now - 3_500,
        userText: '不要自动上传临时测试日志',
      }),
      now - 3_500,
    );

    // 3a) Cross-project (>=2 distinct projects) global_stage verdicts -> stays global
    insertVerdict.run(
      'ep-cross-1',
      's-a1',
      'core-alpha',
      't5',
      'global_stage',
      'boundary',
      'global',
      'cross-repo-never-skip-review',
      '任何仓库发版前都必须经过人工确认',
      'GLOBAL_AGENTS_MD',
      '任何仓库发版前都必须经过人工确认',
      0.95,
      JSON.stringify({
        episodeId: 'ep-cross-1',
        sessionId: 's-a1',
        timestamp: now - 3_000,
        userText: '发版前必须人工确认',
      }),
      now - 3_000,
    );
    insertVerdict.run(
      'ep-cross-2',
      's-b1',
      'core-beta',
      't6',
      'global_stage',
      'boundary',
      'global',
      'cross-repo-never-skip-review',
      '任何仓库发版前都必须经过人工确认',
      'GLOBAL_AGENTS_MD',
      '任何仓库发版前都必须经过人工确认',
      0.96,
      JSON.stringify({
        episodeId: 'ep-cross-2',
        sessionId: 's-b1',
        timestamp: now - 2_500,
        userText: '所有项目发版都必须人工确认',
      }),
      now - 2_500,
    );

    // 3b) Null project_key global_stage verdicts -> stays global
    insertVerdict.run(
      'ep-null-1',
      's-a1',
      null,
      't7',
      'global_stage',
      'boundary',
      'global',
      'null-origin-global-secret-guard',
      '禁止在任何输出中暴露访问凭据原文',
      'GLOBAL_AGENTS_MD',
      '禁止在任何输出中暴露访问凭据原文',
      0.95,
      JSON.stringify({
        episodeId: 'ep-null-1',
        sessionId: 's-a1',
        timestamp: now - 2_000,
        userText: '全局禁止暴露访问凭据原文',
      }),
      now - 2_000,
    );
    insertVerdict.run(
      'ep-null-2',
      's-b1',
      null,
      't8',
      'global_stage',
      'boundary',
      'global',
      'null-origin-global-secret-guard',
      '禁止在任何输出中暴露访问凭据原文',
      'GLOBAL_AGENTS_MD',
      '禁止在任何输出中暴露访问凭据原文',
      0.96,
      JSON.stringify({
        episodeId: 'ep-null-2',
        sessionId: 's-b1',
        timestamp: now - 1_500,
        userText: '所有项目输出不得包含凭据原文',
      }),
      now - 1_500,
    );
    db.close();

    const workbench = new SqliteAssetWorkbenchAdapter({ dbPath, homeDir: home });
    const snap = workbench.getWorkbenchSnapshot({ nowMs: now });
    const candidates = snap.candidates;

    // Single core project -> forced to project scope & repo_rule tier & project handbook
    const singleCoreCand = candidates.find((c) => c.title.includes('接口契约'));
    expect(singleCoreCand).toBeDefined();
    expect(singleCoreCand?.scope).toBe('project');
    expect(singleCoreCand?.tier).toBe('repo_rule');
    expect(singleCoreCand?.projectKey).toBe('core-alpha');
    expect(singleCoreCand?.projectName).toBe('core-alpha');
    expect(singleCoreCand?.projectCwd).toBe(coreRepoA);
    expect(singleCoreCand?.evidences.every((ev) => ev.contextNote === 'core-alpha')).toBe(true);
    expect(singleCoreCand?.targetOptions?.[0]?.id).toBe('vigil:handbook:project');
    expect(singleCoreCand?.targetPath).toBe(
      vigilProjectHandbookPath(coreRepoA, { homeDir: home }),
    );

    const promoteSingle = workbench.applyDecision({
      candidateId: singleCoreCand!.id,
      action: 'promote',
    });
    expect(promoteSingle.ok).toBe(true);
    const alphaHandbook = await readFile(
      vigilProjectHandbookPath(coreRepoA, { homeDir: home }),
      'utf8',
    );
    expect(alphaHandbook).toContain('接口契约');
    const globalBoundaryPath = path.join(home, '.vigil', 'handbook', 'rules', 'boundary.md');
    expect(existsSync(globalBoundaryPath)).toBe(false);

    // Single non-core/temp project -> rejected at core_project gate, never leaks into global
    expect(candidates.some((c) => c.title.includes('临时测试日志') || c.title.includes('测试日志'))).toBe(
      false,
    );
    expect(
      snap.rejectedCandidates.some(
        (r) => r.title.includes('测试日志') && r.filteredReasonCode === 'non_core_project',
      ),
    ).toBe(true);

    // Cross-project (>=2 projects) & null-project global_stage -> both remain global
    const crossCand = candidates.find((c) => c.title.includes('人工确认'));
    expect(crossCand).toBeDefined();
    expect(crossCand?.scope).toBe('global');
    expect(crossCand?.targetOptions?.[0]?.id).toBe('vigil:handbook:global');

    const nullCand = candidates.find((c) => c.title.includes('访问凭据'));
    expect(nullCand).toBeDefined();
    expect(nullCand?.scope).toBe('global');
    expect(nullCand?.targetOptions?.[0]?.id).toBe('vigil:handbook:global');

    const promoteCross = workbench.applyDecision({
      candidateId: crossCand!.id,
      action: 'promote',
    });
    expect(promoteCross.ok).toBe(true);
    const promoteNull = workbench.applyDecision({
      candidateId: nullCand!.id,
      action: 'promote',
    });
    expect(promoteNull.ok).toBe(true);

    const globalBoundaryContent = await readFile(globalBoundaryPath, 'utf8');
    expect(globalBoundaryContent).toContain('人工确认');
    expect(globalBoundaryContent).toContain('访问凭据');
    expect(globalBoundaryContent).not.toContain('接口契约');
  });
});
