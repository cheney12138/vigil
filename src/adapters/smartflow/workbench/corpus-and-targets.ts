import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';

import {
  loadSmartFlowConfig,
  type SmartFlowConfig,
  type SmartFlowRulebookConfig,
} from '@smartflow/adapters';
import type { ExportTarget } from '@smartflow/core';
import { isForbiddenBroadRegex } from '../../../domain/distillation/index.js';
import type {
  AssetCandidate,
  AssetTargetOption,
  ExistingRuleDocument,
} from '../../../domain/types.js';
import type { HandbookRuleTopic } from '../../../ports/managed-artifacts.js';
import {
  formatDisplayPath,
  vigilHandbookProjectsDir,
  vigilHandbookRulesDir,
  vigilProjectHandbookPath,
  vigilProjectPolicyPath,
  vigilProjectsDir,
  type VigilPathOptions,
} from '../../managed-artifacts/paths.js';
import {
  buildPolicyPreviewDiff,
  compilePolicyDraftForCandidate,
} from './policy-compiler.js';
import {
  asFiniteNumber,
  asNonEmptyString,
  buildPreviewDiff,
  cleanRuleTitle,
  clipText,
  collapseWs,
  collectMarkdownFilesRecursive,
  countNonOverlappingBigramMatches,
  expandHomePath,
  extractCjkBigrams,
  extractCorpusBulletLines,
  extractTechTokens,
  getTableColumns,
  globToRegExp,
  isCompoundTechToken,
  lineContainsTechToken,
  matchesAnyGlob,
  MAX_CORPUS_FILE_CHARS,
  MAX_RECENT_DISMISSED_HINTS,
  MAX_REVIEW_EXCERPT_CHARS,
  MAX_REVIEW_FILE_EXCERPT_CHARS,
  MS_PER_DAY,
  normalizeWorkspaceRoot,
  openReadOnlyDb,
  readTargetFileCached,
  scoreRulebookFile,
  tableExists,
  type CorpusPool,
  type RawSessionAggRow,
  type ResolvedProject,
  type WorkbenchPathContext,
  type WorkspaceStats,
} from './workbench-types.js';

