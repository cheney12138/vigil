// ============================================================================
// File-Mutation PreToolUse Physical Guard (<5ms, Synchronous, Fail-Safe)
//
// Evaluates declarative `codeRules` (`protectPath` + `forbidPattern`) BEFORE
// file-mutating tool calls write to disk, across Claude Code / WorkBuddy / DSH /
// Codex / AGY compatible tool schemas.
// ============================================================================

import { readFileSync, realpathSync, statSync } from 'node:fs';
import { basename, dirname, isAbsolute, relative, resolve } from 'node:path';

import {
  evaluateCodeRules,
  matchAnyGlob,
  normalizePolicyPath,
  type AgentPulsePolicy,
  type MutatedFileContent,
  type PolicyViolation,
} from '@agentpulse/policy';

import { resolveCanonicalProjectRootSync } from '../adapters/managed-artifacts/paths.js';
import { loadMergedPolicySync } from '../adapters/policy/fs-policy-loader.js';
import { recordPolicyHitBestEffort } from '../adapters/smartflow/policy-hit-recorder.js';

export interface FileMutationPreToolGuardInput {
  readonly cwd: string | undefined;
  readonly toolName: string;
  readonly toolInput: unknown;
  readonly agent?: string;
  readonly dbPath?: string;
  readonly globalPolicyPath?: string;
  readonly homeDir?: string;
  readonly vigilRoot?: string;
  readonly policy?: AgentPulsePolicy;
}

export interface FileMutationPreToolGuardResult {
  readonly decision: 'allow' | 'deny' | 'warn';
  readonly violations: readonly PolicyViolation[];
  readonly reason?: string;
  readonly additionalContext?: string;
}

const ALLOW_RESULT: FileMutationPreToolGuardResult = Object.freeze({
  decision: 'allow',
  violations: [],
});

export const FILE_MUTATING_TOOL_NAMES: ReadonlySet<string> = new Set([
  'edit',
  'edit_file',
  'write',
  'write_file',
  'create',
  'create_file',
  'write_to_file',
  'replace',
  'replace_string_in_file',
  'multiedit',
  'multi_edit',
  'str_replace',
  'str_replace_editor',
  'replace_file_content',
  'multi_replace_file_content',
  'patch_file',
  'apply_patch',
  'apply_edits',
  'delete_file',
  'notebookedit',
]);

const PATH_KEYS: readonly string[] = [
  'file_path',
  'path',
  'Path',
  'AbsolutePath',
  'target_file',
  'TargetFile',
  'notebook_path',
  'filePath',
  'targetFile',
  'file',
];

const CONTENT_KEYS: readonly string[] = [
  'content',
  'Content',
  'new_string',
  'new_str',
  'newText',
  'replacement',
  'Replacement',
  'ReplacementContent',
  'CodeContent',
  'new_source',
  'file_text',
  'code',
];

const OLD_CONTENT_KEYS: readonly string[] = [
  'old_string',
  'old_str',
  'oldText',
  'Target',
  'target',
  'TargetContent',
  'old_source',
];

const MAX_DIFF_DISK_BYTES = 256 * 1024;
const MAX_LCS_CELLS = 40_000;

/**
 * Computes 1-indexed line numbers in `newText` that were added or changed compared
 * to `oldText`, using common prefix/suffix trimming + bounded LCS (fast, fail-safe).
 */
