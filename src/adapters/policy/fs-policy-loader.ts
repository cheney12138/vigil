// ============================================================================
// FsPolicyLoader — Read-Only Filesystem Loader & Evaluator for @agentpulse/policy
//
// Reads optional 3-layer declarative policies with mtime caching:
//   1. Global (~/.agentpulse/rules.json)
//   2. Private Project (~/.vigil/projects/<slug>/rules.json)
//   3. Repo (<cwd>/.agentpulse/rules.json)
// Fail-safe: missing or malformed files degrade gracefully to EMPTY_POLICY.
// ============================================================================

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

interface CachedPolicyFile {
  readonly mtimeMs: number;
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
      const cached = this.cache.get(filePath);
      if (cached !== undefined && cached.mtimeMs === info.mtimeMs) {
        return cached.policy;
      }
      const raw = await readFile(filePath, 'utf8');
      const policy = parsePolicyJson(raw);
      this.cache.set(filePath, { mtimeMs: info.mtimeMs, policy });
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
        mutatedContents.push(
          isBinary
            ? { path: relPath }
            : {
                path: relPath,
                content: buf.toString('utf8'),
                ...(addedLineNumbers === undefined ? {} : { addedLineNumbers }),
              },
        );
      } catch {
        mutatedContents.push({ path: relPath });
      }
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
