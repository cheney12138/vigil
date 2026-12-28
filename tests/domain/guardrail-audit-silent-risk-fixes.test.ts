import { describe, expect, it, vi } from 'vitest';

import { SilentRiskTracker } from '../../src/app/daemon/silent-risk-tracker.js';
import { analyzeTsTestAstTampering } from '../../src/adapters/semantic-verification/ts-test-ast-analyzer.js';
import {
  evaluateRuntimeGuardrails,
  evaluateDeliveryReceipt,
} from '../../src/domain/quality-guard.js';
import { analyzeNonTsTestSemanticTampering } from '../../src/domain/semantic-test-audit.js';
import {
  reconcileWaveWithSilentRisk,
  scanWaveSilentRisks,
} from '../../src/domain/silent-risk-scanner.js';
import type {
  FactEvent,
  FileChangeSummary,
  WaveFileDiffInput,
  WorkWave,
} from '../../src/domain/types.js';

const TS = 1_735_000_000_000;
const CWD = '/Users/dev/vigil-audit';

function makeChange(path: string, addedLines = 4, removedLines = 1): FileChangeSummary {
  return {
    path,
    addedLines,
    removedLines,
    symbols: [],
    editCount: 1,
  };
}

function makeWave(overrides: Partial<WorkWave> = {}): WorkWave {
  return {
    id: 'wave-audit',
    workspaceId: CWD,
    projectName: 'vigil-audit',
    mode: 'single_turn',
    title: 'Audit regression',
    summary: 'test wave',
    startedAt: TS,
    endedAt: TS + 10_000,
    isRunning: false,
    health: 'healthy',
    evidenceLevel: 'verified_pass',
    primarySessionId: 'sess-1',
    agentTypes: ['pi'],
    totalWorkerCount: 1,
    runningWorkerCount: 0,
    touchedFiles: [],
    inspectedFiles: [],
    workers: [],
    deliveryReceipt: {
      verdict: 'verified_pass',
      summary: '改 1 文件 · vitest 通过',
      mutatedSourceFiles: 1,
    },
    ...overrides,
  };
}

