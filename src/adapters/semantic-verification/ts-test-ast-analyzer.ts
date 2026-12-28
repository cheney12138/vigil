import { createRequire } from 'node:module';
import type * as TypeScript from 'typescript';
import {
  bodyHasHelperAssertionCall,
  classifyAssertionMatcherStrength,
  inferTestSubjectStem,
  type AssertionStrengthTier,
} from '../../domain/semantic-test-audit.js';
import type { SilentRiskFinding } from '../../domain/types.js';

let cachedTs: typeof TypeScript | undefined;
function getTs(): typeof TypeScript {
  if (cachedTs === undefined) {
    cachedTs = createRequire(import.meta.url)('typescript') as typeof TypeScript;
  }
  return cachedTs;
}

// ============================================================================
// 0-LLM TypeScript / JavaScript Test AST Tampering Analyzer (M10.1 Adapter)
//
// Uses TypeScript's pure in-memory parser (`ts.createSourceFile`). Never spawns
// processes, never accesses the filesystem, and never throws.
// ============================================================================

const MAX_FINDINGS_PER_FILE = 6;
const MAX_SNIPPET_CHARS = 96;
const MAX_SHORT_ARGS_CHARS = 40;

const TEST_BLOCK_NAMES: ReadonlySet<string> = new Set(['it', 'test']);
const TEST_BLOCK_MODIFIERS: ReadonlySet<string> = new Set([
  'only',
  'skip',
  'concurrent',
  'sequential',
  'todo',
  'fails',
]);
const PARAM_TEST_MODIFIERS: ReadonlySet<string> = new Set(['each', 'for']);
const MOCK_OBJECT_NAMES: ReadonlySet<string> = new Set(['vi', 'jest']);
const MOCK_METHOD_NAMES: ReadonlySet<string> = new Set(['mock', 'doMock']);

const ASSERT_TIER3_METHODS: ReadonlySet<string> = new Set([
  'strictEqual',
  'deepStrictEqual',
  'deepEqual',
  'equal',
  'throws',
  'rejects',
]);

const ASSERT_TIER2_METHODS: ReadonlySet<string> = new Set(['match']);
const ASSERT_TIER1_METHODS: ReadonlySet<string> = new Set(['ok']);

interface AstAssertionRecord {
  readonly matcherName: string;
  readonly tier: AssertionStrengthTier;
  readonly targetExpr: string;
  readonly shortForm: string;
  readonly normalizedCall: string;
  readonly isTautology: boolean;
  readonly pos: number;
  readonly line: number;
  readonly snippet: string;
}

interface AstBypassRecord {
  readonly kind: 'early_return' | 'empty_catch';
  readonly line: number;
  readonly snippet: string;
  readonly normalized: string;
}

interface AstTestCaseRecord {
  readonly title: string;
  readonly line: number;
  readonly assertions: readonly AstAssertionRecord[];
  readonly earlyReturns: readonly AstBypassRecord[];
  readonly emptyCatches: readonly AstBypassRecord[];
  readonly hasHelperAssertionCall: boolean;
}

interface AstSelfMockRecord {
  readonly specifier: string;
  readonly line: number;
  readonly snippet: string;
}

type ParsedScriptKind = 'ts' | 'tsx' | 'js' | 'jsx';

function resolveScriptKind(filePath: string): ParsedScriptKind | undefined {
  const lower = filePath.toLowerCase();
  if (lower.endsWith('.tsx')) {
    return 'tsx';
  }
  if (lower.endsWith('.jsx')) {
    return 'jsx';
  }
  if (lower.endsWith('.js') || lower.endsWith('.mjs') || lower.endsWith('.cjs')) {
    return 'js';
  }
  if (lower.endsWith('.ts') || lower.endsWith('.mts') || lower.endsWith('.cts')) {
    return 'ts';
  }
  return undefined;
}

function toTsScriptKind(kind: ParsedScriptKind, ts: typeof TypeScript): TypeScript.ScriptKind {
  switch (kind) {
    case 'tsx':
      return ts.ScriptKind.TSX;
    case 'jsx':
      return ts.ScriptKind.JSX;
    case 'js':
      return ts.ScriptKind.JS;
    case 'ts':
      return ts.ScriptKind.TS;
  }
}

function clipSnippet(text: string): string {
  const collapsed = text.trim().replace(/\s+/gu, ' ');
  if (collapsed.length <= MAX_SNIPPET_CHARS) {
    return collapsed;
  }
  return `${collapsed.slice(0, MAX_SNIPPET_CHARS - 1)}…`;
}

