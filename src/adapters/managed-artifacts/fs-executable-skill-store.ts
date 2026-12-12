// ============================================================================
// FsExecutableSkillStore — Vigil 托管可执行脚本 Skill 存储与软链分发
//
// 存储布局：
//   ~/.vigil/skills/<slug>/SKILL.md         渐进式披露 Skill 描述（frontmatter + 步骤表）
//   ~/.vigil/skills/<slug>/scripts/run.sh   可执行固化脚本（0o755，支持 --dry-run 与首参目录覆盖）
//
// 分发机制：
//   1. 项目级（传入有效且非 homeDir 的 projectCwd）：
//      - 绝不再软链到全局宿主目录（同时清理该 slug 在全局宿主目录遗留的旧软链）；
//      - 在 `<projectCwd>/.agents/skills/vigil-<slug>` 创建跨宿主标准软链；
//      - 对项目内已存在的宿主配置目录（.claude / .pi / .gemini / .codex / .workbuddy / .copilot）
//        按需创建 `<projectCwd>/<host>/skills/vigil-<slug>`；
//      - 自动将忽略规则幂等写入 `<gitDir>/info/exclude` 托管区块，实现零 Git 污染。
//   2. 全局兜底（未传 projectCwd 或目录不存在 / 等于 homeDir）：
//      - 仅在全局宿主目录已存在时创建软链接 `vigil-<slug> -> ~/.vigil/skills/<slug>`，绝不覆盖用户自有同名目录。
// ============================================================================

import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmdirSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';

import { writeTextFilePreservingSymlinkSync } from './fs-handbook-store.js';
import {
  resolveCanonicalProjectRootSync,
  vigilManagedSkillDir,
  vigilManagedSkillMdPath,
  vigilManagedSkillScriptPath,
  vigilSkillsDir,
  type VigilPathOptions,
} from './paths.js';

export interface ExecutableSkillStep {
  readonly command: string;
  readonly skeleton?: string;
  readonly description?: string;
}

export interface ExecutableSkillInput {
  readonly slug: string;
  readonly assetId: string;
  readonly title: string;
  readonly description: string;
  readonly projectName: string;
  readonly projectCwd?: string;
  readonly triggerHint?: string;
  readonly failureHint?: string;
  readonly fileScopes?: readonly string[];
  readonly deliveryGateEnabled?: boolean;
  readonly steps: readonly (string | ExecutableSkillStep)[];
  readonly createdAt?: number;
}

export interface ManagedExecutableSkill {
  readonly slug: string;
  readonly skillName: string;
  readonly scope?: 'project' | 'global';
  readonly assetId: string;
  readonly title: string;
  readonly description: string;
  readonly projectName?: string;
  readonly projectCwd?: string;
  readonly skillDir: string;
  readonly skillMdPath: string;
  readonly scriptPath: string;
  readonly frontmatter: string;
  readonly scriptContent: string;
  readonly scriptPreview: string;
  readonly fileScopes: readonly string[];
  readonly deliveryGateEnabled: boolean;
  readonly steps: readonly string[];
  readonly triggerHint?: string;
  readonly failureHint?: string;
  readonly createdAt?: number;
}

export interface ExecutableSkillWriteResult {
  readonly slug: string;
  readonly skillName: string;
  readonly scope: 'project' | 'global';
  readonly skillDir: string;
  readonly skillMdPath: string;
  readonly scriptPath: string;
  readonly createdSymlinks: readonly string[];
  readonly excludedInGitInfo?: boolean;
}

export interface ExecutableSkillRemoveResult {
  readonly removed: boolean;
  readonly removedSymlinks: readonly string[];
}

interface NormalizedStep {
  readonly command: string;
  readonly skeleton?: string;
  readonly description: string;
}

interface HostSkillRootDef {
  readonly hostId: string;
  readonly relParent: readonly string[];
  readonly relSkills: readonly string[];
}

const HOST_SKILL_ROOTS: readonly HostSkillRootDef[] = [
  { hostId: 'agents', relParent: ['.agents'], relSkills: ['.agents', 'skills'] },
  { hostId: 'claude', relParent: ['.claude'], relSkills: ['.claude', 'skills'] },
  { hostId: 'workbuddy', relParent: ['.workbuddy'], relSkills: ['.workbuddy', 'skills'] },
  { hostId: 'copilot', relParent: ['.copilot'], relSkills: ['.copilot', 'skills'] },
  { hostId: 'pi', relParent: ['.pi', 'agent'], relSkills: ['.pi', 'agent', 'skills'] },
  { hostId: 'codex', relParent: ['.codex'], relSkills: ['.codex', 'skills'] },
  { hostId: 'dsh', relParent: ['.dsh'], relSkills: ['.dsh', 'skills'] },
];

const PROJECT_STANDARD_SKILL_ROOT: HostSkillRootDef = {
  hostId: 'agents',
  relParent: ['.agents'],
  relSkills: ['.agents', 'skills'],
};

const PROJECT_HOST_SKILL_ROOTS: readonly HostSkillRootDef[] = [
  { hostId: 'claude', relParent: ['.claude'], relSkills: ['.claude', 'skills'] },
  { hostId: 'pi', relParent: ['.pi'], relSkills: ['.pi', 'skills'] },
  { hostId: 'gemini', relParent: ['.gemini'], relSkills: ['.gemini', 'skills'] },
  { hostId: 'codex', relParent: ['.codex'], relSkills: ['.codex', 'skills'] },
  { hostId: 'workbuddy', relParent: ['.workbuddy'], relSkills: ['.workbuddy', 'skills'] },
  { hostId: 'copilot', relParent: ['.copilot'], relSkills: ['.copilot', 'skills'] },
];

const GIT_EXCLUDE_START = '# vigil-managed-skills:start';
const GIT_EXCLUDE_END = '# vigil-managed-skills:end';

function validateSlug(rawSlug: string): string {
  const slug = rawSlug.trim();
  if (
    slug.length === 0 ||
    slug.includes('/') ||
    slug.includes('\\') ||
    slug.includes('..') ||
    !/^[a-z0-9][a-z0-9_-]*$/u.test(slug)
  ) {
    throw new Error(`Invalid executable skill slug: ${rawSlug}`);
  }
  return slug;
}

function resolveHomeDir(options?: VigilPathOptions): string {
  const explicit = options?.homeDir?.trim();
  return explicit !== undefined && explicit.length > 0 ? explicit : homedir();
}

