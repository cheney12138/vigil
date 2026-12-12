import { describe, expect, it } from 'vitest';

import {
  buildConciseFileHintReminder,
  evaluateDistilledActiveRule,
  formatFileHintPaperNote,
  matchesFileHintPattern,
  matchProjectFileHints,
  normalizeHintRelativePath,
  type ProjectFileHintRule,
} from '../../src/domain/distillation/index.js';

function makeRule(
  overrides: Partial<ProjectFileHintRule> & { readonly id: string },
): ProjectFileHintRule {
  return {
    assetId: overrides.id,
    title: `规则 ${overrides.id}`,
    category: 'engineering_redline',
    files: ['Sources/Glance/HotkeyTap.swift'],
    reminder: '默认提醒内容',
    enabled: true,
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
    ...overrides,
  };
}

describe('file-hint-matcher pure domain kernel', () => {
  describe('normalizeHintRelativePath', () => {
    it('normalizes slashes, leading ./, redundant slashes and trailing slashes', () => {
      expect(
        normalizeHintRelativePath('  ./Sources\\Glance//HotkeyTap.swift/  '),
      ).toBe('Sources/Glance/HotkeyTap.swift');
      expect(normalizeHintRelativePath('././a/./b//c/')).toBe('a/b/c');
      expect(normalizeHintRelativePath('src/..hidden/file.ts')).toBe(
        'src/..hidden/file.ts',
      );
    });

    it('rejects empty paths, root-only paths, and .. traversal segments', () => {
      expect(normalizeHintRelativePath('')).toBe('');
      expect(normalizeHintRelativePath('   ')).toBe('');
      expect(normalizeHintRelativePath('.')).toBe('');
      expect(normalizeHintRelativePath('./')).toBe('');
      expect(normalizeHintRelativePath('/')).toBe('');
      expect(normalizeHintRelativePath('../secret.ts')).toBe('');
      expect(normalizeHintRelativePath('src/../../secret.ts')).toBe('');
      expect(normalizeHintRelativePath('..')).toBe('');
    });
  });

  describe('matchesFileHintPattern', () => {
    it('returns 3 for exact match after normalization', () => {
      expect(
        matchesFileHintPattern(
          './Sources/Glance/HotkeyTap.swift',
          'Sources\\Glance\\HotkeyTap.swift/',
        ),
      ).toBe(3);
      expect(matchesFileHintPattern('index.ts', './index.ts')).toBe(3);
    });

    it('returns 2 for directory or non-generic filename suffix match on slash boundary', () => {
      expect(
        matchesFileHintPattern(
          'src/main/java/com/meituan/service/TobePayProductServiceImpl.java',
          'service/TobePayProductServiceImpl.java',
        ),
      ).toBe(2);
      expect(
        matchesFileHintPattern('Sources/Glance/HotkeyTap.swift', 'HotkeyTap.swift'),
      ).toBe(2);
      expect(
        matchesFileHintPattern('src/domain/distillation/index.ts', 'distillation/index.ts'),
      ).toBe(2);

      // Must respect slash boundary (no substring match on filename prefix)
      expect(
        matchesFileHintPattern('Sources/Glance/MyHotkeyTap.swift', 'HotkeyTap.swift'),
      ).toBe(0);

      // Leading slash anchors pattern and disables suffix matching
      expect(
        matchesFileHintPattern('Sources/Glance/HotkeyTap.swift', '/HotkeyTap.swift'),
      ).toBe(0);
    });

    it('prevents overly generic single filenames from cross-directory suffix matching', () => {
      const genericNames = [
        'index.ts',
        'README.md',
        'package.json',
        'main.ts',
        'types.ts',
        'mod.rs',
        'init.py',
        '__init__.py',
      ];
      for (const name of genericNames) {
        expect(matchesFileHintPattern(`src/sub/${name}`, name)).toBe(0);
      }
    });

    it('returns 1 for glob patterns and escapes regex metacharacters safely', () => {
      expect(
        matchesFileHintPattern(
          'src/main/java/com/meituan/InsuranceOrderService.java',
          '**/*.java',
        ),
      ).toBe(1);
      expect(
        matchesFileHintPattern(
          'src/main/java/com/meituan/InsuranceOrderService.java',
          'src/main/java/**/Insurance*.java',
        ),
      ).toBe(1);
      expect(
        matchesFileHintPattern(
          'src/main/java/InsuranceRoot.java',
          'src/main/java/**/Insurance*.java',
        ),
      ).toBe(1);
      expect(
        matchesFileHintPattern(
          'Sources/Glance/HotkeyTap.swift',
          'Sources/Glance/*.swift',
        ),
      ).toBe(1);
      expect(
        matchesFileHintPattern(
          'Sources/Glance/sub/HotkeyTap.swift',
          'Sources/Glance/*.swift',
        ),
      ).toBe(0);
      expect(matchesFileHintPattern('src/v1.test.ts', 'src/v?.test.ts')).toBe(1);
      // Dot in pattern should not act as regex any-char wildcard
      expect(matchesFileHintPattern('src/v1Xtest.ts', 'src/v?.test.ts')).toBe(0);
      expect(
        matchesFileHintPattern('src/foo(bar)+1.ts', 'src/foo(bar)+?.ts'),
      ).toBe(1);
    });

    it('returns 0 when either path or pattern normalizes to empty', () => {
      expect(matchesFileHintPattern('../a.ts', '*.ts')).toBe(0);
      expect(matchesFileHintPattern('src/a.ts', '../a.ts')).toBe(0);
      expect(matchesFileHintPattern('', 'a.ts')).toBe(0);
    });
  });

  describe('matchProjectFileHints', () => {
    it('filters disabled and already delivered rules, dedupes per rule by highest specificity, and enforces maxMatches = 2', () => {
      const rules: ProjectFileHintRule[] = [
        makeRule({
          id: 'rule-glob-new',
          files: ['Sources/Glance/*.swift'],
          updatedAt: 300,
        }),
        makeRule({
          id: 'rule-suffix-old',
          files: ['HotkeyTap.swift'],
          updatedAt: 100,
        }),
        makeRule({
          id: 'rule-exact-multi',
          files: ['**/*.swift', 'Sources/Glance/HotkeyTap.swift'],
          updatedAt: 50,
        }),
        makeRule({
          id: 'rule-disabled',
          files: ['Sources/Glance/HotkeyTap.swift'],
          enabled: false,
          updatedAt: 999,
        }),
        makeRule({
          id: 'rule-delivered',
          files: ['Sources/Glance/HotkeyTap.swift'],
          updatedAt: 999,
        }),
      ];

      const matches = matchProjectFileHints({
        targetPaths: ['./Sources/Glance/HotkeyTap.swift'],
        rules,
        deliveredRuleIds: new Set(['rule-delivered']),
      });

      expect(matches).toHaveLength(2);
      expect(matches[0]!.rule.id).toBe('rule-exact-multi');
      expect(matches[0]!.specificity).toBe(3);
      expect(matches[0]!.matchedPattern).toBe('Sources/Glance/HotkeyTap.swift');

      expect(matches[1]!.rule.id).toBe('rule-suffix-old');
      expect(matches[1]!.specificity).toBe(2);
    });

    it('breaks specificity ties by updatedAt desc then id asc', () => {
      const rules: ProjectFileHintRule[] = [
        makeRule({
          id: 'rule-b',
          files: ['Sources/Glance/*.swift'],
          updatedAt: 200,
        }),
        makeRule({
          id: 'rule-a',
          files: ['Sources/Glance/*.swift'],
          updatedAt: 200,
        }),
        makeRule({
          id: 'rule-c',
          files: ['Sources/Glance/*.swift'],
          updatedAt: 500,
        }),
      ];

      const matches = matchProjectFileHints({
        targetPaths: ['Sources/Glance/HotkeyTap.swift'],
        rules,
        maxMatches: 3,
      });

      expect(matches.map((m) => m.rule.id)).toEqual([
        'rule-c',
        'rule-a',
        'rule-b',
      ]);
    });
  });

  describe('buildConciseFileHintReminder', () => {
    it('collapses whitespace and extracts first 1-2 complete sentences within limit', () => {
      const body = `
        ### 根因复盘
        三指或钉住态下裸按 Q/W/M/F/H 不得触发窗口动作。
        必须校验修饰键门控后再分发快捷键！
        第三句补充背景说明不应该被带入简短提醒中。
      `;

      const reminder = buildConciseFileHintReminder(body, 220);
      expect(reminder).toBe(
        '三指或钉住态下裸按 Q/W/M/F/H 不得触发窗口动作。 必须校验修饰键门控后再分发快捷键！',
      );
      expect(reminder.length).toBeLessThanOrEqual(220);
    });

    it('truncates safely with ellipsis when exceeding maxChars', () => {
      const longSentence =
        '在修改 HotkeyTap.swift 或任何全局快捷键监听器时，必须先确认 CGEventFlags 修饰键掩码与输入法组合态检查均已生效，否则在中文输入或普通打字场景下会直接误触发关闭窗口与隐藏应用动作';

      const truncated = buildConciseFileHintReminder(longSentence, 48);
      expect(truncated.length).toBeLessThanOrEqual(48);
      expect(truncated.endsWith('…')).toBe(true);
    });
  });

  describe('formatFileHintPaperNote', () => {
    it('returns undefined for empty matches', () => {
      expect(formatFileHintPaperNote([])).toBeUndefined();
    });

    it('formats concise Chinese paper note with deduplicated basenames and obeys maxTotalChars', () => {
      const note = formatFileHintPaperNote([
        {
          rule: makeRule({
            id: 'r1',
            title: 'HotkeyTap 字母动作必须修饰键门控',
            reminder: '三指/钉住态裸按 Q/W/M/F/H 不得触发窗口动作',
            antiPattern: '裸按字母直接执行关闭/隐藏窗口',
          }),
          matchedFile: 'Sources/Glance/HotkeyTap.swift',
          matchedPattern: 'Sources/Glance/HotkeyTap.swift',
          specificity: 3,
        },
        {
          rule: makeRule({
            id: 'r2',
            title: '文件匹配必须保持纯领域零 I/O',
            reminder: '严禁在 src/domain 中引入 node:fs',
          }),
          matchedFile: 'src/domain/distillation/file-hint-matcher.ts',
          matchedPattern: 'file-hint-matcher.ts',
          specificity: 2,
        },
      ]);

      expect(note).toBeDefined();
      expect(note).toContain(
        '【Vigil 项目避坑提醒 · HotkeyTap.swift、file-hint-matcher.ts】',
      );
      expect(note).toContain('• HotkeyTap 字母动作必须修饰键门控');
      expect(note).toContain('  → 三指/钉住态裸按 Q/W/M/F/H 不得触发窗口动作');
      expect(note).toContain('  ✕ 避免：裸按字母直接执行关闭/隐藏窗口');
      expect(note!.length).toBeLessThanOrEqual(560);

      const tightNote = formatFileHintPaperNote(
        [
          {
            rule: makeRule({
              id: 'r1',
              title: '超长标题测试规则一',
              reminder: '这是一条非常长非常长的提醒内容'.repeat(10),
              antiPattern: '这是一条很长的反例'.repeat(5),
            }),
            matchedFile: 'Sources/Glance/HotkeyTap.swift',
            matchedPattern: 'HotkeyTap.swift',
            specificity: 3,
          },
        ],
        120,
      );
      expect(tightNote).toBeDefined();
      expect(tightNote!.length).toBeLessThanOrEqual(120);
      expect(tightNote).toContain('【Vigil 项目避坑提醒 · HotkeyTap.swift】');
    });
  });

  describe('evaluateDistilledActiveRule L1_RULE fileHintCount integration', () => {
    it('marks L1_RULE as effective with file-hint verdict when fileHintCount > 0 and afterRecurrenceCount is 0', () => {
      const res = evaluateDistilledActiveRule({
        level: 'L1_RULE',
        activeDays: 16,
        observedSessions: 8,
        handbookReadCount: 0,
        fileHintCount: 3,
        afterRecurrenceCount: 0,
      });

      expect(res.ruleKind).toBe('soft_rule');
      expect(res.status).toBe('effective');
      expect(res.statusLabel).toBe('生效中');
      expect(res.totalHits).toBe(3);
      expect(res.verdictReason).toBe(
        '触达关联文件时已自动提醒 3 次且未再复发，规则持续生效中',
      );
      expect(res.recommendation).toBe('keep');
    });

    it('prefers recurrence-drop verdict when beforeRecurrenceCount >= 2 and afterRecurrenceCount < beforeRecurrenceCount', () => {
      const res = evaluateDistilledActiveRule({
        level: 'L1_RULE',
        activeDays: 10,
        observedSessions: 6,
        fileHintCount: 2,
        beforeRecurrenceCount: 4,
        afterRecurrenceCount: 1,
      });

      expect(res.status).toBe('effective');
      expect(res.totalHits).toBe(2);
      expect(res.verdictReason).toBe(
        '启用前曾反复出现 4 次，启用后降至 1 次，约束正在起效',
      );
    });

    it('requires fileHintCount === 0 to mark L1_RULE as unnecessary', () => {
      const unnecessary = evaluateDistilledActiveRule({
        level: 'L1_RULE',
        activeDays: 14,
        observedSessions: 5,
        handbookReadCount: 0,
        fileHintCount: 0,
      });
      expect(unnecessary.status).toBe('unnecessary');

      const effectiveViaHint = evaluateDistilledActiveRule({
        level: 'L1_RULE',
        activeDays: 14,
        observedSessions: 5,
        handbookReadCount: 0,
        fileHintCount: 1,
      });
      expect(effectiveViaHint.status).toBe('effective');
    });
  });
});
