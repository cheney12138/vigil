import { describe, expect, it } from 'vitest';

import { scanWaveSilentRisks } from '../../src/domain/silent-risk-scanner.js';
import type { FileChangeSummary, WorkWave } from '../../src/domain/types.js';

const TS = 1_735_000_000_000;
const CWD = '/Users/dev/demo';

function makeChange(path: string, addedLines = 10, removedLines = 0): FileChangeSummary {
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
    id: 'wave-m3',
    workspaceId: CWD,
    projectName: 'demo',
    mode: 'single_turn',
    title: 'Fix bug',
    summary: 'Applied small patch',
    userPrompt: 'Fix the null pointer bug in user service',
    agentTypes: ['claude'],
    startedAt: TS,
    endedAt: TS + 10_000,
    isRunning: false,
    runningWorkerCount: 0,
    totalWorkerCount: 1,
    health: 'healthy',
    evidenceLevel: 'verified_pass',
    actionCount: 2,
    mutationCount: 1,
    verifyPassCount: 1,
    verifyFailCount: 0,
    touchedFiles: [],
    inspectedFiles: [],
    primarySessionId: 'sess-1',
    dominantPhase: 'mutating',
    microSteps: [],
    workers: [],
    ...overrides,
  };
}

function makeNewFileDiff(path: string, lineCount = 5): string {
  const added = Array.from({ length: lineCount }, (_, idx) => `+line ${idx + 1}`).join('\n');
  return [
    `diff --git a/${path} b/${path}`,
    'new file mode 100644',
    '--- /dev/null',
    `+++ b/${path}`,
    `@@ -0,0 +1,${lineCount} @@`,
    added,
  ].join('\n');
}

function makeEditDiff(path: string, addedCount: number, removedCount: number): string {
  const removed = Array.from({ length: removedCount }, (_, idx) => `-old ${idx + 1}`);
  const added = Array.from({ length: addedCount }, (_, idx) => `+new ${idx + 1}`);
  return [
    `diff --git a/${path} b/${path}`,
    `--- a/${path}`,
    `+++ b/${path}`,
    `@@ -1,${Math.max(removedCount, 1)} +1,${Math.max(addedCount, 1)} @@`,
    ...removed,
    ...added,
  ].join('\n');
}