function nonEmptyTrimmed(value: string | undefined): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function resolveHostEnv(options?: VigilPathOptions): NodeJS.ProcessEnv | undefined {
  if (options?.env !== undefined) {
    return options.env;
  }
  return options?.homeDir === undefined ? process.env : undefined;
}

function isDirectorySync(targetPath: string): boolean {
  try {
    return existsSync(targetPath) && statSync(targetPath).isDirectory();
  } catch {
    return false;
  }
}

function resolveProjectRootForSymlinks(projectCwd: string): string {
  const trimmed = projectCwd.trim();
  const resolvedInput = resolve(trimmed).replace(/[\\/]+$/u, '') || resolve(trimmed);
  let dir = resolvedInput;
  while (true) {
    if (existsSync(join(dir, '.git'))) {
      return dir;
    }
    const parent = dirname(dir);
    if (parent === dir) {
      break;
    }
    dir = parent;
  }
  const canonical = resolveCanonicalProjectRootSync(trimmed);
  if (existsSync(join(canonical, '.git'))) {
    return canonical;
  }
  return resolvedInput;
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
  readonly frontmatter: string;
  readonly attrs: Readonly<Record<string, string>>;
  readonly body: string;
} {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/u.exec(content);
  if (match === null) {
    return { frontmatter: '', attrs: {}, body: content };
  }
  const attrs: Record<string, string> = {};
  for (const line of (match[1] ?? '').split(/\r?\n/u)) {
    const kv = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/u.exec(line.trim());
    if (kv !== null) {
      const key = kv[1]!;
      const value = unquoteYamlScalar(kv[2] ?? '');
      attrs[key] = value;
    }
  }
  return {
    frontmatter: `---\n${match[1] ?? ''}\n---`,
    attrs,
    body: content.slice(match[0].length),
  };
}

function singleQuoteShell(value: string): string {
  return `'${value.replace(/'/gu, `'\\''`)}'`;
}

function normalizeFileScopes(rawScopes: readonly string[] | undefined): string[] {
  if (!Array.isArray(rawScopes)) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of rawScopes) {
    if (typeof raw !== 'string') continue;
    const trimmed = raw.trim();
    if (trimmed.length === 0 || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

function parseFileScopes(raw: string | undefined): string[] {
  if (typeof raw !== 'string') return [];
  const trimmed = raw.trim();
  if (trimmed.length === 0) return [];

  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (Array.isArray(parsed)) {
      return normalizeFileScopes(
        parsed.filter((item): item is string => typeof item === 'string'),
      );
    }
  } catch {
    // Fall back to comma-separated or inline YAML list parsing
  }

  const inner =
    trimmed.startsWith('[') && trimmed.endsWith(']') ? trimmed.slice(1, -1) : trimmed;
  const parts = inner.split(',').map((part) => {
    const p = part.trim();
    if (
      (p.startsWith('"') && p.endsWith('"') && p.length >= 2) ||
      (p.startsWith("'") && p.endsWith("'") && p.length >= 2)
    ) {
      return p.slice(1, -1);
    }
    return p;
  });
  return normalizeFileScopes(parts);
}

function parseRunScriptSteps(scriptContent: string): string[] {
  if (scriptContent.length === 0) return [];
  const steps: string[] = [];
  for (const line of scriptContent.split(/\r?\n/u)) {
    const match = /^run_step\s+\d+\s+'(.*)'\s*$/u.exec(line.trim());
    if (match === null) continue;
    const rawQuoted = match[1] ?? '';
    steps.push(rawQuoted.replace(/'\\''/gu, "'"));
  }
  return steps;
}

function extractMarkdownSection(
  body: string,
  headingTitle: string,
  options?: { readonly excludeFileScopesLine?: boolean },
): string | undefined {
  const lines = body.split(/\r?\n/u);
  const headingPattern = new RegExp(
    `^##\\s+${headingTitle.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')}\\s*$`,
    'u',
  );
  const startIdx = lines.findIndex((line) => headingPattern.test(line.trim()));
  if (startIdx === -1) return undefined;

  const collected: string[] = [];
  for (let i = startIdx + 1; i < lines.length; i += 1) {
    const line = lines[i]!;
    if (/^#{1,2}\s+/u.test(line.trim())) {
      break;
    }
    if (options?.excludeFileScopesLine === true && /^关联文件范围：/u.test(line.trim())) {
      continue;
    }
    collected.push(line);
  }

  while (collected.length > 0 && collected[0]!.trim() === '') {
    collected.shift();
  }
  while (collected.length > 0 && collected[collected.length - 1]!.trim() === '') {
    collected.pop();
  }
  if (collected.length === 0) return undefined;
  return collected.join('\n');
}

function safeRealpath(targetPath: string): string {
  try {
    return realpathSync(targetPath);
  } catch {
    return resolve(targetPath);
  }
}

function isSymlinkPointingTo(linkPath: string, expectedTargetDir: string): boolean {
  try {
    const info = lstatSync(linkPath);
    if (!info.isSymbolicLink()) {
      return false;
    }
    const rawTarget = readlinkSync(linkPath);
    const resolvedTarget = isAbsolute(rawTarget)
      ? resolve(rawTarget)
      : resolve(dirname(linkPath), rawTarget);
    const canonicalExpected = safeRealpath(expectedTargetDir);
    const canonicalTarget = safeRealpath(resolvedTarget);
    return (
      resolvedTarget === resolve(expectedTargetDir) ||
      canonicalTarget === canonicalExpected
    );
  } catch {
    return false;
  }
}

