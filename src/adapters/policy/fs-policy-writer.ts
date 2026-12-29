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
import {
  type Dirent,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';

import {
  POLICY_SCHEMA_VERSION,
  type CommandGuardRule,
  type CommentPolicyConfig,
  type DeliveryContractRule,
} from '@agentpulse/policy';

import type {
  PersistedCodeRuleSummary,
  PersistedCommandGuardSummary,
  PersistedDeliveryContractSummary,
  PolicyRuleScope,
} from '../../domain/types.js';
import {
  normalizeProjectExcludePathSync,
  resolveVigilRoot,
  vigilProjectPolicyPath,
  vigilProjectsDir,
} from '../managed-artifacts/paths.js';
import {
  defaultGlobalPolicyPath,
  privateProjectPolicyPath,
  repoPolicyPath,
} from './fs-policy-loader.js';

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

function asPlainRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function collectRuleIds(rawGuards: readonly unknown[]): Set<string> {
  const ids = new Set<string>();
  for (const item of rawGuards) {
    const obj = asPlainRecord(item);
    const id = obj !== undefined ? nonEmptyTrimmed(obj['id']) : undefined;
    if (id !== undefined) {
      ids.add(id);
    }
  }
  return ids;
}

function generateRuleId(existingRules: readonly unknown[]): string {
  const existingIds = collectRuleIds(existingRules);
  for (let i = 0; i < 8; i += 1) {
    const candidate = `deny-${randomBytes(4).toString('hex')}`;
    if (!existingIds.has(candidate)) {
      return candidate;
    }
  }
  return `deny-${Date.now().toString(16).slice(-8)}`;
}

function writeJsonAtomicSync(filePath: string, payload: Record<string, unknown>): void {
  const dir = dirname(filePath);
  mkdirSync(dir, { recursive: true });
  const tmpPath = join(
    dir,
    `.rules.json.tmp.${process.pid}.${randomBytes(4).toString('hex')}`,
  );
  try {
    writeFileSync(tmpPath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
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

type ReadPolicyDocumentResult =
  | { readonly kind: 'missing' }
  | { readonly kind: 'ok'; readonly doc: Record<string, unknown> }
  | { readonly kind: 'error'; readonly error: string };

function readPolicyDocumentStrictSync(filePath: string): ReadPolicyDocumentResult {
  let info;
  try {
    info = statSync(filePath);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (code === 'ENOENT') {
      return { kind: 'missing' };
    }
    const msg = error instanceof Error ? error.message : String(error);
    return { kind: 'error', error: `策略文件不可读：${msg}` };
  }

  if (!info.isFile()) {
    return { kind: 'error', error: '目标策略路径不是普通文件，已拒绝覆盖' };
  }
  if (info.size > MAX_POLICY_FILE_BYTES) {
    return {
      kind: 'error',
      error: `策略文件超过大小上限（${MAX_POLICY_FILE_BYTES} 字节），已拒绝覆盖`,
    };
  }

  let raw: string;
  try {
    raw = readFileSync(filePath, 'utf8');
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    return { kind: 'error', error: `读取策略文件失败：${msg}` };
  }

  if (Buffer.byteLength(raw, 'utf8') > MAX_POLICY_FILE_BYTES) {
    return {
      kind: 'error',
      error: `策略文件超过大小上限（${MAX_POLICY_FILE_BYTES} 字节），已拒绝覆盖`,
    };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    return { kind: 'error', error: `策略文件 JSON 解析失败，已保留原文件：${msg}` };
  }

  const root = asPlainRecord(parsed);
  if (root === undefined) {
    return { kind: 'error', error: '策略文件根节点必须为 JSON 对象，已保留原文件' };
  }

  if (root['commandGuards'] !== undefined && !Array.isArray(root['commandGuards'])) {
    return { kind: 'error', error: '策略文件 commandGuards 字段必须为数组，已保留原文件' };
  }
  if (root['codeRules'] !== undefined && !Array.isArray(root['codeRules'])) {
    return { kind: 'error', error: '策略文件 codeRules 字段必须为数组，已保留原文件' };
  }
  if (root['deliveryContracts'] !== undefined && !Array.isArray(root['deliveryContracts'])) {
    return { kind: 'error', error: '策略文件 deliveryContracts 字段必须为数组，已保留原文件' };
  }

  return { kind: 'ok', doc: root };
}

function buildUpdatedPolicyPayload(
  baseDoc: Record<string, unknown>,
  nextCommandGuards: readonly unknown[],
): Record<string, unknown> {
  return buildPolicyPayloadWithUpdates(baseDoc, { commandGuards: nextCommandGuards });
}

function buildPolicyPayloadWithUpdates(
  baseDoc: Record<string, unknown>,
  updates: {
    readonly commandGuards?: readonly unknown[];
    readonly codeRules?: readonly unknown[];
    readonly deliveryContracts?: readonly unknown[];
  },
): Record<string, unknown> {
  return {
    ...baseDoc,
    version: POLICY_SCHEMA_VERSION,
    commandGuards:
      updates.commandGuards !== undefined
        ? [...updates.commandGuards]
        : Array.isArray(baseDoc['commandGuards'])
          ? [...baseDoc['commandGuards']]
          : [],
    codeRules:
      updates.codeRules !== undefined
        ? [...updates.codeRules]
        : Array.isArray(baseDoc['codeRules'])
          ? [...baseDoc['codeRules']]
          : [],
    deliveryContracts:
      updates.deliveryContracts !== undefined
        ? [...updates.deliveryContracts]
        : Array.isArray(baseDoc['deliveryContracts'])
          ? [...baseDoc['deliveryContracts']]
          : [],
  };
}

/**
 * Safely and atomically persists a `deny` CommandGuardRule to Vigil's private
 * project policy (`~/.vigil/projects/<slug>/rules.json`) or global policy
 * (`~/.agentpulse/rules.json`).
 *
 * Preserves all existing rules (including `'allow'`, `'confirm'`, `'deny'`) and
 * unrelated fields. Never overwrites a corrupted, unreadable, or oversized file.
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
    const readRes = readPolicyDocumentStrictSync(filePath);
    if (readRes.kind === 'error') {
      return {
        ok: false,
        filePath,
        ruleId: '',
        alreadyExists: false,
        error: readRes.error,
      };
    }

    const baseDoc: Record<string, unknown> =
      readRes.kind === 'ok'
        ? readRes.doc
        : {
            version: POLICY_SCHEMA_VERSION,
            commandGuards: [],
            codeRules: [],
            deliveryContracts: [],
          };
    const rawGuards = Array.isArray(baseDoc['commandGuards']) ? baseDoc['commandGuards'] : [];

    const existingIndex = rawGuards.findIndex((item) => {
      const obj = asPlainRecord(item);
      return obj !== undefined && obj['pattern'] === pattern && obj['action'] === 'deny';
    });
    if (existingIndex >= 0) {
      const existingObj = asPlainRecord(rawGuards[existingIndex])!;
      const existingId = nonEmptyTrimmed(existingObj['id']) ?? '';
      if (existingObj['enabled'] === false) {
        const updatedGuards = rawGuards.map((rule, index) =>
          index === existingIndex ? { ...existingObj, enabled: true } : rule,
        );
        writeJsonAtomicSync(filePath, buildUpdatedPolicyPayload(baseDoc, updatedGuards));
      }
      return {
        ok: true,
        filePath,
        ruleId: existingId,
        alreadyExists: true,
      };
    }

    const ruleId = generateRuleId(rawGuards);
    const newRule: CommandGuardRule = {
      id: ruleId,
      pattern,
      action: 'deny',
      reason,
      enabled: true,
      source: 'manual',
    };
    writeJsonAtomicSync(filePath, buildUpdatedPolicyPayload(baseDoc, [...rawGuards, newRule]));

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

// ============================================================================
// P4 Visual Policy Rules CRUD (List / Upsert / Delete)
// ============================================================================

export type CommandGuardSummaryAction = 'deny' | 'confirm' | 'allow';

export interface ListPersistedPolicyRulesWorkspaceInput {
  readonly cwd: string;
  readonly projectName?: string;
}

export interface ListPersistedPolicyRulesOptions {
  readonly homeDir?: string;
  readonly vigilRoot?: string;
  readonly hitCountByRuleId?: ReadonlyMap<string, number>;
}

export interface ListPersistedPolicyRulesResult {
  readonly rules: readonly PersistedCommandGuardSummary[];
  readonly codeRules: readonly PersistedCodeRuleSummary[];
  readonly deliveryContracts: readonly PersistedDeliveryContractSummary[];
  readonly globalPolicyPath: string;
}

export interface UpsertCommandGuardRuleInput {
  readonly scope: 'global' | 'private_project';
  readonly cwd?: string;
  readonly ruleId?: string;
  readonly pattern: string;
  readonly action: CommandGuardSummaryAction;
  readonly reason: string;
  readonly enabled?: boolean;
  readonly excludeProjects?: readonly string[];
  readonly homeDir?: string;
  readonly vigilRoot?: string;
}

export interface UpsertCommandGuardRuleResult {
  readonly ok: boolean;
  readonly filePath: string;
  readonly ruleId: string;
  readonly notice: string;
  readonly error?: string;
}

export interface DeleteCommandGuardRuleInput {
  readonly filePath: string;
  readonly ruleId: string;
  readonly homeDir?: string;
  readonly vigilRoot?: string;
}

export interface DeleteCommandGuardRuleResult {
  readonly ok: boolean;
  readonly filePath: string;
  readonly notice: string;
  readonly error?: string;
}

export interface UpsertCodeRuleInput {
  readonly scope: 'global' | 'private_project';
  readonly cwd?: string;
  readonly ruleId?: string;
  readonly files: readonly string[];
  readonly exclude?: readonly string[];
  readonly forbidPattern?: string;
  readonly forbidImportsFrom?: readonly string[];
  readonly commentPolicy?: CommentPolicyConfig;
  readonly protectPath?: boolean;
  readonly ignoreCommentLines?: boolean;
  readonly severity: 'red' | 'amber';
  readonly reason: string;
  readonly fixHint?: string;
  readonly enabled?: boolean;
  readonly excludeProjects?: readonly string[];
  readonly homeDir?: string;
  readonly vigilRoot?: string;
}

function normalizeCommentPolicyForPersist(
  raw: unknown,
): { readonly ok: true; readonly value?: CommentPolicyConfig } | { readonly ok: false; readonly error: string } {
  if (raw === undefined) return { ok: true };
  const obj = asPlainRecord(raw);
  if (obj === undefined) {
    return { ok: false, error: 'commentPolicy 必须是对象' };
  }
  const mode = obj['mode'];
  if (mode !== 'off' && mode !== 'structured_only') {
    return { ok: false, error: 'commentPolicy.mode 仅允许 off 或 structured_only' };
  }
  const rawScope = obj['scope'];
  if (rawScope !== undefined && rawScope !== 'added_lines_only' && rawScope !== 'whole_file') {
    return { ok: false, error: 'commentPolicy.scope 仅允许 added_lines_only 或 whole_file' };
  }
  const issueRefPattern = nonEmptyTrimmed(obj['issueRefPattern']);
  if (issueRefPattern !== undefined) {
    const regexError = validateRegexPattern(issueRefPattern);
    if (regexError !== undefined) {
      return { ok: false, error: `commentPolicy.issueRefPattern ${regexError}` };
    }
  }
  const value: CommentPolicyConfig = {
    mode,
    ...(typeof obj['allowUrls'] === 'boolean' ? { allowUrls: obj['allowUrls'] } : {}),
    ...(typeof obj['allowIssueRefs'] === 'boolean'
      ? { allowIssueRefs: obj['allowIssueRefs'] }
      : {}),
    ...(issueRefPattern !== undefined ? { issueRefPattern } : {}),
    ...(typeof obj['allowLanguageDocLinks'] === 'boolean'
      ? { allowLanguageDocLinks: obj['allowLanguageDocLinks'] }
      : {}),
    ...(typeof obj['allowDocstrings'] === 'boolean'
      ? { allowDocstrings: obj['allowDocstrings'] }
      : {}),
    ...(rawScope === 'added_lines_only' || rawScope === 'whole_file'
      ? { scope: rawScope }
      : {}),
  };
  return { ok: true, value };
}

export interface UpsertCodeRuleResult {
  readonly ok: boolean;
  readonly filePath: string;
  readonly ruleId: string;
  readonly notice: string;
  readonly error?: string;
}

export interface DeleteCodeRuleInput {
  readonly filePath: string;
  readonly ruleId: string;
  readonly homeDir?: string;
  readonly vigilRoot?: string;
}

export interface DeleteCodeRuleResult {
  readonly ok: boolean;
  readonly filePath: string;
  readonly notice: string;
  readonly error?: string;
}

export interface UpsertDeliveryContractRuleInput {
  readonly scope: 'global' | 'private_project';
  readonly cwd?: string;
  readonly ruleId?: string;
  readonly whenModified: readonly string[];
  readonly exclude?: readonly string[];
  readonly requireVerify: readonly string[];
  readonly label: string;
  readonly verifyHint: string;
  readonly enabled?: boolean;
  readonly excludeProjects?: readonly string[];
  readonly homeDir?: string;
  readonly vigilRoot?: string;
}

export interface UpsertDeliveryContractRuleResult {
  readonly ok: boolean;
  readonly filePath: string;
  readonly ruleId: string;
  readonly notice: string;
  readonly error?: string;
}

export interface DeleteDeliveryContractRuleInput {
  readonly filePath: string;
  readonly ruleId: string;
  readonly homeDir?: string;
  readonly vigilRoot?: string;
}

export interface DeleteDeliveryContractRuleResult {
  readonly ok: boolean;
  readonly filePath: string;
  readonly notice: string;
  readonly error?: string;
}

interface EditableCommandGuardRule {
  readonly id: string;
  readonly pattern: string;
  readonly action: CommandGuardSummaryAction;
  readonly reason: string;
  readonly enabled?: boolean;
  readonly excludeProjects?: readonly string[];
  readonly assetId?: string;
  readonly source?: 'manual' | 'smartflow';
}

const MAX_POLICY_FILE_BYTES = 256 * 1024;

function normalizeGuardAction(raw: unknown): CommandGuardSummaryAction {
  if (raw === 'confirm') return 'confirm';
  if (raw === 'allow') return 'allow';
  return 'deny';
}

function nonEmptyTrimmed(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function extractEditableGuards(rawGuards: readonly unknown[]): EditableCommandGuardRule[] {
  const commandGuards: EditableCommandGuardRule[] = [];
  for (const item of rawGuards) {
    const obj = asPlainRecord(item);
    if (obj === undefined) continue;
    const id = nonEmptyTrimmed(obj['id']);
    const pattern = nonEmptyTrimmed(obj['pattern']);
    const reason = nonEmptyTrimmed(obj['reason']);
    if (id === undefined || pattern === undefined || reason === undefined) continue;
    const action = normalizeGuardAction(obj['action']);
    const enabled = typeof obj['enabled'] === 'boolean' ? obj['enabled'] : undefined;
    const excludeProjects = normalizeNonEmptyStrings(obj['excludeProjects']);
    const assetId = nonEmptyTrimmed(obj['assetId']);
    const source =
      obj['source'] === 'manual' || obj['source'] === 'smartflow' ? obj['source'] : undefined;
    commandGuards.push({
      id,
      pattern,
      action,
      reason,
      ...(enabled === undefined ? {} : { enabled }),
      ...(excludeProjects.length > 0 ? { excludeProjects } : {}),
      ...(assetId === undefined ? {} : { assetId }),
      ...(source === undefined ? {} : { source }),
    });
  }
  return commandGuards;
}

function generatePrefixedRuleId(existingRules: readonly unknown[], prefix: string): string {
  const existingIds = collectRuleIds(existingRules);
  for (let i = 0; i < 8; i += 1) {
    const candidate = `${prefix}-${randomBytes(4).toString('hex')}`;
    if (!existingIds.has(candidate)) {
      return candidate;
    }
  }
  return `${prefix}-${Date.now().toString(16).slice(-8)}`;
}

function generateEditableRuleId(rawGuards: readonly unknown[]): string {
  return generatePrefixedRuleId(rawGuards, 'rule');
}

function canonicalizeForBoundary(targetPath: string): string {
  const abs = resolve(targetPath);
  try {
    return realpathSync(abs);
  } catch {
    const parent = dirname(abs);
    try {
      return join(realpathSync(parent), basename(abs));
    } catch {
      return abs;
    }
  }
}

function isPathInsideDirectory(targetPath: string, rootDir: string): boolean {
  const canonicalTarget = canonicalizeForBoundary(targetPath);
  const canonicalRoot = canonicalizeForBoundary(rootDir);
  const rel = relative(canonicalRoot, canonicalTarget);
  return rel.length > 0 && !rel.startsWith('..') && !isAbsolute(rel);
}

function isAllowedMutablePolicyPath(
  filePath: string,
  homeDir?: string,
  vigilRoot?: string,
): boolean {
  const resolvedHome = nonEmptyTrimmed(homeDir) ?? homedir();
  const globalPolicyDir = join(resolvedHome, '.agentpulse');
  const vigilDir = resolveVigilRoot({
    homeDir: resolvedHome,
    ...(vigilRoot === undefined ? {} : { vigilRoot }),
  });
  return (
    isPathInsideDirectory(filePath, globalPolicyDir) ||
    isPathInsideDirectory(filePath, vigilDir)
  );
}

/**
 * Lists all persisted CommandGuard rules across Global (`~/.agentpulse/rules.json`),
 * deduplicated Private Project (`~/.vigil/projects/<slug>/rules.json`), and
 * Repo (`<cwd>/.agentpulse/rules.json`) policy files (strictly fail-safe).
 */
export function listPersistedPolicyRulesSync(
  workspaces: readonly ListPersistedPolicyRulesWorkspaceInput[],
  options?: ListPersistedPolicyRulesOptions,
): ListPersistedPolicyRulesResult {
  const globalPolicyPath = defaultGlobalPolicyPath(options?.homeDir);
  const rules: PersistedCommandGuardSummary[] = [];
  const codeRules: PersistedCodeRuleSummary[] = [];
  const deliveryContracts: PersistedDeliveryContractSummary[] = [];
  const seenFiles = new Set<string>();
  const hitCounts = options?.hitCountByRuleId;

  const collectFromFile = (
    filePath: string,
    scope: PolicyRuleScope,
    meta?: { readonly cwd?: string; readonly projectName: string },
  ): void => {
    const canonical = canonicalizeForBoundary(filePath);
    if (seenFiles.has(canonical)) return;
    seenFiles.add(canonical);

    const readRes = readPolicyDocumentStrictSync(filePath);
    if (readRes.kind !== 'ok') return;

    const metaFields =
      meta === undefined
        ? {}
        : {
            projectName: meta.projectName,
            ...(meta.cwd !== undefined && meta.cwd.length > 0 ? { cwd: meta.cwd } : {}),
          };

    const rawGuards = Array.isArray(readRes.doc['commandGuards'])
      ? readRes.doc['commandGuards']
      : [];
    const guards = extractEditableGuards(rawGuards);

    for (const guard of guards) {
      const excludeProjects =
        scope === 'global' && guard.excludeProjects !== undefined && guard.excludeProjects.length > 0
          ? [...guard.excludeProjects]
          : undefined;
      rules.push({
        id: guard.id,
        scope,
        filePath,
        ...metaFields,
        pattern: guard.pattern,
        action: normalizeGuardAction(guard.action),
        reason: guard.reason,
        enabled: guard.enabled !== false,
        ...(excludeProjects === undefined ? {} : { excludeProjects }),
        hitCount: hitCounts?.get(guard.id) ?? 0,
      });
    }

    const rawCodeRules = Array.isArray(readRes.doc['codeRules'])
      ? readRes.doc['codeRules']
      : [];
    for (const item of rawCodeRules) {
      const obj = asPlainRecord(item);
      if (obj === undefined) continue;
      const id = nonEmptyTrimmed(obj['id']);
      const files = normalizeNonEmptyStrings(obj['files']);
      const protectPath = obj['protectPath'] === true;
      const forbidPattern = nonEmptyTrimmed(obj['forbidPattern']);
      const forbidImportsFrom = normalizeNonEmptyStrings(obj['forbidImportsFrom']);
      const commentPolicyRes = normalizeCommentPolicyForPersist(obj['commentPolicy']);
      const commentPolicy = commentPolicyRes.ok ? commentPolicyRes.value : undefined;
      const reason = nonEmptyTrimmed(obj['reason']);
      if (
        id === undefined ||
        files.length === 0 ||
        reason === undefined ||
        (!protectPath &&
          forbidPattern === undefined &&
          forbidImportsFrom.length === 0 &&
          commentPolicy === undefined)
      ) {
        continue;
      }
      const exclude = normalizeNonEmptyStrings(obj['exclude']);
      const ignoreCommentLines =
        typeof obj['ignoreCommentLines'] === 'boolean' ? obj['ignoreCommentLines'] : true;
      const severity = obj['severity'] === 'amber' ? 'amber' : 'red';
      const fixHint = nonEmptyTrimmed(obj['fixHint']);
      const enabled = obj['enabled'] !== false;
      const source =
        obj['source'] === 'manual' || obj['source'] === 'smartflow' ? obj['source'] : undefined;
      const assetId = nonEmptyTrimmed(obj['assetId']);
      const excludeProjects =
        scope === 'global' ? normalizeNonEmptyStrings(obj['excludeProjects']) : [];
      codeRules.push({
        id,
        scope,
        filePath,
        ...metaFields,
        files,
        ...(exclude.length > 0 ? { exclude } : {}),
        ...(forbidPattern === undefined ? {} : { forbidPattern }),
        ...(forbidImportsFrom.length > 0 ? { forbidImportsFrom } : {}),
        ...(commentPolicy === undefined ? {} : { commentPolicy }),
        protectPath,
        ignoreCommentLines,
        severity,
        reason,
        ...(fixHint === undefined ? {} : { fixHint }),
        enabled,
        ...(source === undefined ? {} : { source }),
        ...(assetId === undefined ? {} : { assetId }),
        ...(excludeProjects.length > 0 ? { excludeProjects } : {}),
        hitCount: hitCounts?.get(id) ?? 0,
      });
    }

    const rawContracts = Array.isArray(readRes.doc['deliveryContracts'])
      ? readRes.doc['deliveryContracts']
      : [];
    for (const item of rawContracts) {
      const obj = asPlainRecord(item);
      if (obj === undefined) continue;
      const id = nonEmptyTrimmed(obj['id']);
      const whenModified = normalizeNonEmptyStrings(obj['whenModified']);
      const requireVerify = normalizeNonEmptyStrings(obj['requireVerify']);
      const label = nonEmptyTrimmed(obj['label']);
      const verifyHint = nonEmptyTrimmed(obj['verifyHint']);
      if (
        id === undefined ||
        whenModified.length === 0 ||
        requireVerify.length === 0 ||
        label === undefined ||
        verifyHint === undefined
      ) {
        continue;
      }
      const exclude = normalizeNonEmptyStrings(obj['exclude']);
      const enabled = obj['enabled'] !== false;
      const source =
        obj['source'] === 'manual' || obj['source'] === 'smartflow' ? obj['source'] : undefined;
      const assetId = nonEmptyTrimmed(obj['assetId']);
      const excludeProjects =
        scope === 'global' ? normalizeNonEmptyStrings(obj['excludeProjects']) : [];
      deliveryContracts.push({
        id,
        scope,
        filePath,
        ...metaFields,
        whenModified,
        ...(exclude.length > 0 ? { exclude } : {}),
        requireVerify,
        label,
        verifyHint,
        enabled,
        ...(source === undefined ? {} : { source }),
        ...(assetId === undefined ? {} : { assetId }),
        ...(excludeProjects.length > 0 ? { excludeProjects } : {}),
        hitCount: hitCounts?.get(id) ?? 0,
      });
    }
  };

  collectFromFile(globalPolicyPath, 'global');

  const pathOpts = {
    ...(options?.homeDir === undefined ? {} : { homeDir: options.homeDir }),
    ...(options?.vigilRoot === undefined ? {} : { vigilRoot: options.vigilRoot }),
  };

  for (const ws of workspaces) {
    const cwd = typeof ws.cwd === 'string' ? ws.cwd.trim() : '';
    if (cwd.length === 0) continue;
    const projectName = nonEmptyTrimmed(ws.projectName) ?? (basename(cwd) || cwd);
    collectFromFile(privateProjectPolicyPath(cwd, pathOpts), 'private_project', {
      cwd,
      projectName,
    });
  }

  // 同时扫描磁盘上所有 ~/.vigil/projects/<slug>/rules.json，避免离线或不在顶栏的项目私有规则在设置页“隐身”无法管理
  const projectsRoot = vigilProjectsDir(pathOpts);
  let projectDirEntries: Dirent[] = [];
  try {
    projectDirEntries = readdirSync(projectsRoot, { withFileTypes: true });
  } catch {
    projectDirEntries = [];
  }
  for (const entry of projectDirEntries) {
    if (!entry.isDirectory()) continue;
    const projectDir = join(projectsRoot, entry.name);
    const rulesPath = join(projectDir, 'rules.json');
    let metaCwd: string | undefined;
    let metaProjectName: string | undefined;
    try {
      const rawMeta = JSON.parse(readFileSync(join(projectDir, 'meta.json'), 'utf8')) as unknown;
      const metaObj = asPlainRecord(rawMeta);
      if (metaObj !== undefined) {
        metaCwd = nonEmptyTrimmed(metaObj['repoRoot']);
        metaProjectName = nonEmptyTrimmed(metaObj['projectName']);
      }
    } catch {
      // meta.json 缺失或损坏时仍继续展示规则，仅回落目录名
    }
    const fallbackName = entry.name.replace(/-[0-9a-f]{8}$/iu, '') || entry.name;
    const projectName =
      metaProjectName ?? (metaCwd !== undefined ? basename(metaCwd) || metaCwd : fallbackName);
    collectFromFile(rulesPath, 'private_project', {
      ...(metaCwd === undefined ? {} : { cwd: metaCwd }),
      projectName,
    });
  }

  for (const ws of workspaces) {
    const cwd = typeof ws.cwd === 'string' ? ws.cwd.trim() : '';
    if (cwd.length === 0) continue;
    const projectName = nonEmptyTrimmed(ws.projectName) ?? (basename(cwd) || cwd);
    collectFromFile(repoPolicyPath(cwd), 'repo', {
      cwd,
      projectName,
    });
  }

  return { rules, codeRules, deliveryContracts, globalPolicyPath };
}

/**
 * Validates and atomically creates or updates a CommandGuard rule in either
 * Global (`~/.agentpulse/rules.json`) or Private Project (`~/.vigil/projects/<slug>/rules.json`).
 * Preserves `codeRules` and `deliveryContracts` untouched.
 */
export function upsertCommandGuardRuleSync(
  input: UpsertCommandGuardRuleInput,
): UpsertCommandGuardRuleResult {
  const trimmedCwd = typeof input.cwd === 'string' ? input.cwd.trim() : '';
  if (input.scope === 'private_project' && trimmedCwd.length === 0) {
    const error = '缺少项目路径 cwd，无法写入项目私有策略';
    return {
      ok: false,
      filePath: '',
      ruleId: '',
      notice: error,
      error,
    };
  }

  const filePath =
    input.scope === 'private_project'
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
      ruleId: nonEmptyTrimmed(input.ruleId) ?? '',
      notice: regexError,
      error: regexError,
    };
  }

  const action = normalizeGuardAction(input.action);
  const reason = nonEmptyTrimmed(input.reason) ?? '用户自定义命令规则';
  const enabled = input.enabled !== false;
  const requestedRuleId = nonEmptyTrimmed(input.ruleId);

  try {
    const readRes = readPolicyDocumentStrictSync(filePath);
    if (readRes.kind === 'error') {
      return {
        ok: false,
        filePath,
        ruleId: requestedRuleId ?? '',
        notice: `规则保存失败：${readRes.error}`,
        error: readRes.error,
      };
    }

    const baseDoc: Record<string, unknown> =
      readRes.kind === 'ok'
        ? readRes.doc
        : {
            version: POLICY_SCHEMA_VERSION,
            commandGuards: [],
            codeRules: [],
            deliveryContracts: [],
          };
    const rawGuards = Array.isArray(baseDoc['commandGuards']) ? baseDoc['commandGuards'] : [];

    if (requestedRuleId !== undefined) {
      const idx = rawGuards.findIndex((r) => {
        const obj = asPlainRecord(r);
        return obj !== undefined && nonEmptyTrimmed(obj['id']) === requestedRuleId;
      });
      if (idx >= 0) {
        const current = asPlainRecord(rawGuards[idx])!;
        const updated: Record<string, unknown> = {
          ...current,
          id: requestedRuleId,
          pattern,
          action,
          reason,
          enabled,
        };
        applyExcludeProjectsOnUpsert(
          updated,
          input.scope,
          input.excludeProjects,
          current['excludeProjects'],
          input.homeDir,
        );
        const nextGuards = rawGuards.map((rule, i) => (i === idx ? updated : rule));
        writeJsonAtomicSync(filePath, buildUpdatedPolicyPayload(baseDoc, nextGuards));
        return {
          ok: true,
          filePath,
          ruleId: requestedRuleId,
          notice: enabled ? '已更新命令规则' : '已停用命令规则',
        };
      }
    }

    const sameMatchIdx = rawGuards.findIndex((r) => {
      const obj = asPlainRecord(r);
      return (
        obj !== undefined &&
        nonEmptyTrimmed(obj['pattern']) === pattern &&
        normalizeGuardAction(obj['action']) === action
      );
    });
    if (sameMatchIdx >= 0) {
      const current = asPlainRecord(rawGuards[sameMatchIdx])!;
      const currentId = nonEmptyTrimmed(current['id']) ?? generateEditableRuleId(rawGuards);
      const updated: Record<string, unknown> = {
        ...current,
        id: currentId,
        reason,
        enabled,
      };
      applyExcludeProjectsOnUpsert(
        updated,
        input.scope,
        input.excludeProjects,
        current['excludeProjects'],
        input.homeDir,
      );
      const nextGuards = rawGuards.map((rule, i) => (i === sameMatchIdx ? updated : rule));
      writeJsonAtomicSync(filePath, buildUpdatedPolicyPayload(baseDoc, nextGuards));
      return {
        ok: true,
        filePath,
        ruleId: currentId,
        notice: '已更新同匹配命令规则',
      };
    }

    const ruleId = requestedRuleId ?? generateEditableRuleId(rawGuards);
    const excludeProjects =
      input.scope === 'global'
        ? normalizeExcludeProjectsForPersist(input.excludeProjects, input.homeDir)
        : [];
    const newRule: EditableCommandGuardRule = {
      id: ruleId,
      pattern,
      action,
      reason,
      enabled,
      ...(excludeProjects.length > 0 ? { excludeProjects: [...excludeProjects] } : {}),
      source: 'manual',
    };
    writeJsonAtomicSync(
      filePath,
      buildUpdatedPolicyPayload(baseDoc, [...rawGuards, newRule]),
    );
    return {
      ok: true,
      filePath,
      ruleId,
      notice: '已新增命令规则',
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      ok: false,
      filePath,
      ruleId: requestedRuleId ?? '',
      notice: `规则保存失败：${message}`,
      error: message,
    };
  }
}

/**
 * Deletes a CommandGuard rule by `ruleId` from a Vigil-managed policy file
 * under `~/.agentpulse/` or `~/.vigil/`. Refuses any path outside those roots
 * (including git-tracked `<repo>/.agentpulse/rules.json`).
 */
function deletePolicyRuleFromSectionSync(
  input: {
    readonly filePath: string;
    readonly ruleId: string;
    readonly homeDir?: string;
    readonly vigilRoot?: string;
  },
  section: 'commandGuards' | 'codeRules' | 'deliveryContracts',
  successNotice: string,
): DeleteCommandGuardRuleResult {
  const filePath = nonEmptyTrimmed(input.filePath) ?? '';
  const ruleId = nonEmptyTrimmed(input.ruleId) ?? '';
  if (filePath.length === 0 || ruleId.length === 0) {
    const error = '缺少必要参数 filePath 或 ruleId';
    return { ok: false, filePath, notice: error, error };
  }

  if (!isAllowedMutablePolicyPath(filePath, input.homeDir, input.vigilRoot)) {
    const error = '仅允许删除 ~/.agentpulse/ 或 ~/.vigil/ 下的策略规则';
    return { ok: false, filePath, notice: error, error };
  }

  try {
    const readRes = readPolicyDocumentStrictSync(filePath);
    if (readRes.kind === 'missing') {
      const error = '目标策略文件不存在';
      return { ok: false, filePath, notice: error, error };
    }
    if (readRes.kind === 'error') {
      return { ok: false, filePath, notice: readRes.error, error: readRes.error };
    }

    const rawItems = Array.isArray(readRes.doc[section]) ? readRes.doc[section] : [];
    const nextItems = rawItems.filter((rule) => {
      const obj = asPlainRecord(rule);
      return obj === undefined || nonEmptyTrimmed(obj['id']) !== ruleId;
    });
    if (nextItems.length === rawItems.length) {
      const error = `未找到规则 ID：${ruleId}`;
      return { ok: false, filePath, notice: error, error };
    }

    writeJsonAtomicSync(
      filePath,
      buildPolicyPayloadWithUpdates(readRes.doc, { [section]: nextItems }),
    );
    return {
      ok: true,
      filePath,
      notice: successNotice,
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      ok: false,
      filePath,
      notice: `删除规则失败：${message}`,
      error: message,
    };
  }
}

export function deleteCommandGuardRuleSync(
  input: DeleteCommandGuardRuleInput,
): DeleteCommandGuardRuleResult {
  return deletePolicyRuleFromSectionSync(input, 'commandGuards', '已删除命令规则');
}

function resolveMutablePolicyTarget(input: {
  readonly scope: 'global' | 'private_project';
  readonly cwd?: string;
  readonly homeDir?: string;
  readonly vigilRoot?: string;
}): { readonly ok: true; readonly filePath: string } | { readonly ok: false; readonly error: string } {
  if (input.scope !== 'global' && input.scope !== 'private_project') {
    return { ok: false, error: '无效的策略作用域 scope' };
  }
  const trimmedCwd = typeof input.cwd === 'string' ? input.cwd.trim() : '';
  if (input.scope === 'private_project' && trimmedCwd.length === 0) {
    return { ok: false, error: '缺少项目路径 cwd，无法写入项目私有策略' };
  }
  const filePath =
    input.scope === 'private_project'
      ? privateProjectPolicyPath(trimmedCwd, {
          ...(input.homeDir === undefined ? {} : { homeDir: input.homeDir }),
          ...(input.vigilRoot === undefined ? {} : { vigilRoot: input.vigilRoot }),
        })
      : defaultGlobalPolicyPath(input.homeDir);
  return { ok: true, filePath };
}

function createEmptyPolicyDoc(): Record<string, unknown> {
  return {
    version: POLICY_SCHEMA_VERSION,
    commandGuards: [],
    codeRules: [],
    deliveryContracts: [],
  };
}

/**
 * 校验并原子新增或更新一条 CodeRedlineRule 到 Global（`~/.agentpulse/rules.json`）
 * 或 Private Project（`~/.vigil/projects/<slug>/rules.json`），完整保留其余规则。
 */
export function upsertCodeRuleSync(input: UpsertCodeRuleInput): UpsertCodeRuleResult {
  const requestedRuleId = nonEmptyTrimmed(input.ruleId);
  const target = resolveMutablePolicyTarget(input);
  if (!target.ok) {
    return {
      ok: false,
      filePath: '',
      ruleId: requestedRuleId ?? '',
      notice: target.error,
      error: target.error,
    };
  }
  const { filePath } = target;

  const files = normalizeNonEmptyStrings(input.files);
  if (files.length === 0) {
    const error = '代码红线 files 至少包含一个文件匹配模式';
    return { ok: false, filePath, ruleId: requestedRuleId ?? '', notice: error, error };
  }

  const protectPath = input.protectPath === true;
  const forbidPattern = nonEmptyTrimmed(input.forbidPattern);
  const forbidImportsFrom = normalizeNonEmptyStrings(input.forbidImportsFrom);
  const commentPolicyRes = normalizeCommentPolicyForPersist(input.commentPolicy);
  if (!commentPolicyRes.ok) {
    return {
      ok: false,
      filePath,
      ruleId: requestedRuleId ?? '',
      notice: commentPolicyRes.error,
      error: commentPolicyRes.error,
    };
  }
  const commentPolicy = commentPolicyRes.value;
  if (
    !protectPath &&
    forbidPattern === undefined &&
    forbidImportsFrom.length === 0 &&
    commentPolicy === undefined
  ) {
    const error = '未开启路径保护时，forbidPattern、forbidImportsFrom 或 commentPolicy 至少配置一项';
    return { ok: false, filePath, ruleId: requestedRuleId ?? '', notice: error, error };
  }
  if (forbidPattern !== undefined) {
    const regexError = validateRegexPattern(forbidPattern);
    if (regexError !== undefined) {
      return {
        ok: false,
        filePath,
        ruleId: requestedRuleId ?? '',
        notice: regexError,
        error: regexError,
      };
    }
  }

  if (input.severity !== 'red' && input.severity !== 'amber') {
    const error = '代码红线 severity 仅允许 red 或 amber';
    return { ok: false, filePath, ruleId: requestedRuleId ?? '', notice: error, error };
  }

  const reason = nonEmptyTrimmed(input.reason);
  if (reason === undefined) {
    const error = '代码红线 reason 不能为空';
    return { ok: false, filePath, ruleId: requestedRuleId ?? '', notice: error, error };
  }

  const exclude = normalizeNonEmptyStrings(input.exclude);
  const ignoreCommentLines =
    typeof input.ignoreCommentLines === 'boolean' ? input.ignoreCommentLines : true;
  const fixHint = nonEmptyTrimmed(input.fixHint);
  const enabled = input.enabled !== false;

  try {
    const readRes = readPolicyDocumentStrictSync(filePath);
    if (readRes.kind === 'error') {
      return {
        ok: false,
        filePath,
        ruleId: requestedRuleId ?? '',
        notice: `代码红线保存失败：${readRes.error}`,
        error: readRes.error,
      };
    }

    const baseDoc = readRes.kind === 'ok' ? readRes.doc : createEmptyPolicyDoc();
    const rawCodeRules = Array.isArray(baseDoc['codeRules']) ? baseDoc['codeRules'] : [];

    if (requestedRuleId !== undefined) {
      const idx = rawCodeRules.findIndex((r) => {
        const obj = asPlainRecord(r);
        return obj !== undefined && nonEmptyTrimmed(obj['id']) === requestedRuleId;
      });
      if (idx >= 0) {
        const current = asPlainRecord(rawCodeRules[idx])!;
        const updated: Record<string, unknown> = {
          ...current,
          id: requestedRuleId,
          files,
          ignoreCommentLines,
          severity: input.severity,
          reason,
          enabled,
        };
        if (exclude.length > 0) {
          updated['exclude'] = exclude;
        } else {
          delete updated['exclude'];
        }
        if (forbidPattern !== undefined) {
          updated['forbidPattern'] = forbidPattern;
        } else {
          delete updated['forbidPattern'];
        }
        if (forbidImportsFrom.length > 0) {
          updated['forbidImportsFrom'] = forbidImportsFrom;
        } else {
          delete updated['forbidImportsFrom'];
        }
        if (commentPolicy !== undefined) {
          updated['commentPolicy'] = commentPolicy;
        } else {
          delete updated['commentPolicy'];
        }
        if (protectPath) {
          updated['protectPath'] = true;
        } else {
          delete updated['protectPath'];
        }
        if (fixHint !== undefined) {
          updated['fixHint'] = fixHint;
        } else {
          delete updated['fixHint'];
        }
        applyExcludeProjectsOnUpsert(
          updated,
          input.scope,
          input.excludeProjects,
          current['excludeProjects'],
          input.homeDir,
        );

        const nextCodeRules = rawCodeRules.map((rule, i) => (i === idx ? updated : rule));
        writeJsonAtomicSync(
          filePath,
          buildPolicyPayloadWithUpdates(baseDoc, { codeRules: nextCodeRules }),
        );
        return {
          ok: true,
          filePath,
          ruleId: requestedRuleId,
          notice: enabled ? '已更新代码红线' : '已停用代码红线',
        };
      }
    }

    const ruleId = generatePrefixedRuleId(rawCodeRules, 'code');
    const excludeProjects =
      input.scope === 'global'
        ? normalizeExcludeProjectsForPersist(input.excludeProjects, input.homeDir)
        : [];
    const newRule: Record<string, unknown> = {
      id: ruleId,
      files,
      ...(exclude.length > 0 ? { exclude } : {}),
      ...(forbidPattern !== undefined ? { forbidPattern } : {}),
      ...(forbidImportsFrom.length > 0 ? { forbidImportsFrom } : {}),
      ...(commentPolicy !== undefined ? { commentPolicy } : {}),
      ...(protectPath ? { protectPath: true } : {}),
      ignoreCommentLines,
      severity: input.severity,
      reason,
      ...(fixHint !== undefined ? { fixHint } : {}),
      enabled,
      ...(excludeProjects.length > 0 ? { excludeProjects: [...excludeProjects] } : {}),
      source: 'manual',
    };
    writeJsonAtomicSync(
      filePath,
      buildPolicyPayloadWithUpdates(baseDoc, { codeRules: [...rawCodeRules, newRule] }),
    );
    return {
      ok: true,
      filePath,
      ruleId,
      notice: '已新增代码红线',
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      ok: false,
      filePath,
      ruleId: requestedRuleId ?? '',
      notice: `代码红线保存失败：${message}`,
      error: message,
    };
  }
}

/**
 * 从 `~/.agentpulse/` 或 `~/.vigil/` 下的策略文件中原子删除指定 `ruleId` 的代码红线。
 */
export function deleteCodeRuleSync(input: DeleteCodeRuleInput): DeleteCodeRuleResult {
  return deletePolicyRuleFromSectionSync(input, 'codeRules', '已删除代码红线');
}

/**
 * 校验并原子新增或更新一条 DeliveryContractRule 到 Global（`~/.agentpulse/rules.json`）
 * 或 Private Project（`~/.vigil/projects/<slug>/rules.json`），完整保留其余规则。
 */
export function upsertDeliveryContractRuleSync(
  input: UpsertDeliveryContractRuleInput,
): UpsertDeliveryContractRuleResult {
  const requestedRuleId = nonEmptyTrimmed(input.ruleId);
  const target = resolveMutablePolicyTarget(input);
  if (!target.ok) {
    return {
      ok: false,
      filePath: '',
      ruleId: requestedRuleId ?? '',
      notice: target.error,
      error: target.error,
    };
  }
  const { filePath } = target;

  const whenModified = normalizeNonEmptyStrings(input.whenModified);
  if (whenModified.length === 0) {
    const error = '交付契约 whenModified 至少包含一个文件路径模式';
    return { ok: false, filePath, ruleId: requestedRuleId ?? '', notice: error, error };
  }

  const requireVerify = normalizeNonEmptyStrings(input.requireVerify);
  if (requireVerify.length === 0) {
    const error = '交付契约 requireVerify 至少包含一个校验命令模式';
    return { ok: false, filePath, ruleId: requestedRuleId ?? '', notice: error, error };
  }
  for (const pattern of requireVerify) {
    const regexError = validateRegexPattern(pattern);
    if (regexError !== undefined) {
      const error = `交付契约 requireVerify ${regexError}`;
      return { ok: false, filePath, ruleId: requestedRuleId ?? '', notice: error, error };
    }
  }

  const label = nonEmptyTrimmed(input.label);
  if (label === undefined) {
    const error = '交付契约 label 不能为空';
    return { ok: false, filePath, ruleId: requestedRuleId ?? '', notice: error, error };
  }

  const verifyHint = nonEmptyTrimmed(input.verifyHint);
  if (verifyHint === undefined) {
    const error = '交付契约 verifyHint 不能为空';
    return { ok: false, filePath, ruleId: requestedRuleId ?? '', notice: error, error };
  }

  const exclude = normalizeNonEmptyStrings(input.exclude);
  const enabled = input.enabled !== false;

  try {
    const readRes = readPolicyDocumentStrictSync(filePath);
    if (readRes.kind === 'error') {
      return {
        ok: false,
        filePath,
        ruleId: requestedRuleId ?? '',
        notice: `交付契约保存失败：${readRes.error}`,
        error: readRes.error,
      };
    }

    const baseDoc = readRes.kind === 'ok' ? readRes.doc : createEmptyPolicyDoc();
    const rawContracts = Array.isArray(baseDoc['deliveryContracts'])
      ? baseDoc['deliveryContracts']
      : [];

    if (requestedRuleId !== undefined) {
      const idx = rawContracts.findIndex((r) => {
        const obj = asPlainRecord(r);
        return obj !== undefined && nonEmptyTrimmed(obj['id']) === requestedRuleId;
      });
      if (idx >= 0) {
        const current = asPlainRecord(rawContracts[idx])!;
        const updated: Record<string, unknown> = {
          ...current,
          id: requestedRuleId,
          whenModified,
          requireVerify,
          label,
          verifyHint,
          enabled,
        };
        if (exclude.length > 0) {
          updated['exclude'] = exclude;
        } else {
          delete updated['exclude'];
        }
        applyExcludeProjectsOnUpsert(
          updated,
          input.scope,
          input.excludeProjects,
          current['excludeProjects'],
          input.homeDir,
        );

        const nextContracts = rawContracts.map((rule, i) => (i === idx ? updated : rule));
        writeJsonAtomicSync(
          filePath,
          buildPolicyPayloadWithUpdates(baseDoc, { deliveryContracts: nextContracts }),
        );
        return {
          ok: true,
          filePath,
          ruleId: requestedRuleId,
          notice: enabled ? '已更新交付契约' : '已停用交付契约',
        };
      }
    }

    const ruleId = generatePrefixedRuleId(rawContracts, 'contract');
    const excludeProjects =
      input.scope === 'global'
        ? normalizeExcludeProjectsForPersist(input.excludeProjects, input.homeDir)
        : [];
    const newContract: Record<string, unknown> = {
      id: ruleId,
      whenModified,
      ...(exclude.length > 0 ? { exclude } : {}),
      requireVerify,
      label,
      verifyHint,
      enabled,
      ...(excludeProjects.length > 0 ? { excludeProjects: [...excludeProjects] } : {}),
      source: 'manual',
    };
    writeJsonAtomicSync(
      filePath,
      buildPolicyPayloadWithUpdates(baseDoc, {
        deliveryContracts: [...rawContracts, newContract],
      }),
    );
    return {
      ok: true,
      filePath,
      ruleId,
      notice: '已新增交付契约',
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      ok: false,
      filePath,
      ruleId: requestedRuleId ?? '',
      notice: `交付契约保存失败：${message}`,
      error: message,
    };
  }
}

/**
 * 从 `~/.agentpulse/` 或 `~/.vigil/` 下的策略文件中原子删除指定 `ruleId` 的交付契约。
 */
export function deleteDeliveryContractRuleSync(
  input: DeleteDeliveryContractRuleInput,
): DeleteDeliveryContractRuleResult {
  return deletePolicyRuleFromSectionSync(input, 'deliveryContracts', '已删除交付契约');
}

// ============================================================================
// Project Delivery Contract Persistence (~/.vigil/projects/<slug>/rules.json)
// ============================================================================

function normalizeNonEmptyStrings(items: unknown): string[] {
  if (!Array.isArray(items)) return [];
  const out: string[] = [];
  for (const item of items) {
    const trimmed = nonEmptyTrimmed(item);
    if (trimmed !== undefined) {
      out.push(trimmed);
    }
  }
  return out;
}

function normalizeExcludeProjectsForPersist(
  raw: readonly string[] | undefined,
  homeDir?: string,
): readonly string[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    const trimmed = nonEmptyTrimmed(item);
    if (trimmed === undefined) continue;
    const normalized = normalizeProjectExcludePathSync(trimmed, homeDir);
    if (normalized.length === 0 || seen.has(normalized)) continue;
    seen.add(normalized);
    out.push(normalized);
  }
  return out;
}

function applyExcludeProjectsOnUpsert(
  target: Record<string, unknown>,
  scope: 'global' | 'private_project',
  inputExcludeProjects: readonly string[] | undefined,
  currentExcludeProjects: unknown,
  homeDir?: string,
): void {
  if (scope !== 'global') {
    delete target['excludeProjects'];
    return;
  }
  if (inputExcludeProjects !== undefined) {
    const normalized = normalizeExcludeProjectsForPersist(inputExcludeProjects, homeDir);
    if (normalized.length > 0) {
      target['excludeProjects'] = [...normalized];
    } else {
      delete target['excludeProjects'];
    }
    return;
  }
  const existing = normalizeNonEmptyStrings(currentExcludeProjects);
  if (existing.length > 0) {
    target['excludeProjects'] = existing;
  } else {
    delete target['excludeProjects'];
  }
}

function validateAndNormalizeDeliveryContract(
  contract: DeliveryContractRule,
): { readonly ok: true; readonly contract: DeliveryContractRule } | { readonly ok: false; readonly error: string } {
  const id = nonEmptyTrimmed(contract.id);
  if (id === undefined) {
    return { ok: false, error: '交付契约 id 不能为空' };
  }
  const whenModified = normalizeNonEmptyStrings(contract.whenModified);
  if (whenModified.length === 0) {
    return { ok: false, error: '交付契约 whenModified 至少包含一个文件路径模式' };
  }
  const requireVerify = normalizeNonEmptyStrings(contract.requireVerify);
  if (requireVerify.length === 0) {
    return { ok: false, error: '交付契约 requireVerify 至少包含一个校验命令模式' };
  }
  for (const pattern of requireVerify) {
    const regexError = validateRegexPattern(pattern);
    if (regexError !== undefined) {
      return { ok: false, error: `交付契约 requireVerify ${regexError}` };
    }
  }
  const label = nonEmptyTrimmed(contract.label);
  if (label === undefined) {
    return { ok: false, error: '交付契约 label 不能为空' };
  }
  const verifyHint = nonEmptyTrimmed(contract.verifyHint);
  if (verifyHint === undefined) {
    return { ok: false, error: '交付契约 verifyHint 不能为空' };
  }

  const exclude = normalizeNonEmptyStrings(contract.exclude);
  const assetId = nonEmptyTrimmed(contract.assetId);

  return {
    ok: true,
    contract: {
      id,
      whenModified,
      ...(exclude.length > 0 ? { exclude } : {}),
      requireVerify,
      label,
      verifyHint,
      ...(typeof contract.enabled === 'boolean' ? { enabled: contract.enabled } : {}),
      ...(assetId !== undefined ? { assetId } : {}),
      ...(contract.source === 'manual' || contract.source === 'smartflow'
        ? { source: contract.source }
        : {}),
    },
  };
}

/**
 * 幂等写入或更新项目私有交付契约（`~/.vigil/projects/<slug>/rules.json`），
 * 完整保留既有的 `commandGuards`、`codeRules` 及其他 `deliveryContracts`，绝不污染项目 Git 工作区。
 */
export function upsertProjectDeliveryContractSync(params: {
  readonly projectCwd: string;
  readonly contract: DeliveryContractRule;
  readonly homeDir?: string;
  readonly vigilRoot?: string;
}): { readonly ok: boolean; readonly policyPath: string; readonly error?: string } {
  const trimmedCwd = typeof params.projectCwd === 'string' ? params.projectCwd.trim() : '';
  if (trimmedCwd.length === 0) {
    return {
      ok: false,
      policyPath: '',
      error: '缺少项目路径 projectCwd，无法写入项目交付契约',
    };
  }

  const policyPath = vigilProjectPolicyPath(trimmedCwd, {
    ...(params.homeDir === undefined ? {} : { homeDir: params.homeDir }),
    ...(params.vigilRoot === undefined ? {} : { vigilRoot: params.vigilRoot }),
  });

  const validated = validateAndNormalizeDeliveryContract(params.contract);
  if (!validated.ok) {
    return {
      ok: false,
      policyPath,
      error: validated.error,
    };
  }

  try {
    const readRes = readPolicyDocumentStrictSync(policyPath);
    if (readRes.kind === 'error') {
      return {
        ok: false,
        policyPath,
        error: readRes.error,
      };
    }

    const baseDoc: Record<string, unknown> =
      readRes.kind === 'ok'
        ? readRes.doc
        : {
            version: POLICY_SCHEMA_VERSION,
            commandGuards: [],
            codeRules: [],
            deliveryContracts: [],
          };

    const rawContracts = Array.isArray(baseDoc['deliveryContracts'])
      ? baseDoc['deliveryContracts']
      : [];
    const existingIdx = rawContracts.findIndex((item) => {
      const obj = asPlainRecord(item);
      return obj !== undefined && nonEmptyTrimmed(obj['id']) === validated.contract.id;
    });
    const nextContracts =
      existingIdx >= 0
        ? rawContracts.map((item, idx) => (idx === existingIdx ? validated.contract : item))
        : [...rawContracts, validated.contract];

    writeJsonAtomicSync(
      policyPath,
      buildPolicyPayloadWithUpdates(baseDoc, { deliveryContracts: nextContracts }),
    );
    return {
      ok: true,
      policyPath,
    };
  } catch (error) {
    return {
      ok: false,
      policyPath,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

/**
 * 从项目私有策略（`~/.vigil/projects/<slug>/rules.json`）中移除指定 `contractId` 的交付契约，
 * 完整保留其他规则；文件不存在或未命中时返回 `{ ok: true, removed: false, policyPath }`。
 */
export function removeProjectDeliveryContractSync(params: {
  readonly projectCwd: string;
  readonly contractId: string;
  readonly homeDir?: string;
  readonly vigilRoot?: string;
}): { readonly ok: boolean; readonly removed: boolean; readonly policyPath: string; readonly error?: string } {
  const trimmedCwd = typeof params.projectCwd === 'string' ? params.projectCwd.trim() : '';
  if (trimmedCwd.length === 0) {
    return {
      ok: false,
      removed: false,
      policyPath: '',
      error: '缺少项目路径 projectCwd，无法移除项目交付契约',
    };
  }

  const policyPath = vigilProjectPolicyPath(trimmedCwd, {
    ...(params.homeDir === undefined ? {} : { homeDir: params.homeDir }),
    ...(params.vigilRoot === undefined ? {} : { vigilRoot: params.vigilRoot }),
  });

  const contractId = nonEmptyTrimmed(params.contractId);
  if (contractId === undefined) {
    return {
      ok: false,
      removed: false,
      policyPath,
      error: '缺少 contractId',
    };
  }

  try {
    const readRes = readPolicyDocumentStrictSync(policyPath);
    if (readRes.kind === 'missing') {
      return {
        ok: true,
        removed: false,
        policyPath,
      };
    }
    if (readRes.kind === 'error') {
      return {
        ok: false,
        removed: false,
        policyPath,
        error: readRes.error,
      };
    }

    const rawContracts = Array.isArray(readRes.doc['deliveryContracts'])
      ? readRes.doc['deliveryContracts']
      : [];
    const nextContracts = rawContracts.filter((item) => {
      const obj = asPlainRecord(item);
      return obj === undefined || nonEmptyTrimmed(obj['id']) !== contractId;
    });
    if (nextContracts.length === rawContracts.length) {
      return {
        ok: true,
        removed: false,
        policyPath,
      };
    }

    writeJsonAtomicSync(
      policyPath,
      buildPolicyPayloadWithUpdates(readRes.doc, { deliveryContracts: nextContracts }),
    );
    return {
      ok: true,
      removed: true,
      policyPath,
    };
  } catch (error) {
    return {
      ok: false,
      removed: false,
      policyPath,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

export interface LegacySkillGateCleanupResult {
  readonly scannedFiles: number;
  readonly cleanedFiles: number;
  readonly removedContracts: number;
}

/**
 * 升级一次性无感清理：扫描 `~/.vigil/projects/<slug>/rules.json`，
 * 仅移除旧版 `escalate_l3_gate` 遗留的对话级交付契约（`id` 以 `skill-gate:` 开头且 `source === 'smartflow'`），
 * 绝不触碰用户手写 `deliveryContracts`、`commandGuards`、`codeRules` 或仓库内 `.agentpulse/rules.json`。
 * 对应的 `git commit` 提交前门禁仍由 `skill-runtime-guard.ts` 独立守护；严格 fail-safe 且幂等。
 */
export function cleanupLegacySkillGateDeliveryContractsSync(options?: {
  readonly homeDir?: string;
  readonly vigilRoot?: string;
}): LegacySkillGateCleanupResult {
  const projectsRoot = join(resolveVigilRoot(options), 'projects');
  let entries;
  try {
    entries = readdirSync(projectsRoot, { withFileTypes: true });
  } catch {
    return { scannedFiles: 0, cleanedFiles: 0, removedContracts: 0 };
  }

  let scannedFiles = 0;
  let cleanedFiles = 0;
  let removedContracts = 0;

  for (const entry of entries) {
    if (!entry.isDirectory()) {
      continue;
    }
    const policyPath = join(projectsRoot, entry.name, 'rules.json');
    try {
      const readRes = readPolicyDocumentStrictSync(policyPath);
      if (readRes.kind !== 'ok') {
        continue;
      }
      scannedFiles += 1;
      const rawContracts = Array.isArray(readRes.doc['deliveryContracts'])
        ? readRes.doc['deliveryContracts']
        : [];
      if (rawContracts.length === 0) {
        continue;
      }
      const nextContracts = rawContracts.filter((item) => {
        const obj = asPlainRecord(item);
        if (obj === undefined) {
          return true;
        }
        const id = nonEmptyTrimmed(obj['id']);
        const source = nonEmptyTrimmed(obj['source']);
        const isLegacySmartflowSkillGate =
          id !== undefined && id.startsWith('skill-gate:') && source === 'smartflow';
        return !isLegacySmartflowSkillGate;
      });
      const removedInFile = rawContracts.length - nextContracts.length;
      if (removedInFile <= 0) {
        continue;
      }
      writeJsonAtomicSync(
        policyPath,
        buildPolicyPayloadWithUpdates(readRes.doc, { deliveryContracts: nextContracts }),
      );
      cleanedFiles += 1;
      removedContracts += removedInFile;
    } catch {
      // Fail-safe: skip unreadable or corrupted project policy files without breaking daemon startup.
    }
  }

  return { scannedFiles, cleanedFiles, removedContracts };
}
