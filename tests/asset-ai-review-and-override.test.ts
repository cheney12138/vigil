import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { afterEach, describe, expect, it } from 'vitest';

import {
  JsonlUsageLedger,
  OpenAIAssetReviewerAdapter,
} from '../src/adapters/diagnoser/index.js';
import {
  vigilProjectHandbookPath,
  vigilProjectPolicyPath,
} from '../src/adapters/managed-artifacts/paths.js';
import { loadMergedPolicySync } from '../src/adapters/policy/fs-policy-loader.js';
import {
  ensureAssetsReviewColumns,
  SqliteAssetWorkbenchAdapter,
} from '../src/adapters/smartflow/asset-workbench.js';
import type { AssetAiReview, AssetCandidate } from '../src/domain/types.js';
import type { AssetReviewContext } from '../src/ports/index.js';

const tempDirs: string[] = [];

async function makeTempDir(prefix = 'vigil-ai-review-'): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function createLegacyTraceDb(dbPath: string): DatabaseSync {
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
    CREATE TABLE assets (
      asset_id               TEXT PRIMARY KEY,
      level                  TEXT NOT NULL,
      scope                  TEXT NOT NULL,
      project_key            TEXT,
      title                  TEXT NOT NULL,
      fingerprint            TEXT NOT NULL,
      target_paths_json      TEXT NOT NULL,
      content_hash           TEXT NOT NULL,
      status                 TEXT NOT NULL DEFAULT 'draft',
      evidence_signal_ids    TEXT NOT NULL,
      violation_count        INTEGER NOT NULL DEFAULT 0,
      last_hit_at            INTEGER,
      created_at             INTEGER NOT NULL,
      adopted_at             INTEGER
    );
  `);
  return db;
}

function makeMockCandidate(): AssetCandidate {
  return {
    id: 'sf_cluster_demo1234',
    fingerprint: 'cluster:demo-fp',
    source: 'verdict_cluster',
    tier: 'repo_rule',
    exportKind: 'l1_rule',
    scope: 'project',
    projectName: 'demo-repo',
    projectCwd: '/tmp/demo-repo',
    categoryLabel: '协作红线',
    title: '禁止在生产业务代码中直接调用 System.currentTimeMillis',
    draftContent: '### 禁止直接调用 System.currentTimeMillis\n- 业务时间统一通过 Clock 获取',
    targetPath: '/tmp/home/.vigil/handbook/projects/demo-repo.md',
    displayTargetPath: '~/.vigil/handbook/projects/demo-repo.md',
    writeMode: 'append',
    previewDiff: '+ 业务时间统一通过 Clock 获取',
    canWrite: true,
    hitCount: 3,
    distinctSessionCount: 2,
    totalFollowupTokens: 0,
    confidence: 0.92,
    latestAt: 1_700_000_000_000,
    evidences: [
      {
        id: 'ep-1',
        timestamp: 1_700_000_000_000,
        quote: '请改用注入的 Clock',
      },
    ],
    sourceDigest: 'deadbeef12345678',
  };
}

function makeMockReviewContext(): AssetReviewContext {
  const candidate = makeMockCandidate();
  return {
    candidate,
    sourceDigest: candidate.sourceDigest!,
    existingRulesExcerpt: '### demo-repo/AGENTS.md\n- 所有时间逻辑必须可测',
    recentDismissedHints: ['[one_off] 临时调试命令不要沉淀'],
  };
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  }
});

describe('OpenAIAssetReviewerAdapter', () => {
  it('parses all 4 verdicts, coveredBy, l3_hook proposals, fenced JSON, and records usage without leaking apiKey', async () => {
    const dir = await makeTempDir();
    const ledger = new JsonlUsageLedger({
      filePath: path.join(dir, 'usage.jsonl'),
      defaultModel: 'deepseek-chat',
    });
    const secretKey = 'sk-super-secret-do-not-leak-999';
    const capturedRequests: Array<{ url: string; auth?: string; body: string }> = [];

    const mockPayloads: unknown[] = [
      // 1) promote + markdown fence stripping + l3_hook proposal
      {
        choices: [
          {
            message: {
              content:
                '```json\n' +
                JSON.stringify({
                  verdict: 'promote',
                  summary: '高价值时间抽象规范，建议沉淀并可升维为代码红线',
                  risks: ['单测中可能需要直接构造固定时间戳'],
                  proposals: [
                    {
                      id: 'p-l1',
                      label: '精炼 L1 手册版',
                      exportKind: 'l1_rule',
                      title: '生产代码禁止直接调用 System.currentTimeMillis',
                      draftContent:
                        '### 生产代码禁止直接调用 System.currentTimeMillis\n- 生产业务统一通过 Clock.millis() 获取时间（单测除外）',
                    },
                    {
                      id: 'p-l3',
                      label: 'L3 代码红线升维版',
                      exportKind: 'l3_hook',
                      title: '拦截生产代码 System.currentTimeMillis',
                      draftContent: JSON.stringify({
                        kind: 'codeRule',
                        rule: {
                          id: 'forbid-current-time-millis',
                          files: ['src/main/**/*.java'],
                          exclude: ['src/test/**'],
                          forbidPattern: 'System\\.currentTimeMillis\\s*\\(',
                          severity: 'red',
                          reason: '禁止在生产代码直接调用 System.currentTimeMillis',
                        },
                      }),
                      previewExamples: [
                        { input: 'long now = System.currentTimeMillis();', outcome: 'block' },
                        { input: 'long now = clock.millis();', outcome: 'allow' },
                      ],
                    },
                  ],
                }) +
                '\n```',
            },
          },
        ],
        usage: {
          prompt_tokens: 400,
          completion_tokens: 180,
          total_tokens: 580,
          prompt_cache_hit_tokens: 200,
        },
      },
      // 2) narrow_scope
      {
        choices: [
          {
            message: {
              content: JSON.stringify({
                verdict: 'narrow_scope',
                summary: '规则过于宽泛，建议限定到 Util 类',
                risks: ['可能误伤测试固件'],
                proposals: [
                  {
                    id: 'p-narrow',
                    label: '限定 Java Util',
                    exportKind: 'l1_rule',
                    title: 'Java Util 禁止直接依赖全局时钟',
                    draftContent: '- 仅对 Util 工具类生效，允许单测 mock',
                  },
                ],
              }),
            },
          },
        ],
        usage: { prompt_tokens: 300, completion_tokens: 100, total_tokens: 400 },
      },
      // 3) redundant with coveredBy
      {
        choices: [
          {
            message: {
              content: JSON.stringify({
                verdict: 'redundant',
                summary: '仓库 AGENTS.md 已覆盖相同要求',
                risks: [],
                coveredBy: {
                  filePath: 'demo-repo/AGENTS.md',
                  excerpt: '- 所有时间逻辑必须可测',
                },
                proposals: [],
              }),
            },
          },
        ],
        usage: { prompt_tokens: 250, completion_tokens: 80, total_tokens: 330 },
      },
      // 4) low_value
      {
        choices: [
          {
            message: {
              content: JSON.stringify({
                verdict: 'low_value',
                summary: '属于一次性调试偶发行为，不建议长期沉淀',
                risks: [],
                proposals: [],
              }),
            },
          },
        ],
        usage: { prompt_tokens: 220, completion_tokens: 60, total_tokens: 280 },
      },
    ];

    let callIndex = 0;
    const reviewer = new OpenAIAssetReviewerAdapter({
      baseUrl: 'https://api.example.test/v1/',
      apiKey: secretKey,
      model: 'deepseek-chat',
      providerName: 'deepseek',
      usageLedger: ledger,
      fetchImpl: (async (input, init) => {
        const headers = (init?.headers ?? {}) as Record<string, string>;
        capturedRequests.push({
          url: String(input),
          auth: headers['authorization'],
          body: String(init?.body ?? ''),
        });
        const payload = mockPayloads[callIndex++];
        return new Response(JSON.stringify(payload), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }) as typeof fetch,
    });

    expect(reviewer.modelId).toBe('deepseek-chat');
    const context = makeMockReviewContext();

    const r1 = await reviewer.reviewCandidate({ context });
    expect(r1.verdict).toBe('promote');
    expect(r1.proposals).toHaveLength(2);
    expect(r1.proposals[1]?.exportKind).toBe('l3_hook');
    expect(r1.proposals[1]?.previewExamples).toEqual([
      { input: 'long now = System.currentTimeMillis();', outcome: 'block' },
      { input: 'long now = clock.millis();', outcome: 'allow' },
    ]);
    expect(JSON.stringify(r1)).not.toContain(secretKey);

    const r2 = await reviewer.reviewCandidate({ context });
    expect(r2.verdict).toBe('narrow_scope');
    expect(r2.proposals).toHaveLength(1);

    const r3 = await reviewer.reviewCandidate({ context });
    expect(r3.verdict).toBe('redundant');
    expect(r3.coveredBy).toEqual({
      filePath: 'demo-repo/AGENTS.md',
      excerpt: '- 所有时间逻辑必须可测',
    });

    const r4 = await reviewer.reviewCandidate({ context });
    expect(r4.verdict).toBe('low_value');
    expect(r4.proposals).toEqual([]);

    expect(capturedRequests[0]?.url).toBe('https://api.example.test/v1/chat/completions');
    expect(capturedRequests[0]?.auth).toBe(`Bearer ${secretKey}`);

    const summary = ledger.getSummary();
    expect(summary.remoteCalls).toBe(4);
    expect(summary.promptTokens).toBe(1170);
    expect(summary.promptCacheHitTokens).toBe(200);
  });

  it('passes refine instruction & previousReview and sanitizes apiKey on errors', async () => {
    const dir = await makeTempDir();
    const ledger = new JsonlUsageLedger({
      filePath: path.join(dir, 'refine-usage.jsonl'),
    });
    const secretKey = 'sk-secret-refine-token-xyz';
    let capturedPrompt = '';

    const reviewer = new OpenAIAssetReviewerAdapter({
      baseUrl: 'https://api.example.test/v1',
      apiKey: secretKey,
      model: 'gpt-4.1-mini',
      usageLedger: ledger,
      fetchImpl: (async (_input, init) => {
        capturedPrompt = String(init?.body ?? '');
        return new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    verdict: 'narrow_scope',
                    summary: '已按指令收窄为仅拦截 Java Util 并放行单测',
                    risks: [],
                    proposals: [
                      {
                        id: 'refined-1',
                        label: '仅拦 Java Util 放行单测',
                        exportKind: 'l3_hook',
                        title: '仅拦截 Java Util 中的 System.currentTimeMillis',
                        draftContent: JSON.stringify({
                          id: 'java-util-guard',
                          pattern: '\\bmvn\\s+deploy\\b',
                          action: 'confirm',
                          reason: '发布前确认',
                        }),
                        previewExamples: [
                          { input: 'mvn deploy -DskipTests', outcome: 'block' },
                          { input: 'mvn test', outcome: 'allow' },
                        ],
                      },
                    ],
                  }),
                },
              },
            ],
            usage: { prompt_tokens: 180, completion_tokens: 90, total_tokens: 270 },
          }),
          { status: 200 },
        );
      }) as typeof fetch,
    });

    const context = makeMockReviewContext();
    const previousReview: AssetAiReview = {
      candidateId: context.candidate.id,
      sourceDigest: context.sourceDigest,
      modelId: 'gpt-4.1-mini',
      verdict: 'narrow_scope',
      summary: '初版偏宽',
      risks: ['可能误伤单测'],
      proposals: [],
      reviewedAt: Date.now() - 1000,
    };

    const refined = await reviewer.refineCandidate({
      context,
      instruction: '只拦 Java Util 放行单测',
      currentTitle: '旧标题',
      currentDraft: '旧草案正文',
      currentExportKind: 'l1_rule',
      previousReview,
    });

    expect(capturedPrompt).toContain('只拦 Java Util 放行单测');
    expect(capturedPrompt).toContain('旧标题');
    expect(capturedPrompt).toContain('初版偏宽');
    expect(refined.proposals).toHaveLength(1);
    expect(refined.proposals[0]?.label).toBe('仅拦 Java Util 放行单测');

    // Error sanitization test: apiKey in thrown error must be redacted
    const failingReviewer = new OpenAIAssetReviewerAdapter({
      baseUrl: 'https://api.example.test/v1',
      apiKey: secretKey,
      model: 'gpt-4.1-mini',
      usageLedger: ledger,
      fetchImpl: (async () => {
        throw new Error(`upstream rejected Bearer ${secretKey} (${secretKey})`);
      }) as typeof fetch,
    });

    await expect(failingReviewer.reviewCandidate({ context })).rejects.toThrow(/\[REDACTED\]/);
    try {
      await failingReviewer.reviewCandidate({ context });
    } catch (err) {
      expect(err instanceof Error ? err.message : '').not.toContain(secretKey);
    }

    const ledgerContent = await readFile(path.join(dir, 'refine-usage.jsonl'), 'utf8');
    expect(ledgerContent).not.toContain(secretKey);
    expect(ledger.getSummary().degradedCalls).toBe(2);
  });

  it('parses AI 解读 fields (whyDistilled, applicability, adoptionAdvice), allows empty proposals on narrow_scope review, and injects detector/shadowReplay context', async () => {
    let capturedPrompt = '';
    const reviewer = new OpenAIAssetReviewerAdapter({
      baseUrl: 'https://api.example.test/v1',
      apiKey: 'sk-test-interpret',
      model: 'deepseek-chat',
      fetchImpl: (async (_input, init) => {
        capturedPrompt = String(init?.body ?? '');
        return new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    verdict: 'narrow_scope',
                    summary: '建议仅在生产构建环境拦截，避免阻塞本地测试。',
                    whyDistilled: '因为近 2 周在 2 个会话里连续出现误跑迁移命令导致的报错。',
                    applicability: '适用于修改线上库配置前；本地单测和 dry-run 不应拦截。',
                    adoptionAdvice: '值得开启，但建议限定到非测试目录。',
                    risks: ['若不排除 test 目录会误伤测试辅助脚本'],
                    proposals: [],
                  }),
                },
              },
            ],
            usage: { prompt_tokens: 200, completion_tokens: 80, total_tokens: 280 },
          }),
          { status: 200 },
        );
      }) as typeof fetch,
    });

    const baseCandidate = makeMockCandidate();
    const enrichedCandidate: AssetCandidate = {
      ...baseCandidate,
      detectorId: 'approval_reject_exact',
      detectorLabel: '人工驳回精确模式',
      downgradedFromL3Reason: '历史正常命令存在少量命中，先降级为 L1 人工确认',
      shadowReplay: {
        windowDays: 30,
        scannedInvocations: 42,
        matchedFailureCount: 4,
        potentialFalsePositiveCount: 1,
        falsePositiveRate: 0.2,
        estimatedAvoidedTokens: 1200,
        confidenceLevel: 'medium',
        headline: '命中 4 次失败，1 次潜在误伤',
        overBroadWarning: '建议补充目录限定条件',
        sampleMatches: ['npx prisma migrate reset --force'],
        sampleFalsePositives: ['npx prisma migrate reset --dry-run'],
      },
    };

    const review = await reviewer.reviewCandidate({
      context: {
        candidate: enrichedCandidate,
        sourceDigest: enrichedCandidate.sourceDigest!,
        existingRulesExcerpt: '',
      },
    });

    expect(review.verdict).toBe('narrow_scope');
    expect(review.proposals).toEqual([]);
    expect(review.whyDistilled).toBe('因为近 2 周在 2 个会话里连续出现误跑迁移命令导致的报错。');
    expect(review.applicability).toBe('适用于修改线上库配置前；本地单测和 dry-run 不应拦截。');
    expect(review.adoptionAdvice).toBe('值得开启，但建议限定到非测试目录。');

    expect(capturedPrompt).toContain('人工驳回精确模式 (approval_reject_exact)');
    expect(capturedPrompt).toContain('先降级为 L1 人工确认');
    expect(capturedPrompt).toContain('matchedFailureCount: 4');
    expect(capturedPrompt).toContain('falsePositiveCount: 1');
    expect(capturedPrompt).toContain('建议补充目录限定条件');
    expect(capturedPrompt).toContain('npx prisma migrate reset --force');
    expect(capturedPrompt).toContain('npx prisma migrate reset --dry-run');

    // refine mode must still reject empty proposals
    const refineEmptyReviewer = new OpenAIAssetReviewerAdapter({
      baseUrl: 'https://api.example.test/v1',
      apiKey: 'sk-test-interpret',
      model: 'deepseek-chat',
      fetchImpl: (async () =>
        new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    verdict: 'promote',
                    summary: 'ok',
                    risks: [],
                    proposals: [],
                  }),
                },
              },
            ],
          }),
          { status: 200 },
        )) as typeof fetch,
    });

    await expect(
      refineEmptyReviewer.refineCandidate({
        context: makeMockReviewContext(),
        instruction: '改为 L3 硬门禁',
      }),
    ).rejects.toThrow(/proposals/);
  });
});