export function computeAddedLineNumbers(oldText: string, newText: string): Set<number> {
  const added = new Set<number>();
  if (newText.length === 0) return added;
  const newLines = newText.split(/\r?\n/u);
  if (oldText.length === 0) {
    for (let i = 1; i <= newLines.length; i += 1) added.add(i);
    return added;
  }
  const oldLines = oldText.split(/\r?\n/u);

  let prefix = 0;
  const maxPrefix = Math.min(oldLines.length, newLines.length);
  while (prefix < maxPrefix && oldLines[prefix] === newLines[prefix]) {
    prefix += 1;
  }

  let suffix = 0;
  const maxSuffix = Math.min(oldLines.length - prefix, newLines.length - prefix);
  while (
    suffix < maxSuffix &&
    oldLines[oldLines.length - 1 - suffix] === newLines[newLines.length - 1 - suffix]
  ) {
    suffix += 1;
  }

  const oldMidStart = prefix;
  const oldMidEnd = oldLines.length - suffix;
  const newMidStart = prefix;
  const newMidEnd = newLines.length - suffix;
  const m = oldMidEnd - oldMidStart;
  const n = newMidEnd - newMidStart;

  if (n <= 0) return added;
  if (m <= 0) {
    for (let j = newMidStart; j < newMidEnd; j += 1) {
      added.add(j + 1);
    }
    return added;
  }

  if (m * n <= MAX_LCS_CELLS) {
    const dp = new Uint16Array((m + 1) * (n + 1));
    const cols = n + 1;
    for (let i = m - 1; i >= 0; i -= 1) {
      const oi = oldLines[oldMidStart + i];
      const rowOffset = i * cols;
      const nextRowOffset = (i + 1) * cols;
      for (let j = n - 1; j >= 0; j -= 1) {
        if (oi === newLines[newMidStart + j]) {
          dp[rowOffset + j] = (dp[nextRowOffset + j + 1] ?? 0) + 1;
        } else {
          const down = dp[nextRowOffset + j] ?? 0;
          const right = dp[rowOffset + j + 1] ?? 0;
          dp[rowOffset + j] = down >= right ? down : right;
        }
      }
    }
    let i = 0;
    let j = 0;
    while (i < m && j < n) {
      if (oldLines[oldMidStart + i] === newLines[newMidStart + j]) {
        i += 1;
        j += 1;
      } else {
        const down = dp[(i + 1) * cols + j] ?? 0;
        const right = dp[i * cols + j + 1] ?? 0;
        if (right >= down) {
          added.add(newMidStart + j + 1);
          j += 1;
        } else {
          i += 1;
        }
      }
    }
    while (j < n) {
      added.add(newMidStart + j + 1);
      j += 1;
    }
    return added;
  }

  // Large middle fallback: multiset subtraction so moved/unchanged lines stay unflagged.
  const oldCounts = new Map<string, number>();
  for (let i = oldMidStart; i < oldMidEnd; i += 1) {
    const line = oldLines[i] ?? '';
    oldCounts.set(line, (oldCounts.get(line) ?? 0) + 1);
  }
  for (let j = newMidStart; j < newMidEnd; j += 1) {
    const line = newLines[j] ?? '';
    const count = oldCounts.get(line) ?? 0;
    if (count > 0) {
      oldCounts.set(line, count - 1);
    } else {
      added.add(j + 1);
    }
  }
  return added;
}

const PATCH_KEYS: readonly string[] = ['input', 'patch', 'diff'];

export function isFileMutationToolName(toolName: string): boolean {
  const norm = toolName.trim().toLowerCase();
  return FILE_MUTATING_TOOL_NAMES.has(norm) || norm.endsWith('_apply_edits');
}

function asPlainObject(value: unknown): Record<string, unknown> | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return undefined;
  }
  return value as Record<string, unknown>;
}

function pickNonEmptyString(
  obj: Record<string, unknown> | undefined,
  keys: readonly string[],
): string | undefined {
  if (obj === undefined) return undefined;
  for (const key of keys) {
    const val = obj[key];
    if (typeof val === 'string' && val.trim().length > 0) {
      return val.trim();
    }
  }
  return undefined;
}

function pickRawString(
  obj: Record<string, unknown> | undefined,
  keys: readonly string[],
): string | undefined {
  if (obj === undefined) return undefined;
  for (const key of keys) {
    const val = obj[key];
    if (typeof val === 'string' && val.length > 0) {
      return val;
    }
  }
  return undefined;
}

function resolveExistingAncestorSync(targetPath: string): string {
  let current = resolve(targetPath);
  const tail: string[] = [];
  while (true) {
    try {
      const real = realpathSync(current);
      return tail.length === 0 ? real : resolve(real, ...tail.reverse());
    } catch {
      const parent = dirname(current);
      if (parent === current) {
        return resolve(targetPath);
      }
      tail.push(basename(current));
      current = parent;
    }
  }
}

