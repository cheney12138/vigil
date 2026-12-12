import { mkdtemp, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  callLlmCompletion,
  JsonlUsageLedger,
  LlmConfigManager,
  OpenAIAssetReviewerAdapter,
  OpenAICompatibleDiagnoserAdapter,
  testLlmEndpoint,
} from '../src/adapters/diagnoser/index.js';
import { createDaemonLlmConfigManager } from '../src/app/cli.js';
import type { Episode, FactEvent, L2DiagnosisRequest } from '../src/domain/types.js';
import type { AssetReviewContext } from '../src/ports/index.js';

const tempDirs: string[] = [];

async function makeTempDir(prefix = 'vigil-llm-config-'): Promise<string> {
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

// ============================================================================
// 1. 三协议 HTTP 客户端 (callLlmCompletion / testLlmEndpoint)
// ============================================================================

describe('llm-http-client (3 protocols)', () => {
  it('supports openai-completions with bearer auth, jsonMode, array content & usage', async () => {
    let capturedUrl = '';
    let capturedHeaders: Record<string, string> = {};
    let capturedBody: Record<string, unknown> = {};

    const fetchImpl = (async (input, init) => {
      capturedUrl = String(input);
      capturedHeaders = (init?.headers ?? {}) as Record<string, string>;
      capturedBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      return new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                content: [{ type: 'text', text: '{"ok":true}' }],
              },
            },
          ],
          usage: {
            prompt_tokens: 120,
            completion_tokens: 30,
            total_tokens: 150,
            prompt_tokens_details: { cached_tokens: 64 },
          },
        }),
        { status: 200 },
      );
    }) as typeof fetch;

    const res = await callLlmCompletion({
      baseUrl: 'https://api.deepseek.com/v1/',
      apiKey: 'sk-ds-secret-1234',
      model: 'deepseek-chat',
      apiFormat: 'openai-completions',
      systemPrompt: 'sys',
      userPrompt: 'usr',
      temperature: 0.2,
      maxTokens: 256,
      jsonMode: true,
      fetchImpl,
    });

    expect(capturedUrl).toBe('https://api.deepseek.com/v1/chat/completions');
    expect(capturedHeaders['authorization']).toBe('Bearer sk-ds-secret-1234');
    expect(capturedHeaders['x-api-key']).toBeUndefined();
    expect(capturedBody).toEqual({
      model: 'deepseek-chat',
      temperature: 0.2,
      messages: [
        { role: 'system', content: 'sys' },
        { role: 'user', content: 'usr' },
      ],
      response_format: { type: 'json_object' },
      max_tokens: 256,
    });
    expect(res.text).toBe('{"ok":true}');
    expect(res.httpStatus).toBe(200);
    expect(res.usage).toEqual({
      promptTokens: 120,
      completionTokens: 30,
      totalTokens: 150,
      promptCacheHitTokens: 64,
    });
  });

  it('supports openai-responses with output_text / output[].content[] & input_tokens usage', async () => {
    let capturedUrl = '';
    let capturedHeaders: Record<string, string> = {};
    let capturedBody: Record<string, unknown> = {};

    const fetchImpl = (async (input, init) => {
      capturedUrl = String(input);
      capturedHeaders = (init?.headers ?? {}) as Record<string, string>;
      capturedBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      return new Response(
        JSON.stringify({
          output: [
            {
              type: 'message',
              content: [{ type: 'output_text', text: 'responses-hello' }],
            },
          ],
          usage: {
            input_tokens: 200,
            output_tokens: 45,
            total_tokens: 245,
            input_tokens_details: { cached_tokens: 100 },
          },
        }),
        { status: 200 },
      );
    }) as typeof fetch;

    const res = await callLlmCompletion({
      baseUrl: 'https://api.openai.com/v1',
      apiKey: 'sk-openai-responses',
      model: 'gpt-5-codex',
      apiFormat: 'openai-responses',
      systemPrompt: 'sys-inst',
      userPrompt: 'usr-input',
      maxTokens: 512,
      fetchImpl,
    });

    expect(capturedUrl).toBe('https://api.openai.com/v1/responses');
    expect(capturedHeaders['authorization']).toBe('Bearer sk-openai-responses');
    expect(capturedBody).toEqual({
      model: 'gpt-5-codex',
      instructions: 'sys-inst',
      input: 'usr-input',
      max_output_tokens: 512,
    });
    expect(res.text).toBe('responses-hello');
    expect(res.usage).toEqual({
      promptTokens: 200,
      completionTokens: 45,
      totalTokens: 245,
      promptCacheHitTokens: 100,
    });
  });

  it('supports anthropic-messages with x-api-key, anthropic-version & cache_read_input_tokens', async () => {
    let capturedUrl = '';
    let capturedHeaders: Record<string, string> = {};
    let capturedBody: Record<string, unknown> = {};

    const fetchImpl = (async (input, init) => {
      capturedUrl = String(input);
      capturedHeaders = (init?.headers ?? {}) as Record<string, string>;
      capturedBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      return new Response(
        JSON.stringify({
          content: [
            { type: 'thinking', thinking: 'ignored' },
            { type: 'text', text: 'claude-reply' },
          ],
          usage: {
            input_tokens: 300,
            output_tokens: 60,
            cache_read_input_tokens: 180,
          },
        }),
        { status: 200 },
      );
    }) as typeof fetch;

    const res = await callLlmCompletion({
      baseUrl: 'https://api.anthropic.com',
      apiKey: 'sk-ant-secret-9999',
      model: 'claude-haiku-4-5',
      apiFormat: 'anthropic-messages',
      systemPrompt: 'sys-claude',
      userPrompt: 'usr-claude',
      temperature: 0.1,
      fetchImpl,
    });

    expect(capturedUrl).toBe('https://api.anthropic.com/v1/messages');
    expect(capturedHeaders['x-api-key']).toBe('sk-ant-secret-9999');
    expect(capturedHeaders['anthropic-version']).toBe('2023-06-01');
    expect(capturedHeaders['authorization']).toBeUndefined();
    expect(capturedBody).toEqual({
      model: 'claude-haiku-4-5',
      max_tokens: 2048,
      system: 'sys-claude',
      messages: [{ role: 'user', content: 'usr-claude' }],
      temperature: 0.1,
    });
    expect(res.text).toBe('claude-reply');
    expect(res.usage).toEqual({
      promptTokens: 300,
      completionTokens: 60,
      totalTokens: 360,
      promptCacheHitTokens: 180,
    });
  });

  it('omits auth headers when authHeaderMode is none and scrubs secrets on errors', async () => {
    let capturedHeaders: Record<string, string> = {};
    const okFetch = (async (_url, init) => {
      capturedHeaders = (init?.headers ?? {}) as Record<string, string>;
      return new Response(
        JSON.stringify({ choices: [{ message: { content: 'OK' } }] }),
        { status: 200 },
      );
    }) as typeof fetch;

    await callLlmCompletion({
      baseUrl: 'http://127.0.0.1:11434/v1',
      apiKey: 'ignored-key',
      model: 'qwen2.5-coder:7b',
      authHeaderMode: 'none',
      systemPrompt: 's',
      userPrompt: 'u',
      fetchImpl: okFetch,
    });
    expect(capturedHeaders['authorization']).toBeUndefined();
    expect(capturedHeaders['x-api-key']).toBeUndefined();

    const secret = 'sk-leak-check-abcdef';
    const failFetch = (async () => {
      return new Response(
        JSON.stringify({ error: { message: `bad token ${secret}` } }),
        { status: 401 },
      );
    }) as typeof fetch;

    const testResult = await testLlmEndpoint({
      baseUrl: 'https://api.example.com/v1',
      apiKey: secret,
      model: 'm1',
      apiFormat: 'openai-completions',
      fetchImpl: failFetch,
    });

    expect(testResult.ok).toBe(false);
    expect(testResult.httpStatus).toBe(401);
    expect(testResult.resolvedEndpoint).toBe('https://api.example.com/v1/chat/completions');
    expect(testResult.errorMessage).toContain('HTTP 401');
    expect(testResult.errorMessage).not.toContain(secret);
    expect(testResult.errorMessage).toContain('***');
  });

  it('testLlmEndpoint returns ok: true with replyPreview on success', async () => {
    const fetchImpl = (async () =>
      new Response(JSON.stringify({ output_text: 'OK, ready' }), { status: 200 })) as typeof fetch;

    const result = await testLlmEndpoint({
      baseUrl: 'https://api.openai.com/v1',
      apiKey: 'sk-test-1234',
      model: 'gpt-5-mini',
      apiFormat: 'openai-responses',
      fetchImpl,
    });

    expect(result.ok).toBe(true);
    expect(result.httpStatus).toBe(200);
    expect(result.apiFormat).toBe('openai-responses');
    expect(result.resolvedEndpoint).toBe('https://api.openai.com/v1/responses');
    expect(result.replyPreview).toBe('OK, ready');
  });

  it('extracts finishReason and truncated flag across all 3 protocols', async () => {
    // 1. openai-completions: length -> truncated: true; stop -> truncated: false
    const completionsTruncated = await callLlmCompletion({
      baseUrl: 'https://api.deepseek.com/v1',
      apiKey: 'sk-test-trunc-1',
      model: 'deepseek-v4.1-flash',
      apiFormat: 'openai-completions',
      systemPrompt: 's',
      userPrompt: 'u',
      fetchImpl: (async () =>
        new Response(
          JSON.stringify({
            choices: [{ finish_reason: 'length', message: { content: '{"partial":' } }],
            usage: { prompt_tokens: 100, completion_tokens: 16384, total_tokens: 16484 },
          }),
          { status: 200 },
        )) as typeof fetch,
    });
    expect(completionsTruncated.finishReason).toBe('length');
    expect(completionsTruncated.truncated).toBe(true);

    const completionsNormal = await callLlmCompletion({
      baseUrl: 'https://api.deepseek.com/v1',
      apiKey: 'sk-test-trunc-1',
      model: 'deepseek-v4.1-flash',
      apiFormat: 'openai-completions',
      systemPrompt: 's',
      userPrompt: 'u',
      fetchImpl: (async () =>
        new Response(
          JSON.stringify({
            choices: [{ finish_reason: 'stop', message: { content: '{"ok":true}' } }],
          }),
          { status: 200 },
        )) as typeof fetch,
    });
    expect(completionsNormal.finishReason).toBe('stop');
    expect(completionsNormal.truncated).toBe(false);

    // 2. openai-responses: incomplete (with partial output_text) -> truncated: true; completed -> truncated: false
    const responsesTruncated = await callLlmCompletion({
      baseUrl: 'https://api.openai.com/v1',
      apiKey: 'sk-test-trunc-2',
      model: 'o3',
      apiFormat: 'openai-responses',
      systemPrompt: 's',
      userPrompt: 'u',
      fetchImpl: (async () =>
        new Response(
          JSON.stringify({
            status: 'incomplete',
            incomplete_details: { reason: 'max_output_tokens' },
            output_text: '{"executiveSummary":"partial',
            usage: { input_tokens: 100, output_tokens: 16384, total_tokens: 16484 },
          }),
          { status: 200 },
        )) as typeof fetch,
    });
    expect(responsesTruncated.text).toBe('{"executiveSummary":"partial');
    expect(responsesTruncated.finishReason).toBe('max_output_tokens');
    expect(responsesTruncated.truncated).toBe(true);

    const responsesIncompleteFallback = await callLlmCompletion({
      baseUrl: 'https://api.openai.com/v1',
      apiKey: 'sk-test-trunc-2',
      model: 'o3',
      apiFormat: 'openai-responses',
      systemPrompt: 's',
      userPrompt: 'u',
      fetchImpl: (async () =>
        new Response(
          JSON.stringify({
            status: 'incomplete',
            output_text: '{"partial":1',
          }),
          { status: 200 },
        )) as typeof fetch,
    });
    expect(responsesIncompleteFallback.finishReason).toBe('incomplete');
    expect(responsesIncompleteFallback.truncated).toBe(true);

    const responsesNormal = await callLlmCompletion({
      baseUrl: 'https://api.openai.com/v1',
      apiKey: 'sk-test-trunc-2',
      model: 'o3',
      apiFormat: 'openai-responses',
      systemPrompt: 's',
      userPrompt: 'u',
      fetchImpl: (async () =>
        new Response(
          JSON.stringify({
            status: 'completed',
            output_text: '{"ok":true}',
          }),
          { status: 200 },
        )) as typeof fetch,
    });
    expect(responsesNormal.finishReason).toBe('completed');
    expect(responsesNormal.truncated).toBe(false);

    // 3. anthropic-messages: max_tokens -> truncated: true; end_turn -> truncated: false
    const anthropicTruncated = await callLlmCompletion({
      baseUrl: 'https://api.anthropic.com',
      apiKey: 'sk-test-trunc-3',
      model: 'claude-sonnet-4-5',
      apiFormat: 'anthropic-messages',
      systemPrompt: 's',
      userPrompt: 'u',
      fetchImpl: (async () =>
        new Response(
          JSON.stringify({
            stop_reason: 'max_tokens',
            content: [{ type: 'text', text: '{"executiveSummary":"partial' }],
          }),
          { status: 200 },
        )) as typeof fetch,
    });
    expect(anthropicTruncated.finishReason).toBe('max_tokens');
    expect(anthropicTruncated.truncated).toBe(true);

    const anthropicNormal = await callLlmCompletion({
      baseUrl: 'https://api.anthropic.com',
      apiKey: 'sk-test-trunc-3',
      model: 'claude-sonnet-4-5',
      apiFormat: 'anthropic-messages',
      systemPrompt: 's',
      userPrompt: 'u',
      fetchImpl: (async () =>
        new Response(
          JSON.stringify({
            stop_reason: 'end_turn',
            content: [{ type: 'text', text: '{"ok":true}' }],
          }),
          { status: 200 },
        )) as typeof fetch,
    });
    expect(anthropicNormal.finishReason).toBe('end_turn');
    expect(anthropicNormal.truncated).toBe(false);
  });
});

