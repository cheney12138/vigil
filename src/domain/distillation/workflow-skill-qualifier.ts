import type { DismissedNegativeMemory, DistillStrictness } from './types.js';

export interface WorkflowSkillStepInput {
  readonly command: string;
  readonly skeleton?: string;
}

export interface QualifyWorkflowSkillInput {
  readonly steps: readonly WorkflowSkillStepInput[];
  readonly projectName: string;
  readonly projectCwd?: string;
  readonly distinctSessionCount: number;
  readonly totalOccurrences: number;
  readonly strictness: DistillStrictness;
  readonly fingerprint: string;
  readonly dismissedMemories?: readonly DismissedNegativeMemory[];
}

export interface QualifiedWorkflowSkill {
  readonly accepted: boolean;
  readonly steps: readonly WorkflowSkillStepInput[];
  readonly actionTag: string;
  readonly actionLabel: string;
  readonly rejectReasonCode?: string;
  readonly rejectReason?: string;
}

const UNRESOLVED_PLACEHOLDER_RE =
  /<(?:STR|VER|PATH|NUM|SHA|ID|URL|ARG|FILE|DIR|BRANCH|COMMIT|HASH|ENV|TOKEN|PORT|HOST)(?::[^>]+)?>/iu;

const UNSAFE_GIT_WRITE_RE =
  /(?:^|\s|\/)git(?:\s+(?:-C\s+\S+|--[a-z-]+(?:=\S+)?))*\s+(?:add|commit|push|reset|rebase|checkout\s+-b|switch\s+-c|clean|tag|merge|cherry-pick)\b/iu;

const EXTERNAL_RELEASE_OR_DEPLOY_RE =
  /\b(?:mcak\s+release|(?:npm|pnpm|yarn)\s+publish|gh\s+release\s+create|docker\s+push|kubectl(?:\s+(?:-[a-zA-Z]\s+\S+|--[a-z-]+(?:=\S+)?))*\s+(?:apply|delete)|terraform\s+(?:apply|destroy)|helm\s+(?:upgrade|install))\b/iu;

const DESTRUCTIVE_RM_RF_RE =
  /\brm\s+(?:-[a-z]*r[a-z]*f|-[a-z]*f[a-z]*r|--recursive\s+--force|--force\s+--recursive)\b/iu;

const RM_SAFE_TMP_ONLY_RE =
  /^rm\s+(?:-[a-z]*r[a-z]*f|-[a-z]*f[a-z]*r|--recursive\s+--force|--force\s+--recursive)(?:\s+\/tmp\/[^\s;&|]+)+\s*$/iu;

const SUDO_RE = /\bsudo\b/iu;

const EPHEMERAL_OR_HARDCODED_RE =
  /\/tmp\/|\/var\/folders\/|<<-?\s*['"]?[A-Za-z_]+|\bpython3?\s+-c\b|\bnode\s+-e\b|\/(?:Users|home)\/[^/\s]+\//u;

const READONLY_WORKFLOW_STEP_RE =
  /^(?:ls|cat|head|tail|less|more|grep|rg|ag|find|pwd|which|echo|printf|wc|stat|file|tree|true|git\s+(?:status|diff|log|show)|git\s+branch(?!\s+-[dDmM]\b))\b/iu;

const OUTPUT_REDIR_RE = /<<|(?<![12&])>>?\s*(?!\/dev\/null\b|&\d)/u;

const HIGH_VALUE_WORKFLOW_ACTION_RE =
  /(?:check-architecture|(?:^|\s)\.?\/?(?:scripts|Tools)\/\S+|\b(?:bash|sh)\s+(?:[^\s;&|]+\s+)*[^\s;&|]+\.sh\b|\bnode\s+(?:[^\s;&|]+\s+)*[^\s;&|]+\.(?:mjs|cjs|js)\b|\bpython3?\s+(?:[^\s;&|]+\s+)*[^\s;&|]+\.py\b|\b(?:npm|pnpm|yarn)\s+(?:run\s+\S+|test(?::\S+)?|build(?::\S+)?)\b|\bnpx\s+(?:vitest|jest|playwright|tsc|eslint)\b|\bvitest\b|\bswift\s+(?:build|test)\b|\bxcodebuild\b|\bmcak\b|\bcargo\b|(?:\.?\/)?(?:mvnw?|gradlew?)\b|\bgo\s+(?:test|build)\b|\bpytest\b|\bmake\b|\bcmake\b)/iu;

const DISPLAY_PIPE_TAIL_RE =
  /(?:(?:\s+2>&1)?\s*\||\|&)\s*(?:tail|head)(?:\s+(?:-n\s*[+-]?\d+|-\d+|--lines(?:=|\s+)[+-]?\d+))?(?:\s+2>&1)?\s*$/iu;

const FILE_SCOPE_NOISE_DIRS: ReadonlySet<string> = new Set([
  'node_modules',
  '.git',
  'dist',
  '.build',
  'DerivedData',
  'target',
  'build',
  '.agents',
  '.claude',
  '.pi',
  '.gemini',
  '.codex',
  '.agentpulse',
]);

const FILE_SCOPE_NOISE_FILES: ReadonlySet<string> = new Set([
  'package-lock.json',
  'pnpm-lock.yaml',
  'yarn.lock',
  '.DS_Store',
]);

const TWO_LEVEL_SCOPE_ROOTS: ReadonlySet<string> = new Set([
  'packages',
  'apps',
  'crates',
  'services',
]);

function collapseWhitespace(text: string): string {
  return text.trim().replace(/\s+/gu, ' ');
}

function stripUnbalancedOuterParens(command: string): string {
  let current = command.trim();
  while (current.endsWith(')')) {
    const opens = (current.match(/\(/gu) ?? []).length;
    const closes = (current.match(/\)/gu) ?? []).length;
    if (closes > opens) {
      current = current.slice(0, -1).trimEnd();
    } else {
      break;
    }
  }
  while (current.startsWith('(')) {
    const opens = (current.match(/\(/gu) ?? []).length;
    const closes = (current.match(/\)/gu) ?? []).length;
    if (opens > closes) {
      current = current.slice(1).trimStart();
    } else {
      break;
    }
  }
  return current;
}

/**
 * 剥离命令尾部的纯终端展示截断管道（如 `2>&1 | tail -6`、`| head -n 50`），
 * 保留具有业务过滤/转换语义的管道（如 `| grep`、`| awk`、`| jq`、`| xargs`、`| wc`）。
 */
export function stripDisplayPipeTail(command: string): string {
  let current = stripUnbalancedOuterParens(command);
  while (current.length > 0) {
    const next = stripUnbalancedOuterParens(current.replace(DISPLAY_PIPE_TAIL_RE, '').trim());
    if (next === current) {
      break;
    }
    current = next;
  }
  return current;
}

function normalizeFingerprintKey(fp: string): string {
  return collapseWhitespace(fp).toLowerCase();
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
}

function isAbsolutePath(pathStr: string): boolean {
  return (
    pathStr.startsWith('/') ||
    pathStr.startsWith('~/') ||
    /^[A-Za-z]:[/\\]/u.test(pathStr)
  );
}

function normalizePosixPath(raw: string): string {
  return raw.trim().replace(/\/+$/u, '');
}

function stripLeadingRepoCd(
  command: string,
  projectName: string,
  projectCwd?: string,
): string {
  const cdMatch = /^cd\s+(?:"([^"]+)"|'([^']+)'|(\S+))\s*&&\s*(.+)$/u.exec(command);
  if (cdMatch === null) {
    return command;
  }
  const rawTarget = cdMatch[1] ?? cdMatch[2] ?? cdMatch[3] ?? '';
  const rest = (cdMatch[4] ?? '').trim();
  if (rest.length === 0) {
    return command;
  }

  const target = normalizePosixPath(rawTarget);
  if (!isAbsolutePath(target)) {
    // 保留相对子目录切换（如 `cd macos && swift test`）
    return command;
  }

  if (projectCwd !== undefined && projectCwd.trim().length > 0) {
    const normCwd = normalizePosixPath(projectCwd);
    if (normCwd.length > 1) {
      if (target === normCwd) {
        return rest;
      }
      if (target.startsWith(`${normCwd}/`)) {
        const subDir = target.slice(normCwd.length + 1);
        return subDir.length > 0 ? `cd ${subDir} && ${rest}` : rest;
      }
    }
    return command;
  }

  const cleanProj = projectName.trim().replace(/^\/+|\/+$/gu, '');
  if (cleanProj.length > 0) {
    const suffix = `/${cleanProj}`;
    if (target.endsWith(suffix)) {
      return rest;
    }
    const marker = `/${cleanProj}/`;
    const idx = target.lastIndexOf(marker);
    if (idx >= 0) {
      const subDir = target.slice(idx + marker.length);
      return subDir.length > 0 ? `cd ${subDir} && ${rest}` : rest;
    }
  }

  return command;
}

