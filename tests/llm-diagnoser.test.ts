import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import type {
  Episode,
  FactEvent,
  L2DiagnosisRequest,
  RuleAlert,
  SemanticAnnotation,
  TurnProjection,
} from '../src/domain/types.js';
import {
  OpenAICompatibleDiagnoserAdapter,
  packDiagnosisPrompt,
  resolveLlmConfig,
} from '../src/adapters/diagnoser/index.js';
import { detectDiagnosisLens } from '../src/adapters/diagnoser/context-packer.js';
import type { SemanticDiagnoserPort } from '../src/ports/index.js';

// ============================================================================
// Fixtures
// ============================================================================

const TS = 1_735_000_000_000;

const SESSION_META: FactEvent = {
  id: 'f1',
  parentId: null,
  ts: TS,
  kind: 'session_meta',
  sessionId: 'sess-llm',
  cwd: '/Users/dev/repo',
  agentType: 'pi',
};

const USER_PROMPT_FACT: FactEvent = {
  id: 'f2',
  parentId: 'f1',
  ts: TS + 1,
  kind: 'user_prompt',
  text: '修复登录接口 500 错误并补一条单测',
};

const MUTATE_STARTED: FactEvent = {
  id: 'f3',
  parentId: 'f2',
  ts: TS + 2,
  kind: 'action_started',
  callId: 'c1',
  tool: 'edit',
  category: 'mutate',
  targetPath: 'src/app/login.ts',
};

const MUTATE_FINISHED: FactEvent = {
  id: 'f4',
  parentId: 'f3',
  ts: TS + 3,
  kind: 'action_finished',
  callId: 'c1',
  tool: 'edit',
  isError: false,
  diffLines: 12,
};

const VERIFY_STARTED: FactEvent = {
  id: 'f5',
  parentId: 'f4',
  ts: TS + 4,
  kind: 'action_started',
  callId: 'c2',
  tool: 'bash',
  category: 'verify',
  command: 'npm run typecheck',
};

const VERIFY_FAILED: FactEvent = {
  id: 'f6',
  parentId: 'f5',
  ts: TS + 5,
  kind: 'action_finished',
  callId: 'c2',
  tool: 'bash',
  isError: true,
  errorSummary: "TypeError: Cannot read properties of undefined (reading 'token')",
};

function makeEpisode(overrides: Partial<Episode> = {}): Episode {
  return {
    id: 'ep-1',
    turnIndex: 3,
    phase: 'mutating',
    startedAt: TS,
    factIds: ['f3', 'f4', 'f5', 'f6'],
    actionCount: 4,
    toolsUsed: { edit: 2, bash: 1, read: 1 },
    evidenceLevel: 'unverified_mutation',
    touchedFiles: ['src/app/login.ts', 'src/app/session.ts'],
    inspectedFiles: ['src/domain/types.ts'],
    probeCount: 0,
    verifyPassCount: 0,
    verifyFailCount: 1,
    mutationCount: 2,
    ruleAlerts: [],
    ...overrides,
  };
}

function makeAlert(overrides: Partial<RuleAlert> = {}): RuleAlert {
  return {
    id: 'al-1',
    code: 'unverified_mutation_streak',
    severity: 'alert',
    episodeId: 'ep-1',
    title: '无实证连续修改',
    detail: '连续 2 次修改后仍未跑过任何验证',
    factIds: ['f4', 'f6'],
    metricValue: 2,
    threshold: 2,
    detectedAt: TS,
    ...overrides,
  };
}

function makeRequest(overrides: Partial<L2DiagnosisRequest> = {}): L2DiagnosisRequest {
  return {
    sessionId: 'sess-llm',
    userPrompt: '修复登录接口 500 错误并补一条单测',
    episode: makeEpisode(),
    recentFacts: [SESSION_META, USER_PROMPT_FACT, MUTATE_STARTED, MUTATE_FINISHED],
    alerts: [],
    reason: 'episode_closed',
    ...overrides,
  };
}

// ============================================================================
// Prompt packing
// ============================================================================

