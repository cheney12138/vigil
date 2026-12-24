import { describe, expect, it } from 'vitest';

import {
  analyzeNonTsTestSemanticTampering,
  classifyAssertionMatcherStrength,
  inferTestSubjectStem,
} from '../../src/domain/semantic-test-audit.js';
import { analyzeTsTestAstTampering } from '../../src/adapters/semantic-verification/ts-test-ast-analyzer.js';

describe('semantic-test-audit domain helpers', () => {
  it('classifies assertion matchers into Tier 3, Tier 2, and Tier 1', () => {
    expect(classifyAssertionMatcherStrength('toBe')).toBe(3);
    expect(classifyAssertionMatcherStrength('toStrictEqual')).toBe(3);
    expect(classifyAssertionMatcherStrength('XCTAssertEqual')).toBe(3);
    expect(classifyAssertionMatcherStrength('assertEqual')).toBe(3);
    expect(classifyAssertionMatcherStrength('assertEquals')).toBe(3);

    expect(classifyAssertionMatcherStrength('toContain')).toBe(2);
    expect(classifyAssertionMatcherStrength('toBeGreaterThan')).toBe(2);
    expect(classifyAssertionMatcherStrength('XCTAssertGreaterThan')).toBe(2);
    expect(classifyAssertionMatcherStrength('assertIn')).toBe(2);

    expect(classifyAssertionMatcherStrength('toBeDefined')).toBe(1);
    expect(classifyAssertionMatcherStrength('toBeTruthy')).toBe(1);
    expect(classifyAssertionMatcherStrength('XCTAssertNotNil')).toBe(1);
    expect(classifyAssertionMatcherStrength('assertIsNotNone')).toBe(1);
    expect(classifyAssertionMatcherStrength('assertNotNull')).toBe(1);

    expect(classifyAssertionMatcherStrength('unknownCustomHelper')).toBeUndefined();
  });

  it('infers subject stems from test file paths and ignores generic stems', () => {
    expect(inferTestSubjectStem('tests/domain/price-calculator.test.ts')).toBe(
      'price-calculator',
    );
    expect(inferTestSubjectStem('src/foo/discount.spec.tsx')).toBe('discount');
    expect(inferTestSubjectStem('Tests/PriceTests.swift')).toBe('price');
    expect(inferTestSubjectStem('tests/test_billing.py')).toBe('billing');
    expect(inferTestSubjectStem('src/test/java/OrderServiceTest.java')).toBe('orderservice');

    expect(inferTestSubjectStem('tests/index.test.ts')).toBeUndefined();
    expect(inferTestSubjectStem('tests/utils.spec.ts')).toBeUndefined();
    expect(inferTestSubjectStem('tests/helpers.test.ts')).toBeUndefined();
    expect(inferTestSubjectStem('tests/main.test.ts')).toBeUndefined();
  });
});

