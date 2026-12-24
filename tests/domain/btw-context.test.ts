import { describe, expect, it } from 'vitest';

import {
  BTW_MAX_HISTORY_TURNS,
  BTW_MAX_PROMPT_CHARS,
  buildBtwContextPack,
  redactBtwSecrets,
  trimBtwHistory,
  type BtwEphemeralTurn,
  type RuleAlert,
  type SessionProjection,
  type TurnProjection,
  type WorkWave,
} from '../../src/domain/index.js';

// Construct synthetic secret fixtures dynamically so no literal token-like string sits in source.
const FAKE_ANTHROPIC = ['sk', 'ant', 'api03', 'abcdef123456'].join('-');
const FAKE_OPENAI = ['sk', '1234567890abcdef1234'].join('-');
const FAKE_GHP = ['ghp', '1234567890abcdef123456'].join('_');
const FAKE_GHO = ['gho', 'abcdef1234567890abcdef'].join('_');
const FAKE_GHPAT = ['github', 'pat', '11ABCDEF0123456789', 'xyz'].join('_');
const FAKE_SLACK = ['xoxb', '1234567890', 'abcdef'].join('-');
const FAKE_AWS = ['AKIA', 'IOSFODNN7EXAMPLE'].join('');
const FAKE_JWT = ['eyJhbGciOiJIUzI1NiJ9', 'payload', 'sig'].join('.');
const FAKE_PEM_HEAD = ['-----BEGIN', 'RSA PRIVATE', 'KEY-----'].join(' ');
const FAKE_PEM_TAIL = ['-----END', 'RSA PRIVATE', 'KEY-----'].join(' ');

function makeMinimalWave(overrides: Partial<WorkWave> = {}): WorkWave {
  return {
    id: 'wave-1',
    mode: 'single_turn',
    title: '',
    summary: '',
    userPrompt: '',
    agentTypes: ['codex'],
    startedAt: 1_700_000_000_000,
    isRunning: true,
    runningWorkerCount: 1,
    totalWorkerCount: 1,
    health: 'healthy',
    evidenceLevel: 'static_only',
    actionCount: 0,
    mutationCount: 0,
    verifyPassCount: 0,
    verifyFailCount: 0,
    touchedFiles: [],
    inspectedFiles: [],
    primarySessionId: 'sess-1',
    dominantPhase: 'exploring',
    microSteps: [],
    workers: [],
    ...overrides,
  };
}

