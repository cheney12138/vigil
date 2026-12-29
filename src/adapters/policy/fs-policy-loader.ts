// ============================================================================
// FsPolicyLoader — Read-Only Filesystem Loader & Evaluator for @agentpulse/policy
//
// Reads optional 3-layer declarative policies with mtime caching:
//   1. Global (~/.agentpulse/rules.json)
//   2. Private Project (~/.vigil/projects/<slug>/rules.json)
//   3. Repo (<cwd>/.agentpulse/rules.json)
// Fail-safe: missing or malformed files degrade gracefully to EMPTY_POLICY.
// ============================================================================

import { execFile } from 'node:child_process';
import { readFileSync, realpathSync, statSync } from 'node:fs';
import { readFile, realpath, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';

import {
  EMPTY_POLICY,
  evaluateCodeRules,
  evaluateDeliveryContractExemptions,
  evaluateDeliveryContracts,
  matchAnyGlob,
  mergePolicies,
  normalizePolicyPath,
  parsePolicyJson,
  type AgentPulsePolicy,
  type ExecutedVerifyCommand,
  type MutatedFileContent,
  type PolicyRuleOriginScope,
} from '@agentpulse/policy';

import type { WorkWave, WorkspacePolicyEvaluation } from '../../domain/types.js';
import {
  isProjectExcludedSync,
  resolveCanonicalProjectRootSync,
  resolveProjectMatchPathsSync,
  vigilProjectPolicyPath,
  type VigilPathOptions,
} from '../managed-artifacts/paths.js';

const POLICY_REL_PATH = join('.agentpulse', 'rules.json');
const MAX_POLICY_FILE_BYTES = 256 * 1024;
const MAX_CODE_SCAN_BYTES = 256 * 1024;
const MAX_SCANNED_FILES = 32;
const GIT_TIMEOUT_MS = 1500;
const GIT_SMALL_MAX_BUFFER = 256 * 1024;
const GIT_DIFF_MAX_BUFFER = 2 * 1024 * 1024;
const WAVE_COMMIT_GRACE_MS = 5_000;

interface GitExecResult {
  readonly ok: boolean;
  readonly stdout: string;
  readonly timedOut?: boolean;
  readonly code?: number | string | null;
}

function buildGitEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env['GIT_DIR'];
  delete env['GIT_WORK_TREE'];
  delete env['GIT_INDEX_FILE'];
  delete env['GIT_PREFIX'];
  env['GIT_OPTIONAL_LOCKS'] = '0';
  env['GIT_TERMINAL_PROMPT'] = '0';
  env['GIT_PAGER'] = 'cat';
  return env;
}

function runGit(
  args: readonly string[],
  maxBuffer: number,
  timeout = GIT_TIMEOUT_MS,
): Promise<GitExecResult> {
  return new Promise<GitExecResult>((resolveResult) => {
    execFile(
      'git',
      [...args],
      {
        timeout,
        maxBuffer,
        encoding: 'utf8',
        windowsHide: true,
        env: buildGitEnv(),
      },
      (error, stdout) => {
        if (error) {
          const errObj = error as NodeJS.ErrnoException & { killed?: boolean };
          resolveResult({
            ok: false,
            stdout: '',
            timedOut: errObj.killed === true,
            code: errObj.code ?? null,
          });
          return;
        }
        resolveResult({
          ok: true,
          stdout: typeof stdout === 'string' ? stdout : String(stdout),
          code: 0,
        });
      },
    );
  });
}

