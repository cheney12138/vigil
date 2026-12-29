// ============================================================================
// File-Hint Runtime Guard (<3ms, Synchronous, Atomic Ledger, Fail-Open)
//
// 「文件触达实时递纸条（File-Scoped JIT Rule Nudge）」运行时评估器与两段式暂存/消费机制，
// 供 Claude Code、WorkBuddy、Codex、Copilot、Pi 与 Antigravity 全部复用：
// 1. evaluateFileHintPreToolGuard：在读/改文件工具执行前同步匹配项目规则，每会话每条规则至多提醒 1 次；
// 2. stageFileHintForNextModelCall + consumeStagedFileHints：供 Antigravity PostToolUse 暂存、
//    PreInvocation 极速消费注入模型并在真正投递时记录 policy_hits（rule_kind = 'file_hint'）。
//
// 约束：
// - 全同步 <3ms、原子写盘（tmp + renameSync）、严格 fail-open；
// - VITEST 未传入 homeDir/vigilRoot/guardStateDir 时静默未命中且不写盘，保证既有单测零回归。
// ============================================================================

import { createHash, randomUUID } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';

import {
  formatFileHintPaperNote,
  matchProjectFileHints,
  normalizeHintRelativePath,
  type MatchedFileHint,
} from '../domain/distillation/index.js';
import { normalizeSessionId } from '../adapters/headless-steering/fs-steering-store.js';
import { readProjectFileHintsSync } from '../adapters/managed-artifacts/fs-file-hint-store.js';
import { resolveCanonicalProjectRootSync } from '../adapters/managed-artifacts/paths.js';
import { recordPolicyHitBestEffort } from '../adapters/smartflow/policy-hit-recorder.js';
import { isFileMutationToolName } from './policy-pretool-guard.js';

export interface FileHintPreToolGuardInput {
  readonly agent: string;
  readonly sessionId?: string;
  readonly cwd?: string;
  readonly toolName: string;
  readonly toolInput?: unknown;
  readonly targetPathsOverride?: readonly string[];
  readonly nowMs?: number;
  readonly homeDir?: string;
  readonly vigilRoot?: string;
  readonly guardConfigPath?: string;
  readonly guardStateDir?: string;
  readonly policyDbPath?: string;
  readonly enabledOverride?: boolean;
  /** 仅匹配不标记已投递/不写审计，由上层在最终 allow 后调用 markFileHintsDeliveredSync 提交。 */
  readonly deferMarkDelivered?: boolean;
}

export interface FileHintPreToolGuardResult {
  readonly matched: boolean;
  readonly additionalContext?: string;
  readonly matchedRules: readonly MatchedFileHint[];
}

export interface StagedFileHintEntry {
  readonly ruleId: string;
  readonly dedupKey?: string;
  readonly canonicalCwd?: string;
  readonly assetId: string;
  readonly matchedFile: string;
  readonly toolName: string;
  readonly note: string;
  readonly stagedAt: number;
}

interface FileHintSessionLedger {
  readonly updatedAt: number;
  readonly deliveredRuleIds: readonly string[];
  readonly pendingNotes?: readonly StagedFileHintEntry[];
}

interface FileHintSessionPaths {
  readonly fileHintsRoot: string;
  readonly sessionDir: string;
  readonly deliveredDir: string;
  readonly stagedDir: string;
  readonly legacyFilePath: string;
}

interface DeliveredFileHintRecord {
  readonly ruleId: string;
  readonly dedupKey?: string;
  readonly canonicalCwd?: string;
  readonly deliveredAt: number;
}

interface StagedFileHintFileRecord {
  readonly entry: StagedFileHintEntry;
  readonly fileName: string;
}

const UNMATCHED_RESULT: FileHintPreToolGuardResult = Object.freeze({
  matched: false,
  matchedRules: [],
});

const NO_STAGED_RESULT = Object.freeze({
  staged: false,
  stagedCount: 0,
});

const NO_CONSUMED_HINTS_RESULT = Object.freeze({
  hasHints: false,
  deliveredCount: 0,
});

const LEDGER_TTL_MS = 4 * 60 * 60 * 1000;
const PENDING_NOTE_TTL_MS = 5 * 60 * 1000;
const CLEANUP_INTERVAL_MS = 10 * 60 * 1000;
const MAX_PENDING_NOTES = 16;
const MAX_CONSUMED_MESSAGE_CHARS = 3200;

const READ_TOOL_NAMES: ReadonlySet<string> = new Set([
  'read',
  'read_file',
  'view_file',
  'open_file',
  'read_slices',
  'quick_outline',
]);

const SINGLE_PATH_KEYS: readonly string[] = [
  'Path',
  'path',
  'file_path',
  'filePath',
  'TargetFile',
  'AbsolutePath',
  'target',
  'file',
  'notebook_path',
  'target_file',
  'targetFile',
];

const ARRAY_PATH_KEYS: readonly string[] = ['paths', 'outlines'];

const PATCH_TEXT_KEYS: readonly string[] = ['patch', 'input', 'diff', 'content'];

function shouldBypassInTestEnv(input: {
  readonly homeDir?: string;
  readonly vigilRoot?: string;
  readonly guardStateDir?: string;
}): boolean {
  const isTestEnv =
    process.env['VITEST'] === 'true' || process.env['NODE_ENV'] === 'test';
  if (!isTestEnv) {
    return false;
  }
  return (
    input.homeDir === undefined &&
    input.vigilRoot === undefined &&
    input.guardStateDir === undefined
  );
}