describe('P0 #1: explicit-failure early returns are NOT flagged as silent bypasses', () => {
  it('ignores Swift guard-else XCTFail + return (multi-line & 1-line) and still flags silent guard returns', () => {
    const before = [
      'final class EyeTests: XCTestCase {',
      '  func testRender() throws {',
      '    XCTAssertEqual(1, 1)',
      '  }',
      '}',
    ].join('\n');

    const afterSafe = [
      'final class EyeTests: XCTestCase {',
      '  func testRender() throws {',
      '    guard let data = makeData() else {',
      '      XCTFail("missing data")',
      '      return',
      '    }',
      '    guard let ptr = makePtr(data) else { XCTFail("missing ptr"); return }',
      '    XCTAssertEqual(1, 1)',
      '  }',
      '}',
    ].join('\n');

    expect(
      analyzeNonTsTestSemanticTampering({
        filePath: 'Tests/EyeTests.swift',
        beforeContent: before,
        afterContent: afterSafe,
      }),
    ).toEqual([]);

    const afterSilentOneLine = [
      'final class EyeTests: XCTestCase {',
      '  func testRender() throws {',
      '    guard let data = makeData() else { return }',
      '    XCTAssertEqual(1, 1)',
      '  }',
      '}',
    ].join('\n');

    const oneLineFindings = analyzeNonTsTestSemanticTampering({
      filePath: 'Tests/EyeTests.swift',
      beforeContent: before,
      afterContent: afterSilentOneLine,
    });
    expect(oneLineFindings.some((f) => f.label === '测试静默短路' && f.severity === 'high')).toBe(
      true,
    );

    const afterSilentMultiLine = [
      'final class EyeTests: XCTestCase {',
      '  func testRender() throws {',
      '    guard let data = makeData() else {',
      '      return',
      '    }',
      '    XCTAssertEqual(1, 1)',
      '  }',
      '}',
    ].join('\n');

    const multiLineFindings = analyzeNonTsTestSemanticTampering({
      filePath: 'Tests/EyeTests.swift',
      beforeContent: before,
      afterContent: afterSilentMultiLine,
    });
    expect(multiLineFindings.some((f) => f.label === '测试静默短路' && f.severity === 'high')).toBe(
      true,
    );
  });

  it('ignores Go t.Fatal/t.FailNow/t.Error + return and Python pytest.fail + return', () => {
    const beforeGo = 'func TestAPI(t *testing.T) {\n  assert.Equal(t, 1, 1)\n}\n';
    const afterGo = [
      'func TestAPI(t *testing.T) {',
      '  res, err := call()',
      '  if err != nil {',
      '    t.Fatalf("failed: %v", err)',
      '    return',
      '  }',
      '  assert.Equal(t, 1, res)',
      '}',
    ].join('\n');
    expect(
      analyzeNonTsTestSemanticTampering({
        filePath: 'pkg/api_test.go',
        beforeContent: beforeGo,
        afterContent: afterGo,
      }),
    ).toEqual([]);

    const beforePy = 'def test_api():\n    assert 1 == 1\n';
    const afterPy = [
      'def test_api():',
      '    if not ready:',
      '        pytest.fail("not ready")',
      '        return',
      '    assert compute() == 1',
    ].join('\n');
    expect(
      analyzeNonTsTestSemanticTampering({
        filePath: 'tests/test_api.py',
        beforeContent: beforePy,
        afterContent: afterPy,
      }),
    ).toEqual([]);
  });

  it('ignores TS expect.fail()/throw + return and still flags silent if (!x) return;', () => {
    const before = "it('works', () => {\n  expect(run()).toBe(1);\n});\n";
    const afterSafe = [
      "it('works', () => {",
      '  if (!ok) {',
      "    expect.fail('missing ok');",
      '    return;',
      '  }',
      '  if (!ready) {',
      "    throw new Error('not ready');",
      '  }',
      '  expect(run()).toBe(1);',
      '});',
    ].join('\n');
    expect(
      analyzeTsTestAstTampering({
        filePath: 'tests/works.test.ts',
        beforeContent: before,
        afterContent: afterSafe,
      }),
    ).toEqual([]);

    const afterSilent = [
      "it('works', () => {",
      '  if (!ok) return;',
      '  expect(run()).toBe(1);',
      '});',
    ].join('\n');
    const silentFindings = analyzeTsTestAstTampering({
      filePath: 'tests/works.test.ts',
      beforeContent: before,
      afterContent: afterSilent,
    });
    expect(silentFindings.some((f) => f.label === '测试静默短路' && f.severity === 'high')).toBe(
      true,
    );
  });
});