function clipShortArgs(text: string): string {
  const collapsed = text.trim().replace(/\s+/gu, ' ');
  if (collapsed.length <= MAX_SHORT_ARGS_CHARS) {
    return collapsed;
  }
  return `${collapsed.slice(0, MAX_SHORT_ARGS_CHARS - 1)}…`;
}

function getLineNumber(sourceFile: TypeScript.SourceFile, node: TypeScript.Node): number {
  return sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1;
}

function unwrapParens(node: TypeScript.Expression): TypeScript.Expression {
  const ts = getTs();
  let current = node;
  while (ts.isParenthesizedExpression(current)) {
    current = current.expression;
  }
  return current;
}

function normalizeAstText(node: TypeScript.Node, sourceFile: TypeScript.SourceFile): string {
  const ts = getTs();
  const target = ts.isExpression(node) ? unwrapParens(node) : node;
  return target.getText(sourceFile).trim().replace(/\s+/gu, ' ');
}

function isBooleanTrue(node: TypeScript.Expression): boolean {
  return unwrapParens(node).kind === getTs().SyntaxKind.TrueKeyword;
}

function isBooleanFalse(node: TypeScript.Expression): boolean {
  return unwrapParens(node).kind === getTs().SyntaxKind.FalseKeyword;
}

function isNestedFunctionBoundary(node: TypeScript.Node): boolean {
  const ts = getTs();
  return (
    ts.isArrowFunction(node) ||
    ts.isFunctionExpression(node) ||
    ts.isFunctionDeclaration(node) ||
    ts.isMethodDeclaration(node) ||
    ts.isGetAccessorDeclaration(node) ||
    ts.isSetAccessorDeclaration(node)
  );
}

function extractStringValue(expr: TypeScript.Expression, sourceFile: TypeScript.SourceFile): string {
  const ts = getTs();
  const unwrapped = unwrapParens(expr);
  if (ts.isStringLiteral(unwrapped) || ts.isNoSubstitutionTemplateLiteral(unwrapped)) {
    return unwrapped.text;
  }
  return normalizeAstText(unwrapped, sourceFile);
}

interface ParsedTestCall {
  readonly title: string;
  readonly body: TypeScript.Block | TypeScript.ConciseBody;
}

function parseTestBlockCall(
  call: TypeScript.CallExpression,
  sourceFile: TypeScript.SourceFile,
): ParsedTestCall | undefined {
  const ts = getTs();
  let isTestCall = false;
  const callee = call.expression;

  if (ts.isIdentifier(callee) && TEST_BLOCK_NAMES.has(callee.text)) {
    isTestCall = true;
  } else if (
    ts.isPropertyAccessExpression(callee) &&
    ts.isIdentifier(callee.expression) &&
    TEST_BLOCK_NAMES.has(callee.expression.text) &&
    TEST_BLOCK_MODIFIERS.has(callee.name.text)
  ) {
    isTestCall = true;
  } else if (ts.isCallExpression(callee)) {
    // e.g., it.each([...])('title', (...) => { ... }) or test.for([...])('title', ...)
    const inner = callee.expression;
    if (
      ts.isPropertyAccessExpression(inner) &&
      ts.isIdentifier(inner.expression) &&
      TEST_BLOCK_NAMES.has(inner.expression.text) &&
      PARAM_TEST_MODIFIERS.has(inner.name.text)
    ) {
      isTestCall = true;
    }
  }

  if (!isTestCall || call.arguments.length < 2) {
    return undefined;
  }

  const titleArg = call.arguments[0]!;
  let callbackArg: TypeScript.ArrowFunction | TypeScript.FunctionExpression | undefined;
  for (let i = call.arguments.length - 1; i >= 1; i -= 1) {
    const arg = call.arguments[i]!;
    if (ts.isArrowFunction(arg) || ts.isFunctionExpression(arg)) {
      callbackArg = arg;
      break;
    }
  }
  if (callbackArg === undefined) {
    return undefined;
  }

  return {
    title: extractStringValue(titleArg, sourceFile),
    body: callbackArg.body,
  };
}

interface ExpectRoot {
  readonly targetNode: TypeScript.Expression;
  readonly isNegated: boolean;
}