function isPathInsideOrEqual(targetPath: string, rootDir: string): boolean {
  const rel = relative(resolve(rootDir), resolve(targetPath));
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

function isSymlinkPointingInsideRoot(linkPath: string, skillsRoot: string): boolean {
  try {
    const info = lstatSync(linkPath);
    if (!info.isSymbolicLink()) {
      return false;
    }
    const rawTarget = readlinkSync(linkPath);
    const resolvedTarget = isAbsolute(rawTarget)
      ? resolve(rawTarget)
      : resolve(dirname(linkPath), rawTarget);
    const canonicalTarget = safeRealpath(resolvedTarget);
    const resolvedSkillsRoot = resolve(skillsRoot);
    const canonicalSkillsRoot = safeRealpath(skillsRoot);
    return (
      isPathInsideOrEqual(resolvedTarget, resolvedSkillsRoot) ||
      isPathInsideOrEqual(canonicalTarget, canonicalSkillsRoot)
    );
  } catch {
    return false;
  }
}

function isValidProjectDir(projectCwd: string | undefined, homeDir: string): projectCwd is string {
  if (projectCwd === undefined) {
    return false;
  }
  const trimmed = projectCwd.trim();
  if (trimmed.length === 0) {
    return false;
  }
  try {
    if (!existsSync(trimmed) || !statSync(trimmed).isDirectory()) {
      return false;
    }
    if (safeRealpath(trimmed) === safeRealpath(homeDir)) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * 解析项目对应的真实 Git 目录（支持普通 `.git` 目录以及 worktree/submodule 的 `gitdir:` 文件）。
 * 非 Git 目录返回 `undefined`。
 */
export function resolveGitDir(projectCwd: string): string | undefined {
  const dotGitPath = join(projectCwd, '.git');
  try {
    if (!existsSync(dotGitPath)) {
      return undefined;
    }
    const stat = statSync(dotGitPath);
    if (stat.isDirectory()) {
      return resolve(dotGitPath);
    }
    if (!stat.isFile()) {
      return undefined;
    }
    const raw = readFileSync(dotGitPath, 'utf8');
    const match = /^gitdir:\s*(.+)$/mu.exec(raw);
    if (match === null) {
      return undefined;
    }
    const rawGitDir = match[1]!.trim();
    if (rawGitDir.length === 0) {
      return undefined;
    }
    const resolvedGitDir = isAbsolute(rawGitDir)
      ? resolve(rawGitDir)
      : resolve(projectCwd, rawGitDir);
    if (!existsSync(resolvedGitDir) || !statSync(resolvedGitDir).isDirectory()) {
      return undefined;
    }
    const commondirPath = join(resolvedGitDir, 'commondir');
    if (existsSync(commondirPath)) {
      try {
        const commonRel = readFileSync(commondirPath, 'utf8').trim();
        if (commonRel.length > 0) {
          const resolvedCommon = isAbsolute(commonRel)
            ? resolve(commonRel)
            : resolve(resolvedGitDir, commonRel);
          if (existsSync(resolvedCommon) && statSync(resolvedCommon).isDirectory()) {
            return resolvedCommon;
          }
        }
      } catch {
        // Fall back to resolvedGitDir
      }
    }
    return resolvedGitDir;
  } catch {
    return undefined;
  }
}

function getAllProjectSkillRoots(): readonly HostSkillRootDef[] {
  return [PROJECT_STANDARD_SKILL_ROOT, ...PROJECT_HOST_SKILL_ROOTS];
}

function collectActiveProjectExcludePatterns(
  projectCwd: string,
  skillsRoot: string,
): string[] {
  const patterns: string[] = [];
  for (const root of getAllProjectSkillRoots()) {
    const skillsDir = join(projectCwd, ...root.relSkills);
    if (!existsSync(skillsDir)) {
      continue;
    }
    let entries: string[];
    try {
      entries = readdirSync(skillsDir);
    } catch {
      continue;
    }
    const hasManagedSymlink = entries.some((name) => {
      if (!name.startsWith('vigil-') || name === 'vigil-handbook') {
        return false;
      }
      return isSymlinkPointingInsideRoot(join(skillsDir, name), skillsRoot);
    });
    if (hasManagedSymlink) {
      patterns.push(`${root.relSkills.join('/')}/vigil-*`);
    }
  }
  return patterns;
}

function upsertGitExcludeBlock(excludePath: string, patterns: readonly string[]): boolean {
  if (patterns.length === 0) {
    return false;
  }
  const blockLines = [GIT_EXCLUDE_START, ...patterns, GIT_EXCLUDE_END];
  const blockText = blockLines.join('\n');

  let existing = '';
  if (existsSync(excludePath)) {
    existing = readFileSync(excludePath, 'utf8');
  } else {
    mkdirSync(dirname(excludePath), { recursive: true });
  }

  const lines = existing.split(/\r?\n/u);
  const startIdx = lines.findIndex((line) => line.trim() === GIT_EXCLUDE_START);
  const endIdx =
    startIdx === -1
      ? -1
      : lines.findIndex((line, idx) => idx > startIdx && line.trim() === GIT_EXCLUDE_END);

  let nextContent: string;
  if (startIdx !== -1 && endIdx !== -1) {
    const updatedLines = [
      ...lines.slice(0, startIdx),
      ...blockLines,
      ...lines.slice(endIdx + 1),
    ];
    nextContent = updatedLines.join('\n');
    if (!nextContent.endsWith('\n')) {
      nextContent += '\n';
    }
  } else if (existing.trim().length === 0) {
    nextContent = `${blockText}\n`;
  } else {
    nextContent = `${existing.replace(/\s+$/u, '')}\n\n${blockText}\n`;
  }

  if (nextContent !== existing) {
    writeTextFilePreservingSymlinkSync(excludePath, nextContent);
  }
  return true;
}

function removeGitExcludeBlock(excludePath: string): void {
  if (!existsSync(excludePath)) {
    return;
  }
  const existing = readFileSync(excludePath, 'utf8');
  const lines = existing.split(/\r?\n/u);
  const startIdx = lines.findIndex((line) => line.trim() === GIT_EXCLUDE_START);
  if (startIdx === -1) {
    return;
  }
  const endIdx = lines.findIndex((line, idx) => idx > startIdx && line.trim() === GIT_EXCLUDE_END);
  if (endIdx === -1) {
    return;
  }

  const before = lines.slice(0, startIdx);
  const after = lines.slice(endIdx + 1);
  while (before.length > 0 && before[before.length - 1] === '') {
    before.pop();
  }
  while (before.length === 0 && after.length > 0 && after[0] === '') {
    after.shift();
  }
  const combined = [...before, ...after];
  while (combined.length > 0 && combined[combined.length - 1] === '') {
    combined.pop();
  }
  const nextContent = combined.length === 0 ? '' : `${combined.join('\n')}\n`;
  if (nextContent !== existing) {
    writeTextFilePreservingSymlinkSync(excludePath, nextContent);
  }
}

function syncProjectGitExclude(projectCwd: string, skillsRoot: string): boolean {
  const gitDir = resolveGitDir(projectCwd);
  if (gitDir === undefined) {
    return false;
  }
  const excludePath = join(gitDir, 'info', 'exclude');
  const patterns = collectActiveProjectExcludePatterns(projectCwd, skillsRoot);
  if (patterns.length === 0) {
    removeGitExcludeBlock(excludePath);
    return false;
  }
  return upsertGitExcludeBlock(excludePath, patterns);
}

function normalizeSteps(rawSteps: readonly (string | ExecutableSkillStep)[]): NormalizedStep[] {
  const out: NormalizedStep[] = [];
  for (const raw of rawSteps) {
    const cmd = (typeof raw === 'string' ? raw : raw.command)
      .replace(/[\r\n]+/gu, ' ')
      .trim();
    if (cmd.length === 0) continue;
    const skeleton = typeof raw === 'string' ? undefined : raw.skeleton?.trim();
    const desc =
      (typeof raw === 'string' ? undefined : raw.description?.trim()) ||
      `执行 \`${cmd.slice(0, 64)}\``;
    out.push({
      command: cmd,
      ...(skeleton ? { skeleton } : {}),
      description: desc,
    });
  }
  return out;
}

function buildRunScriptContent(params: {
  readonly assetId: string;
  readonly projectName: string;
  readonly defaultCwd: string;
  readonly steps: readonly NormalizedStep[];
}): string {
  const lines: string[] = [
    '#!/usr/bin/env bash',
    'set -euo pipefail',
    '# managed_by: vigil',
    `# asset_id: ${params.assetId.replace(/[\r\n]+/gu, ' ')}`,
    `# project_name: ${params.projectName.replace(/[\r\n]+/gu, ' ')}`,
    '',
    'DRY_RUN=0',
    `TARGET_DIR=${singleQuoteShell(params.defaultCwd)}`,
    '',
    'for arg in "$@"; do',
    '  if [[ "$arg" == "--dry-run" ]]; then',
    '    DRY_RUN=1',
    '  elif [[ "$arg" != -* ]]; then',
    '    TARGET_DIR="$arg"',
    '  fi',
    'done',
    '',
    'if [[ "$DRY_RUN" -eq 1 ]]; then',
    '  printf \'[dry-run] cwd: %s\\n\' "$TARGET_DIR"',
    'else',
    '  cd "$TARGET_DIR"',
    'fi',
    '',
    'run_step() {',
    '  local idx="$1"',
    '  local cmd="$2"',
    '  if [[ "$DRY_RUN" -eq 1 ]]; then',
    '    printf \'[dry-run] step %s: %s\\n\' "$idx" "$cmd"',
    '    return 0',
    '  fi',
    '  printf \'[run] step %s: %s\\n\' "$idx" "$cmd"',
    '  eval "$cmd"',
    '}',
    '',
  ];

  params.steps.forEach((step, idx) => {
    lines.push(`run_step ${idx + 1} ${singleQuoteShell(step.command)}`);
  });
  lines.push('');

  return lines.join('\n');
}

function buildSkillMarkdownContent(params: {
  readonly slug: string;
  readonly scope: 'project' | 'global';
  readonly assetId: string;
  readonly title: string;
  readonly description: string;
  readonly projectName: string;
  readonly projectCwd?: string;
  readonly triggerHint?: string;
  readonly failureHint?: string;
  readonly fileScopes: readonly string[];
  readonly deliveryGateEnabled: boolean;
  readonly steps: readonly NormalizedStep[];
}): string {
  const skillName = `vigil-${params.slug}`;
  const escapeCell = (val: string): string => val.replace(/\|/gu, '\\|').replace(/[\r\n]+/gu, ' ');
  const triggerHint = params.triggerHint?.trim();
  const failureHint = params.failureHint?.trim();
  const fileScopesLine =
    params.fileScopes.length > 0
      ? `关联文件范围：${params.fileScopes.map((scopeItem) => `\`${scopeItem}\``).join('、')}`
      : undefined;

  const lines: string[] = [
    '---',
    `name: ${formatYamlScalar(skillName)}`,
    'managed_by: vigil',
    'kind: executable_skill',
    `scope: ${params.scope}`,
    `asset_id: ${formatYamlScalar(params.assetId)}`,
    `project_name: ${formatYamlScalar(params.projectName)}`,
    ...(params.projectCwd !== undefined
      ? [`project_cwd: ${formatYamlScalar(params.projectCwd)}`]
      : []),
    ...(params.fileScopes.length > 0
      ? [`file_scopes: ${formatYamlScalar(JSON.stringify(params.fileScopes))}`]
      : []),
    `delivery_gate: ${params.deliveryGateEnabled ? 'true' : 'false'}`,
    `description: ${formatYamlScalar(params.description)}`,
    '---',
    '',
    `# ${params.title}`,
    '',
    '本 Skill 由 Vigil 沉淀工坊自动编译并托管，用于一键执行项目高频验证/构建工作流。',
  ];

  if (triggerHint !== undefined && triggerHint.length > 0) {
    lines.push('', '## 适用场景与触发条件', '', triggerHint);
    if (fileScopesLine !== undefined) {
      lines.push('', fileScopesLine);
    }
  } else if (fileScopesLine !== undefined) {
    lines.push('', fileScopesLine);
  }

  lines.push(
    '',
    '## 执行方式',
    '',
    '- 直接执行固化脚本：`bash ./scripts/run.sh`（默认在项目工作目录运行）',
    '- 仅预演不实际执行：`bash ./scripts/run.sh --dry-run`',
    '- 指定工作目录覆盖：`bash ./scripts/run.sh /path/to/repo`',
    '',
    '## 固化步骤表',
    '',
    '| 步骤 | 命令 | 说明 |',
    '| :---: | :--- | :--- |',
  );

  params.steps.forEach((step, idx) => {
    lines.push(
      `| ${idx + 1} | \`${escapeCell(step.command)}\` | ${escapeCell(step.description)} |`,
    );
  });

  if (failureHint !== undefined && failureHint.length > 0) {
    lines.push('', '## 失败排查与注意事项', '', failureHint);
  }

  lines.push('');

  return lines.join('\n');
}

