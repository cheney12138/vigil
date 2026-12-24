// ============================================================================
// FsHandbookStore — Vigil 托管开发手册单一真源（标准 Skill 形态）
//
// 存储布局：
//   ~/.vigil/handbook/SKILL.md                  渐进式披露总索引
//   ~/.vigil/handbook/rules/<topic>.md          全局分主题规则（boundary/trap/workflow/context）
//   ~/.vigil/handbook/projects/<slug>.md        项目级私密规范（零 Git 污染）
//   ~/.vigil/projects/<slug>/meta.json          项目元数据溯源
//
// 分发机制：
//   仅在宿主配置根目录（~/.agents、~/.claude、~/.workbuddy、~/.copilot、~/.pi/agent、~/.codex、~/.dsh）存在时，
//   在其 skills/vigil-handbook 创建指向 ~/.vigil/handbook 的软链接；
//   绝不覆盖用户自有同名目录或指向其他目标的软链接。
// ============================================================================

import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';

import type {
  HandbookRuleInput,
  HandbookRuleScope,
  HandbookRuleTopic,
  HandbookSkillLinkStatus,
  HandbookStorePort,
  StoredHandbookRule,
} from '../../ports/managed-artifacts.js';
import {
  computeVigilProjectSlug,
  formatDisplayPath,
  vigilHandbookDir,
  vigilHandbookProjectsDir,
  vigilHandbookRulesDir,
  vigilHandbookSkillPath,
  vigilProjectHandbookPath,
  vigilProjectMetaPath,
  type VigilPathOptions,
} from './paths.js';

export interface FsHandbookStoreOptions {
  readonly homeDir?: string;
  readonly vigilRoot?: string;
  readonly env?: NodeJS.ProcessEnv;
}

const VALID_TOPICS: readonly HandbookRuleTopic[] = [
  'boundary',
  'trap',
  'workflow',
  'context',
];

const TOPIC_META: Readonly<
  Record<
    HandbookRuleTopic,
    { readonly title: string; readonly scenario: string }
  >
> = {
  boundary: {
    title: '协作红线与架构禁令',
    scenario: '协作红线、架构约束与安全禁令',
  },
  trap: {
    title: '历史避坑与故障解法',
    scenario: '命令避坑、报错排查与已知陷阱',
  },
  workflow: {
    title: '标准流程与工具路由',
    scenario: '构建验证流程、工具选择与作业规范',
  },
  context: {
    title: '项目与领域上下文',
    scenario: '项目约定、领域术语与上下文背景',
  },
};

const HOST_SKILL_TARGETS: readonly {
  readonly hostId: string;
  readonly relParent: readonly string[];
}[] = [
  { hostId: 'agents', relParent: ['.agents'] },
  { hostId: 'claude', relParent: ['.claude'] },
  { hostId: 'workbuddy', relParent: ['.workbuddy'] },
  { hostId: 'copilot', relParent: ['.copilot'] },
  { hostId: 'pi', relParent: ['.pi', 'agent'] },
  { hostId: 'codex', relParent: ['.codex'] },
  { hostId: 'dsh', relParent: ['.dsh'] },
];

const RULE_BLOCK_RE =
  /<!--\s*vigil-rule:start\s+id=([^\s]+)\s+source=(.+?)\s+topic=([^\s]+)\s+at=([^\s>]+)\s*-->\r?\n([\s\S]*?)<!--\s*vigil-rule:end\s*-->/gu;

function normalizeTopic(raw: string | undefined): HandbookRuleTopic {
  if (
    raw === 'boundary' ||
    raw === 'trap' ||
    raw === 'workflow' ||
    raw === 'context'
  ) {
    return raw;
  }
  return 'context';
}

function sanitizeCommentValue(raw: string): string {
  return raw.replace(/-->/gu, '').replace(/[\r\n]+/gu, ' ').trim();
}

function formatYamlScalar(value: string): string {
  if (
    value.length === 0 ||
    /[:#\r\n"'{}[\],&*!|>%@`]|^\s|\s$/u.test(value)
  ) {
    return JSON.stringify(value);
  }
  return value;
}

function unquoteYamlScalar(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) {
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (typeof parsed === 'string') {
        return parsed;
      }
    } catch {
      return trimmed.slice(1, -1);
    }
  }
  if (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2) {
    return trimmed.slice(1, -1).replace(/''/gu, "'");
  }
  return trimmed;
}