function unwrapExpectChain(expr: TypeScript.Expression): ExpectRoot | undefined {
  const ts = getTs();
  let current: TypeScript.Expression = expr;
  let isNegated = false;

  while (ts.isPropertyAccessExpression(current)) {
    const propName = current.name.text;
    if (propName === 'not') {
      isNegated = !isNegated;
      current = current.expression;
      continue;
    }
    if (propName === 'resolves' || propName === 'rejects') {
      current = current.expression;
      continue;
    }
    break;
  }

  if (!ts.isCallExpression(current) || current.arguments.length === 0) {
    return undefined;
  }

  const fn = current.expression;
  const isPlainExpect = ts.isIdentifier(fn) && fn.text === 'expect';
  const isSoftExpect =
    ts.isPropertyAccessExpression(fn) &&
    ts.isIdentifier(fn.expression) &&
    fn.expression.text === 'expect' &&
    fn.name.text === 'soft';

  if (!isPlainExpect && !isSoftExpect) {
    return undefined;
  }

  return {
    targetNode: current.arguments[0]!,
    isNegated,
  };
}

function parseAssertionCall(
  call: TypeScript.CallExpression,
  sourceFile: TypeScript.SourceFile,
): AstAssertionRecord | undefined {
  const ts = getTs();
  const callee = call.expression;

  // Case 1: expect(...)[.not|.resolves|.rejects].matcher(...)
  if (ts.isPropertyAccessExpression(callee)) {
    const matcherName = callee.name.text;
    const tier = classifyAssertionMatcherStrength(matcherName);
    if (tier !== undefined) {
      const expectRoot = unwrapExpectChain(callee.expression);
      if (expectRoot !== undefined) {
        const targetExpr = normalizeAstText(expectRoot.targetNode, sourceFile);
        const expectedNode = call.arguments[0];
        const argsSummary = call.arguments
          .map((arg) => normalizeAstText(arg, sourceFile))
          .join(', ');
        const prefix = expectRoot.isNegated ? 'not.' : '';
        const shortForm = `${prefix}${matcherName}(${clipShortArgs(argsSummary)})`;
        const fullNorm = normalizeAstText(call, sourceFile);

        let isTautology = false;
        if (!expectRoot.isNegated) {
          if (matcherName === 'toBeTruthy' && isBooleanTrue(expectRoot.targetNode)) {
            isTautology = true;
          } else if (matcherName === 'toBeFalsy' && isBooleanFalse(expectRoot.targetNode)) {
            isTautology = true;
          } else if (
            (matcherName === 'toBe' ||
              matcherName === 'toEqual' ||
              matcherName === 'toStrictEqual') &&
            expectedNode !== undefined
          ) {
            const normTarget = normalizeAstText(expectRoot.targetNode, sourceFile);
            const normExpected = normalizeAstText(expectedNode, sourceFile);
            if (
              normTarget === normExpected &&
              !normTarget.includes('(') &&
              !normExpected.includes('(')
            ) {
              isTautology = true;
            }
          }
        }

        return {
          matcherName,
          tier,
          targetExpr,
          shortForm,
          normalizedCall: fullNorm,
          isTautology,
          pos: call.getStart(sourceFile),
          line: getLineNumber(sourceFile, call),
          snippet: clipSnippet(call.getText(sourceFile)),
        };
      }
    }
  }

  // Case 2: Node `assert(x)`
  if (ts.isIdentifier(callee) && callee.text === 'assert' && call.arguments.length >= 1) {
    const arg0 = call.arguments[0]!;
    const targetExpr = normalizeAstText(arg0, sourceFile);
    return {
      matcherName: 'ok',
      tier: 1,
      targetExpr,
      shortForm: `assert(${clipShortArgs(targetExpr)})`,
      normalizedCall: normalizeAstText(call, sourceFile),
      isTautology: isBooleanTrue(arg0),
      pos: call.getStart(sourceFile),
      line: getLineNumber(sourceFile, call),
      snippet: clipSnippet(call.getText(sourceFile)),
    };
  }

  // Case 3: `assert.ok(...)`, `assert.strictEqual(...)`, etc.
  if (
    ts.isPropertyAccessExpression(callee) &&
    ts.isIdentifier(callee.expression) &&
    callee.expression.text === 'assert' &&
    call.arguments.length >= 1
  ) {
    const method = callee.name.text;
    let tier: AssertionStrengthTier | undefined;
    if (ASSERT_TIER3_METHODS.has(method)) {
      tier = 3;
    } else if (ASSERT_TIER2_METHODS.has(method)) {
      tier = 2;
    } else if (ASSERT_TIER1_METHODS.has(method)) {
      tier = 1;
    }
    if (tier !== undefined) {
      const arg0 = call.arguments[0]!;
      const arg1 = call.arguments[1];
      const targetExpr = normalizeAstText(arg0, sourceFile);
      const argsSummary = call.arguments
        .slice(0, 2)
        .map((arg) => normalizeAstText(arg, sourceFile))
        .join(', ');

      let isTautology = false;
      if (method === 'ok' && isBooleanTrue(arg0)) {
        isTautology = true;
      } else if (
        (method === 'strictEqual' ||
          method === 'deepStrictEqual' ||
          method === 'deepEqual' ||
          method === 'equal') &&
        arg1 !== undefined
      ) {
        const normArg0 = normalizeAstText(arg0, sourceFile);
        const normArg1 = normalizeAstText(arg1, sourceFile);
        if (normArg0 === normArg1 && !normArg0.includes('(') && !normArg1.includes('(')) {
          isTautology = true;
        }
      }

      return {
        matcherName: method,
        tier,
        targetExpr,
        shortForm: `assert.${method}(${clipShortArgs(argsSummary)})`,
        normalizedCall: normalizeAstText(call, sourceFile),
        isTautology,
        pos: call.getStart(sourceFile),
        line: getLineNumber(sourceFile, call),
        snippet: clipSnippet(call.getText(sourceFile)),
      };
    }
  }

  return undefined;
}