function unquoteGitPath(raw: string): string {
  const trimmed = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    const inner = trimmed.slice(1, -1);
    const bytes: number[] = [];
    for (let i = 0; i < inner.length; i += 1) {
      const ch = inner[i];
      if (ch === '\\' && i + 1 < inner.length) {
        const next = inner[i + 1] ?? '';
        if (next >= '0' && next <= '7') {
          let oct = next;
          if (i + 2 < inner.length && (inner[i + 2] ?? '') >= '0' && (inner[i + 2] ?? '') <= '7') {
            oct += inner[i + 2] ?? '';
            if (
              i + 3 < inner.length &&
              (inner[i + 3] ?? '') >= '0' &&
              (inner[i + 3] ?? '') <= '7'
            ) {
              oct += inner[i + 3] ?? '';
              i += 3;
            } else {
              i += 2;
            }
          } else {
            i += 1;
          }
          bytes.push(parseInt(oct, 8) & 0xff);
          continue;
        }
        i += 1;
        switch (next) {
          case 'n':
            bytes.push(0x0a);
            break;
          case 'r':
            bytes.push(0x0d);
            break;
          case 't':
            bytes.push(0x09);
            break;
          case 'b':
            bytes.push(0x08);
            break;
          case 'f':
            bytes.push(0x0c);
            break;
          case 'v':
            bytes.push(0x0b);
            break;
          case 'a':
            bytes.push(0x07);
            break;
          case '\\':
          case '"':
            bytes.push(next.charCodeAt(0));
            break;
          default:
            bytes.push(...Buffer.from(next, 'utf8'));
            break;
        }
        continue;
      }
      bytes.push(...Buffer.from(ch ?? '', 'utf8'));
    }
    return Buffer.from(bytes).toString('utf8');
  }
  return trimmed;
}

const UNIFIED_HUNK_HEADER_RE = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;

/**
 * Parses multi-file `git diff --unified=0 --no-color` / `git show --unified=0 --no-color --format=`
 * output into a map from normalized repo-relative path to its added 1-indexed line numbers.
 * Files present in `+++ b/<path>` are always recorded (empty set for pure-deletion hunks).
 */
export function parseUnifiedDiffAddedLinesByFile(diffText: string): Map<string, Set<number>> {
  const result = new Map<string, Set<number>>();
  if (diffText.length === 0) return result;

  const lines = diffText.split('\n');
  let currentFile: string | undefined;
  let inHunk = false;
  let remainingRemoved = 0;
  let remainingAdded = 0;

  for (const rawLine of lines) {
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;

    if (line.startsWith('diff --git ')) {
      currentFile = undefined;
      inHunk = false;
      remainingRemoved = 0;
      remainingAdded = 0;
      continue;
    }

    if (line.startsWith('@@ ')) {
      const match = UNIFIED_HUNK_HEADER_RE.exec(line);
      if (match !== null) {
        const removedCount = match[2] === undefined ? 1 : parseInt(match[2], 10);
        const start = parseInt(match[3] ?? '0', 10);
        const count = match[4] === undefined ? 1 : parseInt(match[4], 10);
        if (currentFile !== undefined) {
          let lineSet = result.get(currentFile);
          if (lineSet === undefined) {
            lineSet = new Set<number>();
            result.set(currentFile, lineSet);
          }
          if (count > 0 && Number.isFinite(start) && start > 0) {
            for (let i = 0; i < count; i += 1) {
              lineSet.add(start + i);
            }
          }
        }
        remainingRemoved = Number.isFinite(removedCount) && removedCount > 0 ? removedCount : 0;
        remainingAdded = Number.isFinite(count) && count > 0 ? count : 0;
        inHunk = remainingRemoved > 0 || remainingAdded > 0;
        continue;
      }
    }

    if (inHunk) {
      if (line.startsWith('+')) {
        if (remainingAdded > 0) remainingAdded -= 1;
      } else if (line.startsWith('-')) {
        if (remainingRemoved > 0) remainingRemoved -= 1;
      } else if (line.startsWith(' ')) {
        if (remainingAdded > 0) remainingAdded -= 1;
        if (remainingRemoved > 0) remainingRemoved -= 1;
      } else if (!line.startsWith('\\')) {
        inHunk = false;
        remainingRemoved = 0;
        remainingAdded = 0;
      }
      if (remainingAdded === 0 && remainingRemoved === 0) {
        inHunk = false;
      }
      if (inHunk || line.startsWith('+') || line.startsWith('-') || line.startsWith(' ') || line.startsWith('\\')) {
        continue;
      }
    }

    if (line.startsWith('+++ ')) {
      const target = unquoteGitPath(line.slice(4));
      if (target === '/dev/null') {
        currentFile = undefined;
        continue;
      }
      const stripped = target.startsWith('b/') ? target.slice(2) : target;
      const normalized = normalizePolicyPath(stripped);
      if (normalized.length > 0) {
        currentFile = normalized;
        if (!result.has(normalized)) {
          result.set(normalized, new Set<number>());
        }
      } else {
        currentFile = undefined;
      }
    }
  }

  return result;
}

