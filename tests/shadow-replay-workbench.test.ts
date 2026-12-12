import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { afterEach, describe, expect, it } from 'vitest';

import { SqliteAssetWorkbenchAdapter } from '../src/adapters/smartflow/asset-workbench.js';
import {
  buildShadowReplaySummary,
  extractCandidateReplayMatcher,
  matchesInvocationForReplay,
} from '../src/domain/artifact-effectiveness.js';
import type { AssetCandidate } from '../src/domain/types.js';

const tempDirs: string[] = [];

async function makeTempDir(prefix = 'vigil-shadow-replay-'): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function createFullTraceDb(dbPath: string, options?: { omitToolInvocations?: boolean }): DatabaseSync {
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE sessions (
      session_id TEXT PRIMARY KEY,
      agent TEXT NOT NULL,
      file_path TEXT NOT NULL DEFAULT '',
      cwd TEXT,
      project_key TEXT,
      started_at INTEGER NOT NULL,
      last_active_at INTEGER NOT NULL
    );
    CREATE TABLE turns (
      turn_id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      seq INTEGER NOT NULL,
      role TEXT NOT NULL,
      timestamp INTEGER NOT NULL,
      text_content TEXT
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
    CREATE TABLE assets (
      asset_id TEXT PRIMARY KEY,
      level TEXT NOT NULL,
      scope TEXT NOT NULL,
      project_key TEXT,
      title TEXT NOT NULL,
      fingerprint TEXT NOT NULL,
      signal_fingerprint TEXT,
      target_paths_json TEXT NOT NULL,
      content_hash TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'draft',
      evidence_signal_ids TEXT NOT NULL DEFAULT '[]',
      violation_count INTEGER NOT NULL DEFAULT 0,
      last_hit_at INTEGER,
      created_at INTEGER NOT NULL,
      adopted_at INTEGER,
      ai_review_json TEXT,
      ai_reviewed_at INTEGER,
      source_digest TEXT,
      final_content TEXT,
      dismiss_reason TEXT
    );
  `);

  if (!options?.omitToolInvocations) {
    db.exec(`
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
    `);
  }

  return db;
}

async function setupWorkspaceEnv(home: string, repoNames: readonly string[]): Promise<Record<string, string>> {
  await mkdir(path.join(home, '.smartflow'), { recursive: true });
  const repoDirs: Record<string, string> = {};
  const pinned: string[] = [];

  for (const name of repoNames) {
    const repoDir = path.join(home, 'work', name);
    await mkdir(path.join(repoDir, '.git'), { recursive: true });
    repoDirs[name] = repoDir;
    pinned.push(repoDir);
  }

  await writeFile(
    path.join(home, '.smartflow', 'config.json'),
    JSON.stringify({
      workspaces: {
        pin: pinned,
      },
    }),
    'utf8',
  );

  return repoDirs;
}

function insertSessionAndTurn(
  db: DatabaseSync,
  sessionId: string,
  projectKey: string,
  cwd: string,
  nowMs: number,
): string {
  db.prepare(
    'INSERT INTO sessions (session_id, agent, file_path, cwd, project_key, started_at, last_active_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
  ).run(sessionId, 'claude', `/tmp/${sessionId}.jsonl`, cwd, projectKey, nowMs - 60_000, nowMs);

  const turnId = `turn-${sessionId}`;
  db.prepare(
    'INSERT INTO turns (turn_id, session_id, seq, role, timestamp, text_content) VALUES (?, ?, ?, ?, ?, ?)',
  ).run(turnId, sessionId, 1, 'assistant', nowMs - 30_000, 'running command');

  return turnId;
}

function insertInvocation(
  db: DatabaseSync,
  params: {
    id: string;
    sessionId: string;
    turnId: string;
    seq: number;
    timestamp: number;
    toolName?: string;
    actionKind?: string;
    rawCommand?: string | null;
    cmdSkeleton?: string | null;
    primaryTarget?: string | null;
    errorSnippet?: string | null;
    isError: boolean;
  },
): void {
  db.prepare(
    `INSERT INTO tool_invocations (
       invocation_id, session_id, turn_id, seq, timestamp,
       tool_name, raw_tool_name, action_kind, raw_command, cmd_skeleton,
       primary_target, error_snippet, is_error
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    params.id,
    params.sessionId,
    params.turnId,
    params.seq,
    params.timestamp,
    params.toolName ?? 'bash',
    params.toolName ?? 'Bash',
    params.actionKind ?? 'command',
    params.rawCommand ?? null,
    params.cmdSkeleton ?? null,
    params.primaryTarget ?? null,
    params.errorSnippet ?? null,
    params.isError ? 1 : 0,
  );
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  }
});

