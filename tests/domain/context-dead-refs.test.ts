import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import {
  buildContextAblationSnapshot,
  extractContextReferences,
  type RawScannedContextAsset,
} from '../../src/domain/context-ablation.js';
import { auditAssetDeadReferences } from '../../src/adapters/managed-artifacts/fs-context-ablation.js';

describe('M3: Context Dead-Ref Audit', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  function createTempProject(): string {
    const dir = mkdtempSync(join(tmpdir(), 'vigil-dead-ref-'));
    tempDirs.push(dir);
    return dir;
  }

  describe('extractContextReferences', () => {
    it('extracts backticked relative file paths and script commands with line numbers', () => {
      const content = [
        '# Guide',
        'See `src/domain/types.ts` and `macos/Sources/App.swift#L12-L20`.',
        'Also check `packages/policy/` and `config/rules.yaml`.',
        'Run `npm run typecheck`, `pnpm lint:fix`, `yarn build`, `make deploy`, or `./scripts/check.sh`.',
      ].join('\n');

      const refs = extractContextReferences(content);

      expect(refs).toEqual([
        {
          kind: 'file_path',
          rawText: 'src/domain/types.ts',
          normalizedTarget: 'src/domain/types.ts',
          line: 2,
        },
        {
          kind: 'file_path',
          rawText: 'macos/Sources/App.swift#L12-L20',
          normalizedTarget: 'macos/Sources/App.swift',
          line: 2,
        },
        {
          kind: 'file_path',
          rawText: 'packages/policy/',
          normalizedTarget: 'packages/policy/',
          line: 3,
        },
        {
          kind: 'file_path',
          rawText: 'config/rules.yaml',
          normalizedTarget: 'config/rules.yaml',
          line: 3,
        },
        {
          kind: 'script_command',
          rawText: 'npm run typecheck',
          normalizedTarget: 'typecheck',
          line: 4,
          runner: 'npm',
        },
        {
          kind: 'script_command',
          rawText: 'pnpm lint:fix',
          normalizedTarget: 'lint:fix',
          line: 4,
          runner: 'pnpm',
        },
        {
          kind: 'script_command',
          rawText: 'yarn build',
          normalizedTarget: 'build',
          line: 4,
          runner: 'yarn',
        },
        {
          kind: 'script_command',
          rawText: 'make deploy',
          normalizedTarget: 'deploy',
          line: 4,
          runner: 'make',
        },
        {
          kind: 'script_command',
          rawText: './scripts/check.sh',
          normalizedTarget: 'scripts/check.sh',
          line: 4,
          runner: 'script_file',
        },
      ]);
    });

    it('skips fenced code blocks, placeholders, globs, URLs, and package manager builtins', () => {
      const content = [
        'Skip `src/<name>/index.ts`, `path/to/file.ts`, `foo/bar.ts`, `example/demo.ts`, `src/.../a.ts`.',
        'Skip `https://example.com/src/index.ts`, `file:///Users/a/src/b.ts`, `src/**/*.ts`.',
        'Skip `pnpm install`, `yarn add`, `npm run <script>`.',
        '```md',
        'Inside fence: `src/ghost/missing.ts` and `npm run missing-script`.',
        '```',
        'Keep `src/real/file.ts`.',
      ].join('\n');

      const refs = extractContextReferences(content);
      expect(refs).toEqual([
        {
          kind: 'file_path',
          rawText: 'src/real/file.ts',
          normalizedTarget: 'src/real/file.ts',
          line: 7,
        },
      ]);
    });

    it('deduplicates repeated references preserving first line', () => {
      const content = [
        'First `src/a/b.ts`.',
        'Second `src/a/b.ts` and `./src/a/b.ts#L5`.',
      ].join('\n');

      const refs = extractContextReferences(content);
      expect(refs).toHaveLength(1);
      expect(refs[0]?.line).toBe(1);
    });
  });

  describe('auditAssetDeadReferences & snapshot rollup', () => {
    it('flags missing paths, package.json scripts, Makefile targets, and ./scripts files', () => {
      const root = createTempProject();
      mkdirSync(join(root, 'src', 'domain'), { recursive: true });
      mkdirSync(join(root, 'scripts'), { recursive: true });
      writeFileSync(join(root, 'src', 'domain', 'live.ts'), 'export const ok = true;\n');
      writeFileSync(join(root, 'scripts', 'live.sh'), '#!/bin/sh\necho ok\n');
      writeFileSync(
        join(root, 'package.json'),
        JSON.stringify({ name: 'demo', scripts: { typecheck: 'tsc --noEmit' } }),
      );
      writeFileSync(
        join(root, 'Makefile'),
        '.PHONY: build\nbuild:\n\techo building\n',
      );

      const agentsPath = join(root, 'AGENTS.md');
      const content = [
        '- Live file: `src/domain/live.ts`',
        '- Dead file: `src/domain/deleted.ts`',
        '- Live script: `npm run typecheck`',
        '- Dead script: `npm run legacy-check`',
        '- Live make: `make build`',
        '- Dead make: `make release-old`',
        '- Live shell: `./scripts/live.sh`',
        '- Dead shell: `./scripts/gone.sh`',
        '- Placeholder: `src/<module>/file.ts`',
      ].join('\n');
      writeFileSync(agentsPath, content);

      const deadRefs = auditAssetDeadReferences(
        { path: agentsPath, scope: 'project', content },
        [root],
      );

      expect(deadRefs).toHaveLength(4);
      expect(deadRefs.map((d) => ({ kind: d.kind, rawText: d.rawText, line: d.line }))).toEqual([
        { kind: 'file_path', rawText: 'src/domain/deleted.ts', line: 2 },
        { kind: 'script_command', rawText: 'npm run legacy-check', line: 4 },
        { kind: 'script_command', rawText: 'make release-old', line: 6 },
        { kind: 'script_command', rawText: './scripts/gone.sh', line: 8 },
      ]);

      const asset: RawScannedContextAsset = {
        id: 'agents-md',
        name: 'AGENTS.md',
        path: agentsPath,
        kind: 'instruction_doc',
        scope: 'project',
        hostSource: 'project',
        content,
        byteSize: Buffer.byteLength(content, 'utf8'),
        estimatedTokens: 120,
        alwaysInPrompt: true,
        indexEstimatedTokens: 120,
        openCount30d: 5,
        canArchive: false,
        deadReferences: deadRefs,
      };

      const snapshot = buildContextAblationSnapshot({
        scannedAt: 1_700_000_000_000,
        windowDays: 30,
        scannedSessionsCount: 10,
        assets: [asset],
      });

      expect(snapshot.deadRefCount).toBe(4);
      expect(snapshot.items[0]?.deadReferences).toHaveLength(4);
      expect(snapshot.ablationPrompt).toContain('4 处');
    });

    it('skips global-scoped assets to prevent cross-repo false positives', () => {
      const root = createTempProject();
      const deadRefs = auditAssetDeadReferences(
        {
          path: join(root, 'global-AGENTS.md'),
          scope: 'global',
          content: 'Ref `src/nonexistent/foo.ts` and `npm run missing`.',
        },
        [root],
      );
      expect(deadRefs).toEqual([]);
    });

    it('allows skill-local relative references next to SKILL.md', () => {
      const root = createTempProject();
      writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'demo', scripts: {} }));
      const skillDir = join(root, '.agents', 'skills', 'my-skill');
      mkdirSync(join(skillDir, 'references'), { recursive: true });
      writeFileSync(join(skillDir, 'references', 'guide.md'), '# Guide\n');

      const content = 'Read `references/guide.md` or `references/missing.md`.';
      const skillPath = join(skillDir, 'SKILL.md');
      writeFileSync(skillPath, content);

      const deadRefs = auditAssetDeadReferences(
        { path: skillPath, scope: 'project', content },
        [root],
      );
      expect(deadRefs).toHaveLength(1);
      expect(deadRefs[0]?.rawText).toBe('references/missing.md');
    });
  });
});