function toProjectRelativePolicyPath(rawPath: string, cwd: string | undefined): string {
  const trimmed = rawPath.trim();
  if (trimmed.length === 0) return '';
  const slashInput = trimmed.replace(/\\/gu, '/');
  const cleanCwd = typeof cwd === 'string' ? cwd.trim() : '';
  if (cleanCwd.length > 0) {
    const resolvedCwd = resolve(cleanCwd);
    const canonicalRoot = resolveCanonicalProjectRootSync(resolvedCwd);
    const resolvedTarget = isAbsolute(slashInput)
      ? resolve(slashInput)
      : resolve(resolvedCwd, slashInput);
    const rel = relative(canonicalRoot, resolvedTarget).replace(/\\/gu, '/');
    if (rel === '' || rel === '.') {
      return '';
    }
    if (rel !== '..' && !rel.startsWith('../') && !isAbsolute(rel)) {
      return normalizePolicyPath(rel);
    }
    // Handle macOS /var vs /private/var symlink mismatch across relative or absolute inputs.
    try {
      const realRoot = resolveExistingAncestorSync(canonicalRoot);
      const realTarget = resolveExistingAncestorSync(resolvedTarget);
      const relFromReal = relative(realRoot, realTarget).replace(/\\/gu, '/');
      if (relFromReal === '' || relFromReal === '.') {
        return '';
      }
      if (
        relFromReal !== '..' &&
        !relFromReal.startsWith('../') &&
        !isAbsolute(relFromReal)
      ) {
        return normalizePolicyPath(relFromReal);
      }
    } catch {
      /* ignore */
    }
    return normalizePolicyPath(rel);
  }
  return normalizePolicyPath(slashInput);
}

interface MutableFileEntry {
  readonly chunks: string[];
  readonly addedLineNumbers: Set<number>;
  hasExplicitDiff: boolean;
  needsDiskDiff: boolean;
  lineOffset: number;
}

function recordMutation(
  byPath: Map<string, MutableFileEntry>,
  rawPath: string | undefined,
  cwd: string | undefined,
  contentChunk?: string,
  options?: {
    readonly oldChunk?: string;
    readonly allLinesAdded?: boolean;
  },
): void {
  if (rawPath === undefined) return;
  const relPath = toProjectRelativePolicyPath(rawPath, cwd);
  if (relPath.length === 0) return;

  let entry = byPath.get(relPath);
  if (entry === undefined) {
    entry = {
      chunks: [],
      addedLineNumbers: new Set<number>(),
      hasExplicitDiff: false,
      needsDiskDiff: false,
      lineOffset: 0,
    };
    byPath.set(relPath, entry);
  }
  if (contentChunk !== undefined && contentChunk.length > 0) {
    entry.chunks.push(contentChunk);
    const chunkLineCount = contentChunk.split(/\r?\n/u).length;
    if (options?.oldChunk !== undefined) {
      const localAdded = computeAddedLineNumbers(options.oldChunk, contentChunk);
      for (const lineNo of localAdded) {
        entry.addedLineNumbers.add(entry.lineOffset + lineNo);
      }
      entry.hasExplicitDiff = true;
    } else if (options?.allLinesAdded === true) {
      for (let i = 1; i <= chunkLineCount; i += 1) {
        entry.addedLineNumbers.add(entry.lineOffset + i);
      }
      entry.hasExplicitDiff = true;
    } else {
      // Full-file write/overwrite without explicit oldContent: mark all lines added unless
      // evaluateFileMutationPreToolGuard narrows against existing on-disk content.
      for (let i = 1; i <= chunkLineCount; i += 1) {
        entry.addedLineNumbers.add(entry.lineOffset + i);
      }
      entry.needsDiskDiff = true;
    }
    entry.lineOffset += chunkLineCount;
  }
}

