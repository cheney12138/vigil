// ============================================================================
// Tolerant Policy Parser & Global + Repo Merger (Pure, Fail-Safe, Zero I/O)
// ============================================================================

import {
  POLICY_SCHEMA_VERSION,
  type AgentPulsePolicy,
  type CodeRedlineRule,
  type CommandGuardRule,
  type DeliveryContractRule,
  type PolicyRuleSource,
  type PolicySeverity,
} from './types.js';

export const EMPTY_POLICY: AgentPulsePolicy = Object.freeze({
  version: POLICY_SCHEMA_VERSION,
  commandGuards: [],
  codeRules: [],
  deliveryContracts: [],
});

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function stringList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  for (const item of value) {
    const str = nonEmptyString(item);
    if (str !== undefined && !out.includes(str)) {
      out.push(str);
    }
  }
  return out;
}

function isValidRegex(pattern: string): boolean {
  try {
    // Reject pathological empty patterns
    if (pattern.trim().length === 0) return false;
    new RegExp(pattern, 'u');
    return true;
  } catch {
    return false;
  }
}

function parseSource(value: unknown): PolicyRuleSource | undefined {
  return value === 'manual' || value === 'smartflow' ? value : undefined;
}

function parseSeverity(value: unknown): PolicySeverity {
  return value === 'amber' ? 'amber' : 'red';
}

function parseCommandGuards(raw: unknown): CommandGuardRule[] {
  if (!Array.isArray(raw)) return [];
  const rules: CommandGuardRule[] = [];
  for (const item of raw) {
    const obj = asRecord(item);
    if (obj === undefined) continue;
    const id = nonEmptyString(obj['id']);
    const pattern = nonEmptyString(obj['pattern']);
    const reason = nonEmptyString(obj['reason']);
    const action = obj['action'] === 'deny' || obj['action'] === 'confirm' ? obj['action'] : undefined;
    if (id === undefined || pattern === undefined || reason === undefined || action === undefined) {
      continue;
    }
    if (!isValidRegex(pattern)) continue;
    const enabled = typeof obj['enabled'] === 'boolean' ? obj['enabled'] : undefined;
    const assetId = nonEmptyString(obj['assetId']);
    const source = parseSource(obj['source']);
    rules.push({
      id,
      pattern,
      action,
      reason,
      ...(enabled === undefined ? {} : { enabled }),
      ...(assetId === undefined ? {} : { assetId }),
      ...(source === undefined ? {} : { source }),
    });
  }
  return rules;
}

function parseCodeRules(raw: unknown): CodeRedlineRule[] {
  if (!Array.isArray(raw)) return [];
  const rules: CodeRedlineRule[] = [];
  for (const item of raw) {
    const obj = asRecord(item);
    if (obj === undefined) continue;
    const id = nonEmptyString(obj['id']);
    const files = stringList(obj['files']);
    const reason = nonEmptyString(obj['reason']);
    const protectPath = obj['protectPath'] === true;
    const forbidPattern = nonEmptyString(obj['forbidPattern']);
    if (id === undefined || files.length === 0 || reason === undefined) continue;
    if (!protectPath && (forbidPattern === undefined || !isValidRegex(forbidPattern))) continue;
    if (forbidPattern !== undefined && !isValidRegex(forbidPattern)) continue;
    const exclude = stringList(obj['exclude']);
    const ignoreCommentLines =
      typeof obj['ignoreCommentLines'] === 'boolean' ? obj['ignoreCommentLines'] : undefined;
    const fixHint = nonEmptyString(obj['fixHint']);
    const enabled = typeof obj['enabled'] === 'boolean' ? obj['enabled'] : undefined;
    const assetId = nonEmptyString(obj['assetId']);
    const source = parseSource(obj['source']);
    rules.push({
      id,
      files,
      ...(exclude.length > 0 ? { exclude } : {}),
      ...(forbidPattern === undefined ? {} : { forbidPattern }),
      ...(protectPath ? { protectPath: true } : {}),
      ...(ignoreCommentLines === undefined ? {} : { ignoreCommentLines }),
      severity: parseSeverity(obj['severity']),
      reason,
      ...(fixHint === undefined ? {} : { fixHint }),
      ...(enabled === undefined ? {} : { enabled }),
      ...(assetId === undefined ? {} : { assetId }),
      ...(source === undefined ? {} : { source }),
    });
  }
  return rules;
}

function parseDeliveryContracts(raw: unknown): DeliveryContractRule[] {
  if (!Array.isArray(raw)) return [];
  const rules: DeliveryContractRule[] = [];
  for (const item of raw) {
    const obj = asRecord(item);
    if (obj === undefined) continue;
    const id = nonEmptyString(obj['id']);
    const whenModified = stringList(obj['whenModified']);
    const requireVerify = stringList(obj['requireVerify']).filter(isValidRegex);
    const label = nonEmptyString(obj['label']);
    const verifyHint = nonEmptyString(obj['verifyHint']);
    if (
      id === undefined ||
      whenModified.length === 0 ||
      requireVerify.length === 0 ||
      label === undefined ||
      verifyHint === undefined
    ) {
      continue;
    }
    const exclude = stringList(obj['exclude']);
    const enabled = typeof obj['enabled'] === 'boolean' ? obj['enabled'] : undefined;
    const assetId = nonEmptyString(obj['assetId']);
    const source = parseSource(obj['source']);
    rules.push({
      id,
      whenModified,
      ...(exclude.length > 0 ? { exclude } : {}),
      requireVerify,
      label,
      verifyHint,
      ...(enabled === undefined ? {} : { enabled }),
      ...(assetId === undefined ? {} : { assetId }),
      ...(source === undefined ? {} : { source }),
    });
  }
  return rules;
}

/**
 * Tolerantly parses raw JSON text into an `AgentPulsePolicy`.
 * Invalid JSON or malformed individual rules are silently skipped (fail-safe).
 */
export function parsePolicyJson(rawText: string): AgentPulsePolicy {
  try {
    const parsed: unknown = JSON.parse(rawText);
    const root = asRecord(parsed);
    if (root === undefined) {
      return EMPTY_POLICY;
    }
    return {
      version: POLICY_SCHEMA_VERSION,
      commandGuards: parseCommandGuards(root['commandGuards']),
      codeRules: parseCodeRules(root['codeRules']),
      deliveryContracts: parseDeliveryContracts(root['deliveryContracts']),
    };
  } catch {
    return EMPTY_POLICY;
  }
}

function mergeById<T extends { readonly id: string; readonly enabled?: boolean }>(
  base: readonly T[],
  override: readonly T[],
): T[] {
  const byId = new Map<string, T>();
  for (const item of base) {
    byId.set(item.id, item);
  }
  for (const item of override) {
    byId.set(item.id, item);
  }
  return [...byId.values()].filter((item) => item.enabled !== false);
}

/**
 * Merges a global policy with a repository policy (repo rules override global rules by `id`;
 * `enabled: false` disables an inherited rule cleanly).
 */
export function mergePolicies(
  globalPolicy: AgentPulsePolicy | undefined,
  repoPolicy: AgentPulsePolicy | undefined,
): AgentPulsePolicy {
  const g = globalPolicy ?? EMPTY_POLICY;
  const r = repoPolicy ?? EMPTY_POLICY;
  return {
    version: POLICY_SCHEMA_VERSION,
    commandGuards: mergeById(g.commandGuards, r.commandGuards),
    codeRules: mergeById(g.codeRules, r.codeRules),
    deliveryContracts: mergeById(g.deliveryContracts, r.deliveryContracts),
  };
}