function parseFrontmatter(content: string): {
  readonly attrs: Readonly<Record<string, string>>;
  readonly body: string;
} {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/u.exec(content);
  if (match === null) {
    return { attrs: {}, body: content };
  }
  const attrs: Record<string, string> = {};
  for (const line of (match[1] ?? '').split(/\r?\n/u)) {
    const kv = /^([A-Za-z0-9_]+)\s*:\s*(.*)$/u.exec(line.trim());
    if (kv !== null) {
      const key = kv[1]!;
      const value = unquoteYamlScalar(kv[2] ?? '');
      attrs[key] = value;
    }
  }
  return {
    attrs,
    body: content.slice(match[0].length),
  };
}

function safeRealpath(targetPath: string): string {
  try {
    return realpathSync(targetPath);
  } catch {
    return resolve(targetPath);
  }
}

function resolveWriteTargetSync(filePath: string): string {
  try {
    const info = lstatSync(filePath);
    if (info.isSymbolicLink()) {
      return safeRealpath(filePath);
    }
  } catch {
    // Target does not exist yet
  }
  return filePath;
}

/**
 * 原子写入文本文件；若目标本身为软链接，解析其指向的真实路径后再写入，避免破坏 dotfiles 等软链接。
 */
export function writeTextFilePreservingSymlinkSync(
  filePath: string,
  content: string,
): void {
  const targetPath = resolveWriteTargetSync(filePath);
  mkdirSync(dirname(targetPath), { recursive: true });

  let existingMode: number | undefined;
  try {
    existingMode = statSync(targetPath).mode & 0o777;
  } catch {
    // New file uses default permissions
  }

  const tmpPath = `${targetPath}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
  try {
    writeFileSync(
      tmpPath,
      content,
      existingMode !== undefined
        ? { encoding: 'utf8', mode: existingMode }
        : { encoding: 'utf8' },
    );
    renameSync(tmpPath, targetPath);
  } catch (error) {
    try {
      unlinkSync(tmpPath);
    } catch {
      // Ignore cleanup errors
    }
    throw error;
  }
}

function formatRuleBodyLines(rawBody: string, fallbackTitle: string): string[] {
  const lines = rawBody
    .split(/\r?\n/u)
    .map((line) => line.trimEnd())
    .filter((line) => line.trim().length > 0);

  if (lines.length === 0) {
    return [`- ${fallbackTitle}`];
  }

  return lines.map((line) => {
    const trimmed = line.trim();
    if (/^(?:[-*+]|\d+\.)\s+/u.test(trimmed)) {
      return trimmed;
    }
    return `- ${trimmed}`;
  });
}

function formatRuleBlock(input: HandbookRuleInput): {
  readonly rawBlock: string;
  readonly createdAt: number;
  readonly title: string;
  readonly body: string;
} {
  const createdAt =
    typeof input.createdAt === 'number' && Number.isFinite(input.createdAt)
      ? input.createdAt
      : Date.now();
  const iso = new Date(createdAt).toISOString();
  const dateStr = iso.slice(0, 10);
  const safeId = sanitizeCommentValue(input.id).replace(/\s+/gu, '_');
  const safeOrigin = sanitizeCommentValue(input.origin) || 'vigil';
  const topic = normalizeTopic(input.topic);
  const cleanTitle = input.title.replace(/[\r\n]+/gu, ' ').trim();
  const bodyLines = formatRuleBodyLines(input.body, cleanTitle);
  const evidence = input.evidence?.replace(/[\r\n]+/gu, ' ').trim();
  const originLine =
    evidence !== undefined && evidence.length > 0
      ? `- *来源：${safeOrigin}（${evidence} · ${dateStr}）*`
      : `- *来源：${safeOrigin}（${dateStr}）*`;

  const rawBlock = [
    `<!-- vigil-rule:start id=${safeId} source=${safeOrigin} topic=${topic} at=${iso} -->`,
    `### ${cleanTitle}`,
    ...bodyLines,
    originLine,
    '<!-- vigil-rule:end -->',
  ].join('\n');

  return {
    rawBlock,
    createdAt,
    title: cleanTitle,
    body: input.body.trim(),
  };
}

