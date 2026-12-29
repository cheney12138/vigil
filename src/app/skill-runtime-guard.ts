// ============================================================================
// Skill Runtime Guard (<3ms, Synchronous, Atomic Ledger, Fail-Open)
//
// L2/L3 技能运行时双阶段物理护栏：
// 1. JIT 轻推（Runtime Skill Nudge）：AI 手敲散装命令绕过已启用多步技能时，
//    每会话每条技能至多轻推 1 次（返回 additionalContext + 审计 skill_runtime warn）；
// 2. L3 提交前门禁（Delivery Gate）：绑定 delivery_gate 的技能范围内文件被改动后，
//    若尚未运行固化脚本或等效步骤即尝试提交/发版，返回 confirm 触发灵动岛审批；
// 3. 修改技能关联文件后自动失效该技能的已通过标记，确保改完代码必须重新验证。
//
// 约束：
// - 全同步 <3ms、原子写盘（tmp + rename）、严格 fail-open；
// - VITEST 未传入 homeDir/vigilRoot/guardStateDir 时静默放行且不写盘，保证既有单测零回归。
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
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';

import {
  findBypassedSkillForCommand,
  findViolatedDeliveryGateSkills,
  isCommitOrReleaseCommand,
  isSkillScriptInvocation,
  matchesFileScopes,
  normalizeStepCommandForMatch,
  type ActiveProjectSkillMeta,
} from '../domain/distillation/skill-runtime-matcher.js';
import { normalizeSessionId } from '../adapters/headless-steering/fs-steering-store.js';
import { listProjectExecutableSkillsSync } from '../adapters/managed-artifacts/fs-executable-skill-store.js';
import { recordPolicyHitBestEffort } from '../adapters/smartflow/policy-hit-recorder.js';
import {
  extractMutatedFilesFromToolInput,
  isFileMutationToolName,
} from './policy-pretool-guard.js';

export interface SkillRuntimePreToolGuardInput {
  readonly agent: string;
  readonly sessionId?: string;
  readonly cwd?: string;
  readonly toolName: string;
  readonly toolInput: unknown;
  readonly commandOverride?: string;
  readonly nowMs?: number;
  readonly homeDir?: string;
  readonly vigilRoot?: string;
  readonly guardStateDir?: string;
  readonly policyDbPath?: string;
  /** 延迟到实际向模型投递时再写入 skill_runtime warn 审计（如 AGY PreInvocation 通道）。 */
  readonly deferBypassAudit?: boolean;
  /** 仅评估不立即写入 mutatedPaths（供统一管线在后续免疫/门禁 deny 检查通过后再落账）。 */
  readonly deferMutationMark?: boolean;
}

export interface SkillRuntimePreToolGuardResult {
  readonly decision: 'allow' | 'confirm';
  readonly additionalContext?: string;
  readonly reason?: string;
  readonly ruleId?: string;
  readonly assetId?: string;
  readonly skillSlug?: string;
  readonly skillTitle?: string;
  readonly runCommand?: string;
  readonly matchedFiles?: readonly string[];
}

export interface SkillRuntimeToolOutcomeInput {
  readonly sessionId?: string;
  readonly cwd?: string;
  readonly toolName: string;
  readonly toolInput?: unknown;
  readonly commandOverride?: string;
  readonly isError: boolean;
  readonly nowMs?: number;
  readonly homeDir?: string;
  readonly vigilRoot?: string;
  readonly guardStateDir?: string;
}

export interface SkillRuntimeFileMutationInput {
  readonly sessionId?: string;
  readonly cwd: string;
  readonly filePaths: readonly string[];
  readonly nowMs?: number;
  readonly homeDir?: string;
  readonly vigilRoot?: string;
  readonly guardStateDir?: string;
}

interface SkillRuntimeLedger {
  readonly updatedAt: number;
  readonly mutatedPaths: readonly string[];
  readonly passedSkillSlugs: readonly string[];
  readonly passedCommands: readonly string[];
  readonly nudgedSkillSlugs: readonly string[];
  readonly pendingSkillSlugs?: readonly string[];
}

interface SkillRuntimeSessionPaths {
  readonly baseDir: string;
  readonly sessionDir: string;
  readonly mutatedDir: string;
  readonly skillsDir: string;
  readonly commandsDir: string;
  readonly bypassedDir: string;
  readonly legacyFilePath: string;
}

interface MutatedPathRecord {
  readonly path: string;
  readonly ts: number;
  readonly seq?: number;
}

interface SkillStatusRecord {
  readonly slug: string;
  readonly status: 'pending' | 'passed';
  readonly updatedAt: number;
  readonly passedAt?: number;
  readonly pending?: boolean;
}

interface PassedCommandRecord {
  readonly command: string;
  readonly ts: number;
}

interface BypassedSkillRecord {
  readonly slug: string;
  readonly ts: number;
}

const ALLOW_RESULT: SkillRuntimePreToolGuardResult = Object.freeze({
  decision: 'allow',
});