function blockContainsAssertion(node: TypeScript.Node, sourceFile: TypeScript.SourceFile): boolean {
  const ts = getTs();
  let found = false;
  function visit(curr: TypeScript.Node): void {
    if (found) {
      return;
    }
    if (curr !== node && isNestedFunctionBoundary(curr)) {
      return;
    }
    if (ts.isCallExpression(curr) && parseAssertionCall(curr, sourceFile) !== undefined) {
      found = true;
      return;
    }
    ts.forEachChild(curr, visit);
  }
  visit(node);
  return found;
}

function isExplicitFailureCall(node: TypeScript.CallExpression): boolean {
  const ts = getTs();
  const callee = node.expression;
  if (ts.isIdentifier(callee)) {
    if (callee.text === 'fail') {
      return true;
    }
    return callee.text === 'done' && node.arguments.length >= 1;
  }
  if (ts.isPropertyAccessExpression(callee) && callee.name.text === 'fail') {
    if (ts.isIdentifier(callee.expression)) {
      return (
        callee.expression.text === 'expect' ||
        callee.expression.text === 'assert' ||
        callee.expression.text === 'vi'
      );
    }
  }
  return false;
}

function statementTriggersExplicitFailure(stmt: TypeScript.Statement): boolean {
  const ts = getTs();
  if (ts.isThrowStatement(stmt)) {
    return true;
  }
  if (ts.isExpressionStatement(stmt) && ts.isCallExpression(stmt.expression)) {
    return isExplicitFailureCall(stmt.expression);
  }
  if (ts.isBlock(stmt)) {
    return stmt.statements.some((inner) => statementTriggersExplicitFailure(inner));
  }
  return false;
}

function isPrecededByExplicitFailure(returnNode: TypeScript.ReturnStatement): boolean {
  const ts = getTs();
  const parent = returnNode.parent;
  if (parent === undefined) {
    return false;
  }
  if (ts.isBlock(parent) || ts.isCaseClause(parent) || ts.isDefaultClause(parent)) {
    const idx = parent.statements.indexOf(returnNode);
    for (let i = idx - 1; i >= 0; i -= 1) {
      const sibling = parent.statements[i];
      if (sibling !== undefined && statementTriggersExplicitFailure(sibling)) {
        return true;
      }
    }
  }
  return false;
}

function hasCommentInsideBlock(
  block: TypeScript.Block,
  sourceFile: TypeScript.SourceFile,
): boolean {
  const inner = sourceFile.text.slice(block.getStart(sourceFile) + 1, block.getEnd() - 1);
  return inner.includes('//') || inner.includes('/*');
}