export function loadProjectMap(
  db: DatabaseSync,
  config: SmartFlowConfig,
  homeDir: string,
): Map<string, ResolvedProject> {
  const map = new Map<string, ResolvedProject>();
  if (!tableExists(db, 'sessions')) {
    return map;
  }

  const rows = db
    .prepare(
      `SELECT session_id, project_key, cwd, started_at, last_active_at
       FROM sessions
       WHERE agent != 'multica' AND project_key IS NOT NULL AND cwd IS NOT NULL
       ORDER BY last_active_at DESC
       LIMIT 5000`,
    )
    .all() as readonly RawSessionAggRow[];

  const byRoot = new Map<
    string,
    {
      readonly exists: boolean;
      readonly sessionIds: Set<string>;
      minStartedAt: number;
      maxLastActiveAt: number;
    }
  >();

  const keyCandidates = new Map<
    string,
    Array<{ readonly repoRoot: string; readonly exists: boolean; readonly lastActiveAt: number }>
  >();

  for (const row of rows) {
    const sessionId = asNonEmptyString(row.session_id);
    const projectKey = asNonEmptyString(row.project_key);
    const cwd = asNonEmptyString(row.cwd);
    if (sessionId === undefined || projectKey === undefined || cwd === undefined) {
      continue;
    }

    const cwdExists = existsSync(cwd);
    const repoRoot = cwdExists ? normalizeWorkspaceRoot(cwd, homeDir) : resolve(cwd);
    const exists = cwdExists && existsSync(repoRoot);
    const lastActiveAt = asFiniteNumber(row.last_active_at) ?? 0;
    const startedAtRaw = asFiniteNumber(row.started_at) ?? lastActiveAt;
    const startedAt = startedAtRaw > 0 ? startedAtRaw : lastActiveAt;

    let agg = byRoot.get(repoRoot);
    if (agg === undefined) {
      agg = {
        exists,
        sessionIds: new Set<string>(),
        minStartedAt: startedAt,
        maxLastActiveAt: lastActiveAt,
      };
      byRoot.set(repoRoot, agg);
    }
    agg.sessionIds.add(sessionId);
    if (startedAt > 0 && (agg.minStartedAt === 0 || startedAt < agg.minStartedAt)) {
      agg.minStartedAt = startedAt;
    }
    if (lastActiveAt > agg.maxLastActiveAt) {
      agg.maxLastActiveAt = lastActiveAt;
    }

    const list = keyCandidates.get(projectKey) ?? [];
    list.push({ repoRoot, exists, lastActiveAt });
    keyCandidates.set(projectKey, list);
  }

  const activeExistingRoots = [...byRoot.entries()]
    .filter(([, agg]) => agg.exists)
    .map(([root]) => root.replace(/\/+$/u, ''));

  const pinRegexes = (config.workspaces?.pin ?? []).map((p) => globToRegExp(p, homeDir));
  const ignoreRegexes = (config.workspaces?.ignore ?? []).map((p) =>
    globToRegExp(p, homeDir),
  );
  const resolvedHome = resolve(homeDir).replace(/\/+$/u, '');

  const statsByRoot = new Map<string, WorkspaceStats>();
  for (const [repoRoot, agg] of byRoot.entries()) {
    const normalizedRoot = repoRoot.replace(/\/+$/u, '');
    const hasGit = agg.exists && existsSync(join(repoRoot, '.git'));
    const isUmbrella =
      agg.exists &&
      !hasGit &&
      activeExistingRoots.some(
        (other) => other !== normalizedRoot && other.startsWith(`${normalizedRoot}/`),
      );

    const totalSessions = agg.sessionIds.size;
    const spanDays =
      agg.maxLastActiveAt > agg.minStartedAt && agg.minStartedAt > 0
        ? (agg.maxLastActiveAt - agg.minStartedAt) / MS_PER_DAY
        : 0;

    let isCoreWorkspace: boolean;
    if (
      !agg.exists ||
      isUmbrella ||
      normalizedRoot === resolvedHome ||
      normalizedRoot === '/tmp' ||
      normalizedRoot === '/private/tmp' ||
      normalizedRoot === '/' ||
      matchesAnyGlob(normalizedRoot, ignoreRegexes)
    ) {
      isCoreWorkspace = false;
    } else if (matchesAnyGlob(normalizedRoot, pinRegexes)) {
      isCoreWorkspace = true;
    } else {
      isCoreWorkspace = totalSessions >= 10 || (totalSessions >= 5 && spanDays >= 3);
    }

    statsByRoot.set(repoRoot, {
      repoRoot,
      projectName: basename(repoRoot) || repoRoot,
      exists: agg.exists,
      totalSessions,
      spanDays,
      isUmbrella,
      isCoreWorkspace,
    });
  }

  for (const [projectKey, entries] of keyCandidates.entries()) {
    const sorted = [...entries].sort((a, b) => {
      const aStats = statsByRoot.get(a.repoRoot);
      const bStats = statsByRoot.get(b.repoRoot);
      const aCore = aStats?.isCoreWorkspace ? 1 : 0;
      const bCore = bStats?.isCoreWorkspace ? 1 : 0;
      if (aCore !== bCore) return bCore - aCore;
      if (a.exists !== b.exists) return a.exists ? -1 : 1;
      return b.lastActiveAt - a.lastActiveAt;
    });
    const best = sorted[0];
    if (best === undefined) {
      continue;
    }
    const stats = statsByRoot.get(best.repoRoot);
    map.set(projectKey, {
      projectName: stats?.projectName || projectKey,
      projectKey,
      projectCwd: best.repoRoot,
      exists: best.exists,
      isCoreWorkspace: stats?.isCoreWorkspace ?? false,
    });
  }

  return map;
}

export function resolveProject(
  projectKey: string | null | undefined,
  projectMap: ReadonlyMap<string, ResolvedProject>,
): ResolvedProject {
  const key = asNonEmptyString(projectKey);
  if (key === undefined) {
    return { projectName: 'unknown', exists: false, isCoreWorkspace: false };
  }
  return (
    projectMap.get(key) ?? {
      projectName: key,
      projectKey: key,
      exists: false,
      isCoreWorkspace: false,
    }
  );
}

