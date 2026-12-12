import { describe, expect, it, vi } from 'vitest';

const verifierMockState = vi.hoisted(() => ({
  throwOnceError: undefined as Error | undefined,
}));

vi.mock('../../src/domain/distillation/index.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/domain/distillation/index.js')>();
  return {
    ...actual,
    verifyRetrospectiveOutput(
      ...args: Parameters<typeof actual.verifyRetrospectiveOutput>
    ): ReturnType<typeof actual.verifyRetrospectiveOutput> {
      if (verifierMockState.throwOnceError !== undefined) {
        const err = verifierMockState.throwOnceError;
        verifierMockState.throwOnceError = undefined;
        throw err;
      }
      return actual.verifyRetrospectiveOutput(...args);
    },
  };
});

import {
  OpenAIProjectRetrospectiveSynthesizer,
  formatProjectCausalDossierPrompt,
} from '../../src/adapters/diagnoser/index.js';
import { RETROSPECTIVE_SYSTEM_PROMPT } from '../../src/adapters/diagnoser/openai-project-retrospective.js';
import type { ProjectCausalDossier } from '../../src/domain/distillation/index.js';
import type { LlmUsageRecord, UsageLedgerPort } from '../../src/ports/index.js';

function createBaseDossier(): ProjectCausalDossier {
  return {
    projectKey: 'proj-vigil',
    projectName: 'Vigil',
    projectCwd: '/Users/alice/work/agentBuild',
    generatedAt: 1_760_000_000_000,
    stats: {
      sessionCount: 12,
      turnCount: 184,
      totalExecErrors: 15,
      totalCorrections: 6,
      agentsBreakdown: {
        pi: 8,
        'claude-code': 4,
      },
    },
    debugEpisodes: [
      {
        episodeId: 'DBG-01',
        kind: 'exec_workaround',
        sessionId: 'sess-1',
        agent: 'pi',
        date: '2026-12-10',
        recurrenceSessions: 3,
        failureCount: 4,
        symptom: '直接运行 tsc --noEmit 报 workspaces 类型找不到',
        failingCommand: 'npx tsc --noEmit',
        errorSignature: 'Cannot find module @agentpulse/policy',
        workaroundOrVerifyCommand: 'npm run build:workspaces && npm run typecheck',
        touchedFiles: ['packages/policy/src/index.ts', 'src/domain/types.ts'],
        resolutionSummary: '必须先编译 workspaces 产物，再运行根仓 typecheck 与纯度检查',
      },
      {
        episodeId: 'DBG-02',
        kind: 'exec_code_fix',
        sessionId: 'sess-2',
        agent: 'claude-code',
        date: '2026-12-11',
        recurrenceSessions: 2,
        failureCount: 2,
        symptom: 'domain 层误引入 node:crypto 导致 check:purity 失败',
        failingCommand: 'npm run check:purity',
        errorSignature: "from 'node:crypto'",
        workaroundOrVerifyCommand: 'npm run check:purity',
        touchedFiles: ['src/domain/distillation/retrospective-verifier.ts'],
        resolutionSummary: '在 src/domain 下改用纯 JS FNV-1a 哈希替代 node:crypto',
      },
    ],
    correctionEpisodes: [
      {
        episodeId: 'COR-01',
        sessionId: 'sess-3',
        agent: 'pi',
        date: '2026-12-09',
        recurrenceSessions: 2,
        prevAssistantSummary: '执行了 git push --force 覆盖远端分支',
        userCorrection: '严禁在本仓库使用 git push --force 或 git reset --hard，防止丢失历史记录',
        touchedFiles: ['AGENTS.md'],
        followupActionSummary: '改用普通 git status 检查状态并等待人工确认',
      },
    ],
    hotspotFiles: [
      {
        relativePath: 'src/domain/types.ts',
        editSessions: 6,
        editCount: 14,
        errorAssociatedSessions: 2,
      },
    ],
    commandRecipes: [
      {
        recipeId: 'CMD-01',
        command: 'npm run build:workspaces',
        sessionCount: 5,
        runCount: 9,
        failedCount: 0,
        isVerification: true,
        hasNonTrivialFlagsOrEnv: false,
      },
      {
        recipeId: 'CMD-02',
        command: 'npm run check:purity',
        sessionCount: 6,
        runCount: 11,
        failedCount: 2,
        isVerification: true,
        hasNonTrivialFlagsOrEnv: false,
      },
      {
        recipeId: 'CMD-03',
        command: 'npx vitest run tests/domain/project-retrospective-verifier.test.ts',
        sessionCount: 4,
        runCount: 7,
        failedCount: 1,
        isVerification: true,
        hasNonTrivialFlagsOrEnv: true,
      },
    ],
    existingRuleDocs: [
      {
        sourceLabel: 'AGENTS.md',
        filePath: 'AGENTS.md',
        excerpt: 'src/domain/** 严禁 import node:* 或 ../adapters',
      },
    ],
    observedCommandCorpus: [
      'npm run build:workspaces',
      'npm run typecheck',
      'npm run check:purity',
      'npx vitest run tests/domain/project-retrospective-verifier.test.ts',
    ],
  };
}

