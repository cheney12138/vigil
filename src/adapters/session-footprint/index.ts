import { lstat, readdir } from 'node:fs/promises';
import type { Stats } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import type { SessionDiskFootprint } from '../../domain/types.js';
import type {
  SessionFootprintProbeInput,
  SessionFootprintProbePort,
} from '../../ports/live.js';
import { antigravityFootprintResolver } from './resolvers/antigravity.js';
import { claudeCodeFootprintResolver } from './resolvers/claude-code.js';
import { codexFootprintResolver } from './resolvers/codex.js';
import {
  genericFallbackResolver,
  hasTraversalSegment,
  isSafeSingleSegmentId,
  nonEmptyPath,
} from './resolvers/generic-fallback.js';
import { piFootprintResolver } from './resolvers/pi.js';
import type { AgentFootprintResolver, FootprintResolverEnv } from './types.js';

export type {
  AgentFootprintResolver,
  AgentFootprintTargets,
  FootprintResolverEnv,
} from './types.js';
export {
  antigravityFootprintResolver,
  claudeCodeFootprintResolver,
  codexFootprintResolver,
  genericFallbackResolver,
  piFootprintResolver,
};

const DEFAULT_MAX_WALK_DEPTH = 4;
const DEFAULT_MAX_WALK_ENTRIES = 2000;
const MAX_TRASHABLE_PATHS = 50;

const SYSTEM_EPHEMERAL_PREFIXES: readonly string[] = [
  '/tmp/',
  '/private/tmp/',
  '/var/folders/',
];

export interface IsSafeTrashablePathGuard {
  readonly cwd?: string;
  readonly sourcePath?: string;
  readonly homeDir: string;
}

export interface SessionFootprintRegistryOptions {
  readonly homeDir?: string;
  readonly now?: () => number;
  readonly maxWalkDepth?: number;
  readonly maxWalkEntries?: number;
  readonly resolvers?: readonly AgentFootprintResolver[];
}

function normalizePosixAbs(rawPath: string): string {
  const forward = rawPath.trim().replace(/\\/gu, '/');
  const normalized = path.posix.normalize(forward);
  if (normalized.length > 1 && normalized.endsWith('/')) {
    return normalized.slice(0, -1);
  }
  return normalized;
}

function normalizeOptionalAbs(rawPath: string | undefined): string | undefined {
  const trimmed = nonEmptyPath(rawPath);
  if (trimmed === undefined || trimmed.includes('\0') || hasTraversalSegment(trimmed)) {
    return undefined;
  }
  const normalized = normalizePosixAbs(trimmed);
  return path.posix.isAbsolute(normalized) ? normalized : undefined;
}

function canonicalComparePath(normalizedAbsPath: string): string {
  if (normalizedAbsPath === '/private/tmp') {
    return '/tmp';
  }
  if (normalizedAbsPath.startsWith('/private/tmp/')) {
    return `/tmp/${normalizedAbsPath.slice('/private/tmp/'.length)}`;
  }
  if (normalizedAbsPath === '/private/var/folders') {
    return '/var/folders';
  }
  if (normalizedAbsPath.startsWith('/private/var/folders/')) {
    return `/var/folders/${normalizedAbsPath.slice('/private/var/folders/'.length)}`;
  }
  return normalizedAbsPath;
}

function isSameOrInside(candidate: string, parent: string): boolean {
  if (candidate === parent) {
    return true;
  }
  if (parent === '/') {
    return candidate.startsWith('/');
  }
  return candidate.startsWith(`${parent}/`);
}

function isStrictlyInside(candidate: string, parent: string): boolean {
  if (candidate === parent) {
    return false;
  }
  if (parent === '/') {
    return candidate.startsWith('/') && candidate.length > 1;
  }
  return candidate.startsWith(`${parent}/`);
}

/**
 * Strict security allowlist guard for macOS Trash candidates.
 *
 * Rejects relative paths, `..` traversal, `/`, `homeDir`, `cwd` (and anything
 * inside or enclosing `cwd`), `.git` directories, and `sourcePath` (or any
 * ancestor/descendant of `sourcePath`). Permits only explicit `/tmp/`,
 * `/private/tmp/`, `/var/folders/` paths (outside `homeDir`) and
 * `<homeDir>/.gemini/antigravity/brain/<single-segment>/scratch`.
 */