export function resolveProjectCwdFromAssetRow(
  pathOpts: VigilPathOptions,
  rawProjectKey: string | undefined,
  targetPaths: readonly string[],
  projectMap: ReadonlyMap<string, ResolvedProject>,
): ResolvedProject {
  const fromMap = resolveProject(rawProjectKey, projectMap);
  if (fromMap.projectCwd !== undefined) {
    return fromMap;
  }

  if (rawProjectKey !== undefined && existsSync(rawProjectKey)) {
    return {
      projectName: basename(rawProjectKey) || rawProjectKey,
      projectKey: rawProjectKey,
      projectCwd: resolve(rawProjectKey),
      exists: true,
      isCoreWorkspace: true,
    };
  }

  // Fallback: resolve from ~/.vigil/projects/<slug>/meta.json via targetPaths or slug match
  const projectsRoot = vigilProjectsDir(pathOpts);
  if (existsSync(projectsRoot)) {
    try {
      for (const tp of targetPaths) {
        const slugMatch = /[/\\]projects[/\\]([a-z0-9-]+)\.md$/iu.exec(tp);
        if (slugMatch?.[1] !== undefined) {
          const metaFile = join(projectsRoot, slugMatch[1], 'meta.json');
          if (existsSync(metaFile)) {
            const meta = JSON.parse(readFileSync(metaFile, 'utf8')) as {
              readonly repoRoot?: string;
              readonly projectName?: string;
            };
            if (typeof meta.repoRoot === 'string' && meta.repoRoot.length > 0) {
              return {
                projectName: meta.projectName || basename(meta.repoRoot) || rawProjectKey || 'project',
                ...(rawProjectKey === undefined ? {} : { projectKey: rawProjectKey }),
                projectCwd: meta.repoRoot,
                exists: existsSync(meta.repoRoot),
                isCoreWorkspace: true,
              };
            }
          }
        }
      }
    } catch {
      // Ignore meta read errors
    }
  }

  return fromMap;
}

export function readCorpusSnippet(
  filePath: string,
  cache: Map<string, string | null>,
): string | null {
  const full = readTargetFileCached(filePath, cache);
  if (full === null) {
    return null;
  }
  return full.length > MAX_CORPUS_FILE_CHARS
    ? full.slice(0, MAX_CORPUS_FILE_CHARS)
    : full;
}

export const MAX_CORPUS_TOTAL_CHARS = 512 * 1024;

function canonicalCorpusPath(filePath: string): string {
  const resolved = resolve(filePath);
  try {
    return realpathSync(resolved);
  } catch {
    return resolved;
  }
}

export function collectSkillCorpusFiles(
  skillsRoot: string,
  out: string[],
  referenceOut?: string[],
): void {
  if (!existsSync(skillsRoot)) {
    return;
  }
  let dirs: string[];
  try {
    dirs = readdirSync(skillsRoot).sort();
  } catch {
    return;
  }
  const refBucket = referenceOut ?? [];
  for (const name of dirs) {
    if (name.startsWith('.') || name.startsWith('_backup')) {
      continue;
    }
    const skillDir = join(skillsRoot, name);
    try {
      if (!statSync(skillDir).isDirectory()) {
        continue;
      }
    } catch {
      continue;
    }
    const skillFile = join(skillDir, 'SKILL.md');
    if (existsSync(skillFile)) {
      out.push(skillFile);
    }
    collectMarkdownFilesRecursive(join(skillDir, 'rules'), out);
    collectMarkdownFilesRecursive(join(skillDir, 'references'), refBucket);
  }
  if (referenceOut === undefined && refBucket.length > 0) {
    out.push(...refBucket);
  }
}

export function buildCorpusPoolFromFiles(
  filePaths: readonly string[],
  cache: Map<string, string | null>,
  maxTotalChars = MAX_CORPUS_TOTAL_CHARS,
): CorpusPool {
  const chunks: string[] = [];
  const seen = new Set<string>();
  let totalChars = 0;
  for (const filePath of filePaths) {
    if (totalChars >= maxTotalChars) {
      break;
    }
    const canonical = canonicalCorpusPath(filePath);
    if (seen.has(canonical)) {
      continue;
    }
    seen.add(canonical);
    const snippet = readCorpusSnippet(canonical, cache);
    if (snippet !== null && snippet.length > 0) {
      const remaining = maxTotalChars - totalChars;
      const bounded = snippet.length > remaining ? snippet.slice(0, remaining) : snippet;
      chunks.push(bounded);
      totalChars += bounded.length;
    }
  }
  const rawText = chunks.join('\n');
  return {
    rawText,
    lines: extractCorpusBulletLines(rawText),
  };
}