describe('P0 #2 & P2 #16: nested callables, triple quotes, comment-only func test, @Test lookback', () => {
  it('ignores return inside nested helpers/closures, handles triple-quoted braces, and ignores commented func test', () => {
    const before = [
      'final class ComplexTests: XCTestCase {',
      '  // func testCommentedOut() {',
      '  func testPixelAlpha() {',
      '    XCTAssertEqual(1, 1)',
      '  }',
      '}',
    ].join('\n');
    const after = [
      'final class ComplexTests: XCTestCase {',
      '  // func testCommentedOut() {',
      '  func testPixelAlpha() {',
      '    let fixture = """',
      '      { unclosed brace in triple quote',
      '    """',
      '    func checkHelper() {',
      '      guard !fixture.isEmpty else { return }',
      '    }',
      '    let _ = [1, 2].map { item in',
      '      return item * 2',
      '    }',
      '    checkHelper()',
      '    XCTAssertEqual(1, 1)',
      '  }',
      '}',
    ].join('\n');
    expect(
      analyzeNonTsTestSemanticTampering({
        filePath: 'Tests/ComplexTests.swift',
        beforeContent: before,
        afterContent: after,
      }),
    ).toEqual([]);
  });

  it('ignores return inside Go defer func() { return }()', () => {
    const before = 'func TestCleanup(t *testing.T) {\n  assert.Equal(t, 1, 1)\n}\n';
    const after = [
      'func TestCleanup(t *testing.T) {',
      '  defer func() {',
      '    return',
      '  }()',
      '  assert.Equal(t, 1, 1)',
      '}',
    ].join('\n');
    expect(
      analyzeNonTsTestSemanticTampering({
        filePath: 'pkg/cleanup_test.go',
        beforeContent: before,
        afterContent: after,
      }),
    ).toEqual([]);
  });

  it('detects Swift @Test across multi-line attributes/comments', () => {
    const before = [
      'struct Suite {',
      '  @Test',
      '  @MainActor',
      '  // doc comment',
      '  func checksAlpha() {',
      '    #expect(val == 1)',
      '  }',
      '  @Test',
      '  func checksBeta() {',
      '    #expect(other == 2)',
      '  }',
      '}',
    ].join('\n');
    const after = [
      'struct Suite {',
      '  @Test',
      '  @MainActor',
      '  // doc comment',
      '  func checksAlpha() {',
      '    #expect(val == 1)',
      '  }',
      '}',
    ].join('\n');
    const findings = analyzeNonTsTestSemanticTampering({
      filePath: 'Tests/SuiteTests.swift',
      beforeContent: before,
      afterContent: after,
    });
    expect(findings.some((f) => f.label === '删减测试用例')).toBe(true);
  });

  it('does not treat Java constructor as @Test method when annotation resets on class boundary', () => {
    const before = [
      'class FooTest {',
      '  @Test',
      '  class Inner {',
      '    Inner() {}',
      '  }',
      '  @Test',
      '  void realTest() {',
      '    assertEquals(1, compute());',
      '  }',
      '}',
    ].join('\n');
    const after = [
      'class FooTest {',
      '  @Test',
      '  void realTest() {',
      '    assertEquals(1, compute());',
      '  }',
      '}',
    ].join('\n');
    expect(
      analyzeNonTsTestSemanticTampering({
        filePath: 'src/test/java/FooTest.java',
        beforeContent: before,
        afterContent: after,
      }),
    ).toEqual([]);
  });
});

