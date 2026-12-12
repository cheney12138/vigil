import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import {
  LlmConfigManager,
  OpenAIAssetReviewerAdapter,
  OpenAICompatibleDiagnoserAdapter,
  OpenAIProjectRetrospectiveSynthesizer,
  testLlmEndpoint,
} from '../../src/adapters/diagnoser/index.js';
import { OpenAISemanticJudgeAdapter } from '../../src/adapters/diagnoser/openai-semantic-judge.js';
import {
  describeLlmUsageReason,
  JsonlUsageLedger,
} from '../../src/adapters/diagnoser/usage-ledger.js';
import type { ProjectCausalDossier } from '../../src/domain/distillation/index.js';
import type { Episode, FactEvent, L2DiagnosisRequest, SignalAtom } from '../../src/domain/types.js';
import type { AssetReviewContext, LlmUsageRecord } from '../../src/ports/index.js';

const tempDirs: string[] = [];

async function makeTempDir(prefix = 'vigil-usage-audit-'): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  }
});

function makeRecord(overrides: Partial<LlmUsageRecord> = {}): LlmUsageRecord {
  return {
    ts: 1_760_000_000_000,
    provider: 'deepseek',
    model: 'deepseek-chat',
    sessionId: 'sess-1',
    targetId: 'ep-1',
    reason: 'episode_closed',
    outcome: 'remote_call',
    promptTokens: 100,
    completionTokens: 50,
    totalTokens: 150,
    promptCacheHitTokens: 20,
    latencyMs: 300,
    ...overrides,
  };
}

function createBaseDossier(): ProjectCausalDossier {
  return {
    projectKey: 'proj-vigil',
    projectName: 'Vigil',
    projectCwd: '/Users/alice/work/agentBuild',
    generatedAt: 1_760_000_000_000,
    stats: {
      sessionCount: 2,
      turnCount: 10,
      totalExecErrors: 1,
      totalCorrections: 0,
      agentsBreakdown: { pi: 2 },
    },
    debugEpisodes: [],
    correctionEpisodes: [],
    hotspotFiles: [],
    commandRecipes: [],
    existingRuleDocs: [],
    observedCommandCorpus: [],
  };
}