function parsePatchMutations(
  patchText: string,
  fallbackPath: string | undefined,
  cwd: string | undefined,
  byPath: Map<string, MutableFileEntry>,
): void {
  let currentFile = fallbackPath;
  let pendingMinusFile: string | undefined;
  let currentAddedLines: string[] = [];

  const flushCurrent = (): void => {
    if (currentFile !== undefined) {
      recordMutation(
        byPath,
        currentFile,
        cwd,
        currentAddedLines.length > 0 ? currentAddedLines.join('\n') : undefined,
        { allLinesAdded: true },
      );
    }
    currentAddedLines = [];
  };

  for (const line of patchText.split(/\r?\n/u)) {
    const codexFileMatch = /^\*{3}\s+(?:Update|Add|Delete)\s+File:\s*(.+)$/u.exec(line);
    if (codexFileMatch?.[1] !== undefined) {
      flushCurrent();
      pendingMinusFile = undefined;
      currentFile = codexFileMatch[1].trim();
      recordMutation(byPath, currentFile, cwd);
      continue;
    }

    const codexMoveMatch = /^\*{3}\s+Move\s+to:\s*(.+)$/u.exec(line);
    if (codexMoveMatch?.[1] !== undefined) {
      flushCurrent();
      currentFile = codexMoveMatch[1].trim();
      recordMutation(byPath, currentFile, cwd);
      continue;
    }

    if (/^\*{3}\s+(?:Begin|End)\s+Patch\b/u.test(line) || /^\*{3}\s+End\s+of\s+File\b/u.test(line)) {
      continue;
    }

    const minusMatch = /^---\s+(.+)$/u.exec(line);
    if (minusMatch?.[1] !== undefined) {
      const candidate = minusMatch[1].split('\t')[0]?.trim() ?? '';
      if (candidate.length > 0 && candidate !== '/dev/null') {
        pendingMinusFile = candidate.startsWith('a/') ? candidate.slice(2) : candidate;
      } else {
        pendingMinusFile = undefined;
      }
      continue;
    }

    const plusHeaderMatch = /^\+\+\+\s+(.+)$/u.exec(line);
    if (plusHeaderMatch?.[1] !== undefined) {
      flushCurrent();
      const rawTarget = plusHeaderMatch[1].split('\t')[0]?.trim() ?? '';
      if (rawTarget === '/dev/null') {
        if (pendingMinusFile !== undefined) {
          recordMutation(byPath, pendingMinusFile, cwd);
        }
        currentFile = undefined;
      } else if (rawTarget.length > 0) {
        currentFile = rawTarget.startsWith('b/') ? rawTarget.slice(2) : rawTarget;
        recordMutation(byPath, currentFile, cwd);
      }
      pendingMinusFile = undefined;
      continue;
    }

    if (currentFile !== undefined && line.startsWith('+') && !line.startsWith('+++')) {
      currentAddedLines.push(line.slice(1));
    }
  }

  flushCurrent();
}

function parseToolInput(raw: unknown): {
  readonly obj?: Record<string, unknown>;
  readonly rawPatchText?: string;
} {
  const direct = asPlainObject(raw);
  if (direct !== undefined) {
    return { obj: direct };
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (trimmed.startsWith('{')) {
      try {
        const parsed = asPlainObject(JSON.parse(trimmed));
        if (parsed !== undefined) {
          return { obj: parsed };
        }
      } catch {
        /* fall through to patch check */
      }
    }
    if (
      /^\*{3}\s+(?:Begin\s+Patch|(?:Update|Add|Delete)\s+File:)/mu.test(raw) ||
      /^\+\+\+\s+/mu.test(raw)
    ) {
      return { rawPatchText: raw };
    }
  }
  return {};
}

/**
 * Internal extractor returning proposed file paths, newly introduced contents,
 * and `addedLineNumbers` for incremental `commentPolicy` checks.
 */