function resolveNowMs(nowMs?: number): number {
  return typeof nowMs === 'number' && Number.isFinite(nowMs) ? nowMs : Date.now();
}

function resolveGuardConfigPath(homeDir?: string, guardConfigPath?: string): string {
  if (typeof guardConfigPath === 'string' && guardConfigPath.trim().length > 0) {
    return guardConfigPath.trim();
  }
  const baseHome =
    typeof homeDir === 'string' && homeDir.trim().length > 0 ? homeDir.trim() : homedir();
  return join(baseHome, '.agentpulse', 'guard-config.json');
}

function isFileHintGuardEnabledSync(input: {
  readonly enabledOverride?: boolean;
  readonly homeDir?: string;
  readonly guardConfigPath?: string;
}): boolean {
  if (typeof input.enabledOverride === 'boolean') {
    return input.enabledOverride;
  }

  const envVal = process.env['VIGIL_RUNTIME_GUARDRAIL_HINTS']?.trim().toLowerCase();
  if (envVal === '0' || envVal === 'false') {
    return false;
  }

  const isTestEnv =
    process.env['VITEST'] === 'true' || process.env['NODE_ENV'] === 'test';
  if (isTestEnv && input.homeDir === undefined && input.guardConfigPath === undefined) {
    return true;
  }

  const configPath = resolveGuardConfigPath(input.homeDir, input.guardConfigPath);
  try {
    const raw = readFileSync(configPath, 'utf8');
    const parsed = JSON.parse(raw) as unknown;
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
      const flag = (parsed as Record<string, unknown>)['runtimeGuardrailHintsEnabled'];
      if (typeof flag === 'boolean') {
        return flag;
      }
    }
  } catch {
    // Fail-open: 配置文件缺失或损坏时默认开启
  }
  return true;
}

/**
 * 判断工具名是否属于需要文件触达递纸条的读/改文件工具。
 */
export function isFileHintEligibleToolName(toolName: string): boolean {
  const norm = toolName.trim().toLowerCase();
  if (norm.length === 0) {
    return false;
  }
  if (
    READ_TOOL_NAMES.has(norm) ||
    norm.endsWith('_read_slices') ||
    norm.endsWith('_quick_outline')
  ) {
    return true;
  }
  return isFileMutationToolName(norm) || norm.endsWith('_apply_edits');
}

function asPlainObject(value: unknown): Record<string, unknown> | undefined {
  if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return undefined;
}

function parseToolInput(raw: unknown): {
  readonly obj?: Record<string, unknown>;
  readonly rawPatchText?: string;
} {
  const direct = asPlainObject(raw);
  if (direct !== undefined) {
    return { obj: direct };
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (trimmed.startsWith('{')) {
      try {
        const parsed = asPlainObject(JSON.parse(trimmed));
        if (parsed !== undefined) {
          return { obj: parsed };
        }
      } catch {
        // Fall through to patch text inspection
      }
    }
    if (/^\*{3}\s+(?:Begin\s+Patch|(?:Update|Add)\s+File:)/mu.test(raw)) {
      return { rawPatchText: raw };
    }
  }
  return {};
}

function stripLineRangeSuffix(rawLineRange: string): string {
  let cleaned = rawLineRange.trim();
  cleaned = cleaned.replace(/#L\d+(?:-L?\d+)?$/iu, '');
  cleaned = cleaned.replace(/:\d+(?:-\d+)?(?:,\d+(?:-\d+)?)*$/u, '');
  return cleaned.trim();
}

function extractPatchFilePaths(patchText: string): string[] {
  const paths: string[] = [];
  const regex = /^\*{3}\s+(?:Update|Add)\s+File:\s*(.+)$/gmu;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(patchText)) !== null) {
    const target = match[1]?.trim();
    if (target !== undefined && target.length > 0) {
      paths.push(target);
    }
  }
  return paths;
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

function toProjectRelativeHintPath(rawPath: string, realCwd: string, rawCwd: string): string {
  const trimmed = rawPath.trim();
  if (trimmed.length === 0) {
    return '';
  }
  const slashInput = trimmed.replace(/\\/gu, '/');
  const resolvedTarget = isAbsolute(slashInput)
    ? resolve(slashInput)
    : resolve(rawCwd, slashInput);
  const realTarget = resolveExistingAncestorSync(resolvedTarget);
  const rel = relative(realCwd, realTarget).replace(/\\/gu, '/');
  if (
    rel === '' ||
    rel === '.' ||
    rel === '..' ||
    rel.startsWith('../') ||
    isAbsolute(rel)
  ) {
    return '';
  }
  return normalizeHintRelativePath(rel);
}

/**
 * 从多形态工具入参（含 `targetPathsOverride`）提取并归一化项目内相对路径，
 * 穿透软链接校验并严格拒绝逃逸出 `cwd` 的外部路径。
 */