function resolveHostSkillDirs(
  homeDir: string,
  options?: VigilPathOptions,
): Array<{
  readonly hostId: string;
  readonly parentDir: string;
  readonly skillsDir: string;
}> {
  const envSource = resolveHostEnv(options);
  const claudeParent =
    nonEmptyTrimmed(envSource?.['CLAUDE_CONFIG_DIR']) ?? join(homeDir, '.claude');
  const workBuddyParent =
    nonEmptyTrimmed(envSource?.['WORKBUDDY_HOME']) ?? join(homeDir, '.workbuddy');
  const copilotParent =
    nonEmptyTrimmed(envSource?.['COPILOT_HOME']) ?? join(homeDir, '.copilot');
  const codexParent =
    nonEmptyTrimmed(envSource?.['CODEX_HOME']) ?? join(homeDir, '.codex');
  const dshParent = nonEmptyTrimmed(envSource?.['DSH_HOME']) ?? join(homeDir, '.dsh');

  return [
    {
      hostId: 'agents',
      parentDir: join(homeDir, '.agents'),
      skillsDir: join(homeDir, '.agents', 'skills'),
    },
    { hostId: 'claude', parentDir: claudeParent, skillsDir: join(claudeParent, 'skills') },
    {
      hostId: 'workbuddy',
      parentDir: workBuddyParent,
      skillsDir: join(workBuddyParent, 'skills'),
    },
    { hostId: 'copilot', parentDir: copilotParent, skillsDir: join(copilotParent, 'skills') },
    {
      hostId: 'pi',
      parentDir: join(homeDir, '.pi', 'agent'),
      skillsDir: join(homeDir, '.pi', 'agent', 'skills'),
    },
    { hostId: 'codex', parentDir: codexParent, skillsDir: join(codexParent, 'skills') },
    { hostId: 'dsh', parentDir: dshParent, skillsDir: join(dshParent, 'skills') },
    {
      hostId: 'gemini',
      parentDir: join(homeDir, '.gemini', 'config'),
      skillsDir: join(homeDir, '.gemini', 'config', 'skills'),
    },
  ];
}

