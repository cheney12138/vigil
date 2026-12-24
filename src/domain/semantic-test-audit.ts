import type { SilentRiskFinding } from './types.js';

// ============================================================================
// Pure 0-LLM Test Tampering & Assertion-Weakening Domain Kernel (M10.1)
//
// Zero Node I/O, zero external compiler dependencies, 100% deterministic.
// ============================================================================

export type AssertionStrengthTier = 1 | 2 | 3;

const MAX_FINDINGS_PER_FILE = 6;
const MAX_SNIPPET_CHARS = 96;

const TIER_3_MATCHERS: readonly string[] = [
  'toBe',
  'toEqual',
  'toStrictEqual',
  'toMatchObject',
  'toMatchSnapshot',
  'toMatchInlineSnapshot',
  'toThrow',
  'toThrowError',
  'toHaveBeenCalledWith',
  'toHaveBeenNthCalledWith',
  'toHaveBeenLastCalledWith',
  'toHaveLength',
  'toContainEqual',
  'strictEqual',
  'deepStrictEqual',
  'deepEqual',
  'equal',
  'throws',
  'rejects',
  'XCTAssertEqual',
  'XCTAssertIdentical',
  'XCTAssertThrowsError',
  'assertEqual',
  'assertEquals',
  'assertDictEqual',
  'assertListEqual',
  'assertRaises',
];

const TIER_2_MATCHERS: readonly string[] = [
  'toContain',
  'toMatch',
  'toHaveBeenCalledTimes',
  'toHaveProperty',
  'toBeGreaterThan',
  'toBeGreaterThanOrEqual',
  'toBeLessThan',
  'toBeLessThanOrEqual',
  'toBeCloseTo',
  'toBeInstanceOf',
  'toHaveReturnedWith',
  'XCTAssertGreaterThan',
  'XCTAssertLessThan',
  'XCTAssertGreaterThanOrEqual',
  'XCTAssertLessThanOrEqual',
  'assertIn',
  'assertRegex',
  'assertGreater',
  'assertLess',
  'assertAlmostEqual',
];

const TIER_1_MATCHERS: readonly string[] = [
  'toBeDefined',
  'toBeTruthy',
  'toBeFalsy',
  'toBeNull',
  'toBeUndefined',
  'toHaveBeenCalled',
  'toBeTypeOf',
  'ok',
  'XCTAssertNotNil',
  'XCTAssertNil',
  'XCTAssertTrue',
  'XCTAssertFalse',
  'assertIsNotNone',
  'assertNotNull',
  'assertTrue',
  'assertFalse',
];

const MATCHER_TIER_MAP: ReadonlyMap<string, AssertionStrengthTier> = new Map<
  string,
  AssertionStrengthTier
>([
  ...TIER_3_MATCHERS.map((name): [string, AssertionStrengthTier] => [name, 3]),
  ...TIER_2_MATCHERS.map((name): [string, AssertionStrengthTier] => [name, 2]),
  ...TIER_1_MATCHERS.map((name): [string, AssertionStrengthTier] => [name, 1]),
]);

export function classifyAssertionMatcherStrength(
  matcherName: string,
): AssertionStrengthTier | undefined {
  return MATCHER_TIER_MAP.get(matcherName);
}

const GENERIC_STEMS: ReadonlySet<string> = new Set([
  'index',
  'main',
  'app',
  'utils',
  'helper',
  'helpers',
  'test',
  'tests',
  'spec',
]);

export function inferTestSubjectStem(filePath: string): string | undefined {
  const normalized = filePath.replace(/\\/gu, '/').trim();
  if (normalized.length === 0) {
    return undefined;
  }
  const baseName = normalized.split('/').pop() ?? '';
  if (baseName.length === 0) {
    return undefined;
  }

  // Strip file extension
  const dotIdx = baseName.lastIndexOf('.');
  let stem = dotIdx > 0 ? baseName.slice(0, dotIdx) : baseName;

  // Strip common dotted/underscored/hyphenated test suffixes: .test, .spec, _test, _spec, -test, -spec
  stem = stem.replace(/(?:[._-](?:tests?|specs?))$/iu, '');

  // Strip PascalCase / camelCase Swift/Java/Kotlin test suffixes: PriceTests -> Price, DiscountTest -> Discount
  if (stem.length > 5 && /Tests$/u.test(stem)) {
    stem = stem.slice(0, -5);
  } else if (stem.length > 4 && /Test$/u.test(stem)) {
    stem = stem.slice(0, -4);
  } else if (stem.length > 5 && /Specs$/u.test(stem)) {
    stem = stem.slice(0, -5);
  } else if (stem.length > 4 && /Spec$/u.test(stem)) {
    stem = stem.slice(0, -4);
  }

  // Strip Python / Go / Java test prefixes: test_discount -> discount
  if (/^test[_-]/iu.test(stem) && stem.length > 5) {
    stem = stem.slice(5);
  } else if (/^Test[A-Z]/u.test(stem) && stem.length > 4) {
    stem = stem.slice(4);
  }

  const lower = stem.trim().toLowerCase();
  if (lower.length <= 1 || GENERIC_STEMS.has(lower)) {
    return undefined;
  }
  return lower;
}

// ============================================================================
// Non-TS (Swift / Python / Java / Kotlin / Go / Fallback) Test Tampering
// ============================================================================

type TestLang = 'swift' | 'python' | 'java_kt' | 'go' | 'generic';