function makeRichWave(overrides: Partial<WorkWave> = {}): WorkWave {
  return makeMinimalWave({
    title: '实现旁路问答领域上下文打包器',
    summary: '新增 btw-context.ts 与单元测试，已完成脱敏与预算裁剪。',
    decisionNote: '采用纯正则脱敏，不引入 Node I/O。',
    userPrompt: '请实现 buildBtwContextPack，并保证总长度 <= 8000 字符。',
    orchestratorAgentType: 'antigravity',
    agentTypes: ['antigravity', 'codex'],
    health: 'watch',
    evidenceLevel: 'verified_pass',
    actionCount: 18,
    mutationCount: 3,
    verifyPassCount: 2,
    verifyFailCount: 1,
    dominantPhase: 'verifying',
    touchedFiles: ['src/domain/btw-context.ts', 'src/domain/index.ts', 'src/domain/btw-context.ts'],
    inspectedFiles: ['src/domain/types.ts', 'docs/PRD_BTW_SIDE_ASK.md', 'src/domain/types.ts'],
    planSteps: [
      { title: '阅读契约文档', status: 'done' },
      { title: '实现 redactBtwSecrets', status: 'in_progress' },
      { title: '补充单元测试', status: 'pending' },
    ],
    checklistAudit: {
      highWaterTotal: 4,
      resolvedCount: 1,
      unresolvedCount: 3,
      unfinishedCount: 1,
      failedCount: 1,
      unconfirmedSkippedCount: 0,
      droppedCount: 1,
      waivedCount: 0,
      autoBlockCount: 0,
      isGateViolated: true,
      summary: '尚有 1 项遗漏、1 项失败未闭环',
      items: [
        {
          itemId: 'i1',
          title: '读取 PRD',
          rawStatus: 'done',
          confirmation: 'confirmed_done',
          firstSeenTurnIndex: 0,
          lastSeenTurnIndex: 0,
          firstSeenAt: 1,
          lastUpdatedAt: 2,
        },
        {
          itemId: 'i2',
          title: '补齐 PEM 私钥脱敏测试',
          rawStatus: 'dropped',
          confirmation: 'unconfirmed',
          droppedReason: 'removed_in_update',
          firstSeenTurnIndex: 0,
          lastSeenTurnIndex: 1,
          firstSeenAt: 1,
          lastUpdatedAt: 3,
        },
        {
          itemId: 'i3',
          title: '通过 vitest 单测',
          rawStatus: 'failed',
          confirmation: 'unconfirmed',
          firstSeenTurnIndex: 1,
          lastSeenTurnIndex: 1,
          firstSeenAt: 2,
          lastUpdatedAt: 4,
        },
      ],
    },
    activeGuardrail: {
      code: 'unverified_burst',
      severity: 'amber',
      proactiveBanner: false,
      reason: '连续修改 3 个文件尚未复跑全量类型检查',
      steeringPrompt: '请运行 npm run typecheck',
    },
    deliveryReceipt: {
      verdict: 'unverified_mutation',
      summary: '改 2 文件 · 末次改动后未跑编译/测试',
      mutatedSourceFiles: 2,
      uncoveredStacks: ['ts'],
      policyViolationCount: 1,
      sandboxBlocked: true,
    },
    historicalTrap: {
      fingerprint: 'fp-1',
      projectName: 'agentBuild',
      solvedAt: 1_700_000_000_000,
      cmdPrefix: 'npm run typecheck',
      errorSnippet: 'TS2307 cannot find module',
      fixSummary: 'ESM 相对导入需补 .js 扩展名',
      fixCommand: 'npm run typecheck',
      suggestionPrompt: '检查导入路径 .js 后缀',
      occurrenceCount: 3,
    },
    codeChanges: [
      {
        path: 'src/domain/btw-context.ts',
        addedLines: 320,
        removedLines: 0,
        symbols: ['redactBtwSecrets', 'trimBtwHistory', 'buildBtwContextPack'],
        editCount: 1,
      },
    ],
    microSteps: Array.from({ length: 15 }, (_, idx) => ({
      phase: idx % 3 === 0 ? 'exploring' : idx % 3 === 1 ? 'mutating' : 'verifying',
      actionCount: idx + 1,
      verifyPassCount: idx % 3 === 2 ? 1 : 0,
      verifyFailCount: 0,
      mutationCount: idx % 3 === 1 ? 1 : 0,
      probeCount: 0,
    })),
    ...overrides,
  });
}

function makeSession(alerts: readonly RuleAlert[] = [], turns: readonly TurnProjection[] = []): SessionProjection {
  return {
    sessionId: 'sess-session-override',
    agentType: 'claude',
    cwd: '/Users/dev/agentBuild',
    lifecycleState: 'executing_tool',
    health: 'watch',
    currentTurnPrompt: 'current prompt',
    episodes: [],
    turns,
    alerts,
    annotations: [],
    summary: {
      totalTurns: turns.length,
      totalFacts: 10,
      totalActions: 10,
      totalMutations: 2,
      totalVerifies: 2,
      verifyPassCount: 1,
      verifyFailCount: 1,
      probeCount: 0,
      errorCount: 1,
      compactionCount: 0,
      uniqueTouchedFiles: [],
      durationMs: 1000,
      unverifiedMutationsRemaining: 0,
    },
    pendingL2Triggers: [],
  };
}

