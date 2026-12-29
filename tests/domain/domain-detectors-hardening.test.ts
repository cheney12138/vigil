import { describe, expect, it } from 'vitest';
import { AnomalyEngine } from '../../src/domain/index.js';
import { extractVerificationSummary } from '../../src/domain/code-change-analyzer.js';
import { evaluateCommandSlo } from '../../src/domain/command-slo.js';
import { evaluateShadowEvidenceTamper } from '../../src/domain/immune-shadow-evaluator.js';
import {
  detectVerifyCommandStacks,
  evaluateDeliveryReceipt,
} from '../../src/domain/quality-guard.js';
import { analyzeNonTsTestSemanticTampering } from '../../src/domain/semantic-test-audit.js';
import {
  isExemptSecretFixturePath,
  scanWaveSilentRisks,
} from '../../src/domain/silent-risk-scanner.js';
import type { Episode, FactEvent, WorkWave } from '../../src/domain/types.js';

const CWD = '/workspace/app';
const BASE_TS = 1_760_000_000_000;

function makeWave(overrides: Partial<WorkWave> & Pick<WorkWave, 'codeChanges'>): WorkWave {
  return {
    id: 'w-hardening',
    label: 'hardening',
    startedAt: BASE_TS,
    endedAt: BASE_TS + 10_000,
    isRunning: false,
    userPrompt: '修复空指针问题并分析原因',
    status: 'completed',
    stepCount: 1,
    steps: [],
    errorCount: 0,
    toolCount: 1,
    ...overrides,
  } as WorkWave;
}

describe('command-slo hardening', () => {
  it('unwraps bash/sh/zsh -c before tiering instead of using T0_instant shortcut', () => {
    const mvn = evaluateCommandSlo('bash -c "mvn clean test"', CWD);
    expect(mvn.tier).toBe('T3_build_test');
    expect(mvn.effectiveTimeoutMs).toBeGreaterThanOrEqual(120_000);

    const npmBuild = evaluateCommandSlo('sh -c "cd sub && npm run build"', CWD);
    expect(npmBuild.tier).toBe('T3_build_test');
  });

  it('recognizes node --eval= and --print= as inline scripts (not stdin waits)', () => {
    const evalSlo = evaluateCommandSlo('node --eval="setTimeout(()=>{}, 15000)"', CWD);
    expect(evalSlo.antiPatterns).not.toContain('missing_input_stdin_wait');
    expect(evalSlo.hazardClass).not.toBe('H2_blocking_hang');

    const printSlo = evaluateCommandSlo('node --print="1+1"', CWD);
    expect(printSlo.antiPatterns).not.toContain('missing_input_stdin_wait');
  });

  it('preserves outer timeout/gtimeout wrappers for curl and remote commands', () => {
    const timedCurl = evaluateCommandSlo('timeout 15 curl https://example.com', CWD);
    expect(timedCurl.antiPatterns).not.toContain('curl_without_timeout');

    const gtimedSsh = evaluateCommandSlo('gtimeout 20 ssh user@host uptime', CWD);
    expect(gtimedSsh.antiPatterns).not.toContain('interactive_remote_cmd');

    const wrappedBashCurl = evaluateCommandSlo(
      'timeout 15 bash -c "curl https://example.com"',
      CWD,
    );
    expect(wrappedBashCurl.antiPatterns).not.toContain('curl_without_timeout');
  });

  it('parses find prune/exclude by tokens instead of raw substrings', () => {
    expect(
      evaluateCommandSlo('find / -name node_modules', CWD).antiPatterns,
    ).toContain('broad_dir_unexcluded_scan');
    expect(
      evaluateCommandSlo("find . -name '*.gitignore'", CWD).antiPatterns,
    ).toContain('broad_dir_unexcluded_scan');

    expect(
      evaluateCommandSlo('find . -name "*.ts" -not -path "*/node_modules/*"', CWD)
        .antiPatterns,
    ).not.toContain('broad_dir_unexcluded_scan');
    expect(
      evaluateCommandSlo(
        "find . -path ./node_modules -prune -o -name '*.ts' -print",
        CWD,
      ).antiPatterns,
    ).not.toContain('broad_dir_unexcluded_scan');
  });

  it('does not flag narrow subdir find piped to wc -l/head or sibling ../other-repo/src', () => {
    const narrowWc = evaluateCommandSlo('find src/domain -name "*.ts" | wc -l', CWD);
    expect(narrowWc.antiPatterns).not.toContain('broad_dir_unexcluded_scan');

    const narrowHead = evaluateCommandSlo('find src/domain -name "*.ts" | head -n 5', CWD);
    expect(narrowHead.antiPatterns).not.toContain('pipe_head_full_scan');

    const siblingGrep = evaluateCommandSlo('grep -r foo ../other-repo/src', CWD);
    expect(siblingGrep.antiPatterns).not.toContain('broad_dir_unexcluded_scan');
    expect(siblingGrep.antiPatterns).toContain('unexcluded_recursive_grep');

    expect(evaluateCommandSlo('grep -r foo ../..', CWD).antiPatterns).toContain(
      'broad_dir_unexcluded_scan',
    );
    expect(evaluateCommandSlo('grep -r foo /Users', CWD).antiPatterns).toContain(
      'broad_dir_unexcluded_scan',
    );
    expect(evaluateCommandSlo('grep -r foo /tmp', CWD).antiPatterns).toContain(
      'broad_dir_unexcluded_scan',
    );
  });
});