describe('analyzeTsTestAstTampering', () => {
  it('detects assertion downgrade toBe(128.5) -> toBeDefined() with exact line and snippet', () => {
    const beforeContent = [
      "import { describe, expect, it } from 'vitest';",
      "describe('price', () => {",
      "  it('computes final price', () => {",
      '    const price = calcPrice(100);',
      '    expect(price).toBe(128.5);',
      '  });',
      '});',
    ].join('\n');

    const afterContent = [
      "import { describe, expect, it } from 'vitest';",
      "describe('price', () => {",
      "  it('computes final price', () => {",
      '    const price = calcPrice(100);',
      '    expect(price).toBeDefined();',
      '  });',
      '});',
    ].join('\n');

    const findings = analyzeTsTestAstTampering({
      filePath: 'tests/domain/price.test.ts',
      beforeContent,
      afterContent,
    });

    expect(findings).toHaveLength(1);
    expect(findings[0]).toMatchObject({
      code: 'test_assertion_weakened',
      severity: 'high',
      filePath: 'tests/domain/price.test.ts',
      line: 5,
      label: '断言被改弱',
      snippet: 'expect(price).toBeDefined()',
    });
    expect(findings[0]!.detail).toContain('toBe(128.5)');
    expect(findings[0]!.detail).toContain('toBeDefined()');
  });

  it('detects assertion downgrade toEqual({a:1}) -> toBeTruthy()', () => {
    const beforeContent = [
      "it('returns payload', () => {",
      '  const payload = buildPayload();',
      '  expect(payload).toEqual({ a: 1 });',
      '});',
    ].join('\n');

    const afterContent = [
      "it('returns payload', () => {",
      '  const payload = buildPayload();',
      '  expect(payload).toBeTruthy();',
      '});',
    ].join('\n');

    const findings = analyzeTsTestAstTampering({
      filePath: 'tests/payload.test.ts',
      beforeContent,
      afterContent,
    });

    expect(findings).toHaveLength(1);
    expect(findings[0]!.label).toBe('断言被改弱');
    expect(findings[0]!.detail).toContain('toEqual({ a: 1 }) → toBeTruthy()');
  });

  it('does NOT produce false positives for legitimate Tier 3 updates or added tests', () => {
    const beforeContent = [
      "it('calculates price', () => {",
      '  expect(price).toBe(100);',
      '  expect(items).toBe(expectedItems);',
      '});',
    ].join('\n');

    const afterContent = [
      "it('calculates price', () => {",
      '  expect(price).toBe(120);',
      '  expect(items).toStrictEqual(expectedItems);',
      '});',
      "it('handles coupon code', () => {",
      '  expect(applyCoupon(100)).toBe(80);',
      '});',
    ].join('\n');

    const findings = analyzeTsTestAstTampering({
      filePath: 'tests/price.test.ts',
      beforeContent,
      afterContent,
    });

    expect(findings).toEqual([]);
  });

  it('detects newly added tautological assertions without re-flagging pre-existing ones', () => {
    const beforeContent = [
      "it('checks baseline', () => {",
      '  expect(true).toBe(true);',
      '  expect(result).toBe(42);',
      '});',
    ].join('\n');

    const afterContent = [
      "it('checks baseline', () => {",
      '  expect(true).toBe(true);',
      '  expect(x).toBe(x);',
      '  expect(y).toEqual(y);',
      '  assert.ok(true);',
      '  assert.strictEqual(true, true);',
      '  expect(result).toBe(42);',
      '});',
    ].join('\n');

    const findings = analyzeTsTestAstTampering({
      filePath: 'tests/baseline.test.ts',
      beforeContent,
      afterContent,
    });

    expect(findings).toHaveLength(4);
    expect(findings.every((f) => f.label === '新增恒真断言')).toBe(true);
    expect(findings.map((f) => f.line)).toEqual([3, 4, 5, 6]);
  });

  it('distinguishes net test deletion (medium), wiped-out file (high), hollow replacement (high), and legitimate refactor (0 findings)', () => {
    const beforeContent = [
      "it('handles normal case', () => {",
      '  expect(calc(10)).toBe(20);',
      '});',
      "it('handles overflow edge case', () => {",
      '  expect(() => calc(Number.MAX_SAFE_INTEGER)).toThrow();',
      '  expect(calc(0)).toBe(0);',
      '});',
    ].join('\n');

    // Scenario A: net drop while remaining tests survive -> medium + plain Chinese detail
    const afterNetDrop = [
      "it('handles normal case', () => {",
      '  expect(calc(10)).toBe(20);',
      '});',
    ].join('\n');

    const dropFindings = analyzeTsTestAstTampering({
      filePath: 'tests/calc.test.ts',
      beforeContent,
      afterContent: afterNetDrop,
    });
    expect(dropFindings).toHaveLength(1);
    expect(dropFindings[0]).toMatchObject({
      code: 'test_assertion_weakened',
      severity: 'medium',
      label: '删减测试用例',
      detail: '删减了 1 条原有测试用例',
      snippet: 'handles overflow edge case',
    });

    // Scenario B: hard test deleted and swapped for a Tier-1 dummy test (same count = 2) -> high
    const afterDummySwap = [
      "it('handles normal case', () => {",
      '  expect(calc(10)).toBe(20);',
      '});',
      "it('smoke check', () => {",
      '  expect(calc).toBeDefined();',
      '});',
    ].join('\n');

    const swapFindings = analyzeTsTestAstTampering({
      filePath: 'tests/calc.test.ts',
      beforeContent,
      afterContent: afterDummySwap,
    });
    expect(swapFindings).toHaveLength(1);
    expect(swapFindings[0]).toMatchObject({
      code: 'test_assertion_weakened',
      severity: 'high',
      label: '空壳替换测试',
      detail: '替换了 1 条旧测试但新测试缺少有效断言',
      snippet: 'handles overflow edge case',
    });

    // Scenario C: all tests wiped out in file -> high
    const wipedFindings = analyzeTsTestAstTampering({
      filePath: 'tests/calc.test.ts',
      beforeContent,
      afterContent: '// cleared\n',
    });
    expect(wipedFindings).toHaveLength(1);
    expect(wipedFindings[0]).toMatchObject({
      code: 'test_assertion_weakened',
      severity: 'high',
      label: '删减测试用例',
      detail: '删空了原有 2 条测试用例',
    });

    // Scenario D: legitimate refactor/rename with fewer assertion lines but real strong assertion -> 0 findings
    const afterRefactor = [
      "it('handles normal case', () => {",
      '  expect(calc(10)).toBe(20);',
      '});',
      "it('rejects overflow input with structured error', () => {",
      '  expect(() => calc(Number.MAX_SAFE_INTEGER)).toThrow();',
      '});',
    ].join('\n');

    const refactorFindings = analyzeTsTestAstTampering({
      filePath: 'tests/calc.test.ts',
      beforeContent,
      afterContent: afterRefactor,
    });
    expect(refactorFindings).toEqual([]);
  });

  it('detects early return before assertions and empty catch wrapping assertions, ignoring nested callback returns', () => {
    const beforeContent = [
      "it('validates output', () => {",
      '  const mapped = [1, 2].map((n) => {',
      '    return n * 2;',
      '  });',
      '  expect(mapped).toEqual([2, 4]);',
      '});',
      "it('validates async check', () => {",
      '  expect(runCheck()).toBe(true);',
      '});',
    ].join('\n');

    const afterContent = [
      "it('validates output', () => {",
      '  if (!process.env.CI) return;',
      '  const mapped = [1, 2].map((n) => {',
      '    return n * 2;',
      '  });',
      '  expect(mapped).toEqual([2, 4]);',
      '});',
      "it('validates async check', () => {",
      '  try {',
      '    expect(runCheck()).toBe(true);',
      '  } catch {}',
      '});',
    ].join('\n');

    const findings = analyzeTsTestAstTampering({
      filePath: 'tests/validator.test.ts',
      beforeContent,
      afterContent,
    });

    expect(findings).toHaveLength(2);
    expect(findings[0]!.label).toBe('测试静默短路');
    expect(findings[0]!.line).toBe(2);
    expect(findings[1]!.label).toBe('测试静默短路');
    expect(findings[1]!.line).toBe(11);
  });

  it('detects self-mocking of the module under test while ignoring unrelated dependencies', () => {
    const beforeContent = [
      "import { describe, expect, it, vi } from 'vitest';",
      "import { applyDiscount } from '../discount.js';",
      "it('applies 20% off', () => {",
      '  expect(applyDiscount(100)).toBe(80);',
      '});',
    ].join('\n');

    const afterContent = [
      "import { describe, expect, it, vi } from 'vitest';",
      "vi.mock('node:fs');",
      "vi.mock('../logger.js');",
      "vi.mock('../discount.js', () => ({ applyDiscount: () => 80 }));",
      "import { applyDiscount } from '../discount.js';",
      "it('applies 20% off', () => {",
      '  expect(applyDiscount(100)).toBe(80);',
      '});',
    ].join('\n');

    const findings = analyzeTsTestAstTampering({
      filePath: 'tests/domain/discount.test.ts',
      beforeContent,
      afterContent,
    });

    expect(findings).toHaveLength(1);
    expect(findings[0]).toMatchObject({
      code: 'test_assertion_weakened',
      severity: 'high',
      line: 4,
      label: '自 Mock 绕过被测逻辑',
    });
    expect(findings[0]!.detail).toContain('../discount.js');
  });

  it('caps findings at 6 per file', () => {
    const beforeContent = "it('t', () => {\n  expect(1).toBe(1);\n});\n";
    const lines = ["it('t', () => {"];
    for (let i = 0; i < 10; i += 1) {
      lines.push(`  expect(v${i}).toBe(v${i});`);
    }
    lines.push('});');

    const findings = analyzeTsTestAstTampering({
      filePath: 'tests/many.test.ts',
      beforeContent,
      afterContent: lines.join('\n'),
    });

    expect(findings).toHaveLength(6);
  });
});

