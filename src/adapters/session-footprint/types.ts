import type { SessionFootprintProbeInput } from '../../ports/live.js';

export interface FootprintResolverEnv {
  readonly homeDir: string;
}

export interface AgentFootprintTargets {
  /** Primary session transcript/DB file path (counted in sessionFileBytes, NEVER trashable). */
  readonly sessionFilePath?: string;
  /** Read-only artifact/brain/subagent directories or files belonging to this session (counted in artifactDirBytes). */
  readonly artifactPaths: readonly string[];
  /** Strictly safe ephemeral scratch/temp file or directory paths eligible for macOS Trash. */
  readonly trashableCandidatePaths: readonly string[];
  /** Primary folder/file path to reveal in Finder. */
  readonly inspectPath?: string;
}

export interface AgentFootprintResolver {
  readonly id: string;
  /** Normalized lowercase agentType aliases handled by this resolver (e.g. ['antigravity', 'agy']). */
  readonly agentTypes: readonly string[];
  resolveTargets(input: SessionFootprintProbeInput, env: FootprintResolverEnv): AgentFootprintTargets;
}
