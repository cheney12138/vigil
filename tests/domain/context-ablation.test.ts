import { describe, expect, it } from 'vitest';

import {
  buildContextAblationSnapshot,
  detectMechanicalRuleCandidates,
  type RawArchivedContextAsset,
  type RawScannedContextAsset,
} from '../../src/domain/index.js';

describe('context ablation domain evaluator', () => {
  describe('detectMechanicalRuleCandidates', () => {
    it('detects command_guard, code_rule, and delivery_contract clauses while skipping fenced code blocks', () => {
      const content = [
        '# Project Rules',
        '- 严禁执行 git push --force 或 git commit，发现需改请人工确认。',
        '- 禁止在 SwiftUI 视图中使用 .blur( 效果，避免主线程渲染掉帧。',
        '- 每次改动必须运行 npm run typecheck 并确保通过。',
        '```ts',
        '// 禁止使用 node:fs 与 git push --force 的示例注释应在围栏内被跳过',
        'const x: any = 1;',
        '```',
        '- Never use console.log in production adapters.',
        '- Must not import node:child_process inside domain files.',
        '- Always run vitest before finishing a task.',
        '- 禁止使用 @ts-ignore 绕过类型检查。',
      ].join('\n');

      const candidates = detectMechanicalRuleCandidates(content);

      expect(candidates).toHaveLength(6);
      expect(candidates.map((c) => c.suggestedGuardKind)).toEqual([
        'command_guard',
        'code_rule',
        'delivery_contract',
        'code_rule',
        'code_rule',
        'delivery_contract',
      ]);
      expect(candidates[0]?.lineExcerpt).toContain('git push --force');
      expect(candidates[0]?.reason).toContain('执行前硬门禁');
      expect(candidates[0]?.reason).not.toContain('0-Token');
      expect(candidates[1]?.lineExcerpt).toContain('.blur(');
      expect(candidates[2]?.lineExcerpt).toContain('npm run typecheck');
      expect(candidates.some((c) => c.lineExcerpt.includes('const x: any'))).toBe(false);
    });

    it('deduplicates repeated lines, trims long excerpts, and caps at 6 candidates', () => {
      const longSuffix = '，这是非常长的附加解释文本'.repeat(15);
      const content = [
        `- 严禁运行 rm -rf / 清理目录${longSuffix}`,
        `- 严禁运行 rm -rf / 清理目录${longSuffix}`,
        '- 禁止使用 git commit 提交',
        '- 禁止使用 --no-verify 跳过检查',
        '- 禁止使用 pkill -9 杀进程',
        '- 严禁引入 node:fs 模块',
        '- 严禁使用 : any 类型标注',
        '- 改动完成后必须执行 check:purity 校验',
      ].join('\n');

      const candidates = detectMechanicalRuleCandidates(content);
      expect(candidates).toHaveLength(6);
      expect(candidates[0]?.lineExcerpt.length).toBeLessThanOrEqual(140);
      expect(candidates[0]?.lineExcerpt.endsWith('…')).toBe(true);
      expect(candidates.filter((c) => c.lineExcerpt.includes('rm -rf'))).toHaveLength(1);
    });
  });

  describe('buildContextAblationSnapshot', () => {
    const makeAsset = (
      overrides: Partial<RawScannedContextAsset> & Pick<RawScannedContextAsset, 'id' | 'name'>,
    ): RawScannedContextAsset => ({
      path: `/Users/dev/.agents/skills/${overrides.name}/SKILL.md`,
      kind: 'skill',
      scope: 'global',
      hostSource: 'agents',
      content: '# Skill\nGeneral instructions.\n',
      byteSize: 400,
      estimatedTokens: 150,
      alwaysInPrompt: false,
      indexEstimatedTokens: 40,
      openCount30d: 0,
      canArchive: true,
      ...overrides,
    });

    it('requires scannedSessionsCount >= 3 before marking 0-open skills as zombie_unused', () => {
      const snapLowSessions = buildContextAblationSnapshot({
        scannedAt: 1_700_000_000_000,
        windowDays: 30,
        scannedSessionsCount: 2,
        assets: [makeAsset({ id: 's1', name: 'unused-skill', openCount30d: 0 })],
      });
      expect(snapLowSessions.zombieCount).toBe(0);
      expect(snapLowSessions.items[0]?.verdict).toBe('active');

      const snapEnoughSessions = buildContextAblationSnapshot({
        scannedAt: 1_700_000_000_000,
        windowDays: 30,
        scannedSessionsCount: 3,
        assets: [makeAsset({ id: 's1', name: 'unused-skill', openCount30d: 0 })],
      });
      expect(snapEnoughSessions.zombieCount).toBe(1);
      expect(snapEnoughSessions.items[0]?.verdict).toBe('zombie_unused');
    });

    it('classifies verdicts, sorts by priority, totals token tax, and fills ablationPrompt', () => {
      const assets: RawScannedContextAsset[] = [
        makeAsset({
          id: 'active-skill',
          name: 'active-skill',
          openCount30d: 8,
          lastOpenedAt: 1_699_990_000_000,
          estimatedTokens: 600,
          indexEstimatedTokens: 45,
        }),
        makeAsset({
          id: 'low-skill',
          name: 'low-usage-skill',
          openCount30d: 1,
          lastOpenedAt: 1_699_500_000_000,
          estimatedTokens: 500,
          indexEstimatedTokens: 55,
        }),
        makeAsset({
          id: 'zombie-small',
          name: 'zombie-small',
          openCount30d: 0,
          estimatedTokens: 300,
          indexEstimatedTokens: 30,
        }),
        makeAsset({
          id: 'zombie-big',
          name: 'zombie-big',
          openCount30d: 0,
          estimatedTokens: 900,
          indexEstimatedTokens: 110,
        }),
        makeAsset({
          id: 'agents-doc',
          name: 'AGENTS.md',
          path: '/repo/AGENTS.md',
          kind: 'instruction_doc',
          scope: 'project',
          hostSource: 'project',
          alwaysInPrompt: true,
          canArchive: false,
          estimatedTokens: 1800,
          indexEstimatedTokens: 1800,
          openCount30d: 12,
          content: [
            '- 严禁执行 git commit 与 git push。',
            '- 严禁在 domain 目录 import node:fs。',
            '- 改动完成后必须运行 npm run typecheck。',
          ].join('\n'),
        }),
      ];

      const archivedAssets: RawArchivedContextAsset[] = [
        {
          id: 'arch-1',
          name: 'old-archived-skill',
          archivePath: '/Users/dev/.vigil/ablation-archive/old-archived-skill/SKILL.md',
          originalPath: '/Users/dev/.agents/skills/old-archived-skill/SKILL.md',
          kind: 'skill',
          scope: 'global',
          hostSource: 'agents',
          byteSize: 200,
          estimatedTokens: 120,
          indexEstimatedTokens: 35,
          archivedAt: 1_699_900_000_000,
        },
      ];

      const snapshot = buildContextAblationSnapshot({
        scannedAt: 1_700_000_000_000,
        windowDays: 30,
        scannedSessionsCount: 15,
        assets,
        archivedAssets,
      });

      expect(snapshot.totalAssets).toBe(5);
      expect(snapshot.archivedCount).toBe(1);
      expect(snapshot.zombieCount).toBe(2);
      expect(snapshot.zombieEstimatedTokens).toBe(140);
      expect(snapshot.mechanicalCandidateCount).toBe(3);
      expect(snapshot.mechanicalFileCount).toBe(1);
      // 1800 (alwaysInPrompt doc) + 45 + 55 + 30 + 110 (skill index tokens) = 2040
      expect(snapshot.totalAlwaysInPromptTokens).toBe(2040);

      expect(snapshot.items.map((item) => item.id)).toEqual([
        'zombie-big',
        'zombie-small',
        'agents-doc',
        'low-skill',
        'active-skill',
        'arch-1',
      ]);

      const archivedItem = snapshot.items[5];
      expect(archivedItem?.verdict).toBe('archived');
      expect(archivedItem?.canArchive).toBe(false);
      expect(archivedItem?.alwaysInPrompt).toBe(false);
      expect(archivedItem?.originalPath).toBe('/Users/dev/.agents/skills/old-archived-skill/SKILL.md');
      expect(archivedItem?.recommendation).toContain('还原');

      expect(snapshot.ablationPrompt).toContain('15 个跨宿主会话日志');
      expect(snapshot.ablationPrompt).toContain('2040 tokens');
      expect(snapshot.ablationPrompt).toContain('zombie-big');
      expect(snapshot.ablationPrompt).toContain('AGENTS.md');
      expect(snapshot.ablationPrompt).toContain('git commit');
      expect(snapshot.ablationPrompt).not.toMatch(/\bL[123]\b/);
    });
  });
});