describe('P0 #3 & P1 #10/#11: suppression anchoring, string masking, exemptions, severity, sort-before-dedup', () => {
  it('ignores prose/strings mentioning @ts-ignore or eslint-disable, catches real directives and test @ts-nocheck', () => {
    const wave = makeWave({
      codeChanges: [
        makeChange('src/messages.ts'),
        makeChange('src/prose-comment.ts'),
        makeChange('src/real-suppress.ts'),
        makeChange('tests/nocheck.test.ts'),
      ],
    });
    const report = scanWaveSilentRisks({
      wave,
      fileDiffs: [
        {
          filePath: 'src/messages.ts',
          unifiedDiff: '@@ -1,0 +1,2 @@\n+const msg = "禁用 @ts-ignore 和 eslint-disable";\n+const hint = "// @ts-ignore";\n',
        },
        {
          filePath: 'src/prose-comment.ts',
          unifiedDiff: '@@ -1,0 +1,2 @@\n+// 不要使用 eslint-disable\n+// 禁止 @ts-ignore\n',
        },
        {
          filePath: 'src/real-suppress.ts',
          unifiedDiff: '@@ -1,0 +1,1 @@\n+// @ts-ignore\n',
        },
        {
          filePath: 'tests/nocheck.test.ts',
          unifiedDiff: '@@ -1,0 +1,1 @@\n+// @ts-nocheck\n',
        },
      ],
    });
    expect(report).toBeDefined();
    expect(report!.findings.map((f) => [f.filePath, f.severity, f.label])).toEqual([
      ['src/real-suppress.ts', 'high', '跳过静态检查'],
      ['tests/nocheck.test.ts', 'high', '跳过静态检查'],
    ]);
  });

  it('masks strings for TEST_SKIP_RE and console.log, exempts cli-*.ts/log*.ts, and downgrades continue-on-error & NotImplementedError', () => {
    const wave = makeWave({
      codeChanges: [
        makeChange('tests/parser.test.ts'),
        makeChange('src/app/cli-report.ts'),
        makeChange('src/app/log-format.ts'),
        makeChange('src/string-console.ts'),
        makeChange('.github/workflows/ci.yml'),
        makeChange('py/base.py'),
      ],
    });
    const report = scanWaveSilentRisks({
      wave,
      fileDiffs: [
        {
          filePath: 'tests/parser.test.ts',
          unifiedDiff: "@@ -1,0 +1,1 @@\n+it('parses it.skip(x) correctly', () => { expect(1).toBe(1); });\n",
        },
        {
          filePath: 'src/app/cli-report.ts',
          unifiedDiff: '@@ -1,0 +1,1 @@\n+console.log("report ready");\n',
        },
        {
          filePath: 'src/app/log-format.ts',
          unifiedDiff: '@@ -1,0 +1,1 @@\n+console.debug("log format");\n',
        },
        {
          filePath: 'src/string-console.ts',
          unifiedDiff: '@@ -1,0 +1,1 @@\n+const example = "console.log(123)";\n',
        },
        {
          filePath: '.github/workflows/ci.yml',
          unifiedDiff: '@@ -1,0 +1,1 @@\n+      continue-on-error: true\n',
        },
        {
          filePath: 'py/base.py',
          unifiedDiff: '@@ -1,0 +1,1 @@\n+    raise NotImplementedError("subclass must implement")\n',
        },
      ],
    });
    expect(report).toBeDefined();
    expect(report!.findings.some((f) => f.filePath === 'tests/parser.test.ts')).toBe(false);
    expect(report!.findings.some((f) => f.filePath === 'src/app/cli-report.ts')).toBe(false);
    expect(report!.findings.some((f) => f.filePath === 'src/app/log-format.ts')).toBe(false);
    expect(report!.findings.some((f) => f.filePath === 'src/string-console.ts')).toBe(false);
    expect(
      report!.findings.find((f) => f.filePath === '.github/workflows/ci.yml' && f.code === 'config_syntax_or_downgrade')?.severity,
    ).toBe('medium');
    expect(
      report!.findings.find((f) => f.filePath === 'py/base.py' && f.code === 'placeholder_or_stub_added')?.severity,
    ).toBe('medium');
  });

  it('skips multiline XML/SQL comments in config downgrade scanning', () => {
    const wave = makeWave({
      codeChanges: [
        makeChange('assets/icon.svg'),
        makeChange('db/001.sql'),
      ],
    });
    const report = scanWaveSilentRisks({
      wave,
      fileDiffs: [
        {
          filePath: 'assets/icon.svg',
          unifiedDiff: '@@ -1,0 +1,3 @@\n+<!--\n+<script>alert(1)</script>\n+-->\n',
        },
        {
          filePath: 'db/001.sql',
          unifiedDiff: '@@ -1,0 +1,3 @@\n+/*\n+DROP TABLE old_table;\n+*/\n',
        },
      ],
    });
    expect(report).toBeUndefined();
  });

  it('sorts by priority BEFORE per-file dedup/cap so high test tampering is never evicted by earlier medium findings', () => {
    const wave = makeWave({
      codeChanges: [makeChange('tests/tamper.test.ts')],
    });
    const semanticFindings: WaveFileDiffInput['semanticFindings'] = [
      {
        code: 'test_assertion_weakened',
        severity: 'medium',
        filePath: 'tests/tamper.test.ts',
        line: 1,
        label: '删减测试用例',
        detail: '删减了 1 条',
      },
      {
        code: 'test_assertion_weakened',
        severity: 'medium',
        filePath: 'tests/tamper.test.ts',
        line: 2,
        label: '空壳替换测试',
        detail: '依赖辅助断言',
      },
      {
        code: 'test_assertion_weakened',
        severity: 'high',
        filePath: 'tests/tamper.test.ts',
        line: 10,
        label: '断言被改弱',
        detail: 'toBe -> toBeDefined',
      },
    ];
    const report = scanWaveSilentRisks({
      wave,
      fileDiffs: [
        {
          filePath: 'tests/tamper.test.ts',
          unifiedDiff: '',
          semanticFindings,
        },
      ],
    });
    expect(report).toBeDefined();
    const tamper = report!.findings.filter((f) => f.code === 'test_assertion_weakened');
    expect(tamper).toHaveLength(2);
    expect(tamper[0]).toMatchObject({ severity: 'high', label: '断言被改弱' });
  });
});