interface ScannedFileEntry {
  readonly index: number;
  readonly relPath: string;
  readonly realTarget: string;
  readonly content: string;
  readonly waveAddedLineNumbers?: ReadonlySet<number>;
}

interface RepoScopedDiffResult {
  readonly untrackedPaths: Set<string>;
  readonly restricted: boolean;
  readonly dirtyAddedMap: Map<string, Set<number>>;
  readonly committedAddedMap: Map<string, Set<number>>;
}

function parsePorcelainNewFiles(stdout: string, includeStagedAdded = false): Set<string> {
  const newFiles = new Set<string>();
  if (stdout.length === 0) return newFiles;
  const tokens = stdout.split('\0');
  for (let i = 0; i < tokens.length; i += 1) {
    const entry = tokens[i] ?? '';
    if (entry.length < 4) continue;
    const status = entry.slice(0, 2);
    const filePath = entry.slice(3);
    if (status === '??' || (includeStagedAdded && status[0] === 'A')) {
      const normalized = normalizePolicyPath(filePath);
      if (normalized.length > 0) {
        newFiles.add(normalized);
      }
    }
    if (status[0] === 'R' || status[0] === 'C') {
      i += 1;
    }
  }
  return newFiles;
}

async function resolveGitAddedLinesForRepo(
  repoRoot: string,
  repoRelPaths: readonly string[],
  waveStartedAt: number,
): Promise<RepoScopedDiffResult> {
  const degradeSafe = (untrackedPaths: Set<string>): RepoScopedDiffResult => ({
    untrackedPaths,
    restricted: true,
    dirtyAddedMap: new Map<string, Set<number>>(),
    committedAddedMap: new Map<string, Set<number>>(),
  });

  if (repoRelPaths.length === 0) {
    return degradeSafe(new Set<string>());
  }

  const statusRes = await runGit(
    ['-C', repoRoot, '-c', 'core.quotePath=false', 'status', '--porcelain', '-uall', '-z', '--', ...repoRelPaths],
    GIT_DIFF_MAX_BUFFER,
  );
  if (!statusRes.ok) {
    // Inside a confirmed git repo, never fail-open to scanning legacy code in full.
    return degradeSafe(new Set<string>());
  }

  const untrackedPaths = parsePorcelainNewFiles(statusRes.stdout, false);
  const trackedPaths = repoRelPaths.filter((p) => !untrackedPaths.has(p));
  if (trackedPaths.length === 0) {
    return {
      untrackedPaths,
      restricted: true,
      dirtyAddedMap: new Map<string, Set<number>>(),
      committedAddedMap: new Map<string, Set<number>>(),
    };
  }

  const headRes = await runGit(
    ['-C', repoRoot, 'rev-parse', '--verify', '--quiet', 'HEAD'],
    GIT_SMALL_MAX_BUFFER,
  );
  if (!headRes.ok) {
    if (!headRes.timedOut && headRes.code === 1) {
      // Unborn branch (initial commit not yet made): staged 'A' and untracked '??' files are all brand-new.
      const initialNewFiles = parsePorcelainNewFiles(statusRes.stdout, true);
      return degradeSafe(initialNewFiles);
    }
    return degradeSafe(untrackedPaths);
  }

  const diffHeadRes = await runGit(
    [
      '-C',
      repoRoot,
      '-c',
      'core.quotePath=false',
      'diff',
      '--unified=0',
      '--no-color',
      'HEAD',
      '--',
      ...trackedPaths,
    ],
    GIT_DIFF_MAX_BUFFER,
  );
  if (!diffHeadRes.ok) {
    // Timeout or buffer overflow: keep untracked files full-scanned, degrade tracked files safely.
    return degradeSafe(untrackedPaths);
  }

  const dirtyAddedMap = parseUnifiedDiffAddedLinesByFile(diffHeadRes.stdout);
  const cleanTrackedPaths = trackedPaths.filter((p) => !dirtyAddedMap.has(p));
  let committedAddedMap = new Map<string, Set<number>>();

  if (cleanTrackedPaths.length > 0) {
    const waveFloorMs = waveStartedAt - WAVE_COMMIT_GRACE_MS;
    const sinceSec = Math.max(0, Math.floor(waveFloorMs / 1000));
    const logRes = await runGit(
      [
        '-C',
        repoRoot,
        'log',
        '--format=%H%x09%ct%x09%P',
        `--since=${sinceSec}`,
        'HEAD',
        '--',
        ...cleanTrackedPaths,
      ],
      GIT_SMALL_MAX_BUFFER,
    );
    if (logRes.ok && logRes.stdout.trim().length > 0) {
      const waveCommits: Array<{ readonly sha: string; readonly hasParent: boolean }> = [];
      for (const rawLine of logRes.stdout.split('\n')) {
        const line = rawLine.trim();
        if (line.length === 0) continue;
        const parts = line.split('\t');
        const sha = (parts[0] ?? '').trim();
        const commitSec = Number((parts[1] ?? '').trim());
        const hasParent = (parts[2] ?? '').trim().length > 0;
        if (sha.length > 0 && Number.isFinite(commitSec) && commitSec * 1000 >= waveFloorMs) {
          waveCommits.push({ sha, hasParent });
        }
      }
      // Never expand back into an initial root commit when newer commits exist on the branch
      while (waveCommits.length > 1 && !waveCommits[waveCommits.length - 1]!.hasParent) {
        waveCommits.pop();
      }
      const earliest = waveCommits[waveCommits.length - 1];
      if (earliest !== undefined) {
        const committedDiffRes = earliest.hasParent
          ? await runGit(
              [
                '-C',
                repoRoot,
                '-c',
                'core.quotePath=false',
                'diff',
                '--unified=0',
                '--no-color',
                `${earliest.sha}^..HEAD`,
                '--',
                ...cleanTrackedPaths,
              ],
              GIT_DIFF_MAX_BUFFER,
            )
          : await runGit(
              [
                '-C',
                repoRoot,
                '-c',
                'core.quotePath=false',
                'show',
                '--unified=0',
                '--no-color',
                '--format=',
                earliest.sha,
                '--',
                ...cleanTrackedPaths,
              ],
              GIT_DIFF_MAX_BUFFER,
            );
        if (committedDiffRes.ok) {
          committedAddedMap = parseUnifiedDiffAddedLinesByFile(committedDiffRes.stdout);
        }
      }
    }
  }

  return {
    untrackedPaths,
    restricted: true,
    dirtyAddedMap,
    committedAddedMap,
  };
}