export function isSafeTrashablePath(
  candidatePath: string,
  guard: IsSafeTrashablePathGuard,
): boolean {
  const trimmed = nonEmptyPath(candidatePath);
  if (trimmed === undefined || trimmed.includes('\0') || hasTraversalSegment(trimmed)) {
    return false;
  }
  const forward = trimmed.replace(/\\/gu, '/');
  if (!path.posix.isAbsolute(forward)) {
    return false;
  }
  const normalized = normalizePosixAbs(forward);
  if (normalized === '/' || normalized.split('/').includes('.git')) {
    return false;
  }

  const compareCandidate = canonicalComparePath(normalized);
  const normHome = normalizeOptionalAbs(guard.homeDir);
  if (normHome !== undefined) {
    const compareHome = canonicalComparePath(normHome);
    if (compareCandidate === compareHome) {
      return false;
    }
  }

  const normCwd = normalizeOptionalAbs(guard.cwd);
  if (normCwd !== undefined) {
    const compareCwd = canonicalComparePath(normCwd);
    if (
      isSameOrInside(compareCandidate, compareCwd) ||
      isSameOrInside(compareCwd, compareCandidate)
    ) {
      return false;
    }
  }

  const normSource = normalizeOptionalAbs(guard.sourcePath);
  if (normSource !== undefined) {
    const compareSource = canonicalComparePath(normSource);
    if (
      isSameOrInside(compareCandidate, compareSource) ||
      isSameOrInside(compareSource, compareCandidate)
    ) {
      return false;
    }
  }

  if (normHome !== undefined) {
    const agyBrainPrefix = `${normHome}/.gemini/antigravity/brain/`;
    if (normalized.startsWith(agyBrainPrefix)) {
      const rest = normalized.slice(agyBrainPrefix.length);
      const segments = rest.split('/');
      const sessionSeg = segments[0];
      const childSeg = segments[1];
      return isSafeSingleSegmentId(sessionSeg) && childSeg === 'scratch';
    }
    if (isStrictlyInside(compareCandidate, canonicalComparePath(normHome))) {
      return false;
    }
  }

  return SYSTEM_EPHEMERAL_PREFIXES.some(
    (prefix) => normalized.startsWith(prefix) && normalized.length > prefix.length,
  );
}

interface WalkBudget {
  remaining: number;
}

async function safeLstat(targetPath: string): Promise<Stats | undefined> {
  try {
    const stat = await lstat(targetPath);
    return stat.isSymbolicLink() ? undefined : stat;
  } catch {
    return undefined;
  }
}

function fileIdentity(filePath: string, stat: Stats): string {
  return stat.ino > 0 ? `${stat.dev}:${stat.ino}` : normalizePosixAbs(filePath);
}

async function walkDirectoryFiles(
  rootDir: string,
  maxDepth: number,
  budget: WalkBudget,
  onFile: (filePath: string, stat: Stats) => void,
): Promise<void> {
  if (maxDepth <= 0 || budget.remaining <= 0) {
    return;
  }

  const stack: Array<{ readonly dir: string; readonly depth: number }> = [
    { dir: rootDir, depth: 0 },
  ];

  while (stack.length > 0 && budget.remaining > 0) {
    const current = stack.pop();
    if (current === undefined) {
      break;
    }
    let entries;
    try {
      entries = await readdir(current.dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (budget.remaining <= 0) {
        break;
      }
      if (entry.isSymbolicLink()) {
        continue;
      }
      budget.remaining -= 1;
      const entryPath = path.join(current.dir, entry.name);
      if (entry.isDirectory()) {
        if (current.depth + 1 < maxDepth) {
          stack.push({ dir: entryPath, depth: current.depth + 1 });
        }
        continue;
      }
      if (entry.isFile()) {
        const stat = await safeLstat(entryPath);
        if (stat !== undefined && stat.isFile()) {
          onFile(entryPath, stat);
        }
      }
    }
  }
}

function dedupeNormalizedPaths(paths: readonly string[]): readonly string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const raw of paths) {
    const normalized = normalizeOptionalAbs(raw);
    if (normalized === undefined || seen.has(normalized)) {
      continue;
    }
    seen.add(normalized);
    result.push(normalized);
  }
  return result;
}

