// ============================================================================
// FsPolicyWriter — Safe Atomic Policy Rule Persistence for @agentpulse/policy
//
// Writes manual `deny` commandGuard rules into:
//   - Private Project Policy (~/.vigil/projects/<slug>/rules.json) when `cwd` is present
//   - Global Policy (~/.agentpulse/rules.json) otherwise
// Never pollutes the user's git repository (<cwd>/.agentpulse/rules.json).
// Never throws on invalid regex or filesystem errors; returns structured result.
// ============================================================================

import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import {
  EMPTY_POLICY,
  POLICY_SCHEMA_VERSION,
  parsePolicyJson,
  type AgentPulsePolicy,
  type CommandGuardRule,
} from '@agentpulse/policy';

import { defaultGlobalPolicyPath, privateProjectPolicyPath } from './fs-policy-loader.js';

export interface PersistDenyCommandRuleInput {
  readonly cwd?: string;
  readonly pattern: string;
  readonly reason: string;
  readonly displayLabel?: string;
  readonly homeDir?: string;
  readonly vigilRoot?: string;
}

export interface PersistDenyCommandRuleResult {
  readonly ok: boolean;
  readonly filePath: string;
  readonly ruleId: string;
  readonly alreadyExists: boolean;
  readonly error?: string;
}

function validateRegexPattern(pattern: string): string | undefined {
  if (pattern.length === 0) {
    return '拦截正则 pattern 不能为空';
  }
  try {
    // Check both standard JS RegExp and @agentpulse/policy (`u` flag) compatibility.
    new RegExp(pattern);
    new RegExp(pattern, 'u');
    return undefined;
  } catch (error) {
    return error instanceof Error ? `非法正则表达式：${error.message}` : '非法正则表达式';
  }
}

function generateRuleId(existingRules: readonly CommandGuardRule[]): string {
  const existingIds = new Set(existingRules.map((r) => r.id));
  for (let i = 0; i < 8; i += 1) {
    const candidate = `deny-${randomBytes(4).toString('hex')}`;
    if (!existingIds.has(candidate)) {
      return candidate;
    }
  }
  return `deny-${Date.now().toString(16).slice(-8)}`;
}

function writeJsonAtomicSync(filePath: string, policy: AgentPulsePolicy): void {
  const dir = dirname(filePath);
  mkdirSync(dir, { recursive: true });
  const tmpPath = join(
    dir,
    `.rules.json.tmp.${process.pid}.${randomBytes(4).toString('hex')}`,
  );
  try {
    writeFileSync(tmpPath, `${JSON.stringify(policy, null, 2)}\n`, 'utf8');
    renameSync(tmpPath, filePath);
  } catch (error) {
    try {
      rmSync(tmpPath, { force: true });
    } catch {
      // Ignore temp cleanup failure
    }
    throw error;
  }
}

/**
 * Safely and atomically persists a `deny` CommandGuardRule to Vigil's private
 * project policy (`~/.vigil/projects/<slug>/rules.json`) or global policy
 * (`~/.agentpulse/rules.json`).
 *
 * Idempotent by `(pattern, action === 'deny')`: if already present, ensures
 * `enabled !== false` and returns `alreadyExists: true`.
 */
export function persistDenyCommandRuleSync(
  input: PersistDenyCommandRuleInput,
): PersistDenyCommandRuleResult {
  const trimmedCwd = typeof input.cwd === 'string' ? input.cwd.trim() : '';
  const filePath =
    trimmedCwd.length > 0
      ? privateProjectPolicyPath(trimmedCwd, {
          ...(input.homeDir === undefined ? {} : { homeDir: input.homeDir }),
          ...(input.vigilRoot === undefined ? {} : { vigilRoot: input.vigilRoot }),
        })
      : defaultGlobalPolicyPath(input.homeDir);

  const pattern = typeof input.pattern === 'string' ? input.pattern.trim() : '';
  const regexError = validateRegexPattern(pattern);
  if (regexError !== undefined) {
    return {
      ok: false,
      filePath,
      ruleId: '',
      alreadyExists: false,
      error: regexError,
    };
  }

  const trimmedReason = typeof input.reason === 'string' ? input.reason.trim() : '';
  const trimmedLabel = typeof input.displayLabel === 'string' ? input.displayLabel.trim() : '';
  const reason =
    trimmedReason.length > 0
      ? trimmedReason
      : trimmedLabel.length > 0
        ? `阻止执行 ${trimmedLabel}`
        : '用户手动设定的拦截底线';

  try {
    let basePolicy: AgentPulsePolicy = EMPTY_POLICY;
    if (existsSync(filePath)) {
      const raw = readFileSync(filePath, 'utf8');
      basePolicy = parsePolicyJson(raw);
    }

    const existingIndex = basePolicy.commandGuards.findIndex(
      (rule) => rule.pattern === pattern && rule.action === 'deny',
    );
    if (existingIndex >= 0) {
      const existingRule = basePolicy.commandGuards[existingIndex]!;
      if (existingRule.enabled === false) {
        const updatedGuards = basePolicy.commandGuards.map((rule, index) =>
          index === existingIndex ? { ...rule, enabled: true } : rule,
        );
        writeJsonAtomicSync(filePath, {
          version: POLICY_SCHEMA_VERSION,
          commandGuards: updatedGuards,
          codeRules: [...basePolicy.codeRules],
          deliveryContracts: [...basePolicy.deliveryContracts],
        });
      }
      return {
        ok: true,
        filePath,
        ruleId: existingRule.id,
        alreadyExists: true,
      };
    }

    const ruleId = generateRuleId(basePolicy.commandGuards);
    const newRule: CommandGuardRule = {
      id: ruleId,
      pattern,
      action: 'deny',
      reason,
      enabled: true,
      source: 'manual',
    };
    const nextPolicy: AgentPulsePolicy = {
      version: POLICY_SCHEMA_VERSION,
      commandGuards: [...basePolicy.commandGuards, newRule],
      codeRules: [...basePolicy.codeRules],
      deliveryContracts: [...basePolicy.deliveryContracts],
    };
    writeJsonAtomicSync(filePath, nextPolicy);

    return {
      ok: true,
      filePath,
      ruleId,
      alreadyExists: false,
    };
  } catch (error) {
    return {
      ok: false,
      filePath,
      ruleId: '',
      alreadyExists: false,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}