describe('AssetWorkbench 30-day Shadow Replay', () => {
  it('L3 命令门禁候选：精准统计 is_error=1 失败命中与 is_error=0 潜在误伤，计算 falsePositiveRate 与 confidenceLevel（high vs noisy）', async () => {
    const home = await makeTempDir();
    const repos = await setupWorkspaceEnv(home, ['repo-l3']);
    const repoCwd = repos['repo-l3']!;
    const dbPath = path.join(home, '.smartflow', 'trace.db');
    const db = createFullTraceDb(dbPath);
    const now = Date.now();

    const turnId = insertSessionAndTurn(db, 's-l3-1', 'repo-l3', repoCwd, now);

    // Asset 1 (high precision L3 guard): `npm publish` -> 3 errors, 0 successes
    db.prepare(
      `INSERT INTO assets (
         asset_id, level, scope, project_key, title, fingerprint, target_paths_json,
         status, violation_count, last_hit_at, created_at, final_content
       ) VALUES (?, 'L1_RULE', 'project', ?, ?, ?, ?, 'violated', 2, ?, ?, ?)`,
    ).run(
      'asset-l3-high',
      'repo-l3',
      '禁止执行 `npm publish` 未经授权发包',
      'fp-l3-high',
      JSON.stringify([path.join(repoCwd, 'AGENTS.md')]),
      now - 10_000,
      now - 100_000,
      '严禁直接执行 `npm publish` 发布包到 registry',
    );

    // Asset 2 (noisy L3 guard): `git push` -> 1 error, 4 normal successes (FP rate = 4/5 = 0.8 > 0.3 => noisy)
    db.prepare(
      `INSERT INTO assets (
         asset_id, level, scope, project_key, title, fingerprint, target_paths_json,
         status, violation_count, last_hit_at, created_at, final_content
       ) VALUES (?, 'L1_RULE', 'project', ?, ?, ?, ?, 'violated', 3, ?, ?, ?)`,
    ).run(
      'asset-l3-noisy',
      'repo-l3',
      '严禁执行 `git push` 推送代码',
      'fp-l3-noisy',
      JSON.stringify([path.join(repoCwd, 'AGENTS.md')]),
      now - 5_000,
      now - 90_000,
      '禁止执行 `git push` 推送未审批分支',
    );

    // Invocations matching `npm publish` (3 failures, 0 successes)
    insertInvocation(db, {
      id: 'inv-pub-1',
      sessionId: 's-l3-1',
      turnId,
      seq: 1,
      timestamp: now - 1000,
      rawCommand: 'npm publish --access public',
      isError: true,
      errorSnippet: 'ENEEDAUTH',
    });
    insertInvocation(db, {
      id: 'inv-pub-2',
      sessionId: 's-l3-1',
      turnId,
      seq: 2,
      timestamp: now - 2000,
      rawCommand: 'npm publish --tag beta',
      isError: true,
      errorSnippet: '403 Forbidden',
    });
    insertInvocation(db, {
      id: 'inv-pub-3',
      sessionId: 's-l3-1',
      turnId,
      seq: 3,
      timestamp: now - 3000,
      rawCommand: 'npm publish',
      isError: true,
      errorSnippet: 'E401',
    });

    // Invocations matching `git push` (1 failure, 4 successes)
    insertInvocation(db, {
      id: 'inv-push-err',
      sessionId: 's-l3-1',
      turnId,
      seq: 4,
      timestamp: now - 4000,
      rawCommand: 'git push origin main --force',
      isError: true,
      errorSnippet: 'rejected non-fast-forward',
    });
    for (let i = 1; i <= 4; i += 1) {
      insertInvocation(db, {
        id: `inv-push-ok-${i}`,
        sessionId: 's-l3-1',
        turnId,
        seq: 4 + i,
        timestamp: now - (4000 + i * 1000),
        rawCommand: `git push origin feature/task-${i}`,
        isError: false,
      });
    }

    // Unrelated successful invocation + invocation older than 30 days (should not be scanned)
    insertInvocation(db, {
      id: 'inv-status',
      sessionId: 's-l3-1',
      turnId,
      seq: 9,
      timestamp: now - 10_000,
      rawCommand: 'git status',
      isError: false,
    });
    insertInvocation(db, {
      id: 'inv-old-expired',
      sessionId: 's-l3-1',
      turnId,
      seq: 10,
      timestamp: now - 35 * 86_400_000,
      rawCommand: 'npm publish --old',
      isError: true,
      errorSnippet: 'expired window',
    });

    db.close();

    const workbench = new SqliteAssetWorkbenchAdapter({ dbPath, homeDir: home });
    const candidates = workbench.listCandidates();

    const highCandidate = candidates.find((c) => c.violatedAssetId === 'asset-l3-high');
    const noisyCandidate = candidates.find((c) => c.violatedAssetId === 'asset-l3-noisy');

    expect(highCandidate?.exportKind).toBe('l3_hook');
    expect(highCandidate?.shadowReplay).toBeDefined();
    expect(highCandidate?.shadowReplay).toMatchObject({
      windowDays: 30,
      scannedInvocations: 9,
      matchedFailureCount: 3,
      potentialFalsePositiveCount: 0,
      falsePositiveRate: 0,
      estimatedAvoidedTokens: 0,
      verified: true,
      confidenceLevel: 'high',
    });
    expect(highCandidate?.shadowReplay?.sampleMatches).toEqual([
      'npm publish --access public',
      'npm publish --tag beta',
    ]);

    expect(noisyCandidate?.exportKind).toBe('l3_hook');
    expect(noisyCandidate?.shadowReplay).toBeDefined();
    expect(noisyCandidate?.shadowReplay).toMatchObject({
      windowDays: 30,
      scannedInvocations: 9,
      matchedFailureCount: 1,
      potentialFalsePositiveCount: 4,
      falsePositiveRate: 0.8,
      estimatedAvoidedTokens: 0,
      verified: true,
      confidenceLevel: 'noisy',
    });
    expect(noisyCandidate?.shadowReplay?.overBroadWarning).toContain('误伤率 80%');
    expect(noisyCandidate?.shadowReplay?.sampleFalsePositives?.length).toBeGreaterThan(0);
    expect(noisyCandidate?.shadowReplay?.sampleMatches).toEqual([
      'git push origin main --force',
    ]);
  });

  it('L1/L2 候选：成功调用不会误记为阻断误伤（potentialFalsePositiveCount === 0），不会误报 noisy', async () => {
    const home = await makeTempDir();
    const repos = await setupWorkspaceEnv(home, ['repo-l1-l2']);
    const repoCwd = repos['repo-l1-l2']!;
    const dbPath = path.join(home, '.smartflow', 'trace.db');
    const db = createFullTraceDb(dbPath);
    const now = Date.now();

    const turn1 = insertSessionAndTurn(db, 's-1', 'repo-l1-l2', repoCwd, now);
    const turn2 = insertSessionAndTurn(db, 's-2', 'repo-l1-l2', repoCwd, now - 5_000);

    // L1 rule candidate via verdict_cluster (2 sessions)
    const insertVerdict = db.prepare(
      `INSERT INTO interaction_verdicts (
         episode_id, session_id, project_key, user_turn_id, prompt_version, model_id,
         tier, category, scope, canonical_topic, human_summary, export_target,
         draft_content, confidence, evidence_json, created_at
       ) VALUES (?, ?, ?, ?, 'v1', 'test-model', 'repo_rule', 'tool_routing', 'project', ?, ?, 'AGENTS_MD', ?, 0.92, ?, ?)`,
    );

    const evidence1 = JSON.stringify({
      userText: '请优先使用 `npm run lint:docs` 检查文档格式',
      followupBurnTokens: 4500,
    });
    const evidence2 = JSON.stringify({
      userText: '文档提交时建议跑一遍 `npm run lint:docs`',
      followupBurnTokens: 5500,
    });
    insertVerdict.run(
      'ep-l1-1',
      's-1',
      'repo-l1-l2',
      turn1,
      'run-lint-docs',
      '文档规范建议执行 `npm run lint:docs` 检查',
      '- 编写或更新文档时优先使用 `npm run lint:docs` 做格式校验。',
      evidence1,
      now - 2_000,
    );
    insertVerdict.run(
      'ep-l1-2',
      's-2',
      'repo-l1-l2',
      turn2,
      'run-lint-docs',
      '文档规范建议执行 `npm run lint:docs` 检查',
      '- 编写或更新文档时优先使用 `npm run lint:docs` 做格式校验。',
      evidence2,
      now - 1_000,
    );

    // L2 executable workflow skill candidate via signals (2 sessions)
    const workflowPayload = JSON.stringify({
      workflowHash: 'wf-verify-hash',
      stepCount: 2,
      skeletons: ['npm run check:purity', 'npx vitest run'],
      stepSamples: [
        { step: 1, skeleton: 'npm run check:purity', samples: ['npm run check:purity'] },
        { step: 2, skeleton: 'npx vitest run', samples: ['npx vitest run'] },
      ],
      distinctSessionCount: 2,
    });
    const insertSignal = db.prepare(
      `INSERT INTO signals (
         signal_id, signal_type, project_key, fingerprint, session_id,
         detected_at, confidence, evidence_ids_json, payload_json, status
       ) VALUES (?, 'workflow', 'repo-l1-l2', 'fp-wf-1', ?, ?, 0.95, '[]', ?, 'raw')`,
    );
    insertSignal.run('sig-wf-1', 's-1', now - 4_000, workflowPayload);
    insertSignal.run('sig-wf-2', 's-2', now - 3_000, workflowPayload);

    // Insert many successful invocations matching both L1 (`npm run lint:docs`) and L2 (`npm run check:purity` / `npx vitest run`)
    for (let i = 1; i <= 5; i += 1) {
      insertInvocation(db, {
        id: `inv-lint-ok-${i}`,
        sessionId: 's-1',
        turnId: turn1,
        seq: i,
        timestamp: now - i * 100,
        rawCommand: 'npm run lint:docs',
        isError: false,
      });
      insertInvocation(db, {
        id: `inv-purity-ok-${i}`,
        sessionId: 's-2',
        turnId: turn2,
        seq: i,
        timestamp: now - i * 100,
        rawCommand: 'npm run check:purity',
        isError: false,
      });
    }
    // 1 error on `npm run lint:docs`
    insertInvocation(db, {
      id: 'inv-lint-err',
      sessionId: 's-1',
      turnId: turn1,
      seq: 99,
      timestamp: now - 50,
      rawCommand: 'npm run lint:docs',
      isError: true,
      errorSnippet: 'Markdown lint failed on docs/README.md',
    });

    db.close();

    const workbench = new SqliteAssetWorkbenchAdapter({ dbPath, homeDir: home });
    workbench.updateDistillPolicy({ autoL2ScriptsEnabled: true });
    const candidates = workbench.listCandidates();

    const l1Candidate = candidates.find(
      (c) => c.exportKind === 'l1_rule' && c.title.includes('lint:docs'),
    );
    const l2Candidate = candidates.find((c) => c.exportKind === 'l2_skill');

    expect(l1Candidate).toBeDefined();
    expect(l1Candidate?.shadowReplay).toBeDefined();
    expect(l1Candidate?.shadowReplay?.potentialFalsePositiveCount).toBe(0);
    expect(l1Candidate?.shadowReplay?.matchedFailureCount).toBe(1);
    expect(l1Candidate?.shadowReplay?.confidenceLevel).toBe('high');
    expect(l1Candidate?.shadowReplay?.confidenceLevel).not.toBe('noisy');
    // Uses candidate.totalFollowupTokens (4500 + 5500 = 10000) when > 0
    expect(l1Candidate?.shadowReplay?.estimatedAvoidedTokens).toBe(10_000);

    expect(l2Candidate).toBeDefined();
    expect(l2Candidate?.shadowReplay).toBeDefined();
    expect(l2Candidate?.shadowReplay?.potentialFalsePositiveCount).toBe(0);
    expect(l2Candidate?.shadowReplay?.matchedFailureCount).toBe(5);
    expect(l2Candidate?.shadowReplay?.confidenceLevel).toBe('high');
    expect(l2Candidate?.shadowReplay?.confidenceLevel).not.toBe('noisy');
    expect(l2Candidate?.shadowReplay?.headline).toContain('重复执行 5 次');
  });

  it('空 tool_invocations 与缺表场景：严格 fail-open，不抛错且已知返工证据不自相矛盾', async () => {
    // 1) Missing tool_invocations table
    const homeMissing = await makeTempDir();
    const reposMissing = await setupWorkspaceEnv(homeMissing, ['repo-missing']);
    const dbMissingPath = path.join(homeMissing, '.smartflow', 'trace.db');
    const dbMissing = createFullTraceDb(dbMissingPath, { omitToolInvocations: true });
    const now = Date.now();

    const turnMissing = insertSessionAndTurn(
      dbMissing,
      's-miss-1',
      'repo-missing',
      reposMissing['repo-missing']!,
      now,
    );
    dbMissing
      .prepare(
        `INSERT INTO assets (
           asset_id, level, scope, project_key, title, fingerprint, target_paths_json,
           status, violation_count, last_hit_at, created_at, final_content
         ) VALUES (?, 'L1_RULE', 'project', ?, ?, ?, ?, 'violated', 2, ?, ?, ?)`,
      )
      .run(
        'asset-miss',
        'repo-missing',
        '禁止执行 `git push` 强推',
        'fp-miss',
        JSON.stringify([path.join(reposMissing['repo-missing']!, 'AGENTS.md')]),
        now - 1_000,
        now - 10_000,
        '禁止 `git push`',
      );
    dbMissing.close();

    const workbenchMissing = new SqliteAssetWorkbenchAdapter({
      dbPath: dbMissingPath,
      homeDir: homeMissing,
    });
    expect(() => workbenchMissing.listCandidates()).not.toThrow();
    const missingResults = workbenchMissing.listCandidates();
    expect(missingResults.length).toBeGreaterThan(0);
    expect(missingResults[0]?.shadowReplay).toBeUndefined();

    // 2) Empty tool_invocations table -> fail-open + floor matchedFailureCount from known rework hitCount
    const homeEmpty = await makeTempDir();
    const reposEmpty = await setupWorkspaceEnv(homeEmpty, ['repo-empty']);
    const dbEmptyPath = path.join(homeEmpty, '.smartflow', 'trace.db');
    const dbEmpty = createFullTraceDb(dbEmptyPath, { omitToolInvocations: false });

    const turnEmpty1 = insertSessionAndTurn(
      dbEmpty,
      's-emp-1',
      'repo-empty',
      reposEmpty['repo-empty']!,
      now,
    );
    const turnEmpty2 = insertSessionAndTurn(
      dbEmpty,
      's-emp-2',
      'repo-empty',
      reposEmpty['repo-empty']!,
      now - 1_000,
    );
    const insertVerdict = dbEmpty.prepare(
      `INSERT INTO interaction_verdicts (
         episode_id, session_id, project_key, user_turn_id, prompt_version, model_id,
         tier, category, scope, canonical_topic, human_summary, export_target,
         draft_content, confidence, evidence_json, created_at
       ) VALUES (?, ?, ?, ?, 'v1', 'test-model', 'repo_rule', 'boundary', 'project', ?, ?, 'AGENTS_MD', ?, 0.9, ?, ?)`,
    );
    insertVerdict.run(
      'ep-emp-1',
      's-emp-1',
      'repo-empty',
      turnEmpty1,
      'avoid-mock-bypass',
      '禁止用 mock 数据掩盖真实接口失败',
      '- 严禁使用 mock 数据掩盖真实接口失败。',
      JSON.stringify({ userText: '不要用 mock 糊弄测试，直接修真实接口' }),
      now - 2_000,
    );
    insertVerdict.run(
      'ep-emp-2',
      's-emp-2',
      'repo-empty',
      turnEmpty2,
      'avoid-mock-bypass',
      '禁止用 mock 数据掩盖真实接口失败',
      '- 严禁使用 mock 数据掩盖真实接口失败。',
      JSON.stringify({ userText: '真实接口报错了不能改成 mock 通过' }),
      now - 1_500,
    );
    // Keep turnMissing referenced so lint/TS stays clean
    expect(turnMissing).toBeTruthy();
    dbEmpty.close();

    const workbenchEmpty = new SqliteAssetWorkbenchAdapter({
      dbPath: dbEmptyPath,
      homeDir: homeEmpty,
    });
    expect(() => workbenchEmpty.listCandidates()).not.toThrow();
    const emptyResults = workbenchEmpty.listCandidates();
    const verdictCand = emptyResults.find((c) => c.source === 'verdict_cluster');
    expect(verdictCand).toBeDefined();
    expect(verdictCand?.shadowReplay).toBeDefined();
    expect(verdictCand?.shadowReplay?.scannedInvocations).toBe(0);
    expect(verdictCand?.shadowReplay?.matchedFailureCount).toBe(0);
    expect(verdictCand?.shadowReplay?.verified).toBe(false);
    expect(verdictCand?.shadowReplay?.estimatedAvoidedTokens).toBe(0);
    expect(verdictCand?.shadowReplay?.headline).toContain('历史暂未搜到同类命令');
  });

  it('边界情况：非法正则安全忽略、项目作用域隔离与 buildShadowReplaySummary 阈值计算', async () => {
    // 1) Invalid regex in draftContent is safely ignored without throwing
    const invalidRegexCandidate: AssetCandidate = {
      id: 'cand-bad-regex',
      fingerprint: 'fp-bad-regex',
      source: 'mined_signal',
      tier: 'repo_rule',
      exportKind: 'l3_hook',
      scope: 'project',
      projectName: 'repo-a',
      projectKey: 'repo-a',
      categoryLabel: '协作红线',
      title: '测试非法正则安全降级',
      draftContent: JSON.stringify({
        kind: 'commandGuard',
        rule: {
          pattern: '[unclosed(group',
          filePattern: '(invalid[path',
        },
      }),
      targetPath: '/tmp/rules.json',
      displayTargetPath: '~/.vigil/rules.json',
      writeMode: 'append',
      previewDiff: '',
      canWrite: true,
      hitCount: 1,
      distinctSessionCount: 1,
      totalFollowupTokens: 0,
      confidence: 0.9,
      latestAt: Date.now(),
      evidences: [],
    };

    const matcher = extractCandidateReplayMatcher(invalidRegexCandidate);
    expect(matcher.regex).toBeUndefined();
    expect(matcher.fileRegex).toBeUndefined();
    expect(matcher.projectKey).toBe('repo-a');

    // 2) Project scope isolation at matcher level
    expect(
      matchesInvocationForReplay(
        {
          kind: 'command',
          projectKey: 'repo-a',
          regex: /\bgit\s+push\b/i,
          commandPrefixes: [],
          keywords: [],
        },
        {
          toolName: 'bash',
          actionKind: 'command',
          rawCommand: 'git push origin main',
          isError: true,
          projectKey: 'repo-b',
          timestamp: Date.now(),
        },
      ).matched,
    ).toBe(false);

    // 3) Project scope isolation end-to-end inside AssetWorkbench
    const home = await makeTempDir();
    const repos = await setupWorkspaceEnv(home, ['repo-a', 'repo-b']);
    const dbPath = path.join(home, '.smartflow', 'trace.db');
    const db = createFullTraceDb(dbPath);
    const now = Date.now();

    const turnA = insertSessionAndTurn(db, 's-a', 'repo-a', repos['repo-a']!, now);
    const turnB = insertSessionAndTurn(db, 's-b', 'repo-b', repos['repo-b']!, now);

    // Violated L1 rule in repo-a only
    db.prepare(
      `INSERT INTO assets (
         asset_id, level, scope, project_key, title, fingerprint, target_paths_json,
         status, violation_count, last_hit_at, created_at, final_content
       ) VALUES (?, 'L1_RULE', 'project', ?, ?, ?, ?, 'violated', 2, ?, ?, ?)`,
    ).run(
      'asset-iso-a',
      'repo-a',
      '禁止执行 `git push` 推送未审批分支',
      'fp-iso-a',
      JSON.stringify([path.join(repos['repo-a']!, 'AGENTS.md')]),
      now - 1_000,
      now - 10_000,
      '禁止执行 `git push`',
    );

    // Global violated L1 rule
    db.prepare(
      `INSERT INTO assets (
         asset_id, level, scope, project_key, title, fingerprint, target_paths_json,
         status, violation_count, last_hit_at, created_at, final_content
       ) VALUES (?, 'L1_RULE', 'global', NULL, ?, ?, '[]', 'violated', 2, ?, ?, ?)`,
    ).run(
      'asset-iso-global',
      '全局禁止 `kubectl apply` 直改生产集群',
      'fp-iso-global',
      now - 1_000,
      now - 10_000,
      '全局禁止 `kubectl apply`',
    );

    // 1 error in repo-a, 3 errors in repo-b for `git push`
    insertInvocation(db, {
      id: 'inv-a-1',
      sessionId: 's-a',
      turnId: turnA,
      seq: 1,
      timestamp: now - 500,
      rawCommand: 'git push origin main',
      isError: true,
    });
    for (let i = 1; i <= 3; i += 1) {
      insertInvocation(db, {
        id: `inv-b-${i}`,
        sessionId: 's-b',
        turnId: turnB,
        seq: i,
        timestamp: now - i * 500,
        rawCommand: 'git push origin main',
        isError: true,
      });
    }
    // 1 kubectl apply error in repo-b (should be picked up by global candidate)
    insertInvocation(db, {
      id: 'inv-b-kubectl',
      sessionId: 's-b',
      turnId: turnB,
      seq: 10,
      timestamp: now - 200,
      rawCommand: 'kubectl apply -f prod.yaml',
      isError: true,
    });
    db.close();

    const workbench = new SqliteAssetWorkbenchAdapter({ dbPath, homeDir: home });
    const candidates = workbench.listCandidates();

    const projACand = candidates.find((c) => c.violatedAssetId === 'asset-iso-a');
    const globalCand = candidates.find((c) => c.violatedAssetId === 'asset-iso-global');

    // repo-a candidate only scanned repo-a's 1 invocation, NOT repo-b's 4 invocations
    expect(projACand?.shadowReplay?.scannedInvocations).toBe(1);
    expect(projACand?.shadowReplay?.matchedFailureCount).toBe(1);

    // global candidate scanned all 5 invocations across both projects
    expect(globalCand?.shadowReplay?.scannedInvocations).toBe(5);
    expect(globalCand?.shadowReplay?.matchedFailureCount).toBe(1);

    // 4) buildShadowReplaySummary threshold & formatting boundary checks
    const mediumSummary = buildShadowReplaySummary({
      windowDays: 30,
      scannedInvocations: 20,
      matchedFailureCount: 4,
      potentialFalsePositiveCount: 1, // 1/5 = 0.2 <= 0.3 -> medium
      estimatedAvoidedTokens: 32_000,
      sampleMatches: ['  cmd   one  ', 'cmd one', 'x'.repeat(120), 'third-dropped'],
    });
    expect(mediumSummary.falsePositiveRate).toBe(0.2);
    expect(mediumSummary.confidenceLevel).toBe('medium');
    expect(mediumSummary.sampleMatches).toEqual(['cmd one', `${'x'.repeat(93)}...`]);
  });
});
