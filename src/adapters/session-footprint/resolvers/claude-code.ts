import path from 'node:path';
import type { AgentFootprintResolver } from '../types.js';
import {
  collectObservedEphemeralPaths,
  isSafeSingleSegmentId,
  nonEmptyPath,
  parentDirOf,
} from './generic-fallback.js';

export const claudeCodeFootprintResolver: AgentFootprintResolver = {
  id: 'claude-code',
  agentTypes: ['claude-code', 'claude'],
  resolveTargets(input, env) {
    const sessionFilePath = nonEmptyPath(input.sourcePath);
    const homeDir = nonEmptyPath(env.homeDir);
    const artifactPaths: string[] = [];

    if (sessionFilePath !== undefined && sessionFilePath.endsWith('.jsonl')) {
      const siblingSubagentsDir = sessionFilePath.slice(0, -'.jsonl'.length);
      if (siblingSubagentsDir.length > 0) {
        artifactPaths.push(siblingSubagentsDir);
      }
    }

    if (homeDir !== undefined && isSafeSingleSegmentId(input.sessionId)) {
      artifactPaths.push(path.join(homeDir, '.claude', 'file-history', input.sessionId));
    }

    const inspectPath = parentDirOf(sessionFilePath);
    return {
      ...(sessionFilePath === undefined ? {} : { sessionFilePath }),
      artifactPaths,
      trashableCandidatePaths: collectObservedEphemeralPaths(input.observedTempPaths),
      ...(inspectPath === undefined ? {} : { inspectPath }),
    };
  },
};