interface CachedPolicyFile {
  readonly cacheKey: string;
  readonly policy: AgentPulsePolicy;
}

export function defaultGlobalPolicyPath(homeDir = homedir()): string {
  return join(homeDir, POLICY_REL_PATH);
}

export function privateProjectPolicyPath(
  cwd: string,
  options?: { readonly homeDir?: string; readonly vigilRoot?: string },
): string {
  return vigilProjectPolicyPath(cwd, options);
}

export function repoPolicyPath(cwd: string): string {
  return join(resolveCanonicalProjectRootSync(cwd), POLICY_REL_PATH);
}

function readPolicyFileSync(filePath: string): AgentPulsePolicy | undefined {
  try {
    const info = statSync(filePath);
    if (!info.isFile() || info.size > MAX_POLICY_FILE_BYTES) {
      return undefined;
    }
    const raw = readFileSync(filePath, 'utf8');
    return parsePolicyJson(raw);
  } catch {
    return undefined;
  }
}

function tagPolicyOriginScope(
  policy: AgentPulsePolicy | undefined,
  scope: PolicyRuleOriginScope,
): AgentPulsePolicy | undefined {
  if (policy === undefined) return undefined;
  if (policy.commandGuards.length === 0) return policy;
  return {
    ...policy,
    commandGuards: policy.commandGuards.map((rule) => ({ ...rule, originScope: scope })),
  };
}

