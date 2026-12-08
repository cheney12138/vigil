import { isNoiseFilePath } from './code-change-analyzer.js';
import { buildWaveHandoffSummary } from './conflict-and-handoff.js';
import {
  buildCrossStackUncoveredReceipt,
  detectFileTechStack,
  isExemptDocOrConfigPath,
} from './quality-guard.js';
import type {
  FileChangeSummary,
  GitFileDelta,
  TechStack,
  WorkWave,
  WorkspaceGitInput,
  WorkspaceGitSummary,
  WorkspaceGroundTruth,
} from './types.js';

// ============================================================================
// Pure Git Ground-Truth Reconciler (0-Token, Zero Node I/O, Deterministic)
// ============================================================================

function normalizeRelPath(rawPath: string, workspaceCwd?: string): string {
  const trimmed = rawPath.trim();
  if (trimmed.length === 0) {
    return '';
  }
  let norm = trimmed
    .replace(/\\/gu, '/')
    .replace(/\/+/gu, '/')
    .replace(/\/+$/u, '')
    .replace(/^(?:\.\/)+/u, '');
  if (norm.length === 0 || norm === '.') {
    return '';
  }
  if (workspaceCwd !== undefined) {
    const normCwd = workspaceCwd
      .trim()
      .replace(/\\/gu, '/')
      .replace(/\/+/gu, '/')
      .replace(/\/+$/u, '');
    if (normCwd.length > 0) {
      if (norm === normCwd) {
        return '.';
      }
      const prefix = normCwd === '/' ? '/' : `${normCwd}/`;
      if (norm.startsWith(prefix)) {
        norm = norm.slice(prefix.length).replace(/^(?:\.\/)+/u, '');
      }
    }
  }
  return norm;
}

function basenameOf(filePath: string): string {
  const norm = filePath.trim().replace(/\\/gu, '/').replace(/\/+$/u, '');
  const idx = norm.lastIndexOf('/');
  const tail = idx >= 0 ? norm.slice(idx + 1) : norm;
  return tail.length > 0 ? tail : norm;
}

function formatTopDiscoveredNames(paths: readonly string[], limit = 3): string {
  const names: string[] = [];
  for (const filePath of paths) {
    const name = basenameOf(filePath);
    if (name.length > 0 && !names.includes(name)) {
      names.push(name);
    }
  }
  if (names.length === 0) {
    return '源码文件';
  }
  if (names.length <= limit) {
    return names.join('、');
  }
  return `${names.slice(0, limit).join('、')} 等 ${names.length} 个文件`;
}

function extractFileDeltas(truth: WorkspaceGroundTruth): GitFileDelta[] {
  if (!truth.isGitRepo) {
    return [];
  }
  const byPath = new Map<string, GitFileDelta>();
  if (truth.fileDeltas !== undefined) {
    for (const delta of truth.fileDeltas) {
      const path = normalizeRelPath(delta.path, truth.cwd);
      if (path.length === 0 || path === '.') {
        continue;
      }
      byPath.set(path, {
        path,
        status: delta.status,
        addedLines: Math.max(0, delta.addedLines),
        removedLines: Math.max(0, delta.removedLines),
      });
    }
    return [...byPath.values()];
  }

  for (const filePath of truth.modifiedFiles) {
    const path = normalizeRelPath(filePath, truth.cwd);
    if (path.length === 0 || path === '.' || byPath.has(path)) {
      continue;
    }
    byPath.set(path, {
      path,
      status: 'modified',
      addedLines: 0,
      removedLines: 0,
    });
  }
  for (const filePath of truth.untrackedFiles) {
    const path = normalizeRelPath(filePath, truth.cwd);
    if (path.length === 0 || path === '.' || byPath.has(path)) {
      continue;
    }
    byPath.set(path, {
      path,
      status: 'untracked',
      addedLines: 0,
      removedLines: 0,
    });
  }
  return [...byPath.values()];
}

/**
 * Computes file deltas introduced or expanded between `baseline` and `latest`.
 * When `headCommit` changed (or baseline was not a Git repo), returns all `latest` deltas.
 */
