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
    id: 'checklist-anchoring',
    title: '阶段清单锚定',
    subtitle: '≥3 步跨模块任务自动建立阶段清单，实时同步进度到灵动岛',
    mechanism:
      '在开工首轮并行建立 3~8 步清单并随阶段同步状态，减少多文件改动的遗漏、返工与中途纠偏。',
  },
  {
    id: 'disjoint-parallel-subagents',
    title: '文件互斥并行子任务',
    subtitle: '≥3 个独立模块按文件所有权互斥拆分子任务并行执行',
    mechanism:
      '要求每个子任务独占不同文件集合与清晰接口契约，主控统一回读并执行全量编译与测试验收，缩短端到端墙钟耗时。',
  },
  {
    id: 'small-task-fast-path',
    title: '小活直改防过度仪式感',
    subtitle: '1~2 文件确定性小改直接原地完成，不建清单、不派子代理',
    mechanism:
      '守住 S 规模（1~2 文件）任务响应速度下限，防止模型在简单修改上盲目建清单或派子任务造成额外延迟。',
  },
  {
    id: 'targeted-verify-first',
    title: '精准校验前移',
    subtitle: '多文件改动先跑受影响模块单测 / 类型检查，交付前确保最后一次改动有通过的验证',
    mechanism:
      '跨文件修改完成后优先执行受影响模块的快速单测或类型校验，提前拦截编译与回归问题，交付前保证末次改动后有通过的验证记录，显著压低多轮返工。',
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
      return '- **小活直改**：1~2 文件确定性小改或单点问答直接原地完成，不建清单、不派子任务。';
    case 'checklist-anchoring':
      return `- **阶段清单**：${profile.checklistRule}`;
    case 'disjoint-parallel-subagents':
      return `- **文件互斥并行**：≥3 独立模块或大范围调研用 ${profile.subagentTool} 并行派发，各子任务独占文件列表不重叠，主控统一验收。`;
    case 'targeted-verify-first':
      return '- **校验前移**：多文件改动先跑受影响模块单测或类型检查，交付前确保末次改码后有通过验证。';
  }
}

export function buildClaudeStandaloneEfficiencyFile(
  enabledPlaybooks?: readonly HarnessPlaybookId[],
): string {
  const ordered =
    enabledPlaybooks === undefined
      ? [...ALL_HARNESS_PLAYBOOK_IDS]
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
      ? [...ALL_HARNESS_PLAYBOOK_IDS]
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