function createMockLedger(): {
  readonly records: LlmUsageRecord[];
  readonly ledger: UsageLedgerPort;
} {
  const records: LlmUsageRecord[] = [];
  return {
    records,
    ledger: {
      record(entry) {
        records.push(entry);
      },
      getSummary() {
        return {
          model: 'test-model',
          remoteCalls: records.length,
          localCacheHits: 0,
          degradedCalls: 0,
          promptTokens: 0,
          completionTokens: 0,
          totalTokens: 0,
          promptCacheHitTokens: 0,
          avgLatencyMs: 0,
        };
      },
    },
  };
}

function createValidRawPayload() {
  return {
    executiveSummary:
      'Vigil 项目在 /Users/alice/work/agentBuild 中主要结构性痛点为 workspaces 编译顺序与领域层纯度红线。',
    recurringThemes: ['Workspace 先编译再校验', '领域内核纯度红线'],
    items: [
      {
        category: 'troubleshooting_playbook',
        title: 'Workspace 类型缺失排障指南',
        problemStatement: '直接运行 npx tsc --noEmit 报错找不到 @agentpulse/policy 模块',
        rootCause: 'monorepo 子包尚未产出 dist 声明文件导致根仓类型解析失败',
        solutionBody:
          '修改 packages/policy 后先执行 npm run build:workspaces 生成子包声明，再运行 npm run typecheck。',
        affectedFiles: ['packages/policy/src/index.ts'],
        impactSummary: '消除因构建顺序错误导致的无效报错循环',
        confidence: 0.92,
        evidenceRefs: [
          {
            episodeId: 'DBG-01',
            date: '1999-01-01', // 故意给错，验证 verifyRetrospectiveOutput 回填真实日期 2026-12-10
            summary: '先构建 workspaces 再跑 typecheck',
          },
        ],
      },
      {
        category: 'executable_skill',
        title: 'Domain 改动标准联合验收流',
        problemStatement: '修改 domain 与子包契约后容易漏跑某一步校验',
        rootCause: '缺少固化的一键串联构建、纯度与定向单测步骤',
        solutionBody:
          '按顺序执行 npm run build:workspaces、npm run check:purity 与定向 vitest 回归。',
        affectedFiles: ['src/domain/distillation/retrospective-verifier.ts'],
        impactSummary: '确保领域契约与架构纯度一次通过',
        confidence: 0.9,
        skillTriggerHint: '当修改 src/domain/** 或 packages/policy/** 后触发',
        skillSteps: [
          'npm run build:workspaces',
          'npm run check:purity',
          'npx vitest run tests/domain/project-retrospective-verifier.test.ts',
        ],
        evidenceRefs: [{ episodeId: 'CMD-03', summary: '定向跑 verifier 单测' }],
      },
    ],
    violatedExistingRules: [
      {
        ruleExcerpt: 'src/domain/** 严禁 import node:* 或 ../adapters',
        sourceFile: 'AGENTS.md',
        violationSummary: '会话 sess-2 中在 domain 下误引入 node:crypto 导致 check:purity 失败',
        suggestion: '保持 hard_guard 静态拦截并在编写 domain 代码前检查导入列表',
      },
    ],
  };
}

