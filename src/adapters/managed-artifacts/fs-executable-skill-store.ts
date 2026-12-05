// ============================================================================
// FsExecutableSkillStore — Vigil 托管可执行脚本 Skill 存储与软链分发
//
// 存储布局：
//   ~/.vigil/skills/<slug>/SKILL.md         渐进式披露 Skill 描述（frontmatter + 步骤表）
//   ~/.vigil/skills/<slug>/scripts/run.sh   可执行固化脚本（0o755，支持 --dry-run 与首参目录覆盖）
//
// 分发机制：
//   仅在宿主目录（~/.agents/skills/、~/.claude/skills/、~/.workbuddy/skills/、~/.copilot/skills/、~/.pi/agent/skills/、~/.codex/skills/、~/.dsh/skills/）
//   已存在时创建软链接 `vigil-<slug> -> ~/.vigil/skills/<slug>`，绝不覆盖用户自有同名目录。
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
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';

import { writeTextFilePreservingSymlinkSync } from './fs-handbook-store.js';
import {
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
  readonly steps: readonly (string | ExecutableSkillStep)[];
  readonly createdAt?: number;
}

export interface ManagedExecutableSkill {
  readonly slug: string;
  readonly skillName: string;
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
  readonly createdAt?: number;
}

export interface ExecutableSkillWriteResult {
  readonly slug: string;
  readonly skillName: string;
  readonly skillDir: string;
  readonly skillMdPath: string;
  readonly scriptPath: string;
  readonly createdSymlinks: readonly string[];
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

const HOST_SKILL_ROOTS: readonly {
  readonly hostId: string;
  readonly relParent: readonly string[];
  readonly relSkills: readonly string[];
}[] = [
  { hostId: 'agents', relParent: ['.agents'], relSkills: ['.agents', 'skills'] },
  { hostId: 'claude', relParent: ['.claude'], relSkills: ['.claude', 'skills'] },
  { hostId: 'workbuddy', relParent: ['.workbuddy'], relSkills: ['.workbuddy', 'skills'] },
  { hostId: 'copilot', relParent: ['.copilot'], relSkills: ['.copilot', 'skills'] },
  { hostId: 'pi', relParent: ['.pi', 'agent'], relSkills: ['.pi', 'agent', 'skills'] },
  { hostId: 'codex', relParent: ['.codex'], relSkills: ['.codex', 'skills'] },
  { hostId: 'dsh', relParent: ['.dsh'], relSkills: ['.dsh', 'skills'] },
];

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
  readonly assetId: string;
  readonly title: string;
  readonly description: string;
  readonly projectName: string;
  readonly projectCwd?: string;
  readonly steps: readonly NormalizedStep[];
}): string {
  const skillName = `vigil-${params.slug}`;
  const escapeCell = (val: string): string => val.replace(/\|/gu, '\\|').replace(/[\r\n]+/gu, ' ');

  const lines: string[] = [
    '---',
    `name: ${formatYamlScalar(skillName)}`,
    'managed_by: vigil',
    'kind: executable_skill',
    `asset_id: ${formatYamlScalar(params.assetId)}`,
    `project_name: ${formatYamlScalar(params.projectName)}`,
    ...(params.projectCwd !== undefined
      ? [`project_cwd: ${formatYamlScalar(params.projectCwd)}`]
      : []),
    `description: ${formatYamlScalar(params.description)}`,
    '---',
    '',
    `# ${params.title}`,
    '',
    '本 Skill 由 Vigil 沉淀工坊自动编译并托管，用于一键执行项目高频验证/构建工作流。',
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
  ];

  params.steps.forEach((step, idx) => {
    lines.push(
      `| ${idx + 1} | \`${escapeCell(step.command)}\` | ${escapeCell(step.description)} |`,
    );
  });
  lines.push('');

  return lines.join('\n');
}

function resolveHostSkillDirs(homeDir: string): Array<{
  readonly hostId: string;
  readonly parentDir: string;
  readonly skillsDir: string;
}> {
  return HOST_SKILL_ROOTS.map((host) => ({
    hostId: host.hostId,
    parentDir: join(homeDir, ...host.relParent),
    skillsDir: join(homeDir, ...host.relSkills),
  }));
}

