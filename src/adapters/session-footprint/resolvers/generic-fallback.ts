import path from 'node:path';
import type { SessionFootprintProbeInput } from '../../../ports/live.js';
import type { AgentFootprintResolver, AgentFootprintTargets } from '../types.js';

const EPHEMERAL_PREFIXES: readonly string[] = ['/tmp/', '/private/tmp/', '/var/folders/'];
const SAFE_SEGMENT_PATTERN = /^[A-Za-z0-9._-]+$/u;

export function nonEmptyPath(value: string | undefined): string | undefined {
  if (value === undefined) {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed.length === 0 ? undefined : trimmed;
}

export function isSafeSingleSegmentId(id: string | undefined): id is string {
  if (id === undefined || id.length === 0 || id === '.' || id === '..' || id.includes('..')) {
    return false;
  }
  if (id.includes('/') || id.includes('\\')) {
    return false;
  }
  return SAFE_SEGMENT_PATTERN.test(id);
}

export function hasTraversalSegment(rawPath: string): boolean {
  return rawPath
    .split(/[\\/]/u)
    .some((segment) => segment === '..');
}

export function collectObservedEphemeralPaths(
  observedTempPaths: readonly string[] | undefined,
): readonly string[] {
  if (observedTempPaths === undefined || observedTempPaths.length === 0) {
    return [];
  }
  const seen = new Set<string>();
  const result: string[] = [];
  for (const raw of observedTempPaths) {
    const trimmed = nonEmptyPath(raw);
    if (trimmed === undefined || trimmed.includes('\0') || hasTraversalSegment(trimmed)) {
      continue;
    }
    const normalized = path.posix.normalize(trimmed.replace(/\\/gu, '/'));
    if (!path.posix.isAbsolute(normalized)) {
      continue;
    }
    const matchesPrefix = EPHEMERAL_PREFIXES.some(
      (prefix) => normalized.startsWith(prefix) && normalized.length > prefix.length,
    );
    if (!matchesPrefix || seen.has(normalized)) {
      continue;
    }
    seen.add(normalized);
    result.push(normalized);
  }
  return result;
}

export function parentDirOf(filePath: string | undefined): string | undefined {
  if (filePath === undefined) {
    return undefined;
  }
  const dir = path.dirname(filePath);
  return dir === '.' || dir.length === 0 ? undefined : dir;
}

export function resolveDefaultSessionTargets(
  input: SessionFootprintProbeInput,
): AgentFootprintTargets {
  const sessionFilePath = nonEmptyPath(input.sourcePath);
  const inspectPath = parentDirOf(sessionFilePath);
  return {
    ...(sessionFilePath === undefined ? {} : { sessionFilePath }),
    artifactPaths: [],
    trashableCandidatePaths: collectObservedEphemeralPaths(input.observedTempPaths),
    ...(inspectPath === undefined ? {} : { inspectPath }),
  };
}

/**
 * Universal fallback resolver for all current and future agents (Cursor, OpenCode,
 * Windsurf, Goose, Cline, WorkBuddy, DSH, Copilot, etc.) that do not require
 * agent-specific artifact directory mapping.
 */
export const genericFallbackResolver: AgentFootprintResolver = {
  id: 'generic-fallback',
  agentTypes: [],
  resolveTargets(input) {
    return resolveDefaultSessionTargets(input);
  },
};