export function buildGlobalCorpus(
  homeDir: string,
  pathOpts: VigilPathOptions,
  cache: Map<string, string | null>,
): CorpusPool {
  const files: string[] = [
    join(homeDir, '.pi', 'agent', 'AGENTS.md'),
    join(homeDir, '.claude', 'CLAUDE.md'),
    join(homeDir, '.codex', 'AGENTS.md'),
    join(homeDir, '.workbuddy', 'AGENTS.md'),
    join(homeDir, '.gemini', 'config', 'AGENTS.md'),
    join(homeDir, '.agentpulse', 'rules.json'),
  ];
  collectMarkdownFilesRecursive(vigilHandbookRulesDir(pathOpts), files);
  collectMarkdownFilesRecursive(vigilHandbookProjectsDir(pathOpts), files);
  const referenceFiles: string[] = [];
  collectSkillCorpusFiles(join(homeDir, '.agents', 'skills'), files, referenceFiles);
  collectSkillCorpusFiles(join(homeDir, '.pi', 'agent', 'skills'), files, referenceFiles);
  files.push(...referenceFiles);
  return buildCorpusPoolFromFiles(files, cache);
}

export function getProjectCorpus(
  homeDir: string,
  pathOpts: VigilPathOptions,
  repoRoot: string,
  matchedRulebook: SmartFlowRulebookConfig | undefined,
  cache: Map<string, string | null>,
  projectCorpusCache: Map<string, CorpusPool>,
): CorpusPool {
  const cacheKey = `${repoRoot}::${matchedRulebook?.skillDir ?? ''}`;
  const existing = projectCorpusCache.get(cacheKey);
  if (existing !== undefined) {
    return existing;
  }

  const files: string[] = [
    join(repoRoot, 'AGENTS.md'),
    join(repoRoot, 'CLAUDE.md'),
    join(repoRoot, '.agentpulse', 'rules.json'),
    vigilProjectHandbookPath(repoRoot, pathOpts),
    vigilProjectPolicyPath(repoRoot, pathOpts),
  ];
  collectMarkdownFilesRecursive(vigilHandbookRulesDir(pathOpts), files);
  if (matchedRulebook !== undefined) {
    const skillDir = expandHomePath(matchedRulebook.skillDir, homeDir);
    if (existsSync(skillDir)) {
      files.push(join(skillDir, 'SKILL.md'));
      collectMarkdownFilesRecursive(join(skillDir, 'rules'), files);
    }
  }

  const pool = buildCorpusPoolFromFiles(files, cache);
  projectCorpusCache.set(cacheKey, pool);
  return pool;
}

export function buildCorpusRuleDocs(corpus: CorpusPool): ExistingRuleDocument[] {
  if (corpus.rawText.trim().length === 0) return [];
  return [
    {
      id: 'global-corpus',
      title: '全局既有规则库',
      content: corpus.rawText,
      scope: 'global',
    },
  ];
}

export function isAlreadyExported(
  targetPath: string,
  id: string,
  humanSummary: string | undefined,
  cache: Map<string, string | null>,
): boolean {
  const content = readTargetFileCached(targetPath, cache);
  if (content === null) {
    return false;
  }
  if (
    content.includes(`smartflow-asset: ${id}`) ||
    content.includes(`vigil-rule:start id=${id}`) ||
    content.includes(`"assetId": "${id}"`)
  ) {
    return true;
  }
  if (humanSummary !== undefined && humanSummary.length >= 8 && content.includes(humanSummary)) {
    return true;
  }
  return false;
}

export function isCoveredByCorpus(
  candidateText: string,
  id: string,
  humanSummary: string | undefined,
  corpus: CorpusPool,
): boolean {
  if (corpus.rawText.length === 0) {
    return false;
  }
  if (
    corpus.rawText.includes(`smartflow-asset: ${id}`) ||
    corpus.rawText.includes(`vigil-rule:start id=${id}`) ||
    corpus.rawText.includes(`"assetId": "${id}"`)
  ) {
    return true;
  }
  if (
    humanSummary !== undefined &&
    humanSummary.length >= 8 &&
    corpus.rawText.includes(humanSummary)
  ) {
    return true;
  }

  const techTokens = extractTechTokens(candidateText);
  const cjkBigrams = extractCjkBigrams(candidateText);
  if (techTokens.length === 0 && cjkBigrams.length < 3) {
    return false;
  }

  for (const line of corpus.lines) {
    const matchedTech = techTokens.filter((tok) => lineContainsTechToken(line.lower, tok));
    const cjkMatches = countNonOverlappingBigramMatches(line.normalizedCjk, cjkBigrams);
    const hasCompoundTech = matchedTech.some((tok) => isCompoundTechToken(tok));

    if (matchedTech.length >= 2 && (cjkMatches >= 1 || hasCompoundTech)) {
      return true;
    }
    if (matchedTech.length >= 1 && cjkMatches >= 2) {
      return true;
    }
    if (matchedTech.length === 0 && cjkMatches >= 4) {
      return true;
    }
  }
  return false;
}