/**
 * 写入 Vigil 托管的可执行脚本 Skill（`~/.vigil/skills/<slug>/`），并向已存在的宿主 Skill 目录分发软链接。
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
  const skillDir = vigilManagedSkillDir(slug, options);
  const skillMdPath = vigilManagedSkillMdPath(slug, options);
  const scriptPath = vigilManagedSkillScriptPath(slug, options);
  const defaultCwd =
    input.projectCwd !== undefined && input.projectCwd.trim().length > 0
      ? input.projectCwd.trim()
      : process.cwd();

  const scriptContent = buildRunScriptContent({
    assetId: input.assetId,
    projectName: input.projectName,
    defaultCwd,
    steps,
  });
  writeTextFilePreservingSymlinkSync(scriptPath, scriptContent);
  chmodSync(scriptPath, 0o755);

  const skillMdContent = buildSkillMarkdownContent({
    slug,
    assetId: input.assetId,
    title: input.title,
    description: input.description,
    projectName: input.projectName,
    ...(input.projectCwd === undefined ? {} : { projectCwd: input.projectCwd }),
    steps,
  });
  writeTextFilePreservingSymlinkSync(skillMdPath, skillMdContent);

  const skillName = `vigil-${slug}`;
  const createdSymlinks: string[] = [];

  for (const host of resolveHostSkillDirs(homeDir)) {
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

    const linkPath = join(host.skillsDir, skillName);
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
      continue;
    }
    if (!alreadyLinked) {
      try {
        mkdirSync(host.skillsDir, { recursive: true });
        symlinkSync(skillDir, linkPath, 'dir');
        createdSymlinks.push(linkPath);
      } catch {
        // Best-effort symlink distribution
      }
    } else {
      createdSymlinks.push(linkPath);
    }
  }

  return {
    slug,
    skillName,
    skillDir,
    skillMdPath,
    scriptPath,
    createdSymlinks,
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
    const skillDir = join(skillsRoot, dirName);
    try {
      if (!statSync(skillDir).isDirectory()) continue;
    } catch {
      continue;
    }

    const skillMdPath = vigilManagedSkillMdPath(dirName, options);
    const scriptPath = vigilManagedSkillScriptPath(dirName, options);
    if (!existsSync(skillMdPath)) continue;

    let skillMdRaw: string;
    try {
      skillMdRaw = readFileSync(skillMdPath, 'utf8');
    } catch {
      continue;
    }

    const { frontmatter, attrs, body } = parseFrontmatter(skillMdRaw);
    if (attrs['managed_by'] !== 'vigil') {
      continue;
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

    let createdAt: number | undefined;
    try {
      createdAt = Math.round(statSync(skillMdPath).mtimeMs);
    } catch {
      createdAt = undefined;
    }

    out.push({
      slug: dirName,
      skillName: attrs['name'] || `vigil-${dirName}`,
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
      ...(createdAt === undefined ? {} : { createdAt }),
    });
  }

  return out;
}

/**
 * 卸载指定 slug 的托管可执行脚本 Skill：移除所有宿主软链接并递归删除 `~/.vigil/skills/<slug>/`。
 */
export function removeExecutableSkill(
  rawSlug: string,
  options?: VigilPathOptions,
): ExecutableSkillRemoveResult {
  const slug = validateSlug(rawSlug);
  const homeDir = resolveHomeDir(options);
  const skillDir = vigilManagedSkillDir(slug, options);
  const skillName = `vigil-${slug}`;
  const removedSymlinks: string[] = [];

  for (const host of resolveHostSkillDirs(homeDir)) {
    const linkPath = join(host.skillsDir, skillName);
    if (!isSymlinkPointingTo(linkPath, skillDir)) {
      continue;
    }
    try {
      unlinkSync(linkPath);
      removedSymlinks.push(linkPath);
    } catch {
      // Ignore unlink errors
    }
  }

  let removed = false;
  if (existsSync(skillDir)) {
    rmSync(skillDir, { recursive: true, force: true });
    removed = true;
  }

  return {
    removed: removed || removedSymlinks.length > 0,
    removedSymlinks,
  };
}

/**
 * 仅移除所有指向 `~/.vigil/skills/*` 的外部宿主软链接，保留本地 `~/.vigil/skills/` 脚本。
 */
export function removeAllExecutableSkillSymlinks(
  options?: VigilPathOptions,
): readonly string[] {
  const homeDir = resolveHomeDir(options);
  const skillsRoot = vigilSkillsDir(options);
  const canonicalSkillsRoot = safeRealpath(skillsRoot);
  const resolvedSkillsRoot = resolve(skillsRoot);
  const removed: string[] = [];

  for (const host of resolveHostSkillDirs(homeDir)) {
    if (!existsSync(host.skillsDir)) continue;
    let entries: string[];
    try {
      entries = readdirSync(host.skillsDir);
    } catch {
      continue;
    }
    for (const name of entries) {
      if (!name.startsWith('vigil-') || name === 'vigil-handbook') {
        continue;
      }
      const linkPath = join(host.skillsDir, name);
      try {
        const info = lstatSync(linkPath);
        if (!info.isSymbolicLink()) continue;
        const rawTarget = readlinkSync(linkPath);
        const resolvedTarget = isAbsolute(rawTarget)
          ? resolve(rawTarget)
          : resolve(dirname(linkPath), rawTarget);
        const canonicalTarget = safeRealpath(resolvedTarget);
        if (
          isPathInsideOrEqual(resolvedTarget, resolvedSkillsRoot) ||
          isPathInsideOrEqual(canonicalTarget, canonicalSkillsRoot)
        ) {
          unlinkSync(linkPath);
          removed.push(linkPath);
        }
      } catch {
        // Ignore broken/unreadable entries
      }
    }
  }

  return removed;
}