describe('redactBtwSecrets', () => {
  it('redacts all required secret patterns and reports accurate count', () => {
    const sample = [
      `anthropic=${FAKE_ANTHROPIC}`,
      `openai=${FAKE_OPENAI}`,
      FAKE_GHP,
      FAKE_GHO,
      FAKE_GHPAT,
      `slack=${FAKE_SLACK}`,
      `aws=${FAKE_AWS}`,
      `Authorization: Bearer ${FAKE_JWT}`,
      'Cookie: sid=abc123; session=xyz789',
      'standalone Bearer secretToken12345',
      'password=super_secret_pw',
      'secret="top-secret-val"',
      'token=my_inline_tok',
      'api_key=rawkeyvalue123',
      'apikey=rawapikey456',
      'https://example.com/api?token=qtok1&api_key=qkey2&key=qkey3&secret=qsec4&password=qpw5&ok=1',
      `${FAKE_PEM_HEAD}\nSYNTHETIC_KEY_BODY\n${FAKE_PEM_TAIL}`,
    ].join('\n');

    const res = redactBtwSecrets(sample);

    expect(res.text).not.toContain(FAKE_ANTHROPIC);
    expect(res.text).not.toContain(FAKE_OPENAI);
    expect(res.text).not.toContain(FAKE_GHP);
    expect(res.text).not.toContain(FAKE_GHO);
    expect(res.text).not.toContain(FAKE_GHPAT);
    expect(res.text).not.toContain(FAKE_SLACK);
    expect(res.text).not.toContain(FAKE_AWS);
    expect(res.text).not.toContain('eyJhbGciOiJIUzI1NiJ9');
    expect(res.text).not.toContain('sid=abc123');
    expect(res.text).not.toContain('secretToken12345');
    expect(res.text).not.toContain('super_secret_pw');
    expect(res.text).not.toContain('top-secret-val');
    expect(res.text).not.toContain('my_inline_tok');
    expect(res.text).not.toContain('rawkeyvalue123');
    expect(res.text).not.toContain('rawapikey456');
    expect(res.text).not.toContain('qtok1');
    expect(res.text).not.toContain('qkey2');
    expect(res.text).not.toContain('qkey3');
    expect(res.text).not.toContain('qsec4');
    expect(res.text).not.toContain('qpw5');
    expect(res.text).not.toContain('SYNTHETIC_KEY_BODY');
    expect(res.text).toContain('&ok=1');
    expect(res.text).toContain('Authorization: [REDACTED]');
    expect(res.text).toContain('Cookie: [REDACTED]');
    expect(res.redactedCount).toBe(21);
  });

  it('does not double-count already-redacted text or empty values', () => {
    const first = redactBtwSecrets(`api_key=${FAKE_OPENAI}`);
    expect(first.text).toBe('api_key=[REDACTED]');
    expect(first.redactedCount).toBe(1);

    const second = redactBtwSecrets(first.text);
    expect(second.text).toBe('api_key=[REDACTED]');
    expect(second.redactedCount).toBe(0);

    const empty = redactBtwSecrets('password="" max_tokens=2000');
    expect(empty.redactedCount).toBe(0);
    expect(empty.text).toBe('password="" max_tokens=2000');
  });
});

describe('trimBtwHistory', () => {
  it('filters empty entries, trims text, and keeps latest maxTurns', () => {
    const history: BtwEphemeralTurn[] = [
      { question: '  q1  ', answer: '  a1  ', createdAt: 1, modelLabel: '  m1 ' },
      { question: '   ', answer: 'should drop', createdAt: 2 },
      { question: 'q2', answer: 'a2', createdAt: 3, modelLabel: '  ' },
      { question: 'q3', answer: '   ', createdAt: 4 },
      { question: 'q4', answer: 'a4', createdAt: 5 },
      { question: 'q5', answer: 'a5', createdAt: 6 },
    ];

    const trimmed = trimBtwHistory(history);
    expect(BTW_MAX_HISTORY_TURNS).toBe(3);
    expect(trimmed).toEqual([
      { question: 'q2', answer: 'a2', createdAt: 3 },
      { question: 'q4', answer: 'a4', createdAt: 5 },
      { question: 'q5', answer: 'a5', createdAt: 6 },
    ]);

    expect(trimBtwHistory(history, 2).map((t) => t.question)).toEqual(['q4', 'q5']);
    expect(trimBtwHistory(history, 0)).toEqual([]);
    expect(trimBtwHistory(undefined)).toEqual([]);
  });
});