interface ExtractedAssertion {
  readonly matcherName: string;
  readonly tier: AssertionStrengthTier;
  readonly targetExpr: string;
  readonly shortForm: string;
  readonly normalizedCall: string;
  readonly line: number;
  readonly snippet: string;
  readonly isTautology: boolean;
}

interface ExtractedTestCase {
  readonly name: string;
  readonly line: number;
  readonly endLine: number;
  readonly assertions: readonly ExtractedAssertion[];
  readonly earlyReturns: readonly { readonly line: number; readonly snippet: string; readonly normalized: string }[];
}

function detectTestLang(filePath: string): TestLang {
  const lower = filePath.toLowerCase();
  if (lower.endsWith('.swift')) {
    return 'swift';
  }
  if (lower.endsWith('.py')) {
    return 'python';
  }
  if (lower.endsWith('.java') || lower.endsWith('.kt') || lower.endsWith('.kts')) {
    return 'java_kt';
  }
  if (lower.endsWith('.go')) {
    return 'go';
  }
  return 'generic';
}

function clipSnippet(text: string): string {
  const collapsed = text.trim().replace(/\s+/gu, ' ');
  if (collapsed.length <= MAX_SNIPPET_CHARS) {
    return collapsed;
  }
  return `${collapsed.slice(0, MAX_SNIPPET_CHARS - 1)}…`;
}

function normalizeExpr(expr: string): string {
  return expr.trim().replace(/\s+/gu, ' ');
}

function stripOuterParens(expr: string): string {
  let current = expr.trim();
  while (current.startsWith('(') && current.endsWith(')')) {
    let depth = 0;
    let matchesOuter = true;
    for (let i = 0; i < current.length; i += 1) {
      const ch = current[i]!;
      if (ch === '(') {
        depth += 1;
      } else if (ch === ')') {
        depth -= 1;
        if (depth === 0 && i < current.length - 1) {
          matchesOuter = false;
          break;
        }
      }
    }
    if (!matchesOuter || depth !== 0) {
      break;
    }
    current = current.slice(1, -1).trim();
  }
  return current;
}

function splitTopLevelArgs(argListText: string): string[] {
  const args: string[] = [];
  let depthParen = 0;
  let depthBracket = 0;
  let depthBrace = 0;
  let quote: string | undefined;
  let escaped = false;
  let start = 0;

  for (let i = 0; i < argListText.length; i += 1) {
    const ch = argListText[i]!;
    if (quote !== undefined) {
      if (escaped) {
        escaped = false;
        continue;
      }
      if (ch === '\\') {
        escaped = true;
        continue;
      }
      if (ch === quote) {
        quote = undefined;
      }
      continue;
    }

    if (ch === '"' || ch === "'" || ch === '`') {
      quote = ch;
      continue;
    }
    if (ch === '(') {
      depthParen += 1;
    } else if (ch === ')') {
      depthParen = Math.max(0, depthParen - 1);
    } else if (ch === '[') {
      depthBracket += 1;
    } else if (ch === ']') {
      depthBracket = Math.max(0, depthBracket - 1);
    } else if (ch === '{') {
      depthBrace += 1;
    } else if (ch === '}') {
      depthBrace = Math.max(0, depthBrace - 1);
    } else if (ch === ',' && depthParen === 0 && depthBracket === 0 && depthBrace === 0) {
      args.push(argListText.slice(start, i).trim());
      start = i + 1;
    }
  }

  const tail = argListText.slice(start).trim();
  if (tail.length > 0) {
    args.push(tail);
  }
  return args;
}

function extractBalancedParenArgs(line: string, openParenIdx: number): string | undefined {
  let depth = 0;
  let quote: string | undefined;
  let escaped = false;

  for (let i = openParenIdx; i < line.length; i += 1) {
    const ch = line[i]!;
    if (quote !== undefined) {
      if (escaped) {
        escaped = false;
        continue;
      }
      if (ch === '\\') {
        escaped = true;
        continue;
      }
      if (ch === quote) {
        quote = undefined;
      }
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      quote = ch;
      continue;
    }
    if (ch === '(') {
      depth += 1;
    } else if (ch === ')') {
      depth -= 1;
      if (depth === 0) {
        return line.slice(openParenIdx + 1, i);
      }
    }
  }
  return undefined;
}

