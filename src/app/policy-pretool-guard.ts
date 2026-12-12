// ============================================================================
// File-Mutation PreToolUse Physical Guard (<5ms, Synchronous, Fail-Safe)
//
// Evaluates declarative `codeRules` (`protectPath` + `forbidPattern`) BEFORE
// file-mutating tool calls write to disk, across Claude Code / WorkBuddy / DSH /
// Codex / AGY compatible tool schemas.
// ============================================================================

import { realpathSync } from 'node:fs';
import { basename, dirname, isAbsolute, relative, resolve } from 'node:path';

import {
  evaluateCodeRules,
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
}

function recordMutation(
  byPath: Map<string, MutableFileEntry>,
  rawPath: string | undefined,
  cwd: string | undefined,
  contentChunk?: string,
): void {
  if (rawPath === undefined) return;
  const relPath = toProjectRelativePolicyPath(rawPath, cwd);
  if (relPath.length === 0) return;

  let entry = byPath.get(relPath);
  if (entry === undefined) {
    entry = { chunks: [] };
    byPath.set(relPath, entry);
  }
  if (contentChunk !== undefined && contentChunk.length > 0) {
    entry.chunks.push(contentChunk);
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
 * Extracts proposed file paths and newly introduced contents from a pre-execution
 * file-mutating tool payload without reading or waiting for disk writes.
 */
export function extractMutatedFilesFromToolInput(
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
    if (topPath !== undefined) {
      recordMutation(byPath, topPath, cwd, directContent);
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
          );
          const hunks = editObj['hunks'];
          if (Array.isArray(hunks)) {
            for (const hunk of hunks) {
              const hunkObj = asPlainObject(hunk);
              if (hunkObj === undefined) continue;
              const hunkContent = pickRawString(hunkObj, CONTENT_KEYS);
              recordMutation(byPath, targetPath, effectiveCwd, hunkContent);
            }
          }
          continue;
        }
        const itemContent = pickRawString(editObj, CONTENT_KEYS);
        recordMutation(byPath, rawItemPath, cwd, itemContent);
      }
    }

    const capitalEdits = obj['Edits'];
    if (Array.isArray(capitalEdits)) {
      for (const item of capitalEdits) {
        const editObj = asPlainObject(item);
        if (editObj === undefined) continue;
        const itemPath = pickNonEmptyString(editObj, PATH_KEYS) ?? topPath;
        const itemContent = pickRawString(editObj, ['Replacement', 'replacement']);
        recordMutation(byPath, itemPath, cwd, itemContent);
      }
    }

    const chunks = obj['ReplacementChunks'];
    if (Array.isArray(chunks)) {
      for (const item of chunks) {
        const chunkObj = asPlainObject(item);
        if (chunkObj === undefined) continue;
        const chunkPath = pickNonEmptyString(chunkObj, PATH_KEYS) ?? topPath;
        const chunkContent = pickRawString(chunkObj, CONTENT_KEYS);
        recordMutation(byPath, chunkPath, cwd, chunkContent);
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
      results.push({ path: filePath, content: entry.chunks.join('\n') });
    } else {
      results.push({ path: filePath });
    }
  }
  return results;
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

    const mutatedContents = extractMutatedFilesFromToolInput(
      input.toolName,
      input.toolInput,
      input.cwd,
    );
    if (mutatedContents.length === 0) {
      return ALLOW_RESULT;
    }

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
