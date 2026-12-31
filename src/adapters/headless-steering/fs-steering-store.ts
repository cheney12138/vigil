import { createHash, randomUUID } from 'node:crypto';
import {
  closeSync,
  existsSync,
  linkSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, extname, join } from 'node:path';

import {
  formatHeadlessSteeringMessage,
  isHeadlessOrchestratedWorkdir,
  type HeadlessSteeringMode,
  type PendingHeadlessSteeringSummary,
} from '../../domain/headless-control.js';
import type {
  CacheKeepaliveConfig,
  ImmuneRuleExecutionMode,
  ImmuneRuleModeMap,
} from '../../domain/types.js';
import { DEFAULT_CACHE_KEEPALIVE_CONFIG } from '../../domain/cache-warmth.js';
import { isMulticaHeadlessEnv, isMulticaHeadlessWorkdir } from '../multica/provider.js';

export type SteeringAutonomyModeValue = 'observe' | 'assist' | 'autopilot';

export const DEFAULT_STEERING_AUTONOMY_MODE: SteeringAutonomyModeValue = 'assist';

export const DEFAULT_IMMUNE_RULE_MODES: ImmuneRuleModeMap = Object.freeze({
  shadow_loop_breaker: 'soft_block',
  shadow_unverified_stop: 'shadow',
  shadow_evidence_tamper: 'soft_block',
  shadow_checklist_incomplete: 'shadow',
});

const DEFAULT_STEERING_TTL_MS = 15 * 60 * 1000;
const MAX_STEERING_ATTACHMENTS = 8;
const IMAGE_ATTACHMENT_EXTENSIONS = new Set([
  '.png',
  '.jpg',
  '.jpeg',
  '.gif',
  '.webp',
  '.heic',
  '.tiff',
  '.bmp',
]);

function isImageAttachmentPath(filePath: string): boolean {
  return IMAGE_ATTACHMENT_EXTENSIONS.has(extname(filePath).toLowerCase());
}

function areAllImageAttachments(attachments: readonly string[]): boolean {
  return attachments.length > 0 && attachments.every(isImageAttachmentPath);
}

interface StoredHeadlessSteering {
  readonly id: string;
  readonly cwd: string;
  readonly sessionId?: string;
  readonly mode: HeadlessSteeringMode;
  readonly message: string;
  readonly attachments?: readonly string[];
  readonly createdAt: number;
  readonly expiresAt: number;
}

function normalizeCwdKey(cwd: string): string {
  const normalized = cwd.replace(/\\/gu, '/').trim();
  if (normalized.length <= 1) {
    return normalized;
  }
  return normalized.replace(/\/+$/u, '');
}

export function defaultSteeringDir(homeDir?: string): string {
  return join(homeDir ?? homedir(), '.agentpulse', 'steering');
}

function defaultGuardConfigPath(homeDir?: string): string {
  return join(homeDir ?? homedir(), '.agentpulse', 'guard-config.json');
}

/**
 * 规范化 sessionId：trim 后为空或等于 `'unknown'`（大小写不敏感）一律视为 `undefined`。
 */
export function normalizeSessionId(sessionId?: string): string | undefined {
  if (typeof sessionId !== 'string') {
    return undefined;
  }
  const trimmed = sessionId.trim();
  if (trimmed.length === 0 || trimmed.toLowerCase() === 'unknown') {
    return undefined;
  }
  return trimmed;
}

function hashSteeringKey(value: string): string {
  return createHash('sha256').update(value).digest('hex').slice(0, 16);
}

export function steeringFilePathForCwd(
  cwd: string,
  steeringDir = defaultSteeringDir(),
): string {
  const normalized = normalizeCwdKey(cwd);
  const hash = hashSteeringKey(normalized);
  return join(steeringDir, `${hash}.json`);
}

/**
 * 计算按 `cwd + sessionId` 隔离的定向槽位路径；无有效 `sessionId` 时回退到通配槽 `steeringFilePathForCwd`。
 */
export function steeringFilePathForTarget(
  cwd: string,
  sessionId?: string,
  steeringDir = defaultSteeringDir(),
): string {
  const normSid = normalizeSessionId(sessionId);
  if (normSid === undefined) {
    return steeringFilePathForCwd(cwd, steeringDir);
  }
  const normalizedCwd = normalizeCwdKey(cwd);
  const cwdHash = hashSteeringKey(normalizedCwd);
  const sidHash = hashSteeringKey(normSid);
  return join(steeringDir, `${cwdHash}__sid_${sidHash}.json`);
}

function findCrossCwdSessionSlotPrimaryPathsSync(
  steeringDir: string,
  sidHash: string,
  excludePrimaryPath: string,
): readonly string[] {
  let entries: string[];
  try {
    entries = readdirSync(steeringDir);
  } catch {
    return [];
  }

  const primarySuffix = `__sid_${sidHash}.json`;
  const softSuffix = `__sid_${sidHash}.soft.json`;
  const exactPrimary = `sid_${sidHash}.json`;
  const exactSoft = `sid_${sidHash}.soft.json`;
  const deduped = new Set<string>();

  for (const entry of entries) {
    if (
      entry.startsWith('.') ||
      entry.includes('.claiming-') ||
      entry.endsWith('.lock') ||
      entry.endsWith('.tmp')
    ) {
      continue;
    }
    const isSoft = entry.endsWith(softSuffix) || entry === exactSoft;
    const isPrimary = !isSoft && (entry.endsWith(primarySuffix) || entry === exactPrimary);
    if (!isSoft && !isPrimary) {
      continue;
    }
    const baseFile = isSoft ? `${entry.slice(0, -10)}.json` : entry;
    const fullPath = join(steeringDir, baseFile);
    if (fullPath !== excludePrimaryPath) {
      deduped.add(fullPath);
    }
  }

  return Array.from(deduped).sort();
}

function isHeadlessSteeringMode(value: unknown): value is HeadlessSteeringMode {
  return value === 'soft_inject' || value === 'hard_brake';
}

function normalizeSteeringAttachments(raw: unknown): readonly string[] | undefined {
  if (!Array.isArray(raw)) {
    return undefined;
  }
  const seen = new Set<string>();
  const items: string[] = [];
  for (const entry of raw) {
    if (typeof entry !== 'string') continue;
    const trimmed = entry.trim();
    if (trimmed.length === 0 || seen.has(trimmed)) continue;
    seen.add(trimmed);
    items.push(trimmed);
    if (items.length >= MAX_STEERING_ATTACHMENTS) break;
  }
  return items.length > 0 ? items : undefined;
}

