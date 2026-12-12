import { stripDisplayPipeTail } from './workflow-skill-qualifier.js';

/**
 * 已启用的项目级 L2 Skill 运行时元数据（纯领域结构，零 I/O）。
 */
export interface ActiveProjectSkillMeta {
  readonly slug: string;
  readonly assetId: string;
  readonly title: string;
  readonly projectName: string;
  readonly projectCwd?: string;
  readonly fileScopes: readonly string[];
  readonly deliveryGateEnabled: boolean;
  readonly steps: readonly string[];
  readonly scriptPath: string;
}

export interface BypassedSkillMatch {
  readonly skill: ActiveProjectSkillMeta;
  readonly matchedStep: string;
  readonly nudgeMessage: string;
}

export interface ViolatedDeliveryGateSkill {
  readonly skill: ActiveProjectSkillMeta;
  readonly matchedFiles: readonly string[];
  readonly missingSteps: readonly string[];
}

export interface SkillDeliveryContractData {
  readonly id: string;
  readonly whenModified: readonly string[];
  readonly requireVerify: readonly string[];
  readonly label: string;
  readonly verifyHint: string;
  readonly enabled: boolean;
  readonly assetId: string;
  readonly source: 'distill';
}

const DEFAULT_EXCLUDED_DOC_OR_LOCK_EXT_RE = /\.(?:md|txt)$/iu;
const DEFAULT_EXCLUDED_BASENAMES: ReadonlySet<string> = new Set([
  '.ds_store',
  'package-lock.json',
  'yarn.lock',
  'pnpm-lock.yaml',
]);

const LEADING_CD_RE = /^cd\s+(?:"[^"]+"|'[^']+'|\S+)\s*&&\s*(.+)$/u;
const LEADING_ENV_ASSIGN_RE = /^(?:[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|[^\s]*)\s+)+/u;

const COMMIT_OR_RELEASE_GIT_RE =
  /^(?:\/[^\s]+\/)?git(?:\s+(?:-[Cc]\s+\S+|--[a-z-]+(?:=\S+)?))*\s+(?:commit|push)\b/iu;
const COMMIT_OR_RELEASE_TOOL_RE =
  /^(?:(?:\/[^\s]+\/)?mcak\s+release\b|(?:npm|pnpm|yarn)\s+publish\b|gh\s+release\s+create\b)/iu;

function collapseWhitespace(text: string): string {
  return text.trim().replace(/\s+/gu, ' ');
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
}

function normalizeRelativePath(rawPath: string): string {
  const replaced = rawPath.trim().replace(/\\/gu, '/').replace(/\/+/gu, '/');
  if (replaced.length === 0) {
    return '';
  }
  const stack: string[] = [];
  for (const seg of replaced.split('/')) {
    if (seg === '' || seg === '.') {
      continue;
    }
    if (seg === '..') {
      if (stack.length > 0 && stack[stack.length - 1] !== '..') {
        stack.pop();
      } else {
        stack.push('..');
      }
      continue;
    }
    stack.push(seg);
  }
  return stack.join('/');
}

function isDefaultDocOrLockFile(relPath: string): boolean {
  if (DEFAULT_EXCLUDED_DOC_OR_LOCK_EXT_RE.test(relPath)) {
    return true;
  }
  const slashIdx = relPath.lastIndexOf('/');
  const baseName = (slashIdx >= 0 ? relPath.slice(slashIdx + 1) : relPath).toLowerCase();
  return DEFAULT_EXCLUDED_BASENAMES.has(baseName);
}

function compileFileScopePattern(rawPattern: string): RegExp | undefined {
  const pattern = normalizeRelativePath(rawPattern);
  if (pattern.length === 0) {
    return undefined;
  }

  // `*.ext`（无目录分隔符）：匹配任意层级下以该后缀结尾的文件
  if (!pattern.includes('/') && pattern.startsWith('*.') && !pattern.slice(2).includes('*')) {
    const rest = pattern.slice(1);
    return new RegExp(`(?:^|/)[^/]*${escapeRegExp(rest)}$`, 'u');
  }

  let regex = '^';
  let i = 0;
  while (i < pattern.length) {
    const ch = pattern[i]!;
    if (ch === '*') {
      if (pattern[i + 1] === '*') {
        if (pattern[i + 2] === '/') {
          regex += '(?:.*/)?';
          i += 3;
          continue;
        }
        regex += '.*';
        i += 2;
        continue;
      }
      regex += '[^/]*';
      i += 1;
      continue;
    }
    if (ch === '?') {
      regex += '[^/]';
      i += 1;
      continue;
    }
    regex += escapeRegExp(ch);
    i += 1;
  }
  regex += '$';
  return new RegExp(regex, 'u');
}

