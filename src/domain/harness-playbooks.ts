import type { HarnessPlaybookId, ManagedAgentSourceId } from './types.js';

// ============================================================================
// Pure Harness Efficacy Playbook Definitions & L0 Telegraphic Renderer
// (Zero Node I/O)
// ============================================================================

export type HarnessPackSourceId =
  | 'antigravity'
  | 'claude-code'
  | 'codex'
  | 'workbuddy'
  | 'pi'
  | 'dsh'
  | 'copilot';

export const HARNESS_PACK_VERSION = 'v2';

export const LEGACY_HARNESS_PACK_START = '<!-- vigil-harness-pack:start -->';
export const LEGACY_HARNESS_PACK_END = '<!-- vigil-harness-pack:end -->';
export const HARNESS_PACK_START = LEGACY_HARNESS_PACK_START;
export const HARNESS_PACK_END = LEGACY_HARNESS_PACK_END;

export const VIGIL_MANAGED_START = '<!-- vigil-managed:start -->';
export const VIGIL_MANAGED_END = '<!-- vigil-managed:end -->';

export const ALL_HARNESS_PLAYBOOK_IDS: readonly HarnessPlaybookId[] = [
  'checklist-anchoring',
  'disjoint-parallel-subagents',
  'small-task-fast-path',
  'targeted-verify-first',
];

export const ACTIVE_HARNESS_PLAYBOOK_IDS: readonly HarnessPlaybookId[] = [
  'small-task-fast-path',
  'disjoint-parallel-subagents',
];

export const RETIRED_HARNESS_PLAYBOOK_IDS: readonly HarnessPlaybookId[] = [
  'checklist-anchoring',
];

export const HARNESS_PACK_SUPPORTED_SOURCES: readonly HarnessPackSourceId[] = [
  'pi',
  'antigravity',
  'claude-code',
  'codex',
  'workbuddy',
  'dsh',
  'copilot',
];

export interface HarnessPlaybookMeta {
  readonly id: HarnessPlaybookId;
  readonly title: string;
  readonly subtitle: string;
  readonly mechanism: string;
}

export const HARNESS_PLAYBOOK_CATALOG: readonly HarnessPlaybookMeta[] = [
  {
    id: 'small-task-fast-path',
    title: '小活直改',
    subtitle: '1~2 个文件的小改动直接原地完成，不额外建清单或派子任务',
    mechanism:
      '简单确定性的改动与问答直接原地处理，减少无意义的步骤拆解与等待耗时。',
  },
  {
    id: 'disjoint-parallel-subagents',
    title: '子任务分工',
    subtitle: '多模块独立改动并行派发子任务，各自负责不重叠文件，主控统一验收',
    mechanism:
      '将互不依赖的多模块改动拆分给并行子任务，明确各自独占文件范围，完成后由主控统一检查与验证。',
  },
];

const SUPPORTED_HARNESS_PACK_SOURCES: ReadonlySet<ManagedAgentSourceId> = new Set(
  HARNESS_PACK_SUPPORTED_SOURCES,
);

const RULE_LINE_RENDER_ORDER: readonly HarnessPlaybookId[] = [
  'small-task-fast-path',
  'checklist-anchoring',
  'disjoint-parallel-subagents',
  'targeted-verify-first',
];

interface HarnessPackProfile {
  readonly displayPath: string;
  readonly checklistRule: string;
  readonly subagentTool: string;
}

const HARNESS_PACK_PROFILES: Readonly<Record<HarnessPackSourceId, HarnessPackProfile>> = {
  antigravity: {
    displayPath: '~/.gemini/config/AGENTS.md',
    checklistRule:
      '≥3 步跨模块任务首轮并行用 `update_steps` 建 3~8 步清单并同步至 `done`。',
    subagentTool: '`invoke_subagent`',
  },
  'claude-code': {
    displayPath: '~/.claude/CLAUDE.md',
    checklistRule:
      '≥3 步跨模块任务首轮并行用 `TaskCreate`/`TaskUpdate`（或 `TodoWrite`）建 3~8 步清单并同步至完成。',
    subagentTool: '`Agent`',
  },
  codex: {
    displayPath: '~/.codex/AGENTS.md',
    checklistRule:
      '≥3 步跨模块任务首轮并行用 `update_plan` 建 3~8 步清单并同步至 `completed`。',
    subagentTool: '`spawn_agent`',
  },
  workbuddy: {
    displayPath: '~/.workbuddy/AGENTS.md',
    checklistRule:
      '≥3 步跨模块任务首轮并行用 `TaskCreate`/`TaskUpdate`（或 `TodoWrite`）建 3~8 步清单并同步至完成。',
    subagentTool: '`Agent`',
  },
  pi: {
    displayPath: '~/.pi/agent/AGENTS.md',
    checklistRule:
      '≥3 步跨模块任务首轮并行用 `update_steps` 建 3~8 步清单并同步至 `done`。',
    subagentTool: '`subagent`',
  },
  dsh: {
    displayPath: '~/.dsh/AGENTS.md',
    checklistRule:
      '≥3 步跨模块任务开工先列 3~8 步精简清单并随阶段更新至全部完成。',
    subagentTool: '并行子任务',
  },
  copilot: {
    displayPath: '~/.copilot/copilot-instructions.md',
    checklistRule:
      '≥3 步跨模块任务开工先列 3~8 步精简清单并随阶段更新至全部完成。',
    subagentTool: '并行子任务',
  },
};

