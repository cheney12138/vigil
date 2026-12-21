import http from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import zlib from 'node:zlib';

import { afterEach, describe, expect, it } from 'vitest';

import {
  DEFAULT_OTLP_PORT,
  OtelFactMapper,
  OtelLiveReceiver,
  clampOtelPort,
  decodeOtlpLogsProtobuf,
  decodeOtlpMetricsProtobuf,
  decodeOtlpTracesProtobuf,
  defaultOtelConfigPath,
  displayNameForOtelAgent,
  loadOtelConfigSync,
  normalizeOtlpLogsPayload,
  normalizeOtlpTracesPayload,
  resolveOtelAgentId,
  saveOtelConfigSync,
} from '../../src/adapters/otel/index.js';
import { SessionEngine } from '../../src/domain/session-engine.js';
import type { LiveFactsBatch, OtlpReceiverStatus } from '../../src/ports/live.js';

// ============================================================================
// Minimal Zero-Dependency Protobuf Test Encoder
// ============================================================================

function encodeVarint(value: number | bigint): Uint8Array {
  let v = typeof value === 'bigint' ? BigInt.asUintN(64, value) : BigInt.asUintN(64, BigInt(value));
  const bytes: number[] = [];
  do {
    let byte = Number(v & 0x7fn);
    v >>= 7n;
    if (v > 0n) {
      byte |= 0x80;
    }
    bytes.push(byte);
  } while (v > 0n);
  return Uint8Array.from(bytes);
}

function encodeTag(fieldNumber: number, wireType: number): Uint8Array {
  return encodeVarint((fieldNumber << 3) | wireType);
}

function encodeFixed64(value: bigint): Uint8Array {
  const buf = new Uint8Array(8);
  new DataView(buf.buffer).setBigUint64(0, value, true);
  return buf;
}

function encodeDouble(value: number): Uint8Array {
  const buf = new Uint8Array(8);
  new DataView(buf.buffer).setFloat64(0, value, true);
  return buf;
}

function concatBytes(...parts: readonly Uint8Array[]): Uint8Array {
  const total = parts.reduce((sum, p) => sum + p.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

function pbBytesField(fieldNumber: number, data: Uint8Array): Uint8Array {
  return concatBytes(encodeTag(fieldNumber, 2), encodeVarint(data.length), data);
}

function pbStringField(fieldNumber: number, text: string): Uint8Array {
  return pbBytesField(fieldNumber, new TextEncoder().encode(text));
}

function pbVarintField(fieldNumber: number, value: number | bigint): Uint8Array {
  return concatBytes(encodeTag(fieldNumber, 0), encodeVarint(value));
}

function pbFixed64Field(fieldNumber: number, value: bigint): Uint8Array {
  return concatBytes(encodeTag(fieldNumber, 1), encodeFixed64(value));
}

function pbDoubleField(fieldNumber: number, value: number): Uint8Array {
  return concatBytes(encodeTag(fieldNumber, 1), encodeDouble(value));
}

function pbKeyValue(key: string, valueBytes: Uint8Array): Uint8Array {
  return concatBytes(pbStringField(1, key), pbBytesField(2, valueBytes));
}

function hexToBytes(hex: string): Uint8Array {
  const clean = hex.trim();
  const out = new Uint8Array(clean.length / 2);
  for (let i = 0; i < out.length; i += 1) {
    out[i] = Number.parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

const tempDirs: string[] = [];
const activeReceivers: OtelLiveReceiver[] = [];
const extraServers: http.Server[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'vigil-otel-test-'));
  tempDirs.push(dir);
  return dir;
}

async function httpRequest(
  url: string,
  options: {
    readonly method?: string;
    readonly headers?: Record<string, string>;
    readonly body?: Buffer | string;
  } = {},
): Promise<{ readonly status: number; readonly headers: http.IncomingHttpHeaders; readonly body: Buffer }> {
  return new Promise((resolve, reject) => {
    const parsed = new URL(url);
    const req = http.request(
      {
        hostname: parsed.hostname,
        port: Number(parsed.port),
        path: `${parsed.pathname}${parsed.search}`,
        method: options.method ?? 'GET',
        headers: options.headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks),
          });
        });
      },
    );
    req.on('error', reject);
    if (options.body !== undefined) {
      req.write(options.body);
    }
    req.end();
  });
}