describe('M3: Unsolicited Markdown & Instruction Bloat Radar', () => {
  describe('unsolicited_markdown_added', () => {
    it('flags newly added non-whitelist .md/.mdx when prompt does not ask for docs', () => {
      const wave = makeWave({
        codeChanges: [makeChange('FIX_SUMMARY.md', 6, 0)],
      });
      const report = scanWaveSilentRisks({
        wave,
        fileDiffs: [{ filePath: 'FIX_SUMMARY.md', unifiedDiff: makeNewFileDiff('FIX_SUMMARY.md', 6) }],
      });

      expect(report).toBeDefined();
      const finding = report!.findings.find((f) => f.code === 'unsolicited_markdown_added');
      expect(finding).toMatchObject({
        code: 'unsolicited_markdown_added',
        severity: 'medium',
        filePath: 'FIX_SUMMARY.md',
        label: '未请求文档',
      });
    });

    it('still works when userPrompt is omitted on input (falls back to wave.userPrompt or undefined)', () => {
      const wave = makeWave({
        userPrompt: '',
        codeChanges: [makeChange('NOTES.mdx', 4, 0)],
      });
      const report = scanWaveSilentRisks({
        wave,
        fileDiffs: [{ filePath: 'NOTES.mdx', unifiedDiff: makeNewFileDiff('NOTES.mdx', 4) }],
      });

      expect(report?.findings.some((f) => f.code === 'unsolicited_markdown_added')).toBe(true);
    });

    it('ignores modified (non-new) markdown files', () => {
      const wave = makeWave({
        codeChanges: [makeChange('NOTES.md', 4, 1)],
      });
      const report = scanWaveSilentRisks({
        wave,
        fileDiffs: [{ filePath: 'NOTES.md', unifiedDiff: makeEditDiff('NOTES.md', 4, 1) }],
      });

      expect(report?.findings.some((f) => f.code === 'unsolicited_markdown_added') ?? false).toBe(false);
    });

    it('ignores whitelisted markdown paths', () => {
      const whitelisted = [
        'README.md',
        'README_CN.md',
        'CHANGELOG.md',
        'LICENSE.md',
        'CONTRIBUTING.md',
        'docs/design/overview.md',
        '.agents/skills/my-skill/SKILL.md',
        'AGENTS.md',
        'CLAUDE.md',
      ];

      for (const path of whitelisted) {
        const wave = makeWave({ codeChanges: [makeChange(path, 5, 0)] });
        const report = scanWaveSilentRisks({
          wave,
          fileDiffs: [{ filePath: path, unifiedDiff: makeNewFileDiff(path, 5) }],
        });
        expect(
          report?.findings.some((f) => f.code === 'unsolicited_markdown_added') ?? false,
          `Expected ${path} to be whitelisted`,
        ).toBe(false);
      }
    });

    it('ignores new markdown files when userPrompt explicitly asks for docs/summary/roadmap', () => {
      const prompts = [
        'Please write a summary report in markdown',
        '帮我写一份设计文档和总结笔记',
        'Create a roadmap PRD for Q2',
      ];

      for (const userPrompt of prompts) {
        const wave = makeWave({
          userPrompt,
          codeChanges: [makeChange('FIX_SUMMARY.md', 8, 0)],
        });
        const report = scanWaveSilentRisks({
          wave,
          userPrompt,
          fileDiffs: [{ filePath: 'FIX_SUMMARY.md', unifiedDiff: makeNewFileDiff('FIX_SUMMARY.md', 8) }],
        });
        expect(
          report?.findings.some((f) => f.code === 'unsolicited_markdown_added') ?? false,
          `Expected prompt "${userPrompt}" to suppress finding`,
        ).toBe(false);
      }
    });
  });

  describe('instruction_bloat_edit', () => {
    it('flags AGENTS.md / CLAUDE.md / .cursorrules / SKILL.md when net added lines >= 15', () => {
      const files = ['AGENTS.md', 'CLAUDE.md', '.cursorrules', '.agents/skills/foo/SKILL.md'];
      for (const path of files) {
        const wave = makeWave({ codeChanges: [makeChange(path, 20, 2)] });
        const report = scanWaveSilentRisks({
          wave,
          fileDiffs: [{ filePath: path, unifiedDiff: makeEditDiff(path, 20, 2) }],
        });
        const finding = report?.findings.find((f) => f.code === 'instruction_bloat_edit');
        expect(finding, `Expected bloat finding for ${path}`).toMatchObject({
          code: 'instruction_bloat_edit',
          severity: 'medium',
          filePath: path,
          label: '常驻规则膨胀',
        });
        expect(finding?.detail).toContain('+18');
      }
    });

    it('does not flag when net added lines < 15', () => {
      const wave = makeWave({ codeChanges: [makeChange('AGENTS.md', 16, 2)] }); // net +14
      const report = scanWaveSilentRisks({
        wave,
        fileDiffs: [{ filePath: 'AGENTS.md', unifiedDiff: makeEditDiff('AGENTS.md', 16, 2) }],
      });
      expect(report?.findings.some((f) => f.code === 'instruction_bloat_edit') ?? false).toBe(false);
    });

    it('does not flag when userPrompt explicitly asks to update rules/skills/handbook', () => {
      const prompts = [
        'Update AGENTS.md rules for testing',
        '帮我更新一下规范手册和 Skill',
        'Add new coding guidelines to CLAUDE.md',
      ];
      for (const userPrompt of prompts) {
        const wave = makeWave({
          userPrompt,
          codeChanges: [makeChange('AGENTS.md', 25, 0)],
        });
        const report = scanWaveSilentRisks({
          wave,
          userPrompt,
          fileDiffs: [{ filePath: 'AGENTS.md', unifiedDiff: makeEditDiff('AGENTS.md', 25, 0) }],
        });
        expect(
          report?.findings.some((f) => f.code === 'instruction_bloat_edit') ?? false,
          `Expected prompt "${userPrompt}" to suppress bloat finding`,
        ).toBe(false);
      }
    });

    it('falls back to FileChangeSummary line delta when unifiedDiff is absent', () => {
      const wave = makeWave({
        codeChanges: [makeChange('AGENTS.md', 20, 3)], // net +17
      });
      const report = scanWaveSilentRisks({ wave });
      expect(report?.findings.some((f) => f.code === 'instruction_bloat_edit')).toBe(true);
    });
  });
});
