import { execFileSync } from 'node:child_process';
import { existsSync, lstatSync, statSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import {
  evaluateCodeRules,
  evaluateCommandGuards,
  evaluateDeliveryContracts,
  parsePolicyJson,
} from '@agentpulse/policy';
import { afterEach, describe, expect, it } from 'vitest';

import { FsArtifactRegistry } from '../src/adapters/managed-artifacts/fs-artifact-registry.js';
import {
  listExecutableSkillsSync,
  writeExecutableSkillSync,
} from '../src/adapters/managed-artifacts/fs-executable-skill-store.js';
import { FsHandbookStore } from '../src/adapters/managed-artifacts/fs-handbook-store.js';
import {
  vigilManagedSkillMdPath,
  vigilManagedSkillScriptPath,
  vigilProjectPolicyPath,
  vigilSkillsDir,
} from '../src/adapters/managed-artifacts/paths.js';
import { loadMergedPolicySync } from '../src/adapters/policy/fs-policy-loader.js';
import {
  compilePolicyDraftForCandidate,
  SqliteAssetWorkbenchAdapter,
} from '../src/adapters/smartflow/asset-workbench.js';

const tempDirs: string[] = [];

async function makeTempDir(prefix = 'vigil-compiler-'): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function createFullTraceDb(dbPath: string): DatabaseSync {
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
      duration_ms INTEGER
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

describe('0-token behavior compiler (Policy 4-piece + workflow executable skills)', () => {
  it('compiles protectPath, forbidPattern, commandGuard, deliveryContract deterministically and leaves pure aesthetic rules as l1_rule', () => {
    // 1. protectPath: Thrift generated Java
    const thriftEnv = compilePolicyDraftForCandidate({
      id: 'sf_cluster_thrift1',
      title: '禁止直接修改 Thrift 生成 Java 产物',
      body: '严禁手动修改 Thrift 自动生成的 Java 代码文件，应改 IDL 后重新生成',
    });
    expect(thriftEnv?.kind).toBe('codeRule');
    if (thriftEnv?.kind === 'codeRule') {
      expect(thriftEnv.rule.protectPath).toBe(true);
      expect(thriftEnv.rule.severity).toBe('red');
      expect(thriftEnv.rule.files).toEqual([
        '**/generated/**',
        '**/*Thrift*.java',
        '**/thrift-gen/**',
      ]);
      const policy = parsePolicyJson(
        JSON.stringify({ version: 1, codeRules: [thriftEnv.rule] }),
      );
      expect(policy.codeRules).toHaveLength(1);
      const hits = evaluateCodeRules(
        [{ path: 'src/main/java/com/example/generated/OrderThrift.java' }],
        policy,
      );
      expect(hits).toHaveLength(1);
      expect(hits[0]?.kind).toBe('path');
    }

    // 2. forbidPattern: Util/Impl static inner class/enum
    const utilEnv = compilePolicyDraftForCandidate({
      id: 'sf_cluster_util1',
      title: 'Util 与 Impl 类禁止定义静态内部类或枚举',
      body: '在 *Util.java 和 *Impl.java 中严禁定义 static class 或 static enum',
    });
    expect(utilEnv?.kind).toBe('codeRule');
    if (utilEnv?.kind === 'codeRule') {
      expect(utilEnv.rule.files).toEqual(['**/*Util.java', '**/*Impl.java']);
      expect(utilEnv.rule.forbidPattern).toBe('\\bstatic\\s+(?:class|enum)\\b');
      const policy = parsePolicyJson(
        JSON.stringify({ version: 1, codeRules: [utilEnv.rule] }),
      );
      expect(
        evaluateCodeRules(
          [{ path: 'src/OrderUtil.java', content: 'public static class Helper {}\n' }],
          policy,
        ),
      ).toHaveLength(1);
      expect(
        evaluateCodeRules(
          [{ path: 'src/OrderUtil.java', content: 'public final class OrderUtil {}\n' }],
          policy,
        ),
      ).toHaveLength(0);
    }

    // 3. forbidPattern: Java JSON snake_case
    const snakeEnv = compilePolicyDraftForCandidate({
      id: 'sf_cluster_snake1',
      title: '禁止 JSON 蛇形命名映射',
      body: 'Java DTO 严禁使用 @JsonProperty 或 @JSONField 配置蛇形下划线字段',
    });
    expect(snakeEnv?.kind).toBe('codeRule');
    if (snakeEnv?.kind === 'codeRule') {
      expect(snakeEnv.rule.files).toEqual(['**/*.java']);
      const policy = parsePolicyJson(
        JSON.stringify({ version: 1, codeRules: [snakeEnv.rule] }),
      );
      expect(
        evaluateCodeRules(
          [{ path: 'src/Dto.java', content: '@JsonProperty("user_id")\nprivate String userId;\n' }],
          policy,
        ),
      ).toHaveLength(1);
      expect(
        evaluateCodeRules(
          [{ path: 'src/Dto.java', content: '@JsonProperty("userId")\nprivate String userId;\n' }],
          policy,
        ),
      ).toHaveLength(0);
    }

    // 4. forbidPattern: log.warn / .blur( / .compositingGroup( / console.log
    const swiftBlurEnv = compilePolicyDraftForCandidate({
      id: 'sf_cluster_swift1',
      title: 'SwiftUI 禁止使用 .blur( 和 .compositingGroup(',
      body: 'Notch 悬浮窗视图严禁调用 .blur( 或 .compositingGroup(',
    });
    expect(swiftBlurEnv?.kind).toBe('codeRule');
    if (swiftBlurEnv?.kind === 'codeRule') {
      expect(swiftBlurEnv.rule.files).toEqual(['**/*.swift']);
      const policy = parsePolicyJson(
        JSON.stringify({ version: 1, codeRules: [swiftBlurEnv.rule] }),
      );
      expect(
        evaluateCodeRules([{ path: 'Notch.swift', content: 'Text("hi").blur(radius: 4)' }], policy),
      ).toHaveLength(1);
    }

    const logWarnEnv = compilePolicyDraftForCandidate({
      id: 'sf_cluster_logwarn',
      title: '禁止使用 log.warn',
      body: 'Java 核心链路禁止使用 log.warn 打日志',
    });
    expect(logWarnEnv?.kind).toBe('codeRule');

    // 5. commandGuard: checkout -b / push mock / merge main / kill -9 / rm -rf
    const branchEnv = compilePolicyDraftForCandidate({
      id: 'sf_cluster_branch1',
      title: '禁止 AI 擅自创建新分支',
      body: '严禁未经同意执行 git checkout -b 或 git switch -c 新建分支',
    });
    expect(branchEnv?.kind).toBe('commandGuard');
    if (branchEnv?.kind === 'commandGuard') {
      expect(branchEnv.rule.action).toBe('deny');
      const policy = parsePolicyJson(
        JSON.stringify({ version: 1, commandGuards: [branchEnv.rule] }),
      );
      expect(evaluateCommandGuards('git checkout -b feat/foo', policy)?.rule.action).toBe('deny');
      expect(evaluateCommandGuards('git switch -c feat/bar', policy)?.rule.action).toBe('deny');
      expect(evaluateCommandGuards('git status', policy)).toBeUndefined();
    }

    const mockEnv = compilePolicyDraftForCandidate({
      id: 'sf_cluster_mock1',
      title: '严禁 push 本地 mock 文件',
      body: '严禁将本地 mock 数据文件 git add 或 git push 到远端',
    });
    expect(mockEnv?.kind).toBe('commandGuard');
    if (mockEnv?.kind === 'commandGuard') {
      expect(mockEnv.rule.action).toBe('deny');
      const policy = parsePolicyJson(
        JSON.stringify({ version: 1, commandGuards: [mockEnv.rule] }),
      );
      expect(evaluateCommandGuards('git add fixtures/local-mock.json', policy)?.rule.action).toBe(
        'deny',
      );
      expect(evaluateCommandGuards('git push origin main', policy)).toBeUndefined();
    }

    const mergeEnv = compilePolicyDraftForCandidate({
      id: 'sf_cluster_merge1',
      title: '禁止直接合并 stage/main/master',
      body: '严禁直接执行 git merge main 或合并 stage 分支',
    });
    expect(mergeEnv?.kind).toBe('commandGuard');
    if (mergeEnv?.kind === 'commandGuard') {
      expect(mergeEnv.rule.action).toBe('deny');
    }

    const killEnv = compilePolicyDraftForCandidate({
      id: 'sf_cluster_kill1',
      title: '禁止使用 kill -9 或 pkill -9 强杀进程',
      body: '重启进程严禁使用 kill -9 / pkill -9',
    });
    expect(killEnv?.kind).toBe('commandGuard');
    if (killEnv?.kind === 'commandGuard') {
      expect(killEnv.rule.action).toBe('deny');
    }

    // 6. deliveryContract from Verdict (default false, enabled only with allowAutoDeliveryContracts: true)
    expect(
      compilePolicyDraftForCandidate({
        id: 'sf_cluster_dc1',
        title: '修改 Swift 源码后必须跑 swift test',
        body: '改完 macos 代码提交前必须执行 swift test 校验通过',
      }),
    ).toBeUndefined();
    const contractEnv = compilePolicyDraftForCandidate(
      {
        id: 'sf_cluster_dc1',
        title: '修改 Swift 源码后必须跑 swift test',
        body: '改完 macos 代码提交前必须执行 swift test 校验通过',
      },
      { allowAutoDeliveryContracts: true },
    );
    expect(contractEnv?.kind).toBe('deliveryContract');
    if (contractEnv?.kind === 'deliveryContract') {
      const policy = parsePolicyJson(
        JSON.stringify({ version: 1, deliveryContracts: [contractEnv.rule] }),
      );
      expect(
        evaluateDeliveryContracts(['macos/App.swift'], [], policy),
      ).toHaveLength(1);
      expect(
        evaluateDeliveryContracts(
          ['macos/App.swift'],
          [{ command: 'swift test', passed: true }],
          policy,
        ),
      ).toHaveLength(0);
    }

    // 7. Pure aesthetic/communication rules must NOT be compiled to regex
    expect(
      compilePolicyDraftForCandidate({
        id: 'sf_cluster_aesthetic',
        title: '不要跳到非黑即白的设计',
        body: '交互和视觉方案避免二元对立，保持克制且渐进的层次感',
      }),
    ).toBeUndefined();
  });

  it('compiles Verdicts + tool_invocations DeliveryContract + high-threshold workflow L2 skills end-to-end and ranks l3_hook/l2_skill before l1_rule', async () => {
    const home = await makeTempDir('vigil-home-');
    const repoDir = path.join(home, 'work', 'train-service');
    await mkdir(repoDir, { recursive: true });
    execFileSync('git', ['init', '-q'], { cwd: repoDir });
    await mkdir(path.join(home, '.smartflow'), { recursive: true });
    await mkdir(path.join(home, '.agents', 'skills'), { recursive: true });
    await mkdir(path.join(home, '.claude', 'skills'), { recursive: true });
    await mkdir(path.join(home, '.pi', 'agent', 'skills'), { recursive: true });
    // Pre-existing user directory that must NOT be overwritten if slug collided
    await writeFile(
      path.join(home, '.smartflow', 'config.json'),
      JSON.stringify({ workspaces: { pin: [repoDir] } }),
      'utf8',
    );

    const dbPath = path.join(home, '.smartflow', 'trace.db');
    const db = createFullTraceDb(dbPath);
    const now = Date.now();

    const insertSession = db.prepare(
      'INSERT INTO sessions (session_id, agent, project_key, cwd, started_at, last_active_at) VALUES (?, ?, ?, ?, ?, ?)',
    );
    for (let i = 1; i <= 5; i += 1) {
      insertSession.run(`s${i}`, 'claude', 'train-service', repoDir, now - i * 1000, now);
    }

    // Verdict 1: Thrift protectPath (auto-promoted to l3_hook)
    const insertVerdict = db.prepare(
      `INSERT INTO interaction_verdicts
       (episode_id, session_id, project_key, user_turn_id, tier, category, scope, canonical_topic, human_summary, export_target, draft_content, confidence, evidence_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    insertVerdict.run(
      'ep-thrift-1',
      's1',
      'train-service',
      't1',
      'repo_rule',
      'boundary',
      'project',
      '禁止直接修改 Thrift 生成 Java 产物',
      '禁止直接修改 Thrift 生成的 Java 产物文件',
      'REPO_AGENTS_MD',
      '严禁手动修改 Thrift 生成 Java 产物，请更新 IDL 后重新生成',
      0.95,
      JSON.stringify({
        episodeId: 'ep-thrift-1',
        sessionId: 's1',
        timestamp: now - 500,
        userText: '不要改 Thrift 生成 Java 文件',
      }),
      now - 500,
    );
    insertVerdict.run(
      'ep-thrift-2',
      's2',
      'train-service',
      't2',
      'repo_rule',
      'boundary',
      'project',
      '禁止直接修改 Thrift 生成 Java 产物',
      '禁止直接修改 Thrift 生成的 Java 产物文件',
      'REPO_AGENTS_MD',
      '严禁手动修改 Thrift 生成 Java 产物，请更新 IDL 后重新生成',
      0.96,
      JSON.stringify({
        episodeId: 'ep-thrift-2',
        sessionId: 's2',
        timestamp: now - 400,
        userText: 'Thrift 生成产物不能手改',
      }),
      now - 400,
    );

    // Verdict 2: Pure L1 aesthetic rule (stays l1_rule)
    insertVerdict.run(
      'ep-l1-1',
      's1',
      'train-service',
      't3',
      'repo_rule',
      'domain_context',
      'project',
      '不要跳到非黑即白的设计',
      '界面交互设计不要跳到非黑即白的极端方案',
      'REPO_AGENTS_MD',
      '界面交互设计不要跳到非黑即白的极端方案，优先考虑渐进反馈',
      0.9,
      JSON.stringify({
        episodeId: 'ep-l1-1',
        sessionId: 's1',
        timestamp: now - 300,
        userText: '不要跳到非黑即白的设计',
      }),
      now - 300,
    );
    insertVerdict.run(
      'ep-l1-2',
      's2',
      'train-service',
      't4',
      'repo_rule',
      'domain_context',
      'project',
      '不要跳到非黑即白的设计',
      '界面交互设计不要跳到非黑即白的极端方案',
      'REPO_AGENTS_MD',
      '界面交互设计不要跳到非黑即白的极端方案，优先考虑渐进反馈',
      0.91,
      JSON.stringify({
        episodeId: 'ep-l1-2',
        sessionId: 's2',
        timestamp: now - 200,
        userText: '别做非黑即白的设计',
      }),
      now - 200,
    );

    // tool_invocations: >=4 sessions, >=60% pass rate on `npm run typecheck` + `mvn test`, plus noisy `grep`/`cat`/`swift -e`
    const insertInv = db.prepare(
      `INSERT INTO tool_invocations
       (invocation_id, session_id, turn_id, seq, timestamp, tool_name, raw_tool_name, action_kind, raw_command, cmd_skeleton, is_error, exit_code)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    for (let i = 1; i <= 4; i += 1) {
      insertInv.run(
        `inv-tc-${i}`,
        `s${i}`,
        `turn-${i}`,
        1,
        now - i * 100,
        'bash',
        'bash',
        'bash',
        'npm run typecheck',
        'npm run typecheck',
        i === 4 ? 1 : 0, // 3/4 = 75% >= 60%
        i === 4 ? 1 : 0,
      );
      insertInv.run(
        `inv-grep-${i}`,
        `s${i}`,
        `turn-${i}`,
        2,
        now - i * 90,
        'bash',
        'bash',
        'bash',
        'grep -rn foo src/',
        'grep -rn <STR> <PATH>',
        0,
        0,
      );
      insertInv.run(
        `inv-swifte-${i}`,
        `s${i}`,
        `turn-${i}`,
        3,
        now - i * 80,
        'bash',
        'bash',
        'bash',
        'swift -e "print(1)"',
        'swift -e <STR>',
        0,
        0,
      );
    }

    // Signals:
    const insertSig = db.prepare(
      `INSERT INTO signals
       (signal_id, signal_type, project_key, fingerprint, session_id, detected_at, confidence, evidence_ids_json, payload_json, status)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'raw')`,
    );
    // A) High-value workflow (2 sessions, adjacent dup washed -> 2 steps)
    const goodWorkflowPayload = JSON.stringify({
      workflowHash: 'wf-good-1',
      stepCount: 3,
      skeletons: ['npm run typecheck', 'npm run typecheck', 'npx vitest run'],
      stepSamples: [
        { step: 1, skeleton: 'npm run typecheck', samples: ['npm run typecheck'] },
        { step: 2, skeleton: 'npm run typecheck', samples: ['npm run typecheck'] },
        { step: 3, skeleton: 'npx vitest run', samples: ['npx vitest run'] },
      ],
      distinctSessionCount: 2,
    });
    insertSig.run('sig-wf-1a', 'workflow', 'train-service', 'wf-good-1', 's1', now - 150, 0.9, '[]', goodWorkflowPayload);
    insertSig.run('sig-wf-1b', 'workflow', 'train-service', 'wf-good-1', 's2', now - 100, 0.92, '[]', goodWorkflowPayload);

    // B) Read-only workflow (must be filtered out!)
    const readonlyPayload = JSON.stringify({
      workflowHash: 'wf-ro-1',
      stepCount: 2,
      stepSamples: [
        { step: 1, skeleton: 'git status', samples: ['git status'] },
        { step: 2, skeleton: 'cat README.md', samples: ['cat README.md'] },
      ],
      distinctSessionCount: 2,
    });
    insertSig.run('sig-ro-1a', 'workflow', 'train-service', 'wf-ro-1', 's1', now - 140, 0.9, '[]', readonlyPayload);
    insertSig.run('sig-ro-1b', 'workflow', 'train-service', 'wf-ro-1', 's2', now - 130, 0.9, '[]', readonlyPayload);

    // C) Temp <PATH:.db> deletion noise workflow (must be filtered out!)
    const dbNoisePayload = JSON.stringify({
      workflowHash: 'wf-db-noise',
      stepCount: 2,
      stepSamples: [
        { step: 1, skeleton: 'rm -f <PATH:.db>', samples: ['rm -f <PATH:.db>'] },
        { step: 2, skeleton: 'npx vitest run', samples: ['npx vitest run'] },
      ],
      distinctSessionCount: 2,
    });
    insertSig.run('sig-db-1a', 'workflow', 'train-service', 'wf-db-noise', 's1', now - 120, 0.9, '[]', dbNoisePayload);
    insertSig.run('sig-db-1b', 'workflow', 'train-service', 'wf-db-noise', 's2', now - 110, 0.9, '[]', dbNoisePayload);

    db.close();

    const workbench = new SqliteAssetWorkbenchAdapter({ dbPath, homeDir: home });
    workbench.updateDistillPolicy({
      autoDeliveryContractsEnabled: true,
      autoL2ScriptsEnabled: true,
    });
    const candidates = workbench.listCandidates();

    // Expected 4 candidates: Thrift l3_hook, Auto DeliveryContract l3_hook, Workflow l2_skill, Aesthetic l1_rule
    expect(candidates).toHaveLength(4);
    expect(candidates.some((c) => c.title.includes('git status'))).toBe(false);
    expect(candidates.some((c) => c.draftContent.includes('<PATH:.db>'))).toBe(false);

    // Ranking: l3_hook and l2_skill must appear BEFORE pure l1_rule
    const lastIdx = candidates.length - 1;
    expect(candidates[lastIdx]?.exportKind).toBe('l1_rule');
    expect(candidates[lastIdx]?.title).toContain('非黑即白');

    const thriftCandidate = candidates.find((c) => c.title.includes('Thrift'))!;
    expect(thriftCandidate.exportKind).toBe('l3_hook');
    expect(thriftCandidate.targetOptions?.[0]?.id).toBe('vigil:policy:project');
    expect(thriftCandidate.previewDiff).toContain('+ 生效方式：改文件前 5ms 自动拦截');
    expect(thriftCandidate.previewDiff).toContain('+ ❌ 会拦截：');
    expect(thriftCandidate.previewDiff).toContain('+ ✅ 会放行：');

    const autoContractCandidate = candidates.find((c) =>
      c.title.startsWith('自动交付契约：'),
    )!;
    expect(autoContractCandidate).toBeDefined();
    expect(autoContractCandidate.exportKind).toBe('l3_hook');
    expect(autoContractCandidate.previewDiff).toContain('+ 生效方式：交付与提交前自动核验');
    expect(autoContractCandidate.draftContent).not.toContain('grep');
    expect(autoContractCandidate.draftContent).not.toContain('swift -e');

    const skillCandidate = candidates.find((c) => c.exportKind === 'l2_skill')!;
    expect(skillCandidate).toBeDefined();
    expect(skillCandidate.targetOptions?.[0]?.id).toBe('vigil:skill:executable');
    // Adjacent duplicate `npm run typecheck` washed from 3 steps -> 2 steps
    expect(skillCandidate.title).toContain('2 步');

    // Promote Thrift rule -> rules.json passes parsePolicyJson; Auto DeliveryContract is rejected without writing dangling deliveryContracts
    expect(
      workbench.applyDecision({ candidateId: thriftCandidate.id, action: 'promote' }).ok,
    ).toBe(true);
    const contractPromoteRes = workbench.applyDecision({
      candidateId: autoContractCandidate.id,
      action: 'promote',
    });
    expect(contractPromoteRes.ok).toBe(false);
    expect(contractPromoteRes.message).toContain('已停用悬空交付契约写入');

    const policyFile = vigilProjectPolicyPath(repoDir, { homeDir: home });
    const rawPolicy = await readFile(policyFile, 'utf8');
    const parsedPolicy = parsePolicyJson(rawPolicy);
    expect(parsedPolicy.codeRules).toHaveLength(1);
    expect(parsedPolicy.deliveryContracts).toHaveLength(0);

    const merged = loadMergedPolicySync(repoDir, undefined, { homeDir: home });
    expect(merged.codeRules).toHaveLength(1);
    expect(merged.deliveryContracts).toHaveLength(0);

    // Promote l2_skill -> creates SKILL.md + executable scripts/run.sh + host symlinks
    const skillRes = workbench.applyDecision({
      candidateId: skillCandidate.id,
      action: 'promote',
    });
    expect(skillRes.ok).toBe(true);

    const listedSkills = listExecutableSkillsSync({ homeDir: home });
    expect(listedSkills).toHaveLength(1);
    const skill = listedSkills[0]!;
    expect(skill.assetId).toBe(skillCandidate.id);
    expect(skill.scope).toBe('project');
    expect(skill.frontmatter).toContain('scope: project');
    expect(existsSync(skill.skillMdPath)).toBe(true);
    expect(existsSync(skill.scriptPath)).toBe(true);
    expect(statSync(skill.scriptPath).mode & 0o111).toBeGreaterThan(0);

    // Project-scoped skill: links into <repoDir>/.agents/skills/ and detected installed project hosts (.claude, .pi)
    // and excludes via .git/info/exclude without polluting global host skill roots
    expect(
      lstatSync(path.join(repoDir, '.agents', 'skills', skill.skillName)).isSymbolicLink(),
    ).toBe(true);
    expect(
      lstatSync(path.join(repoDir, '.claude', 'skills', skill.skillName)).isSymbolicLink(),
    ).toBe(true);
    expect(
      lstatSync(path.join(repoDir, '.pi', 'skills', skill.skillName)).isSymbolicLink(),
    ).toBe(true);
    expect(existsSync(path.join(home, '.agents', 'skills', skill.skillName))).toBe(false);
    expect(existsSync(path.join(home, '.claude', 'skills', skill.skillName))).toBe(false);
    expect(existsSync(path.join(home, '.pi', 'agent', 'skills', skill.skillName))).toBe(false);
    expect(existsSync(path.join(home, '.workbuddy'))).toBe(false);
    expect(existsSync(path.join(repoDir, '.workbuddy'))).toBe(false);

    const gitExcludeContent = await readFile(path.join(repoDir, '.git', 'info', 'exclude'), 'utf8');
    expect(gitExcludeContent).toContain('# vigil-managed-skills:start');
    expect(gitExcludeContent).toContain('.agents/skills/vigil-*');
    expect(gitExcludeContent).toContain('.claude/skills/vigil-*');
    expect(gitExcludeContent).toContain('.pi/skills/vigil-*');
    expect(gitExcludeContent).toContain('# vigil-managed-skills:end');

    const gitStatus = execFileSync('git', ['status', '--porcelain'], {
      cwd: repoDir,
      encoding: 'utf8',
    });
    expect(gitStatus).toBe('');

    // Execute scripts/run.sh --dry-run (exit code 0, prints steps without running them)
    const dryRunOut = execFileSync('bash', [skill.scriptPath, '--dry-run'], {
      encoding: 'utf8',
    });
    expect(dryRunOut).toContain('[dry-run] step 1: npm run typecheck');
    expect(dryRunOut).toContain('[dry-run] step 2: npx vitest run');

    // Re-listing candidates skips already-installed skill & promoted codeRule; rejected autoContract stays unpromoted before l1_rule
    const remaining = workbench.listCandidates();
    expect(remaining.map((c) => c.id)).toEqual([
      autoContractCandidate.id,
      candidates.find((c) => c.title.includes('非黑即白'))!.id,
    ]);
  });

  it('does not overwrite user-owned host directories and supports FsArtifactRegistry inspect + external_only + uninstallById + purge_local_data', async () => {
    const home = await makeTempDir('vigil-reg-skill-');
    const agentsSkillsDir = path.join(home, '.agents', 'skills');
    const claudeSkillsDir = path.join(home, '.claude', 'skills');
    const userOwnedDir = path.join(claudeSkillsDir, 'vigil-demo-verify');
    await mkdir(agentsSkillsDir, { recursive: true });
    await mkdir(userOwnedDir, { recursive: true });
    await writeFile(path.join(userOwnedDir, 'README.md'), 'user custom skill\n', 'utf8');

    const writeRes = writeExecutableSkillSync(
      {
        slug: 'demo-verify',
        assetId: 'sf_sig_demo123',
        title: 'Demo Verify Flow',
        description: 'Run typecheck and vitest',
        projectName: 'demo-app',
        projectCwd: path.join(home, 'demo-app'),
        steps: ['npm run typecheck', 'npx vitest run'],
      },
      { homeDir: home },
    );

    expect(existsSync(writeRes.scriptPath)).toBe(true);
    expect(lstatSync(path.join(agentsSkillsDir, 'vigil-demo-verify')).isSymbolicLink()).toBe(true);
    // User-owned directory in .claude/skills/vigil-demo-verify must remain untouched!
    expect(lstatSync(userOwnedDir).isSymbolicLink()).toBe(false);
    expect(await readFile(path.join(userOwnedDir, 'README.md'), 'utf8')).toBe(
      'user custom skill\n',
    );

    const handbookStore = new FsHandbookStore({ homeDir: home });
    const registry = new FsArtifactRegistry({ homeDir: home, handbookStore });

    // 1. inspectSnapshot lists managed-skill:demo-verify
    const snapshot = await registry.inspectSnapshot();
    const skillItem = snapshot.items.find((item) => item.id === 'managed-skill:demo-verify');
    expect(skillItem).toBeDefined();
    expect(skillItem?.category).toBe('handbook_skill');
    expect(skillItem?.origin).toBe('沉淀工坊 · 可执行脚本');
    expect(skillItem?.preview).toContain('npm run typecheck');
    expect(skillItem?.preview).toContain('npx vitest run');

    // 2. uninstallAll('external_only') removes external symlinks while preserving local scripts
    const extOnlyRes = await registry.uninstallAll('external_only');
    expect(extOnlyRes.ok).toBe(true);
    expect(existsSync(path.join(agentsSkillsDir, 'vigil-demo-verify'))).toBe(false);
    expect(existsSync(userOwnedDir)).toBe(true);
    expect(existsSync(vigilManagedSkillScriptPath('demo-verify', { homeDir: home }))).toBe(true);
    expect(existsSync(vigilManagedSkillMdPath('demo-verify', { homeDir: home }))).toBe(true);

    // 3. uninstallById('managed-skill:demo-verify') backs up & removes local skill + symlinks
    // Re-sync symlink first to verify uninstallById cleans symlinks too
    writeExecutableSkillSync(
      {
        slug: 'demo-verify',
        assetId: 'sf_sig_demo123',
        title: 'Demo Verify Flow',
        description: 'Run typecheck and vitest',
        projectName: 'demo-app',
        projectCwd: path.join(home, 'demo-app'),
        steps: ['npm run typecheck', 'npx vitest run'],
      },
      { homeDir: home },
    );
    expect(lstatSync(path.join(agentsSkillsDir, 'vigil-demo-verify')).isSymbolicLink()).toBe(true);

    const singleRes = await registry.uninstallById('managed-skill:demo-verify');
    expect(singleRes.ok).toBe(true);
    expect(singleRes.removedIds).toContain('managed-skill:demo-verify');
    expect(singleRes.backupDir).toBeDefined();
    expect(existsSync(path.join(agentsSkillsDir, 'vigil-demo-verify'))).toBe(false);
    expect(existsSync(vigilManagedSkillMdPath('demo-verify', { homeDir: home }))).toBe(false);

    // 4. purge_local_data removes vigilSkillsDir() completely
    writeExecutableSkillSync(
      {
        slug: 'demo-purge',
        assetId: 'sf_sig_purge',
        title: 'Purge Flow',
        description: 'Purge test',
        projectName: 'demo-app',
        steps: ['npx vitest run'],
      },
      { homeDir: home },
    );
    expect(existsSync(vigilSkillsDir({ homeDir: home }))).toBe(true);

    const purgeRes = await registry.uninstallAll('purge_local_data');
    expect(purgeRes.ok).toBe(true);
    expect(existsSync(vigilSkillsDir({ homeDir: home }))).toBe(false);
    expect(existsSync(path.join(agentsSkillsDir, 'vigil-demo-purge'))).toBe(false);
  });
});