export function extractTargetRelativePaths(
  cwd: string,
  toolName: string,
  toolInput: unknown,
  targetPathsOverride?: readonly string[],
): string[] {
  const cleanCwd = typeof cwd === 'string' ? cwd.trim() : '';
  if (cleanCwd.length === 0) {
    return [];
  }

  const candidates: string[] = [];

  if (Array.isArray(targetPathsOverride)) {
    for (const item of targetPathsOverride) {
      if (typeof item === 'string' && item.trim().length > 0) {
        candidates.push(item.trim());
      }
    }
  }

  const { obj, rawPatchText } = parseToolInput(toolInput);
  if (rawPatchText !== undefined) {
    candidates.push(...extractPatchFilePaths(rawPatchText));
  }

  if (obj !== undefined) {
    for (const key of SINGLE_PATH_KEYS) {
      const val = obj[key];
      if (typeof val === 'string' && val.trim().length > 0) {
        candidates.push(val.trim());
      }
    }

    for (const key of ARRAY_PATH_KEYS) {
      const arr = obj[key];
      if (Array.isArray(arr)) {
        for (const item of arr) {
          if (typeof item === 'string' && item.trim().length > 0) {
            candidates.push(item.trim());
          }
        }
      }
    }

    const slices = obj['slices'];
    if (Array.isArray(slices)) {
      for (const item of slices) {
        const sliceObj = asPlainObject(item);
        if (sliceObj === undefined) continue;
        const p =
          typeof sliceObj['path'] === 'string'
            ? sliceObj['path']
            : typeof sliceObj['Path'] === 'string'
              ? sliceObj['Path']
              : undefined;
        if (p !== undefined && p.trim().length > 0) {
          candidates.push(p.trim());
        }
      }
    }

    const lineRanges = obj['lineRanges'];
    if (Array.isArray(lineRanges)) {
      for (const item of lineRanges) {
        if (typeof item === 'string' && item.trim().length > 0) {
          const stripped = stripLineRangeSuffix(item);
          if (stripped.length > 0) {
            candidates.push(stripped);
          }
        }
      }
    }

    const edits = obj['edits'];
    if (Array.isArray(edits)) {
      for (const item of edits) {
        const editObj = asPlainObject(item);
        if (editObj === undefined) continue;
        for (const key of ['path', 'Path', 'file_path', 'filePath']) {
          const val = editObj[key];
          if (typeof val === 'string' && val.trim().length > 0) {
            candidates.push(val.trim());
            break;
          }
        }
      }
    }

    const lowerTool = toolName.trim().toLowerCase();
    for (const key of PATCH_TEXT_KEYS) {
      const text = obj[key];
      if (
        typeof text === 'string' &&
        (lowerTool === 'apply_patch' ||
          lowerTool === 'patch_file' ||
          /^\*{3}\s+(?:Begin\s+Patch|(?:Update|Add)\s+File:)/mu.test(text))
      ) {
        candidates.push(...extractPatchFilePaths(text));
      }
    }
  }

  if (candidates.length === 0) {
    return [];
  }

  const rawCwd = resolve(cleanCwd);
  const canonicalRoot = resolveCanonicalProjectRootSync(rawCwd);
  const realCwd = resolveExistingAncestorSync(canonicalRoot);
  const out: string[] = [];
  const seen = new Set<string>();

  for (const candidate of candidates) {
    const rel = toProjectRelativeHintPath(candidate, realCwd, rawCwd);
    if (rel.length > 0 && !seen.has(rel)) {
      seen.add(rel);
      out.push(rel);
    }
  }

  return out;
}

function resolveFileHintSessionPaths(params: {
  readonly sessionId?: string;
  readonly homeDir?: string;
  readonly vigilRoot?: string;
  readonly guardStateDir?: string;
}): FileHintSessionPaths {
  const normSid = normalizeSessionId(params.sessionId) ?? 'default';
  const digest = createHash('sha256').update(normSid).digest('hex');
  const baseDir =
    typeof params.guardStateDir === 'string' && params.guardStateDir.trim().length > 0
      ? params.guardStateDir.trim()
      : typeof params.homeDir === 'string' && params.homeDir.trim().length > 0
        ? join(params.homeDir.trim(), '.agentpulse', 'guard-state')
        : typeof params.vigilRoot === 'string' && params.vigilRoot.trim().length > 0
          ? join(params.vigilRoot.trim(), 'guard-state')
          : join(homedir(), '.agentpulse', 'guard-state');
  const fileHintsRoot = join(baseDir, 'file-hints');
  const sessionDir = join(fileHintsRoot, digest);
  return {
    fileHintsRoot,
    sessionDir,
    deliveredDir: join(sessionDir, 'delivered'),
    stagedDir: join(sessionDir, 'staged'),
    legacyFilePath: join(fileHintsRoot, `${digest}.json`),
  };
}

function hashEntryKey(key: string): string {
  return createHash('sha256').update(key).digest('hex').slice(0, 24);
}

function resolveCanonicalHintCwd(cwd: string | undefined): string {
  const clean = typeof cwd === 'string' ? cwd.trim() : '';
  if (clean.length === 0) return '';
  return resolveCanonicalProjectRootSync(clean);
}

function buildFileHintDedupKey(ruleId: string, canonicalCwd: string): string {
  return canonicalCwd.length > 0 ? `${canonicalCwd}\0${ruleId}` : ruleId;
}

function collectExcludedRuleIdsForCwd(
  state: {
    readonly deliveredRuleIds: readonly string[];
    readonly activePending: readonly StagedFileHintEntry[];
  },
  canonicalCwd: string,
): Set<string> {
  const excluded = new Set<string>();
  const prefix = canonicalCwd.length > 0 ? `${canonicalCwd}\0` : '';
  for (const key of state.deliveredRuleIds) {
    const sepIdx = key.indexOf('\0');
    if (sepIdx < 0) {
      excluded.add(key);
    } else if (prefix.length > 0 && key.startsWith(prefix)) {
      excluded.add(key.slice(prefix.length));
    }
  }
  for (const entry of state.activePending) {
    if (
      entry.canonicalCwd === undefined ||
      entry.canonicalCwd.length === 0 ||
      (canonicalCwd.length > 0 && entry.canonicalCwd === canonicalCwd)
    ) {
      excluded.add(entry.ruleId);
    }
  }
  return excluded;
}