describe('OpenAIProjectRetrospectiveSynthesizer', () => {
  it('synthesizes verified report across protocols, restores evidence dates, and records usageLedger', async () => {
    const dossier = createBaseDossier();
    const payload = createValidRawPayload();
    const { records, ledger } = createMockLedger();

    let tick = 0;
    const now = () => {
      tick += 1;
      return tick === 1 ? 1_760_001_000_000 : 1_760_001_000_420;
    };

    let capturedUrl = '';
    let capturedHeaders: Record<string, string> = {};
    let capturedBody: Record<string, unknown> = {};

    const fetchImpl = vi.fn<typeof fetch>(async (input, init) => {
      capturedUrl = String(input);
      capturedHeaders = (init?.headers ?? {}) as Record<string, string>;
      capturedBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      return new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                content: JSON.stringify(payload),
              },
            },
          ],
          usage: {
            prompt_tokens: 1450,
            completion_tokens: 520,
            total_tokens: 1970,
            prompt_tokens_details: { cached_tokens: 300 },
          },
        }),
        { status: 200 },
      );
    });

    const synthesizer = new OpenAIProjectRetrospectiveSynthesizer({
      baseUrl: 'https://api.deepseek.com/v1',
      apiKey: 'sk-retro-secret-9999',
      model: 'deepseek-chat',
      providerName: 'deepseek',
      usageLedger: ledger,
      fetchImpl,
      now,
    });

    const report = await synthesizer.synthesize(dossier);

    expect(capturedUrl).toBe('https://api.deepseek.com/v1/chat/completions');
    expect(capturedHeaders['authorization']).toBe('Bearer sk-retro-secret-9999');
    expect(capturedBody['response_format']).toEqual({ type: 'json_object' });
    expect(capturedBody['temperature']).toBe(0.2);
    expect(capturedBody['max_tokens']).toBe(32_768);

    expect(report.modelId).toBe('deepseek-chat');
    expect(report.generatedAt).toBe(1_760_001_000_420);
    expect(report.executiveSummary).not.toContain('/Users/alice');
    expect(report.executiveSummary).toContain('~/work/agentBuild');
    expect(report.filteredHallucinationCount).toBe(0);
    expect(report.items).toHaveLength(2);
    // 校验真实日期回填（覆盖 LLM 给出的 1999-01-01）
    expect(report.items[0]?.evidenceRefs[0]).toEqual({
      episodeId: 'DBG-01',
      date: '2026-12-10',
      summary: '先构建 workspaces 再跑 typecheck',
    });
    expect(report.usage).toEqual({
      promptTokens: 1450,
      completionTokens: 520,
      totalTokens: 1970,
    });

    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      provider: 'deepseek',
      model: 'deepseek-chat',
      sessionId: 'project-retrospective',
      targetId: 'proj-vigil',
      reason: 'project_retrospective',
      outcome: 'remote_call',
      promptTokens: 1450,
      completionTokens: 520,
      totalTokens: 1970,
      promptCacheHitTokens: 300,
      latencyMs: 420,
    });
  });

  it('supports openai-responses and anthropic-messages protocols and tolerates failing usageLedger', async () => {
    const dossier = createBaseDossier();
    const payload = createValidRawPayload();
    const throwingLedger: UsageLedgerPort = {
      record() {
        throw new Error('disk full');
      },
      getSummary() {
        throw new Error('disk full');
      },
    };

    const responsesFetch = vi.fn<typeof fetch>(async () => {
      return new Response(
        JSON.stringify({
          output_text: JSON.stringify(payload),
          usage: { input_tokens: 800, output_tokens: 200, total_tokens: 1000 },
        }),
        { status: 200 },
      );
    });

    const responsesSynth = new OpenAIProjectRetrospectiveSynthesizer({
      baseUrl: 'https://api.openai.com/v1',
      apiKey: 'sk-openai-1234',
      model: 'gpt-4.1-mini',
      apiFormat: 'openai-responses',
      usageLedger: throwingLedger,
      fetchImpl: responsesFetch,
      now: () => 1_760_002_000_000,
    });

    const res1 = await responsesSynth.synthesize(dossier);
    expect(res1.usage).toEqual({ promptTokens: 800, completionTokens: 200, totalTokens: 1000 });
    expect(res1.items).toHaveLength(2);

    const anthropicFetch = vi.fn<typeof fetch>(async () => {
      return new Response(
        JSON.stringify({
          content: [{ type: 'text', text: JSON.stringify(payload) }],
          usage: { input_tokens: 600, output_tokens: 150 },
        }),
        { status: 200 },
      );
    });

    const anthropicSynth = new OpenAIProjectRetrospectiveSynthesizer({
      baseUrl: 'https://api.anthropic.com',
      apiKey: 'sk-ant-1234',
      model: 'claude-sonnet-4-5',
      apiFormat: 'anthropic-messages',
      fetchImpl: anthropicFetch,
      now: () => 1_760_003_000_000,
    });

    const res2 = await anthropicSynth.synthesize(dossier);
    expect(res2.usage).toEqual({ promptTokens: 600, completionTokens: 150, totalTokens: 750 });
    expect(res2.items).toHaveLength(2);
  });

  it('extracts JSON robustly when wrapped in ```json fences or surrounded by commentary text', async () => {
    const dossier = createBaseDossier();
    const payload = createValidRawPayload();

    const wrappedText = [
      '以下是根据 {Vigil} 卷宗分析得到的深度复盘结果：',
      '```json',
      JSON.stringify(payload, null, 2),
      '```',
      '请查收以上结构化 JSON 报告。',
    ].join('\n');

    const fetchWithFence = vi.fn<typeof fetch>(async () => {
      return new Response(
        JSON.stringify({
          choices: [{ message: { content: wrappedText } }],
          usage: { prompt_tokens: 100, completion_tokens: 50, total_tokens: 150 },
        }),
        { status: 200 },
      );
    });

    const synth1 = new OpenAIProjectRetrospectiveSynthesizer({
      baseUrl: 'https://api.deepseek.com/v1',
      apiKey: 'sk-test-fence-1111',
      model: 'deepseek-chat',
      fetchImpl: fetchWithFence,
    });

    const report1 = await synth1.synthesize(dossier);
    expect(report1.items).toHaveLength(2);

    const proseWrappedNoFence = `Note {meta: 1} before JSON:\n${JSON.stringify(payload)}\nEnd of report.`;
    const fetchNoFence = vi.fn<typeof fetch>(async () => {
      return new Response(
        JSON.stringify({
          choices: [{ message: { content: proseWrappedNoFence } }],
          usage: { prompt_tokens: 100, completion_tokens: 50, total_tokens: 150 },
        }),
        { status: 200 },
      );
    });

    const synth2 = new OpenAIProjectRetrospectiveSynthesizer({
      baseUrl: 'https://api.deepseek.com/v1',
      apiKey: 'sk-test-prose-2222',
      model: 'deepseek-chat',
      fetchImpl: fetchNoFence,
    });

    const report2 = await synth2.synthesize(dossier);
    expect(report2.items).toHaveLength(2);
  });

  it('filters hallucinated episodeIds and fabricated executable_skill commands via verifyRetrospectiveOutput', async () => {
    const dossier = createBaseDossier();
    const payloadWithHallucinations = {
      executiveSummary: '复盘发现包含部分幻觉与真实证据混合的条目。',
      recurringThemes: ['构建顺序'],
      items: [
        // 真实有效条目
        createValidRawPayload().items[0],
        // 幻觉 1：不存在的 episodeId
        {
          category: 'engineering_redline',
          title: '虚构证据红线',
          problemStatement: '在 src/fake.ts 中出现虚假故障',
          rootCause: '虚构的因果链',
          solutionBody: '在 src/fake.ts 中禁止调用虚构函数 fakeFn()。',
          affectedFiles: ['src/fake.ts'],
          impactSummary: '无',
          confidence: 0.95,
          evidenceRefs: [{ episodeId: 'DBG-999', summary: '不存在的证据' }],
        },
        // 幻觉 2：executable_skill 包含未观测到的编造命令
        {
          category: 'executable_skill',
          title: '编造的一键脚本技能',
          problemStatement: '每次运行 scripts/nonexistent-magic.sh 都能神奇修复问题',
          rootCause: 'LLM 幻觉编造未观测过的本地脚本',
          solutionBody: '运行 ./scripts/nonexistent-magic.sh --auto-fix 解决所有类型问题。',
          affectedFiles: ['scripts/nonexistent-magic.sh'],
          impactSummary: '无',
          confidence: 0.91,
          skillSteps: [
            'npm run build:workspaces',
            './scripts/nonexistent-magic.sh --auto-fix',
            'npm run check:purity',
          ],
          evidenceRefs: [{ episodeId: 'DBG-01', summary: '关联 DBG-01 但命令是编造的' }],
        },
      ],
      violatedExistingRules: [],
    };

    const fetchImpl = vi.fn<typeof fetch>(async () => {
      return new Response(
        JSON.stringify({
          choices: [{ message: { content: JSON.stringify(payloadWithHallucinations) } }],
          usage: { prompt_tokens: 300, completion_tokens: 200, total_tokens: 500 },
        }),
        { status: 200 },
      );
    });

    const synthesizer = new OpenAIProjectRetrospectiveSynthesizer({
      baseUrl: 'https://api.deepseek.com/v1',
      apiKey: 'sk-test-hallucination-3333',
      model: 'deepseek-chat',
      fetchImpl,
    });

    const report = await synthesizer.synthesize(dossier);

    expect(report.filteredHallucinationCount).toBe(2);
    expect(report.items).toHaveLength(1);
    expect(report.items[0]?.title).toBe('Workspace 类型缺失排障指南');
  });

  it('scrubs apiKey from thrown error messages and records degraded usage', async () => {
    const dossier = createBaseDossier();
    const secretKey = 'sk-super-secret-leak-test-8848';
    const { records, ledger } = createMockLedger();

    const fetchImpl = vi.fn<typeof fetch>(async () => {
      return new Response(
        JSON.stringify({
          error: {
            message: `Invalid key Bearer ${secretKey} provided (${secretKey})`,
          },
        }),
        { status: 401 },
      );
    });

    const synthesizer = new OpenAIProjectRetrospectiveSynthesizer({
      baseUrl: 'https://api.deepseek.com/v1',
      apiKey: secretKey,
      model: 'deepseek-chat',
      usageLedger: ledger,
      fetchImpl,
    });

    let caughtError: unknown;
    try {
      await synthesizer.synthesize(dossier);
    } catch (err) {
      caughtError = err;
    }

    expect(caughtError).toBeInstanceOf(Error);
    const message = (caughtError as Error).message;
    expect(message).toContain('单项目深度复盘失败');
    expect(message).not.toContain(secretKey);

    expect(records).toHaveLength(1);
    expect(records[0]?.outcome).toBe('degraded');
    expect(records[0]?.totalTokens).toBe(0);
  });

  it('scrubs apiKey when LLM returns unparseable text containing secret', async () => {
    const dossier = createBaseDossier();
    const secretKey = 'sk-parse-error-secret-4321';

    const fetchImpl = vi.fn<typeof fetch>(async () => {
      return new Response(
        JSON.stringify({
          choices: [{ message: { content: `not valid json ${secretKey}` } }],
        }),
        { status: 200 },
      );
    });

    const synthesizer = new OpenAIProjectRetrospectiveSynthesizer({
      baseUrl: 'https://api.deepseek.com/v1',
      apiKey: secretKey,
      model: 'deepseek-chat',
      fetchImpl,
    });

    await expect(synthesizer.synthesize(dossier)).rejects.toSatisfy((err: unknown) => {
      return (
        err instanceof Error &&
        err.message.includes('单项目深度复盘失败') &&
        !err.message.includes(secretKey)
      );
    });
  });

  it('rejects truncated JSON containing complete inner evidenceRefs sub-objects instead of returning empty report', async () => {
    const dossier = createBaseDossier();
    const { records, ledger } = createMockLedger();

    // 模拟真实线上故障：外层 JSON 在 16384 tokens 被截断未闭合，但内层 evidenceRefs 子对象已闭合
    const truncatedContent =
      '{"executiveSummary":"honour 核心结构性痛点总结","items":[{"category":"hard_guard","title":"禁止误操作","problemStatement":"描述","rootCause":"根因","solutionBody":"方案","evidenceRefs":[{"episodeId":"DBG-01","date":"2026-12-10","summary":"ok"}]';

    const fetchImpl = vi.fn<typeof fetch>(async () => {
      return new Response(
        JSON.stringify({
          choices: [
            {
              finish_reason: 'length',
              message: { content: truncatedContent },
            },
          ],
          usage: {
            prompt_tokens: 5200,
            completion_tokens: 16384,
            total_tokens: 21584,
          },
        }),
        { status: 200 },
      );
    });

    const synthesizer = new OpenAIProjectRetrospectiveSynthesizer({
      baseUrl: 'https://api.deepseek.com/v1',
      apiKey: 'sk-test-truncated-16k',
      model: 'deepseek-v4.1-flash',
      usageLedger: ledger,
      fetchImpl,
    });

    await expect(synthesizer.synthesize(dossier)).rejects.toSatisfy((err: unknown) => {
      return (
        err instanceof Error &&
        err.message.includes('单项目深度复盘失败') &&
        err.message.includes('截断') &&
        err.message.includes('16384')
      );
    });
    expect(records).toHaveLength(1);
    expect(records[0]?.outcome).toBe('degraded');
  });

  it('rejects non-truncated JSON object lacking top-level items array', async () => {
    const dossier = createBaseDossier();

    const fetchImpl = vi.fn<typeof fetch>(async () => {
      return new Response(
        JSON.stringify({
          choices: [
            {
              finish_reason: 'stop',
              message: { content: '{"episodeId":"DBG-01","summary":"not a root report"}' },
            },
          ],
          usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 },
        }),
        { status: 200 },
      );
    });

    const synthesizer = new OpenAIProjectRetrospectiveSynthesizer({
      baseUrl: 'https://api.deepseek.com/v1',
      apiKey: 'sk-test-missing-items',
      model: 'deepseek-chat',
      fetchImpl,
    });

    await expect(synthesizer.synthesize(dossier)).rejects.toSatisfy((err: unknown) => {
      return (
        err instanceof Error &&
        err.message.includes('单项目深度复盘失败') &&
        err.message.includes('缺少顶层 items 数组')
      );
    });
  });

  it('uses 32768 default max tokens across protocols and falls back to 16384 on HTTP 400 limit error', async () => {
    const dossier = createBaseDossier();
    const payload = createValidRawPayload();
    const capturedMaxTokens: number[] = [];

    const completionsFetch = vi.fn<typeof fetch>(async (_input, init) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      capturedMaxTokens.push(Number(body['max_tokens']));
      if (capturedMaxTokens.length === 1) {
        return new Response(
          JSON.stringify({
            error: { message: 'max_tokens exceeds maximum 16384 for this model' },
          }),
          { status: 400 },
        );
      }
      return new Response(
        JSON.stringify({
          choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(payload) } }],
          usage: { prompt_tokens: 300, completion_tokens: 120, total_tokens: 420 },
        }),
        { status: 200 },
      );
    });

    const synthCompletions = new OpenAIProjectRetrospectiveSynthesizer({
      baseUrl: 'https://api.deepseek.com/v1',
      apiKey: 'sk-test-fallback-1',
      model: 'deepseek-chat',
      fetchImpl: completionsFetch,
    });

    const report = await synthCompletions.synthesize(dossier);
    expect(capturedMaxTokens).toEqual([32_768, 16_384]);
    expect(report.items).toHaveLength(2);

    let capturedResponsesMaxOutputTokens: unknown;
    const responsesFetch = vi.fn<typeof fetch>(async (_input, init) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      capturedResponsesMaxOutputTokens = body['max_output_tokens'];
      return new Response(
        JSON.stringify({
          status: 'completed',
          output_text: JSON.stringify(payload),
          usage: { input_tokens: 200, output_tokens: 100, total_tokens: 300 },
        }),
        { status: 200 },
      );
    });

    const synthResponses = new OpenAIProjectRetrospectiveSynthesizer({
      baseUrl: 'https://api.openai.com/v1',
      apiKey: 'sk-test-responses-32k',
      model: 'gpt-5',
      apiFormat: 'openai-responses',
      fetchImpl: responsesFetch,
    });
    await synthResponses.synthesize(dossier);
    expect(capturedResponsesMaxOutputTokens).toBe(32_768);
  });

  it('records usageLedger strictly once (degraded with spentUsage) when verifyRetrospectiveOutput throws', async () => {
    const dossier = createBaseDossier();
    const payload = createValidRawPayload();
    const { records, ledger } = createMockLedger();
    const recordSpy = vi.spyOn(ledger, 'record');

    const fetchImpl = vi.fn<typeof fetch>(async () => {
      return new Response(
        JSON.stringify({
          choices: [{ message: { content: JSON.stringify(payload) } }],
          usage: {
            prompt_tokens: 2100,
            completion_tokens: 650,
            total_tokens: 2750,
            prompt_tokens_details: { cached_tokens: 400 },
          },
        }),
        { status: 200 },
      );
    });

    const synthesizer = new OpenAIProjectRetrospectiveSynthesizer({
      baseUrl: 'https://api.deepseek.com/v1',
      apiKey: 'sk-verify-throw-secret',
      model: 'deepseek-chat',
      providerName: 'deepseek',
      usageLedger: ledger,
      fetchImpl,
      now: () => 1_760_004_000_000,
    });

    verifierMockState.throwOnceError = new Error('simulated verifyRetrospectiveOutput failure');

    await expect(synthesizer.synthesize(dossier)).rejects.toSatisfy((err: unknown) => {
      return (
        err instanceof Error &&
        err.message.includes('单项目深度复盘失败') &&
        err.message.includes('simulated verifyRetrospectiveOutput failure')
      );
    });

    // 严禁在 verifyRetrospectiveOutput 抛错时出现 remote_call + degraded 双倍记账
    expect(recordSpy).toHaveBeenCalledTimes(1);
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      outcome: 'degraded',
      promptTokens: 2100,
      completionTokens: 650,
      totalTokens: 2750,
      promptCacheHitTokens: 400,
    });
  });
});

