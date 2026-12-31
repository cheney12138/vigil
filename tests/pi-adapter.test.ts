import { mkdtemp, mkdir, rm, utimes, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { afterAll, describe, expect, it } from 'vitest';

import type {
  ActionFinishedFact,
  ActionStartedFact,
  AssistantNoteFact,
  Episode,
  L2DiagnosisRequest,
  RuleAlert,
  RuleAlertCode,
} from '../src/domain/types.js';
import { NoOpDiagnoserAdapter } from '../src/adapters/diagnoser/noop-diagnoser.js';
import { PiJsonlAdapter, parsePiSessionJsonl } from '../src/adapters/pi-jsonl/index.js';
import { discoverPiSessions } from '../src/adapters/pi-jsonl/session-discovery.js';

// ============================================================================
// Fixture 构造工具（紧贴 Pi v3 真实行格式）
// ============================================================================

type Json = Record<string, unknown>;

const TS0 = '2026-01-01T10:00:00.000Z';

function toJsonl(rows: readonly Json[]): string {
  return `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`;
}

function header(overrides: Json = {}): Json {
  return {
    type: 'session',
    version: 3,
    id: 'sess-main',
    timestamp: TS0,
    cwd: '/work/proj',
    ...overrides,
  };
}

function userEntry(id: string, parentId: string | null, text: string, ts = TS0): Json {
  return {
    type: 'message',
    id,
    parentId,
    timestamp: ts,
    message: { role: 'user', content: [{ type: 'text', text }], timestamp: Date.parse(ts) },
  };
}

function assistantEntry(
  id: string,
  parentId: string | null,
  content: readonly Json[],
  overrides: Json = {},
  ts = TS0,
): Json {
  return {
    type: 'message',
    id,
    parentId,
    timestamp: ts,
    message: {
      role: 'assistant',
      content,
      api: 'openai-completions',
      provider: 'test',
      model: 'test/model-x',
      stopReason: 'toolUse',
      timestamp: Date.parse(ts),
      ...overrides,
    },
  };
}

function toolResultEntry(
  id: string,
  parentId: string | null,
  callId: string,
  toolName: string,
  text: string,
  overrides: Json = {},
  ts = TS0,
): Json {
  return {
    type: 'message',
    id,
    parentId,
    timestamp: ts,
    message: {
      role: 'toolResult',
      toolCallId: callId,
      toolName,
      content: [{ type: 'text', text }],
      isError: false,
      ...overrides,
    },
  };
}

const tmpDirs: string[] = [];

async function makeTmpDir(prefix = 'agentpulse-'): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

afterAll(async () => {
  await Promise.all(tmpDirs.map((dir) => rm(dir, { recursive: true, force: true })));
});

// ============================================================================
// 1. 基础解析：session 头 / user prompt / active branch 重建
// ============================================================================

describe('parsePiSessionJsonl — 基础事实抽取', () => {
  it('生成 session_meta 与 user_prompt，并把 fact 串成线性 parentId 链', () => {
    const content = toJsonl([header(), userEntry('u1', null, '把 parser 写出来')]);

    const result = parsePiSessionJsonl(content, '/tmp/sess.jsonl');

    expect(result.sessionId).toBe('sess-main');
    expect(result.cwd).toBe('/work/proj');
    expect(result.agentType).toBe('pi');
    expect(result.warnings).toEqual([]);

    const kinds = result.events.map((event) => event.kind);
    expect(kinds).toEqual(['session_meta', 'user_prompt']);

    const [meta, prompt] = result.events;
    expect(meta?.parentId).toBeNull();
    expect(prompt?.parentId).toBe(meta?.id);
    expect(prompt?.kind === 'user_prompt' ? prompt.text : '').toBe('把 parser 写出来');

    const ids = result.events.map((event) => event.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('user content 为纯字符串时也能解析', () => {
    const content = toJsonl([
      header(),
      { type: 'message', id: 'u1', parentId: null, timestamp: TS0, message: { role: 'user', content: '直接字符串' } },
    ]);

    const result = parsePiSessionJsonl(content);
    const prompt = result.events.find((event) => event.kind === 'user_prompt');
    expect(prompt?.kind === 'user_prompt' ? prompt.text : '').toBe('直接字符串');
  });

  it('从最后一个 leaf 回溯 active branch，过滤废弃分支条目', () => {
    const content = toJsonl([
      header(),
      userEntry('A', null, '根提示'),
      userEntry('B', 'A', '被废弃的旧分支提示'),
      userEntry('C', 'A', '当前活跃分支提示'),
    ]);

    const result = parsePiSessionJsonl(content);

    const promptTexts = result.events
      .filter((event) => event.kind === 'user_prompt')
      .map((event) => (event.kind === 'user_prompt' ? event.text : ''));
    expect(promptTexts).toEqual(['根提示', '当前活跃分支提示']);

    const ids = result.events.map((event) => event.id);
    expect(ids).not.toContain('B:prompt');
    expect(result.warnings.some((warning) => warning.includes('废弃分支'))).toBe(true);
  });

  it('兼容 v1 线性文件（所有条目都没有 parentId 字段）', () => {
    const content = toJsonl([
      header({ version: 1 }),
      { type: 'message', id: 'u1', timestamp: TS0, message: { role: 'user', content: '一' } },
      { type: 'message', id: 'u2', timestamp: TS0, message: { role: 'user', content: '二' } },
    ]);

    const result = parsePiSessionJsonl(content);
    const promptTexts = result.events
      .filter((event) => event.kind === 'user_prompt')
      .map((event) => (event.kind === 'user_prompt' ? event.text : ''));
    expect(promptTexts).toEqual(['一', '二']);
  });

  it('尾部孤立节点不崩溃：告警并回退到可解析的最长链', () => {
    const content = toJsonl([
      header(),
      userEntry('A', null, '根'),
      userEntry('B', 'A', '正常分支'),
      userEntry('C', 'ghost-parent', '父节点丢失的孤立节点'),
    ]);

    const result = parsePiSessionJsonl(content);

    const promptTexts = result.events
      .filter((event) => event.kind === 'user_prompt')
      .map((event) => (event.kind === 'user_prompt' ? event.text : ''));
    expect(promptTexts).toEqual(['根', '正常分支']);
    expect(result.warnings.some((warning) => warning.includes('ghost-parent'))).toBe(true);
  });

  it('缺少 session 头时从文件名/目录名推断 sessionId 与 cwd 并告警', () => {
    const content = toJsonl([userEntry('u1', null, '无头文件')]);
    const hint = '/root/.pi/agent/sessions/--Users-me-proj--/2026-05-05T00-00-00-000Z_abc-123.jsonl';

    const result = parsePiSessionJsonl(content, hint);

    expect(result.sessionId).toBe('abc-123');
    expect(result.cwd).toBe('/Users/me/proj');
    expect(result.warnings.some((warning) => warning.includes('session 头行'))).toBe(true);
  });
});

// ============================================================================
// 2. assistant / toolCall / toolResult 精准抽取
// ============================================================================

describe('parsePiSessionJsonl — 工具调用与结果', () => {
  const conversation = (): string =>
    toJsonl([
      header(),
      userEntry('u1', null, '修一下类型错误'),
      assistantEntry(
        'a1',
        'u1',
        [
          { type: 'thinking', thinking: '先读文件' },
          { type: 'text', text: '我先看一下 types.ts 的相关区间。' },
          { type: 'toolCall', id: 'call-read', name: 'read', arguments: { path: '/work/proj/src/types.ts', offset: 10, limit: 20 } },
          { type: 'toolCall', id: 'call-bash', name: 'bash', arguments: { command: 'cd /work/proj && npm run typecheck' } },
        ],
        { stopReason: 'toolUse' },
      ),
      toolResultEntry('r1', 'a1', 'call-read', 'read', '文件内容', { durationMs: 12 }),
      toolResultEntry('r2', 'r1', 'call-bash', 'bash', 'ok', { durationMs: 3210 }),
    ]);

  it('toolCall → action_started（含 targetPath / readRange / command / 分类）', () => {
    const result = parsePiSessionJsonl(conversation());
    const started = result.events.filter((event): event is ActionStartedFact => event.kind === 'action_started');

    expect(started).toHaveLength(2);
    const read = started[0];
    expect(read?.callId).toBe('call-read');
    expect(read?.tool).toBe('read');
    expect(read?.category).toBe('inspect');
    expect(read?.targetPath).toBe('/work/proj/src/types.ts');
    expect(read?.readRange).toBe('L10-29');

    const bash = started[1];
    expect(bash?.tool).toBe('bash');
    expect(bash?.command).toBe('cd /work/proj && npm run typecheck');
    expect(bash?.category).toBe('verify');
  });

  it('assistant 文本 + thinking → 单条 assistant_note（模型信息保留）', () => {
    const result = parsePiSessionJsonl(conversation());
    const notes = result.events.filter((event): event is AssistantNoteFact => event.kind === 'assistant_note');

    expect(notes).toHaveLength(1);
    expect(notes[0]?.hasThinking).toBe(true);
    expect(notes[0]?.stopReason).toBe('toolUse');
    expect(notes[0]?.model).toBe('test/model-x');
    expect(notes[0]?.text).toContain('我先看一下');
  });

  it('toolResult → action_finished（callId / tool / durationMs / 无错误）', () => {
    const result = parsePiSessionJsonl(conversation());
    const finished = result.events.filter(
      (event): event is ActionFinishedFact => event.kind === 'action_finished',
    );

    expect(finished).toHaveLength(2);
    expect(finished[0]?.callId).toBe('call-read');
    expect(finished[0]?.tool).toBe('read');
    expect(finished[0]?.durationMs).toBe(12);
    expect(finished[0]?.isError).toBe(false);
    expect(finished[0]?.errorSummary).toBeUndefined();
    expect(finished[1]?.durationMs).toBe(3210);
  });

  it('非核心行（model_change / 普通 usage / custom / label / thinking_level_change）安全跳过，cache_warm 解析为保活合成事实', () => {
    const content = toJsonl([
      header(),
      { type: 'model_change', id: 'm1', parentId: null, timestamp: TS0, provider: 'p', modelId: 'm' },
      { type: 'thinking_level_change', id: 't1', parentId: 'm1', timestamp: TS0, thinkingLevel: 'medium' },
      { type: 'usage', id: 'us0', parentId: 't1', timestamp: TS0, kind: 'stats', provider: 'p', model: 'm', usage: {} },
      { type: 'usage', id: 'us1', parentId: 'us0', timestamp: TS0, kind: 'cache_warm', provider: 'p', model: 'm', usage: {} },
      { type: 'custom', id: 'c1', parentId: 'us1', timestamp: TS0, customType: 'starline-tps', data: { tps: 1 } },
      { type: 'label', id: 'l1', parentId: 'c1', timestamp: TS0, targetId: 'us1', label: 'x' },
      { type: 'session_info', id: 'si1', parentId: 'l1', timestamp: TS0, name: 'hi' },
      userEntry('u1', 'si1', '真正的用户输入'),
    ]);

    const result = parsePiSessionJsonl(content);
    expect(result.events.map((event) => event.kind)).toEqual([
      'session_meta',
      'assistant_note',
      'user_prompt',
    ]);
    const warmNote = result.events[1];
    expect(warmNote?.kind === 'assistant_note' ? warmNote.synthetic : undefined).toBe('cache_keepalive');
    expect(result.warnings).toEqual([]);
  });
});

// ============================================================================
// 3. 错误、diff、compaction、branch_summary、损坏行
// ============================================================================

describe('parsePiSessionJsonl — 错误指纹与 diff 统计', () => {
  it('edit 失败结果统计 diff 行数并生成默认错误指纹（抹掉绝对路径与数字）', () => {
    const content = toJsonl([
      header(),
      assistantEntry('a1', null, [
        { type: 'toolCall', id: 'call-edit', name: 'edit', arguments: { path: '/work/proj/src/foo.ts' } },
      ]),
      toolResultEntry(
        'r1',
        'a1',
        'call-edit',
        'edit',
        "/Users/me/proj/src/foo.ts(12,5): error TS2322: Type 'string' is not assignable to type 'number'.",
        {
          isError: true,
          details: { diff: '@@ -1 +1 @@\n-12 const a = 1;\n+12 const a = 2;\n+13 const b = 3;\n', patch: '' },
        },
      ),
    ]);

    const result = parsePiSessionJsonl(content);
    const finished = result.events.find(
      (event): event is ActionFinishedFact => event.kind === 'action_finished',
    );

    expect(finished?.isError).toBe(true);
    expect(finished?.diffLines).toBe(3);
    expect(finished?.errorSummary).toContain('error TS2322');
    expect(finished?.errorSummary?.length).toBeLessThanOrEqual(241);
    expect(finished?.errorFingerprint).toBeTruthy();
    expect(finished?.errorFingerprint).toContain('foo.ts');
    expect(finished?.errorFingerprint).not.toContain('/users/me/proj');
    expect(finished?.errorFingerprint).not.toMatch(/\d/);
  });

  it('错误摘要会被截断到 240 字符内', () => {
    const longError = `E${'x'.repeat(500)}`;
    const content = toJsonl([
      header(),
      toolResultEntry('r1', null, 'c1', 'bash', longError, { isError: true }),
    ]);

    const result = parsePiSessionJsonl(content);
    const finished = result.events.find(
      (event): event is ActionFinishedFact => event.kind === 'action_finished',
    );
    expect(finished?.errorSummary?.length).toBe(241); // 240 + 省略号
    expect(finished?.errorSummary?.endsWith('…')).toBe(true);
  });

  it('注入的 classifyAction / normalizeErrorFingerprint 优先于默认回退', () => {
    const content = toJsonl([
      header(),
      assistantEntry('a1', null, [
        { type: 'toolCall', id: 'c1', name: 'custom_tool', arguments: { path: '/x/y.ts' } },
      ]),
      toolResultEntry('r1', 'a1', 'c1', 'custom_tool', 'boom', { isError: true }),
    ]);

    const result = parsePiSessionJsonl(content, 'inline', {
      classifyAction: () => 'verify',
      normalizeErrorFingerprint: (text) => `FP<${text.length}>`,
    });

    const started = result.events.find(
      (event): event is ActionStartedFact => event.kind === 'action_started',
    );
    const finished = result.events.find(
      (event): event is ActionFinishedFact => event.kind === 'action_finished',
    );

    expect(started?.category).toBe('verify');
    expect(finished?.errorFingerprint).toBe('FP<4>');
  });

  it('compaction → compaction fact，branch_summary → branch_switched fact', () => {
    const content = toJsonl([
      header(),
      { type: 'compaction', id: 'c1', parentId: null, timestamp: TS0, summary: '压缩摘要', firstKeptEntryId: 'u1', tokensBefore: 12345 },
      { type: 'branch_summary', id: 'b1', parentId: 'c1', timestamp: TS0, fromId: 'u0', summary: '分支摘要' },
    ]);

    const result = parsePiSessionJsonl(content);
    const kinds = result.events.map((event) => event.kind);
    expect(kinds).toEqual(['session_meta', 'compaction', 'branch_switched']);

    const compaction = result.events[1];
    expect(compaction?.kind === 'compaction' ? compaction.tokensBefore : undefined).toBe(12345);
    expect(compaction?.kind === 'compaction' ? compaction.summarySnippet : undefined).toBe('压缩摘要');

    const branch = result.events[2];
    expect(branch?.kind === 'branch_switched' ? branch.fromId : undefined).toBe('u0');
  });

  it('损坏 JSON 行只记 warning 不抛异常，其余行照常解析', () => {
    const good = JSON.stringify(userEntry('u1', null, '正常行'));
    const content = [
      JSON.stringify(header()),
      '{ this is not json',
      '["array-not-object"]',
      good,
      '',
    ].join('\n');

    const result = parsePiSessionJsonl(content);

    expect(result.events.map((event) => event.kind)).toEqual(['session_meta', 'user_prompt']);
    expect(result.warnings).toHaveLength(2);
    expect(result.warnings[0]).toContain('第 2 行');
    expect(result.warnings[1]).toContain('第 3 行');
  });

  it('空内容返回仅含 session_meta 的结果且不崩溃', () => {
    const result = parsePiSessionJsonl('', 'unknown.jsonl');
    expect(result.events.map((event) => event.kind)).toEqual(['session_meta']);
    expect(result.sessionId).toBe('unknown');
  });
});

// ============================================================================
// 4. PiJsonlAdapter（文件 IO）与 discoverPiSessions（本机扫描）
// ============================================================================

describe('PiJsonlAdapter', () => {
  it('ingestFromSource 读取真实文件并解析；缺失文件抛出可读错误', async () => {
    const dir = await makeTmpDir();
    const file = path.join(dir, '2026-01-01T10-00-00-000Z_sess-file.jsonl');
    await writeFile(file, toJsonl([header({ id: 'sess-file' }), userEntry('u1', null, '来自文件')]), 'utf8');

    const adapter = new PiJsonlAdapter();
    expect(adapter.agentType).toBe('pi');

    const data = await adapter.ingestFromSource(file);
    expect(data.sessionId).toBe('sess-file');
    expect(data.cwd).toBe('/work/proj');
    expect(data.events[1]?.kind).toBe('user_prompt');

    await expect(adapter.ingestFromSource(path.join(dir, 'nope.jsonl'))).rejects.toThrow(
      /读取 Pi 会话文件失败/,
    );
  });

  it('discoverSessions 透传 sessionsRoot 与 limit', async () => {
    const root = await makeTmpDir();
    const dir = path.join(root, '--tmp-demo-proj--');
    await mkdir(dir, { recursive: true });
    const file = path.join(dir, '2026-01-01T10-00-00-000Z_sess-demo.jsonl');
    await writeFile(file, toJsonl([header({ id: 'sess-demo', cwd: '/tmp/demo/proj' })]), 'utf8');

    const adapter = new PiJsonlAdapter({ sessionsRoot: root, classifyAction: () => 'inspect' });
    const sessions = await adapter.discoverSessions({ limit: 1 });

    expect(sessions).toHaveLength(1);
    expect(sessions[0]?.sessionId).toBe('sess-demo');
    expect(sessions[0]?.cwd).toBe('/tmp/demo/proj');
  });
});

describe('discoverPiSessions', () => {
  it('按 mtime 倒序、支持 limit、并估算工具/错误数量', async () => {
    const root = await makeTmpDir();
    const dir = path.join(root, '--tmp-demo-proj--');
    await mkdir(dir, { recursive: true });

    const older = path.join(dir, '2026-01-01T10-00-00-000Z_sess-old.jsonl');
    const newer = path.join(dir, '2026-01-02T10-00-00-000Z_sess-new.jsonl');

    await writeFile(
      older,
      toJsonl([
        header({ id: 'sess-old', cwd: '/tmp/demo/proj' }),
        toolResultEntry('r1', null, 'c1', 'read', 'a'),
        toolResultEntry('r2', 'r1', 'c2', 'read', 'b', { isError: true }),
      ]),
      'utf8',
    );
    await writeFile(
      newer,
      toJsonl([
        header({ id: 'sess-new', cwd: '/tmp/demo/proj' }),
        toolResultEntry('r1', null, 'c1', 'bash', 'ok'),
        { type: 'custom', id: 'c1', parentId: 'r1', timestamp: TS0, customType: 'x' },
      ]),
      'utf8',
    );

    await utimes(older, new Date('2026-01-01T10:00:00Z'), new Date('2026-01-01T10:00:00Z'));
    await utimes(newer, new Date('2026-01-02T10:00:00Z'), new Date('2026-01-02T10:00:00Z'));

    const all = await discoverPiSessions({ sessionsRoot: root });
    expect(all.map((session) => session.sessionId)).toEqual(['sess-new', 'sess-old']);
    expect(all[0]?.agentType).toBe('pi');
    expect(all[0]?.estimatedTools).toBe(1);
    expect(all[0]?.estimatedErrors).toBe(0);
    expect(all[0]?.sizeBytes).toBeGreaterThan(0);
    expect(all[1]?.estimatedTools).toBe(2);
    expect(all[1]?.estimatedErrors).toBe(1);
    expect(all[1]?.cwd).toBe('/tmp/demo/proj');

    const limited = await discoverPiSessions({ sessionsRoot: root, limit: 1 });
    expect(limited).toHaveLength(1);
    expect(limited[0]?.sessionId).toBe('sess-new');
  });

  it('目录不存在时返回空数组而不是抛错', async () => {
    const sessions = await discoverPiSessions({ sessionsRoot: '/definitely/not/here' });
    expect(sessions).toEqual([]);
  });

  it('无 session 头时回退到文件名与编码目录名', async () => {
    const root = await makeTmpDir();
    const dir = path.join(root, '--tmp-fallback-proj--');
    await mkdir(dir, { recursive: true });
    const file = path.join(dir, '2026-03-03T00-00-00-000Z_sess-fallback.jsonl');
    await writeFile(file, toJsonl([toolResultEntry('r1', null, 'c1', 'read', 'x')]), 'utf8');

    const sessions = await discoverPiSessions({ sessionsRoot: root });
    expect(sessions[0]?.sessionId).toBe('sess-fallback');
    expect(sessions[0]?.cwd).toBe('/tmp/fallback/proj');
  });

  it('跳过 subagent-artifacts 目录与 *_transcript.jsonl 产物，保留真实子代理 run-0/session.jsonl', async () => {
    const root = await makeTmpDir();
    const subagentArtifactsDir = path.join(root, 'subagent-artifacts');
    const upperArtifactsDir = path.join(root, 'Subagent-Artifacts');
    const projDir = path.join(root, '--tmp-real-proj--');
    const subagentRunDir = path.join(projDir, 'run-0');
    await mkdir(subagentArtifactsDir, { recursive: true });
    await mkdir(upperArtifactsDir, { recursive: true });
    await mkdir(subagentRunDir, { recursive: true });

    await writeFile(
      path.join(subagentArtifactsDir, '11111111-2222-3333-4444-555555555555_reviewer-local_0_transcript.jsonl'),
      toJsonl([assistantEntry('a1', null, [{ type: 'text', text: 'phantom transcript' }])]),
      'utf8',
    );
    await writeFile(
      path.join(upperArtifactsDir, 'nested.jsonl'),
      toJsonl([header({ id: 'sess-ignored-dir', cwd: '/tmp/ignored' })]),
      'utf8',
    );
    await writeFile(
      path.join(projDir, '2026-03-03T00-00-00-000Z_worker_0_transcript.jsonl'),
      toJsonl([assistantEntry('a2', null, [{ type: 'text', text: 'standalone transcript' }])]),
      'utf8',
    );

    const mainFile = path.join(projDir, '2026-03-03T00-00-00-000Z_sess-main-real.jsonl');
    await writeFile(
      mainFile,
      toJsonl([header({ id: 'sess-main-real', cwd: '/tmp/real/proj' }), userEntry('u1', null, 'hi')]),
      'utf8',
    );
    const subagentSessionFile = path.join(subagentRunDir, 'session.jsonl');
    await writeFile(
      subagentSessionFile,
      toJsonl([
        header({
          id: 'sess-subagent-run0',
          cwd: '/tmp/real/proj',
          parentSession: mainFile,
        }),
        userEntry('u1', null, 'subagent task'),
      ]),
      'utf8',
    );

    const sessions = await discoverPiSessions({ sessionsRoot: root });
    const ids = sessions.map((session) => session.sessionId).sort();
    expect(ids).toEqual(['sess-main-real', 'sess-subagent-run0']);
  });
});

// ============================================================================
// 5. NoOpDiagnoserAdapter（零模型确定性兜底）
// ============================================================================

function makeEpisode(overrides: Partial<Episode> = {}): Episode {
  return {
    id: 'ep-1',
    turnIndex: 2,
    phase: 'mutating',
    startedAt: 0,
    factIds: ['fact-1', 'fact-2'],
    actionCount: 5,
    toolsUsed: { edit: 3, read: 2 },
    evidenceLevel: 'unverified_mutation',
    touchedFiles: ['/work/proj/src/a.ts'],
    inspectedFiles: ['/work/proj/src/a.ts'],
    probeCount: 0,
    verifyPassCount: 0,
    verifyFailCount: 0,
    mutationCount: 3,
    ruleAlerts: [],
    ...overrides,
  };
}

function makeAlert(code: RuleAlertCode, overrides: Partial<RuleAlert> = {}): RuleAlert {
  return {
    id: `alert-${code}`,
    code,
    severity: 'alert',
    episodeId: 'ep-1',
    title: `标题-${code}`,
    detail: `细节-${code}`,
    factIds: ['fact-1', 'fact-9'],
    metricValue: 3,
    threshold: 3,
    detectedAt: 0,
    ...overrides,
  };
}

function makeRequest(overrides: Partial<L2DiagnosisRequest> = {}): L2DiagnosisRequest {
  const episode = overrides.episode ?? makeEpisode();
  return {
    sessionId: 'sess-noop',
    userPrompt: '修一下类型错误',
    episode,
    recentFacts: [],
    alerts: overrides.alerts ?? episode.ruleAlerts,
    reason: 'alert_review',
    ...overrides,
  };
}

describe('NoOpDiagnoserAdapter', () => {
  it('暴露固定名称，且结果恒为 degraded_offline', async () => {
    const diagnoser = new NoOpDiagnoserAdapter();
    expect(diagnoser.name).toBe('noop-deterministic');

    const annotation = await diagnoser.diagnose(makeRequest());
    expect(annotation.verificationStatus).toBe('degraded_offline');
    expect(annotation.targetEpisodeId).toBe('ep-1');
    expect(annotation.createdAt).toBeGreaterThan(0);
    expect(annotation.oneLineSummary.length).toBeGreaterThan(0);
  });

  it.each([
    ['unverified_mutation_streak', 'speculative_guessing', 'typecheck'],
    ['error_loop', 'stuck_loop', '同一个报错'],
    ['file_churn', 'speculative_guessing', '反复改写'],
    ['scope_drift', 'scope_drift', '收敛'],
    ['duplicate_read', 'speculative_guessing', '重复读取'],
  ] as const)('异常码 %s → verdict %s，附可复制药方', async (code, verdict, keyword) => {
    const alert = makeAlert(code, { metricValue: 5 });
    const diagnosis = new NoOpDiagnoserAdapter();
    const annotation = await diagnosis.diagnose(makeRequest({ alerts: [alert] }));

    expect(annotation.verdict).toBe(verdict);
    expect(annotation.steeringPrompt).toBeTruthy();
    expect(annotation.steeringPrompt).toContain(keyword);
    expect(annotation.steeringPrompt).toContain('5');
    expect(annotation.citedFactIds).toEqual(['fact-1', 'fact-9']);
    expect(annotation.confidence).toBe('medium');
  });

  it('多条异常时去重并按严重度优先，最多给两条药方，置信度升到 high', async () => {
    const alerts = [
      makeAlert('duplicate_read', { severity: 'watch', metricValue: 4 }),
      makeAlert('error_loop', { metricValue: 3 }),
      makeAlert('error_loop', { id: 'alert-error-loop-2', metricValue: 6 }),
    ];

    const annotation = await new NoOpDiagnoserAdapter().diagnose(makeRequest({ alerts }));

    expect(annotation.verdict).toBe('stuck_loop');
    expect(annotation.confidence).toBe('high');
    expect(annotation.steeringPrompt?.split('\n')).toHaveLength(2);
    expect(annotation.steeringPrompt).toContain('同一个报错');
    expect(annotation.citedFactIds).toEqual(['fact-1', 'fact-9']);
  });

  it('无异常且已有验证通过时判定 grounded_progress 且不给药方', async () => {
    const episode = makeEpisode({
      evidenceLevel: 'verified_pass',
      verifyPassCount: 2,
      phase: 'verifying',
    });

    const annotation = await new NoOpDiagnoserAdapter().diagnose(
      makeRequest({ episode, alerts: [] }),
    );

    expect(annotation.verdict).toBe('grounded_progress');
    expect(annotation.confidence).toBe('high');
    expect(annotation.steeringPrompt).toBeUndefined();
    expect(annotation.citedFactIds).toEqual(['fact-1', 'fact-2']);
    expect(annotation.oneLineSummary).toContain('运行时证据');
  });

  it('纯静态探索时给 uncertain + 只读探针药方，置信度 low', async () => {
    const episode = makeEpisode({
      evidenceLevel: 'static_only',
      phase: 'exploring',
      mutationCount: 0,
      actionCount: 2,
    });

    const annotation = await new NoOpDiagnoserAdapter().diagnose(
      makeRequest({ episode, alerts: [], reason: 'manual_request' }),
    );

    expect(annotation.verdict).toBe('uncertain');
    expect(annotation.confidence).toBe('low');
    expect(annotation.steeringPrompt).toContain('只读探针');
    expect(annotation.id).toBe('noop:sess-noop:ep-1');
  });

  it('无异常但处于无实证修改时给 speculative_guessing 与通用验证药方', async () => {
    const annotation = await new NoOpDiagnoserAdapter().diagnose(makeRequest({ alerts: [] }));

    expect(annotation.verdict).toBe('speculative_guessing');
    expect(annotation.steeringPrompt).toContain('验证命令');
    expect(annotation.oneLineSummary).toContain('无实证推进');
  });
});