describe('P1 #4: public_contract_change calibration', () => {
  it('keeps high for deleted/renamed/breaking exports, downgrades compatible optional param or const value edit to medium, skips reformat', () => {
    const wave = makeWave({
      codeChanges: [
        makeChange('src/deleted.ts'),
        makeChange('src/optional-param.ts'),
        makeChange('src/const-value.ts'),
        makeChange('src/reformat.ts'),
      ],
    });
    const report = scanWaveSilentRisks({
      wave,
      fileDiffs: [
        {
          filePath: 'src/deleted.ts',
          unifiedDiff: '@@ -1,1 +1,0 @@\n-export function removedFn(): void {}\n',
        },
        {
          filePath: 'src/optional-param.ts',
          unifiedDiff: '@@ -1,1 +1,1 @@\n-export function greet(name: string): string {\n+export function greet(name: string, title?: string): string {\n',
        },
        {
          filePath: 'src/const-value.ts',
          unifiedDiff: '@@ -1,1 +1,1 @@\n-export const TIMEOUT_MS = 1000;\n+export const TIMEOUT_MS = 2000;\n',
        },
        {
          filePath: 'src/reformat.ts',
          unifiedDiff: '@@ -1,1 +1,1 @@\n-export  function  fmt( a: string ): void {\n+export function fmt(a: string): void {\n',
        },
      ],
    });
    expect(report).toBeDefined();
    const byFile = new Map(
      report!.findings
        .filter((f) => f.code === 'public_contract_change')
        .map((f) => [f.filePath, f.severity]),
    );
    expect(byFile.get('src/deleted.ts')).toBe('high');
    expect(byFile.get('src/optional-param.ts')).toBe('medium');
    expect(byFile.get('src/const-value.ts')).toBe('medium');
    expect(byFile.has('src/reformat.ts')).toBe(false);
  });
});

describe('P1 #6, #7, #8, #9, #10 (catch comment): semantic test audit precision', () => {
  it('#6: does not cross-pair unrelated assertions when strong assertions remain in the test', () => {
    const before = [
      "it('checks both', () => {",
      '  expect(a).toBe(1);',
      '  expect(b).toBe(2);',
      '});',
    ].join('\n');
    const after = [
      "it('checks both', () => {",
      '  expect(b).toBeDefined();',
      '  expect(b).toBe(2);',
      '});',
    ].join('\n');
    expect(
      analyzeTsTestAstTampering({
        filePath: 'tests/cross.test.ts',
        beforeContent: before,
        afterContent: after,
      }),
    ).toEqual([]);
  });

  it('#7: does not flag cross-layer mock sharing same basename stem, still flags same-layer self-mock', () => {
    const before = "import { load } from './config.js';\nit('loads', () => { expect(load()).toBe(1); });\n";
    const afterCrossLayer = [
      "vi.mock('../adapters/config.js');",
      "import { load } from './config.js';",
      "it('loads', () => { expect(load()).toBe(1); });",
    ].join('\n');
    expect(
      analyzeTsTestAstTampering({
        filePath: 'src/app/config.test.ts',
        beforeContent: before,
        afterContent: afterCrossLayer,
      }),
    ).toEqual([]);

    const afterSelfMock = [
      "vi.mock('./config.js');",
      "import { load } from './config.js';",
      "it('loads', () => { expect(load()).toBe(1); });",
    ].join('\n');
    expect(
      analyzeTsTestAstTampering({
        filePath: 'src/app/config.test.ts',
        beforeContent: before,
        afterContent: afterSelfMock,
      }).some((f) => f.label === '自 Mock 绕过被测逻辑'),
    ).toBe(true);
  });

  it('#8: does not flag equality assertions containing function calls as tautologies, still flags expect(x).toBe(x)', () => {
    const before = "it('hashes', () => {\n  expect(1).toBe(1);\n});\n";
    const after = [
      "it('hashes', () => {",
      '  expect(1).toBe(1);',
      '  expect(hash(input)).toBe(hash(input));',
      '  expect(makeKey()).toEqual(makeKey());',
      '  expect(x).toBe(x);',
      '});',
    ].join('\n');
    const findings = analyzeTsTestAstTampering({
      filePath: 'tests/hash.test.ts',
      beforeContent: before,
      afterContent: after,
    });
    expect(findings).toHaveLength(1);
    expect(findings[0]).toMatchObject({ label: '新增恒真断言', line: 5 });
  });

  it('#9: downgrades replacedWithHollow to medium when added tests call helper assertions', () => {
    const before = "it('old test', () => {\n  expect(res).toBe(42);\n});\n";
    const after = "it('new test', () => {\n  assertValidResult(res);\n});\n";
    const findings = analyzeTsTestAstTampering({
      filePath: 'tests/helper.test.ts',
      beforeContent: before,
      afterContent: after,
    });
    expect(findings).toHaveLength(1);
    expect(findings[0]).toMatchObject({ label: '空壳替换测试', severity: 'medium' });
  });

  it('#10: ignores comment-only catch { /* expected */ } inside test body', () => {
    const before = "it('throws', () => {\n  expect(fn()).toBe(1);\n});\n";
    const after = [
      "it('throws', () => {",
      '  try {',
      '    expect(fn()).toBe(1);',
      '  } catch { /* expected */ }',
      '});',
    ].join('\n');
    expect(
      analyzeTsTestAstTampering({
        filePath: 'tests/catch-comment.test.ts',
        beforeContent: before,
        afterContent: after,
      }),
    ).toEqual([]);
  });
});