function readStoredSteeringSync(filePath: string): StoredHeadlessSteering | undefined {
  try {
    const raw = readFileSync(filePath, 'utf8');
    const parsed = JSON.parse(raw) as unknown;
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      return undefined;
    }
    const obj = parsed as Record<string, unknown>;
    const attachments = normalizeSteeringAttachments(obj.attachments);
    const trimmedMessage = typeof obj.message === 'string' ? obj.message.trim() : '';
    const effectiveMessage =
      trimmedMessage.length > 0
        ? trimmedMessage
        : attachments !== undefined
          ? areAllImageAttachments(attachments)
            ? '（见附图）'
            : '（见附件）'
          : '';
    if (
      typeof obj.id !== 'string' ||
      obj.id.length === 0 ||
      typeof obj.cwd !== 'string' ||
      !isHeadlessSteeringMode(obj.mode) ||
      typeof obj.message !== 'string' ||
      effectiveMessage.length === 0 ||
      typeof obj.createdAt !== 'number' ||
      !Number.isFinite(obj.createdAt) ||
      typeof obj.expiresAt !== 'number' ||
      !Number.isFinite(obj.expiresAt)
    ) {
      return undefined;
    }
    const sessionId =
      typeof obj.sessionId === 'string' ? normalizeSessionId(obj.sessionId) : undefined;
    return {
      id: obj.id,
      cwd: obj.cwd,
      ...(sessionId === undefined ? {} : { sessionId }),
      mode: obj.mode,
      message: effectiveMessage,
      ...(attachments === undefined ? {} : { attachments }),
      createdAt: obj.createdAt,
      expiresAt: obj.expiresAt,
    };
  } catch {
    return undefined;
  }
}

/**
 * 读取 `~/.agentpulse/guard-config.json` 的 `headlessGitGuardEnabled` 开关。
 * 仅作用于无窗托管运行时，因此默认返回 `true`（缺省/损坏时 fail-safe 开启防乱推护栏）。
 */
export function isHeadlessGitGuardEnabledSync(
  homeDir?: string,
  configPath?: string,
): boolean {
  const resolvedPath = configPath ?? defaultGuardConfigPath(homeDir);
  try {
    const raw = readFileSync(resolvedPath, 'utf8');
    const parsed = JSON.parse(raw) as unknown;
    if (
      typeof parsed === 'object' &&
      parsed !== null &&
      !Array.isArray(parsed) &&
      typeof (parsed as { headlessGitGuardEnabled?: unknown }).headlessGitGuardEnabled === 'boolean'
    ) {
      return (parsed as { headlessGitGuardEnabled: boolean }).headlessGitGuardEnabled;
    }
  } catch {
    /* 文件不存在或解析失败：无窗防乱推护栏默认开启 */
  }
  return true;
}

/**
 * 读取 `~/.agentpulse/guard-config.json` 的 `runtimeGuardrailHintsEnabled` 开关。
 * 缺省/缺失/损坏时返回 `false`（保持向后兼容）。
 */
export function isRuntimeGuardrailHintsEnabledSync(
  homeDir?: string,
  configPath?: string,
): boolean {
  // VITEST 隔离：单测未显式指定 homeDir / configPath 时，不读取宿主真实 ~/.agentpulse/guard-config.json。
  if (
    homeDir === undefined &&
    configPath === undefined &&
    (process.env['VITEST'] === 'true' || process.env['NODE_ENV'] === 'test')
  ) {
    return false;
  }
  const resolvedPath = configPath ?? defaultGuardConfigPath(homeDir);
  try {
    const raw = readFileSync(resolvedPath, 'utf8');
    const parsed = JSON.parse(raw) as unknown;
    if (
      typeof parsed === 'object' &&
      parsed !== null &&
      !Array.isArray(parsed) &&
      typeof (parsed as { runtimeGuardrailHintsEnabled?: unknown })
        .runtimeGuardrailHintsEnabled === 'boolean'
    ) {
      return (parsed as { runtimeGuardrailHintsEnabled: boolean }).runtimeGuardrailHintsEnabled;
    }
  } catch {
    /* 文件不存在或解析失败：默认关闭以保持向后兼容 */
  }
  return false;
}

function readGuardConfigBoolFieldSync(
  fieldName:
    | 'preventRepeatLargeReadEnabled'
    | 'preventRunawayCommandEnabled'
    | 'preventInteractiveHangEnabled'
    | 'secretGuardEnabled'
    | 'coldCacheAlertEnabled'
    | 'agyIslandQuestionReplyEnabled',
  defaultValue: boolean,
  homeDir?: string,
  configPath?: string,
  vitestDefault = false,
): boolean {
  if (
    homeDir === undefined &&
    configPath === undefined &&
    (process.env['VITEST'] === 'true' || process.env['NODE_ENV'] === 'test')
  ) {
    return vitestDefault;
  }
  const resolvedPath = configPath ?? defaultGuardConfigPath(homeDir);
  try {
    const raw = readFileSync(resolvedPath, 'utf8');
    const parsed = JSON.parse(raw) as unknown;
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
      const value = (parsed as Record<string, unknown>)[fieldName];
      if (typeof value === 'boolean') {
        return value;
      }
    }
  } catch {
    /* 文件不存在或解析失败：按默认配置兜底 */
  }
  return defaultValue;
}

/**
 * @deprecated 「拦截重复通读大文件」护栏已正式退场，此函数始终返回 `false`。
 */
export function isPreventRepeatLargeReadEnabledSync(
  _homeDir?: string,
  _configPath?: string,
): boolean {
  return false;
}

/**
 * 读取 `~/.agentpulse/guard-config.json` 的 `preventInteractiveHangEnabled` 开关。
 * 生产环境缺失/未配置时默认开启（`true`）；Vitest 未指定隔离路径时返回 `false`。
 */
export function isPreventInteractiveHangEnabledSync(
  homeDir?: string,
  configPath?: string,
): boolean {
  return readGuardConfigBoolFieldSync('preventInteractiveHangEnabled', true, homeDir, configPath);
}

/**
 * 读取 `~/.agentpulse/guard-config.json` 的 `secretGuardEnabled` 开关。
 * 生产环境缺失/未配置时默认开启（`true`）；Vitest 未指定隔离路径时返回 `false`。
 */
export function isSecretGuardEnabledSync(
  homeDir?: string,
  configPath?: string,
): boolean {
  return readGuardConfigBoolFieldSync('secretGuardEnabled', true, homeDir, configPath);
}

/**
 * 读取 `~/.agentpulse/guard-config.json` 的 `preventRunawayCommandEnabled` 开关。
 * 生产环境缺失/未配置时默认开启（`true`）；Vitest 未指定隔离路径时返回 `false`。
 */
export function isPreventRunawayCommandEnabledSync(
  homeDir?: string,
  configPath?: string,
): boolean {
  return readGuardConfigBoolFieldSync('preventRunawayCommandEnabled', true, homeDir, configPath);
}

/**
 * 读取 `~/.agentpulse/guard-config.json` 的 `coldCacheAlertEnabled` 开关。
 * 生产环境缺失/未配置时默认开启（`true`）；Vitest 未指定隔离路径时返回 `false`。
 */