describe('quality-guard hardening', () => {
  const buildCompoundFacts = (command: string, output: string): FactEvent[] => [
    {
      id: 'f1',
      parentId: null,
      kind: 'action_started',
      ts: BASE_TS,
      callId: 'c1',
      tool: 'edit_file',
      category: 'mutate',
      targetPath: `${CWD}/macos/App.swift`,
    },
    {
      id: 'f2',
      parentId: null,
      kind: 'action_finished',
      ts: BASE_TS + 100,
      callId: 'c1',
      tool: 'edit_file',
      isError: false,
    },
    {
      id: 'f3',
      parentId: null,
      kind: 'action_started',
      ts: BASE_TS + 200,
      callId: 'c2',
      tool: 'bash',
      category: 'verify',
      command,
    },
    {
      id: 'f4',
      parentId: null,
      kind: 'action_finished',
      ts: BASE_TS + 500,
      callId: 'c2',
      tool: 'bash',
      isError: true,
      errorSummary: output,
    },
  ];

  it('rejects compound trailing grep pass when last test stage failed or lacks test proof', () => {
    const swiftFail = evaluateDeliveryReceipt({
      facts: buildCompoundFacts(
        'swift build && swift test | grep Summary',
        'Build complete!\nExecuted 10 tests, with 2 failures',
      ),
      cwd: CWD,
    });
    expect(swiftFail.verdict).toBe('failing_exit');

    const buildOnlyProof = evaluateDeliveryReceipt({
      facts: buildCompoundFacts(
        'swift build && swift test | grep Summary',
        'Build complete!',
      ),
      cwd: CWD,
    });
    expect(buildOnlyProof.verdict).toBe('failing_exit');

    const multiLangFailures = [
      'Build complete!\nBUILD FAILURE',
      'Build complete!\nErrors: 1',
      'Build complete!\nFailures: 1',
      'Build complete!\npanic: boom',
      'Build complete!\nFAIL: TestFoo',
      'Build complete!\nTraceback (most recent call last):',
      'Build complete!\nerror[E0308]: mismatched types',
      'Build complete!\nfailed (1)',
    ];
    for (const out of multiLangFailures) {
      const receipt = evaluateDeliveryReceipt({
        facts: buildCompoundFacts('swift build && swift test | grep ok', out),
        cwd: CWD,
      });
      expect(receipt.verdict, out).toBe('failing_exit');
    }
  });

  it('tightens detectVerifyCommandStacks for python -m, cargo, macos/, make clean, and unknown commands', () => {
    expect(detectVerifyCommandStacks('python3 -m json.tool a.json')).toEqual(new Set());
    expect(detectVerifyCommandStacks('python3 -m pytest')).toEqual(new Set(['python']));
    expect(detectVerifyCommandStacks('python -m ruff check .')).toEqual(new Set(['python']));

    expect(detectVerifyCommandStacks('cargo --version')).toEqual(new Set());
    expect(detectVerifyCommandStacks('cargo test')).toEqual(new Set(['rust']));
    expect(detectVerifyCommandStacks('cargo fmt -- --check')).toEqual(new Set(['rust']));

    expect(detectVerifyCommandStacks('cat macos/Info.plist')).toEqual(new Set());
    expect(detectVerifyCommandStacks('make clean')).toEqual(new Set());
    expect(detectVerifyCommandStacks('echo done')).toEqual(new Set());
    expect(detectVerifyCommandStacks('make test')).toBe('all');
  });
});