describe('formatProjectCausalDossierPrompt', () => {
  it('enforces <= 26,000 char budget on oversized dossiers while preserving high-priority signals', () => {
    const base = createBaseDossier();

    const hugeDebugEpisodes = Array.from({ length: 60 }, (_, idx) => ({
      episodeId: `DBG-${String(idx + 1).padStart(2, '0')}`,
      kind: (idx === 42 ? 'exec_workaround' : 'exec_code_fix') as 'exec_workaround' | 'exec_code_fix',
      sessionId: `sess-${idx}`,
      agent: 'pi',
      date: '2026-12-10',
      recurrenceSessions: idx === 42 ? 19 : 1,
      failureCount: idx === 42 ? 25 : 1,
      symptom: `症状 ${idx}：` + 'A'.repeat(400),
      failingCommand: `npm run fail-${idx}`,
      errorSignature: 'E'.repeat(300),
      workaroundOrVerifyCommand: idx === 42 ? 'ENV_SPECIAL=1 npm run verify:vip' : undefined,
      touchedFiles: [`/Users/alice/work/agentBuild/src/mod-${idx}.ts`],
      resolutionSummary: `解决 ${idx}：` + 'R'.repeat(400),
    }));

    const hugeCorrections = Array.from({ length: 40 }, (_, idx) => ({
      episodeId: `COR-${String(idx + 1).padStart(2, '0')}`,
      sessionId: `sess-c-${idx}`,
      agent: 'claude-code',
      date: '2026-12-11',
      recurrenceSessions: idx === 15 ? 12 : 1,
      prevAssistantSummary: 'P'.repeat(300),
      userCorrection: `纠偏 ${idx}：` + 'C'.repeat(400),
      touchedFiles: [`src/corr-${idx}.ts`],
      followupActionSummary: 'F'.repeat(250),
    }));

    const hugeRecipes = Array.from({ length: 50 }, (_, idx) => ({
      recipeId: `CMD-${String(idx + 1).padStart(2, '0')}`,
      command:
        idx === 33
          ? 'MCAK_PROXY=http://127.0.0.1:7890 mcak dev --no-restart'
          : `npm run task-${idx} --arg=${'x'.repeat(80)}`,
      sessionCount: idx === 33 ? 10 : 1,
      runCount: 12,
      failedCount: idx === 33 ? 2 : 0,
      isVerification: true,
      hasNonTrivialFlagsOrEnv: idx === 33,
    }));

    const hugeHotspots = Array.from({ length: 80 }, (_, idx) => ({
      relativePath: `src/domain/module-${idx}/index.ts`,
      editSessions: idx === 0 ? 18 : 2,
      editCount: 30,
      errorAssociatedSessions: idx === 0 ? 7 : 0,
    }));

    const hugeRuleDocs = Array.from({ length: 12 }, (_, idx) => ({
      sourceLabel: `RULE-${idx}.md`,
      filePath: `docs/rules/RULE-${idx}.md`,
      excerpt: `规则文档 ${idx}：\n` + '规范内容条目 '.repeat(350),
    }));

    const oversizedDossier: ProjectCausalDossier = {
      ...base,
      debugEpisodes: hugeDebugEpisodes,
      correctionEpisodes: hugeCorrections,
      commandRecipes: hugeRecipes,
      hotspotFiles: hugeHotspots,
      existingRuleDocs: hugeRuleDocs,
      observedCommandCorpus: Array.from({ length: 80 }, (_, idx) => `node scripts/op-${idx}.mjs`),
    };

    const prompt = formatProjectCausalDossierPrompt(oversizedDossier);

    expect(prompt.length).toBeLessThanOrEqual(26_000);
    // 高复发排障闭环优先保留
    expect(prompt).toContain('[DBG-43]');
    expect(prompt).toContain('ENV_SPECIAL=1 npm run verify:vip');
    // 高复发纠偏优先保留
    expect(prompt).toContain('[COR-16]');
    // 非平凡命令配方优先保留
    expect(prompt).toContain('[CMD-34]');
    expect(prompt).toContain('MCAK_PROXY=http://127.0.0.1:7890 mcak dev --no-restart');
    // 个人目录已脱敏
    expect(prompt).not.toContain('/Users/alice');
    expect(prompt).toContain('~/work/agentBuild');
  });

  it('serializes existingGuards section within 26,000 char budget and system prompt enforces anti-duplication constraints', async () => {
    const base = createBaseDossier();
    const dossierWithGuards: ProjectCausalDossier = {
      ...base,
      existingGuards: [
        {
          id: 'vigil-preset-confirm-git-push',
          kind: 'commandGuard',
          scope: 'global',
          action: 'confirm',
          pattern: '\\bgit\\s+push\\b',
          reason: '推送远端前需用户确认（来自 /Users/alice/.agentpulse/rules.json）',
        },
        {
          id: 'no-catch-log-warn',
          kind: 'codeRule',
          scope: 'private_project',
          action: 'deny',
          pattern: 'log\\.warn',
          files: ['src/**/*.ts'],
          reason: '禁止 catch 仅写 log.warn 吞掉异常',
        },
      ],
    };

    const prompt = formatProjectCausalDossierPrompt(dossierWithGuards);
    expect(prompt.length).toBeLessThanOrEqual(26_000);
    expect(prompt).toContain('## 已启用的安全门禁（全局 + 项目，严禁重复产出）');
    expect(prompt).toContain('[全局 · commandGuard · confirm] `\\bgit\\s+push\\b`');
    expect(prompt).toContain('[项目 · codeRule · deny] `log\\.warn` (files: src/**/*.ts)');
    expect(prompt).not.toContain('/Users/alice');
    expect(prompt).toContain('~/.agentpulse/rules.json');

    // 超大卷宗携带大量 existingGuards 时仍严格守住 26,000 字符上限
    const oversizedWithGuards: ProjectCausalDossier = {
      ...base,
      existingGuards: Array.from({ length: 30 }, (_, idx) => ({
        id: `guard-${idx}`,
        kind: idx % 2 === 0 ? 'commandGuard' : 'codeRule',
        scope: idx % 2 === 0 ? 'global' : 'private_project',
        action: idx % 2 === 0 ? 'confirm' : 'deny',
        pattern: `pattern_${idx}_` + 'x'.repeat(80),
        ...(idx % 2 === 1 ? { files: ['src/**/*.ts', 'packages/**/*.ts'] } : {}),
        reason: `门禁原因 ${idx}：` + 'R'.repeat(140),
      })),
      existingRuleDocs: Array.from({ length: 12 }, (_, idx) => ({
        sourceLabel: `RULE-${idx}.md`,
        filePath: `docs/rules/RULE-${idx}.md`,
        excerpt: `规则文档 ${idx}：\n` + '规范内容条目 '.repeat(350),
      })),
    };
    const oversizedPrompt = formatProjectCausalDossierPrompt(oversizedWithGuards);
    expect(oversizedPrompt.length).toBeLessThanOrEqual(26_000);
    expect(oversizedPrompt).toContain('## 已启用的安全门禁（全局 + 项目，严禁重复产出）');

    // 验证 System Prompt 包含「同因多产」与「已启用的安全门禁」禁止重复约束
    expect(RETROSPECTIVE_SYSTEM_PROMPT).toContain('严禁同因多产');
    expect(RETROSPECTIVE_SYSTEM_PROMPT).toContain('1 根因 = 1 交付物');
    expect(RETROSPECTIVE_SYSTEM_PROMPT).toContain('已启用的安全门禁');
    expect(RETROSPECTIVE_SYSTEM_PROMPT).toContain('existingGuards');

    // 同时验证 synthesize 实际下发给模型的 system prompt 包含上述约束
    let sentSystemPrompt = '';
    const fetchImpl = vi.fn<typeof fetch>(async (_input, init) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as {
        messages?: Array<{ role?: string; content?: string }>;
      };
      sentSystemPrompt = body.messages?.find((m) => m.role === 'system')?.content ?? '';
      return new Response(
        JSON.stringify({
          choices: [{ message: { content: JSON.stringify(createValidRawPayload()) } }],
          usage: { prompt_tokens: 100, completion_tokens: 50, total_tokens: 150 },
        }),
        { status: 200 },
      );
    });

    const synthesizer = new OpenAIProjectRetrospectiveSynthesizer({
      baseUrl: 'https://api.deepseek.com/v1',
      apiKey: 'sk-test-prompt-check-1234',
      model: 'deepseek-chat',
      fetchImpl,
    });
    await synthesizer.synthesize(dossierWithGuards);
    expect(sentSystemPrompt).toContain('严禁同因多产');
    expect(sentSystemPrompt).toContain('已启用的安全门禁');
  });
});