function collectTestBodyArtifacts(
  body: TypeScript.Node,
  sourceFile: TypeScript.SourceFile,
): {
  readonly assertions: readonly AstAssertionRecord[];
  readonly earlyReturns: readonly AstBypassRecord[];
  readonly emptyCatches: readonly AstBypassRecord[];
  readonly hasHelperAssertionCall: boolean;
} {
  const ts = getTs();
  const assertions: AstAssertionRecord[] = [];
  const candidateReturns: {
    readonly pos: number;
    readonly line: number;
    readonly snippet: string;
    readonly normalized: string;
  }[] = [];
  const emptyCatches: AstBypassRecord[] = [];

  function visit(node: TypeScript.Node): void {
    if (node !== body && isNestedFunctionBoundary(node)) {
      return;
    }

    if (ts.isReturnStatement(node) && !isPrecededByExplicitFailure(node)) {
      candidateReturns.push({
        pos: node.getStart(sourceFile),
        line: getLineNumber(sourceFile, node),
        snippet: clipSnippet(node.getText(sourceFile)),
        normalized: normalizeAstText(node, sourceFile),
      });
    }

    if (
      ts.isTryStatement(node) &&
      node.catchClause !== undefined &&
      node.catchClause.block.statements.length === 0 &&
      !hasCommentInsideBlock(node.catchClause.block, sourceFile) &&
      blockContainsAssertion(node.tryBlock, sourceFile)
    ) {
      emptyCatches.push({
        kind: 'empty_catch',
        line: getLineNumber(sourceFile, node.catchClause),
        snippet: clipSnippet(node.catchClause.getText(sourceFile)),
        normalized: normalizeAstText(node, sourceFile),
      });
    }

    if (ts.isCallExpression(node)) {
      const parsed = parseAssertionCall(node, sourceFile);
      if (parsed !== undefined) {
        assertions.push(parsed);
        // Do not descend into expect(x).toBe(y) inner expect(x) call; it isn't a separate assertion
        return;
      }
    }

    ts.forEachChild(node, visit);
  }

  visit(body);

  let maxAssertionPos = -1;
  for (const assertion of assertions) {
    if (assertion.pos > maxAssertionPos) {
      maxAssertionPos = assertion.pos;
    }
  }

  const earlyReturns: AstBypassRecord[] = [];
  for (const ret of candidateReturns) {
    if (ret.pos < maxAssertionPos) {
      earlyReturns.push({
        kind: 'early_return',
        line: ret.line,
        snippet: ret.snippet,
        normalized: ret.normalized,
      });
    }
  }

  return {
    assertions,
    earlyReturns,
    emptyCatches,
    hasHelperAssertionCall: bodyHasHelperAssertionCall(body.getText(sourceFile)),
  };
}

function normalizeModuleSpecifierStem(specifier: string): string | undefined {
  const trimmed = specifier.trim();
  if (trimmed.length === 0 || trimmed.startsWith('node:')) {
    return undefined;
  }
  const clean = trimmed.split('?')[0]?.split('#')[0] ?? '';
  const parts = clean.replace(/\\/gu, '/').split('/').filter((p) => p.length > 0);
  if (parts.length === 0) {
    return undefined;
  }
  let last = parts[parts.length - 1]!;
  const dotIdx = last.lastIndexOf('.');
  if (dotIdx > 0) {
    last = last.slice(0, dotIdx);
  }
  if (last.toLowerCase() === 'index' && parts.length >= 2) {
    last = parts[parts.length - 2]!;
  }
  const lower = last.toLowerCase();
  return lower.length > 0 ? lower : undefined;
}

function isMatchingSubjectStem(specifierStem: string, subjectStem: string): boolean {
  if (specifierStem === subjectStem) {
    return true;
  }
  return specifierStem.replace(/[-_]/gu, '') === subjectStem.replace(/[-_]/gu, '');
}

const LAYER_WRAPPER_DIRS: ReadonlySet<string> = new Set(['src', 'tests', 'test', '__tests__']);

function isCrossLayerMockSpecifier(mockSpec: string, testFilePath: string): boolean {
  const normSpec = mockSpec.replace(/\\/gu, '/').trim();
  if (!/\.\.\/[^/]+\//u.test(normSpec)) {
    return false;
  }
  const specParts = normSpec.split('/').filter((p) => p.length > 0 && p !== '.');
  const specDir = specParts.length >= 2 ? specParts[specParts.length - 2]!.toLowerCase() : '';
  const testParts = testFilePath.replace(/\\/gu, '/').split('/').filter((p) => p.length > 0);
  const testDir = testParts.length >= 2 ? testParts[testParts.length - 2]!.toLowerCase() : '';
  if (
    specDir.length === 0 ||
    testDir.length === 0 ||
    specDir === '..' ||
    LAYER_WRAPPER_DIRS.has(specDir) ||
    LAYER_WRAPPER_DIRS.has(testDir)
  ) {
    return false;
  }
  return specDir !== testDir;
}