function extractMutatedEntriesFromToolInput(
  toolName: string,
  toolInput: unknown,
  cwd?: string,
): MutatedFileContent[] {
  const { obj, rawPatchText } = parseToolInput(toolInput);
  const byPath = new Map<string, MutableFileEntry>();
  const lowerTool = toolName.trim().toLowerCase();

  if (rawPatchText !== undefined) {
    parsePatchMutations(rawPatchText, undefined, cwd, byPath);
  }

  if (obj !== undefined) {
    const topPath = pickNonEmptyString(obj, PATH_KEYS);
    const directContent = pickRawString(obj, CONTENT_KEYS);
    const directOldContent = pickRawString(obj, OLD_CONTENT_KEYS);
    if (topPath !== undefined) {
      recordMutation(
        byPath,
        topPath,
        cwd,
        directContent,
        directOldContent !== undefined ? { oldChunk: directOldContent } : undefined,
      );
    }

    const inputCwd = pickNonEmptyString(obj, ['cwd', 'Cwd']);
    const cleanOuterCwd = typeof cwd === 'string' && cwd.trim().length > 0 ? cwd.trim() : undefined;

    const edits = obj['edits'];
    if (Array.isArray(edits)) {
      for (const item of edits) {
        const editObj = asPlainObject(item);
        if (editObj === undefined) continue;
        const rawItemPath = pickNonEmptyString(editObj, PATH_KEYS) ?? topPath;
        if (typeof editObj['create'] === 'string' || Array.isArray(editObj['hunks'])) {
          const itemCwd = pickNonEmptyString(editObj, ['cwd', 'Cwd']) ?? inputCwd;
          const targetPath =
            rawItemPath !== undefined &&
            itemCwd !== undefined &&
            !isAbsolute(rawItemPath.replace(/\\/gu, '/'))
              ? resolve(itemCwd, rawItemPath)
              : rawItemPath;
          const effectiveCwd = cleanOuterCwd ?? itemCwd;
          recordMutation(
            byPath,
            targetPath,
            effectiveCwd,
            typeof editObj['create'] === 'string' && editObj['create'].length > 0
              ? editObj['create']
              : undefined,
            { allLinesAdded: true },
          );
          const hunks = editObj['hunks'];
          if (Array.isArray(hunks)) {
            for (const hunk of hunks) {
              const hunkObj = asPlainObject(hunk);
              if (hunkObj === undefined) continue;
              const hunkContent = pickRawString(hunkObj, CONTENT_KEYS);
              const hunkOld = pickRawString(hunkObj, OLD_CONTENT_KEYS);
              recordMutation(
                byPath,
                targetPath,
                effectiveCwd,
                hunkContent,
                hunkOld !== undefined ? { oldChunk: hunkOld } : { allLinesAdded: true },
              );
            }
          }
          continue;
        }
        const itemContent = pickRawString(editObj, CONTENT_KEYS);
        const itemOldContent = pickRawString(editObj, OLD_CONTENT_KEYS);
        recordMutation(
          byPath,
          rawItemPath,
          cwd,
          itemContent,
          itemOldContent !== undefined ? { oldChunk: itemOldContent } : undefined,
        );
      }
    }

    const capitalEdits = obj['Edits'];
    if (Array.isArray(capitalEdits)) {
      for (const item of capitalEdits) {
        const editObj = asPlainObject(item);
        if (editObj === undefined) continue;
        const itemPath = pickNonEmptyString(editObj, PATH_KEYS) ?? topPath;
        const itemContent = pickRawString(editObj, ['Replacement', 'replacement']);
        const itemOldContent = pickRawString(editObj, ['Target', 'target']);
        recordMutation(
          byPath,
          itemPath,
          cwd,
          itemContent,
          itemOldContent !== undefined ? { oldChunk: itemOldContent } : undefined,
        );
      }
    }

    const chunks = obj['ReplacementChunks'];
    if (Array.isArray(chunks)) {
      for (const item of chunks) {
        const chunkObj = asPlainObject(item);
        if (chunkObj === undefined) continue;
        const chunkPath = pickNonEmptyString(chunkObj, PATH_KEYS) ?? topPath;
        const chunkContent = pickRawString(chunkObj, CONTENT_KEYS);
        const chunkOldContent = pickRawString(chunkObj, OLD_CONTENT_KEYS);
        recordMutation(
          byPath,
          chunkPath,
          cwd,
          chunkContent,
          chunkOldContent !== undefined ? { oldChunk: chunkOldContent } : undefined,
        );
      }
    }

    const patchText = pickRawString(obj, PATCH_KEYS);
    if (
      patchText !== undefined &&
      (lowerTool === 'apply_patch' ||
        lowerTool === 'patch_file' ||
        /^\*{3}\s+(?:Begin\s+Patch|(?:Update|Add|Delete)\s+File:)/mu.test(patchText) ||
        /^\+\+\+\s+/mu.test(patchText))
    ) {
      parsePatchMutations(patchText, topPath, cwd, byPath);
    }
  }

  const results: MutatedFileContent[] = [];
  for (const [filePath, entry] of byPath.entries()) {
    if (entry.chunks.length > 0) {
      results.push({
        path: filePath,
        content: entry.chunks.join('\n'),
        addedLineNumbers: entry.addedLineNumbers,
      });
    } else {
      results.push({ path: filePath });
    }
  }
  return results;
}

