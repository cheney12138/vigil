import path from 'node:path';
import type { AgentFootprintResolver } from '../types.js';
import {
  collectObservedEphemeralPaths,
  isSafeSingleSegmentId,
  nonEmptyPath,
  parentDirOf,
} from './generic-fallback.js';

function isProtectedAntigravityPath(candidatePath: string, sourcePath: string | undefined): boolean {
  const normalized = path.posix.normalize(candidatePath.replace(/\\/gu, '/'));
  if (
    normalized.includes('/.system_generated/logs') ||
    normalized.endsWith('/transcript.jsonl')
  ) {
    return true;
  }
  if (sourcePath !== undefined) {
    const normalizedSource = path.posix.normalize(sourcePath.replace(/\\/gu, '/'));
    if (
      normalized === normalizedSource ||
      normalized.startsWith(`${normalizedSource}/`) ||
      normalizedSource.startsWith(`${normalized}/`)
    ) {
      return true;
    }
  }
  return false;
}

export const antigravityFootprintResolver: AgentFootprintResolver = {
  id: 'antigravity',
  agentTypes: ['antigravity', 'agy'],
  resolveTargets(input, env) {
    const sessionFilePath = nonEmptyPath(input.sourcePath);
    const homeDir = nonEmptyPath(env.homeDir);
    const observedTemp = collectObservedEphemeralPaths(input.observedTempPaths).filter(
      (candidate) => !isProtectedAntigravityPath(candidate, sessionFilePath),
    );

    if (homeDir !== undefined && isSafeSingleSegmentId(input.sessionId)) {
      const brainDir = path.join(homeDir, '.gemini', 'antigravity', 'brain', input.sessionId);
      const scratchDir = path.join(brainDir, 'scratch');
      const trashableCandidatePaths = isProtectedAntigravityPath(scratchDir, sessionFilePath)
        ? observedTemp
        : [scratchDir, ...observedTemp];

      return {
        ...(sessionFilePath === undefined ? {} : { sessionFilePath }),
        artifactPaths: [brainDir],
        trashableCandidatePaths,
        inspectPath: brainDir,
      };
    }

    const inspectPath = parentDirOf(sessionFilePath);
    return {
      ...(sessionFilePath === undefined ? {} : { sessionFilePath }),
      artifactPaths: [],
      trashableCandidatePaths: observedTemp,
      ...(inspectPath === undefined ? {} : { inspectPath }),
    };
  },
};
