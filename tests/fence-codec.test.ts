import { describe, expect, it } from 'vitest';

import {
  extractLegacySmartFlowEntries,
  findManagedFenceSpan,
  isManagedFencePinnedToTop,
  parsePlaybooksFromFenceContent,
  promoteManagedFenceToTop,
  removeLegacySmartFlowEntries,
  removeManagedFence,
  upsertManagedFence,
} from '../src/domain/fence-codec.js';
import {
  ALL_HARNESS_PLAYBOOK_IDS,
  HARNESS_PACK_SUPPORTED_SOURCES,
  buildClaudeStandaloneEfficiencyFile,
  buildHarnessPlaybookRuleLine,
  buildVigilManagedFenceBlock,
  formatHarnessPackVersion,
} from '../src/domain/harness-playbooks.js';
import {
  estimateMarkdownTokens,
  sanitizeProjectSlugBase,
} from '../src/domain/managed-artifacts.js';

describe('domain/managed-artifacts pure helpers', () => {
  it('sanitizeProjectSlugBase normalizes names to <=32 lowercase [a-z0-9-] slug', () => {
    expect(sanitizeProjectSlugBase('AgentBuild')).toBe('agentbuild');
    expect(sanitizeProjectSlugBase('  My_App / Demo!  ')).toBe('my-app-demo');
    expect(sanitizeProjectSlugBase('中文项目')).toBe('project');
    expect(sanitizeProjectSlugBase('')).toBe('project');
    expect(
      sanitizeProjectSlugBase('very-long-repository-name-exceeding-thirty-two-characters'),
    ).toBe('very-long-repository-name-exceed');
  });

  it('estimateMarkdownTokens handles empty, CJK, and ASCII text', () => {
    expect(estimateMarkdownTokens('')).toBe(0);
    expect(estimateMarkdownTokens('   \n\t  ')).toBe(0);
    expect(estimateMarkdownTokens('中文')).toBe(3); // 2 * 1.5
    expect(estimateMarkdownTokens('abcd')).toBe(2); // ceil(4 * 0.28) = 2
  });
});

describe('domain/harness-playbooks L0 telegraphic rendering & packVersion', () => {
  it('renders 4 L0 rule lines under 180 tokens per supported source including antigravity and dsh', () => {
    expect(HARNESS_PACK_SUPPORTED_SOURCES).toContain('antigravity');
    expect(HARNESS_PACK_SUPPORTED_SOURCES).toContain('dsh');

    for (const sourceId of HARNESS_PACK_SUPPORTED_SOURCES) {
      const lines = ALL_HARNESS_PLAYBOOK_IDS.map((pb) =>
        buildHarnessPlaybookRuleLine(sourceId, pb),
      );
      for (const line of lines) {
        expect(line.includes('\n')).toBe(false);
      }
      expect(estimateMarkdownTokens(lines.join('\n'))).toBeLessThan(240);
    }

    expect(buildHarnessPlaybookRuleLine('antigravity', 'checklist-anchoring')).toContain(
      '`update_steps`',
    );
    expect(buildHarnessPlaybookRuleLine('antigravity', 'disjoint-parallel-subagents')).toContain(
      '`invoke_subagent`',
    );
    expect(buildHarnessPlaybookRuleLine('dsh', 'disjoint-parallel-subagents')).toContain(
      '并行子任务',
    );
  });

  it('formats packVersion consistently with comma separator and builds @import / handbook pointer blocks', () => {
    expect(formatHarnessPackVersion([])).toBe('v2:none');
    expect(formatHarnessPackVersion(['targeted-verify-first', 'checklist-anchoring'])).toBe(
      'v2:checklist-anchoring,targeted-verify-first',
    );
    expect(formatHarnessPackVersion(ALL_HARNESS_PLAYBOOK_IDS)).toBe(
      'v2:checklist-anchoring,disjoint-parallel-subagents,small-task-fast-path,targeted-verify-first',
    );

    const importFence = buildVigilManagedFenceBlock({
      sourceId: 'claude-code',
      enabledPlaybooks: ['checklist-anchoring', 'targeted-verify-first'],
      importPath: '~/.vigil/agents/claude-code.md',
    });
    expect(importFence).toBe(
      [
        '<!-- vigil-managed:start v=2 mode=import playbooks=checklist-anchoring,targeted-verify-first -->',
        '<!-- source: vigil/efficiency-workshop · 自动维护 · 支持一键卸载 -->',
        '@~/.vigil/agents/claude-code.md',
        '<!-- vigil-managed:end -->',
      ].join('\n'),
    );

    const standalone = buildClaudeStandaloneEfficiencyFile(['checklist-anchoring']);
    expect(standalone).toContain('managed_by: vigil');
    expect(standalone).toContain('source: efficiency-workshop');
    expect(standalone).toContain('target: claude-code');
    expect(standalone).toContain(buildHarnessPlaybookRuleLine('claude-code', 'checklist-anchoring'));

    const dshWithHandbook = buildVigilManagedFenceBlock({
      sourceId: 'dsh',
      enabledPlaybooks: ['small-task-fast-path'],
      handbookPointerPath: '~/.vigil/handbook/SKILL.md',
    });
    expect(dshWithHandbook).toContain('`~/.vigil/handbook/SKILL.md`');
  });
});

