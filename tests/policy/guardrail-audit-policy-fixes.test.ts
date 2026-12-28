import { describe, expect, it } from 'vitest';

import {
  buildCommandGuardScanSurface,
  evaluateCodeRules,
  evaluateCommentPolicy,
  evaluateDeliveryContracts,
  extractImports,
  matchGlob,
  matchesForbiddenImport,
  type AgentPulsePolicy,
} from '../../packages/policy/src/index.js';

function makePolicy(partial: Partial<AgentPulsePolicy>): AgentPulsePolicy {
  return {
    version: 1,
    commandGuards: [],
    codeRules: [],
    deliveryContracts: [],
    ...partial,
  };
}

describe('P0 #3 — evaluateCodeRules forbidPattern masking', () => {
  it('ignores string literals, inline comments, multiline comments, and scans past masked hits', () => {
    const policy = makePolicy({
      codeRules: [
        {
          id: 'no-eval',
          files: ['src/**/*.ts'],
          forbidPattern: '\\beval\\s*\\(',
          severity: 'red',
          reason: 'forbid eval',
        },
      ],
    });

    const cleanSrc = [
      'const msg = "Never call eval()";',
      'const re = /eval\\(/;',
      'const x = 1; // avoid eval(',
      '/*\n * eval(foo)\n */',
      'export const ok = msg + x;',
    ].join('\n');
    expect(evaluateCodeRules([{ path: 'src/a.ts', content: cleanSrc }], policy)).toEqual([]);

    const realHitSrc = [
      'const msg = "Never call eval()";',
      'export function run(code: string) {',
      '  return eval(code);',
      '}',
    ].join('\n');
    const hits = evaluateCodeRules([{ path: 'src/a.ts', content: realHitSrc }], policy);
    expect(hits).toHaveLength(1);
    expect(hits[0]?.line).toBe(3);
  });

  it('still catches import node:fs lines for forbidPattern: "node:fs"', () => {
    const policy = makePolicy({
      codeRules: [
        {
          id: 'no-fs',
          files: ['src/domain/**'],
          forbidPattern: 'node:fs',
          severity: 'red',
          reason: 'no node:fs',
        },
      ],
    });
    const hits = evaluateCodeRules(
      [{ path: 'src/domain/a.ts', content: "import fs from 'node:fs';\n" }],
      policy,
    );
    expect(hits).toHaveLength(1);
    expect(hits[0]?.line).toBe(1);
  });
});

describe('P1 #6 — comment-policy mandatory directives & tagless doc comments', () => {
  it('allows mandatory directives without merging adjacent prose lines', () => {
    const tsSrc = [
      '// eslint-disable-next-line no-console',
      '// this explains why we disable it',
      '// @ts-expect-error legacy',
      '/** Pure domain invariant. */',
      'const r = throw /https?:\\/\\//;',
      '/*#__PURE__*/ export const x = 1;',
    ].join('\n');
    const violations = evaluateCommentPolicy(
      'src/a.ts',
      tsSrc,
      { mode: 'structured_only', scope: 'all_lines' },
    );
    expect(violations.map((v) => v.line)).toEqual([2]);
  });

  it('accepts Go, Python, Java, and Swift mandatory directives & doc comments', () => {
    const goSrc = [
      '// Package foo provides helpers.',
      'package foo',
      '',
      '//nolint:errcheck',
      'func f() {}',
      '',
      '// Constants for retry logic.',
      'const (',
      '  Max = 3',
      ')',
    ].join('\n');
    expect(
      evaluateCommentPolicy('pkg/foo.go', goSrc, { mode: 'structured_only', scope: 'all_lines' }),
    ).toEqual([]);

    const pySrc = [
      'def foo():  # type: ignore',
      '    """Module helper docstring."""',
      '    x = 1  # noqa: F841',
      '    # pragma: no cover',
      '    return x',
    ].join('\n');
    expect(
      evaluateCommentPolicy('pkg/foo.py', pySrc, { mode: 'structured_only', scope: 'all_lines' }),
    ).toEqual([]);

    const javaSrc = [
      '/** Simple domain value object. */',
      'class Foo {',
      '  // NOPMD',
      '  // CHECKSTYLE:OFF',
      '}',
    ].join('\n');
    expect(
      evaluateCommentPolicy('Foo.java', javaSrc, { mode: 'structured_only', scope: 'all_lines' }),
    ).toEqual([]);

    const swiftSrc = [
      '/// A thread-safe cache.',
      'final class Cache {',
      '  // swiftlint:disable force_cast',
      '  let re = /https?:\\/\\//',
      '}',
    ].join('\n');
    expect(
      evaluateCommentPolicy('Cache.swift', swiftSrc, { mode: 'structured_only', scope: 'all_lines' }),
    ).toEqual([]);
  });
});