function parseRuleBlockInner(
  inner: string,
): {
  readonly title: string;
  readonly body: string;
  readonly evidence?: string;
} {
  const lines = inner.split(/\r?\n/u);
  let title = '';
  let evidence: string | undefined;
  const bodyLines: string[] = [];

  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed.length === 0) {
      continue;
    }
    if (title.length === 0 && trimmed.startsWith('### ')) {
      title = trimmed.slice(4).trim();
      continue;
    }
    const sourceMatch = /^-\s*\*来源：.+?（(.+?)）\*$/u.exec(trimmed);
    if (sourceMatch !== null) {
      const innerMeta = sourceMatch[1] ?? '';
      const dotIdx = innerMeta.lastIndexOf(' · ');
      if (dotIdx > 0) {
        const extracted = innerMeta.slice(0, dotIdx).trim();
        if (extracted.length > 0) {
          evidence = extracted;
        }
      }
      continue;
    }
    bodyLines.push(trimmed);
  }

  const normalizedBody =
    bodyLines.length === 1 && bodyLines[0]!.startsWith('- ')
      ? bodyLines[0]!.slice(2).trim()
      : bodyLines.join('\n').trim();

  return {
    title,
    body: normalizedBody,
    ...(evidence === undefined ? {} : { evidence }),
  };
}

function listMarkdownFiles(dirPath: string): string[] {
  if (!existsSync(dirPath)) {
    return [];
  }
  try {
    return readdirSync(dirPath)
      .filter((name) => name.endsWith('.md') && !name.startsWith('.'))
      .sort()
      .map((name) => join(dirPath, name));
  } catch {
    return [];
  }
}

function isSymlinkPointingTo(linkPath: string, targetDir: string): boolean {
  try {
    const st = lstatSync(linkPath);
    if (!st.isSymbolicLink()) {
      return false;
    }
    const rawTarget = readlinkSync(linkPath);
    const resolvedLinkTarget = resolve(dirname(linkPath), rawTarget);
    const normalizedExpected = resolve(targetDir);
    if (resolvedLinkTarget === normalizedExpected) {
      return true;
    }
    return safeRealpath(resolvedLinkTarget) === safeRealpath(normalizedExpected);
  } catch {
    return false;
  }
}

function countRuleBlocks(content: string): number {
  const matches = content.match(/<!--\s*vigil-rule:start\s+/gu);
  return matches === null ? 0 : matches.length;
}

export const PROJECT_HANDBOOK_INLINE_MAX_RULES = 6;
export const PROJECT_HANDBOOK_INLINE_MAX_CHARS = 1200;
const PROJECT_HANDBOOK_OVERFLOW_MAX_TITLES = 8;
const PROJECT_HANDBOOK_OVERFLOW_TITLE_MAX_CHARS = 60;

function normalizeHandbookBodyWhitespace(raw: string): string {
  const lines = raw
    .replace(/\r\n?/gu, '\n')
    .split('\n')
    .map((line) => line.trimEnd());
  const out: string[] = [];
  let pendingBlank = false;
  for (const line of lines) {
    if (line.trim().length === 0) {
      if (out.length > 0) {
        pendingBlank = true;
      }
      continue;
    }
    if (pendingBlank) {
      out.push('');
      pendingBlank = false;
    }
    out.push(line);
  }
  return out.join('\n').trim();
}

function formatInlineRuleBullet(title: string, body: string): string {
  const hasTitle = title.length > 0;
  const hasBody = body.length > 0;
  if (hasTitle && hasBody && body !== title) {
    const [firstLine = '', ...restLines] = body.split('\n');
    const indentedRest = restLines.map((line) => (line.length > 0 ? `  ${line}` : ''));
    return [`- **${title}**：${firstLine}`, ...indentedRest].join('\n');
  }
  const single = hasTitle ? title : body;
  const [firstLine = '', ...restLines] = single.split('\n');
  const indentedRest = restLines.map((line) => (line.length > 0 ? `  ${line}` : ''));
  return [`- ${firstLine}`, ...indentedRest].join('\n');
}

function clipHandbookOverflowTitle(rawTitle: string): string {
  const singleLine = rawTitle.replace(/\s+/gu, ' ').trim();
  if (singleLine.length <= PROJECT_HANDBOOK_OVERFLOW_TITLE_MAX_CHARS) {
    return singleLine;
  }
  return `${singleLine.slice(0, PROJECT_HANDBOOK_OVERFLOW_TITLE_MAX_CHARS - 1).trimEnd()}…`;
}