export function isHarnessPackSupported(
  sourceId: ManagedAgentSourceId,
): sourceId is HarnessPackSourceId {
  return SUPPORTED_HARNESS_PACK_SOURCES.has(sourceId);
}

export function harnessPackDisplayPath(sourceId: ManagedAgentSourceId): string | undefined {
  if (!isHarnessPackSupported(sourceId)) return undefined;
  return HARNESS_PACK_PROFILES[sourceId].displayPath;
}

export function normalizeHarnessPlaybooks(
  playbooks: readonly HarnessPlaybookId[],
): HarnessPlaybookId[] {
  const set = new Set<HarnessPlaybookId>(playbooks);
  return ALL_HARNESS_PLAYBOOK_IDS.filter((id) => set.has(id));
}

/**
 * 统一编码 `packVersion`：
 * - 空集返回 `'v2:none'`
 * - 非空返回 `'v2:' + ordered.join(',')`（与 `@smartflow/core` `adoption-tracker` 精确对齐）
 */
export function formatHarnessPackVersion(
  playbooks: readonly HarnessPlaybookId[],
): string {
  const ordered = normalizeHarnessPlaybooks(playbooks);
  if (ordered.length === 0) {
    return 'v2:none';
  }
  return `v2:${ordered.join(',')}`;
}

export function buildHarnessPlaybookRuleLine(
  sourceId: HarnessPackSourceId,
  playbookId: HarnessPlaybookId,
): string {
  const profile = HARNESS_PACK_PROFILES[sourceId];
  switch (playbookId) {
    case 'small-task-fast-path':
      return '- **小活直改**：1~2 个文件的小改动或单点问答直接原地完成，不额外建清单、不派子任务。';
    case 'disjoint-parallel-subagents':
      return `- **子任务分工**：多模块独立改动或大范围调研用 ${profile.subagentTool} 并行派发，各自负责不重叠文件，主控统一验收。`;
    case 'checklist-anchoring':
      return `- **阶段清单**：${profile.checklistRule}`;
    case 'targeted-verify-first':
      return '- **校验前移**：多文件改动先跑受影响模块单测或类型检查，交付前确保末次改码后有通过验证。';
  }
}

export function buildClaudeStandaloneEfficiencyFile(
  enabledPlaybooks?: readonly HarnessPlaybookId[],
): string {
  const ordered =
    enabledPlaybooks === undefined
      ? [...ACTIVE_HARNESS_PLAYBOOK_IDS]
      : normalizeHarnessPlaybooks(enabledPlaybooks);
  if (ordered.length === 0) {
    throw new Error('enabledPlaybooks 不能为空');
  }
  const enabledSet = new Set<HarnessPlaybookId>(ordered);
  const ruleLines = RULE_LINE_RENDER_ORDER.filter((id) => enabledSet.has(id)).map((id) =>
    buildHarnessPlaybookRuleLine('claude-code', id),
  );

  return [
    '---',
    'managed_by: vigil',
    'source: efficiency-workshop',
    'target: claude-code',
    '---',
    '',
    '## Vigil 效率约定（来源：能效工坊 · 自动维护）',
    '',
    ...ruleLines,
    '',
  ].join('\n');
}

export interface BuildVigilManagedFenceOptions {
  readonly sourceId: HarnessPackSourceId;
  readonly enabledPlaybooks?: readonly HarnessPlaybookId[];
  readonly importPath?: string;
  readonly handbookPointerPath?: string;
}

export function buildVigilManagedFenceBlock(
  options: BuildVigilManagedFenceOptions,
): string {
  const ordered =
    options.enabledPlaybooks === undefined
      ? [...ACTIVE_HARNESS_PLAYBOOK_IDS]
      : normalizeHarnessPlaybooks(options.enabledPlaybooks);
  if (ordered.length === 0) {
    throw new Error('enabledPlaybooks 不能为空');
  }

  const playbooksAttr = ordered.join(',');
  const importPath = options.importPath?.trim();
  if (importPath !== undefined && importPath.length > 0) {
    return [
      `<!-- vigil-managed:start v=2 mode=import playbooks=${playbooksAttr} -->`,
      '<!-- source: vigil/efficiency-workshop · 自动维护 · 支持一键卸载 -->',
      `@${importPath}`,
      VIGIL_MANAGED_END,
    ].join('\n');
  }

  const enabledSet = new Set<HarnessPlaybookId>(ordered);
  const ruleLines = RULE_LINE_RENDER_ORDER.filter((id) => enabledSet.has(id)).map((id) =>
    buildHarnessPlaybookRuleLine(options.sourceId, id),
  );

  const lines = [
    `<!-- vigil-managed:start v=2 playbooks=${playbooksAttr} -->`,
    '## Vigil 效率约定（来源：能效工坊 · 可一键卸载）',
    '',
    ...ruleLines,
  ];
  const handbookPointerPath = options.handbookPointerPath?.trim();
  if (handbookPointerPath !== undefined && handbookPointerPath.length > 0) {
    lines.push(
      `- **开发手册**：命中项目规范或历史避坑时按需查阅 \`${handbookPointerPath}\`。`,
    );
  }
  lines.push(VIGIL_MANAGED_END);
  return lines.join('\n');
}

export function buildHarnessPackBlock(
  sourceId: HarnessPackSourceId,
  enabledPlaybooks?: readonly HarnessPlaybookId[],
): string {
  return buildVigilManagedFenceBlock({
    sourceId,
    ...(enabledPlaybooks === undefined ? {} : { enabledPlaybooks }),
  });
}
