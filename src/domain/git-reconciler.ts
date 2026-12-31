import { isNoiseFilePath } from './code-change-analyzer.js';
import { buildWaveHandoffSummary } from './conflict-and-handoff.js';
import { classifyFilePath } from './file-classifier.js';
import { buildCrossStackUncoveredReceipt } from './quality-guard.js';
import type {
  DeliveryVerificationScope,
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

export interface CommandRepoReference {
  readonly repoDir: string;
  readonly hasWriteCommand: boolean;
}

export interface ReconcileWaveGitOptions {
  readonly externalRepoRoot?: string;
  readonly hasWriteCommandInRepo?: boolean;
  readonly commandMentionedBasenames?: ReadonlySet<string>;
}

const MAX_COMMAND_REFERENCED_REPOS = 8;
const MAX_POST_RESTART_EXTERNAL_DIRTY_FILES = 20;

const EXCLUDED_REPO_PREFIXES: readonly string[] = [
  '/tmp',
  '/var',
  '/dev',
  '/etc',
  '/usr',
  '/System',
  '/Library',
];

const INTERNAL_DOTDIR_SEGMENT_RE = /(?:^|\/)\.(?:agentpulse|claude|codex)(?:\/|$)/u;

const SHELL_MUTATION_CMD_RE =
  /(?:^|[\s|&(])(?:python3?|node|ruby)\b|\bperl\s+(?:-[^\s]*i|--in-place)\b|\bsed\s+(?:-[^\s]*i|--in-place)\b|\btee\s+|\bapply_patch\b|\bpatch\s+|\b(?:cp|mv|rm)\s+|\bgit\s+(?:-[^\s]+\s+)*(?:add|commit|rm|mv|apply|cherry-pick|merge|rebase)\b/u;

const GIT_WRITE_SUBCOMMAND_RE =
  /^(?:add|commit|rm|mv|apply|cherry-pick|merge|rebase)\b/u;

const COMMAND_BASENAME_RE =
  /[\w.-]+\.(?:java|kt|ts|tsx|js|jsx|mjs|cjs|swift|py|go|rs|rb|php|cs|c|cc|cpp|h|hpp|json|yaml|yml|toml|xml|md|css|scss|less|html|svg|sql|sh|proto|thrift)\b/giu;

function normalizeAbsDir(rawPath: string): string {
  const trimmed = rawPath.trim();
  if (trimmed.length === 0) {
    return '';
  }
  const norm = trimmed
    .replace(/\\/gu, '/')
    .replace(/\/+/gu, '/')
    .replace(/\/+$/u, '');
  if (norm.length === 0) {
    return '/';
  }
  return norm;
}

function isValidExternalRepoDir(rawDir: string): string | undefined {
  const norm = normalizeAbsDir(rawDir);
  if (!norm.startsWith('/') || norm === '/') {
    return undefined;
  }
  if (/[$`*?\r\n\0]/u.test(norm)) {
    return undefined;
  }
  for (const prefix of EXCLUDED_REPO_PREFIXES) {
    if (norm === prefix || norm.startsWith(`${prefix}/`)) {
      return undefined;
    }
  }
  if (INTERNAL_DOTDIR_SEGMENT_RE.test(norm)) {
    return undefined;
  }
  return norm;
}

function unquoteShellToken(rawToken: string): string {
  const trimmed = rawToken.trim();
  if (trimmed.length >= 2) {
    const first = trimmed[0];
    const last = trimmed[trimmed.length - 1];
    if (first === "'" && last === "'") {
      return trimmed.slice(1, -1);
    }
    if (first === '"' && last === '"') {
      return trimmed.slice(1, -1).replace(/\\(["\\$`])/gu, '$1');
    }
  }
  return trimmed.replace(/\\([ ])/gu, '$1');
}