describe('packDiagnosisPrompt', () => {
  it('packs objective episode stats, alerts and fact anchors', () => {
    const packed = packDiagnosisPrompt(
      makeRequest({
        recentFacts: [SESSION_META, USER_PROMPT_FACT, MUTATE_STARTED, MUTATE_FINISHED, VERIFY_STARTED, VERIFY_FAILED],
        alerts: [makeAlert()],
      }),
    );

    expect(packed.userPrompt).toContain('用户原始需求');
    expect(packed.userPrompt).toContain('修复登录接口 500 错误');
    expect(packed.userPrompt).toContain('Episode 客观统计');
    expect(packed.userPrompt).toContain('phase=mutating');
    expect(packed.userPrompt).toContain('evidenceLevel=unverified_mutation');
    expect(packed.userPrompt).toContain('mutationCount=2');
    expect(packed.userPrompt).toContain('verifyPass=0');
    expect(packed.userPrompt).toContain('probeCount=0');
    expect(packed.userPrompt).toContain('src/app/login.ts');
    expect(packed.userPrompt).toContain('src/domain/types.ts');

    expect(packed.userPrompt).toContain('L1 规则告警');
    expect(packed.userPrompt).toContain('unverified_mutation_streak');

    expect(packed.userPrompt).toContain('[f3] action_started');
    expect(packed.userPrompt).toContain('path=src/app/login.ts');
    expect(packed.userPrompt).toContain('[f6] action_finished');
    expect(packed.userPrompt).toContain('ERROR');
    expect(packed.userPrompt).toContain('cmd=npm run typecheck');
  });

  it('only allows fact ids that actually appear in the prompt', () => {
    const packed = packDiagnosisPrompt(
      makeRequest({ recentFacts: [SESSION_META, MUTATE_STARTED], alerts: [makeAlert()] }),
    );

    expect(packed.allowedFactIds.length).toBeGreaterThan(0);
    for (const factId of packed.allowedFactIds) {
      expect(packed.userPrompt).toContain(`[${factId}]`);
    }
    expect(packed.allowedFactIds).toContain('f3');
  });

  it('instructs the model to narrate healthy stages and forbid invented fact ids', () => {
    const { systemPrompt } = packDiagnosisPrompt(makeRequest());

    expect(systemPrompt).toContain('诊断审计');
    expect(systemPrompt).toContain('认知翻译');
    expect(systemPrompt).toContain('Healthy');
    expect(systemPrompt).toContain('stageTitle');
    expect(systemPrompt).toContain('whatChanged');
    expect(systemPrompt).toContain('decisionNote');
    expect(systemPrompt).toContain('citedFactIds');
    expect(systemPrompt).toContain('oneLineSummary');
    expect(systemPrompt).toContain('steeringPrompt');
    expect(systemPrompt).toContain('严禁编造');
    expect(systemPrompt).toContain('JSON');
    expect(systemPrompt).toContain('grounded_progress');
    expect(systemPrompt).toContain('speculative_guessing');
    expect(systemPrompt).toContain('stuck_loop');
    expect(systemPrompt).toContain('scope_drift');
    expect(systemPrompt).toContain('uncertain');
  });

  it('truncates a huge user request', () => {
    const loud = `${'需求描述很长的内容；'.repeat(200)}尾部独有的关键需求标记`;
    const packed = packDiagnosisPrompt(makeRequest({ userPrompt: loud }));

    expect(packed.userPrompt).not.toContain('尾部独有的关键需求标记');
    expect(packed.userPrompt.length).toBeLessThanOrEqual(6000);
  });

  it('keeps userPrompt under 6000 chars for a 300-fact session', () => {
    const facts: FactEvent[] = [];
    for (let index = 0; index < 300; index += 1) {
      facts.push({
        id: `big-${index}`,
        parentId: index === 0 ? null : `big-${index - 1}`,
        ts: TS + index,
        kind: 'action_started',
        callId: `call-${index}`,
        tool: 'bash',
        category: 'verify',
        command: `npm run typecheck --project packages/pkg-${index} ${'--flag=value '.repeat(30)}`,
      });
    }

    const alerts = Array.from({ length: 12 }, (_unused, index) =>
      makeAlert({
        id: `al-${index}`,
        code: 'error_loop',
        detail: `同一报错反复出现：${'stack frame '.repeat(60)}`,
        factIds: facts.slice(0, 6).map((fact) => fact.id),
      }),
    );

    const packed = packDiagnosisPrompt(
      makeRequest({
        userPrompt: '增量重构整个编排层，注意不要破坏六边形架构依赖方向 '.repeat(40),
        episode: makeEpisode({ touchedFiles: facts.map((fact) => `src/app/file-${fact.id}.ts`) }),
        recentFacts: facts,
        alerts,
      }),
    );

    expect(packed.userPrompt.length).toBeLessThanOrEqual(6000);
    expect(packed.allowedFactIds.length).toBeGreaterThan(0);
    for (const factId of packed.allowedFactIds) {
      expect(packed.userPrompt).toContain(`[${factId}]`);
    }
  });

  it('is deterministic', () => {
    const request = makeRequest({ alerts: [makeAlert()] });
    expect(packDiagnosisPrompt(request)).toEqual(packDiagnosisPrompt(request));
  });

  it('selects incident / in_progress / delivery lenses and includes mode instructions + anti-bland rules', () => {
    const baseTurn: TurnProjection = {
      id: 'turn-lens',
      turnIndex: 1,
      userPrompt: '补全 L2 诊断视角并加单测',
      startedAt: TS,
      isRunning: true,
      dominantPhase: 'mutating',
      evidenceLevel: 'unverified_mutation',
      microSteps: [
        { phase: 'exploring', actionCount: 2, verifyPassCount: 0, verifyFailCount: 0, mutationCount: 0, probeCount: 0 },
        { phase: 'mutating', actionCount: 3, verifyPassCount: 0, verifyFailCount: 0, mutationCount: 2, probeCount: 0 },
      ],
      episodeIds: ['ep-1'],
      representativeEpisodeId: 'ep-1',
      actionCount: 5,
      mutationCount: 2,
      verifyPassCount: 0,
      verifyFailCount: 0,
      probeCount: 0,
      toolsUsed: { read_file: 2, edit_file: 3 },
      touchedFiles: ['src/adapters/diagnoser/context-packer.ts'],
      inspectedFiles: ['src/domain/types.ts'],
      activeAlertCount: 0,
      contentHash: 'h-lens',
    };

    const inProgressReq = makeRequest({
      episode: makeEpisode({ verifyFailCount: 0, verifyPassCount: 0 }),
      turn: baseTurn,
      alerts: [],
    });
    expect(detectDiagnosisLens(inProgressReq)).toBe('in_progress');
    const inProgressPacked = packDiagnosisPrompt(inProgressReq);
    expect(inProgressPacked.userPrompt).toContain('【本次解读视角】in_progress');
    expect(inProgressPacked.systemPrompt).toContain('禁止复读时间线或统计数字');
    expect(inProgressPacked.systemPrompt).toContain('禁止外交辞令');

    const incidentReq = makeRequest({
      episode: makeEpisode({ verifyFailCount: 1, verifyPassCount: 0 }),
      turn: { ...baseTurn, isRunning: false, verifyFailCount: 1, evidenceLevel: 'failing_loop' },
      alerts: [makeAlert({ code: 'error_loop', severity: 'alert' })],
    });
    expect(detectDiagnosisLens(incidentReq)).toBe('incident');
    const incidentPacked = packDiagnosisPrompt(incidentReq);
    expect(incidentPacked.userPrompt).toContain('【本次解读视角】incident');

    const deliveryReq = makeRequest({
      episode: makeEpisode({ verifyFailCount: 0, verifyPassCount: 1, evidenceLevel: 'verified_pass' }),
      turn: {
        ...baseTurn,
        isRunning: false,
        verifyFailCount: 0,
        verifyPassCount: 1,
        evidenceLevel: 'verified_pass',
      },
      alerts: [],
    });
    expect(detectDiagnosisLens(deliveryReq)).toBe('delivery');
    const deliveryPacked = packDiagnosisPrompt(deliveryReq);
    expect(deliveryPacked.userPrompt).toContain('【本次解读视角】delivery');
  });

  it('enriches turn summary with planSteps, subagents, deliveryReceipt, and stopAttribution within 6000 chars', () => {
    const richTurn: TurnProjection = {
      id: 'turn-rich',
      turnIndex: 2,
      userPrompt: '完成三视角诊断并跑通全量测试',
      startedAt: TS,
      endedAt: TS + 50_000,
      isRunning: false,
      dominantPhase: 'verifying',
      evidenceLevel: 'verified_pass',
      microSteps: [
        { phase: 'mutating', actionCount: 4, verifyPassCount: 0, verifyFailCount: 0, mutationCount: 2, probeCount: 0 },
        { phase: 'verifying', actionCount: 2, verifyPassCount: 2, verifyFailCount: 0, mutationCount: 0, probeCount: 0 },
      ],
      episodeIds: ['ep-1'],
      representativeEpisodeId: 'ep-1',
      actionCount: 6,
      mutationCount: 2,
      verifyPassCount: 2,
      verifyFailCount: 0,
      probeCount: 0,
      toolsUsed: { edit_file: 4, bash: 2 },
      touchedFiles: ['src/adapters/diagnoser/context-packer.ts'],
      inspectedFiles: ['src/domain/types.ts'],
      activeAlertCount: 0,
      contentHash: 'h-rich',
      planSteps: [
        { title: '修改 coordinator', status: 'done' },
        { title: '升级 context-packer', status: 'in_progress' },
        { title: '跑 vitest 验证', status: 'pending' },
      ],
      subagents: [
        {
          id: 'sub-1',
          name: 'research',
          taskSnippet: '调研 L2 触发链路',
          status: 'done',
          startedAt: TS + 100,
          endedAt: TS + 2000,
        },
      ],
      deliveryReceipt: {
        verdict: 'unverified_mutation',
        summary: '改 1 文件 · 仍有 ts 栈未补跑 typecheck',
        mutatedSourceFiles: 1,
        uncoveredStacks: ['ts'],
        policyViolationCount: 1,
      },
      stopAttribution: {
        kind: 'llm_max_tokens',
        blame: 'llm',
        severity: 'amber',
        label: '达到输出上限',
        reason: '单轮回复达到 max_tokens 截断',
      },
    };

    const packed = packDiagnosisPrompt(
      makeRequest({
        episode: makeEpisode({ verifyPassCount: 2, verifyFailCount: 0, evidenceLevel: 'verified_pass' }),
        turn: richTurn,
        recentFacts: [SESSION_META, USER_PROMPT_FACT, MUTATE_STARTED, MUTATE_FINISHED],
      }),
    );

    expect(packed.userPrompt.length).toBeLessThanOrEqual(6000);
    expect(packed.userPrompt).toContain('计划进度：1/3｜当前=升级 context-packer');
    expect(packed.userPrompt).toContain('子代理：共 1（运行 0 / 完成 1 / 失败 0）｜research(done:调研 L2 触发链路)');
    expect(packed.userPrompt).toContain('交付回执：verdict=unverified_mutation｜改 1 文件 · 仍有 ts 栈未补跑 typecheck｜未验证栈=ts｜策略违规=1');
    expect(packed.userPrompt).toContain('结束归因：llm_max_tokens（llm/达到输出上限）：单轮回复达到 max_tokens 截断');
    expect(packed.allowedFactIds).toContain('f3');
    for (const factId of packed.allowedFactIds) {
      expect(packed.userPrompt).toContain(`[${factId}]`);
    }
  });
});