function normalizeStringArray(raw: unknown): string[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim();
    if (trimmed.length > 0 && !seen.has(trimmed)) {
      seen.add(trimmed);
      out.push(trimmed);
    }
  }
  return out;
}

function parseStagedEntry(raw: unknown): StagedFileHintEntry | undefined {
  const obj = asPlainObject(raw);
  if (obj === undefined) {
    return undefined;
  }
  const ruleId = typeof obj['ruleId'] === 'string' ? obj['ruleId'].trim() : '';
  const assetId = typeof obj['assetId'] === 'string' ? obj['assetId'].trim() : '';
  const matchedFile =
    typeof obj['matchedFile'] === 'string' ? obj['matchedFile'].trim() : '';
  const toolName = typeof obj['toolName'] === 'string' ? obj['toolName'].trim() : '';
  const note = typeof obj['note'] === 'string' ? obj['note'].trim() : '';
  const stagedAt = obj['stagedAt'];
  if (
    ruleId.length === 0 ||
    assetId.length === 0 ||
    matchedFile.length === 0 ||
    toolName.length === 0 ||
    note.length === 0 ||
    typeof stagedAt !== 'number' ||
    !Number.isFinite(stagedAt)
  ) {
    return undefined;
  }
  const dedupKey =
    typeof obj['dedupKey'] === 'string' && obj['dedupKey'].trim().length > 0
      ? obj['dedupKey']
      : undefined;
  const canonicalCwd =
    typeof obj['canonicalCwd'] === 'string' && obj['canonicalCwd'].trim().length > 0
      ? obj['canonicalCwd'].trim()
      : undefined;
  return {
    ruleId,
    ...(dedupKey === undefined ? {} : { dedupKey }),
    ...(canonicalCwd === undefined ? {} : { canonicalCwd }),
    assetId,
    matchedFile,
    toolName,
    note,
    stagedAt,
  };
}

function emptyLedger(nowMs: number): FileHintSessionLedger {
  return {
    updatedAt: nowMs,
    deliveredRuleIds: [],
  };
}

function readLegacyFileHintLedgerSync(
  filePath: string,
  nowMs: number,
): FileHintSessionLedger | undefined {
  try {
    const raw = readFileSync(filePath, 'utf8');
    const parsed = JSON.parse(raw) as unknown;
    const obj = asPlainObject(parsed);
    if (obj === undefined || obj['v'] === 2) {
      return undefined;
    }
    const updatedAt = obj['updatedAt'];
    if (
      typeof updatedAt !== 'number' ||
      !Number.isFinite(updatedAt) ||
      nowMs - updatedAt > LEDGER_TTL_MS
    ) {
      return undefined;
    }

    const deliveredRuleIds = normalizeStringArray(obj['deliveredRuleIds']);
    const pendingRaw = obj['pendingNotes'];
    const pendingNotes: StagedFileHintEntry[] = [];
    if (Array.isArray(pendingRaw)) {
      for (const item of pendingRaw) {
        const entry = parseStagedEntry(item);
        if (entry !== undefined) {
          pendingNotes.push(entry);
        }
      }
    }

    return {
      updatedAt,
      deliveredRuleIds,
      ...(pendingNotes.length > 0 ? { pendingNotes } : {}),
    };
  } catch {
    return undefined;
  }
}

function writeJsonAtomicSync(filePath: string, payload: unknown): void {
  const dir = dirname(filePath);
  let tmpPath: string | undefined;
  try {
    mkdirSync(dir, { recursive: true });
    tmpPath = join(dir, `.tmp.${process.pid}.${randomUUID()}.json`);
    writeFileSync(tmpPath, JSON.stringify(payload), 'utf8');
    renameSync(tmpPath, filePath);
  } catch {
    if (tmpPath !== undefined) {
      try {
        rmSync(tmpPath, { force: true });
      } catch {
        // Ignore cleanup failure
      }
    }
  }
}

function readEntryFilesSync(
  dirPath: string,
): Array<{ readonly fileName: string; readonly parsed: Record<string, unknown> }> {
  let names: string[];
  try {
    names = readdirSync(dirPath);
  } catch {
    return [];
  }
  const items: Array<{ readonly fileName: string; readonly parsed: Record<string, unknown> }> = [];
  for (const fileName of names) {
    if (!fileName.endsWith('.json') || fileName.startsWith('.')) {
      continue;
    }
    try {
      const raw = readFileSync(join(dirPath, fileName), 'utf8');
      const obj = asPlainObject(JSON.parse(raw) as unknown);
      if (obj !== undefined) {
        items.push({ fileName, parsed: obj });
      }
    } catch {
      // Ignore ENOENT from concurrent consume or corrupt entry
    }
  }
  return items;
}

function markSessionMarkerSync(paths: FileHintSessionPaths, nowMs: number): void {
  writeJsonAtomicSync(paths.legacyFilePath, { v: 2, updatedAt: nowMs });
}