describe('P1 #7 — import-extractor multi-language soundness', () => {
  it('tracks isTypeOnly, avoids import.meta leak, masks regex literals, and matches NodeNext .js/.ts', () => {
    const tsSrc = [
      "import type { Foo } from '../adapters/foo.js';",
      'const url = import.meta.url',
      'const obj = { import: 1 }',
      'const re = /http:\\/\\//;',
      "import { bar } from '../adapters/bar.js';",
      "export { baz } from './local.js';",
    ].join('\n');
    const imports = extractImports('src/domain/svc.ts', tsSrc);
    expect(imports).toHaveLength(3);
    expect(imports[0]).toMatchObject({ target: '../adapters/foo.js', isTypeOnly: true });
    expect(imports[1]).toMatchObject({ target: '../adapters/bar.js', normalizedPath: 'src/adapters/bar.js' });
    expect(imports[2]).toMatchObject({ target: './local.js', normalizedPath: 'src/domain/local.js' });
    expect(matchesForbiddenImport(imports[1]!, ['src/adapters/**/*.ts'])).toBe('src/adapters/**/*.ts');
  });

  it('ignores Go imports inside backtick raw strings and handles Swift @_spi', () => {
    const goSrc = [
      'package main',
      'const example = `',
      'import "database/sql"',
      '`',
      'import "fmt"',
    ].join('\n');
    const goImports = extractImports('main.go', goSrc);
    expect(goImports.map((i) => i.target)).toEqual(['fmt']);

    const swiftSrc = [
      'let r = /https?:\\/\\//',
      '@_spi(Internal) import MyInfra',
    ].join('\n');
    expect(extractImports('App.swift', swiftSrc).map((i) => i.target)).toEqual(['MyInfra']);
  });
});

describe('P2 #16 & #19 — command guard surface, delivery contracts, and nested braces', () => {
  it('masks git grep / git log / ANSI-C quoting and blocks fake echo/commit verify matches', () => {
    expect(buildCommandGuardScanSurface('git grep "rm -rf /"')).not.toContain('rm -rf');
    expect(buildCommandGuardScanSurface('git log --grep="rm -rf /"')).not.toContain('rm -rf');
    expect(buildCommandGuardScanSurface("git commit -m $'avoid rm -rf /'")).not.toContain('rm -rf');

    const policy = makePolicy({
      deliveryContracts: [
        {
          id: 'run-tests',
          label: 'Run tests',
          whenModified: ['src/**/*.ts'],
          requireVerify: ['npm test'],
          verifyHint: 'npm test',
        },
      ],
    });
    const fakeVerifies = [
      { command: 'echo "npm test"', passed: true },
      { command: 'git commit -m "ran npm test"', passed: true },
    ];
    expect(evaluateDeliveryContracts(['src/a.ts'], fakeVerifies, policy)).toHaveLength(1);
    expect(
      evaluateDeliveryContracts(['src/a.ts'], [{ command: 'npm test', passed: true }], policy),
    ).toEqual([]);
  });

  it('expands nested braces in glob patterns', () => {
    expect(matchGlob('src/a/file.ts', 'src/{a,{b,c}}/*.{ts,js}')).toBe(true);
    expect(matchGlob('src/b/file.js', 'src/{a,{b,c}}/*.{ts,js}')).toBe(true);
    expect(matchGlob('src/c/file.ts', 'src/{a,{b,c}}/*.{ts,js}')).toBe(true);
    expect(matchGlob('src/d/file.ts', 'src/{a,{b,c}}/*.{ts,js}')).toBe(false);
  });

  it('matches multiline forbidPattern across newlines while respecting comments, strings, and added-line bounds', () => {
    const policy = makePolicy({
      codeRules: [
        {
          id: 'no-catch-log-warn',
          files: ['**/src/main/java/**/*.java'],
          forbidPattern: 'catch\\s*\\([^)]{0,100}\\)\\s*\\{\\s*log\\.warn\\b',
          severity: 'red',
          reason: '禁止 catch 首行写 log.warn',
        },
      ],
    });

    const javaFile = [
      'public class DemoService {',
      '  void okIf(boolean bad) {',
      '    if (bad) {',
      '      log.warn("normal business warn");',
      '    }',
      '    String doc = "catch (TException e) {\\n log.warn(x); }";',
      '    /* catch (TException e) {',
      '     * log.warn("commented out");',
      '     */',
      '  }',
      '  void badCatch() {',
      '    try {',
      '      call();',
      '    } catch (TException e) {',
      '      log.warn("boom", e);',
      '    }',
      '  }',
      '}',
    ].join('\n');

    const relPath = 'active-biz/src/main/java/com/meituan/DemoService.java';
    // Whole-file scan catches multi-module path + cross-line catch { log.warn }
    const wholeHits = evaluateCodeRules([{ path: relPath, content: javaFile }], policy);
    expect(wholeHits).toHaveLength(1);
    expect(wholeHits[0]?.ruleId).toBe('no-catch-log-warn');
    expect(wholeHits[0]?.line).toBe(14);

    // Restricted to added line 15 (editing log.warn inside catch): still catches & reports line 15
    const addedHit = evaluateCodeRules(
      [
        {
          path: relPath,
          content: javaFile,
          addedLineNumbers: new Set([15]),
          restrictForbidToAddedLines: true,
        },
      ],
      policy,
    );
    expect(addedHit).toHaveLength(1);
    expect(addedHit[0]?.line).toBe(15);

    // Restricted to unrelated edited line 4 (log.warn inside if): does NOT trigger legacy line 14-15
    const unrelatedEdit = evaluateCodeRules(
      [
        {
          path: relPath,
          content: javaFile,
          addedLineNumbers: new Set([4]),
          restrictForbidToAddedLines: true,
        },
      ],
      policy,
    );
    expect(unrelatedEdit).toEqual([]);
  });
});