/**
 * 极速构建当前工作区的 Vigil 私密项目手册首轮提示（<1ms，只读不写磁盘）。
 * 规则条数与正文总长在阈值内时直接精简内联正文；超长时降级为标题清单 + 文件路径。
 */
export function buildPrivateProjectHandbookHintSync(
  cwd: string,
  options?: FsHandbookStoreOptions,
): string | undefined {
  const trimmed = cwd.trim();
  if (trimmed.length === 0 || trimmed === '/') {
    return undefined;
  }

  const homeDir = options?.homeDir?.trim() || homedir();
  const pathOpts: VigilPathOptions = {
    ...(options?.homeDir === undefined ? {} : { homeDir: options.homeDir }),
    ...(options?.vigilRoot === undefined ? {} : { vigilRoot: options.vigilRoot }),
    ...(options?.env === undefined ? {} : { env: options.env }),
  };

  const filePath = vigilProjectHandbookPath(trimmed, pathOpts);
  let content: string;
  try {
    content = readFileSync(filePath, 'utf8');
  } catch {
    return undefined;
  }

  const re = new RegExp(RULE_BLOCK_RE.source, 'gu');
  const rules: Array<{ readonly title: string; readonly body: string }> = [];
  let match: RegExpExecArray | null;
  while ((match = re.exec(content)) !== null) {
    const inner = match[5] ?? '';
    const parsedInner = parseRuleBlockInner(inner);
    const title = parsedInner.title.trim();
    const body = normalizeHandbookBodyWhitespace(parsedInner.body);
    if (title.length === 0 && body.length === 0) {
      continue;
    }
    rules.push({ title, body });
  }
  if (rules.length === 0) {
    return undefined;
  }

  const displayPath = formatDisplayPath(filePath, homeDir);
  const bulletLines = rules.map((rule) => formatInlineRuleBullet(rule.title, rule.body));
  const inlineBody = bulletLines.join('\n');

  if (
    rules.length <= PROJECT_HANDBOOK_INLINE_MAX_RULES &&
    inlineBody.length <= PROJECT_HANDBOOK_INLINE_MAX_CHARS
  ) {
    return [
      `[Vigil 项目手册] 当前项目有以下 ${rules.length} 条个人沉淀规范（仅对本项目生效，来源：${displayPath}）：`,
      inlineBody,
    ].join('\n');
  }

  const shownRules = rules.slice(0, PROJECT_HANDBOOK_OVERFLOW_MAX_TITLES);
  const indexLines = shownRules.map((rule) => {
    const fallback = rule.title || rule.body.split('\n')[0] || '';
    return `- ${clipHandbookOverflowTitle(fallback)}`;
  });
  const remaining = rules.length - shownRules.length;
  const lines = [
    `[Vigil 项目手册] 本项目有 ${rules.length} 条个人沉淀规范（超出首轮内联上限，改码前按需查阅 ${displayPath}）：`,
    ...indexLines,
  ];
  if (remaining > 0) {
    lines.push(`（其余 ${remaining} 条详见上述文件）`);
  }
  return lines.join('\n');
}

export class FsHandbookStore implements HandbookStorePort {
  private readonly homeDir: string;
  private readonly pathOpts: VigilPathOptions;

  constructor(options: FsHandbookStoreOptions = {}) {
    this.homeDir = options.homeDir?.trim() || homedir();
    this.pathOpts = {
      ...(options.homeDir === undefined ? {} : { homeDir: options.homeDir }),
      ...(options.vigilRoot === undefined ? {} : { vigilRoot: options.vigilRoot }),
      ...(options.env === undefined ? {} : { env: options.env }),
    };
  }