export function isColdCacheAlertEnabledSync(
  homeDir?: string,
  configPath?: string,
): boolean {
  return readGuardConfigBoolFieldSync('coldCacheAlertEnabled', true, homeDir, configPath);
}

function clampCacheKeepaliveMaxPings(value: unknown, fallback: number): number {
  const num = Number(value);
  if (!Number.isFinite(num)) return fallback;
  return Math.min(6, Math.max(1, Math.round(num)));
}

function clampCacheKeepaliveMinContextTokens(value: unknown, fallback: number): number {
  const num = Number(value);
  if (!Number.isFinite(num) || num <= 0) return fallback;
  return Math.max(10_000, Math.round(num));
}

/**
 * 读取 `~/.agentpulse/guard-config.json` 的跨 Agent KV-Cache 保活配置。
 * 缺失/解析失败时默认回退到 `DEFAULT_CACHE_KEEPALIVE_CONFIG`（`enabled: true`）。
 */
export function readCacheKeepaliveConfigSync(
  homeDir?: string,
  configPath?: string,
): CacheKeepaliveConfig {
  const fallback: CacheKeepaliveConfig = { ...DEFAULT_CACHE_KEEPALIVE_CONFIG };
  if (
    homeDir === undefined &&
    configPath === undefined &&
    (process.env['VITEST'] === 'true' || process.env['NODE_ENV'] === 'test')
  ) {
    return fallback;
  }
  const resolvedPath = configPath ?? defaultGuardConfigPath(homeDir);
  try {
    const raw = readFileSync(resolvedPath, 'utf8');
    const parsed = JSON.parse(raw) as unknown;
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
      const obj = parsed as Record<string, unknown>;
      return {
        ...fallback,
        enabled:
          typeof obj['cacheKeepaliveEnabled'] === 'boolean'
            ? obj['cacheKeepaliveEnabled']
            : fallback.enabled,
        maxPingsPerIdleWindow: clampCacheKeepaliveMaxPings(
          obj['cacheKeepaliveMaxPings'],
          fallback.maxPingsPerIdleWindow,
        ),
        pauseOnBattery:
          typeof obj['cacheKeepalivePauseOnBattery'] === 'boolean'
            ? obj['cacheKeepalivePauseOnBattery']
            : fallback.pauseOnBattery,
        minContextTokens: clampCacheKeepaliveMinContextTokens(
          obj['cacheKeepaliveMinContextTokens'],
          fallback.minContextTokens,
        ),
      };
    }
  } catch {
    /* 文件不存在或解析失败：返回默认关闭配置 */
  }
  return fallback;
}

/**
 * 读取 `~/.agentpulse/guard-config.json` 的 `agyIslandQuestionReplyEnabled` 开关。
 * 生产环境与默认 Vitest 隔离态（未指定 homeDir / configPath）均默认返回 `true`，保障既有默认行为一致。
 */
export function isAgyIslandQuestionReplyEnabledSync(
  homeDir?: string,
  configPath?: string,
): boolean {
  return readGuardConfigBoolFieldSync(
    'agyIslandQuestionReplyEnabled',
    true,
    homeDir,
    configPath,
    true,
  );
}

function normalizeImmuneRuleExecutionMode(
  value: unknown,
  defaultMode: ImmuneRuleExecutionMode = 'shadow',
): ImmuneRuleExecutionMode {
  if (value === 'soft_block' || value === 'shadow') {
    return value;
  }
  return defaultMode;
}

function resolveDefaultLoopBreakerMode(
  preventRunawayCommandEnabled: unknown,
): ImmuneRuleExecutionMode {
  return preventRunawayCommandEnabled === false
    ? 'shadow'
    : DEFAULT_IMMUNE_RULE_MODES.shadow_loop_breaker;
}

function normalizeLoopBreakerExecutionMode(
  value: unknown,
  preventRunawayCommandEnabled: unknown,
): ImmuneRuleExecutionMode {
  if (value === 'soft_block' || value === 'shadow') {
    return value;
  }
  return resolveDefaultLoopBreakerMode(preventRunawayCommandEnabled);
}

function normalizeSteeringAutonomyMode(value: unknown): SteeringAutonomyModeValue {
  if (value === 'observe' || value === 'assist' || value === 'autopilot') {
    return value;
  }
  return DEFAULT_STEERING_AUTONOMY_MODE;
}

function resolveBaselineImmuneRuleModes(
  autonomyMode: SteeringAutonomyModeValue,
  preventRunawayCommandEnabled?: unknown,
): ImmuneRuleModeMap & { readonly shadow_code_redline_stop?: ImmuneRuleExecutionMode } {
  if (autonomyMode === 'observe') {
    return {
      shadow_loop_breaker: 'shadow',
      shadow_unverified_stop: 'shadow',
      shadow_evidence_tamper: 'shadow',
      shadow_checklist_incomplete: 'shadow',
      shadow_code_redline_stop: 'shadow',
    };
  }
  if (autonomyMode === 'autopilot') {
    return {
      shadow_loop_breaker: 'soft_block',
      shadow_unverified_stop: 'soft_block',
      shadow_evidence_tamper: 'soft_block',
      shadow_checklist_incomplete: 'soft_block',
      shadow_code_redline_stop: 'soft_block',
    };
  }
  // Default / assist mode: retired stop gates (shadow_unverified_stop,
  // shadow_checklist_incomplete, shadow_code_redline_stop) stay 'shadow' unless
  // explicitly opted-in; narrowed shadow_evidence_tamper & calibrated
  // shadow_loop_breaker remain 'soft_block'.
  return {
    ...DEFAULT_IMMUNE_RULE_MODES,
    shadow_loop_breaker: resolveDefaultLoopBreakerMode(preventRunawayCommandEnabled),
  };
}

function normalizeImmuneRuleModes(
  raw: unknown,
  preventRunawayCommandEnabled?: unknown,
  autonomyMode: SteeringAutonomyModeValue = DEFAULT_STEERING_AUTONOMY_MODE,
): ImmuneRuleModeMap & { readonly shadow_code_redline_stop?: ImmuneRuleExecutionMode } {
  const baseline = resolveBaselineImmuneRuleModes(autonomyMode, preventRunawayCommandEnabled);
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return baseline;
  }
  const obj = raw as Record<string, unknown>;
  const explicitCodeRedline = obj['shadow_code_redline_stop'];
  const codeRedlineMode =
    explicitCodeRedline === 'soft_block' || explicitCodeRedline === 'shadow'
      ? explicitCodeRedline
      : baseline.shadow_code_redline_stop;
  const loopExplicit = obj['shadow_loop_breaker'];
  const loopMode =
    autonomyMode === 'assist'
      ? normalizeLoopBreakerExecutionMode(loopExplicit, preventRunawayCommandEnabled)
      : normalizeImmuneRuleExecutionMode(loopExplicit, baseline.shadow_loop_breaker);
  return {
    shadow_loop_breaker: loopMode,
    shadow_unverified_stop: normalizeImmuneRuleExecutionMode(
      obj['shadow_unverified_stop'],
      baseline.shadow_unverified_stop,
    ),
    shadow_evidence_tamper: normalizeImmuneRuleExecutionMode(
      obj['shadow_evidence_tamper'],
      baseline.shadow_evidence_tamper,
    ),
    shadow_checklist_incomplete: normalizeImmuneRuleExecutionMode(
      obj['shadow_checklist_incomplete'],
      baseline.shadow_checklist_incomplete,
    ),
    ...(codeRedlineMode === undefined ? {} : { shadow_code_redline_stop: codeRedlineMode }),
  };
}