// ============================================================================
// 2. Adapters multi-protocol support
// ============================================================================

describe('Adapters multi-protocol support', () => {
  const TS = 1_735_000_000_000;
  const episode: Episode = {
    id: 'ep-proto',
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
    { id: 'f1', parentId: null, ts: TS, kind: 'action_started', callId: 'c1', tool: 'edit', category: 'mutate', targetPath: 'src/a.ts' },
  ];
  const diagReq: L2DiagnosisRequest = {
    sessionId: 'sess-proto',
    userPrompt: 'fix bug',
    episode,
    recentFacts: facts,
    alerts: [],
    reason: 'episode_closed',
  };

  it('OpenAICompatibleDiagnoserAdapter works over anthropic-messages & openai-responses', async () => {
    const dir = await makeTempDir();
    const ledger = new JsonlUsageLedger({ filePath: path.join(dir, 'diag-usage.jsonl') });

    const diagPayload = JSON.stringify({
      stageTitle: '修复模块 A',
      verdict: 'grounded_progress',
      confidence: 'high',
      citedFactIds: ['f1'],
      oneLineSummary: '已完成修复并等待校验。',
    });

    const anthropicAdapter = new OpenAICompatibleDiagnoserAdapter({
      baseUrl: 'https://api.anthropic.com',
      apiKey: 'sk-ant-diag-1234',
      model: 'claude-haiku-4-5',
      apiFormat: 'anthropic-messages',
      usageLedger: ledger,
      providerName: 'anthropic',
      fetchImpl: (async (url, init) => {
        expect(String(url)).toBe('https://api.anthropic.com/v1/messages');
        const hdrs = init?.headers as Record<string, string>;
        expect(hdrs['x-api-key']).toBe('sk-ant-diag-1234');
        expect(hdrs['anthropic-version']).toBe('2023-06-01');
        return new Response(
          JSON.stringify({
            content: [{ type: 'text', text: diagPayload }],
            usage: { input_tokens: 80, output_tokens: 20, cache_read_input_tokens: 40 },
          }),
          { status: 200 },
        );
      }) as typeof fetch,
    });

    const ann = await anthropicAdapter.diagnose(diagReq);
    expect(ann.verificationStatus).toBe('pending');
    expect(ann.verdict).toBe('grounded_progress');
    expect(ledger.getSummary()).toMatchObject({
      remoteCalls: 1,
      promptTokens: 80,
      completionTokens: 20,
      totalTokens: 100,
      promptCacheHitTokens: 40,
    });
  });

  it('OpenAIAssetReviewerAdapter works over openai-responses', async () => {
    const reviewContext: AssetReviewContext = {
      candidate: {
        id: 'cand-1',
        fingerprint: 'fp-1',
        source: 'verdict_cluster',
        tier: 'repo_rule',
        exportKind: 'l1_rule',
        scope: 'project',
        projectName: 'demo',
        categoryLabel: '规范',
        title: '规则标题',
        draftContent: '规则正文',
        targetPath: '/tmp/rule.md',
        displayTargetPath: '~/.vigil/handbook/demo.md',
        writeMode: 'append',
        previewDiff: '+ 规则正文',
        canWrite: true,
        hitCount: 2,
        distinctSessionCount: 1,
        totalFollowupTokens: 0,
        confidence: 0.9,
        latestAt: TS,
        evidences: [{ id: 'ev-1', timestamp: TS, quote: '证据' }],
      },
      sourceDigest: 'digest-1',
      existingRulesExcerpt: '',
    };

    const reviewer = new OpenAIAssetReviewerAdapter({
      baseUrl: 'https://api.openai.com/v1',
      apiKey: 'sk-resp-key',
      model: 'gpt-5-mini',
      apiFormat: 'openai-responses',
      fetchImpl: (async (url, init) => {
        expect(String(url)).toBe('https://api.openai.com/v1/responses');
        const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
        expect(body['instructions']).toBeTruthy();
        expect(body['input']).toBeTruthy();
        return new Response(
          JSON.stringify({
            output_text: JSON.stringify({
              verdict: 'promote',
              summary: '高价值规则，建议沉淀。',
              risks: [],
              proposals: [
                {
                  id: 'p1',
                  label: '精炼版',
                  exportKind: 'l1_rule',
                  title: '精炼标题',
                  draftContent: '- 约束条款',
                },
              ],
            }),
            usage: { input_tokens: 100, output_tokens: 50, total_tokens: 150 },
          }),
          { status: 200 },
        );
      }) as typeof fetch,
    });

    const review = await reviewer.reviewCandidate({ context: reviewContext });
    expect(review.verdict).toBe('promote');
    expect(review.proposals).toHaveLength(1);
  });
});