function migrateLegacyLedgerIfPresentSync(
  paths: FileHintSessionPaths,
  nowMs: number,
): void {
  const legacy = readLegacyFileHintLedgerSync(paths.legacyFilePath, nowMs);
  if (legacy === undefined) {
    return;
  }
  for (const ruleId of legacy.deliveredRuleIds) {
    const filePath = join(paths.deliveredDir, `${hashEntryKey(ruleId)}.json`);
    if (!existsSync(filePath)) {
      const payload: DeliveredFileHintRecord = { ruleId, deliveredAt: legacy.updatedAt };
      writeJsonAtomicSync(filePath, payload);
    }
  }
  for (const entry of legacy.pendingNotes ?? []) {
    if (nowMs - entry.stagedAt > PENDING_NOTE_TTL_MS) {
      continue;
    }
    const filePath = join(paths.stagedDir, `${hashEntryKey(entry.ruleId)}.json`);
    if (!existsSync(filePath)) {
      writeJsonAtomicSync(filePath, entry);
    }
  }
  markSessionMarkerSync(paths, Math.max(legacy.updatedAt, nowMs));
}

function readSessionFileHintStateSync(
  paths: FileHintSessionPaths,
  nowMs: number,
): {
  readonly deliveredRuleIds: string[];
  readonly activePending: StagedFileHintEntry[];
  readonly expiredStagedFileNames: string[];
} {
  migrateLegacyLedgerIfPresentSync(paths, nowMs);

  const deliveredRuleIds: string[] = [];
  const deliveredSeen = new Set<string>();
  for (const { parsed } of readEntryFilesSync(paths.deliveredDir)) {
    const ruleId = typeof parsed['ruleId'] === 'string' ? parsed['ruleId'].trim() : '';
    const dedupKey =
      typeof parsed['dedupKey'] === 'string' && parsed['dedupKey'].length > 0
        ? parsed['dedupKey']
        : ruleId;
    const deliveredAt = parsed['deliveredAt'];
    if (
      ruleId.length === 0 ||
      typeof deliveredAt !== 'number' ||
      !Number.isFinite(deliveredAt) ||
      nowMs - deliveredAt > LEDGER_TTL_MS
    ) {
      continue;
    }
    if (!deliveredSeen.has(dedupKey)) {
      deliveredSeen.add(dedupKey);
      deliveredRuleIds.push(dedupKey);
    }
  }

  const stagedRecords: StagedFileHintFileRecord[] = [];
  const expiredStagedFileNames: string[] = [];
  for (const { fileName, parsed } of readEntryFilesSync(paths.stagedDir)) {
    const entry = parseStagedEntry(parsed);
    if (entry === undefined || nowMs - entry.stagedAt > PENDING_NOTE_TTL_MS) {
      expiredStagedFileNames.push(fileName);
      continue;
    }
    const entryKey = entry.dedupKey ?? entry.ruleId;
    if (deliveredSeen.has(entryKey) || (entry.canonicalCwd === undefined && deliveredSeen.has(entry.ruleId))) {
      expiredStagedFileNames.push(fileName);
      continue;
    }
    stagedRecords.push({ entry, fileName });
  }

  stagedRecords.sort((a, b) =>
    a.entry.stagedAt !== b.entry.stagedAt
      ? a.entry.stagedAt - b.entry.stagedAt
      : a.entry.ruleId.localeCompare(b.entry.ruleId),
  );

  const activePending: StagedFileHintEntry[] = [];
  const pendingSeen = new Set<string>();
  for (const item of stagedRecords) {
    const entryKey = item.entry.dedupKey ?? item.entry.ruleId;
    if (pendingSeen.has(entryKey)) {
      continue;
    }
    pendingSeen.add(entryKey);
    activePending.push(item.entry);
  }

  return {
    deliveredRuleIds,
    activePending,
    expiredStagedFileNames,
  };
}

function maybeCleanupExpiredFileHintSessionsSync(
  fileHintsRoot: string,
  nowMs: number,
): void {
  try {
    const stampPath = join(fileHintsRoot, '.cleanup-at');
    try {
      const rawStamp = readFileSync(stampPath, 'utf8');
      const parsedStamp = Number(rawStamp.trim());
      if (
        Number.isFinite(parsedStamp) &&
        nowMs >= parsedStamp &&
        nowMs - parsedStamp < CLEANUP_INTERVAL_MS
      ) {
        return;
      }
    } catch {
      // Missing stamp -> proceed
    }

    mkdirSync(fileHintsRoot, { recursive: true });
    writeJsonAtomicSync(stampPath, nowMs);

    const entries = readdirSync(fileHintsRoot, { withFileTypes: true });
    const expiredDigests = new Set<string>();
    const markerDigests = new Set<string>();

    for (const dirent of entries) {
      if (dirent.name.startsWith('.')) {
        continue;
      }
      if (dirent.isFile() && dirent.name.endsWith('.json')) {
        const digest = dirent.name.slice(0, -'.json'.length);
        markerDigests.add(digest);
        try {
          const obj = asPlainObject(
            JSON.parse(readFileSync(join(fileHintsRoot, dirent.name), 'utf8')) as unknown,
          );
          const updatedAt = obj?.['updatedAt'];
          if (typeof updatedAt === 'number' && Number.isFinite(updatedAt) && nowMs - updatedAt > LEDGER_TTL_MS) {
            expiredDigests.add(digest);
            rmSync(join(fileHintsRoot, dirent.name), { force: true });
            rmSync(join(fileHintsRoot, digest), { recursive: true, force: true });
          }
        } catch {
          // Ignore malformed/concurrently deleted marker
        }
      }
    }

    for (const dirent of entries) {
      if (!dirent.isDirectory() || dirent.name.startsWith('.')) {
        continue;
      }
      if (markerDigests.has(dirent.name) || expiredDigests.has(dirent.name)) {
        continue;
      }
      const sessionDir = join(fileHintsRoot, dirent.name);
      let maxTs = -Infinity;
      for (const sub of ['delivered', 'staged']) {
        for (const { parsed } of readEntryFilesSync(join(sessionDir, sub))) {
          const ts =
            typeof parsed['deliveredAt'] === 'number'
              ? parsed['deliveredAt']
              : typeof parsed['stagedAt'] === 'number'
                ? parsed['stagedAt']
                : undefined;
          if (ts !== undefined && Number.isFinite(ts) && ts > maxTs) {
            maxTs = ts;
          }
        }
      }
      if (maxTs > -Infinity && nowMs - maxTs > LEDGER_TTL_MS) {
        rmSync(sessionDir, { recursive: true, force: true });
      }
    }
  } catch {
    // Fail-open cleanup
  }
}