/**
 * 读取 `~/.agentpulse/guard-config.json` 的 `steeringAutonomyMode` 全局托管档位（默认 `'assist'`）。
 */
export function readSteeringAutonomyModeSync(
  options: { readonly homeDir?: string; readonly guardConfigPath?: string } = {},
): SteeringAutonomyModeValue {
  if (
    options.homeDir === undefined &&
    options.guardConfigPath === undefined &&
    (process.env['VITEST'] === 'true' || process.env['NODE_ENV'] === 'test')
  ) {
    return DEFAULT_STEERING_AUTONOMY_MODE;
  }
  const resolvedPath = options.guardConfigPath ?? defaultGuardConfigPath(options.homeDir);
  try {
    const raw = readFileSync(resolvedPath, 'utf8');
    const parsed = JSON.parse(raw) as unknown;
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
      return normalizeSteeringAutonomyMode(
        (parsed as Record<string, unknown>)['steeringAutonomyMode'],
      );
    }
  } catch {
    /* 文件不存在或解析失败：回退为默认 assist */
  }
  return DEFAULT_STEERING_AUTONOMY_MODE;
}

/**
 * 读取 `~/.agentpulse/guard-config.json` 的 `immuneRuleModes` 开关（<1ms 同步读、严格 fail-open）。
 * 缺失、损坏或非法枚举值均安全回退为默认模式（`shadow_loop_breaker` 默认 `'soft_block'`，
 * 若老配置缺省 `immuneRuleModes.shadow_loop_breaker` 且显式关闭过 `preventRunawayCommandEnabled: false` 则保守回落 `'shadow'`）。
 * 当 `steeringAutonomyMode` 为 `'observe'` 或 `'autopilot'` 时，未显式覆盖的规则按对应档位解析。
 */
export function readImmuneRuleModesSync(
  options: { readonly homeDir?: string; readonly guardConfigPath?: string } = {},
): ImmuneRuleModeMap & { readonly shadow_code_redline_stop?: ImmuneRuleExecutionMode } {
  if (
    options.homeDir === undefined &&
    options.guardConfigPath === undefined &&
    (process.env['VITEST'] === 'true' || process.env['NODE_ENV'] === 'test')
  ) {
    return DEFAULT_IMMUNE_RULE_MODES;
  }
  const resolvedPath = options.guardConfigPath ?? defaultGuardConfigPath(options.homeDir);
  try {
    const raw = readFileSync(resolvedPath, 'utf8');
    const parsed = JSON.parse(raw) as unknown;
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
      const obj = parsed as Record<string, unknown>;
      const autonomyMode = normalizeSteeringAutonomyMode(obj['steeringAutonomyMode']);
      return normalizeImmuneRuleModes(
        obj['immuneRuleModes'],
        obj['preventRunawayCommandEnabled'],
        autonomyMode,
      );
    }
  } catch {
    /* 文件不存在或解析失败：回退为默认免疫规则模式 */
  }
  return DEFAULT_IMMUNE_RULE_MODES;
}

const MAX_GUARD_PROJECT_PATHS = 128;

/**
 * 规范化项目路径列表：trim、去除末尾 `/`（保留根 `/`）、按首次出现去重、过滤空串，上限 128 条。
 */
export function normalizeGuardProjectPaths(raw: unknown): readonly string[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (const entry of raw) {
    if (typeof entry !== 'string') continue;
    const trimmed = entry.trim();
    if (trimmed.length === 0) continue;
    const normalized =
      trimmed.length > 1 ? trimmed.replace(/\/+$/u, '') || '/' : trimmed;
    if (normalized.length === 0 || seen.has(normalized)) continue;
    seen.add(normalized);
    out.push(normalized);
    if (out.length >= MAX_GUARD_PROJECT_PATHS) break;
  }
  return out;
}

function readGuardConfigStringArrayFieldSync(
  fieldName:
    | 'trustedProjects'
    | 'dangerousCommandExcludeProjects'
    | 'gitPushAndReleaseExcludeProjects',
  options: { readonly homeDir?: string; readonly guardConfigPath?: string } = {},
): readonly string[] {
  if (
    options.homeDir === undefined &&
    options.guardConfigPath === undefined &&
    (process.env['VITEST'] === 'true' || process.env['NODE_ENV'] === 'test')
  ) {
    return [];
  }
  const resolvedPath = options.guardConfigPath ?? defaultGuardConfigPath(options.homeDir);
  try {
    const raw = readFileSync(resolvedPath, 'utf8');
    const parsed = JSON.parse(raw) as unknown;
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
      return normalizeGuardProjectPaths((parsed as Record<string, unknown>)[fieldName]);
    }
  } catch {
    /* 文件不存在或解析失败：回退为空数组 */
  }
  return [];
}

/**
 * 读取 `~/.agentpulse/guard-config.json` 的 `trustedProjects` 白名单。
 * 缺省/缺失/损坏或单测未指定隔离路径时返回空数组。
 */
export function readTrustedProjectsSync(
  options: { readonly homeDir?: string; readonly guardConfigPath?: string } = {},
): readonly string[] {
  return readGuardConfigStringArrayFieldSync('trustedProjects', options);
}

/**
 * 读取 `~/.agentpulse/guard-config.json` 的 `dangerousCommandExcludeProjects` 豁免列表。
 * 缺省/缺失/损坏或单测未指定隔离路径时返回空数组。
 */
export function readDangerousCommandExcludeProjectsSync(
  options: { readonly homeDir?: string; readonly guardConfigPath?: string } = {},
): readonly string[] {
  return readGuardConfigStringArrayFieldSync('dangerousCommandExcludeProjects', options);
}

/**
 * 读取 `~/.agentpulse/guard-config.json` 的 `gitPushAndReleaseExcludeProjects` 豁免列表。
 * 缺省/缺失/损坏或单测未指定隔离路径时返回空数组。
 */
export function readGitPushAndReleaseExcludeProjectsSync(
  options: { readonly homeDir?: string; readonly guardConfigPath?: string } = {},
): readonly string[] {
  return readGuardConfigStringArrayFieldSync('gitPushAndReleaseExcludeProjects', options);
}

/**
 * 安全合并写入 `~/.agentpulse/guard-config.json`（保留已有字段，原子 tmp + rename）。
 */