export function findMatchingRulebook(
  homeDir: string,
  projectCwd: string | undefined,
  config: SmartFlowConfig,
): SmartFlowRulebookConfig | undefined {
  if (projectCwd === undefined || config.rulebooks === undefined) {
    return undefined;
  }
  const normalizedCwd = resolve(projectCwd).replace(/\\/gu, '/');
  for (const rb of config.rulebooks) {
    const skillDir = expandHomePath(rb.skillDir, homeDir);
    if (!existsSync(skillDir)) {
      continue;
    }
    const patterns = rb.matchWorkspaces.map((p) => globToRegExp(p, homeDir));
    if (matchesAnyGlob(normalizedCwd, patterns)) {
      return rb;
    }
  }
  return undefined;
}

export function selectRulebookTargetFile(
  homeDir: string,
  rulebook: SmartFlowRulebookConfig,
  queryText: string,
  fileCache: Map<string, string | null>,
): { readonly fileName: string; readonly targetPath: string; readonly displayTargetPath: string } {
  const skillDir = expandHomePath(rulebook.skillDir, homeDir);
  const skillFolderName = basename(skillDir);
  const rulesDir = join(skillDir, 'rules');

  let ruleFiles: string[] = [];
  if (existsSync(rulesDir)) {
    try {
      ruleFiles = readdirSync(rulesDir)
        .filter((name) => name.endsWith('.md') && !name.startsWith('.'))
        .sort();
    } catch {
      ruleFiles = [];
    }
  }

  if (ruleFiles.length === 0) {
    return {
      fileName: 'SKILL.md',
      targetPath: join(skillDir, 'SKILL.md'),
      displayTargetPath: `${skillFolderName}/SKILL.md`,
    };
  }

  const skillIndexText = readTargetFileCached(join(skillDir, 'SKILL.md'), fileCache) ?? '';
  const skillIndexLines = skillIndexText.split(/\r?\n/u);
  const queryTechTokens = extractTechTokens(queryText);
  const queryCjkBigrams = extractCjkBigrams(queryText);

  let bestFile = ruleFiles.includes('coding.md') ? 'coding.md' : ruleFiles[0]!;
  let bestScore = -1;

  for (const fileName of ruleFiles) {
    const filePath = join(rulesDir, fileName);
    const bodyText = readTargetFileCached(filePath, fileCache) ?? '';
    const headingText = bodyText
      .split(/\r?\n/u)
      .filter((line) => /^#{1,3}\s+/u.test(line))
      .map((line) => line.replace(/^#+\s*/u, '').trim())
      .join(' ');
    const indexLine = skillIndexLines
      .filter((line) => line.includes(`rules/${fileName}`) || line.includes(fileName))
      .join(' ');

    const score = scoreRulebookFile(
      { fileName, filePath, headingText, indexLine, bodyText },
      queryTechTokens,
      queryCjkBigrams,
    );
    if (score > bestScore) {
      bestScore = score;
      bestFile = fileName;
    }
  }

  if (bestScore <= 0 && ruleFiles.includes('coding.md')) {
    bestFile = 'coding.md';
  }

  return {
    fileName: bestFile,
    targetPath: join(rulesDir, bestFile),
    displayTargetPath: `${skillFolderName}/rules/${bestFile}`,
  };
}

export function buildProjectTargetOptions(
  ctx: Pick<WorkbenchPathContext, 'homeDir' | 'pathOpts'>,
  params: {
    readonly id: string;
    readonly title: string;
    readonly body: string;
    readonly canonicalTopic?: string;
    readonly topic: HandbookRuleTopic;
    readonly recommendedTarget?: ExportTarget;
    readonly allowAutoDeliveryContracts?: boolean;
    readonly onBroadRegexDowngrade?: (reason: string) => void;
    readonly projectName: string;
    readonly projectCwd: string;
    readonly matchedRulebook: SmartFlowRulebookConfig | undefined;
    readonly queryText: string;
    readonly fileCache: Map<string, string | null>;
  },
): AssetTargetOption[] {
  const cleanTitle = cleanRuleTitle(params.title);
  const cleanBody = params.body.trim().replace(/^-\s+/u, '');
  const handbookDraft = `### ${cleanTitle}\n- ${cleanBody}`;
  const agentsDraft = `<!-- smartflow-asset: ${params.id} -->\n- **${cleanTitle}**：${cleanBody}`;
  const vigilHandbookPath = vigilProjectHandbookPath(params.projectCwd, ctx.pathOpts);
  const repoAgentsPath = join(params.projectCwd, 'AGENTS.md');
  const repoClaudePath = join(params.projectCwd, 'CLAUDE.md');

  const vigilHandbookOption: AssetTargetOption = {
    id: 'vigil:handbook:project',
    label: 'Vigil 托管手册（项目私密 · 不脏 Git · 可卸载）',
    exportKind: 'l1_rule',
    targetPath: vigilHandbookPath,
    displayTargetPath: formatDisplayPath(vigilHandbookPath, ctx.homeDir),
    writeMode: 'append',
    draftContent: handbookDraft,
    previewDiff: buildPreviewDiff(handbookDraft),
    canWrite: true,
  };

  const repoOption: AssetTargetOption = {
    id: 'repo:agents',
    label: '团队仓库 AGENTS.md（团队共享 · 写入 Git）',
    exportKind: 'l1_rule',
    targetPath: repoAgentsPath,
    displayTargetPath: `${params.projectName}/AGENTS.md`,
    writeMode: 'append',
    draftContent: agentsDraft,
    previewDiff: buildPreviewDiff(agentsDraft),
    canWrite: true,
  };

  const repoClaudeOption: AssetTargetOption = {
    id: 'repo:claude',
    label: '团队仓库 CLAUDE.md（团队共享 · 写入 Git）',
    exportKind: 'l1_rule',
    targetPath: repoClaudePath,
    displayTargetPath: `${params.projectName}/CLAUDE.md`,
    writeMode: 'append',
    draftContent: agentsDraft,
    previewDiff: buildPreviewDiff(agentsDraft),
    canWrite: true,
  };

  let rulebookOption: AssetTargetOption | undefined;
  if (params.matchedRulebook !== undefined) {
    const picked = selectRulebookTargetFile(
      ctx.homeDir,
      params.matchedRulebook,
      params.queryText,
      params.fileCache,
    );
    const rulebookDraft = `- **${cleanTitle}**：${cleanBody} <!-- smartflow-asset: ${params.id} -->`;
    rulebookOption = {
      id: `rulebook:${picked.fileName}`,
      label: `${params.matchedRulebook.label} · ${picked.fileName}`,
      exportKind: 'l1_rule',
      targetPath: picked.targetPath,
      displayTargetPath: picked.displayTargetPath,
      writeMode: 'append',
      draftContent: rulebookDraft,
      previewDiff: buildPreviewDiff(rulebookDraft),
      canWrite: true,
    };
  }

  const rawCompiledEnvelope = compilePolicyDraftForCandidate(
    {
      id: params.id,
      title: params.title,
      body: params.body,
      ...(params.canonicalTopic === undefined ? {} : { canonicalTopic: params.canonicalTopic }),
      ...(params.recommendedTarget === undefined
        ? {}
        : { recommendedTarget: params.recommendedTarget }),
    },
    { allowAutoDeliveryContracts: params.allowAutoDeliveryContracts === true },
  );
  const broadCheck =
    rawCompiledEnvelope?.kind === 'commandGuard'
      ? isForbiddenBroadRegex(rawCompiledEnvelope.rule.pattern)
      : { forbidden: false };
  if (broadCheck.forbidden && broadCheck.reason !== undefined) {
    params.onBroadRegexDowngrade?.(broadCheck.reason);
  }
  const compiledEnvelope = broadCheck.forbidden ? undefined : rawCompiledEnvelope;
  let vigilPolicyOption: AssetTargetOption | undefined;
  let repoPolicyOption: AssetTargetOption | undefined;
  if (compiledEnvelope !== undefined) {
    const policyDraft = JSON.stringify(
      {
        kind: compiledEnvelope.kind,
        rule: compiledEnvelope.rule,
        examples: compiledEnvelope.examples,
      },
      null,
      2,
    );
    const policyPreview = buildPolicyPreviewDiff(compiledEnvelope);
    const vigilPolicyPath = vigilProjectPolicyPath(params.projectCwd, ctx.pathOpts);
    const repoPolicyPath = join(params.projectCwd, '.agentpulse', 'rules.json');
    vigilPolicyOption = {
      id: 'vigil:policy:project',
      label: 'Vigil 私密硬门禁（不脏 Git · 自动生效）',
      exportKind: 'l3_hook',
      targetPath: vigilPolicyPath,
      displayTargetPath: formatDisplayPath(vigilPolicyPath, ctx.homeDir),
      writeMode: 'append',
      draftContent: policyDraft,
      previewDiff: policyPreview,
      canWrite: true,
    };
    repoPolicyOption = {
      id: 'repo:policy',
      label: '团队仓库 .agentpulse/rules.json（团队共享 · 写入 Git）',
      exportKind: 'l3_hook',
      targetPath: repoPolicyPath,
      displayTargetPath: `${params.projectName}/.agentpulse/rules.json`,
      writeMode: 'append',
      draftContent: policyDraft,
      previewDiff: policyPreview,
      canWrite: true,
    };
  }

  const secondaryHandbookOptions: AssetTargetOption[] = [
    ...(rulebookOption === undefined ? [] : [rulebookOption]),
    repoOption,
    repoClaudeOption,
  ];

  if (vigilPolicyOption !== undefined && repoPolicyOption !== undefined) {
    return [
      vigilPolicyOption,
      repoPolicyOption,
      vigilHandbookOption,
      ...secondaryHandbookOptions,
    ];
  }

  return [
    vigilHandbookOption,
    ...secondaryHandbookOptions,
  ];
}

export function buildGlobalTargetOptions(
  ctx: Pick<WorkbenchPathContext, 'homeDir' | 'pathOpts'>,
  params: {
    readonly id: string;
    readonly title: string;
    readonly body: string;
    readonly canonicalTopic?: string;
    readonly topic: HandbookRuleTopic;
    readonly recommendedTarget?: ExportTarget;
    readonly allowAutoDeliveryContracts?: boolean;
    readonly onBroadRegexDowngrade?: (reason: string) => void;
  },
): AssetTargetOption[] {
  const cleanTitle = cleanRuleTitle(params.title);
  const cleanBody = params.body.trim().replace(/^-\s+/u, '');
  const handbookDraft = `### ${cleanTitle}\n- ${cleanBody}`;
  const vigilGlobalPath = join(
    vigilHandbookRulesDir(ctx.pathOpts),
    `${params.topic}.md`,
  );

  const vigilHandbookOption: AssetTargetOption = {
    id: 'vigil:handbook:global',
    label: 'Vigil 托管手册（全局渐进披露 · 可卸载）',
    exportKind: 'l1_rule',
    targetPath: vigilGlobalPath,
    displayTargetPath: formatDisplayPath(vigilGlobalPath, ctx.homeDir),
    writeMode: 'append',
    draftContent: handbookDraft,
    previewDiff: buildPreviewDiff(handbookDraft),
    canWrite: true,
  };

  const rawCompiledEnvelope = compilePolicyDraftForCandidate(
    {
      id: params.id,
      title: params.title,
      body: params.body,
      ...(params.canonicalTopic === undefined ? {} : { canonicalTopic: params.canonicalTopic }),
      ...(params.recommendedTarget === undefined
        ? {}
        : { recommendedTarget: params.recommendedTarget }),
    },
    { allowAutoDeliveryContracts: params.allowAutoDeliveryContracts === true },
  );
  const broadCheck =
    rawCompiledEnvelope?.kind === 'commandGuard'
      ? isForbiddenBroadRegex(rawCompiledEnvelope.rule.pattern)
      : { forbidden: false };
  if (broadCheck.forbidden && broadCheck.reason !== undefined) {
    params.onBroadRegexDowngrade?.(broadCheck.reason);
  }
  const compiledEnvelope = broadCheck.forbidden ? undefined : rawCompiledEnvelope;
  if (compiledEnvelope === undefined) {
    return [vigilHandbookOption];
  }

  const policyDraft = JSON.stringify(
    {
      kind: compiledEnvelope.kind,
      rule: compiledEnvelope.rule,
      examples: compiledEnvelope.examples,
    },
    null,
    2,
  );
  const policyPreview = buildPolicyPreviewDiff(compiledEnvelope);
  const policyPath = join(ctx.homeDir, '.agentpulse', 'rules.json');
  const policyOption: AssetTargetOption = {
    id: 'global:policy',
    label: '硬门禁 · rules.json',
    exportKind: 'l3_hook',
    targetPath: policyPath,
    displayTargetPath: '~/.agentpulse/rules.json',
    writeMode: 'append',
    draftContent: policyDraft,
    previewDiff: policyPreview,
    canWrite: true,
  };

  return [policyOption, vigilHandbookOption];
}

export function collectExistingRulesExcerpt(
  ctx: Pick<WorkbenchPathContext, 'homeDir' | 'configPath' | 'pathOpts'>,
  candidate: AssetCandidate,
  fileCache: Map<string, string | null>,
): string {
  const files: string[] = [];
  if (candidate.projectCwd !== undefined) {
    files.push(
      join(candidate.projectCwd, 'AGENTS.md'),
      join(candidate.projectCwd, 'CLAUDE.md'),
      vigilProjectHandbookPath(candidate.projectCwd, ctx.pathOpts),
      vigilProjectPolicyPath(candidate.projectCwd, ctx.pathOpts),
      join(candidate.projectCwd, '.agentpulse', 'rules.json'),
    );
    const config = loadSmartFlowConfig(ctx.configPath);
    const matchedRulebook = findMatchingRulebook(ctx.homeDir, candidate.projectCwd, config);
    if (matchedRulebook !== undefined) {
      const skillDir = expandHomePath(matchedRulebook.skillDir, ctx.homeDir);
      if (existsSync(skillDir)) {
        files.push(join(skillDir, 'SKILL.md'));
        collectMarkdownFilesRecursive(join(skillDir, 'rules'), files);
      }
    }
  }

  collectMarkdownFilesRecursive(vigilHandbookRulesDir(ctx.pathOpts), files);
  files.push(
    join(ctx.homeDir, '.agentpulse', 'rules.json'),
    join(ctx.homeDir, '.pi', 'agent', 'AGENTS.md'),
    join(ctx.homeDir, '.claude', 'CLAUDE.md'),
    join(ctx.homeDir, '.gemini', 'config', 'AGENTS.md'),
  );

  const seen = new Set<string>();
  const blocks: string[] = [];
  let usedChars = 0;

  for (const filePath of files) {
    const resolved = resolve(filePath);
    if (seen.has(resolved)) {
      continue;
    }
    seen.add(resolved);

    const content = readTargetFileCached(resolved, fileCache);
    if (content === null) {
      continue;
    }
    const trimmed = content.trim();
    if (trimmed.length === 0) {
      continue;
    }

    const header = `### ${formatDisplayPath(resolved, ctx.homeDir)}\n`;
    const remaining = MAX_REVIEW_EXCERPT_CHARS - usedChars;
    if (remaining <= header.length + 24) {
      break;
    }

    const maxBodyChars = Math.min(MAX_REVIEW_FILE_EXCERPT_CHARS, remaining - header.length);
    const body = clipText(trimmed, maxBodyChars);
    const block = `${header}${body}`;
    blocks.push(block);
    usedChars += block.length + 2;
  }

  return blocks.join('\n\n').slice(0, MAX_REVIEW_EXCERPT_CHARS);
}

export function loadRecentDismissedHints(dbPath: string): string[] {
  const db = openReadOnlyDb(dbPath);
  if (db === undefined) {
    return [];
  }
  try {
    if (!tableExists(db, 'assets')) {
      return [];
    }
    const cols = getTableColumns(db, 'assets');
    if (!cols.has('dismiss_reason')) {
      return [];
    }
    const rows = db
      .prepare(
        `SELECT title, dismiss_reason
         FROM assets
         WHERE status IN ('dismissed', 'archived')
           AND dismiss_reason IS NOT NULL
           AND TRIM(dismiss_reason) != ''
           AND dismiss_reason NOT IN ('uninstalled', 'disabled_by_user', 'upgraded_to_l3', 'external_deleted', 'disk_carrier_missing')
         ORDER BY COALESCE(adopted_at, created_at) DESC
         LIMIT ?`,
      )
      .all(MAX_RECENT_DISMISSED_HINTS) as readonly {
      readonly title?: unknown;
      readonly dismiss_reason?: unknown;
    }[];

    const hints: string[] = [];
    for (const row of rows) {
      const title = asNonEmptyString(row.title);
      const reason = asNonEmptyString(row.dismiss_reason);
      if (title !== undefined && reason !== undefined) {
        hints.push(`[${reason}] ${clipText(collapseWs(title), 100)}`);
      }
    }
    return hints;
  } catch {
    return [];
  } finally {
    try {
      db.close();
    } catch {
      // Ignore close errors
    }
  }
}