const LEDGER_TTL_MS = 4 * 60 * 60 * 1000;
const CLEANUP_INTERVAL_MS = 10 * 60 * 1000;
const MAX_LEDGER_ITEMS = 120;

let monotonicSeq = 0;

function nextSeq(): number {
  monotonicSeq += 1;
  return monotonicSeq;
}

const SHELL_TOOL_NAMES: ReadonlySet<string> = new Set([
  'bash',
  'sh',
  'shell',
  'zsh',
  'pwsh',
  'run_command',
  'runcommand',
  'run-command',
  'run_terminal_cmd',
  'exec_command',
  'shell_command',
  'run_shell_command',
  'execute_command',
  'local_shell',
  'container.exec',
  'functions.exec_command',
  'powershell',
  'terminal',
]);

const SHELL_BINARIES: ReadonlySet<string> = new Set([
  'zsh',
  'bash',
  'sh',
  'dash',
  'fish',
  'ksh',
  'pwsh',
  'powershell',
  'cmd',
  'cmd.exe',
]);

const COMMAND_KEYS: readonly string[] = [
  'command',
  'cmd',
  'CommandLine',
  'commandLine',
  'command_line',
  'script',
  'shell_command',
  'args',
  'argv',
];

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

function asPlainObject(value: unknown): Record<string, unknown> | undefined {
  if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed.startsWith('{')) {
      try {
        const parsed = JSON.parse(trimmed) as unknown;
        if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
          return parsed as Record<string, unknown>;
        }
      } catch {
        return undefined;
      }
    }
  }
  return undefined;
}

function extractShellCommand(
  toolInput: unknown,
  commandOverride?: string,
): string | undefined {
  if (typeof commandOverride === 'string' && commandOverride.trim().length > 0) {
    return commandOverride.trim();
  }
  const obj = asPlainObject(toolInput);
  if (obj === undefined) {
    return undefined;
  }
  for (const key of COMMAND_KEYS) {
    const raw = obj[key];
    if (typeof raw === 'string') {
      const trimmed = raw.trim();
      if (trimmed.length > 0) {
        return trimmed;
      }
      continue;
    }
    if (Array.isArray(raw)) {
      const parts = raw
        .filter((item): item is string => typeof item === 'string')
        .map((item) => item.trim())
        .filter((item) => item.length > 0);
      if (parts.length === 0) {
        continue;
      }
      const shellBin = basename(parts[0]!).toLowerCase();
      if (SHELL_BINARIES.has(shellBin) && parts.length >= 3) {
        for (let i = 1; i < parts.length - 1; i += 1) {
          const flag = parts[i]!.toLowerCase();
          if (flag === '/c' || /^-[a-z]*c[a-z]*$/u.test(flag)) {
            const inner = parts[i + 1]!.trim();
            if (inner.length > 0) {
              return inner;
            }
          }
        }
      }
      return parts.join(' ');
    }
  }
  return undefined;
}

function safeRealpath(targetPath: string): string {
  try {
    return realpathSync(targetPath);
  } catch {
    return resolve(targetPath);
  }
}

function resolveSkillRuntimeSessionPaths(params: {
  readonly sessionId?: string;
  readonly cwd: string;
  readonly homeDir?: string;
  readonly vigilRoot?: string;
  readonly guardStateDir?: string;
}): SkillRuntimeSessionPaths {
  const normSid = normalizeSessionId(params.sessionId) ?? 'default';
  const canonicalCwd = safeRealpath(params.cwd);
  const digest = createHash('sha256')
    .update(`${normSid}|${canonicalCwd}`)
    .digest('hex');
  const baseDir =
    typeof params.guardStateDir === 'string' && params.guardStateDir.trim().length > 0
      ? params.guardStateDir.trim()
      : typeof params.homeDir === 'string' && params.homeDir.trim().length > 0
        ? join(params.homeDir.trim(), '.agentpulse', 'runtime-guards')
        : typeof params.vigilRoot === 'string' && params.vigilRoot.trim().length > 0
          ? join(params.vigilRoot.trim(), 'runtime-guards')
          : join(homedir(), '.agentpulse', 'runtime-guards');
  const sessionDir = join(baseDir, `skill-${digest}`);
  return {
    baseDir,
    sessionDir,
    mutatedDir: join(sessionDir, 'mutated'),
    skillsDir: join(sessionDir, 'skills'),
    commandsDir: join(sessionDir, 'commands'),
    bypassedDir: join(sessionDir, 'bypassed'),
    legacyFilePath: join(baseDir, `skill-${digest}.json`),
  };
}

function hashEntryKey(key: string): string {
  return createHash('sha256').update(key).digest('hex').slice(0, 24);
}