  upsertRuleSync(input: HandbookRuleInput): StoredHandbookRule {
    const topic = normalizeTopic(input.topic);
    const cleanId = sanitizeCommentValue(input.id).replace(/\s+/gu, '_');
    const formatted = formatRuleBlock({ ...input, id: cleanId, topic });
    const target = this.resolveTargetFile(input, topic);

    // 若相同 id 之前存在於其他文件（例如变更了 scope 或 topic），先从旧文件中移除。
    this.removeRuleFromOtherFilesSync(cleanId, target.filePath);

    let fileContent: string;
    if (existsSync(target.filePath)) {
      const existing = readFileSync(target.filePath, 'utf8');
      const replaced = this.replaceRuleInContent(existing, cleanId, formatted.rawBlock);
      if (replaced.found) {
        fileContent = replaced.content;
      } else {
        const trimmedExisting = existing.replace(/\s+$/u, '');
        fileContent =
          trimmedExisting.length === 0
            ? `${target.header}\n${formatted.rawBlock}\n`
            : `${trimmedExisting}\n\n${formatted.rawBlock}\n`;
      }
    } else {
      fileContent = `${target.header}\n${formatted.rawBlock}\n`;
    }

    writeTextFilePreservingSymlinkSync(target.filePath, fileContent);

    if (
      input.scope === 'project' &&
      target.projectCwd !== undefined &&
      target.projectSlug !== undefined
    ) {
      this.writeProjectMetaSync(
        target.projectCwd,
        target.projectName ?? basename(target.projectCwd),
        target.projectSlug,
      );
    }

    this.rebuildSkillIndexSync();
    this.syncSkillSymlinksSync();

    return {
      id: cleanId,
      title: formatted.title,
      body: formatted.body,
      scope: input.scope,
      topic,
      origin: sanitizeCommentValue(input.origin) || 'vigil',
      ...(input.evidence === undefined ? {} : { evidence: input.evidence }),
      ...(target.projectName === undefined ? {} : { projectName: target.projectName }),
      ...(target.projectCwd === undefined ? {} : { projectCwd: target.projectCwd }),
      ...(target.projectSlug === undefined ? {} : { projectSlug: target.projectSlug }),
      filePath: target.filePath,
      displayPath: formatDisplayPath(target.filePath, this.homeDir),
      createdAt: formatted.createdAt,
      rawBlock: formatted.rawBlock,
    };
  }

  async upsertRule(input: HandbookRuleInput): Promise<StoredHandbookRule> {
    return this.upsertRuleSync(input);
  }

  removeRuleSync(
    ruleId: string,
  ): { readonly removed: boolean; readonly filePath?: string } {
    const cleanId = sanitizeCommentValue(ruleId).replace(/\s+/gu, '_');
    const files = this.allRuleFilesSync();

    for (const filePath of files) {
      let existing: string;
      try {
        existing = readFileSync(filePath, 'utf8');
      } catch {
        continue;
      }

      const stripped = this.stripRuleFromContent(existing, cleanId);
      if (!stripped.removed) {
        continue;
      }

      if (countRuleBlocks(stripped.content) === 0) {
        try {
          unlinkSync(filePath);
        } catch {
          // Ignore unlink errors
        }
      } else {
        writeTextFilePreservingSymlinkSync(filePath, stripped.content);
      }

      this.rebuildSkillIndexSync();
      return { removed: true, filePath };
    }

    return { removed: false };
  }

  async removeRule(
    ruleId: string,
  ): Promise<{ readonly removed: boolean; readonly filePath?: string }> {
    return this.removeRuleSync(ruleId);
  }

  listRulesSync(): readonly StoredHandbookRule[] {
    const rules: StoredHandbookRule[] = [];
    for (const filePath of this.allRuleFilesSync()) {
      rules.push(...this.parseRulesFromFileSync(filePath));
    }
    return rules;
  }

  async listRules(): Promise<readonly StoredHandbookRule[]> {
    return this.listRulesSync();
  }