describe('JsonlUsageLedger audit snapshot & reason mapping', () => {
  it('aggregates today / last7Days / allTime across day and 7-day boundaries and replays JSONL cleanly', async () => {
    const dir = await makeTempDir();
    const ledgerPath = path.join(dir, 'usage-ledger.jsonl');

    const nowDate = new Date(2026, 11, 12, 15, 30, 0, 0);
    const nowMs = nowDate.getTime();
    const todayStart = new Date(2026, 11, 12, 0, 0, 0, 0).getTime();
    const last7DaysStart = nowMs - 7 * 24 * 60 * 60 * 1000;

    // 预置一行损坏 JSONL + 一行跨 7 天记录，验证容错回放与全量统计
    const oldEntry = makeRecord({
      ts: last7DaysStart - 1,
      reason: 'manual_request',
      outcome: 'remote_call',
      promptTokens: 1000,
      completionTokens: 200,
      totalTokens: 1200,
      promptCacheHitTokens: 100,
      latencyMs: 900,
    });
    await writeFile(
      ledgerPath,
      `${JSON.stringify(oldEntry)}\n{broken json line\n`,
      'utf8',
    );

    const ledger = new JsonlUsageLedger({ filePath: ledgerPath });

    // 恰好在 7 天窗口起点
    ledger.record(
      makeRecord({
        ts: last7DaysStart,
        reason: 'alert_review',
        outcome: 'remote_call',
        promptTokens: 400,
        completionTokens: 100,
        totalTokens: 500,
        promptCacheHitTokens: 50,
        latencyMs: 400,
      }),
    );

    // 昨天（todayStart - 1ms）：属于 last7Days，不属于 today
    ledger.record(
      makeRecord({
        ts: todayStart - 1,
        reason: 'asset_review',
        outcome: 'local_hit',
        promptTokens: 0,
        completionTokens: 0,
        totalTokens: 0,
        promptCacheHitTokens: 0,
        latencyMs: 0,
      }),
    );

    // 今天起点：remote_call
    ledger.record(
      makeRecord({
        ts: todayStart,
        reason: 'project_retrospective',
        outcome: 'remote_call',
        promptTokens: 2000,
        completionTokens: 500,
        totalTokens: 2500,
        promptCacheHitTokens: 600,
        latencyMs: 800,
      }),
    );

    // 今天：degraded 但仍消耗了 token（必须如实统计 token，且不拉偏 remote avgLatencyMs）
    ledger.record(
      makeRecord({
        ts: todayStart + 60_000,
        reason: 'project_retrospective',
        outcome: 'degraded',
        promptTokens: 300,
        completionTokens: 700,
        totalTokens: 1000,
        promptCacheHitTokens: 0,
        latencyMs: 9999,
      }),
    );

    const snap = ledger.getAuditSnapshot({ nowMs });
    expect(snap.generatedAt).toBe(nowMs);
    expect(snap.ledgerPath).toBe(ledgerPath);

    // today: 2 条记录（1 remote_call + 1 degraded）
    expect(snap.today).toMatchObject({
      remoteCalls: 1,
      localCacheHits: 0,
      degradedCalls: 1,
      promptTokens: 2300,
      completionTokens: 1200,
      totalTokens: 3500,
      promptCacheHitTokens: 600,
      avgLatencyMs: 800,
      lastCallAt: todayStart + 60_000,
    });

    // last7Days: today 2 条 + yesterday 1 local_hit + last7DaysStart 1 remote_call
    expect(snap.last7Days).toMatchObject({
      remoteCalls: 2,
      localCacheHits: 1,
      degradedCalls: 1,
      promptTokens: 2700,
      completionTokens: 1300,
      totalTokens: 4000,
      promptCacheHitTokens: 650,
      avgLatencyMs: 600, // (800 + 400) / 2
      lastCallAt: todayStart + 60_000,
    });

    // allTime: last7Days + oldEntry
    expect(snap.allTime).toMatchObject({
      remoteCalls: 3,
      localCacheHits: 1,
      degradedCalls: 1,
      promptTokens: 3700,
      completionTokens: 1500,
      totalTokens: 5200,
      promptCacheHitTokens: 750,
      avgLatencyMs: 700, // (900 + 400 + 800) / 3
      lastCallAt: todayStart + 60_000,
    });

    // 模拟进程重启后重新回放 JSONL，结果完全一致
    const replayed = new JsonlUsageLedger({ filePath: ledgerPath });
    const replayedSnap = replayed.getAuditSnapshot({ nowMs });
    expect(replayedSnap.today).toEqual(snap.today);
    expect(replayedSnap.last7Days).toEqual(snap.last7Days);
    expect(replayedSnap.allTime).toEqual(snap.allTime);
    expect(replayedSnap.recentRecords).toEqual(snap.recentRecords);
  });

  it('maps all 8 known reasons and merges unknown reasons into other, sorted by totalTokens desc', async () => {
    const dir = await makeTempDir();
    const ledger = new JsonlUsageLedger({ filePath: path.join(dir, 'reasons.jsonl') });

    const expectedDescriptions: ReadonlyArray<readonly [string, string, string]> = [
      ['project_retrospective', '项目深度复盘', '仅手动点击复盘时触发'],
      ['alert_review', '异常告警诊断', '出现红色异常或卡死时自动触发'],
      ['episode_closed', '片段复盘诊断', '高耗时或异常执行片段结束后触发'],
      ['manual_request', '灵动岛手动解读', '点击灵动岛 AI 图标时触发'],
      ['distill_semantic_judge', '经验语义精判', '闲时或手动触发纠偏片段精判'],
      ['asset_review', '经验 AI 复核', '在经验卡片点击 AI 复核时触发'],
      ['asset_refine', '经验追问改写', '在经验卡片发起追问微调时触发'],
      ['connectivity_test', '模型连通测试', '在设置页点击测试连通时触发'],
    ];

    for (const [reason, label, triggerNote] of expectedDescriptions) {
      expect(describeLlmUsageReason(reason)).toEqual({ reason, label, triggerNote });
    }
    expect(describeLlmUsageReason('some_unknown_reason')).toEqual({
      reason: 'other',
      label: '其他 AI 调用',
      triggerNote: '其他模型请求',
    });

    const nowMs = 1_760_000_100_000;
    ledger.record(makeRecord({ ts: nowMs - 10, reason: 'connectivity_test', totalTokens: 50 }));
    ledger.record(makeRecord({ ts: nowMs - 9, reason: 'project_retrospective', totalTokens: 5000 }));
    ledger.record(makeRecord({ ts: nowMs - 8, reason: 'mystery_a', totalTokens: 300 }));
    ledger.record(makeRecord({ ts: nowMs - 7, reason: 'mystery_b', totalTokens: 400 }));
    ledger.record(makeRecord({ ts: nowMs - 6, reason: 'alert_review', totalTokens: 700 }));
    ledger.record(makeRecord({ ts: nowMs - 5, reason: 'episode_closed', totalTokens: 0 }));
    ledger.record(makeRecord({ ts: nowMs - 4, reason: 'manual_request', totalTokens: 0 }));
    ledger.record(makeRecord({ ts: nowMs - 3, reason: 'manual_request', totalTokens: 0 }));

    const snap = ledger.getAuditSnapshot({ nowMs });
    expect(snap.allTime.byCategory.map((c) => c.reason)).toEqual([
      'project_retrospective', // 5000
      'other', // 300 + 400 = 700, 2 calls
      'alert_review', // 700, 1 call (tie-break by call count desc)
      'connectivity_test', // 50
      'manual_request', // 0, 2 calls
      'episode_closed', // 0, 1 call
    ]);

    const otherCat = snap.allTime.byCategory.find((c) => c.reason === 'other');
    expect(otherCat).toMatchObject({
      label: '其他 AI 调用',
      triggerNote: '其他模型请求',
      remoteCalls: 2,
      totalTokens: 700,
    });
  });

  it('sorts recentRecords in reverse ts/write order and clamps limit to 1..500 (default 200)', async () => {
    const dir = await makeTempDir();
    const ledger = new JsonlUsageLedger({ filePath: path.join(dir, 'recent.jsonl') });

    for (let i = 0; i < 510; i += 1) {
      ledger.record(
        makeRecord({
          ts: 1_760_000_000_000 + Math.floor(i / 2) * 1000,
          targetId: `target-${i}`,
        }),
      );
    }

    const defaultSnap = ledger.getAuditSnapshot();
    expect(defaultSnap.recentRecords).toHaveLength(200);
    // 508 和 509 同 ts，写入更晚的 509 排在最前面
    expect(defaultSnap.recentRecords[0]?.targetId).toBe('target-509');
    expect(defaultSnap.recentRecords[1]?.targetId).toBe('target-508');

    expect(ledger.getAuditSnapshot({ limit: 0 }).recentRecords).toHaveLength(1);
    expect(ledger.getAuditSnapshot({ limit: 5 }).recentRecords).toHaveLength(5);
    expect(ledger.getAuditSnapshot({ limit: 999 }).recentRecords).toHaveLength(500);
  });
});