function normalizeStringArray(raw: unknown, maxLen?: number): string[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim();
    if (trimmed.length === 0 || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  if (maxLen !== undefined && out.length > maxLen) {
    return out.slice(-maxLen);
  }
  return out;
}

function readLegacySkillLedgerSync(
  filePath: string,
  nowMs: number,
): SkillRuntimeLedger | undefined {
  try {
    const raw = readFileSync(filePath, 'utf8');
    const parsed = JSON.parse(raw) as unknown;
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      return undefined;
    }
    const obj = parsed as Record<string, unknown>;
    if (obj['v'] === 2) {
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
    return {
      updatedAt,
      mutatedPaths: normalizeStringArray(obj['mutatedPaths'], MAX_LEDGER_ITEMS),
      passedSkillSlugs: normalizeStringArray(obj['passedSkillSlugs']),
      passedCommands: normalizeStringArray(obj['passedCommands'], MAX_LEDGER_ITEMS),
      nudgedSkillSlugs: normalizeStringArray(obj['nudgedSkillSlugs']),
      ...(Array.isArray(obj['pendingSkillSlugs'])
        ? { pendingSkillSlugs: normalizeStringArray(obj['pendingSkillSlugs']) }
        : {}),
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
        /* ignore */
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
      const parsed = JSON.parse(raw) as unknown;
      if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
        items.push({ fileName, parsed: parsed as Record<string, unknown> });
      }
    } catch {
      /* ignore ENOENT from concurrent unlink */
    }
  }
  return items;
}

function markSkillSessionMarkerSync(paths: SkillRuntimeSessionPaths, nowMs: number): void {
  writeJsonAtomicSync(paths.legacyFilePath, { v: 2, updatedAt: nowMs });
}

function migrateLegacySkillLedgerIfPresentSync(
  paths: SkillRuntimeSessionPaths,
  nowMs: number,
): void {
  const legacy = readLegacySkillLedgerSync(paths.legacyFilePath, nowMs);
  if (legacy === undefined) {
    return;
  }
  for (const relPath of legacy.mutatedPaths) {
    const filePath = join(paths.mutatedDir, `${hashEntryKey(relPath)}.json`);
    if (!existsSync(filePath)) {
      const rec: MutatedPathRecord = { path: relPath, ts: legacy.updatedAt, seq: nextSeq() };
      writeJsonAtomicSync(filePath, rec);
    }
  }
  const pendingSet = new Set(legacy.pendingSkillSlugs ?? []);
  const passedSet = new Set(legacy.passedSkillSlugs);
  for (const slug of new Set([...passedSet, ...pendingSet])) {
    const filePath = join(paths.skillsDir, `${hashEntryKey(slug)}.json`);
    if (!existsSync(filePath)) {
      const isPassed = passedSet.has(slug);
      const isPending = pendingSet.has(slug);
      const rec: SkillStatusRecord = {
        slug,
        status: isPassed ? 'passed' : 'pending',
        updatedAt: legacy.updatedAt,
        ...(isPassed ? { passedAt: legacy.updatedAt } : {}),
        ...(isPending ? { pending: true } : {}),
      };
      writeJsonAtomicSync(filePath, rec);
    }
  }
  for (const command of legacy.passedCommands) {
    const filePath = join(paths.commandsDir, `${hashEntryKey(command)}.json`);
    if (!existsSync(filePath)) {
      const rec: PassedCommandRecord = { command, ts: legacy.updatedAt };
      writeJsonAtomicSync(filePath, rec);
    }
  }
  for (const slug of legacy.nudgedSkillSlugs) {
    const filePath = join(paths.bypassedDir, `${hashEntryKey(slug)}.json`);
    if (!existsSync(filePath)) {
      const rec: BypassedSkillRecord = { slug, ts: legacy.updatedAt };
      writeJsonAtomicSync(filePath, rec);
    }
  }
  markSkillSessionMarkerSync(paths, Math.max(legacy.updatedAt, nowMs));
}

function skillSlugVariants(slug: string): string[] {
  const alt = slug.startsWith('vigil-') ? slug.slice('vigil-'.length) : `vigil-${slug}`;
  return alt === slug ? [slug] : [slug, alt];
}