export function persistGuardConfigFieldsSync(
  patch: {
    readonly dangerousCommandGuardEnabled?: boolean;
    readonly gitPushAndReleaseGuardEnabled?: boolean;
    readonly headlessGitGuardEnabled?: boolean;
    readonly runtimeGuardrailHintsEnabled?: boolean;
    readonly preventRepeatLargeReadEnabled?: boolean;
    readonly preventRunawayCommandEnabled?: boolean;
    readonly preventInteractiveHangEnabled?: boolean;
    readonly secretGuardEnabled?: boolean;
    readonly coldCacheAlertEnabled?: boolean;
    readonly cacheKeepaliveEnabled?: boolean;
    readonly cacheKeepaliveMaxPings?: number;
    readonly cacheKeepalivePauseOnBattery?: boolean;
    readonly cacheKeepaliveMinContextTokens?: number;
    readonly agyIslandQuestionReplyEnabled?: boolean;
    readonly steeringAutonomyMode?: SteeringAutonomyModeValue;
    readonly immuneRuleModes?: Partial<
      ImmuneRuleModeMap & { readonly shadow_code_redline_stop?: ImmuneRuleExecutionMode }
    >;
    readonly trustedProjects?: readonly string[];
    readonly dangerousCommandExcludeProjects?: readonly string[];
    readonly gitPushAndReleaseExcludeProjects?: readonly string[];
  },
  homeDir?: string,
  configPath?: string,
): void {
  const resolvedPath = configPath ?? defaultGuardConfigPath(homeDir);
  const dir = dirname(resolvedPath);
  mkdirSync(dir, { recursive: true });

  let existing: Record<string, unknown> = {};
  try {
    const raw = readFileSync(resolvedPath, 'utf8');
    const parsed = JSON.parse(raw) as unknown;
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
      existing = { ...(parsed as Record<string, unknown>) };
    }
  } catch {
    /* 缺失或损坏时从空对象重建 */
  }

  let mergedImmuneRuleModes:
    | (ImmuneRuleModeMap & { readonly shadow_code_redline_stop?: ImmuneRuleExecutionMode })
    | undefined;
  if (patch.immuneRuleModes !== undefined) {
    const effectiveAutonomy = normalizeSteeringAutonomyMode(
      patch.steeringAutonomyMode ?? existing['steeringAutonomyMode'],
    );
    const existingModes = normalizeImmuneRuleModes(
      existing['immuneRuleModes'],
      patch.preventRunawayCommandEnabled ?? existing['preventRunawayCommandEnabled'],
      effectiveAutonomy,
    );
    const rawPatch = patch.immuneRuleModes as Record<string, unknown>;
    const explicitCodeRedline = rawPatch['shadow_code_redline_stop'];
    const mergedCodeRedline =
      explicitCodeRedline === 'soft_block' || explicitCodeRedline === 'shadow'
        ? explicitCodeRedline
        : existingModes.shadow_code_redline_stop;
    mergedImmuneRuleModes = {
      shadow_loop_breaker:
        patch.immuneRuleModes.shadow_loop_breaker === undefined
          ? existingModes.shadow_loop_breaker
          : normalizeLoopBreakerExecutionMode(
              patch.immuneRuleModes.shadow_loop_breaker,
              patch.preventRunawayCommandEnabled ?? existing['preventRunawayCommandEnabled'],
            ),
      shadow_unverified_stop:
        patch.immuneRuleModes.shadow_unverified_stop === undefined
          ? existingModes.shadow_unverified_stop
          : normalizeImmuneRuleExecutionMode(
              patch.immuneRuleModes.shadow_unverified_stop,
              DEFAULT_IMMUNE_RULE_MODES.shadow_unverified_stop,
            ),
      shadow_evidence_tamper:
        patch.immuneRuleModes.shadow_evidence_tamper === undefined
          ? existingModes.shadow_evidence_tamper
          : normalizeImmuneRuleExecutionMode(
              patch.immuneRuleModes.shadow_evidence_tamper,
              DEFAULT_IMMUNE_RULE_MODES.shadow_evidence_tamper,
            ),
      shadow_checklist_incomplete:
        patch.immuneRuleModes.shadow_checklist_incomplete === undefined
          ? existingModes.shadow_checklist_incomplete
          : normalizeImmuneRuleExecutionMode(
              patch.immuneRuleModes.shadow_checklist_incomplete,
              DEFAULT_IMMUNE_RULE_MODES.shadow_checklist_incomplete,
            ),
      ...(mergedCodeRedline === undefined
        ? {}
        : { shadow_code_redline_stop: mergedCodeRedline }),
    };
  }

  const nextPayload: Record<string, unknown> = {
    ...existing,
    ...(patch.dangerousCommandGuardEnabled === undefined
      ? {}
      : { dangerousCommandGuardEnabled: Boolean(patch.dangerousCommandGuardEnabled) }),
    ...(patch.gitPushAndReleaseGuardEnabled === undefined
      ? {}
      : { gitPushAndReleaseGuardEnabled: Boolean(patch.gitPushAndReleaseGuardEnabled) }),
    ...(patch.headlessGitGuardEnabled === undefined
      ? {}
      : { headlessGitGuardEnabled: Boolean(patch.headlessGitGuardEnabled) }),
    ...(patch.runtimeGuardrailHintsEnabled === undefined
      ? {}
      : { runtimeGuardrailHintsEnabled: Boolean(patch.runtimeGuardrailHintsEnabled) }),
    ...(patch.preventRepeatLargeReadEnabled === undefined
      ? {}
      : { preventRepeatLargeReadEnabled: Boolean(patch.preventRepeatLargeReadEnabled) }),
    ...(patch.preventRunawayCommandEnabled === undefined
      ? {}
      : { preventRunawayCommandEnabled: Boolean(patch.preventRunawayCommandEnabled) }),
    ...(patch.preventInteractiveHangEnabled === undefined
      ? {}
      : { preventInteractiveHangEnabled: Boolean(patch.preventInteractiveHangEnabled) }),
    ...(patch.secretGuardEnabled === undefined
      ? {}
      : { secretGuardEnabled: Boolean(patch.secretGuardEnabled) }),
    ...(patch.coldCacheAlertEnabled === undefined
      ? {}
      : { coldCacheAlertEnabled: Boolean(patch.coldCacheAlertEnabled) }),
    ...(patch.cacheKeepaliveEnabled === undefined
      ? {}
      : { cacheKeepaliveEnabled: Boolean(patch.cacheKeepaliveEnabled) }),
    ...(patch.cacheKeepaliveMaxPings === undefined
      ? {}
      : {
          cacheKeepaliveMaxPings: clampCacheKeepaliveMaxPings(
            patch.cacheKeepaliveMaxPings,
            DEFAULT_CACHE_KEEPALIVE_CONFIG.maxPingsPerIdleWindow,
          ),
        }),
    ...(patch.cacheKeepalivePauseOnBattery === undefined
      ? {}
      : { cacheKeepalivePauseOnBattery: Boolean(patch.cacheKeepalivePauseOnBattery) }),
    ...(patch.cacheKeepaliveMinContextTokens === undefined
      ? {}
      : {
          cacheKeepaliveMinContextTokens: clampCacheKeepaliveMinContextTokens(
            patch.cacheKeepaliveMinContextTokens,
            DEFAULT_CACHE_KEEPALIVE_CONFIG.minContextTokens,
          ),
        }),
    ...(patch.agyIslandQuestionReplyEnabled === undefined
      ? {}
      : { agyIslandQuestionReplyEnabled: Boolean(patch.agyIslandQuestionReplyEnabled) }),
    ...(patch.steeringAutonomyMode === undefined
      ? {}
      : { steeringAutonomyMode: normalizeSteeringAutonomyMode(patch.steeringAutonomyMode) }),
    ...(mergedImmuneRuleModes === undefined ? {} : { immuneRuleModes: mergedImmuneRuleModes }),
    ...(patch.trustedProjects === undefined
      ? {}
      : { trustedProjects: [...normalizeGuardProjectPaths(patch.trustedProjects)] }),
    ...(patch.dangerousCommandExcludeProjects === undefined
      ? {}
      : {
          dangerousCommandExcludeProjects: [
            ...normalizeGuardProjectPaths(patch.dangerousCommandExcludeProjects),
          ],
        }),
    ...(patch.gitPushAndReleaseExcludeProjects === undefined
      ? {}
      : {
          gitPushAndReleaseExcludeProjects: [
            ...normalizeGuardProjectPaths(patch.gitPushAndReleaseExcludeProjects),
          ],
        }),
    updatedAt: Date.now(),
  };

  const serialized = `${JSON.stringify(nextPayload, null, 2)}\n`;
  const tmpPath = join(
    dir,
    `.guard-config.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`,
  );
  try {
    writeFileSync(tmpPath, serialized, 'utf8');
    renameSync(tmpPath, resolvedPath);
  } catch (error) {
    try {
      rmSync(tmpPath, { force: true });
    } catch {
      /* ignore cleanup error */
    }
    throw error;
  }
}