function isHostInstalledOnMachine(
  hostId: string,
  homeDir: string,
  options?: VigilPathOptions,
): boolean {
  if (hostId === 'pi') {
    return (
      isDirectorySync(join(homeDir, '.pi', 'agent')) ||
      isDirectorySync(join(homeDir, '.pi'))
    );
  }
  if (hostId === 'gemini') {
    return (
      isDirectorySync(join(homeDir, '.gemini', 'config')) ||
      isDirectorySync(join(homeDir, '.gemini'))
    );
  }
  const host = resolveHostSkillDirs(homeDir, options).find((h) => h.hostId === hostId);
  if (host === undefined) {
    return false;
  }
  return isDirectorySync(host.skillsDir) || isDirectorySync(host.parentDir);
}

function removeDirIfEmptySync(dirPath: string): boolean {
  try {
    if (!existsSync(dirPath) || !statSync(dirPath).isDirectory()) {
      return false;
    }
    if (readdirSync(dirPath).length > 0) {
      return false;
    }
    rmdirSync(dirPath);
    return true;
  } catch {
    return false;
  }
}

function pruneEmptyProjectSkillDirs(
  projectCwd: string,
  root: HostSkillRootDef,
  homeDir: string,
  options?: VigilPathOptions,
): void {
  const skillsDir = join(projectCwd, ...root.relSkills);
  if (removeDirIfEmptySync(skillsDir)) {
    if (
      root.hostId === PROJECT_STANDARD_SKILL_ROOT.hostId ||
      isHostInstalledOnMachine(root.hostId, homeDir, options)
    ) {
      const parentDir = join(projectCwd, ...root.relParent);
      removeDirIfEmptySync(parentDir);
    }
  }
}

function createSymlinkIfSafe(
  skillsDir: string,
  skillName: string,
  skillDir: string,
): string | undefined {
  const linkPath = join(skillsDir, skillName);
  let alreadyLinked = false;
  let occupiedByForeignEntry = false;
  try {
    lstatSync(linkPath);
    if (isSymlinkPointingTo(linkPath, skillDir)) {
      alreadyLinked = true;
    } else {
      occupiedByForeignEntry = true;
    }
  } catch {
    // ENOENT: safe to create symlink
  }

  if (occupiedByForeignEntry) {
    return undefined;
  }
  if (!alreadyLinked) {
    try {
      mkdirSync(skillsDir, { recursive: true });
      symlinkSync(skillDir, linkPath, 'dir');
      return linkPath;
    } catch {
      return undefined;
    }
  }
  return linkPath;
}

function unlinkHostSymlinkIfOwned(
  skillsDir: string,
  skillName: string,
  skillDir: string,
): string | undefined {
  const linkPath = join(skillsDir, skillName);
  if (!isSymlinkPointingTo(linkPath, skillDir)) {
    return undefined;
  }
  try {
    unlinkSync(linkPath);
    return linkPath;
  } catch {
    return undefined;
  }
}