function positiveIntOrDefault(value: number | undefined, fallback: number): number {
  return value !== undefined && Number.isFinite(value) && value >= 0
    ? Math.floor(value)
    : fallback;
}

/**
 * Extensible, read-only SessionFootprintProbePort registry.
 *
 * Delegates target path calculation to zero-I/O per-agent resolvers (with a
 * universal generic fallback for unknown agents) and executes all bounded,
 * symlink-safe FS walking centrally.
 */
export class SessionFootprintRegistry implements SessionFootprintProbePort {
  private readonly resolversByAgentType = new Map<string, AgentFootprintResolver>();
  private fallbackResolver: AgentFootprintResolver = genericFallbackResolver;
  private readonly homeDir: string;
  private readonly nowFn: () => number;
  private readonly maxWalkDepth: number;
  private readonly maxWalkEntries: number;

  constructor(options: SessionFootprintRegistryOptions = {}) {
    this.homeDir = nonEmptyPath(options.homeDir) ?? homedir();
    this.nowFn = options.now ?? (() => Date.now());
    this.maxWalkDepth = positiveIntOrDefault(options.maxWalkDepth, DEFAULT_MAX_WALK_DEPTH);
    this.maxWalkEntries = positiveIntOrDefault(options.maxWalkEntries, DEFAULT_MAX_WALK_ENTRIES);

    if (options.resolvers !== undefined) {
      for (const resolver of options.resolvers) {
        this.register(resolver);
      }
    }
  }

  register(resolver: AgentFootprintResolver): this {
    if (resolver.agentTypes.length === 0) {
      this.fallbackResolver = resolver;
      return this;
    }
    for (const rawAlias of resolver.agentTypes) {
      const alias = rawAlias.trim().toLowerCase();
      if (alias === '*') {
        this.fallbackResolver = resolver;
      } else if (alias.length > 0) {
        this.resolversByAgentType.set(alias, resolver);
      }
    }
    return this;
  }

  resolveForAgent(agentType: string): AgentFootprintResolver {
    const normalized = agentType.trim().toLowerCase();
    return this.resolversByAgentType.get(normalized) ?? this.fallbackResolver;
  }