/**
 * Extracts proposed file paths and newly introduced contents from a pre-execution
 * file-mutating tool payload without reading or waiting for disk writes.
 * Preserves the exact `{ path, content? }` shape for backward compatibility.
 */
export function extractMutatedFilesFromToolInput(
  toolName: string,
  toolInput: unknown,
  cwd?: string,
): MutatedFileContent[] {
  return extractMutatedEntriesFromToolInput(toolName, toolInput, cwd).map((entry) =>
    entry.content !== undefined
      ? { path: entry.path, content: entry.content }
      : { path: entry.path },
  );
}

function tryReadExistingFileSync(
  relPath: string,
  cwd: string | undefined,
): string | undefined {
  if (cwd === undefined || cwd.trim().length === 0) return undefined;
  try {
    const canonicalRoot = resolveCanonicalProjectRootSync(cwd.trim());
    const target = resolve(canonicalRoot, relPath);
    const realRoot = realpathSync(canonicalRoot);
    const realTarget = realpathSync(target);
    const realRel = relative(realRoot, realTarget).replace(/\\/gu, '/');
    if (
      realRel.length === 0 ||
      realRel === '.' ||
      realRel === '..' ||
      realRel.startsWith('../') ||
      isAbsolute(realRel)
    ) {
      return undefined;
    }
    const info = statSync(realTarget);
    if (!info.isFile() || info.size > MAX_DIFF_DISK_BYTES) return undefined;
    return readFileSync(realTarget, 'utf8');
  } catch {
    return undefined;
  }
}

function narrowAddedLinesAgainstDisk(
  mutatedContents: readonly MutatedFileContent[],
  toolName: string,
  toolInput: unknown,
  policy: AgentPulsePolicy,
  cwd: string | undefined,
): MutatedFileContent[] {
  const hasIncrementalCommentRule = policy.codeRules.some(
    (rule) =>
      rule.enabled !== false &&
      rule.commentPolicy?.mode === 'structured_only' &&
      (rule.commentPolicy.scope ?? 'added_lines_only') === 'added_lines_only',
  );
  if (!hasIncrementalCommentRule || cwd === undefined || cwd.trim().length === 0) {
    return [...mutatedContents];
  }

  const lowerTool = toolName.trim().toLowerCase();
  if (lowerTool === 'apply_patch' || lowerTool === 'patch_file') {
    return [...mutatedContents];
  }

  const { obj, rawPatchText } = parseToolInput(toolInput);
  if (rawPatchText !== undefined) {
    return [...mutatedContents];
  }
  const hasPatchField = pickRawString(obj, PATCH_KEYS) !== undefined;
  const hasExplicitTopOld = pickRawString(obj, OLD_CONTENT_KEYS) !== undefined;
  const hasEditsArray =
    obj !== undefined &&
    (Array.isArray(obj['edits']) ||
      Array.isArray(obj['Edits']) ||
      Array.isArray(obj['ReplacementChunks']));
  if (hasPatchField || hasExplicitTopOld || hasEditsArray) {
    return [...mutatedContents];
  }

  return mutatedContents.map((file) => {
    if (file.content === undefined) return file;
    const matchesCommentRule = policy.codeRules.some(
      (rule) =>
        rule.enabled !== false &&
        rule.commentPolicy?.mode === 'structured_only' &&
        (rule.commentPolicy.scope ?? 'added_lines_only') === 'added_lines_only' &&
        matchAnyGlob(file.path, rule.files) &&
        !matchAnyGlob(file.path, rule.exclude),
    );
    if (!matchesCommentRule) return file;
    const existing = tryReadExistingFileSync(file.path, cwd);
    if (existing === undefined) {
      // Brand-new file: all lines in proposed content are added.
      return file;
    }
    return {
      ...file,
      addedLineNumbers: computeAddedLineNumbers(existing, file.content),
    };
  });
}