export function diffGitGroundTruth(
  baseline: WorkspaceGroundTruth,
  latest: WorkspaceGroundTruth,
): GitFileDelta[] {
  if (!latest.isGitRepo) {
    return [];
  }
  const latestDeltas = extractFileDeltas(latest);
  if (!baseline.isGitRepo || baseline.headCommit !== latest.headCommit) {
    return latestDeltas;
  }

  const baseDeltas = extractFileDeltas(baseline);
  const baseByPath = new Map<string, GitFileDelta>();
  for (const delta of baseDeltas) {
    baseByPath.set(delta.path, delta);
  }

  const diff: GitFileDelta[] = [];
  for (const entry of latestDeltas) {
    const base = baseByPath.get(entry.path);
    if (base === undefined || base.status !== entry.status) {
      diff.push(entry);
      continue;
    }
    if (entry.addedLines === base.addedLines && entry.removedLines === base.removedLines) {
      continue;
    }
    if (entry.addedLines >= base.addedLines && entry.removedLines >= base.removedLines) {
      diff.push({
        path: entry.path,
        status: entry.status,
        addedLines: entry.addedLines - base.addedLines,
        removedLines: entry.removedLines - base.removedLines,
      });
      continue;
    }
    diff.push(entry);
  }
  return diff;
}

/**
 * Builds a concise read-only Git worktree digest for `WorkspaceSummary`.
 */
export function buildWorkspaceGitSummary(
  latest: WorkspaceGroundTruth | undefined,
): WorkspaceGitSummary | undefined {
  if (latest === undefined || !latest.isGitRepo) {
    return undefined;
  }

  const dirtyFiles = new Set<string>();
  const untrackedFiles = new Set<string>();
  let totalAddedLines = 0;
  let totalRemovedLines = 0;

  for (const delta of latest.fileDeltas ?? []) {
    const norm = normalizeRelPath(delta.path, latest.cwd);
    if (norm.length === 0 || norm === '.' || isNoiseFilePath(norm)) {
      continue;
    }
    dirtyFiles.add(norm);
    if (delta.status === 'untracked') {
      untrackedFiles.add(norm);
    }
    totalAddedLines += Math.max(0, delta.addedLines);
    totalRemovedLines += Math.max(0, delta.removedLines);
  }

  for (const filePath of latest.modifiedFiles) {
    const norm = normalizeRelPath(filePath, latest.cwd);
    if (norm.length > 0 && norm !== '.' && !isNoiseFilePath(norm)) {
      dirtyFiles.add(norm);
    }
  }
  for (const filePath of latest.untrackedFiles) {
    const norm = normalizeRelPath(filePath, latest.cwd);
    if (norm.length > 0 && norm !== '.' && !isNoiseFilePath(norm)) {
      dirtyFiles.add(norm);
      untrackedFiles.add(norm);
    }
  }

  const branch = latest.branch?.trim();
  return {
    ...(branch !== undefined && branch.length > 0 ? { branch } : {}),
    dirtyFileCount: dirtyFiles.size,
    untrackedCount: untrackedFiles.size,
    totalAddedLines,
    totalRemovedLines,
    capturedAt: latest.capturedAt,
  };
}

function buildBasenameCounts(deltas: readonly GitFileDelta[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const delta of deltas) {
    const base = basenameOf(delta.path);
    counts.set(base, (counts.get(base) ?? 0) + 1);
  }
  return counts;
}

function matchDeltaForPath(
  rawPath: string,
  workspaceCwd: string,
  latestDeltas: readonly GitFileDelta[],
  byExactPath: ReadonlyMap<string, GitFileDelta>,
  basenameCounts: ReadonlyMap<string, number>,
): GitFileDelta | undefined {
  const rel = normalizeRelPath(rawPath, workspaceCwd);
  if (rel.length === 0 || rel === '.') {
    return undefined;
  }

  const exact = byExactPath.get(rel);
  if (exact !== undefined) {
    return exact;
  }

  if (rel.includes('/')) {
    const suffixMatches = latestDeltas.filter(
      (delta) =>
        delta.path.includes('/') &&
        (delta.path.endsWith(`/${rel}`) || rel.endsWith(`/${delta.path}`)),
    );
    if (suffixMatches.length === 1) {
      return suffixMatches[0];
    }
  }

  const base = basenameOf(rel);
  if (basenameCounts.get(base) === 1) {
    return latestDeltas.find((delta) => basenameOf(delta.path) === base);
  }

  return undefined;
}