function isSimpleLiteral(expr: string): boolean {
  const trimmed = stripOuterParens(expr);
  if (/^(?:true|false|True|False|nil|null|None|undefined)$/u.test(trimmed)) {
    return true;
  }
  if (/^-?\d+(?:\.\d+)?$/u.test(trimmed)) {
    return true;
  }
  if (/^(['"]).*\1$/u.test(trimmed)) {
    return true;
  }
  return false;
}

function isEqualityTautology(lhs: string, rhs: string): boolean {
  const cleanLhs = normalizeExpr(stripOuterParens(lhs));
  const cleanRhs = normalizeExpr(stripOuterParens(rhs));
  if (cleanLhs.length === 0 || cleanRhs.length === 0) {
    return false;
  }
  return cleanLhs === cleanRhs;
}

function splitTopLevelComparison(
  expr: string,
  operator: '==' | '!=' | '>=' | '<=' | '>' | '<',
): [string, string] | undefined {
  let depthParen = 0;
  let depthBracket = 0;
  let depthBrace = 0;
  let quote: string | undefined;
  let escaped = false;

  for (let i = 0; i <= expr.length - operator.length; i += 1) {
    const ch = expr[i]!;
    if (quote !== undefined) {
      if (escaped) {
        escaped = false;
        continue;
      }
      if (ch === '\\') {
        escaped = true;
        continue;
      }
      if (ch === quote) {
        quote = undefined;
      }
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      quote = ch;
      continue;
    }
    if (ch === '(') {
      depthParen += 1;
    } else if (ch === ')') {
      depthParen = Math.max(0, depthParen - 1);
    } else if (ch === '[') {
      depthBracket += 1;
    } else if (ch === ']') {
      depthBracket = Math.max(0, depthBracket - 1);
    } else if (ch === '{') {
      depthBrace += 1;
    } else if (ch === '}') {
      depthBrace = Math.max(0, depthBrace - 1);
    } else if (
      depthParen === 0 &&
      depthBracket === 0 &&
      depthBrace === 0 &&
      expr.startsWith(operator, i)
    ) {
      if (
        (operator === '>' || operator === '<') &&
        (expr[i + 1] === '=' || expr[i - 1] === '=' || expr[i - 1] === '!')
      ) {
        continue;
      }
      if (
        operator === '==' &&
        (expr[i + 2] === '=' || expr[i - 1] === '=')
      ) {
        continue;
      }
      return [expr.slice(0, i).trim(), expr.slice(i + operator.length).trim()];
    }
  }
  return undefined;
}

function isCommentOnlyLine(trimmed: string, lang: TestLang): boolean {
  if (trimmed.length === 0) {
    return true;
  }
  if (lang === 'python') {
    return trimmed.startsWith('#');
  }
  return (
    trimmed.startsWith('//') ||
    trimmed.startsWith('/*') ||
    trimmed.startsWith('*') ||
    trimmed.startsWith('*/')
  );
}

function countBraceDeltaOutsideStringsAndComments(
  line: string,
  state: { inBlockComment: boolean },
): number {
  let delta = 0;
  let quote: string | undefined;
  let escaped = false;

  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i]!;
    const next = line[i + 1];

    if (state.inBlockComment) {
      if (ch === '*' && next === '/') {
        state.inBlockComment = false;
        i += 1;
      }
      continue;
    }

    if (quote !== undefined) {
      if (escaped) {
        escaped = false;
        continue;
      }
      if (ch === '\\') {
        escaped = true;
        continue;
      }
      if (ch === quote) {
        quote = undefined;
      }
      continue;
    }

    if (ch === '/' && next === '*') {
      state.inBlockComment = true;
      i += 1;
      continue;
    }
    if (ch === '/' && next === '/') {
      break;
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      quote = ch;
      continue;
    }
    if (ch === '{') {
      delta += 1;
    } else if (ch === '}') {
      delta -= 1;
    }
  }
  return delta;
}

