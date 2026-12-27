import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

describe('Lazy TypeScript compiler loading (Batch 2)', () => {
  it('does not load typescript when importing extractors or analyzing non-TS files', () => {
    const script = `
      import { createRequire } from 'node:module';
      const req = createRequire(import.meta.url);
      const { extractExportedContractChanges, extractSymbolReferences } = await import(
        './dist/adapters/semantic-verification/contract-extractor.js'
      );
      const { analyzeTsTestAstTampering } = await import(
        './dist/adapters/semantic-verification/ts-test-ast-analyzer.js'
      );

      const swiftChanges = extractExportedContractChanges({
        filePath: 'Sources/App.swift',
        beforeContent: 'public func greet(name: String) -> String { name }',
        afterContent: 'public func greet(name: String, loud: Bool) -> String { name }',
      });
      const pyRefs = extractSymbolReferences({
        filePath: 'scripts/run.py',
        content: 'from mod import helper\\nhelper(1)\\n',
      });
      const nonTsAudit = analyzeTsTestAstTampering({
        filePath: 'Tests/AppTests.swift',
        beforeContent: 'XCTAssertEqual(1, 1)',
        afterContent: 'XCTAssertNotNil(1)',
      });

      const tsResolved = req.resolve('typescript');
      const loadedBefore = Boolean(req.cache[tsResolved]);

      const tsChanges = extractExportedContractChanges({
        filePath: 'src/demo.ts',
        beforeContent: 'export function foo(a: number) { return a; }',
        afterContent: 'export function foo(a: number, b: number) { return a + b; }',
      });
      const loadedAfter = Boolean(req.cache[tsResolved]);

      console.log(JSON.stringify({
        swiftChangeCount: swiftChanges.length,
        pyRefCount: pyRefs.length,
        nonTsAuditCount: nonTsAudit.length,
        loadedBefore,
        tsChangeCount: tsChanges.length,
        loadedAfter,
      }));
    `;

    const stdout = execFileSync(process.execPath, ['--input-type=module', '-e', script], {
      cwd: repoRoot,
      encoding: 'utf8',
    });
    expect(JSON.parse(stdout.trim())).toEqual({
      swiftChangeCount: 1,
      pyRefCount: 2,
      nonTsAuditCount: 0,
      loadedBefore: false,
      tsChangeCount: 1,
      loadedAfter: true,
    });
  });
});