function reduceProjectAbsolutePaths(command: string, projectCwd?: string): string {
  if (projectCwd === undefined) {
    return command;
  }
  const normCwd = normalizePosixPath(projectCwd);
  if (normCwd.length <= 1) {
    return command;
  }
  const escaped = escapeRegExp(normCwd);
  const subPathRe = new RegExp(`(^|[\\s="'])${escaped}/(?=\\S)`, 'gu');
  let out = command.replace(subPathRe, '$1./');
  const exactRootRe = new RegExp(`(^|[\\s="'])${escaped}(?=$|[\\s"'])`, 'gu');
  out = out.replace(exactRootRe, '$1.');
  return out;
}

function isReadOnlyStep(command: string): boolean {
  const withoutCd = command
    .replace(/^cd\s+(?:"[^"]+"|'[^']+'|\S+)\s*&&\s*/u, '')
    .trim();
  if (withoutCd.length === 0) {
    return true;
  }
  if (OUTPUT_REDIR_RE.test(withoutCd)) {
    return false;
  }
  return READONLY_WORKFLOW_STEP_RE.test(withoutCd);
}

/**
 * 将清洗后的多步命令分类为人类可读的动作标签。
 */
export function classifyWorkflowSkillAction(
  steps: readonly WorkflowSkillStepInput[],
): { readonly tag: string; readonly label: string } {
  const joined = steps.map((s) => s.command).join('\n');
  const hasArchCheck = /check-architecture/iu.test(joined);
  const hasTestCmd =
    /\b(?:vitest|pytest|jest|playwright)\b|\b(?:npm|pnpm|yarn)\s+(?:run\s+)?test(?::[a-z0-9_-]+)?\b|\bswift\s+test\b|\bgo\s+test\b|\bcargo\s+test\b|\btest-[a-z0-9_-]+/iu.test(
      joined,
    );

  if (hasArchCheck && hasTestCmd) {
    return { tag: 'arch-test-flow', label: '架构与测试回归' };
  }
  if (hasArchCheck) {
    return { tag: 'arch-check', label: '架构校验' };
  }
  const hasSwiftCmd = /\bswift\s+(?:test|build)\b|\bxcodebuild\b|\bmcak\b/iu.test(joined);
  const hasNodeOrTsCmd =
    /check:purity|\b(?:npm|pnpm|yarn)\s+(?:run\s+\S+|test(?::\S+)?|build(?::\S+)?)\b|\bnpx\s+(?:vitest|jest|playwright|tsc|eslint)\b|\bvitest\b/iu.test(
      joined,
    );
  if (hasSwiftCmd && hasNodeOrTsCmd) {
    return { tag: 'cross-stack-verify', label: '跨栈联合回归' };
  }
  if (/\bmcak\b/iu.test(joined)) {
    return { tag: 'mcak-flow', label: 'App 构建与签名' };
  }
  if (/\bswift\s+(?:test|build)\b/iu.test(joined)) {
    return { tag: 'swift-verify', label: 'Swift 构建与测试' };
  }
  if (/\bxcodebuild\b/iu.test(joined)) {
    return { tag: 'xcode-build', label: 'Xcode 编译' };
  }

  const hasPurityCheck = /check:purity/iu.test(joined);
  const hasBuildOrTest =
    hasTestCmd || /\b(?:npm|pnpm|yarn)\s+(?:run\s+)?build(?::[a-z0-9_-]+)?\b/iu.test(joined);
  if (hasPurityCheck && hasBuildOrTest) {
    return { tag: 'pkg-verify-flow', label: '构建与质量回归' };
  }
  if (hasPurityCheck) {
    return { tag: 'purity-check', label: '纯净度校验' };
  }
  if (
    /\b(?:vitest|pytest)\b|\bnpm\s+(?:run\s+)?test(?::[a-z0-9_-]+)?\b|\btest-[a-z0-9_-]+/iu.test(
      joined,
    )
  ) {
    return { tag: 'test-verify', label: '自动化测试回归' };
  }

  const nodeMjsCount = steps.filter((s) => /\bnode\s+[^\s;&|]+\.mjs\b/iu.test(s.command)).length;
  if (/\bprobes\//iu.test(joined) || nodeMjsCount >= 2) {
    return { tag: 'probe-suite', label: '探针回归校验' };
  }
  if (/(?:\.?\/)?(?:mvnw?|gradlew?)\b/iu.test(joined)) {
    return { tag: 'jvm-verify', label: '构建与单测校验' };
  }
  return { tag: 'script-flow', label: '多步脚本工作流' };
}

function normalizeActiveCoverageCommand(raw: string): string {
  const withoutCd = collapseWhitespace(stripDisplayPipeTail(raw)).replace(
    /^cd\s+(?:"[^"]+"|'[^']+'|\S+)\s*&&\s*/u,
    '',
  );
  return collapseWhitespace(withoutCd).toLowerCase();
}

/**
 * 判断候选工作流是否已被同仓既有已启用技能覆盖：
 * 1) 候选的全部步骤均已出现在同仓已启用技能的步骤并集中；或
 * 2) 某条已启用技能已覆盖候选步骤的 >= 60%（且至少共享 2 步，或 2 步候选全覆盖）。
 */
export function isWorkflowCoveredByActiveSkills(
  candidateSteps: readonly WorkflowSkillStepInput[],
  activeSkillStepSets: readonly (readonly string[])[],
): boolean {
  if (candidateSteps.length === 0 || activeSkillStepSets.length === 0) {
    return false;
  }
  const candNorm = candidateSteps
    .map((s) => normalizeActiveCoverageCommand(s.command))
    .filter((s) => s.length > 0);
  if (candNorm.length === 0) {
    return false;
  }

  const unionSteps = new Set<string>();
  const normalizedSets: Set<string>[] = [];
  for (const stepList of activeSkillStepSets) {
    const s = new Set<string>();
    for (const raw of stepList) {
      const norm = normalizeActiveCoverageCommand(raw);
      if (norm.length > 0) {
        s.add(norm);
        unionSteps.add(norm);
      }
    }
    if (s.size > 0) {
      normalizedSets.push(s);
    }
  }
  if (unionSteps.size === 0) {
    return false;
  }

  if (candNorm.every((step) => unionSteps.has(step))) {
    return true;
  }

  for (const activeSet of normalizedSets) {
    let shared = 0;
    for (const step of candNorm) {
      if (activeSet.has(step)) {
        shared += 1;
      }
    }
    if (shared >= 2 && shared / candNorm.length >= 0.6) {
      return true;
    }
  }

  return false;
}

function reject(
  rejectReasonCode: string,
  rejectReason: string,
  actionLabel = '已拦截',
): QualifiedWorkflowSkill {
  return {
    accepted: false,
    steps: [],
    actionTag: 'rejected',
    actionLabel,
    rejectReasonCode,
    rejectReason,
  };
}

/**
 * 纯领域 L2 Skill 质量与安全门禁：
 * 1) 负样本记忆屏蔽
 * 2) 跨会话/复现稳定性门槛
 * 3) 步骤路径清洗、只读跳过与全序列去重
 * 4) 未具象化占位符、高危 Git/外部发版/破坏性命令与临时/硬编码路径拒绝
 * 5) 步数区间 [2, 6] 与高价值实操门槛（2 步需双高价值，3~6 步至少 1 条高价值）
 * 6) 人类可读动作分类
 */
export function qualifyWorkflowSkillSteps(
  input: QualifyWorkflowSkillInput,
): QualifiedWorkflowSkill {
  // 1. 负样本记忆屏蔽
  const fpNorm = normalizeFingerprintKey(input.fingerprint);
  const bareFpNorm = fpNorm.startsWith('signal:workflow:')
    ? fpNorm.replace(/^signal:workflow:[^:]+:/u, '')
    : fpNorm;

  if (input.dismissedMemories && input.dismissedMemories.length > 0 && fpNorm.length > 0) {
    const matched = input.dismissedMemories.find((mem) => {
      if (mem.detectorId !== undefined && mem.detectorId !== 'workflow_skill') {
        return false;
      }
      const memNorm = normalizeFingerprintKey(mem.fingerprint);
      if (memNorm.length === 0) return false;
      return memNorm === fpNorm || (bareFpNorm.length > 0 && memNorm === bareFpNorm);
    });
    if (matched !== undefined) {
      return reject(
        'dismissed_memory',
        '该工作流命中历史负样本屏蔽记忆，跳过推荐',
        '已屏蔽',
      );
    }
  }

  // 2. 跨会话稳定性门槛
  const meetsRecurrence =
    input.strictness === 'strict'
      ? input.distinctSessionCount >= 2
      : input.distinctSessionCount >= 2 || input.totalOccurrences >= 2;

  if (!meetsRecurrence) {
    return reject(
      'insufficient_recurrence',
      input.strictness === 'strict'
        ? `strict 模式要求跨会话次数 >= 2（当前 ${input.distinctSessionCount}）`
        : `standard 模式要求跨会话 >= 2 或累计出现 >= 2（当前 sessions=${input.distinctSessionCount}, occurrences=${input.totalOccurrences}）`,
      '频次不足',
    );
  }

  // 3. 步骤清洗与全序列去重
  const cleanedSteps: WorkflowSkillStepInput[] = [];
  const seenNormalized = new Set<string>();

  for (const rawStep of input.steps) {
    const collapsed = collapseWhitespace(rawStep.command);
    if (collapsed.length === 0) {
      continue;
    }
    const cdStripped = stripLeadingRepoCd(collapsed, input.projectName, input.projectCwd);
    const pathReduced = reduceProjectAbsolutePaths(cdStripped, input.projectCwd);
    const repoNormalized = collapseWhitespace(stripDisplayPipeTail(pathReduced));
    if (repoNormalized.length === 0 || isReadOnlyStep(repoNormalized)) {
      continue;
    }
    const dedupKey = repoNormalized.toLowerCase();
    if (seenNormalized.has(dedupKey)) {
      continue;
    }
    seenNormalized.add(dedupKey);
    cleanedSteps.push({
      command: repoNormalized,
      ...(rawStep.skeleton !== undefined && rawStep.skeleton.trim().length > 0
        ? { skeleton: rawStep.skeleton.trim() }
        : {}),
    });
  }

  // 4. 严格安全与去水货拒绝闸门
  for (const step of cleanedSteps) {
    const cmd = step.command;
    if (UNRESOLVED_PLACEHOLDER_RE.test(cmd)) {
      return reject(
        'unresolved_placeholder',
        `步骤包含未具象化占位符（${cmd}），禁止写入可执行脚本`,
        '含未解析占位符',
      );
    }

    const hasUnsafeGit = UNSAFE_GIT_WRITE_RE.test(cmd);
    const hasUnsafeRm =
      DESTRUCTIVE_RM_RF_RE.test(cmd) &&
      (!RM_SAFE_TMP_ONLY_RE.test(cmd) || cmd.includes('..'));
    const hasSudo = SUDO_RE.test(cmd);
    const hasExternalReleaseOrDeploy = EXTERNAL_RELEASE_OR_DEPLOY_RE.test(cmd);
    if (hasUnsafeGit || hasUnsafeRm || hasSudo || hasExternalReleaseOrDeploy) {
      return reject(
        'unsafe_or_generic_git_workflow',
        `步骤包含高危 Git 写操作、外部发版发布或破坏性系统命令（${cmd}），拒绝固化为 Skill`,
        '高危命令拦截',
      );
    }

    if (EPHEMERAL_OR_HARDCODED_RE.test(cmd)) {
      return reject(
        'ephemeral_or_hardcoded_step',
        `步骤包含临时脚本、内联代码或个人硬编码路径（${cmd}），拒绝固化`,
        '临时/硬编码路径',
      );
    }
  }

  // 5. 步骤数与高价值实操门槛
  if (cleanedSteps.length < 2) {
    return reject(
      'insufficient_steps',
      `清洗去重后有效步骤不足 2 步（当前 ${cleanedSteps.length} 步）`,
      '步骤不足',
    );
  }
  if (cleanedSteps.length > 6) {
    return reject(
      'too_many_steps',
      `清洗去重后步骤过多（当前 ${cleanedSteps.length} 步，上限 6 步）`,
      '步骤过多',
    );
  }

  const hasHighValueAction = cleanedSteps.some((step) =>
    HIGH_VALUE_WORKFLOW_ACTION_RE.test(step.command),
  );
  if (!hasHighValueAction) {
    return reject(
      'no_high_value_action',
      '工作流缺少高价值工程实操命令（脚本、测试、构建或校验），跳过推荐',
      '低价值流程',
    );
  }

  if (
    cleanedSteps.length === 2 &&
    !cleanedSteps.every((step) => HIGH_VALUE_WORKFLOW_ACTION_RE.test(step.command))
  ) {
    return reject(
      'two_step_requires_both_high_value',
      '2 步工作流要求两步均为有效工程命令（构建、测试、脚本或校验）',
      '单步噪音过滤',
    );
  }

  // 6. 人类可读动作分类
  const actionMeta = classifyWorkflowSkillAction(cleanedSteps);
  return {
    accepted: true,
    steps: cleanedSteps,
    actionTag: actionMeta.tag,
    actionLabel: actionMeta.label,
  };
}

export interface WorkflowTrapInput {
  readonly cmdPrefix?: string;
  readonly rawCommand?: string;
  readonly errorSnippet?: string;
  readonly fixCommand?: string;
  readonly detectedAt?: number;
}

export interface WorkflowTrapHint {
  readonly symptom: string;
  readonly fixHint: string;
  readonly matchedStep: string;
}

export interface WorkflowMergeCandidateInput<TMeta = unknown> {
  readonly projectKey: string;
  readonly fingerprint: string;
  readonly steps: readonly WorkflowSkillStepInput[];
  readonly sessionIds: readonly string[];
  readonly totalOccurrences: number;
  readonly latestAt: number;
  readonly fileScopes?: readonly string[];
  readonly trapHints?: readonly WorkflowTrapHint[];
  readonly meta: TMeta;
}

export interface MergedWorkflowCandidate<TMeta = unknown> {
  readonly projectKey: string;
  readonly fingerprint: string;
  readonly mergedFingerprints: readonly string[];
  readonly steps: readonly WorkflowSkillStepInput[];
  readonly sessionIds: readonly string[];
  readonly distinctSessionCount: number;
  readonly totalOccurrences: number;
  readonly latestAt: number;
  readonly fileScopes: readonly string[];
  readonly trapHints: readonly WorkflowTrapHint[];
  readonly sources: readonly TMeta[];
}

function normalizePosixSlashes(rawPath: string): string {
  return rawPath.trim().replace(/\\/gu, '/').replace(/\/+/gu, '/');
}

function normalizeRepoRelativeFilePath(
  rawPath: string,
  projectCwd?: string,
): string | undefined {
  let candidate = normalizePosixSlashes(rawPath);
  if (candidate.length === 0) {
    return undefined;
  }

  const normCwd =
    projectCwd !== undefined && projectCwd.trim().length > 0
      ? normalizePosixSlashes(projectCwd).replace(/\/+$/u, '')
      : undefined;

  if (isAbsolutePath(candidate)) {
    if (normCwd === undefined || normCwd.length <= 1) {
      return undefined;
    }
    if (candidate === normCwd) {
      return undefined;
    }
    if (!candidate.startsWith(`${normCwd}/`)) {
      return undefined;
    }
    candidate = candidate.slice(normCwd.length + 1);
  }

  const stack: string[] = [];
  for (const segment of candidate.split('/')) {
    if (segment === '' || segment === '.') {
      continue;
    }
    if (segment === '..') {
      if (stack.length === 0) {
        return undefined;
      }
      stack.pop();
      continue;
    }
    stack.push(segment);
  }

  if (stack.length === 0) {
    return undefined;
  }
  return stack.join('/');
}

function isFileScopeNoisePath(relPath: string): boolean {
  const segments = relPath.split('/');
  const baseName = segments[segments.length - 1] ?? '';
  if (FILE_SCOPE_NOISE_FILES.has(baseName)) {
    return true;
  }
  return segments.some((seg) => FILE_SCOPE_NOISE_DIRS.has(seg));
}

function extractScopeBucketDir(relPath: string): string {
  const segments = relPath.split('/').filter((s) => s.length > 0);
  if (segments.length <= 1) {
    return '';
  }
  const top = segments[0]!;
  if (TWO_LEVEL_SCOPE_ROOTS.has(top) && segments.length >= 3) {
    return `${top}/${segments[1]!}`;
  }
  return top;
}

/**
 * 从会话改动文件路径反推高内聚仓库相对目录范围（最多 4 个 `<dir>/**`）。
 */
export function inferWorkflowFileScope(
  modifiedPaths: readonly string[],
  projectCwd?: string,
): readonly string[] {
  const counts = new Map<string, number>();
  let total = 0;

  for (const rawPath of modifiedPaths) {
    const rel = normalizeRepoRelativeFilePath(rawPath, projectCwd);
    if (rel === undefined || isFileScopeNoisePath(rel)) {
      continue;
    }
    const bucket = extractScopeBucketDir(rel);
    if (bucket.length === 0) {
      continue;
    }
    counts.set(bucket, (counts.get(bucket) ?? 0) + 1);
    total += 1;
  }

  if (counts.size === 0 || total === 0) {
    return [];
  }

  const keepAll = counts.size <= 2;
  const entries = [...counts.entries()]
    .filter(([, count]) => keepAll || count / total >= 0.25)
    .sort((a, b) => {
      if (b[1] !== a[1]) return b[1] - a[1];
      return a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0;
    })
    .slice(0, 4);

  return entries.map(([dir]) => `${dir}/**`);
}

function stripAnsiEscapes(text: string): string {
  // eslint-disable-next-line no-control-regex
  return text.replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/gu, '');
}