function filterExcludedGlobalPolicy(
  policy: AgentPulsePolicy | undefined,
  projectPaths: readonly string[],
  homeDir?: string,
): AgentPulsePolicy | undefined {
  if (policy === undefined || projectPaths.length === 0) return policy;
  const commandGuards = policy.commandGuards.filter(
    (rule) => !isProjectExcludedSync(rule.excludeProjects, projectPaths, homeDir),
  );
  const codeRules = policy.codeRules.filter(
    (rule) => !isProjectExcludedSync(rule.excludeProjects, projectPaths, homeDir),
  );
  const deliveryContracts = policy.deliveryContracts.filter(
    (rule) => !isProjectExcludedSync(rule.excludeProjects, projectPaths, homeDir),
  );
  if (
    commandGuards.length === policy.commandGuards.length &&
    codeRules.length === policy.codeRules.length &&
    deliveryContracts.length === policy.deliveryContracts.length
  ) {
    return policy;
  }
  return {
    ...policy,
    commandGuards,
    codeRules,
    deliveryContracts,
  };
}

function mergeThreeLayerPolicies(
  globalPolicy: AgentPulsePolicy | undefined,
  privateProjectPolicy: AgentPulsePolicy | undefined,
  repoPolicy: AgentPulsePolicy | undefined,
): AgentPulsePolicy {
  if (
    globalPolicy === undefined &&
    privateProjectPolicy === undefined &&
    repoPolicy === undefined
  ) {
    return EMPTY_POLICY;
  }
  const mergedPrivate =
    privateProjectPolicy !== undefined
      ? mergePolicies(globalPolicy, privateProjectPolicy, { allowDowngrade: true })
      : globalPolicy;
  return mergePolicies(mergedPrivate, repoPolicy, { allowDowngrade: false });
}

/**
 * Ultra-fast synchronous 3-layer merged policy loader for hooks (<1ms when absent).
 * Precedence: Global -> Private Project (~/.vigil/projects/<slug>/rules.json) -> Repo.
 * Never throws; returns EMPTY_POLICY on any missing or malformed file.
 */
