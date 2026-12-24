import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import {
  callLlmCompletion,
  callLlmCompletionStream,
  LlmHttpError,
} from '../../src/adapters/diagnoser/llm-http-client.js';
import { LlmConfigManager } from '../../src/adapters/diagnoser/llm-config-manager.js';
import {
  describeLlmUsageReason,
  JsonlUsageLedger,
} from '../../src/adapters/diagnoser/usage-ledger.js';

const encoder = new TextEncoder();
const tempDirs: string[] = [];

function fakeKey(label: string): string {
  return ['sk', 'mock', label].join('-');
}

async function makeTempDir(prefix = 'vigil-btw-adapter-'): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeByteStream(chunks: readonly Uint8Array[]): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(chunk);
      }
      controller.close();
    },
  });
}

function makeStringStream(chunks: readonly string[]): ReadableStream<Uint8Array> {
  return makeByteStream(chunks.map((c) => encoder.encode(c)));
}

function splitUtf8InHalf(text: string): [Uint8Array, Uint8Array] {
  const bytes = encoder.encode(text);
  // 故意切在一个中文字符（3 字节）中间验证 TextDecoder({ stream: true })
  const mid = Math.floor(bytes.length / 2);
  return [bytes.slice(0, mid), bytes.slice(mid)];
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  }
});