  rebuildSkillIndexSync(): { readonly skillPath: string; readonly ruleCount: number } {
    const skillPath = vigilHandbookSkillPath(this.pathOpts);
    const rules = this.listRulesSync();

    const globalByTopic = new Map<HandbookRuleTopic, StoredHandbookRule[]>();
    const projectGroups = new Map<
      string,
      {
        readonly slug: string;
        readonly projectName: string;
        readonly projectCwd: string;
        readonly relPath: string;
        readonly rules: StoredHandbookRule[];
      }
    >();

    for (const rule of rules) {
      if (rule.scope === 'global') {
        const list = globalByTopic.get(rule.topic) ?? [];
        list.push(rule);
        globalByTopic.set(rule.topic, list);
      } else {
        const slug = rule.projectSlug ?? basename(rule.filePath, '.md');
        const existing = projectGroups.get(slug);
        if (existing !== undefined) {
          existing.rules.push(rule);
        } else {
          projectGroups.set(slug, {
            slug,
            projectName: rule.projectName ?? slug,
            projectCwd: rule.projectCwd ?? '-',
            relPath: `projects/${slug}.md`,
            rules: [rule],
          });
        }
      }
    }

    const activeTopicLabels = VALID_TOPICS.filter((t) => (globalByTopic.get(t)?.length ?? 0) > 0)
      .map((t) => `${TOPIC_META[t].title}(${t})`);

    const topicsSummary =
      activeTopicLabels.length > 0 ? activeTopicLabels.join('、') : '暂无';
    const description = `Vigil 托管的个人通用开发手册（全局渐进披露；项目级私密规范由 Hook 按当前工作区自动内联激活）。覆盖全局主题：${topicsSummary}。`;

    const lines: string[] = [
      '---',
      'name: vigil-handbook',
      'managed_by: vigil',
      `description: ${formatYamlScalar(description)}`,
      '---',
      '',
      '# Vigil 托管开发手册',
      '',
      '本手册采用渐进式披露结构，由 Vigil 统一托管维护。修改代码或排查问题前，请按当前场景与项目路径**按需读取**下表对应的子文档，避免全量加载无关规则。',
      '',
      '## 全局规范索引',
      '',
    ];

    const globalRows = VALID_TOPICS.filter(
      (topic) => (globalByTopic.get(topic)?.length ?? 0) > 0,
    );
    if (globalRows.length === 0) {
      lines.push('暂无全局规范。', '');
    } else {
      lines.push('| 适用场景 | 相对路径 | 规则数 |');
      lines.push('| :--- | :--- | :---: |');
      for (const topic of globalRows) {
        const count = globalByTopic.get(topic)!.length;
        lines.push(`| ${TOPIC_META[topic].scenario} | \`rules/${topic}.md\` | ${count} |`);
      }
      lines.push('');
    }

    lines.push('## 项目级规范索引', '');
    const sortedProjects = [...projectGroups.values()].sort((a, b) =>
      a.projectName.localeCompare(b.projectName),
    );
    if (sortedProjects.length === 0) {
      lines.push('暂无项目级私密规范。', '');
    } else {
      lines.push(
        '项目级规范已由 Vigil Hook 按当前工作区自动内联激活；非当前工作区切勿读取其他项目条目。',
        '',
      );
      lines.push('| 项目名 | 工作路径 | 相对路径 | 规则数 |');
      lines.push('| :--- | :--- | :--- | :---: |');
      for (const proj of sortedProjects) {
        lines.push(
          `| ${proj.projectName} | \`${proj.projectCwd}\` | \`${proj.relPath}\` | ${proj.rules.length} |`,
        );
      }
      lines.push('');
    }

    writeTextFilePreservingSymlinkSync(skillPath, lines.join('\n'));
    return {
      skillPath,
      ruleCount: rules.length,
    };
  }

  async rebuildSkillIndex(): Promise<{
    readonly skillPath: string;
    readonly ruleCount: number;
  }> {
    return this.rebuildSkillIndexSync();
  }

  syncSkillSymlinksSync(): readonly HandbookSkillLinkStatus[] {
    const targetDir = vigilHandbookDir(this.pathOpts);
    const handbookExists = existsSync(targetDir);
    const statuses: HandbookSkillLinkStatus[] = [];

    for (const host of HOST_SKILL_TARGETS) {
      const parentDir = join(this.homeDir, ...host.relParent);
      const skillsDir = join(parentDir, 'skills');
      const linkPath = join(skillsDir, 'vigil-handbook');
      const displayPath = formatDisplayPath(linkPath, this.homeDir);

      let parentExists = false;
      try {
        parentExists = existsSync(parentDir) && statSync(parentDir).isDirectory();
      } catch {
        parentExists = false;
      }

      if (!handbookExists || !parentExists) {
        statuses.push({
          hostId: host.hostId,
          linkPath,
          displayPath,
          targetDir,
          linked: isSymlinkPointingTo(linkPath, targetDir),
        });
        continue;
      }

      let linked = false;
      let occupiedByForeignEntry = false;
      try {
        lstatSync(linkPath);
        if (isSymlinkPointingTo(linkPath, targetDir)) {
          linked = true;
        } else {
          // 目标路径已被用户自有目录/文件或其他软链接占用，严禁覆盖。
          occupiedByForeignEntry = true;
        }
      } catch {
        // ENOENT: safe to create symlink
      }

      if (!linked && !occupiedByForeignEntry) {
        try {
          mkdirSync(skillsDir, { recursive: true });
          symlinkSync(targetDir, linkPath, 'dir');
          linked = true;
        } catch {
          linked = false;
        }
      }

      statuses.push({
        hostId: host.hostId,
        linkPath,
        displayPath,
        targetDir,
        linked,
      });
    }

    return statuses;
  }