// ============================================================================
// Config resolution
// ============================================================================

const NO_ENV: Readonly<Record<string, string | undefined>> = {};

describe('resolveLlmConfig', () => {
  let tmpDir: string;
  let modelsPath: string;

  beforeAll(async () => {
    tmpDir = await mkdtemp(path.join(os.tmpdir(), 'agent-pulse-llm-'));
    modelsPath = path.join(tmpDir, 'models.json');
    await writeFile(
      modelsPath,
      JSON.stringify({
        providers: {
          catboss: {
            api: 'openai-completions',
            apiKey: 'local-proxy-key',
            baseUrl: 'http://127.0.0.1:3425/v1',
            models: [
              { id: 'friday-personal/glm-5.3-flash' },
              { id: 'friday-personal/deepseek-v4.1-flash' },
            ],
          },
          'friday-c': {
            api: 'openai-completions',
            apiKey: 'remote-key',
            baseUrl: 'https://llm.example.com/v1/openai/native',
            models: [{ id: 'deepseek-v4.1-flash' }],
          },
          'anthropic-only': {
            api: 'anthropic-messages',
            apiKey: 'anthropic-key',
            baseUrl: 'https://anthropic.example.com',
            models: [{ id: 'deepseek-v9' }],
          },
        },
      }),
      'utf8',
    );
  });

  afterAll(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  it('prefers explicit baseUrl + model', () => {
    const config = resolveLlmConfig({
      baseUrl: 'http://localhost:9000/v1',
      model: 'deepseek-chat',
      apiKey: 'explicit-key',
      env: { AGENT_PULSE_LLM_BASE_URL: 'http://ignored/v1' },
    });

    expect(config).toEqual({
      baseUrl: 'http://localhost:9000/v1',
      apiKey: 'explicit-key',
      model: 'deepseek-chat',
      source: 'explicit',
    });
  });

  it('fills the explicit apiKey from env and tolerates a missing one', () => {
    expect(
      resolveLlmConfig({
        baseUrl: 'http://localhost:9000/v1',
        model: 'deepseek-chat',
        env: { DEEPSEEK_API_KEY: 'env-deepseek-key' },
      }),
    ).toMatchObject({ apiKey: 'env-deepseek-key', source: 'explicit' });

    expect(
      resolveLlmConfig({ baseUrl: 'http://127.0.0.1:3425/v1', model: 'deepseek-chat', env: NO_ENV }),
    ).toMatchObject({ apiKey: '', source: 'explicit' });
  });

  it('reads AGENT_PULSE_LLM_* env config', () => {
    const config = resolveLlmConfig({
      env: {
        AGENT_PULSE_LLM_BASE_URL: 'https://env.example.com/v1/',
        AGENT_PULSE_LLM_MODEL: 'deepseek-v4.1-flash',
        AGENT_PULSE_LLM_API_KEY: 'env-key',
      },
      modelsJsonPath: path.join(tmpDir, 'does-not-exist.json'),
    });

    expect(config).toEqual({
      baseUrl: 'https://env.example.com/v1/',
      apiKey: 'env-key',
      model: 'deepseek-v4.1-flash',
      source: 'env',
    });
  });

  it('auto-discovers the local proxy deepseek flash model from models.json', () => {
    const config = resolveLlmConfig({ modelsJsonPath: modelsPath, env: NO_ENV });

    expect(config).toBeDefined();
    expect(config?.source).toBe('pi-models-json');
    expect(config?.providerName).toBe('catboss');
    expect(config?.baseUrl).toBe('http://127.0.0.1:3425/v1');
    expect(config?.apiKey).toBe('local-proxy-key');
    expect(config?.model).toContain('deepseek');
    expect(config?.model).toContain('flash');
  });

  it('honours an explicit model id when reading models.json', () => {
    const config = resolveLlmConfig({
      modelsJsonPath: modelsPath,
      model: 'deepseek-v4.1-flash',
      env: NO_ENV,
    });

    expect(config).toMatchObject({
      providerName: 'friday-c',
      baseUrl: 'https://llm.example.com/v1/openai/native',
      model: 'deepseek-v4.1-flash',
      source: 'pi-models-json',
    });
  });

  it('returns undefined for missing or malformed models.json', async () => {
    expect(resolveLlmConfig({ modelsJsonPath: path.join(tmpDir, 'nope.json'), env: NO_ENV })).toBeUndefined();

    const brokenPath = path.join(tmpDir, 'broken.json');
    await writeFile(brokenPath, '{ not json', 'utf8');
    expect(resolveLlmConfig({ modelsJsonPath: brokenPath, env: NO_ENV })).toBeUndefined();

    const noDeepSeekPath = path.join(tmpDir, 'no-deepseek.json');
    await writeFile(
      noDeepSeekPath,
      JSON.stringify({
        providers: { other: { api: 'openai-completions', baseUrl: 'https://x/v1', models: [{ id: 'glm' }] } },
      }),
      'utf8',
    );
    expect(resolveLlmConfig({ modelsJsonPath: noDeepSeekPath, env: NO_ENV })).toBeUndefined();
  });

  it('never throws on hostile models.json content', async () => {
    const hostilePath = path.join(tmpDir, 'hostile.json');
    await writeFile(hostilePath, JSON.stringify({ providers: { weird: 'nope', other: null } }), 'utf8');
    expect(resolveLlmConfig({ modelsJsonPath: hostilePath, env: NO_ENV })).toBeUndefined();
  });
});

// ============================================================================
// OpenAI-compatible adapter
// ============================================================================

type FetchLike = typeof fetch;

function chatResponse(content: string, status = 200): Response {
  return new Response(JSON.stringify({ choices: [{ message: { role: 'assistant', content } }] }), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function makeFetch(content: string, status = 200): FetchLike & { mock: { calls: unknown[][] } } {
  return vi.fn(async () => chatResponse(content, status)) as unknown as FetchLike & {
    mock: { calls: unknown[][] };
  };
}

const VALID_PAYLOAD = {
  stageTitle: '修复登录接口空指针',
  whatChanged: '在 login.ts 里补了 token 判空，并调整了 session 缓存读取顺序。',
  decisionNote: '假设 500 源于未登录分支的 token 解引用，先验证最小修复。',
  verdict: 'speculative_guessing',
  confidence: 'medium',
  citedFactIds: ['f3', 'f4'],
  oneLineSummary: '已改两处登录逻辑但还没跑验证，结论仍待 typecheck 背书。',
  steeringPrompt: '先跑 npm run typecheck，通过后再补单测；不要继续扩大改动范围。',
};

function adapterWith(fetchImpl: FetchLike, apiKey = 'test-key'): OpenAICompatibleDiagnoserAdapter {
  return new OpenAICompatibleDiagnoserAdapter({
    baseUrl: 'http://127.0.0.1:3425/v1/',
    apiKey,
    model: 'friday-personal/deepseek-v4.1-flash',
    timeoutMs: 2_000,
    fetchImpl,
  });
}

describe('OpenAICompatibleDiagnoserAdapter', () => {
  it('exposes a model-scoped name', () => {
    const adapter = adapterWith(makeFetch('{}'));
    expect(adapter.name).toBe('openai-compatible:friday-personal/deepseek-v4.1-flash');
  });

  it('parses a plain JSON answer into a pending annotation', async () => {
    const fetchImpl = makeFetch(JSON.stringify(VALID_PAYLOAD));
    const annotation = await adapterWith(fetchImpl).diagnose(makeRequest());

    expect(annotation.verificationStatus).toBe('pending');
    expect(annotation.id).toBe('llm:sess-llm:ep-1');
    expect(annotation.targetEpisodeId).toBe('ep-1');
    expect(annotation.verdict).toBe('speculative_guessing');
    expect(annotation.confidence).toBe('medium');
    expect(annotation.citedFactIds).toEqual(['f3', 'f4']);
    expect(annotation.stageTitle).toBe('修复登录接口空指针');
    expect(annotation.whatChanged).toContain('login.ts');
    expect(annotation.decisionNote).toContain('500');
    expect(annotation.oneLineSummary).toContain('typecheck');
    expect(annotation.steeringPrompt).toContain('npm run typecheck');

    expect(fetchImpl.mock.calls.length).toBe(1);
    const [url, init] = fetchImpl.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('http://127.0.0.1:3425/v1/chat/completions');
    expect(init.method).toBe('POST');
    const headers = init.headers as Record<string, string>;
    expect(headers['authorization']).toBe('Bearer test-key');

    const body = JSON.parse(String(init.body)) as {
      model: string;
      temperature: number;
      messages: { role: string; content: string }[];
    };
    expect(body.model).toBe('friday-personal/deepseek-v4.1-flash');
    expect(body.temperature).toBe(0.1);
    expect(body.messages[0]?.role).toBe('system');
    expect(body.messages[1]?.content).toContain('[f3]');
  });

  it('omits the Authorization header when apiKey is empty', async () => {
    const fetchImpl = makeFetch(JSON.stringify(VALID_PAYLOAD));
    await adapterWith(fetchImpl, '').diagnose(makeRequest());

    const [, init] = fetchImpl.mock.calls[0] as [string, RequestInit];
    const headers = init.headers as Record<string, string>;
    expect(headers['authorization']).toBeUndefined();
  });

  it('extracts JSON wrapped in a markdown fence', async () => {
    const fenced = ['```json', JSON.stringify(VALID_PAYLOAD, null, 2), '```'].join('\n');
    const annotation = await adapterWith(makeFetch(fenced)).diagnose(makeRequest());

    expect(annotation.verificationStatus).toBe('pending');
    expect(annotation.verdict).toBe('speculative_guessing');
  });

  it('extracts JSON surrounded by prose', async () => {
    const chatty = `好的，这是诊断结果：\n${JSON.stringify(VALID_PAYLOAD)}\n希望有帮助。`;
    const annotation = await adapterWith(makeFetch(chatty)).diagnose(makeRequest());

    expect(annotation.verificationStatus).toBe('pending');
    expect(annotation.oneLineSummary).toContain('typecheck');
  });

  it('accepts content returned as an array of text parts', async () => {
    const fetchImpl = vi.fn(async () =>
      new Response(
        JSON.stringify({
          choices: [{ message: { content: [{ type: 'text', text: JSON.stringify(VALID_PAYLOAD) }] } }],
        }),
        { status: 200 },
      ),
    ) as unknown as FetchLike;

    const annotation = await adapterWith(fetchImpl).diagnose(makeRequest());
    expect(annotation.verificationStatus).toBe('pending');
  });

  it('drops a null steeringPrompt / decisionNote', async () => {
    const payload = {
      ...VALID_PAYLOAD,
      verdict: 'grounded_progress',
      confidence: 'high',
      decisionNote: null,
      steeringPrompt: null,
    };
    const annotation = await adapterWith(makeFetch(JSON.stringify(payload))).diagnose(makeRequest());

    expect(annotation.steeringPrompt).toBeUndefined();
    expect(annotation.decisionNote).toBeUndefined();
    expect(annotation.verificationStatus).toBe('pending');
  });

  it('degrades to the NoOp diagnoser on HTTP errors without leaking the apiKey', async () => {
    const fetchImpl = makeFetch('upstream exploded', 500);
    const annotation = await adapterWith(fetchImpl, 'super-secret-key').diagnose(
      makeRequest({ alerts: [makeAlert()] }),
    );

    expect(annotation.verificationStatus).toBe('degraded_offline');
    expect(annotation.id.startsWith('noop:')).toBe(true);
    expect(annotation.rejectionReason).toContain('HTTP 500');
    expect(JSON.stringify(annotation)).not.toContain('super-secret-key');
  });

  it('degrades on a non-JSON response body', async () => {
    const fetchImpl = vi.fn(
      async () => new Response('<html>bad gateway</html>', { status: 200 }),
    ) as unknown as FetchLike;

    const annotation = await adapterWith(fetchImpl).diagnose(makeRequest());
    expect(annotation.verificationStatus).toBe('degraded_offline');
  });

  it.each([
    ['invalid verdict', { ...VALID_PAYLOAD, verdict: 'totally_fine' }],
    ['invalid confidence', { ...VALID_PAYLOAD, confidence: 'certain' }],
    ['empty oneLineSummary', { ...VALID_PAYLOAD, oneLineSummary: '   ' }],
    ['non-array citedFactIds', { ...VALID_PAYLOAD, citedFactIds: 'f3' }],
    ['empty citedFactIds', { ...VALID_PAYLOAD, citedFactIds: [] }],
    ['broken JSON content', 'not json at all'],
  ])('degrades on %s', async (_label, payload) => {
    const content = typeof payload === 'string' ? payload : JSON.stringify(payload);
    const annotation = await adapterWith(makeFetch(content)).diagnose(makeRequest());

    expect(annotation.verificationStatus).toBe('degraded_offline');
    expect(annotation.id.startsWith('noop:')).toBe(true);
  });

  it('degrades when fetch rejects (network down)', async () => {
    const fetchImpl = vi.fn(async () => {
      throw new Error('connect ECONNREFUSED 127.0.0.1:3425');
    }) as unknown as FetchLike;

    const annotation = await adapterWith(fetchImpl).diagnose(makeRequest());
    expect(annotation.verificationStatus).toBe('degraded_offline');
    expect(annotation.rejectionReason).toContain('ECONNREFUSED');
  });

  it('aborts and degrades when the request times out', async () => {
    const hangingFetch = ((_url: string, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          const error = new Error('This operation was aborted');
          error.name = 'AbortError';
          reject(error);
        });
      })) as unknown as FetchLike;

    const adapter = new OpenAICompatibleDiagnoserAdapter({
      baseUrl: 'http://127.0.0.1:3425/v1',
      apiKey: 'k',
      model: 'deepseek-v4.1-flash',
      timeoutMs: 20,
      fetchImpl: hangingFetch,
    });

    const annotation = await adapter.diagnose(makeRequest());
    expect(annotation.verificationStatus).toBe('degraded_offline');
    expect(annotation.rejectionReason).toContain('超时');
  });

  it('uses an injected fallback and forces degraded_offline', async () => {
    const fallbackAnnotation: SemanticAnnotation = {
      id: 'custom:1',
      targetEpisodeId: 'ep-1',
      verdict: 'uncertain',
      confidence: 'low',
      citedFactIds: ['f3'],
      verificationStatus: 'pending',
      oneLineSummary: '自定义降级批注',
      createdAt: TS,
    };
    const fallback: SemanticDiagnoserPort = {
      name: 'custom-fallback',
      diagnose: vi.fn(async () => fallbackAnnotation),
    };

    const adapter = new OpenAICompatibleDiagnoserAdapter({
      baseUrl: 'http://127.0.0.1:3425/v1',
      apiKey: 'k',
      model: 'deepseek-v4.1-flash',
      fetchImpl: makeFetch('boom', 503),
      fallback,
    });

    const annotation = await adapter.diagnose(makeRequest());
    expect(fallback.diagnose).toHaveBeenCalledTimes(1);
    expect(annotation.id).toBe('custom:1');
    expect(annotation.verificationStatus).toBe('degraded_offline');
  });

  it('still returns a NoOp annotation when the fallback itself throws', async () => {
    const fallback: SemanticDiagnoserPort = {
      name: 'broken-fallback',
      diagnose: async () => {
        throw new Error('fallback exploded');
      },
    };

    const adapter = new OpenAICompatibleDiagnoserAdapter({
      baseUrl: 'http://127.0.0.1:3425/v1',
      apiKey: 'k',
      model: 'deepseek-v4.1-flash',
      fetchImpl: makeFetch('boom', 500),
      fallback,
    });

    const annotation = await adapter.diagnose(makeRequest());
    expect(annotation.verificationStatus).toBe('degraded_offline');
    expect(annotation.id.startsWith('noop:')).toBe(true);
  });
});