const TRAP_NOISE_SNIPPET_RE =
  /^(?:the tool'?s output was truncated|output truncated|full output saved)/iu;

const TRAP_DIAGNOSTIC_LINE_RE =
  /(?:error\s*:|error\[|fatal:|fail(?:ed)?\b|assertionerror|syntaxerror|typeerror|referenceerror|cannot find|not found|violation|exit(?:ed)? with|✗|❌)/iu;

function scrubPersonalHomePaths(text: string): string {
  return text.replace(/\/(?:Users|home)\/[^/\s"'`]+/gu, '~');
}

function cleanTrapSnippet(raw: string | undefined): string {
  if (raw === undefined) {
    return '';
  }
  const ansiStripped = stripAnsiEscapes(raw);
  const rawLines = ansiStripped
    .split(/\r?\n/u)
    .map((line) => collapseWhitespace(line))
    .filter((line) => line.length > 0 && !TRAP_NOISE_SNIPPET_RE.test(line));
  if (rawLines.length === 0) {
    return '';
  }

  // 剥离外层包装句（如 "Command exited with code 1."），优先挑取真实诊断行
  const meaningfulLines = rawLines
    .map((line) => line.replace(/^Command exited with code \d+\.?\s*/iu, '').trim())
    .filter(
      (line) =>
        line.length > 0 &&
        !TRAP_NOISE_SNIPPET_RE.test(line) &&
        !/^>\s+\S+@[\d.]+\s+/u.test(line) &&
        !/^RUN\s+v[\d.]+/u.test(line),
    );
  if (meaningfulLines.length === 0) {
    return '';
  }

  const chosen =
    meaningfulLines.find((line) => TRAP_DIAGNOSTIC_LINE_RE.test(line)) ??
    meaningfulLines[0]!;
  const cleaned = scrubPersonalHomePaths(chosen);
  if (cleaned.length <= 120) {
    return cleaned;
  }
  return `${cleaned.slice(0, 119).trimEnd()}…`;
}

function extractStepFeatureTokens(command: string): readonly string[] {
  const cmd = collapseWhitespace(command);
  if (cmd.length === 0) {
    return [];
  }
  const tokens: string[] = [];
  const pushToken = (tok: string) => {
    const norm = tok.trim().toLowerCase();
    if (norm.length > 0 && !tokens.includes(norm)) {
      tokens.push(norm);
    }
  };

  if (/check:purity/iu.test(cmd)) pushToken('check:purity');
  if (/check-architecture/iu.test(cmd)) pushToken('check-architecture');
  if (/\bswift\s+test\b/iu.test(cmd)) pushToken('swift test');
  if (/\bswift\s+build\b/iu.test(cmd)) pushToken('swift build');
  if (/\bxcodebuild\b/iu.test(cmd)) pushToken('xcodebuild');
  if (/\bvitest\b/iu.test(cmd)) pushToken('vitest');
  if (/\bpytest\b/iu.test(cmd)) pushToken('pytest');
  if (/\bjest\b/iu.test(cmd)) pushToken('jest');
  if (/\bplaywright\b/iu.test(cmd)) pushToken('playwright');
  if (/\bmcak\b/iu.test(cmd)) pushToken('mcak');
  if (/\bcargo\s+test\b/iu.test(cmd)) pushToken('cargo test');
  if (/\bcargo\s+build\b/iu.test(cmd)) pushToken('cargo build');
  if (/\bgo\s+test\b/iu.test(cmd)) pushToken('go test');
  if (/\bgo\s+build\b/iu.test(cmd)) pushToken('go build');

  const scriptFileRe = /(?:^|[\s/"'])([^\s/"';&|]+\.(?:sh|mjs|cjs|js|py))(?=$|[\s"';&|])/giu;
  for (const match of cmd.matchAll(scriptFileRe)) {
    if (match[1] !== undefined) {
      pushToken(match[1]);
    }
  }

  const pkgScriptRe = /\b(?:npm|pnpm|yarn)\s+run\s+([A-Za-z0-9_.:-]+)/giu;
  for (const match of cmd.matchAll(pkgScriptRe)) {
    const scriptName = match[1];
    if (scriptName !== undefined) {
      pushToken(`npm run ${scriptName}`);
      pushToken(match[0]);
      if (scriptName.includes(':') || scriptName.includes('-') || scriptName === 'typecheck') {
        pushToken(scriptName);
      }
    }
  }

  const pkgDirectRe = /\b(?:npm|pnpm|yarn)\s+(test(?::[A-Za-z0-9_.-]+)?|build(?::[A-Za-z0-9_.-]+)?)\b/giu;
  for (const match of cmd.matchAll(pkgDirectRe)) {
    if (match[0] !== undefined) {
      pushToken(match[0]);
    }
  }

  return tokens;
}

function trapTextContainsToken(trapTextLower: string, token: string): boolean {
  if (trapTextLower.length === 0 || token.length === 0) {
    return false;
  }
  const escaped = escapeRegExp(token).replace(/\s+/gu, '\\s+');
  const re = new RegExp(`(?:^|[^a-z0-9_.-])${escaped}(?=$|[^a-z0-9_.-])`, 'iu');
  return re.test(trapTextLower);
}

/**
 * 将工作流步骤的工程动作特征与本仓真实历史踩坑记录匹配，返回最多 3 条去重后的真实踩坑提示。
 */
export function matchWorkflowTrapPlaybooks(
  steps: readonly WorkflowSkillStepInput[],
  traps: readonly WorkflowTrapInput[],
): readonly WorkflowTrapHint[] {
  if (steps.length === 0 || traps.length === 0) {
    return [];
  }

  const stepTokens = steps
    .map((s) => ({
      command: collapseWhitespace(s.command),
      tokens: extractStepFeatureTokens(s.command),
    }))
    .filter((entry) => entry.command.length > 0 && entry.tokens.length > 0);

  if (stepTokens.length === 0) {
    return [];
  }

  interface ScoredTrapMatch {
    readonly detectedAt: number;
    readonly originalIndex: number;
    readonly hint: WorkflowTrapHint;
  }

  const matches: ScoredTrapMatch[] = [];
  for (let i = 0; i < traps.length; i += 1) {
    const trap = traps[i]!;
    const symptom = cleanTrapSnippet(trap.errorSnippet);
    if (symptom.length === 0) {
      continue;
    }

    const trapHaystack = collapseWhitespace(
      [trap.cmdPrefix ?? '', trap.rawCommand ?? '', trap.fixCommand ?? ''].join(' '),
    ).toLowerCase();
    if (trapHaystack.length === 0) {
      continue;
    }

    // 防止跨技术栈串味（例如 Vitest 报错误挂到 swift test）
    const isSwiftSymptomMismatch = /\bvitest\b|\bRUN\s+v\d|\bnpm\s+ERR!/iu.test(
      trap.errorSnippet ?? '',
    );
    const isNodeSymptomMismatch = /\bswiftc\b|\bxcodebuild\b|\.swift:\d+:/iu.test(
      trap.errorSnippet ?? '',
    );

    let matchedStep: string | undefined;
    for (const entry of stepTokens) {
      const stepIsSwift = /\b(?:swift|xcodebuild|mcak)\b/iu.test(entry.command);
      const stepIsNode = /\b(?:npm|pnpm|yarn|vitest|npx|node)\b/iu.test(entry.command);
      if (stepIsSwift && isSwiftSymptomMismatch) {
        continue;
      }
      if (stepIsNode && isNodeSymptomMismatch) {
        continue;
      }
      if (entry.tokens.some((tok) => trapTextContainsToken(trapHaystack, tok))) {
        matchedStep = entry.command;
        break;
      }
    }
    if (matchedStep === undefined) {
      continue;
    }

    const cleanFix = scrubPersonalHomePaths(collapseWhitespace(trap.fixCommand ?? ''));
    const fixHint =
      cleanFix.length > 0
        ? `可先执行修复命令 \`${cleanFix}\`，再重试当前步骤`
        : `请结合 \`${matchedStep}\` 报错输出排查前置依赖与本地环境后重试`;

    matches.push({
      detectedAt:
        typeof trap.detectedAt === 'number' && Number.isFinite(trap.detectedAt)
          ? trap.detectedAt
          : 0,
      originalIndex: i,
      hint: {
        symptom,
        fixHint,
        matchedStep,
      },
    });
  }

  matches.sort((a, b) => {
    if (b.detectedAt !== a.detectedAt) {
      return b.detectedAt - a.detectedAt;
    }
    return a.originalIndex - b.originalIndex;
  });

  const seenSymptoms = new Set<string>();
  const result: WorkflowTrapHint[] = [];
  for (const item of matches) {
    const symKey = item.hint.symptom.toLowerCase();
    if (seenSymptoms.has(symKey)) {
      continue;
    }
    seenSymptoms.add(symKey);
    result.push(item.hint);
    if (result.length >= 3) {
      break;
    }
  }

  return result;
}

interface NormalizedMergeStep {
  readonly key: string;
  readonly step: WorkflowSkillStepInput;
}

interface MergeCluster<TMeta> {
  readonly projectKey: string;
  readonly memberChains: readonly (readonly NormalizedMergeStep[])[];
  readonly orderedSteps: readonly NormalizedMergeStep[];
  readonly items: readonly WorkflowMergeCandidateInput<TMeta>[];
}

function normalizeCandidateSteps(
  steps: readonly WorkflowSkillStepInput[],
): readonly NormalizedMergeStep[] {
  const result: NormalizedMergeStep[] = [];
  const seen = new Set<string>();
  for (const step of steps) {
    const command = collapseWhitespace(step.command);
    if (command.length === 0) {
      continue;
    }
    const key = command.toLowerCase();
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    result.push({
      key,
      step: {
        command,
        ...(step.skeleton !== undefined && step.skeleton.trim().length > 0
          ? { skeleton: step.skeleton.trim() }
          : {}),
      },
    });
  }
  return result;
}

function chainsShareConsistentOrder(
  chainA: readonly NormalizedMergeStep[],
  chainB: readonly NormalizedMergeStep[],
): boolean {
  const posB = new Map<string, number>();
  for (let i = 0; i < chainB.length; i += 1) {
    posB.set(chainB[i]!.key, i);
  }
  let lastBIdx = -1;
  for (const stepA of chainA) {
    const bIdx = posB.get(stepA.key);
    if (bIdx === undefined) {
      continue;
    }
    if (bIdx <= lastBIdx) {
      return false;
    }
    lastBIdx = bIdx;
  }
  return true;
}

function buildTopologicalMergedSteps(
  memberChains: readonly (readonly NormalizedMergeStep[])[],
): readonly NormalizedMergeStep[] | undefined {
  const nodeStep = new Map<string, WorkflowSkillStepInput>();
  const nodePriority = new Map<string, readonly [number, number]>();
  const adjacency = new Map<string, Set<string>>();
  const inDegree = new Map<string, number>();

  for (let cIdx = 0; cIdx < memberChains.length; cIdx += 1) {
    const chain = memberChains[cIdx]!;
    for (let sIdx = 0; sIdx < chain.length; sIdx += 1) {
      const item = chain[sIdx]!;
      const existing = nodeStep.get(item.key);
      if (existing === undefined) {
        nodeStep.set(item.key, item.step);
      } else if (existing.skeleton === undefined && item.step.skeleton !== undefined) {
        nodeStep.set(item.key, { ...existing, skeleton: item.step.skeleton });
      }
      if (!nodePriority.has(item.key)) {
        nodePriority.set(item.key, [cIdx, sIdx]);
      }
      if (!adjacency.has(item.key)) {
        adjacency.set(item.key, new Set<string>());
      }
      if (!inDegree.has(item.key)) {
        inDegree.set(item.key, 0);
      }
    }

    for (let sIdx = 0; sIdx + 1 < chain.length; sIdx += 1) {
      const fromKey = chain[sIdx]!.key;
      const toKey = chain[sIdx + 1]!.key;
      if (fromKey === toKey) {
        continue;
      }
      const neighbors = adjacency.get(fromKey)!;
      if (!neighbors.has(toKey)) {
        neighbors.add(toKey);
        inDegree.set(toKey, (inDegree.get(toKey) ?? 0) + 1);
      }
    }
  }

  if (nodeStep.size > 6) {
    return undefined;
  }

  const ready: string[] = [];
  for (const [key, deg] of inDegree.entries()) {
    if (deg === 0) {
      ready.push(key);
    }
  }

  const comparePriority = (a: string, b: string): number => {
    const pa = nodePriority.get(a)!;
    const pb = nodePriority.get(b)!;
    if (pa[0] !== pb[0]) return pa[0] - pb[0];
    if (pa[1] !== pb[1]) return pa[1] - pb[1];
    return a < b ? -1 : a > b ? 1 : 0;
  };

  const ordered: NormalizedMergeStep[] = [];
  while (ready.length > 0) {
    ready.sort(comparePriority);
    const currentKey = ready.shift()!;
    ordered.push({ key: currentKey, step: nodeStep.get(currentKey)! });
    for (const nextKey of adjacency.get(currentKey) ?? []) {
      const nextDeg = (inDegree.get(nextKey) ?? 0) - 1;
      inDegree.set(nextKey, nextDeg);
      if (nextDeg === 0) {
        ready.push(nextKey);
      }
    }
  }

  if (ordered.length !== nodeStep.size) {
    return undefined;
  }

  return ordered;
}

function tryMergeClusters<TMeta>(
  clusterA: MergeCluster<TMeta>,
  clusterB: MergeCluster<TMeta>,
): MergeCluster<TMeta> | undefined {
  const lenA = clusterA.orderedSteps.length;
  const lenB = clusterB.orderedSteps.length;
  if (lenA === 0 || lenB === 0) {
    return undefined;
  }

  const keysA = new Set(clusterA.orderedSteps.map((s) => s.key));
  let sharedCount = 0;
  for (const stepB of clusterB.orderedSteps) {
    if (keysA.has(stepB.key)) {
      sharedCount += 1;
    }
  }

  const minLen = Math.min(lenA, lenB);
  if (sharedCount < 2 || sharedCount / minLen < 0.6) {
    return undefined;
  }

  for (const chainA of clusterA.memberChains) {
    for (const chainB of clusterB.memberChains) {
      if (!chainsShareConsistentOrder(chainA, chainB)) {
        return undefined;
      }
    }
  }

  const combinedChains = [...clusterA.memberChains, ...clusterB.memberChains];
  const mergedSteps = buildTopologicalMergedSteps(combinedChains);
  if (mergedSteps === undefined || mergedSteps.length > 6) {
    return undefined;
  }

  return {
    projectKey: clusterA.projectKey,
    memberChains: combinedChains,
    orderedSteps: mergedSteps,
    items: [...clusterA.items, ...clusterB.items],
  };
}

/**
 * 同仓重叠工作流子链拓扑归并：
 * 仅当共享步数 >= 2、重合度 >= 0.6、相对顺序完全一致且合并后总步数 <= 6 时，
 * 按公共锚点/DAG 拓扑序合并为 1 条有序主链；零重合链各自独立保留。
 */
export function mergeOverlappingWorkflowCandidates<TMeta = unknown>(
  candidates: readonly WorkflowMergeCandidateInput<TMeta>[],
): readonly MergedWorkflowCandidate<TMeta>[] {
  if (candidates.length === 0) {
    return [];
  }

  const byProject = new Map<string, WorkflowMergeCandidateInput<TMeta>[]>();
  for (const cand of candidates) {
    const list = byProject.get(cand.projectKey);
    if (list === undefined) {
      byProject.set(cand.projectKey, [cand]);
    } else {
      list.push(cand);
    }
  }

  const results: MergedWorkflowCandidate<TMeta>[] = [];

  for (const [projectKey, projectCandidates] of byProject.entries()) {
    const sorted = [...projectCandidates].sort((a, b) => {
      if (b.steps.length !== a.steps.length) return b.steps.length - a.steps.length;
      if (b.totalOccurrences !== a.totalOccurrences) {
        return b.totalOccurrences - a.totalOccurrences;
      }
      if (b.latestAt !== a.latestAt) return b.latestAt - a.latestAt;
      return a.fingerprint < b.fingerprint ? -1 : a.fingerprint > b.fingerprint ? 1 : 0;
    });

    const clusters: MergeCluster<TMeta>[] = [];
    for (const item of sorted) {
      const normalized = normalizeCandidateSteps(item.steps);
      if (normalized.length === 0) {
        continue;
      }
      const singleCluster: MergeCluster<TMeta> = {
        projectKey,
        memberChains: [normalized],
        orderedSteps: normalized,
        items: [item],
      };

      let mergedIntoExisting = false;
      for (let i = 0; i < clusters.length; i += 1) {
        const merged = tryMergeClusters(clusters[i]!, singleCluster);
        if (merged !== undefined) {
          clusters[i] = merged;
          mergedIntoExisting = true;
          break;
        }
      }
      if (!mergedIntoExisting) {
        clusters.push(singleCluster);
      }
    }

    // 固定点二次归并，确保输入顺序不影响连通分量收敛
    let changed = true;
    while (changed) {
      changed = false;
      for (let i = 0; i < clusters.length; i += 1) {
        for (let j = i + 1; j < clusters.length; j += 1) {
          const merged = tryMergeClusters(clusters[i]!, clusters[j]!);
          if (merged !== undefined) {
            clusters[i] = merged;
            clusters.splice(j, 1);
            changed = true;
            break;
          }
        }
        if (changed) break;
      }
    }

    for (const cluster of clusters) {
      const sortedItems = [...cluster.items].sort((a, b) => {
        if (b.steps.length !== a.steps.length) return b.steps.length - a.steps.length;
        if (b.totalOccurrences !== a.totalOccurrences) {
          return b.totalOccurrences - a.totalOccurrences;
        }
        if (b.latestAt !== a.latestAt) return b.latestAt - a.latestAt;
        return a.fingerprint < b.fingerprint ? -1 : a.fingerprint > b.fingerprint ? 1 : 0;
      });

      const primary = sortedItems[0]!;
      const primaryFp = collapseWhitespace(primary.fingerprint);
      const mergedFingerprints: string[] = [];
      const seenFp = new Set<string>();
      for (const item of sortedItems) {
        const fp = collapseWhitespace(item.fingerprint);
        const key = fp.toLowerCase();
        if (fp.length > 0 && !seenFp.has(key)) {
          seenFp.add(key);
          mergedFingerprints.push(fp);
        }
      }

      const sessionIds: string[] = [];
      const seenSessions = new Set<string>();
      let totalOccurrences = 0;
      let latestAt = 0;
      const fileScopes: string[] = [];
      const seenScopes = new Set<string>();
      const trapHints: WorkflowTrapHint[] = [];
      const seenSymptoms = new Set<string>();
      const sources: TMeta[] = [];

      for (const item of sortedItems) {
        totalOccurrences += item.totalOccurrences;
        if (item.latestAt > latestAt) {
          latestAt = item.latestAt;
        }
        for (const sid of item.sessionIds) {
          const cleanSid = sid.trim();
          if (cleanSid.length > 0 && !seenSessions.has(cleanSid)) {
            seenSessions.add(cleanSid);
            sessionIds.push(cleanSid);
          }
        }
        for (const scope of item.fileScopes ?? []) {
          const cleanScope = scope.trim();
          if (cleanScope.length > 0 && !seenScopes.has(cleanScope) && fileScopes.length < 4) {
            seenScopes.add(cleanScope);
            fileScopes.push(cleanScope);
          }
        }
        for (const trap of item.trapHints ?? []) {
          const symKey = trap.symptom.trim().toLowerCase();
          if (symKey.length > 0 && !seenSymptoms.has(symKey) && trapHints.length < 3) {
            seenSymptoms.add(symKey);
            trapHints.push(trap);
          }
        }
        sources.push(item.meta);
      }

      results.push({
        projectKey,
        fingerprint: primaryFp,
        mergedFingerprints,
        steps: cluster.orderedSteps.map((s) => s.step),
        sessionIds: sessionIds.sort(),
        distinctSessionCount: sessionIds.length,
        totalOccurrences,
        latestAt,
        fileScopes,
        trapHints,
        sources,
      });
    }
  }

  return results;
}

export interface DeterministicSkillGuide {
  readonly description: string;
  readonly triggerHint: string;
  readonly stepDescriptions: readonly string[];
  readonly failureHint: string;
}

function describeWorkflowStep(rawCommand: string, index: number): string {
  const cmd = collapseWhitespace(rawCommand);
  const cdMatch = /^cd\s+(?:"([^"]+)"|'([^']+)'|(\S+))\s*&&\s*(.+)$/u.exec(cmd);
  const subDir = cdMatch ? (cdMatch[1] ?? cdMatch[2] ?? cdMatch[3] ?? '').trim() : '';
  const body = cdMatch ? (cdMatch[4] ?? '').trim() : cmd;
  const dirNote = subDir.length > 0 ? `（于 ${subDir} 目录）` : '';

  if (/check-architecture/iu.test(body)) {
    return `执行架构边界与依赖方向校验${dirNote}（\`${cmd}\`）`;
  }
  if (/check:purity/iu.test(body)) {
    return `执行领域纯净度检查，确保无违禁外部依赖${dirNote}（\`${cmd}\`）`;
  }
  if (/\bmcak\s+dev\b/iu.test(body)) {
    return `通过 mcak 执行工程生成、Debug 构建与固定证书重签${dirNote}（\`${cmd}\`）`;
  }
  if (/\bmcak\s+(?:doctor|update)\b/iu.test(body)) {
    return `通过 mcak 检查签名锚定与本地工程状态${dirNote}（\`${cmd}\`）`;
  }
  if (/\bmcak\b/iu.test(body)) {
    return `执行 macOS App 工程工具链命令${dirNote}（\`${cmd}\`）`;
  }
  if (/\bswift\s+test\b/iu.test(body)) {
    return `运行 Swift 单元测试套件${dirNote}（\`${cmd}\`）`;
  }
  if (/\bswift\s+build\b/iu.test(body)) {
    return `编译构建 Swift 工程目标${dirNote}（\`${cmd}\`）`;
  }
  if (/\bxcodebuild\b/iu.test(body)) {
    return `执行 Xcode 工程编译与构建校验${dirNote}（\`${cmd}\`）`;
  }
  if (/\bvitest\b/iu.test(body)) {
    return `运行 Vitest 自动化测试回归${dirNote}（\`${cmd}\`）`;
  }
  if (/\b(?:jest|playwright|pytest)\b/iu.test(body)) {
    return `运行自动化测试框架回归套件${dirNote}（\`${cmd}\`）`;
  }
  if (/\b(?:npm|pnpm|yarn)\s+(?:run\s+)?typecheck\b|\btsc\b/iu.test(body)) {
    return `执行 TypeScript 严格类型检查${dirNote}（\`${cmd}\`）`;
  }
  if (/\b(?:npm|pnpm|yarn)\s+(?:run\s+)?lint\b|\beslint\b/iu.test(body)) {
    return `执行代码静态规范校验${dirNote}（\`${cmd}\`）`;
  }
  if (/\b(?:npm|pnpm|yarn)\s+(?:run\s+)?build(?::[a-z0-9_-]+)?\b/iu.test(body)) {
    return `执行项目构建与产物编译${dirNote}（\`${cmd}\`）`;
  }
  if (/\b(?:npm|pnpm|yarn)\s+(?:run\s+)?test(?::[a-z0-9_-]+)?\b/iu.test(body)) {
    return `运行项目测试脚本套件${dirNote}（\`${cmd}\`）`;
  }
  if (/\bcargo\b/iu.test(body)) {
    return `执行 Rust Cargo 构建或测试校验${dirNote}（\`${cmd}\`）`;
  }
  if (/\bgo\s+(?:test|build)\b/iu.test(body)) {
    return `执行 Go 工程构建或单元测试${dirNote}（\`${cmd}\`）`;
  }
  if (/(?:\.?\/)?(?:mvnw?|gradlew?)\b/iu.test(body)) {
    return `执行 JVM 工程构建或单测校验${dirNote}（\`${cmd}\`）`;
  }
  if (/\bprobes\//iu.test(body)) {
    return `运行项目内置回归探针脚本${dirNote}（\`${cmd}\`）`;
  }
  if (
    /(?:^|\s)\.?\/?(?:scripts|Tools)\/\S+|\b(?:bash|sh|node|python3?)\s+(?:[^\s;&|]+\s+)*[^\s;&|]+\.(?:sh|mjs|cjs|js|py)\b/iu.test(
      body,
    )
  ) {
    return `执行项目内置工程脚本${dirNote}（\`${cmd}\`）`;
  }
  if (/\b(?:make|cmake)\b/iu.test(body)) {
    return `执行 Make/CMake 构建任务${dirNote}（\`${cmd}\`）`;
  }
  return `执行第 ${index + 1} 步工程命令${dirNote}（\`${cmd}\`）`;
}

/**
 * 纯确定性生成 L2 Skill 触发描述、适用场景、逐步骤中文说明与失败排查提示（零 LLM 依赖）。
 */
export function buildDeterministicSkillGuide(input: {
  readonly projectName: string;
  readonly actionLabel: string;
  readonly steps: readonly WorkflowSkillStepInput[];
  readonly fileScopes?: readonly string[];
  readonly trapHints?: readonly WorkflowTrapHint[];
}): DeterministicSkillGuide {
  const projectName = collapseWhitespace(input.projectName) || '当前项目';
  const actionLabel = collapseWhitespace(input.actionLabel) || '多步工作流';
  const normalizedSteps = input.steps
    .map((s) => collapseWhitespace(s.command))
    .filter((cmd) => cmd.length > 0);
  const cleanScopes = (input.fileScopes ?? [])
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
  const scopeText = cleanScopes.join('、');
  const triggerPrefix =
    cleanScopes.length > 0
      ? `仅在 ${projectName} 仓库修改 ${scopeText} 时触发`
      : `仅在 ${projectName} 仓库触发`;

  const step1 = normalizedSteps[0] ?? '';
  const description =
    normalizedSteps.length >= 2
      ? `${triggerPrefix}：当需要执行 ${actionLabel}（${step1} 等 ${normalizedSteps.length} 步流程）时使用`
      : normalizedSteps.length === 1
        ? `${triggerPrefix}：当需要执行 ${actionLabel}（${step1}）时使用`
        : `${triggerPrefix}：当需要执行 ${actionLabel} 时使用`;

  const joined = normalizedSteps.join('\n');
  const scenarios: string[] = [];
  const pushScenario = (text: string) => {
    if (!scenarios.includes(text)) {
      scenarios.push(text);
    }
  };

  if (cleanScopes.length > 0) {
    pushScenario(
      `改动 ${scopeText} 范围文件后，按固定顺序执行 ${actionLabel}（${normalizedSteps.slice(0, 2).join(' -> ') || actionLabel}）`,
    );
  }

  if (/check-architecture/iu.test(joined)) {
    pushScenario('新增跨层依赖或调整目录边界后，执行架构合规校验');
  }
  if (/check:purity/iu.test(joined)) {
    pushScenario('提交领域层代码前，核对纯净度检查以防引入外部 I/O 依赖');
  }
  if (
    /\b(?:vitest|jest|playwright|pytest)\b|\b(?:npm|pnpm|yarn)\s+(?:run\s+)?test(?::[a-z0-9_-]+)?\b|\bswift\s+test\b|\bgo\s+test\b|\bcargo\s+test\b/iu.test(
      joined,
    )
  ) {
    pushScenario('完成功能改动或 Bug 修复后，串联执行自动化回归验证');
  }
  if (
    /\b(?:npm|pnpm|yarn)\s+(?:run\s+)?(?:build|typecheck)\b|\btsc\b|\bswift\s+build\b|\bxcodebuild\b|\bcargo\s+build\b|\bmake\b/iu.test(
      joined,
    )
  ) {
    pushScenario('交付或发版前检查编译、类型检查与构建产物是否全部通过');
  }
  if (/\bmcak\b/iu.test(joined)) {
    pushScenario('修改 macOS 原生代码或工程配置后，执行构建与固定证书重签验证');
  }
  if (/\bprobes\/|(?:scripts|Tools)\/|\.(?:sh|mjs|py)\b/iu.test(joined)) {
    pushScenario(
      `需要按固定顺序复跑项目内脚本或回归探针（${normalizedSteps.slice(0, 2).join(' -> ')}）时使用`,
    );
  }

  if (scenarios.length < 2) {
    pushScenario(
      `需要按固定顺序执行 ${actionLabel}（${normalizedSteps.join(' -> ') || '多步流程'}）时一键复用`,
    );
  }
  if (scenarios.length < 2) {
    pushScenario('在代码改动自检或回归排查时替代手工逐条拼装命令');
  }

  const triggerHint = `适用场景（仅限 ${projectName}）：${scenarios
    .slice(0, 3)
    .map((s, idx) => `${idx + 1}) ${s}`)
    .join('；')}。`;

  const stepDescriptions = input.steps.map((step, idx) =>
    describeWorkflowStep(step.command, idx),
  );

  const cleanTraps = (input.trapHints ?? []).filter(
    (t) => t.symptom.trim().length > 0 && t.fixHint.trim().length > 0,
  );
  const baseFailureHint =
    '脚本默认启用 `set -euo pipefail` 遇错即停；首次执行或调整环境前建议先附加 `--dry-run` 预演完整命令。若某一步返回非零退出码，请结合该步终端输出定位问题（如类型检查、单测断言、构建产物或签名环境异常），修复后按提示重新执行。';
  const failureHint =
    cleanTraps.length > 0
      ? `${baseFailureHint} 本仓历史真实踩坑参考：${cleanTraps
          .map(
            (trap, idx) =>
              `${idx + 1}) [${collapseWhitespace(trap.matchedStep) || '工程步骤'}] 症状：${trap.symptom.trim()}；排查建议：${trap.fixHint.trim()}`,
          )
          .join('；')}。`
      : baseFailureHint;

  return {
    description,
    triggerHint,
    stepDescriptions,
    failureHint,
  };
}