function readSkillSessionStateSync(
  paths: SkillRuntimeSessionPaths,
  skills: readonly ActiveProjectSkillMeta[],
  nowMs: number,
): {
  readonly mutatedPaths: readonly string[];
  readonly passedSkillSlugs: readonly string[];
  readonly passedCommands: readonly string[];
  readonly nudgedSkillSlugs: readonly string[];
  readonly pendingSkillSlugs: readonly string[];
} {
  migrateLegacySkillLedgerIfPresentSync(paths, nowMs);

  const mutatedEntries: MutatedPathRecord[] = [];
  for (const { parsed } of readEntryFilesSync(paths.mutatedDir)) {
    const relPath = typeof parsed['path'] === 'string' ? parsed['path'].trim() : '';
    const ts = parsed['ts'];
    const seq = typeof parsed['seq'] === 'number' && Number.isFinite(parsed['seq'])
      ? parsed['seq']
      : undefined;
    if (relPath.length === 0 || typeof ts !== 'number' || !Number.isFinite(ts) || nowMs - ts > LEDGER_TTL_MS) {
      continue;
    }
    mutatedEntries.push({ path: relPath, ts, ...(seq === undefined ? {} : { seq }) });
  }
  mutatedEntries.sort((a, b) =>
    a.ts !== b.ts
      ? a.ts - b.ts
      : (a.seq ?? 0) !== (b.seq ?? 0)
        ? (a.seq ?? 0) - (b.seq ?? 0)
        : a.path.localeCompare(b.path),
  );
  const cappedMutated =
    mutatedEntries.length > MAX_LEDGER_ITEMS
      ? mutatedEntries.slice(-MAX_LEDGER_ITEMS)
      : mutatedEntries;
  const mutatedPaths = cappedMutated.map((e) => e.path);

  const maxMutatedTsBySlug = new Map<string, number>();
  for (const skill of skills) {
    let maxTs = -Infinity;
    for (const entry of cappedMutated) {
      if (matchesFileScopes([entry.path], skill.fileScopes).length > 0 && entry.ts > maxTs) {
        maxTs = entry.ts;
      }
    }
    if (maxTs > -Infinity) {
      for (const variant of skillSlugVariants(skill.slug)) {
        const prev = maxMutatedTsBySlug.get(variant);
        if (prev === undefined || maxTs > prev) {
          maxMutatedTsBySlug.set(variant, maxTs);
        }
      }
    }
  }

  const passedSkillSlugs: string[] = [];
  const pendingSkillSlugs: string[] = [];
  for (const { parsed } of readEntryFilesSync(paths.skillsDir)) {
    const slug = typeof parsed['slug'] === 'string' ? parsed['slug'].trim() : '';
    const updatedAt = parsed['updatedAt'];
    if (
      slug.length === 0 ||
      typeof updatedAt !== 'number' ||
      !Number.isFinite(updatedAt) ||
      nowMs - updatedAt > LEDGER_TTL_MS
    ) {
      continue;
    }
    const status = parsed['status'];
    const passedAt =
      typeof parsed['passedAt'] === 'number' && Number.isFinite(parsed['passedAt'])
        ? parsed['passedAt']
        : status === 'passed'
          ? updatedAt
          : undefined;
    const maxMutatedTs = maxMutatedTsBySlug.get(slug);
    if (passedAt !== undefined && (maxMutatedTs === undefined || maxMutatedTs <= passedAt)) {
      passedSkillSlugs.push(slug);
    }
    if (parsed['pending'] === true || status === 'pending') {
      pendingSkillSlugs.push(slug);
    }
  }

  const commandEntries: PassedCommandRecord[] = [];
  for (const { parsed } of readEntryFilesSync(paths.commandsDir)) {
    const command = typeof parsed['command'] === 'string' ? parsed['command'].trim() : '';
    const ts = parsed['ts'];
    if (
      command.length === 0 ||
      typeof ts !== 'number' ||
      !Number.isFinite(ts) ||
      nowMs - ts > LEDGER_TTL_MS
    ) {
      continue;
    }
    let invalidatedByNewerMutation = false;
    for (const skill of skills) {
      const maxMutatedTs = maxMutatedTsBySlug.get(skill.slug);
      if (
        maxMutatedTs !== undefined &&
        ts < maxMutatedTs &&
        skill.steps.some((step) => commandMatchesStep(command, step))
      ) {
        invalidatedByNewerMutation = true;
        break;
      }
    }
    if (!invalidatedByNewerMutation) {
      commandEntries.push({ command, ts });
    }
  }
  commandEntries.sort((a, b) => (a.ts !== b.ts ? a.ts - b.ts : a.command.localeCompare(b.command)));
  const passedCommands = (
    commandEntries.length > MAX_LEDGER_ITEMS
      ? commandEntries.slice(-MAX_LEDGER_ITEMS)
      : commandEntries
  ).map((e) => e.command);

  const nudgedSkillSlugs: string[] = [];
  for (const { parsed } of readEntryFilesSync(paths.bypassedDir)) {
    const slug = typeof parsed['slug'] === 'string' ? parsed['slug'].trim() : '';
    const ts = parsed['ts'];
    if (slug.length === 0 || typeof ts !== 'number' || !Number.isFinite(ts) || nowMs - ts > LEDGER_TTL_MS) {
      continue;
    }
    nudgedSkillSlugs.push(slug);
  }

  return {
    mutatedPaths,
    passedSkillSlugs,
    passedCommands,
    nudgedSkillSlugs,
    pendingSkillSlugs,
  };
}

function readSkillPassedAtSync(paths: SkillRuntimeSessionPaths, slug: string, nowMs: number): number | undefined {
  try {
    const raw = readFileSync(join(paths.skillsDir, `${hashEntryKey(slug)}.json`), 'utf8');
    const parsed = JSON.parse(raw) as unknown;
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      return undefined;
    }
    const obj = parsed as Record<string, unknown>;
    const updatedAt = obj['updatedAt'];
    if (typeof updatedAt !== 'number' || !Number.isFinite(updatedAt) || nowMs - updatedAt > LEDGER_TTL_MS) {
      return undefined;
    }
    if (typeof obj['passedAt'] === 'number' && Number.isFinite(obj['passedAt'])) {
      return obj['passedAt'];
    }
    return obj['status'] === 'passed' ? updatedAt : undefined;
  } catch {
    return undefined;
  }
}