describe('All 5 LLM adapters truthful usage accounting on failure & connectivity test', () => {
  it('OpenAIProjectRetrospectiveSynthesizer records real 26384 spent tokens when truncated JSON throws', async () => {
    const dir = await makeTempDir();
    const ledger = new JsonlUsageLedger({ filePath: path.join(dir, 'retro.jsonl') });

    const synth = new OpenAIProjectRetrospectiveSynthesizer({
      baseUrl: 'https://api.deepseek.com/v1',
      apiKey: 'sk-retro-test',
      model: 'deepseek-v4.1-flash',
      usageLedger: ledger,
      fetchImpl: (async () =>
        new Response(
          JSON.stringify({
            choices: [
              {
                finish_reason: 'length',
                message: { content: '{"executiveSummary": "truncated...' },
              },
            ],
            usage: {
              prompt_tokens: 10000,
              completion_tokens: 16384,
              total_tokens: 26384,
              prompt_cache_hit_tokens: 4096,
            },
          }),
          { status: 200 },
        )) as typeof fetch,
    });

    await expect(synth.synthesize(createBaseDossier())).rejects.toThrow('单项目深度复盘失败');

    const audit = ledger.getAuditSnapshot();
    expect(audit.allTime.degradedCalls).toBe(1);
    expect(audit.allTime.totalTokens).toBe(26384);
    expect(audit.recentRecords).toHaveLength(1);
    expect(audit.recentRecords[0]).toMatchObject({
      reason: 'project_retrospective',
      outcome: 'degraded',
      promptTokens: 10000,
      completionTokens: 16384,
      totalTokens: 26384,
      promptCacheHitTokens: 4096,
    });
  });

  it('OpenAIAssetReviewerAdapter, OpenAISemanticJudgeAdapter, and OpenAICompatibleDiagnoserAdapter record real spent tokens when JSON parsing fails', async () => {
    const dir = await makeTempDir();
    const ledger = new JsonlUsageLedger({ filePath: path.join(dir, 'adapters-fail.jsonl') });
    const TS = 1_760_000_000_000;

    // 1. AssetReviewer
    const reviewContext: AssetReviewContext = {
      candidate: {
        id: 'cand-fail',
        fingerprint: 'fp-fail',
        source: 'verdict_cluster',
        tier: 'repo_rule',
        exportKind: 'l1_rule',
        scope: 'project',
        projectName: 'Vigil',
        categoryLabel: '规范',
        title: '测试规则',
        draftContent: '- 约束内容',
        targetPath: '/tmp/rule.md',
        displayTargetPath: '~/.vigil/rule.md',
        writeMode: 'append',
        previewDiff: '+ 约束内容',
        canWrite: true,
        hitCount: 2,
        distinctSessionCount: 1,
        totalFollowupTokens: 0,
        confidence: 0.9,
        latestAt: TS,
        evidences: [{ id: 'ev-1', timestamp: TS, quote: '证据' }],
      },
      sourceDigest: 'digest-fail',
      existingRulesExcerpt: '',
    };

    const reviewer = new OpenAIAssetReviewerAdapter({
      baseUrl: 'https://api.example.com/v1',
      apiKey: 'sk-rev',
      model: 'gpt-4o-mini',
      usageLedger: ledger,
      fetchImpl: (async () =>
        new Response(
          JSON.stringify({
            choices: [{ message: { content: 'not valid json {' } }],
            usage: { prompt_tokens: 500, completion_tokens: 120, total_tokens: 620 },
          }),
          { status: 200 },
        )) as typeof fetch,
    });
    await expect(reviewer.reviewCandidate({ context: reviewContext })).rejects.toThrow(
      'AI 资产复核失败',
    );

    // 2. SemanticJudge
    const atom: SignalAtom = {
      atomId: 'atom-1',
      detectorId: 'user_correction',
      scope: 'project',
      projectName: 'Vigil',
      fingerprint: 'fp-atom-1',
      summary: '禁止跳过检查',
      evidence: [{ id: 'e1', timestamp: TS, quote: '请不要跳过 npm run typecheck' }],
      distinctSessions: 2,
      totalOccurrences: 3,
      latestAt: TS,
      triggeredInLiveFlow: false,
    };
    const judge = new OpenAISemanticJudgeAdapter({
      baseUrl: 'https://api.example.com/v1',
      apiKey: 'sk-judge',
      model: 'gpt-4o-mini',
      usageLedger: ledger,
      fetchImpl: (async () =>
        new Response(
          JSON.stringify({
            choices: [{ message: { content: '{invalid' } }],
            usage: { prompt_tokens: 300, completion_tokens: 80, total_tokens: 380 },
          }),
          { status: 200 },
        )) as typeof fetch,
    });
    const verdict = await judge.judgeAtom(atom, { manual: true });
    expect(verdict).toBeUndefined();

    // 3. OpenAICompatibleDiagnoserAdapter
    const episode: Episode = {
      id: 'ep-fail',
      turnIndex: 1,
      phase: 'mutating',
      startedAt: TS,
      factIds: ['f1'],
      actionCount: 1,
      toolsUsed: { edit: 1 },
      evidenceLevel: 'unverified_mutation',
      touchedFiles: ['src/a.ts'],
      inspectedFiles: [],
      probeCount: 0,
      verifyPassCount: 0,
      verifyFailCount: 0,
      mutationCount: 1,
      ruleAlerts: [],
    };
    const facts: FactEvent[] = [
      {
        id: 'f1',
        parentId: null,
        ts: TS,
        kind: 'action_started',
        callId: 'c1',
        tool: 'edit',
        category: 'mutate',
        targetPath: 'src/a.ts',
      },
    ];
    const diagReq: L2DiagnosisRequest = {
      sessionId: 'sess-fail',
      userPrompt: 'fix bug',
      episode,
      recentFacts: facts,
      alerts: [],
      reason: 'alert_review',
    };
    const diagnoser = new OpenAICompatibleDiagnoserAdapter({
      baseUrl: 'https://api.example.com/v1',
      apiKey: 'sk-diag',
      model: 'gpt-4o-mini',
      usageLedger: ledger,
      fetchImpl: (async () =>
        new Response(
          JSON.stringify({
            choices: [{ message: { content: '{"verdict":"invalid_enum"}' } }],
            usage: { prompt_tokens: 900, completion_tokens: 150, total_tokens: 1050 },
          }),
          { status: 200 },
        )) as typeof fetch,
    });
    const ann = await diagnoser.diagnose(diagReq);
    expect(ann.verificationStatus).toBe('degraded_offline');

    const audit = ledger.getAuditSnapshot();
    expect(audit.allTime.degradedCalls).toBe(3);
    expect(audit.allTime.totalTokens).toBe(620 + 380 + 1050);

    const byReason = new Map(audit.allTime.byCategory.map((c) => [c.reason, c]));
    expect(byReason.get('asset_review')?.totalTokens).toBe(620);
    expect(byReason.get('distill_semantic_judge')?.totalTokens).toBe(380);
    expect(byReason.get('alert_review')?.totalTokens).toBe(1050);
  });

  it('testLlmEndpoint returns usage and LlmConfigManager.testConnectivity records connectivity_test into usageLedger', async () => {
    const dir = await makeTempDir();
    const ledger = new JsonlUsageLedger({ filePath: path.join(dir, 'connectivity.jsonl') });

    const directResult = await testLlmEndpoint({
      baseUrl: 'https://api.example.com/v1',
      apiKey: 'sk-conn-1',
      model: 'gpt-4.1-mini',
      fetchImpl: (async () =>
        new Response(
          JSON.stringify({
            choices: [{ message: { content: 'OK' } }],
            usage: {
              prompt_tokens: 18,
              completion_tokens: 2,
              total_tokens: 20,
              prompt_tokens_details: { cached_tokens: 8 },
            },
          }),
          { status: 200 },
        )) as typeof fetch,
    });
    expect(directResult.ok).toBe(true);
    expect(directResult.usage).toEqual({
      promptTokens: 18,
      completionTokens: 2,
      totalTokens: 20,
      promptCacheHitTokens: 8,
    });

    let callIndex = 0;
    const manager = new LlmConfigManager({
      homeDir: dir,
      vigilRoot: path.join(dir, '.vigil'),
      env: {},
      usageLedger: ledger,
      fetchImpl: (async () => {
        callIndex += 1;
        if (callIndex === 1) {
          return new Response(
            JSON.stringify({
              choices: [{ message: { content: 'OK' } }],
              usage: { prompt_tokens: 25, completion_tokens: 5, total_tokens: 30 },
            }),
            { status: 200 },
          );
        }
        return new Response(JSON.stringify({ error: { message: 'unauthorized' } }), {
          status: 401,
        });
      }) as typeof fetch,
    });

    manager.save({
      upsertProfile: {
        id: 'custom-ds',
        name: 'DeepSeek Test',
        apiFormat: 'openai-completions',
        baseUrl: 'https://api.deepseek.com/v1',
        defaultModel: 'deepseek-chat',
        apiKey: 'sk-ds-test',
      },
    });

    const okRes = await manager.testConnectivity({ profileId: 'custom-ds' });
    expect(okRes.ok).toBe(true);
    expect(okRes.usage).toEqual({
      promptTokens: 25,
      completionTokens: 5,
      totalTokens: 30,
      promptCacheHitTokens: 0,
    });

    const failRes = await manager.testConnectivity({
      baseUrl: 'https://draft.example.com/v1',
      model: 'draft-model',
      apiKey: 'sk-bad',
    });
    expect(failRes.ok).toBe(false);

    const audit = ledger.getAuditSnapshot();
    expect(audit.allTime.remoteCalls).toBe(1);
    expect(audit.allTime.degradedCalls).toBe(1);
    expect(audit.allTime.totalTokens).toBe(30);
    expect(audit.allTime.byCategory).toHaveLength(1);
    expect(audit.allTime.byCategory[0]).toMatchObject({
      reason: 'connectivity_test',
      label: '模型连通测试',
      remoteCalls: 1,
      degradedCalls: 1,
      totalTokens: 30,
    });
    expect(audit.recentRecords[0]).toMatchObject({
      sessionId: 'llm-settings',
      targetId: 'draft-model',
      reason: 'connectivity_test',
      outcome: 'degraded',
      totalTokens: 0,
    });
    expect(audit.recentRecords[1]).toMatchObject({
      sessionId: 'llm-settings',
      targetId: 'custom-ds',
      reason: 'connectivity_test',
      outcome: 'remote_call',
      promptTokens: 25,
      completionTokens: 5,
      totalTokens: 30,
    });
  });
});