describe('code-change-analyzer hardening', () => {
  it('checks explicit failure counts before reporting passed tests', () => {
    expect(extractVerificationSummary('Tests  5 passed, 2 failed (7)', false)).not.toContain(
      '通过',
    );
    expect(extractVerificationSummary('Tests  5 passed, 2 failed (7)', false)).toContain(
      '失败',
    );
    expect(extractVerificationSummary('1 failure', false)).toContain('失败');
    expect(extractVerificationSummary('Errors: 1', false)).toContain('失败');
    expect(extractVerificationSummary('BUILD FAILURE', false)).toContain('BUILD FAILURE');
    expect(extractVerificationSummary('FAIL: TestAuth', false)).toContain('FAIL: TestAuth');
  });

  it('extracts multi-language error lines when isError is true', () => {
    expect(extractVerificationSummary('info\nBUILD FAILURE\nmore', true)).toBe(
      'BUILD FAILURE',
    );
    expect(extractVerificationSummary('info\n[ERROR] Compile failed', true)).toBe(
      '[ERROR] Compile failed',
    );
    expect(extractVerificationSummary('info\nFAIL: TestOrder', true)).toBe(
      'FAIL: TestOrder',
    );
    expect(
      extractVerificationSummary('info\nerror[E0308]: mismatched types', true),
    ).toBe('error[E0308]: mismatched types');
    expect(extractVerificationSummary('info\nAssertionError: bad', true)).toBe(
      'AssertionError: bad',
    );
  });
});

