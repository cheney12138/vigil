import {
  existsSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import {
  defaultRetrospectiveStoreDir,
  FsRetrospectiveReportStore,
  retrospectiveFileSlug,
} from '../../src/adapters/smartflow/retrospective-report-store.js';
import type {
  ProjectRetrospectiveReport,
  RetrospectiveDeliverableItem,
} from '../../src/domain/distillation/retrospective-types.js';

const tempDirs: string[] = [];

function makeTempDir(prefix = 'vigil-retro-store-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeItem(
  overrides: Partial<RetrospectiveDeliverableItem> = {},
): RetrospectiveDeliverableItem {
  return {
    itemId: 'item-1',
    category: 'engineering_redline',
    exportKind: 'policy',
    title: 'Always run typecheck before commit',
    problemStatement: 'Agents skipped typecheck after refactors.',
    rootCause: 'No explicit pre-delivery checklist item.',
    solutionBody: 'Run npm run typecheck after any TS edit.',
    affectedFiles: ['src/domain/types.ts'],
    impactSummary: 'Prevents broken imports and strict mode regressions.',
    confidence: 0.9,
    evidenceRefs: [
      {
        episodeId: 'ep-1',
        date: '2026-12-10',
        summary: 'Typecheck failed on missing .js extension',
      },
    ],
    status: 'pending',
    ...overrides,
  };
}

function makeReport(
  overrides: Partial<ProjectRetrospectiveReport> = {},
): ProjectRetrospectiveReport {
  return {
    reportId: 'report-1',
    projectKey: '/Users/dev/work/agentBuild',
    projectName: 'agentBuild',
    projectCwd: '/Users/dev/work/agentBuild',
    generatedAt: 1_700_000_000_000,
    modelId: 'claude-sonnet-4-6',
    dossierStats: {
      sessionCount: 5,
      turnCount: 42,
      debugEpisodeCount: 3,
      correctionEpisodeCount: 2,
      hotspotFileCount: 4,
    },
    executiveSummary: 'Project shows recurring import extension and test gaps.',
    recurringThemes: ['ESM .js extension', 'Vitest isolation'],
    items: [
      makeItem({ itemId: 'item-1' }),
      makeItem({
        itemId: 'item-2',
        category: 'executable_skill',
        exportKind: 'skill',
        title: 'Run targeted vitest suite',
      }),
    ],
    violatedExistingRules: [],
    filteredHallucinationCount: 0,
    ...overrides,
  };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('FsRetrospectiveReportStore', () => {
  it('computes default store directory under ~/.agentpulse/retrospectives', () => {
    expect(defaultRetrospectiveStoreDir('/tmp/custom-home')).toBe(
      join('/tmp/custom-home', '.agentpulse', 'retrospectives'),
    );
  });

  it('persists and loads reports via save, load, and loadAll with no leftover .tmp files', () => {
    const baseDir = join(makeTempDir(), 'retrospectives');
    const store = new FsRetrospectiveReportStore({ baseDir });

    expect(store.loadAll()).toEqual({});
    expect(store.load('/Users/dev/work/agentBuild')).toBeUndefined();

    const reportA = makeReport({
      reportId: 'rep-a',
      projectKey: '/Users/dev/work/agentBuild',
      projectName: 'agentBuild',
      generatedAt: 1000,
    });
    const reportB = makeReport({
      reportId: 'rep-b',
      projectKey: '/Users/dev/work/otherApp',
      projectName: 'otherApp',
      generatedAt: 2000,
    });

    store.save(reportA);
    store.save(reportB);

    const files = readdirSync(baseDir);
    expect(files.some((name) => name.endsWith('.tmp'))).toBe(false);
    expect(files.filter((name) => name.endsWith('.json'))).toHaveLength(2);

    expect(store.load('/Users/dev/work/agentBuild')).toEqual(reportA);
    expect(store.load('/Users/dev/work/otherApp')).toEqual(reportB);

    const all = store.loadAll();
    expect(Object.keys(all).sort()).toEqual([
      '/Users/dev/work/agentBuild',
      '/Users/dev/work/otherApp',
    ]);
    expect(all['/Users/dev/work/agentBuild']).toEqual(reportA);
    expect(all['/Users/dev/work/otherApp']).toEqual(reportB);
  });

  it('generates collision-free and path-traversal-safe slugs for special project keys', () => {
    const keys = ['../evil', 'a/b', 'a-b', '中文项目名', '中文项目名-2', 'agentBuild'];
    const slugs = keys.map((key) => retrospectiveFileSlug(key));

    for (const slug of slugs) {
      expect(slug).toMatch(/^[a-z0-9-]+-[a-f0-9]{8}$/);
      expect(slug).not.toContain('..');
      expect(slug).not.toContain('/');
      expect(slug).not.toContain('\\');
    }

    expect(new Set(slugs).size).toBe(keys.length);
  });

  it('updates item decisions immutably for adopted and dismissed statuses, and returns undefined for missing item/report', () => {
    const baseDir = makeTempDir();
    const store = new FsRetrospectiveReportStore({ baseDir });
    const report = makeReport();
    store.save(report);

    const adopted = store.updateItemDecision(report.projectKey, 'item-1', {
      status: 'adopted',
      decidedAt: 5000,
      adoptedAssetId: 'asset-123',
      adoptedTargetPath: '/tmp/AGENTS.md',
    });

    expect(adopted).toBeDefined();
    expect(adopted?.items[0]).toMatchObject({
      itemId: 'item-1',
      status: 'adopted',
      decidedAt: 5000,
      adoptedAssetId: 'asset-123',
      adoptedTargetPath: '/tmp/AGENTS.md',
    });
    expect(adopted?.items[1]?.status).toBe('pending');
    // Original report object must remain unmutated
    expect(report.items[0]?.status).toBe('pending');

    // Verify persisted on disk
    const reloadedAdopted = store.load(report.projectKey);
    expect(reloadedAdopted?.items[0]?.status).toBe('adopted');
    expect(reloadedAdopted?.items[0]?.adoptedAssetId).toBe('asset-123');

    // Dismissing an already-adopted item clears adoptedAssetId and adoptedTargetPath
    const dismissed = store.updateItemDecision(report.projectKey, 'item-1', {
      status: 'dismissed',
      decidedAt: 6000,
      adoptedAssetId: 'should-be-ignored',
      adoptedTargetPath: '/should-be-ignored',
    });

    expect(dismissed).toBeDefined();
    expect(dismissed?.items[0]?.status).toBe('dismissed');
    expect(dismissed?.items[0]?.decidedAt).toBe(6000);
    expect(dismissed?.items[0]?.adoptedAssetId).toBeUndefined();
    expect(dismissed?.items[0]?.adoptedTargetPath).toBeUndefined();

    const reloadedDismissed = store.load(report.projectKey);
    expect(reloadedDismissed?.items[0]?.adoptedAssetId).toBeUndefined();
    expect(reloadedDismissed?.items[0]?.adoptedTargetPath).toBeUndefined();

    // Missing itemId or missing projectKey returns undefined
    expect(
      store.updateItemDecision(report.projectKey, 'non-existent-item', {
        status: 'dismissed',
        decidedAt: 7000,
      }),
    ).toBeUndefined();
    expect(
      store.updateItemDecision('missing-project', 'item-1', {
        status: 'adopted',
        decidedAt: 7000,
      }),
    ).toBeUndefined();
  });

  it('skips corrupted JSON and .tmp files in loadAll without affecting valid reports, and keeps newest on duplicate projectKey', () => {
    const baseDir = makeTempDir();
    const store = new FsRetrospectiveReportStore({ baseDir });

    const validReport = makeReport({
      reportId: 'rep-valid',
      projectKey: 'proj-valid',
      generatedAt: 1000,
    });
    store.save(validReport);

    // Corrupted JSON, invalid shape JSON, and leftover .tmp file
    writeFileSync(join(baseDir, 'corrupted.json'), '{not valid json', 'utf8');
    writeFileSync(
      join(baseDir, 'invalid-shape.json'),
      JSON.stringify({ reportId: 'x', projectKey: 'y' }),
      'utf8',
    );
    writeFileSync(
      join(baseDir, 'stale.json.1234.abcd.tmp'),
      JSON.stringify(makeReport({ reportId: 'rep-tmp', projectKey: 'proj-tmp' })),
      'utf8',
    );
    // Legacy/duplicate file for the same projectKey with newer generatedAt
    const newerLegacy = makeReport({
      reportId: 'rep-newer',
      projectKey: 'proj-valid',
      generatedAt: 9999,
    });
    writeFileSync(
      join(baseDir, 'legacy-proj-valid.json'),
      JSON.stringify(newerLegacy),
      'utf8',
    );

    const all = store.loadAll();
    expect(Object.keys(all)).toEqual(['proj-valid']);
    expect(all['proj-valid']).toEqual(newerLegacy);
  });

  it('supports legacy filename fallback on load and returns undefined when target file is corrupted', () => {
    const baseDir = makeTempDir();
    const store = new FsRetrospectiveReportStore({ baseDir });

    const legacyReport = makeReport({
      reportId: 'rep-legacy',
      projectKey: 'legacy-project',
      generatedAt: 1234,
    });
    writeFileSync(
      join(baseDir, 'legacy-name.json'),
      JSON.stringify(legacyReport),
      'utf8',
    );

    expect(store.load('legacy-project')).toEqual(legacyReport);

    // Corrupted canonical file returns undefined safely
    const corruptKey = 'corrupt-project';
    writeFileSync(
      join(baseDir, `${retrospectiveFileSlug(corruptKey)}.json`),
      '{{broken',
      'utf8',
    );
    expect(store.load(corruptKey)).toBeUndefined();
  });

  it('deletes existing report files and returns false on missing or repeated delete', () => {
    const baseDir = makeTempDir();
    const store = new FsRetrospectiveReportStore({ baseDir });
    const report = makeReport({ projectKey: 'proj-delete' });

    expect(store.delete('proj-delete')).toBe(false);

    store.save(report);
    expect(existsSync(join(baseDir, `${retrospectiveFileSlug('proj-delete')}.json`))).toBe(true);

    expect(store.delete('proj-delete')).toBe(true);
    expect(store.load('proj-delete')).toBeUndefined();
    expect(store.delete('proj-delete')).toBe(false);
  });
});
