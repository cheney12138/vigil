// ============================================================================
// FsPolicyLoader — Read-Only Filesystem Loader & Evaluator for @agentpulse/policy
//
// Reads optional global (~/.agentpulse/rules.json) and repository-local
// (<cwd>/.agentpulse/rules.json) declarative policies with mtime caching.
// Fail-safe: missing or malformed files degrade gracefully to EMPTY_POLICY.
// ============================================================================

import { readFileSync, statSync } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join, relative, resolve } from 'node:path';

import {
  EMPTY_POLICY,
  evaluateCodeRules,
  evaluateDeliveryContracts,
  matchAnyGlob,
  mergePolicies,
  normalizePolicyPath,
  parsePolicyJson,
  type AgentPulsePolicy,
  type ExecutedVerifyCommand,
  type MutatedFileContent,
} from '@agentpulse/policy';

import type { WorkWave, WorkspacePolicyEvaluation } from '../../domain/types.js';

const POLICY_REL_PATH = join('.agentpulse', 'rules.json');
const MAX_POLICY_FILE_BYTES = 256 * 1024;
const MAX_CODE_SCAN_BYTES = 256 * 1024;
const MAX_SCANNED_FILES = 32;

interface CachedPolicyFile {
  readonly mtimeMs: number;
  readonly policy: AgentPulsePolicy;
}

export function defaultGlobalPolicyPath(): string {
  return join(homedir(), POLICY_REL_PATH);
}

export function repoPolicyPath(cwd: string): string {
  return join(cwd, POLICY_REL_PATH);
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

/**
 * Ultra-fast synchronous merged policy loader for PreToolUse Hook (<1ms when absent).
 * Never throws; returns EMPTY_POLICY on any missing or malformed file.
 */
export function loadMergedPolicySync(
  cwd: string | undefined,
  globalPolicyPath = defaultGlobalPolicyPath(),
): AgentPulsePolicy {
  const globalPolicy = readPolicyFileSync(globalPolicyPath);
  const trimmedCwd = typeof cwd === 'string' ? cwd.trim() : '';
  const repoPolicy =
    trimmedCwd.length > 0 ? readPolicyFileSync(repoPolicyPath(trimmedCwd)) : undefined;
  if (globalPolicy === undefined && repoPolicy === undefined) {
    return EMPTY_POLICY;
  }
  return mergePolicies(globalPolicy, repoPolicy);
}

function toRelativeProjectPath(rawPath: string, cwd: string): string {
  const trimmed = rawPath.trim();
  if (trimmed.length === 0) return '';
  if (isAbsolute(trimmed)) {
    const rel = relative(cwd, trimmed);
    if (rel.length === 0 || rel.startsWith('..')) {
      return '';
    }
    return normalizePolicyPath(rel);
  }
  return normalizePolicyPath(trimmed);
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
}

/**
 * Cached async policy loader & wave evaluator for LiveDaemon.
 * Reads only mutated files governed by active `codeRules` (bounded size & file count).
 */
export class FsPolicyEvaluator {
  private readonly globalPolicyPath: string;
  private readonly cache = new Map<string, CachedPolicyFile>();

  constructor(options?: FsPolicyEvaluatorOptions) {
    this.globalPolicyPath = options?.globalPolicyPath ?? defaultGlobalPolicyPath();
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
    const [globalPolicy, repoPolicy] = await Promise.all([
      this.readCachedPolicy(this.globalPolicyPath),
      trimmed.length > 0 ? this.readCachedPolicy(repoPolicyPath(trimmed)) : Promise.resolve(undefined),
    ]);
    if (globalPolicy === undefined && repoPolicy === undefined) {
      return EMPTY_POLICY;
    }
    return mergePolicies(globalPolicy, repoPolicy);
  }

  async evaluateWave(cwd: string, wave: WorkWave): Promise<WorkspacePolicyEvaluation | undefined> {
    const trimmedCwd = cwd.trim();
    if (trimmedCwd.length === 0) return undefined;
    const policy = await this.loadMergedPolicy(trimmedCwd);
    const ruleCount =
      policy.commandGuards.length + policy.codeRules.length + policy.deliveryContracts.length;
    if (ruleCount === 0) {
      return undefined;
    }

    const relPaths: string[] = [];
    const addPath = (raw: string): void => {
      const rel = toRelativeProjectPath(raw, trimmedCwd);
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

    // Read file content ONLY for files matched by at least one `forbidPattern` codeRule.
    const needsContent = (relPath: string): boolean =>
      policy.codeRules.some(
        (rule) =>
          rule.enabled !== false &&
          rule.forbidPattern !== undefined &&
          matchAnyGlob(relPath, rule.files) &&
          !matchAnyGlob(relPath, rule.exclude),
      );

    const mutatedContents: MutatedFileContent[] = [];
    let scannedCount = 0;
    for (const relPath of relPaths) {
      if (!needsContent(relPath) || scannedCount >= MAX_SCANNED_FILES) {
        mutatedContents.push({ path: relPath });
        continue;
      }
      scannedCount += 1;
      const absPath = resolve(trimmedCwd, relPath);
      try {
        const info = await stat(absPath);
        if (!info.isFile() || info.size > MAX_CODE_SCAN_BYTES) {
          mutatedContents.push({ path: relPath });
          continue;
        }
        const buf = await readFile(absPath);
        const probeLen = Math.min(buf.length, 4096);
        let isBinary = false;
        for (let i = 0; i < probeLen; i += 1) {
          if (buf[i] === 0) {
            isBinary = true;
            break;
          }
        }
        mutatedContents.push(
          isBinary ? { path: relPath } : { path: relPath, content: buf.toString('utf8') },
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

    return {
      waveId: wave.id,
      codeViolations,
      contractGaps,
      ruleCount,
    };
  }
}