/**
 * 判断仓库相对改动文件路径列表是否命中技能 `fileScopes`；
 * 当 `fileScopes` 为空时，匹配所有非纯文档/锁文件的改动路径。
 */
export function matchesFileScopes(
  relativePaths: readonly string[],
  fileScopes: readonly string[],
): readonly string[] {
  const normalizedPaths: string[] = [];
  const seenPaths = new Set<string>();
  for (const raw of relativePaths) {
    const norm = normalizeRelativePath(raw);
    if (norm.length > 0 && !seenPaths.has(norm)) {
      seenPaths.add(norm);
      normalizedPaths.push(norm);
    }
  }
  if (normalizedPaths.length === 0) {
    return [];
  }

  const compiledScopes = fileScopes
    .map(compileFileScopePattern)
    .filter((re): re is RegExp => re !== undefined);

  if (compiledScopes.length === 0) {
    return normalizedPaths.filter((p) => !isDefaultDocOrLockFile(p));
  }

  return normalizedPaths.filter((relPath) =>
    compiledScopes.some((re) => re.test(relPath)),
  );
}

function splitShellByOperators(
  command: string,
  operators: readonly ('&&' | '||' | ';' | '|')[],
): string[] {
  const segments: string[] = [];
  let quote: '"' | "'" | null = null;
  let escaped = false;
  let start = 0;

  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i]!;
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === '\\' && quote !== "'") {
      escaped = true;
      continue;
    }
    if (ch === '"' || ch === "'") {
      if (quote === null) {
        quote = ch;
      } else if (quote === ch) {
        quote = null;
      }
      continue;
    }
    if (quote !== null) {
      continue;
    }

    let matchedOp: string | undefined;
    for (const op of operators) {
      if (command.startsWith(op, i)) {
        matchedOp = op;
        break;
      }
    }
    if (matchedOp !== undefined) {
      const slice = command.slice(start, i).trim();
      if (slice.length > 0) {
        segments.push(slice);
      }
      i += matchedOp.length - 1;
      start = i + 1;
    }
  }

  const tail = command.slice(start).trim();
  if (tail.length > 0) {
    segments.push(tail);
  }
  return segments;
}

/**
 * 识别是否为提交或发版类命令（`git commit`、`git push`、`mcak release`、`npm|pnpm|yarn publish`、`gh release create`），
 * 忽略普通只读 git 命令（`git status`/`git diff`/`git log`）。
 */
export function isCommitOrReleaseCommand(rawCommand: string): boolean {
  const collapsed = collapseWhitespace(rawCommand);
  if (collapsed.length === 0) {
    return false;
  }

  const segments = splitShellByOperators(collapsed, ['&&', '||', ';']);
  for (const seg of segments) {
    const withoutEnv = seg.replace(LEADING_ENV_ASSIGN_RE, '').trim();
    if (
      COMMIT_OR_RELEASE_GIT_RE.test(withoutEnv) ||
      COMMIT_OR_RELEASE_TOOL_RE.test(withoutEnv)
    ) {
      return true;
    }
  }
  return false;
}

function formatVigilSlug(slug: string): string {
  const trimmed = slug.trim();
  return trimmed.startsWith('vigil-') ? trimmed : `vigil-${trimmed}`;
}

/**
 * 识别命令是否直接调用了目标技能的 `scripts/run.sh`
 * （按完整 `scriptPath`、`skills/<slug>/scripts/run.sh` 或 `vigil-<slug>/scripts/run.sh` 命中）。
 */
export function isSkillScriptInvocation(
  rawCommand: string,
  skill: Pick<ActiveProjectSkillMeta, 'slug' | 'scriptPath'>,
): boolean {
  const normalizedCmd = collapseWhitespace(rawCommand).replace(/\\/gu, '/');
  if (normalizedCmd.length === 0) {
    return false;
  }

  const cleanSlug = skill.slug.trim();
  const vigilSlug = formatVigilSlug(cleanSlug);
  const candidates = new Set<string>();

  const cleanScriptPath = collapseWhitespace(skill.scriptPath).replace(/\\/gu, '/');
  if (cleanScriptPath.length > 0) {
    candidates.add(cleanScriptPath);
  }
  if (cleanSlug.length > 0) {
    candidates.add(`skills/${cleanSlug}/scripts/run.sh`);
    candidates.add(`${vigilSlug}/scripts/run.sh`);
  }

  if (candidates.size === 0) {
    return false;
  }

  const segments = splitShellByOperators(normalizedCmd, ['&&', '||', ';']);
  for (const seg of segments) {
    const body = seg.replace(LEADING_ENV_ASSIGN_RE, '').trim();
    if (/^(?:echo|printf|cat|head|tail|grep|rg|ls|stat|find)\b/iu.test(body)) {
      continue;
    }
    for (const candidate of candidates) {
      const re = new RegExp(
        `(?:^|[\\s"'=/])${escapeRegExp(candidate)}(?=$|[\\s"'])`,
        'u',
      );
      if (re.test(body)) {
        return true;
      }
    }
  }

  return false;
}