function steeringSoftFilePath(primaryPath: string): string {
  return primaryPath.endsWith('.json')
    ? `${primaryPath.slice(0, -5)}.soft.json`
    : `${primaryPath}.soft.json`;
}

function steeringLockFilePath(primaryPath: string): string {
  return primaryPath.endsWith('.json')
    ? `${primaryPath.slice(0, -5)}.lock`
    : `${primaryPath}.lock`;
}

function writeSteeringFileAtomicSync(
  steeringDir: string,
  targetPath: string,
  stored: StoredHeadlessSteering,
): void {
  const serialized = `${JSON.stringify(stored, null, 2)}\n`;
  const tmpPath = join(
    steeringDir,
    `.steer.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`,
  );
  try {
    writeFileSync(tmpPath, serialized, 'utf8');
    renameSync(tmpPath, targetPath);
  } catch (error) {
    try {
      rmSync(tmpPath, { force: true });
    } catch {
      /* ignore cleanup error */
    }
    throw error;
  }
}

function withSteeringLockSync<T>(lockPath: string, fn: () => T): T {
  const staleMs = 5_000;
  const maxWaitMs = 1_500;
  const start = Date.now();
  let acquired = false;

  while (!acquired) {
    try {
      const fd = openSync(lockPath, 'wx');
      try {
        writeFileSync(fd, `${process.pid}\n`, 'utf8');
      } finally {
        closeSync(fd);
      }
      acquired = true;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code;
      if (code !== 'EEXIST') {
        break;
      }
      try {
        const st = statSync(lockPath);
        if (Date.now() - st.mtimeMs > staleMs) {
          unlinkSync(lockPath);
          continue;
        }
      } catch {
        continue;
      }
      if (Date.now() - start >= maxWaitMs) {
        break;
      }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2);
    }
  }

  try {
    return fn();
  } finally {
    if (acquired) {
      try {
        unlinkSync(lockPath);
      } catch {
        /* ignore unlock error */
      }
    }
  }
}

function readValidUnexpiredSteeringSync(
  filePath: string,
  nowMs: number,
): StoredHeadlessSteering | undefined {
  const stored = readStoredSteeringSync(filePath);
  if (stored === undefined) {
    return undefined;
  }
  if (stored.expiresAt <= nowMs) {
    try {
      unlinkSync(filePath);
    } catch {
      /* ignore stale cleanup */
    }
    return undefined;
  }
  return stored;
}

/**
 * 原子写入按 cwd + sessionId 隔离的无窗实时纠偏指令（默认 TTL 15 分钟）。
 * 并发下保证 `hard_brake` 绝不被 `soft_inject` 覆盖吞掉。
 */
export function enqueueHeadlessSteeringSync(input: {
  readonly cwd: string;
  readonly sessionId?: string;
  readonly mode: HeadlessSteeringMode;
  readonly message: string;
  readonly attachments?: readonly string[];
  readonly ttlMs?: number;
  readonly nowMs?: number;
  readonly steeringDir?: string;
}): PendingHeadlessSteeringSummary {
  const steeringDir = input.steeringDir ?? defaultSteeringDir();
  mkdirSync(steeringDir, { recursive: true });

  const normSessionId = normalizeSessionId(input.sessionId);
  const filePath = steeringFilePathForTarget(input.cwd, normSessionId, steeringDir);
  const softPath = steeringSoftFilePath(filePath);
  const lockPath = steeringLockFilePath(filePath);
  const createdAt = input.nowMs ?? Date.now();
  const ttlMs =
    input.ttlMs !== undefined && Number.isFinite(input.ttlMs) && input.ttlMs > 0
      ? Math.floor(input.ttlMs)
      : DEFAULT_STEERING_TTL_MS;
  const attachments = normalizeSteeringAttachments(input.attachments);
  const rawTrimmed = input.message.trim();
  const trimmedMessage =
    rawTrimmed.length > 0
      ? rawTrimmed
      : attachments !== undefined
        ? areAllImageAttachments(attachments)
          ? '（见附图）'
          : '（见附件）'
        : '';
  const stored: StoredHeadlessSteering = {
    id: randomUUID(),
    cwd: normalizeCwdKey(input.cwd),
    ...(normSessionId === undefined ? {} : { sessionId: normSessionId }),
    mode: input.mode,
    message: trimmedMessage,
    ...(attachments === undefined ? {} : { attachments }),
    createdAt,
    expiresAt: createdAt + ttlMs,
  };

  withSteeringLockSync(lockPath, () => {
    const existingPrimary = readValidUnexpiredSteeringSync(filePath, createdAt);

    if (stored.mode === 'hard_brake') {
      if (existingPrimary !== undefined && existingPrimary.mode === 'soft_inject') {
        writeSteeringFileAtomicSync(steeringDir, softPath, existingPrimary);
      }
      writeSteeringFileAtomicSync(steeringDir, filePath, stored);
      return;
    }

    if (existingPrimary !== undefined && existingPrimary.mode === 'hard_brake') {
      // Preserve active hard_brake in primary slot; queue soft_inject in secondary slot
      writeSteeringFileAtomicSync(steeringDir, softPath, stored);
      return;
    }

    writeSteeringFileAtomicSync(steeringDir, filePath, stored);
  });

  return {
    id: stored.id,
    mode: stored.mode,
    message: stored.message,
    createdAt: stored.createdAt,
    ...(stored.sessionId === undefined ? {} : { sessionId: stored.sessionId }),
  };
}