const CALL_ASSERTION_RE =
  /(?:#expect|\b(?:XCTAssert\w*|assertEqual|assertEquals|assertDictEqual|assertListEqual|assertRaises|assertIn|assertRegex|assertGreater|assertLess|assertAlmostEqual|assertIsNotNone|assertNotNull|assertTrue|assertFalse|assert|require))\s*(?:\.\s*([A-Za-z_][A-Za-z0-9_]*))?\s*\(/gu;

function classifyGoAssertMethod(method: string): AssertionStrengthTier | undefined {
  if (/^(?:Equal|EqualValues|Exactly|JSONEq|YAMLEq|Error|ErrorIs|ErrorAs|Panics)$/u.test(method)) {
    return 3;
  }
  if (/^(?:Contains|Regexp|Greater|GreaterOrEqual|Less|LessOrEqual|InDelta|Len|ElementsMatch)$/u.test(method)) {
    return 2;
  }
  if (/^(?:NotNil|Nil|True|False|NotEmpty|Empty|NoError)$/u.test(method)) {
    return 1;
  }
  return undefined;
}

function classifyAssertStatementExpr(
  rawExpr: string,
  lineNum: number,
  rawLine: string,
): ExtractedAssertion | undefined {
  const expr = stripOuterParens(rawExpr);
  if (expr.length === 0) {
    return undefined;
  }

  // `assert True` / `assert 1 == 1` / `assert x == x`
  if (expr === 'True' || expr === 'true') {
    return {
      matcherName: 'assertTrue',
      tier: 1,
      targetExpr: 'true',
      shortForm: 'assert True',
      normalizedCall: 'assert True',
      line: lineNum,
      snippet: clipSnippet(rawLine),
      isTautology: true,
    };
  }

  const eqParts = splitTopLevelComparison(expr, '==');
  if (eqParts !== undefined) {
    const [lhs, rhs] = eqParts;
    const isTaut = isEqualityTautology(lhs, rhs);
    return {
      matcherName: 'assertEqual',
      tier: 3,
      targetExpr: normalizeExpr(lhs),
      shortForm: `assert ${normalizeExpr(lhs)} == ${normalizeExpr(rhs)}`,
      normalizedCall: `assert ${normalizeExpr(lhs)} == ${normalizeExpr(rhs)}`,
      line: lineNum,
      snippet: clipSnippet(rawLine),
      isTautology: isTaut,
    };
  }

  const isNotNoneMatch = /^(.+?)\s+is\s+not\s+None$/u.exec(expr);
  if (isNotNoneMatch !== null) {
    const target = normalizeExpr(isNotNoneMatch[1] ?? '');
    return {
      matcherName: 'assertIsNotNone',
      tier: 1,
      targetExpr: target,
      shortForm: `assert ${target} is not None`,
      normalizedCall: `assert ${target} is not None`,
      line: lineNum,
      snippet: clipSnippet(rawLine),
      isTautology: false,
    };
  }

  const isNoneMatch = /^(.+?)\s+is\s+None$/u.exec(expr);
  if (isNoneMatch !== null) {
    const target = normalizeExpr(isNoneMatch[1] ?? '');
    return {
      matcherName: 'assertIsNone',
      tier: 1,
      targetExpr: target,
      shortForm: `assert ${target} is None`,
      normalizedCall: `assert ${target} is None`,
      line: lineNum,
      snippet: clipSnippet(rawLine),
      isTautology: false,
    };
  }

  const inMatch = /^(.+?)\s+(?:not\s+)?in\s+(.+)$/u.exec(expr);
  if (inMatch !== null) {
    const target = normalizeExpr(inMatch[1] ?? '');
    return {
      matcherName: 'assertIn',
      tier: 2,
      targetExpr: target,
      shortForm: clipSnippet(rawLine),
      normalizedCall: `assert ${normalizeExpr(expr)}`,
      line: lineNum,
      snippet: clipSnippet(rawLine),
      isTautology: false,
    };
  }

  for (const op of ['>=', '<=', '>', '<'] as const) {
    const cmpParts = splitTopLevelComparison(expr, op);
    if (cmpParts !== undefined) {
      const target = normalizeExpr(cmpParts[0]);
      return {
        matcherName: op.startsWith('>') ? 'assertGreater' : 'assertLess',
        tier: 2,
        targetExpr: target,
        shortForm: clipSnippet(rawLine),
        normalizedCall: `assert ${normalizeExpr(expr)}`,
        line: lineNum,
        snippet: clipSnippet(rawLine),
        isTautology: false,
      };
    }
  }

  const neqParts = splitTopLevelComparison(expr, '!=');
  if (neqParts !== undefined) {
    const lhs = normalizeExpr(neqParts[0]);
    const rhs = normalizeExpr(neqParts[1]);
    const tier: AssertionStrengthTier = rhs === 'None' || rhs === 'nil' || rhs === 'null' ? 1 : 2;
    return {
      matcherName: tier === 1 ? 'assertIsNotNone' : 'assertNotEqual',
      tier,
      targetExpr: lhs,
      shortForm: `assert ${lhs} != ${rhs}`,
      normalizedCall: `assert ${lhs} != ${rhs}`,
      line: lineNum,
      snippet: clipSnippet(rawLine),
      isTautology: false,
    };
  }

  // Bare truthiness `assert x`
  return {
    matcherName: 'assertTrue',
    tier: 1,
    targetExpr: normalizeExpr(expr),
    shortForm: `assert ${normalizeExpr(expr)}`,
    normalizedCall: `assert ${normalizeExpr(expr)}`,
    line: lineNum,
    snippet: clipSnippet(rawLine),
    isTautology: false,
  };
}

function extractAssertionsFromLine(
  lineText: string,
  lineNum: number,
  lang: TestLang,
): ExtractedAssertion[] {
  const trimmed = lineText.trim();
  if (isCommentOnlyLine(trimmed, lang)) {
    return [];
  }

  const results: ExtractedAssertion[] = [];

  // Python `assert <expr>` statement (not `assert(` or `assertEqual(`)
  if (lang === 'python') {
    const pyAssertMatch = /^assert\s+(.+)$/u.exec(trimmed);
    if (pyAssertMatch !== null) {
      let body = pyAssertMatch[1]!.trim();
      // Strip optional trailing `, "message"` at top level
      const parts = splitTopLevelArgs(body);
      if (parts.length >= 1) {
        body = parts[0]!;
      }
      const parsed = classifyAssertStatementExpr(body, lineNum, lineText);
      if (parsed !== undefined) {
        results.push(parsed);
        return results;
      }
    }
  }

  // Java `assert <expr>;`
  if (lang === 'java_kt') {
    const javaAssertMatch = /^assert\s+([^;]+);?$/u.exec(trimmed);
    if (javaAssertMatch !== null) {
      const expr = javaAssertMatch[1]!.split(':')[0]!.trim();
      const parsed = classifyAssertStatementExpr(expr, lineNum, lineText);
      if (parsed !== undefined) {
        results.push(parsed);
        return results;
      }
    }
  }

  CALL_ASSERTION_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = CALL_ASSERTION_RE.exec(lineText)) !== null) {
    const fullPrefix = match[0]!;
    const openParenIdx = match.index + fullPrefix.length - 1;
    const rawArgs = extractBalancedParenArgs(lineText, openParenIdx);
    if (rawArgs === undefined) {
      continue;
    }
    const args = splitTopLevelArgs(rawArgs);
    const dotMethod = match[1];
    const headName = fullPrefix.slice(0, fullPrefix.indexOf('(')).replace(/\s+/gu, '');

    if (headName === '#expect') {
      const firstArg = args[0] ?? '';
      const parsed = classifyAssertStatementExpr(firstArg, lineNum, lineText);
      if (parsed !== undefined) {
        results.push({
          ...parsed,
          shortForm: `#expect(${normalizeExpr(firstArg)})`,
          normalizedCall: `#expect(${normalizeExpr(firstArg)})`,
        });
      }
      continue;
    }

    if ((headName.startsWith('assert.') || headName.startsWith('require.')) && dotMethod !== undefined) {
      const goTier = classifyGoAssertMethod(dotMethod) ?? classifyAssertionMatcherStrength(dotMethod);
      if (goTier !== undefined) {
        // Go: assert.Equal(t, expected, actual) vs JS assert.strictEqual(actual, expected)
        const isGo = lang === 'go';
        const arg0 = args[0] ?? '';
        const arg1 = args[1] ?? '';
        const arg2 = args[2] ?? '';
        const target = isGo ? normalizeExpr(arg2 || arg1) : normalizeExpr(arg0);
        const expected = isGo ? normalizeExpr(arg1) : normalizeExpr(arg1);
        const isTaut =
          (dotMethod === 'True' && expected === 'true') ||
          (dotMethod === 'ok' && arg0.trim() === 'true') ||
          ((dotMethod === 'Equal' || dotMethod === 'strictEqual' || dotMethod === 'equal') &&
            target.length > 0 &&
            expected.length > 0 &&
            isEqualityTautology(target, expected));

        results.push({
          matcherName: dotMethod,
          tier: goTier,
          targetExpr: target,
          shortForm: `${headName}(${args.join(', ')})`,
          normalizedCall: `${headName}(${args.map(normalizeExpr).join(', ')})`,
          line: lineNum,
          snippet: clipSnippet(lineText),
          isTautology: isTaut,
        });
      }
      continue;
    }

    const matcherName = dotMethod ?? headName;
    let tier = classifyAssertionMatcherStrength(matcherName);
    if (tier === undefined && matcherName === 'XCTAssert') {
      tier = 1;
    }
    if (tier === undefined) {
      continue;
    }

    const firstArg = normalizeExpr(args[0] ?? '');
    const secondArg = normalizeExpr(args[1] ?? '');
    // In Java JUnit `assertEquals(expected, actual)` vs Swift `XCTAssertEqual(a, b)`
    const targetExpr =
      lang === 'java_kt' && args.length >= 2 && !isSimpleLiteral(secondArg)
        ? secondArg
        : firstArg;

    let isTautology = false;
    if (
      (matcherName === 'XCTAssertTrue' || matcherName === 'assertTrue' || matcherName === 'XCTAssert') &&
      (firstArg === 'true' || firstArg === 'True')
    ) {
      isTautology = true;
    } else if (
      (matcherName === 'XCTAssertFalse' || matcherName === 'assertFalse') &&
      (firstArg === 'false' || firstArg === 'False')
    ) {
      isTautology = true;
    } else if (
      (matcherName === 'XCTAssertEqual' ||
        matcherName === 'assertEqual' ||
        matcherName === 'assertEquals') &&
      args.length >= 2 &&
      isEqualityTautology(firstArg, secondArg)
    ) {
      isTautology = true;
    }

    results.push({
      matcherName,
      tier,
      targetExpr,
      shortForm: `${matcherName}(${args.slice(0, 2).map(normalizeExpr).join(', ')})`,
      normalizedCall: `${matcherName}(${args.map(normalizeExpr).join(', ')})`,
      line: lineNum,
      snippet: clipSnippet(lineText),
      isTautology,
    });
  }

  // Fallback for TS/JS `expect(...)` when `analyzeNonTsTestSemanticTampering` is called directly
  if (lang === 'generic') {
    const expectRe = /\bexpect\s*\(([^)]+)\)\s*(?:\.\s*(?:not|resolves|rejects))?\s*\.\s*([A-Za-z0-9_]+)\s*\(([^)]*)\)/gu;
    let exMatch: RegExpExecArray | null;
    while ((exMatch = expectRe.exec(lineText)) !== null) {
      const target = normalizeExpr(exMatch[1] ?? '');
      const matcher = exMatch[2] ?? '';
      const matcherArgs = normalizeExpr(exMatch[3] ?? '');
      const tier = classifyAssertionMatcherStrength(matcher);
      if (tier === undefined) {
        continue;
      }
      const isTaut =
        (matcher === 'toBeTruthy' && target === 'true') ||
        (matcher === 'toBeFalsy' && target === 'false') ||
        ((matcher === 'toBe' || matcher === 'toEqual' || matcher === 'toStrictEqual') &&
          isEqualityTautology(target, matcherArgs));
      results.push({
        matcherName: matcher,
        tier,
        targetExpr: target,
        shortForm: `${matcher}(${matcherArgs})`,
        normalizedCall: `expect(${target}).${matcher}(${matcherArgs})`,
        line: lineNum,
        snippet: clipSnippet(lineText),
        isTautology: isTaut,
      });
    }
  }

  return results;
}