/**
 * 规范化步骤命令：合并多余空白、去掉头部 `cd ... && ` 与尾部 `2>&1 | tail/head`。
 */
export function normalizeStepCommandForMatch(rawCommand: string): string {
  let current = collapseWhitespace(rawCommand);
  while (current.length > 0) {
    const match = LEADING_CD_RE.exec(current);
    if (match === null || match[1] === undefined) {
      break;
    }
    const rest = match[1].trim();
    if (rest.length === 0 || rest === current) {
      break;
    }
    current = rest;
  }
  return collapseWhitespace(stripDisplayPipeTail(current));
}

function stripDotSlashPrefixes(normalizedCommand: string): string {
  return normalizedCommand.replace(/(^|\s)\.\//gu, '$1');
}

function collectCommandMatchForms(rawCommand: string): readonly string[] {
  const forms: string[] = [];
  const seen = new Set<string>();
  const pushForm = (text: string) => {
    const norm = stripDotSlashPrefixes(normalizeStepCommandForMatch(text).toLowerCase());
    if (norm.length > 0 && !seen.has(norm)) {
      seen.add(norm);
      forms.push(norm);
    }
  };

  pushForm(rawCommand);
  for (const seg of splitShellByOperators(rawCommand, ['&&'])) {
    if (!/^cd\s+/iu.test(seg.trim())) {
      pushForm(seg);
    }
  }
  return forms;
}

function stepMatchesCommandForm(stepCommand: string, commandFormLower: string): boolean {
  const normStep = stripDotSlashPrefixes(
    normalizeStepCommandForMatch(stepCommand).toLowerCase(),
  );
  if (normStep.length === 0) {
    return false;
  }
  return (
    commandFormLower === normStep || commandFormLower.startsWith(`${normStep} `)
  );
}

const VERIFICATION_STEP_PATTERNS: readonly RegExp[] = [
  /\b(vitest|jest|pytest|unittest|mocha|ava|playwright|cypress)\b/iu,
  /\b(npm|pnpm|yarn|bun)\s+(?:run\s+)?(test|e2e|spec)\b/iu,
  /\b(swift|cargo|go|dotnet|mvn|mvnw|gradle|gradlew|mix|flutter|dart)\s+(?:test|check|clippy|analyze)\b/iu,
  /\bphpunit\b|\brspec\b/iu,
  /\b(tsc|typecheck|mypy|pyright|ruff|flake8|eslint|oxlint|biome|stylelint|shellcheck|swiftlint|golangci-lint|ktlint)\b/iu,
  /\b(npm|pnpm|yarn|bun)\s+(?:run\s+)?(?:check(?::[a-z0-9_-]+)?|typecheck|lint(?::[a-z0-9_-]+)?|verify(?::[a-z0-9_-]+)?|audit)\b/iu,
  /(?:^|[/\s])check[-_](?:architecture|purity|types|lint|deps)\b/iu,
  /\b(xcodebuild|swift\s+build|cargo\s+build|go\s+build|go\s+vet|mvn\s+(?:compile|package|verify)|gradle\s+(?:build|check)|dotnet\s+build)\b/iu,
  /\b(npm|pnpm|yarn|bun)\s+(?:run\s+)?build(?::[a-z0-9_-]+)?\b/iu,
];

/**
 * 判断技能步骤是否包含测试、静态/类型/纯度校验或编译构建等验收类命令；
 * 纯探针、curl、日志查看、进程重启或纯部署脚本返回 `false`。
 */
export function isVerificationSkillSteps(steps: readonly string[]): boolean {
  for (const step of steps) {
    const normalized = normalizeStepCommandForMatch(step);
    if (normalized.length === 0) {
      continue;
    }
    for (const seg of splitShellByOperators(normalized, ['&&'])) {
      const cleanSeg = normalizeStepCommandForMatch(seg)
        .replace(LEADING_ENV_ASSIGN_RE, '')
        .trim();
      if (cleanSeg.length === 0) {
        continue;
      }
      if (VERIFICATION_STEP_PATTERNS.some((re) => re.test(cleanSeg))) {
        return true;
      }
    }
  }
  return false;
}

/**
 * JIT 轻推匹配：识别 AI 手敲散装命令绕过已启用多步技能的场景。
 */
export function findBypassedSkillForCommand(
  rawCommand: string,
  skills: readonly ActiveProjectSkillMeta[],
  alreadyNudgedSlugs: ReadonlySet<string>,
): BypassedSkillMatch | undefined {
  if (skills.length === 0 || isCommitOrReleaseCommand(rawCommand)) {
    return undefined;
  }
  if (skills.some((skill) => isSkillScriptInvocation(rawCommand, skill))) {
    return undefined;
  }

  const commandForms = collectCommandMatchForms(rawCommand);
  if (commandForms.length === 0) {
    return undefined;
  }

  const sortedSkills = [...skills].sort((a, b) => {
    if (b.steps.length !== a.steps.length) {
      return b.steps.length - a.steps.length;
    }
    return a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0;
  });

  for (const skill of sortedSkills) {
    if (skill.steps.length < 2) {
      continue;
    }
    const displaySlug = formatVigilSlug(skill.slug);
    if (alreadyNudgedSlugs.has(skill.slug) || alreadyNudgedSlugs.has(displaySlug)) {
      continue;
    }

    for (const step of skill.steps) {
      if (commandForms.some((form) => stepMatchesCommandForm(step, form))) {
        return {
          skill,
          matchedStep: step,
          nudgeMessage: `[Vigil] 本仓已启用完整技能 ${displaySlug}（共 ${skill.steps.length} 步），建议直接执行 bash ${skill.scriptPath} 避免漏跑步骤。`,
        };
      }
    }
  }

  return undefined;
}

/**
 * L3 提交前门禁检查：仅在提交/发版命令触发时，检查改动文件命中范围且未完整执行的门禁技能。
 */
export function findViolatedDeliveryGateSkills(params: {
  readonly rawCommand: string;
  readonly skills: readonly ActiveProjectSkillMeta[];
  readonly mutatedRelativePaths: readonly string[];
  readonly passedSkillSlugs: ReadonlySet<string>;
  readonly passedCommands: readonly string[];
}): readonly ViolatedDeliveryGateSkill[] {
  if (!isCommitOrReleaseCommand(params.rawCommand)) {
    return [];
  }

  const passedForms: string[] = [];
  for (const cmd of params.passedCommands) {
    for (const form of collectCommandMatchForms(cmd)) {
      passedForms.push(form);
    }
  }

  const violations: ViolatedDeliveryGateSkill[] = [];
  for (const skill of params.skills) {
    if (skill.deliveryGateEnabled !== true) {
      continue;
    }
    const matchedFiles = matchesFileScopes(params.mutatedRelativePaths, skill.fileScopes);
    if (matchedFiles.length === 0) {
      continue;
    }

    const displaySlug = formatVigilSlug(skill.slug);
    if (
      params.passedSkillSlugs.has(skill.slug) ||
      params.passedSkillSlugs.has(displaySlug)
    ) {
      continue;
    }

    const missingSteps = skill.steps.filter(
      (step) => !passedForms.some((form) => stepMatchesCommandForm(step, form)),
    );
    if (skill.steps.length > 0 && missingSteps.length === 0) {
      continue;
    }

    violations.push({ skill, matchedFiles, missingSteps });
  }

  return violations;
}

function buildStepRegexFragment(step: string): string {
  const normalized = normalizeStepCommandForMatch(step);
  return escapeRegExp(normalized).replace(/\s+/gu, '\\s+');
}

/**
 * 生成符合 `@agentpulse/policy` `DeliveryContractRule` 结构的纯对象，
 * 同时兼容直接运行 `scripts/run.sh` 或等效逐条跑完所有步骤命令。
 */
export function buildSkillDeliveryContractData(
  skill: ActiveProjectSkillMeta,
): SkillDeliveryContractData {
  const whenModified =
    skill.fileScopes.length > 0 ? [...skill.fileScopes] : ['**'];
  const cleanScriptPath = collapseWhitespace(skill.scriptPath).replace(/\\/gu, '/');
  const scriptPattern = escapeRegExp(cleanScriptPath);
  const vigilSlug = formatVigilSlug(skill.slug);
  const shortScriptPattern = escapeRegExp(`${vigilSlug}/scripts/run.sh`);
  const runShUnion =
    shortScriptPattern !== scriptPattern
      ? `${scriptPattern}|${shortScriptPattern}`
      : scriptPattern;

  const requireVerify =
    skill.steps.length > 0
      ? skill.steps.map(
          (step) => `(?:${runShUnion}|${buildStepRegexFragment(step)})`,
        )
      : [`(?:${runShUnion})`];

  return {
    id: `skill-gate:${skill.slug}`,
    whenModified,
    requireVerify,
    label: skill.title,
    verifyHint: `bash ${skill.scriptPath}`,
    enabled: true,
    assetId: skill.assetId,
    source: 'distill',
  };
}