afterEach(async () => {
  while (activeReceivers.length > 0) {
    const receiver = activeReceivers.pop()!;
    await receiver.stop();
  }
  while (extraServers.length > 0) {
    const srv = extraServers.pop()!;
    await new Promise<void>((resolve) => {
      srv.close(() => resolve());
    });
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

// ============================================================================
// 1. Config Store
// ============================================================================

describe('OTLP config store', () => {
  it('resolves default path and clamps ports safely', () => {
    expect(defaultOtelConfigPath('/tmp/home')).toBe('/tmp/home/.agentpulse/otel-config.json');
    expect(clampOtelPort(1024)).toBe(1024);
    expect(clampOtelPort(65535)).toBe(65535);
    expect(clampOtelPort('14000')).toBe(14000);
    expect(clampOtelPort(80)).toBe(DEFAULT_OTLP_PORT);
    expect(clampOtelPort(1023)).toBe(DEFAULT_OTLP_PORT);
    expect(clampOtelPort(65536)).toBe(DEFAULT_OTLP_PORT);
    expect(clampOtelPort(12138.5)).toBe(DEFAULT_OTLP_PORT);
    expect(clampOtelPort('not-a-port')).toBe(DEFAULT_OTLP_PORT);
  });

  it('loads defaults on missing/corrupt files, applies env overrides, and saves atomically', () => {
    const dir = makeTempDir();
    const configPath = join(dir, 'nested', 'otel-config.json');

    expect(loadOtelConfigSync({ configPath, env: {} })).toEqual({
      enabled: true,
      port: DEFAULT_OTLP_PORT,
    });

    saveOtelConfigSync({ enabled: false, port: 14567 }, { configPath });
    expect(loadOtelConfigSync({ configPath, env: {} })).toEqual({
      enabled: false,
      port: 14567,
    });

    expect(
      loadOtelConfigSync({
        configPath,
        env: { VIGIL_OTLP_ENABLED: 'true', VIGIL_OTLP_PORT: '15000' },
      }),
    ).toEqual({
      enabled: true,
      port: 15000,
    });

    expect(
      loadOtelConfigSync({
        configPath,
        env: { VIGIL_OTLP_ENABLED: 'off', VIGIL_OTLP_PORT: '999999' },
      }),
    ).toEqual({
      enabled: false,
      port: 14567,
    });
  });
});

// ============================================================================
// 2. Protobuf Wire Decoder
// ============================================================================

describe('OTLP protobuf decoder', () => {
  it('decodes logs protobuf with AnyValue variants, BigInt timestamps, and hex IDs', () => {
    const traceIdHex = '5b8aa5a2d2c872e8321cf37308d69df2';
    const spanIdHex = '051581bf3cb55c13';
    const nanoTs = 1734500000123456789n;

    const resource = pbBytesField(
      1,
      pbKeyValue('service.name', pbStringField(1, 'claude-code')),
    );

    const logRecord = concatBytes(
      pbFixed64Field(1, nanoTs),
      pbVarintField(2, 9),
      pbStringField(3, 'INFO'),
      pbBytesField(5, pbStringField(1, 'claude_code.tool_result')),
      pbBytesField(6, pbKeyValue('tool_name', pbStringField(1, 'Edit'))),
      pbBytesField(6, pbKeyValue('success', pbVarintField(2, 1))),
      pbBytesField(6, pbKeyValue('duration_ms', pbVarintField(3, 42))),
      pbBytesField(6, pbKeyValue('cost_usd', pbDoubleField(4, 0.0125))),
      pbBytesField(
        6,
        pbKeyValue(
          'tags',
          pbBytesField(5, concatBytes(pbBytesField(1, pbStringField(1, 'a')), pbBytesField(1, pbStringField(1, 'b')))),
        ),
      ),
      pbBytesField(
        6,
        pbKeyValue(
          'meta',
          pbBytesField(6, pbBytesField(1, pbKeyValue('nested', pbVarintField(3, -5n)))),
        ),
      ),
      pbBytesField(9, hexToBytes(traceIdHex)),
      pbBytesField(10, hexToBytes(spanIdHex)),
      pbStringField(12, 'claude_code.tool_result'),
    );

    const scopeLogs = concatBytes(
      pbBytesField(1, pbStringField(1, 'com.anthropic.claude_code')),
      pbBytesField(2, logRecord),
    );
    const resourceLogs = concatBytes(pbBytesField(1, resource), pbBytesField(2, scopeLogs));
    const reqBytes = pbBytesField(1, resourceLogs);

    const decoded = decodeOtlpLogsProtobuf(reqBytes);
    expect(decoded.resourceLogs).toHaveLength(1);
    const rec = decoded.resourceLogs![0]!.scopeLogs![0]!.logRecords![0]!;
    expect(rec.timeUnixNano).toBe(nanoTs.toString());
    expect(rec.traceId).toBe(traceIdHex);
    expect(rec.spanId).toBe(spanIdHex);
    expect(rec.eventName).toBe('claude_code.tool_result');
    expect(rec.attributes).toHaveLength(6);
    expect(rec.attributes![3]!.value?.doubleValue).toBeCloseTo(0.0125);
    expect(rec.attributes![4]!.value?.arrayValue?.values?.map((v) => v.stringValue)).toEqual(['a', 'b']);
    expect(rec.attributes![5]!.value?.kvlistValue?.values?.[0]?.value?.intValue).toBe(-5);
  });

  it('decodes traces and metrics protobuf cleanly and guards malformed payloads', () => {
    const traceIdHex = '11223344556677889900aabbccddeeff';
    const spanIdHex = '1122334455667788';
    const parentSpanIdHex = '0011223344556677';

    const span = concatBytes(
      pbBytesField(1, hexToBytes(traceIdHex)),
      pbBytesField(2, hexToBytes(spanIdHex)),
      pbBytesField(4, hexToBytes(parentSpanIdHex)),
      pbStringField(5, 'execute_tool bash'),
      pbVarintField(6, 1),
      pbFixed64Field(7, 1734500001000000000n),
      pbFixed64Field(8, 1734500001250000000n),
      pbBytesField(9, pbKeyValue('gen_ai.tool.name', pbStringField(1, 'bash'))),
      pbBytesField(
        11,
        concatBytes(
          pbFixed64Field(1, 1734500001200000000n),
          pbStringField(2, 'exception'),
          pbBytesField(3, pbKeyValue('exception.message', pbStringField(1, 'exit code 1'))),
        ),
      ),
      pbBytesField(15, concatBytes(pbStringField(2, 'command failed'), pbVarintField(3, 2))),
    );

    const traceReq = pbBytesField(
      1,
      concatBytes(
        pbBytesField(1, pbBytesField(1, pbKeyValue('service.name', pbStringField(1, 'codex_cli_rs')))),
        pbBytesField(2, pbBytesField(2, span)),
      ),
    );
    const decodedTraces = decodeOtlpTracesProtobuf(traceReq);
    const decodedSpan = decodedTraces.resourceSpans![0]!.scopeSpans![0]!.spans![0]!;
    expect(decodedSpan.traceId).toBe(traceIdHex);
    expect(decodedSpan.spanId).toBe(spanIdHex);
    expect(decodedSpan.parentSpanId).toBe(parentSpanIdHex);
    expect(decodedSpan.status).toEqual({ message: 'command failed', code: 2 });
    expect(decodedSpan.events?.[0]?.name).toBe('exception');

    const metricsReq = pbBytesField(
      1,
      concatBytes(
        pbBytesField(1, pbBytesField(1, pbKeyValue('service.name', pbStringField(1, 'gemini_cli')))),
        pbBytesField(2, concatBytes(pbBytesField(1, pbStringField(1, 'gen_ai')), pbStringField(2, 'm1'))),
      ),
    );
    const decodedMetrics = decodeOtlpMetricsProtobuf(metricsReq);
    expect(decodedMetrics.resourceMetrics![0]!.scopeMetrics![0]!.metricCount).toBe(1);

    // Malformed: truncated varint / out-of-bounds length / unsupported wire type
    expect(() => decodeOtlpLogsProtobuf(Uint8Array.from([0x0a, 0x80]))).toThrow();
    expect(() => decodeOtlpLogsProtobuf(Uint8Array.from([0x0a, 0x50, 0x01]))).toThrow();
    expect(() => decodeOtlpLogsProtobuf(Uint8Array.from([0x0b]))).toThrow();
  });
});

// ============================================================================
// 3. Multi-Dialect Normalizer & FactMapper + SessionEngine Projection
// ============================================================================

describe('OTLP normalizer and SessionEngine projection', () => {
  it('resolves agent IDs and display names across coding agent dialects', () => {
    expect(resolveOtelAgentId({ 'service.name': 'claude_code' })).toBe('claude-code');
    expect(resolveOtelAgentId({ 'service.name': 'unknown_service:node' }, 'codex_cli_rs')).toBe('codex');
    expect(resolveOtelAgentId({}, undefined, 'gemini_cli.tool_call')).toBe('gemini-cli');
    expect(resolveOtelAgentId({ 'service.name': 'github-copilot' })).toBe('copilot');
    expect(resolveOtelAgentId({ 'service.name': 'opencode' })).toBe('opencode');
    expect(resolveOtelAgentId({ 'service.name': 'agy' })).toBe('antigravity');
    expect(resolveOtelAgentId({ 'service.name': 'antigravity-cli' })).toBe('antigravity');
    expect(resolveOtelAgentId({ 'service.name': 'qwen_code' })).toBe('qwen-code');
    expect(resolveOtelAgentId({ 'service.name': 'workbuddy-agent' })).toBe('workbuddy');
    expect(resolveOtelAgentId({ 'service.name': 'codebuddy-cli' })).toBe('codebuddy');
    expect(resolveOtelAgentId({ 'service.name': 'kilocode' })).toBe('kilo-code');
    expect(resolveOtelAgentId({ 'service.name': 'droid' })).toBe('factory-droid');
    expect(resolveOtelAgentId({ 'service.name': 'kimi_cli' })).toBe('kimi-cli');
    expect(resolveOtelAgentId({ 'service.name': 'kiro-cli' })).toBe('kiro');
    expect(resolveOtelAgentId({ 'service.name': 'pi-coding-agent' })).toBe('pi-coding-agent');
    expect(resolveOtelAgentId({ 'service.name': 'my_custom_agent' })).toBe('my-custom-agent');

    expect(displayNameForOtelAgent('claude-code')).toBe('Claude Code');
    expect(displayNameForOtelAgent('codex')).toBe('Codex');
    expect(displayNameForOtelAgent('gemini-cli')).toBe('Gemini CLI');
    expect(displayNameForOtelAgent('antigravity')).toBe('Antigravity');
    expect(displayNameForOtelAgent('qwen-code')).toBe('Qwen Code');
    expect(displayNameForOtelAgent('workbuddy')).toBe('WorkBuddy');
    expect(displayNameForOtelAgent('codebuddy')).toBe('CodeBuddy');
    expect(displayNameForOtelAgent('kilo-code')).toBe('Kilo Code');
    expect(displayNameForOtelAgent('factory-droid')).toBe('Factory Droid');
    expect(displayNameForOtelAgent('kimi-cli')).toBe('Kimi CLI');
    expect(displayNameForOtelAgent('kiro')).toBe('Kiro');
    expect(displayNameForOtelAgent('pi-coding-agent')).toBe('Pi');
    expect(displayNameForOtelAgent('roo-code')).toBe('Roo Code');
    expect(displayNameForOtelAgent('my-custom-agent')).toBe('My Custom Agent');
  });

  it('normalizes Claude Code, Codex, Gemini CLI, and gen_ai.* logs and pairs post-hoc tools in SessionEngine', () => {
    const logsPayload = {
      resourceLogs: [
        {
          resource: {
            attributes: [
              { key: 'service.name', value: { stringValue: 'claude_code' } },
              { key: 'vigil.cwd', value: { stringValue: '/repo/demo' } },
            ],
          },
          scopeLogs: [
            {
              logRecords: [
                {
                  timeUnixNano: '1734500000000000000',
                  eventName: 'claude_code.user_prompt',
                  attributes: [
                    { key: 'session.id', value: { stringValue: 'sess-cc-1' } },
                    { key: 'prompt', value: { stringValue: 'Fix the failing test' } },
                  ],
                },
                {
                  timeUnixNano: '1734500001000000000',
                  eventName: 'claude_code.tool_result',
                  attributes: [
                    { key: 'session.id', value: { stringValue: 'sess-cc-1' } },
                    { key: 'tool_name', value: { stringValue: 'Edit' } },
                    { key: 'success', value: { boolValue: true } },
                    { key: 'duration_ms', value: { intValue: 150 } },
                    {
                      key: 'tool_parameters',
                      value: { stringValue: JSON.stringify({ file_path: 'src/app.ts' }) },
                    },
                  ],
                },
                {
                  timeUnixNano: '1734500002000000000',
                  eventName: 'claude_code.tool_result',
                  attributes: [
                    { key: 'session.id', value: { stringValue: 'sess-cc-1' } },
                    { key: 'tool_name', value: { stringValue: 'Bash' } },
                    { key: 'success', value: { boolValue: true } },
                    { key: 'duration_ms', value: { intValue: 400 } },
                    {
                      key: 'tool_parameters',
                      value: { stringValue: JSON.stringify({ command: 'npm test' }) },
                    },
                  ],
                },
                {
                  timeUnixNano: '1734500003000000000',
                  eventName: 'claude_code.api_request',
                  attributes: [
                    { key: 'session.id', value: { stringValue: 'sess-cc-1' } },
                    { key: 'model', value: { stringValue: 'claude-sonnet-4-5' } },
                    { key: 'input_tokens', value: { intValue: 100 } },
                    { key: 'cache_read_tokens', value: { intValue: 200 } },
                    { key: 'cache_creation_tokens', value: { intValue: 50 } },
                    { key: 'output_tokens', value: { intValue: 40 } },
                    { key: 'duration_ms', value: { intValue: 800 } },
                  ],
                },
              ],
            },
          ],
        },
        {
          resource: {
            attributes: [{ key: 'service.name', value: { stringValue: 'codex_cli_rs' } }],
          },
          scopeLogs: [
            {
              logRecords: [
                {
                  timeUnixNano: '1734500010000000000',
                  attributes: [
                    { key: 'event.name', value: { stringValue: 'codex.conversation_starts' } },
                    { key: 'codex.session.id', value: { stringValue: 'sess-codex-1' } },
                    { key: 'working_directory', value: { stringValue: '/repo/codex' } },
                  ],
                },
                {
                  timeUnixNano: '1734500011000000000',
                  body: { stringValue: 'codex.sse_event' },
                  attributes: [
                    { key: 'codex.session.id', value: { stringValue: 'sess-codex-1' } },
                    { key: 'input_token_count', value: { intValue: 300 } },
                    { key: 'output_token_count', value: { intValue: 60 } },
                  ],
                },
              ],
            },
          ],
        },
        {
          resource: {
            attributes: [{ key: 'service.name', value: { stringValue: 'gemini_cli' } }],
          },
          scopeLogs: [
            {
              logRecords: [
                {
                  timeUnixNano: '1734500020000000000',
                  eventName: 'gemini_cli.tool_call',
                  attributes: [
                    { key: 'gemini.session.id', value: { stringValue: 'sess-gem-1' } },
                    { key: 'function_name', value: { stringValue: 'run_shell_command' } },
                    { key: 'success', value: { boolValue: false } },
                    { key: 'duration_ms', value: { intValue: 300 } },
                    { key: 'error', value: { stringValue: 'Error: TS2322 type mismatch at foo.ts:12' } },
                  ],
                },
              ],
            },
          ],
        },
      ],
    };

    const normalized = normalizeOtlpLogsPayload(logsPayload);
    expect(normalized.map((e) => [e.agentId, e.eventName])).toEqual([
      ['claude-code', 'gen_ai.user.prompt'],
      ['claude-code', 'gen_ai.tool.result'],
      ['claude-code', 'gen_ai.tool.result'],
      ['claude-code', 'gen_ai.turn.finish'],
      ['codex', 'gen_ai.session.start'],
      ['codex', 'gen_ai.turn.finish'],
      ['gemini-cli', 'gen_ai.tool.result'],
    ]);

    const mapper = new OtelFactMapper();
    const batches = mapper.mapEvents(normalized);
    expect(batches).toHaveLength(3);

    const ccBatch = batches.find((b) => b.sessionId === 'sess-cc-1')!;
    const engine = new SessionEngine();
    for (const fact of ccBatch.events) {
      engine.append(fact);
    }
    const projection = engine.getProjection();
    expect(projection.agentType).toBe('claude-code');
    expect(projection.cwd).toBe('/repo/demo');
    expect(projection.lifecycleState).toBe('idle');
    expect(projection.summary.totalMutations).toBe(1);
    expect(projection.summary.verifyPassCount).toBe(1);
    expect(projection.summary.uniqueTouchedFiles).toContain('src/app.ts');
    expect(projection.episodes.some((ep) => ep.evidenceLevel === 'verified_pass')).toBe(true);

    const note = ccBatch.events.find((e) => e.kind === 'assistant_note');
    expect(note?.kind === 'assistant_note' ? note.uncachedInputTokens : undefined).toBe(150);
    expect(note?.kind === 'assistant_note' ? note.cacheReadTokens : undefined).toBe(200);
    expect(note?.kind === 'assistant_note' ? note.totalTokens : undefined).toBe(390);

    // Gemini post-hoc tool_call error should synthesize action_started + action_finished with errorFingerprint
    const gemBatch = batches.find((b) => b.sessionId === 'sess-gem-1')!;
    const gemFinished = gemBatch.events.find((e) => e.kind === 'action_finished');
    expect(gemBatch.events.some((e) => e.kind === 'action_started')).toBe(true);
    expect(gemFinished?.kind === 'action_finished' ? gemFinished.isError : undefined).toBe(true);
    expect(gemFinished?.kind === 'action_finished' ? gemFinished.errorFingerprint : undefined).toBeTruthy();

    // Deduplication: re-mapping the exact same normalized events yields no duplicate facts
    expect(mapper.mapEvents(normalized)).toHaveLength(0);
  });

  it('normalizes traces with invoke_agent, chat, and execute_tool spans preserving trace hierarchy', () => {
    const tracePayload = {
      resource_spans: [
        {
          resource: {
            attributes: [{ key: 'service.name', value: { string_value: 'opencode' } }],
          },
          scope_spans: [
            {
              spans: [
                {
                  trace_id: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
                  span_id: '1111111111111111',
                  name: 'invoke_agent',
                  start_time_unix_nano: '1734500100000000000',
                  end_time_unix_nano: '1734500105000000000',
                  attributes: [
                    { key: 'gen_ai.operation.name', value: { string_value: 'invoke_agent' } },
                    { key: 'gen_ai.conversation.id', value: { string_value: 'oc-sess-1' } },
                    { key: 'gen_ai.prompt', value: { string_value: 'Inspect config' } },
                    { key: 'gen_ai.usage.input_tokens', value: { int_value: 20 } },
                    { key: 'gen_ai.usage.output_tokens', value: { int_value: 10 } },
                  ],
                },
                {
                  trace_id: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
                  span_id: '2222222222222222',
                  parent_span_id: '1111111111111111',
                  name: 'execute_tool read_file',
                  start_time_unix_nano: '1734500101000000000',
                  end_time_unix_nano: '1734500101050000000',
                  attributes: [
                    { key: 'gen_ai.operation.name', value: { string_value: 'execute_tool' } },
                    { key: 'gen_ai.conversation.id', value: { string_value: 'oc-sess-1' } },
                    { key: 'gen_ai.tool.name', value: { string_value: 'read_file' } },
                  ],
                },
              ],
            },
          ],
        },
      ],
    };

    const events = normalizeOtlpTracesPayload(tracePayload);
    expect(events.map((e) => e.eventName)).toEqual([
      'gen_ai.session.start',
      'gen_ai.user.prompt',
      'gen_ai.turn.finish',
      'gen_ai.tool.call',
      'gen_ai.tool.result',
    ]);
    expect(events[3]!.parentSpanId).toBe('1111111111111111');
    expect(events[4]!.attributes['duration_ms']).toBe(50);
  });

  it('normalizes late-2026 GenAI SemConv, Qwen Code, Kiro, Antigravity, and Copilot skill log dialects', () => {
    const logsPayload = {
      resourceLogs: [
        {
          resource: {
            attributes: [{ key: 'service.name', value: { stringValue: 'antigravity-cli' } }],
          },
          scopeLogs: [
            {
              logRecords: [
                {
                  timeUnixNano: '1734500300000000000',
                  eventName: 'antigravity.user_prompt',
                  attributes: [
                    { key: 'antigravity.session.id', value: { stringValue: 'agy-sess-1' } },
                    { key: 'prompt', value: { stringValue: 'Run tests' } },
                  ],
                },
                {
                  timeUnixNano: '1734500301000000000',
                  eventName: 'antigravity.tool_result',
                  attributes: [
                    { key: 'antigravity.session.id', value: { stringValue: 'agy-sess-1' } },
                    { key: 'tool.name', value: { stringValue: 'bash' } },
                    { key: 'success', value: { boolValue: true } },
                    { key: 'duration_ms', value: { intValue: 90 } },
                  ],
                },
                {
                  timeUnixNano: '1734500302000000000',
                  eventName: 'antigravity.api_error',
                  attributes: [
                    { key: 'antigravity.session.id', value: { stringValue: 'agy-sess-1' } },
                    { key: 'error.type', value: { stringValue: 'rate_limit' } },
                  ],
                },
                {
                  timeUnixNano: '1734500303000000000',
                  eventName: 'gen_ai.client.inference.operation.details',
                  attributes: [
                    { key: 'antigravity.session.id', value: { stringValue: 'agy-sess-1' } },
                    { key: 'gen_ai.request.model', value: { stringValue: 'gemini-3.5-pro' } },
                    { key: 'gen_ai.usage.input_tokens', value: { intValue: 400 } },
                    { key: 'gen_ai.usage.output_tokens', value: { intValue: 80 } },
                    {
                      key: 'gen_ai.output.messages',
                      value: {
                        stringValue: JSON.stringify([
                          { role: 'assistant', parts: [{ type: 'text', content: 'All checks passed.' }] },
                        ]),
                      },
                    },
                  ],
                },
              ],
            },
          ],
        },
        {
          resource: {
            attributes: [{ key: 'service.name', value: { stringValue: 'qwen-code' } }],
          },
          scopeLogs: [
            {
              logRecords: [
                {
                  timeUnixNano: '1734500310000000000',
                  eventName: 'qwen-code.tool',
                  attributes: [
                    { key: 'qwen.session.id', value: { stringValue: 'qwen-sess-1' } },
                    { key: 'tool_name', value: { stringValue: 'edit_file' } },
                    { key: 'success', value: { boolValue: true } },
                  ],
                },
                {
                  timeUnixNano: '1734500311000000000',
                  eventName: 'qwen-code.llm_request',
                  attributes: [
                    { key: 'qwen.session.id', value: { stringValue: 'qwen-sess-1' } },
                    { key: 'model', value: { stringValue: 'qwen3-coder-plus' } },
                    { key: 'input_tokens', value: { intValue: 120 } },
                    { key: 'output_tokens', value: { intValue: 30 } },
                  ],
                },
              ],
            },
          ],
        },
        {
          resource: {
            attributes: [{ key: 'service.name', value: { stringValue: 'kiro-cli' } }],
          },
          scopeLogs: [
            {
              logRecords: [
                {
                  timeUnixNano: '1734500320000000000',
                  eventName: 'kiro.tool.call',
                  attributes: [
                    { key: 'session.id', value: { stringValue: 'kiro-sess-1' } },
                    { key: 'tool.name', value: { stringValue: 'fs_write' } },
                    { key: 'success', value: { boolValue: true } },
                  ],
                },
                {
                  timeUnixNano: '1734500321000000000',
                  eventName: 'kiro.chat.message',
                  attributes: [
                    { key: 'session.id', value: { stringValue: 'kiro-sess-1' } },
                    { key: 'output.value', value: { stringValue: 'Updated file.' } },
                  ],
                },
              ],
            },
          ],
        },
        {
          resource: {
            attributes: [{ key: 'service.name', value: { stringValue: 'copilot-cli' } }],
          },
          scopeLogs: [
            {
              logRecords: [
                {
                  timeUnixNano: '1734500330000000000',
                  eventName: 'github.copilot.skill.invoked',
                  attributes: [
                    { key: 'copilot.session.id', value: { stringValue: 'cp-sess-2' } },
                  ],
                },
              ],
            },
          ],
        },
      ],
    };

    const events = normalizeOtlpLogsPayload(logsPayload);
    expect(events.map((e) => [e.agentId, e.sessionId, e.eventName])).toEqual([
      ['antigravity', 'agy-sess-1', 'gen_ai.user.prompt'],
      ['antigravity', 'agy-sess-1', 'gen_ai.tool.result'],
      ['antigravity', 'agy-sess-1', 'gen_ai.turn.finish'],
      ['antigravity', 'agy-sess-1', 'gen_ai.turn.finish'],
      ['qwen-code', 'qwen-sess-1', 'gen_ai.tool.result'],
      ['qwen-code', 'qwen-sess-1', 'gen_ai.turn.finish'],
      ['kiro', 'kiro-sess-1', 'gen_ai.tool.result'],
      ['kiro', 'kiro-sess-1', 'gen_ai.turn.finish'],
      ['copilot', 'cp-sess-2', 'gen_ai.tool.result'],
    ]);

    expect(events[2]!.attributes['gen_ai.response.finish_reasons']).toEqual(['error']);
    expect(events[2]!.attributes['error.message']).toBe('rate_limit');
    expect(events[3]!.attributes['gen_ai.assistant.text']).toBe('All checks passed.');
    expect(events[7]!.attributes['gen_ai.assistant.text']).toBe('Updated file.');
    expect(events[8]!.attributes['gen_ai.tool.name']).toBe('skill');
  });

  it('extracts Codex CLI span events from session_loop / handle_responses spans and projects through SessionEngine', () => {
    const tracePayload = {
      resourceSpans: [
        {
          resource: {
            attributes: [
              { key: 'service.name', value: { stringValue: 'codex_cli_rs' } },
              { key: 'cwd', value: { stringValue: '/repo/codex-trace' } },
            ],
          },
          scopeSpans: [
            {
              spans: [
                {
                  traceId: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
                  spanId: '1010101010101010',
                  name: 'session_loop',
                  startTimeUnixNano: '1734500400000000000',
                  endTimeUnixNano: '1734500405000000000',
                  attributes: [
                    { key: 'codex.session.id', value: { stringValue: 'codex-span-ev-1' } },
                  ],
                  events: [
                    {
                      timeUnixNano: '1734500400100000000',
                      name: 'codex.user_prompt',
                      attributes: [
                        { key: 'prompt', value: { stringValue: 'Edit src/main.ts and test' } },
                      ],
                    },
                  ],
                },
                {
                  traceId: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
                  spanId: '2020202020202020',
                  parentSpanId: '1010101010101010',
                  name: 'handle_responses',
                  startTimeUnixNano: '1734500401000000000',
                  endTimeUnixNano: '1734500404000000000',
                  attributes: [
                    { key: 'codex.session.id', value: { stringValue: 'codex-span-ev-1' } },
                  ],
                  events: [
                    {
                      timeUnixNano: '1734500402000000000',
                      name: 'codex.tool_result',
                      attributes: [
                        { key: 'tool_name', value: { stringValue: 'apply_patch' } },
                        { key: 'call_id', value: { stringValue: 'call-patch-1' } },
                        { key: 'success', value: { boolValue: true } },
                        { key: 'duration_ms', value: { intValue: 120 } },
                        {
                          key: 'arguments',
                          value: { stringValue: JSON.stringify({ file_path: 'src/main.ts' }) },
                        },
                      ],
                    },
                    {
                      timeUnixNano: '1734500403000000000',
                      name: 'codex.tool_result',
                      attributes: [
                        { key: 'tool_name', value: { stringValue: 'shell' } },
                        { key: 'call_id', value: { stringValue: 'call-shell-1' } },
                        { key: 'success', value: { boolValue: true } },
                        { key: 'duration_ms', value: { intValue: 350 } },
                        {
                          key: 'arguments',
                          value: { stringValue: JSON.stringify({ command: 'npm test' }) },
                        },
                      ],
                    },
                    {
                      timeUnixNano: '1734500404000000000',
                      name: 'codex.api_request',
                      attributes: [
                        { key: 'model', value: { stringValue: 'gpt-5.3-codex' } },
                        { key: 'input_token_count', value: { intValue: 500 } },
                        { key: 'output_token_count', value: { intValue: 100 } },
                      ],
                    },
                  ],
                },
              ],
            },
          ],
        },
      ],
    };

    const normalized = normalizeOtlpTracesPayload(tracePayload);
    expect(normalized.map((e) => e.eventName)).toEqual([
      'gen_ai.user.prompt',
      'gen_ai.tool.result',
      'gen_ai.tool.result',
      'gen_ai.turn.finish',
    ]);
    expect(normalized[1]!.parentSpanId).toBe('1010101010101010');
    expect(normalized[1]!.spanId).toBe('2020202020202020');
    expect(normalized[1]!.traceId).toBe('bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb');

    const mapper = new OtelFactMapper();
    const batches = mapper.mapEvents(normalized);
    expect(batches).toHaveLength(1);
    const engine = new SessionEngine();
    for (const fact of batches[0]!.events) {
      engine.append(fact);
    }
    const projection = engine.getProjection();
    expect(projection.agentType).toBe('codex');
    expect(projection.cwd).toBe('/repo/codex-trace');
    expect(projection.summary.totalMutations).toBe(1);
    expect(projection.summary.verifyPassCount).toBe(1);
    expect(projection.summary.uniqueTouchedFiles).toContain('src/main.ts');
    expect(projection.episodes.some((ep) => ep.evidenceLevel === 'verified_pass')).toBe(true);
  });

  it('normalizes OpenInference LLM and TOOL spans', () => {
    const tracePayload = {
      resourceSpans: [
        {
          resource: {
            attributes: [{ key: 'service.name', value: { stringValue: 'goose' } }],
          },
          scopeSpans: [
            {
              spans: [
                {
                  traceId: 'cccccccccccccccccccccccccccccccc',
                  spanId: '3030303030303030',
                  name: 'ChatCompletion',
                  startTimeUnixNano: '1734500500000000000',
                  endTimeUnixNano: '1734500501200000000',
                  attributes: [
                    { key: 'session.id', value: { stringValue: 'oi-sess-1' } },
                    { key: 'openinference.span.kind', value: { stringValue: 'LLM' } },
                    { key: 'llm.model_name', value: { stringValue: 'claude-sonnet-4-6' } },
                    { key: 'llm.token_count.prompt', value: { intValue: 250 } },
                    { key: 'llm.token_count.completion', value: { intValue: 75 } },
                    { key: 'llm.token_count.prompt_details.cache_read', value: { intValue: 50 } },
                    { key: 'llm.token_count.prompt_details.cache_write', value: { intValue: 25 } },
                    { key: 'llm.token_count.total', value: { intValue: 400 } },
                  ],
                },
                {
                  traceId: 'cccccccccccccccccccccccccccccccc',
                  spanId: '4040404040404040',
                  parentSpanId: '3030303030303030',
                  name: 'RunTool',
                  startTimeUnixNano: '1734500502000000000',
                  endTimeUnixNano: '1734500502300000000',
                  attributes: [
                    { key: 'session.id', value: { stringValue: 'oi-sess-1' } },
                    { key: 'openinference.span.kind', value: { stringValue: 'TOOL' } },
                    { key: 'tool.name', value: { stringValue: 'read_file' } },
                    {
                      key: 'tool.parameters',
                      value: { stringValue: JSON.stringify({ file_path: 'README.md' }) },
                    },
                  ],
                },
              ],
            },
          ],
        },
      ],
    };

    const events = normalizeOtlpTracesPayload(tracePayload);
    expect(events.map((e) => e.eventName)).toEqual([
      'gen_ai.turn.finish',
      'gen_ai.tool.call',
      'gen_ai.tool.result',
    ]);
    expect(events[0]!.attributes['gen_ai.response.model']).toBe('claude-sonnet-4-6');
    expect(events[0]!.attributes['gen_ai.usage.input_tokens']).toBe(250);
    expect(events[0]!.attributes['gen_ai.usage.output_tokens']).toBe(75);
    expect(events[0]!.attributes['gen_ai.usage.cache_read.input_tokens']).toBe(50);
    expect(events[0]!.attributes['gen_ai.usage.cache_creation.input_tokens']).toBe(25);
    expect(events[0]!.attributes['gen_ai.usage.total_tokens']).toBe(400);
    expect(events[1]!.attributes['gen_ai.tool.name']).toBe('read_file');
    expect(events[1]!.attributes['gen_ai.tool.arguments']).toBe(
      JSON.stringify({ file_path: 'README.md' }),
    );
    expect(events[2]!.attributes['duration_ms']).toBe(300);
  });
});

// ============================================================================
// 4. OtelLiveReceiver HTTP, Compression, Limits, EADDRINUSE & Reconfigure
// ============================================================================

describe('OtelLiveReceiver HTTP server', () => {
  it('enforces loopback host, serves /health, ingests JSON + gzip Protobuf logs/traces/metrics', async () => {
    const batches: LiveFactsBatch[] = [];
    const statusEvents: OtlpReceiverStatus[] = [];

    const receiver = new OtelLiveReceiver({
      host: '0.0.0.0',
      port: 0,
      persistConfig: false,
      onStatusChange: (status) => statusEvents.push(status),
    });
    activeReceivers.push(receiver);

    await receiver.start((batch) => batches.push(batch));
    const initialStatus = receiver.getStatus();
    expect(initialStatus.host).toBe('127.0.0.1');
    expect(initialStatus.state).toBe('listening');
    expect(initialStatus.boundPort).toBeGreaterThan(0);
    expect(initialStatus.protocols).toEqual(['http/json', 'http/protobuf']);

    const baseUrl = initialStatus.endpoint;

    // GET /health
    const healthRes = await httpRequest(`${baseUrl}/health`);
    expect(healthRes.status).toBe(200);
    const healthJson = JSON.parse(healthRes.body.toString('utf8')) as OtlpReceiverStatus;
    expect(healthJson.state).toBe('listening');

    // POST /v1/logs JSON
    const jsonLogRes = await httpRequest(`${baseUrl}/v1/logs`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        resourceLogs: [
          {
            resource: { attributes: [{ key: 'service.name', value: { stringValue: 'copilot' } }] },
            scopeLogs: [
              {
                logRecords: [
                  {
                    timeUnixNano: '1734500200000000000',
                    eventName: 'gen_ai.user.prompt',
                    attributes: [
                      { key: 'session.id', value: { stringValue: 'cp-1' } },
                      { key: 'gen_ai.prompt', value: { stringValue: 'Hello Copilot' } },
                    ],
                  },
                ],
              },
            ],
          },
        ],
      }),
    });
    expect(jsonLogRes.status).toBe(200);
    expect(jsonLogRes.body.toString('utf8')).toBe('{}');

    // POST /v1/logs gzip-compressed binary Protobuf
    const pbLogReq = pbBytesField(
      1,
      concatBytes(
        pbBytesField(1, pbBytesField(1, pbKeyValue('service.name', pbStringField(1, 'claude_code')))),
        pbBytesField(
          2,
          pbBytesField(
            2,
            concatBytes(
              pbFixed64Field(1, 1734500201000000000n),
              pbBytesField(6, pbKeyValue('session.id', pbStringField(1, 'cc-pb-1'))),
              pbBytesField(6, pbKeyValue('tool_name', pbStringField(1, 'read_file'))),
              pbBytesField(6, pbKeyValue('success', pbVarintField(2, 1))),
              pbStringField(12, 'claude_code.tool_result'),
            ),
          ),
        ),
      ),
    );
    const gzLogRes = await httpRequest(`${baseUrl}/v1/logs`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-protobuf',
        'Content-Encoding': 'gzip',
      },
      body: zlib.gzipSync(pbLogReq),
    });
    expect(gzLogRes.status).toBe(200);
    expect(gzLogRes.body.length).toBe(0);

    // POST /v1/traces gzip-compressed binary Protobuf
    const pbTraceReq = pbBytesField(
      1,
      concatBytes(
        pbBytesField(1, pbBytesField(1, pbKeyValue('service.name', pbStringField(1, 'codex')))),
        pbBytesField(
          2,
          pbBytesField(
            2,
            concatBytes(
              pbBytesField(1, hexToBytes('abcdefabcdefabcdefabcdefabcdefab')),
              pbBytesField(2, hexToBytes('1234567890abcdef')),
              pbStringField(5, 'execute_tool bash'),
              pbFixed64Field(7, 1734500202000000000n),
              pbFixed64Field(8, 1734500202100000000n),
              pbBytesField(9, pbKeyValue('gen_ai.tool.name', pbStringField(1, 'bash'))),
              pbBytesField(9, pbKeyValue('session.id', pbStringField(1, 'codex-pb-1'))),
            ),
          ),
        ),
      ),
    );
    const gzTraceRes = await httpRequest(`${baseUrl}/v1/traces`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-protobuf',
        'Content-Encoding': 'gzip',
      },
      body: zlib.gzipSync(pbTraceReq),
    });
    expect(gzTraceRes.status).toBe(200);

    // POST /v1/metrics
    const metricsRes = await httpRequest(`${baseUrl}/v1/metrics`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        resourceMetrics: [
          {
            resource: { attributes: [{ key: 'service.name', value: { stringValue: 'goose' } }] },
            scopeMetrics: [{ metrics: [{ name: 'gen_ai.client.token.usage' }] }],
          },
        ],
      }),
    });
    expect(metricsRes.status).toBe(200);

    expect(batches).toHaveLength(3);
    expect(batches.every((b) => b.ingestSource === 'otlp')).toBe(true);
    expect(batches[0]!.sourcePath).toBe('otlp://copilot/cp-1');
    expect(batches[1]!.sourcePath).toBe('otlp://claude-code/cc-pb-1');
    expect(batches[2]!.sourcePath).toBe('otlp://codex/codex-pb-1');

    receiver.recordDeduplicatedBatch();
    const afterStatus = receiver.getStatus();
    expect(afterStatus.acceptedRequests).toBe(4);
    expect(afterStatus.processedEvents).toBe(4);
    expect(afterStatus.deduplicatedBatches).toBe(1);
    expect(afterStatus.activeAgents.map((a) => a.agentId)).toContain('copilot');
    expect(afterStatus.activeAgents.map((a) => a.agentId)).toContain('claude-code');
    expect(afterStatus.activeAgents.map((a) => a.agentId)).toContain('codex');
    expect(afterStatus.activeAgents.map((a) => a.agentId)).toContain('goose');
    expect(statusEvents.length).toBeGreaterThan(0);
  });

  it('returns 404, 405, 400, and 413 for invalid requests and oversized payloads', async () => {
    const receiver = new OtelLiveReceiver({
      port: 0,
      maxBodyBytes: 256,
      persistConfig: false,
    });
    activeReceivers.push(receiver);
    await receiver.start(() => {});
    const baseUrl = receiver.getStatus().endpoint;

    expect((await httpRequest(`${baseUrl}/unknown`)).status).toBe(404);
    expect((await httpRequest(`${baseUrl}/v1/logs`, { method: 'GET' })).status).toBe(405);
    expect((await httpRequest(`${baseUrl}/health`, { method: 'POST' })).status).toBe(405);

    const badJson = await httpRequest(`${baseUrl}/v1/logs`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{invalid',
    });
    expect(badJson.status).toBe(400);

    const badProto = await httpRequest(`${baseUrl}/v1/logs`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-protobuf' },
      body: Buffer.from([0x0a, 0x7f]),
    });
    expect(badProto.status).toBe(400);

    const oversized = await httpRequest(`${baseUrl}/v1/logs`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ padding: 'x'.repeat(512) }),
    });
    expect(oversized.status).toBe(413);

    const gzipBomb = await httpRequest(`${baseUrl}/v1/logs`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Content-Encoding': 'gzip',
      },
      body: zlib.gzipSync(Buffer.from(JSON.stringify({ padding: 'x'.repeat(1024) }))),
    });
    expect(gzipBomb.status).toBe(413);
  });

  it('handles EADDRINUSE gracefully without throwing and supports reconfigure + config persistence', async () => {
    const dir = makeTempDir();
    const configPath = join(dir, 'otel-config.json');

    // Occupy an ephemeral port first
    const blocker = http.createServer((_req, res) => res.end('busy'));
    extraServers.push(blocker);
    await new Promise<void>((resolve) => blocker.listen(0, '127.0.0.1', () => resolve()));
    const blockerAddr = blocker.address();
    const occupiedPort = typeof blockerAddr === 'object' && blockerAddr !== null ? blockerAddr.port : 19999;

    const conflictReceiver = new OtelLiveReceiver({
      port: occupiedPort,
      configPath,
    });
    activeReceivers.push(conflictReceiver);

    await expect(conflictReceiver.start(() => {})).resolves.toBeUndefined();
    const conflictStatus = conflictReceiver.getStatus();
    expect(conflictStatus.state).toBe('port_conflict');
    expect(conflictStatus.errorMessage).toContain(String(occupiedPort));

    // Reconfigure to disabled -> state becomes disabled and persisted
    const disabledStatus = await conflictReceiver.reconfigure({ enabled: false });
    expect(disabledStatus.enabled).toBe(false);
    expect(disabledStatus.state).toBe('disabled');
    expect(loadOtelConfigSync({ configPath, env: {} })).toEqual({
      enabled: false,
      port: occupiedPort,
    });

    // Free blocker port and re-enable on a fresh free port
    await new Promise<void>((resolve) => blocker.close(() => resolve()));
    extraServers.pop();

    const probeServer = http.createServer();
    await new Promise<void>((resolve) => probeServer.listen(0, '127.0.0.1', () => resolve()));
    const probeAddr = probeServer.address();
    const freePort = typeof probeAddr === 'object' && probeAddr !== null ? probeAddr.port : 19998;
    await new Promise<void>((resolve) => probeServer.close(() => resolve()));

    const reEnabledStatus = await conflictReceiver.reconfigure({ enabled: true, port: freePort });
    expect(reEnabledStatus.enabled).toBe(true);
    expect(reEnabledStatus.state).toBe('listening');
    expect(reEnabledStatus.boundPort).toBe(freePort);
    expect(loadOtelConfigSync({ configPath, env: {} })).toEqual({
      enabled: true,
      port: freePort,
    });

    await expect(conflictReceiver.reconfigure({ port: 80 })).rejects.toThrow(RangeError);
  });

  it('marks redacted OTLP turn completions with contentRedacted so SessionEngine does not misclassify them as llm_empty_stop', () => {
    const mapper = new OtelFactMapper();
    const events = normalizeOtlpTracesPayload({
      resourceSpans: [
        {
          resource: {
            attributes: [
              { key: 'service.name', value: { stringValue: 'opencode' } },
              { key: 'session.id', value: { stringValue: 'sess-redacted-1' } },
              { key: 'cwd', value: { stringValue: '/repo/redacted' } },
            ],
          },
          scopeSpans: [
            {
              spans: [
                {
                  traceId: '11111111111111111111111111111111',
                  spanId: '2222222222222222',
                  name: 'execute_tool bash',
                  startTimeUnixNano: '1734500000000000000',
                  endTimeUnixNano: '1734500001000000000',
                  attributes: [
                    { key: 'gen_ai.operation.name', value: { stringValue: 'execute_tool' } },
                    { key: 'gen_ai.tool.name', value: { stringValue: 'bash' } },
                    { key: 'gen_ai.tool.call.id', value: { stringValue: 'call-1' } },
                    { key: 'gen_ai.tool.call.arguments', value: { stringValue: '{"command":"pwd"}' } },
                  ],
                  status: { code: 1 },
                },
                {
                  traceId: '11111111111111111111111111111111',
                  spanId: '3333333333333333',
                  name: 'chat claude-sonnet-4-5',
                  startTimeUnixNano: '1734500001000000000',
                  endTimeUnixNano: '1734500002000000000',
                  attributes: [
                    { key: 'gen_ai.operation.name', value: { stringValue: 'chat' } },
                    { key: 'gen_ai.request.model', value: { stringValue: 'claude-sonnet-4-5' } },
                    { key: 'gen_ai.usage.input_tokens', value: { intValue: '1200' } },
                    { key: 'gen_ai.usage.output_tokens', value: { intValue: '240' } },
                  ],
                  status: { code: 1 },
                },
              ],
            },
          ],
        },
      ],
    });

    const batches = mapper.mapEvents(events);
    expect(batches).toHaveLength(1);
    const noteFact = batches[0]!.events.find((f) => f.kind === 'assistant_note');
    expect(noteFact).toBeDefined();
    expect(noteFact?.kind === 'assistant_note' ? noteFact.contentRedacted : undefined).toBe(true);

    const engine = new SessionEngine();
    for (const fact of batches[0]!.events) {
      engine.append(fact);
    }
    const projection = engine.getProjection();
    expect(projection.turns).toHaveLength(1);
    expect(projection.turns[0]!.stopAttribution).toBeUndefined();
    expect(projection.stopAttribution).toBeUndefined();
  });
});