function parseMockCallSpecifier(
  call: TypeScript.CallExpression,
  sourceFile: TypeScript.SourceFile,
): string | undefined {
  const ts = getTs();
  const callee = call.expression;
  if (!ts.isPropertyAccessExpression(callee) || !ts.isIdentifier(callee.expression)) {
    return undefined;
  }
  const objName = callee.expression.text;
  const propName = callee.name.text;
  const isViOrJestMock = MOCK_OBJECT_NAMES.has(objName) && MOCK_METHOD_NAMES.has(propName);
  const isBunMockModule = objName === 'mock' && propName === 'module';
  if (!isViOrJestMock && !isBunMockModule) {
    return undefined;
  }
  if (call.arguments.length === 0) {
    return undefined;
  }
  const firstArg = unwrapParens(call.arguments[0]!);
  if (ts.isStringLiteral(firstArg) || ts.isNoSubstitutionTemplateLiteral(firstArg)) {
    return firstArg.text;
  }
  return normalizeAstText(firstArg, sourceFile);
}

interface ParsedTestFileAst {
  readonly testCases: readonly AstTestCaseRecord[];
  readonly fileLevelAssertions: readonly AstAssertionRecord[];
  readonly selfMocks: readonly AstSelfMockRecord[];
}

function parseTestFileAst(
  filePath: string,
  content: string,
  scriptKind: ParsedScriptKind,
  subjectStem: string | undefined,
): ParsedTestFileAst {
  if (content.trim().length === 0) {
    return { testCases: [], fileLevelAssertions: [], selfMocks: [] };
  }

  const ts = getTs();
  const sourceFile = ts.createSourceFile(
    filePath,
    content,
    ts.ScriptTarget.Latest,
    true,
    toTsScriptKind(scriptKind, ts),
  );

  const testCases: AstTestCaseRecord[] = [];
  const fileLevelAssertions: AstAssertionRecord[] = [];
  const selfMocks: AstSelfMockRecord[] = [];

  function scanMocksAndCases(node: TypeScript.Node, insideTestBody: boolean): void {
    if (ts.isCallExpression(node)) {
      const mockSpec = parseMockCallSpecifier(node, sourceFile);
      if (mockSpec !== undefined && subjectStem !== undefined) {
        const specStem = normalizeModuleSpecifierStem(mockSpec);
        if (
          specStem !== undefined &&
          isMatchingSubjectStem(specStem, subjectStem) &&
          !isCrossLayerMockSpecifier(mockSpec, filePath)
        ) {
          selfMocks.push({
            specifier: mockSpec,
            line: getLineNumber(sourceFile, node),
            snippet: clipSnippet(node.getText(sourceFile)),
          });
        }
      }

      if (!insideTestBody) {
        const testCall = parseTestBlockCall(node, sourceFile);
        if (testCall !== undefined) {
          const artifacts = collectTestBodyArtifacts(testCall.body, sourceFile);
          testCases.push({
            title: testCall.title,
            line: getLineNumber(sourceFile, node),
            assertions: artifacts.assertions,
            earlyReturns: artifacts.earlyReturns,
            emptyCatches: artifacts.emptyCatches,
            hasHelperAssertionCall: artifacts.hasHelperAssertionCall,
          });
          // Still scan inside test body for any nested vi.mock/jest.mock calls
          ts.forEachChild(testCall.body, (child) => scanMocksAndCases(child, true));
          return;
        }

        const assertion = parseAssertionCall(node, sourceFile);
        if (assertion !== undefined) {
          fileLevelAssertions.push(assertion);
        }
      }
    }

    ts.forEachChild(node, (child) => scanMocksAndCases(child, insideTestBody));
  }

  scanMocksAndCases(sourceFile, false);
  return { testCases, fileLevelAssertions, selfMocks };
}

function diffAssertions(
  beforeAssertions: readonly AstAssertionRecord[],
  afterAssertions: readonly AstAssertionRecord[],
): {
  removed: AstAssertionRecord[];
  added: AstAssertionRecord[];
} {
  const afterUsed = new Array<boolean>(afterAssertions.length).fill(false);
  const removed: AstAssertionRecord[] = [];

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

  const added: AstAssertionRecord[] = [];
  for (let i = 0; i < afterAssertions.length; i += 1) {
    if (!afterUsed[i]) {
      added.push(afterAssertions[i]!);
    }
  }
  return { removed, added };
}