function pathsMatchInWave(
  leftPath: string,
  rightRelPath: string,
  workspaceCwd: string,
  basenameCounts: ReadonlyMap<string, number>,
): boolean {
  const leftRel = normalizeRelPath(leftPath, workspaceCwd);
  if (leftRel.length === 0 || leftRel === '.') {
    return false;
  }
  if (leftRel === rightRelPath) {
    return true;
  }
  if (
    leftRel.includes('/') &&
    rightRelPath.includes('/') &&
    (rightRelPath.endsWith(`/${leftRel}`) || leftRel.endsWith(`/${rightRelPath}`))
  ) {
    return true;
  }
  const base = basenameOf(rightRelPath);
  return basenameOf(leftRel) === base && basenameCounts.get(base) === 1;
}

/**
 * Reconciles the latest WorkWave against read-only Git worktree truth:
 *  1. Hydrates `0/0` truncated `codeChanges` line deltas from `latest.fileDeltas`.
 *  2. Discovers unlogged source edits (e.g. bash redirects/scripts) ONLY when
 *     `baseline` matches this wave via `baselineWaveKey`.
 *  3. Updates `deliveryReceipt`, `evidenceLevel`, `health`, and `handoffSummary`
 *     (including cross-stack downgrade when Git reveals an unverified stack).
 */