function toSteeringSummary(stored: StoredHeadlessSteering): PendingHeadlessSteeringSummary {
  return {
    id: stored.id,
    mode: stored.mode,
    message: stored.message,
    createdAt: stored.createdAt,
    ...(stored.sessionId === undefined ? {} : { sessionId: stored.sessionId }),
  };
}

function peekSlotSync(
  filePath: string,
  nowMs: number,
  expectedSessionId?: string,
): PendingHeadlessSteeringSummary | undefined {
  const softPath = steeringSoftFilePath(filePath);
  for (const candidate of [filePath, softPath]) {
    const stored = readStoredSteeringSync(candidate);
    if (stored === undefined || stored.expiresAt <= nowMs) {
      continue;
    }
    if (
      expectedSessionId !== undefined &&
      stored.sessionId !== undefined &&
      stored.sessionId !== expectedSessionId
    ) {
      continue;
    }
    return toSteeringSummary(stored);
  }
  return undefined;
}

/**
 * 只读预览待消费的无窗纠偏指令（自动忽略已过期条目，永不抛异常）。
 */
export function peekHeadlessSteeringSync(
  cwd: string,
  options: {
    readonly nowMs?: number;
    readonly steeringDir?: string;
    readonly sessionId?: string;
    readonly fallbackToCwdWildcard?: boolean;
  } = {},
): PendingHeadlessSteeringSummary | undefined {
  try {
    if (typeof cwd !== 'string' || cwd.trim().length === 0) {
      return undefined;
    }
    const steeringDir = options.steeringDir ?? defaultSteeringDir();
    const nowMs = options.nowMs ?? Date.now();
    const normSid = normalizeSessionId(options.sessionId);

    if (normSid !== undefined) {
      const targetedPath = steeringFilePathForTarget(cwd, normSid, steeringDir);
      const targeted = peekSlotSync(targetedPath, nowMs, normSid);
      if (targeted !== undefined) {
        return targeted;
      }
      const sidHash = hashSteeringKey(normSid);
      for (const crossPath of findCrossCwdSessionSlotPrimaryPathsSync(
        steeringDir,
        sidHash,
        targetedPath,
      )) {
        const crossPeeked = peekSlotSync(crossPath, nowMs, normSid);
        if (crossPeeked !== undefined) {
          return crossPeeked;
        }
      }
      if (options.fallbackToCwdWildcard !== false) {
        const wildcardPath = steeringFilePathForCwd(cwd, steeringDir);
        return peekSlotSync(wildcardPath, nowMs, normSid);
      }
      return undefined;
    }

    const wildcardPath = steeringFilePathForCwd(cwd, steeringDir);
    return peekSlotSync(wildcardPath, nowMs);
  } catch {
    return undefined;
  }
}

type ClaimAttemptResult =
  | { readonly status: 'missing' | 'invalid' | 'expired' | 'mismatch' | 'mode_mismatch' }
  | { readonly status: 'consumed'; readonly stored: StoredHeadlessSteering };

function restoreClaimedFileSafe(claimPath: string, originalPath: string): void {
  try {
    linkSync(claimPath, originalPath);
  } catch {
    // Either originalPath was already replaced by a newer write, or link failed;
    // either way do not clobber newer data.
  }
  try {
    unlinkSync(claimPath);
  } catch {
    /* ignore cleanup error */
  }
}

function tryAtomicClaimAndConsume(
  candidatePath: string,
  callerSessionId: string | undefined,
  nowMs: number,
  allowedModes: ReadonlySet<HeadlessSteeringMode>,
): ClaimAttemptResult {
  const claimPath = `${candidatePath}.claiming-${process.pid}-${randomUUID()}`;
  try {
    renameSync(candidatePath, claimPath);
  } catch {
    return { status: 'missing' };
  }

  const stored = readStoredSteeringSync(claimPath);
  if (stored === undefined) {
    try {
      unlinkSync(claimPath);
    } catch {
      /* ignore corrupt cleanup */
    }
    return { status: 'invalid' };
  }

  if (stored.expiresAt <= nowMs) {
    try {
      unlinkSync(claimPath);
    } catch {
      /* ignore stale cleanup */
    }
    return { status: 'expired' };
  }

  if (
    stored.sessionId !== undefined &&
    (callerSessionId === undefined || stored.sessionId !== callerSessionId)
  ) {
    restoreClaimedFileSafe(claimPath, candidatePath);
    return { status: 'mismatch' };
  }

  if (!allowedModes.has(stored.mode)) {
    restoreClaimedFileSafe(claimPath, candidatePath);
    return { status: 'mode_mismatch' };
  }

  try {
    unlinkSync(claimPath);
  } catch {
    /* ignore cleanup */
  }
  return { status: 'consumed', stored };
}

function formatHookMessageWithAttachments(stored: StoredHeadlessSteering): string {
  const base = formatHeadlessSteeringMessage({
    mode: stored.mode,
    message: stored.message,
  });
  if (stored.attachments === undefined || stored.attachments.length === 0) {
    return base;
  }
  const lines = stored.attachments.map((p) => `- ${p}`).join('\n');
  const header = areAllImageAttachments(stored.attachments)
    ? '用户附图路径（可用读图工具查看）：'
    : '用户附件路径（请直接读取/查看）：';
  return `${base}\n[${header}\n${lines}]`;
}

function toConsumedSteeringResult(stored: StoredHeadlessSteering): PendingHeadlessSteeringSummary & {
  readonly formattedHookMessage: string;
  readonly attachments?: readonly string[];
} {
  return {
    ...toSteeringSummary(stored),
    ...(stored.attachments === undefined ? {} : { attachments: stored.attachments }),
    formattedHookMessage: formatHookMessageWithAttachments(stored),
  };
}