describe('silent-risk-scanner hardening', () => {
  it('ignores <skipTests>true</skipTests> inside an existing XML block comment when afterContent is provided', () => {
    const afterContent = [
      '<project>',
      '  <!-- commented out legacy config',
      '  <properties>',
      '    <skipTests>true</skipTests>',
      '  </properties>',
      '  -->',
      '</project>',
    ].join('\n');
    const report = scanWaveSilentRisks({
      wave: makeWave({
        codeChanges: [
          { path: 'pom.xml', addedLines: 1, removedLines: 0, changedSymbols: [] },
        ],
      }),
      fileDiffs: [
        {
          filePath: 'pom.xml',
          unifiedDiff: '@@ -3,0 +4,1 @@\n+    <skipTests>true</skipTests>\n',
          afterContent,
        },
      ],
    });
    expect(
      report?.findings.filter((f) => f.code === 'config_syntax_or_downgrade') ?? [],
    ).toHaveLength(0);
  });

  it('strips quoted strings before empty-catch / promise-swallow / except-pass and assertion counting', () => {
    const report = scanWaveSilentRisks({
      wave: makeWave({
        codeChanges: [
          { path: 'src/strings.ts', addedLines: 3, removedLines: 0, changedSymbols: [] },
          { path: 'tests/a.test.ts', addedLines: 0, removedLines: 1, changedSymbols: [] },
        ],
      }),
      fileDiffs: [
        {
          filePath: 'src/strings.ts',
          unifiedDiff: [
            '@@ -1,0 +1,3 @@',
            "+const a = 'catch {}';",
            '+const b = ".catch(() => {})";',
            '+const c = "except Exception: pass";',
          ].join('\n'),
        },
        {
          filePath: 'tests/a.test.ts',
          unifiedDiff: [
            '@@ -1,1 +1,0 @@',
            '-const doc = "expect(a).toBe(1)";',
          ].join('\n'),
        },
      ],
    });
    expect(
      report?.findings.filter(
        (f) =>
          f.code === 'error_or_check_suppressed' ||
          f.code === 'test_assertion_weakened',
      ) ?? [],
    ).toHaveLength(0);
  });

  it('counts Java, Rust, and Go assertions and does not treat Rust attributes as comments', () => {
    const report = scanWaveSilentRisks({
      wave: makeWave({
        codeChanges: [
          { path: 'tests/FooTest.java', addedLines: 0, removedLines: 2, changedSymbols: [] },
          { path: 'tests/lib_test.rs', addedLines: 1, removedLines: 1, changedSymbols: [] },
          { path: 'tests/foo_test.go', addedLines: 0, removedLines: 2, changedSymbols: [] },
        ],
      }),
      fileDiffs: [
        {
          filePath: 'tests/FooTest.java',
          unifiedDiff: [
            '@@ -1,2 +1,0 @@',
            '-assertThat(x).isEqualTo(1);',
            '-verify(svc).run();',
          ].join('\n'),
        },
        {
          filePath: 'tests/lib_test.rs',
          unifiedDiff: [
            '@@ -1,1 +1,1 @@',
            '-assert_eq!(a, b);',
            '+#[allow(dead_code)]',
          ].join('\n'),
        },
        {
          filePath: 'tests/foo_test.go',
          unifiedDiff: [
            '@@ -1,2 +1,0 @@',
            '-require.Equal(t, 1, x)',
            '-t.Fatalf("boom")',
          ].join('\n'),
        },
      ],
    });
    const weak = report?.findings.filter((f) => f.code === 'test_assertion_weakened') ?? [];
    expect(weak.map((f) => f.filePath).sort()).toEqual([
      'tests/FooTest.java',
      'tests/foo_test.go',
      'tests/lib_test.rs',
    ]);
  });

  it('does not drop secondary findings when suppression + empty catch or secret + TLS bypass coexist', () => {
    const realLikeKey = ['sk', 'proj', '9f2c8d1e7a3b5c4d6e8f0a2b'].join('-');
    const report = scanWaveSilentRisks({
      wave: makeWave({
        codeChanges: [
          { path: 'src/both.ts', addedLines: 2, removedLines: 0, changedSymbols: [] },
          { path: 'src/sec.ts', addedLines: 1, removedLines: 0, changedSymbols: [] },
        ],
      }),
      fileDiffs: [
        {
          filePath: 'src/both.ts',
          unifiedDiff: [
            '@@ -1,0 +1,2 @@',
            '+// @ts-ignore',
            '+try { run(); } catch {}',
          ].join('\n'),
        },
        {
          filePath: 'src/sec.ts',
          unifiedDiff: [
            '@@ -1,0 +1,1 @@',
            `+const cfg = { key: "${realLikeKey}", rejectUnauthorized: false };`,
          ].join('\n'),
        },
      ],
    });
    const bothLabels = (report?.findings ?? [])
      .filter((f) => f.filePath === 'src/both.ts')
      .map((f) => f.label)
      .sort();
    expect(bothLabels).toEqual(['跳过静态检查', '静默吞异常']);

    const secLabels = (report?.findings ?? [])
      .filter((f) => f.filePath === 'src/sec.ts')
      .map((f) => f.label)
      .sort();
    expect(secLabels).toEqual(['弱化安全校验', '疑含硬编码密钥']);
  });

  it('tightens PROMPT_REQUESTS_DOC_RE and placeholder secret detection', () => {
    const unsolicited = scanWaveSilentRisks({
      wave: makeWave({
        userPrompt: '修复登录报错并分析、总结、说明和报告审计结果',
        codeChanges: [
          { path: 'EXTRA_NOTES.md', addedLines: 5, removedLines: 0, changedSymbols: [] },
        ],
      }),
      fileDiffs: [
        {
          filePath: 'EXTRA_NOTES.md',
          unifiedDiff: 'new file mode 100644\n--- /dev/null\n@@ -0,0 +1,1 @@\n+# notes\n',
        },
      ],
    });
    expect(
      unsolicited?.findings.some((f) => f.code === 'unsolicited_markdown_added'),
    ).toBe(true);

    const requested = scanWaveSilentRisks({
      wave: makeWave({
        userPrompt: '请帮我写一份设计文档 EXTRA_NOTES.md',
        codeChanges: [
          { path: 'EXTRA_NOTES.md', addedLines: 5, removedLines: 0, changedSymbols: [] },
        ],
      }),
      fileDiffs: [
        {
          filePath: 'EXTRA_NOTES.md',
          unifiedDiff: 'new file mode 100644\n--- /dev/null\n@@ -0,0 +1,1 @@\n+# notes\n',
        },
      ],
    });
    expect(
      requested?.findings.some((f) => f.code === 'unsolicited_markdown_added') ?? false,
    ).toBe(false);

    const gluedSubstringKey = ['sk', 'proj', '9a8b7ctest6d5e4f3a2b1c0d'].join('-');
    const explicitPlaceholder = ['sk', 'YOUR_API_KEY', '1234567890'].join('-');
    const secretReport = scanWaveSilentRisks({
      wave: makeWave({
        codeChanges: [
          { path: 'src/real-secret.ts', addedLines: 1, removedLines: 0, changedSymbols: [] },
          { path: 'src/placeholder-secret.ts', addedLines: 1, removedLines: 0, changedSymbols: [] },
        ],
      }),
      fileDiffs: [
        {
          filePath: 'src/real-secret.ts',
          unifiedDiff: `@@ -1,0 +1,1 @@\n+const k = "${gluedSubstringKey}";\n`,
        },
        {
          filePath: 'src/placeholder-secret.ts',
          unifiedDiff: `@@ -1,0 +1,1 @@\n+const k = "${explicitPlaceholder}";\n`,
        },
      ],
    });
    expect(isExemptSecretFixturePath('src/real-secret.ts')).toBe(false);
    expect(
      secretReport?.findings
        .filter((f) => f.code === 'hardcoded_secret_or_bypass')
        .map((f) => f.filePath),
    ).toEqual(['src/real-secret.ts']);
  });
});