function combineStagedNotes(
  entries: readonly StagedFileHintEntry[],
  maxChars = MAX_CONSUMED_MESSAGE_CHARS,
): {
  readonly systemMessage: string;
  readonly deliveredEntries: readonly StagedFileHintEntry[];
} {
  if (entries.length === 0 || maxChars <= 0) {
    return { systemMessage: '', deliveredEntries: [] };
  }
  const joined = entries.map((e) => e.note).join('\n');
  if (joined.length <= maxChars) {
    return { systemMessage: joined, deliveredEntries: entries };
  }

  const keptNotes: string[] = [];
  const keptEntries: StagedFileHintEntry[] = [];
  let used = 0;
  for (const entry of entries) {
    const separator = keptNotes.length === 0 ? 0 : 1;
    if (used + separator + entry.note.length <= maxChars) {
      keptNotes.push(entry.note);
      keptEntries.push(entry);
      used += separator + entry.note.length;
    } else {
      break;
    }
  }

  if (keptNotes.length > 0) {
    return {
      systemMessage: keptNotes.join('\n'),
      deliveredEntries: keptEntries,
    };
  }

  const first = entries[0]!;
  const truncated =
    maxChars === 1 ? '…' : `${first.note.slice(0, maxChars - 1).trimEnd()}…`;
  return {
    systemMessage: truncated,
    deliveredEntries: [first],
  };
}

/**
 * 同步 PreToolUse 护栏：在读/改文件工具执行前匹配项目规则，
 * 命中时每会话每规则至多投递 1 次并写入 `policy_hits`。
 */
export function evaluateFileHintPreToolGuard(
  input: FileHintPreToolGuardInput,
): FileHintPreToolGuardResult {
  try {
    if (shouldBypassInTestEnv(input) || !isFileHintGuardEnabledSync(input)) {
      return UNMATCHED_RESULT;
    }

    const cleanCwd = typeof input.cwd === 'string' ? input.cwd.trim() : '';
    if (cleanCwd.length === 0 || !isFileHintEligibleToolName(input.toolName)) {
      return UNMATCHED_RESULT;
    }

    const targetPaths = extractTargetRelativePaths(
      cleanCwd,
      input.toolName,
      input.toolInput,
      input.targetPathsOverride,
    );
    if (targetPaths.length === 0) {
      return UNMATCHED_RESULT;
    }

    const rules = readProjectFileHintsSync(cleanCwd, {
      ...(input.homeDir === undefined ? {} : { homeDir: input.homeDir }),
      ...(input.vigilRoot === undefined ? {} : { vigilRoot: input.vigilRoot }),
    });
    if (rules.length === 0) {
      return UNMATCHED_RESULT;
    }

    const nowMs = resolveNowMs(input.nowMs);
    const canonicalCwd = resolveCanonicalHintCwd(cleanCwd);
    const paths = resolveFileHintSessionPaths({
      ...(input.sessionId === undefined ? {} : { sessionId: input.sessionId }),
      ...(input.homeDir === undefined ? {} : { homeDir: input.homeDir }),
      ...(input.vigilRoot === undefined ? {} : { vigilRoot: input.vigilRoot }),
      ...(input.guardStateDir === undefined ? {} : { guardStateDir: input.guardStateDir }),
    });
    const state = readSessionFileHintStateSync(paths, nowMs);
    const excludedRuleIds = collectExcludedRuleIdsForCwd(state, canonicalCwd);

    const matchedRules = matchProjectFileHints({
      targetPaths,
      rules,
      deliveredRuleIds: excludedRuleIds,
    });
    if (matchedRules.length === 0) {
      return UNMATCHED_RESULT;
    }

    const additionalContext = formatFileHintPaperNote(matchedRules);
    if (additionalContext === undefined || additionalContext.length === 0) {
      return UNMATCHED_RESULT;
    }

    if (input.deferMarkDelivered !== true) {
      markFileHintsDeliveredSync({
        agent: input.agent,
        ...(input.sessionId === undefined ? {} : { sessionId: input.sessionId }),
        cwd: cleanCwd,
        toolName: input.toolName,
        matchedRules,
        nowMs,
        ...(input.homeDir === undefined ? {} : { homeDir: input.homeDir }),
        ...(input.vigilRoot === undefined ? {} : { vigilRoot: input.vigilRoot }),
        ...(input.guardStateDir === undefined ? {} : { guardStateDir: input.guardStateDir }),
        ...(input.policyDbPath === undefined ? {} : { policyDbPath: input.policyDbPath }),
      });
    }

    return {
      matched: true,
      additionalContext,
      matchedRules,
    };
  } catch {
    return UNMATCHED_RESULT;
  }
}