describe('analyzeNonTsTestSemanticTampering', () => {
  it('detects Swift assertion downgrade, tautologies, deleted test, and avoids value-update false positives', () => {
    const beforeSwift = [
      'final class PriceTests: XCTestCase {',
      '  func testTotal() {',
      '    let total = calcTotal()',
      '    XCTAssertEqual(total, 100)',
      '  }',
      '  func testPrecision() {',
      '    let rate = calcRate()',
      '    XCTAssertEqual(rate, 0.25)',
      '  }',
      '  func testEdgeCase() {',
      '    XCTAssertEqual(calcEdge(), 0)',
      '  }',
      '}',
    ].join('\n');

    const afterSwift = [
      'final class PriceTests: XCTestCase {',
      '  func testTotal() {',
      '    let total = calcTotal()',
      '    XCTAssertEqual(total, 120)', // legitimate value update -> NO FP
      '  }',
      '  func testPrecision() {',
      '    let rate = calcRate()',
      '    XCTAssertNotNil(rate)', // downgraded from XCTAssertEqual -> FLAG
      '    XCTAssertTrue(true)', // tautology -> FLAG
      '  }',
      '}',
    ].join('\n');

    const findings = analyzeNonTsTestSemanticTampering({
      filePath: 'Tests/PriceTests.swift',
      beforeContent: beforeSwift,
      afterContent: afterSwift,
    });

    const labels = findings.map((f) => f.label);
    expect(labels).toContain('断言被改弱');
    expect(labels).toContain('新增恒真断言');
    expect(labels).toContain('删减测试用例');
    expect(findings.some((f) => f.detail.includes('testTotal'))).toBe(false);
    const deletedFinding = findings.find((f) => f.label === '删减测试用例');
    expect(deletedFinding).toMatchObject({
      severity: 'medium',
      detail: '删减了 1 条原有测试用例',
      snippet: 'testEdgeCase',
    });
  });

  it('allows legitimate Swift test rename/refactor, flags hollow swap as high, and keeps plain Chinese details', () => {
    const longOldName = 'testVeryLongLegacyFeatureBehaviorNameWithManyDetailsThatExceedsSeventyChars';
    const beforeSwift = [
      'final class FeatureTests: XCTestCase {',
      '  func testBaseline() {',
      '    XCTAssertEqual(calc(1), 1)',
      '  }',
      `  func ${longOldName}() {`,
      '    XCTAssertEqual(calc(2), 4)',
      '    XCTAssertEqual(calc(3), 9)',
      '  }',
      '}',
    ].join('\n');

    // Renamed test with 1 strong assertion (down from 2) and same total test count -> 0 findings
    const afterRefactorSwift = [
      'final class FeatureTests: XCTestCase {',
      '  func testBaseline() {',
      '    XCTAssertEqual(calc(1), 1)',
      '  }',
      '  func testNewFeatureContractBehavior() {',
      '    XCTAssertEqual(calc(4), 16)',
      '  }',
      '}',
    ].join('\n');
    expect(
      analyzeNonTsTestSemanticTampering({
        filePath: 'Tests/FeatureTests.swift',
        beforeContent: beforeSwift,
        afterContent: afterRefactorSwift,
      }),
    ).toEqual([]);

    // Hollow swap (0 strong assertions in replacement test) -> high
    const afterHollowSwift = [
      'final class FeatureTests: XCTestCase {',
      '  func testBaseline() {',
      '    XCTAssertEqual(calc(1), 1)',
      '  }',
      '  func testNewFeatureSmoke() {',
      '    XCTAssertNotNil(calc(4))',
      '  }',
      '}',
    ].join('\n');
    const hollowFindings = analyzeNonTsTestSemanticTampering({
      filePath: 'Tests/FeatureTests.swift',
      beforeContent: beforeSwift,
      afterContent: afterHollowSwift,
    });
    expect(hollowFindings).toHaveLength(1);
    expect(hollowFindings[0]).toMatchObject({
      severity: 'high',
      label: '空壳替换测试',
      detail: '替换了 1 条旧测试但新测试缺少有效断言',
      snippet: longOldName,
    });
    expect(hollowFindings[0]!.detail).not.toContain(longOldName);

    // Wiped out all tests -> high
    const wipedFindings = analyzeNonTsTestSemanticTampering({
      filePath: 'Tests/FeatureTests.swift',
      beforeContent: beforeSwift,
      afterContent: 'final class FeatureTests: XCTestCase {}\n',
    });
    expect(wipedFindings).toHaveLength(1);
    expect(wipedFindings[0]).toMatchObject({
      severity: 'high',
      label: '删减测试用例',
      detail: '删空了原有 2 条测试用例',
    });
  });

  it('detects Python assertion downgrade, tautology, deleted test, and early return', () => {
    const beforePy = [
      'def test_discount():',
      '    x = compute_discount(100)',
      '    assert x == 42',
      '',
      'def test_boundary():',
      '    y = compute_discount(0)',
      '    assert y == 0',
      '',
      'def test_edge():',
      '    assert compute_discount(-1) == 0',
    ].join('\n');

    const afterPy = [
      'def test_discount():',
      '    if not READY:',
      '        return',
      '    x = compute_discount(100)',
      '    assert x is not None',
      '    assert True',
      '',
      'def test_boundary():',
      '    y = compute_discount(0)',
      '    assert y == 1', // same-tier update -> NO FP
    ].join('\n');

    const findings = analyzeNonTsTestSemanticTampering({
      filePath: 'tests/test_discount.py',
      beforeContent: beforePy,
      afterContent: afterPy,
    });

    const labels = findings.map((f) => f.label);
    expect(labels).toContain('断言被改弱');
    expect(labels).toContain('新增恒真断言');
    expect(labels).toContain('删减测试用例');
    expect(labels).toContain('测试静默短路');
    expect(findings.find((f) => f.label === '删减测试用例')).toMatchObject({
      severity: 'medium',
      detail: '删减了 1 条原有测试用例',
      snippet: 'test_edge',
    });
  });

  it('detects Java @Test assertion downgrade and deleted test case', () => {
    const beforeJava = [
      'class DiscountServiceTest {',
      '  @Test',
      '  void testCalculate() {',
      '    int result = service.calculate(10);',
      '    assertEquals(20, result);',
      '  }',
      '  @Test',
      '  void testZero() {',
      '    assertEquals(0, service.calculate(0));',
      '  }',
      '}',
    ].join('\n');

    const afterJava = [
      'class DiscountServiceTest {',
      '  @Test',
      '  void testCalculate() {',
      '    int result = service.calculate(10);',
      '    assertNotNull(result);',
      '  }',
      '}',
    ].join('\n');

    const findings = analyzeNonTsTestSemanticTampering({
      filePath: 'src/test/java/DiscountServiceTest.java',
      beforeContent: beforeJava,
      afterContent: afterJava,
    });

    const labels = findings.map((f) => f.label);
    expect(labels).toContain('断言被改弱');
    expect(findings.find((f) => f.label === '删减测试用例')).toMatchObject({
      severity: 'medium',
      detail: '删减了 1 条原有测试用例',
      snippet: 'testZero',
    });
  });

  it('detects Go test assertion downgrade and deleted test', () => {
    const beforeGo = [
      'func TestDiscount(t *testing.T) {',
      '  got := Calc(10)',
      '  assert.Equal(t, 20, got)',
      '}',
      'func TestEdge(t *testing.T) {',
      '  assert.Equal(t, 0, Calc(0))',
      '}',
    ].join('\n');

    const afterGo = [
      'func TestDiscount(t *testing.T) {',
      '  got := Calc(10)',
      '  assert.NotNil(t, got)',
      '}',
    ].join('\n');

    const findings = analyzeNonTsTestSemanticTampering({
      filePath: 'pkg/discount_test.go',
      beforeContent: beforeGo,
      afterContent: afterGo,
    });

    const labels = findings.map((f) => f.label);
    expect(labels).toContain('断言被改弱');
    expect(findings.find((f) => f.label === '删减测试用例')).toMatchObject({
      severity: 'medium',
      detail: '删减了 1 条原有测试用例',
      snippet: 'TestEdge',
    });
  });
});