describe('domain/fence-codec', () => {
  it('parses new v2 fences, legacy v1 fences, and comma/plus playbook lists', () => {
    const newInline = buildVigilManagedFenceBlock({
      sourceId: 'codex',
      enabledPlaybooks: ['checklist-anchoring', 'targeted-verify-first'],
    });
    const newSpan = findManagedFenceSpan(newInline);
    expect(newSpan).toMatchObject({
      isLegacy: false,
      version: '2',
      playbooksAttr: 'checklist-anchoring,targeted-verify-first',
    });
    expect(parsePlaybooksFromFenceContent(newInline)).toEqual([
      'checklist-anchoring',
      'targeted-verify-first',
    ]);

    const newImport = buildVigilManagedFenceBlock({
      sourceId: 'claude-code',
      enabledPlaybooks: ALL_HARNESS_PLAYBOOK_IDS,
      importPath: '~/.vigil/agents/claude-code.md',
    });
    expect(findManagedFenceSpan(newImport)).toMatchObject({
      isLegacy: false,
      version: '2',
      mode: 'import',
    });
    expect(parsePlaybooksFromFenceContent(newImport)).toEqual(ALL_HARNESS_PLAYBOOK_IDS);

    const legacyV1 = [
      '<!-- vigil-harness-pack:start -->',
      '## Vigil 工程效率约定',
      '<!-- vigil-harness-pack:end -->',
    ].join('\n');
    expect(findManagedFenceSpan(legacyV1)).toMatchObject({ isLegacy: true });
    expect(parsePlaybooksFromFenceContent(legacyV1)).toEqual(ALL_HARNESS_PLAYBOOK_IDS);

    const legacyPlus = [
      '<!-- vigil-harness-pack:start playbooks=checklist-anchoring+small-task-fast-path -->',
      '...',
      '<!-- vigil-harness-pack:end -->',
    ].join('\n');
    expect(parsePlaybooksFromFenceContent(legacyPlus)).toEqual([
      'checklist-anchoring',
      'small-task-fast-path',
    ]);

    expect(parsePlaybooksFromFenceContent('<!-- vigil-managed:start v=2 playbooks=none -->\n<!-- vigil-managed:end -->')).toEqual([]);
    expect(findManagedFenceSpan('<!-- vigil-managed:start v=2 -->\nmissing end')).toBeUndefined();
  });

  it('upserts, migrates legacy fences in-place, and removes fences cleanly', () => {
    const block = buildVigilManagedFenceBlock({
      sourceId: 'pi',
      enabledPlaybooks: ['small-task-fast-path'],
    });

    expect(upsertManagedFence(undefined, block)).toBe(`${block}\n`);
    expect(upsertManagedFence('   \n', block)).toBe(`${block}\n`);

    const withUser = '# User Rules\n\n- Keep clean.\n';
    const appended = upsertManagedFence(withUser, block);
    expect(appended).toBe(`${withUser}\n${block}\n`);
    expect(upsertManagedFence(appended, block)).toBe(appended);
    expect(removeManagedFence(appended)).toBe(withUser);

    const legacyFile = [
      '# Header',
      '',
      '<!-- vigil-harness-pack:start -->',
      'old content',
      '<!-- vigil-harness-pack:end -->',
      '',
      '# Footer',
      '',
    ].join('\n');
    const migrated = upsertManagedFence(legacyFile, block);
    expect(migrated).not.toContain('vigil-harness-pack');
    expect(migrated).toContain('# Header');
    expect(migrated).toContain('# Footer');
    expect(migrated).toContain(block);

    expect(removeManagedFence(migrated)).toBe('# Header\n\n# Footer\n');
    expect(removeManagedFence(`${block}\n`)).toBe('');
    expect(removeManagedFence('# Plain file\n')).toBeUndefined();
  });

  it('extracts and safely removes legacy ## SmartFlow 沉淀规范 entries without touching user lines', () => {
    const doc = [
      '# AGENTS.md',
      '',
      '## SmartFlow 沉淀规范',
      '',
      '- 用户手写规则 A（绝对不能删）',
      '',
      '<!-- smartflow-asset: asset-1 -->',
      '- **必须跑单测**：修改后跑 vitest',
      '  - 子说明保留在同一条目内',
      '',
      '- 用户手写规则 B（也绝对不能删）',
      '',
      '<!-- smartflow-asset: asset-2 -->',
      '- **禁止跳过校验**：严禁 --no-verify',
      '',
      '## Other Section',
      '',
      '- Keep me',
      '',
    ].join('\n');

    const entries = extractLegacySmartFlowEntries(doc);
    expect(entries).toHaveLength(2);
    expect(entries[0]).toMatchObject({
      id: 'asset-1',
      title: '必须跑单测',
    });
    expect(entries[0]?.body).toContain('子说明保留在同一条目内');
    expect(entries[1]).toMatchObject({
      id: 'asset-2',
      title: '禁止跳过校验',
      body: '严禁 --no-verify',
    });

    // Remove only asset-1
    const partial = removeLegacySmartFlowEntries(doc, new Set(['asset-1']));
    expect(partial.removedIds).toEqual(['asset-1']);
    expect(partial.removedSectionHeading).toBe(false);
    expect(partial.content).toContain('- 用户手写规则 A（绝对不能删）');
    expect(partial.content).toContain('- 用户手写规则 B（也绝对不能删）');
    expect(partial.content).toContain('<!-- smartflow-asset: asset-2 -->');
    expect(partial.content).not.toContain('asset-1');

    // Remove all markers -> section heading stays because user-written lines remain
    const allMarked = removeLegacySmartFlowEntries(doc);
    expect(allMarked.removedIds).toEqual(['asset-1', 'asset-2']);
    expect(allMarked.removedSectionHeading).toBe(false);
    expect(allMarked.content).toContain('## SmartFlow 沉淀规范');
    expect(allMarked.content).toContain('- 用户手写规则 A（绝对不能删）');
    expect(allMarked.content).toContain('- 用户手写规则 B（也绝对不能删）');
    expect(allMarked.content).toContain('## Other Section');
  });

  it('removes ## SmartFlow 沉淀规范 heading when empty and supports rulebook inline markers', () => {
    const onlySmartFlow = [
      '# AGENTS.md',
      '',
      '## SmartFlow 沉淀规范',
      '',
      '<!-- smartflow-asset: a1 -->',
      '- **规范1**：内容1',
      '',
      '- **规范2**：内容2 <!-- smartflow-asset: a2 -->',
      '',
    ].join('\n');

    const entries = extractLegacySmartFlowEntries(onlySmartFlow);
    expect(entries.map((e) => e.id)).toEqual(['a1', 'a2']);
    expect(entries[1]).toMatchObject({
      id: 'a2',
      title: '规范2',
      body: '内容2',
    });

    const cleaned = removeLegacySmartFlowEntries(onlySmartFlow);
    expect(cleaned.removedIds).toEqual(['a1', 'a2']);
    expect(cleaned.removedSectionHeading).toBe(true);
    expect(cleaned.content).toBe('# AGENTS.md\n');

    // Pure SmartFlow section with no other content -> collapses to ''
    const bare = [
      '## SmartFlow 沉淀规范',
      '',
      '<!-- smartflow-asset: a1 -->',
      '- **规范1**：内容1',
      '',
    ].join('\n');
    const bareCleaned = removeLegacySmartFlowEntries(bare);
    expect(bareCleaned.removedSectionHeading).toBe(true);
    expect(bareCleaned.content).toBe('');
  });

  it('detects top-pinned fences (including after YAML frontmatter) and promotes fences to top idempotently', () => {
    const block = buildVigilManagedFenceBlock({
      sourceId: 'codex',
      enabledPlaybooks: ['checklist-anchoring', 'disjoint-parallel-subagents'],
    });

    // No fence -> not pinned, promote returns existing verbatim
    const plain = '# User Rules\n\n- Keep clean.\n';
    expect(isManagedFencePinnedToTop(plain)).toBe(false);
    expect(promoteManagedFenceToTop(plain)).toBe(plain);

    // Already at top (with optional leading whitespace) -> pinned & strictly idempotent
    const alreadyTop = `${block}\n\n# User Rules\n\n- Keep clean.\n`;
    expect(isManagedFencePinnedToTop(alreadyTop)).toBe(true);
    expect(promoteManagedFenceToTop(alreadyTop)).toBe(alreadyTop);
    const leadingBlankTop = `\n${block}\n\n# User Rules\n`;
    expect(isManagedFencePinnedToTop(leadingBlankTop)).toBe(true);
    expect(promoteManagedFenceToTop(leadingBlankTop)).toBe(leadingBlankTop);

    // Fence at bottom -> promoted to top without losing user content
    const atBottom = `# User Rules\n\n- Keep clean.\n\n${block}\n`;
    expect(isManagedFencePinnedToTop(atBottom)).toBe(false);
    const promotedFromBottom = promoteManagedFenceToTop(atBottom);
    expect(promotedFromBottom).toBe(`${block}\n\n# User Rules\n\n- Keep clean.\n`);
    expect(isManagedFencePinnedToTop(promotedFromBottom)).toBe(true);
    expect(promoteManagedFenceToTop(promotedFromBottom)).toBe(promotedFromBottom);
    expect(removeManagedFence(promotedFromBottom)).toBe('# User Rules\n\n- Keep clean.\n');

    // Fence in middle -> promoted to top, both header & footer preserved
    const inMiddle = `# Header\n\n${block}\n\n# Footer`;
    expect(isManagedFencePinnedToTop(inMiddle)).toBe(false);
    const promotedFromMiddle = promoteManagedFenceToTop(inMiddle);
    expect(promotedFromMiddle).toBe(`${block}\n\n# Header\n\n# Footer\n`);
    expect(isManagedFencePinnedToTop(promotedFromMiddle)).toBe(true);

    // YAML frontmatter at top -> preserved before fence, user rules preserved after
    const withFmBottom = [
      '---',
      'description: Custom agent instructions',
      'alwaysApply: true',
      '---',
      '',
      '# User Rules',
      '',
      '- Do not break tests.',
      '',
      block,
      '',
    ].join('\n');
    expect(isManagedFencePinnedToTop(withFmBottom)).toBe(false);
    const promotedWithFm = promoteManagedFenceToTop(withFmBottom);
    expect(promotedWithFm).toBe(
      [
        '---',
        'description: Custom agent instructions',
        'alwaysApply: true',
        '---',
        block,
        '',
        '# User Rules',
        '',
        '- Do not break tests.',
        '',
      ].join('\n'),
    );
    expect(isManagedFencePinnedToTop(promotedWithFm)).toBe(true);
    expect(promoteManagedFenceToTop(promotedWithFm)).toBe(promotedWithFm);
    expect(removeManagedFence(promotedWithFm)).toBe(
      ['---', 'description: Custom agent instructions', 'alwaysApply: true', '---', '', '# User Rules', '', '- Do not break tests.', ''].join('\n'),
    );

    // CRLF YAML frontmatter directly followed by fence -> detected as pinned
    const crlfPinned = `---\r\nscope: global\r\n---\r\n${block}\r\n\r\n# Body\r\n`;
    expect(isManagedFencePinnedToTop(crlfPinned)).toBe(true);
    expect(promoteManagedFenceToTop(crlfPinned)).toBe(crlfPinned);

    // Horizontal rule inside body must not be treated as frontmatter
    const hrBody = `# Title\n\n---\n\n${block}\n`;
    expect(isManagedFencePinnedToTop(hrBody)).toBe(false);
    expect(promoteManagedFenceToTop(hrBody)).toBe(`${block}\n\n# Title\n\n---\n`);
  });
});