function readShellTokenAt(input: string, startIndex: number): { value: string; nextIndex: number } | undefined {
  let i = startIndex;
  while (i < input.length && (input[i] === ' ' || input[i] === '\t')) {
    i += 1;
  }
  if (i >= input.length) {
    return undefined;
  }
  const quote = input[i];
  if (quote === "'" || quote === '"') {
    i += 1;
    let buf = '';
    while (i < input.length) {
      const ch = input[i]!;
      if (quote === '"' && ch === '\\' && i + 1 < input.length) {
        buf += ch + input[i + 1]!;
        i += 2;
        continue;
      }
      if (ch === quote) {
        return { value: unquoteShellToken(`${quote}${buf}${quote}`), nextIndex: i + 1 };
      }
      buf += ch;
      i += 1;
    }
    return undefined;
  }
  let buf = '';
  while (i < input.length) {
    const ch = input[i]!;
    if (ch === '\\' && i + 1 < input.length) {
      buf += ch + input[i + 1]!;
      i += 2;
      continue;
    }
    if (ch === ' ' || ch === '\t' || ch === ';' || ch === '&' || ch === '|' || ch === '\n' || ch === '\r') {
      break;
    }
    buf += ch;
    i += 1;
  }
  if (buf.length === 0) {
    return undefined;
  }
  return { value: unquoteShellToken(buf), nextIndex: i };
}

function collectHeredocDelimiters(line: string): string[] {
  const delimiters: string[] = [];
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i]!;
    if (ch === '\\' && !inSingle && i + 1 < line.length) {
      i += 1;
      continue;
    }
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
      continue;
    }
    if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
      continue;
    }
    if (inSingle || inDouble) {
      continue;
    }
    if (ch === '<' && line[i + 1] === '<' && line[i + 2] !== '<') {
      let pos = i + 2;
      if (line[pos] === '-') {
        pos += 1;
      }
      const token = readShellTokenAt(line, pos);
      if (token !== undefined && token.value.length > 0) {
        delimiters.push(token.value);
        i = token.nextIndex - 1;
      }
    }
  }
  return delimiters;
}

function splitShellLineIntoSegments(line: string): string[] {
  const segments: string[] = [];
  let current = '';
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i]!;
    if (ch === '\\' && !inSingle && i + 1 < line.length) {
      current += ch + line[i + 1]!;
      i += 1;
      continue;
    }
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
      current += ch;
      continue;
    }
    if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
      current += ch;
      continue;
    }
    if (!inSingle && !inDouble) {
      if (ch === ';') {
        const trimmed = current.trim();
        if (trimmed.length > 0) {
          segments.push(trimmed);
        }
        current = '';
        continue;
      }
      if ((ch === '&' && line[i + 1] === '&') || (ch === '|' && line[i + 1] === '|')) {
        const trimmed = current.trim();
        if (trimmed.length > 0) {
          segments.push(trimmed);
        }
        current = '';
        i += 1;
        continue;
      }
    }
    current += ch;
  }
  const tail = current.trim();
  if (tail.length > 0) {
    segments.push(tail);
  }
  return segments;
}

function splitCommandIntoSegments(command: string): string[] {
  const lines = command.split(/\r?\n/u);
  const segments: string[] = [];
  const pendingHeredocs: string[] = [];
  for (const line of lines) {
    if (pendingHeredocs.length > 0) {
      const targetDelim = pendingHeredocs[0]!;
      const trimmed = line.trim();
      if (trimmed === targetDelim) {
        pendingHeredocs.shift();
      } else if (
        trimmed.startsWith(`${targetDelim} &&`) ||
        trimmed.startsWith(`${targetDelim} ||`) ||
        trimmed.startsWith(`${targetDelim};`)
      ) {
        pendingHeredocs.shift();
        const rest = trimmed.slice(targetDelim.length).trim();
        if (rest.length > 0) {
          segments.push(...splitShellLineIntoSegments(rest));
        }
      }
      continue;
    }
    const delims = collectHeredocDelimiters(line);
    if (delims.length > 0) {
      pendingHeredocs.push(...delims);
    }
    segments.push(...splitShellLineIntoSegments(line));
  }
  return segments;
}

function hasUnquotedFileRedirect(segment: string): boolean {
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < segment.length; i += 1) {
    const ch = segment[i]!;
    if (ch === '\\' && !inSingle && i + 1 < segment.length) {
      i += 1;
      continue;
    }
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
      continue;
    }
    if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
      continue;
    }
    if (inSingle || inDouble) {
      continue;
    }
    if (ch !== '>') {
      continue;
    }
    const prev = i > 0 ? segment[i - 1] : '';
    const next = i + 1 < segment.length ? segment[i + 1] : '';
    // Ignore arrows, comparisons, fd duplications (2>&1), and <>
    if (prev === '-' || prev === '=' || prev === '<' || next === '=' || next === '&') {
      continue;
    }
    let pos = i + 1;
    if (segment[pos] === '>') {
      pos += 1;
    }
    const target = readShellTokenAt(segment, pos);
    if (target === undefined) {
      continue;
    }
    if (target.value === '/dev/null' || target.value.startsWith('&')) {
      i = target.nextIndex - 1;
      continue;
    }
    return true;
  }
  return false;
}