function unlinkAllVigilSymlinksInDir(skillsDir: string, skillsRoot: string): string[] {
  if (!existsSync(skillsDir)) {
    return [];
  }
  let entries: string[];
  try {
    entries = readdirSync(skillsDir);
  } catch {
    return [];
  }
  const removed: string[] = [];
  for (const name of entries) {
    if (!name.startsWith('vigil-') || name === 'vigil-handbook') {
      continue;
    }
    const linkPath = join(skillsDir, name);
    if (!isSymlinkPointingInsideRoot(linkPath, skillsRoot)) {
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

/**
 * 写入 Vigil 托管的可执行脚本 Skill（`~/.vigil/skills/<slug>/`），并按作用域分发软链接：
 * - 项目级：仅软链到 `<projectCwd>/.agents/skills/` 与项目内已存在的宿主配置目录，并幂等写入 `<gitDir>/info/exclude`；
 * - 全局兜底：软链到全局已存在的宿主配置目录。
 */
export function writeExecutableSkillSync(
  input: ExecutableSkillInput,
  options?: VigilPathOptions,
): ExecutableSkillWriteResult {
  const slug = validateSlug(input.slug);
  const steps = normalizeSteps(input.steps);
  if (steps.length === 0) {
    throw new Error('Executable skill requires at least one non-empty step');
  }

  const homeDir = resolveHomeDir(options);
  const skillsRoot = vigilSkillsDir(options);
  const skillDir = vigilManagedSkillDir(slug, options);
  const skillMdPath = vigilManagedSkillMdPath(slug, options);
  const scriptPath = vigilManagedSkillScriptPath(slug, options);
  const trimmedProjectCwd = input.projectCwd?.trim();
  const resolvedProjectRoot =
    trimmedProjectCwd !== undefined && trimmedProjectCwd.length > 0
      ? resolveProjectRootForSymlinks(trimmedProjectCwd)
      : undefined;
  const isProjectScoped = isValidProjectDir(resolvedProjectRoot, homeDir);
  const canonicalProjectCwd = isProjectScoped ? resolvedProjectRoot : undefined;
  const scope: 'project' | 'global' = isProjectScoped ? 'project' : 'global';
  const defaultCwd =
    canonicalProjectCwd ??
    (trimmedProjectCwd !== undefined && trimmedProjectCwd.length > 0
      ? trimmedProjectCwd
      : process.cwd());

  const scriptContent = buildRunScriptContent({
    assetId: input.assetId,
    projectName: input.projectName,
    defaultCwd,
    steps,
  });
  writeTextFilePreservingSymlinkSync(scriptPath, scriptContent);
  chmodSync(scriptPath, 0o755);

  const fileScopes = normalizeFileScopes(input.fileScopes);
  const deliveryGateEnabled = input.deliveryGateEnabled === true;
  const recordedProjectCwd = canonicalProjectCwd ?? trimmedProjectCwd;

  const skillMdContent = buildSkillMarkdownContent({
    slug,
    scope,
    assetId: input.assetId,
    title: input.title,
    description: input.description,
    projectName: input.projectName,
    ...(recordedProjectCwd === undefined || recordedProjectCwd.length === 0
      ? {}
      : { projectCwd: recordedProjectCwd }),
    ...(input.triggerHint === undefined ? {} : { triggerHint: input.triggerHint }),
    ...(input.failureHint === undefined ? {} : { failureHint: input.failureHint }),
    fileScopes,
    deliveryGateEnabled,
    steps,
  });
  writeTextFilePreservingSymlinkSync(skillMdPath, skillMdContent);

  const skillName = `vigil-${slug}`;
  const createdSymlinks: string[] = [];

  if (canonicalProjectCwd !== undefined) {
    // 1. 清理该 slug 在全局宿主目录遗留的旧版软链，避免跨项目串味
    for (const host of resolveHostSkillDirs(homeDir, options)) {
      unlinkHostSymlinkIfOwned(host.skillsDir, skillName, skillDir);
    }

    // 2. 必然在项目内创建跨宿主标准软链 `<canonicalRepoRoot>/.agents/skills/vigil-<slug>`
    const standardSkillsDir = join(canonicalProjectCwd, ...PROJECT_STANDARD_SKILL_ROOT.relSkills);
    const stdLink = createSymlinkIfSafe(standardSkillsDir, skillName, skillDir);
    if (stdLink !== undefined) {
      createdSymlinks.push(stdLink);
    }

    // 3. 对项目内已存在的宿主配置目录，或宿主机已安装对应 Agent 的干净仓创建对应软链
    for (const host of PROJECT_HOST_SKILL_ROOTS) {
      const parentDir = join(canonicalProjectCwd, ...host.relParent);
      const shouldCreate =
        isDirectorySync(parentDir) ||
        isHostInstalledOnMachine(host.hostId, homeDir, options);
      if (!shouldCreate) {
        continue;
      }
      const hostSkillsDir = join(canonicalProjectCwd, ...host.relSkills);
      const link = createSymlinkIfSafe(hostSkillsDir, skillName, skillDir);
      if (link !== undefined) {
        createdSymlinks.push(link);
      }
    }

    // 4. 幂等更新 `<gitDir>/info/exclude`
    const excludedInGitInfo = syncProjectGitExclude(canonicalProjectCwd, skillsRoot);

    return {
      slug,
      skillName,
      scope,
      skillDir,
      skillMdPath,
      scriptPath,
      createdSymlinks,
      excludedInGitInfo,
    };
  }

  for (const host of resolveHostSkillDirs(homeDir, options)) {
    let hostDirExists = false;
    try {
      if (existsSync(host.skillsDir) && statSync(host.skillsDir).isDirectory()) {
        hostDirExists = true;
      } else if (existsSync(host.parentDir) && statSync(host.parentDir).isDirectory()) {
        hostDirExists = true;
      }
    } catch {
      hostDirExists = false;
    }

    if (!hostDirExists) {
      continue;
    }

    const link = createSymlinkIfSafe(host.skillsDir, skillName, skillDir);
    if (link !== undefined) {
      createdSymlinks.push(link);
    }
  }

  return {
    slug,
    skillName,
    scope,
    skillDir,
    skillMdPath,
    scriptPath,
    createdSymlinks,
  };
}

function readManagedExecutableSkillDir(
  dirName: string,
  options?: VigilPathOptions,
): ManagedExecutableSkill | undefined {
  const skillDir = vigilManagedSkillDir(dirName, options);
  try {
    if (!statSync(skillDir).isDirectory()) return undefined;
  } catch {
    return undefined;
  }

  const skillMdPath = vigilManagedSkillMdPath(dirName, options);
  const scriptPath = vigilManagedSkillScriptPath(dirName, options);
  if (!existsSync(skillMdPath)) return undefined;

  let skillMdRaw: string;
  try {
    skillMdRaw = readFileSync(skillMdPath, 'utf8');
  } catch {
    return undefined;
  }

  const { frontmatter, attrs, body } = parseFrontmatter(skillMdRaw);
  if (attrs['managed_by'] !== 'vigil') {
    return undefined;
  }

  let scriptContent = '';
  try {
    if (existsSync(scriptPath)) {
      scriptContent = readFileSync(scriptPath, 'utf8');
    }
  } catch {
    scriptContent = '';
  }

  const headingMatch = /^#\s+(.+)$/mu.exec(body);
  const title = headingMatch?.[1]?.trim() || attrs['name'] || `vigil-${dirName}`;
  const assetId = attrs['asset_id'] || `managed-skill:${dirName}`;
  const description = attrs['description'] || title;
  const projectName = attrs['project_name'];
  const projectCwd = attrs['project_cwd'];
  const scope =
    attrs['scope'] === 'project' || attrs['scope'] === 'global'
      ? attrs['scope']
      : undefined;
  const fileScopes = parseFileScopes(attrs['file_scopes']);
  const deliveryGateEnabled = attrs['delivery_gate']?.trim() === 'true';
  const steps = parseRunScriptSteps(scriptContent);
  const triggerHint = extractMarkdownSection(body, '适用场景与触发条件', {
    excludeFileScopesLine: true,
  });
  const failureHint = extractMarkdownSection(body, '失败排查与注意事项');

  let createdAt: number | undefined;
  try {
    createdAt = Math.round(statSync(skillMdPath).mtimeMs);
  } catch {
    createdAt = undefined;
  }

  return {
    slug: dirName,
    skillName: attrs['name'] || `vigil-${dirName}`,
    ...(scope === undefined ? {} : { scope }),
    assetId,
    title,
    description,
    ...(projectName ? { projectName } : {}),
    ...(projectCwd ? { projectCwd } : {}),
    skillDir,
    skillMdPath,
    scriptPath,
    frontmatter,
    scriptContent,
    scriptPreview: scriptContent,
    fileScopes,
    deliveryGateEnabled,
    steps,
    ...(triggerHint === undefined ? {} : { triggerHint }),
    ...(failureHint === undefined ? {} : { failureHint }),
    ...(createdAt === undefined ? {} : { createdAt }),
  };
}

/**
 * 扫描 `~/.vigil/skills/*\/SKILL.md`（仅认 `managed_by: vigil`），返回元数据与 `scripts/run.sh` 预览。
 */
export function listExecutableSkillsSync(
  options?: VigilPathOptions,
): readonly ManagedExecutableSkill[] {
  const skillsRoot = vigilSkillsDir(options);
  if (!existsSync(skillsRoot)) {
    return [];
  }

  let entries: string[];
  try {
    entries = readdirSync(skillsRoot).sort();
  } catch {
    return [];
  }

  const out: ManagedExecutableSkill[] = [];
  for (const dirName of entries) {
    if (dirName.startsWith('.')) continue;
    const skill = readManagedExecutableSkillDir(dirName, options);
    if (skill !== undefined) {
      out.push(skill);
    }
  }

  return out;
}

/**
 * 筛选绑定当前项目仓库的托管可执行脚本 Skill（按 `safeRealpath(projectCwd)` 精确匹配）。
 */
export function listProjectExecutableSkillsSync(
  projectCwd: string,
  options?: VigilPathOptions,
): readonly ManagedExecutableSkill[] {
  const homeDir = resolveHomeDir(options);
  if (!isValidProjectDir(projectCwd, homeDir)) {
    return [];
  }
  const canonicalProjectCwd = resolveCanonicalProjectRootSync(projectCwd.trim());
  return listExecutableSkillsSync(options).filter((skill) => {
    if (skill.scope === 'global') {
      return false;
    }
    const candidateCwd = skill.projectCwd?.trim();
    if (candidateCwd === undefined || candidateCwd.length === 0) {
      return false;
    }
    return resolveCanonicalProjectRootSync(candidateCwd) === canonicalProjectCwd;
  });
}

/**
 * 幂等切换指定 Skill 的 `delivery_gate` frontmatter 开关（绝不改动正文与 `scripts/run.sh`）。
 */
export function setExecutableSkillDeliveryGateSync(
  rawSlug: string,
  enabled: boolean,
  options?: VigilPathOptions,
): { readonly ok: boolean; readonly skill?: ManagedExecutableSkill; readonly message: string } {
  let slug: string;
  try {
    slug = validateSlug(rawSlug);
  } catch (error) {
    return {
      ok: false,
      message: error instanceof Error ? error.message : `Invalid executable skill slug: ${rawSlug}`,
    };
  }

  const skillMdPath = vigilManagedSkillMdPath(slug, options);
  if (!existsSync(skillMdPath)) {
    return {
      ok: false,
      message: `未找到可执行 Skill ${slug}：${skillMdPath}`,
    };
  }

  let rawContent: string;
  try {
    rawContent = readFileSync(skillMdPath, 'utf8');
  } catch (error) {
    return {
      ok: false,
      message: error instanceof Error ? error.message : `读取 SKILL.md 失败：${String(error)}`,
    };
  }

  const fmMatch = /^(---\r?\n)([\s\S]*?)(\r?\n---)(\r?\n?)/u.exec(rawContent);
  if (fmMatch === null) {
    return {
      ok: false,
      message: `Skill ${slug} 缺少 YAML frontmatter，无法更新 delivery_gate`,
    };
  }

  const { attrs } = parseFrontmatter(rawContent);
  if (attrs['managed_by'] !== 'vigil') {
    return {
      ok: false,
      message: `Skill ${slug} 非 Vigil 托管（managed_by !== vigil），已拒绝修改`,
    };
  }

  const eol = fmMatch[1]!.includes('\r\n') ? '\r\n' : '\n';
  const nextGateLine = `delivery_gate: ${enabled ? 'true' : 'false'}`;
  const fmLines = (fmMatch[2] ?? '').split(/\r?\n/u);
  let replaced = false;
  const updatedFmLines: string[] = [];
  for (const line of fmLines) {
    if (/^delivery_gate\s*:/u.test(line.trim())) {
      if (!replaced) {
        updatedFmLines.push(nextGateLine);
        replaced = true;
      }
    } else {
      updatedFmLines.push(line);
    }
  }
  if (!replaced) {
    updatedFmLines.push(nextGateLine);
  }

  const body = rawContent.slice(fmMatch[0].length);
  const nextContent = `${fmMatch[1]}${updatedFmLines.join(eol)}${fmMatch[3]}${fmMatch[4]}${body}`;
  if (nextContent !== rawContent) {
    writeTextFilePreservingSymlinkSync(skillMdPath, nextContent);
  }

  const updatedSkill = readManagedExecutableSkillDir(slug, options);
  if (updatedSkill === undefined) {
    return {
      ok: false,
      message: `更新后未能重新读取 Skill ${slug}`,
    };
  }

  return {
    ok: true,
    skill: updatedSkill,
    message: enabled
      ? `已为 ${updatedSkill.skillName} 开启交付门禁`
      : `已为 ${updatedSkill.skillName} 关闭交付门禁`,
  };
}

/**
 * 将一条 L2 可执行 Skill 无损浓缩为项目级 L1 手册规矩（标题 <= 60 字 + 结构化要点）。
 */
export function buildDowngradeL1RuleFromSkill(skill: ManagedExecutableSkill): {
  readonly title: string;
  readonly body: string;
} {
  const rawTitle = (skill.title || skill.skillName || skill.slug).trim();
  const strippedTitle = rawTitle
    .replace(/\s*[（(][^()（）]*\d+\s*步固化工作流[^()（）]*[）)]\s*$/u, '')
    .replace(/\s*工作流\s*[（(]\s*\d+\s*步\s*[）)]\s*$/u, '')
    .replace(/\s*[（(]\s*\d+\s*步\s*[）)]\s*$/u, '')
    .replace(/\s*工作流\s*$/u, '')
    .replace(/[\s·\-:：]+$/u, '')
    .trim();
  const baseTitle = strippedTitle.length > 0 ? strippedTitle : rawTitle;
  const titleSuffix = '（由技能退化保留）';
  const maxBaseLen = 60 - titleSuffix.length;
  const clippedBase =
    baseTitle.length > maxBaseLen
      ? `${baseTitle.slice(0, Math.max(1, maxBaseLen - 1)).trimEnd()}…`
      : baseTitle;
  const title = `${clippedBase}${titleSuffix}`;

  const bodyLines: string[] = [];
  if (skill.fileScopes.length > 0) {
    bodyLines.push(`- 适用改动范围：${skill.fileScopes.map((s) => `\`${s}\``).join('、')}`);
  }
  const triggerHint = skill.triggerHint?.trim();
  if (triggerHint !== undefined && triggerHint.length > 0) {
    bodyLines.push(`- 适用场景：${triggerHint.replace(/\s*\r?\n\s*/gu, ' ')}`);
  }
  bodyLines.push('- 关键检查步骤：');
  if (skill.steps.length > 0) {
    skill.steps.forEach((step, idx) => {
      bodyLines.push(`  ${idx + 1}. \`${step}\``);
    });
  } else {
    bodyLines.push(`  1. ${skill.description || baseTitle}`);
  }
  const failureHint = skill.failureHint?.trim();
  if (failureHint !== undefined && failureHint.length > 0) {
    bodyLines.push(`- 排障要点：${failureHint.replace(/\s*\r?\n\s*/gu, ' ')}`);
  }

  return {
    title,
    body: bodyLines.join('\n'),
  };
}