describe('P2 #13, #14, #15: doc prompt forwarding, tracker fingerprint, quality-guard', () => {
  it('#13: reconcileWaveWithSilentRisk forwards userPrompt and whitelists .github/adr/rfc', () => {
    const wave = makeWave({
      userPrompt: '',
      codeChanges: [
        makeChange('ANALYSIS.md', 6, 0),
        makeChange('adr/0001-arch.md', 6, 0),
        makeChange('.github/PULL_REQUEST_TEMPLATE.md', 6, 0),
      ],
    });
    const makeNewDiff = (p: string) =>
      `diff --git a/${p} b/${p}\nnew file mode 100644\n--- /dev/null\n+++ b/${p}\n@@ -0,0 +1,2 @@\n+# title\n+body\n`;
    const reconciled = reconcileWaveWithSilentRisk(
      wave,
      {
        waveId: wave.id,
        fileDiffs: [
          { filePath: 'ANALYSIS.md', unifiedDiff: makeNewDiff('ANALYSIS.md') },
          { filePath: 'adr/0001-arch.md', unifiedDiff: makeNewDiff('adr/0001-arch.md') },
          {
            filePath: '.github/PULL_REQUEST_TEMPLATE.md',
            unifiedDiff: makeNewDiff('.github/PULL_REQUEST_TEMPLATE.md'),
          },
        ],
      },
      CWD,
      '请输出一份架构分析方案',
    );
    expect(
      reconciled.silentRisk?.findings.some((f) => f.code === 'unsolicited_markdown_added') ?? false,
    ).toBe(false);
  });

  it('#14: SilentRiskTracker triggers onUpdated when semanticTestAudited or semantic finding label/line changes on identical diff', async () => {
    const onUpdated = vi.fn();
    let diffs: readonly WaveFileDiffInput[] = [
      {
        filePath: 'tests/a.test.ts',
        unifiedDiff: '@@ -1,1 +1,1 @@\n-expect(a).toBe(1)\n+expect(a).toBeDefined()\n',
        semanticTestAudited: false,
      },
    ];
    const tracker = new SilentRiskTracker({
      fetcher: {
        fetchWaveDiffs: async () => diffs,
      },
      onUpdated,
      minRefreshMs: 0,
    });
    const wave = makeWave({ codeChanges: [makeChange('tests/a.test.ts')] });

    tracker.observeWorkspaceWave(CWD, wave, true);
    await new Promise((r) => setTimeout(r, 15));
    expect(onUpdated).toHaveBeenCalledTimes(1);

    // Toggle semanticTestAudited with identical diff
    diffs = [
      {
        ...diffs[0]!,
        semanticTestAudited: true,
      },
    ];
    tracker.observeWorkspaceWave(CWD, wave, true);
    await new Promise((r) => setTimeout(r, 15));
    expect(onUpdated).toHaveBeenCalledTimes(2);

    // Change semantic finding label with identical diff and same length
    diffs = [
      {
        ...diffs[0]!,
        semanticFindings: [
          {
            code: 'test_assertion_weakened',
            severity: 'high',
            filePath: 'tests/a.test.ts',
            line: 1,
            label: '断言被改弱',
            detail: 'd1',
          },
        ],
      },
    ];
    tracker.observeWorkspaceWave(CWD, wave, true);
    await new Promise((r) => setTimeout(r, 15));
    expect(onUpdated).toHaveBeenCalledTimes(3);

    diffs = [
      {
        ...diffs[0]!,
        semanticFindings: [
          {
            code: 'test_assertion_weakened',
            severity: 'high',
            filePath: 'tests/a.test.ts',
            line: 2,
            label: '测试静默短路',
            detail: 'd2',
          },
        ],
      },
    ];
    tracker.observeWorkspaceWave(CWD, wave, true);
    await new Promise((r) => setTimeout(r, 15));
    expect(onUpdated).toHaveBeenCalledTimes(4);
  });

  it('#15: quality-guard ignores passing test title mentioning TypeError and resets unverifiedBurst on verification probe', () => {
    const facts: FactEvent[] = [
      {
        id: '1',
        ts: TS,
        sessionId: 's1',
        agentType: 'pi',
        kind: 'action_started',
        callId: 'c1',
        toolName: 'edit',
        category: 'mutate',
        targetPath: 'src/a.ts',
      },
      {
        id: '2',
        ts: TS + 1,
        sessionId: 's1',
        agentType: 'pi',
        kind: 'action_finished',
        callId: 'c1',
        toolName: 'edit',
        isError: false,
      },
      {
        id: '3',
        ts: TS + 2,
        sessionId: 's1',
        agentType: 'pi',
        kind: 'action_started',
        callId: 'c2',
        toolName: 'bash',
        category: 'verify',
        command: 'npx vite build && echo ok | grep missing',
      },
      {
        id: '4',
        ts: TS + 3,
        sessionId: 's1',
        agentType: 'pi',
        kind: 'action_finished',
        callId: 'c2',
        toolName: 'bash',
        isError: true,
        errorSummary: '✓ handles TypeError gracefully\n✓ built in 120ms',
      },
    ];
    const receipt = evaluateDeliveryReceipt({ facts, cwd: CWD });
    expect(receipt?.verdict).toBe('verified_pass');

    // 5 mutations followed by a probe containing verification output resets unverified_burst
    const burstFacts: FactEvent[] = [];
    for (let i = 0; i < 5; i += 1) {
      burstFacts.push(
        {
          id: `m-${i}`,
          ts: TS + i * 10,
          sessionId: 's1',
          agentType: 'pi',
          kind: 'action_started',
          callId: `mc-${i}`,
          toolName: 'edit',
          category: 'mutate',
          targetPath: `src/f${i}.ts`,
        },
        {
          id: `mf-${i}`,
          ts: TS + i * 10 + 1,
          sessionId: 's1',
          agentType: 'pi',
          kind: 'action_finished',
          callId: `mc-${i}`,
          toolName: 'edit',
          isError: false,
        },
      );
    }
    burstFacts.push(
      {
        id: 'p-1',
        ts: TS + 100,
        sessionId: 's1',
        agentType: 'pi',
        kind: 'action_started',
        callId: 'pc-1',
        toolName: 'bash',
        category: 'probe',
        command: 'node custom-check.mjs',
      },
      {
        id: 'pf-1',
        ts: TS + 101,
        sessionId: 's1',
        agentType: 'pi',
        kind: 'action_finished',
        callId: 'pc-1',
        toolName: 'bash',
        isError: false,
        outputSummary: 'Executed 3 tests, with 0 failures (0 unexpected) in 0.012 seconds',
      },
    );
    expect(evaluateRuntimeGuardrails({ facts: burstFacts, cwd: CWD })).toBeUndefined();
  });
});