function consumeFromSlotSync(
  filePath: string,
  callerSessionId: string | undefined,
  nowMs: number,
  allowedModes: ReadonlySet<HeadlessSteeringMode>,
):
  | (PendingHeadlessSteeringSummary & {
      readonly formattedHookMessage: string;
      readonly attachments?: readonly string[];
    })
  | undefined {
  const softPath = steeringSoftFilePath(filePath);
  if (!existsSync(filePath) && !existsSync(softPath)) {
    return undefined;
  }
  const lockPath = steeringLockFilePath(filePath);
  return withSteeringLockSync(lockPath, () => {
    const primaryResult = tryAtomicClaimAndConsume(
      filePath,
      callerSessionId,
      nowMs,
      allowedModes,
    );
    if (primaryResult.status === 'consumed') {
      // Promote queued soft_inject (if any and unexpired) into primary slot
      const queuedSoft = readValidUnexpiredSteeringSync(softPath, nowMs);
      if (queuedSoft !== undefined && !existsSync(filePath)) {
        try {
          renameSync(softPath, filePath);
        } catch {
          /* ignore promotion error */
        }
      }
      return toConsumedSteeringResult(primaryResult.stored);
    }

    const softResult = tryAtomicClaimAndConsume(
      softPath,
      callerSessionId,
      nowMs,
      allowedModes,
    );
    if (softResult.status === 'consumed') {
      return toConsumedSteeringResult(softResult.stored);
    }

    return undefined;
  });
}

/**
 * 原子消费一次无窗实时纠偏指令（通过 rename claim 消除并发竞态，拒绝空/unknown session 冒领，
 * 支持定向槽优先 + 通配槽兜底，优先消费 `hard_brake`，并按 `modes` 过滤且不误删未匹配指令）。
 * 任意异常均静默返回 `undefined`，绝不阻塞 Hook。
 */
export function consumeHeadlessSteeringSync(
  cwd: string,
  options: {
    readonly sessionId?: string;
    readonly callerSessionId?: string;
    readonly nowMs?: number;
    readonly steeringDir?: string;
    readonly modes?: readonly HeadlessSteeringMode[];
  } = {},
):
  | (PendingHeadlessSteeringSummary & {
      readonly formattedHookMessage: string;
      readonly attachments?: readonly string[];
    })
  | undefined {
  try {
    if (typeof cwd !== 'string' || cwd.trim().length === 0) {
      return undefined;
    }

    const allowedModes = new Set<HeadlessSteeringMode>(
      options.modes ?? ['hard_brake', 'soft_inject'],
    );
    if (allowedModes.size === 0) {
      return undefined;
    }

    const hasSessionOption =
      options.callerSessionId !== undefined || options.sessionId !== undefined;
    const callerSessionId = normalizeSessionId(options.callerSessionId ?? options.sessionId);
    if (hasSessionOption && callerSessionId === undefined) {
      return undefined;
    }

    const steeringDir = options.steeringDir ?? defaultSteeringDir();
    const nowMs = options.nowMs ?? Date.now();

    if (callerSessionId !== undefined) {
      const targetedPath = steeringFilePathForTarget(cwd, callerSessionId, steeringDir);
      const targeted = consumeFromSlotSync(targetedPath, callerSessionId, nowMs, allowedModes);
      if (targeted !== undefined) {
        return targeted;
      }
      const sidHash = hashSteeringKey(callerSessionId);
      for (const crossPath of findCrossCwdSessionSlotPrimaryPathsSync(
        steeringDir,
        sidHash,
        targetedPath,
      )) {
        const crossConsumed = consumeFromSlotSync(crossPath, callerSessionId, nowMs, allowedModes);
        if (crossConsumed !== undefined) {
          return crossConsumed;
        }
      }
    }

    const wildcardPath = steeringFilePathForCwd(cwd, steeringDir);
    return consumeFromSlotSync(wildcardPath, callerSessionId, nowMs, allowedModes);
  } catch {
    return undefined;
  }
}

/**
 * 主动清除指定 cwd（或特定 sessionId 定向槽）下的待消费无窗纠偏指令。
 */
export function clearHeadlessSteeringSync(
  cwd: string,
  options: { readonly steeringDir?: string; readonly sessionId?: string } = {},
): boolean {
  try {
    if (typeof cwd !== 'string' || cwd.trim().length === 0) {
      return false;
    }
    const steeringDir = options.steeringDir ?? defaultSteeringDir();
    const hasSessionOption = options.sessionId !== undefined;
    const normSid = normalizeSessionId(options.sessionId);
    if (hasSessionOption && normSid === undefined) {
      return false;
    }

    const unlinkSlot = (filePath: string): boolean => {
      const softPath = steeringSoftFilePath(filePath);
      if (!existsSync(filePath) && !existsSync(softPath)) {
        return false;
      }
      const lockPath = steeringLockFilePath(filePath);
      return withSteeringLockSync(lockPath, () => {
        let removed = false;
        for (const candidate of [filePath, softPath]) {
          try {
            unlinkSync(candidate);
            removed = true;
          } catch {
            /* ignore missing */
          }
        }
        return removed;
      });
    };

    const unlinkMatchingSessionInSlot = (slotPrimaryPath: string, expectedSid: string): boolean => {
      const slotSoftPath = steeringSoftFilePath(slotPrimaryPath);
      if (!existsSync(slotPrimaryPath) && !existsSync(slotSoftPath)) {
        return false;
      }
      const lockPath = steeringLockFilePath(slotPrimaryPath);
      return withSteeringLockSync(lockPath, () => {
        let changed = false;
        for (const candidate of [slotPrimaryPath, slotSoftPath]) {
          const stored = readStoredSteeringSync(candidate);
          if (stored !== undefined && stored.sessionId === expectedSid) {
            try {
              unlinkSync(candidate);
              changed = true;
            } catch {
              /* ignore missing */
            }
          }
        }
        return changed;
      });
    };

    if (normSid !== undefined) {
      const targetedPath = steeringFilePathForTarget(cwd, normSid, steeringDir);
      let removed = unlinkSlot(targetedPath);

      const sidHash = hashSteeringKey(normSid);
      for (const crossPath of findCrossCwdSessionSlotPrimaryPathsSync(
        steeringDir,
        sidHash,
        targetedPath,
      )) {
        if (unlinkMatchingSessionInSlot(crossPath, normSid)) {
          removed = true;
        }
      }

      const wildcardPath = steeringFilePathForCwd(cwd, steeringDir);
      if (unlinkMatchingSessionInSlot(wildcardPath, normSid)) {
        removed = true;
      }
      return removed;
    }

    const wildcardPath = steeringFilePathForCwd(cwd, steeringDir);
    return unlinkSlot(wildcardPath);
  } catch {
    return false;
  }
}

/**
 * 严格判定当前 Hook 进程是否运行在无窗托管编排会话中。
 * 普通交互式项目目录 & 非托管环境变量一律返回 `false`，保证 0ms 零干扰。
 */
export function isHeadlessRuntimeProcess(
  cwd: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return (
    isHeadlessOrchestratedWorkdir(cwd) ||
    isMulticaHeadlessWorkdir(cwd) ||
    env['VIGIL_HEADLESS_RUNTIME'] === '1' ||
    Boolean(env['VIGIL_EXTERNAL_TASK_ID']?.trim()) ||
    isMulticaHeadlessEnv(env)
  );
}