/**
 * 将已匹配的 file-hints 原子标记为已投递并补记 `policy_hits`（供延迟提交管线在最终 allow 后调用）。
 */
export function markFileHintsDeliveredSync(input: {
  readonly agent: string;
  readonly sessionId?: string;
  readonly cwd?: string;
  readonly toolName: string;
  readonly matchedRules: readonly MatchedFileHint[];
  readonly nowMs?: number;
  readonly homeDir?: string;
  readonly vigilRoot?: string;
  readonly guardStateDir?: string;
  readonly policyDbPath?: string;
}): void {
  try {
    if (shouldBypassInTestEnv(input) || input.matchedRules.length === 0) {
      return;
    }
    const cleanCwd = typeof input.cwd === 'string' ? input.cwd.trim() : '';
    const canonicalCwd = resolveCanonicalHintCwd(cleanCwd);
    const nowMs = resolveNowMs(input.nowMs);
    const paths = resolveFileHintSessionPaths({
      ...(input.sessionId === undefined ? {} : { sessionId: input.sessionId }),
      ...(input.homeDir === undefined ? {} : { homeDir: input.homeDir }),
      ...(input.vigilRoot === undefined ? {} : { vigilRoot: input.vigilRoot }),
      ...(input.guardStateDir === undefined ? {} : { guardStateDir: input.guardStateDir }),
    });

    for (const m of input.matchedRules) {
      const dedupKey = buildFileHintDedupKey(m.rule.id, canonicalCwd);
      const deliveredRecord: DeliveredFileHintRecord = {
        ruleId: m.rule.id,
        dedupKey,
        ...(canonicalCwd.length > 0 ? { canonicalCwd } : {}),
        deliveredAt: nowMs,
      };
      writeJsonAtomicSync(
        join(paths.deliveredDir, `${hashEntryKey(dedupKey)}.json`),
        deliveredRecord,
      );
    }
    markSessionMarkerSync(paths, nowMs);
    maybeCleanupExpiredFileHintSessionsSync(paths.fileHintsRoot, nowMs);

    const projectKey =
      canonicalCwd.length > 0
        ? basename(canonicalCwd) || 'project'
        : basename(cleanCwd) || 'project';
    for (const m of input.matchedRules) {
      recordPolicyHitBestEffort(
        {
          agent: input.agent,
          projectKey,
          ruleId: `file-hint:${m.rule.id}`,
          ruleKind: 'file_hint',
          decision: 'warn',
          toolName: input.toolName,
          target: m.matchedFile,
          assetId: m.rule.assetId,
          timestamp: nowMs,
        },
        input.policyDbPath,
      );
    }
  } catch {
    /* fail-open */
  }
}

/**
 * Antigravity PostToolUse 暂存阶段：
 * 命中规则且尚未投递/暂存时，生成纸条追加到会话台账 `pendingNotes`（上限 4 条）并原子落盘；
 * 未命中任何规则时 0 写盘，且此阶段不计入 `policy_hits`。
 */
export function stageFileHintForNextModelCall(
  input: FileHintPreToolGuardInput,
): { readonly staged: boolean; readonly stagedCount: number } {
  try {
    if (shouldBypassInTestEnv(input) || !isFileHintGuardEnabledSync(input)) {
      return NO_STAGED_RESULT;
    }

    const cleanCwd = typeof input.cwd === 'string' ? input.cwd.trim() : '';
    if (cleanCwd.length === 0 || !isFileHintEligibleToolName(input.toolName)) {
      return NO_STAGED_RESULT;
    }

    const targetPaths = extractTargetRelativePaths(
      cleanCwd,
      input.toolName,
      input.toolInput,
      input.targetPathsOverride,
    );
    if (targetPaths.length === 0) {
      return NO_STAGED_RESULT;
    }

    const rules = readProjectFileHintsSync(cleanCwd, {
      ...(input.homeDir === undefined ? {} : { homeDir: input.homeDir }),
      ...(input.vigilRoot === undefined ? {} : { vigilRoot: input.vigilRoot }),
    });
    if (rules.length === 0) {
      return NO_STAGED_RESULT;
    }

    const nowMs = resolveNowMs(input.nowMs);
    const canonicalCwd = resolveCanonicalHintCwd(cleanCwd);
    const paths = resolveFileHintSessionPaths({
      ...(input.sessionId === undefined ? {} : { sessionId: input.sessionId }),
      ...(input.homeDir === undefined ? {} : { homeDir: input.homeDir }),
      ...(input.vigilRoot === undefined ? {} : { vigilRoot: input.vigilRoot }),
      ...(input.guardStateDir === undefined ? {} : { guardStateDir: input.guardStateDir }),
    });
    const state = readSessionFileHintStateSync(paths, nowMs);
    if (state.activePending.length >= MAX_PENDING_NOTES) {
      return NO_STAGED_RESULT;
    }

    const excludedRuleIds = collectExcludedRuleIdsForCwd(state, canonicalCwd);

    const matchedRules = matchProjectFileHints({
      targetPaths,
      rules,
      deliveredRuleIds: excludedRuleIds,
    });
    if (matchedRules.length === 0) {
      return NO_STAGED_RESULT;
    }

    const remainingSlots = MAX_PENDING_NOTES - state.activePending.length;
    const newEntries: StagedFileHintEntry[] = [];
    for (const m of matchedRules) {
      if (newEntries.length >= remainingSlots) {
        break;
      }
      const note = formatFileHintPaperNote([m]);
      if (note === undefined || note.length === 0) {
        continue;
      }
      const dedupKey = buildFileHintDedupKey(m.rule.id, canonicalCwd);
      newEntries.push({
        ruleId: m.rule.id,
        dedupKey,
        ...(canonicalCwd.length > 0 ? { canonicalCwd } : {}),
        assetId: m.rule.assetId,
        matchedFile: m.matchedFile,
        toolName: input.toolName,
        note,
        stagedAt: nowMs,
      });
    }

    if (newEntries.length === 0) {
      return NO_STAGED_RESULT;
    }

    for (const entry of newEntries) {
      writeJsonAtomicSync(
        join(paths.stagedDir, `${hashEntryKey(entry.dedupKey ?? entry.ruleId)}.json`),
        entry,
      );
    }
    markSessionMarkerSync(paths, nowMs);
    maybeCleanupExpiredFileHintSessionsSync(paths.fileHintsRoot, nowMs);

    return {
      staged: true,
      stagedCount: newEntries.length,
    };
  } catch {
    return NO_STAGED_RESULT;
  }
}