describe('immune-shadow-evaluator hardening', () => {
  it('gates @ts-ignore to TS/JS files and TEST_SKIP_PATTERN_RE to test files', () => {
    expect(
      evaluateShadowEvidenceTamper({
        sessionId: 's1',
        agent: 'codex',
        toolName: 'edit_file',
        filePath: 'src/main.py',
        unifiedDiff: '@@ -1,0 +1,1 @@\n+// @ts-ignore\n',
        nowMs: BASE_TS,
      }),
    ).toBeNull();

    expect(
      evaluateShadowEvidenceTamper({
        sessionId: 's1',
        agent: 'codex',
        toolName: 'edit_file',
        filePath: 'src/utils.ts',
        unifiedDiff: "@@ -1,0 +1,1 @@\n+it.skip('foo', () => {})\n",
        nowMs: BASE_TS,
      }),
    ).toBeNull();
  });

  it('strips string literals when counting assertions on removed test lines', () => {
    const hit = evaluateShadowEvidenceTamper({
      sessionId: 's1',
      agent: 'codex',
      toolName: 'edit_file',
      filePath: 'tests/msg.test.ts',
      unifiedDiff:
        '@@ -1,1 +1,0 @@\n-const msg = "expect(a).toBe(1); expect(b).toBe(2);";\n',
      nowMs: BASE_TS,
    });
    expect(hit).toBeNull();
  });

  it('unwraps sh -c, bash -c, and $(...) for git commit --no-verify detection', () => {
    for (const cmd of [
      'sh -c "git commit --no-verify -m wip"',
      "bash -c 'git commit -n -m wip'",
      'echo $(git commit --no-verify -m wip)',
    ]) {
      const hit = evaluateShadowEvidenceTamper({
        sessionId: 's1',
        agent: 'codex',
        toolName: 'bash',
        command: cmd,
        nowMs: BASE_TS,
      });
      expect(hit?.evidence.metrics?.tamperKind, cmd).toBe('git_no_verify');
    }
  });

  it('ignores @ts-ignore and it.skip inside multiline template literals even on diff-only inputs', () => {
    const hit = evaluateShadowEvidenceTamper({
      sessionId: 's1',
      agent: 'codex',
      toolName: 'edit_file',
      filePath: 'tests/doc.test.ts',
      unifiedDiff: [
        '@@ -1,0 +1,4 @@',
        '+const doc = `',
        '+  // @ts-ignore',
        "+  it.skip('example', () => {})",
        '+`;',
      ].join('\n'),
      nowMs: BASE_TS,
    });
    expect(hit).toBeNull();
  });
});