  async probe(input: SessionFootprintProbeInput): Promise<SessionDiskFootprint | undefined> {
    const env: FootprintResolverEnv = { homeDir: this.homeDir };
    const resolver = this.resolveForAgent(input.agentType);
    const targets = resolver.resolveTargets(input, env);

    const guard: IsSafeTrashablePathGuard = {
      homeDir: this.homeDir,
      ...(nonEmptyPath(input.cwd) === undefined ? {} : { cwd: input.cwd }),
      ...(nonEmptyPath(input.sourcePath) === undefined ? {} : { sourcePath: input.sourcePath }),
    };

    const budget: WalkBudget = { remaining: this.maxWalkEntries };
    const totalSeen = new Set<string>();
    const tempSeen = new Set<string>();

    let sessionFileBytes = 0;
    let artifactDirBytes = 0;
    let tempFileCount = 0;
    let tempFileBytes = 0;
    let totalBytes = 0;

    // 1. Primary session transcript / DB file (never trashable)
    const normalizedSessionFile = normalizeOptionalAbs(targets.sessionFilePath);
    if (normalizedSessionFile !== undefined && budget.remaining > 0) {
      budget.remaining -= 1;
      const stat = await safeLstat(normalizedSessionFile);
      if (stat !== undefined && stat.isFile()) {
        sessionFileBytes = stat.size;
        totalBytes += stat.size;
        totalSeen.add(fileIdentity(normalizedSessionFile, stat));
      }
    }

    // 2. Strictly allowlisted trashable ephemeral scratch/temp paths
    const trashablePaths: string[] = [];
    const trashableSet = new Set<string>();
    const safeCandidates = dedupeNormalizedPaths(targets.trashableCandidatePaths).filter((candidate) =>
      isSafeTrashablePath(candidate, guard),
    );

    for (const candidate of safeCandidates) {
      if (budget.remaining <= 0) {
        break;
      }
      budget.remaining -= 1;
      const stat = await safeLstat(candidate);
      if (stat === undefined) {
        continue;
      }
      if (stat.isFile()) {
        const id = fileIdentity(candidate, stat);
        if (!tempSeen.has(id)) {
          tempSeen.add(id);
          tempFileCount += 1;
          tempFileBytes += stat.size;
        }
        if (!totalSeen.has(id)) {
          totalSeen.add(id);
          totalBytes += stat.size;
        }
        if (!trashableSet.has(candidate) && trashablePaths.length < MAX_TRASHABLE_PATHS) {
          trashableSet.add(candidate);
          trashablePaths.push(candidate);
        }
      } else if (stat.isDirectory()) {
        let dirFileCount = 0;
        await walkDirectoryFiles(candidate, this.maxWalkDepth, budget, (filePath, fileStat) => {
          dirFileCount += 1;
          const id = fileIdentity(filePath, fileStat);
          if (!tempSeen.has(id)) {
            tempSeen.add(id);
            tempFileCount += 1;
            tempFileBytes += fileStat.size;
          }
          if (!totalSeen.has(id)) {
            totalSeen.add(id);
            totalBytes += fileStat.size;
          }
        });
        if (
          dirFileCount > 0 &&
          !trashableSet.has(candidate) &&
          trashablePaths.length < MAX_TRASHABLE_PATHS
        ) {
          trashableSet.add(candidate);
          trashablePaths.push(candidate);
        }
      }
    }

    // 3. Associated artifact/brain/subagent paths (deduped against sessionFile & trashables)
    const artifactRoots = dedupeNormalizedPaths(targets.artifactPaths);
    for (const artifactRoot of artifactRoots) {
      if (budget.remaining <= 0) {
        break;
      }
      budget.remaining -= 1;
      const stat = await safeLstat(artifactRoot);
      if (stat === undefined) {
        continue;
      }
      if (stat.isFile()) {
        const id = fileIdentity(artifactRoot, stat);
        if (!totalSeen.has(id)) {
          totalSeen.add(id);
          artifactDirBytes += stat.size;
          totalBytes += stat.size;
        }
      } else if (stat.isDirectory()) {
        await walkDirectoryFiles(artifactRoot, this.maxWalkDepth, budget, (filePath, fileStat) => {
          const id = fileIdentity(filePath, fileStat);
          if (!totalSeen.has(id)) {
            totalSeen.add(id);
            artifactDirBytes += fileStat.size;
            totalBytes += fileStat.size;
          }
        });
      }
    }

    // 4. Inspect path (only include if it exists and is not a symlink)
    let resolvedInspectPath: string | undefined;
    const candidateInspectPath = normalizeOptionalAbs(targets.inspectPath);
    if (candidateInspectPath !== undefined) {
      const inspectStat = await safeLstat(candidateInspectPath);
      if (inspectStat !== undefined) {
        resolvedInspectPath = candidateInspectPath;
      }
    }

    if (
      totalBytes === 0 &&
      tempFileCount === 0 &&
      trashablePaths.length === 0 &&
      resolvedInspectPath === undefined
    ) {
      return undefined;
    }

    return {
      sessionFileBytes,
      artifactDirBytes,
      tempFileCount,
      tempFileBytes,
      totalBytes,
      ...(resolvedInspectPath === undefined ? {} : { inspectPath: resolvedInspectPath }),
      trashablePaths,
      measuredAt: this.nowFn(),
    };
  }
}

export function createDefaultSessionFootprintProbe(
  options: SessionFootprintRegistryOptions = {},
): SessionFootprintRegistry {
  const registry = new SessionFootprintRegistry(options);
  if (options.resolvers === undefined) {
    registry
      .register(antigravityFootprintResolver)
      .register(claudeCodeFootprintResolver)
      .register(piFootprintResolver)
      .register(codexFootprintResolver)
      .register(genericFallbackResolver);
  }
  return registry;
}