/**
 * Antigravity PreInvocation 消费阶段：
 * 若会话台账文件不存在则立即 `<0.1ms` 返回空；存在且有未过期未投递纸条时，
 * 拼合并返回 `systemMessage`（`<= 3200` 字符），原子落盘去重并补记 `policy_hits`。
 */
export function consumeStagedFileHints(input: {
  readonly agent: string;
  readonly sessionId?: string;
  readonly cwd?: string;
  readonly nowMs?: number;
  readonly homeDir?: string;
  readonly guardStateDir?: string;
  readonly policyDbPath?: string;
}): {
  readonly hasHints: boolean;
  readonly systemMessage?: string;
  readonly deliveredCount: number;
} {
  try {
    if (shouldBypassInTestEnv(input)) {
      return NO_CONSUMED_HINTS_RESULT;
    }

    const paths = resolveFileHintSessionPaths({
      ...(input.sessionId === undefined ? {} : { sessionId: input.sessionId }),
      ...(input.homeDir === undefined ? {} : { homeDir: input.homeDir }),
      ...(input.guardStateDir === undefined ? {} : { guardStateDir: input.guardStateDir }),
    });
    if (!existsSync(paths.sessionDir) && !existsSync(paths.legacyFilePath)) {
      return NO_CONSUMED_HINTS_RESULT;
    }

    if (!isFileHintGuardEnabledSync(input)) {
      return NO_CONSUMED_HINTS_RESULT;
    }

    const nowMs = resolveNowMs(input.nowMs);
    const state = readSessionFileHintStateSync(paths, nowMs);

    for (const expiredName of state.expiredStagedFileNames) {
      try {
        rmSync(join(paths.stagedDir, expiredName), { force: true });
      } catch {
        // Ignore concurrent unlink
      }
    }

    if (state.activePending.length === 0) {
      return NO_CONSUMED_HINTS_RESULT;
    }

    const { systemMessage, deliveredEntries } = combineStagedNotes(
      state.activePending,
      MAX_CONSUMED_MESSAGE_CHARS,
    );
    if (systemMessage.length === 0 || deliveredEntries.length === 0) {
      return NO_CONSUMED_HINTS_RESULT;
    }

    for (const entry of deliveredEntries) {
      const entryKey = entry.dedupKey ?? entry.ruleId;
      const ruleHash = hashEntryKey(entryKey);
      const deliveredRecord: DeliveredFileHintRecord = {
        ruleId: entry.ruleId,
        ...(entry.dedupKey === undefined ? {} : { dedupKey: entry.dedupKey }),
        ...(entry.canonicalCwd === undefined ? {} : { canonicalCwd: entry.canonicalCwd }),
        deliveredAt: nowMs,
      };
      writeJsonAtomicSync(join(paths.deliveredDir, `${ruleHash}.json`), deliveredRecord);
      try {
        rmSync(join(paths.stagedDir, `${ruleHash}.json`), { force: true });
      } catch {
        // Ignore concurrent unlink
      }
    }
    markSessionMarkerSync(paths, nowMs);

    const cleanCwd = typeof input.cwd === 'string' ? input.cwd.trim() : '';
    const projectKey = cleanCwd.length > 0 ? basename(cleanCwd) || 'project' : undefined;
    for (const entry of deliveredEntries) {
      recordPolicyHitBestEffort(
        {
          agent: input.agent,
          ...(projectKey === undefined ? {} : { projectKey }),
          ruleId: `file-hint:${entry.ruleId}`,
          ruleKind: 'file_hint',
          decision: 'warn',
          toolName: entry.toolName,
          target: entry.matchedFile,
          assetId: entry.assetId,
          timestamp: nowMs,
        },
        input.policyDbPath,
      );
    }

    return {
      hasHints: true,
      systemMessage,
      deliveredCount: deliveredEntries.length,
    };
  } catch {
    return NO_CONSUMED_HINTS_RESULT;
  }
}