function segmentHasWriteCommand(segment: string): boolean {
  // Strip quoted strings before testing command mutation keywords so echo "python3" doesn't false-trigger.
  let unquoted = '';
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < segment.length; i += 1) {
    const ch = segment[i]!;
    if (ch === '\\' && !inSingle && i + 1 < segment.length) {
      unquoted += '  ';
      i += 1;
      continue;
    }
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
      unquoted += ' ';
      continue;
    }
    if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
      unquoted += ' ';
      continue;
    }
    unquoted += inSingle || inDouble ? ' ' : ch;
  }
  return SHELL_MUTATION_CMD_RE.test(unquoted) || hasUnquotedFileRedirect(segment);
}

function extractCdTarget(segment: string): string | undefined {
  const match = /^\s*cd(?:\s+(?:-[PL]|--))*\s+/u.exec(segment);
  if (match === null) {
    return undefined;
  }
  const token = readShellTokenAt(segment, match[0].length);
  if (token === undefined) {
    return undefined;
  }
  return isValidExternalRepoDir(token.value);
}

function extractGitDashCTargets(segment: string): Array<{ repoDir: string; isWrite: boolean }> {
  const results: Array<{ repoDir: string; isWrite: boolean }> = [];
  const gitRe = /(?:^|[\s|&(])git\s+-C\s+/gu;
  let match: RegExpExecArray | null;
  while ((match = gitRe.exec(segment)) !== null) {
    const token = readShellTokenAt(segment, match.index + match[0].length);
    if (token === undefined) {
      continue;
    }
    const repoDir = isValidExternalRepoDir(token.value);
    if (repoDir === undefined) {
      continue;
    }
    const rest = segment.slice(token.nextIndex).trimStart();
    const isWrite = GIT_WRITE_SUBCOMMAND_RE.test(rest) || segmentHasWriteCommand(rest);
    results.push({ repoDir, isWrite });
  }
  return results;
}

/**
 * Extracts local absolute repository paths referenced by shell commands via
 * `cd <abs_path>` or `git -C <abs_path>`, together with whether any shell
 * mutation command targeted each repository.
 */
export function extractCommandReferencedRepos(
  commands: readonly string[],
): CommandRepoReference[] {
  const byRepo = new Map<string, boolean>();
  const recordRepo = (repoDir: string, hasWrite: boolean): void => {
    const prev = byRepo.get(repoDir);
    if (prev === undefined) {
      if (byRepo.size >= MAX_COMMAND_REFERENCED_REPOS) {
        return;
      }
      byRepo.set(repoDir, hasWrite);
    } else if (hasWrite && !prev) {
      byRepo.set(repoDir, true);
    }
  };

  for (const command of commands) {
    if (command.trim().length === 0) {
      continue;
    }
    const segments = splitCommandIntoSegments(command);
    let currentCdDir: string | undefined;
    for (const segment of segments) {
      const cdDir = extractCdTarget(segment);
      if (cdDir !== undefined) {
        currentCdDir = cdDir;
        recordRepo(cdDir, false);
        continue;
      }
      const gitTargets = extractGitDashCTargets(segment);
      if (gitTargets.length > 0) {
        for (const target of gitTargets) {
          recordRepo(target.repoDir, target.isWrite);
        }
        continue;
      }
      if (currentCdDir !== undefined && segmentHasWriteCommand(segment)) {
        recordRepo(currentCdDir, true);
      }
    }
  }

  return [...byRepo.entries()].map(([repoDir, hasWriteCommand]) => ({
    repoDir,
    hasWriteCommand,
  }));
}

/**
 * Scans shell commands (including heredoc bodies) for explicit source/doc/asset
 * basenames (e.g. `DacheEntranceService.java`, `TrainInfoComp.tsx`, `taxi_icon.svg`).
 */
export function extractCommandMentionedBasenames(commands: readonly string[]): Set<string> {
  const names = new Set<string>();
  for (const command of commands) {
    if (command.length === 0) {
      continue;
    }
    COMMAND_BASENAME_RE.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = COMMAND_BASENAME_RE.exec(command)) !== null) {
      const raw = match[0];
      if (raw.startsWith('..')) {
        continue;
      }
      const dotIdx = raw.lastIndexOf('.');
      const stem = dotIdx > 0 ? raw.slice(0, dotIdx) : raw;
      if (!/[A-Za-z0-9_]/u.test(stem)) {
        continue;
      }
      names.add(raw);
    }
  }
  return names;
}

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
 * When baseline was not a Git repo, returns all `latest` deltas.
 * When `headCommit` changed, returns tracked `latest` deltas (since `git diff HEAD`
 * is relative to HEAD) while still excluding/diffing pre-existing `untracked` files
 * (since untracked files are independent of HEAD).
 */