describe('buildBtwContextPack', () => {
  it('enforces default <= 8000 char budget and preserves P0 under extreme input', () => {
    const huge = 'X'.repeat(5000);
    const wave = makeRichWave({
      title: `超长标题 ${huge}`,
      summary: `超长摘要 ${huge}`,
      decisionNote: `超长决策 ${huge}`,
      userPrompt: `超长任务 ${huge}`,
      touchedFiles: Array.from({ length: 40 }, (_, i) => `src/very/deep/path/module_${i}.ts`),
      inspectedFiles: Array.from({ length: 40 }, (_, i) => `docs/spec/file_${i}.md`),
    });
    const alerts: RuleAlert[] = Array.from({ length: 10 }, (_, i) => ({
      id: `a-${i}`,
      code: 'error_loop',
      severity: 'alert',
      episodeId: 'ep-1',
      title: `告警 ${i}`,
      detail: `详情 ${'D'.repeat(200)}`,
      factIds: [`f-${i}`],
      metricValue: i + 1,
      threshold: 2,
      detectedAt: i,
    }));
    const turns: TurnProjection[] = Array.from({ length: 8 }, (_, i) => ({
      id: `t-${i}`,
      turnIndex: i,
      userPrompt: `轮次请求 ${i} ${'U'.repeat(200)}`,
      startedAt: i,
      isRunning: i === 7,
      dominantPhase: 'mutating',
      evidenceLevel: 'unverified_mutation',
      microSteps: [],
      episodeIds: [],
      representativeEpisodeId: `ep-${i}`,
      actionCount: 5,
      mutationCount: 2,
      verifyPassCount: 0,
      verifyFailCount: 1,
      probeCount: 0,
      toolsUsed: {},
      touchedFiles: [],
      inspectedFiles: [],
      activeAlertCount: 1,
      contentHash: `hash-${i}`,
      assistantSummary: `摘要 ${i} ${'A'.repeat(200)}`,
      lastErrorMessage: i === 7 ? `Error: BOOM ${'E'.repeat(200)}` : undefined,
    }));

    const pack = buildBtwContextPack({
      wave,
      session: makeSession(alerts, turns),
      question: '现在卡在哪一步？',
      history: [
        { question: 'h1', answer: 'a1', createdAt: 1 },
        { question: 'h2', answer: 'a2', createdAt: 2 },
        { question: 'h3', answer: 'a3', createdAt: 3 },
        { question: 'h4', answer: 'a4', createdAt: 4 },
      ],
      repoStatSnippet: 'M'.repeat(2500),
    });

    expect(BTW_MAX_PROMPT_CHARS).toBe(8000);
    expect(pack.estimatedChars).toBe(pack.userPrompt.length);
    expect(pack.userPrompt.length).toBeLessThanOrEqual(BTW_MAX_PROMPT_CHARS);
    expect(pack.truncated).toBe(true);
    expect(pack.userPrompt).toContain('现在卡在哪一步？');
    expect(pack.includedSections).toContain('wave_summary');
    expect(pack.includedSections).toContain('question');
    expect(pack.userPrompt).not.toContain('h1');
    expect(pack.userPrompt).toContain('h4');
  });

  it('drops lower-priority sections before P0 when maxChars is tight', () => {
    const pack = buildBtwContextPack({
      wave: makeRichWave(),
      session: makeSession([
        {
          id: 'a-1',
          code: 'error_loop',
          severity: 'alert',
          episodeId: 'ep-1',
          title: '重复报错',
          detail: 'tsc failed twice',
          factIds: ['f-1'],
          metricValue: 2,
          threshold: 2,
          detectedAt: 1,
        },
      ]),
      question: '漏了哪些清单项？',
      repoStatSnippet: 'diff --stat snippet',
      maxChars: 520,
    });

    expect(pack.userPrompt.length).toBeLessThanOrEqual(520);
    expect(pack.truncated).toBe(true);
    expect(pack.userPrompt).toContain('漏了哪些清单项？');
    expect(pack.includedSections).toContain('wave_summary');
    expect(pack.includedSections).toContain('question');
    expect(pack.includedSections).not.toContain('repo_stat');
  });

  it('includes checklist leaked/dropped items, alerts, guardrail, delivery receipt, trap, and deduped files', () => {
    const alerts: RuleAlert[] = Array.from({ length: 8 }, (_, i) => ({
      id: `a-${i}`,
      code: i === 7 ? 'scope_drift' : 'duplicate_read',
      severity: i === 7 ? 'alert' : 'watch',
      episodeId: 'ep-1',
      title: `告警#${i}`,
      detail: `detail-${i}`,
      factIds: [`f-${i}`],
      metricValue: i,
      threshold: 2,
      detectedAt: i,
    }));

    const pack = buildBtwContextPack({
      wave: makeRichWave(),
      session: makeSession(alerts),
      question: '清单和告警什么情况？',
      repoStatSnippet: ' src/domain/btw-context.ts | 320 +++\n 1 file changed',
    });

    expect(pack.waveId).toBe('wave-1');
    expect(pack.sessionId).toBe('sess-session-override');
    expect(pack.agentType).toBe('claude');
    expect(pack.systemPrompt).toContain('没有任何工具权限');
    expect(pack.systemPrompt).toContain('当前监控摘要中未包含该细节，无法确认');

    expect(pack.userPrompt).toContain('补齐 PEM 私钥脱敏测试');
    expect(pack.userPrompt).toContain('dropped');
    expect(pack.userPrompt).toContain('通过 vitest 单测');
    expect(pack.userPrompt).toContain('failed');

    expect(pack.userPrompt).not.toContain('告警#0');
    expect(pack.userPrompt).not.toContain('告警#1');
    expect(pack.userPrompt).toContain('告警#7');
    expect(pack.userPrompt).toContain('scope_drift');

    expect(pack.userPrompt).toContain('unverified_burst');
    expect(pack.userPrompt).toContain('unverified_mutation');
    expect(pack.userPrompt).toContain('TS2307 cannot find module');
    expect(pack.userPrompt).toContain('(+320/-0)');
    expect(pack.userPrompt).toContain('1 file changed');

    expect(pack.userPrompt).toContain('已修改文件(2)：src/domain/btw-context.ts, src/domain/index.ts');
    expect(pack.userPrompt).toContain('已检阅文件(2)：src/domain/types.ts, docs/PRD_BTW_SIDE_ASK.md');

    expect(pack.includedSections).toEqual([
      'wave_summary',
      'checklist_and_alerts',
      'files',
      'recent_turns',
      'repo_stat',
      'question',
    ]);
  });

  it('redacts secrets across wave fields, question, and fallbackPrompt without leaking', () => {
    const pack = buildBtwContextPack({
      wave: makeMinimalWave({
        isRunning: false,
        title: `调试 API key=${FAKE_OPENAI}`,
        summary: 'Authorization: Bearer mySecretJwtToken',
        stopAttribution: {
          kind: 'llm_api_error',
          blame: 'llm',
          severity: 'red',
          label: 'API 报错',
          reason: `failed with ${FAKE_SLACK}`,
        },
      }),
      question: '这个 token=super_private_token 有问题吗？',
      repoStatSnippet: 'https://api.example.com/v1?api_key=urlSecretKey99',
    });

    expect(pack.redactedCount).toBeGreaterThanOrEqual(5);
    expect(pack.statusSummary).toContain('API 报错');
    expect(pack.userPrompt).not.toContain(FAKE_OPENAI);
    expect(pack.userPrompt).not.toContain('mySecretJwtToken');
    expect(pack.userPrompt).not.toContain(FAKE_SLACK);
    expect(pack.userPrompt).not.toContain('super_private_token');
    expect(pack.userPrompt).not.toContain('urlSecretKey99');
    expect(pack.fallbackPrompt).toContain(pack.userPrompt);
    expect(pack.fallbackPrompt).not.toContain(FAKE_OPENAI);
    expect(pack.fallbackPrompt).not.toContain('super_private_token');
  });

  it('handles empty/minimal wave safely and produces complete fallbackPrompt', () => {
    const pack = buildBtwContextPack({
      wave: makeMinimalWave(),
      question: '这个波次现在在干嘛？',
    });

    expect(pack.waveId).toBe('wave-1');
    expect(pack.sessionId).toBe('sess-1');
    expect(pack.agentType).toBe('codex');
    expect(pack.redactedCount).toBe(0);
    expect(pack.truncated).toBe(false);
    expect(pack.includedSections).toEqual(['wave_summary', 'question']);
    expect(pack.userPrompt).toContain('（无标题）');
    expect(pack.userPrompt).toContain('（无摘要）');
    expect(pack.userPrompt).toContain('这个波次现在在干嘛？');
    expect(pack.fallbackPrompt).toContain('只读助手');
    expect(pack.fallbackPrompt).toContain(pack.userPrompt);
  });
});