describe('callLlmCompletionStream (3 protocols + fallback + abort)', () => {
  it('parses openai-completions SSE with split lines, split UTF-8, usage and [DONE]', async () => {
    let capturedAccept = '';
    let capturedBody: Record<string, unknown> = {};

    const cjkPayload = 'data: {"choices":[{"delta":{"content":"你好，灵动岛"}}]}\n\n';
    const [partA, partB] = splitUtf8InHalf(cjkPayload);

    const fetchImpl = (async (_input, init) => {
      const headers = (init?.headers ?? {}) as Record<string, string>;
      capturedAccept = headers['accept'] ?? '';
      capturedBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;

      const stream = makeByteStream([
        encoder.encode('data: {"choices":[{"delta":{"content":"Hi "}}]}\n'),
        encoder.encode('\n'),
        partA,
        partB,
        encoder.encode(
          'data: {"choices":[{"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":120,"completion_tokens":30,"total_tokens":150,"prompt_tokens_details":{"cached_tokens":64}}}\n\n',
        ),
        encoder.encode('data: [DONE]\n\n'),
      ]);

      return new Response(stream, {
        status: 200,
        headers: { 'content-type': 'text/event-stream; charset=utf-8' },
      });
    }) as typeof fetch;

    const deltas: string[] = [];
    const res = await callLlmCompletionStream({
      baseUrl: 'https://api.example.com/v1',
      apiKey: fakeKey('openai'),
      model: 'deepseek-chat',
      apiFormat: 'openai-completions',
      systemPrompt: 'sys',
      userPrompt: 'usr',
      onDelta: (d) => deltas.push(d),
      fetchImpl,
    });

    expect(capturedAccept).toBe('text/event-stream, application/json');
    expect(capturedBody['stream']).toBe(true);
    expect(capturedBody['stream_options']).toBeUndefined();
    expect(deltas).toEqual(['Hi ', '你好，灵动岛']);
    expect(res.text).toBe('Hi 你好，灵动岛');
    expect(res.finishReason).toBe('stop');
    expect(res.truncated).toBe(false);
    expect(res.usage).toEqual({
      promptTokens: 120,
      completionTokens: 30,
      totalTokens: 150,
      promptCacheHitTokens: 64,
    });
  });

  it('handles openai-completions prompt_cache_hit_tokens and single-newline SSE without blank lines', async () => {
    const fetchImpl = (async () => {
      const stream = makeStringStream([
        'data: {"choices":[{"delta":{"content":"A"}}]}\n',
        'data: {"choices":[{"delta":{"content":"B"},"finish_reason":"length"}],"usage":{"prompt_tokens":50,"completion_tokens":10,"prompt_cache_hit_tokens":20}}\n',
        'data: [DONE]\n',
      ]);
      return new Response(stream, {
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
      });
    }) as typeof fetch;

    const deltas: string[] = [];
    const res = await callLlmCompletionStream({
      baseUrl: 'https://api.deepseek.com/v1',
      apiKey: fakeKey('ds'),
      model: 'deepseek-chat',
      apiFormat: 'openai-completions',
      systemPrompt: 'sys',
      userPrompt: 'usr',
      onDelta: (d) => deltas.push(d),
      fetchImpl,
    });

    expect(deltas).toEqual(['A', 'B']);
    expect(res.text).toBe('AB');
    expect(res.finishReason).toBe('length');
    expect(res.truncated).toBe(true);
    expect(res.usage).toEqual({
      promptTokens: 50,
      completionTokens: 10,
      totalTokens: 60,
      promptCacheHitTokens: 20,
    });
  });

  it('parses openai-responses SSE deltas and response.completed usage', async () => {
    let capturedBody: Record<string, unknown> = {};

    const fetchImpl = (async (_input, init) => {
      capturedBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      const stream = makeStringStream([
        'event: response.output_text.delta\n',
        'data: {"type":"response.output_text.delta","delta":"结论："}\n\n',
        'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"',
        '已定位"}\n\n',
        'event: response.completed\n',
        'data: {"type":"response.completed","response":{"status":"completed","usage":{"input_tokens":80,"output_tokens":12,"total_tokens":92,"input_tokens_details":{"cached_tokens":40}}}}\n\n',
      ]);
      return new Response(stream, {
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
      });
    }) as typeof fetch;

    const deltas: string[] = [];
    const res = await callLlmCompletionStream({
      baseUrl: 'https://api.openai.com/v1',
      apiKey: fakeKey('resp'),
      model: 'gpt-4.1-mini',
      apiFormat: 'openai-responses',
      systemPrompt: 'sys',
      userPrompt: 'usr',
      onDelta: (d) => deltas.push(d),
      fetchImpl,
    });

    expect(capturedBody['stream']).toBe(true);
    expect(deltas).toEqual(['结论：', '已定位']);
    expect(res.text).toBe('结论：已定位');
    expect(res.finishReason).toBe('completed');
    expect(res.truncated).toBe(false);
    expect(res.usage).toEqual({
      promptTokens: 80,
      completionTokens: 12,
      totalTokens: 92,
      promptCacheHitTokens: 40,
    });
  });

  it('parses anthropic-messages SSE across message_start, content_block_delta, message_delta', async () => {
    let capturedHeaders: Record<string, string> = {};
    let capturedBody: Record<string, unknown> = {};
    const testKey = fakeKey('anthropic');

    const fetchImpl = (async (_input, init) => {
      capturedHeaders = (init?.headers ?? {}) as Record<string, string>;
      capturedBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      const stream = makeStringStream([
        'event: message_start\n',
        'data: {"type":"message_start","message":{"usage":{"input_tokens":200,"cache_read_input_tokens":90,"output_tokens":0}}}\n\n',
        'event: content_block_delta\n',
        'data: {"type":"content_block_delta","delta":{"type":"text_delta","text":"第一段"}}\n\n',
        'event: content_block_delta\r\n',
        'data: {"type":"content_block_delta","delta":{"type":"text_delta","text":"，第二段"}}\r\n\r\n',
        'event: message_delta\n',
        'data: {"type":"message_delta","delta":{"stop_reason":"max_tokens"},"usage":{"output_tokens":45}}\n\n',
        'event: message_stop\n',
        'data: {"type":"message_stop"}\n\n',
      ]);
      return new Response(stream, {
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
      });
    }) as typeof fetch;

    const deltas: string[] = [];
    const res = await callLlmCompletionStream({
      baseUrl: 'https://api.anthropic.com',
      apiKey: testKey,
      model: 'claude-haiku-4-5',
      apiFormat: 'anthropic-messages',
      systemPrompt: 'sys',
      userPrompt: 'usr',
      onDelta: (d) => deltas.push(d),
      fetchImpl,
    });

    expect(capturedHeaders['anthropic-version']).toBe('2023-06-01');
    expect(capturedHeaders['x-api-key']).toBe(testKey);
    expect(capturedBody['stream']).toBe(true);
    expect(deltas).toEqual(['第一段', '，第二段']);
    expect(res.text).toBe('第一段，第二段');
    expect(res.finishReason).toBe('max_tokens');
    expect(res.truncated).toBe(true);
    expect(res.usage).toEqual({
      promptTokens: 200,
      completionTokens: 45,
      totalTokens: 245,
      promptCacheHitTokens: 90,
    });
  });

  it('falls back to non-streaming JSON when proxy ignores stream: true', async () => {
    const fetchImpl = (async () =>
      new Response(
        JSON.stringify({
          choices: [{ message: { content: '非流式兜底响应' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 30, completion_tokens: 8, total_tokens: 38 },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )) as typeof fetch;

    const deltas: string[] = [];
    const res = await callLlmCompletionStream({
      baseUrl: 'https://proxy.example.com/v1',
      apiKey: fakeKey('proxy'),
      model: 'gpt-4o-mini',
      apiFormat: 'openai-completions',
      systemPrompt: 'sys',
      userPrompt: 'usr',
      onDelta: (d) => deltas.push(d),
      fetchImpl,
    });

    expect(deltas).toEqual(['非流式兜底响应']);
    expect(res.text).toBe('非流式兜底响应');
    expect(res.usage.totalTokens).toBe(38);
  });

  it('auto-detects SSE when content-type is omitted and first chunk is split mid-prefix', async () => {
    const fetchImpl = (async () => {
      const stream = makeStringStream([
        'da',
        'ta: {"choices":[{"delta":{"content":"OK"}}]}\n\n',
        'data: [DONE]\n\n',
      ]);
      return new Response(stream, { status: 200 });
    }) as typeof fetch;

    const deltas: string[] = [];
    const res = await callLlmCompletionStream({
      baseUrl: 'https://proxy.example.com/v1',
      apiKey: fakeKey('proxy'),
      model: 'deepseek-chat',
      apiFormat: 'openai-completions',
      systemPrompt: 'sys',
      userPrompt: 'usr',
      onDelta: (d) => deltas.push(d),
      fetchImpl,
    });

    expect(deltas).toEqual(['OK']);
    expect(res.text).toBe('OK');
  });

  it('distinguishes external AbortSignal cancellation from timeout', async () => {
    const controller = new AbortController();
    const fetchImpl = (async (_input, init) => {
      const signal = init?.signal;
      return await new Promise<Response>((_resolve, reject) => {
        signal?.addEventListener(
          'abort',
          () => reject(new DOMException('Aborted', 'AbortError')),
          { once: true },
        );
        setTimeout(() => controller.abort(), 15);
      });
    }) as typeof fetch;

    let caught: unknown;
    try {
      await callLlmCompletionStream({
        baseUrl: 'https://api.example.com/v1',
        apiKey: fakeKey('cancel'),
        model: 'deepseek-chat',
        systemPrompt: 'sys',
        userPrompt: 'usr',
        timeoutMs: 5_000,
        signal: controller.signal,
        fetchImpl,
      });
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(LlmHttpError);
    expect((caught as LlmHttpError).isCancelled).toBe(true);
    expect((caught as LlmHttpError).isTimeout).toBeUndefined();
  });

  it('cancels a stalled SSE stream promptly on external AbortSignal', async () => {
    const controller = new AbortController();
    const stream = new ReadableStream<Uint8Array>({
      start(streamController) {
        streamController.enqueue(encoder.encode('data: {"choices":[{"delta":{"content":"Hi"}}]}\n\n'));
      },
    });
    const fetchImpl = (async () =>
      new Response(stream, {
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
      })) as typeof fetch;

    const deltas: string[] = [];
    setTimeout(() => controller.abort(), 20);

    let caught: unknown;
    try {
      await callLlmCompletionStream({
        baseUrl: 'https://api.example.com/v1',
        apiKey: fakeKey('cancel-mid'),
        model: 'deepseek-chat',
        systemPrompt: 'sys',
        userPrompt: 'usr',
        timeoutMs: 5_000,
        signal: controller.signal,
        onDelta: (d) => deltas.push(d),
        fetchImpl,
      });
    } catch (error) {
      caught = error;
    }

    expect(deltas).toEqual(['Hi']);
    expect(caught).toBeInstanceOf(LlmHttpError);
    expect((caught as LlmHttpError).isCancelled).toBe(true);
  });

  it('marks internal timeout with isTimeout: true', async () => {
    const fetchImpl = (async (_input, init) => {
      const signal = init?.signal;
      return await new Promise<Response>((_resolve, reject) => {
        signal?.addEventListener(
          'abort',
          () => reject(new DOMException('Timeout', 'TimeoutError')),
          { once: true },
        );
      });
    }) as typeof fetch;

    let caught: unknown;
    try {
      await callLlmCompletionStream({
        baseUrl: 'https://api.example.com/v1',
        apiKey: fakeKey('timeout'),
        model: 'deepseek-chat',
        systemPrompt: 'sys',
        userPrompt: 'usr',
        timeoutMs: 25,
        fetchImpl,
      });
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(LlmHttpError);
    expect((caught as LlmHttpError).isTimeout).toBe(true);
    expect((caught as LlmHttpError).isCancelled).toBeUndefined();
  });

  it('scrubs apiKey from HTTP 401 and 500 error messages', async () => {
    const tokenValue = fakeKey('unit-test-9999');

    for (const status of [401, 500]) {
      const fetchImpl = (async () =>
        new Response(
          JSON.stringify({ error: { message: `Invalid key ${tokenValue} rejected` } }),
          { status, headers: { 'content-type': 'application/json' } },
        )) as typeof fetch;

      let caught: unknown;
      try {
        await callLlmCompletionStream({
          baseUrl: 'https://api.example.com/v1',
          apiKey: tokenValue,
          model: 'deepseek-chat',
          systemPrompt: 'sys',
          userPrompt: 'usr',
          fetchImpl,
        });
      } catch (error) {
        caught = error;
      }

      expect(caught).toBeInstanceOf(LlmHttpError);
      expect((caught as LlmHttpError).httpStatus).toBe(status);
      expect((caught as LlmHttpError).message).not.toContain(tokenValue);
      expect((caught as LlmHttpError).message).toContain('***');
    }
  });

  it('scrubs apiKey from SSE in-band error events', async () => {
    const tokenValue = fakeKey('stream-err-8888');
    const fetchImpl = (async () => {
      const stream = makeStringStream([
        `event: error\ndata: {"type":"error","error":{"message":"bad key ${tokenValue}"}}\n\n`,
      ]);
      return new Response(stream, {
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
      });
    }) as typeof fetch;

    let caught: unknown;
    try {
      await callLlmCompletionStream({
        baseUrl: 'https://api.anthropic.com',
        apiKey: tokenValue,
        model: 'claude-haiku-4-5',
        apiFormat: 'anthropic-messages',
        systemPrompt: 'sys',
        userPrompt: 'usr',
        fetchImpl,
      });
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(LlmHttpError);
    expect((caught as LlmHttpError).message).not.toContain(tokenValue);
    expect((caught as LlmHttpError).message).toContain('***');
  });

  it('wires external AbortSignal into callLlmCompletion', async () => {
    const controller = new AbortController();
    controller.abort();

    let called = false;
    const fetchImpl = (async () => {
      called = true;
      return new Response('{}', { status: 200 });
    }) as typeof fetch;

    let caught: unknown;
    try {
      await callLlmCompletion({
        baseUrl: 'https://api.example.com/v1',
        apiKey: fakeKey('nonstream'),
        model: 'deepseek-chat',
        systemPrompt: 'sys',
        userPrompt: 'usr',
        signal: controller.signal,
        fetchImpl,
      });
    } catch (error) {
      caught = error;
    }

    expect(called).toBe(false);
    expect(caught).toBeInstanceOf(LlmHttpError);
    expect((caught as LlmHttpError).isCancelled).toBe(true);
  });
});

describe('LlmConfigManager.resolveActiveBtwEndpoint (Decision 5A)', () => {
  it('resolves auto-discovered Pi flash/local profile even when enabled === false', async () => {
    const dir = await makeTempDir();
    const piPath = path.join(dir, 'pi-models.json');
    await writeFile(
      piPath,
      JSON.stringify({
        providers: {
          remoteHeavy: {
            baseUrl: 'https://api.remote.example.com/v1',
            apiKey: fakeKey('remote-heavy'),
            api: 'openai-completions',
            models: [{ id: 'gpt-4o' }],
          },
          localFast: {
            baseUrl: 'http://127.0.0.1:18080/v1',
            apiKey: '',
            api: 'openai-completions',
            models: [{ id: 'gemini-2.5-flash' }],
          },
        },
      }),
      'utf8',
    );

    const manager = new LlmConfigManager({
      vigilRoot: path.join(dir, '.vigil'),
      piModelsJsonPath: piPath,
      claudeSettingsPath: path.join(dir, 'missing-claude.json'),
      codexConfigPath: path.join(dir, 'missing-codex.toml'),
      ccSwitchDbPath: path.join(dir, 'missing-cc-switch.db'),
      env: {},
      defaultEnabled: false,
    });

    // 原有行为不受影响：enabled == false 时诊断端点仍为 undefined
    expect(manager.getSnapshot().enabled).toBe(false);
    expect(manager.resolveActiveDiagnosis()).toBeUndefined();

    // /btw 旁路问答允许复用自动发现的本地快速模型
    const btw = manager.resolveActiveBtwEndpoint();
    expect(btw).toBeDefined();
    expect(btw?.baseUrl).toBe('http://127.0.0.1:18080/v1');
    expect(btw?.model).toBe('gemini-2.5-flash');
    expect(btw?.source).toBe('pi-models-json');
  });

  it('prefers explicit assetReview binding over diagnosis when enabled === false', async () => {
    const dir = await makeTempDir();
    const vigilRoot = path.join(dir, '.vigil');
    await mkdir(vigilRoot, { recursive: true });
    await writeFile(
      path.join(vigilRoot, 'models.json'),
      JSON.stringify({
        enabled: false,
        diagnosis: { profileId: 'custom:diag', model: 'diag-model' },
        assetReview: { profileId: 'custom:review', model: 'review-model' },
        profiles: [
          {
            id: 'custom:diag',
            name: 'Diag',
            apiFormat: 'openai-completions',
            authHeaderMode: 'bearer',
            baseUrl: 'https://diag.example.com/v1',
            defaultModel: 'diag-model',
            models: [{ id: 'diag-model' }],
          },
          {
            id: 'custom:review',
            name: 'Review',
            apiFormat: 'openai-completions',
            authHeaderMode: 'bearer',
            baseUrl: 'https://review.example.com/v1',
            defaultModel: 'review-model',
            models: [{ id: 'review-model' }],
          },
        ],
      }),
      'utf8',
    );
    await writeFile(
      path.join(vigilRoot, 'secrets.json'),
      JSON.stringify({
        'custom:diag': fakeKey('diag'),
        'custom:review': fakeKey('review'),
      }),
      'utf8',
    );

    const manager = new LlmConfigManager({
      vigilRoot,
      piModelsJsonPath: path.join(dir, 'missing-pi.json'),
      claudeSettingsPath: path.join(dir, 'missing-claude.json'),
      codexConfigPath: path.join(dir, 'missing-codex.toml'),
      ccSwitchDbPath: path.join(dir, 'missing-cc-switch.db'),
      env: {},
    });

    const btw = manager.resolveActiveBtwEndpoint();
    expect(btw?.profileId).toBe('custom:review');
    expect(btw?.model).toBe('review-model');
    expect(manager.resolveActiveDiagnosis()).toBeUndefined();
  });

  it('returns undefined when no callable credentials exist', async () => {
    const dir = await makeTempDir();
    const vigilRoot = path.join(dir, '.vigil');
    await mkdir(vigilRoot, { recursive: true });
    await writeFile(
      path.join(vigilRoot, 'models.json'),
      JSON.stringify({
        enabled: false,
        profiles: [
          {
            id: 'custom:nokey',
            name: 'Remote No Key',
            apiFormat: 'openai-completions',
            authHeaderMode: 'bearer',
            baseUrl: 'https://remote.example.com/v1',
            defaultModel: 'gpt-4o-mini',
            models: [{ id: 'gpt-4o-mini' }],
          },
        ],
      }),
      'utf8',
    );

    const manager = new LlmConfigManager({
      vigilRoot,
      piModelsJsonPath: path.join(dir, 'missing-pi.json'),
      claudeSettingsPath: path.join(dir, 'missing-claude.json'),
      codexConfigPath: path.join(dir, 'missing-codex.toml'),
      ccSwitchDbPath: path.join(dir, 'missing-cc-switch.db'),
      env: {},
      defaultEnabled: false,
    });

    expect(manager.resolveActiveBtwEndpoint()).toBeUndefined();
  });

  it('accepts authHeaderMode === "none" without apiKey', async () => {
    const dir = await makeTempDir();
    const vigilRoot = path.join(dir, '.vigil');
    await mkdir(vigilRoot, { recursive: true });
    await writeFile(
      path.join(vigilRoot, 'models.json'),
      JSON.stringify({
        enabled: false,
        profiles: [
          {
            id: 'custom:open',
            name: 'Open Gateway',
            apiFormat: 'openai-completions',
            authHeaderMode: 'none',
            baseUrl: 'https://gateway.internal.example.com/v1',
            defaultModel: 'qwen-flash',
            models: [{ id: 'qwen-flash' }],
          },
        ],
      }),
      'utf8',
    );

    const manager = new LlmConfigManager({
      vigilRoot,
      piModelsJsonPath: path.join(dir, 'missing-pi.json'),
      claudeSettingsPath: path.join(dir, 'missing-claude.json'),
      codexConfigPath: path.join(dir, 'missing-codex.toml'),
      ccSwitchDbPath: path.join(dir, 'missing-cc-switch.db'),
      env: {},
    });

    const btw = manager.resolveActiveBtwEndpoint();
    expect(btw?.profileId).toBe('custom:open');
    expect(btw?.authHeaderMode).toBe('none');
  });

  it('reuses the exact same Pi endpoint as resolveActiveDiagnosis() instead of switching to another flash model', async () => {
    const dir = await makeTempDir();
    const piPath = path.join(dir, 'pi-models.json');
    await writeFile(
      piPath,
      JSON.stringify({
        providers: {
          catboss: {
            baseUrl: 'http://127.0.0.1:18080/v1',
            apiKey: fakeKey('catboss'),
            api: 'openai-completions',
            models: [
              { id: 'gemini/gemini-3.8-flash', api: 'openai-completions' },
              { id: 'friday-personal/deepseek-v4.1-flash', api: 'openai-responses' },
            ],
          },
        },
      }),
      'utf8',
    );

    const enabledManager = new LlmConfigManager({
      vigilRoot: path.join(dir, '.vigil-enabled'),
      piModelsJsonPath: piPath,
      claudeSettingsPath: path.join(dir, 'missing-claude.json'),
      codexConfigPath: path.join(dir, 'missing-codex.toml'),
      ccSwitchDbPath: path.join(dir, 'missing-cc-switch.db'),
      env: {},
      defaultEnabled: true,
    });

    const diag = enabledManager.resolveActiveDiagnosis();
    const btwEnabled = enabledManager.resolveActiveBtwEndpoint();
    expect(diag).toBeDefined();
    expect(diag?.model).toBe('friday-personal/deepseek-v4.1-flash');
    expect(diag?.apiFormat).toBe('openai-responses');
    expect(btwEnabled).toEqual(diag);

    const disabledManager = new LlmConfigManager({
      vigilRoot: path.join(dir, '.vigil-disabled'),
      piModelsJsonPath: piPath,
      claudeSettingsPath: path.join(dir, 'missing-claude.json'),
      codexConfigPath: path.join(dir, 'missing-codex.toml'),
      ccSwitchDbPath: path.join(dir, 'missing-cc-switch.db'),
      env: {},
      defaultEnabled: false,
    });

    const btwDisabled = disabledManager.resolveActiveBtwEndpoint();
    expect(btwDisabled).toEqual(diag);
  });
});

describe('JsonlUsageLedger btw_side_ask classification', () => {
  it('describes and aggregates btw_side_ask with Chinese label', async () => {
    const desc = describeLlmUsageReason('btw_side_ask');
    expect(desc).toEqual({
      reason: 'btw_side_ask',
      label: '灵动岛旁路提问',
      triggerNote: '仅主动输入 /btw 或点击「问一句」时触发',
    });

    const dir = await makeTempDir();
    const ledger = new JsonlUsageLedger({ filePath: path.join(dir, 'usage.jsonl') });
    ledger.record({
      ts: 1_760_000_000_000,
      provider: 'Pi',
      model: 'deepseek-chat',
      sessionId: 'sess-btw',
      targetId: 'wave-1',
      reason: 'btw_side_ask',
      outcome: 'remote_call',
      promptTokens: 300,
      completionTokens: 80,
      totalTokens: 380,
      promptCacheHitTokens: 100,
      latencyMs: 420,
    });

    const snapshot = ledger.getAuditSnapshot({ limit: 20, nowMs: 1_760_000_001_000 });
    const btwCategory = snapshot.allTime.byCategory.find((c) => c.reason === 'btw_side_ask');
    expect(btwCategory).toBeDefined();
    expect(btwCategory?.label).toBe('灵动岛旁路提问');
    expect(btwCategory?.triggerNote).toBe('仅主动输入 /btw 或点击「问一句」时触发');
    expect(btwCategory?.remoteCalls).toBe(1);
    expect(btwCategory?.totalTokens).toBe(380);
  });
});