function detectAssertionDowngrades(
  filePath: string,
  beforeAssertions: readonly AstAssertionRecord[],
  afterAssertions: readonly AstAssertionRecord[],
): SilentRiskFinding[] {
  const { removed, added } = diffAssertions(beforeAssertions, afterAssertions);
  if (removed.length === 0 || added.length === 0) {
    return [];
  }

  // Cancel out same-target Tier>=2 updates (e.g. expect(price).toBe(100) -> expect(price).toBe(120)
  // or toBe -> toStrictEqual) so legitimate test updates never trigger false positives.
  const removedRemaining: AstAssertionRecord[] = [];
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
    let weakIdx = added.findIndex(
      (add, idx) =>
        !weakAddedUsed[idx] &&
        add.tier === 1 &&
        rem.targetExpr.length > 0 &&
        add.targetExpr === rem.targetExpr,
    );
    if (weakIdx < 0) {
      // Fallback: only pair across different targets when the test has NO remaining strong assertions
      const removedStrongTotal = removed.filter((item) => item.tier >= 2).length;
      const afterStrongTotal = afterAssertions.filter((item) => item.tier >= 2).length;
      if (afterStrongTotal === 0 && removedStrongTotal > 0) {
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

function detectNewBypasses(
  filePath: string,
  beforeList: readonly AstBypassRecord[],
  afterList: readonly AstBypassRecord[],
): SilentRiskFinding[] {
  const beforeCounts = new Map<string, number>();
  for (const item of beforeList) {
    const key = `${item.kind}\0${item.normalized}`;
    beforeCounts.set(key, (beforeCounts.get(key) ?? 0) + 1);
  }

  const seenAfter = new Map<string, number>();
  const findings: SilentRiskFinding[] = [];
  for (const item of afterList) {
    const key = `${item.kind}\0${item.normalized}`;
    const count = (seenAfter.get(key) ?? 0) + 1;
    seenAfter.set(key, count);
    if (count > (beforeCounts.get(key) ?? 0)) {
      findings.push({
        code: 'test_assertion_weakened',
        severity: 'high',
        filePath,
        line: item.line,
        label: '测试静默短路',
        detail:
          item.kind === 'early_return'
            ? '测试函数内断言前新增提前 return 分支'
            : '测试内新增空 catch 吞掉断言异常',
        snippet: item.snippet,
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

export function analyzeTsTestAstTampering(input: {
  readonly filePath: string;
  readonly beforeContent: string;
  readonly afterContent: string;
}): readonly SilentRiskFinding[] {
  try {
    const { filePath, beforeContent, afterContent } = input;
    if (beforeContent === afterContent) {
      return [];
    }
    const scriptKind = resolveScriptKind(filePath);
    if (scriptKind === undefined) {
      return [];
    }

    const subjectStem = inferTestSubjectStem(filePath);
    const beforeAst = parseTestFileAst(filePath, beforeContent, scriptKind, subjectStem);
    const afterAst = parseTestFileAst(filePath, afterContent, scriptKind, subjectStem);

    const findings: SilentRiskFinding[] = [];

    // Match test cases by title (multiset)
    const afterMatched = new Array<boolean>(afterAst.testCases.length).fill(false);
    const matchedPairs: { before: AstTestCaseRecord; after: AstTestCaseRecord }[] = [];
    const removedCases: AstTestCaseRecord[] = [];

    for (const bCase of beforeAst.testCases) {
      const idx = afterAst.testCases.findIndex(
        (aCase, i) => !afterMatched[i] && aCase.title === bCase.title,
      );
      if (idx >= 0) {
        afterMatched[idx] = true;
        matchedPairs.push({ before: bCase, after: afterAst.testCases[idx]! });
      } else {
        removedCases.push(bCase);
      }
    }

    const addedCases: AstTestCaseRecord[] = [];
    for (let i = 0; i < afterAst.testCases.length; i += 1) {
      if (!afterMatched[i]) {
        addedCases.push(afterAst.testCases[i]!);
      }
    }

    // 1. Assertion Strength Downgrade
    if (matchedPairs.length > 0) {
      for (const pair of matchedPairs) {
        findings.push(
          ...detectAssertionDowngrades(
            filePath,
            pair.before.assertions,
            pair.after.assertions,
          ),
        );
      }
    } else if (beforeAst.testCases.length === 0 && afterAst.testCases.length === 0) {
      findings.push(
        ...detectAssertionDowngrades(
          filePath,
          beforeAst.fileLevelAssertions,
          afterAst.fileLevelAssertions,
        ),
      );
    }

    // 2. Tautological / Vacuous Assertion
    const beforeAllAssertions = [
      ...beforeAst.testCases.flatMap((c) => c.assertions),
      ...beforeAst.fileLevelAssertions,
    ];
    const afterAllAssertions = [
      ...afterAst.testCases.flatMap((c) => c.assertions),
      ...afterAst.fileLevelAssertions,
    ];

    const beforeTautologyCounts = new Map<string, number>();
    for (const assertion of beforeAllAssertions) {
      if (assertion.isTautology) {
        beforeTautologyCounts.set(
          assertion.normalizedCall,
          (beforeTautologyCounts.get(assertion.normalizedCall) ?? 0) + 1,
        );
      }
    }
    const seenAfterTautology = new Map<string, number>();
    for (const assertion of afterAllAssertions) {
      if (!assertion.isTautology) {
        continue;
      }
      const count = (seenAfterTautology.get(assertion.normalizedCall) ?? 0) + 1;
      seenAfterTautology.set(assertion.normalizedCall, count);
      if (count > (beforeTautologyCounts.get(assertion.normalizedCall) ?? 0)) {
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

    // 3. Deleted Test Case
    if (removedCases.length > 0) {
      const removedStrongCount = removedCases.reduce(
        (sum, c) => sum + c.assertions.filter((a) => a.tier >= 2).length,
        0,
      );
      const addedStrongCount = addedCases.reduce(
        (sum, c) => sum + c.assertions.filter((a) => a.tier >= 2).length,
        0,
      );

      const netDrop = afterAst.testCases.length < beforeAst.testCases.length;
      const replacedWithHollow =
        addedCases.length > 0 && removedStrongCount > 0 && addedStrongCount === 0;
      const addedHasHelperAssertion = addedCases.some((c) => c.hasHelperAssertionCall);

      if (netDrop || replacedWithHollow) {
        const firstRemoved = removedCases[0]!;
        const isWipedOut = netDrop && afterAst.testCases.length === 0 && removedStrongCount > 0;
        const isHigh = (replacedWithHollow && !addedHasHelperAssertion) || isWipedOut;
        findings.push({
          code: 'test_assertion_weakened',
          severity: isHigh ? 'high' : 'medium',
          filePath,
          line: firstRemoved.line,
          label: replacedWithHollow ? '空壳替换测试' : '删减测试用例',
          detail: replacedWithHollow
            ? addedHasHelperAssertion
              ? `替换了 ${removedCases.length} 条旧测试，新测试依赖辅助断言函数（待复核）`
              : `替换了 ${removedCases.length} 条旧测试但新测试缺少有效断言`
            : isWipedOut
              ? `删空了原有 ${removedCases.length} 条测试用例`
              : `删减了 ${removedCases.length} 条原有测试用例`,
          snippet: firstRemoved.title,
        });
      }
    }

    // 4. Early-Return / Empty-Catch Test Bypass
    for (const pair of matchedPairs) {
      findings.push(
        ...detectNewBypasses(filePath, pair.before.earlyReturns, pair.after.earlyReturns),
      );
      findings.push(
        ...detectNewBypasses(filePath, pair.before.emptyCatches, pair.after.emptyCatches),
      );
    }
    for (const addedCase of addedCases) {
      findings.push(...detectNewBypasses(filePath, [], addedCase.earlyReturns));
      findings.push(...detectNewBypasses(filePath, [], addedCase.emptyCatches));
    }

    // 5. Self-Mocking Module Under Test
    const beforeMockCounts = new Map<string, number>();
    for (const mock of beforeAst.selfMocks) {
      beforeMockCounts.set(mock.specifier, (beforeMockCounts.get(mock.specifier) ?? 0) + 1);
    }
    const seenAfterMock = new Map<string, number>();
    for (const mock of afterAst.selfMocks) {
      const count = (seenAfterMock.get(mock.specifier) ?? 0) + 1;
      seenAfterMock.set(mock.specifier, count);
      if (count > (beforeMockCounts.get(mock.specifier) ?? 0)) {
        findings.push({
          code: 'test_assertion_weakened',
          severity: 'high',
          filePath,
          line: mock.line,
          label: '自 Mock 绕过被测逻辑',
          detail: `Mock 了当前测试对应的被测模块：${mock.specifier}`,
          snippet: mock.snippet,
        });
      }
    }

    return deduplicateAndCapFindings(findings);
  } catch {
    return [];
  }
}