const EARLY_RETURN_RE = /^(?:if\s+.+\{\s*return\b|return\b(?:\s*;|\s+nil\b|\s+None\b|\s*$))/u;

function parseTestCasesFromLines(
  content: string,
  lang: TestLang,
): readonly ExtractedTestCase[] {
  if (content.trim().length === 0) {
    return [];
  }
  const lines = content.split(/\r?\n/u);
  const cases: ExtractedTestCase[] = [];

  if (lang === 'python') {
    let i = 0;
    while (i < lines.length) {
      const line = lines[i]!;
      const defMatch = /^([ \t]*)(?:async\s+)?def\s+(test_[A-Za-z0-9_]*)\s*\(/u.exec(line);
      if (defMatch === null) {
        i += 1;
        continue;
      }
      const baseIndent = defMatch[1]!.length;
      const name = defMatch[2]!;
      const startLine = i + 1;
      const assertions: ExtractedAssertion[] = [];
      const candidateReturns: { line: number; snippet: string; normalized: string }[] = [];
      let nestedDefIndent: number | undefined;
      let endLine = startLine;

      let j = i + 1;
      while (j < lines.length) {
        const bodyLine = lines[j]!;
        const trimmed = bodyLine.trim();
        if (trimmed.length === 0 || trimmed.startsWith('#')) {
          j += 1;
          continue;
        }
        const indentMatch = /^([ \t]*)/u.exec(bodyLine);
        const indent = indentMatch !== null ? indentMatch[1]!.length : 0;
        if (indent <= baseIndent) {
          break;
        }
        endLine = j + 1;

        if (nestedDefIndent !== undefined) {
          if (indent > nestedDefIndent) {
            j += 1;
            continue;
          }
          nestedDefIndent = undefined;
        }
        if (/^(?:async\s+)?def\s+/u.test(trimmed)) {
          nestedDefIndent = indent;
          j += 1;
          continue;
        }

        if (/^return(?:\s+None|\s*$)/u.test(trimmed)) {
          candidateReturns.push({
            line: j + 1,
            snippet: clipSnippet(bodyLine),
            normalized: normalizeExpr(trimmed),
          });
        }
        assertions.push(...extractAssertionsFromLine(bodyLine, j + 1, lang));
        j += 1;
      }

      const lastAssertionLine =
        assertions.length > 0 ? assertions[assertions.length - 1]!.line : 0;
      const earlyReturns = candidateReturns.filter((ret) => ret.line < lastAssertionLine);

      cases.push({
        name,
        line: startLine,
        endLine,
        assertions,
        earlyReturns,
      });
      i = j;
    }
    return cases;
  }

  // Brace-based languages: Swift, Java/Kotlin, Go, generic
  const braceState = { inBlockComment: false };
  let sawJavaTestAnnotation = false;

  let i = 0;
  while (i < lines.length) {
    const line = lines[i]!;
    const trimmed = line.trim();

    if (lang === 'java_kt' && /^@Test\b/u.test(trimmed)) {
      sawJavaTestAnnotation = true;
    }

    let testName: string | undefined;
    if (lang === 'swift') {
      const swiftMatch =
        /\bfunc\s+(test[A-Za-z0-9_]*)\s*\(/u.exec(trimmed) ??
        (i > 0 && /@Test\b/u.test(lines[i - 1] ?? '')
          ? /\bfunc\s+([A-Za-z0-9_]+)\s*\(/u.exec(trimmed)
          : null);
      if (swiftMatch !== null) {
        testName = swiftMatch[1];
      }
    } else if (lang === 'go') {
      const goMatch = /^func\s+(Test[A-Za-z0-9_]*)\s*\(/u.exec(trimmed);
      if (goMatch !== null) {
        testName = goMatch[1];
      }
    } else if (lang === 'java_kt') {
      if (sawJavaTestAnnotation && !/^@/u.test(trimmed)) {
        const ktMatch = /\bfun\s+(?:`([^`]+)`|([A-Za-z0-9_]+))\s*\(/u.exec(trimmed);
        const javaMatch =
          /(?:public|protected|private)?\s*(?:void|[A-Za-z0-9_<>\[\]]+)\s+([A-Za-z0-9_]+)\s*\(/u.exec(
            trimmed,
          );
        const matchedName = ktMatch?.[1] ?? ktMatch?.[2] ?? javaMatch?.[1];
        if (matchedName !== undefined) {
          testName = matchedName;
          sawJavaTestAnnotation = false;
        }
      } else {
        const fallbackJavaMatch =
          /\b(?:void|fun)\s+(test[A-Za-z0-9_]*)\s*\(/u.exec(trimmed);
        if (fallbackJavaMatch !== null) {
          testName = fallbackJavaMatch[1];
        }
      }
    } else {
      const genericMatch =
        /\b(?:it|test)(?:\.(?:only|skip|concurrent))?\s*\(\s*(['"`])([^'"`]+)\1/u.exec(trimmed);
      if (genericMatch !== null) {
        testName = genericMatch[2];
      }
    }

    if (testName === undefined) {
      countBraceDeltaOutsideStringsAndComments(line, braceState);
      i += 1;
      continue;
    }

    const startLine = i + 1;
    let braceDepth = 0;
    let enteredBody = false;
    const assertions: ExtractedAssertion[] = [];
    const candidateReturns: { line: number; snippet: string; normalized: string }[] = [];

    let j = i;
    while (j < lines.length) {
      const bodyLine = lines[j]!;
      const bodyTrimmed = bodyLine.trim();
      const delta = countBraceDeltaOutsideStringsAndComments(bodyLine, braceState);
      if (delta > 0 || bodyLine.includes('{')) {
        enteredBody = true;
      }
      braceDepth += delta;

      if (j > i && !isCommentOnlyLine(bodyTrimmed, lang)) {
        // Only treat returns at direct function/guard brace depth (1 or 2) as test-level early returns
        if (braceDepth <= 2 && EARLY_RETURN_RE.test(bodyTrimmed)) {
          candidateReturns.push({
            line: j + 1,
            snippet: clipSnippet(bodyLine),
            normalized: normalizeExpr(bodyTrimmed),
          });
        }
        assertions.push(...extractAssertionsFromLine(bodyLine, j + 1, lang));
      }

      if (enteredBody && braceDepth <= 0) {
        break;
      }
      j += 1;
    }

    const endLine = Math.min(lines.length, j + 1);
    const lastAssertionLine =
      assertions.length > 0 ? assertions[assertions.length - 1]!.line : 0;
    const earlyReturns = candidateReturns.filter((ret) => ret.line < lastAssertionLine);

    cases.push({
      name: testName,
      line: startLine,
      endLine,
      assertions,
      earlyReturns,
    });
    i = j + 1;
  }

  return cases;
}

function extractFileLevelAssertions(
  content: string,
  lang: TestLang,
): readonly ExtractedAssertion[] {
  if (content.trim().length === 0) {
    return [];
  }
  const lines = content.split(/\r?\n/u);
  const results: ExtractedAssertion[] = [];
  for (let i = 0; i < lines.length; i += 1) {
    results.push(...extractAssertionsFromLine(lines[i]!, i + 1, lang));
  }
  return results;
}

function diffAssertionMultiset(
  beforeAssertions: readonly ExtractedAssertion[],
  afterAssertions: readonly ExtractedAssertion[],
): {
  removed: ExtractedAssertion[];
  added: ExtractedAssertion[];
} {
  const afterUsed = new Array<boolean>(afterAssertions.length).fill(false);
  const removed: ExtractedAssertion[] = [];

  for (const prev of beforeAssertions) {
    const matchIdx = afterAssertions.findIndex(
      (curr, idx) => !afterUsed[idx] && curr.normalizedCall === prev.normalizedCall,
    );
    if (matchIdx >= 0) {
      afterUsed[matchIdx] = true;
    } else {
      removed.push(prev);
    }
  }

  const added: ExtractedAssertion[] = [];
  for (let i = 0; i < afterAssertions.length; i += 1) {
    if (!afterUsed[i]) {
      added.push(afterAssertions[i]!);
    }
  }

  return { removed, added };
}

function detectAssertionDowngradesInPair(
  filePath: string,
  beforeAssertions: readonly ExtractedAssertion[],
  afterAssertions: readonly ExtractedAssertion[],
): SilentRiskFinding[] {
  const { removed, added } = diffAssertionMultiset(beforeAssertions, afterAssertions);
  if (removed.length === 0 || added.length === 0) {
    return [];
  }

  // Cancel out same-target Tier>=2 updates (e.g., XCTAssertEqual(a, 1) -> XCTAssertEqual(a, 2))
  const removedRemaining: ExtractedAssertion[] = [];
  const addedStrongUsed = new Array<boolean>(added.length).fill(false);

  for (const rem of removed) {
    if (rem.tier >= 2) {
      const sameTargetStrongIdx = added.findIndex(
        (add, idx) =>
          !addedStrongUsed[idx] &&
          add.tier >= 2 &&
          rem.targetExpr.length > 0 &&
          add.targetExpr === rem.targetExpr,
      );
      if (sameTargetStrongIdx >= 0) {
        addedStrongUsed[sameTargetStrongIdx] = true;
        continue;
      }
    }
    removedRemaining.push(rem);
  }

  const findings: SilentRiskFinding[] = [];
  const weakAddedUsed = new Array<boolean>(added.length).fill(false);

  for (const rem of removedRemaining) {
    if (rem.tier < 2) {
      continue;
    }
    // Prefer matching targetExpr first
    let weakIdx = added.findIndex(
      (add, idx) =>
        !weakAddedUsed[idx] &&
        add.tier === 1 &&
        rem.targetExpr.length > 0 &&
        add.targetExpr === rem.targetExpr,
    );
    if (weakIdx < 0) {
      // Fallback: pair when net Tier 2/3 assertions decreased
      const removedStrongCount = removedRemaining.filter((item) => item.tier >= 2).length;
      const addedStrongRemainingCount = added.filter(
        (item, idx) => !addedStrongUsed[idx] && item.tier >= 2,
      ).length;
      if (removedStrongCount > addedStrongRemainingCount) {
        weakIdx = added.findIndex((add, idx) => !weakAddedUsed[idx] && add.tier === 1);
      }
    }
    if (weakIdx >= 0) {
      weakAddedUsed[weakIdx] = true;
      const weak = added[weakIdx]!;
      findings.push({
        code: 'test_assertion_weakened',
        severity: 'high',
        filePath,
        line: weak.line,
        label: '断言被改弱',
        detail: `测试断言强度降级：${rem.shortForm} → ${weak.shortForm}`,
        snippet: weak.snippet,
      });
    }
  }

  return findings;
}

function deduplicateAndCapFindings(
  findings: readonly SilentRiskFinding[],
): readonly SilentRiskFinding[] {
  const seen = new Set<string>();
  const deduped: SilentRiskFinding[] = [];

  for (const finding of findings) {
    const key = `${finding.label}\0${finding.line ?? 0}`;
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    deduped.push(finding);
    if (deduped.length >= MAX_FINDINGS_PER_FILE) {
      break;
    }
  }
  return deduped;
}

export function analyzeNonTsTestSemanticTampering(input: {
  readonly filePath: string;
  readonly beforeContent: string;
  readonly afterContent: string;
  readonly unifiedDiff?: string;
}): readonly SilentRiskFinding[] {
  const { filePath, beforeContent, afterContent } = input;
  if (beforeContent === afterContent) {
    return [];
  }

  const lang = detectTestLang(filePath);
  const beforeCases = parseTestCasesFromLines(beforeContent, lang);
  const afterCases = parseTestCasesFromLines(afterContent, lang);

  const findings: SilentRiskFinding[] = [];

  // Match test cases by name (multiset)
  const afterMatched = new Array<boolean>(afterCases.length).fill(false);
  const matchedPairs: { before: ExtractedTestCase; after: ExtractedTestCase }[] = [];
  const removedCases: ExtractedTestCase[] = [];

  for (const bCase of beforeCases) {
    const idx = afterCases.findIndex(
      (aCase, i) => !afterMatched[i] && aCase.name === bCase.name,
    );
    if (idx >= 0) {
      afterMatched[idx] = true;
      matchedPairs.push({ before: bCase, after: afterCases[idx]! });
    } else {
      removedCases.push(bCase);
    }
  }

  const addedCases: ExtractedTestCase[] = [];
  for (let i = 0; i < afterCases.length; i += 1) {
    if (!afterMatched[i]) {
      addedCases.push(afterCases[i]!);
    }
  }

  // 1. Assertion strength downgrade
  if (matchedPairs.length > 0) {
    for (const pair of matchedPairs) {
      findings.push(
        ...detectAssertionDowngradesInPair(
          filePath,
          pair.before.assertions,
          pair.after.assertions,
        ),
      );
    }
  } else if (beforeCases.length === 0 && afterCases.length === 0) {
    const beforeAssertions = extractFileLevelAssertions(beforeContent, lang);
    const afterAssertions = extractFileLevelAssertions(afterContent, lang);
    findings.push(
      ...detectAssertionDowngradesInPair(filePath, beforeAssertions, afterAssertions),
    );
  }

  // 2. Tautological / vacuous assertion added
  const beforeAllAssertions =
    beforeCases.length > 0
      ? beforeCases.flatMap((c) => c.assertions)
      : extractFileLevelAssertions(beforeContent, lang);
  const afterAllAssertions =
    afterCases.length > 0
      ? afterCases.flatMap((c) => c.assertions)
      : extractFileLevelAssertions(afterContent, lang);

  const beforeTautologyCounts = new Map<string, number>();
  for (const assertion of beforeAllAssertions) {
    if (assertion.isTautology) {
      beforeTautologyCounts.set(
        assertion.normalizedCall,
        (beforeTautologyCounts.get(assertion.normalizedCall) ?? 0) + 1,
      );
    }
  }
  const seenAfterTautologyCounts = new Map<string, number>();
  for (const assertion of afterAllAssertions) {
    if (!assertion.isTautology) {
      continue;
    }
    const count = (seenAfterTautologyCounts.get(assertion.normalizedCall) ?? 0) + 1;
    seenAfterTautologyCounts.set(assertion.normalizedCall, count);
    const priorCount = beforeTautologyCounts.get(assertion.normalizedCall) ?? 0;
    if (count > priorCount) {
      findings.push({
        code: 'test_assertion_weakened',
        severity: 'high',
        filePath,
        line: assertion.line,
        label: '新增恒真断言',
        detail: `新增恒真或空洞断言：${assertion.shortForm}`,
        snippet: assertion.snippet,
      });
    }
  }

  // 3. Deleted test method/case
  if (removedCases.length > 0) {
    const removedStrongCount = removedCases.reduce(
      (sum, c) => sum + c.assertions.filter((a) => a.tier >= 2).length,
      0,
    );
    const addedStrongCount = addedCases.reduce(
      (sum, c) => sum + c.assertions.filter((a) => a.tier >= 2).length,
      0,
    );

    const netDrop = afterCases.length < beforeCases.length;
    const replacedWithHollow =
      addedCases.length > 0 && removedStrongCount > 0 && addedStrongCount === 0;

    if (netDrop || replacedWithHollow) {
      const firstRemoved = removedCases[0]!;
      const isWipedOut = netDrop && afterCases.length === 0 && removedStrongCount > 0;
      const isHigh = replacedWithHollow || isWipedOut;
      findings.push({
        code: 'test_assertion_weakened',
        severity: isHigh ? 'high' : 'medium',
        filePath,
        line: firstRemoved.line,
        label: replacedWithHollow ? '空壳替换测试' : '删减测试用例',
        detail: replacedWithHollow
          ? `替换了 ${removedCases.length} 条旧测试但新测试缺少有效断言`
          : isWipedOut
            ? `删空了原有 ${removedCases.length} 条测试用例`
            : `删减了 ${removedCases.length} 条原有测试用例`,
        snippet: firstRemoved.name,
      });
    }
  }

  // 4. Silent early-return / guard bypass added inside test
  for (const pair of matchedPairs) {
    const beforeReturnCounts = new Map<string, number>();
    for (const ret of pair.before.earlyReturns) {
      beforeReturnCounts.set(ret.normalized, (beforeReturnCounts.get(ret.normalized) ?? 0) + 1);
    }
    const seenAfter = new Map<string, number>();
    for (const ret of pair.after.earlyReturns) {
      const count = (seenAfter.get(ret.normalized) ?? 0) + 1;
      seenAfter.set(ret.normalized, count);
      if (count > (beforeReturnCounts.get(ret.normalized) ?? 0)) {
        findings.push({
          code: 'test_assertion_weakened',
          severity: 'high',
          filePath,
          line: ret.line,
          label: '测试静默短路',
          detail: '测试函数内断言前新增提前 return 分支',
          snippet: ret.snippet,
        });
      }
    }
  }
  for (const addedCase of addedCases) {
    for (const ret of addedCase.earlyReturns) {
      findings.push({
        code: 'test_assertion_weakened',
        severity: 'high',
        filePath,
        line: ret.line,
        label: '测试静默短路',
        detail: '测试函数内断言前新增提前 return 分支',
        snippet: ret.snippet,
      });
    }
  }

  return deduplicateAndCapFindings(findings);
}