/**
 * 卸载指定 slug 的托管可执行脚本 Skill：移除项目级与全局宿主软链接、清理空的 Git exclude 区块并递归删除 `~/.vigil/skills/<slug>/`。
 */
export function removeExecutableSkill(
  rawSlug: string,
  options?: VigilPathOptions,
): ExecutableSkillRemoveResult {
  const slug = validateSlug(rawSlug);
  const homeDir = resolveHomeDir(options);
  const skillsRoot = vigilSkillsDir(options);
  const skillDir = vigilManagedSkillDir(slug, options);
  const skillMdPath = vigilManagedSkillMdPath(slug, options);
  const skillName = `vigil-${slug}`;
  const removedSymlinks: string[] = [];

  let projectCwd: string | undefined;
  if (existsSync(skillMdPath)) {
    try {
      const skillMdRaw = readFileSync(skillMdPath, 'utf8');
      const { attrs } = parseFrontmatter(skillMdRaw);
      const rawProjectCwd = attrs['project_cwd']?.trim();
      const canonicalRoot =
        rawProjectCwd !== undefined && rawProjectCwd.length > 0
          ? resolveProjectRootForSymlinks(rawProjectCwd)
          : undefined;
      if (isValidProjectDir(canonicalRoot, homeDir)) {
        projectCwd = canonicalRoot;
      }
    } catch {
      projectCwd = undefined;
    }
  }

  if (projectCwd !== undefined) {
    for (const root of getAllProjectSkillRoots()) {
      const skillsDir = join(projectCwd, ...root.relSkills);
      const removedPath = unlinkHostSymlinkIfOwned(skillsDir, skillName, skillDir);
      if (removedPath !== undefined) {
        removedSymlinks.push(removedPath);
      }
      pruneEmptyProjectSkillDirs(projectCwd, root, homeDir, options);
    }
  }

  for (const host of resolveHostSkillDirs(homeDir, options)) {
    const removedPath = unlinkHostSymlinkIfOwned(host.skillsDir, skillName, skillDir);
    if (removedPath !== undefined) {
      removedSymlinks.push(removedPath);
    }
  }

  let removed = false;
  if (existsSync(skillDir)) {
    rmSync(skillDir, { recursive: true, force: true });
    removed = true;
  }

  if (projectCwd !== undefined) {
    syncProjectGitExclude(projectCwd, skillsRoot);
  }

  return {
    removed: removed || removedSymlinks.length > 0,
    removedSymlinks,
  };
}