  async syncSkillSymlinks(): Promise<readonly HandbookSkillLinkStatus[]> {
    return this.syncSkillSymlinksSync();
  }

  removeAllSkillSymlinksSync(): readonly string[] {
    const targetDir = vigilHandbookDir(this.pathOpts);
    const removed: string[] = [];

    for (const host of HOST_SKILL_TARGETS) {
      const linkPath = join(this.homeDir, ...host.relParent, 'skills', 'vigil-handbook');
      if (!isSymlinkPointingTo(linkPath, targetDir)) {
        continue;
      }
      try {
        unlinkSync(linkPath);
        removed.push(linkPath);
      } catch {
        // Ignore unlink errors
      }
    }

    return removed;
  }

  async removeAllSkillSymlinks(): Promise<readonly string[]> {
    return this.removeAllSkillSymlinksSync();
  }

  inspectSkillSymlinksSync(): readonly HandbookSkillLinkStatus[] {
    const targetDir = vigilHandbookDir(this.pathOpts);
    return HOST_SKILL_TARGETS.map((host) => {
      const linkPath = join(this.homeDir, ...host.relParent, 'skills', 'vigil-handbook');
      return {
        hostId: host.hostId,
        linkPath,
        displayPath: formatDisplayPath(linkPath, this.homeDir),
        targetDir,
        linked: isSymlinkPointingTo(linkPath, targetDir),
      };
    });
  }

  async inspectSkillSymlinks(): Promise<readonly HandbookSkillLinkStatus[]> {
    return this.inspectSkillSymlinksSync();
  }

  buildProjectHintSync(cwd: string): string | undefined {
    return buildPrivateProjectHandbookHintSync(cwd, {
      homeDir: this.homeDir,
      ...(this.pathOpts.vigilRoot === undefined
        ? {}
        : { vigilRoot: this.pathOpts.vigilRoot }),
      ...(this.pathOpts.env === undefined ? {} : { env: this.pathOpts.env }),
    });
  }

  private resolveTargetFile(
    input: HandbookRuleInput,
    topic: HandbookRuleTopic,
  ): {
    readonly filePath: string;
    readonly header: string;
    readonly projectSlug?: string;
    readonly projectName?: string;
    readonly projectCwd?: string;
  } {
    if (input.scope === 'global') {
      const filePath = join(vigilHandbookRulesDir(this.pathOpts), `${topic}.md`);
      const header = [
        '---',
        'managed_by: vigil',
        'kind: handbook_rules',
        'scope: global',
        `topic: ${topic}`,
        '---',
        '',
        `# ${TOPIC_META[topic].title}`,
        '',
      ].join('\n');
      return { filePath, header };
    }

    const rawCwd = input.projectCwd?.trim();
    const projectCwd =
      rawCwd !== undefined && rawCwd.length > 0 ? resolve(rawCwd) : undefined;
    const projectName =
      input.projectName?.trim() ||
      (projectCwd !== undefined ? basename(projectCwd) : 'project');
    const slugSource = projectCwd ?? projectName;
    const projectSlug = computeVigilProjectSlug(slugSource);
    const filePath =
      projectCwd !== undefined
        ? vigilProjectHandbookPath(projectCwd, this.pathOpts)
        : join(vigilHandbookProjectsDir(this.pathOpts), `${projectSlug}.md`);

    const headerLines = [
      '---',
      'managed_by: vigil',
      'kind: handbook_rules',
      'scope: project',
      `project_slug: ${projectSlug}`,
      `project_name: ${formatYamlScalar(projectName)}`,
      ...(projectCwd !== undefined
        ? [`project_cwd: ${formatYamlScalar(projectCwd)}`]
        : []),
      '---',
      '',
      `# ${projectName} 私密开发规范`,
      '',
    ];

    return {
      filePath,
      header: headerLines.join('\n'),
      projectSlug,
      projectName,
      ...(projectCwd === undefined ? {} : { projectCwd }),
    };
  }

  private writeProjectMetaSync(
    repoRoot: string,
    projectName: string,
    slug: string,
  ): void {
    const metaPath = vigilProjectMetaPath(repoRoot, this.pathOpts);
    const payload = {
      repoRoot,
      projectName,
      slug,
      updatedAt: new Date().toISOString(),
    };
    writeTextFilePreservingSymlinkSync(
      metaPath,
      `${JSON.stringify(payload, null, 2)}\n`,
    );
  }