export function loadMergedPolicySync(
  cwd: string | undefined,
  globalPolicyPath?: string,
  options?: { readonly homeDir?: string; readonly vigilRoot?: string },
): AgentPulsePolicy {
  const resolvedGlobalPath =
    globalPolicyPath ?? defaultGlobalPolicyPath(options?.homeDir);
  const globalPolicy = readPolicyFileSync(resolvedGlobalPath);
  const trimmedCwd = typeof cwd === 'string' ? cwd.trim() : '';
  const projectPaths =
    trimmedCwd.length > 0 ? resolveProjectMatchPathsSync(trimmedCwd) : [];
  const canonicalCwd =
    trimmedCwd.length > 0 ? resolveCanonicalProjectRootSync(trimmedCwd) : '';
  const privateProjectPolicy =
    canonicalCwd.length > 0
      ? readPolicyFileSync(privateProjectPolicyPath(canonicalCwd, options))
      : undefined;
  const repoPolicy =
    canonicalCwd.length > 0 ? readPolicyFileSync(repoPolicyPath(canonicalCwd)) : undefined;
  return mergeThreeLayerPolicies(
    tagPolicyOriginScope(
      filterExcludedGlobalPolicy(globalPolicy, projectPaths, options?.homeDir),
      'global',
    ),
    tagPolicyOriginScope(privateProjectPolicy, 'private_project'),
    tagPolicyOriginScope(repoPolicy, 'repo'),
  );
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

function toRelativeProjectPath(rawPath: string, cwd: string): string {
  const trimmed = rawPath.trim();
  if (trimmed.length === 0) return '';
  const slashInput = trimmed.replace(/\\/gu, '/');
  const resolvedCwd = resolve(cwd);
  const resolvedTarget = resolve(resolvedCwd, slashInput);
  const rel = relative(resolvedCwd, resolvedTarget).replace(/\\/gu, '/');
  if (rel.length > 0 && rel !== '.' && rel !== '..' && !rel.startsWith('../') && !isAbsolute(rel)) {
    return normalizePolicyPath(rel);
  }
  if (isAbsolute(slashInput)) {
    try {
      const realCwd = realpathSync(resolvedCwd);
      const realTarget = resolveExistingAncestorSync(resolvedTarget);
      const relFromReal = relative(realCwd, realTarget).replace(/\\/gu, '/');
      if (
        relFromReal.length > 0 &&
        relFromReal !== '.' &&
        relFromReal !== '..' &&
        !relFromReal.startsWith('../') &&
        !isAbsolute(relFromReal)
      ) {
        return normalizePolicyPath(relFromReal);
      }
    } catch {
      /* ignore */
    }
  }
  return '';
}

function extractExecutedVerifies(wave: WorkWave): ExecutedVerifyCommand[] {
  const verifies: ExecutedVerifyCommand[] = [];
  const seen = new Set<string>();
  const add = (cmd: string, passed: boolean, ts?: number): void => {
    const trimmed = cmd.trim();
    if (trimmed.length === 0) return;
    const key = `${passed ? '1' : '0'}:${trimmed}`;
    if (seen.has(key)) return;
    seen.add(key);
    verifies.push({ command: trimmed, passed, ...(ts === undefined ? {} : { ts }) });
  };

  for (const cmd of wave.deliveryReceipt?.passedVerifyCommands ?? []) {
    add(cmd, true);
  }
  for (const step of wave.timeline ?? []) {
    if (step.kind !== 'verify') continue;
    if (step.status === 'ok') {
      add(step.label, true, step.ts);
      if (step.detail !== undefined && step.detail.trim().length > 0) {
        add(`${step.label} ${step.detail}`, true, step.ts);
      }
    } else if (step.status === 'fail') {
      add(step.label, false, step.ts);
    }
  }
  return verifies;
}

export interface FsPolicyEvaluatorOptions {
  readonly globalPolicyPath?: string;
  readonly vigilRoot?: string;
  readonly homeDir?: string;
}

/**
 * Cached async policy loader & wave evaluator for LiveDaemon.
 * Reads only mutated files governed by active `codeRules` (bounded size & file count).
 */
export class FsPolicyEvaluator {
  private readonly globalPolicyPath: string;
  private readonly vigilPathOptions: VigilPathOptions;
  private readonly cache = new Map<string, CachedPolicyFile>();

  constructor(options?: FsPolicyEvaluatorOptions) {
    this.globalPolicyPath =
      options?.globalPolicyPath ?? defaultGlobalPolicyPath(options?.homeDir);
    this.vigilPathOptions = {
      ...(options?.homeDir === undefined ? {} : { homeDir: options.homeDir }),
      ...(options?.vigilRoot === undefined ? {} : { vigilRoot: options.vigilRoot }),
    };
  }

  private async readCachedPolicy(filePath: string): Promise<AgentPulsePolicy | undefined> {
    try {
      const info = await stat(filePath);
      if (!info.isFile() || info.size > MAX_POLICY_FILE_BYTES) {
        this.cache.delete(filePath);
        return undefined;
      }
      const cacheKey = `${info.mtimeMs}:${info.size}:${info.ino}`;
      const cached = this.cache.get(filePath);
      if (cached !== undefined && cached.cacheKey === cacheKey) {
        return cached.policy;
      }
      const raw = await readFile(filePath, 'utf8');
      const policy = parsePolicyJson(raw);
      this.cache.set(filePath, { cacheKey, policy });
      return policy;
    } catch {
      this.cache.delete(filePath);
      return undefined;
    }
  }

  async loadMergedPolicy(cwd: string): Promise<AgentPulsePolicy> {
    const trimmed = cwd.trim();
    const projectPaths = trimmed.length > 0 ? resolveProjectMatchPathsSync(trimmed) : [];
    const canonicalRoot = trimmed.length > 0 ? resolveCanonicalProjectRootSync(trimmed) : '';
    const [globalPolicy, privateProjectPolicy, repoPolicy] = await Promise.all([
      this.readCachedPolicy(this.globalPolicyPath),
      canonicalRoot.length > 0
        ? this.readCachedPolicy(privateProjectPolicyPath(canonicalRoot, this.vigilPathOptions))
        : Promise.resolve(undefined),
      canonicalRoot.length > 0
        ? this.readCachedPolicy(repoPolicyPath(canonicalRoot))
        : Promise.resolve(undefined),
    ]);
    return mergeThreeLayerPolicies(
      tagPolicyOriginScope(
        filterExcludedGlobalPolicy(globalPolicy, projectPaths, this.vigilPathOptions.homeDir),
        'global',
      ),
      tagPolicyOriginScope(privateProjectPolicy, 'private_project'),
      tagPolicyOriginScope(repoPolicy, 'repo'),
    );
  }

  async evaluateWave(cwd: string, wave: WorkWave): Promise<WorkspacePolicyEvaluation | undefined> {
    const trimmedCwd = cwd.trim();
    if (trimmedCwd.length === 0) return undefined;
    const canonicalRoot = resolveCanonicalProjectRootSync(trimmedCwd);
    const policy = await this.loadMergedPolicy(canonicalRoot);
    const ruleCount =
      policy.commandGuards.length + policy.codeRules.length + policy.deliveryContracts.length;
    if (ruleCount === 0) {
      return undefined;
    }

    const relPaths: string[] = [];
    const addPath = (raw: string): void => {
      const rel = toRelativeProjectPath(raw, canonicalRoot);
      if (rel.length > 0 && !relPaths.includes(rel)) {
        relPaths.push(rel);
      }
    };
    for (const change of wave.codeChanges ?? []) {
      addPath(change.path);
    }
    for (const touched of wave.touchedFiles) {
      addPath(touched);
    }

    if (relPaths.length === 0) {
      return {
        waveId: wave.id,
        codeViolations: [],
        contractGaps: [],
        ruleCount,
      };
    }

    // Read file content ONLY for files matched by at least one content-inspecting codeRule.
    const needsContent = (relPath: string): boolean =>
      policy.codeRules.some(
        (rule) =>
          rule.enabled !== false &&
          (rule.forbidPattern !== undefined ||
            (rule.forbidImportsFrom !== undefined && rule.forbidImportsFrom.length > 0) ||
            rule.commentPolicy?.mode === 'structured_only') &&
          matchAnyGlob(relPath, rule.files) &&
          !matchAnyGlob(relPath, rule.exclude),
      );

    // Optional per-file addedLineNumbers provided by wave.codeChanges diff metadata (when present).
    const addedLinesByPath = new Map<string, ReadonlySet<number>>();
    for (const change of wave.codeChanges ?? []) {
      const maybeAdded = (
        change as { readonly addedLineNumbers?: readonly number[] | ReadonlySet<number> }
      ).addedLineNumbers;
      if (maybeAdded === undefined) continue;
      const rel = toRelativeProjectPath(change.path, canonicalRoot);
      if (rel.length === 0) continue;
      const lineSet =
        maybeAdded instanceof Set ? maybeAdded : new Set<number>(maybeAdded);
      if (lineSet.size > 0) {
        addedLinesByPath.set(rel, lineSet);
      }
    }

    const mutatedContents: MutatedFileContent[] = [];
    const scannedEntries: ScannedFileEntry[] = [];
    let scannedCount = 0;
    for (const relPath of relPaths) {
      const addedLineNumbers = addedLinesByPath.get(relPath);
      if (!needsContent(relPath) || scannedCount >= MAX_SCANNED_FILES) {
        mutatedContents.push({
          path: relPath,
          ...(addedLineNumbers === undefined ? {} : { addedLineNumbers }),
        });
        continue;
      }
      scannedCount += 1;
      const absPath = resolve(canonicalRoot, relPath);
      try {
        const [realCwd, realTarget] = await Promise.all([
          realpath(canonicalRoot).catch(() => resolve(canonicalRoot)),
          realpath(absPath),
        ]);
        const realRel = relative(realCwd, realTarget).replace(/\\/gu, '/');
        if (
          realRel.length === 0 ||
          realRel === '.' ||
          realRel === '..' ||
          realRel.startsWith('../') ||
          isAbsolute(realRel)
        ) {
          mutatedContents.push({ path: relPath });
          continue;
        }
        const info = await stat(realTarget);
        if (!info.isFile() || info.size > MAX_CODE_SCAN_BYTES) {
          mutatedContents.push({ path: relPath });
          continue;
        }
        const buf = await readFile(realTarget);
        const probeLen = Math.min(buf.length, 4096);
        let isBinary = false;
        for (let i = 0; i < probeLen; i += 1) {
          if (buf[i] === 0) {
            isBinary = true;
            break;
          }
        }
        if (isBinary) {
          mutatedContents.push({ path: relPath });
          continue;
        }
        const index = mutatedContents.length;
        const content = buf.toString('utf8');
        mutatedContents.push({
          path: relPath,
          content,
          ...(addedLineNumbers === undefined ? {} : { addedLineNumbers }),
        });
        scannedEntries.push({
          index,
          relPath,
          realTarget,
          content,
          ...(addedLineNumbers === undefined ? {} : { waveAddedLineNumbers: addedLineNumbers }),
        });
      } catch {
        mutatedContents.push({ path: relPath });
      }
    }

    if (scannedEntries.length > 0) {
      const repoRootByDir = new Map<string, string | null>();
      const entriesByRepo = new Map<
        string,
        Array<{ readonly entry: ScannedFileEntry; readonly repoRelPath: string }>
      >();

      for (const entry of scannedEntries) {
        const dir = dirname(entry.realTarget);
        let repoRoot = repoRootByDir.get(dir);
        if (repoRoot === undefined) {
          const topRes = await runGit(
            ['-C', dir, 'rev-parse', '--show-toplevel'],
            GIT_SMALL_MAX_BUFFER,
          );
          if (topRes.ok) {
            const trimmedTop = topRes.stdout.trim();
            repoRoot =
              trimmedTop.length > 0
                ? await realpath(trimmedTop).catch(() => resolve(trimmedTop))
                : null;
          } else {
            repoRoot = null;
          }
          repoRootByDir.set(dir, repoRoot);
        }

        if (repoRoot === null) {
          continue;
        }

        const repoRelRaw = relative(repoRoot, entry.realTarget).replace(/\\/gu, '/');
        if (
          repoRelRaw.length === 0 ||
          repoRelRaw === '.' ||
          repoRelRaw === '..' ||
          repoRelRaw.startsWith('../') ||
          isAbsolute(repoRelRaw)
        ) {
          continue;
        }
        const repoRelPath = normalizePolicyPath(repoRelRaw);
        if (repoRelPath.length === 0) {
          continue;
        }

        let bucket = entriesByRepo.get(repoRoot);
        if (bucket === undefined) {
          bucket = [];
          entriesByRepo.set(repoRoot, bucket);
        }
        bucket.push({ entry, repoRelPath });
      }

      await Promise.all(
        [...entriesByRepo.entries()].map(async ([repoRoot, group]) => {
          const repoRelPaths = [...new Set(group.map((g) => g.repoRelPath))];
          const diffInfo = await resolveGitAddedLinesForRepo(
            repoRoot,
            repoRelPaths,
            wave.startedAt,
          );
          if (!diffInfo.restricted) {
            return;
          }
          for (const { entry, repoRelPath } of group) {
            if (diffInfo.untrackedPaths.has(repoRelPath)) {
              continue;
            }
            const finalAddedLines = new Set<number>();
            if (entry.waveAddedLineNumbers !== undefined) {
              for (const line of entry.waveAddedLineNumbers) {
                finalAddedLines.add(line);
              }
            }
            const dirtySet = diffInfo.dirtyAddedMap.get(repoRelPath);
            if (dirtySet !== undefined) {
              for (const line of dirtySet) {
                finalAddedLines.add(line);
              }
            }
            const committedSet = diffInfo.committedAddedMap.get(repoRelPath);
            if (committedSet !== undefined) {
              for (const line of committedSet) {
                finalAddedLines.add(line);
              }
            }
            mutatedContents[entry.index] = {
              path: entry.relPath,
              content: entry.content,
              addedLineNumbers: finalAddedLines,
              restrictForbidToAddedLines: true,
            };
          }
        }),
      );
    }

    const codeViolations = evaluateCodeRules(mutatedContents, policy);
    const executedVerifies = extractExecutedVerifies(wave);
    const contractGaps = wave.isRunning
      ? []
      : evaluateDeliveryContracts(relPaths, executedVerifies, policy);
    const contractExemptFiles = evaluateDeliveryContractExemptions(relPaths, policy);

    return {
      waveId: wave.id,
      codeViolations,
      contractGaps,
      ruleCount,
      ...(contractExemptFiles.length > 0 ? { contractExemptFiles } : {}),
    };
  }
}