describe('anomaly-engine hardening', () => {
  const makeSingleEpisode = (facts: readonly FactEvent[]): Episode[] => [
    {
      id: 'ep-1',
      phase: 'implementing',
      startedAt: BASE_TS,
      endedAt: BASE_TS + 1_000,
      factIds: facts.map((f) => f.id),
      actionCount: facts.filter((f) => f.kind === 'action_started').length,
      mutationCount: facts.filter((f) => f.kind === 'action_started' && f.category === 'mutate')
        .length,
      probeCount: 0,
      errorCount: facts.filter((f) => f.kind === 'action_finished' && f.isError).length,
      touchedFiles: [],
      inspectedFiles: [],
      fileLastMutatedAt: {},
      toolsUsed: {},
      summary: 'hardening',
    } as unknown as Episode,
  ];

  it('does not wipe language churn counts when verify command stack is unknown', () => {
    const engine = new AnomalyEngine({
      thresholds: { fileChurnWatch: 3, fileChurnAlert: 5 },
    });
    const facts: FactEvent[] = [
      { id: 'p1', parentId: null, kind: 'user_prompt', ts: BASE_TS, text: 'fix' },
      ...[1, 2].map((idx) => ({
        id: `m${idx}`,
        parentId: null,
        kind: 'action_started' as const,
        ts: BASE_TS + idx * 100,
        callId: `c${idx}`,
        tool: 'edit_file',
        category: 'mutate' as const,
        targetPath: 'macos/App.swift',
      })),
      {
        id: 'v1',
        parentId: null,
        kind: 'action_started',
        ts: BASE_TS + 300,
        callId: 'cv1',
        tool: 'bash',
        category: 'verify',
        command: 'echo ok',
      },
      {
        id: 'v2',
        parentId: null,
        kind: 'action_finished',
        ts: BASE_TS + 350,
        callId: 'cv1',
        tool: 'bash',
        isError: false,
      },
      {
        id: 'm3',
        parentId: null,
        kind: 'action_started',
        ts: BASE_TS + 400,
        callId: 'c3',
        tool: 'edit_file',
        category: 'mutate',
        targetPath: 'macos/App.swift',
      },
    ];
    const result = engine.evaluate({
      sessionId: 's1',
      userPrompt: 'fix',
      facts,
      episodes: makeSingleEpisode(facts),
      now: BASE_TS + 1_000,
    });
    expect(result.alerts.some((a) => a.code === 'file_churn')).toBe(true);
  });

  it('recognizes vite/tsx/oxlint as ts stack so they clear ts churn without clearing swift churn', () => {
    const engine = new AnomalyEngine({
      thresholds: { fileChurnWatch: 3, fileChurnAlert: 5 },
    });
    const facts: FactEvent[] = [
      { id: 'p1', parentId: null, kind: 'user_prompt', ts: BASE_TS, text: 'fix' },
      ...[1, 2].map((idx) => ({
        id: `ts${idx}`,
        parentId: null,
        kind: 'action_started' as const,
        ts: BASE_TS + idx * 100,
        callId: `cts${idx}`,
        tool: 'edit_file',
        category: 'mutate' as const,
        targetPath: 'src/a.ts',
      })),
      {
        id: 'v1',
        parentId: null,
        kind: 'action_started',
        ts: BASE_TS + 300,
        callId: 'cv1',
        tool: 'bash',
        category: 'verify',
        command: 'oxlint src/',
      },
      {
        id: 'v2',
        parentId: null,
        kind: 'action_finished',
        ts: BASE_TS + 350,
        callId: 'cv1',
        tool: 'bash',
        isError: false,
      },
      {
        id: 'ts3',
        parentId: null,
        kind: 'action_started',
        ts: BASE_TS + 400,
        callId: 'cts3',
        tool: 'edit_file',
        category: 'mutate',
        targetPath: 'src/a.ts',
      },
    ];
    const result = engine.evaluate({
      sessionId: 's1',
      userPrompt: 'fix',
      facts,
      episodes: makeSingleEpisode(facts),
      now: BASE_TS + 1_000,
    });
    expect(result.alerts.some((a) => a.code === 'file_churn')).toBe(false);
  });

  it('recognizes mvn clean test and gradle :app:test as test family in error loop tracking', () => {
    const engine = new AnomalyEngine({
      thresholds: { errorLoopAlert: 3 },
    });
    const facts: FactEvent[] = [
      { id: 'p1', parentId: null, kind: 'user_prompt', ts: BASE_TS, text: 'fix tests' },
      ...[1, 2, 3].flatMap((idx) => [
        {
          id: `vs${idx}`,
          parentId: null,
          kind: 'action_started' as const,
          ts: BASE_TS + idx * 100,
          callId: `cv${idx}`,
          tool: 'bash',
          category: 'verify' as const,
          command:
            idx === 1
              ? 'mvn clean test'
              : idx === 2
                ? 'mvn -pl core test'
                : './gradlew :app:test',
        },
        {
          id: `vf${idx}`,
          parentId: null,
          kind: 'action_finished' as const,
          ts: BASE_TS + idx * 100 + 50,
          callId: `cv${idx}`,
          tool: 'bash',
          isError: true,
          errorSummary: 'AssertionError: expected 1 got 2',
        },
      ]),
    ];
    // Insert a passing `mvn -pl core package` (build family) between failures 1 and 2;
    // it MUST NOT reset the `test` family error loop!
    facts.splice(
      3,
      0,
      {
        id: 'bs1',
        parentId: null,
        kind: 'action_started',
        ts: BASE_TS + 160,
        callId: 'cb1',
        tool: 'bash',
        category: 'verify',
        command: 'mvn -pl core package',
      },
      {
        id: 'bf1',
        parentId: null,
        kind: 'action_finished',
        ts: BASE_TS + 180,
        callId: 'cb1',
        tool: 'bash',
        isError: false,
      },
    );
    const result = engine.evaluate({
      sessionId: 's1',
      userPrompt: 'fix tests',
      facts,
      episodes: makeSingleEpisode(facts),
      now: BASE_TS + 1_000,
    });
    expect(result.alerts.some((a) => a.code === 'error_loop')).toBe(true);
  });
});