function formatRedViolation(v: PolicyViolation): string {
  const filePart = v.filePath !== undefined ? `（文件：${v.filePath}）` : '';
  return `安全规则拦截：${v.reason}${filePart}。${v.fixPrompt}`;
}

function formatAmberViolation(v: PolicyViolation): string {
  const filePart = v.filePath !== undefined ? `（文件：${v.filePath}）` : '';
  return `代码规范提醒：${v.reason}${filePart}。${v.fixPrompt}`;
}

/**
 * Evaluates declarative `codeRules` synchronously before a file-mutating tool runs.
 * Fail-safe: never throws, returns `{ decision: 'allow', violations: [] }` on any internal error.
 */
export function evaluateFileMutationPreToolGuard(
  input: FileMutationPreToolGuardInput,
): FileMutationPreToolGuardResult {
  try {
    if (!isFileMutationToolName(input.toolName)) {
      return ALLOW_RESULT;
    }

    const policy =
      input.policy ??
      loadMergedPolicySync(input.cwd, input.globalPolicyPath, {
        ...(input.homeDir === undefined ? {} : { homeDir: input.homeDir }),
        ...(input.vigilRoot === undefined ? {} : { vigilRoot: input.vigilRoot }),
      });

    if (policy.codeRules.length === 0) {
      return ALLOW_RESULT;
    }

    const rawMutatedContents = extractMutatedEntriesFromToolInput(
      input.toolName,
      input.toolInput,
      input.cwd,
    );
    if (rawMutatedContents.length === 0) {
      return ALLOW_RESULT;
    }

    const mutatedContents = narrowAddedLinesAgainstDisk(
      rawMutatedContents,
      input.toolName,
      input.toolInput,
      policy,
      input.cwd,
    );

    const violations = evaluateCodeRules(mutatedContents, policy);
    if (violations.length === 0) {
      return ALLOW_RESULT;
    }

    const canonicalProjectRoot =
      typeof input.cwd === 'string' && input.cwd.trim().length > 0
        ? resolveCanonicalProjectRootSync(input.cwd.trim())
        : undefined;

    const redViolations = violations.filter((v) => v.severity === 'red');
    if (redViolations.length > 0) {
      const primary = redViolations[0]!;
      recordPolicyHitBestEffort(
        {
          agent: input.agent ?? 'unknown',
          ...(canonicalProjectRoot ? { projectKey: basename(canonicalProjectRoot) } : {}),
          ruleId: primary.ruleId,
          ruleKind: 'code_rule',
          decision: 'deny',
          toolName: input.toolName,
          ...(primary.filePath !== undefined ? { target: primary.filePath } : {}),
          ...(primary.assetId !== undefined ? { assetId: primary.assetId } : {}),
        },
        input.dbPath,
      );
      return {
        decision: 'deny',
        violations,
        reason: redViolations.map(formatRedViolation).join('\n'),
      };
    }

    const amberViolations = violations.filter((v) => v.severity === 'amber');
    if (amberViolations.length > 0) {
      const primary = amberViolations[0]!;
      recordPolicyHitBestEffort(
        {
          agent: input.agent ?? 'unknown',
          ...(canonicalProjectRoot ? { projectKey: basename(canonicalProjectRoot) } : {}),
          ruleId: primary.ruleId,
          ruleKind: 'code_rule',
          decision: 'warn',
          toolName: input.toolName,
          ...(primary.filePath !== undefined ? { target: primary.filePath } : {}),
          ...(primary.assetId !== undefined ? { assetId: primary.assetId } : {}),
        },
        input.dbPath,
      );
      return {
        decision: 'warn',
        violations,
        additionalContext: amberViolations.map(formatAmberViolation).join('\n'),
      };
    }

    return ALLOW_RESULT;
  } catch {
    return ALLOW_RESULT;
  }
}