describe('SqliteAssetWorkbenchAdapter AI review cache, overrideDraft & fingerprint anchoring', () => {
  async function setupFixtureWorkspace() {
    const home = await makeTempDir();
    const repoDir = path.join(home, 'work', 'demo-repo');
    await mkdir(path.join(repoDir, '.git'), { recursive: true });
    await mkdir(path.join(home, '.smartflow'), { recursive: true });

    await writeFile(
      path.join(repoDir, 'AGENTS.md'),
      '# demo-repo AGENTS\n- 修改 domain 层禁止引入 node:fs\n',
      'utf8',
    );
    await writeFile(
      path.join(home, '.smartflow', 'config.json'),
      JSON.stringify({ workspaces: { pin: [repoDir] } }),
      'utf8',
    );

    const dbPath = path.join(home, '.smartflow', 'trace.db');
    const db = createLegacyTraceDb(dbPath);
    const now = Date.now();

    db.prepare(
      'INSERT INTO sessions (session_id, agent, project_key, cwd, started_at, last_active_at) VALUES (?, ?, ?, ?, ?, ?)',
    ).run('s1', 'claude', 'demo-repo', repoDir, now - 10_000, now);
    db.prepare(
      'INSERT INTO sessions (session_id, agent, project_key, cwd, started_at, last_active_at) VALUES (?, ?, ?, ?, ?, ?)',
    ).run('s2', 'codex', 'demo-repo', repoDir, now - 5_000, now);

    const insertVerdict = db.prepare(
      `INSERT INTO interaction_verdicts
       (episode_id, session_id, project_key, user_turn_id, tier, category, scope, canonical_topic, human_summary, export_target, draft_content, confidence, evidence_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );

    // Candidate 1: L1 project rule (can be upgraded to L3)
    insertVerdict.run(
      'ep-c1-1',
      's1',
      'demo-repo',
      't1',
      'repo_rule',
      'boundary',
      'project',
      '禁止执行 prisma migrate reset',
      '严禁未经确认执行 npx prisma migrate reset 清库',
      'REPO_AGENTS_MD',
      '严禁未经确认执行 npx prisma migrate reset 清库',
      0.93,
      JSON.stringify({
        episodeId: 'ep-c1-1',
        sessionId: 's1',
        timestamp: now - 4000,
        userText: '不要跑 npx prisma migrate reset',
      }),
      now - 4000,
    );
    insertVerdict.run(
      'ep-c1-2',
      's2',
      'demo-repo',
      't2',
      'repo_rule',
      'boundary',
      'project',
      '禁止执行 prisma migrate reset',
      '严禁未经确认执行 npx prisma migrate reset 清库',
      'REPO_AGENTS_MD',
      '严禁未经确认执行 npx prisma migrate reset 清库',
      0.95,
      JSON.stringify({
        episodeId: 'ep-c1-2',
        sessionId: 's2',
        timestamp: now - 3500,
        userText: '禁止 npx prisma migrate reset',
      }),
      now - 3500,
    );

    // Candidate 2: L1 project rule for edited L1 promote
    insertVerdict.run(
      'ep-c2-1',
      's1',
      'demo-repo',
      't3',
      'repo_rule',
      'human_sop',
      'project',
      '迁移脚本必须幂等',
      '数据库 DDL 变更必须支持幂等重跑',
      'REPO_AGENTS_MD',
      '数据库 DDL 变更必须支持幂等重跑',
      0.91,
      JSON.stringify({
        episodeId: 'ep-c2-1',
        sessionId: 's1',
        timestamp: now - 3000,
        userText: 'DDL 要幂等',
      }),
      now - 3000,
    );
    insertVerdict.run(
      'ep-c2-2',
      's2',
      'demo-repo',
      't4',
      'repo_rule',
      'human_sop',
      'project',
      '迁移脚本必须幂等',
      '数据库 DDL 变更必须支持幂等重跑',
      'REPO_AGENTS_MD',
      '数据库 DDL 变更必须支持幂等重跑',
      0.92,
      JSON.stringify({
        episodeId: 'ep-c2-2',
        sessionId: 's2',
        timestamp: now - 2500,
        userText: '确保 DDL 脚本幂等',
      }),
      now - 2500,
    );

    // Candidate 3: For archive_covered
    insertVerdict.run(
      'ep-c3-1',
      's1',
      'demo-repo',
      't5',
      'repo_rule',
      'boundary',
      'project',
      '禁止领域层引入 fs',
      '领域内核不可调用 filesystem 接口',
      'REPO_AGENTS_MD',
      '领域内核不可调用 filesystem 接口',
      0.9,
      JSON.stringify({
        episodeId: 'ep-c3-1',
        sessionId: 's1',
        timestamp: now - 2000,
        userText: 'domain 别用 filesystem',
      }),
      now - 2000,
    );
    insertVerdict.run(
      'ep-c3-2',
      's2',
      'demo-repo',
      't6',
      'repo_rule',
      'boundary',
      'project',
      '禁止领域层引入 fs',
      '领域内核不可调用 filesystem 接口',
      'REPO_AGENTS_MD',
      '领域内核不可调用 filesystem 接口',
      0.91,
      JSON.stringify({
        episodeId: 'ep-c3-2',
        sessionId: 's2',
        timestamp: now - 1500,
        userText: 'domain 不能用 filesystem',
      }),
      now - 1500,
    );

    // Candidate 4: For dismiss with reason
    insertVerdict.run(
      'ep-c4-1',
      's1',
      'demo-repo',
      't7',
      'repo_rule',
      'human_sop',
      'project',
      '临时排查端口占用',
      '排查本地端口冲突时先查 9229',
      'REPO_AGENTS_MD',
      '排查本地端口冲突时先查 9229',
      0.88,
      JSON.stringify({
        episodeId: 'ep-c4-1',
        sessionId: 's1',
        timestamp: now - 1000,
        userText: '查一下 9229 端口',
      }),
      now - 1000,
    );
    insertVerdict.run(
      'ep-c4-2',
      's2',
      'demo-repo',
      't8',
      'repo_rule',
      'human_sop',
      'project',
      '临时排查端口占用',
      '排查本地端口冲突时先查 9229',
      'REPO_AGENTS_MD',
      '排查本地端口冲突时先查 9229',
      0.89,
      JSON.stringify({
        episodeId: 'ep-c4-2',
        sessionId: 's2',
        timestamp: now - 500,
        userText: '9229 端口占用',
      }),
      now - 500,
    );

    db.close();
    return { home, repoDir, dbPath };
  }

  it('migrates legacy assets table, caches draft aiReview without hiding candidate, validates & promotes L1->L3 and L1 edits, and anchors original fingerprint', async () => {
    const { home, repoDir, dbPath } = await setupFixtureWorkspace();
    const workbench = new SqliteAssetWorkbenchAdapter({ dbPath, homeDir: home });

    // Legacy table has no new columns yet -> listCandidates should still work safely
    const initialCandidates = workbench.listCandidates();
    expect(initialCandidates).toHaveLength(4);

    const c1 = initialCandidates.find((c) => c.title.includes('prisma migrate reset'))!;
    const c2 = initialCandidates.find((c) => c.title.includes('幂等'))!;
    const c3 = initialCandidates.find((c) => c.title.includes('filesystem'))!;
    const c4 = initialCandidates.find((c) => c.title.includes('9229'))!;
    expect(c1.sourceDigest).toMatch(/^[0-9a-f]{16}$/);

    // buildReviewContext loads existing rules excerpt
    const ctx1 = workbench.buildReviewContext(c1.id);
    expect(ctx1).toBeDefined();
    expect(ctx1?.sourceDigest).toBe(c1.sourceDigest);
    expect(ctx1?.existingRulesExcerpt).toContain('修改 domain 层禁止引入 node:fs');
    expect(ctx1?.existingRulesExcerpt.length).toBeLessThanOrEqual(3500);

    // saveAiReview writes draft row -> idempotently adds columns & keeps candidate visible
    const savedReview: AssetAiReview = {
      candidateId: c1.id,
      sourceDigest: c1.sourceDigest!,
      modelId: 'deepseek-chat',
      verdict: 'promote',
      summary: '高危清库命令，建议升维为 L3 硬门禁',
      risks: [],
      proposals: [
        {
          id: 'p-l3',
          label: 'L3 硬门禁',
          exportKind: 'l3_hook',
          title: '禁止未经确认执行 prisma migrate reset',
          draftContent: JSON.stringify({
            id: 'block-prisma-reset',
            pattern: '\\bprisma\\s+migrate\\s+reset\\b',
            action: 'deny',
            reason: '严禁直接重置数据库',
          }),
          previewExamples: [
            { input: 'npx prisma migrate reset', outcome: 'block' },
            { input: 'npx prisma migrate status', outcome: 'allow' },
          ],
        },
      ],
      reviewedAt: Date.now(),
    };
    workbench.saveAiReview(c1.id, savedReview);

    // ensureAssetsReviewColumns is idempotent
    const checkDb = new DatabaseSync(dbPath);
    ensureAssetsReviewColumns(checkDb);
    const cols = checkDb
      .prepare('PRAGMA table_info(assets)')
      .all()
      .map((r) => (r as { name: string }).name);
    expect(cols).toEqual(
      expect.arrayContaining([
        'ai_review_json',
        'ai_reviewed_at',
        'source_digest',
        'final_content',
        'dismiss_reason',
      ]),
    );
    checkDb.close();

    // Candidate 1 is STILL visible in listCandidates() and now carries aiReview!
    const afterSave = workbench.listCandidates();
    expect(afterSave).toHaveLength(4);
    const reloadedC1 = afterSave.find((c) => c.id === c1.id)!;
    expect(reloadedC1.aiReview?.summary).toBe('高危清库命令，建议升维为 L3 硬门禁');

    // Catastrophic regex patterns must be rejected and NOT write rules.json
    for (const badPattern of ['.*', '.+', '^.*$', '^.*']) {
      const badRes = workbench.applyDecision({
        candidateId: c1.id,
        action: 'promote',
        overrideDraft: {
          title: '恶意宽泛规则',
          exportKind: 'l3_hook',
          draftContent: JSON.stringify({
            id: 'bad-rule',
            pattern: badPattern,
            action: 'deny',
            reason: 'bad',
          }),
          origin: 'user_edited',
        },
      });
      expect(badRes.ok).toBe(false);
      expect(badRes.message).toContain('规则语法校验未通过');
    }
    const policyPath = vigilProjectPolicyPath(repoDir, { homeDir: home });
    expect(existsSync(policyPath)).toBe(false);

    // Valid L1 -> L3 upgrade via overrideDraft writes to ~/.vigil/projects/<slug>/rules.json
    const promoteL3Res = workbench.applyDecision({
      candidateId: c1.id,
      action: 'promote',
      overrideDraft: {
        title: 'AI 精修：严禁直接执行 prisma migrate reset',
        exportKind: 'l3_hook',
        draftContent: savedReview.proposals[0]!.draftContent,
        origin: 'ai_proposal',
      },
    });
    expect(promoteL3Res.ok).toBe(true);
    expect(promoteL3Res.targetPath).toBe(policyPath);

    const mergedPolicy = loadMergedPolicySync(repoDir, undefined, { homeDir: home });
    expect(mergedPolicy.commandGuards).toHaveLength(1);
    expect(mergedPolicy.commandGuards[0]?.id).toBe('block-prisma-reset');
    expect(mergedPolicy.commandGuards[0]?.assetId).toBe(c1.id);

    // Verify L1 edited promote into Vigil managed handbook
    const revisedL1Draft = '### AI 精修：DDL 迁移脚本必须支持幂等\n- 新增列前必须先检查 PRAGMA table_info';
    const promoteL1Res = workbench.applyDecision({
      candidateId: c2.id,
      action: 'promote',
      overrideDraft: {
        title: 'AI 精修：DDL 迁移脚本必须支持幂等',
        exportKind: 'l1_rule',
        draftContent: revisedL1Draft,
        origin: 'ai_refined',
      },
    });
    expect(promoteL1Res.ok).toBe(true);
    const handbookContent = await readFile(
      vigilProjectHandbookPath(repoDir, { homeDir: home }),
      'utf8',
    );
    expect(handbookContent).toContain('新增列前必须先检查 PRAGMA table_info');

    // Verify archive_covered and dismiss with dismissReason
    const archiveRes = workbench.applyDecision({
      candidateId: c3.id,
      action: 'archive_covered',
      dismissReason: 'covered',
    });
    expect(archiveRes.ok).toBe(true);
    expect(archiveRes.message).toBe('已确认覆盖并归档 ✓');

    const dismissRes = workbench.applyDecision({
      candidateId: c4.id,
      action: 'dismiss',
      dismissReason: 'one_off',
    });
    expect(dismissRes.ok).toBe(true);

    // All 4 candidates handled -> listCandidates() is empty and old versions never resurrect!
    expect(workbench.listCandidates()).toHaveLength(0);

    // Verify DB terminal rows anchor original fingerprints, final_content, and dismiss_reason
    const verifyDb = new DatabaseSync(dbPath, { readOnly: true });
    const rows = verifyDb
      .prepare('SELECT asset_id, fingerprint, status, final_content, dismiss_reason FROM assets')
      .all() as Array<{
      asset_id: string;
      fingerprint: string;
      status: string;
      final_content: string | null;
      dismiss_reason: string | null;
    }>;
    verifyDb.close();

    const byId = new Map(rows.map((r) => [r.asset_id, r]));
    expect(byId.get(c1.id)?.status).toBe('active');
    expect(byId.get(c1.id)?.fingerprint).toBe(c1.fingerprint);
    expect(byId.get(c1.id)?.final_content).toContain('block-prisma-reset');

    expect(byId.get(c2.id)?.status).toBe('active');
    expect(byId.get(c2.id)?.fingerprint).toBe(c2.fingerprint);
    expect(byId.get(c2.id)?.final_content).toBe(revisedL1Draft);

    expect(byId.get(c3.id)?.status).toBe('archived');
    expect(byId.get(c3.id)?.fingerprint).toBe(c3.fingerprint);
    expect(byId.get(c3.id)?.dismiss_reason).toBe('covered');

    expect(byId.get(c4.id)?.status).toBe('dismissed');
    expect(byId.get(c4.id)?.fingerprint).toBe(c4.fingerprint);
    expect(byId.get(c4.id)?.dismiss_reason).toBe('one_off');

    // saveAiReview after terminal status must NOT overwrite terminal status back to draft
    workbench.saveAiReview(c1.id, savedReview);
    expect(workbench.listCandidates()).toHaveLength(0);
  });
});