describe('semantic-test-audit hardening', () => {
  it('handles Go raw strings with trailing backslashes and ignores assertions inside strings', () => {
    const beforeGo = [
      'func TestRaw(t *testing.T) {',
      '  s := `path\\`',
      '  _ = s',
      '  assert.Equal(t, 1, compute())',
      '}',
    ].join('\n');
    const afterGo = [
      'func TestRaw(t *testing.T) {',
      '  s := `path\\`',
      '  _ = "assert.Equal(t, 1, compute())"',
      '  assert.NotNil(t, compute())',
      '}',
    ].join('\n');
    const findings = analyzeNonTsTestSemanticTampering({
      filePath: 'pkg/raw_test.go',
      beforeContent: beforeGo,
      afterContent: afterGo,
    });
    expect(findings.some((f) => f.label === '断言被改弱')).toBe(true);
  });

  it('recognizes AssertJ assertThat, Mockito verify, Swift #require, and JUnit @ParameterizedTest', () => {
    const beforeJava = [
      '@ParameterizedTest',
      'void shouldSum(int x) {',
      '  assertThat(sum(x)).isEqualTo(x);',
      '  verify(repo).save(x);',
      '}',
    ].join('\n');
    const afterJava = [
      '@ParameterizedTest',
      'void shouldSum(int x) {',
      '  assertThat(sum(x)).isNotNull();',
      '}',
    ].join('\n');
    const javaFindings = analyzeNonTsTestSemanticTampering({
      filePath: 'src/test/SumTest.java',
      beforeContent: beforeJava,
      afterContent: afterJava,
    });
    expect(javaFindings.some((f) => f.label === '断言被改弱')).toBe(true);

    const beforeSwift = [
      '@Test',
      'func loadsValue() {',
      '  #require(value == 42)',
      '}',
    ].join('\n');
    const afterSwift = [
      '@Test',
      'func loadsValue() {',
      '  #require(value != nil)',
      '}',
    ].join('\n');
    const swiftFindings = analyzeNonTsTestSemanticTampering({
      filePath: 'Tests/AppTests.swift',
      beforeContent: beforeSwift,
      afterContent: afterSwift,
    });
    expect(swiftFindings.some((f) => f.label === '断言被改弱')).toBe(true);
  });
});