  private allRuleFilesSync(): string[] {
    return [
      ...listMarkdownFiles(vigilHandbookRulesDir(this.pathOpts)),
      ...listMarkdownFiles(vigilHandbookProjectsDir(this.pathOpts)),
    ];
  }

  private removeRuleFromOtherFilesSync(ruleId: string, keepFilePath: string): void {
    const normalizedKeep = resolve(keepFilePath);
    for (const filePath of this.allRuleFilesSync()) {
      if (resolve(filePath) === normalizedKeep) {
        continue;
      }
      let existing: string;
      try {
        existing = readFileSync(filePath, 'utf8');
      } catch {
        continue;
      }
      const stripped = this.stripRuleFromContent(existing, ruleId);
      if (!stripped.removed) {
        continue;
      }
      if (countRuleBlocks(stripped.content) === 0) {
        try {
          unlinkSync(filePath);
        } catch {
          // Ignore unlink errors
        }
      } else {
        writeTextFilePreservingSymlinkSync(filePath, stripped.content);
      }
    }
  }

  private replaceRuleInContent(
    content: string,
    ruleId: string,
    replacementBlock: string,
  ): { readonly found: boolean; readonly content: string } {
    let found = false;
    const re = new RegExp(RULE_BLOCK_RE.source, 'gu');
    const updated = content.replace(re, (fullMatch, matchedId: string) => {
      if (matchedId === ruleId) {
        found = true;
        return replacementBlock;
      }
      return fullMatch;
    });
    return { found, content: updated };
  }

  private stripRuleFromContent(
    content: string,
    ruleId: string,
  ): { readonly removed: boolean; readonly content: string } {
    let removed = false;
    const re = new RegExp(RULE_BLOCK_RE.source, 'gu');
    const updated = content
      .replace(re, (fullMatch, matchedId: string) => {
        if (matchedId === ruleId) {
          removed = true;
          return '';
        }
        return fullMatch;
      })
      .replace(/\n{3,}/gu, '\n\n')
      .replace(/\s+$/u, '\n');
    return { removed, content: updated };
  }

  private parseRulesFromFileSync(filePath: string): StoredHandbookRule[] {
    let content: string;
    try {
      content = readFileSync(filePath, 'utf8');
    } catch {
      return [];
    }

    const { attrs } = parseFrontmatter(content);
    const isProjectFile =
      attrs['scope'] === 'project' ||
      resolve(filePath).startsWith(resolve(vigilHandbookProjectsDir(this.pathOpts)));
    const scope: HandbookRuleScope = isProjectFile ? 'project' : 'global';
    const fileTopic = normalizeTopic(attrs['topic'] ?? basename(filePath, '.md'));
    const projectSlug = isProjectFile
      ? attrs['project_slug'] || basename(filePath, '.md')
      : undefined;
    const projectName = isProjectFile ? attrs['project_name'] || projectSlug : undefined;
    const projectCwd = isProjectFile ? attrs['project_cwd'] || undefined : undefined;
    const displayPath = formatDisplayPath(filePath, this.homeDir);

    const out: StoredHandbookRule[] = [];
    const re = new RegExp(RULE_BLOCK_RE.source, 'gu');
    let match: RegExpExecArray | null;
    while ((match = re.exec(content)) !== null) {
      const id = (match[1] ?? '').trim();
      const origin = (match[2] ?? '').trim();
      const topic = normalizeTopic(match[3] ?? fileTopic);
      const atIso = (match[4] ?? '').trim();
      const inner = match[5] ?? '';
      const parsedInner = parseRuleBlockInner(inner);
      const parsedTime = Date.parse(atIso);
      const createdAt = Number.isFinite(parsedTime) ? parsedTime : 0;

      out.push({
        id,
        title: parsedInner.title,
        body: parsedInner.body,
        scope,
        topic,
        origin,
        ...(parsedInner.evidence === undefined ? {} : { evidence: parsedInner.evidence }),
        ...(projectName === undefined ? {} : { projectName }),
        ...(projectCwd === undefined ? {} : { projectCwd }),
        ...(projectSlug === undefined ? {} : { projectSlug }),
        filePath,
        displayPath,
        createdAt,
        rawBlock: match[0],
      });
    }

    return out;
  }
}