// ============================================================================
// 3. LlmConfigManager: 多源发现、持久化分离、双角色路由、连通性测试
// ============================================================================

describe('LlmConfigManager', () => {
  async function setupLocalWorkspace() {
    const homeDir = await makeTempDir('vigil-home-');
    const piDir = path.join(homeDir, '.pi', 'agent');
    const claudeDir = path.join(homeDir, '.claude');
    const codexDir = path.join(homeDir, '.codex');
    await mkdir(piDir, { recursive: true });
    await mkdir(claudeDir, { recursive: true });
    await mkdir(codexDir, { recursive: true });

    await writeFile(
      path.join(piDir, 'models.json'),
      JSON.stringify({
        providers: {
          catboss: {
            api: 'openai-completions',
            apiKey: 'sk-catboss-secret-9988',
            baseUrl: 'http://127.0.0.1:3425/v1',
            models: [
              { id: 'friday-personal/deepseek-v4.1-flash', name: 'DeepSeek Flash' },
              { id: 'claude-sonnet-4-5', name: 'Claude Sonnet', api: 'anthropic-messages' },
              { id: 'gpt-5-codex', name: 'GPT-5 Codex', api: 'openai-responses' },
            ],
          },
          'friday-c': {
            api: 'openai-completions',
            apiKey: 'sk-fridayc-secret-1122',
            baseUrl: 'https://llm.example.com/v1/openai/native',
            models: [{ id: 'deepseek-v4.1-flash' }],
          },
        },
      }),
      'utf8',
    );

    await writeFile(
      path.join(claudeDir, 'settings.json'),
      JSON.stringify({
        env: {
          ANTHROPIC_BASE_URL: 'https://claude-proxy.local/anthropic',
          ANTHROPIC_AUTH_TOKEN: 'sk-claude-token-5566',
          ANTHROPIC_MODEL: 'claude-sonnet-4-5',
        },
      }),
      'utf8',
    );

    await writeFile(
      path.join(codexDir, 'config.toml'),
      [
        'model = "gpt-5.3-codex"',
        'model_provider = "my_codex"',
        '',
        '[model_providers.my_codex]',
        'name = "My Codex"',
        'base_url = "https://codex.local/v1"',
        'wire_api = "responses"',
        'env_key = "CODEX_PROXY_KEY"',
      ].join('\n'),
      'utf8',
    );

    return homeDir;
  }

  it('discovers pi/claude/codex/env sources without leaking secrets in snapshot and auto-selects catboss deepseek flash', async () => {
    const homeDir = await setupLocalWorkspace();
    const manager = new LlmConfigManager({
      homeDir,
      env: {
        CODEX_PROXY_KEY: 'sk-codex-env-3344',
        DEEPSEEK_API_KEY: 'sk-env-ds-7788',
        ANTHROPIC_API_KEY: 'sk-env-ant-4455',
        OPENAI_API_KEY: 'sk-env-oai-6677',
      },
    });

    const snapshot = manager.getSnapshot();
    const serialized = JSON.stringify(snapshot);
    expect(serialized).not.toContain('sk-catboss-secret-9988');
    expect(serialized).not.toContain('sk-fridayc-secret-1122');
    expect(serialized).not.toContain('sk-claude-token-5566');
    expect(serialized).not.toContain('sk-codex-env-3344');
    expect(serialized).not.toContain('sk-env-ds-7788');
    expect(serialized).not.toContain('sk-env-ant-4455');
    expect(serialized).not.toContain('sk-env-oai-6677');

    // 验证全量发现与模型级协议覆盖
    const catboss = snapshot.profiles.find((p) => p.id === 'discovered:pi:catboss');
    expect(catboss).toBeDefined();
    expect(catboss?.readOnly).toBe(true);
    expect(catboss?.hasApiKey).toBe(true);
    expect(catboss?.maskedApiKey).toBe('sk-c***9988');
    expect(catboss?.models).toEqual([
      { id: 'friday-personal/deepseek-v4.1-flash', name: 'DeepSeek Flash' },
      { id: 'claude-sonnet-4-5', name: 'Claude Sonnet', apiFormat: 'anthropic-messages' },
      { id: 'gpt-5-codex', name: 'GPT-5 Codex', apiFormat: 'openai-responses' },
    ]);

    expect(snapshot.profiles.some((p) => p.id === 'discovered:pi:friday-c')).toBe(true);

    const claude = snapshot.profiles.find((p) => p.id === 'discovered:claude:settings');
    expect(claude).toMatchObject({
      apiFormat: 'anthropic-messages',
      baseUrl: 'https://claude-proxy.local/anthropic',
      defaultModel: 'claude-sonnet-4-5',
      hasApiKey: true,
      readOnly: true,
    });

    const codex = snapshot.profiles.find((p) => p.id === 'discovered:codex:my_codex');
    expect(codex).toMatchObject({
      apiFormat: 'openai-responses',
      baseUrl: 'https://codex.local/v1',
      defaultModel: 'gpt-5.3-codex',
      hasApiKey: true,
      readOnly: true,
    });

    expect(snapshot.profiles.some((p) => p.id === 'discovered:env:deepseek')).toBe(true);
    expect(snapshot.profiles.some((p) => p.id === 'discovered:env:anthropic')).toBe(true);
    expect(snapshot.profiles.some((p) => p.id === 'discovered:env:openai')).toBe(true);

    // 开箱自动选中 catboss · friday-personal/deepseek-v4.1-flash
    const activeDiag = manager.resolveActiveDiagnosis();
    expect(activeDiag).toMatchObject({
      profileId: 'discovered:pi:catboss',
      providerName: 'catboss',
      model: 'friday-personal/deepseek-v4.1-flash',
      apiFormat: 'openai-completions',
      apiKey: 'sk-catboss-secret-9988',
    });

    // 默认资产复核继承 diagnosis
    expect(snapshot.activeAssetReview?.inheritsDiagnosis).toBe(true);
    expect(snapshot.activeAssetReview?.model).toBe('friday-personal/deepseek-v4.1-flash');
  });

  it('persists custom profiles to models.json (no keys) and secrets.json (0600), handles blank-keep / copyKey / dual-role routing / delete cleanup', async () => {
    const homeDir = await setupLocalWorkspace();
    const vigilRoot = path.join(homeDir, '.vigil');
    const manager = new LlmConfigManager({ homeDir, env: {} });

    // 1) 从 catboss 复制密钥创建自定义渠道
    const createRes = manager.save({
      upsertProfile: {
        name: 'My Custom Gateway',
        presetId: 'custom',
        apiFormat: 'anthropic-messages',
        baseUrl: 'https://my-gateway.internal',
        defaultModel: 'claude-sonnet-4-5',
        copyKeyFromProfileId: 'discovered:pi:catboss',
      },
    });
    expect(createRes.ok).toBe(true);
    const customId = createRes.savedProfileId!;
    expect(customId.startsWith('custom:my-custom-gateway-')).toBe(true);

    // 验证 models.json 无明文密钥、secrets.json 为 0600 权限且含密钥
    const modelsJsonRaw = await readFile(path.join(vigilRoot, 'models.json'), 'utf8');
    expect(modelsJsonRaw).not.toContain('sk-catboss-secret-9988');
    const secretsPath = path.join(vigilRoot, 'secrets.json');
    const secretsStat = await stat(secretsPath);
    expect(secretsStat.mode & 0o777).toBe(0o600);
    const secretsObj = JSON.parse(await readFile(secretsPath, 'utf8')) as Record<string, string>;
    expect(secretsObj[customId]).toBe('sk-catboss-secret-9988');

    // 2) 编辑渠道但 apiKey 留空 => 保留原密钥
    const editRes = manager.save({
      upsertProfile: {
        id: customId,
        name: 'My Custom Gateway v2',
        apiFormat: 'anthropic-messages',
        baseUrl: 'https://my-gateway.internal',
        defaultModel: 'claude-haiku-4-5',
        apiKey: '',
      },
    });
    expect(editRes.ok).toBe(true);
    expect(editRes.snapshot?.profiles.find((p) => p.id === customId)?.hasApiKey).toBe(true);

    // 3) 独立配置双角色路由：diagnosis 用 catboss 的 gpt-5-codex (自动切到 openai-responses)，assetReview 用 customId
    const bindRes = manager.save({
      diagnosis: {
        profileId: 'discovered:pi:catboss',
        model: 'gpt-5-codex',
      },
      assetReview: {
        profileId: customId,
        model: 'claude-haiku-4-5',
      },
    });
    expect(bindRes.ok).toBe(true);

    const activeDiag = manager.resolveActiveDiagnosis();
    expect(activeDiag).toMatchObject({
      profileId: 'discovered:pi:catboss',
      model: 'gpt-5-codex',
      apiFormat: 'openai-responses',
    });
    const activeReview = manager.resolveActiveAssetReview();
    expect(activeReview).toMatchObject({
      profileId: customId,
      model: 'claude-haiku-4-5',
      apiFormat: 'anthropic-messages',
      apiKey: 'sk-catboss-secret-9988',
    });
    expect(bindRes.snapshot?.activeAssetReview?.inheritsDiagnosis).toBe(false);

    // 4) 重新加载 manager 验证持久化生效
    const reloaded = new LlmConfigManager({ homeDir, env: {} });
    expect(reloaded.resolveActiveDiagnosis()?.model).toBe('gpt-5-codex');
    expect(reloaded.resolveActiveAssetReview()?.profileId).toBe(customId);

    // 5) enabled: false 时两端均返回 undefined
    reloaded.save({ enabled: false });
    expect(reloaded.resolveActiveDiagnosis()).toBeUndefined();
    expect(reloaded.resolveActiveAssetReview()).toBeUndefined();
    reloaded.save({ enabled: true });

    // 6) 删除 customId 联动清空 assetReview 绑定并回落继承 diagnosis
    const delRes = reloaded.save({ deleteProfileId: customId });
    expect(delRes.ok).toBe(true);
    expect(delRes.snapshot?.assetReview).toBeUndefined();
    expect(delRes.snapshot?.activeAssetReview?.inheritsDiagnosis).toBe(true);
    expect(delRes.snapshot?.activeAssetReview?.model).toBe('gpt-5-codex');
  });

  it('testConnectivity tests discovered profiles with per-model protocol override and draft fallbackProfileId', async () => {
    const homeDir = await setupLocalWorkspace();
    const capturedCalls: Array<{ url: string; headers: Record<string, string> }> = [];

    const manager = new LlmConfigManager({
      homeDir,
      env: {},
      fetchImpl: (async (url, init) => {
        capturedCalls.push({
          url: String(url),
          headers: (init?.headers ?? {}) as Record<string, string>,
        });
        return new Response(
          JSON.stringify({
            content: [{ type: 'text', text: 'OK' }],
            output_text: 'OK',
            choices: [{ message: { content: 'OK' } }],
          }),
          { status: 200 },
        );
      }) as typeof fetch,
    });

    // 测 catboss 下的 anthropic-messages 模型：自动解析为 /v1/messages + x-api-key
    const r1 = await manager.testConnectivity({
      profileId: 'discovered:pi:catboss',
      model: 'claude-sonnet-4-5',
    });
    expect(r1.ok).toBe(true);
    expect(r1.apiFormat).toBe('anthropic-messages');
    expect(capturedCalls[0]?.url).toBe('http://127.0.0.1:3425/v1/messages');
    expect(capturedCalls[0]?.headers['x-api-key']).toBe('sk-catboss-secret-9988');

    // 测未保存草稿 + fallbackProfileId 继承密钥
    const r2 = await manager.testConnectivity({
      baseUrl: 'https://draft.example.com/v1',
      model: 'gpt-5-codex',
      apiFormat: 'openai-responses',
      fallbackProfileId: 'discovered:pi:catboss',
    });
    expect(r2.ok).toBe(true);
    expect(capturedCalls[1]?.url).toBe('https://draft.example.com/v1/responses');
    expect(capturedCalls[1]?.headers['authorization']).toBe('Bearer sk-catboss-secret-9988');
  });

  it('daemon discovers local profiles read-only on fresh install without auto-enabling external LLM unless CLI override or saved enabled=true exists', async () => {
    const homeDir = await setupLocalWorkspace();

    // 1) Fresh install (no ~/.vigil/models.json, no --base-url/--model): discovers profiles, but enabled === false
    const freshMgr = createDaemonLlmConfigManager({}, { homeDir, env: {} });
    const freshSnap = freshMgr.getSnapshot();
    expect(freshSnap.enabled).toBe(false);
    expect(freshSnap.profiles.length).toBeGreaterThan(0);
    expect(freshSnap.profiles.some((p) => p.id === 'discovered:pi:catboss')).toBe(true);
    expect(freshMgr.resolveActiveDiagnosis()).toBeUndefined();
    expect(freshMgr.resolveActiveAssetReview()).toBeUndefined();

    // 2) Explicit CLI --model or --base-url enables defaultEnabled = true
    const cliOverrideMgr = createDaemonLlmConfigManager(
      { baseUrl: 'https://override.example.com/v1', model: 'gpt-4o-mini' },
      { homeDir, env: {} },
    );
    expect(cliOverrideMgr.getSnapshot().enabled).toBe(true);
    expect(cliOverrideMgr.resolveActiveDiagnosis()?.model).toBe('gpt-4o-mini');

    // 3) User explicitly authorized & saved enabled=true -> preserved on subsequent daemon startup
    freshMgr.save({ enabled: true });
    const savedEnabledMgr = createDaemonLlmConfigManager({}, { homeDir, env: {} });
    expect(savedEnabledMgr.getSnapshot().enabled).toBe(true);
    expect(savedEnabledMgr.resolveActiveDiagnosis()).toBeDefined();
  });
});