function maybeCleanupExpiredSkillSessionsSync(baseDir: string, nowMs: number): void {
  try {
    const stampPath = join(baseDir, '.cleanup-at');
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
      /* missing stamp */
    }

    mkdirSync(baseDir, { recursive: true });
    writeJsonAtomicSync(stampPath, nowMs);

    const entries = readdirSync(baseDir, { withFileTypes: true });
    const expiredDirs = new Set<string>();
    const markerDirs = new Set<string>();

    for (const dirent of entries) {
      if (dirent.name.startsWith('.') || !dirent.isFile()) {
        continue;
      }
      if (!dirent.name.startsWith('skill-') || !dirent.name.endsWith('.json')) {
        continue;
      }
      const dirName = dirent.name.slice(0, -'.json'.length);
      markerDirs.add(dirName);
      try {
        const parsed = JSON.parse(readFileSync(join(baseDir, dirent.name), 'utf8')) as unknown;
        if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
          const updatedAt = (parsed as Record<string, unknown>)['updatedAt'];
          if (
            typeof updatedAt === 'number' &&
            Number.isFinite(updatedAt) &&
            nowMs - updatedAt > LEDGER_TTL_MS
          ) {
            expiredDirs.add(dirName);
            rmSync(join(baseDir, dirent.name), { force: true });
            rmSync(join(baseDir, dirName), { recursive: true, force: true });
          }
        }
      } catch {
        /* ignore */
      }
    }

    for (const dirent of entries) {
      if (!dirent.isDirectory() || dirent.name.startsWith('.') || !dirent.name.startsWith('skill-')) {
        continue;
      }
      if (markerDirs.has(dirent.name) || expiredDirs.has(dirent.name)) {
        continue;
      }
      const sessionDir = join(baseDir, dirent.name);
      let maxTs = -Infinity;
      for (const sub of ['mutated', 'skills', 'commands', 'bypassed']) {
        for (const { parsed } of readEntryFilesSync(join(sessionDir, sub))) {
          const ts =
            typeof parsed['ts'] === 'number'
              ? parsed['ts']
              : typeof parsed['updatedAt'] === 'number'
                ? parsed['updatedAt']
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
    /* fail-open */
  }
}

function stripDotSlashPrefixes(command: string): string {
  return command.replace(/(^|\s)\.\//gu, '$1');
}

function commandMatchesStep(passedCommand: string, stepCommand: string): boolean {
  const normPassed = stripDotSlashPrefixes(
    normalizeStepCommandForMatch(passedCommand).toLowerCase(),
  );
  const normStep = stripDotSlashPrefixes(
    normalizeStepCommandForMatch(stepCommand).toLowerCase(),
  );
  if (normPassed.length === 0 || normStep.length === 0) {
    return false;
  }
  return normPassed === normStep || normPassed.startsWith(`${normStep} `);
}

function loadActiveProjectSkills(
  cwd: string,
  options: { readonly homeDir?: string; readonly vigilRoot?: string },
): readonly ActiveProjectSkillMeta[] {
  const rawSkills = listProjectExecutableSkillsSync(cwd, {
    ...(options.homeDir === undefined ? {} : { homeDir: options.homeDir }),
    ...(options.vigilRoot === undefined ? {} : { vigilRoot: options.vigilRoot }),
  });
  if (rawSkills.length === 0) {
    return [];
  }
  const fallbackProject = basename(cwd) || 'project';
  return rawSkills.map((skill) => ({
    slug: skill.slug,
    assetId: skill.assetId,
    title: skill.title,
    projectName: skill.projectName ?? fallbackProject,
    ...(skill.projectCwd === undefined ? {} : { projectCwd: skill.projectCwd }),
    fileScopes: skill.fileScopes,
    deliveryGateEnabled: skill.deliveryGateEnabled,
    steps: skill.steps,
    scriptPath: skill.scriptPath,
  }));
}

function extractRepoRelativeMutatedPaths(
  toolName: string,
  toolInput: unknown,
  cwd: string,
): readonly string[] {
  const mutated = extractMutatedFilesFromToolInput(toolName, toolInput, cwd);
  const out: string[] = [];
  const seen = new Set<string>();
  for (const entry of mutated) {
    const posix = entry.path.replace(/\\/gu, '/').trim();
    if (
      posix.length === 0 ||
      posix === '.' ||
      posix === '..' ||
      posix.startsWith('../') ||
      isAbsolute(posix)
    ) {
      continue;
    }
    if (!seen.has(posix)) {
      seen.add(posix);
      out.push(posix);
    }
  }
  return out;
}

function resolveNowMs(nowMs?: number): number {
  return typeof nowMs === 'number' && Number.isFinite(nowMs) ? nowMs : Date.now();
}

function markSkillRuntimeFilesMutatedSync(params: {
  readonly paths: SkillRuntimeSessionPaths;
  readonly relPaths: readonly string[];
  readonly skills: readonly ActiveProjectSkillMeta[];
  readonly nowMs: number;
}): void {
  const { paths, relPaths, skills, nowMs } = params;
  if (relPaths.length === 0) {
    return;
  }

  migrateLegacySkillLedgerIfPresentSync(paths, nowMs);

  for (const relPath of relPaths) {
    const rec: MutatedPathRecord = {
      path: relPath,
      ts: nowMs,
      seq: nextSeq(),
    };
    writeJsonAtomicSync(join(paths.mutatedDir, `${hashEntryKey(relPath)}.json`), rec);
  }

  const invalidatedSlugs = new Set<string>();
  const invalidatedSteps: string[] = [];
  for (const skill of skills) {
    if (matchesFileScopes(relPaths, skill.fileScopes).length > 0) {
      for (const variant of skillSlugVariants(skill.slug)) {
        invalidatedSlugs.add(variant);
      }
      for (const step of skill.steps) {
        invalidatedSteps.push(step);
      }
    }
  }

  for (const slug of invalidatedSlugs) {
    try {
      rmSync(join(paths.skillsDir, `${hashEntryKey(slug)}.json`), { force: true });
    } catch {
      /* ignore */
    }
  }

  if (invalidatedSteps.length > 0) {
    for (const { fileName, parsed } of readEntryFilesSync(paths.commandsDir)) {
      const cmd = typeof parsed['command'] === 'string' ? parsed['command'].trim() : '';
      if (cmd.length > 0 && invalidatedSteps.some((step) => commandMatchesStep(cmd, step))) {
        try {
          rmSync(join(paths.commandsDir, fileName), { force: true });
        } catch {
          /* ignore */
        }
      }
    }
  }

  markSkillSessionMarkerSync(paths, nowMs);
  maybeCleanupExpiredSkillSessionsSync(paths.baseDir, nowMs);
}

/**
 * 并发安全的原子记录文件变更路径，并同步失效命中技能的已通过验收态（严格 fail-open）。
 */
export function recordSkillRuntimeFileMutation(input: SkillRuntimeFileMutationInput): void {
  try {
    if (shouldBypassInTestEnv(input)) {
      return;
    }
    const cleanCwd = typeof input.cwd === 'string' ? input.cwd.trim() : '';
    if (cleanCwd.length === 0 || input.filePaths.length === 0) {
      return;
    }
    const relPaths = extractRepoRelativeMutatedPaths(
      'mcp_agy-fast_fast_apply_edits',
      { edits: input.filePaths.map((p) => ({ path: p })) },
      cleanCwd,
    );
    if (relPaths.length === 0) {
      return;
    }
    const skills = loadActiveProjectSkills(cleanCwd, input);
    if (skills.length === 0) {
      return;
    }
    const nowMs = resolveNowMs(input.nowMs);
    const paths = resolveSkillRuntimeSessionPaths({
      ...(input.sessionId === undefined ? {} : { sessionId: input.sessionId }),
      cwd: cleanCwd,
      ...(input.homeDir === undefined ? {} : { homeDir: input.homeDir }),
      ...(input.vigilRoot === undefined ? {} : { vigilRoot: input.vigilRoot }),
      ...(input.guardStateDir === undefined ? {} : { guardStateDir: input.guardStateDir }),
    });
    markSkillRuntimeFilesMutatedSync({ paths, relPaths, skills, nowMs });
  } catch {
    // Fail-open
  }
}

/**
 * 读取当前会话的已变更文件路径列表（聚合目录内单条目原子文件并兼容旧版单文件）。
 */
export function readSkillRuntimeMutatedPaths(input: {
  readonly sessionId?: string;
  readonly cwd: string;
  readonly nowMs?: number;
  readonly homeDir?: string;
  readonly vigilRoot?: string;
  readonly guardStateDir?: string;
}): readonly string[] {
  try {
    if (shouldBypassInTestEnv(input)) {
      return [];
    }
    const cleanCwd = typeof input.cwd === 'string' ? input.cwd.trim() : '';
    if (cleanCwd.length === 0) {
      return [];
    }
    const nowMs = resolveNowMs(input.nowMs);
    const paths = resolveSkillRuntimeSessionPaths({
      ...(input.sessionId === undefined ? {} : { sessionId: input.sessionId }),
      cwd: cleanCwd,
      ...(input.homeDir === undefined ? {} : { homeDir: input.homeDir }),
      ...(input.vigilRoot === undefined ? {} : { vigilRoot: input.vigilRoot }),
      ...(input.guardStateDir === undefined ? {} : { guardStateDir: input.guardStateDir }),
    });
    const skills = loadActiveProjectSkills(cleanCwd, input);
    return readSkillSessionStateSync(paths, skills, nowMs).mutatedPaths;
  } catch {
    return [];
  }
}

/**
 * 在 PreToolUse 阶段同步评估技能运行时护栏：
 * - 文件修改工具：记录改动路径并失效命中的技能已通过状态；
 * - 提交/发版命令：检查 `deliveryGateEnabled` 门禁，未验证时返回 `confirm`；
 * - 普通命令：命中 `scripts/run.sh` 时仅记录待确认状态（由 PostToolUse 成功后记入已通过）；绕过固化技能手敲步骤时每会话轻推 1 次。
 *
 * 严格 fail-open：任何内部异常一律返回 `{ decision: 'allow' }`。
 */
export function evaluateSkillRuntimePreToolGuard(
  input: SkillRuntimePreToolGuardInput,
): SkillRuntimePreToolGuardResult {
  try {
    if (shouldBypassInTestEnv(input)) {
      return ALLOW_RESULT;
    }

    const cleanCwd = typeof input.cwd === 'string' ? input.cwd.trim() : '';
    if (cleanCwd.length === 0) {
      return ALLOW_RESULT;
    }

    const lowerTool = input.toolName.trim().toLowerCase();
    if (lowerTool.length === 0) {
      return ALLOW_RESULT;
    }

    const isMutationTool = isFileMutationToolName(lowerTool);
    const isShellTool =
      SHELL_TOOL_NAMES.has(lowerTool) ||
      (typeof input.commandOverride === 'string' && input.commandOverride.trim().length > 0);
    if (!isMutationTool && !isShellTool) {
      return ALLOW_RESULT;
    }

    const skills = loadActiveProjectSkills(cleanCwd, input);
    if (skills.length === 0) {
      return ALLOW_RESULT;
    }

    const nowMs = resolveNowMs(input.nowMs);
    const paths = resolveSkillRuntimeSessionPaths({
      ...(input.sessionId === undefined ? {} : { sessionId: input.sessionId }),
      cwd: cleanCwd,
      ...(input.homeDir === undefined ? {} : { homeDir: input.homeDir }),
      ...(input.vigilRoot === undefined ? {} : { vigilRoot: input.vigilRoot }),
      ...(input.guardStateDir === undefined ? {} : { guardStateDir: input.guardStateDir }),
    });

    if (isMutationTool) {
      if (input.deferMutationMark === true) {
        return ALLOW_RESULT;
      }
      const relPaths = extractRepoRelativeMutatedPaths(input.toolName, input.toolInput, cleanCwd);
      if (relPaths.length === 0) {
        return ALLOW_RESULT;
      }

      markSkillRuntimeFilesMutatedSync({ paths, relPaths, skills, nowMs });
      return ALLOW_RESULT;
    }

    const command = extractShellCommand(input.toolInput, input.commandOverride);
    if (command === undefined || command.length === 0) {
      return ALLOW_RESULT;
    }

    const ledger = readSkillSessionStateSync(paths, skills, nowMs);

    if (isCommitOrReleaseCommand(command)) {
      const violations = findViolatedDeliveryGateSkills({
        rawCommand: command,
        skills,
        mutatedRelativePaths: ledger.mutatedPaths,
        passedSkillSlugs: new Set(ledger.passedSkillSlugs),
        passedCommands: ledger.passedCommands,
      });
      const primary = violations[0];
      if (primary === undefined) {
        return ALLOW_RESULT;
      }

      const ruleId = `skill-gate:${primary.skill.slug}`;
      const runCommand = `bash ${primary.skill.scriptPath}`;
      const filesSummary = primary.matchedFiles.slice(0, 3).join('、');
      const missingSummary = primary.missingSteps.slice(0, 3).join('、');
      const reason =
        primary.missingSteps.length > 0
          ? `提交前缺验收：本轮修改了 ${filesSummary}，尚未跑通：${missingSummary}。可直接补跑，或执行 ${runCommand} 一键完成，也可以在灵动岛点「允许本次」。`
          : `提交前缺验收：本轮修改了 ${filesSummary}，尚未完成「${primary.skill.title}」验收步骤。可执行 ${runCommand} 后再提交，或在灵动岛点「允许本次」。`;

      recordPolicyHitBestEffort(
        {
          agent: input.agent,
          projectKey: cleanCwd,
          ruleId,
          ruleKind: 'delivery_contract',
          decision: 'confirm',
          toolName: input.toolName,
          target: command,
          assetId: primary.skill.assetId,
          timestamp: nowMs,
        },
        input.policyDbPath,
      );

      return {
        decision: 'confirm',
        reason,
        ruleId,
        assetId: primary.skill.assetId,
        skillSlug: primary.skill.slug,
        skillTitle: primary.skill.title,
        runCommand,
        matchedFiles: primary.matchedFiles,
      };
    }

    const invokedSkills = skills.filter((skill) => isSkillScriptInvocation(command, skill));
    if (invokedSkills.length > 0) {
      for (const skill of invokedSkills) {
        const existingPassedAt = readSkillPassedAtSync(paths, skill.slug, nowMs);
        const rec: SkillStatusRecord = {
          slug: skill.slug,
          status: existingPassedAt !== undefined ? 'passed' : 'pending',
          updatedAt: nowMs,
          pending: true,
          ...(existingPassedAt !== undefined ? { passedAt: existingPassedAt } : {}),
        };
        writeJsonAtomicSync(join(paths.skillsDir, `${hashEntryKey(skill.slug)}.json`), rec);
      }
      markSkillSessionMarkerSync(paths, nowMs);
      return ALLOW_RESULT;
    }

    const bypassed = findBypassedSkillForCommand(
      command,
      skills,
      new Set(ledger.nudgedSkillSlugs),
    );
    if (bypassed !== undefined) {
      const ruleId = `skill-bypass:${bypassed.skill.slug}`;
      const runCommand = `bash ${bypassed.skill.scriptPath}`;

      const bypassedRec: BypassedSkillRecord = {
        slug: bypassed.skill.slug,
        ts: nowMs,
      };
      writeJsonAtomicSync(
        join(paths.bypassedDir, `${hashEntryKey(bypassed.skill.slug)}.json`),
        bypassedRec,
      );
      markSkillSessionMarkerSync(paths, nowMs);

      if (input.deferBypassAudit !== true) {
        recordPolicyHitBestEffort(
          {
            agent: input.agent,
            projectKey: cleanCwd,
            ruleId,
            ruleKind: 'skill_runtime',
            decision: 'warn',
            toolName: input.toolName,
            target: command,
            assetId: bypassed.skill.assetId,
            timestamp: nowMs,
          },
          input.policyDbPath,
        );
      }

      return {
        decision: 'allow',
        additionalContext: bypassed.nudgeMessage,
        ruleId,
        assetId: bypassed.skill.assetId,
        skillSlug: bypassed.skill.slug,
        skillTitle: bypassed.skill.title,
        runCommand,
      };
    }

    return ALLOW_RESULT;
  } catch {
    return ALLOW_RESULT;
  }
}

/**
 * 在 PostToolUse 执行命令后记录或失效已通过步骤命令与固化脚本调用标记（严格 fail-open）。
 * - 仅当 `isError === false`（退出码为 0）时才将对应 slug 写入 `passedSkillSlugs`；
 * - 若 `isError === true`，从 `passedSkillSlugs` / `passedCommands` / `pendingSkillSlugs` 移除对应通过态。
 */
export function recordSkillRuntimeToolOutcome(input: SkillRuntimeToolOutcomeInput): void {
  try {
    if (shouldBypassInTestEnv(input)) {
      return;
    }

    const cleanCwd = typeof input.cwd === 'string' ? input.cwd.trim() : '';
    if (cleanCwd.length === 0) {
      return;
    }

    const lowerTool = input.toolName.trim().toLowerCase();
    const isShellTool =
      SHELL_TOOL_NAMES.has(lowerTool) ||
      (typeof input.commandOverride === 'string' && input.commandOverride.trim().length > 0);
    if (!isShellTool) {
      return;
    }

    const command = extractShellCommand(input.toolInput, input.commandOverride);
    if (command === undefined || command.length === 0) {
      return;
    }

    const skills = loadActiveProjectSkills(cleanCwd, input);
    if (skills.length === 0) {
      return;
    }

    const nowMs = resolveNowMs(input.nowMs);
    const paths = resolveSkillRuntimeSessionPaths({
      ...(input.sessionId === undefined ? {} : { sessionId: input.sessionId }),
      cwd: cleanCwd,
      ...(input.homeDir === undefined ? {} : { homeDir: input.homeDir }),
      ...(input.vigilRoot === undefined ? {} : { vigilRoot: input.vigilRoot }),
      ...(input.guardStateDir === undefined ? {} : { guardStateDir: input.guardStateDir }),
    });
    migrateLegacySkillLedgerIfPresentSync(paths, nowMs);

    const normalizedCmd = normalizeStepCommandForMatch(command);
    const matchedSlugs = skills
      .filter((skill) => isSkillScriptInvocation(command, skill))
      .map((skill) => skill.slug);

    if (input.isError === true) {
      for (const slug of matchedSlugs) {
        for (const variant of skillSlugVariants(slug)) {
          try {
            rmSync(join(paths.skillsDir, `${hashEntryKey(variant)}.json`), { force: true });
          } catch {
            /* ignore */
          }
        }
      }
      if (normalizedCmd.length > 0) {
        try {
          rmSync(join(paths.commandsDir, `${hashEntryKey(normalizedCmd)}.json`), { force: true });
        } catch {
          /* ignore */
        }
      }
      return;
    }

    if (normalizedCmd.length > 0) {
      const cmdRec: PassedCommandRecord = { command: normalizedCmd, ts: nowMs };
      writeJsonAtomicSync(join(paths.commandsDir, `${hashEntryKey(normalizedCmd)}.json`), cmdRec);
    }

    for (const slug of matchedSlugs) {
      const skillRec: SkillStatusRecord = {
        slug,
        status: 'passed',
        updatedAt: nowMs,
        passedAt: nowMs,
        pending: false,
      };
      writeJsonAtomicSync(join(paths.skillsDir, `${hashEntryKey(slug)}.json`), skillRec);
    }
    if (normalizedCmd.length > 0 || matchedSlugs.length > 0) {
      markSkillSessionMarkerSync(paths, nowMs);
      maybeCleanupExpiredSkillSessionsSync(paths.baseDir, nowMs);
    }
  } catch {
    // Fail-open: never block or throw inside PostToolUse
  }
}