/**
 * 仅移除所有指向 `~/.vigil/skills/*` 的项目级与全局外部宿主软链接，并清理空的 Git exclude 区块，保留本地 `~/.vigil/skills/` 脚本。
 */
export function removeAllExecutableSkillSymlinks(
  options?: VigilPathOptions,
): readonly string[] {
  const homeDir = resolveHomeDir(options);
  const skillsRoot = vigilSkillsDir(options);
  const removed: string[] = [];

  const projectDirs = new Set<string>();
  const canonicalSeen = new Set<string>();
  for (const skill of listExecutableSkillsSync(options)) {
    const rawCwd = skill.projectCwd?.trim();
    const projectRoot =
      rawCwd !== undefined && rawCwd.length > 0
        ? resolveProjectRootForSymlinks(rawCwd)
        : undefined;
    if (isValidProjectDir(projectRoot, homeDir)) {
      const canonical = resolveCanonicalProjectRootSync(projectRoot);
      if (!canonicalSeen.has(canonical)) {
        canonicalSeen.add(canonical);
        projectDirs.add(projectRoot);
      }
    }
  }

  for (const projectCwd of projectDirs) {
    for (const root of getAllProjectSkillRoots()) {
      const skillsDir = join(projectCwd, ...root.relSkills);
      removed.push(...unlinkAllVigilSymlinksInDir(skillsDir, skillsRoot));
      pruneEmptyProjectSkillDirs(projectCwd, root, homeDir, options);
    }
    syncProjectGitExclude(projectCwd, skillsRoot);
  }

  for (const host of resolveHostSkillDirs(homeDir, options)) {
    removed.push(...unlinkAllVigilSymlinksInDir(host.skillsDir, skillsRoot));
  }

  return removed;
}

export const unlinkAllExecutableSkillHostSymlinks = removeAllExecutableSkillSymlinks;