export function reconcileWaveWithGitTruth(
  wave: WorkWave,
  gitInput: WorkspaceGitInput,
  workspaceCwd: string,
): WorkWave {
  if (!gitInput.latest.isGitRepo) {
    return wave;
  }

  const latestDeltas = extractFileDeltas(gitInput.latest);
  const byExactPath = new Map<string, GitFileDelta>();
  for (const delta of latestDeltas) {
    byExactPath.set(delta.path, delta);
  }
  const basenameCounts = buildBasenameCounts(latestDeltas);

  const existingChanges = wave.codeChanges ?? [];
  const nextCodeChanges: FileChangeSummary[] = [];
  const matchedDeltaPaths = new Set<string>();
  let hydratedAny = false;

  for (const change of existingChanges) {
    const matched = matchDeltaForPath(
      change.path,
      workspaceCwd,
      latestDeltas,
      byExactPath,
      basenameCounts,
    );
    if (matched !== undefined) {
      matchedDeltaPaths.add(matched.path);
      if (
        change.addedLines === 0 &&
        change.removedLines === 0 &&
        (matched.addedLines > 0 || matched.removedLines > 0)
      ) {
        hydratedAny = true;
        nextCodeChanges.push({
          ...change,
          addedLines: matched.addedLines,
          removedLines: matched.removedLines,
          fromGit: true,
        });
        continue;
      }
    }
    nextCodeChanges.push(change);
  }

  const baselineMatchesWave =
    gitInput.baseline !== undefined &&
    gitInput.baselineWaveKey !== undefined &&
    (gitInput.baselineWaveKey === wave.id ||
      (wave.primaryTurnId !== undefined && gitInput.baselineWaveKey === wave.primaryTurnId));

  const discoveredFiles: string[] = [];
  const nextTouchedFiles = [...wave.touchedFiles];
  const existingTouchedNorm = new Set(
    nextTouchedFiles.map((filePath) => normalizeRelPath(filePath, workspaceCwd)),
  );

  if (baselineMatchesWave && gitInput.baseline !== undefined) {
    const deltaSinceBaseline = diffGitGroundTruth(gitInput.baseline, gitInput.latest);
    for (const entry of deltaSinceBaseline) {
      if (isNoiseFilePath(entry.path) || isExemptDocOrConfigPath(entry.path)) {
        continue;
      }
      if (matchedDeltaPaths.has(entry.path)) {
        continue;
      }
      const alreadyInChanges = nextCodeChanges.some((change) =>
        pathsMatchInWave(change.path, entry.path, workspaceCwd, basenameCounts),
      );
      if (alreadyInChanges) {
        continue;
      }
      discoveredFiles.push(entry.path);
      nextCodeChanges.push({
        path: entry.path,
        addedLines: entry.addedLines,
        removedLines: entry.removedLines,
        symbols: [],
        editCount: 1,
        fromGit: true,
      });
      if (!existingTouchedNorm.has(entry.path)) {
        existingTouchedNorm.add(entry.path);
        nextTouchedFiles.push(entry.path);
      }
    }
  }

  const discoveredAny = discoveredFiles.length > 0;
  const confirmedByGit = matchedDeltaPaths.size > 0;
  if (!hydratedAny && !discoveredAny && !confirmedByGit) {
    return wave;
  }

  let nextReceipt = wave.deliveryReceipt;
  if (!discoveredAny) {
    if (nextReceipt !== undefined && nextReceipt.verdict !== 'read_only') {
      nextReceipt = { ...nextReceipt, gitReconciled: true };
    } else if (!hydratedAny) {
      return wave;
    }
  } else {
    const codeChangeSourceCount = nextCodeChanges.filter(
      (change) => !isExemptDocOrConfigPath(change.path),
    ).length;
    const origSourceCount = existingChanges.filter(
      (change) => !isExemptDocOrConfigPath(change.path),
    ).length;
    const priorCount = wave.deliveryReceipt?.mutatedSourceFiles ?? 0;
    const mutatedSourceFiles =
      codeChangeSourceCount + Math.max(0, priorCount - origSourceCount);

    if (nextReceipt === undefined || nextReceipt.verdict === 'read_only') {
      const topDiscovered = formatTopDiscoveredNames(discoveredFiles, 3);
      nextReceipt = {
        verdict: 'unverified_mutation',
        summary: `改 ${mutatedSourceFiles} 文件 · Git 检测到源码改动但未跑编译/测试`,
        mutatedSourceFiles,
        followUpPrompt: `Git 工作区检测到 ${topDiscovered} 有未经校验的源码改动，请补跑对应编译或测试确认无回归后再交付。`,
        gitReconciled: true,
      };
    } else if (nextReceipt.verdict === 'verified_pass') {
      const verifiedStacks = nextReceipt.verifiedStacks;
      const uncoveredStacks: TechStack[] = [];
      const uncoveredFiles: string[] = [];
      if (verifiedStacks !== undefined && !verifiedStacks.includes('all')) {
        for (const filePath of discoveredFiles) {
          const stack = detectFileTechStack(filePath);
          if (stack !== undefined && !verifiedStacks.includes(stack)) {
            if (!uncoveredStacks.includes(stack)) {
              uncoveredStacks.push(stack);
            }
            if (!uncoveredFiles.includes(filePath)) {
              uncoveredFiles.push(filePath);
            }
          }
        }
      }

      if (uncoveredStacks.length > 0) {
        nextReceipt = buildCrossStackUncoveredReceipt(
          mutatedSourceFiles,
          uncoveredStacks,
          uncoveredFiles,
          true,
          verifiedStacks,
        );
      } else {
        const updatedSummary = /^改 \d+ 文件/u.test(nextReceipt.summary)
          ? nextReceipt.summary.replace(/^改 \d+ 文件/u, `改 ${mutatedSourceFiles} 文件`)
          : nextReceipt.summary;
        nextReceipt = {
          ...nextReceipt,
          mutatedSourceFiles,
          summary: updatedSummary,
          gitReconciled: true,
        };
      }
    } else {
      const updatedSummary = /^改 \d+ 文件/u.test(nextReceipt.summary)
        ? nextReceipt.summary.replace(/^改 \d+ 文件/u, `改 ${mutatedSourceFiles} 文件`)
        : nextReceipt.summary;
      nextReceipt = {
        ...nextReceipt,
        mutatedSourceFiles,
        summary: updatedSummary,
        gitReconciled: true,
      };
    }
  }

  const nextEvidenceLevel =
    nextReceipt?.verdict === 'unverified_mutation' && wave.evidenceLevel !== 'failing_loop'
      ? 'unverified_mutation'
      : wave.evidenceLevel;
  const nextHealth =
    !wave.isRunning && nextReceipt?.verdict === 'unverified_mutation'
      ? 'watch'
      : wave.health;

  const updatedWave: WorkWave = {
    ...wave,
    health: nextHealth,
    evidenceLevel: nextEvidenceLevel,
    touchedFiles: nextTouchedFiles,
    ...(nextCodeChanges.length === 0 ? {} : { codeChanges: nextCodeChanges }),
    ...(nextReceipt === undefined ? {} : { deliveryReceipt: nextReceipt }),
  };

  if (!updatedWave.isRunning) {
    const trimmedCwd = workspaceCwd.trim();
    const handoffSummary = buildWaveHandoffSummary(
      updatedWave,
      trimmedCwd.length > 0 ? { workspaceCwd: trimmedCwd } : undefined,
    );
    if (handoffSummary !== undefined) {
      return { ...updatedWave, handoffSummary };
    }
  }

  return updatedWave;
}