export function diffGitGroundTruth(
  baseline: WorkspaceGroundTruth,
  latest: WorkspaceGroundTruth,
): GitFileDelta[] {
  if (!latest.isGitRepo) {
    return [];
  }
  const latestDeltas = extractFileDeltas(latest);
  if (!baseline.isGitRepo) {
    return latestDeltas;
  }

  const baseDeltas = extractFileDeltas(baseline);
  const baseByPath = new Map<string, GitFileDelta>();
  for (const delta of baseDeltas) {
    baseByPath.set(delta.path, delta);
  }

  if (baseline.headCommit !== latest.headCommit) {
    const diff: GitFileDelta[] = [];
    for (const entry of latestDeltas) {
      if (entry.status === 'untracked') {
        const base = baseByPath.get(entry.path);
        if (base !== undefined && base.status === 'untracked') {
          if (entry.addedLines === base.addedLines && entry.removedLines === base.removedLines) {
            continue;
          }
          if (entry.addedLines >= base.addedLines && entry.removedLines >= base.removedLines) {
            diff.push({
              path: entry.path,
              status: 'untracked',
              addedLines: entry.addedLines - base.addedLines,
              removedLines: entry.removedLines - base.removedLines,
            });
            continue;
          }
        }
      }
      diff.push(entry);
    }
    return diff;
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
  externalRepoRoot?: string,
): GitFileDelta | undefined {
  if (externalRepoRoot !== undefined) {
    const normAbs = normalizeAbsDir(rawPath);
    const prefix = externalRepoRoot === '/' ? '/' : `${externalRepoRoot}/`;
    if (!normAbs.startsWith(prefix)) {
      return undefined;
    }
  }
  const matchRoot = externalRepoRoot ?? workspaceCwd;
  const rel = normalizeRelPath(rawPath, matchRoot);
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
  externalRepoRoot?: string,
): boolean {
  if (externalRepoRoot !== undefined) {
    const normAbs = normalizeAbsDir(leftPath);
    const prefix = externalRepoRoot === '/' ? '/' : `${externalRepoRoot}/`;
    if (!normAbs.startsWith(prefix)) {
      return false;
    }
  }
  const matchRoot = externalRepoRoot ?? workspaceCwd;
  const leftRel = normalizeRelPath(leftPath, matchRoot);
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

function collectUncoveredStacksForFiles(
  filePaths: readonly string[],
  verifiedStacks: readonly (TechStack | 'all')[],
): { readonly uncoveredStacks: TechStack[]; readonly uncoveredFiles: string[] } {
  const uncoveredStacks: TechStack[] = [];
  const uncoveredFiles: string[] = [];
  if (verifiedStacks.includes('all')) {
    return { uncoveredStacks, uncoveredFiles };
  }
  for (const filePath of filePaths) {
    const cls = classifyFilePath(filePath);
    const stack = cls.techStack ?? cls.inferredConfigStack;
    if (stack !== undefined && !verifiedStacks.includes(stack)) {
      if (!uncoveredStacks.includes(stack)) {
        uncoveredStacks.push(stack);
      }
      if (!uncoveredFiles.includes(filePath)) {
        uncoveredFiles.push(filePath);
      }
    }
  }
  return { uncoveredStacks, uncoveredFiles };
}

function selectPostRestartExternalDeltas(
  latestDeltas: readonly GitFileDelta[],
  mentionedBasenames: ReadonlySet<string> | undefined,
): GitFileDelta[] {
  const discoverable = latestDeltas.filter((entry) => classifyFilePath(entry.path).isGitDiscoverable);
  if (discoverable.length === 0) {
    return [];
  }
  if (discoverable.length <= MAX_POST_RESTART_EXTERNAL_DIRTY_FILES) {
    return discoverable;
  }
  if (mentionedBasenames !== undefined && mentionedBasenames.size > 0) {
    const lowered = new Set([...mentionedBasenames].map((name) => name.toLowerCase()));
    const matched = discoverable.filter((entry) => lowered.has(basenameOf(entry.path).toLowerCase()));
    if (matched.length > 0) {
      return matched;
    }
  }
  return [];
}

/**
 * Reconciles the latest WorkWave against read-only Git worktree truth:
 *  1. Hydrates `0/0` truncated `codeChanges` line deltas from `latest.fileDeltas`.
 *  2. Discovers unlogged source edits (e.g. bash redirects/scripts) ONLY when
 *     `baseline` matches this wave via `baselineWaveKey` (or, for external repos
 *     explicitly targeted by a write command after daemon restart, when `baseline`
 *     is undefined).
 *  3. Updates `deliveryReceipt`, `evidenceLevel`, `health`, and `handoffSummary`
 *     (including cross-stack downgrade when Git reveals an unverified stack).
 */
export function reconcileWaveWithGitTruth(
  wave: WorkWave,
  gitInput: WorkspaceGitInput,
  workspaceCwd: string,
  options?: ReconcileWaveGitOptions,
): WorkWave {
  if (!gitInput.latest.isGitRepo) {
    return wave;
  }

  const normalizedExternalRoot =
    options?.externalRepoRoot !== undefined ? normalizeAbsDir(options.externalRepoRoot) : undefined;
  const externalRoot =
    normalizedExternalRoot !== undefined &&
    normalizedExternalRoot.length > 0 &&
    normalizedExternalRoot.startsWith('/')
      ? normalizedExternalRoot
      : undefined;
  const emitPath = (relPath: string): string =>
    externalRoot === undefined
      ? relPath
      : externalRoot === '/'
        ? `/${relPath}`
        : `${externalRoot}/${relPath}`;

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
    const fileCategory = change.fileCategory ?? classifyFilePath(change.path).fileCategory;
    const matched = matchDeltaForPath(
      change.path,
      workspaceCwd,
      latestDeltas,
      byExactPath,
      basenameCounts,
      externalRoot,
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
          fileCategory,
        });
        continue;
      }
    }
    nextCodeChanges.push(change.fileCategory === undefined ? { ...change, fileCategory } : change);
  }

  const baselineMatchesWave =
    gitInput.baseline !== undefined &&
    gitInput.baselineWaveKey !== undefined &&
    (gitInput.baselineWaveKey === wave.id ||
      (wave.primaryTurnId !== undefined && gitInput.baselineWaveKey === wave.primaryTurnId));

  const postRestartExternalWriteDiscovery =
    externalRoot !== undefined &&
    options?.hasWriteCommandInRepo === true &&
    gitInput.baseline === undefined;

  const discoveredGateFiles: string[] = [];
  const discoveredNonCodeFiles: string[] = [];
  const nextTouchedFiles = [...wave.touchedFiles];
  const existingTouchedNorm = new Set(
    nextTouchedFiles.map((filePath) =>
      externalRoot !== undefined ? normalizeAbsDir(filePath) : normalizeRelPath(filePath, workspaceCwd),
    ),
  );

  let candidateDeltas: GitFileDelta[] = [];
  if (baselineMatchesWave && gitInput.baseline !== undefined) {
    candidateDeltas = diffGitGroundTruth(gitInput.baseline, gitInput.latest);
  } else if (postRestartExternalWriteDiscovery) {
    candidateDeltas = selectPostRestartExternalDeltas(
      latestDeltas,
      options?.commandMentionedBasenames,
    );
  }

  for (const entry of candidateDeltas) {
    const cls = classifyFilePath(entry.path);
    if (!cls.isGitDiscoverable) {
      continue;
    }
    if (matchedDeltaPaths.has(entry.path)) {
      continue;
    }
    const alreadyInChanges = nextCodeChanges.some((change) =>
      pathsMatchInWave(change.path, entry.path, workspaceCwd, basenameCounts, externalRoot),
    );
    if (alreadyInChanges) {
      continue;
    }
    const emittedPath = emitPath(entry.path);
    if (cls.countsForDefaultDeliveryGate) {
      discoveredGateFiles.push(emittedPath);
    } else {
      discoveredNonCodeFiles.push(emittedPath);
    }
    nextCodeChanges.push({
      path: emittedPath,
      addedLines: entry.addedLines,
      removedLines: entry.removedLines,
      symbols: [],
      editCount: 1,
      fromGit: true,
      fileCategory: cls.fileCategory,
    });
    const touchedKey = externalRoot !== undefined ? normalizeAbsDir(emittedPath) : emittedPath;
    if (!existingTouchedNorm.has(touchedKey)) {
      existingTouchedNorm.add(touchedKey);
      nextTouchedFiles.push(emittedPath);
    }
  }

  const discoveredGateAny = discoveredGateFiles.length > 0;
  const discoveredNonCodeAny = discoveredNonCodeFiles.length > 0;
  const discoveredAny = discoveredGateAny || discoveredNonCodeAny;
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
    const gateChanges = nextCodeChanges.filter(
      (change) => classifyFilePath(change.path).countsForDefaultDeliveryGate,
    );
    const origGateCount = existingChanges.filter(
      (change) => classifyFilePath(change.path).countsForDefaultDeliveryGate,
    ).length;
    const priorGateCount = wave.deliveryReceipt?.mutatedSourceFiles ?? 0;
    const mutatedSourceFiles = gateChanges.length + Math.max(0, priorGateCount - origGateCount);

    const nonCodeChangeCount = nextCodeChanges.filter((change) => {
      const cls = classifyFilePath(change.path);
      return cls.isVisibleChange && !cls.countsForDefaultDeliveryGate;
    }).length;
    const origNonCodeCount = existingChanges.filter((change) => {
      const cls = classifyFilePath(change.path);
      return cls.isVisibleChange && !cls.countsForDefaultDeliveryGate;
    }).length;
    const priorNonCodeCount = wave.deliveryReceipt?.mutatedNonCodeFiles ?? 0;
    const mutatedNonCodeFiles =
      nonCodeChangeCount + Math.max(0, priorNonCodeCount - origNonCodeCount);

    const hasRealCode = gateChanges.some(
      (change) => classifyFilePath(change.path).role === 'source_code',
    );
    const verificationScope: DeliveryVerificationScope =
      mutatedSourceFiles === 0 ? 'none' : hasRealCode ? 'code' : 'config';

    if (!discoveredGateAny) {
      if (nextReceipt === undefined || nextReceipt.verdict === 'read_only') {
        nextReceipt = {
          ...(nextReceipt?.verifiedStacks !== undefined
            ? { verifiedStacks: nextReceipt.verifiedStacks }
            : {}),
          ...(nextReceipt?.passedVerifyCommands !== undefined
            ? { passedVerifyCommands: nextReceipt.passedVerifyCommands }
            : {}),
          ...(nextReceipt?.lastVerifyPassTs !== undefined
            ? { lastVerifyPassTs: nextReceipt.lastVerifyPassTs }
            : {}),
          ...(nextReceipt?.lastVerifyPassSummary !== undefined
            ? { lastVerifyPassSummary: nextReceipt.lastVerifyPassSummary }
            : {}),
          verdict: 'read_only',
          summary: `改 ${mutatedNonCodeFiles} 数据/文档 · 无需编译验证`,
          mutatedSourceFiles: 0,
          mutatedNonCodeFiles,
          verificationScope: 'none',
          gitReconciled: true,
        };
      } else {
        nextReceipt = {
          ...nextReceipt,
          ...(mutatedNonCodeFiles > 0 ? { mutatedNonCodeFiles } : {}),
          gitReconciled: true,
        };
      }
    } else if (nextReceipt === undefined || nextReceipt.verdict === 'read_only') {
      const verifiedStacks = nextReceipt?.verifiedStacks;
      if (verifiedStacks !== undefined && verifiedStacks.length > 0) {
        const { uncoveredStacks, uncoveredFiles } = collectUncoveredStacksForFiles(
          discoveredGateFiles,
          verifiedStacks,
        );
        const passMeta = {
          ...(nextReceipt?.passedVerifyCommands !== undefined
            ? { passedVerifyCommands: nextReceipt.passedVerifyCommands }
            : {}),
          ...(nextReceipt?.lastVerifyPassTs !== undefined
            ? { lastVerifyPassTs: nextReceipt.lastVerifyPassTs }
            : {}),
          ...(nextReceipt?.lastVerifyPassSummary !== undefined
            ? { lastVerifyPassSummary: nextReceipt.lastVerifyPassSummary }
            : {}),
        };
        if (uncoveredStacks.length > 0) {
          nextReceipt = {
            ...buildCrossStackUncoveredReceipt(
              mutatedSourceFiles,
              uncoveredStacks,
              uncoveredFiles,
              true,
              verifiedStacks,
            ),
            ...passMeta,
            ...(mutatedNonCodeFiles > 0 ? { mutatedNonCodeFiles } : {}),
            verificationScope,
          };
        } else {
          const passSummary = nextReceipt?.lastVerifyPassSummary?.trim();
          nextReceipt = {
            verdict: 'verified_pass',
            summary:
              passSummary !== undefined && passSummary.length > 0
                ? `改 ${mutatedSourceFiles} 文件 · ${passSummary}`
                : `改 ${mutatedSourceFiles} 文件 · 已通过校验`,
            mutatedSourceFiles,
            ...(mutatedNonCodeFiles > 0 ? { mutatedNonCodeFiles } : {}),
            verificationScope,
            verifiedStacks,
            ...passMeta,
            gitReconciled: true,
          };
        }
      } else {
        const topDiscovered = formatTopDiscoveredNames(discoveredGateFiles, 3);
        nextReceipt = {
          verdict: 'unverified_mutation',
          summary:
            verificationScope === 'config'
              ? `改 ${mutatedSourceFiles} 构建/运行配置 · 建议验证生效`
              : `改 ${mutatedSourceFiles} 文件 · Git 检测到源码改动但未跑编译/测试`,
          mutatedSourceFiles,
          ...(mutatedNonCodeFiles > 0 ? { mutatedNonCodeFiles } : {}),
          verificationScope,
          followUpPrompt: `Git 工作区检测到 ${topDiscovered} 有未经校验的源码改动，请补跑对应编译或测试确认无回归后再交付。`,
          gitReconciled: true,
        };
      }
    } else if (nextReceipt.verdict === 'verified_pass') {
      const verifiedStacks = nextReceipt.verifiedStacks;
      const { uncoveredStacks, uncoveredFiles } =
        verifiedStacks !== undefined
          ? collectUncoveredStacksForFiles(discoveredGateFiles, verifiedStacks)
          : { uncoveredStacks: [] as TechStack[], uncoveredFiles: [] as string[] };

      if (uncoveredStacks.length > 0) {
        nextReceipt = {
          ...buildCrossStackUncoveredReceipt(
            mutatedSourceFiles,
            uncoveredStacks,
            uncoveredFiles,
            true,
            verifiedStacks,
          ),
          ...(nextReceipt.passedVerifyCommands !== undefined
            ? { passedVerifyCommands: nextReceipt.passedVerifyCommands }
            : {}),
          ...(nextReceipt.lastVerifyPassTs !== undefined
            ? { lastVerifyPassTs: nextReceipt.lastVerifyPassTs }
            : {}),
          ...(nextReceipt.lastVerifyPassSummary !== undefined
            ? { lastVerifyPassSummary: nextReceipt.lastVerifyPassSummary }
            : {}),
          ...(mutatedNonCodeFiles > 0 ? { mutatedNonCodeFiles } : {}),
          verificationScope,
        };
      } else {
        const updatedSummary = /^改 \d+ 文件/u.test(nextReceipt.summary)
          ? nextReceipt.summary.replace(/^改 \d+ 文件/u, `改 ${mutatedSourceFiles} 文件`)
          : nextReceipt.summary;
        nextReceipt = {
          ...nextReceipt,
          mutatedSourceFiles,
          ...(mutatedNonCodeFiles > 0 ? { mutatedNonCodeFiles } : {}),
          verificationScope,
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
        ...(mutatedNonCodeFiles > 0 ? { mutatedNonCodeFiles } : {}),
        verificationScope,
        summary: updatedSummary,
        gitReconciled: true,
      };
    }
  }

  const nextEvidenceLevel =
    nextReceipt?.verdict === 'unverified_mutation' && wave.evidenceLevel !== 'failing_loop'
      ? 'unverified_mutation'
      : nextReceipt?.verdict === 'verified_pass' && wave.evidenceLevel !== 'failing_loop'
        ? 'verified_pass'
        : wave.evidenceLevel;
  const nextHealth =
    !wave.isRunning && nextReceipt?.verdict === 'unverified_mutation'
      ? 'watch'
      : !wave.isRunning &&
          nextReceipt?.verdict === 'verified_pass' &&
          wave.evidenceLevel === 'unverified_mutation' &&
          wave.health === 'watch'
        ? 'healthy'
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
