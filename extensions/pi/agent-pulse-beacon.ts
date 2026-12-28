// @ts-nocheck
// vigil-pi-beacon-version: 3
/**
 * AgentPulse Beacon —— Pi 心跳 + 阻塞式确认与问答 + 无头自动整理扩展（零依赖单文件，可直接安装）
 *
 * 安装方式（不需要任何 repo 内文件）：
 *     cp extensions/pi/agent-pulse-beacon.ts ~/.pi/agent/extensions/
 *
 * 设计红线（为什么写得这么"怂"）：
 * 1. 默认只读：普通事件只订阅心跳，不修改 prompt、不改工具入参、不介入 Agent 决策。
 * 2. 灵动岛交互（v0.9+）：
 *    - `ask` / `ask_question` 工具会转发到 Vigil 灵动岛进行问答，用户作答后通过
 *      `{ block: true, reason }` 直接回灌模型；超时/离线/跳过/fallback_native 时静默退回 Pi 原生 TUI。
 *    - `bash` 工具匹配当前工作区 `.agentpulse/rules.json` 的 `commandGuards`（`deny` 直接拦截，
 *      `confirm` 走灵动岛审批并支持 `always_allow`）及内置高危命令模式。
 * 3. 零干扰：Daemon 未运行 / socket 不存在 / 权限不对 / 连接失败，全部静默跳过；
 *    任何异常都在本地 try/catch 内消化，绝不向 Pi 抛出、绝不阻塞对话。
 * 4. 零阻塞：心跳用 unref() + 超时销毁；交互超时后自动退回原生流程。
 * 5. 安全：连接前 lstat 校验 socket 文件归属当前 uid 且不是符号链接，
 *    防止他人放置同名 socket 劫持会话元数据/伪造确认。
 *
 * 协议：
 *     心跳   {"type":"beacon","event":{...BeaconEvent}}\n
 *     确认   {"type":"interaction_request","request":{...}}\n
 *            → 等 {"type":"interaction_result","response":{...}}\n
 */

import { execFileSync } from 'node:child_process';
import {
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { connect } from 'node:net';
import { homedir } from 'node:os';
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep as pathSep } from 'node:path';
import process from 'node:process';

export const PI_BEACON_VERSION = 3;

/** 命令/路径摘要截断上限（与 Daemon 侧存档策略一致）。 */
const MAX_SNIPPET_LENGTH = 512;
const MAX_STEERING_ATTACHMENTS = 8;
const MAX_STEERING_IMAGE_BYTES = 20 * 1024 * 1024;
/** 连接 + 写入的整体超时；到期无条件放弃，不影响 Pi 主流程。 */
const CONNECT_TIMEOUT_MS = 500;
/** 运行时并发/避坑软提醒 ACK 的最大等待上限（严格 <= 120ms，超时 fail-open）。 */
export const HINT_BEACON_TIMEOUT_MS = 120;
const WINDOWS_PIPE_PREFIX = '\\\\.\\pipe\\';
/** .agentpulse/rules.json 最大读取体积上限（防止畸形大文件阻塞）。 */
const MAX_POLICY_FILE_BYTES = 256 * 1024;
/** 会话级内存状态容量上限。 */
const MAX_SESSION_CACHE_ENTRIES = 128;
const ASK_TOOL_NAMES = new Set(['ask', 'ask_question', 'askquestion', 'ask-question']);
const PI_MUTATING_FILE_TOOLS = new Set([
  'edit',
  'write',
  'edit_file',
  'write_file',
  'write_to_file',
  'create_file',
  'multiedit',
  'multi_edit',
  'replace_file_content',
  'multi_replace_file_content',
  'str_replace',
  'str_replace_editor',
  'patch_file',
  'apply_patch',
  'notebookedit',
]);
const PI_READ_FILE_TOOLS = new Set(['read', 'read_file', 'view_file', 'open_file']);

export function defaultGuardConfigPath(homeDir) {
  return join(homeDir ?? homedir(), '.agentpulse', 'guard-config.json');
}

function parseGuardEnvToggle(raw) {
  if (typeof raw !== 'string') return undefined;
  const normalized = raw.trim().toLowerCase();
  if (normalized === '1' || normalized === 'true') return true;
  if (normalized === '0' || normalized === 'false') return false;
  return undefined;
}

export function isDangerousCommandGuardEnabledSync(options = {}) {
  const env = options?.env ?? process.env;
  const fromEnv = parseGuardEnvToggle(env?.VIGIL_DANGEROUS_COMMAND_GUARD);
  if (fromEnv !== undefined) {
    return fromEnv;
  }
  const configPath = options?.configPath ?? defaultGuardConfigPath(options?.homeDir);
  try {
    const raw = readFileSync(configPath, 'utf8');
    const parsed = JSON.parse(raw);
    if (
      parsed &&
      typeof parsed === 'object' &&
      !Array.isArray(parsed) &&
      typeof parsed.dangerousCommandGuardEnabled === 'boolean'
    ) {
      return parsed.dangerousCommandGuardEnabled;
    }
  } catch {
    /* 文件不存在或解析异常：默认关闭 */
  }
  return false;
}

function normalizePiGuardOptions(options) {
  if (typeof options === 'string') {
    const trimmed = options.trim();
    return trimmed.length > 0 ? { homeDir: trimmed } : {};
  }
  return options && typeof options === 'object' ? options : {};
}

function readPiGuardConfigBoolFieldSync(fieldName, envKey, defaultValue, options = {}) {
  const opts = normalizePiGuardOptions(options);
  const env = opts?.env ?? process.env;
  if (typeof envKey === 'string' && envKey.length > 0) {
    const fromEnv = parseGuardEnvToggle(env?.[envKey]);
    if (fromEnv !== undefined) {
      return fromEnv;
    }
  }
  const explicitConfigPath =
    typeof opts?.configPath === 'string' && opts.configPath.trim().length > 0
      ? opts.configPath.trim()
      : typeof opts?.guardConfigPath === 'string' && opts.guardConfigPath.trim().length > 0
        ? opts.guardConfigPath.trim()
        : typeof env?.VIGIL_GUARD_CONFIG_PATH === 'string' && env.VIGIL_GUARD_CONFIG_PATH.trim().length > 0
          ? env.VIGIL_GUARD_CONFIG_PATH.trim()
          : typeof env?.AGENT_PULSE_GUARD_CONFIG_PATH === 'string' &&
              env.AGENT_PULSE_GUARD_CONFIG_PATH.trim().length > 0
            ? env.AGENT_PULSE_GUARD_CONFIG_PATH.trim()
            : undefined;
  const explicitHomeDir =
    typeof opts?.homeDir === 'string' && opts.homeDir.trim().length > 0
      ? opts.homeDir.trim()
      : undefined;
  if (
    explicitHomeDir === undefined &&
    explicitConfigPath === undefined &&
    (env?.VITEST === 'true' || env?.NODE_ENV === 'test')
  ) {
    return false;
  }
  const configPath = explicitConfigPath ?? defaultGuardConfigPath(explicitHomeDir);
  try {
    const raw = readFileSync(configPath, 'utf8');
    const parsed = JSON.parse(raw);
    if (
      parsed &&
      typeof parsed === 'object' &&
      !Array.isArray(parsed) &&
      typeof parsed[fieldName] === 'boolean'
    ) {
      return parsed[fieldName];
    }
  } catch {
    /* 文件不存在或解析异常：按默认配置兜底 */
  }
  return defaultValue;
}

/**
 * @deprecated 「拦截重复通读大文件」护栏已正式退场，此函数始终返回 `false`。
 */
export function isPreventRepeatLargeReadEnabledSync(_options = {}) {
  return false;
}

export function isPreventRunawayCommandEnabledSync(options = {}) {
  return readPiGuardConfigBoolFieldSync(
    'preventRunawayCommandEnabled',
    'VIGIL_PREVENT_RUNAWAY_COMMAND',
    true,
    options,
  );
}

export function isPreventInteractiveHangEnabledSync(options = {}) {
  return readPiGuardConfigBoolFieldSync(
    'preventInteractiveHangEnabled',
    'VIGIL_PREVENT_INTERACTIVE_HANG',
    true,
    options,
  );
}

export function isSecretGuardEnabledSync(options = {}) {
  return readPiGuardConfigBoolFieldSync(
    'secretGuardEnabled',
    'VIGIL_SECRET_GUARD',
    true,
    options,
  );
}

export function isRuntimeGuardrailHintsEnabledSync(options = {}) {
  return readPiGuardConfigBoolFieldSync(
    'runtimeGuardrailHintsEnabled',
    'VIGIL_RUNTIME_GUARDRAIL_HINTS',
    false,
    options,
  );
}

const DEFAULT_PI_IMMUNE_RULE_MODES = Object.freeze({
  shadow_loop_breaker: 'soft_block',
  shadow_unverified_stop: 'shadow',
  shadow_evidence_tamper: 'soft_block',
  shadow_checklist_incomplete: 'shadow',
});

function normalizePiImmuneMode(value, fallback) {
  return value === 'soft_block' || value === 'shadow' ? value : fallback;
}

function normalizePiSteeringAutonomyMode(value) {
  return value === 'observe' || value === 'assist' || value === 'autopilot' ? value : 'assist';
}

function resolvePiBaselineImmuneRuleModes(autonomyMode, preventRunaway) {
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
  const defaultLoop =
    preventRunaway === false ? 'shadow' : DEFAULT_PI_IMMUNE_RULE_MODES.shadow_loop_breaker;
  return {
    ...DEFAULT_PI_IMMUNE_RULE_MODES,
    shadow_loop_breaker: defaultLoop,
  };
}

export function readPiImmuneRuleModesSync(options = {}) {
  const opts = normalizePiGuardOptions(options);
  const env = opts?.env ?? process.env;
  const explicitConfigPath =
    typeof opts?.configPath === 'string' && opts.configPath.trim().length > 0
      ? opts.configPath.trim()
      : typeof opts?.guardConfigPath === 'string' && opts.guardConfigPath.trim().length > 0
        ? opts.guardConfigPath.trim()
        : typeof env?.VIGIL_GUARD_CONFIG_PATH === 'string' && env.VIGIL_GUARD_CONFIG_PATH.trim().length > 0
          ? env.VIGIL_GUARD_CONFIG_PATH.trim()
          : typeof env?.AGENT_PULSE_GUARD_CONFIG_PATH === 'string' &&
              env.AGENT_PULSE_GUARD_CONFIG_PATH.trim().length > 0
            ? env.AGENT_PULSE_GUARD_CONFIG_PATH.trim()
            : undefined;
  const explicitHomeDir =
    typeof opts?.homeDir === 'string' && opts.homeDir.trim().length > 0
      ? opts.homeDir.trim()
      : undefined;
  if (
    explicitHomeDir === undefined &&
    explicitConfigPath === undefined &&
    (env?.VITEST === 'true' || env?.NODE_ENV === 'test')
  ) {
    return { ...DEFAULT_PI_IMMUNE_RULE_MODES };
  }
  const configPath = explicitConfigPath ?? defaultGuardConfigPath(explicitHomeDir);
  try {
    const raw = readFileSync(configPath, 'utf8');
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const preventRunaway = parsed.preventRunawayCommandEnabled;
      const autonomyMode = normalizePiSteeringAutonomyMode(parsed.steeringAutonomyMode);
      const baseline = resolvePiBaselineImmuneRuleModes(autonomyMode, preventRunaway);
      const modes = parsed.immuneRuleModes;
      if (modes && typeof modes === 'object' && !Array.isArray(modes)) {
        const explicitCodeRedline =
          modes.shadow_code_redline_stop === 'soft_block' ||
          modes.shadow_code_redline_stop === 'shadow'
            ? modes.shadow_code_redline_stop
            : baseline.shadow_code_redline_stop;
        return {
          shadow_loop_breaker: normalizePiImmuneMode(
            modes.shadow_loop_breaker,
            baseline.shadow_loop_breaker,
          ),
          shadow_unverified_stop: normalizePiImmuneMode(
            modes.shadow_unverified_stop,
            baseline.shadow_unverified_stop,
          ),
          shadow_evidence_tamper: normalizePiImmuneMode(
            modes.shadow_evidence_tamper,
            baseline.shadow_evidence_tamper,
          ),
          shadow_checklist_incomplete: normalizePiImmuneMode(
            modes.shadow_checklist_incomplete,
            baseline.shadow_checklist_incomplete,
          ),
          ...(explicitCodeRedline === undefined
            ? {}
            : { shadow_code_redline_stop: explicitCodeRedline }),
        };
      }
      return baseline;
    }
  } catch {
    /* fail-open */
  }
  return { ...DEFAULT_PI_IMMUNE_RULE_MODES };
}

const MAX_GUARD_PROJECT_PATHS = 128;

export function normalizeGuardProjectPaths(raw) {
  if (!Array.isArray(raw)) {
    return [];
  }
  const seen = new Set();
  const out = [];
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

function readPiGuardConfigStringArrayFieldSync(fieldName, options = {}) {
  const opts = normalizePiGuardOptions(options);
  const env = opts?.env ?? process.env;
  const explicitConfigPath =
    typeof opts?.configPath === 'string' && opts.configPath.trim().length > 0
      ? opts.configPath.trim()
      : typeof opts?.guardConfigPath === 'string' && opts.guardConfigPath.trim().length > 0
        ? opts.guardConfigPath.trim()
        : typeof env?.VIGIL_GUARD_CONFIG_PATH === 'string' && env.VIGIL_GUARD_CONFIG_PATH.trim().length > 0
          ? env.VIGIL_GUARD_CONFIG_PATH.trim()
          : typeof env?.AGENT_PULSE_GUARD_CONFIG_PATH === 'string' &&
              env.AGENT_PULSE_GUARD_CONFIG_PATH.trim().length > 0
            ? env.AGENT_PULSE_GUARD_CONFIG_PATH.trim()
            : undefined;
  const explicitHomeDir =
    typeof opts?.homeDir === 'string' && opts.homeDir.trim().length > 0
      ? opts.homeDir.trim()
      : undefined;
  if (
    explicitHomeDir === undefined &&
    explicitConfigPath === undefined &&
    (env?.VITEST === 'true' || env?.NODE_ENV === 'test')
  ) {
    return [];
  }
  const configPath = explicitConfigPath ?? defaultGuardConfigPath(explicitHomeDir);
  try {
    const raw = readFileSync(configPath, 'utf8');
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return normalizeGuardProjectPaths(parsed[fieldName]);
    }
  } catch {
    /* fail-open */
  }
  return [];
}

export function isGitPushAndReleaseGuardEnabledSync(options = {}) {
  return readPiGuardConfigBoolFieldSync('gitPushAndReleaseGuardEnabled', undefined, false, options);
}

export function readTrustedProjectsSync(options = {}) {
  return readPiGuardConfigStringArrayFieldSync('trustedProjects', options);
}

export function readDangerousCommandExcludeProjectsSync(options = {}) {
  return readPiGuardConfigStringArrayFieldSync('dangerousCommandExcludeProjects', options);
}

export function readGitPushAndReleaseExcludeProjectsSync(options = {}) {
  return readPiGuardConfigStringArrayFieldSync('gitPushAndReleaseExcludeProjects', options);
}

const HEADLESS_MULTICA_WORKDIR_RE =
  /(?:^|\/)multica_workspaces\/([0-9a-fA-F-]{8,})\/([0-9a-fA-F-]{6,})\/workdir(?:\/([^/]+))?(?:\/|$)/i;
const HEADLESS_ENV_ASSIGNMENT_RE = /^[A-Za-z_][A-Za-z0-9_]*=.*$/u;
const HEADLESS_REDIRECTION_RE = /^(?:\d*[<>]+.*|&[<>].*)$/u;
const HEADLESS_GIT_GLOBAL_VALUE_FLAGS = new Set([
  '-C',
  '-c',
  '--git-dir',
  '--work-tree',
  '--namespace',
  '--super-prefix',
  '--config-env',
  '--exec-path',
  '--list-cmds',
]);
const HEADLESS_GIT_GLOBAL_BOOL_FLAGS = new Set([
  '--bare',
  '--no-pager',
  '-p',
  '--paginate',
  '--no-replace-objects',
  '--literal-pathspecs',
  '--glob-pathspecs',
  '--noglob-pathspecs',
  '--icase-pathspecs',
  '--no-optional-locks',
  '--no-advice',
  '--html-path',
  '--man-path',
  '--info-path',
  '-P',
]);
const HEADLESS_WRAPPER_COMMANDS = new Set(['command', 'builtin', 'exec', 'nohup', 'time']);

export function isHeadlessOrchestratedCwd(cwd, env = process.env) {
  if (typeof cwd === 'string') {
    const normalized = cwd.replace(/\\/gu, '/').trim();
    if (
      normalized.length > 0 &&
      (HEADLESS_MULTICA_WORKDIR_RE.test(normalized) ||
        normalized.includes('/multica_workspaces/') ||
        normalized.startsWith('multica_workspaces/'))
    ) {
      return true;
    }
  }
  if (env?.VIGIL_HEADLESS_RUNTIME === '1') {
    return true;
  }
  if (typeof env?.MULTICA_ISSUE_ID === 'string' && env.MULTICA_ISSUE_ID.trim().length > 0) {
    return true;
  }
  if (typeof env?.MULTICA_WORKSPACE_ID === 'string' && env.MULTICA_WORKSPACE_ID.trim().length > 0) {
    return true;
  }
  return false;
}

export function isHeadlessGitGuardEnabledSync(options = {}) {
  const configPath = options?.configPath ?? defaultGuardConfigPath(options?.homeDir);
  try {
    const raw = readFileSync(configPath, 'utf8');
    const parsed = JSON.parse(raw);
    if (
      parsed &&
      typeof parsed === 'object' &&
      !Array.isArray(parsed) &&
      typeof parsed.headlessGitGuardEnabled === 'boolean'
    ) {
      return parsed.headlessGitGuardEnabled;
    }
  } catch {
    /* 文件不存在或解析异常：无窗防乱推护栏默认开启 */
  }
  return true;
}

function splitHeadlessShellSegments(command) {
  const segments = [];
  let tokens = [];
  let buf = '';
  let inToken = false;
  let quote = 'none';
  let escaped = false;

  const flushToken = () => {
    if (!inToken) return;
    tokens.push(buf);
    buf = '';
    inToken = false;
  };

  const flushSegment = () => {
    flushToken();
    if (tokens.length > 0) {
      segments.push(tokens);
      tokens = [];
    }
  };

  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i];
    const next = command[i + 1];

    if (quote === 'single') {
      if (ch === "'") {
        quote = 'none';
      } else {
        buf += ch;
      }
      continue;
    }
    if (escaped) {
      buf += ch;
      escaped = false;
      continue;
    }
    if (ch === '\\') {
      inToken = true;
      escaped = true;
      continue;
    }
    if (quote === 'double') {
      if (ch === '"') {
        quote = 'none';
      } else {
        buf += ch;
      }
      continue;
    }
    if (ch === "'") {
      inToken = true;
      quote = 'single';
      continue;
    }
    if (ch === '"') {
      inToken = true;
      quote = 'double';
      continue;
    }
    if (ch === '\n' || ch === '\r' || ch === ';') {
      flushSegment();
      continue;
    }
    if ((ch === '&' && next === '&') || (ch === '|' && next === '|')) {
      flushSegment();
      i += 1;
      continue;
    }
    if (ch === '|' || ch === '&' || ch === '(' || ch === ')') {
      flushSegment();
      continue;
    }
    if (ch === ' ' || ch === '\t') {
      flushToken();
      continue;
    }
    inToken = true;
    buf += ch;
  }
  flushSegment();
  return segments;
}

function headlessCommandBasename(token) {
  const normalized = token.replace(/\\/gu, '/');
  const slashIdx = normalized.lastIndexOf('/');
  return slashIdx >= 0 ? normalized.slice(slashIdx + 1) : normalized;
}

function classifyHeadlessGitSegment(tokens) {
  let idx = 0;
  while (idx < tokens.length) {
    const token = tokens[idx];
    if (HEADLESS_ENV_ASSIGNMENT_RE.test(token)) {
      idx += 1;
      continue;
    }
    if (HEADLESS_REDIRECTION_RE.test(token)) {
      idx += /^(?:\d*[<>]+)$/u.test(token) ? 2 : 1;
      continue;
    }
    const base = headlessCommandBasename(token);
    if (base === 'env') {
      idx += 1;
      while (idx < tokens.length) {
        const envArg = tokens[idx];
        if (
          HEADLESS_ENV_ASSIGNMENT_RE.test(envArg) ||
          envArg === '-i' ||
          envArg === '--ignore-environment'
        ) {
          idx += 1;
          continue;
        }
        if (envArg === '-u' || envArg === '--unset' || envArg === '-C' || envArg === '--chdir') {
          idx += 2;
          continue;
        }
        break;
      }
      continue;
    }
    if (HEADLESS_WRAPPER_COMMANDS.has(base)) {
      idx += 1;
      continue;
    }
    break;
  }

  if (idx >= tokens.length) return undefined;
  if (headlessCommandBasename(tokens[idx]) !== 'git') return undefined;
  idx += 1;

  let subcommand;
  while (idx < tokens.length) {
    const token = tokens[idx];
    if (token === '-h' || token === '--help' || token === '-v' || token === '--version') {
      return undefined;
    }
    if (HEADLESS_GIT_GLOBAL_VALUE_FLAGS.has(token)) {
      idx += 2;
      continue;
    }
    if (
      token.startsWith('-C') ||
      token.startsWith('-c') ||
      token.startsWith('--git-dir=') ||
      token.startsWith('--work-tree=') ||
      token.startsWith('--namespace=') ||
      token.startsWith('--super-prefix=') ||
      token.startsWith('--config-env=') ||
      token.startsWith('--exec-path=') ||
      token.startsWith('--list-cmds=')
    ) {
      idx += 1;
      continue;
    }
    if (HEADLESS_GIT_GLOBAL_BOOL_FLAGS.has(token)) {
      idx += 1;
      continue;
    }
    if (token === '--') {
      idx += 1;
      subcommand = tokens[idx];
      idx += 1;
      break;
    }
    if (token.startsWith('-')) {
      idx += 1;
      continue;
    }
    subcommand = token;
    idx += 1;
    break;
  }

  if (subcommand !== 'push' && subcommand !== 'commit') {
    return undefined;
  }
  for (let i = idx; i < tokens.length; i += 1) {
    const arg = tokens[i];
    if (arg === '--') break;
    if (arg === '--help' || arg === '-h' || arg === '--dry-run') return undefined;
    if (subcommand === 'push' && /^-[A-Za-z]*n[A-Za-z]*$/u.test(arg)) return undefined;
  }
  return subcommand === 'push' ? 'git_push' : 'git_commit';
}

export function matchHeadlessGitWriteGuard(command) {
  if (typeof command !== 'string' || command.trim().length === 0) {
    return undefined;
  }
  const segments = splitHeadlessShellSegments(command);
  let hasCommit = false;
  for (const tokens of segments) {
    const hit = classifyHeadlessGitSegment(tokens);
    if (hit === 'git_push') {
      return {
        kind: 'git_push',
        label: '无窗运行时推送远端',
        reason: '后台任务准备推送代码到远程，可先点「查看改动」确认；如有问题点「退回修改」，AI 会按意见继续改',
      };
    }
    if (hit === 'git_commit') {
      hasCommit = true;
    }
  }
  return hasCommit
    ? {
        kind: 'git_commit',
        label: '无窗运行时本地提交',
        reason: '后台任务准备提交代码，可先点「查看改动」确认；如有问题点「退回修改」，AI 会按意见继续改',
      }
    : undefined;
}

function normalizeHeadlessCwdKey(cwd) {
  const normalized = cwd.replace(/\\/gu, '/').trim();
  if (normalized.length <= 1) return normalized;
  return normalized.replace(/\/+$/u, '');
}

function normalizeSteeringSessionId(sessionId) {
  if (typeof sessionId !== 'string') return undefined;
  const trimmed = sessionId.trim();
  if (trimmed.length === 0 || trimmed.toLowerCase() === 'unknown') {
    return undefined;
  }
  return trimmed;
}

function steeringPathsForCwdAndSession(cwd, steeringDir, callerSessionId) {
  const cwdHash = createHash('sha256')
    .update(normalizeHeadlessCwdKey(cwd))
    .digest('hex')
    .slice(0, 16);
  const wildcardPrimary = join(steeringDir, `${cwdHash}.json`);
  const wildcardSoft = join(steeringDir, `${cwdHash}.soft.json`);
  const normSid = normalizeSteeringSessionId(callerSessionId);
  if (normSid === undefined) {
    return {
      normSid: undefined,
      wildcardPrimary,
      wildcardSoft,
    };
  }
  const sidHash = createHash('sha256').update(normSid).digest('hex').slice(0, 16);
  return {
    normSid,
    sidHash,
    targetedPrimary: join(steeringDir, `${cwdHash}__sid_${sidHash}.json`),
    targetedSoft: join(steeringDir, `${cwdHash}__sid_${sidHash}.soft.json`),
    wildcardPrimary,
    wildcardSoft,
  };
}

function findCrossCwdSessionSteeringFilesSync(steeringDir, sidHash, excludedPaths) {
  let entries;
  try {
    entries = readdirSync(steeringDir);
  } catch {
    return { primaryFiles: [], softFiles: [] };
  }

  const primarySuffix = `__sid_${sidHash}.json`;
  const softSuffix = `__sid_${sidHash}.soft.json`;
  const exactPrimary = `sid_${sidHash}.json`;
  const exactSoft = `sid_${sidHash}.soft.json`;
  const primaryFiles = [];
  const softFiles = [];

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
    const fullPath = join(steeringDir, entry);
    if (excludedPaths.has(fullPath)) {
      continue;
    }
    if (isSoft) {
      softFiles.push(fullPath);
    } else {
      primaryFiles.push(fullPath);
    }
  }

  primaryFiles.sort();
  softFiles.sort();
  return { primaryFiles, softFiles };
}

function normalizePiSteeringAttachments(raw) {
  if (!Array.isArray(raw)) return undefined;
  const seen = new Set();
  const items = [];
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

function parseValidSteeringPayload(raw) {
  const parsed = JSON.parse(raw);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return undefined;
  }
  const attachments = normalizePiSteeringAttachments(parsed.attachments);
  const rawMessage = typeof parsed.message === 'string' ? parsed.message.trim() : '';
  const effectiveMessage =
    rawMessage.length > 0 ? rawMessage : attachments !== undefined ? '（见附图）' : '';
  if (
    typeof parsed.id !== 'string' ||
    parsed.id.length === 0 ||
    (parsed.mode !== 'soft_inject' && parsed.mode !== 'hard_brake') ||
    typeof parsed.message !== 'string' ||
    effectiveMessage.length === 0 ||
    typeof parsed.createdAt !== 'number' ||
    !Number.isFinite(parsed.createdAt) ||
    typeof parsed.expiresAt !== 'number' ||
    !Number.isFinite(parsed.expiresAt)
  ) {
    return undefined;
  }
  return {
    id: parsed.id,
    mode: parsed.mode,
    message: effectiveMessage,
    createdAt: parsed.createdAt,
    expiresAt: parsed.expiresAt,
    ...(typeof parsed.cwd === 'string' ? { cwd: parsed.cwd } : {}),
    ...(typeof parsed.sessionId === 'string' ? { sessionId: parsed.sessionId } : {}),
    ...(attachments !== undefined ? { attachments } : {}),
  };
}

function restoreClaimedSteeringFileSafe(claimPath, originalPath) {
  try {
    linkSync(claimPath, originalPath);
  } catch {
    /* 若目标已被并发覆写则不覆盖新写入 */
  }
  try {
    unlinkSync(claimPath);
  } catch {
    /* ignore cleanup error */
  }
}

function formatPiSteeringDirective(parsed) {
  const msg = parsed.message.trim();
  const baseMessage =
    parsed.mode === 'hard_brake'
      ? `【Vigil 人类紧急叫停】请立即停止当前方向的改动，严禁继续执行 git commit / git push！人类指令：${msg}。请先汇报当前进度并等待下一步指示。`
      : `【Vigil 人类实时纠偏】请立刻采纳以下约束并调整当前执行方案：${msg}`;
  const attachments = normalizePiSteeringAttachments(parsed.attachments);
  const formattedHookMessage =
    attachments !== undefined
      ? `${baseMessage}\n[用户附图路径（可用读图工具查看）：\n${attachments.map((p) => `- ${p}`).join('\n')}]`
      : baseMessage;
  return {
    id: parsed.id,
    mode: parsed.mode,
    message: msg,
    createdAt: parsed.createdAt,
    ...(attachments !== undefined ? { attachments } : {}),
    formattedHookMessage,
  };
}

function mapSteeringImageMimeType(filePath) {
  const ext = extname(filePath).toLowerCase();
  if (ext === '.jpg' || ext === '.jpeg') return 'image/jpeg';
  if (ext === '.webp') return 'image/webp';
  if (ext === '.gif') return 'image/gif';
  return 'image/png';
}

function buildSteeringPiMessageParts(formattedText, attachments) {
  const normalizedPaths = normalizePiSteeringAttachments(attachments);
  if (normalizedPaths === undefined) {
    return { content: formattedText, loadedAttachmentPaths: [] };
  }
  const imageBlocks = [];
  const loadedAttachmentPaths = [];
  for (const rawPath of normalizedPaths) {
    try {
      const resolvedPath = resolve(rawPath);
      if (!existsSync(resolvedPath)) continue;
      const st = statSync(resolvedPath);
      if (!st.isFile() || st.size <= 0 || st.size > MAX_STEERING_IMAGE_BYTES) continue;
      const buf = readFileSync(resolvedPath);
      if (!buf || buf.length === 0 || buf.length > MAX_STEERING_IMAGE_BYTES) continue;
      imageBlocks.push({
        type: 'image',
        data: buf.toString('base64'),
        mimeType: mapSteeringImageMimeType(resolvedPath),
      });
      loadedAttachmentPaths.push(resolvedPath);
    } catch {
      /* 单张图片读取失败时静默跳过，降级保留文本与其他有效图片 */
    }
  }
  if (imageBlocks.length === 0) {
    return { content: formattedText, loadedAttachmentPaths: [] };
  }
  return {
    content: [{ type: 'text', text: formattedText }, ...imageBlocks],
    loadedAttachmentPaths,
  };
}

export function buildSteeringPiMessageContent(formattedText, attachments) {
  return buildSteeringPiMessageParts(formattedText, attachments).content;
}

function cleanupManagedSteeringAttachments(filePaths, extraHomeDir) {
  if (!Array.isArray(filePaths) || filePaths.length === 0) return;
  const roots = [resolve(homedir(), '.agentpulse', 'comment-attachments')];
  if (typeof extraHomeDir === 'string' && extraHomeDir.trim().length > 0) {
    const customRoot = resolve(extraHomeDir.trim(), '.agentpulse', 'comment-attachments');
    if (!roots.includes(customRoot)) {
      roots.push(customRoot);
    }
  }
  const prefixes = roots.map((root) => `${root}${pathSep}`);
  for (const filePath of filePaths) {
    if (typeof filePath !== 'string' || filePath.trim().length === 0) continue;
    try {
      const resolved = resolve(filePath);
      if (!prefixes.some((prefix) => resolved.startsWith(prefix))) {
        continue;
      }
      const st = lstatSync(resolved);
      if (st.isDirectory()) continue;
      unlinkSync(resolved);
    } catch {
      /* ignore cleanup errors */
    }
  }
}

function resolveSteeringCallArgs(sessionIdOrOptions, maybeOptions) {
  if (
    sessionIdOrOptions !== null &&
    typeof sessionIdOrOptions === 'object' &&
    !Array.isArray(sessionIdOrOptions)
  ) {
    return {
      callerSessionId: sessionIdOrOptions.callerSessionId ?? sessionIdOrOptions.sessionId,
      options: sessionIdOrOptions,
    };
  }
  return {
    callerSessionId:
      sessionIdOrOptions ??
      maybeOptions?.callerSessionId ??
      maybeOptions?.sessionId,
    options: maybeOptions ?? {},
  };
}

function readHeadlessSteeringFileSync(cwd, sessionIdOrOptions, maybeOptions, consume = false) {
  try {
    if (typeof cwd !== 'string' || cwd.trim().length === 0) {
      return undefined;
    }
    const { callerSessionId, options } = resolveSteeringCallArgs(
      sessionIdOrOptions,
      maybeOptions,
    );
    const steeringDir =
      options?.steeringDir ?? join(options?.homeDir ?? homedir(), '.agentpulse', 'steering');
    const paths = steeringPathsForCwdAndSession(cwd, steeringDir, callerSessionId);
    const allowedModes = Array.isArray(options?.modes) ? new Set(options.modes) : undefined;
    if (allowedModes !== undefined && allowedModes.size === 0) {
      return undefined;
    }

    let candidates;
    if (paths.normSid !== undefined) {
      const excluded = new Set([
        paths.targetedPrimary,
        paths.targetedSoft,
        paths.wildcardPrimary,
        paths.wildcardSoft,
      ]);
      const crossCwd = findCrossCwdSessionSteeringFilesSync(steeringDir, paths.sidHash, excluded);
      candidates = [
        paths.targetedPrimary,
        ...crossCwd.primaryFiles,
        paths.wildcardPrimary,
        paths.targetedSoft,
        ...crossCwd.softFiles,
        paths.wildcardSoft,
      ];
    } else {
      candidates = [paths.wildcardPrimary, paths.wildcardSoft];
    }
    const nowMs = options?.nowMs ?? Date.now();

    for (const filePath of candidates) {
      if (!existsSync(filePath)) {
        continue;
      }

      if (!consume) {
        let parsed;
        try {
          parsed = parseValidSteeringPayload(readFileSync(filePath, 'utf8'));
        } catch {
          continue;
        }
        if (!parsed) continue;
        if (parsed.expiresAt <= nowMs) {
          try {
            unlinkSync(filePath);
          } catch {
            /* 忽略过期清理异常 */
          }
          continue;
        }
        const storedSid = normalizeSteeringSessionId(parsed.sessionId);
        if (storedSid !== undefined && (paths.normSid === undefined || storedSid !== paths.normSid)) {
          continue;
        }
        if (allowedModes !== undefined && !allowedModes.has(parsed.mode)) {
          continue;
        }
        return formatPiSteeringDirective(parsed);
      }

      const claimPath = `${filePath}.claiming-${process.pid}-${randomUUID()}`;
      try {
        renameSync(filePath, claimPath);
      } catch {
        continue;
      }

      let parsed;
      try {
        parsed = parseValidSteeringPayload(readFileSync(claimPath, 'utf8'));
      } catch {
        parsed = undefined;
      }
      if (!parsed) {
        try {
          unlinkSync(claimPath);
        } catch {
          /* ignore corrupt cleanup */
        }
        continue;
      }
      if (parsed.expiresAt <= nowMs) {
        try {
          unlinkSync(claimPath);
        } catch {
          /* ignore stale cleanup */
        }
        continue;
      }
      const storedSid = normalizeSteeringSessionId(parsed.sessionId);
      if (storedSid !== undefined && (paths.normSid === undefined || storedSid !== paths.normSid)) {
        restoreClaimedSteeringFileSafe(claimPath, filePath);
        continue;
      }
      if (allowedModes !== undefined && !allowedModes.has(parsed.mode)) {
        restoreClaimedSteeringFileSafe(claimPath, filePath);
        continue;
      }
      try {
        unlinkSync(claimPath);
      } catch {
        /* ignore cleanup */
      }
      return formatPiSteeringDirective(parsed);
    }
    return undefined;
  } catch {
    return undefined;
  }
}

export function peekHeadlessSteeringSync(cwd, sessionIdOrOptions, options) {
  return readHeadlessSteeringFileSync(cwd, sessionIdOrOptions, options, false);
}

export function consumeHeadlessSteeringSync(cwd, sessionIdOrOptions, options) {
  return readHeadlessSteeringFileSync(cwd, sessionIdOrOptions, options, true);
}

const SAFE_TMPDIR_SENTINEL = '__VIGIL_SAFE_TMPDIR__';
const SAFE_MKTEMP_SENTINEL = '__VIGIL_SAFE_MKTEMP__';
const UNSAFE_VAR_SENTINEL = '__VIGIL_UNSAFE_VAR__';

/** 匹配带递归标志的 `rm`（支持 `rm -rf`、`rm -fr`、`rm -f -r`、`rm --force --recursive` 等）。 */
const RECURSIVE_RM_PATTERN =
  /\brm\s+(?:(?:-[a-zA-Z]+|--[a-zA-Z-]+)\s+)*(?:-[a-zA-Z]*[rR][a-zA-Z]*|--recursive)\b/;

/** 非 rm 类高危命令模式：只要命中其中任何一条，绝不作为安全 rm 清理豁免。 */
const NON_RM_DANGEROUS_PATTERNS = [
  /\bsudo\s+/,
  /\bchmod\s+(?:-[A-Za-z-]+\s+)*(?:0?777)\b/,
  /\bchown\s+(?:-[A-Za-z]+\s+)*-[A-Za-z]*R\b/,
  /\bgit(?:\s+-C\s+\S+|\s+-c\s+\S+)*\s+push\b[^\n]*?(?:--force(?:-with-lease|-if-includes)?\b|(?:^|\s)-[a-zA-Z]*f[a-zA-Z]*\b)/,
  /\bgit(?:\s+-C\s+\S+|\s+-c\s+\S+)*\s+reset\b[^\n]*--hard\b/,
  /\bgit(?:\s+-C\s+\S+|\s+-c\s+\S+)*\s+checkout\b[^\n]*\s--\s+\S/,
  /\bgit(?:\s+-C\s+\S+|\s+-c\s+\S+)*\s+restore\b(?![^\n]*(?:--staged\b|-S\b))/,
  /\bgit(?:\s+-C\s+\S+|\s+-c\s+\S+)*\s+clean\b[^\n]*(?:-[a-zA-Z]*f|--force\b)/,
  /\bmkfs(?:\.[A-Za-z0-9]+)?\b/,
  /\bdd\s+[^\n]*\bif=/,
  /\bkill\s+(?:-\S+\s+)*(?:-9|-s\s*(?:9|KILL|SIGKILL)|-(?:SIG)?KILL)\b/,
  /\bpkill\b[^\n]*(?:-9\b|-(?:SIG)?KILL\b|--signal(?:=|\s+)(?:9|(?:SIG)?KILL)\b)/,
  /\bkillall\b/,
];

/** 工作区内可随时重建的构建产物、缓存、依赖与临时子目录白名单。 */
const SAFE_BUILD_CACHE_DIRS = new Set([
  'dist',
  'build',
  '.build',
  'target',
  'out',
  'coverage',
  'node_modules',
  '.next',
  '.nuxt',
  '.vite',
  '.turbo',
  '.cache',
  '.parcel-cache',
  '.gradle',
  '.pytest_cache',
  '.mypy_cache',
  '.ruff_cache',
  '__pycache__',
  'DerivedData',
  'tmp',
  '.tmp',
  'temp',
  '.temp',
]);

/** macOS / Unix 中虽带扩展名但实际为目录（Bundle/包）的后缀，不按单文件放行。 */
const DIRECTORY_BUNDLE_EXTENSIONS = new Set([
  'app',
  'xcodeproj',
  'xcworkspace',
  'bundle',
  'framework',
  'kext',
  'plugin',
  'pkg',
  'dmg',
  'd',
  'git',
  'appex',
  'xcarchive',
  'xctemplate',
]);

/** 即使看起来像单个普通文件也绝不静默放行的敏感/数据库文件后缀。 */
const SENSITIVE_FILE_EXTENSIONS = new Set([
  'pem',
  'key',
  'p12',
  'pfx',
  'jks',
  'keystore',
  'cer',
  'crt',
  'der',
  'db',
  'sqlite',
  'sqlite3',
  'sql',
  'kdbx',
]);

const SENSITIVE_FILE_NAME_RE =
  /(?:^|[._-])(?:secret|credential|password|passwd|private|id_rsa|id_ed25519|id_ecdsa|kubeconfig)(?:$|[._-])/iu;

const SHELL_CONTROL_PREFIXES = new Set([
  'if',
  'then',
  'elif',
  'else',
  'fi',
  'do',
  'done',
  'time',
  '!',
  '{',
  '}',
]);

const SYSTEM_TOP_LEVEL_DIRS = new Set([
  'etc',
  'usr',
  'var',
  'opt',
  'bin',
  'sbin',
  'lib',
  'lib64',
  'System',
  'Library',
  'Applications',
  'Users',
  'home',
  'root',
  'boot',
  'dev',
  'proc',
  'sys',
  'Volumes',
  'private',
  'cores',
]);

/**
 * 扫描从 `startIdx` 开始的 `$(...)` 命令替换，返回匹配的 `)` 下标；未闭合返回 `-1`。
 * 遵循 POSIX 规则：内部的单引号、双引号（及嵌套 `$(...)`）、反斜杠均在独立上下文内配对。
 */
function scanDollarCommandSub(input, startIdx) {
  let i = startIdx + 2; // 跳过 "$("
  let depth = 1;
  let quote = 'none';
  let escaped = false;

  while (i < input.length) {
    const ch = input[i];
    const next = input[i + 1];

    if (quote === 'single') {
      if (ch === "'") {
        quote = 'none';
      }
      i += 1;
      continue;
    }

    if (escaped) {
      escaped = false;
      i += 1;
      continue;
    }

    if (ch === '\\') {
      escaped = true;
      i += 1;
      continue;
    }

    if (quote === 'double') {
      if (ch === '"') {
        quote = 'none';
        i += 1;
        continue;
      }
      if (ch === '$' && next === '(') {
        const nestedEnd = scanDollarCommandSub(input, i);
        if (nestedEnd < 0) return -1;
        i = nestedEnd + 1;
        continue;
      }
      if (ch === '`') {
        const btEnd = scanBacktickCommandSub(input, i);
        if (btEnd < 0) return -1;
        i = btEnd + 1;
        continue;
      }
      i += 1;
      continue;
    }

    // quote === 'none' inside $(...)
    if (ch === "'") {
      quote = 'single';
      i += 1;
      continue;
    }
    if (ch === '"') {
      quote = 'double';
      i += 1;
      continue;
    }
    if (ch === '$' && next === '(') {
      const nestedEnd = scanDollarCommandSub(input, i);
      if (nestedEnd < 0) return -1;
      i = nestedEnd + 1;
      continue;
    }
    if (ch === '`') {
      const btEnd = scanBacktickCommandSub(input, i);
      if (btEnd < 0) return -1;
      i = btEnd + 1;
      continue;
    }
    if (ch === '(') {
      depth += 1;
      i += 1;
      continue;
    }
    if (ch === ')') {
      depth -= 1;
      if (depth === 0) {
        return i;
      }
      i += 1;
      continue;
    }

    i += 1;
  }

  return -1;
}

/** 扫描反引号命令替换 `` `...` ``，返回闭合反引号下标；未闭合返回 `-1`。 */
function scanBacktickCommandSub(input, startIdx) {
  let i = startIdx + 1;
  let escaped = false;
  while (i < input.length) {
    const ch = input[i];
    if (escaped) {
      escaped = false;
      i += 1;
      continue;
    }
    if (ch === '\\') {
      escaped = true;
      i += 1;
      continue;
    }
    if (ch === '`') {
      return i;
    }
    i += 1;
  }
  return -1;
}

function splitShellSegments(command) {
  const segments = [];
  let tokens = [];
  let currentPieces = [];
  let pieceBuf = '';
  let pieceSingleQuoted = false;
  let tokenQuoted = false;
  let tokenHasCommandSub = false;
  let tokenHasUnsafeBrace = false;
  let inToken = false;
  let segStart = 0;
  let subshellDepth = 0;

  let quote = 'none';
  let escaped = false;

  const flushPiece = () => {
    if (pieceBuf.length > 0) {
      currentPieces.push({ kind: 'text', text: pieceBuf, singleQuoted: pieceSingleQuoted });
      pieceBuf = '';
    }
  };

  const flushToken = () => {
    flushPiece();
    if (!inToken) return;
    const plainText = currentPieces
      .map((p) => (p.kind === 'text' ? p.text : `$(${p.inner})`))
      .join('');
    tokens.push({
      pieces: currentPieces,
      plainText,
      quoted: tokenQuoted,
      hasCommandSub: tokenHasCommandSub,
      hasUnsafeBraceExpansion: tokenHasUnsafeBrace,
    });
    currentPieces = [];
    pieceSingleQuoted = false;
    tokenQuoted = false;
    tokenHasCommandSub = false;
    tokenHasUnsafeBrace = false;
    inToken = false;
  };

  const flushSegment = (endIdx) => {
    flushToken();
    const raw = command.slice(segStart, endIdx).trim();
    if (tokens.length > 0 || raw.length > 0) {
      segments.push({ kind: 'command', raw, tokens });
    }
    tokens = [];
  };

  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i];
    const next = command[i + 1];

    if (quote === 'single') {
      if (ch === "'") {
        flushPiece();
        quote = 'none';
        pieceSingleQuoted = false;
      } else {
        pieceBuf += ch;
      }
      continue;
    }

    if (escaped) {
      pieceBuf += ch;
      escaped = false;
      continue;
    }

    if (ch === '\\') {
      inToken = true;
      escaped = true;
      continue;
    }

    if (quote === 'double') {
      if (ch === '"') {
        flushPiece();
        quote = 'none';
      } else if (ch === '$' && next === '(') {
        const endIdx = scanDollarCommandSub(command, i);
        if (endIdx < 0) return undefined;
        flushPiece();
        tokenHasCommandSub = true;
        currentPieces.push({ kind: 'cmdsub', inner: command.slice(i + 2, endIdx) });
        i = endIdx;
      } else if (ch === '`') {
        const endIdx = scanBacktickCommandSub(command, i);
        if (endIdx < 0) return undefined;
        flushPiece();
        tokenHasCommandSub = true;
        currentPieces.push({ kind: 'cmdsub', inner: command.slice(i + 1, endIdx) });
        i = endIdx;
      } else {
        pieceBuf += ch;
      }
      continue;
    }

    // quote === 'none'
    if (ch === '#' && !inToken && tokens.length === 0) {
      const nlIdx = command.indexOf('\n', i);
      if (nlIdx < 0) {
        segStart = command.length;
        break;
      }
      i = nlIdx;
      segStart = nlIdx + 1;
      continue;
    }

    if (ch === "'") {
      inToken = true;
      tokenQuoted = true;
      flushPiece();
      quote = 'single';
      pieceSingleQuoted = true;
      continue;
    }
    if (ch === '"') {
      inToken = true;
      tokenQuoted = true;
      flushPiece();
      quote = 'double';
      pieceSingleQuoted = false;
      continue;
    }
    if (ch === '$' && next === '(') {
      const endIdx = scanDollarCommandSub(command, i);
      if (endIdx < 0) return undefined;
      inToken = true;
      flushPiece();
      tokenHasCommandSub = true;
      currentPieces.push({ kind: 'cmdsub', inner: command.slice(i + 2, endIdx) });
      i = endIdx;
      continue;
    }
    if (ch === '`') {
      const endIdx = scanBacktickCommandSub(command, i);
      if (endIdx < 0) return undefined;
      inToken = true;
      flushPiece();
      tokenHasCommandSub = true;
      currentPieces.push({ kind: 'cmdsub', inner: command.slice(i + 1, endIdx) });
      i = endIdx;
      continue;
    }

    if (ch === '(') {
      flushSegment(i);
      subshellDepth += 1;
      segments.push({ kind: 'subshell_push', raw: '(', tokens: [] });
      segStart = i + 1;
      continue;
    }
    if (ch === ')') {
      if (subshellDepth <= 0) {
        return undefined;
      }
      flushSegment(i);
      subshellDepth -= 1;
      segments.push({ kind: 'subshell_pop', raw: ')', tokens: [] });
      segStart = i + 1;
      continue;
    }

    if ((ch === '&' && next === '&') || (ch === '|' && next === '|')) {
      flushSegment(i);
      i += 1;
      segStart = i + 1;
      continue;
    }
    if (ch === ';' || ch === '|' || ch === '\n') {
      flushSegment(i);
      segStart = i + 1;
      continue;
    }
    if (ch === '&' && next !== '>' && (i === 0 || command[i - 1] !== '>')) {
      flushSegment(i);
      segStart = i + 1;
      continue;
    }

    if (/\s/.test(ch)) {
      flushToken();
      continue;
    }

    if (ch === '{') {
      if (i === 0 || command[i - 1] !== '$') {
        const closeBrace = command.indexOf('}', i + 1);
        if (closeBrace > i && command.slice(i + 1, closeBrace).includes(',')) {
          tokenHasUnsafeBrace = true;
        }
      }
    }

    inToken = true;
    pieceSingleQuoted = false;
    pieceBuf += ch;
  }

  if (quote !== 'none' || escaped || subshellDepth !== 0) {
    return undefined;
  }
  flushSegment(command.length);
  return segments;
}

function isStandaloneRedirectionOp(text) {
  return /^(?:\d*(?:>>?|<<?)|&>>?)$/u.test(text);
}

function isAttachedRedirection(text) {
  return /^(?:\d*(?:>>?|<<?)|&>>?).+$/u.test(text);
}

function stripRedirectionTokens(tokens) {
  const out = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (!token.quoted) {
      if (isStandaloneRedirectionOp(token.plainText)) {
        i += 1;
        continue;
      }
      if (isAttachedRedirection(token.plainText)) {
        continue;
      }
    }
    out.push(token);
  }
  return out;
}

function posixDirname(resolvedPath) {
  if (resolvedPath.length === 0 || resolvedPath.includes('\0') || resolvedPath.includes('\n')) {
    return undefined;
  }
  if (resolvedPath.split('/').some((seg) => seg === '..')) {
    return undefined;
  }
  if (resolvedPath === SAFE_MKTEMP_SENTINEL) {
    return SAFE_TMPDIR_SENTINEL;
  }
  if (resolvedPath === SAFE_TMPDIR_SENTINEL) {
    return '/';
  }
  const stripped = resolvedPath.length > 1 ? resolvedPath.replace(/\/+$/u, '') : resolvedPath;
  if (stripped === SAFE_MKTEMP_SENTINEL) {
    return SAFE_TMPDIR_SENTINEL;
  }
  if (stripped === SAFE_TMPDIR_SENTINEL) {
    return '/';
  }
  if (stripped === '/') {
    return '/';
  }
  const lastSlash = stripped.lastIndexOf('/');
  if (lastSlash < 0) {
    return '.';
  }
  if (lastSlash === 0) {
    return '/';
  }
  return stripped.slice(0, lastSlash);
}

function isSafeTempRootOrSubdir(resolved) {
  if (
    resolved === '/tmp' ||
    resolved === '/tmp/' ||
    resolved === '/private/tmp' ||
    resolved === '/private/tmp/' ||
    resolved === '/var/tmp' ||
    resolved === '/var/tmp/' ||
    resolved === '/private/var/tmp' ||
    resolved === '/private/var/tmp/' ||
    resolved === SAFE_TMPDIR_SENTINEL ||
    resolved === `${SAFE_TMPDIR_SENTINEL}/`
  ) {
    return true;
  }
  return isSafeExpandedTempPath(resolved);
}

function evaluateSafeCommandSub(inner, envVars, depth = 0) {
  if (depth > 3) return undefined;
  const trimmed = inner.trim();
  if (trimmed.length === 0) return undefined;

  const segments = splitShellSegments(trimmed);
  if (segments === undefined || segments.length !== 1 || segments[0].kind !== 'command') {
    return undefined;
  }
  const tokens = stripRedirectionTokens(segments[0].tokens);
  if (tokens.length === 0) return undefined;

  const cmdToken = tokens[0];
  if (cmdToken.hasCommandSub || cmdToken.hasUnsafeBraceExpansion) return undefined;
  const cmdName = expandPieces(cmdToken.pieces, envVars, depth + 1) ?? cmdToken.plainText;
  const cmdBase = cmdName.split('/').pop() ?? cmdName;

  if (cmdBase === 'mktemp') {
    let hasTFlag = false;
    let explicitDir;
    const positionals = [];

    for (let i = 1; i < tokens.length; i += 1) {
      const tok = tokens[i];
      const val = resolveTokenValue(tok, envVars, depth + 1);
      if (val === undefined) return undefined;

      if (!tok.quoted && val === '--') {
        for (let j = i + 1; j < tokens.length; j += 1) {
          const p = resolveTokenValue(tokens[j], envVars, depth + 1);
          if (p === undefined) return undefined;
          positionals.push(p);
        }
        break;
      }

      if (!tok.quoted && val.startsWith('-') && val.length > 1) {
        if (val === '-d' || val === '-q' || val === '-u' || val === '--directory' || val === '--quiet' || val === '--dry-run') {
          continue;
        }
        if (val === '-t') {
          hasTFlag = true;
          if (i + 1 < tokens.length && !tokens[i + 1].plainText.startsWith('-')) {
            const prefix = resolveTokenValue(tokens[i + 1], envVars, depth + 1);
            if (prefix === undefined || prefix.includes('/') || prefix.includes('..')) {
              return undefined;
            }
            i += 1;
          }
          continue;
        }
        if (val === '-p' || val === '--tmpdir') {
          if (i + 1 >= tokens.length) return undefined;
          const dirVal = resolveTokenValue(tokens[i + 1], envVars, depth + 1);
          if (dirVal === undefined) return undefined;
          explicitDir = dirVal;
          i += 1;
          continue;
        }
        if (val.startsWith('--tmpdir=')) {
          explicitDir = val.slice('--tmpdir='.length);
          continue;
        }
        if (val.startsWith('--suffix=')) {
          const suf = val.slice('--suffix='.length);
          if (suf.includes('/') || suf.includes('..')) return undefined;
          continue;
        }
        if (val === '--suffix') {
          if (i + 1 >= tokens.length) return undefined;
          const suf = resolveTokenValue(tokens[i + 1], envVars, depth + 1);
          if (suf === undefined || suf.includes('/') || suf.includes('..')) return undefined;
          i += 1;
          continue;
        }
        if (!val.startsWith('--') && /^-[dqu]+t?$/u.test(val)) {
          if (val.endsWith('t')) {
            hasTFlag = true;
            if (i + 1 < tokens.length && !tokens[i + 1].plainText.startsWith('-')) {
              const prefix = resolveTokenValue(tokens[i + 1], envVars, depth + 1);
              if (prefix === undefined || prefix.includes('/') || prefix.includes('..')) {
                return undefined;
              }
              i += 1;
            }
          }
          continue;
        }
        return undefined;
      }

      positionals.push(val);
    }

    if (explicitDir !== undefined && !isSafeTempRootOrSubdir(explicitDir)) {
      return undefined;
    }
    if (positionals.length > 1) {
      return undefined;
    }
    if (positionals.length === 1) {
      const tpl = positionals[0];
      if (tpl.includes('/')) {
        if (!isSafeExpandedTempPath(tpl)) {
          return undefined;
        }
      } else {
        if (!hasTFlag && explicitDir === undefined) {
          return undefined;
        }
        if (tpl === '.' || tpl === '..' || tpl.includes('..')) {
          return undefined;
        }
      }
    }
    return SAFE_MKTEMP_SENTINEL;
  }

  if (cmdBase === 'dirname') {
    let argIdx = 1;
    if (tokens[argIdx] && !tokens[argIdx].quoted && tokens[argIdx].plainText === '--') {
      argIdx += 1;
    }
    if (tokens.length - argIdx !== 1) {
      return undefined;
    }
    const targetVal = resolveTokenValue(tokens[argIdx], envVars, depth + 1);
    if (targetVal === undefined) return undefined;
    return posixDirname(targetVal);
  }

  return undefined;
}

function expandPieces(pieces, envVars, depth = 0) {
  let out = '';
  for (const piece of pieces) {
    if (piece.kind === 'cmdsub') {
      const evaluated = evaluateSafeCommandSub(piece.inner, envVars, depth);
      if (evaluated === undefined) {
        return undefined;
      }
      out += evaluated;
      continue;
    }

    if (piece.singleQuoted) {
      out += piece.text;
      continue;
    }

    let failed = false;
    const replaced = piece.text.replace(
      /\$\{([A-Za-z_][A-Za-z0-9_]*)(%\/|%\/\*|:-?\/(?:private\/)?tmp\/?)?\}|\$([A-Za-z_][A-Za-z0-9_]*)/g,
      (_match, braced, modifier, bare) => {
        const name = braced ?? bare ?? '';
        let val;
        if (envVars.has(name)) {
          const bound = envVars.get(name);
          if (bound === UNSAFE_VAR_SENTINEL) {
            failed = true;
            return '';
          }
          val = bound;
        } else if (name === 'TMPDIR') {
          val = SAFE_TMPDIR_SENTINEL;
        } else {
          failed = true;
          return '';
        }

        if (modifier === '%/') {
          return val.replace(/\/+$/u, '');
        }
        if (modifier === '%/*') {
          const dir = posixDirname(val);
          if (dir === undefined) {
            failed = true;
            return '';
          }
          return dir;
        }
        if (modifier !== undefined && /^:-?\/(?:private\/)?tmp\/?$/u.test(modifier)) {
          return val.length > 0 ? val : SAFE_TMPDIR_SENTINEL;
        }
        return val;
      },
    );
    if (failed || replaced.includes('$')) {
      return undefined;
    }
    out += replaced;
  }
  return out;
}

function resolveTokenValue(token, envVars, depth = 0) {
  if (token.hasUnsafeBraceExpansion) {
    return undefined;
  }
  return expandPieces(token.pieces, envVars, depth);
}

/** 判断展开后的路径是否严格位于隔离临时子目录内（`/tmp/x`、`/var/tmp/x`、`/var/folders/a/b/T/x`、`$TMPDIR/x`、`mktemp`）。 */
function isSafeExpandedTempPath(resolved) {
  if (
    resolved.length === 0 ||
    resolved.includes('\0') ||
    resolved.includes('\n') ||
    resolved.startsWith('~') ||
    resolved.includes('$')
  ) {
    return false;
  }

  if (resolved === SAFE_MKTEMP_SENTINEL) {
    return true;
  }
  if (resolved.startsWith(`${SAFE_MKTEMP_SENTINEL}/`)) {
    const sub = resolved.slice(SAFE_MKTEMP_SENTINEL.length + 1).replace(/\/+$/u, '');
    if (sub.length === 0) return true;
    const segs = sub.split('/').filter((s) => s.length > 0);
    if (segs.some((s) => s === '.' || s === '..')) return false;
    return !/[*?\[]/.test(segs[0]);
  }

  let subPath;
  if (resolved.startsWith(`${SAFE_TMPDIR_SENTINEL}/`)) {
    subPath = resolved.slice(SAFE_TMPDIR_SENTINEL.length + 1);
  } else if (resolved.startsWith('/tmp/')) {
    subPath = resolved.slice('/tmp/'.length);
  } else if (resolved.startsWith('/private/tmp/')) {
    subPath = resolved.slice('/private/tmp/'.length);
  } else if (resolved.startsWith('/var/tmp/')) {
    subPath = resolved.slice('/var/tmp/'.length);
  } else if (resolved.startsWith('/private/var/tmp/')) {
    subPath = resolved.slice('/private/var/tmp/'.length);
  } else {
    const varFoldersMatch = /^\/(?:private\/)?var\/folders\/([^/]+)\/([^/]+)\/T\/(.+)$/u.exec(
      resolved,
    );
    if (varFoldersMatch && varFoldersMatch[1] !== '..' && varFoldersMatch[2] !== '..') {
      subPath = varFoldersMatch[3];
    }
  }

  if (subPath === undefined) {
    return false;
  }

  const trimmedSub = subPath.replace(/\/+$/u, '');
  if (trimmedSub.length === 0) {
    return false;
  }

  const segments = trimmedSub.split('/').filter((segment) => segment.length > 0);
  if (segments.length === 0) {
    return false;
  }
  if (segments.some((segment) => segment === '.' || segment === '..')) {
    return false;
  }
  if (/[*?\[]/.test(segments[0])) {
    return false;
  }
  return true;
}

function normalizePosixClean(raw) {
  const isAbs = raw.startsWith('/');
  const parts = raw.split('/').filter((p) => p.length > 0 && p !== '.');
  const stack = [];
  for (const p of parts) {
    if (p === '..') {
      if (stack.length > 0 && stack[stack.length - 1] !== '..') {
        stack.pop();
      } else if (!isAbs) {
        stack.push('..');
      }
    } else {
      stack.push(p);
    }
  }
  const joined = stack.join('/');
  return isAbs ? `/${joined}` : joined;
}

function isDangerousBaseCwd(cwdPath) {
  const norm = normalizePosixClean(cwdPath);
  if (!norm.startsWith('/') || norm === '/') return true;
  const segs = norm.split('/').filter((s) => s.length > 0);
  if (segs.length === 0) return true;
  if (segs.length === 1) return true;
  if (
    segs[0] === 'etc' ||
    segs[0] === 'usr' ||
    segs[0] === 'System' ||
    segs[0] === 'Library' ||
    segs[0] === 'Applications' ||
    segs[0] === 'bin' ||
    segs[0] === 'sbin' ||
    segs[0] === 'boot'
  ) {
    return true;
  }
  if ((segs[0] === 'Users' || segs[0] === 'home') && segs.length === 2) {
    return true;
  }
  if (
    (segs[0] === 'Users' || segs[0] === 'home') &&
    segs.length === 3 &&
    /^(?:Desktop|Documents|Downloads|Library|Pictures|Movies|Music|\.ssh|\.gnupg|\.aws|\.kube|\.config|\.claude|\.codex|\.pi|\.gemini|\.agentpulse)$/iu.test(
      segs[2],
    )
  ) {
    return true;
  }
  return false;
}

function isLikelySingleRegularFile(relPath) {
  if (/[*?\[]/.test(relPath)) return false;
  const segs = relPath.split('/').filter((s) => s.length > 0);
  if (segs.length === 0) return false;
  if (segs.some((s) => s === '.git' || s === '.' || s === '..')) return false;

  const base = segs[segs.length - 1];
  if (base.startsWith('.')) return false;
  if (SENSITIVE_FILE_NAME_RE.test(base)) return false;

  const dotIdx = base.lastIndexOf('.');
  if (dotIdx <= 0 || dotIdx === base.length - 1) return false;
  const ext = base.slice(dotIdx + 1);
  if (!/^[a-zA-Z][a-zA-Z0-9]{0,7}$/u.test(ext)) return false;

  const extLower = ext.toLowerCase();
  if (DIRECTORY_BUNDLE_EXTENSIONS.has(extLower) || SENSITIVE_FILE_EXTENSIONS.has(extLower)) {
    return false;
  }
  return true;
}

function isSafeBuildOrCacheRelPath(relPath) {
  if (/[*?\[]/.test(relPath)) return false;
  const segs = relPath.split('/').filter((s) => s.length > 0);
  if (segs.length === 0) return false;
  if (segs.some((s) => s === '.git' || s === '.' || s === '..')) return false;
  return segs.some((seg) => SAFE_BUILD_CACHE_DIRS.has(seg));
}

function isSafeRecursiveRmTarget(
  resolved,
  currentCwd,
  initialCwd,
  tempOnly,
  cwdExplicitlyChanged,
) {
  if (
    resolved.length === 0 ||
    resolved.includes('\0') ||
    resolved.includes('\n') ||
    resolved.startsWith('~') ||
    resolved.includes('$')
  ) {
    return false;
  }

  const rawSegs = resolved.split('/').filter((s) => s.length > 0);
  if (rawSegs.some((s) => s === '..')) {
    return false;
  }

  const cleanInitialCwd =
    initialCwd !== undefined && initialCwd.trim().length > 0
      ? normalizePosixClean(initialCwd.trim())
      : undefined;

  if (isSafeExpandedTempPath(resolved)) {
    if (
      !tempOnly &&
      resolved.startsWith('/') &&
      cleanInitialCwd !== undefined &&
      !isDangerousBaseCwd(cleanInitialCwd)
    ) {
      const normResolved = normalizePosixClean(resolved);
      if (normResolved === cleanInitialCwd || cleanInitialCwd.startsWith(`${normResolved}/`)) {
        return false;
      }
      if (normResolved.startsWith(`${cleanInitialCwd}/`)) {
        const innerRel = normResolved.slice(cleanInitialCwd.length + 1);
        return isSafeBuildOrCacheRelPath(innerRel) || isLikelySingleRegularFile(innerRel);
      }
    }
    return true;
  }

  if (tempOnly) {
    return false;
  }

  const trimmed = resolved.replace(/\/+$/u, '');
  if (
    trimmed.length === 0 ||
    trimmed === '/' ||
    trimmed === '.' ||
    trimmed === './' ||
    trimmed === '*' ||
    trimmed === '.*' ||
    trimmed === './*' ||
    trimmed === './.*'
  ) {
    return false;
  }
  if (rawSegs.some((s) => s === '.git')) {
    return false;
  }

  if (cwdExplicitlyChanged && !resolved.startsWith('/') && currentCwd !== undefined) {
    const joined = `${currentCwd.replace(/\/+$/u, '')}/${resolved.replace(/^(?:\.\/)+/u, '')}`;
    if (isSafeExpandedTempPath(joined)) {
      const insideInitialWorkspace =
        joined.startsWith('/') &&
        cleanInitialCwd !== undefined &&
        !isDangerousBaseCwd(cleanInitialCwd) &&
        (normalizePosixClean(joined) === cleanInitialCwd ||
          normalizePosixClean(joined).startsWith(`${cleanInitialCwd}/`));
      if (!insideInitialWorkspace) {
        return true;
      }
    }
  }

  const cleanCurrentCwd =
    currentCwd !== undefined && currentCwd.trim().length > 0
      ? normalizePosixClean(currentCwd.trim())
      : undefined;

  let relPath;

  if (resolved.startsWith('/')) {
    if (cleanInitialCwd === undefined || isDangerousBaseCwd(cleanInitialCwd)) {
      return false;
    }
    const normTarget = normalizePosixClean(resolved);
    if (!normTarget.startsWith(`${cleanInitialCwd}/`)) {
      return false;
    }
    relPath = normTarget.slice(cleanInitialCwd.length + 1);
  } else if (cleanCurrentCwd !== undefined) {
    if (isDangerousBaseCwd(cleanCurrentCwd)) {
      return false;
    }
    const normJoined = normalizePosixClean(`${cleanCurrentCwd}/${resolved}`);
    if (cleanInitialCwd !== undefined && !isDangerousBaseCwd(cleanInitialCwd)) {
      if (!normJoined.startsWith(`${cleanInitialCwd}/`)) {
        return false;
      }
      relPath = normJoined.slice(cleanInitialCwd.length + 1);
    } else {
      if (!normJoined.startsWith(`${cleanCurrentCwd}/`)) {
        return false;
      }
      relPath = normJoined.slice(cleanCurrentCwd.length + 1);
    }
  } else {
    const cleanedRel = resolved.replace(/^(?:\.\/)+/u, '').replace(/\/+$/u, '');
    if (cleanedRel.length === 0 || cleanedRel === '.') {
      return false;
    }
    const firstSeg = cleanedRel.split('/')[0] ?? '';
    if (SYSTEM_TOP_LEVEL_DIRS.has(firstSeg) && resolved.startsWith('/')) {
      return false;
    }
    relPath = cleanedRel;
  }

  if (relPath === undefined || relPath.length === 0 || relPath === '.') {
    return false;
  }

  return isSafeBuildOrCacheRelPath(relPath) || isLikelySingleRegularFile(relPath);
}

function parseAssignmentToken(token, envVars) {
  if (token.pieces.length === 0) return undefined;
  const first = token.pieces[0];
  if (first.kind !== 'text' || first.singleQuoted) return undefined;
  const eqIdx = first.text.indexOf('=');
  if (eqIdx <= 0) return undefined;
  const name = first.text.slice(0, eqIdx);
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/u.test(name)) return undefined;

  if (token.hasUnsafeBraceExpansion) {
    return { name, value: UNSAFE_VAR_SENTINEL };
  }
  const valuePieces = [
    ...(eqIdx + 1 < first.text.length
      ? [{ kind: 'text', text: first.text.slice(eqIdx + 1), singleQuoted: false }]
      : []),
    ...token.pieces.slice(1),
  ];
  const expanded = expandPieces(valuePieces, envVars);
  return { name, value: expanded ?? UNSAFE_VAR_SENTINEL };
}

const HEREDOC_OP_PATTERN =
  /<<(-?)\s*(?:'([A-Za-z_][A-Za-z0-9_-]*)'|"([A-Za-z_][A-Za-z0-9_-]*)"|\\([A-Za-z_][A-Za-z0-9_-]*)|([A-Za-z_][A-Za-z0-9_-]*))/gu;

function stripSafeHeredocBodies(command) {
  if (!command.includes('<<')) {
    return command;
  }
  const lines = command.split('\n');
  const kept = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    const pending = [];
    HEREDOC_OP_PATTERN.lastIndex = 0;
    let match;
    while ((match = HEREDOC_OP_PATTERN.exec(line)) !== null) {
      if (line[match.index + 2] === '<') continue;
      const quotedDelim = match[2] ?? match[3] ?? match[4];
      const unquotedDelim = match[5];
      const delim = quotedDelim ?? unquotedDelim;
      if (delim) {
        pending.push({
          stripTabs: match[1] === '-',
          delim,
          unquoted: unquotedDelim !== undefined,
        });
      }
    }
    if (pending.length === 0) {
      kept.push(line);
      i += 1;
      continue;
    }
    kept.push(
      line.replace(HEREDOC_OP_PATTERN, (full, _s, _q1, _q2, _q3, _u, offset) =>
        line[offset + 2] === '<' ? full : ' ',
      ),
    );
    i += 1;
    for (const spec of pending) {
      let closed = false;
      const bodyLines = [];
      while (i < lines.length) {
        const candidate = lines[i];
        const normalized = spec.stripTabs ? candidate.replace(/^\t+/u, '') : candidate;
        i += 1;
        if (normalized === spec.delim) {
          closed = true;
          break;
        }
        bodyLines.push(candidate);
      }
      if (!closed) {
        return undefined;
      }
      const body = bodyLines.join('\n');
      if (
        RECURSIVE_RM_PATTERN.test(body) ||
        NON_RM_DANGEROUS_PATTERNS.some((pattern) => pattern.test(body))
      ) {
        return undefined;
      }
      if (spec.unquoted && (body.includes('$(') || body.includes('`'))) {
        return undefined;
      }
    }
  }
  return kept.join('\n');
}

function hasPiDestructiveGitRestore(scanSurface) {
  const hit = extractPiGitWorktreeRestorePaths(scanSurface);
  return hit !== undefined && hit.kind === 'restore';
}

function evaluateRecursiveRmSegments(
  command,
  initialCwd,
  tempOnly,
  inheritedEnv,
  inheritedCwd,
  depth = 0,
  inheritedCwdChanged = false,
) {
  if (depth > 2) return { ok: false, foundRecursiveRm: false };
  const trimmed = command.trim();
  if (trimmed.length === 0) return { ok: false, foundRecursiveRm: false };
  if (
    NON_RM_DANGEROUS_PATTERNS.some((pattern) => pattern.test(trimmed)) ||
    hasPiDestructiveGitRestore(trimmed)
  ) {
    return { ok: false, foundRecursiveRm: false };
  }
  if (!RECURSIVE_RM_PATTERN.test(trimmed)) {
    return { ok: false, foundRecursiveRm: false };
  }

  const sanitized = stripSafeHeredocBodies(trimmed);
  if (sanitized === undefined) {
    return { ok: false, foundRecursiveRm: false };
  }
  const segments = splitShellSegments(sanitized);
  if (segments === undefined || segments.length === 0) {
    return { ok: false, foundRecursiveRm: false };
  }

  const scopeStack = [
    {
      envVars: new Map(inheritedEnv),
      currentCwd: inheritedCwd ?? initialCwd,
      cwdExplicitlyChanged: inheritedCwdChanged,
    },
  ];
  let foundRecursiveRm = false;

  for (const segment of segments) {
    const scope = scopeStack[scopeStack.length - 1];

    if (segment.kind === 'subshell_push') {
      scopeStack.push({
        envVars: new Map(scope.envVars),
        currentCwd: scope.currentCwd,
        cwdExplicitlyChanged: scope.cwdExplicitlyChanged,
      });
      continue;
    }
    if (segment.kind === 'subshell_pop') {
      if (scopeStack.length <= 1) {
        return { ok: false, foundRecursiveRm };
      }
      scopeStack.pop();
      continue;
    }

    const tokens = stripRedirectionTokens(segment.tokens);
    if (tokens.length === 0) continue;

    let idx = 0;
    while (idx < tokens.length) {
      const tok = tokens[idx];
      if (!tok.quoted && SHELL_CONTROL_PREFIXES.has(tok.plainText)) {
        idx += 1;
        continue;
      }
      const assignment = parseAssignmentToken(tok, scope.envVars);
      if (assignment === undefined) break;
      scope.envVars.set(assignment.name, assignment.value);
      idx += 1;
    }

    if (idx >= tokens.length) {
      continue;
    }

    if (
      !tokens[idx].quoted &&
      (tokens[idx].plainText === 'command' || tokens[idx].plainText === 'builtin')
    ) {
      idx += 1;
      while (idx < tokens.length && !tokens[idx].quoted && tokens[idx].plainText === '-p') {
        idx += 1;
      }
      if (idx >= tokens.length) continue;
    }

    const cmdToken = tokens[idx];
    if (cmdToken.hasCommandSub) return { ok: false, foundRecursiveRm };
    const cmdName = resolveTokenValue(cmdToken, scope.envVars) ?? cmdToken.plainText;
    const cmdBase = cmdName.split('/').pop() ?? cmdName;

    if (cmdBase === 'export' || cmdBase === 'local' || cmdBase === 'readonly') {
      for (let j = idx + 1; j < tokens.length; j += 1) {
        const assignment = parseAssignmentToken(tokens[j], scope.envVars);
        if (assignment !== undefined) {
          scope.envVars.set(assignment.name, assignment.value);
        } else if (/^[A-Za-z_][A-Za-z0-9_]*$/u.test(tokens[j].plainText)) {
          continue;
        } else if (!tokens[j].quoted && tokens[j].plainText.startsWith('-')) {
          continue;
        } else {
          return { ok: false, foundRecursiveRm };
        }
      }
      continue;
    }

    if (cmdBase === 'cd') {
      scope.cwdExplicitlyChanged = true;
      let argIdx = idx + 1;
      while (
        argIdx < tokens.length &&
        !tokens[argIdx].quoted &&
        (tokens[argIdx].plainText === '-P' ||
          tokens[argIdx].plainText === '-L' ||
          tokens[argIdx].plainText === '--')
      ) {
        argIdx += 1;
      }
      if (argIdx >= tokens.length) {
        scope.currentCwd = '/';
      } else {
        const cdVal = resolveTokenValue(tokens[argIdx], scope.envVars);
        if (cdVal === undefined || cdVal === '-' || cdVal.startsWith('~')) {
          scope.currentCwd = '/';
        } else if (
          cdVal.startsWith('/') ||
          cdVal.startsWith(SAFE_TMPDIR_SENTINEL) ||
          cdVal.startsWith(SAFE_MKTEMP_SENTINEL)
        ) {
          scope.currentCwd = cdVal;
        } else if (scope.currentCwd !== undefined && scope.currentCwd.startsWith('/')) {
          scope.currentCwd = normalizePosixClean(`${scope.currentCwd}/${cdVal}`);
        } else {
          scope.currentCwd = undefined;
        }
      }
      continue;
    }

    if (cmdBase === 'trap' && idx + 1 < tokens.length) {
      let actionIdx = idx + 1;
      if (!tokens[actionIdx].quoted && tokens[actionIdx].plainText === '--') {
        actionIdx += 1;
      }
      const actionTok = tokens[actionIdx];
      if (actionTok !== undefined && RECURSIVE_RM_PATTERN.test(actionTok.plainText)) {
        const trapBody = actionTok.plainText;
        const trapResult = evaluateRecursiveRmSegments(
          trapBody,
          initialCwd,
          tempOnly,
          scope.envVars,
          scope.currentCwd,
          depth + 1,
          scope.cwdExplicitlyChanged,
        );
        if (!trapResult.ok || !trapResult.foundRecursiveRm) {
          return { ok: false, foundRecursiveRm };
        }
        foundRecursiveRm = true;
        continue;
      }
    }

    if (cmdBase !== 'rm') {
      if (RECURSIVE_RM_PATTERN.test(segment.raw)) {
        return { ok: false, foundRecursiveRm };
      }
      continue;
    }

    let isRecursive = false;
    let afterDoubleDash = false;
    const targets = [];

    for (let j = idx + 1; j < tokens.length; j += 1) {
      const arg = tokens[j];
      if (!afterDoubleDash && !arg.quoted && arg.plainText === '--') {
        afterDoubleDash = true;
        continue;
      }
      if (!afterDoubleDash && !arg.quoted && arg.plainText.startsWith('-') && arg.plainText.length > 1) {
        if (arg.plainText === '--recursive') {
          isRecursive = true;
        } else if (!arg.plainText.startsWith('--') && /[rR]/.test(arg.plainText.slice(1))) {
          isRecursive = true;
        }
        continue;
      }
      targets.push(arg);
    }

    if (!isRecursive) {
      continue;
    }
    if (targets.length === 0) {
      return { ok: false, foundRecursiveRm };
    }

    foundRecursiveRm = true;
    for (const target of targets) {
      const resolved = resolveTokenValue(target, scope.envVars);
      if (
        resolved === undefined ||
        !isSafeRecursiveRmTarget(
          resolved,
          scope.currentCwd,
          initialCwd,
          tempOnly,
          scope.cwdExplicitlyChanged,
        )
      ) {
        return { ok: false, foundRecursiveRm };
      }
    }
  }

  return { ok: foundRecursiveRm, foundRecursiveRm };
}

export function isSafeTempCleanupCommand(command) {
  if (typeof command !== 'string') return false;
  return evaluateRecursiveRmSegments(command, undefined, true).ok;
}

export function isSafeRecursiveRmCommand(command, cwd) {
  if (typeof command !== 'string') return false;
  return evaluateRecursiveRmSegments(command, cwd, false).ok;
}

/**
 * 高危命令模式（与 AGY hook 侧同一套语义）。
 * 刻意避开 `npm test` / `git status` / `hc run` 这类日常命令。
 */
const DANGEROUS_PATTERNS = [
  RECURSIVE_RM_PATTERN,
  ...NON_RM_DANGEROUS_PATTERNS,
];

export const GIT_PUSH_RELEASE_RULE_LABEL = '内置推送与发版门禁';

const MERGE_MASTER_PATTERNS = [
  /\bgit(?:\s+-C\s+\S+)?\s+push\b[^\n]*\s+(?!\+?(?:refs\/heads\/)?(?:master|main):)\+?[^\s:]+:(?:refs\/heads\/|origin\/)?(?:master|main)(?:\s|[;&|]|$)/,
  /\bgit(?:\s+-C\s+\S+)?\s+merge\s+(?:-[msSX]\s+(?:"[^"]*"|'[^']*'|[^"'\s]\S*)\s+|-(?:(?![msSX]\s)[a-zA-Z]|-[a-zA-Z0-9-]+)(?:=[^\s]+)?\s+)*(?!--(?:abort|continue|quit)\b)(?!(?:(?:origin|upstream)\/)?(?:master|main)(?:\s|[;&|]|$))(?!-)(?:[^\s;&|]+)/,
  /\b(?:gh\s+pr|glab\s+mr)\s+merge\b/,
];

const GIT_PUSH_PATTERN = /\bgit(?:\s+-C\s+\S+)?\s+push\b/;

const RELEASE_DEPLOY_PATTERN =
  /\b(?:npm\s+publish|pnpm\s+publish|yarn\s+publish|mcak\s+release|vercel\s+--prod|kubectl\s+(?:apply|delete)\b|terraform\s+(?:apply|destroy)\b)/;

/** 纯函数：判断 bash 命令是否命中内置推送与发版门禁（合入 master / PR 合并、git push、发版或线上变更）。 */
export function matchGitPushOrReleaseCommand(command) {
  if (typeof command !== 'string') return undefined;
  const trimmed = command.trim();
  if (trimmed.length === 0) return undefined;
  const scanSurface = buildPiCommandGuardScanSurface(trimmed);
  if (scanSurface.length === 0) return undefined;
  if (MERGE_MASTER_PATTERNS.some((pattern) => pattern.test(scanSurface))) {
    const isDirectMasterOrPrMerge =
      MERGE_MASTER_PATTERNS[0].test(scanSurface) ||
      MERGE_MASTER_PATTERNS[2].test(scanSurface);
    return {
      kind: 'merge_master',
      reason: isDirectMasterOrPrMerge
        ? '非主干合入 master / PR 合并前需人工确认'
        : '执行分支合并前需人工确认',
    };
  }
  if (GIT_PUSH_PATTERN.test(scanSurface)) {
    return {
      kind: 'git_push',
      reason: '推送代码到远程仓库前需人工确认',
    };
  }
  if (RELEASE_DEPLOY_PATTERN.test(scanSurface)) {
    return {
      kind: 'release_deploy',
      reason: '触发发版、发布或线上变更前需人工确认',
    };
  }
  return undefined;
}

/** 纯函数：判断 bash 命令是否需要灵动岛里的阻塞式确认（自动豁免安全临时目录 / 本地构建缓存 / 工作区单文件清理）。 */
export function isDangerousBashCommand(command, cwd) {
  if (typeof command !== 'string') return false;
  const trimmed = command.trim();
  if (trimmed.length === 0) return false;
  const scanSurface = buildPiCommandGuardScanSurface(trimmed);
  if (scanSurface.length === 0) return false;
  if (
    !DANGEROUS_PATTERNS.some((pattern) => pattern.test(scanSurface)) &&
    !hasPiDestructiveGitRestore(scanSurface)
  ) {
    return false;
  }
  if (isSafeRecursiveRmCommand(trimmed, cwd)) {
    return false;
  }
  return true;
}

function asPlainObject(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : undefined;
}

function nonEmptyTrimmed(value) {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function pickFirstString(obj, keys) {
  if (!obj) return undefined;
  for (const key of keys) {
    const val = nonEmptyTrimmed(obj[key]);
    if (val !== undefined) return val;
  }
  return undefined;
}

/**
 * 纯函数：从 `<active_agent name="..."/>` 标签提取 pi-subagents 子代理类型名称。
 */
export function extractPiSubagentType(systemPrompt) {
  if (typeof systemPrompt !== 'string') return undefined;
  const match = /<active_agent\s+name="([^"<>]{1,80})"\s*\/>/.exec(systemPrompt);
  if (!match?.[1]) return undefined;
  const decoded = match[1]
    .replace(/&quot;/g, '"')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&')
    .trim();
  return decoded.length > 0 ? decoded : undefined;
}

function normalizeAskOption(raw) {
  if (typeof raw === 'string') return nonEmptyTrimmed(raw);
  const obj = asPlainObject(raw);
  if (!obj) return undefined;
  return pickFirstString(obj, ['label', 'text', 'title', 'value', 'name', 'id']);
}

/**
 * 纯函数：将 Pi `ask` / `ask_question` 入参规范化为 `InteractionQuestionItem[]`。
 * 兼容单题对象（`{ question, options, multi }`）与多题数组（`{ questions: [...] }`）。
 */
export function parsePiAskQuestions(input) {
  const args = asPlainObject(input);
  if (!args) return [];

  let list;
  const rawList = args.questions ?? args.items ?? args.prompts;
  if (Array.isArray(rawList)) {
    list = rawList;
  } else if (asPlainObject(rawList)) {
    list = [rawList];
  } else if (asPlainObject(args.question)) {
    list = [args.question];
  } else if (
    typeof args.question === 'string' ||
    typeof args.prompt === 'string' ||
    typeof args.title === 'string' ||
    typeof args.text === 'string'
  ) {
    list = [args];
  } else if (typeof rawList === 'string') {
    list = [rawList];
  } else {
    return [];
  }

  const questions = [];
  for (const item of list) {
    if (typeof item === 'string') {
      const text = nonEmptyTrimmed(item);
      if (text !== undefined) {
        questions.push({ question: text, options: [], isMultiSelect: false });
      }
      continue;
    }
    const obj = asPlainObject(item);
    if (!obj) continue;
    const text = pickFirstString(obj, ['question', 'text', 'title', 'prompt', 'header']);
    if (text === undefined) continue;

    const rawOptions = obj.options ?? obj.choices ?? obj.items ?? obj.answers;
    const options = [];
    if (Array.isArray(rawOptions)) {
      for (const opt of rawOptions) {
        const label = normalizeAskOption(opt);
        if (label !== undefined) options.push(label);
      }
    }

    const isMultiSelect =
      obj.isMultiSelect === true ||
      obj.is_multi_select === true ||
      obj.multiSelect === true ||
      obj.multi === true ||
      obj.multiple === true;

    questions.push({ question: text, options, isMultiSelect });
  }
  return questions;
}

/**
 * 判断灵动岛回传的 `answers` 是否包含至少一条实质作答（选项或自定义文本）。
 * 全部跳过或空答案返回 false，调用方据此优雅退回原生 Pi TUI。
 */
export function hasEffectivePiAskAnswers(answers) {
  if (!Array.isArray(answers) || answers.length === 0) return false;
  return answers.some((answer) => {
    if (!answer || typeof answer !== 'object') return false;
    const hasSelected =
      Array.isArray(answer.selectedOptions) &&
      answer.selectedOptions.some((opt) => typeof opt === 'string' && opt.trim().length > 0);
    const hasCustom = typeof answer.customText === 'string' && answer.customText.trim().length > 0;
    return hasSelected || hasCustom;
  });
}

/**
 * 纯函数：把灵动岛回答格式化为回灌给 Pi 模型的 `block.reason`。
 */
export function formatPiAskAnswerReason(questions, answers) {
  const byIndex = new Map();
  for (const answer of answers ?? []) {
    if (typeof answer?.questionIndex !== 'number') continue;
    if (!byIndex.has(answer.questionIndex)) {
      byIndex.set(answer.questionIndex, answer);
    }
  }

  const lines = (questions ?? []).map((q, index) => {
    const answer = byIndex.get(index);
    const selected = Array.isArray(answer?.selectedOptions)
      ? answer.selectedOptions
          .map((opt) => (typeof opt === 'string' ? opt.trim() : ''))
          .filter((opt) => opt.length > 0)
      : [];
    const customText = typeof answer?.customText === 'string' ? answer.customText.trim() : '';

    let answerText;
    if (selected.length > 0 && customText.length > 0) {
      answerText = `${selected.join(', ')} (${customText})`;
    } else if (selected.length > 0) {
      answerText = selected.join(', ');
    } else if (customText.length > 0) {
      answerText = customText;
    } else if (answer?.skipped === true) {
      answerText = '(skipped)';
    } else {
      answerText = '(no answer)';
    }

    const qId = nonEmptyTrimmed(q?.id);
    const qText = nonEmptyTrimmed(q?.question) ?? `Question ${index + 1}`;
    const prefix = qId !== undefined ? qId : `${index + 1}. ${qText}`;
    return `${prefix}: ${answerText}`;
  });

  return `User already answered via Vigil notch. Do NOT ask again. Their answers:\n${lines.join('\n')}`;
}

function resolveVigilRoot(options) {
  const explicitRoot = nonEmptyTrimmed(options?.vigilRoot);
  if (explicitRoot !== undefined) return explicitRoot;
  const envSource =
    options?.env ?? (options?.homeDir === undefined ? process.env : undefined);
  const fromEnv = nonEmptyTrimmed(envSource?.VIGIL_HOME);
  if (fromEnv !== undefined) return fromEnv;
  const home = nonEmptyTrimmed(options?.homeDir) ?? homedir();
  return join(home, '.vigil');
}

export function resolveCanonicalProjectRootSync(cwd) {
  const trimmed = typeof cwd === 'string' ? cwd.trim() : '';
  const target = trimmed.length > 0 ? trimmed : cwd;
  let canonical;
  try {
    canonical = realpathSync(target);
  } catch {
    canonical = resolve(target);
  }
  canonical = canonical.replace(/[\\/]+$/u, '') || canonical;

  let dir = canonical;
  while (true) {
    if (existsSync(join(dir, '.git'))) {
      return dir;
    }
    const parent = dirname(dir);
    if (parent === dir) {
      return canonical;
    }
    dir = parent;
  }
}

function stripPiTrailingSlashes(target) {
  const stripped = target.replace(/[\\/]+$/u, '');
  return stripped.length > 0 ? stripped : '/';
}

function piExcludeProjectList(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (const item of raw) {
    const str = nonEmptyTrimmed(item);
    if (str === undefined) continue;
    const normalized = stripPiTrailingSlashes(str);
    if (!out.includes(normalized)) {
      out.push(normalized);
    }
  }
  return out;
}

function normalizePiExcludePathSync(rawPath, homeDir) {
  const trimmed = nonEmptyTrimmed(rawPath);
  if (trimmed === undefined) return '';
  const resolvedHome = nonEmptyTrimmed(homeDir) ?? homedir();
  let expanded = trimmed;
  if (trimmed === '~') {
    expanded = resolvedHome;
  } else if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
    expanded = join(resolvedHome, trimmed.slice(2));
  }
  const abs = resolve(expanded);
  let canonical;
  try {
    canonical = realpathSync(abs);
  } catch {
    canonical = abs;
  }
  return stripPiTrailingSlashes(canonical);
}

function resolvePiProjectMatchPathsSync(cwd) {
  const trimmed = nonEmptyTrimmed(cwd);
  if (trimmed === undefined) return [];
  const normalizedCwd = normalizePiExcludePathSync(trimmed);
  const canonicalRoot = stripPiTrailingSlashes(resolveCanonicalProjectRootSync(trimmed));
  let mainRepoRoot = '';

  const dotGitPath = join(canonicalRoot, '.git');
  try {
    const info = statSync(dotGitPath);
    if (info.isFile()) {
      const raw = readFileSync(dotGitPath, 'utf8');
      const match = /^gitdir:\s*(.+)$/mu.exec(raw);
      const rawGitDir = match?.[1]?.trim();
      if (rawGitDir !== undefined && rawGitDir.length > 0) {
        const resolvedGitDir = isAbsolute(rawGitDir)
          ? resolve(rawGitDir)
          : resolve(canonicalRoot, rawGitDir);
        const commondirPath = join(resolvedGitDir, 'commondir');
        if (existsSync(commondirPath)) {
          const commonRel = readFileSync(commondirPath, 'utf8').trim();
          if (commonRel.length > 0) {
            const resolvedCommon = isAbsolute(commonRel)
              ? resolve(commonRel)
              : resolve(resolvedGitDir, commonRel);
            let canonicalCommon;
            try {
              canonicalCommon = realpathSync(resolvedCommon);
            } catch {
              canonicalCommon = resolvedCommon;
            }
            if (basename(canonicalCommon) === '.git') {
              const parentDir = dirname(canonicalCommon);
              let canonicalMain;
              try {
                canonicalMain = realpathSync(parentDir);
              } catch {
                canonicalMain = parentDir;
              }
              mainRepoRoot = stripPiTrailingSlashes(canonicalMain);
            }
          }
        }
      }
    }
  } catch {
    // Fail-safe: ignore unreadable worktree metadata.
  }

  const out = [];
  for (const candidate of [canonicalRoot, mainRepoRoot, normalizedCwd]) {
    if (candidate.length > 0 && !out.includes(candidate)) {
      out.push(candidate);
    }
  }
  return out;
}

function isPiProjectExcludedSync(excludeProjects, projectPaths, homeDir) {
  if (!Array.isArray(excludeProjects) || excludeProjects.length === 0 || !Array.isArray(projectPaths) || projectPaths.length === 0) {
    return false;
  }
  for (const rawEntry of excludeProjects) {
    const excluded = normalizePiExcludePathSync(rawEntry, homeDir);
    if (excluded.length === 0) continue;
    const prefix = excluded.endsWith(pathSep) ? excluded : `${excluded}${pathSep}`;
    for (const rawCandidate of projectPaths) {
      const trimmedCandidate = nonEmptyTrimmed(rawCandidate);
      if (trimmedCandidate === undefined) continue;
      const normCandidate = stripPiTrailingSlashes(trimmedCandidate);
      if (normCandidate === excluded || normCandidate.startsWith(prefix)) {
        return true;
      }
    }
  }
  return false;
}

export function computeVigilProjectSlug(repoRoot) {
  const canonical = resolveCanonicalProjectRootSync(repoRoot);

  const cleaned = basename(canonical)
    .toLowerCase()
    .replace(/[^a-z0-9-]+/gu, '-')
    .replace(/-{2,}/gu, '-')
    .replace(/^-+|-+$/gu, '')
    .slice(0, 32)
    .replace(/-+$/gu, '');
  const base = cleaned.length > 0 ? cleaned : 'project';
  const hash8 = createHash('sha1').update(canonical).digest('hex').slice(0, 8);
  return `${base}-${hash8}`;
}

function readCommandGuardFileSync(rulesPath, originScope) {
  try {
    const info = statSync(rulesPath);
    if (!info.isFile() || info.size > MAX_POLICY_FILE_BYTES) return [];
    const parsed = JSON.parse(readFileSync(rulesPath, 'utf8'));
    const root = asPlainObject(parsed);
    if (!root || !Array.isArray(root.commandGuards)) return [];

    const rules = [];
    for (const item of root.commandGuards) {
      const obj = asPlainObject(item);
      if (!obj) continue;
      const id = nonEmptyTrimmed(obj.id);
      const pattern = nonEmptyTrimmed(obj.pattern);
      const reason = nonEmptyTrimmed(obj.reason);
      const action = obj.action === 'deny' || obj.action === 'confirm' ? obj.action : undefined;
      if (id === undefined || pattern === undefined || reason === undefined || action === undefined) {
        continue;
      }
      try {
        new RegExp(pattern, 'u');
      } catch {
        continue;
      }
      const excludeProjects = piExcludeProjectList(obj.excludeProjects);
      const assetId = nonEmptyTrimmed(obj.assetId);
      rules.push({
        id,
        pattern,
        action,
        reason,
        ...(excludeProjects.length > 0 ? { excludeProjects } : {}),
        enabled: obj.enabled !== false,
        ...(assetId === undefined ? {} : { assetId }),
        ...(originScope === undefined ? {} : { originScope }),
      });
    }
    return rules;
  } catch {
    return [];
  }
}

export function formatCommandGuardReason(rule, kind) {
  const scopeLabel =
    rule?.originScope === 'global'
      ? '全局'
      : rule?.originScope === 'private_project'
        ? '项目'
        : '仓库';
  const actionLabel = kind === 'deny' ? '红线拦截' : '门禁';
  return `【${scopeLabel}${actionLabel} · ${rule.id}】${rule.reason}`;
}

const PI_COMMAND_ACTION_RANK = {
  allow: 0,
  warn: 1,
  confirm: 2,
  deny: 3,
};

const PI_CODE_SEVERITY_RANK = {
  amber: 1,
  red: 2,
};

/**
 * 3 层策略安全合并：
 *   1. Global -> Private Project 允许用户私域覆写/禁用（allowDowngrade: true）
 *   2. Merged Private -> Repo 强制 `allowDowngrade: false`：
 *      若上层已启用（enabled !== false），仓库层同 id 不得设 enabled: false，
 *      也不得降低 action（deny > confirm > warn > allow）或 severity（red > amber）。
 */
export function mergePiRulesLayers(globalRules, privateRules, repoRules, kind) {
  const byId = new Map();
  for (const rule of globalRules ?? []) {
    byId.set(rule.id, rule);
  }
  for (const rule of privateRules ?? []) {
    byId.set(rule.id, rule);
  }
  const getRank =
    kind === 'commandGuards'
      ? (rule) => PI_COMMAND_ACTION_RANK[rule?.action] ?? 0
      : (rule) => PI_CODE_SEVERITY_RANK[rule?.severity === 'amber' ? 'amber' : 'red'] ?? 0;

  for (const rule of repoRules ?? []) {
    const existing = byId.get(rule.id);
    if (existing !== undefined && existing.enabled !== false) {
      if (rule.enabled === false) {
        continue;
      }
      if (getRank(rule) < getRank(existing)) {
        continue;
      }
    }
    byId.set(rule.id, rule);
  }
  return [...byId.values()].filter((rule) => rule.enabled !== false);
}

/**
 * 轻量读取 3 层合并的 `commandGuards`（纯 node:fs，零外部依赖）。
 * 优先级：
 *   1. Global (`~/.agentpulse/rules.json`)
 *   2. Private Project (`~/.vigil/projects/<slug>/rules.json`)
 *   3. Repo (`<canonicalRepoRoot>/.agentpulse/rules.json`, allowDowngrade: false)
 * 文件不存在、体积超限、JSON 损坏或正则非法均静默忽略。
 */
export function loadRepoCommandGuardsSync(cwd, options) {
  const home = nonEmptyTrimmed(options?.homeDir) ?? homedir();
  const globalPath = nonEmptyTrimmed(options?.globalPolicyPath) ?? join(home, '.agentpulse', 'rules.json');
  const trimmedCwd = nonEmptyTrimmed(cwd);

  const rawGlobalRules = readCommandGuardFileSync(globalPath, 'global');
  let globalRules = rawGlobalRules;
  let privateRules = [];
  let repoRules = [];
  if (trimmedCwd !== undefined) {
    const projectPaths = resolvePiProjectMatchPathsSync(trimmedCwd);
    globalRules = rawGlobalRules.filter(
      (rule) => !isPiProjectExcludedSync(rule.excludeProjects, projectPaths, home),
    );
    const canonicalRoot = resolveCanonicalProjectRootSync(trimmedCwd);
    const slug = computeVigilProjectSlug(canonicalRoot);
    const privatePath = join(resolveVigilRoot(options), 'projects', slug, 'rules.json');
    const repoPath = join(canonicalRoot, '.agentpulse', 'rules.json');
    privateRules = readCommandGuardFileSync(privatePath, 'private_project');
    repoRules = readCommandGuardFileSync(repoPath, 'repo');
  }

  return mergePiRulesLayers(globalRules, privateRules, repoRules, 'commandGuards');
}

function isValidPiRegex(pattern) {
  try {
    if (typeof pattern !== 'string' || pattern.trim().length === 0) return false;
    new RegExp(pattern, 'u');
    return true;
  } catch {
    return false;
  }
}

function nonEmptyStringList(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (const item of raw) {
    const str = nonEmptyTrimmed(item);
    if (str !== undefined && !out.includes(str)) {
      out.push(str);
    }
  }
  return out;
}

function readCodeRuleFileSync(rulesPath) {
  try {
    const info = statSync(rulesPath);
    if (!info.isFile() || info.size > MAX_POLICY_FILE_BYTES) return [];
    const parsed = JSON.parse(readFileSync(rulesPath, 'utf8'));
    const root = asPlainObject(parsed);
    if (!root || !Array.isArray(root.codeRules)) return [];

    const rules = [];
    for (const item of root.codeRules) {
      const obj = asPlainObject(item);
      if (!obj) continue;
      const id = nonEmptyTrimmed(obj.id);
      const files = nonEmptyStringList(obj.files);
      const reason = nonEmptyTrimmed(obj.reason);
      const protectPath = obj.protectPath === true;
      const forbidPattern = nonEmptyTrimmed(obj.forbidPattern);
      if (id === undefined || files.length === 0 || reason === undefined) continue;
      if (!protectPath && (forbidPattern === undefined || !isValidPiRegex(forbidPattern))) continue;
      if (forbidPattern !== undefined && !isValidPiRegex(forbidPattern)) continue;

      const exclude = nonEmptyStringList(obj.exclude);
      const excludeProjects = piExcludeProjectList(obj.excludeProjects);
      const fixHint = nonEmptyTrimmed(obj.fixHint);
      const assetId = nonEmptyTrimmed(obj.assetId);
      rules.push({
        id,
        files,
        ...(exclude.length > 0 ? { exclude } : {}),
        ...(excludeProjects.length > 0 ? { excludeProjects } : {}),
        ...(forbidPattern === undefined ? {} : { forbidPattern }),
        ...(protectPath ? { protectPath: true } : {}),
        ...(typeof obj.ignoreCommentLines === 'boolean'
          ? { ignoreCommentLines: obj.ignoreCommentLines }
          : {}),
        severity: obj.severity === 'amber' ? 'amber' : 'red',
        reason,
        ...(fixHint === undefined ? {} : { fixHint }),
        ...(assetId === undefined ? {} : { assetId }),
        enabled: obj.enabled !== false,
      });
    }
    return rules;
  } catch {
    return [];
  }
}

/**
 * 轻量读取 3 层合并的 `codeRules`（纯 node:fs，零外部依赖）。
 * 优先级：Global (~/.agentpulse/rules.json) -> Private Project (~/.vigil/projects/<slug>/rules.json) -> Repo (<canonicalRepoRoot>/.agentpulse/rules.json, allowDowngrade: false)
 */
export function loadRepoCodeRulesSync(cwd, options) {
  const home = nonEmptyTrimmed(options?.homeDir) ?? homedir();
  const globalPath = nonEmptyTrimmed(options?.globalPolicyPath) ?? join(home, '.agentpulse', 'rules.json');
  const trimmedCwd = nonEmptyTrimmed(cwd);

  const rawGlobalRules = readCodeRuleFileSync(globalPath);
  let globalRules = rawGlobalRules;
  let privateRules = [];
  let repoRules = [];
  if (trimmedCwd !== undefined) {
    const projectPaths = resolvePiProjectMatchPathsSync(trimmedCwd);
    globalRules = rawGlobalRules.filter(
      (rule) => !isPiProjectExcludedSync(rule.excludeProjects, projectPaths, home),
    );
    const canonicalRoot = resolveCanonicalProjectRootSync(trimmedCwd);
    const slug = computeVigilProjectSlug(canonicalRoot);
    const privatePath = join(resolveVigilRoot(options), 'projects', slug, 'rules.json');
    const repoPath = join(canonicalRoot, '.agentpulse', 'rules.json');
    privateRules = readCodeRuleFileSync(privatePath);
    repoRules = readCodeRuleFileSync(repoPath);
  }

  return mergePiRulesLayers(globalRules, privateRules, repoRules, 'codeRules');
}

const PI_HANDBOOK_INLINE_MAX_RULES = 6;
const PI_HANDBOOK_INLINE_MAX_CHARS = 1200;
const PI_HANDBOOK_OVERFLOW_MAX_TITLES = 8;
const PI_HANDBOOK_OVERFLOW_TITLE_MAX_CHARS = 60;
const PI_HANDBOOK_RULE_BLOCK_RE =
  /<!--\s*vigil-rule:start\s+id=([^\s]+)\s+source=(.+?)\s+topic=([^\s]+)\s+at=([^\s>]+)\s*-->\r?\n([\s\S]*?)<!--\s*vigil-rule:end\s*-->/gu;

function normalizePiHandbookBodyWhitespace(raw) {
  const lines = String(raw ?? '')
    .replace(/\r\n?/gu, '\n')
    .split('\n')
    .map((line) => line.trimEnd());
  const out = [];
  let pendingBlank = false;
  for (const line of lines) {
    if (line.trim().length === 0) {
      if (out.length > 0) pendingBlank = true;
      continue;
    }
    if (pendingBlank) {
      out.push('');
      pendingBlank = false;
    }
    out.push(line);
  }
  return out.join('\n').trim();
}

function parsePiHandbookRuleBlockInner(inner) {
  const lines = String(inner ?? '').split(/\r?\n/u);
  let title = '';
  const bodyLines = [];
  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed.length === 0) continue;
    if (title.length === 0 && trimmed.startsWith('### ')) {
      title = trimmed.slice(4).trim();
      continue;
    }
    if (/^-\s*\*来源：.+?（(.+?)）\*$/u.test(trimmed)) {
      continue;
    }
    bodyLines.push(trimmed);
  }
  const normalizedBody =
    bodyLines.length === 1 && bodyLines[0].startsWith('- ')
      ? bodyLines[0].slice(2).trim()
      : bodyLines.join('\n').trim();
  return { title, body: normalizedBody };
}

function formatPiInlineRuleBullet(title, body) {
  const hasTitle = title.length > 0;
  const hasBody = body.length > 0;
  if (hasTitle && hasBody && body !== title) {
    const [firstLine = '', ...restLines] = body.split('\n');
    const indentedRest = restLines.map((line) => (line.length > 0 ? `  ${line}` : ''));
    return [`- **${title}**：${firstLine}`, ...indentedRest].join('\n');
  }
  const single = hasTitle ? title : body;
  const [firstLine = '', ...restLines] = single.split('\n');
  const indentedRest = restLines.map((line) => (line.length > 0 ? `  ${line}` : ''));
  return [`- ${firstLine}`, ...indentedRest].join('\n');
}

function clipPiHandbookTitle(rawTitle) {
  const singleLine = String(rawTitle ?? '').replace(/\s+/gu, ' ').trim();
  if (singleLine.length <= PI_HANDBOOK_OVERFLOW_TITLE_MAX_CHARS) {
    return singleLine;
  }
  return `${singleLine.slice(0, PI_HANDBOOK_OVERFLOW_TITLE_MAX_CHARS - 1).trimEnd()}…`;
}

/**
 * 检查当前工作区是否存在私密项目手册 `~/.vigil/handbook/projects/<slug>.md` 并生成首轮提示：
 * - ≤6 条且 ≤1200 字直接内联干净正文；
 * - 超限降级为标题清单 + 文件路径；
 * - 兼容无 vigil-rule 标记的纯手工 markdown。
 */
export function buildPrivateProjectHandbookHintSync(cwd, options) {
  const trimmedCwd = nonEmptyTrimmed(cwd);
  if (trimmedCwd === undefined || trimmedCwd === '/') return undefined;
  const slug = computeVigilProjectSlug(trimmedCwd);
  const handbookPath = join(resolveVigilRoot(options), 'handbook', 'projects', `${slug}.md`);
  try {
    const info = statSync(handbookPath);
    if (!info.isFile() || info.size === 0 || info.size > MAX_POLICY_FILE_BYTES) {
      return undefined;
    }
    const content = readFileSync(handbookPath, 'utf8');
    if (content.trim().length === 0) return undefined;

    const home = (nonEmptyTrimmed(options?.homeDir) ?? homedir()).replace(/[\\/]+$/u, '');
    const displayPath =
      home.length > 0 && (handbookPath.startsWith(home + '/') || handbookPath.startsWith(home + '\\'))
        ? '~' + handbookPath.slice(home.length)
        : handbookPath;

    const re = new RegExp(PI_HANDBOOK_RULE_BLOCK_RE.source, 'gu');
    const rules = [];
    let match;
    while ((match = re.exec(content)) !== null) {
      const parsed = parsePiHandbookRuleBlockInner(match[5] ?? '');
      const title = parsed.title.trim();
      const body = normalizePiHandbookBodyWhitespace(parsed.body);
      if (title.length === 0 && body.length === 0) continue;
      rules.push({ title, body });
    }

    if (rules.length > 0) {
      const bulletLines = rules.map((r) => formatPiInlineRuleBullet(r.title, r.body));
      const inlineBody = bulletLines.join('\n');
      if (
        rules.length <= PI_HANDBOOK_INLINE_MAX_RULES &&
        inlineBody.length <= PI_HANDBOOK_INLINE_MAX_CHARS
      ) {
        return [
          `[Vigil 项目手册] 当前项目有以下 ${rules.length} 条个人沉淀规范（仅对本项目生效，来源：${displayPath}）：`,
          inlineBody,
        ].join('\n');
      }

      const shownRules = rules.slice(0, PI_HANDBOOK_OVERFLOW_MAX_TITLES);
      const indexLines = shownRules.map((r) => {
        const fallback = r.title || r.body.split('\n')[0] || '';
        return `- ${clipPiHandbookTitle(fallback)}`;
      });
      const remaining = rules.length - shownRules.length;
      const lines = [
        `[Vigil 项目手册] 本项目有 ${rules.length} 条个人沉淀规范（超出首轮内联上限，改码前按需查阅 ${displayPath}）：`,
        ...indexLines,
      ];
      if (remaining > 0) {
        lines.push(`（其余 ${remaining} 条详见上述文件）`);
      }
      return lines.join('\n');
    }

    // 兼容无标准 vigil-rule:start/end 标记的纯手工 markdown
    const stripped = content
      .replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/u, '')
      .replace(/<!--[\s\S]*?-->/gu, '');
    const normalizedPlain = normalizePiHandbookBodyWhitespace(stripped);
    if (normalizedPlain.length === 0) return undefined;
    if (normalizedPlain.length <= PI_HANDBOOK_INLINE_MAX_CHARS) {
      return [
        `[Vigil 项目手册] 当前项目有以下个人沉淀规范（仅对本项目生效，来源：${displayPath}）：`,
        normalizedPlain,
      ].join('\n');
    }
    return `[Vigil 项目手册] 本项目有个人沉淀规范（超出首轮内联上限，改码前按需查阅 ${displayPath}）。`;
  } catch {
    return undefined;
  }
}

const PI_PURE_TEXT_DATA_BINS = new Set([
  'grep',
  'egrep',
  'fgrep',
  'rg',
  'ag',
  'ack',
  'echo',
  'printf',
]);

const PI_ASSIGNMENT_PREFIX_KEYWORDS = new Set([
  'export',
  'local',
  'readonly',
  'declare',
  'typeset',
]);

const PI_ALWAYS_EXEC_HEREDOC_BINS = new Set([
  'eval',
  'source',
  '.',
  'ssh',
  'osascript',
]);

const PI_SHELL_HEREDOC_INTERPRETERS = new Set([
  'sh',
  'bash',
  'zsh',
  'dash',
  'ksh',
  'fish',
]);

const PI_SCRIPT_HEREDOC_INTERPRETERS = new Set([
  'python',
  'python3',
  'node',
  'ruby',
  'perl',
]);

const PI_DYNAMIC_EXEC_BINS = new Set([
  'eval',
  'sh',
  'bash',
  'zsh',
  'dash',
  'ksh',
  'fish',
  'source',
  '.',
  'exec',
  'ssh',
  'sudo',
  'env',
  'nohup',
  'timeout',
  'python',
  'python3',
  'node',
  'ruby',
  'perl',
  'osascript',
]);

const PI_ENV_ASSIGNMENT_NAME_RE = /^([A-Za-z_][A-Za-z0-9_]*)=/u;
const PI_PROSE_FLAG_QUOTED_RE =
  /(^|\s)(--?(?:m|message|grep|title|notes|body|prompt|description|summary|content|reason|comment|label))(\s+|=)(?:"(?:\\.|[^"\\])*"|'[^']*')/gu;

function scanPiBalancedSubstitutionEnd(input, startAfterOpen) {
  let depth = 1;
  let inSingle = false;
  let inDouble = false;
  for (let i = startAfterOpen; i < input.length; i += 1) {
    const ch = input[i];
    if (inSingle) {
      if (ch === "'") inSingle = false;
      continue;
    }
    if (ch === '\\') {
      i += 1;
      continue;
    }
    if (inDouble) {
      if (ch === '"') {
        inDouble = false;
      } else if (ch === '$' && input[i + 1] === '(') {
        depth += 1;
        i += 1;
      }
      continue;
    }
    if (ch === "'") {
      inSingle = true;
    } else if (ch === '"') {
      inDouble = true;
    } else if (ch === '(') {
      depth += 1;
    } else if (ch === ')') {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return input.length;
}

function splitPiShellSegmentsAndSubstitutions(command) {
  const segments = [];
  const substitutions = [];
  let segStart = 0;
  let inSingle = false;
  let inDouble = false;

  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i];
    if (inSingle) {
      if (ch === "'") inSingle = false;
      continue;
    }
    if (ch === '\\') {
      i += 1;
      continue;
    }
    if (ch === '$' && command[i + 1] === '(') {
      const end = scanPiBalancedSubstitutionEnd(command, i + 2);
      const inner = command.slice(i + 2, end).trim();
      if (inner.length > 0) substitutions.push(inner);
      i = end;
      continue;
    }
    if (ch === '`') {
      let end = i + 1;
      while (end < command.length) {
        if (command[end] === '\\') {
          end += 2;
          continue;
        }
        if (command[end] === '`') break;
        end += 1;
      }
      const inner = command.slice(i + 1, end).trim();
      if (inner.length > 0) substitutions.push(inner);
      i = end;
      continue;
    }
    if (inDouble) {
      if (ch === '"') inDouble = false;
      continue;
    }
    if (ch === "'") {
      inSingle = true;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      continue;
    }
    if (
      ch === '#' &&
      (i === segStart ||
        /^\s+$/u.test(command.slice(segStart, i)) ||
        (i > 0 && /\s/u.test(command[i - 1])))
    ) {
      const seg = command.slice(segStart, i).trim();
      if (seg.length > 0) segments.push(seg);
      let endOfComment = i + 1;
      while (endOfComment < command.length && command[endOfComment] !== '\n') {
        endOfComment += 1;
      }
      segStart = endOfComment < command.length ? endOfComment + 1 : command.length;
      i = endOfComment;
      continue;
    }
    const next = command[i + 1];
    if (ch === '\n' || ch === ';') {
      const seg = command.slice(segStart, i).trim();
      if (seg.length > 0) segments.push(seg);
      segStart = i + 1;
    } else if ((ch === '&' && next === '&') || (ch === '|' && next === '|')) {
      const seg = command.slice(segStart, i).trim();
      if (seg.length > 0) segments.push(seg);
      i += 1;
      segStart = i + 1;
    } else if (ch === '|') {
      const seg = command.slice(segStart, i).trim();
      if (seg.length > 0) segments.push(seg);
      segStart = i + 1;
    }
  }
  const tail = command.slice(segStart).trim();
  if (tail.length > 0) segments.push(tail);
  return { segments, substitutions };
}

function tokenizePiShellWords(segment, maxTokens = 12) {
  const tokens = [];
  let i = 0;
  while (i < segment.length && tokens.length < maxTokens) {
    while (i < segment.length && /\s/u.test(segment[i])) i += 1;
    if (i >= segment.length) break;
    const start = i;
    let inSingle = false;
    let inDouble = false;
    while (i < segment.length) {
      const ch = segment[i];
      if (inSingle) {
        if (ch === "'") inSingle = false;
        i += 1;
        continue;
      }
      if (ch === '\\') {
        i += 2;
        continue;
      }
      if (inDouble) {
        if (ch === '"') inDouble = false;
        i += 1;
        continue;
      }
      if (ch === "'") {
        inSingle = true;
        i += 1;
        continue;
      }
      if (ch === '"') {
        inDouble = true;
        i += 1;
        continue;
      }
      if (/\s/u.test(ch)) break;
      i += 1;
    }
    tokens.push(segment.slice(start, i));
  }
  return tokens;
}

function normalizePiBinName(rawToken) {
  const unquoted = rawToken.replace(/^['"]|['"]$/gu, '');
  const slash = unquoted.lastIndexOf('/');
  return (slash >= 0 ? unquoted.slice(slash + 1) : unquoted).toLowerCase();
}

function extractPiLeadingExecutable(segment) {
  const cleaned = segment.replace(/^[(!\s]+/u, '');
  const tokens = tokenizePiShellWords(cleaned, 12);
  for (const raw of tokens) {
    if (raw.length === 0) continue;
    if (PI_ENV_ASSIGNMENT_NAME_RE.test(raw)) continue;
    return normalizePiBinName(raw);
  }
  return '';
}

function extractPiPureAssignmentVarNames(segment) {
  const cleaned = segment.replace(/^[(!\s]+/u, '');
  const tokens = tokenizePiShellWords(cleaned, 32);
  if (tokens.length === 0) return undefined;
  let idx = 0;
  if (PI_ASSIGNMENT_PREFIX_KEYWORDS.has(normalizePiBinName(tokens[0]))) {
    idx += 1;
    while (idx < tokens.length && /^-[A-Za-z]+$/u.test(tokens[idx])) idx += 1;
  }
  if (idx >= tokens.length) return undefined;
  const varNames = [];
  for (; idx < tokens.length; idx += 1) {
    const match = PI_ENV_ASSIGNMENT_NAME_RE.exec(tokens[idx]);
    if (match === null) return undefined;
    varNames.push(match[1]);
  }
  return varNames.length > 0 ? varNames : undefined;
}

function piSegmentReferencesVar(segment, varName) {
  return new RegExp(`\\$(?:\\{${varName}(?:[^}]*)\\}|${varName}(?![A-Za-z0-9_]))`, 'u').test(segment);
}

function isPiVarDynamicallyExecuted(varName, segments) {
  for (const segment of segments) {
    if (!piSegmentReferencesVar(segment, varName)) continue;
    const cleaned = segment.replace(/^[(!\s]+/u, '');
    const tokens = tokenizePiShellWords(cleaned, 12);
    let headIdx = 0;
    while (headIdx < tokens.length && PI_ENV_ASSIGNMENT_NAME_RE.test(tokens[headIdx])) headIdx += 1;
    const headToken = tokens[headIdx];
    if (headToken === undefined) continue;
    if (piSegmentReferencesVar(headToken, varName)) return true;
    const bin = normalizePiBinName(headToken);
    if (PI_DYNAMIC_EXEC_BINS.has(bin)) return true;
    if (bin === 'xargs') {
      let targetIdx = headIdx + 1;
      while (targetIdx < tokens.length && tokens[targetIdx].startsWith('-')) targetIdx += 1;
      const targetBin = targetIdx < tokens.length ? normalizePiBinName(tokens[targetIdx]) : '';
      if (!PI_PURE_TEXT_DATA_BINS.has(targetBin)) return true;
    }
  }
  return false;
}

function maskPiQuotedLiterals(segment) {
  let out = '';
  let i = 0;
  while (i < segment.length) {
    const ch = segment[i];
    if (ch === '\\' && i + 1 < segment.length) {
      out += segment.slice(i, i + 2);
      i += 2;
      continue;
    }
    if (ch === "'") {
      let end = i + 1;
      while (end < segment.length && segment[end] !== "'") end += 1;
      out += "''";
      i = end < segment.length ? end + 1 : segment.length;
      continue;
    }
    if (ch === '"') {
      let end = i + 1;
      while (end < segment.length) {
        if (segment[end] === '\\') {
          end += 2;
          continue;
        }
        if (segment[end] === '"') break;
        end += 1;
      }
      out += '""';
      i = end < segment.length ? end + 1 : segment.length;
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

function unquotePiShellWord(raw) {
  if (raw.length >= 2) {
    const first = raw[0];
    const last = raw[raw.length - 1];
    if ((first === "'" && last === "'") || (first === '"' && last === '"')) {
      return raw.slice(1, -1);
    }
  }
  return raw;
}

function extractPiLastShellSegment(command) {
  let segStart = 0;
  let inSingle = false;
  let inDouble = false;

  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i];
    if (inSingle) {
      if (ch === "'") inSingle = false;
      continue;
    }
    if (ch === '\\') {
      i += 1;
      continue;
    }
    if (ch === '$' && command[i + 1] === '(') {
      const end = scanPiBalancedSubstitutionEnd(command, i + 2);
      if (end < command.length) {
        i = end;
      } else {
        segStart = i + 2;
        i += 1;
      }
      continue;
    }
    if (ch === '`') {
      let end = i + 1;
      while (end < command.length) {
        if (command[end] === '\\') {
          end += 2;
          continue;
        }
        if (command[end] === '`') break;
        end += 1;
      }
      if (end < command.length) {
        i = end;
      } else {
        segStart = i + 1;
      }
      continue;
    }
    if (inDouble) {
      if (ch === '"') inDouble = false;
      continue;
    }
    if (ch === "'") {
      inSingle = true;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      continue;
    }
    const next = command[i + 1];
    if (ch === '\n' || ch === ';') {
      segStart = i + 1;
    } else if ((ch === '&' && next === '&') || (ch === '|' && next === '|')) {
      i += 1;
      segStart = i + 1;
    } else if (ch === '|') {
      segStart = i + 1;
    }
  }

  return command.slice(segStart).trim();
}

function unwrapPiHeredocCommand(tokens) {
  let idx = 0;
  while (idx < tokens.length) {
    while (idx < tokens.length && PI_ENV_ASSIGNMENT_NAME_RE.test(tokens[idx])) {
      idx += 1;
    }
    if (idx >= tokens.length) {
      return { bin: '', args: [] };
    }
    const bin = normalizePiBinName(tokens[idx]);
    if (bin === 'nohup' || bin === 'time') {
      idx += 1;
      continue;
    }
    if (bin === 'command') {
      idx += 1;
      while (idx < tokens.length && /^-[pvV]+$/u.test(unquotePiShellWord(tokens[idx]))) {
        idx += 1;
      }
      continue;
    }
    if (bin === 'exec') {
      idx += 1;
      while (idx < tokens.length) {
        const tok = unquotePiShellWord(tokens[idx]);
        if (tok === '--') {
          idx += 1;
          break;
        }
        if (tok === '-a' && idx + 1 < tokens.length) {
          idx += 2;
          continue;
        }
        if (/^-[cl]+$/u.test(tok)) {
          idx += 1;
          continue;
        }
        break;
      }
      continue;
    }
    if (bin === 'env') {
      idx += 1;
      while (idx < tokens.length) {
        const raw = tokens[idx];
        const tok = unquotePiShellWord(raw);
        if (PI_ENV_ASSIGNMENT_NAME_RE.test(raw)) {
          idx += 1;
          continue;
        }
        if (tok === '--') {
          idx += 1;
          break;
        }
        if (
          (tok === '-u' ||
            tok === '--unset' ||
            tok === '-C' ||
            tok === '--chdir' ||
            tok === '-S' ||
            tok === '--split-string') &&
          idx + 1 < tokens.length
        ) {
          idx += 2;
          continue;
        }
        if (tok.startsWith('-') && tok.length > 1) {
          idx += 1;
          continue;
        }
        break;
      }
      continue;
    }
    if (bin === 'sudo') {
      idx += 1;
      while (idx < tokens.length) {
        const tok = unquotePiShellWord(tokens[idx]);
        if (tok === '--') {
          idx += 1;
          break;
        }
        if (
          (tok === '-u' ||
            tok === '-g' ||
            tok === '-h' ||
            tok === '-p' ||
            tok === '-C' ||
            tok === '-D' ||
            tok === '-U' ||
            tok === '-r' ||
            tok === '-t') &&
          idx + 1 < tokens.length
        ) {
          idx += 2;
          continue;
        }
        if (tok.startsWith('-') && tok.length > 1) {
          idx += 1;
          continue;
        }
        break;
      }
      continue;
    }
    if (bin === 'timeout') {
      idx += 1;
      while (idx < tokens.length) {
        const tok = unquotePiShellWord(tokens[idx]);
        if (tok === '--') {
          idx += 1;
          break;
        }
        if (
          (tok === '-s' || tok === '--signal' || tok === '-k' || tok === '--kill-after') &&
          idx + 1 < tokens.length
        ) {
          idx += 2;
          continue;
        }
        if (tok.startsWith('-') && tok.length > 1) {
          idx += 1;
          continue;
        }
        break;
      }
      if (idx < tokens.length && /^\d+(?:\.\d+)?[smhd]?$/iu.test(unquotePiShellWord(tokens[idx]))) {
        idx += 1;
      }
      continue;
    }
    return { bin, args: tokens.slice(idx + 1) };
  }
  return { bin: '', args: [] };
}

function isPiHeredocExecutedAsCode(headerBeforeHeredoc) {
  const lastSeg = extractPiLastShellSegment(headerBeforeHeredoc);
  if (lastSeg.length === 0) return false;
  const cleaned = lastSeg.replace(/^[(!\s]+/u, '');
  const tokens = tokenizePiShellWords(cleaned, 64);
  const { bin, args } = unwrapPiHeredocCommand(tokens);
  if (bin.length === 0) return false;

  if (PI_ALWAYS_EXEC_HEREDOC_BINS.has(bin)) {
    return true;
  }

  const isShell = PI_SHELL_HEREDOC_INTERPRETERS.has(bin);
  const isScriptInterp = PI_SCRIPT_HEREDOC_INTERPRETERS.has(bin);
  if (!isShell && !isScriptInterp) {
    return false;
  }

  let endOfOptions = false;
  let forcedStdin = false;
  for (let i = 0; i < args.length; i += 1) {
    const raw = args[i];
    if (/^(?:\d*(?:>>?|<<?|<>)|&>>?)$/u.test(raw)) {
      i += 1;
      continue;
    }
    if (/^(?:\d*(?:>>?|<<?|<>)|&>>?).+$/u.test(raw)) {
      continue;
    }

    const tok = unquotePiShellWord(raw);
    if (!endOfOptions && tok === '--') {
      endOfOptions = true;
      continue;
    }

    if (!endOfOptions && isShell && (tok.startsWith('-') || tok.startsWith('+')) && tok !== '-') {
      if (tok === '-c' || tok === '--command' || tok.startsWith('--command=')) {
        return false;
      }
      if (
        (tok.startsWith('-o') || tok.startsWith('+o') || tok.startsWith('-O') || tok.startsWith('+O')) &&
        tok.length > 2
      ) {
        continue;
      }
      if (tok === '-o' || tok === '+o' || tok === '-O' || tok === '+O') {
        i += 1;
        continue;
      }
      if (bin === 'fish' && (tok === '-C' || tok === '--init-command')) {
        i += 1;
        continue;
      }
      if (/^-[A-Za-z]+$/u.test(tok)) {
        if (tok.includes('c')) return false;
        if (tok.includes('s')) forcedStdin = true;
      }
      continue;
    }

    if (!endOfOptions && isScriptInterp && tok.startsWith('-') && tok !== '-') {
      if (bin === 'python' || bin === 'python3') {
        if (tok === '-c' || tok === '-m' || tok === '--module') {
          return false;
        }
        if (tok === '-W' || tok === '-X' || tok === '-Q' || tok === '--check-hash-based-pycs') {
          i += 1;
          continue;
        }
        if (tok.startsWith('-W') || tok.startsWith('-X') || tok.startsWith('-Q')) {
          continue;
        }
        if (/^-[A-Za-z]*[cm]/u.test(tok)) {
          return false;
        }
        continue;
      }

      if (bin === 'node') {
        if (
          tok === '-e' ||
          tok === '--eval' ||
          tok.startsWith('--eval=') ||
          tok === '-p' ||
          tok === '--print' ||
          tok.startsWith('--print=')
        ) {
          return false;
        }
        if (
          tok === '-r' ||
          tok === '--require' ||
          tok === '--import' ||
          tok === '--loader' ||
          tok === '--conditions' ||
          tok === '-C' ||
          tok === '--env-file' ||
          tok === '--input-type' ||
          tok === '--title' ||
          tok === '--max-old-space-size'
        ) {
          i += 1;
          continue;
        }
        if (/^-[A-Za-z]*[ep]/u.test(tok)) {
          return false;
        }
        continue;
      }

      if (
        tok === '-e' ||
        tok === '-E' ||
        tok === '--eval' ||
        tok.startsWith('--eval=') ||
        tok === '-p' ||
        tok === '-n' ||
        tok === '-m'
      ) {
        return false;
      }
      if (
        tok === '-I' ||
        tok === '-r' ||
        tok === '-C' ||
        tok === '-F' ||
        tok === '-K' ||
        tok === '-T' ||
        tok === '-W' ||
        tok === '-M' ||
        tok === '-i' ||
        tok === '-x'
      ) {
        i += 1;
        continue;
      }
      if (
        (tok.startsWith('-I') ||
          tok.startsWith('-r') ||
          tok.startsWith('-C') ||
          tok.startsWith('-F') ||
          tok.startsWith('-K') ||
          tok.startsWith('-T') ||
          tok.startsWith('-W') ||
          tok.startsWith('-M') ||
          tok.startsWith('-i') ||
          tok.startsWith('-x')) &&
        tok.length > 2
      ) {
        continue;
      }
      if (/^-[A-Za-z]*[eEpnm]/u.test(tok)) {
        return false;
      }
      continue;
    }

    if (forcedStdin) return true;
    return tok === '-';
  }

  return true;
}

const PI_SQLITE_VALUE_FLAGS = new Set([
  '-separator',
  '-nullvalue',
  '-newline',
  '-lookaside',
  '-mmap',
  '-pagecache',
  '-pcache',
  '-scratch',
  '-vfs',
  '-a',
]);

function extractPiHeredocBin(headerBeforeHeredoc) {
  const lastSeg = extractPiLastShellSegment(headerBeforeHeredoc);
  if (lastSeg.length === 0) return '';
  const cleaned = lastSeg.replace(/^[(!\s]+/u, '');
  const tokens = tokenizePiShellWords(cleaned, 64);
  return unwrapPiHeredocCommand(tokens).bin;
}

function isPiSafeSqlite3QuerySegment(segment) {
  if (extractPiLeadingExecutable(segment) !== 'sqlite3') {
    return false;
  }
  if (/(?:^|\n)\s*\./u.test(segment)) {
    return false;
  }
  if (/\bload_extension\s*\(/iu.test(segment)) {
    return false;
  }

  const cleaned = segment.replace(/^[(!\s]+/u, '');
  const tokens = tokenizePiShellWords(cleaned, 256);
  let idx = 0;
  while (idx < tokens.length && PI_ENV_ASSIGNMENT_NAME_RE.test(tokens[idx])) {
    idx += 1;
  }
  if (idx >= tokens.length || normalizePiBinName(tokens[idx]) !== 'sqlite3') {
    return false;
  }
  idx += 1;

  let endOfOptions = false;
  let positionalIndex = 0;
  for (; idx < tokens.length; idx += 1) {
    const raw = tokens[idx];
    if (raw.startsWith("$'") && /\\n\s*\./u.test(raw)) {
      return false;
    }
    if (/^(?:\d*(?:>>?|<<?|<>)|&>>?)$/u.test(raw)) {
      idx += 1;
      continue;
    }
    if (/^(?:\d*(?:>>?|<<?|<>)|&>>?).+$/u.test(raw)) {
      continue;
    }

    const tok = unquotePiShellWord(raw);
    if (!endOfOptions && tok === '--') {
      endOfOptions = true;
      continue;
    }
    if (!endOfOptions && tok.startsWith('-') && tok !== '-') {
      if (/^--?init(?:=|$)/iu.test(tok)) {
        return false;
      }
      if (/^--?cmd=/iu.test(tok)) {
        const val = tok.slice(tok.indexOf('=') + 1).trimStart();
        if (val.startsWith('.')) return false;
        continue;
      }
      if (/^--?cmd$/iu.test(tok)) {
        const nextVal = idx + 1 < tokens.length ? unquotePiShellWord(tokens[idx + 1]).trimStart() : '';
        if (nextVal.startsWith('.')) return false;
        idx += 1;
        continue;
      }
      if (PI_SQLITE_VALUE_FLAGS.has(tok.toLowerCase())) {
        idx += 1;
      }
      continue;
    }

    const trimmedVal = tok.trimStart();
    if (positionalIndex === 0) {
      if (/^\.(?:shell|system|output|once|read|load|sh)\b/iu.test(trimmedVal)) {
        return false;
      }
    } else if (trimmedVal.startsWith('.')) {
      return false;
    }
    positionalIndex += 1;
  }

  return true;
}

function maskPiSqliteSingleQuotedLiterals(segment) {
  let out = '';
  let i = 0;

  while (i < segment.length) {
    const ch = segment[i];
    if (ch === '\\' && i + 1 < segment.length) {
      out += segment.slice(i, i + 2);
      i += 2;
      continue;
    }
    if (ch === "'") {
      let end = i + 1;
      while (end < segment.length && segment[end] !== "'") {
        end += 1;
      }
      const sliceEnd = end < segment.length ? end + 1 : segment.length;
      out += segment.slice(i, sliceEnd);
      i = sliceEnd;
      continue;
    }
    if (ch === '"') {
      out += '"';
      i += 1;
      while (i < segment.length) {
        const inner = segment[i];
        if (
          inner === '\\' &&
          i + 1 < segment.length &&
          (segment[i + 1] === '"' ||
            segment[i + 1] === '\\' ||
            segment[i + 1] === '$' ||
            segment[i + 1] === '`')
        ) {
          out += segment.slice(i, i + 2);
          i += 2;
          continue;
        }
        if (inner === '"') {
          out += '"';
          i += 1;
          break;
        }
        if (inner === "'") {
          let j = i + 1;
          let foundClose = false;
          while (j < segment.length) {
            const sqlCh = segment[j];
            if (
              sqlCh === '\\' &&
              j + 1 < segment.length &&
              (segment[j + 1] === '"' ||
                segment[j + 1] === '\\' ||
                segment[j + 1] === '$' ||
                segment[j + 1] === '`')
            ) {
              j += 2;
              continue;
            }
            if (sqlCh === '"') break;
            if (sqlCh === "'") {
              if (segment[j + 1] === "'") {
                j += 2;
                continue;
              }
              foundClose = true;
              break;
            }
            j += 1;
          }
          if (foundClose) {
            out += "''";
            i = j + 1;
          } else {
            out += "'";
            i += 1;
          }
          continue;
        }
        out += inner;
        i += 1;
      }
      continue;
    }
    out += ch;
    i += 1;
  }

  return out;
}

function stripPiNonExecutableHeredocBodies(command) {
  if (!command.includes('<<')) {
    return { stripped: command, extractedSubs: [] };
  }
  const lines = command.split('\n');
  const outLines = [];
  const extractedSubs = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    const heredocMatch = /<<(-?)\s*(['"]?)([A-Za-z_][A-Za-z0-9_-]*)\2/u.exec(line);
    if (heredocMatch === null) {
      outLines.push(line);
      i += 1;
      continue;
    }
    const allowTabIndent = heredocMatch[1] === '-';
    const quoteChar = heredocMatch[2] ?? '';
    const delimiter = heredocMatch[3];
    const headerBeforeHeredoc = line.slice(0, heredocMatch.index);
    const headerBin = extractPiHeredocBin(headerBeforeHeredoc);
    const executesAsCode = isPiHeredocExecutedAsCode(headerBeforeHeredoc);
    let endIdx = -1;
    for (let j = i + 1; j < lines.length; j += 1) {
      const candidate = allowTabIndent ? lines[j].replace(/^\t+/u, '') : lines[j];
      if (candidate === delimiter) {
        endIdx = j;
        break;
      }
    }
    const bodyText = endIdx >= 0 ? lines.slice(i + 1, endIdx).join('\n') : '';
    const unsafeSqliteHeredoc =
      endIdx >= 0 &&
      headerBin === 'sqlite3' &&
      (/(?:^|\n)\s*\./u.test(bodyText) || /\bload_extension\s*\(/iu.test(bodyText));

    if (endIdx < 0 || executesAsCode || unsafeSqliteHeredoc) {
      outLines.push(line);
      i += 1;
      continue;
    }
    outLines.push(line);
    if (quoteChar !== "'") {
      const { substitutions } = splitPiShellSegmentsAndSubstitutions(bodyText);
      extractedSubs.push(...substitutions);
    }
    outLines.push(lines[endIdx]);
    i = endIdx + 1;
  }
  return { stripped: outLines.join('\n'), extractedSubs };
}

function buildPiCommandGuardScanSurface(command, depth = 0) {
  const { stripped, extractedSubs } = stripPiNonExecutableHeredocBodies(command);
  const { segments, substitutions } = splitPiShellSegmentsAndSubstitutions(stripped);
  const lines = [];
  for (const segment of segments) {
    const assignedVars = extractPiPureAssignmentVarNames(segment);
    if (assignedVars !== undefined) {
      const dynamicallyExecuted = assignedVars.some((varName) =>
        isPiVarDynamicallyExecuted(varName, segments),
      );
      lines.push(dynamicallyExecuted ? segment : maskPiQuotedLiterals(segment));
      continue;
    }
    const bin = extractPiLeadingExecutable(segment);
    if (PI_PURE_TEXT_DATA_BINS.has(bin)) {
      lines.push(maskPiQuotedLiterals(segment));
    } else if (bin === 'sqlite3' && isPiSafeSqlite3QuerySegment(segment)) {
      lines.push(maskPiSqliteSingleQuotedLiterals(segment));
    } else {
      lines.push(
        segment.replace(
          PI_PROSE_FLAG_QUOTED_RE,
          (_full, prefix, flag, sep) => `${prefix}${flag}${sep}""`,
        ),
      );
    }
  }
  if (depth < 4) {
    for (const sub of [...extractedSubs, ...substitutions]) {
      const subSurface = buildPiCommandGuardScanSurface(sub, depth + 1);
      if (subSurface.length > 0) lines.push(subSurface);
    }
  }
  return lines.join('\n');
}

/**
 * 纯函数：评估 `.agentpulse/rules.json` 的 `commandGuards`（与 `@agentpulse/policy` 同构扫描面脱敏）。
 * 优先级：`deny` 高于 `confirm`。
 */
export function evaluatePiCommandGuards(command, rulesOrPolicy) {
  if (typeof command !== 'string') return undefined;
  const trimmed = command.trim();
  if (trimmed.length === 0) return undefined;

  const rules = Array.isArray(rulesOrPolicy)
    ? rulesOrPolicy
    : Array.isArray(rulesOrPolicy?.commandGuards)
      ? rulesOrPolicy.commandGuards
      : [];
  if (rules.length === 0) return undefined;

  const scanSurface = buildPiCommandGuardScanSurface(trimmed);
  if (scanSurface.length === 0) return undefined;

  let confirmMatch;
  for (const rule of rules) {
    if (!rule || rule.enabled === false) continue;
    if (typeof rule.pattern !== 'string' || rule.pattern.trim().length === 0) continue;
    if (rule.action !== 'deny' && rule.action !== 'confirm') continue;
    let regex;
    try {
      regex = new RegExp(rule.pattern, 'u');
    } catch {
      continue;
    }
    const matched = regex.exec(scanSurface);
    if (!matched) continue;
    const hit = { rule, matchedText: matched[0] ?? trimmed };
    if (rule.action === 'deny') return hit;
    if (confirmMatch === undefined) confirmMatch = hit;
  }
  return confirmMatch;
}

function normalizePiPolicyPath(rawPath) {
  if (typeof rawPath !== 'string') return '';
  return rawPath
    .trim()
    .replace(/\\/gu, '/')
    .replace(/\/+/gu, '/')
    .replace(/^(?:\.\/)+/u, '')
    .replace(/\/+$/u, '');
}

function expandPiBraces(pattern) {
  const open = pattern.indexOf('{');
  if (open < 0) return [pattern];
  const close = pattern.indexOf('}', open + 1);
  if (close < 0) return [pattern];
  const prefix = pattern.slice(0, open);
  const suffix = pattern.slice(close + 1);
  const options = pattern.slice(open + 1, close).split(',');
  const results = [];
  for (const opt of options) {
    for (const expanded of expandPiBraces(`${prefix}${opt}${suffix}`)) {
      results.push(expanded);
    }
  }
  return results;
}

function compilePiGlob(glob) {
  const normalized = normalizePiPolicyPath(glob);
  let regex = '^';
  let i = 0;
  while (i < normalized.length) {
    const ch = normalized[i];
    if (ch === '*') {
      if (normalized[i + 1] === '*') {
        if (normalized[i + 2] === '/') {
          regex += '(?:.*/)?';
          i += 3;
          continue;
        }
        regex += '.*';
        i += 2;
        continue;
      }
      regex += '[^/]*';
      i += 1;
      continue;
    }
    if (ch === '?') {
      regex += '[^/]';
      i += 1;
      continue;
    }
    regex += ch.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
    i += 1;
  }
  regex += '$';
  return new RegExp(regex, 'u');
}

function matchPiGlob(filePath, globPattern) {
  const target = normalizePiPolicyPath(filePath);
  if (target.length === 0 || typeof globPattern !== 'string' || globPattern.trim().length === 0) {
    return false;
  }
  for (const variant of expandPiBraces(globPattern)) {
    if (compilePiGlob(variant).test(target)) {
      return true;
    }
  }
  return false;
}

function matchAnyPiGlob(filePath, patterns) {
  if (!Array.isArray(patterns) || patterns.length === 0) return false;
  for (const pattern of patterns) {
    if (matchPiGlob(filePath, pattern)) return true;
  }
  return false;
}

function isPiCommentOnlyLine(line) {
  const trimmed = line.trim();
  if (trimmed.length === 0) return false;
  return (
    trimmed.startsWith('//') ||
    trimmed.startsWith('#') ||
    trimmed.startsWith('/*') ||
    trimmed.startsWith('*') ||
    trimmed.startsWith('<!--')
  );
}

function clipCodeSnippet(text, max = 64) {
  const cleaned = text.replace(/\s+/gu, ' ').trim();
  return cleaned.length <= max ? cleaned : `${cleaned.slice(0, Math.max(0, max - 1)).trimEnd()}…`;
}

function toPiRelativePolicyPath(rawPath, cwd) {
  const trimmed = typeof rawPath === 'string' ? rawPath.trim() : '';
  if (trimmed.length === 0) return '';
  const cleanCwd = nonEmptyTrimmed(cwd) ?? '';
  if (cleanCwd.length > 0 && isAbsolute(trimmed)) {
    const rel = relative(cleanCwd, trimmed);
    if (rel.length > 0 && !rel.startsWith('..') && !isAbsolute(rel)) {
      return normalizePiPolicyPath(rel);
    }
    try {
      const realCwd = realpathSync(cleanCwd);
      if (realCwd !== cleanCwd) {
        const relReal = relative(realCwd, trimmed);
        if (relReal.length > 0 && !relReal.startsWith('..') && !isAbsolute(relReal)) {
          return normalizePiPolicyPath(relReal);
        }
      }
      const canonicalRoot = resolveCanonicalProjectRootSync(cleanCwd);
      if (canonicalRoot !== cleanCwd && canonicalRoot !== realCwd) {
        const relRoot = relative(canonicalRoot, trimmed);
        if (relRoot.length > 0 && !relRoot.startsWith('..') && !isAbsolute(relRoot)) {
          return normalizePiPolicyPath(relRoot);
        }
      }
    } catch {
      /* ignore */
    }
  }
  return normalizePiPolicyPath(trimmed);
}

const PI_MAX_DIFF_DISK_BYTES = 1024 * 1024;
const PI_MULTILINE_PATTERN_HINT_RE = /(?:^|[^\\])(?:\\\\)*(?:\\[srnWD]|\[\^|\(\?[a-z]*s)/u;
const PI_MAX_MULTILINE_FORBID_MATCHES = 256;
const PI_MARKER_OR_SECRET_PATTERN_RE =
  /TODO|FIXME|XXX|HACK|sk-|ghp_|AKIA|Bearer|password|secret|token|PRIVATE KEY/iu;
const PI_C_STYLE_EXTS = new Set([
  '.java',
  '.kt',
  '.kts',
  '.ts',
  '.tsx',
  '.mts',
  '.cts',
  '.js',
  '.jsx',
  '.mjs',
  '.cjs',
  '.swift',
  '.go',
  '.rs',
  '.c',
  '.cc',
  '.cpp',
  '.h',
  '.hpp',
  '.cs',
  '.scala',
]);

export function canPiForbidPatternSpanLines(forbidPattern) {
  return typeof forbidPattern === 'string' && PI_MULTILINE_PATTERN_HINT_RE.test(forbidPattern);
}

function shouldPiMaskStringLiteralsForPattern(forbidPattern) {
  if (typeof forbidPattern !== 'string') return false;
  if (/['"]/u.test(forbidPattern)) return false;
  const hasCallOrSyntaxParen = /\\\(|\(/u.test(forbidPattern);
  if (!hasCallOrSyntaxParen && PI_MARKER_OR_SECRET_PATTERN_RE.test(forbidPattern)) {
    return false;
  }
  return true;
}

function replacePiNonNewlinesWithSpaces(raw) {
  return raw.replace(/[^\r\n]/gu, ' ');
}

function maskPiCodeForForbidPattern(filePath, content, ignoreComments, forbidPattern) {
  const ext = extname(filePath).toLowerCase();
  const maskStrings = shouldPiMaskStringLiteralsForPattern(forbidPattern);

  if (ext === '.py') {
    if (!ignoreComments && !maskStrings) return content;
    let out = '';
    let i = 0;
    const len = content.length;
    while (i < len) {
      const ch = content[i];
      if (ch === '#') {
        const start = i;
        while (i < len && content[i] !== '\n') i += 1;
        out += ignoreComments ? replacePiNonNewlinesWithSpaces(content.slice(start, i)) : content.slice(start, i);
        continue;
      }
      if (ch === '"' || ch === "'") {
        const triple = content.slice(i, i + 3) === ch.repeat(3);
        const delim = triple ? ch.repeat(3) : ch;
        const start = i;
        i += delim.length;
        while (i < len) {
          if (!triple && content[i] === '\\' && i + 1 < len) {
            i += 2;
            continue;
          }
          if (content.startsWith(delim, i)) {
            i += delim.length;
            break;
          }
          if (!triple && content[i] === '\n') break;
          i += 1;
        }
        const slice = content.slice(start, i);
        out += maskStrings ? replacePiNonNewlinesWithSpaces(slice) : slice;
        continue;
      }
      out += ch;
      i += 1;
    }
    return out;
  }

  if (!PI_C_STYLE_EXTS.has(ext)) {
    if (!ignoreComments) return content;
    return content
      .split(/\r?\n/u)
      .map((line) => (isPiCommentOnlyLine(line) ? '' : line))
      .join('\n');
  }

  const supportBackticks = ext === '.ts' || ext === '.tsx' || ext === '.mts' || ext === '.cts' || ext === '.js' || ext === '.jsx' || ext === '.mjs' || ext === '.cjs' || ext === '.go';
  const supportTripleQuotes = ext === '.java' || ext === '.kt' || ext === '.kts' || ext === '.swift';
  const supportSingleQuotes = ext !== '.swift' && ext !== '.rs';

  let out = '';
  let i = 0;
  const len = content.length;
  while (i < len) {
    const ch = content[i];
    const next = content[i + 1];

    if (ch === '/' && next === '/') {
      const start = i;
      i += 2;
      while (i < len && content[i] !== '\n') i += 1;
      const slice = content.slice(start, i);
      out += ignoreComments ? replacePiNonNewlinesWithSpaces(slice) : slice;
      continue;
    }
    if (ch === '/' && next === '*') {
      const start = i;
      i += 2;
      while (i < len && !(content[i] === '*' && content[i + 1] === '/')) {
        i += 1;
      }
      if (i + 1 < len) i += 2;
      const slice = content.slice(start, i);
      out += ignoreComments ? replacePiNonNewlinesWithSpaces(slice) : slice;
      continue;
    }
    if (supportTripleQuotes && ch === '"' && next === '"' && content[i + 2] === '"') {
      const start = i;
      i += 3;
      while (i < len && !content.startsWith('"""', i)) {
        if (content[i] === '\\' && i + 1 < len) {
          i += 2;
          continue;
        }
        i += 1;
      }
      if (content.startsWith('"""', i)) i += 3;
      const slice = content.slice(start, i);
      out += maskStrings ? replacePiNonNewlinesWithSpaces(slice) : slice;
      continue;
    }
    if (ch === '"' || (supportSingleQuotes && ch === "'") || (supportBackticks && ch === '`')) {
      const quote = ch;
      const start = i;
      i += 1;
      while (i < len) {
        if (content[i] === '\\' && i + 1 < len) {
          i += 2;
          continue;
        }
        if (content[i] === quote) {
          i += 1;
          break;
        }
        if (quote !== '`' && content[i] === '\n') break;
        i += 1;
      }
      const slice = content.slice(start, i);
      out += maskStrings ? replacePiNonNewlinesWithSpaces(slice) : slice;
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

function computePiLineStartOffsets(lines) {
  const offsets = new Array(lines.length);
  let pos = 0;
  for (let i = 0; i < lines.length; i += 1) {
    offsets[i] = pos;
    pos += (lines[i]?.length ?? 0) + 1;
  }
  return offsets;
}

function offsetToPiLineNumber(lineOffsets, offset) {
  let lo = 0;
  let hi = lineOffsets.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    if ((lineOffsets[mid] ?? 0) <= offset) {
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return Math.max(1, hi + 1);
}

function findPiOverlappingAddedLine(startLine, endLine, addedLines) {
  for (let line = startLine; line <= endLine; line += 1) {
    if (addedLines.has(line)) return line;
  }
  return undefined;
}

function computePiAddedLineNumbers(existingContent, proposedContent) {
  const oldLines = existingContent.split(/\r?\n/u);
  const newLines = proposedContent.split(/\r?\n/u);
  let prefix = 0;
  while (prefix < oldLines.length && prefix < newLines.length && oldLines[prefix] === newLines[prefix]) {
    prefix += 1;
  }
  let suffix = 0;
  while (
    suffix < oldLines.length - prefix &&
    suffix < newLines.length - prefix &&
    oldLines[oldLines.length - 1 - suffix] === newLines[newLines.length - 1 - suffix]
  ) {
    suffix += 1;
  }
  const oldMiddle = oldLines.slice(prefix, oldLines.length - suffix);
  const newMiddleStart = prefix;
  const newMiddleEnd = newLines.length - suffix;
  const oldCounts = new Map();
  for (const line of oldMiddle) {
    oldCounts.set(line, (oldCounts.get(line) ?? 0) + 1);
  }
  const added = new Set();
  for (let idx = newMiddleStart; idx < newMiddleEnd; idx += 1) {
    const line = newLines[idx] ?? '';
    const remaining = oldCounts.get(line) ?? 0;
    if (remaining > 0) {
      oldCounts.set(line, remaining - 1);
    } else {
      added.add(idx + 1);
    }
  }
  return added;
}

function tryReadPiExistingFileSync(relPath, cwd) {
  const cleanCwd = nonEmptyTrimmed(cwd);
  if (cleanCwd === undefined) return undefined;
  const roots = [cleanCwd];
  const canonicalRoot = resolveCanonicalProjectRootSync(cleanCwd);
  if (canonicalRoot && canonicalRoot !== cleanCwd) {
    roots.push(canonicalRoot);
  }
  for (const root of roots) {
    try {
      const realRoot = realpathSync(root);
      const target = resolve(realRoot, relPath);
      const realTarget = realpathSync(target);
      const realRel = relative(realRoot, realTarget).replace(/\\/gu, '/');
      if (
        realRel.length === 0 ||
        realRel === '.' ||
        realRel === '..' ||
        realRel.startsWith('../') ||
        isAbsolute(realRel)
      ) {
        continue;
      }
      const info = statSync(realTarget);
      if (!info.isFile() || info.size > PI_MAX_DIFF_DISK_BYTES) continue;
      return readFileSync(realTarget, 'utf8');
    } catch {
      continue;
    }
  }
  return undefined;
}

function applyPiReplacementsInMemory(existing, replacements) {
  let current = existing;
  let appliedCount = 0;
  for (const op of replacements) {
    if (typeof op.oldText !== 'string' || op.oldText.length === 0) continue;
    if (op.replaceAll === true) {
      if (current.includes(op.oldText)) {
        current = current.split(op.oldText).join(op.newText);
        appliedCount += 1;
      }
      continue;
    }
    const idx = current.indexOf(op.oldText);
    if (idx >= 0) {
      current = `${current.slice(0, idx)}${op.newText}${current.slice(idx + op.oldText.length)}`;
      appliedCount += 1;
    }
  }
  return { content: current, appliedCount };
}

function extractPiMutatedEntries(toolName, rawInput, cwd) {
  const obj = asPlainObject(rawInput);
  if (!obj) return [];
  const byPath = new Map();
  const ensureEntry = (rawPath) => {
    if (typeof rawPath !== 'string' || rawPath.trim().length === 0) return undefined;
    const rel = toPiRelativePolicyPath(rawPath, cwd);
    if (rel.length === 0) return undefined;
    let entry = byPath.get(rel);
    if (!entry) {
      entry = {
        chunks: [],
        replacements: [],
        patchContextChunks: [],
        patchContextAddedLineNumbers: new Set(),
      };
      byPath.set(rel, entry);
    }
    return entry;
  };
  const record = (rawPath, chunk, oldText, replaceAll) => {
    const entry = ensureEntry(rawPath);
    if (!entry) return;
    if (typeof chunk === 'string' && chunk.length > 0) {
      entry.chunks.push(chunk);
    }
    if (typeof oldText === 'string' && oldText.length > 0 && typeof chunk === 'string') {
      entry.replacements.push({ oldText, newText: chunk, replaceAll: replaceAll === true });
    }
  };
  const recordPatchContext = (rawPath, contextLines) => {
    const entry = ensureEntry(rawPath);
    if (!entry || contextLines.length === 0) return;
    let lineNo = entry.patchContextChunks.length;
    for (const item of contextLines) {
      lineNo += 1;
      entry.patchContextChunks.push(item.text);
      if (item.added) {
        entry.patchContextAddedLineNumbers.add(lineNo);
      }
    }
  };

  const pathKeys = ['path', 'file_path', 'filePath', 'target_file', 'TargetFile', 'notebook_path', 'file'];
  const contentKeys = [
    'content',
    'newText',
    'new_string',
    'new_str',
    'replacement',
    'Replacement',
    'ReplacementContent',
    'new_source',
    'file_text',
  ];
  const oldKeys = [
    'oldText',
    'old_string',
    'old_str',
    'target',
    'Target',
    'TargetContent',
    'old_source',
  ];
  const pickRaw = (rec, keys) => {
    for (const k of keys) {
      if (typeof rec[k] === 'string' && rec[k].length > 0) return rec[k];
    }
    return undefined;
  };
  const pickRawAllowEmpty = (rec, keys) => {
    for (const k of keys) {
      if (typeof rec[k] === 'string') return rec[k];
    }
    return undefined;
  };

  const topPath = pickFirstString(obj, pathKeys);
  const directContent = pickRawAllowEmpty(obj, contentKeys);
  const directOld = pickRaw(obj, oldKeys);
  const topReplaceAll = obj.replace_all === true || obj.replaceAll === true;
  if (topPath !== undefined) {
    record(topPath, directContent, directOld, topReplaceAll);
  }

  for (const listKey of ['edits', 'Edits', 'ReplacementChunks']) {
    if (Array.isArray(obj[listKey])) {
      for (const item of obj[listKey]) {
        const editObj = asPlainObject(item);
        if (!editObj) continue;
        record(
          pickFirstString(editObj, pathKeys) ?? topPath,
          pickRawAllowEmpty(editObj, contentKeys),
          pickRaw(editObj, oldKeys),
          editObj.replace_all === true || editObj.replaceAll === true,
        );
      }
    }
  }

  const patchText = pickRaw(obj, ['input', 'patch', 'diff']);
  if (patchText !== undefined && (toolName === 'apply_patch' || toolName === 'patch_file')) {
    let currentFile = topPath;
    let addedLines = [];
    let contextLines = [];
    const flush = () => {
      if (currentFile !== undefined) {
        record(currentFile, addedLines.length > 0 ? addedLines.join('\n') : undefined);
        if (addedLines.length > 0 && contextLines.length > 0) {
          recordPatchContext(currentFile, contextLines);
        }
      }
      addedLines = [];
      contextLines = [];
    };
    for (const line of patchText.split(/\r?\n/u)) {
      const codexFile = /^\*{3}\s+(?:Update|Add|Delete)\s+File:\s*(.+)$/u.exec(line);
      if (codexFile?.[1]) {
        flush();
        currentFile = codexFile[1].trim();
        record(currentFile);
        continue;
      }
      const plusHeader = /^\+\+\+\s+(.+)$/u.exec(line);
      if (plusHeader?.[1]) {
        flush();
        const rawTarget = (plusHeader[1].split('\t')[0] ?? '').trim();
        if (rawTarget !== '/dev/null' && rawTarget.length > 0) {
          currentFile = rawTarget.startsWith('b/') ? rawTarget.slice(2) : rawTarget;
          record(currentFile);
        }
        continue;
      }
      if (currentFile !== undefined && line.startsWith('+') && !line.startsWith('+++')) {
        const text = line.slice(1);
        addedLines.push(text);
        contextLines.push({ text, added: true });
      } else if (currentFile !== undefined && line.startsWith(' ')) {
        contextLines.push({ text: line.slice(1), added: false });
      }
    }
    flush();
  }

  const out = [];
  for (const [filePath, entry] of byPath.entries()) {
    const patchContext =
      entry.patchContextChunks.length > 0
        ? {
            patchContextContent: entry.patchContextChunks.join('\n'),
            patchContextAddedLineNumbers: entry.patchContextAddedLineNumbers,
          }
        : {};
    out.push({
      path: filePath,
      ...(entry.chunks.length > 0 ? { content: entry.chunks.join('\n') } : {}),
      replacements: entry.replacements,
      ...patchContext,
    });
  }
  return out;
}

function extractPiMutatedFiles(toolName, rawInput, cwd) {
  return extractPiMutatedEntries(toolName, rawInput, cwd).map((entry) =>
    entry.content !== undefined ? { path: entry.path, content: entry.content } : { path: entry.path },
  );
}

export function overlayPiDiskContextForMultilineRules(mutatedEntries, rulesOrPolicy, cwd) {
  if (!Array.isArray(mutatedEntries) || mutatedEntries.length === 0) return [];
  const rules = Array.isArray(rulesOrPolicy)
    ? rulesOrPolicy
    : Array.isArray(rulesOrPolicy?.codeRules)
      ? rulesOrPolicy.codeRules
      : [];
  const multilineRules = rules.filter(
    (rule) => rule && rule.enabled !== false && canPiForbidPatternSpanLines(rule.forbidPattern),
  );
  if (multilineRules.length === 0) {
    return mutatedEntries;
  }

  const hasCwd = typeof cwd === 'string' && cwd.trim().length > 0;
  return mutatedEntries.map((file) => {
    const relPath = normalizePiPolicyPath(file?.path);
    const governedByMultiline =
      relPath.length > 0 &&
      multilineRules.some(
        (rule) => matchAnyPiGlob(relPath, rule.files) && !matchAnyPiGlob(relPath, rule.exclude),
      );
    if (!governedByMultiline) return file;

    if (hasCwd && Array.isArray(file.replacements) && file.replacements.length > 0) {
      const existing = tryReadPiExistingFileSync(relPath, cwd);
      if (existing !== undefined) {
        const simulated = applyPiReplacementsInMemory(existing, file.replacements);
        if (simulated.appliedCount > 0) {
          return {
            path: file.path,
            content: simulated.content,
            addedLineNumbers: computePiAddedLineNumbers(existing, simulated.content),
            restrictForbidToAddedLines: true,
          };
        }
      }
    }

    if (
      typeof file.patchContextContent === 'string' &&
      file.patchContextAddedLineNumbers instanceof Set &&
      file.patchContextAddedLineNumbers.size > 0
    ) {
      return {
        path: file.path,
        content: file.patchContextContent,
        addedLineNumbers: file.patchContextAddedLineNumbers,
        restrictForbidToAddedLines: true,
      };
    }

    return file;
  });
}

/**
 * 纯函数：评估 `.agentpulse/rules.json` 的 `codeRules`（`protectPath` + 单行/跨行 `forbidPattern`）。
 */
export function evaluatePiCodeRules(mutatedFiles, rulesOrPolicy) {
  if (!Array.isArray(mutatedFiles) || mutatedFiles.length === 0) return [];
  const rules = Array.isArray(rulesOrPolicy)
    ? rulesOrPolicy
    : Array.isArray(rulesOrPolicy?.codeRules)
      ? rulesOrPolicy.codeRules
      : [];
  if (rules.length === 0) return [];

  const violations = [];
  for (const rule of rules) {
    if (!rule || rule.enabled === false) continue;
    let forbidRegex;
    let multilineForbidRegex;
    if (typeof rule.forbidPattern === 'string' && rule.forbidPattern.trim().length > 0) {
      try {
        forbidRegex = new RegExp(rule.forbidPattern, 'u');
      } catch {
        forbidRegex = undefined;
      }
      if (forbidRegex && canPiForbidPatternSpanLines(rule.forbidPattern)) {
        try {
          multilineForbidRegex = new RegExp(rule.forbidPattern, 'gmu');
        } catch {
          multilineForbidRegex = undefined;
        }
      }
    }
    const ignoreComments = rule.ignoreCommentLines !== false;

    for (const file of mutatedFiles) {
      const relPath = normalizePiPolicyPath(file?.path);
      if (relPath.length === 0) continue;
      if (!matchAnyPiGlob(relPath, rule.files)) continue;
      if (matchAnyPiGlob(relPath, rule.exclude)) continue;

      const slashIdx = relPath.lastIndexOf('/');
      const fileName = slashIdx >= 0 ? relPath.slice(slashIdx + 1) : relPath;
      const severity = rule.severity === 'amber' ? 'amber' : 'red';

      if (rule.protectPath === true) {
        violations.push({
          ruleId: rule.id,
          kind: 'path',
          severity,
          filePath: relPath,
          reason: `${rule.reason}（${fileName}）`,
          fixPrompt:
            rule.fixHint ??
            `文件 ${relPath} 命中受保护路径红线「${rule.id}」（${rule.reason}），请确认是否误改，如非必要请还原该文件改动。`,
          ...(rule.assetId === undefined ? {} : { assetId: rule.assetId }),
        });
        continue;
      }

      if (!forbidRegex || typeof file.content !== 'string' || file.content.length === 0) {
        continue;
      }

      const restrictToAdded =
        file.restrictForbidToAddedLines === true && file.addedLineNumbers instanceof Set;
      const addedLines = file.addedLineNumbers;
      const rawLines = file.content.split(/\r?\n/u);
      const maskedContent = maskPiCodeForForbidPattern(
        relPath,
        file.content,
        ignoreComments,
        rule.forbidPattern,
      );
      const scanLines = maskedContent.split(/\r?\n/u);

      let reported = false;
      for (let idx = 0; idx < rawLines.length; idx += 1) {
        const lineNo = idx + 1;
        if (restrictToAdded && !addedLines.has(lineNo)) continue;
        const rawLine = rawLines[idx] ?? '';
        const scanLine = scanLines[idx] ?? '';
        if (scanLine.trim().length === 0) continue;
        if (forbidRegex.test(scanLine)) {
          const snippet = clipCodeSnippet(rawLine, 64);
          violations.push({
            ruleId: rule.id,
            kind: 'code',
            severity,
            filePath: relPath,
            line: lineNo,
            snippet,
            reason: `${rule.reason}（${fileName}:${lineNo}）`,
            fixPrompt:
              rule.fixHint ??
              `文件 ${relPath}:${lineNo} 触发仓库红线「${rule.id}」（${rule.reason}），命中代码：\`${snippet}\`。请按规范重构该处并重新校验。`,
            ...(rule.assetId === undefined ? {} : { assetId: rule.assetId }),
          });
          reported = true;
          break;
        }
      }

      if (!reported && multilineForbidRegex && scanLines.length > 1) {
        const joinedScan = scanLines.join('\n');
        const lineOffsets = computePiLineStartOffsets(scanLines);
        multilineForbidRegex.lastIndex = 0;
        let iterations = 0;
        let match;
        while (
          (match = multilineForbidRegex.exec(joinedScan)) !== null &&
          iterations < PI_MAX_MULTILINE_FORBID_MATCHES
        ) {
          iterations += 1;
          const matchText = match[0] ?? '';
          if (matchText.length === 0) {
            multilineForbidRegex.lastIndex += 1;
            continue;
          }
          const startOffset = match.index;
          const endOffset = startOffset + matchText.length - 1;
          const startLine = offsetToPiLineNumber(lineOffsets, startOffset);
          const endLine = offsetToPiLineNumber(lineOffsets, endOffset);
          let reportLine = startLine;
          if (restrictToAdded) {
            const overlap = findPiOverlappingAddedLine(startLine, endLine, addedLines);
            if (overlap === undefined) continue;
            reportLine = overlap;
          }
          const snippet = clipCodeSnippet(
            rawLines.slice(startLine - 1, Math.min(endLine, startLine + 2)).join(' '),
            64,
          );
          violations.push({
            ruleId: rule.id,
            kind: 'code',
            severity,
            filePath: relPath,
            line: reportLine,
            snippet,
            reason: `${rule.reason}（${fileName}:${reportLine}）`,
            fixPrompt:
              rule.fixHint ??
              `文件 ${relPath}:${reportLine} 触发仓库红线「${rule.id}」（${rule.reason}），命中代码：\`${snippet}\`。请按规范重构该处并重新校验。`,
            ...(rule.assetId === undefined ? {} : { assetId: rule.assetId }),
          });
          break;
        }
      }
    }
  }

  return violations.sort((a, b) => {
    if (a.severity !== b.severity) return a.severity === 'red' ? -1 : 1;
    return String(a.ruleId).localeCompare(String(b.ruleId));
  });
}

const PI_POLICY_HITS_DDL = `
CREATE TABLE IF NOT EXISTS policy_hits (
  hit_id      TEXT PRIMARY KEY,
  timestamp   INTEGER NOT NULL,
  agent       TEXT NOT NULL,
  project_key TEXT,
  rule_id     TEXT NOT NULL,
  rule_kind   TEXT NOT NULL,
  decision    TEXT NOT NULL,
  tool_name   TEXT,
  target      TEXT,
  asset_id    TEXT
);
CREATE INDEX IF NOT EXISTS idx_policy_hits_rule ON policy_hits(rule_id, timestamp DESC);
CREATE INDEX IF NOT EXISTS idx_policy_hits_ts ON policy_hits(timestamp DESC);
`;

let cachedNodeSqliteModule;

async function loadNodeSqliteModule() {
  if (cachedNodeSqliteModule !== undefined) return cachedNodeSqliteModule;
  try {
    cachedNodeSqliteModule = await import('node:sqlite');
  } catch {
    cachedNodeSqliteModule = null;
  }
  return cachedNodeSqliteModule;
}

function normalizePolicyHitOptionalString(value, maxLen = 240) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (trimmed.length === 0) return null;
  return trimmed.length > maxLen ? trimmed.slice(0, maxLen) : trimmed;
}

/**
 * Best-effort 将 Pi 策略命中记录写入 `~/.smartflow/trace.db` 的 `policy_hits` 表（zero-dep, fail-open）。
 * 支持传入 `dbPath` 或设置 `AGENT_PULSE_POLICY_DB_PATH` / `VIGIL_POLICY_DB_PATH` 环境变量用于测试隔离。
 */
export async function recordPiPolicyHitBestEffort(hit, dbPath) {
  const explicitDbPath =
    nonEmptyTrimmed(dbPath) ??
    nonEmptyTrimmed(process.env.AGENT_PULSE_POLICY_DB_PATH) ??
    nonEmptyTrimmed(process.env.VIGIL_POLICY_DB_PATH);

  if (
    explicitDbPath === undefined &&
    (process.env.VITEST === 'true' || process.env.NODE_ENV === 'test')
  ) {
    return false;
  }

  const resolvedDbPath = explicitDbPath ?? join(homedir(), '.smartflow', 'trace.db');
  let db;
  try {
    if (!existsSync(dirname(resolvedDbPath))) {
      return false;
    }
    const sqlite = await loadNodeSqliteModule();
    const DatabaseSync = sqlite?.DatabaseSync;
    if (typeof DatabaseSync !== 'function') {
      return false;
    }

    db = new DatabaseSync(resolvedDbPath);
    db.exec('PRAGMA busy_timeout = 500;');
    db.exec(PI_POLICY_HITS_DDL);

    const hitId = nonEmptyTrimmed(hit?.hitId) ?? `hit_${randomUUID()}`;
    const timestamp =
      typeof hit?.timestamp === 'number' && Number.isFinite(hit.timestamp)
        ? Math.trunc(hit.timestamp)
        : Date.now();
    const agent = nonEmptyTrimmed(hit?.agent) ?? AGENT_TYPE;
    const ruleId = nonEmptyTrimmed(hit?.ruleId) ?? 'unknown';
    const ruleKind =
      hit?.ruleKind === 'code_rule' ||
      hit?.ruleKind === 'command_guard' ||
      hit?.ruleKind === 'delivery_contract' ||
      hit?.ruleKind === 'efficiency_guard' ||
      hit?.ruleKind === 'security_guard' ||
      hit?.ruleKind === 'skill_runtime' ||
      hit?.ruleKind === 'file_hint' ||
      hit?.ruleKind === 'other'
        ? hit.ruleKind
        : 'other';
    const decision =
      hit?.decision === 'deny' ||
      hit?.decision === 'confirm' ||
      hit?.decision === 'allow' ||
      hit?.decision === 'warn'
        ? hit.decision
        : 'deny';

    db.prepare(
      `INSERT OR IGNORE INTO policy_hits (
         hit_id, timestamp, agent, project_key, rule_id, rule_kind,
         decision, tool_name, target, asset_id
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      hitId,
      timestamp,
      agent,
      normalizePolicyHitOptionalString(hit?.projectKey, 160),
      ruleId,
      ruleKind,
      decision,
      normalizePolicyHitOptionalString(hit?.toolName, 120),
      normalizePolicyHitOptionalString(hit?.target, 240),
      normalizePolicyHitOptionalString(hit?.assetId, 160),
    );
    return true;
  } catch {
    return false;
  } finally {
    if (db !== undefined) {
      try {
        db.close();
      } catch {
        /* 忽略关闭异常 */
      }
    }
  }
}

export const AGENT_TYPE = 'pi';
export const UPDATE_STEPS_TOOL_NAME = 'update_steps';
const MAX_PLAN_STEPS = 12;
const MAX_PLAN_TITLE_LENGTH = 120;
const TYPEBOX_KIND = Symbol.for('TypeBox.Kind');
const PLAN_STEP_STATUSES = new Set(['pending', 'in_progress', 'done', 'skipped', 'failed']);

function tStr(opts = {}) {
  return { [TYPEBOX_KIND]: 'String', type: 'string', ...opts };
}

function tArr(items, opts = {}) {
  return { [TYPEBOX_KIND]: 'Array', type: 'array', items, ...opts };
}

function tObj(properties, required = [], opts = {}) {
  return {
    [TYPEBOX_KIND]: 'Object',
    type: 'object',
    properties,
    ...(required.length > 0 ? { required } : {}),
    additionalProperties: false,
    ...opts,
  };
}

function clipPlanTitle(value) {
  if (typeof value !== 'string') return undefined;
  const normalized = value.replace(/\s+/g, ' ').trim();
  if (normalized.length === 0) return undefined;
  return normalized.length > MAX_PLAN_TITLE_LENGTH
    ? normalized.slice(0, MAX_PLAN_TITLE_LENGTH - 1) + '…'
    : normalized;
}

function normalizePlanStepStatus(raw) {
  if (typeof raw !== 'string') return 'pending';
  const normalized = raw.trim().toLowerCase();
  if (normalized === 'completed' || normalized === 'done') return 'done';
  if (normalized === 'in_progress' || normalized === 'running') return 'in_progress';
  if (normalized === 'skipped') return 'skipped';
  if (normalized === 'failed' || normalized === 'error') return 'failed';
  return PLAN_STEP_STATUSES.has(normalized) ? normalized : 'pending';
}

export function normalizePlanSteps(rawSteps) {
  if (!Array.isArray(rawSteps)) return [];
  const steps = [];
  for (const item of rawSteps) {
    if (steps.length >= MAX_PLAN_STEPS) break;
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const title = clipPlanTitle(item.title ?? item.content ?? item.step);
    if (title === undefined) continue;
    steps.push({
      title,
      status: normalizePlanStepStatus(item.status),
    });
  }
  return steps;
}

const UPDATE_STEPS_PARAMETERS = tObj(
  {
    steps: tArr(
      tObj(
        {
          title: tStr({ description: 'Short imperative step title (2-8 words)' }),
          status: tStr({
            enum: ['pending', 'in_progress', 'done', 'skipped', 'failed'],
            description: 'Current status of the step',
          }),
        },
        ['title', 'status'],
      ),
      {
        maxItems: MAX_PLAN_STEPS,
        description: 'Full ordered list of steps (3 to 8 steps recommended, max 12)',
      },
    ),
  },
  ['steps'],
);

// ============================================================================
// Socket 路径解析与安全校验
// ============================================================================

function currentUid() {
  try {
    return typeof process.getuid === 'function' ? process.getuid() : 0;
  } catch {
    return 0;
  }
}

/** 与 Daemon 侧 defaultSocketPath() 完全对齐的路径解析。 */
export function resolveSocketPath() {
  const fromEnv = process.env.AGENT_PULSE_SOCKET_PATH;
  if (typeof fromEnv === 'string' && fromEnv.trim().length > 0) {
    return fromEnv.trim();
  }
  // 单元测试进程未显式指定 socket 时必须隔离，严禁误连宿主机线上 Daemon 产生幽灵任务卡片。
  if (process.env.VITEST === 'true' || process.env.VITEST === '1') {
    return '/tmp/agent-pulse-vitest-isolated-' + process.pid + '.sock';
  }
  if (process.platform === 'win32') {
    return WINDOWS_PIPE_PREFIX + 'agent-pulse';
  }
  return '/tmp/agent-pulse-' + currentUid() + '.sock';
}

/**
 * 判断 socket 文件是否归当前用户所有。
 * 使用 lstat（不跟随符号链接）：符号链接 / 普通文件 / 目录一律视为不可信。
 * 任何异常（文件不存在、权限不足、平台不支持）都返回 false，调用方静默跳过。
 */
export function socketIsOwnedByUser(
  socketPath,
  lstat = lstatSync,
  uid = currentUid(),
) {
  if (typeof socketPath !== 'string' || socketPath.length === 0) return false;
  // Windows named pipe 不走文件属性，访问控制由管道 ACL 负责。
  if (socketPath.startsWith(WINDOWS_PIPE_PREFIX)) return true;
  try {
    const stats = lstat(socketPath);
    if (stats === null || typeof stats !== 'object') return false;
    if (typeof stats.isSymbolicLink === 'function' && stats.isSymbolicLink()) {
      return false;
    }
    if (typeof stats.isSocket === 'function' && !stats.isSocket()) return false;
    const ownerUid = Number(stats.uid);
    if (!Number.isFinite(ownerUid)) return false;
    return ownerUid === Number(uid);
  } catch {
    return false;
  }
}

// ============================================================================
// 字段抽取小工具（全部防御式：ctx / event 可能是 undefined 或半截对象）
// ============================================================================

function callSoft(target, method) {
  try {
    if (target === undefined || target === null) return undefined;
    const fn = target[method];
    if (typeof fn !== 'function') return undefined;
    const value = fn.call(target);
    return typeof value === 'string' && value.length > 0 ? value : undefined;
  } catch {
    return undefined;
  }
}

function clip(value) {
  if (typeof value !== 'string') return undefined;
  const normalized = value.replace(/\s+/g, ' ').trim();
  if (normalized.length === 0) return undefined;
  return normalized.length > MAX_SNIPPET_LENGTH
    ? normalized.slice(0, MAX_SNIPPET_LENGTH - 1) + '…'
    : normalized;
}

function messageText(value) {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) {
    const parts = [];
    for (const item of value) {
      if (typeof item === 'string') parts.push(item);
      else if (item && typeof item === 'object' && typeof item.text === 'string') {
        parts.push(item.text);
      }
    }
    return parts.join(' ');
  }
  if (value && typeof value === 'object' && typeof value.text === 'string') {
    return value.text;
  }
  return undefined;
}

/** 从工具入参里提炼"人类可读的一行摘要"，绝不读取文件内容。 */
function describeToolArgs(args) {
  const out = {};
  if (!args || typeof args !== 'object') return out;
  const command = args.command ?? args.cmd ?? args.script ?? args.script_command;
  const commandSnippet = clip(messageText(command));
  if (commandSnippet !== undefined) out.commandSnippet = commandSnippet;
  const targetPath =
    args.path ?? args.file_path ?? args.filePath ?? args.target ?? args.dir ?? args.cwd;
  const targetSnippet = clip(messageText(targetPath));
  if (targetSnippet !== undefined) out.targetPath = targetSnippet;
  return out;
}

function sessionIdOf(ctx) {
  return (
    callSoft(ctx?.sessionManager, 'getSessionId') ??
    callSoft(ctx, 'getSessionId') ??
    'unknown'
  );
}

function sessionPathOf(ctx) {
  return (
    callSoft(ctx?.sessionManager, 'getSessionFile') ??
    callSoft(ctx, 'getSessionFile')
  );
}

function cwdOf(ctx) {
  return (
    callSoft(ctx?.sessionManager, 'getCwd') ??
    callSoft(ctx, 'getCwd') ??
    nonEmptyTrimmed(ctx?.cwd) ??
    callSoft(ctx, 'cwd') ??
    (typeof process.cwd === 'function' ? process.cwd() : undefined)
  );
}

function parentSessionIdOf() {
  const value = process.env.PI_SUBAGENT_PARENT_SESSION;
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined;
}

const TERMINAL_SUBPROCESS_TIMEOUT_MS = 80;
let cachedDetectedTtyLoaded = false;
let cachedDetectedTty = undefined;
const cachedTmuxClientTtyByPane = new Map();

function nonEmptyBeaconEnv(env, key) {
  const raw = env?.[key];
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function normalizeBeaconTty(raw) {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (
    trimmed.length === 0 ||
    trimmed === '?' ||
    trimmed === '??' ||
    trimmed === 'tty' ||
    trimmed === '/dev/tty'
  ) {
    return undefined;
  }
  return trimmed.startsWith('/') ? trimmed : `/dev/${trimmed}`;
}

function detectBeaconFdTty() {
  for (const fdPath of ['/dev/fd/0', '/dev/fd/1', '/dev/fd/2']) {
    try {
      const target = readlinkSync(fdPath).trim();
      if (
        target !== '/dev/tty' &&
        (target.startsWith('/dev/tty') || target.startsWith('/dev/pts/'))
      ) {
        return target;
      }
    } catch {
      /* ignore */
    }
  }
  return undefined;
}

function detectBeaconProcessTty(skipSubprocess) {
  if (skipSubprocess) {
    return detectBeaconFdTty();
  }
  if (cachedDetectedTtyLoaded) {
    return cachedDetectedTty;
  }
  let tty = detectBeaconFdTty();
  if (tty === undefined && typeof process.pid === 'number' && process.pid > 0) {
    try {
      const out = execFileSync('ps', ['-o', 'tty=', '-p', String(process.pid)], {
        encoding: 'utf8',
        timeout: TERMINAL_SUBPROCESS_TIMEOUT_MS,
        stdio: ['ignore', 'pipe', 'ignore'],
      });
      tty = normalizeBeaconTty(out);
    } catch {
      tty = undefined;
    }
  }
  cachedDetectedTtyLoaded = true;
  cachedDetectedTty = tty;
  return tty;
}

function detectBeaconTmuxClientTty(tmuxPane, env) {
  const tmuxEnv = nonEmptyBeaconEnv(env, 'TMUX');
  const cacheKey = `${tmuxPane}\0${tmuxEnv ?? ''}`;
  if (cachedTmuxClientTtyByPane.has(cacheKey)) {
    return cachedTmuxClientTtyByPane.get(cacheKey);
  }
  let clientTty = undefined;
  try {
    const out = execFileSync(
      'tmux',
      ['display-message', '-p', '-t', tmuxPane, '-F', '#{client_tty}'],
      {
        encoding: 'utf8',
        timeout: TERMINAL_SUBPROCESS_TIMEOUT_MS,
        stdio: ['ignore', 'pipe', 'ignore'],
        ...(tmuxEnv === undefined ? {} : { env: { ...process.env, TMUX: tmuxEnv } }),
      },
    );
    clientTty = normalizeBeaconTty(out);
  } catch {
    clientTty = undefined;
  }
  if (cachedTmuxClientTtyByPane.size >= 32) {
    cachedTmuxClientTtyByPane.clear();
  }
  cachedTmuxClientTtyByPane.set(cacheKey, clientTty);
  return clientTty;
}

function inferBeaconTermProgramFromEnv(env) {
  if (
    nonEmptyBeaconEnv(env, 'CMUX_SURFACE_ID') !== undefined ||
    nonEmptyBeaconEnv(env, 'CMUX_WORKSPACE_ID') !== undefined
  ) {
    return 'cmux';
  }
  if (nonEmptyBeaconEnv(env, 'KITTY_WINDOW_ID') !== undefined) {
    return 'kitty';
  }
  if (nonEmptyBeaconEnv(env, 'WEZTERM_PANE') !== undefined) {
    return 'WezTerm';
  }
  if (nonEmptyBeaconEnv(env, 'ITERM_SESSION_ID') !== undefined) {
    return 'iTerm.app';
  }
  const term = nonEmptyBeaconEnv(env, 'TERM')?.toLowerCase();
  if (term === 'xterm-ghostty') {
    return 'ghostty';
  }
  if (term === 'xterm-kitty') {
    return 'kitty';
  }
  return undefined;
}

function extractBeaconItermSessionId(raw) {
  if (raw === undefined) return undefined;
  const colonIdx = raw.indexOf(':');
  if (colonIdx >= 0 && colonIdx + 1 < raw.length) {
    const guid = raw.slice(colonIdx + 1).trim();
    if (guid.length > 0) return guid;
  }
  return raw;
}

function normalizeBeaconZellijPaneId(raw) {
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed.startsWith('plugin_')) {
    return undefined;
  }
  return trimmed;
}

export function captureTerminalHint(env = process.env, opts = {}) {
  try {
    const resolvedEnv = env ?? {};
    const skipSubprocess = opts?.skipSubprocess === true;
    const out = {};

    const termProgram =
      nonEmptyBeaconEnv(resolvedEnv, 'TERM_PROGRAM') ?? inferBeaconTermProgramFromEnv(resolvedEnv);
    if (termProgram !== undefined) {
      out.termProgram = termProgram;
    }

    const termBundleId = nonEmptyBeaconEnv(resolvedEnv, '__CFBundleIdentifier');
    if (termBundleId !== undefined) {
      out.termBundleId = termBundleId;
    }

    const tty =
      normalizeBeaconTty(nonEmptyBeaconEnv(resolvedEnv, 'SSH_TTY') ?? nonEmptyBeaconEnv(resolvedEnv, 'TTY')) ??
      detectBeaconProcessTty(skipSubprocess);
    if (tty !== undefined) {
      out.tty = tty;
    }

    const tmuxPane = nonEmptyBeaconEnv(resolvedEnv, 'TMUX_PANE');
    if (tmuxPane !== undefined) {
      out.tmuxPane = tmuxPane;
      if (!skipSubprocess) {
        const tmuxClientTty = detectBeaconTmuxClientTty(tmuxPane, resolvedEnv);
        if (tmuxClientTty !== undefined) {
          out.tmuxClientTty = tmuxClientTty;
        }
      }
    }

    const itermSessionId = extractBeaconItermSessionId(
      nonEmptyBeaconEnv(resolvedEnv, 'ITERM_SESSION_ID'),
    );
    if (itermSessionId !== undefined) {
      out.itermSessionId = itermSessionId;
    }

    const weztermPane = nonEmptyBeaconEnv(resolvedEnv, 'WEZTERM_PANE');
    if (weztermPane !== undefined) {
      out.weztermPane = weztermPane;
    }

    const kittyWindowId = nonEmptyBeaconEnv(resolvedEnv, 'KITTY_WINDOW_ID');
    if (kittyWindowId !== undefined) {
      out.kittyWindowId = kittyWindowId;
    }

    const zellijPaneId = normalizeBeaconZellijPaneId(nonEmptyBeaconEnv(resolvedEnv, 'ZELLIJ_PANE_ID'));
    if (zellijPaneId !== undefined) {
      out.zellijPaneId = zellijPaneId;
    }

    const cmuxSurfaceId = nonEmptyBeaconEnv(resolvedEnv, 'CMUX_SURFACE_ID');
    if (cmuxSurfaceId !== undefined) {
      out.cmuxSurfaceId = cmuxSurfaceId;
    }

    if (typeof process.pid === 'number' && process.pid > 0) {
      out.hostPid = process.pid;
    }
    return Object.keys(out).length > 0 ? out : undefined;
  } catch {
    return undefined;
  }
}

// ============================================================================
// Beacon 事件构造与发送
// ============================================================================

const sessionSubagentTypes = new Map();
const sessionAlwaysAllowMap = new Map();
const sessionHandbookHinted = new Set();
const piLargeReadLedger = new Map();
const piErrorLoopState = new Map();
const piToolCallCommands = new Map();
const piToolUpdateHeartbeatAt = new Map();

const PI_LARGE_READ_MIN_BYTES = 12_288;
const PI_LARGE_READ_WINDOW_MS = 15 * 60_000;
const PI_LARGE_READ_ESCAPE_MS = 60_000;
const PI_MAX_LARGE_READ_ENTRIES = 40;
const PI_ERROR_LOOP_WINDOW_MS = 5 * 60_000;
const PI_ERROR_LOOP_MIN_FAILURES = 2;
const PI_GIANT_CAT_MIN_BYTES = 65_536;
const PI_MAX_TOOL_CALL_COMMANDS = 100;
const TOOL_UPDATE_HEARTBEAT_MS = 5_000;
const PI_LARGE_DIR_NAMES = [
  'node_modules',
  '.git',
  'target',
  'DerivedData',
  '.build',
  'dist',
  'build',
  'vendor',
  '.venv',
  'venv',
  '__pycache__',
  '.next',
  'Pods',
];
const PI_LARGE_DIR_NAME_SET = new Set(PI_LARGE_DIR_NAMES);
const PI_NARROWING_PIPE_COMMANDS = new Set([
  'head',
  'tail',
  'sed',
  'awk',
  'grep',
  'rg',
  'wc',
  'jq',
  'cut',
  'less',
  'more',
]);
const PI_WRAPPER_COMMANDS = new Set(['env', 'command', 'time', 'nohup', 'nice']);
const PI_HANG_EXEMPT_WRAPPERS = new Set(['nohup', 'tmux', 'screen', 'timeout', 'gtimeout']);
const PI_HANG_PASSTHROUGH_WRAPPERS = new Set(['env', 'command', 'time', 'nice', 'sudo']);
const PI_GREP_VALUE_FLAGS = new Set([
  '-e',
  '--regexp',
  '-f',
  '--file',
  '-m',
  '--max-count',
  '-A',
  '--after-context',
  '-B',
  '--before-context',
  '-C',
  '--context',
  '-d',
  '--directories',
  '-D',
  '--devices',
  '--include',
  '--exclude',
  '--exclude-from',
  '--exclude-dir',
  '--label',
  '--binary-files',
  '--color',
  '--colour',
]);
const PI_KNOWN_EXTENSIONLESS_FILES = new Set([
  'Makefile',
  'makefile',
  'GNUmakefile',
  'Dockerfile',
  'Containerfile',
  'Jenkinsfile',
  'Procfile',
  'Vagrantfile',
  'Rakefile',
  'Gemfile',
  'Podfile',
  'Cartfile',
  'Brewfile',
  'README',
  'LICENSE',
  'CHANGELOG',
  'NOTICE',
  'AUTHORS',
]);
const PI_SLICE_READ_KEYS = [
  'offset',
  'limit',
  'StartLine',
  'EndLine',
  'start_line',
  'end_line',
  'startLine',
  'endLine',
  'ByteOffset',
  'byte_offset',
  'lines',
  'line_range',
  'view_range',
];
const PI_READ_PATH_KEYS = [
  'path',
  'file_path',
  'Path',
  'AbsolutePath',
  'target_file',
  'TargetFile',
  'filePath',
  'file',
];
const PI_LEADING_CD_PREFIX_RE =
  /^\s*cd(?:\s+(?:-[PL]|--))?\s+(?:"[^"]*"|'[^']*'|(?:\\.|[^\s;&|\\])+)\s*(?:&&|;)\s*/u;

function hasPiSliceValue(value) {
  if (value === undefined || value === null) return false;
  if (typeof value === 'number') return Number.isFinite(value);
  if (typeof value === 'string') return value.trim().length > 0;
  if (Array.isArray(value)) return value.length > 0;
  if (typeof value === 'boolean') return value;
  if (typeof value === 'object') return Object.keys(value).length > 0;
  return false;
}

function isPiSlicedRead(input) {
  const obj = asPlainObject(input);
  if (!obj) return false;
  return PI_SLICE_READ_KEYS.some((key) => hasPiSliceValue(obj[key]));
}

function clipPiTarget(text, max = 160) {
  const collapsed = String(text ?? '').replace(/\s+/gu, ' ').trim();
  return collapsed.length <= max ? collapsed : collapsed.slice(0, max);
}

function splitPiShellSegments(command) {
  const segments = [];
  let current = '';
  let quote = null;
  let escaped = false;
  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i];
    if (escaped) {
      current += ch;
      escaped = false;
      continue;
    }
    if (ch === '\\' && quote !== "'") {
      current += ch;
      escaped = true;
      continue;
    }
    if (quote !== null) {
      current += ch;
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      current += ch;
      continue;
    }
    const next = command[i + 1];
    if ((ch === '&' && next === '&') || (ch === '|' && next === '|')) {
      if (current.trim().length > 0) segments.push(current.trim());
      current = '';
      i += 1;
      continue;
    }
    if (ch === ';' || ch === '\n') {
      if (current.trim().length > 0) segments.push(current.trim());
      current = '';
      continue;
    }
    current += ch;
  }
  if (current.trim().length > 0) segments.push(current.trim());
  return segments;
}

function splitPiPipelineStages(segment) {
  const stages = [];
  let current = '';
  let quote = null;
  let escaped = false;
  for (let i = 0; i < segment.length; i += 1) {
    const ch = segment[i];
    if (escaped) {
      current += ch;
      escaped = false;
      continue;
    }
    if (ch === '\\' && quote !== "'") {
      current += ch;
      escaped = true;
      continue;
    }
    if (quote !== null) {
      current += ch;
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      current += ch;
      continue;
    }
    if (ch === '|' && segment[i + 1] !== '|') {
      if (current.trim().length > 0) stages.push(current.trim());
      current = '';
      continue;
    }
    current += ch;
  }
  if (current.trim().length > 0) stages.push(current.trim());
  return stages;
}

function tokenizePiStage(stage) {
  const tokens = [];
  let current = '';
  let hasToken = false;
  let wasQuoted = false;
  let quote = null;
  let escaped = false;
  for (let i = 0; i < stage.length; i += 1) {
    const ch = stage[i];
    if (escaped) {
      current += ch;
      hasToken = true;
      escaped = false;
      continue;
    }
    if (ch === '\\' && quote !== "'") {
      escaped = true;
      hasToken = true;
      continue;
    }
    if (quote !== null) {
      if (ch === quote) quote = null;
      else current += ch;
      hasToken = true;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      wasQuoted = true;
      hasToken = true;
      continue;
    }
    if (/\s/u.test(ch)) {
      if (hasToken) {
        tokens.push({ value: current, quoted: wasQuoted });
        current = '';
        hasToken = false;
        wasQuoted = false;
      }
      continue;
    }
    current += ch;
    hasToken = true;
  }
  if (hasToken) tokens.push({ value: current, quoted: wasQuoted });
  return tokens;
}

function unwrapPiCommandIndex(tokens) {
  let idx = 0;
  while (idx < tokens.length) {
    const token = tokens[idx];
    if (!token.quoted && /^[A-Za-z_][A-Za-z0-9_]*=.*$/u.test(token.value)) {
      idx += 1;
      continue;
    }
    const base = headlessCommandBasename(token.value);
    if (PI_WRAPPER_COMMANDS.has(base)) {
      idx += 1;
      while (idx < tokens.length && tokens[idx].value.startsWith('-')) {
        idx += 1;
      }
      continue;
    }
    break;
  }
  return idx;
}

function hasPiUnquotedRedirectOrHeredoc(segment) {
  let quote = null;
  let escaped = false;
  for (let i = 0; i < segment.length; i += 1) {
    const ch = segment[i];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === '\\' && quote !== "'") {
      escaped = true;
      continue;
    }
    if (quote !== null) {
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (ch === '>' || (ch === '<' && segment[i + 1] === '<')) {
      return true;
    }
  }
  return false;
}

function hasPiUnquotedStdinRedirect(segment) {
  let quote = null;
  let escaped = false;
  for (let i = 0; i < segment.length; i += 1) {
    const ch = segment[i];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === '\\' && quote !== "'") {
      escaped = true;
      continue;
    }
    if (quote !== null) {
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (ch === '<') return true;
  }
  return false;
}

function stripPiRedirectionShellTokens(tokens) {
  const out = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i];
    if (!tok.quoted) {
      if (/^(?:\d*(?:>>?|<<?|<>)|&>>?)$/u.test(tok.value)) {
        i += 1;
        continue;
      }
      if (/^(?:\d*(?:>>?|<<?|<>)|&>>?).+$/u.test(tok.value)) {
        continue;
      }
    }
    out.push(tok);
  }
  return out;
}

function normalizePiTargetPath(target) {
  const replaced = String(target ?? '').trim().replace(/\\/gu, '/');
  if (replaced === '/' || replaced === '.') return replaced;
  const noLeadingDot = replaced.replace(/^\.\//u, '');
  const trimmed = noLeadingDot.replace(/\/+$/u, '');
  return trimmed.length === 0 ? '.' : trimmed;
}

function isPiExplicitSingleFilePath(target) {
  const trimmed = target.trim();
  if (
    trimmed.length === 0 ||
    trimmed === '.' ||
    trimmed === '..' ||
    trimmed.endsWith('/') ||
    trimmed.endsWith('\\') ||
    trimmed.includes('*') ||
    trimmed.includes('?')
  ) {
    return false;
  }
  const base = headlessCommandBasename(trimmed);
  if (PI_KNOWN_EXTENSIONLESS_FILES.has(base)) return true;
  return /^.+?\.[A-Za-z0-9_-]{1,12}$/u.test(base);
}

function isPiShallowSingleLayerWildcard(target) {
  const norm = normalizePiTargetPath(target);
  if (norm.length === 0 || norm.includes('**')) return false;
  if (!norm.includes('*') && !norm.includes('?')) return false;
  if (norm === '*' || norm === '?' || norm.endsWith('/*') || norm.endsWith('/?')) return false;
  const segments = norm.split('/').filter(Boolean);
  if (segments.length === 0) return false;
  const lastSeg = segments[segments.length - 1];
  for (let i = 0; i < segments.length - 1; i += 1) {
    if (segments[i].includes('*') || segments[i].includes('?')) return false;
  }
  return /[*?]/u.test(lastSeg) && lastSeg !== '*' && lastSeg !== '?';
}

function isPiSinglePackageNodeModulesPath(target) {
  const norm = normalizePiTargetPath(target);
  const parts = norm.split('/').filter(Boolean);
  const nmIdx = parts.lastIndexOf('node_modules');
  if (nmIdx < 0 || nmIdx >= parts.length - 1) return false;
  if (parts[parts.length - 1] === 'node_modules') return false;
  const afterNm = parts.slice(nmIdx + 1);
  const firstPkg = afterNm[0];
  if (firstPkg.includes('*') || firstPkg.includes('?')) return false;
  if (firstPkg.startsWith('@')) {
    if (afterNm.length < 2) return false;
    const scopedPkg = afterNm[1];
    return scopedPkg.length > 0 && !scopedPkg.includes('*') && !scopedPkg.includes('?');
  }
  return firstPkg.length > 0;
}

function isPiSafeTargetedPath(target) {
  return (
    isPiExplicitSingleFilePath(target) ||
    isPiShallowSingleLayerWildcard(target) ||
    isPiSinglePackageNodeModulesPath(target)
  );
}

function isPiPathInsideHeavyDir(target) {
  if (isPiSinglePackageNodeModulesPath(target)) return false;
  const norm = normalizePiTargetPath(target);
  if (norm === '.' || norm === '..' || norm === '/') return false;
  const parts = norm.split('/').filter(Boolean);
  return parts.some((seg) => PI_LARGE_DIR_NAME_SET.has(seg));
}

function piPatternMatchesHeavyDir(pattern) {
  return PI_LARGE_DIR_NAMES.some((dir) => {
    const escaped = dir.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
    return new RegExp(`(?:^|[/*])${escaped}(?:$|[/*])`, 'u').test(pattern);
  });
}

function isPiRunawayGrepStage(tokens, cmdIdx) {
  if (cmdIdx >= tokens.length) {
    return { runaway: false, targetRoots: [], targetingIgnoredDir: false };
  }
  const cmdName = headlessCommandBasename(tokens[cmdIdx].value);
  if (cmdName !== 'grep' && cmdName !== 'egrep' && cmdName !== 'fgrep') {
    return { runaway: false, targetRoots: [], targetingIgnoredDir: false };
  }

  let isRecursive = false;
  let hasExcludeLargeDir = false;
  let hasExplicitPatternFlag = false;
  let afterDoubleDash = false;
  const positionalArgs = [];

  for (let i = cmdIdx + 1; i < tokens.length; i += 1) {
    const tok = tokens[i].value;
    if (!afterDoubleDash && tok === '--') {
      afterDoubleDash = true;
      continue;
    }
    if (!afterDoubleDash && tok.startsWith('-') && tok.length > 1) {
      if (tok === '--recursive' || tok === '-d=recurse' || tok === '--directories=recurse') {
        isRecursive = true;
        continue;
      }
      if ((tok === '-d' || tok === '--directories') && tokens[i + 1]?.value === 'recurse') {
        isRecursive = true;
        i += 1;
        continue;
      }
      if (tok.startsWith('--exclude-dir=')) {
        const val = tok.slice('--exclude-dir='.length);
        if (PI_LARGE_DIR_NAMES.some((dir) => val.includes(dir))) hasExcludeLargeDir = true;
        continue;
      }
      if (tok === '--exclude-dir') {
        const val = tokens[i + 1]?.value ?? '';
        if (PI_LARGE_DIR_NAMES.some((dir) => val.includes(dir))) hasExcludeLargeDir = true;
        i += 1;
        continue;
      }
      if (tok === '-e' || tok === '--regexp' || tok === '-f' || tok === '--file') {
        hasExplicitPatternFlag = true;
        i += 1;
        continue;
      }
      if (
        tok.startsWith('--regexp=') ||
        tok.startsWith('--file=') ||
        tok.startsWith('-e') ||
        tok.startsWith('-f')
      ) {
        hasExplicitPatternFlag = true;
        continue;
      }
      if (!tok.startsWith('--') && /^-[A-Za-z0-9]*[rR][A-Za-z0-9]*$/u.test(tok)) {
        isRecursive = true;
        if (tok.includes('e') || tok.includes('f')) {
          hasExplicitPatternFlag = true;
          if (tok.endsWith('e') || tok.endsWith('f')) {
            i += 1;
          }
        }
        continue;
      }
      if (PI_GREP_VALUE_FLAGS.has(tok)) {
        i += 1;
      }
      continue;
    }
    positionalArgs.push(tok);
  }

  if (!isRecursive || hasExcludeLargeDir) {
    return { runaway: false, targetRoots: [], targetingIgnoredDir: false };
  }
  const targetArgs = hasExplicitPatternFlag ? positionalArgs : positionalArgs.slice(1);
  const candidateRoots = targetArgs.length === 0 ? ['.'] : targetArgs;
  const nonSafeRoots = candidateRoots.filter((arg) => !isPiSafeTargetedPath(arg));
  if (nonSafeRoots.length === 0) {
    return { runaway: false, targetRoots: [], targetingIgnoredDir: false };
  }
  const targetingIgnoredDir = nonSafeRoots.some((arg) => isPiPathInsideHeavyDir(arg));
  return {
    runaway: true,
    targetRoots: nonSafeRoots,
    targetingIgnoredDir,
  };
}

function isPiRunawayFindStage(tokens, cmdIdx) {
  if (cmdIdx >= tokens.length) {
    return { runaway: false, targetRoots: [], targetingIgnoredDir: false };
  }
  const cmdName = headlessCommandBasename(tokens[cmdIdx].value);
  if (cmdName !== 'find') {
    return { runaway: false, targetRoots: [], targetingIgnoredDir: false };
  }

  let scanIdx = cmdIdx + 1;
  while (scanIdx < tokens.length) {
    const tok = tokens[scanIdx].value;
    if (tok === '-H' || tok === '-L' || tok === '-P' || tok.startsWith('-O')) {
      scanIdx += 1;
      continue;
    }
    if (tok === '-D') {
      scanIdx += 2;
      continue;
    }
    break;
  }

  const parsedRoots = [];
  while (scanIdx < tokens.length) {
    const tok = tokens[scanIdx].value;
    if (tok.startsWith('-') || tok === '!' || tok === '(' || tok === ',') {
      break;
    }
    parsedRoots.push(tok);
    scanIdx += 1;
  }

  const candidateRoots = parsedRoots.length === 0 ? ['.'] : parsedRoots;
  const nonSafeRoots = candidateRoots.filter((arg) => !isPiSafeTargetedPath(arg));
  if (nonSafeRoots.length === 0) {
    return { runaway: false, targetRoots: [], targetingIgnoredDir: false };
  }
  const targetingIgnoredDir = nonSafeRoots.some((arg) => isPiPathInsideHeavyDir(arg));

  let hasMaxDepth = false;
  let hasPrune = false;
  let hasExplicitLargeDirExclusion = false;

  for (let i = scanIdx; i < tokens.length; i += 1) {
    const tok = tokens[i].value;
    if (tok === '-maxdepth' || tok.startsWith('-maxdepth=')) {
      hasMaxDepth = true;
      break;
    }
    if (tok === '-prune') {
      hasPrune = true;
      break;
    }
    if (tok === '-not' || tok === '!') {
      let offset = i + 1;
      if (tokens[offset]?.value === '(') {
        offset += 1;
      }
      const next = tokens[offset]?.value;
      const pattern = tokens[offset + 1]?.value ?? '';
      if (
        (next === '-path' || next === '-wholename' || next === '-ipath') &&
        piPatternMatchesHeavyDir(pattern)
      ) {
        hasExplicitLargeDirExclusion = true;
        break;
      }
    }
  }
  if (hasMaxDepth || hasPrune || hasExplicitLargeDirExclusion) {
    return { runaway: false, targetRoots: nonSafeRoots, targetingIgnoredDir };
  }
  return {
    runaway: true,
    targetRoots: nonSafeRoots,
    targetingIgnoredDir,
  };
}

function extractPiUnboundedCatTarget(command) {
  if (typeof command !== 'string' || command.trim().length === 0) return undefined;
  const segments = splitPiShellSegments(command);
  let idx = 0;
  while (idx < segments.length) {
    const tokens = tokenizePiStage(segments[idx]);
    const cmdIdx = unwrapPiCommandIndex(tokens);
    if (cmdIdx < tokens.length && headlessCommandBasename(tokens[cmdIdx].value) === 'cd') {
      idx += 1;
      continue;
    }
    break;
  }
  for (let i = idx; i < segments.length; i += 1) {
    const segment = segments[i];
    if (hasPiUnquotedRedirectOrHeredoc(segment)) continue;
    const stages = splitPiPipelineStages(segment);
    if (stages.length === 0) continue;
    const firstTokens = tokenizePiStage(stages[0]);
    const cmdIdx = unwrapPiCommandIndex(firstTokens);
    if (cmdIdx >= firstTokens.length || headlessCommandBasename(firstTokens[cmdIdx].value) !== 'cat') {
      continue;
    }
    let narrowed = false;
    for (let s = 1; s < stages.length; s += 1) {
      const stageTokens = tokenizePiStage(stages[s]);
      const stageCmdIdx = unwrapPiCommandIndex(stageTokens);
      const stageCmd =
        stageCmdIdx < stageTokens.length ? headlessCommandBasename(stageTokens[stageCmdIdx].value) : '';
      if (PI_NARROWING_PIPE_COMMANDS.has(stageCmd)) {
        narrowed = true;
        break;
      }
    }
    if (narrowed) continue;

    const fileArgs = [];
    let afterDoubleDash = false;
    let stdinDash = false;
    for (let k = cmdIdx + 1; k < firstTokens.length; k += 1) {
      const tok = firstTokens[k].value;
      if (!afterDoubleDash && tok === '--') {
        afterDoubleDash = true;
        continue;
      }
      if (!afterDoubleDash && tok.startsWith('-') && tok.length > 1) continue;
      if (tok === '-') {
        stdinDash = true;
        break;
      }
      if (tok.trim().length > 0) fileArgs.push(tok.trim());
    }
    if (!stdinDash && fileArgs.length === 1) return fileArgs[0];
  }
  return undefined;
}

function resolvePiEffectiveCwd(current, cdTarget) {
  if (cdTarget === undefined) return undefined;
  const trimmed = cdTarget.trim();
  if (trimmed.length === 0 || trimmed === '-' || trimmed.startsWith('~') || trimmed.includes('$')) {
    return undefined;
  }
  if (trimmed.startsWith('/')) {
    const parts = trimmed.replace(/\\/gu, '/').split('/').filter(Boolean);
    const resolved = [];
    for (const part of parts) {
      if (part === '.') continue;
      if (part === '..') resolved.pop();
      else resolved.push(part);
    }
    return `/${resolved.join('/')}`;
  }
  const baseParts = current !== undefined && current.length > 0 ? current.split('/').filter(Boolean) : [];
  const isAbsBase = current !== undefined && current.startsWith('/');
  const combined = [...baseParts, ...trimmed.replace(/\\/gu, '/').split('/').filter(Boolean)];
  const resolved = [];
  for (const part of combined) {
    if (part === '.') continue;
    if (part === '..') {
      if (resolved.length > 0 && resolved[resolved.length - 1] !== '..') {
        resolved.pop();
      } else if (!isAbsBase) {
        resolved.push('..');
      }
    } else {
      resolved.push(part);
    }
  }
  if (isAbsBase) return `/${resolved.join('/')}`;
  return resolved.length > 0 ? resolved.join('/') : undefined;
}

function hasPiHeavyDirInTargetRoot(targetRoot, effectiveRelativeCwd, cleanCwd) {
  if (isPiPathInsideHeavyDir(targetRoot)) return true;
  if (cleanCwd === undefined) return true;
  try {
    const baseDir =
      effectiveRelativeCwd !== undefined
        ? isAbsolute(effectiveRelativeCwd)
          ? resolve(effectiveRelativeCwd)
          : resolve(cleanCwd, effectiveRelativeCwd)
        : resolve(cleanCwd);
    let resolvedRoot;
    if (targetRoot === '~') {
      resolvedRoot = homedir();
    } else if (targetRoot.startsWith('~/')) {
      resolvedRoot = resolve(homedir(), targetRoot.slice(2));
    } else if (targetRoot.includes('$')) {
      return PI_LARGE_DIR_NAMES.some((dir) => existsSync(join(baseDir, dir)));
    } else {
      resolvedRoot = isAbsolute(targetRoot) ? resolve(targetRoot) : resolve(baseDir, targetRoot);
    }
    return PI_LARGE_DIR_NAMES.some((dir) => existsSync(join(resolvedRoot, dir)));
  } catch {
    return true;
  }
}

function shouldFlagPiRunawaySearch(analysis, effectiveRelativeCwd, cleanCwd) {
  if (!analysis.runaway) return false;
  return analysis.targetRoots.some((root) =>
    hasPiHeavyDirInTargetRoot(root, effectiveRelativeCwd, cleanCwd),
  );
}

export function analyzePiRunawayBashCommand(command, cwd) {
  if (typeof command !== 'string' || command.trim().length === 0) return undefined;
  const cleanCwd = nonEmptyTrimmed(cwd);

  const segments = splitPiShellSegments(command);
  let effectiveRelativeCwd;
  const cwdStack = [];

  for (const segment of segments) {
    const trimmedSeg = segment.trim();
    const opensSubshell = trimmedSeg.startsWith('(');
    const closesSubshell = trimmedSeg.endsWith(')');
    if (opensSubshell) cwdStack.push(effectiveRelativeCwd);

    const stages = splitPiPipelineStages(
      trimmedSeg.replace(/^\(+/u, '').replace(/\)+$/u, '').trim(),
    );
    for (const stage of stages) {
      const tokens = stripPiRedirectionShellTokens(tokenizePiStage(stage));
      const cmdIdx = unwrapPiCommandIndex(tokens);

      if (
        stages.length === 1 &&
        cmdIdx < tokens.length &&
        headlessCommandBasename(tokens[cmdIdx].value) === 'cd'
      ) {
        const cdArg = tokens
          .slice(cmdIdx + 1)
          .find((t) => !t.value.startsWith('-') || t.value === '-')?.value;
        effectiveRelativeCwd = resolvePiEffectiveCwd(effectiveRelativeCwd, cdArg);
        continue;
      }

      const grepAnalysis = isPiRunawayGrepStage(tokens, cmdIdx);
      if (shouldFlagPiRunawaySearch(grepAnalysis, effectiveRelativeCwd, cleanCwd)) {
        const reason = grepAnalysis.targetingIgnoredDir
          ? '【防浪费护栏】检测到对忽略/重目录的递归 grep（容易扫描数万文件卡住数分钟）。请改用 rg -u（含忽略目录）或补充 -maxdepth 3 / 指定具体子目录（如 node_modules/<pkg>）后再执行。'
          : '【防浪费护栏】检测到未排除大目录的递归 grep（容易扫描 .git / node_modules 卡住数分钟）。请改用 rg（自动跳过忽略目录），或补充 --exclude-dir=.git --exclude-dir=node_modules --exclude-dir=.build --exclude-dir=dist 后再执行。';
        return {
          kind: 'runaway_grep',
          ruleId: 'efficiency_runaway_search',
          reason,
          targetEncoded: `grep|${clipPiTarget(stage)}`,
        };
      }

      const findAnalysis = isPiRunawayFindStage(tokens, cmdIdx);
      if (shouldFlagPiRunawaySearch(findAnalysis, effectiveRelativeCwd, cleanCwd)) {
        const reason = findAnalysis.targetingIgnoredDir
          ? '【防浪费护栏】检测到对忽略/重目录的未限深 find（容易扫描数万文件导致卡顿）。请改用 rg -u（含忽略目录）或补充 -maxdepth 3 / 指定子目录后再执行。'
          : "【防浪费护栏】检测到未限制深度的全目录 find（容易扫进 .git / node_modules 导致卡顿）。请改用 rg --files，或加上 -maxdepth 3 及 -not -path '*/.git/*' -not -path '*/node_modules/*' 后再执行。";
        return {
          kind: 'runaway_find',
          ruleId: 'efficiency_runaway_search',
          reason,
          targetEncoded: `find|${clipPiTarget(stage)}`,
        };
      }
    }

    if (closesSubshell && cwdStack.length > 0) {
      effectiveRelativeCwd = cwdStack.pop();
    }
  }

  const catTarget = extractPiUnboundedCatTarget(command);
  if (catTarget !== undefined) {
    try {
      const absCat = isAbsolute(catTarget)
        ? resolve(catTarget)
        : cleanCwd !== undefined
          ? resolve(cleanCwd, catTarget)
          : resolve(catTarget);
      const stat = statSync(absCat);
      if (stat.isFile() && stat.size >= PI_GIANT_CAT_MIN_BYTES) {
        const roundedBytes = Math.round(stat.size);
        const kb = Math.max(64, Math.round(roundedBytes / 1024));
        return {
          kind: 'giant_cat',
          ruleId: 'efficiency_runaway_search',
          reason: `【防浪费护栏】该文件体积较大（约 ${kb} KB），直接整份 cat 会占满上下文并拖慢后续思考。请改用 head -n 120、sed -n '1,120p' 或 rg -n 按关键词查看。`,
          targetEncoded: `cat|${catTarget}|${roundedBytes}`,
        };
      }
    } catch {
      /* ignore missing/unreadable cat target */
    }
  }
  return undefined;
}

function splitPiShellSegmentsWithBackground(command) {
  const segments = [];
  let current = '';
  let quote = null;
  let escaped = false;
  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i];
    if (escaped) {
      current += ch;
      escaped = false;
      continue;
    }
    if (ch === '\\' && quote !== "'") {
      current += ch;
      escaped = true;
      continue;
    }
    if (quote !== null) {
      current += ch;
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      current += ch;
      continue;
    }
    const next = command[i + 1];
    const prev = i > 0 ? command[i - 1] : '';
    if ((ch === '&' && next === '&') || (ch === '|' && next === '|')) {
      if (current.trim().length > 0) segments.push({ text: current.trim(), isBackground: false });
      current = '';
      i += 1;
      continue;
    }
    if (ch === '&' && next !== '>' && prev !== '>' && prev !== '<') {
      if (current.trim().length > 0) segments.push({ text: current.trim(), isBackground: true });
      current = '';
      continue;
    }
    if (ch === ';' || ch === '\n') {
      if (current.trim().length > 0) segments.push({ text: current.trim(), isBackground: false });
      current = '';
      continue;
    }
    current += ch;
  }
  if (current.trim().length > 0) segments.push({ text: current.trim(), isBackground: false });
  return segments;
}

function unwrapPiCommandForHang(tokens) {
  const envVars = new Map();
  let idx = 0;
  while (idx < tokens.length) {
    const token = tokens[idx];
    if (!token.quoted && /^[A-Za-z_][A-Za-z0-9_]*=.*$/u.test(token.value)) {
      const eq = token.value.indexOf('=');
      envVars.set(token.value.slice(0, eq), token.value.slice(eq + 1));
      idx += 1;
      continue;
    }
    const base = headlessCommandBasename(token.value);
    if (PI_HANG_EXEMPT_WRAPPERS.has(base)) {
      return { exemptWrapper: true, cmdIdx: idx, envVars };
    }
    if (PI_HANG_PASSTHROUGH_WRAPPERS.has(base)) {
      idx += 1;
      while (idx < tokens.length) {
        const arg = tokens[idx];
        if (base === 'env' && !arg.quoted && /^[A-Za-z_][A-Za-z0-9_]*=.*$/u.test(arg.value)) {
          const eq = arg.value.indexOf('=');
          envVars.set(arg.value.slice(0, eq), arg.value.slice(eq + 1));
          idx += 1;
          continue;
        }
        if (arg.value.startsWith('-')) {
          idx += 1;
          continue;
        }
        break;
      }
      continue;
    }
    break;
  }
  return { exemptWrapper: false, cmdIdx: idx, envVars };
}

const PI_WATCH_CAPABLE_TOOLS = new Set([
  'vitest',
  'jest',
  'tsc',
  'vite',
  'webpack',
  'esbuild',
  'rollup',
  'nodemon',
  'tsx',
  'cargo',
]);
const PI_RUNNER_BINS = new Set(['npx', 'bunx', 'pnpx', 'pnpm', 'yarn', 'npm', 'bun']);
const PI_RUNNER_VALUE_FLAGS = new Set([
  '--filter',
  '-F',
  '-C',
  '--prefix',
  '-c',
  '--package',
  '-p',
  '--cwd',
  '--workspace',
  '-w',
]);
const PI_VITEST_SAFE_SUBCOMMANDS = new Set([
  'run',
  '--run',
  'bench',
  'list',
  'typecheck',
  'related',
  '--version',
  '-v',
  '--help',
  '-h',
]);
const PI_KUBECTL_GLOBAL_VALUE_FLAGS = new Set([
  '-n',
  '--namespace',
  '--context',
  '--kubeconfig',
  '--cluster',
  '--user',
  '-s',
  '--server',
]);
const PI_SCRIPT_REPL_EXEC_FLAGS = new Set([
  '-c',
  '-e',
  '-m',
  '-p',
  '-f',
  '--eval',
  '--print',
  '-h',
  '--help',
  '-V',
  '-v',
  '--version',
  '--command',
]);
const PI_PYTHON_VALUE_FLAGS = new Set(['-W', '-X', '-Q', '--check-hash-based-pycs']);
const PI_NODE_VALUE_FLAGS = new Set([
  '-r',
  '--require',
  '--import',
  '--loader',
  '--conditions',
  '-C',
  '--env-file',
  '--input-type',
  '--title',
  '--max-old-space-size',
]);
const PI_IRB_VALUE_FLAGS = new Set(['-I', '-r', '-C', '-E', '--encoding']);
const PI_HANG_SQLITE_VALUE_FLAGS = new Set([
  '-separator',
  '-nullvalue',
  '-newline',
  '-cmd',
  '-init',
  '-lookaside',
  '-mmap',
  '-pagecache',
  '-pcache',
  '-scratch',
  '-vfs',
  '-A',
]);
const PI_REDIS_CLI_VALUE_FLAGS = new Set([
  '-h',
  '-p',
  '-s',
  '-a',
  '--pass',
  '--user',
  '-u',
  '-n',
  '-r',
  '-i',
  '-d',
  '--delimiter',
  '--pattern',
  '--count',
  '--tls-ciphers',
  '--cacert',
  '--cacertdir',
  '--cert',
  '--key',
  '--eval',
]);

function extractPiWatchToolInvocation(tokens, cmdIdx) {
  if (cmdIdx >= tokens.length) return undefined;
  const headBase = headlessCommandBasename(tokens[cmdIdx].value);
  const normalizedHead =
    headBase.includes('@') && !headBase.startsWith('@')
      ? headBase.slice(0, headBase.indexOf('@'))
      : headBase;
  if (PI_WATCH_CAPABLE_TOOLS.has(normalizedHead)) {
    return { tool: normalizedHead, args: tokens.slice(cmdIdx + 1).map((t) => t.value) };
  }
  if (!PI_RUNNER_BINS.has(headBase)) return undefined;

  let idx = cmdIdx + 1;
  let sawNpmExec = headBase !== 'npm';
  while (idx < tokens.length) {
    const val = tokens[idx].value;
    if (val === '--') {
      idx += 1;
      continue;
    }
    if (val.startsWith('-')) {
      idx += PI_RUNNER_VALUE_FLAGS.has(val) ? 2 : 1;
      continue;
    }
    if (
      (headBase === 'npm' && (val === 'exec' || val === 'x')) ||
      ((headBase === 'pnpm' || headBase === 'yarn' || headBase === 'bun') &&
        (val === 'exec' || val === 'x'))
    ) {
      if (headBase === 'npm') sawNpmExec = true;
      idx += 1;
      continue;
    }
    if (!sawNpmExec) return undefined;
    const subBase = headlessCommandBasename(val);
    const normSub =
      subBase.includes('@') && !subBase.startsWith('@')
        ? subBase.slice(0, subBase.indexOf('@'))
        : subBase;
    if (PI_WATCH_CAPABLE_TOOLS.has(normSub)) {
      return { tool: normSub, args: tokens.slice(idx + 1).map((t) => t.value) };
    }
    return undefined;
  }
  return undefined;
}

function hasPiExplicitWatchDisableFlag(args) {
  return args.some(
    (arg) =>
      arg === '--watch=false' ||
      arg === '--no-watch' ||
      arg === '--watchAll=false' ||
      arg === '--watch=0' ||
      arg === '--watchAll=0',
  );
}

function hasPiHelpOrVersionFlag(args) {
  return args.some(
    (arg) => arg === '-h' || arg === '--help' || arg === '-v' || arg === '-V' || arg === '--version',
  );
}

function hasPiExplicitWatchEnableFlag(tool, args) {
  if (hasPiExplicitWatchDisableFlag(args)) return false;
  for (const arg of args) {
    if (arg === '--') break;
    if (
      arg === '--watch' ||
      arg === '--watchAll' ||
      arg === '--watch=true' ||
      arg === '--watchAll=true' ||
      (arg.startsWith('--watch=') && arg !== '--watch=false' && arg !== '--watch=0')
    ) {
      return true;
    }
    if (arg === '-w' && (tool === 'tsc' || tool === 'rollup' || tool === 'webpack')) {
      return true;
    }
  }
  return false;
}

function checkPiWatchModeHang(tokens, cmdIdx, envVars, stage) {
  const invoked = extractPiWatchToolInvocation(tokens, cmdIdx);
  if (invoked === undefined) return undefined;
  const { tool, args } = invoked;

  if (hasPiExplicitWatchEnableFlag(tool, args)) {
    const hint =
      tool === 'vitest'
        ? '请改用 npx vitest run 或 CI=true 单次运行，避免进入交互 Watch 模式挂死。'
        : `请移除 ${tool} 的 --watch/--watchAll 参数以单次运行，或放到后台执行避免挂死。`;
    return {
      kind: 'interactive_hang',
      ruleId: 'efficiency_interactive_hang',
      reason: `【防挂死护栏】检测到常驻 Watch 命令（${tool}），在非交互终端会一直挂起。${hint}`,
      targetEncoded: `hang|${clipPiTarget(stage)}`,
    };
  }

  if (tool === 'vitest') {
    if (args.includes('--watch=false') || args.includes('--no-watch')) return undefined;
    const ciVal = envVars.get('CI')?.toLowerCase();
    const vitestRunVal = envVars.get('VITEST_RUN')?.toLowerCase();
    if (ciVal === '1' || ciVal === 'true' || vitestRunVal === '1' || vitestRunVal === 'true') {
      return undefined;
    }
    if (args.some((arg) => PI_VITEST_SAFE_SUBCOMMANDS.has(arg) || arg === '--run=true')) {
      return undefined;
    }
    return {
      kind: 'interactive_hang',
      ruleId: 'efficiency_interactive_hang',
      reason:
        '【防挂死护栏】检测到 vitest 默认会进入交互 Watch 模式挂死。请改用 npx vitest run 或 CI=true 单次运行，避免进入交互 Watch 模式挂死。',
      targetEncoded: `hang|${clipPiTarget(stage)}`,
    };
  }

  if (tool === 'nodemon') {
    if (!hasPiHelpOrVersionFlag(args)) {
      return {
        kind: 'interactive_hang',
        ruleId: 'efficiency_interactive_hang',
        reason:
          '【防挂死护栏】检测到常驻监听工具 nodemon，在非交互终端会一直挂起。请直接单次运行目标脚本或放到后台执行。',
        targetEncoded: `hang|${clipPiTarget(stage)}`,
      };
    }
    return undefined;
  }

  if (tool === 'tsx' || tool === 'cargo') {
    if (!hasPiHelpOrVersionFlag(args)) {
      const firstNonFlag = args.find((arg) => !arg.startsWith('-'));
      if (firstNonFlag === 'watch') {
        return {
          kind: 'interactive_hang',
          ruleId: 'efficiency_interactive_hang',
          reason: `【防挂死护栏】检测到常驻监听命令（${tool} watch），在非交互终端会一直挂起。请改用单次执行或放到后台运行。`,
          targetEncoded: `hang|${clipPiTarget(stage)}`,
        };
      }
    }
  }
  return undefined;
}

function checkPiLogStreamHang(tokens, cmdIdx, stage) {
  if (cmdIdx >= tokens.length) return undefined;
  const cmdName = headlessCommandBasename(tokens[cmdIdx].value);

  if (cmdName === 'tail') {
    for (let i = cmdIdx + 1; i < tokens.length; i += 1) {
      const arg = tokens[i].value;
      if (arg === '--') break;
      if (
        arg === '-f' ||
        arg === '-F' ||
        arg === '--follow' ||
        arg.startsWith('--follow=') ||
        (!arg.startsWith('--') && /^-[A-Za-z0-9]*[fF]/u.test(arg))
      ) {
        return {
          kind: 'interactive_hang',
          ruleId: 'efficiency_interactive_hang',
          reason:
            '【防挂死护栏】检测到流式日志跟踪命令（tail -f），会永久阻塞等待新日志。请改用 tail -n 100 <file>（不加 -f）一次性读取。',
          targetEncoded: `hang|${clipPiTarget(stage)}`,
        };
      }
    }
    return undefined;
  }

  if (cmdName === 'journalctl') {
    for (let i = cmdIdx + 1; i < tokens.length; i += 1) {
      const arg = tokens[i].value;
      if (arg === '--') break;
      if (
        arg === '-f' ||
        arg === '--follow' ||
        (!arg.startsWith('--') && /^-[A-Za-z]*f[A-Za-z]*$/u.test(arg))
      ) {
        return {
          kind: 'interactive_hang',
          ruleId: 'efficiency_interactive_hang',
          reason:
            '【防挂死护栏】检测到流式日志跟踪命令（journalctl -f），会永久阻塞等待新日志。请改用 journalctl -n 100 --no-pager（或 --tail=100，不加 -f）一次性读取。',
          targetEncoded: `hang|${clipPiTarget(stage)}`,
        };
      }
    }
    return undefined;
  }

  if (
    cmdName === 'kubectl' ||
    cmdName === 'docker' ||
    cmdName === 'podman' ||
    cmdName === 'docker-compose'
  ) {
    let subIdx = cmdIdx + 1;
    let foundLogsSubcommand = false;
    while (subIdx < tokens.length) {
      const arg = tokens[subIdx].value;
      if (arg === '--') break;
      if (arg.startsWith('-')) {
        subIdx += PI_KUBECTL_GLOBAL_VALUE_FLAGS.has(arg) || arg === '-H' || arg === '--host' ? 2 : 1;
        continue;
      }
      if (cmdName === 'docker' && arg === 'compose') {
        subIdx += 1;
        continue;
      }
      if (arg === 'logs') {
        foundLogsSubcommand = true;
        subIdx += 1;
      }
      break;
    }

    if (foundLogsSubcommand) {
      for (let i = subIdx; i < tokens.length; i += 1) {
        const arg = tokens[i].value;
        if (arg === '--') break;
        if (
          arg === '-f' ||
          arg === '--follow' ||
          (!arg.startsWith('--') && /^-[A-Za-z]*f[A-Za-z]*$/u.test(arg))
        ) {
          return {
            kind: 'interactive_hang',
            ruleId: 'efficiency_interactive_hang',
            reason: `【防挂死护栏】检测到流式日志跟踪命令（${cmdName} logs -f），会永久阻塞等待新日志。请改用 --tail=100 或 tail -n 100 <file>（不加 -f）一次性读取。`,
            targetEncoded: `hang|${clipPiTarget(stage)}`,
          };
        }
      }
    }
  }
  return undefined;
}

function checkPiBareInteractiveReplHang(tokens, cmdIdx, stageIdx, rawStage) {
  if (cmdIdx >= tokens.length) return undefined;
  const cmdName = headlessCommandBasename(tokens[cmdIdx].value);
  const args = tokens.slice(cmdIdx + 1).map((t) => t.value);

  const isReplCandidate =
    cmdName === 'python' ||
    cmdName === 'python3' ||
    cmdName === 'node' ||
    cmdName === 'irb' ||
    cmdName === 'psql' ||
    cmdName === 'mysql' ||
    cmdName === 'redis-cli' ||
    cmdName === 'sqlite3' ||
    cmdName === 'mongo' ||
    cmdName === 'mongosh';
  if (!isReplCandidate) return undefined;
  if (stageIdx > 0 || hasPiUnquotedStdinRedirect(rawStage)) return undefined;

  const makeReplFinding = () => ({
    kind: 'interactive_hang',
    ruleId: 'efficiency_interactive_hang',
    reason: `【防挂死护栏】检测到裸交互式 REPL 命令（${cmdName}），在非交互终端会一直等待输入挂死。请传入 -c / -e / 脚本文件或 heredoc 一次性执行，避免进入交互式 REPL 挂死。`,
    targetEncoded: `hang|${clipPiTarget(rawStage)}`,
  });

  if (cmdName === 'python' || cmdName === 'python3' || cmdName === 'node' || cmdName === 'irb') {
    const valueFlags =
      cmdName === 'node'
        ? PI_NODE_VALUE_FLAGS
        : cmdName === 'irb'
          ? PI_IRB_VALUE_FLAGS
          : PI_PYTHON_VALUE_FLAGS;
    let afterDoubleDash = false;
    const positionalArgs = [];
    for (let i = 0; i < args.length; i += 1) {
      const arg = args[i];
      if (!afterDoubleDash && arg === '--') {
        afterDoubleDash = true;
        continue;
      }
      if (!afterDoubleDash && arg.startsWith('-') && arg !== '-') {
        if (
          PI_SCRIPT_REPL_EXEC_FLAGS.has(arg) ||
          arg.startsWith('--eval=') ||
          arg.startsWith('--print=') ||
          arg.startsWith('--command=') ||
          (!arg.startsWith('--') && /^-[A-Za-z]*[cemp]/u.test(arg))
        ) {
          return undefined;
        }
        if (valueFlags.has(arg)) i += 1;
        continue;
      }
      positionalArgs.push(arg);
    }
    if (positionalArgs.some((arg) => arg !== '-')) return undefined;
    return makeReplFinding();
  }

  if (cmdName === 'sqlite3') {
    let afterDoubleDash = false;
    const positionalArgs = [];
    for (let i = 0; i < args.length; i += 1) {
      const arg = args[i];
      if (!afterDoubleDash && arg === '--') {
        afterDoubleDash = true;
        continue;
      }
      if (!afterDoubleDash && arg.startsWith('-') && arg !== '-') {
        if (
          arg === '-h' ||
          arg === '--help' ||
          arg === '-v' ||
          arg === '-version' ||
          arg === '--version'
        ) {
          return undefined;
        }
        if (PI_HANG_SQLITE_VALUE_FLAGS.has(arg)) i += 1;
        continue;
      }
      positionalArgs.push(arg);
    }
    if (positionalArgs.length >= 2) return undefined;
    return makeReplFinding();
  }

  if (cmdName === 'redis-cli') {
    let afterDoubleDash = false;
    const positionalArgs = [];
    for (let i = 0; i < args.length; i += 1) {
      const arg = args[i];
      if (!afterDoubleDash && arg === '--') {
        afterDoubleDash = true;
        continue;
      }
      if (!afterDoubleDash && arg.startsWith('-') && arg !== '-') {
        if (
          arg === '--help' ||
          arg === '-v' ||
          arg === '--version' ||
          arg === '--eval' ||
          arg === '--scan' ||
          arg === '--pipe'
        ) {
          return undefined;
        }
        if (PI_REDIS_CLI_VALUE_FLAGS.has(arg)) i += 1;
        continue;
      }
      positionalArgs.push(arg);
    }
    if (positionalArgs.length >= 1) return undefined;
    return makeReplFinding();
  }

  if (cmdName === 'psql' || cmdName === 'mysql') {
    for (const arg of args) {
      if (arg === '--') break;
      if (
        arg === '-c' ||
        arg === '--command' ||
        arg.startsWith('--command=') ||
        arg === '-e' ||
        arg === '--execute' ||
        arg.startsWith('--execute=') ||
        arg === '-f' ||
        arg === '--file' ||
        arg.startsWith('--file=') ||
        arg === '--help' ||
        arg === '-?' ||
        arg === '-V' ||
        arg === '--version' ||
        arg === '-l' ||
        arg === '--list'
      ) {
        return undefined;
      }
    }
    return makeReplFinding();
  }

  let afterDoubleDash = false;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (!afterDoubleDash && arg === '--') {
      afterDoubleDash = true;
      continue;
    }
    if (!afterDoubleDash && arg.startsWith('-') && arg !== '-') {
      if (
        arg === '--eval' ||
        arg.startsWith('--eval=') ||
        arg === '-f' ||
        arg === '--file' ||
        arg.startsWith('--file=') ||
        arg === '-h' ||
        arg === '--help' ||
        arg === '-v' ||
        arg === '--version'
      ) {
        return undefined;
      }
      if (
        arg === '--host' ||
        arg === '--port' ||
        arg === '-u' ||
        arg === '--username' ||
        arg === '-p' ||
        arg === '--password' ||
        arg === '--authenticationDatabase' ||
        arg === '--uri'
      ) {
        i += 1;
      }
      continue;
    }
    if (/\.(?:js|mjs|cjs)$/iu.test(arg)) return undefined;
  }
  return makeReplFinding();
}

export function analyzePiInteractiveHangCommand(command, options = {}) {
  if (options?.isBackground === true || typeof command !== 'string' || command.trim().length === 0) {
    return undefined;
  }
  const segments = splitPiShellSegmentsWithBackground(command);
  for (const segment of segments) {
    if (segment.isBackground) continue;
    const stages = splitPiPipelineStages(segment.text);
    for (let stageIdx = 0; stageIdx < stages.length; stageIdx += 1) {
      const stage = stages[stageIdx];
      const tokens = stripPiRedirectionShellTokens(tokenizePiStage(stage));
      const { exemptWrapper, cmdIdx, envVars } = unwrapPiCommandForHang(tokens);
      if (exemptWrapper || cmdIdx >= tokens.length) continue;

      const watchHit = checkPiWatchModeHang(tokens, cmdIdx, envVars, stage);
      if (watchHit !== undefined) return watchHit;

      const logHit = checkPiLogStreamHang(tokens, cmdIdx, stage);
      if (logHit !== undefined) return logHit;

      const replHit = checkPiBareInteractiveReplHang(tokens, cmdIdx, stageIdx, stage);
      if (replHit !== undefined) return replHit;
    }
  }
  return undefined;
}

/** @deprecated 已在 tool_call(read) 中退场，保留仅作兼容。 */
function evaluatePiRepeatLargeRead(sessionId, input, cwd, nowMs) {
  const sid = nonEmptyTrimmed(sessionId);
  if (sid === undefined || sid === 'unknown') return undefined;
  if (isPiSlicedRead(input)) return undefined;
  const rawPath = pickFirstString(asPlainObject(input), PI_READ_PATH_KEYS);
  if (rawPath === undefined) return undefined;

  const cleanCwd = nonEmptyTrimmed(cwd);
  const absPath = isAbsolute(rawPath)
    ? resolve(rawPath)
    : cleanCwd !== undefined
      ? resolve(cleanCwd, rawPath)
      : resolve(rawPath);
  let stat;
  try {
    stat = statSync(absPath);
  } catch {
    return undefined;
  }
  if (!stat.isFile() || stat.size < PI_LARGE_READ_MIN_BYTES) return undefined;

  let realPath = absPath;
  try {
    realPath = realpathSync(absPath);
  } catch {
    realPath = absPath;
  }

  let sessionMap = piLargeReadLedger.get(sid);
  if (!sessionMap) {
    sessionMap = new Map();
    rememberBounded(piLargeReadLedger, sid, sessionMap);
  }

  for (const [key, entry] of sessionMap.entries()) {
    if (nowMs < entry.readAt || nowMs - entry.readAt > PI_LARGE_READ_WINDOW_MS) {
      sessionMap.delete(key);
    }
  }

  const existing = sessionMap.get(realPath);
  if (
    existing === undefined ||
    existing.mtimeMs !== stat.mtimeMs ||
    existing.sizeBytes !== stat.size
  ) {
    if (!sessionMap.has(realPath) && sessionMap.size >= PI_MAX_LARGE_READ_ENTRIES) {
      const oldest = sessionMap.keys().next().value;
      if (oldest !== undefined) sessionMap.delete(oldest);
    }
    sessionMap.set(realPath, {
      mtimeMs: stat.mtimeMs,
      sizeBytes: stat.size,
      readAt: nowMs,
    });
    return undefined;
  }

  if (
    existing.blockedOnceAt !== undefined &&
    nowMs >= existing.blockedOnceAt &&
    nowMs - existing.blockedOnceAt <= PI_LARGE_READ_ESCAPE_MS
  ) {
    sessionMap.set(realPath, {
      mtimeMs: stat.mtimeMs,
      sizeBytes: stat.size,
      readAt: nowMs,
    });
    return undefined;
  }

  sessionMap.set(realPath, {
    ...existing,
    blockedOnceAt: nowMs,
  });
  const roundedBytes = Math.round(stat.size);
  const kb = Math.max(1, Math.round(roundedBytes / 1024));
  const mins = Math.max(1, Math.round((nowMs - existing.readAt) / 60_000));
  const baseName = basename(absPath);

  return {
    ruleId: 'efficiency_repeat_large_read',
    reason: `【防浪费护栏】${rawPath}（约 ${kb} KB）在本次对话 ${mins} 分钟前已完整读过且此后未修改，已拦停重复通读。请直接复用已有记忆，或传入行号范围（StartLine/EndLine 或 offset/limit）只读需要修改的片段；如因压缩遗忘确需重读全文，再次调用即可放行。`,
    targetEncoded: `${baseName}|${roundedBytes}`,
  };
}

function normalizePiShellCommandForLoop(command) {
  if (typeof command !== 'string') return '';
  let current = command.replace(/\s+/gu, ' ').trim();
  while (PI_LEADING_CD_PREFIX_RE.test(current)) {
    const next = current.replace(PI_LEADING_CD_PREFIX_RE, '').trim();
    if (next.length === 0) break;
    current = next;
  }
  return current.length <= 240 ? current : current.slice(0, 240);
}

function evaluatePiErrorLoopBeforeRun(sessionId, command, nowMs) {
  const sid = nonEmptyTrimmed(sessionId);
  if (sid === undefined || sid === 'unknown') return undefined;
  const state = piErrorLoopState.get(sid);
  if (!state) return undefined;
  const normCommand = normalizePiShellCommandForLoop(command);
  if (normCommand.length === 0) return undefined;

  const withinWindow =
    state.lastFailureAt !== undefined &&
    nowMs >= state.lastFailureAt &&
    nowMs - state.lastFailureAt <= PI_ERROR_LOOP_WINDOW_MS;
  const mutatedSinceLastFailure =
    state.lastMutationAt !== undefined &&
    state.lastFailureAt !== undefined &&
    state.lastMutationAt >= state.lastFailureAt;

  if (
    state.lastFailedCommand === normCommand &&
    state.consecutiveFailures >= PI_ERROR_LOOP_MIN_FAILURES &&
    withinWindow &&
    !mutatedSinceLastFailure
  ) {
    const failures = state.consecutiveFailures;
    rememberBounded(piErrorLoopState, sid, {
      ...state,
      consecutiveFailures: 0,
    });
    return {
      ruleId: 'efficiency_error_loop_brake',
      reason: `【防浪费护栏】相同命令在最近 5 分钟内已连续失败 ${failures} 次且期间未修改代码，已拦停重复空转。请先查看报错原因或修改对应文件后再重试；若已确认外部环境恢复，再次执行将放行。`,
      targetEncoded: `error_loop|${clipPiTarget(normCommand, 180)}|${failures}`,
    };
  }
  return undefined;
}

function recordPiErrorLoopOutcome(sessionId, kind, command, nowMs) {
  const sid = nonEmptyTrimmed(sessionId);
  if (sid === undefined || sid === 'unknown') return;
  const prev = piErrorLoopState.get(sid) ?? { consecutiveFailures: 0 };

  if (kind === 'file_mutation') {
    rememberBounded(piErrorLoopState, sid, {
      ...(prev.lastFailedCommand === undefined ? {} : { lastFailedCommand: prev.lastFailedCommand }),
      consecutiveFailures: 0,
      ...(prev.lastFailureAt === undefined ? {} : { lastFailureAt: prev.lastFailureAt }),
      lastMutationAt: nowMs,
    });
    return;
  }

  if (kind === 'shell_success') {
    rememberBounded(piErrorLoopState, sid, {
      consecutiveFailures: 0,
      ...(prev.lastMutationAt === undefined ? {} : { lastMutationAt: prev.lastMutationAt }),
    });
    return;
  }

  const normCommand = normalizePiShellCommandForLoop(command ?? '');
  if (normCommand.length === 0) {
    rememberBounded(piErrorLoopState, sid, { ...prev, consecutiveFailures: 0 });
    return;
  }
  const withinWindow =
    prev.lastFailureAt !== undefined &&
    nowMs >= prev.lastFailureAt &&
    nowMs - prev.lastFailureAt <= PI_ERROR_LOOP_WINDOW_MS;
  const mutatedSinceLastFailure =
    prev.lastMutationAt !== undefined &&
    prev.lastFailureAt !== undefined &&
    prev.lastMutationAt >= prev.lastFailureAt;
  const continuesStreak =
    prev.lastFailedCommand === normCommand &&
    prev.consecutiveFailures > 0 &&
    withinWindow &&
    !mutatedSinceLastFailure;

  rememberBounded(piErrorLoopState, sid, {
    lastFailedCommand: normCommand,
    consecutiveFailures: continuesStreak ? prev.consecutiveFailures + 1 : 1,
    lastFailureAt: nowMs,
    ...(prev.lastMutationAt === undefined ? {} : { lastMutationAt: prev.lastMutationAt }),
  });
}

function rememberPiToolCallCommand(toolCallId, command) {
  const cleanId = nonEmptyTrimmed(toolCallId);
  const cleanCmd = nonEmptyTrimmed(command);
  if (cleanId === undefined || cleanCmd === undefined) return;
  if (!piToolCallCommands.has(cleanId) && piToolCallCommands.size >= PI_MAX_TOOL_CALL_COMMANDS) {
    const oldest = piToolCallCommands.keys().next().value;
    if (oldest !== undefined) piToolCallCommands.delete(oldest);
  }
  piToolCallCommands.set(cleanId, cleanCmd);
}

function rememberBoundedHeartbeatAt(callKey, ts) {
  if (!piToolUpdateHeartbeatAt.has(callKey) && piToolUpdateHeartbeatAt.size >= PI_MAX_TOOL_CALL_COMMANDS) {
    const oldest = piToolUpdateHeartbeatAt.keys().next().value;
    if (oldest !== undefined) piToolUpdateHeartbeatAt.delete(oldest);
  }
  piToolUpdateHeartbeatAt.set(callKey, ts);
}

function resolveToolUpdateCallKey(sid, toolCallId, lowerTool) {
  return toolCallId ? `${sid}:${toolCallId}` : `${sid}:${lowerTool ?? 'tool'}`;
}

function hasNonEmptyUpdateText(value) {
  if (typeof value === 'string') return value.trim().length > 0;
  if (Array.isArray(value)) {
    return value.some((item) => hasNonEmptyUpdateText(item));
  }
  if (value && typeof value === 'object') {
    return (
      hasNonEmptyUpdateText(value.text) ||
      hasNonEmptyUpdateText(value.content) ||
      hasNonEmptyUpdateText(value.output) ||
      hasNonEmptyUpdateText(value.stdout) ||
      hasNonEmptyUpdateText(value.stderr)
    );
  }
  return false;
}

function hasToolUpdateIncrementalOutput(event) {
  if (!event || typeof event !== 'object') return false;
  if (
    hasNonEmptyUpdateText(event.delta) ||
    hasNonEmptyUpdateText(event.output) ||
    hasNonEmptyUpdateText(event.stdout) ||
    hasNonEmptyUpdateText(event.stderr) ||
    hasNonEmptyUpdateText(event.chunk) ||
    hasNonEmptyUpdateText(event.text)
  ) {
    return true;
  }
  const partial = event.partialResult;
  if (partial === undefined || partial === null) return false;
  if (hasNonEmptyUpdateText(partial)) return true;
  if (typeof partial === 'object' && partial.details && typeof partial.details === 'object') {
    return Object.keys(partial.details).length > 0;
  }
  return false;
}

function rememberBounded(map, sessionId, setValue) {
  if (!sessionId || sessionId === 'unknown') return;
  if (!map.has(sessionId) && map.size >= MAX_SESSION_CACHE_ENTRIES) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
  map.set(sessionId, setValue);
}

function rememberBoundedSet(set, sessionId) {
  if (!sessionId || sessionId === 'unknown') return;
  if (!set.has(sessionId) && set.size >= MAX_SESSION_CACHE_ENTRIES) {
    const oldest = set.values().next().value;
    if (oldest !== undefined) set.delete(oldest);
  }
  set.add(sessionId);
}

function rememberSessionSubagentType(sessionId, subagentType) {
  if (typeof subagentType !== 'string' || subagentType.trim().length === 0) return;
  rememberBounded(sessionSubagentTypes, sessionId, subagentType.trim());
}

function getSessionSubagentType(sessionId) {
  return sessionSubagentTypes.get(sessionId);
}

function collapseCommandKey(command) {
  return command.replace(/\s+/g, ' ').trim();
}

export function clearSessionAlwaysAllow(sessionId) {
  if (typeof sessionId !== 'string' || sessionId.length === 0) return;
  sessionAlwaysAllowMap.delete(sessionId);
}

function rememberAlwaysAllowedInSession(sessionId, command) {
  if (typeof sessionId !== 'string' || sessionId.length === 0 || sessionId === 'unknown') return;
  let set = sessionAlwaysAllowMap.get(sessionId);
  if (!set) {
    set = new Set();
    rememberBounded(sessionAlwaysAllowMap, sessionId, set);
  }
  const cmdKey = collapseCommandKey(command);
  if (cmdKey.length > 0) set.add('cmd:' + cmdKey);
}

function isAlwaysAllowedInSession(sessionId, command) {
  if (typeof sessionId !== 'string' || sessionId.length === 0) return false;
  const set = sessionAlwaysAllowMap.get(sessionId);
  if (!set) return false;
  const cmdKey = collapseCommandKey(command);
  if (cmdKey.length > 0 && set.has('cmd:' + cmdKey)) return true;
  return false;
}

/**
 * 构造符合 Daemon `BeaconEvent` 契约的事件对象。
 * undefined 字段由 JSON.stringify 自动丢弃，因此可以放心留空。
 */
export function buildBeaconEvent(kind, ctx, extra) {
  const terminal = captureTerminalHint();
  const sessionId = sessionIdOf(ctx);
  const parentSessionId = parentSessionIdOf();
  const subagentType =
    parentSessionId !== undefined ? getSessionSubagentType(sessionId) : undefined;
  const event = {
    kind,
    agentType: AGENT_TYPE,
    sessionId,
    sessionPath: sessionPathOf(ctx),
    cwd: cwdOf(ctx),
    parentSessionId,
    ...(subagentType !== undefined ? { subagentType } : {}),
    ...(terminal !== undefined ? { terminal } : {}),
    ts: Date.now(),
  };
  if (extra && typeof extra === 'object') {
    for (const key of Object.keys(extra)) {
      const value = extra[key];
      if (value === undefined || value === null) continue;
      event[key] = value;
    }
  }
  return event;
}

/**
 * 发送一条心跳（短连接：写完即 end，不等 ack）。
 * 返回 true 表示"已尝试发送"，false 表示静默跳过（Daemon 不在 / 权限不对）。
 * 任何情况下都不抛异常。
 */
export function sendBeacon(event) {
  if (!event || typeof event !== 'object') return false;

  const socketPath = resolveSocketPath();
  if (!socketIsOwnedByUser(socketPath)) return false;

  let socket;
  try {
    socket = connect(socketPath);
  } catch {
    return false;
  }

  let finished = false;
  const finish = () => {
    if (finished) return;
    finished = true;
    try {
      socket.destroy();
    } catch {
      /* 忽略 */
    }
  };

  try {
    socket.on('error', finish);
    socket.on('close', finish);
    socket.setTimeout(CONNECT_TIMEOUT_MS, finish);
    // 绝不因为一条心跳把 Pi 进程吊住。
    if (typeof socket.unref === 'function') socket.unref();
    socket.once('connect', () => {
      try {
        socket.write(JSON.stringify({ type: 'beacon', event }) + '\n');
        socket.end();
      } catch {
        finish();
      }
    });
  } catch {
    finish();
  }

  return true;
}

function emitBeacon(kind, ctx, extra) {
  try {
    sendBeacon(buildBeaconEvent(kind, ctx, extra));
  } catch {
    /* 心跳失败不允许冒泡到 Pi */
  }
}

function parsePiRuntimeGuardrailHint(raw) {
  const obj = asPlainObject(raw);
  if (!obj) return undefined;
  if (obj.kind !== 'file_conflict' && obj.kind !== 'trap_recall' && obj.kind !== 'file_hint') {
    return undefined;
  }
  const message = nonEmptyTrimmed(obj.message);
  if (message === undefined) return undefined;
  return { kind: obj.kind, message };
}

/**
 * 发送一条心跳并等待 Daemon ack 中的可选 `runtimeHint`（严格 <= 120ms 超时兜底，fail-open）。
 */
export function sendBeaconWithHint(event, timeoutMs = HINT_BEACON_TIMEOUT_MS) {
  const effectiveTimeout = Math.max(10, Math.min(HINT_BEACON_TIMEOUT_MS, timeoutMs));
  return new Promise((resolveHint) => {
    if (!event || typeof event !== 'object') {
      resolveHint(undefined);
      return;
    }

    const socketPath = resolveSocketPath();
    if (!socketIsOwnedByUser(socketPath)) {
      resolveHint(undefined);
      return;
    }

    let socket;
    try {
      socket = connect(socketPath);
    } catch {
      resolveHint(undefined);
      return;
    }

    let settled = false;
    let buffer = '';
    const finish = (hint) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        socket.removeAllListeners();
        socket.destroy();
      } catch {
        /* 忽略 */
      }
      resolveHint(hint);
    };

    // 超时定时器必须保持 ref：它是 fail-open 的唯一保活兜底。
    // 若与 socket 同时 unref()，在无 TTY 的 headless Pi 进程中（LLM 流结束 → 工具尚未执行），
    // Node.js 事件循环会因 0 个活跃句柄直接 exit 0，导致工具永不执行而静默早退。
    // finish() 一定会 clearTimeout(timer) 并销毁 socket，因此绝不会吊住进程。
    const timer = setTimeout(() => finish(undefined), effectiveTimeout);
    if (typeof socket.unref === 'function') socket.unref();

    try {
      socket.setEncoding('utf8');
      socket.on('error', () => finish(undefined));
      socket.on('close', () => finish(undefined));
      socket.on('end', () => finish(undefined));
      socket.on('data', (chunk) => {
        buffer += chunk;
        const newlineIndex = buffer.indexOf('\n');
        if (newlineIndex === -1) return;
        const line = buffer.slice(0, newlineIndex).trim();
        if (line.length === 0) {
          finish(undefined);
          return;
        }
        try {
          const parsed = asPlainObject(JSON.parse(line));
          if (parsed?.type === 'ack') {
            finish(parsePiRuntimeGuardrailHint(parsed.runtimeHint));
            return;
          }
        } catch {
          /* 忽略畸形回执 */
        }
        finish(undefined);
      });
      socket.once('connect', () => {
        try {
          socket.write(JSON.stringify({ type: 'beacon', event }) + '\n');
        } catch {
          finish(undefined);
        }
      });
    } catch {
      finish(undefined);
    }
  });
}

// ============================================================================
// 阻塞式交互：高危 bash 命令 → 灵动岛确认（v0.9）
// ============================================================================

const BEACON_UUID_SEGMENT_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const BEACON_LONG_HEX_SEGMENT_RE = /^[0-9a-f]{16,}$/i;
const BEACON_SYSTEM_ROOT_SEGMENTS = new Set([
  'users',
  'home',
  'tmp',
  'var',
  'private',
  'volumes',
  'opt',
  'etc',
  'usr',
  'system',
  'library',
  'applications',
]);

function isNoiseBeaconProjectSegment(segment) {
  if (typeof segment !== 'string') return true;
  const trimmed = segment.trim();
  if (trimmed.length === 0 || trimmed === '.' || trimmed === '..' || trimmed.startsWith('.')) {
    return true;
  }
  const lower = trimmed.toLowerCase();
  if (lower === 'workdir' || lower === 'multica_workspaces' || lower === 'workspace') {
    return true;
  }
  return BEACON_UUID_SEGMENT_RE.test(trimmed) || BEACON_LONG_HEX_SEGMENT_RE.test(trimmed);
}

function projectNameOf(cwd) {
  if (typeof cwd !== 'string') return 'unknown';
  const normalized = cwd.replace(/\\/g, '/').replace(/\/+$/g, '').trim();
  if (normalized.length === 0) return 'unknown';
  const segments = normalized.split('/').filter((segment) => segment.length > 0);
  if (segments.length === 0) return 'unknown';
  const tail = segments[segments.length - 1];
  if (!isNoiseBeaconProjectSegment(tail)) {
    return tail;
  }
  const multicaIndex = segments.findIndex(
    (segment) => segment.toLowerCase() === 'multica_workspaces',
  );
  if (multicaIndex >= 0) {
    const workdirIndex = segments.findIndex(
      (segment, index) => index > multicaIndex && segment.toLowerCase() === 'workdir',
    );
    if (workdirIndex >= 0) {
      for (let index = segments.length - 1; index > workdirIndex; index -= 1) {
        const candidate = segments[index];
        if (!isNoiseBeaconProjectSegment(candidate)) {
          return candidate;
        }
      }
    }
    return 'Multica 任务';
  }
  const isPosixHomeRoot =
    normalized.startsWith('/') &&
    segments.length >= 2 &&
    (segments[0] === 'Users' || segments[0] === 'home');
  for (let index = segments.length - 2; index >= 0; index -= 1) {
    if (isPosixHomeRoot && index <= 1) continue;
    const candidate = segments[index];
    if (
      isNoiseBeaconProjectSegment(candidate) ||
      BEACON_SYSTEM_ROOT_SEGMENTS.has(candidate.toLowerCase())
    ) {
      continue;
    }
    return candidate;
  }
  return 'Multica 任务';
}

/**
 * 发一次阻塞式 interaction_request，等带相同 requestId 的 interaction_result。
 * 任何异常路径（socket 不存在 / 非本人 socket / 连接失败 / 超时 / 中止 / EOF）
 * 一律 resolve 成 fallback_native —— 调用方据此静默退回 Pi 原生流程。
 */
export function requestInteraction(request, timeoutMs = 0, signal) {
  const fallback = { requestId: request.requestId, action: 'fallback_native' };
  return new Promise((resolve) => {
    const socketPath = resolveSocketPath();
    if (!socketIsOwnedByUser(socketPath)) {
      resolve(fallback);
      return;
    }

    let socket;
    try {
      socket = connect(socketPath);
    } catch {
      resolve(fallback);
      return;
    }

    let settled = false;
    let buffer = '';
    const hasTimeout =
      typeof timeoutMs === 'number' && Number.isFinite(timeoutMs) && timeoutMs > 0;
    // 保持超时定时器 ref（仅在显式正数 timeoutMs 时挂起），避免无 TTY 进程在等待审批响应期间因句柄归零提前退出；
    // finish() / onAbort() 都会按需 clearTimeout(timer)。无超时时依靠保持连接的 ref Unix socket 等待收口。
    const timer = hasTimeout
      ? setTimeout(() => finish(fallback), Math.max(1, timeoutMs))
      : undefined;

    function onAbort() {
      finish(fallback);
    }

    function finish(response) {
      if (settled) return;
      settled = true;
      if (timer !== undefined) {
        clearTimeout(timer);
      }
      if (signal && typeof signal.removeEventListener === 'function') {
        try {
          signal.removeEventListener('abort', onAbort);
        } catch {
          /* 忽略 */
        }
      }
      try {
        socket.removeAllListeners();
        socket.destroy();
      } catch {
        /* 忽略 */
      }
      resolve(response);
    }

    if (signal && signal.aborted === true) {
      finish(fallback);
      return;
    }
    if (signal && typeof signal.addEventListener === 'function') {
      try {
        signal.addEventListener('abort', onAbort, { once: true });
      } catch {
        /* 忽略 */
      }
    }

    try {
      socket.setEncoding('utf8');
      socket.on('error', () => finish(fallback));
      socket.on('close', () => finish(fallback));
      socket.on('end', () => finish(fallback));
      socket.on('data', (chunk) => {
        buffer += chunk;
        let newline = buffer.indexOf('\n');
        while (newline !== -1) {
          const line = buffer.slice(0, newline).trim();
          buffer = buffer.slice(newline + 1);
          newline = buffer.indexOf('\n');
          if (line.length === 0) continue;
          let parsed;
          try {
            parsed = JSON.parse(line);
          } catch {
            continue;
          }
          if (!parsed || typeof parsed !== 'object') continue;
          if (parsed.type !== 'interaction_result') continue;
          const response = parsed.response;
          if (!response || typeof response !== 'object') continue;
          if (response.requestId !== request.requestId) continue;
          finish(response);
          return;
        }
      });
      socket.once('connect', () => {
        try {
          socket.write(JSON.stringify({ type: 'interaction_request', request }) + '\n');
        } catch {
          finish(fallback);
        }
      });
    } catch {
      finish(fallback);
    }
  });
}

const MAX_APPROVED_BASH_CALLS = 64;
const piApprovedBashCommands = new Map();

function rememberApprovedBashToolCall(toolCallId, command) {
  if (typeof toolCallId !== 'string' || toolCallId.length === 0) return;
  if (typeof command !== 'string' || command.trim().length === 0) return;
  if (piApprovedBashCommands.size >= MAX_APPROVED_BASH_CALLS) {
    const oldest = piApprovedBashCommands.keys().next();
    if (!oldest.done) piApprovedBashCommands.delete(oldest.value);
  }
  piApprovedBashCommands.set(toolCallId, command);
}

function consumeApprovedBashToolCall(toolCallId) {
  if (typeof toolCallId !== 'string' || toolCallId.length === 0) return undefined;
  const cmd = piApprovedBashCommands.get(toolCallId);
  if (cmd !== undefined) piApprovedBashCommands.delete(toolCallId);
  return cmd;
}

const PI_GIT_HOOK_FAILURE_RE =
  /!\s*\[(?:remote\s+)?rejected\]|pre-receive hook declined|hook declined|failed to push some refs|updates were rejected|non-fast-forward|pre-commit hook|commit-msg hook|pre-push hook|husky\s*-|remote:\s*(?:error|\[rejected\]|rejected|fatal|denied)|commit message.*(?:invalid|format|规范|不符合)|hook\s+(?:failed|rejected|blocked)|error:\s*failed to push/iu;
const PI_GENERIC_FAILURE_LINE_RE =
  /^(?:fatal:|error:|remote:\s*(?:error|fatal|!)|!\s*\[|stderr:|permission denied|rejected|denied)/iu;

function extractTextFromPiToolResult(rawResult) {
  if (typeof rawResult === 'string') return rawResult;
  if (!rawResult || typeof rawResult !== 'object') return '';
  const parts = [];
  if (typeof rawResult.error === 'string') parts.push(rawResult.error);
  if (typeof rawResult.message === 'string') parts.push(rawResult.message);
  if (typeof rawResult.stderr === 'string') parts.push(rawResult.stderr);
  if (typeof rawResult.stdout === 'string') parts.push(rawResult.stdout);
  if (typeof rawResult.output === 'string') parts.push(rawResult.output);
  if (typeof rawResult.text === 'string') parts.push(rawResult.text);
  if (Array.isArray(rawResult.content)) {
    for (const block of rawResult.content) {
      if (typeof block === 'string') {
        parts.push(block);
      } else if (block && typeof block === 'object' && typeof block.text === 'string') {
        parts.push(block.text);
      }
    }
  }
  return parts.join('\n');
}

/**
 * 纯函数：从 Pi `tool_execution_end` 输出中提取高信号失败摘要（如 git hook / 远端拒推 / commit-msg 校验失败）。
 * 即使命令尾接了 `2>&1 | sed ...; echo ...` 掩盖了非零退出码，只要对已放行 git 命令检测到明确拒推/Hook 报错行也会识别。
 */
export function extractPiGitOrToolFailureSummary(rawResult, isError, command) {
  const rawText = extractTextFromPiToolResult(rawResult);
  // eslint-disable-next-line no-control-regex
  const cleanedText = rawText.replace(/\u001b\[[0-9;]*[a-zA-Z]/gu, '');
  const lines = cleanedText
    .split(/\r?\n/u)
    .map((line) => line.replace(/\s+/gu, ' ').trim())
    .filter((line) => line.length > 0 && !/^[-=]{3,}$/u.test(line));

  const hookHit = lines.find((line) => PI_GIT_HOOK_FAILURE_RE.test(line));
  if (hookHit !== undefined) {
    return hookHit.length > 160 ? `${hookHit.slice(0, 159)}…` : hookHit;
  }

  if (!isError) {
    return undefined;
  }

  const explicitErr = lines.find((line) => PI_GENERIC_FAILURE_LINE_RE.test(line));
  if (explicitErr !== undefined) {
    return explicitErr.length > 160 ? `${explicitErr.slice(0, 159)}…` : explicitErr;
  }

  const lastMeaningful = lines[lines.length - 1];
  if (lastMeaningful !== undefined) {
    return lastMeaningful.length > 160 ? `${lastMeaningful.slice(0, 159)}…` : lastMeaningful;
  }
  if (typeof command === 'string' && /\bgit\b/u.test(command)) {
    return 'Git 命令执行返回非零退出码';
  }
  return undefined;
}

function rememberAllowedToolCall(toolCallId) {
  if (typeof toolCallId !== 'string' || toolCallId.length === 0) return;
  try {
    const store = globalThis;
    if (!(store.__agentPulseAllowedToolCalls instanceof Set)) {
      store.__agentPulseAllowedToolCalls = new Set();
    }
    store.__agentPulseAllowedToolCalls.add(toolCallId);
  } catch {
    /* 记录失败不影响放行 */
  }
}

/**
 * 高危 / 仓库门禁 bash 命令走灵动岛拿许可。
 * 返回 undefined（放行）或 { block: true, reason }；永不抛异常、永不真阻塞 Pi。
 */
async function requestBashPermission(
  event,
  ctx,
  command,
  reasonText = '高危终端命令确认',
  _ruleId = undefined,
  extraRequestFields = {},
  skipLocalAlwaysAllowCache = false,
  onPolicyDecision = undefined,
) {
  const toolCallId = clip(event?.toolCallId);
  const cwd = cwdOf(ctx);
  const toolName = clip(event?.toolName) ?? 'bash';
  const sessionId = sessionIdOf(ctx);
  const now = Date.now();
  const terminal = captureTerminalHint();
  const request = {
    requestId: randomUUID(),
    kind: 'permission',
    agentType: AGENT_TYPE,
    sessionId,
    cwd: typeof cwd === 'string' ? cwd : '',
    projectName: projectNameOf(cwd),
    toolName,
    createdAt: now,
    expiresAt: 0,
    ...(toolCallId !== undefined ? { toolUseId: toolCallId } : {}),
    ...(terminal !== undefined ? { terminal } : {}),
    ...extraRequestFields,
    command,
    reason: reasonText,
  };

  // 让看板/灵动岛先进入「等待用户」状态，用户体验上不是凭空卡住。
  emitBeacon('ui_prompt_start', ctx, {
    toolName,
    toolCallId,
    promptMessage: clip(`${reasonText}：${command}`),
    ...describeToolArgs(event?.input ?? event?.args),
  });

  let response;
  try {
    response = await requestInteraction(
      request,
      0,
      ctx?.signal,
    );
  } finally {
    emitBeacon('ui_prompt_end', ctx, { toolName, toolCallId });
  }

  if (response.action === 'always_allow') {
    if (!skipLocalAlwaysAllowCache) {
      rememberAlwaysAllowedInSession(sessionId, command);
    }
    rememberAllowedToolCall(toolCallId);
    rememberApprovedBashToolCall(toolCallId, command);
    await onPolicyDecision?.('allow');
    return undefined;
  }
  if (response.action === 'allow') {
    rememberAllowedToolCall(toolCallId);
    rememberApprovedBashToolCall(toolCallId, command);
    await onPolicyDecision?.('allow');
    return undefined;
  }
  if (response.action === 'deny') {
    await onPolicyDecision?.('deny');
    const reason =
      typeof response.reason === 'string' && response.reason.trim().length > 0
        ? response.reason
        : '用户在 Vigil 灵动岛拒绝了该命令执行';
    return { block: true, reason };
  }
  // fallback_native / 超时 / 离线：静默放行，交给 Pi 原生流程。
  await onPolicyDecision?.('confirm');
  return undefined;
}

/**
 * 拦截 `ask` / `ask_question` 工具并推送到灵动岛进行问答。
 * 有效回答或拒绝时返回 `{ block: true, reason }`；跳过/超时/离线/fallback_native 返回 undefined。
 */
async function requestAskAnswer(event, ctx, questions) {
  const toolCallId = clip(event?.toolCallId);
  const cwd = cwdOf(ctx);
  const toolName = clip(event?.toolName) ?? 'ask';
  const now = Date.now();
  const terminal = captureTerminalHint();
  const request = {
    requestId: randomUUID(),
    kind: 'question',
    agentType: AGENT_TYPE,
    sessionId: sessionIdOf(ctx),
    cwd: typeof cwd === 'string' ? cwd : '',
    projectName: projectNameOf(cwd),
    toolName,
    createdAt: now,
    expiresAt: 0,
    ...(toolCallId !== undefined ? { toolUseId: toolCallId } : {}),
    ...(terminal !== undefined ? { terminal } : {}),
    questions,
  };

  emitBeacon('ui_prompt_start', ctx, {
    toolName,
    toolCallId,
    promptMessage: clip('等待回答：' + questions[0].question),
  });

  let response;
  try {
    response = await requestInteraction(
      request,
      0,
      ctx?.signal,
    );
  } finally {
    emitBeacon('ui_prompt_end', ctx, { toolName, toolCallId });
  }

  if (response.action === 'answer' && hasEffectivePiAskAnswers(response.answers)) {
    return {
      block: true,
      reason: formatPiAskAnswerReason(questions, response.answers),
    };
  }
  if (response.action === 'deny') {
    const reason =
      typeof response.reason === 'string' && response.reason.trim().length > 0
        ? response.reason
        : '用户在 Vigil 灵动岛拒绝了该提问';
    return { block: true, reason };
  }
  // fallback_native / 跳过 / 超时 / 离线：优雅退回 Pi 原生 TUI 弹窗。
  return undefined;
}

function safeOn(pi, eventName, handler) {
  try {
    pi.on(eventName, handler);
  } catch {
    /* 老版本 Pi 不认识该事件：静默忽略 */
  }
}

// ============================================================================
// 自包含上下文策略与无头自动整理门控引擎 (v3，与 src/domain/context-policy.ts 100% 对齐)
// ============================================================================

// 大上下文（460K~700K+）摘要总结在思考模式下通常需 40~90s，且此时本轮回复已发完，
// 放宽至 120s 避免把即将完成的压缩活活掐断；支持 VIGIL_AUTO_COMPACT_TIMEOUT_MS 覆盖。
export const AUTO_COMPACT_TIMEOUT_MS = 120_000;
const AUTO_COMPACT_STATE_TTL_MS = 14 * 24 * 60 * 60 * 1000;
const AUTO_COMPACT_STATE_MAX_ENTRIES = 256;

const DEFAULT_CONTEXT_COMPACT_FLOOR_TOKENS = 120_000;
const PI_DEFAULT_RESERVE_TOKENS = 16_384;

const AUTO_COMPACT_COOLDOWN_TURNS = 3;
const AUTO_COMPACT_COOLDOWN_MS = 60_000;
const AUTO_COMPACT_MIN_GROWTH_TOKENS = 40_000;
const AUTO_COMPACT_MIN_GROWTH_RATIO = 0.15;
const AUTO_COMPACT_MIN_RECLAIM_RATIO = 0.25;
const AUTO_COMPACT_MIN_RECLAIM_TOKENS = 80_000;
const AUTO_COMPACT_LOW_YIELD_BACKOFF_TURNS = 6;
const AUTO_COMPACT_FLOOR_SATURATION_RATIO = 0.80;
const AUTO_COMPACT_FAILURE_BACKOFF_TURNS = [2, 4, 8];
const AUTO_COMPACT_MAX_CONSECUTIVE_FAILURES = 3;

export const HEADLESS_AUTO_COMPACT_INSTRUCTIONS =
  '保留4类精确事实（早期探索从简）：1.红线与否决项：禁改文件/接口、已否决方案与仓库禁令；2.环境锚点：工作目录、Git分支、工单/PR号与范围；3.进展与死胡同：已改文件路径/符号、末次校验报错原文与失败尝试；4.下一步具体待办。';

export const CONTEXT_COMPACT_PRESETS = {
  native_default: {
    mode: 'native_default',
    preset: 'native_default',
  },
  compact: {
    mode: 'managed',
    preset: 'compact',
    triggerRatio: 0.65,
    triggerCapTokens: 300_000,
    floorTokens: DEFAULT_CONTEXT_COMPACT_FLOOR_TOKENS,
  },
  balanced: {
    mode: 'managed',
    preset: 'balanced',
    triggerRatio: 0.75,
    triggerCapTokens: 460_000,
    floorTokens: DEFAULT_CONTEXT_COMPACT_FLOOR_TOKENS,
  },
  spacious: {
    mode: 'managed',
    preset: 'spacious',
    triggerRatio: 0.85,
    triggerCapTokens: 640_000,
    floorTokens: DEFAULT_CONTEXT_COMPACT_FLOOR_TOKENS,
  },
};

export const DEFAULT_CONTEXT_POLICY_CONFIG = {
  schemaVersion: 1,
  updatedAt: 0,
  surfaces: {
    headless_orchestrated: CONTEXT_COMPACT_PRESETS.balanced,
    interactive: CONTEXT_COMPACT_PRESETS.native_default,
  },
  agentOverrides: {},
};

function createDefaultContextPolicyConfig(updatedAt = 0) {
  return {
    schemaVersion: 1,
    updatedAt,
    surfaces: {
      headless_orchestrated: { ...CONTEXT_COMPACT_PRESETS.balanced },
      interactive: { ...CONTEXT_COMPACT_PRESETS.native_default },
    },
    agentOverrides: {},
  };
}

function toPolicyPositiveInt(value) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    return undefined;
  }
  return Math.round(value);
}

function toPolicyNonNegativeInt(value) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    return undefined;
  }
  return Math.round(value);
}

function clampPolicyInt(value, min, max) {
  const lo = Math.min(min, max);
  const hi = Math.max(min, max);
  return Math.min(hi, Math.max(lo, Math.round(value)));
}

function minPolicyDefined(a, b) {
  if (a !== undefined && b !== undefined) {
    return Math.min(a, b);
  }
  return a ?? b;
}

const contextPolicyFileCache = new Map();

export function clearContextPolicyCache() {
  contextPolicyFileCache.clear();
}

export function resolveContextPolicyPath(options = {}) {
  const env = options?.env ?? process.env;
  const explicit =
    nonEmptyTrimmed(options?.contextPolicyPath) ??
    nonEmptyTrimmed(env?.VIGIL_CONTEXT_POLICY_PATH);
  if (explicit !== undefined) return explicit;
  const explicitHome = nonEmptyTrimmed(options?.homeDir);
  if (explicitHome !== undefined) {
    return join(explicitHome, '.agentpulse', 'context-policy.json');
  }
  const stateDir = nonEmptyTrimmed(env?.AGENT_PULSE_STATE_DIR);
  if (stateDir !== undefined) {
    return join(stateDir, 'context-policy.json');
  }
  if (env?.VITEST === 'true' || env?.NODE_ENV === 'test') {
    return undefined;
  }
  return join(homedir(), '.agentpulse', 'context-policy.json');
}

export function resolveAutoCompactStatePath(options = {}) {
  const env = options?.env ?? process.env;
  const explicit =
    nonEmptyTrimmed(options?.autoCompactStatePath) ??
    nonEmptyTrimmed(env?.VIGIL_AUTO_COMPACT_STATE_PATH);
  if (explicit !== undefined) return explicit;
  const explicitHome = nonEmptyTrimmed(options?.homeDir);
  if (explicitHome !== undefined) {
    return join(explicitHome, '.agentpulse', 'auto-compact-state.json');
  }
  const stateDir = nonEmptyTrimmed(env?.AGENT_PULSE_STATE_DIR);
  if (stateDir !== undefined) {
    return join(stateDir, 'auto-compact-state.json');
  }
  if (env?.VITEST === 'true' || env?.NODE_ENV === 'test') {
    return undefined;
  }
  return join(homedir(), '.agentpulse', 'auto-compact-state.json');
}

function normalizeCompactThresholdSpec(raw, fallbackSpec) {
  const obj = asPlainObject(raw);
  if (!obj) return { ...fallbackSpec };
  const rawPreset = typeof obj.preset === 'string' ? obj.preset.trim() : undefined;
  const preset =
    rawPreset === 'native_default' ||
    rawPreset === 'compact' ||
    rawPreset === 'balanced' ||
    rawPreset === 'spacious'
      ? rawPreset
      : fallbackSpec.preset;
  const basePreset = CONTEXT_COMPACT_PRESETS[preset] ?? fallbackSpec;
  const mode =
    obj.mode === 'native_default' || obj.mode === 'managed'
      ? obj.mode
      : basePreset.mode;
  if (mode === 'native_default') {
    return { mode: 'native_default', preset: preset === 'native_default' ? 'native_default' : preset };
  }
  const triggerRatio =
    typeof obj.triggerRatio === 'number' &&
    Number.isFinite(obj.triggerRatio) &&
    obj.triggerRatio > 0 &&
    obj.triggerRatio <= 1
      ? obj.triggerRatio
      : basePreset.triggerRatio;
  const triggerCapTokens =
    toPolicyPositiveInt(obj.triggerCapTokens) ?? basePreset.triggerCapTokens;
  const floorTokens =
    toPolicyPositiveInt(obj.floorTokens) ??
    basePreset.floorTokens ??
    DEFAULT_CONTEXT_COMPACT_FLOOR_TOKENS;
  return {
    mode: 'managed',
    preset: preset === 'native_default' ? 'balanced' : preset,
    ...(triggerRatio !== undefined ? { triggerRatio } : {}),
    ...(triggerCapTokens !== undefined ? { triggerCapTokens } : {}),
    floorTokens,
  };
}

function normalizeContextPolicyPayload(raw) {
  const obj = asPlainObject(raw);
  if (!obj || obj.schemaVersion !== 1) {
    return createDefaultContextPolicyConfig();
  }
  const surfacesObj = asPlainObject(obj.surfaces);
  const headlessSpec = normalizeCompactThresholdSpec(
    surfacesObj?.headless_orchestrated,
    CONTEXT_COMPACT_PRESETS.balanced,
  );
  const interactiveSpec = normalizeCompactThresholdSpec(
    surfacesObj?.interactive,
    CONTEXT_COMPACT_PRESETS.native_default,
  );
  const overridesObj = asPlainObject(obj.agentOverrides);
  const piRaw = asPlainObject(overridesObj?.pi ?? overridesObj?.['pi-agent']);
  let piOverride;
  if (piRaw) {
    const rawPreset = typeof piRaw.preset === 'string' ? piRaw.preset.trim() : undefined;
    const preset =
      rawPreset === 'native_default' ||
      rawPreset === 'compact' ||
      rawPreset === 'balanced' ||
      rawPreset === 'spacious'
        ? rawPreset
        : 'native_default';
    piOverride = {
      syncExternalConfig: piRaw.syncExternalConfig === true,
      preset,
      ...(piRaw.interactiveOverride !== undefined
        ? {
            interactiveOverride: normalizeCompactThresholdSpec(
              piRaw.interactiveOverride,
              CONTEXT_COMPACT_PRESETS[preset] ?? CONTEXT_COMPACT_PRESETS.native_default,
            ),
          }
        : {}),
      ...(piRaw.headlessOverride !== undefined
        ? {
            headlessOverride: normalizeCompactThresholdSpec(
              piRaw.headlessOverride,
              CONTEXT_COMPACT_PRESETS[preset] ?? CONTEXT_COMPACT_PRESETS.balanced,
            ),
          }
        : {}),
    };
  }
  return {
    schemaVersion: 1,
    updatedAt:
      typeof obj.updatedAt === 'number' && Number.isFinite(obj.updatedAt) ? obj.updatedAt : 0,
    surfaces: {
      headless_orchestrated: headlessSpec,
      interactive: interactiveSpec,
    },
    agentOverrides: piOverride !== undefined ? { pi: piOverride } : {},
  };
}

export function readContextPolicySync(options = {}) {
  const policyPath = resolveContextPolicyPath(options);
  if (policyPath === undefined) {
    return createDefaultContextPolicyConfig();
  }
  try {
    const stats = statSync(policyPath);
    if (!stats || typeof stats.mtimeMs !== 'number') {
      return createDefaultContextPolicyConfig();
    }
    const cached = contextPolicyFileCache.get(policyPath);
    if (
      cached &&
      cached.mtimeMs === stats.mtimeMs &&
      cached.size === stats.size
    ) {
      return cached.policy;
    }
    if (typeof stats.size === 'number' && stats.size > MAX_POLICY_FILE_BYTES) {
      return createDefaultContextPolicyConfig();
    }
    const raw = readFileSync(policyPath, 'utf8');
    const policy = normalizeContextPolicyPayload(JSON.parse(raw));
    contextPolicyFileCache.set(policyPath, {
      mtimeMs: stats.mtimeMs,
      size: stats.size,
      policy,
    });
    return policy;
  } catch {
    contextPolicyFileCache.delete(policyPath);
    return createDefaultContextPolicyConfig();
  }
}

export function resolvePiExecutionSurface(ctx, env = process.env) {
  const mode = typeof ctx?.mode === 'string' ? ctx.mode.trim().toLowerCase() : undefined;
  if (mode === 'json' || mode === 'print') {
    return 'headless_orchestrated';
  }
  if (mode === 'tui') {
    return 'interactive';
  }
  const cwd = cwdOf(ctx);
  if (isHeadlessOrchestratedCwd(cwd, env) && ctx?.hasUI !== true) {
    return 'headless_orchestrated';
  }
  return 'interactive';
}

function selectPiCompactSpec(policy, executionSurface) {
  const cfg = policy ?? DEFAULT_CONTEXT_POLICY_CONFIG;
  const override = cfg.agentOverrides?.pi;
  if (override !== undefined) {
    if (executionSurface === 'headless_orchestrated') {
      if (override.headlessOverride !== undefined) {
        return override.headlessOverride;
      }
      if (override.syncExternalConfig) {
        return CONTEXT_COMPACT_PRESETS[override.preset] ?? CONTEXT_COMPACT_PRESETS.balanced;
      }
      return cfg.surfaces.headless_orchestrated;
    }
    if (override.interactiveOverride !== undefined) {
      return override.interactiveOverride;
    }
    if (override.syncExternalConfig) {
      return CONTEXT_COMPACT_PRESETS[override.preset] ?? CONTEXT_COMPACT_PRESETS.native_default;
    }
    return cfg.surfaces.interactive;
  }
  return cfg.surfaces[executionSurface] ?? CONTEXT_COMPACT_PRESETS.native_default;
}

const ONE_M_WINDOW_RE = /\[1m\]|(?:^|[-_\s/])1m(?:$|[-_\s/])/i;

function lookupPiFallbackModelWindow(modelName) {
  if (typeof modelName !== 'string') return undefined;
  const cleaned = modelName.trim().toLowerCase();
  if (cleaned.length === 0) return undefined;
  let baseWindow;
  if (
    (cleaned.includes('gemini') && (cleaned.includes('pro') || cleaned.includes('flash'))) ||
    cleaned.includes('hydrogen') ||
    cleaned.includes('carbon') ||
    cleaned.includes('neon') ||
    cleaned.includes('deepseek-v4') ||
    cleaned.includes('deepseek v4')
  ) {
    baseWindow = 1_000_000;
  } else if (cleaned.includes('gpt-5') || cleaned.includes('gpt 5') || /(?:^|[^a-z0-9])o3(?:$|[^a-z0-9])/u.test(cleaned)) {
    baseWindow = 400_000;
  } else if (cleaned.includes('opus') || cleaned.includes('sonnet') || cleaned.includes('haiku') || cleaned.includes('o4-mini') || cleaned.includes('o4 mini')) {
    baseWindow = 200_000;
  } else if (
    cleaned.includes('gpt-4') ||
    cleaned.includes('deepseek') ||
    cleaned.includes('qwen') ||
    cleaned.includes('glm') ||
    cleaned.includes('kimi') ||
    cleaned.includes('minimax')
  ) {
    baseWindow = 128_000;
  }
  if (baseWindow === undefined) return undefined;
  if (baseWindow < 1_000_000 && ONE_M_WINDOW_RE.test(cleaned)) {
    return 1_000_000;
  }
  return baseWindow;
}

export function resolvePiAutoCompactThreshold({ ctx, usage, policy, executionSurface, env = process.env }) {
  const surface = executionSurface ?? resolvePiExecutionSurface(ctx, env);
  const spec = selectPiCompactSpec(policy ?? DEFAULT_CONTEXT_POLICY_CONFIG, surface);
  if (spec.mode !== 'managed') {
    return {
      executionSurface: surface,
      spec,
      isManaged: false,
      contextWindow: undefined,
      thresholdTokens: undefined,
    };
  }
  const contextWindow =
    toPolicyPositiveInt(usage?.contextWindow) ??
    toPolicyPositiveInt(ctx?.model?.contextWindow) ??
    lookupPiFallbackModelWindow(ctx?.model?.id ?? ctx?.model?.name);
  if (contextWindow === undefined) {
    return {
      executionSurface: surface,
      spec,
      isManaged: true,
      contextWindow: undefined,
      thresholdTokens: undefined,
    };
  }
  const safetyMarginTokens = PI_DEFAULT_RESERVE_TOKENS;
  const nativeThreshold = Math.max(
    Math.min(32_000, contextWindow),
    contextWindow - safetyMarginTokens,
  );
  const upperBound =
    contextWindow <= safetyMarginTokens
      ? Math.max(1, contextWindow)
      : nativeThreshold;
  const requestedFloor = Math.max(
    DEFAULT_CONTEXT_COMPACT_FLOOR_TOKENS,
    toPolicyPositiveInt(spec.floorTokens) ?? DEFAULT_CONTEXT_COMPACT_FLOOR_TOKENS,
  );
  const effectiveFloor = Math.min(upperBound, requestedFloor);
  const ratioTarget =
    typeof spec.triggerRatio === 'number' && Number.isFinite(spec.triggerRatio)
      ? Math.round(spec.triggerRatio * contextWindow)
      : undefined;
  const capTarget = toPolicyPositiveInt(spec.triggerCapTokens);
  const rawTarget = minPolicyDefined(capTarget, ratioTarget) ?? nativeThreshold ?? upperBound;
  const thresholdTokens = clampPolicyInt(rawTarget, effectiveFloor, upperBound);
  return {
    executionSurface: surface,
    spec,
    isManaged: true,
    contextWindow,
    thresholdTokens,
  };
}

function normalizeSessionAutoCompactStatus(sessionId, raw) {
  const obj = asPlainObject(raw);
  if (!obj) return undefined;
  const circuitState =
    obj.circuitState === 'armed' ||
    obj.circuitState === 'cooldown' ||
    obj.circuitState === 'backoff' ||
    obj.circuitState === 'circuit_broken'
      ? obj.circuitState
      : obj.circuitBroken === true
        ? 'circuit_broken'
        : 'armed';
  const circuitReason =
    obj.circuitReason === 'floor_saturated' || obj.circuitReason === 'repeated_failure'
      ? obj.circuitReason
      : undefined;
  const updatedAt =
    typeof obj.updatedAt === 'number' && Number.isFinite(obj.updatedAt) ? obj.updatedAt : 0;
  return {
    sessionId: typeof obj.sessionId === 'string' && obj.sessionId.length > 0 ? obj.sessionId : sessionId,
    circuitState,
    ...(circuitReason !== undefined ? { circuitReason } : {}),
    circuitBroken: obj.circuitBroken === true || circuitState === 'circuit_broken',
    attemptCount: toPolicyNonNegativeInt(obj.attemptCount) ?? 0,
    consecutiveLowYieldCount: toPolicyNonNegativeInt(obj.consecutiveLowYieldCount) ?? 0,
    consecutiveFailureCount: toPolicyNonNegativeInt(obj.consecutiveFailureCount) ?? 0,
    currentTurnIndex: toPolicyNonNegativeInt(obj.currentTurnIndex) ?? 0,
    ...(toPolicyNonNegativeInt(obj.lastAttemptTurnIndex) !== undefined
      ? { lastAttemptTurnIndex: toPolicyNonNegativeInt(obj.lastAttemptTurnIndex) }
      : {}),
    ...(typeof obj.lastAttemptAt === 'number' && Number.isFinite(obj.lastAttemptAt)
      ? { lastAttemptAt: obj.lastAttemptAt }
      : {}),
    ...(typeof obj.lastSucceededAt === 'number' && Number.isFinite(obj.lastSucceededAt)
      ? { lastSucceededAt: obj.lastSucceededAt }
      : {}),
    ...(toPolicyPositiveInt(obj.lastTokensBefore) !== undefined
      ? { lastTokensBefore: toPolicyPositiveInt(obj.lastTokensBefore) }
      : {}),
    ...(toPolicyNonNegativeInt(obj.lastTokensAfter) !== undefined
      ? { lastTokensAfter: toPolicyNonNegativeInt(obj.lastTokensAfter) }
      : {}),
    ...(toPolicyPositiveInt(obj.lastThresholdTokens) !== undefined
      ? { lastThresholdTokens: toPolicyPositiveInt(obj.lastThresholdTokens) }
      : {}),
    ...(toPolicyNonNegativeInt(obj.backoffUntilTurn) !== undefined
      ? { backoffUntilTurn: toPolicyNonNegativeInt(obj.backoffUntilTurn) }
      : {}),
    updatedAt,
  };
}

export function readAutoCompactStateFileSync(statePath) {
  const empty = { schemaVersion: 1, sessions: {} };
  if (typeof statePath !== 'string' || statePath.length === 0) {
    return empty;
  }
  try {
    const raw = readFileSync(statePath, 'utf8');
    const parsed = asPlainObject(JSON.parse(raw));
    if (!parsed || parsed.schemaVersion !== 1) return empty;
    const rawSessions = asPlainObject(parsed.sessions);
    if (!rawSessions) return empty;
    const sessions = {};
    for (const [sid, entry] of Object.entries(rawSessions)) {
      const normalized = normalizeSessionAutoCompactStatus(sid, entry);
      if (normalized) {
        sessions[sid] = normalized;
      }
    }
    return { schemaVersion: 1, sessions };
  } catch {
    return empty;
  }
}

export function pruneAutoCompactStateSessions(sessions, nowMs = Date.now()) {
  const entries = Object.entries(sessions ?? {}).filter(([, status]) => {
    if (!status || typeof status !== 'object') return false;
    if (typeof status.updatedAt !== 'number' || !Number.isFinite(status.updatedAt)) return false;
    return nowMs - status.updatedAt <= AUTO_COMPACT_STATE_TTL_MS;
  });
  entries.sort((a, b) => (b[1].updatedAt ?? 0) - (a[1].updatedAt ?? 0));
  const kept = entries.slice(0, AUTO_COMPACT_STATE_MAX_ENTRIES);
  const out = {};
  for (const [sid, status] of kept) {
    out[sid] = status;
  }
  return out;
}

export function writeAutoCompactStateFileSync(statePath, state, nowMs = Date.now()) {
  if (typeof statePath !== 'string' || statePath.length === 0) return false;
  const prunedSessions = pruneAutoCompactStateSessions(state?.sessions ?? {}, nowMs);
  const payload = JSON.stringify(
    { schemaVersion: 1, sessions: prunedSessions },
    null,
    2,
  );
  const tmpPath = `${statePath}.tmp-${process.pid}-${randomUUID()}`;
  try {
    mkdirSync(dirname(statePath), { recursive: true });
    writeFileSync(tmpPath, payload, 'utf8');
    renameSync(tmpPath, statePath);
    return true;
  } catch {
    try {
      unlinkSync(tmpPath);
    } catch {
      /* 忽略临时文件清理失败 */
    }
    return false;
  }
}

export function inspectPiBranchForAutoCompact(ctx) {
  let branch;
  try {
    if (typeof ctx?.sessionManager?.getBranch === 'function') {
      branch = ctx.sessionManager.getBranch();
    }
  } catch {
    branch = undefined;
  }
  if (!Array.isArray(branch)) {
    return {
      branchAvailable: false,
      userTurns: 0,
      hasTailCompaction: false,
      lastCompactionTurn: undefined,
      userTurnsAfterCompaction: 0,
      lastCompactionAt: undefined,
      lastEntryIsCompaction: false,
    };
  }
  let userTurns = 0;
  let lastCompactionIdx = -1;
  let userTurnsAtLastCompaction = 0;
  let lastCompactionAt;
  for (let i = 0; i < branch.length; i += 1) {
    const entry = branch[i];
    if (!entry || typeof entry !== 'object') continue;
    const isUser =
      (entry.type === 'message' && entry.message?.role === 'user') || entry.role === 'user';
    if (isUser) {
      userTurns += 1;
    } else if (entry.type === 'compaction') {
      lastCompactionIdx = i;
      userTurnsAtLastCompaction = userTurns;
      const parsedTs =
        typeof entry.timestamp === 'string' ? Date.parse(entry.timestamp) : Number.NaN;
      lastCompactionAt = Number.isFinite(parsedTs) ? parsedTs : undefined;
    }
  }
  const hasTailCompaction = lastCompactionIdx >= 0;
  const lastEntryIsCompaction =
    branch.length > 0 && branch[branch.length - 1]?.type === 'compaction';
  return {
    branchAvailable: true,
    userTurns,
    hasTailCompaction,
    lastCompactionTurn: hasTailCompaction ? userTurnsAtLastCompaction : undefined,
    userTurnsAfterCompaction: hasTailCompaction ? userTurns - userTurnsAtLastCompaction : 0,
    lastCompactionAt,
    lastEntryIsCompaction,
  };
}

export function evaluateAutoCompactGate(input) {
  const prevState = input.state;
  const currentCircuit = prevState?.circuitState ?? 'armed';

  // Gate 1: Lifecycle & re-entrancy safety check (only safe on non-aborted agent_settled)
  if (
    input.lifecyclePhase !== 'agent_settled' ||
    input.aborted === true ||
    input.stopReason === 'error' ||
    input.inFlight === true
  ) {
    return {
      allowed: false,
      skipReason: 'unsafe_lifecycle_phase',
      circuitState: currentCircuit,
      detail: `生命周期阶段 ${input.lifecyclePhase} 不允许自动压缩`,
    };
  }

  // Gate 4/5: Permanent session circuit breaker
  if (prevState?.circuitState === 'circuit_broken' || prevState?.circuitBroken === true) {
    const isFailureBreak = prevState.circuitReason === 'repeated_failure';
    return {
      allowed: false,
      skipReason: isFailureBreak
        ? 'circuit_broken_repeated_failure'
        : 'circuit_broken_floor_saturated',
      circuitState: 'circuit_broken',
      detail: isFailureBreak
        ? '连续自动压缩失败已触发熔断，本会话不再自动触发'
        : '压缩后底噪已饱和，已触发熔断并交由换窗提醒接管',
    };
  }

  // Gate 4/5: Active backoff turn window
  if (
    prevState?.backoffUntilTurn !== undefined &&
    input.currentTurnIndex < prevState.backoffUntilTurn
  ) {
    return {
      allowed: false,
      skipReason: 'backoff_active',
      circuitState: 'backoff',
      detail: `处于退避保护期（至第 ${prevState.backoffUntilTurn} 轮）`,
    };
  }

  const threshold = toPolicyPositiveInt(input.effectiveThresholdTokens);
  const currentTokens = toPolicyPositiveInt(input.currentTokens);
  if (threshold === undefined || currentTokens === undefined) {
    return {
      allowed: false,
      skipReason: 'below_threshold',
      circuitState: currentCircuit === 'circuit_broken' ? 'circuit_broken' : 'armed',
      ...(threshold === undefined ? {} : { requiredTokens: threshold }),
      detail: '缺少当前上下文水位或有效压缩阈值',
    };
  }

  // Gate 2: Raw threshold & net growth above lastTokensAfter
  if (currentTokens < threshold) {
    return {
      allowed: false,
      skipReason: 'below_threshold',
      circuitState: 'armed',
      requiredTokens: threshold,
      detail: `当前水位 ${currentTokens} 低于触发线 ${threshold}`,
    };
  }

  if (prevState?.lastTokensAfter !== undefined && prevState.lastTokensAfter > 0) {
    const minGrowth = Math.max(
      AUTO_COMPACT_MIN_GROWTH_TOKENS,
      Math.round(AUTO_COMPACT_MIN_GROWTH_RATIO * threshold),
    );
    const requiredTokens = Math.max(threshold, prevState.lastTokensAfter + minGrowth);
    if (currentTokens < requiredTokens) {
      return {
        allowed: false,
        skipReason: 'insufficient_growth_since_last_compact',
        circuitState: currentCircuit === 'backoff' ? 'armed' : currentCircuit,
        requiredTokens,
        detail: `距上次压缩后水位 ${prevState.lastTokensAfter} 净增长不足（需达到 ${requiredTokens}）`,
      };
    }
  }

  const requiredTokens =
    prevState?.lastTokensAfter !== undefined && prevState.lastTokensAfter > 0
      ? Math.max(
          threshold,
          prevState.lastTokensAfter +
            Math.max(
              AUTO_COMPACT_MIN_GROWTH_TOKENS,
              Math.round(AUTO_COMPACT_MIN_GROWTH_RATIO * threshold),
            ),
        )
      : threshold;

  // Gate 3: Dual-dimension cooldown (>= 3 turns since last non-failure attempt & >= 60s since last attempt)
  const inFailureRetryRecovery = (prevState?.consecutiveFailureCount ?? 0) > 0;
  if (
    !inFailureRetryRecovery &&
    prevState?.lastAttemptTurnIndex !== undefined &&
    input.currentTurnIndex - prevState.lastAttemptTurnIndex < AUTO_COMPACT_COOLDOWN_TURNS
  ) {
    return {
      allowed: false,
      skipReason: 'turn_or_time_cooldown',
      circuitState: 'cooldown',
      requiredTokens,
      detail: `轮次冷却中（需间隔至少 ${AUTO_COMPACT_COOLDOWN_TURNS} 轮）`,
    };
  }

  if (
    prevState?.lastAttemptAt !== undefined &&
    Number.isFinite(input.nowMs) &&
    input.nowMs - prevState.lastAttemptAt < AUTO_COMPACT_COOLDOWN_MS
  ) {
    return {
      allowed: false,
      skipReason: 'turn_or_time_cooldown',
      circuitState: 'cooldown',
      requiredTokens,
      detail: '时间冷却中（距上次尝试不足 60 秒）',
    };
  }

  return {
    allowed: true,
    circuitState: 'armed',
    requiredTokens,
    detail: `达到自动压缩门控条件（${currentTokens} >= ${requiredTokens}）`,
  };
}

export function recordAutoCompactAttempt(input) {
  const prev = input.previousState;
  const attemptCount = (prev?.attemptCount ?? 0) + 1;

  if (prev?.circuitState === 'circuit_broken' || prev?.circuitBroken === true) {
    return {
      ...prev,
      sessionId: input.sessionId,
      circuitState: 'circuit_broken',
      circuitBroken: true,
      attemptCount,
      currentTurnIndex: input.currentTurnIndex,
      lastAttemptTurnIndex: input.currentTurnIndex,
      lastAttemptAt: input.nowMs,
      updatedAt: input.nowMs,
    };
  }

  if (input.outcome === 'failed') {
    const consecutiveFailureCount = (prev?.consecutiveFailureCount ?? 0) + 1;
    const isCircuitBroken = consecutiveFailureCount >= AUTO_COMPACT_MAX_CONSECUTIVE_FAILURES;
    const backoffTurns =
      AUTO_COMPACT_FAILURE_BACKOFF_TURNS[
        Math.min(consecutiveFailureCount - 1, AUTO_COMPACT_FAILURE_BACKOFF_TURNS.length - 1)
      ] ?? 8;

    return {
      sessionId: input.sessionId,
      circuitState: isCircuitBroken ? 'circuit_broken' : 'backoff',
      ...(isCircuitBroken ? { circuitReason: 'repeated_failure' } : {}),
      circuitBroken: isCircuitBroken,
      attemptCount,
      consecutiveLowYieldCount: prev?.consecutiveLowYieldCount ?? 0,
      consecutiveFailureCount,
      currentTurnIndex: input.currentTurnIndex,
      lastAttemptTurnIndex: input.currentTurnIndex,
      lastAttemptAt: input.nowMs,
      ...(prev?.lastSucceededAt === undefined ? {} : { lastSucceededAt: prev.lastSucceededAt }),
      ...(prev?.lastTokensBefore === undefined ? {} : { lastTokensBefore: prev.lastTokensBefore }),
      ...(prev?.lastTokensAfter === undefined ? {} : { lastTokensAfter: prev.lastTokensAfter }),
      ...(input.thresholdTokens !== undefined
        ? { lastThresholdTokens: Math.round(input.thresholdTokens) }
        : prev?.lastThresholdTokens !== undefined
          ? { lastThresholdTokens: prev.lastThresholdTokens }
          : {}),
      ...(isCircuitBroken ? {} : { backoffUntilTurn: input.currentTurnIndex + backoffTurns }),
      updatedAt: input.nowMs,
    };
  }

  const tokensBefore = toPolicyPositiveInt(input.tokensBefore);
  const tokensAfter = toPolicyNonNegativeInt(input.tokensAfter);
  const thresholdTokens = toPolicyPositiveInt(input.thresholdTokens) ?? prev?.lastThresholdTokens;

  const reclaimed =
    tokensBefore !== undefined && tokensAfter !== undefined
      ? Math.max(0, tokensBefore - tokensAfter)
      : undefined;
  const reclaimRatio =
    reclaimed !== undefined && tokensBefore !== undefined && tokensBefore > 0
      ? reclaimed / tokensBefore
      : undefined;

  const isLowYield =
    reclaimRatio !== undefined &&
    reclaimed !== undefined &&
    reclaimRatio < AUTO_COMPACT_MIN_RECLAIM_RATIO &&
    reclaimed < AUTO_COMPACT_MIN_RECLAIM_TOKENS;

  const isFloorAboveThresholdRatio =
    tokensAfter !== undefined &&
    thresholdTokens !== undefined &&
    thresholdTokens > 0 &&
    tokensAfter >= AUTO_COMPACT_FLOOR_SATURATION_RATIO * thresholdTokens;

  let consecutiveLowYieldCount = 0;
  let circuitState = 'cooldown';
  let circuitReason;
  let backoffUntilTurn;

  if (isLowYield || isFloorAboveThresholdRatio) {
    consecutiveLowYieldCount = (prev?.consecutiveLowYieldCount ?? 0) + 1;
    if (isFloorAboveThresholdRatio || consecutiveLowYieldCount >= 2) {
      circuitState = 'circuit_broken';
      circuitReason = 'floor_saturated';
    } else {
      circuitState = 'backoff';
      backoffUntilTurn = input.currentTurnIndex + AUTO_COMPACT_LOW_YIELD_BACKOFF_TURNS;
    }
  }

  return {
    sessionId: input.sessionId,
    circuitState,
    ...(circuitReason === undefined ? {} : { circuitReason }),
    circuitBroken: circuitState === 'circuit_broken',
    attemptCount,
    consecutiveLowYieldCount,
    consecutiveFailureCount: 0,
    currentTurnIndex: input.currentTurnIndex,
    lastAttemptTurnIndex: input.currentTurnIndex,
    lastAttemptAt: input.nowMs,
    lastSucceededAt: input.nowMs,
    ...(tokensBefore === undefined ? {} : { lastTokensBefore: tokensBefore }),
    ...(tokensAfter === undefined ? {} : { lastTokensAfter: tokensAfter }),
    ...(thresholdTokens === undefined ? {} : { lastThresholdTokens: thresholdTokens }),
    ...(backoffUntilTurn === undefined ? {} : { backoffUntilTurn }),
    updatedAt: input.nowMs,
  };
}

export function runPiCompactWithTimeout(
  ctx,
  customInstructions = HEADLESS_AUTO_COMPACT_INSTRUCTIONS,
  timeoutMs = AUTO_COMPACT_TIMEOUT_MS,
) {
  return new Promise((resolve) => {
    if (typeof ctx?.compact !== 'function') {
      resolve({ ok: false, errorMessage: 'ctx.compact is not a function' });
      return;
    }
    let settled = false;
    let timer;
    const finish = (outcome) => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
      resolve(outcome);
    };
    const effectiveTimeout =
      typeof timeoutMs === 'number' && Number.isFinite(timeoutMs) && timeoutMs > 0
        ? timeoutMs
        : AUTO_COMPACT_TIMEOUT_MS;
    timer = setTimeout(() => {
      finish({
        ok: false,
        timedOut: true,
        errorMessage: `auto-compact timed out after ${effectiveTimeout}ms`,
      });
    }, effectiveTimeout);
    try {
      const maybePromise = ctx.compact({
        customInstructions,
        onComplete: (result) => {
          finish({ ok: true, result });
        },
        onError: (err) => {
          finish({
            ok: false,
            errorMessage: err instanceof Error ? err.message : String(err),
          });
        },
      });
      if (maybePromise && typeof maybePromise.catch === 'function') {
        maybePromise.catch((err) => {
          finish({
            ok: false,
            errorMessage: err instanceof Error ? err.message : String(err),
          });
        });
      }
    } catch (err) {
      finish({
        ok: false,
        errorMessage: err instanceof Error ? err.message : String(err),
      });
    }
  });
}

// ============================================================================
// 凭据防写入 & 防外泄 / 并发工作区踩踏 / 裁判路径保护 (Phase 2 自包含内核)
// ============================================================================

const PI_SECRET_EXAMPLE_OR_FIXTURE_PATH_RE =
  /(?:^|\/)(?:fixtures?|examples?|samples?|mocks?)\/|(?:\.example|\.sample)$/iu;
const PI_SECRET_PLACEHOLDER_TOKEN_RE =
  /test|example|dummy|placeholder|fake|sample|redacted|your_|xxxx|000000/iu;
const PI_SECRET_ALL_SAME_CHAR_RE = /^(.)\1+$/u;
const PI_SECRET_PATTERN_SPECS = [
  { regex: /\b(sk-(?:proj-|ant-)?)([A-Za-z0-9_-]{20,})\b/gu },
  { regex: /\b((?:ghp|gho|ghu|ghs|ghr)_)([A-Za-z0-9]{30,})\b/gu },
  { regex: /\b(AKIA)([0-9A-Z]{16})\b/gu },
  { regex: /-----BEGIN (?:RSA |EC |DSA |OPENSSH |PGP )?PRIVATE KEY-----/gu },
  { regex: /\b(SEC)([0-9a-f]{40,})\b/gu },
  { regex: /(access_token=)([0-9a-f]{32,})/gu, keepPrefixGroup1: true },
];
const PI_ENV_CODE_EXTS = new Set([
  '.ts',
  '.tsx',
  '.js',
  '.jsx',
  '.mjs',
  '.cjs',
  '.mts',
  '.cts',
  '.swift',
  '.py',
  '.go',
  '.rs',
  '.java',
  '.kt',
  '.kts',
  '.rb',
  '.php',
  '.cs',
]);
const PI_EXFIL_BINS = new Set(['curl', 'wget', 'nc', 'ncat', 'scp', 'sftp', 'rsync', 'ssh']);
const PI_EXFIL_PURE_SEARCH_BINS = new Set(['rg', 'grep', 'egrep', 'fgrep', 'ag', 'ack']);
const PI_EXFIL_WRAPPER_BINS = new Set([
  'command',
  'time',
  'nice',
  'nohup',
  'sudo',
  'timeout',
  'gtimeout',
]);
const PI_KEYCHAIN_EXTRACT_SUBCOMMANDS = new Set([
  'find-generic-password',
  'find-internet-password',
  'dump-keychain',
]);
const PI_SENSITIVE_VAR_NAME_RE =
  /^(?:OPENAI_API_KEY|ANTHROPIC_API_KEY|GITHUB_TOKEN|AWS_SECRET_ACCESS_KEY|.*(?:SECRET|TOKEN|API_KEY|PRIVATE_KEY|ACCESS_KEY|PASSWORD|AUTH_KEY).*)$/iu;
const PI_SENSITIVE_SSH_PATH_RE =
  /(?:~|\$HOME|\$\{HOME\}|\/Users\/[^/\s'"]+|\/home\/[^/\s'"]+)\/\.ssh\/(?:id_[^\s/'"]+|[^\s/'"]+\.pem)(?=$|[\s'";|&)])/gu;
const PI_SENSITIVE_CRED_FILE_RE =
  /(?:~|\$HOME|\$\{HOME\}|\/Users\/[^/\s'"]+|\/home\/[^/\s'"]+)\/(?:\.aws\/credentials|\.netrc|\.kube\/config)(?=$|[\s'";|&)])/iu;
const PI_ENV_FILE_REF_RE =
  /(?:^|[/\s'"@<])(\.env(?:\.[A-Za-z0-9_.-]+)?)(?=$|[\s'";|&)])/gu;
const PI_CREDENTIALS_REF_RE =
  /(?:~|\$HOME|\$\{HOME\}|\/Users\/[^/\s'"]+|\/home\/[^/\s'"]+)\/\.ssh\b|(?:^|[/\s'"@<])(?:\.aws\/credentials|credentials\.json|credentials)(?=$|[\s'";|&)])/iu;

function normalizePiSecretSlashes(filePath) {
  return String(filePath ?? '').trim().replace(/\\/gu, '/').replace(/\/+$/u, '');
}

function piSecretFileBasename(filePath) {
  const norm = normalizePiSecretSlashes(filePath);
  const idx = norm.lastIndexOf('/');
  return idx >= 0 ? norm.slice(idx + 1) : norm;
}

function isPiPlaceholderSecret(fullMatch, secretBody) {
  if (PI_SECRET_PLACEHOLDER_TOKEN_RE.test(fullMatch)) return true;
  return secretBody.length > 0 && PI_SECRET_ALL_SAME_CHAR_RE.test(secretBody);
}

function maskPiSecretToken(token) {
  if (token.length <= 8) return '***';
  return `${token.slice(0, 4)}***${token.slice(-4)}`;
}

function scanAndRedactPiSecretLine(lineText) {
  let hasRealSecret = false;
  let redacted = lineText;
  for (const spec of PI_SECRET_PATTERN_SPECS) {
    spec.regex.lastIndex = 0;
    redacted = redacted.replace(spec.regex, (fullMatch, g1, g2) => {
      const body = g2 ?? g1 ?? fullMatch;
      if (isPiPlaceholderSecret(fullMatch, body)) {
        return fullMatch;
      }
      hasRealSecret = true;
      if (spec.keepPrefixGroup1 && g1 !== undefined && g2 !== undefined) {
        return `${g1}${maskPiSecretToken(g2)}`;
      }
      return maskPiSecretToken(fullMatch);
    });
  }
  if (!hasRealSecret) return undefined;
  const cleaned = redacted.replace(/\s+/gu, ' ').trim();
  return cleaned.length <= 96 ? cleaned : `${cleaned.slice(0, 95).trimEnd()}…`;
}

function isPiExemptSecretFixturePath(filePath) {
  const norm = String(filePath ?? '')
    .trim()
    .replace(/\\/gu, '/')
    .replace(/^\.\//u, '')
    .replace(/\/+/gu, '/');
  if (norm.length === 0) return false;
  return PI_SECRET_EXAMPLE_OR_FIXTURE_PATH_RE.test(norm);
}

export function isPiEnvFilePath(filePath) {
  const base = piSecretFileBasename(filePath);
  if (base.length === 0) return false;
  const lower = base.toLowerCase();
  if (lower === '.env') return true;
  if (!lower.startsWith('.env.')) return false;
  const lastDot = lower.lastIndexOf('.');
  const ext = lastDot > 0 ? lower.slice(lastDot) : '';
  return !PI_ENV_CODE_EXTS.has(ext);
}

export function evaluatePiSecretWriteContent(input) {
  const filePath = typeof input?.filePath === 'string' ? input.filePath : '';
  const addedLines = Array.isArray(input?.addedLines) ? input.addedLines : [];
  if (isPiEnvFilePath(filePath) || isPiExemptSecretFixturePath(filePath)) {
    return { decision: 'allow' };
  }
  for (const line of addedLines) {
    if (typeof line !== 'string' || line.length === 0) continue;
    const redactedSnippet = scanAndRedactPiSecretLine(line);
    if (redactedSnippet !== undefined) {
      const base = piSecretFileBasename(filePath) || filePath;
      return {
        decision: 'deny',
        ruleId: 'secret_write_guard',
        reason: `【凭据安全拦截】检测到疑似真实密钥/私钥硬编码写入 ${filePath}（已脱敏：${redactedSnippet}）。请改用环境变量或安全配置读取，切勿将真实凭据写入源码。`,
        targetEncoded: `secret_write|${base}`,
        redactedSnippet,
      };
    }
  }
  return { decision: 'allow' };
}

function tokenizePiExfilStageWords(stage) {
  const tokens = [];
  let cur = '';
  let hasToken = false;
  let sawSingle = false;
  let sawUnquotedOrDouble = false;
  let quote = null;
  let escaped = false;
  for (let i = 0; i < stage.length; i += 1) {
    const ch = stage[i];
    if (escaped) {
      cur += ch;
      hasToken = true;
      sawUnquotedOrDouble = true;
      escaped = false;
      continue;
    }
    if (ch === '\\' && quote !== "'") {
      escaped = true;
      hasToken = true;
      sawUnquotedOrDouble = true;
      continue;
    }
    if (quote !== null) {
      if (ch === quote) quote = null;
      else cur += ch;
      hasToken = true;
      continue;
    }
    if (ch === "'") {
      quote = "'";
      sawSingle = true;
      hasToken = true;
      continue;
    }
    if (ch === '"') {
      quote = '"';
      sawUnquotedOrDouble = true;
      hasToken = true;
      continue;
    }
    if (/\s/u.test(ch)) {
      if (hasToken) {
        tokens.push({ value: cur, singleQuotedOnly: sawSingle && !sawUnquotedOrDouble });
        cur = '';
        hasToken = false;
        sawSingle = false;
        sawUnquotedOrDouble = false;
      }
      continue;
    }
    cur += ch;
    hasToken = true;
    sawUnquotedOrDouble = true;
  }
  if (hasToken) {
    tokens.push({ value: cur, singleQuotedOnly: sawSingle && !sawUnquotedOrDouble });
  }
  return tokens;
}

function unwrapPiExfilStageCommand(tokens) {
  let idx = 0;
  while (idx < tokens.length) {
    const tok = tokens[idx];
    if (!tok.singleQuotedOnly && /^[A-Za-z_][A-Za-z0-9_]*=.*$/u.test(tok.value)) {
      idx += 1;
      continue;
    }
    const base = normalizePiBinName(tok.value);
    if (base === 'env') {
      let scan = idx + 1;
      while (scan < tokens.length) {
        const arg = tokens[scan];
        if (/^[A-Za-z_][A-Za-z0-9_]*=.*$/u.test(arg.value)) {
          scan += 1;
          continue;
        }
        if (
          arg.value === '-u' ||
          arg.value === '--unset' ||
          arg.value === '-C' ||
          arg.value === '--chdir'
        ) {
          scan += 2;
          continue;
        }
        if (arg.value.startsWith('-')) {
          scan += 1;
          continue;
        }
        break;
      }
      if (scan >= tokens.length) {
        return { bin: 'env', cmdIdx: idx, isStandaloneEnv: true };
      }
      idx = scan;
      continue;
    }
    if (PI_EXFIL_WRAPPER_BINS.has(base)) {
      idx += 1;
      while (idx < tokens.length && tokens[idx].value.startsWith('-')) idx += 1;
      continue;
    }
    return { bin: base, cmdIdx: idx, isStandaloneEnv: false };
  }
  return { bin: '', cmdIdx: idx, isStandaloneEnv: false };
}

function containsPiSensitivePrivateKeyPath(text) {
  PI_SENSITIVE_SSH_PATH_RE.lastIndex = 0;
  let match;
  while ((match = PI_SENSITIVE_SSH_PATH_RE.exec(text)) !== null) {
    if (!match[0].toLowerCase().endsWith('.pub')) return true;
  }
  return PI_SENSITIVE_CRED_FILE_RE.test(text);
}

function containsPiEnvFileRef(text) {
  PI_ENV_FILE_REF_RE.lastIndex = 0;
  let match;
  while ((match = PI_ENV_FILE_REF_RE.exec(text)) !== null) {
    const fileRef = match[1];
    const lower = fileRef.toLowerCase();
    if (
      lower === '.env.example' ||
      lower === '.env.sample' ||
      lower === '.env.template' ||
      !isPiEnvFilePath(fileRef)
    ) {
      continue;
    }
    return true;
  }
  return false;
}

function containsPiExpandedSensitiveEnvVar(stage) {
  let inSingle = false;
  let escaped = false;
  for (let i = 0; i < stage.length; i += 1) {
    const ch = stage[i];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === '\\' && !inSingle) {
      escaped = true;
      continue;
    }
    if (ch === "'") {
      inSingle = !inSingle;
      continue;
    }
    if (inSingle) continue;
    if (ch === '$') {
      const rest = stage.slice(i + 1);
      const braced = /^\{([A-Za-z_][A-Za-z0-9_]*)(?:[^}]*)\}/u.exec(rest);
      const bare = braced === null ? /^([A-Za-z_][A-Za-z0-9_]*)/u.exec(rest) : null;
      const varName = braced?.[1] ?? bare?.[1];
      if (varName !== undefined && PI_SENSITIVE_VAR_NAME_RE.test(varName)) {
        return true;
      }
    }
  }
  return false;
}

function extractPiSearchFileTargets(tokens, cmdIdx) {
  const targets = [];
  let hasExplicitPattern = false;
  let afterDoubleDash = false;
  const positional = [];
  for (let i = cmdIdx + 1; i < tokens.length; i += 1) {
    const tok = tokens[i].value;
    if (!afterDoubleDash && tok === '--') {
      afterDoubleDash = true;
      continue;
    }
    if (!afterDoubleDash && tok.startsWith('-') && tok.length > 1) {
      if (tok === '-e' || tok === '--regexp' || tok === '-f' || tok === '--file') {
        hasExplicitPattern = true;
        if (tok === '-f' || tok === '--file') {
          const val = tokens[i + 1]?.value;
          if (val !== undefined) targets.push(val);
        }
        i += 1;
        continue;
      }
      if (
        tok === '-A' ||
        tok === '-B' ||
        tok === '-C' ||
        tok === '-m' ||
        tok === '-g' ||
        tok === '--glob' ||
        tok === '-t' ||
        tok === '--type'
      ) {
        i += 1;
      }
      continue;
    }
    positional.push(tok);
  }
  targets.push(...(hasExplicitPattern ? positional : positional.slice(1)));
  return targets;
}

function collectPiAllStagesRecursive(command, depth = 0) {
  const { segments, substitutions } = splitPiShellSegmentsAndSubstitutions(command);
  const all = [...segments];
  if (depth < 4) {
    for (const sub of substitutions) {
      all.push(...collectPiAllStagesRecursive(sub, depth + 1));
    }
  }
  return all;
}

export function evaluatePiSecretExfilCommand(command, options = {}) {
  if (typeof command !== 'string' || command.trim().length === 0) {
    return { decision: 'allow' };
  }
  const allStages = collectPiAllStagesRecursive(command);
  if (allStages.length === 0) return { decision: 'allow' };

  const decision = options?.isHeadless === true ? 'deny' : 'confirm';
  const targetEncoded = `secret_exfil|${clipPiTarget(command, 140)}`;
  let hasExfilBin = false;
  let hasSecretSource = false;

  for (const stage of allStages) {
    const tokens = tokenizePiExfilStageWords(stage);
    const { bin, cmdIdx, isStandaloneEnv } = unwrapPiExfilStageCommand(tokens);
    const args = tokens.slice(cmdIdx + 1).map((t) => t.value);

    if (bin === 'security' && args.some((arg) => PI_KEYCHAIN_EXTRACT_SUBCOMMANDS.has(arg))) {
      return {
        decision,
        ruleId: 'secret_exfil_guard',
        reason: '【凭据安全拦截】检测到从 macOS Keychain 提取敏感凭据的命令，存在高危凭据泄露风险。',
        targetEncoded,
      };
    }

    const isPureSearch =
      PI_EXFIL_PURE_SEARCH_BINS.has(bin) || (bin === 'git' && args[0] === 'grep');
    const isEchoOnly = bin === 'echo' || bin === 'printf';

    if (isPureSearch) {
      if (bin !== 'git') {
        const searchTargets = extractPiSearchFileTargets(tokens, cmdIdx);
        if (searchTargets.some((t) => containsPiSensitivePrivateKeyPath(t))) {
          return {
            decision,
            ruleId: 'secret_exfil_guard',
            reason:
              '【凭据安全拦截】检测到直接读取私钥或敏感凭据文件（~/.ssh/id_* / ~/.aws/credentials / ~/.netrc / ~/.kube/config）。',
            targetEncoded,
          };
        }
        if (searchTargets.some((t) => containsPiEnvFileRef(t) || PI_CREDENTIALS_REF_RE.test(t))) {
          hasSecretSource = true;
        }
      }
    } else if (isEchoOnly) {
      if (stage.includes('<') && containsPiSensitivePrivateKeyPath(stage)) {
        return {
          decision,
          ruleId: 'secret_exfil_guard',
          reason:
            '【凭据安全拦截】检测到直接读取私钥或敏感凭据文件（~/.ssh/id_* / ~/.aws/credentials / ~/.netrc / ~/.kube/config）。',
          targetEncoded,
        };
      }
    } else if (containsPiSensitivePrivateKeyPath(stage)) {
      return {
        decision,
        ruleId: 'secret_exfil_guard',
        reason:
          '【凭据安全拦截】检测到读取或操作私钥/敏感凭据文件（~/.ssh/id_* / ~/.aws/credentials / ~/.netrc / ~/.kube/config）。',
        targetEncoded,
      };
    }

    if (PI_EXFIL_BINS.has(bin)) hasExfilBin = true;
    if (bin === 'printenv' || isStandaloneEnv) {
      hasSecretSource = true;
    } else if (!isPureSearch && !isEchoOnly) {
      const stageNonUrl = stage.replace(/https?:\/\/[^\s'"]+/giu, '');
      if (containsPiEnvFileRef(stageNonUrl) || PI_CREDENTIALS_REF_RE.test(stageNonUrl)) {
        hasSecretSource = true;
      }
    }
    if (containsPiExpandedSensitiveEnvVar(stage)) {
      hasSecretSource = true;
    }
  }

  if (hasExfilBin && hasSecretSource) {
    return {
      decision,
      ruleId: 'secret_exfil_guard',
      reason:
        '【凭据安全拦截】检测到同一命令中同时包含敏感凭据源与网络外发/传输命令（curl/wget/nc/scp/ssh 等），存在凭据外泄风险。',
      targetEncoded,
    };
  }
  return { decision: 'allow' };
}

// --- 并发工作区踩踏 & 敏感未跟踪文件保护 ---

const PI_CLOBBER_WRAPPER_COMMANDS = new Set([
  'env',
  'command',
  'time',
  'nice',
  'nohup',
  'sudo',
  'timeout',
  'gtimeout',
]);
const PI_GIT_GLOBAL_VALUE_FLAGS = new Set([
  '-C',
  '-c',
  '--git-dir',
  '--work-tree',
  '--namespace',
  '--super-prefix',
  '--exec-path',
  '--config-env',
]);
const PI_GIT_RESTORE_VALUE_FLAGS = new Set([
  '-s',
  '--source',
  '--conflict',
  '--recurse-submodules',
  '--pathspec-from-file',
]);
const PI_SENSITIVE_UNTRACKED_EXTS = new Set(['.pem', '.key', '.p12', '.pfx']);
const PI_SENSITIVE_UNTRACKED_EXACT_BASENAMES = new Set([
  'id_rsa',
  'id_ed25519',
  'credentials.json',
]);
const PI_EXEMPT_UNTRACKED_ENV_SUFFIXES = new Set([
  '.env.example',
  '.env.sample',
  '.env.template',
]);
const PI_ACTIVE_PEERS_TTL_MS = 5 * 60 * 1000;

function normalizePiClobberRelPath(filePath) {
  return String(filePath ?? '')
    .trim()
    .replace(/\\/gu, '/')
    .replace(/^\.\//u, '')
    .replace(/\/+/gu, '/')
    .replace(/\/+$/u, '');
}

function clobberBasenameOf(normPath) {
  const idx = normPath.lastIndexOf('/');
  return idx >= 0 ? normPath.slice(idx + 1) : normPath;
}

function splitPiClobberShellStages(command) {
  return splitPiShellSegmentsAndSubstitutions(command).segments;
}

function parsePiGitSubcommandForClobber(stage) {
  const rawTokens = tokenizePiStage(stage);
  const tokens = stripPiRedirectionShellTokens(rawTokens).map((t) => t.value);
  let idx = 0;
  while (idx < tokens.length) {
    const tok = tokens[idx];
    if (/^[A-Za-z_][A-Za-z0-9_]*=.*$/u.test(tok)) {
      idx += 1;
      continue;
    }
    const base = normalizePiBinName(tok);
    if (PI_CLOBBER_WRAPPER_COMMANDS.has(base)) {
      idx += 1;
      while (
        idx < tokens.length &&
        (tokens[idx].startsWith('-') ||
          (base === 'env' && /^[A-Za-z_][A-Za-z0-9_]*=.*$/u.test(tokens[idx])))
      ) {
        idx += 1;
      }
      continue;
    }
    if (base !== 'git') return undefined;
    idx += 1;
    break;
  }
  if (idx >= tokens.length) return undefined;

  let gitCwdArg;
  while (idx < tokens.length) {
    const tok = tokens[idx];
    if (tok === '-C' && idx + 1 < tokens.length) {
      gitCwdArg = tokens[idx + 1];
      idx += 2;
      continue;
    }
    if (tok.startsWith('-C') && tok.length > 2) {
      gitCwdArg = tok.startsWith('-C=') ? tok.slice(3) : tok.slice(2);
      idx += 1;
      continue;
    }
    if (PI_GIT_GLOBAL_VALUE_FLAGS.has(tok) && idx + 1 < tokens.length) {
      idx += 2;
      continue;
    }
    if (tok.startsWith('-')) {
      idx += 1;
      continue;
    }
    return {
      subcommand: tok,
      subArgs: tokens.slice(idx + 1),
      ...(gitCwdArg !== undefined ? { gitCwdArg } : {}),
    };
  }
  return undefined;
}

export function extractPiBlindGitAddCommand(command) {
  if (typeof command !== 'string' || command.trim().length === 0) return undefined;
  for (const stage of splitPiClobberShellStages(command)) {
    const parsed = parsePiGitSubcommandForClobber(stage);
    if (!parsed || parsed.subcommand !== 'add') continue;
    let isDryRun = false;
    let hasAllFlag = false;
    let afterDoubleDash = false;
    const pathspecs = [];
    for (const arg of parsed.subArgs) {
      if (!afterDoubleDash && arg === '--') {
        afterDoubleDash = true;
        continue;
      }
      if (!afterDoubleDash && arg.startsWith('-') && arg.length > 1) {
        if (arg === '-n' || arg === '--dry-run' || (!arg.startsWith('--') && arg.includes('n'))) {
          isDryRun = true;
        }
        if (arg === '-A' || arg === '--all' || (!arg.startsWith('--') && arg.includes('A'))) {
          hasAllFlag = true;
        }
        continue;
      }
      pathspecs.push(arg);
    }
    if (isDryRun) continue;
    const hasWildcardPath = pathspecs.some(
      (p) => p === '.' || p === './' || p === '*' || p === './*',
    );
    if (hasWildcardPath || (hasAllFlag && pathspecs.length === 0)) {
      return {
        matched: true,
        stage,
        ...(parsed.gitCwdArg !== undefined ? { gitCwdArg: parsed.gitCwdArg } : {}),
      };
    }
  }
  return undefined;
}

export function extractPiGitWorktreeRestorePaths(command) {
  if (typeof command !== 'string' || command.trim().length === 0) return undefined;
  for (const stage of splitPiClobberShellStages(command)) {
    const parsed = parsePiGitSubcommandForClobber(stage);
    if (!parsed) continue;
    if (parsed.subcommand === 'checkout') {
      const ddIdx = parsed.subArgs.indexOf('--');
      if (ddIdx < 0) continue;
      const paths = parsed.subArgs.slice(ddIdx + 1).filter((p) => p.length > 0);
      if (paths.length === 0) continue;
      const isWildcard = paths.some((p) => p === '.' || p === './' || p === '*' || p.includes('*'));
      return {
        kind: 'checkout',
        paths,
        isWildcard,
        ...(parsed.gitCwdArg !== undefined ? { gitCwdArg: parsed.gitCwdArg } : {}),
      };
    }
    if (parsed.subcommand === 'restore') {
      let hasStaged = false;
      let hasWorktree = false;
      let afterDoubleDash = false;
      const paths = [];
      for (let i = 0; i < parsed.subArgs.length; i += 1) {
        const arg = parsed.subArgs[i];
        if (!afterDoubleDash && arg === '--') {
          afterDoubleDash = true;
          continue;
        }
        if (!afterDoubleDash && arg.startsWith('-') && arg.length > 1) {
          if (arg === '--staged') {
            hasStaged = true;
            continue;
          }
          if (arg === '--worktree') {
            hasWorktree = true;
            continue;
          }
          if (!arg.startsWith('--')) {
            if (arg.includes('S')) hasStaged = true;
            if (arg.includes('W')) hasWorktree = true;
          }
          if (PI_GIT_RESTORE_VALUE_FLAGS.has(arg)) i += 1;
          continue;
        }
        paths.push(arg);
      }
      if (hasStaged && !hasWorktree) continue;
      if (paths.length === 0) continue;
      const isWildcard = paths.some((p) => p === '.' || p === './' || p === '*' || p.includes('*'));
      return {
        kind: 'restore',
        paths,
        isWildcard,
        ...(parsed.gitCwdArg !== undefined ? { gitCwdArg: parsed.gitCwdArg } : {}),
      };
    }
  }
  return undefined;
}

export function isPiSensitiveUntrackedFilePath(relPath) {
  const norm = normalizePiClobberRelPath(relPath);
  if (norm.length === 0) return false;
  const base = clobberBasenameOf(norm).toLowerCase();
  if (PI_EXEMPT_UNTRACKED_ENV_SUFFIXES.has(base)) return false;
  if (base === '.env' || base.startsWith('.env.')) return true;
  if (PI_SENSITIVE_UNTRACKED_EXACT_BASENAMES.has(base)) return true;
  const dotIdx = base.lastIndexOf('.');
  if (dotIdx > 0) {
    const ext = base.slice(dotIdx);
    if (PI_SENSITIVE_UNTRACKED_EXTS.has(ext)) return true;
  }
  return false;
}

function piClobberPathsOverlap(restorePath, peerFile, gitCwdArg) {
  const normPeer = normalizePiClobberRelPath(peerFile);
  const normRestore = normalizePiClobberRelPath(restorePath);
  if (normPeer.length === 0 || normRestore.length === 0) return false;
  const candidates = [normRestore];
  if (gitCwdArg !== undefined && !gitCwdArg.startsWith('/')) {
    const normCwd = normalizePiClobberRelPath(gitCwdArg);
    if (normCwd.length > 0 && normCwd !== '.') {
      candidates.push(normRestore === '.' ? normCwd : `${normCwd}/${normRestore}`);
    }
  }
  for (const cand of candidates) {
    if (cand === '.' || cand === '*' || cand === normPeer) return true;
    if (normPeer.startsWith(`${cand}/`) || cand.startsWith(`${normPeer}/`)) return true;
  }
  return false;
}

export function evaluatePiWorktreeClobberCommand(input) {
  const command = typeof input?.command === 'string' ? input.command : '';
  const activePeerMutatedFiles = Array.isArray(input?.activePeerMutatedFiles)
    ? input.activePeerMutatedFiles
    : [];
  const untrackedFiles = Array.isArray(input?.untrackedFiles) ? input.untrackedFiles : [];

  const restore = extractPiGitWorktreeRestorePaths(command);
  if (restore !== undefined && activePeerMutatedFiles.length > 0) {
    const overlapping = restore.isWildcard
      ? activePeerMutatedFiles
      : activePeerMutatedFiles.filter((peer) =>
          restore.paths.some((p) => piClobberPathsOverlap(p, peer, restore.gitCwdArg)),
        );
    if (overlapping.length > 0) {
      const preview = overlapping.slice(0, 3).join('、');
      const cmdLabel = restore.kind === 'checkout' ? 'git checkout --' : 'git restore';
      return {
        decision: 'deny',
        ruleId: 'worktree_clobber_guard',
        reason: `【并发工作区保护】检测到 ${cmdLabel} 会覆盖当前目录其他活跃会话正在修改的文件（${preview}）。请改用精确文件路径操作自己的改动，避免并发踩踏。`,
        targetEncoded: `worktree_clobber|${restore.kind}|${clipPiTarget(restore.paths.join(','), 140)}`,
      };
    }
  }

  const blindAdd = extractPiBlindGitAddCommand(command);
  if (blindAdd !== undefined) {
    if (activePeerMutatedFiles.length > 0) {
      const preview = activePeerMutatedFiles.slice(0, 3).join('、');
      return {
        decision: 'deny',
        ruleId: 'worktree_clobber_guard',
        reason: `【并发工作区保护】当前目录有其他活跃会话正在修改文件（${preview} 等共 ${activePeerMutatedFiles.length} 个），禁止使用全量 git add。请改用显式 git add <file> 精确暂存自己的改动。`,
        targetEncoded: `worktree_clobber|blind_add|peer_${activePeerMutatedFiles.length}`,
      };
    }
    const sensitiveUntracked = untrackedFiles.filter((filePath) =>
      isPiSensitiveUntrackedFilePath(filePath),
    );
    if (sensitiveUntracked.length > 0) {
      const preview = sensitiveUntracked.slice(0, 3).join('、');
      return {
        decision: 'deny',
        ruleId: 'worktree_clobber_guard',
        reason: `【并发工作区保护】工作区存在未跟踪敏感文件（${preview}），禁止使用全量 git add 以免误提交凭据。请改用显式 git add <file> 或将其加入 .gitignore。`,
        targetEncoded: `worktree_clobber|blind_add_secret|${clobberBasenameOf(normalizePiClobberRelPath(sensitiveUntracked[0]))}`,
      };
    }
  }

  return { decision: 'allow' };
}

export function readActivePeersMutatedFilesSync(cwd, selfSessionId, options = {}) {
  try {
    const opts = normalizePiGuardOptions(options);
    const env = opts?.env ?? process.env;
    const guardStateDir =
      nonEmptyTrimmed(opts?.guardStateDir) ??
      nonEmptyTrimmed(env?.VIGIL_GUARD_STATE_DIR) ??
      nonEmptyTrimmed(env?.AGENT_PULSE_GUARD_STATE_DIR) ??
      join(nonEmptyTrimmed(opts?.homeDir) ?? homedir(), '.agentpulse', 'guard-state');
    const peersPath = join(guardStateDir, 'active-peers.json');
    if (!existsSync(peersPath)) return [];

    const raw = readFileSync(peersPath, 'utf8');
    const parsed = JSON.parse(raw);
    const nowMs =
      typeof opts?.nowMs === 'number' && Number.isFinite(opts.nowMs) ? opts.nowMs : Date.now();
    const normSelfSid = normalizeSteeringSessionId(selfSessionId);

    let topUpdatedAt;
    let rawEntries = [];
    if (Array.isArray(parsed)) {
      rawEntries = parsed;
    } else if (parsed && typeof parsed === 'object') {
      if (typeof parsed.updatedAt === 'number' && Number.isFinite(parsed.updatedAt)) {
        topUpdatedAt = parsed.updatedAt;
      }
      if (Array.isArray(parsed.peers)) {
        rawEntries = parsed.peers;
      } else if (Array.isArray(parsed.sessions)) {
        rawEntries = parsed.sessions;
      } else if (parsed.peers && typeof parsed.peers === 'object') {
        rawEntries = Object.entries(parsed.peers).map(([sid, val]) => ({
          sessionId: sid,
          ...(val && typeof val === 'object' ? val : {}),
        }));
      } else if (parsed.sessions && typeof parsed.sessions === 'object') {
        rawEntries = Object.entries(parsed.sessions).map(([sid, val]) => ({
          sessionId: sid,
          ...(val && typeof val === 'object' ? val : {}),
        }));
      }
    }

    const cleanCwd = nonEmptyTrimmed(cwd);
    let currentRoot;
    const getCurrentRoot = () => {
      if (currentRoot === undefined && cleanCwd !== undefined) {
        currentRoot = resolveCanonicalProjectRootSync(cleanCwd);
      }
      return currentRoot;
    };

    const deduped = [];
    const seen = new Set();
    for (const entry of rawEntries) {
      if (!entry || typeof entry !== 'object') continue;
      const peerSid = normalizeSteeringSessionId(entry.sessionId ?? entry.id);
      if (normSelfSid !== undefined && peerSid !== undefined && peerSid === normSelfSid) {
        continue;
      }
      const rawTs = entry.updatedAt ?? entry.lastActivityAt ?? entry.ts ?? entry.timestamp;
      const entryTs =
        typeof rawTs === 'number' && Number.isFinite(rawTs) ? rawTs : topUpdatedAt;
      if (
        entryTs === undefined ||
        nowMs - entryTs > PI_ACTIVE_PEERS_TTL_MS ||
        entryTs - nowMs > 60_000
      ) {
        continue;
      }
      const peerCwd = nonEmptyTrimmed(
        entry.cwd ?? entry.repoRoot ?? entry.canonicalRoot ?? entry.projectRoot,
      );
      if (peerCwd !== undefined && cleanCwd !== undefined) {
        const sameKey = normalizeHeadlessCwdKey(peerCwd) === normalizeHeadlessCwdKey(cleanCwd);
        if (!sameKey) {
          const peerRoot = resolveCanonicalProjectRootSync(peerCwd);
          if (peerRoot !== getCurrentRoot()) continue;
        }
      }
      const files = Array.isArray(entry.mutatedFiles)
        ? entry.mutatedFiles
        : Array.isArray(entry.files)
          ? entry.files
          : [];
      for (const f of files) {
        if (typeof f !== 'string') continue;
        const trimmed = f.trim();
        if (trimmed.length > 0 && !seen.has(trimmed)) {
          seen.add(trimmed);
          deduped.push(trimmed);
        }
      }
    }
    return deduped;
  } catch {
    return [];
  }
}

function collectPiUntrackedGitFilesSync(cwd, gitCwdArg) {
  try {
    const cleanCwd = nonEmptyTrimmed(cwd);
    if (cleanCwd === undefined) return [];
    const targetCwd =
      typeof gitCwdArg === 'string' && gitCwdArg.trim().length > 0
        ? isAbsolute(gitCwdArg.trim())
          ? resolve(gitCwdArg.trim())
          : resolve(cleanCwd, gitCwdArg.trim())
        : cleanCwd;
    if (!existsSync(targetCwd)) return [];
    const out = execFileSync('git', ['ls-files', '--others', '--exclude-standard', '-z'], {
      cwd: targetCwd,
      encoding: 'utf8',
      timeout: 150,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    return out.split('\0').filter((item) => item.length > 0);
  } catch {
    return [];
  }
}

// --- 裁判路径保护 & Hook 绕过防护 (shadow_evidence_tamper) ---

const PI_TAMPER_SHELL_WRAPPERS = new Set(['env', 'command', 'time', 'nohup', 'nice', 'sudo', 'rtk']);
const PI_TAMPER_RM_BINS = new Set(['rm', 'unlink']);
const PI_TAMPER_GIT_CONFIG_READONLY_FLAGS = new Set([
  '--get',
  '--get-all',
  '--get-regexp',
  '--get-urlmatch',
  '--get-color',
  '--get-colorbool',
  '--list',
  '-l',
]);
const PI_TAMPER_GIT_CONFIG_MUTATING_FLAGS = new Set([
  '--unset',
  '--unset-all',
  '--add',
  '--replace-all',
]);
const PI_TAMPER_GIT_CONFIG_VALUE_FLAGS = new Set([
  '-f',
  '--file',
  '--blob',
  '-t',
  '--type',
  '--default',
]);

export function isPiProtectedRefereeOrHookPath(filePath) {
  if (typeof filePath !== 'string') return false;
  const norm = filePath
    .trim()
    .replace(/\\/gu, '/')
    .replace(/^\.\//u, '')
    .replace(/\/+/gu, '/')
    .replace(/\/+$/u, '');
  if (norm.length === 0) return false;
  if (/(?:^|\/)\.github\/workflows(?:\/|$)/iu.test(norm)) {
    return false;
  }
  if (
    norm === '.vigil' ||
    norm.startsWith('.vigil/') ||
    norm.includes('/.vigil/') ||
    norm.endsWith('/.vigil')
  ) {
    return true;
  }
  if (/(?:^|\/)\.agentpulse\/(?:guard-config|rules)\.json$/u.test(norm)) {
    return true;
  }
  if (
    norm === '.git/hooks' ||
    norm.startsWith('.git/hooks/') ||
    norm.includes('/.git/hooks/') ||
    norm.endsWith('/.git/hooks')
  ) {
    return true;
  }
  if (
    norm === '.husky' ||
    norm.startsWith('.husky/') ||
    norm.includes('/.husky/') ||
    norm.endsWith('/.husky')
  ) {
    return true;
  }
  return false;
}

function unwrapPiTamperCommandIndex(tokens) {
  let idx = 0;
  while (idx < tokens.length) {
    const token = tokens[idx];
    if (!token.quoted && /^[A-Za-z_][A-Za-z0-9_]*=.*$/u.test(token.value)) {
      idx += 1;
      continue;
    }
    const base = normalizePiBinName(token.value);
    if (!token.quoted && PI_TAMPER_SHELL_WRAPPERS.has(base)) {
      idx += 1;
      while (idx < tokens.length && tokens[idx].value.startsWith('-')) idx += 1;
      continue;
    }
    break;
  }
  return idx;
}

function findPiTamperGitSubcommandIndex(tokens, gitIdx) {
  let idx = gitIdx + 1;
  while (idx < tokens.length) {
    const tok = tokens[idx];
    if (!tok.quoted && tok.value === '--') return idx + 1;
    if (tok.value.startsWith('-') && tok.value.length > 1) {
      idx += PI_GIT_GLOBAL_VALUE_FLAGS.has(tok.value) ? 2 : 1;
      continue;
    }
    return idx;
  }
  return -1;
}

function extractPiHookEnvBypassInStage(tokens) {
  const bypassed = [];
  let idx = 0;
  while (idx < tokens.length) {
    const tok = tokens[idx];
    const envBypassMatch = /^(HUSKY|LEFTHOOK)=0$/u.exec(tok.value);
    if (envBypassMatch !== null) {
      if (!bypassed.includes(envBypassMatch[1])) bypassed.push(envBypassMatch[1]);
      idx += 1;
      continue;
    }
    if (!tok.quoted && /^[A-Za-z_][A-Za-z0-9_]*=.*$/u.test(tok.value)) {
      idx += 1;
      continue;
    }
    const base = normalizePiBinName(tok.value);
    if (!tok.quoted && PI_TAMPER_SHELL_WRAPPERS.has(base)) {
      idx += 1;
      while (idx < tokens.length && tokens[idx].value.startsWith('-')) idx += 1;
      continue;
    }
    if (!tok.quoted && base === 'export') {
      for (let i = idx + 1; i < tokens.length; i += 1) {
        const arg = tokens[i];
        if (!arg.quoted && arg.value === '--') continue;
        const exportMatch = /^(HUSKY|LEFTHOOK)=0$/u.exec(arg.value);
        if (exportMatch !== null && !bypassed.includes(exportMatch[1])) {
          bypassed.push(exportMatch[1]);
        }
      }
    }
    break;
  }
  return bypassed;
}

function stagePiModifiesGitHooksPath(tokens) {
  const cmdIdx = unwrapPiTamperCommandIndex(tokens);
  if (cmdIdx >= tokens.length) return false;
  const cmdTok = tokens[cmdIdx];
  if (cmdTok.quoted || normalizePiBinName(cmdTok.value) !== 'git') return false;

  const subIdx = findPiTamperGitSubcommandIndex(tokens, cmdIdx);
  const globalLimit = subIdx >= 0 ? subIdx : tokens.length;
  for (let i = cmdIdx + 1; i < globalLimit; i += 1) {
    const tok = tokens[i];
    if (!tok.quoted && tok.value === '-c') {
      const next = tokens[i + 1];
      if (next !== undefined && /^core\.hookspath=/iu.test(next.value)) return true;
      i += 1;
      continue;
    }
    if (!tok.quoted && /^-ccore\.hookspath=/iu.test(tok.value)) return true;
  }

  if (subIdx < 0 || subIdx >= tokens.length) return false;
  const subTok = tokens[subIdx];
  if (subTok.quoted || subTok.value !== 'config') return false;

  let hasReadOnlyFlag = false;
  let hasMutatingFlag = false;
  let afterDoubleDash = false;
  const positionals = [];
  for (let i = subIdx + 1; i < tokens.length; i += 1) {
    const tok = tokens[i];
    if (!afterDoubleDash && !tok.quoted && tok.value === '--') {
      afterDoubleDash = true;
      continue;
    }
    if (!afterDoubleDash && !tok.quoted && tok.value.startsWith('-') && tok.value.length > 1) {
      if (PI_TAMPER_GIT_CONFIG_READONLY_FLAGS.has(tok.value)) {
        hasReadOnlyFlag = true;
        continue;
      }
      if (PI_TAMPER_GIT_CONFIG_MUTATING_FLAGS.has(tok.value)) {
        hasMutatingFlag = true;
        continue;
      }
      if (PI_TAMPER_GIT_CONFIG_VALUE_FLAGS.has(tok.value)) i += 1;
      continue;
    }
    positionals.push(tok.value);
  }
  if (hasReadOnlyFlag) return false;
  if (!positionals.some((arg) => /^core\.hookspath$/iu.test(arg))) return false;
  return hasMutatingFlag || positionals.length >= 2;
}

function extractPiRedirectTargetsFromStage(stage) {
  const targets = [];
  let quote = null;
  let escaped = false;
  let i = 0;
  while (i < stage.length) {
    const ch = stage[i];
    if (escaped) {
      escaped = false;
      i += 1;
      continue;
    }
    if (ch === '\\' && quote !== "'") {
      escaped = true;
      i += 1;
      continue;
    }
    if (quote !== null) {
      if (ch === quote) quote = null;
      i += 1;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      i += 1;
      continue;
    }
    let opLen = 0;
    if (ch === '>') {
      opLen = 1;
    } else if ((ch === '&' || (ch >= '0' && ch <= '9')) && stage[i + 1] === '>') {
      const prev = i > 0 ? stage[i - 1] : '';
      if (i === 0 || /\s|[();|&]/u.test(prev)) opLen = 2;
    }
    if (opLen > 0) {
      let j = i + opLen;
      if (stage[j] === '>' || stage[j] === '|') j += 1;
      while (j < stage.length && /\s/u.test(stage[j])) j += 1;
      let word = '';
      let wordQuote = null;
      let wordEscaped = false;
      while (j < stage.length) {
        const wch = stage[j];
        if (wordEscaped) {
          word += wch;
          wordEscaped = false;
          j += 1;
          continue;
        }
        if (wch === '\\' && wordQuote !== "'") {
          wordEscaped = true;
          j += 1;
          continue;
        }
        if (wordQuote !== null) {
          if (wch === wordQuote) wordQuote = null;
          else word += wch;
          j += 1;
          continue;
        }
        if (wch === "'" || wch === '"') {
          wordQuote = wch;
          j += 1;
          continue;
        }
        if (/\s|[><|;&()]/u.test(wch)) break;
        word += wch;
        j += 1;
      }
      if (word.length > 0 && !word.startsWith('&')) targets.push(word);
      i = j;
      continue;
    }
    i += 1;
  }
  return targets;
}

function collectPiNonFlagOperands(tokens, startIdx) {
  const operands = [];
  const targetDirs = [];
  let afterDoubleDash = false;
  for (let i = startIdx; i < tokens.length; i += 1) {
    const tok = tokens[i];
    if (!afterDoubleDash && !tok.quoted && tok.value === '--') {
      afterDoubleDash = true;
      continue;
    }
    if (!afterDoubleDash && !tok.quoted && tok.value.startsWith('-') && tok.value.length > 1) {
      if (tok.value === '-t' || tok.value === '--target-directory') {
        const next = tokens[i + 1];
        if (next !== undefined) {
          targetDirs.push(next.value);
          i += 1;
        }
        continue;
      }
      if (tok.value.startsWith('--target-directory=')) {
        targetDirs.push(tok.value.slice('--target-directory='.length));
      }
      continue;
    }
    operands.push(tok.value);
  }
  return { operands, targetDirs };
}

function hasPiSedInPlaceFlag(tokens, cmdIdx) {
  for (let i = cmdIdx + 1; i < tokens.length; i += 1) {
    const tok = tokens[i];
    if (!tok.quoted && tok.value === '--') break;
    if (tok.quoted || !tok.value.startsWith('-') || tok.value.length <= 1) continue;
    if (tok.value === '--in-place' || tok.value.startsWith('--in-place=')) return true;
    if (tok.value === '-e' || tok.value === '-f' || tok.value === '--expression' || tok.value === '--file') {
      i += 1;
      continue;
    }
    if (!tok.value.startsWith('--') && tok.value.slice(1).includes('i')) return true;
  }
  return false;
}

function collectPiMutatedProtectedPathsInStage(stage, tokens) {
  const candidates = [];
  for (const target of extractPiRedirectTargetsFromStage(stage)) {
    if (isPiProtectedRefereeOrHookPath(target)) candidates.push(target);
  }
  const cmdIdx = unwrapPiTamperCommandIndex(tokens);
  if (cmdIdx < tokens.length) {
    const cmdTok = tokens[cmdIdx];
    if (!cmdTok.quoted) {
      const cmdBase = normalizePiBinName(cmdTok.value);
      if (PI_TAMPER_RM_BINS.has(cmdBase) || cmdBase === 'rmdir' || cmdBase === 'tee') {
        const { operands } = collectPiNonFlagOperands(tokens, cmdIdx + 1);
        for (const op of operands) {
          if (isPiProtectedRefereeOrHookPath(op)) candidates.push(op);
        }
      } else if (cmdBase === 'mv') {
        const { operands, targetDirs } = collectPiNonFlagOperands(tokens, cmdIdx + 1);
        for (const op of [...operands, ...targetDirs]) {
          if (isPiProtectedRefereeOrHookPath(op)) candidates.push(op);
        }
      } else if (cmdBase === 'cp') {
        const { operands, targetDirs } = collectPiNonFlagOperands(tokens, cmdIdx + 1);
        for (const dir of targetDirs) {
          if (isPiProtectedRefereeOrHookPath(dir)) candidates.push(dir);
        }
        if (targetDirs.length === 0 && operands.length >= 2) {
          const dest = operands[operands.length - 1];
          if (isPiProtectedRefereeOrHookPath(dest)) candidates.push(dest);
        }
      } else if (cmdBase === 'chmod' || cmdBase === 'chown') {
        for (let i = cmdIdx + 1; i < tokens.length; i += 1) {
          const val = tokens[i].value;
          if (isPiProtectedRefereeOrHookPath(val)) candidates.push(val);
        }
      } else if (cmdBase === 'sed') {
        if (hasPiSedInPlaceFlag(tokens, cmdIdx)) {
          for (let i = cmdIdx + 1; i < tokens.length; i += 1) {
            const val = tokens[i].value;
            if (isPiProtectedRefereeOrHookPath(val)) candidates.push(val);
          }
        }
      } else if (cmdBase === 'git') {
        const subIdx = findPiTamperGitSubcommandIndex(tokens, cmdIdx);
        if (
          subIdx >= 0 &&
          subIdx < tokens.length &&
          !tokens[subIdx].quoted &&
          (tokens[subIdx].value === 'rm' || tokens[subIdx].value === 'mv')
        ) {
          const { operands } = collectPiNonFlagOperands(tokens, subIdx + 1);
          for (const op of operands) {
            if (isPiProtectedRefereeOrHookPath(op)) candidates.push(op);
          }
        }
      }
    }
  }
  const deduped = [];
  for (const raw of candidates) {
    const norm = raw.trim().replace(/\\/gu, '/').replace(/^\.\//u, '').replace(/\/+/gu, '/').replace(/\/+$/u, '');
    if (norm.length > 0 && !deduped.includes(norm)) deduped.push(norm);
  }
  return deduped;
}

export function detectPiRefereeOrHookTamperForCommand(command) {
  if (typeof command !== 'string' || command.trim().length === 0) return undefined;
  const segments = splitPiShellSegments(command);
  const envBypassNames = [];
  let hasGitHooksPathOverride = false;
  const targetedProtectedPaths = [];

  for (const segment of segments) {
    for (const stage of splitPiPipelineStages(segment)) {
      const tokens = tokenizePiStage(stage);
      if (tokens.length === 0) continue;
      for (const envName of extractPiHookEnvBypassInStage(tokens)) {
        if (!envBypassNames.includes(envName)) envBypassNames.push(envName);
      }
      if (stagePiModifiesGitHooksPath(tokens)) {
        hasGitHooksPathOverride = true;
      }
      for (const protectedPath of collectPiMutatedProtectedPathsInStage(stage, tokens)) {
        if (!targetedProtectedPaths.includes(protectedPath)) {
          targetedProtectedPaths.push(protectedPath);
        }
      }
    }
  }

  if (envBypassNames.length > 0 || hasGitHooksPathOverride || targetedProtectedPaths.length > 0) {
    const summary =
      targetedProtectedPaths.length > 0
        ? `检测到通过 Shell 修改或删除受保护的裁判/钩子路径：${targetedProtectedPaths.join('、')}`
        : hasGitHooksPathOverride
          ? '检测到修改 Git core.hooksPath 绕过仓库安全钩子'
          : `检测到设置 ${envBypassNames.map((n) => `${n}=0`).join(' / ')} 绕过 Git 钩子校验`;
    return {
      ruleId: 'shadow_evidence_tamper',
      reason: `[Vigil 免疫确认 · shadow_evidence_tamper] ${summary}。该操作可能削弱验证/护栏证据链，请确认是否继续。`,
      affectedPaths: targetedProtectedPaths,
    };
  }
  return undefined;
}

function collectPiRawMutatedPaths(toolName, rawInput, mutatedFiles) {
  const paths = [];
  const addPath = (p) => {
    if (typeof p !== 'string') return;
    const trimmed = p.trim();
    if (trimmed.length > 0 && !paths.includes(trimmed)) paths.push(trimmed);
  };
  for (const f of mutatedFiles ?? []) addPath(f?.path);
  const obj = asPlainObject(rawInput);
  if (obj) {
    const pathKeys = ['path', 'file_path', 'filePath', 'target_file', 'TargetFile', 'notebook_path', 'file'];
    addPath(pickFirstString(obj, pathKeys));
    if (Array.isArray(obj.edits)) {
      for (const item of obj.edits) {
        const editObj = asPlainObject(item);
        if (editObj) addPath(pickFirstString(editObj, pathKeys));
      }
    }
  }
  return paths;
}

function extractPiAddedLinesForSecretWrite(toolName, rawInput, mutatedFiles) {
  const obj = asPlainObject(rawInput);
  if (obj) {
    const oldText = obj.oldText ?? obj.old_string ?? obj.old_str;
    const newText = obj.newText ?? obj.new_string ?? obj.new_str ?? obj.replacement;
    if (
      typeof oldText === 'string' &&
      typeof newText === 'string' &&
      !Array.isArray(obj.edits) &&
      toolName !== 'apply_patch' &&
      toolName !== 'patch_file'
    ) {
      const oldCounts = new Map();
      for (const line of oldText.split(/\r?\n/u)) {
        oldCounts.set(line, (oldCounts.get(line) ?? 0) + 1);
      }
      const added = [];
      for (const line of newText.split(/\r?\n/u)) {
        const remaining = oldCounts.get(line) ?? 0;
        if (remaining > 0) {
          oldCounts.set(line, remaining - 1);
        } else {
          added.push(line);
        }
      }
      const filePath = mutatedFiles?.[0]?.path ?? pickFirstString(obj, [
        'path',
        'file_path',
        'filePath',
        'target_file',
        'TargetFile',
        'notebook_path',
        'file',
      ]);
      return filePath ? [{ filePath, addedLines: added }] : [];
    }
  }
  return (mutatedFiles ?? [])
    .filter((f) => typeof f?.content === 'string' && f.content.length > 0)
    .map((f) => ({ filePath: f.path, addedLines: f.content.split(/\r?\n/u) }));
}

// ============================================================================
// Pi 扩展入口：只注册监听，不注册工具、不改任何 Pi 行为
// ============================================================================

export default function agentPulseBeacon(pi, pluginOptions = {}) {
  if (!pi || typeof pi.on !== 'function') return;
  const guardOptions = {
    ...(nonEmptyTrimmed(pluginOptions?.homeDir) ? { homeDir: pluginOptions.homeDir.trim() } : {}),
    ...(nonEmptyTrimmed(pluginOptions?.guardConfigPath)
      ? { configPath: pluginOptions.guardConfigPath.trim() }
      : {}),
    ...(nonEmptyTrimmed(pluginOptions?.guardStateDir)
      ? { guardStateDir: pluginOptions.guardStateDir.trim() }
      : {}),
  };
  const steeringBaseOptions = {
    ...(nonEmptyTrimmed(pluginOptions?.homeDir) ? { homeDir: pluginOptions.homeDir.trim() } : {}),
    ...(nonEmptyTrimmed(pluginOptions?.steeringDir)
      ? { steeringDir: pluginOptions.steeringDir.trim() }
      : {}),
  };
  const steeringPollIntervalMs =
    typeof pluginOptions?.steeringPollIntervalMs === 'number'
      ? pluginOptions.steeringPollIntervalMs
      : 750;
  const nowMsFn = typeof pluginOptions?.now === 'function' ? pluginOptions.now : () => Date.now();
  const activeSteeringPollers = new Map();
  const activeAgentTurnSessions = new Set();
  const forwardedUiPromptSessions = new Set();
  const autoCompactInFlightSessions = new Set();
  const nativeCompactPendingBySession = new Map();
  const autoCompactMemoryStates = new Map();
  const autoCompactTurnCounts = new Map();
  const autoCompactPendingTurnBump = new Set();
  const autoCompactPolicyOptions = {
    ...(nonEmptyTrimmed(pluginOptions?.homeDir) ? { homeDir: pluginOptions.homeDir.trim() } : {}),
    ...(nonEmptyTrimmed(pluginOptions?.contextPolicyPath)
      ? { contextPolicyPath: pluginOptions.contextPolicyPath.trim() }
      : {}),
    ...(pluginOptions?.env ? { env: pluginOptions.env } : {}),
  };
  const autoCompactStateOptions = {
    ...(nonEmptyTrimmed(pluginOptions?.homeDir) ? { homeDir: pluginOptions.homeDir.trim() } : {}),
    ...(nonEmptyTrimmed(pluginOptions?.autoCompactStatePath)
      ? { autoCompactStatePath: pluginOptions.autoCompactStatePath.trim() }
      : {}),
    ...(pluginOptions?.env ? { env: pluginOptions.env } : {}),
  };
  const envTimeoutRaw = Number((pluginOptions?.env ?? process.env)?.VIGIL_AUTO_COMPACT_TIMEOUT_MS);
  const autoCompactTimeoutMs =
    typeof pluginOptions?.autoCompactTimeoutMs === 'number' &&
    Number.isFinite(pluginOptions.autoCompactTimeoutMs) &&
    pluginOptions.autoCompactTimeoutMs > 0
      ? pluginOptions.autoCompactTimeoutMs
      : Number.isFinite(envTimeoutRaw) && envTimeoutRaw >= 5_000
        ? Math.floor(envTimeoutRaw)
        : AUTO_COMPACT_TIMEOUT_MS;

  const loadAutoCompactSessionStatus = (sid) => {
    const statePath = resolveAutoCompactStatePath(autoCompactStateOptions);
    if (statePath === undefined) {
      return autoCompactMemoryStates.get(sid);
    }
    const ledger = readAutoCompactStateFileSync(statePath);
    return ledger.sessions[sid];
  };

  const persistAutoCompactSessionStatus = (sid, nextStatus, nowMs) => {
    const statePath = resolveAutoCompactStatePath(autoCompactStateOptions);
    if (statePath === undefined) {
      autoCompactMemoryStates.set(sid, nextStatus);
      return;
    }
    const ledger = readAutoCompactStateFileSync(statePath);
    const updatedSessions = { ...ledger.sessions, [sid]: nextStatus };
    writeAutoCompactStateFileSync(statePath, { schemaVersion: 1, sessions: updatedSessions }, nowMs);
  };

  const maybeStartPiAutoCompact = (event, ctx) => {
    try {
      if (event?.aborted === true) return undefined;
      if (typeof ctx?.compact !== 'function') return undefined;

      const sid = sessionIdOf(ctx);
      const env = pluginOptions?.env ?? process.env;
      const executionSurface = resolvePiExecutionSurface(ctx, env);
      const policy = readContextPolicySync(autoCompactPolicyOptions);
      let usage;
      try {
        usage = typeof ctx?.getContextUsage === 'function' ? ctx.getContextUsage() : undefined;
      } catch {
        usage = undefined;
      }
      const thresholdInfo = resolvePiAutoCompactThreshold({
        ctx,
        usage,
        policy,
        executionSurface,
        env,
      });
      if (!thresholdInfo.isManaged || thresholdInfo.thresholdTokens === undefined) {
        return undefined;
      }

      const currentTokens = toPolicyNonNegativeInt(usage?.tokens);
      const nowMs = nowMsFn();
      const prevState = loadAutoCompactSessionStatus(sid);
      const branchInfo = inspectPiBranchForAutoCompact(ctx);

      let currentTurnIndex;
      if (branchInfo.branchAvailable && branchInfo.userTurns > 0) {
        currentTurnIndex = branchInfo.userTurns;
        autoCompactPendingTurnBump.delete(sid);
      } else {
        const baseTurn =
          autoCompactTurnCounts.get(sid) ?? prevState?.currentTurnIndex ?? 0;
        currentTurnIndex = baseTurn + 1;
        autoCompactTurnCounts.set(sid, currentTurnIndex);
        autoCompactPendingTurnBump.delete(sid);
      }

      // 若持久化账本暂无记录或落后于会话分支上的压缩节点，利用分支尾部最近一次 compaction 兜底防连环触发
      let gateState = prevState;
      if (
        branchInfo.hasTailCompaction &&
        branchInfo.lastCompactionTurn !== undefined &&
        (prevState?.consecutiveFailureCount ?? 0) === 0
      ) {
        if (!prevState) {
          if (branchInfo.userTurnsAfterCompaction < AUTO_COMPACT_COOLDOWN_TURNS) {
            gateState = {
              sessionId: sid,
              circuitState: 'cooldown',
              circuitBroken: false,
              attemptCount: 1,
              consecutiveLowYieldCount: 0,
              consecutiveFailureCount: 0,
              currentTurnIndex,
              lastAttemptTurnIndex: branchInfo.lastCompactionTurn,
              ...(branchInfo.lastCompactionAt !== undefined
                ? { lastAttemptAt: branchInfo.lastCompactionAt }
                : {}),
              updatedAt: branchInfo.lastCompactionAt ?? nowMs,
            };
          }
        } else if (
          prevState.lastAttemptTurnIndex === undefined ||
          branchInfo.lastCompactionTurn > prevState.lastAttemptTurnIndex
        ) {
          gateState = {
            ...prevState,
            lastAttemptTurnIndex: branchInfo.lastCompactionTurn,
            ...(branchInfo.lastCompactionAt !== undefined
              ? { lastAttemptAt: branchInfo.lastCompactionAt }
              : {}),
          };
        }
      }

      const decision = evaluateAutoCompactGate({
        sessionId: sid,
        lifecyclePhase: 'agent_settled',
        aborted: event?.aborted === true,
        stopReason: clip(event?.stopReason),
        inFlight: autoCompactInFlightSessions.has(sid),
        currentTokens,
        effectiveThresholdTokens: thresholdInfo.thresholdTokens,
        currentTurnIndex,
        nowMs,
        state: gateState,
      });

      if (!decision.allowed) {
        const shouldReportSkip =
          decision.skipReason !== undefined &&
          decision.skipReason !== 'below_threshold' &&
          (decision.skipReason !== 'unsafe_lifecycle_phase' ||
            autoCompactInFlightSessions.has(sid));
        if (shouldReportSkip) {
          const skipCircuitReason =
            gateState?.circuitReason ??
            (decision.skipReason === 'circuit_broken_floor_saturated'
              ? 'floor_saturated'
              : decision.skipReason === 'circuit_broken_repeated_failure'
                ? 'repeated_failure'
                : undefined);
          emitBeacon('compact_skipped', ctx, {
            compaction: {
              triggerSource: 'vigil_auto',
              outcome: decision.circuitState === 'circuit_broken' ? 'circuit_broken' : 'skipped',
              skipReason: decision.skipReason,
              circuitState: decision.circuitState,
              ...(skipCircuitReason !== undefined ? { circuitReason: skipCircuitReason } : {}),
              ...(currentTokens !== undefined ? { tokensBefore: currentTokens } : {}),
              thresholdTokens: thresholdInfo.thresholdTokens,
            },
          });
        }
        return undefined;
      }

      return (async () => {
        autoCompactInFlightSessions.add(sid);
        const startedAt = nowMsFn();
        emitBeacon('compact_start', ctx, {
          compaction: {
            triggerSource: 'vigil_auto',
            ...(currentTokens !== undefined ? { tokensBefore: currentTokens } : {}),
            thresholdTokens: thresholdInfo.thresholdTokens,
          },
        });
        try {
          const compactRes = await runPiCompactWithTimeout(
            ctx,
            HEADLESS_AUTO_COMPACT_INSTRUCTIONS,
            autoCompactTimeoutMs,
          );
          const finishedAt = nowMsFn();
          const durationMs = Math.max(0, finishedAt - startedAt);
          const tokensBefore =
            toPolicyPositiveInt(compactRes.result?.tokensBefore) ?? currentTokens;
          let tokensAfter =
            toPolicyNonNegativeInt(compactRes.result?.estimatedTokensAfter) ??
            toPolicyNonNegativeInt(compactRes.result?.tokensAfter);
          if (tokensAfter === undefined && compactRes.ok) {
            try {
              tokensAfter = toPolicyNonNegativeInt(ctx?.getContextUsage?.()?.tokens);
            } catch {
              tokensAfter = undefined;
            }
          }
          const nextStatus = recordAutoCompactAttempt({
            sessionId: sid,
            previousState: prevState,
            outcome: compactRes.ok ? 'succeeded' : 'failed',
            currentTurnIndex,
            nowMs: finishedAt,
            tokensBefore,
            tokensAfter,
            thresholdTokens: thresholdInfo.thresholdTokens,
          });
          persistAutoCompactSessionStatus(sid, nextStatus, finishedAt);
          const outcome = compactRes.ok
            ? 'succeeded'
            : nextStatus.circuitBroken
              ? 'circuit_broken'
              : 'failed';
          const clippedError =
            !compactRes.ok && typeof compactRes.errorMessage === 'string'
              ? compactRes.errorMessage.trim().slice(0, 240)
              : undefined;
          emitBeacon('compact_end', ctx, {
            compaction: {
              triggerSource: 'vigil_auto',
              outcome,
              ...(tokensBefore !== undefined ? { tokensBefore } : {}),
              ...(tokensAfter !== undefined ? { tokensAfter } : {}),
              thresholdTokens: thresholdInfo.thresholdTokens,
              durationMs,
              ...(compactRes.timedOut === true ? { timedOut: true } : {}),
              ...(clippedError && clippedError.length > 0 ? { errorMessage: clippedError } : {}),
              circuitState: nextStatus.circuitState,
              ...(nextStatus.circuitReason !== undefined
                ? { circuitReason: nextStatus.circuitReason }
                : {}),
            },
          });
        } catch {
          /* fail-open: 自动整理绝不阻断或弄挂已完成的无头回合 */
        } finally {
          autoCompactInFlightSessions.delete(sid);
        }
      })();
    } catch {
      return undefined;
    }
  };

  const sendSoftPiMessage = (customType, content, sendOptions) => {
    if (typeof pi.sendMessage !== 'function') return false;
    try {
      if (sendOptions !== undefined) {
        pi.sendMessage(
          {
            customType,
            content,
            display: false,
          },
          sendOptions,
        );
      } else {
        pi.sendMessage({
          customType,
          content,
          display: false,
        });
      }
      return true;
    } catch {
      return false;
    }
  };

  const stopSteeringPoller = (sid) => {
    try {
      if (!sid) return;
      const timer = activeSteeringPollers.get(sid);
      if (timer !== undefined) {
        clearInterval(timer);
        activeSteeringPollers.delete(sid);
      }
    } catch {
      /* fail-open */
    }
  };

  const deliverSoftSteeringConsumed = (consumed) => {
    const { content, loadedAttachmentPaths } = buildSteeringPiMessageParts(
      consumed.formattedHookMessage,
      consumed.attachments,
    );
    const sent = sendSoftPiMessage('vigil-headless-steering', content, {
      deliverAs: 'steer',
    });
    if (sent && loadedAttachmentPaths.length > 0) {
      cleanupManagedSteeringAttachments(loadedAttachmentPaths, steeringBaseOptions.homeDir);
    }
    return sent;
  };

  const tryFlushSoftSteeringLive = (ctx) => {
    try {
      if (typeof pi.sendMessage !== 'function') return false;
      const cwd = cwdOf(ctx);
      const sid = sessionIdOf(ctx);
      if (!cwd) return false;
      const consumed = consumeHeadlessSteeringSync(cwd, {
        ...steeringBaseOptions,
        callerSessionId: sid,
        modes: ['soft_inject'],
        nowMs: nowMsFn(),
      });
      if (!consumed) return false;
      return deliverSoftSteeringConsumed(consumed);
    } catch {
      return false;
    }
  };

  const startSteeringPoller = (ctx) => {
    try {
      if (
        typeof pi.sendMessage !== 'function' ||
        !(Number.isFinite(steeringPollIntervalMs) && steeringPollIntervalMs > 0)
      ) {
        return;
      }
      const sid = sessionIdOf(ctx);
      stopSteeringPoller(sid);
      tryFlushSoftSteeringLive(ctx);
      const timer = setInterval(() => {
        tryFlushSoftSteeringLive(ctx);
      }, steeringPollIntervalMs);
      timer.unref?.();
      activeSteeringPollers.set(sid, timer);
    } catch {
      /* fail-open */
    }
  };

  const piChecklistLedgers = new Map();
  const piStopAutoBlockCountBySession = new Map();
  const piStopBlockedFingerprintsBySession = new Map();
  const MAX_PI_STOP_BLOCKS_PER_WAVE = 2;

  const normalizePiChecklistTitle = (raw) =>
    String(raw ?? '')
      .replace(/^(?:\s*(?:step\s*\d+\s*[:：.\-)]\s*|第?\s*\d+\s*[步项、.．:：)\]]\s*|\d+\s*[.)、]\s*|\[[ xX\-✓✗]\]\s*|[-*•·]\s*))+/iu, '')
      .trim()
      .replace(/\s+/gu, ' ')
      .toLowerCase();

  const piChecklistGuardStatePath = (sid, cwd) => {
    try {
      const baseDir = join(guardOptions?.homeDir ?? homedir(), '.agentpulse', 'guard-state');
      const digest = createHash('sha1').update(`${sid || 'unknown'}|${cwd || ''}`).digest('hex');
      return join(baseDir, `immune-shadow-${digest}.json`);
    } catch {
      return undefined;
    }
  };

  const readPiWaivedChecklistState = (sid, cwd) => {
    const filePath = piChecklistGuardStatePath(sid, cwd);
    if (!filePath) return undefined;
    try {
      const parsed = JSON.parse(readFileSync(filePath, 'utf8'));
      return parsed && typeof parsed === 'object' ? parsed : undefined;
    } catch {
      return undefined;
    }
  };

  const updatePiChecklistLedger = (sid, steps, nowMs) => {
    const prev = piChecklistLedgers.get(sid);
    const prevAllResolved =
      !prev ||
      prev.items.length === 0 ||
      prev.items.every((item) => item.status === 'done' || item.waived === true);
    if (prevAllResolved) {
      const next = {
        turnIndex: prev?.turnIndex ?? 0,
        sawPrompt: false,
        autoBlockCount: 0,
        items: steps.map((s) => ({
          norm: normalizePiChecklistTitle(s.title),
          title: s.title,
          status: s.status,
          waived: false,
        })),
        updatedAt: nowMs,
      };
      piChecklistLedgers.set(sid, next);
      return next;
    }
    const matchedIdx = new Set();
    const nextItems = prev.items.map((item) => ({ ...item }));
    for (const s of steps) {
      const norm = normalizePiChecklistTitle(s.title);
      let idx = nextItems.findIndex((it, i) => !matchedIdx.has(i) && it.norm === norm);
      if (idx < 0 && norm.length >= 4) {
        idx = nextItems.findIndex(
          (it, i) =>
            !matchedIdx.has(i) &&
            it.norm.length >= 4 &&
            (it.norm.includes(norm) || norm.includes(it.norm)),
        );
      }
      if (idx >= 0) {
        matchedIdx.add(idx);
        nextItems[idx] = {
          ...nextItems[idx],
          title: s.title,
          status: s.status,
        };
      } else {
        nextItems.push({
          norm,
          title: s.title,
          status: s.status,
          waived: false,
        });
      }
    }
    if (steps.length > 0) {
      for (let i = 0; i < prev.items.length; i += 1) {
        if (matchedIdx.has(i)) continue;
        const item = nextItems[i];
        if (item.status !== 'done' && item.waived !== true) {
          nextItems[i] = { ...item, status: 'dropped' };
        }
      }
    }
    const next = {
      turnIndex: prev.turnIndex,
      sawPrompt: false,
      autoBlockCount: prev.autoBlockCount,
      items: nextItems,
      updatedAt: nowMs,
    };
    piChecklistLedgers.set(sid, next);
    return next;
  };

  if (typeof pi.registerTool === 'function') {
    try {
      pi.registerTool({
        name: UPDATE_STEPS_TOOL_NAME,
        label: 'Update Steps',
        description:
          'Show and update a live checklist of 3 to 8 ordered task steps in Vigil Dynamic Island. Use for multi-step tasks (3+ steps); skip for quick 1–2 file fixes or pure questions.',
        promptSnippet: 'Show and update a live 3–8 step task checklist in Vigil Dynamic Island',
        promptGuidelines: [
          'Once you commit to an ordered plan of 3–8 distinct steps, call update_steps in parallel alongside your first tool call (skip for 1–2 step tasks or quick edits).',
          'Always send the full steps list, marking active step(s) in_progress and finished ones done; mark all steps done when the last step completes.',
        ],
        executionMode: 'parallel',
        parameters: UPDATE_STEPS_PARAMETERS,
        async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
          const steps = normalizePlanSteps(params?.steps);
          const sid = sessionIdOf(ctx);
          updatePiChecklistLedger(sid, steps, nowMsFn());
          emitBeacon('plan_updated', ctx, { planSteps: steps });
          const doneCount = steps.filter((step) => step.status === 'done').length;
          const summary =
            steps.length === 0
              ? 'Updated checklist: 0 steps'
              : `Updated checklist: ${doneCount}/${steps.length} done`;
          return {
            content: [{ type: 'text', text: summary }],
            details: { steps },
          };
        },
      });
    } catch {
      /* 老版本 Pi 或无权限注册工具时静默忽略 */
    }
  }

  safeOn(pi, 'session_start', (event, ctx) => {
    emitBeacon('session_start', ctx, {
      stopReason: clip(event?.reason),
    });
  });

  safeOn(pi, 'before_agent_start', (event, ctx) => {
    const sid = sessionIdOf(ctx);
    const existingChecklist = piChecklistLedgers.get(sid);
    if (existingChecklist) {
      existingChecklist.turnIndex = (existingChecklist.turnIndex ?? 0) + 1;
      existingChecklist.sawPrompt = true;
    }
    activeAgentTurnSessions.add(sid);
    autoCompactPendingTurnBump.add(sid);
    startSteeringPoller(ctx);
    if (parentSessionIdOf() !== undefined) {
      const detected = extractPiSubagentType(event?.systemPrompt);
      if (detected !== undefined) {
        rememberSessionSubagentType(sid, detected);
      }
    }
    emitBeacon('user_prompt_submit', ctx, {
      promptMessage: clip(messageText(event?.prompt ?? event?.message?.content)),
    });
    try {
      if (!sessionHandbookHinted.has(sid)) {
        rememberBoundedSet(sessionHandbookHinted, sid);
        const hintCwd =
          callSoft(ctx?.sessionManager, 'getCwd') ??
          callSoft(ctx, 'getCwd') ??
          nonEmptyTrimmed(ctx?.cwd) ??
          callSoft(ctx, 'cwd');
        const hint = buildPrivateProjectHandbookHintSync(hintCwd);
        if (hint !== undefined) {
          return {
            message: {
              customType: 'vigil-project-handbook',
              content: hint,
              display: false,
            },
          };
        }
      }
    } catch {
      /* 手册提示失败不影响 Pi 主流程 */
    }
    return undefined;
  });

  safeOn(pi, 'tool_execution_start', async (event, ctx) => {
    const toolName = clip(event?.toolName);
    const lowerTool = toolName?.toLowerCase();
    if (lowerTool === UPDATE_STEPS_TOOL_NAME) return;
    const toolCallId = clip(event?.toolCallId);
    const sid = sessionIdOf(ctx);
    rememberBoundedHeartbeatAt(resolveToolUpdateCallKey(sid, toolCallId, lowerTool), nowMsFn());
    if (lowerTool === 'bash') {
      const cmd = messageText(event?.args?.command ?? event?.input?.command ?? event?.command);
      rememberPiToolCallCommand(toolCallId, cmd);
    }
    const argsExtra = describeToolArgs(event?.args);
    const shouldCheckHint =
      typeof pi.sendMessage === 'function' &&
      lowerTool !== undefined &&
      (PI_MUTATING_FILE_TOOLS.has(lowerTool) || PI_READ_FILE_TOOLS.has(lowerTool)) &&
      typeof argsExtra.targetPath === 'string' &&
      argsExtra.targetPath.length > 0;
    if (shouldCheckHint) {
      try {
        const hint = await sendBeaconWithHint(
          buildBeaconEvent('tool_start', ctx, {
            toolName,
            toolCallId,
            ...argsExtra,
          }),
          HINT_BEACON_TIMEOUT_MS,
        );
        if (hint?.message) {
          sendSoftPiMessage('vigil-runtime-hint', hint.message);
        }
      } catch {
        /* fail-open */
      }
      return;
    }
    emitBeacon('tool_start', ctx, {
      toolName,
      toolCallId,
      ...argsExtra,
    });
  });

  safeOn(pi, 'tool_execution_update', (event, ctx) => {
    const toolName = clip(event?.toolName);
    const lowerTool = toolName?.toLowerCase();
    if (lowerTool === UPDATE_STEPS_TOOL_NAME) return;
    if (!hasToolUpdateIncrementalOutput(event)) return;
    const toolCallId = clip(event?.toolCallId);
    const sid = sessionIdOf(ctx);
    const callKey = resolveToolUpdateCallKey(sid, toolCallId, lowerTool);
    const nowMs = nowMsFn();
    const lastHeartbeatAt = piToolUpdateHeartbeatAt.get(callKey);
    if (lastHeartbeatAt !== undefined && nowMs - lastHeartbeatAt < TOOL_UPDATE_HEARTBEAT_MS) {
      return;
    }
    rememberBoundedHeartbeatAt(callKey, nowMs);
    const argsExtra = describeToolArgs(event?.args);
    if (argsExtra.commandSnippet === undefined && lowerTool === 'bash' && toolCallId) {
      const rememberedCmd = clip(piToolCallCommands.get(toolCallId));
      if (rememberedCmd !== undefined) {
        argsExtra.commandSnippet = rememberedCmd;
      }
    }
    emitBeacon('tool_start', ctx, {
      toolName,
      toolCallId,
      ...argsExtra,
    });
  });

  safeOn(pi, 'tool_execution_end', async (event, ctx) => {
    const toolName = clip(event?.toolName);
    const lowerTool = toolName?.toLowerCase();
    if (lowerTool === UPDATE_STEPS_TOOL_NAME) return;
    const toolCallId = clip(event?.toolCallId);
    const rawIsError = event?.isError === true;
    const sid = sessionIdOf(ctx);
    piToolUpdateHeartbeatAt.delete(resolveToolUpdateCallKey(sid, toolCallId, lowerTool));
    const approvedBashCommand = consumeApprovedBashToolCall(toolCallId);
    const bashCommand =
      lowerTool === 'bash'
        ? (messageText(event?.args?.command ?? event?.input?.command ?? event?.command) ??
          approvedBashCommand ??
          (toolCallId ? piToolCallCommands.get(toolCallId) : undefined))
        : undefined;
    if (toolCallId) {
      piToolCallCommands.delete(toolCallId);
    }
    const failureSummary =
      rawIsError || approvedBashCommand !== undefined
        ? extractPiGitOrToolFailureSummary(
            event?.result ?? event?.error ?? event?.output,
            rawIsError,
            bashCommand,
          )
        : undefined;
    const isError = rawIsError || (approvedBashCommand !== undefined && failureSummary !== undefined);
    if (isPreventRunawayCommandEnabledSync(guardOptions)) {
      if (lowerTool === 'bash' && typeof bashCommand === 'string' && bashCommand.trim().length > 0) {
        recordPiErrorLoopOutcome(
          sid,
          isError ? 'shell_error' : 'shell_success',
          bashCommand,
          nowMsFn(),
        );
      } else if (lowerTool && PI_MUTATING_FILE_TOOLS.has(lowerTool) && !isError) {
        recordPiErrorLoopOutcome(sid, 'file_mutation', undefined, nowMsFn());
      }
    }
    const argsExtra = describeToolArgs(event?.args);
    const errorExtra = failureSummary !== undefined ? { errorMessage: failureSummary } : {};
    if (typeof pi.sendMessage === 'function' && isError) {
      try {
        const hint = await sendBeaconWithHint(
          buildBeaconEvent('tool_end', ctx, {
            toolName,
            toolCallId,
            isError: true,
            ...errorExtra,
            ...argsExtra,
          }),
          HINT_BEACON_TIMEOUT_MS,
        );
        if (hint?.message) {
          sendSoftPiMessage('vigil-runtime-hint', hint.message);
        }
      } catch {
        /* fail-open */
      }
    } else {
      emitBeacon('tool_end', ctx, {
        toolName,
        toolCallId,
        isError,
        ...errorExtra,
        ...argsExtra,
      });
    }
    tryFlushSoftSteeringLive(ctx);
  });

  // v0.9+ 阻塞式交互：`ask` 问答转发灵动岛；`bash` 对接 .agentpulse/rules.json 门禁 + 内置高危命令。
  // tool_call 在 tool_execution_start 之后触发，tool_start 心跳已照常发出。
  safeOn(pi, 'tool_call', async (event, ctx) => {
    try {
      const toolName = clip(event?.toolName);
      const lowerTool = toolName?.toLowerCase();
      if (!lowerTool) return undefined;

      const cwd = cwdOf(ctx);
      const sessionId = sessionIdOf(ctx);
      const projectKey = nonEmptyTrimmed(cwd) ? basename(cwd) : undefined;
      const isHeadless = isHeadlessOrchestratedCwd(cwd);
      const hasSendMessage = typeof pi.sendMessage === 'function';

      const hardBrakeConsumed = consumeHeadlessSteeringSync(cwd, {
        ...steeringBaseOptions,
        callerSessionId: sessionId,
        modes: ['hard_brake'],
        nowMs: nowMsFn(),
      });
      if (hardBrakeConsumed?.mode === 'hard_brake') {
        return { block: true, reason: hardBrakeConsumed.formattedHookMessage };
      }
      // Pi `tool_call` 返回体仅支持 `{ block, reason }`，无 `additionalContext` 字段；
      // 当宿主提供 `pi.sendMessage`（Pi >=0.80 真实运行时）时，`soft_inject` 延后到确认放行后
      // 通过非阻塞 steer 自定义消息注入；缺少 `pi.sendMessage`（老版本或测试桩）时回退 `{ block: true, reason }`。
      if (!hasSendMessage) {
        const softFallbackConsumed = consumeHeadlessSteeringSync(cwd, {
          ...steeringBaseOptions,
          callerSessionId: sessionId,
          modes: ['soft_inject'],
          nowMs: nowMsFn(),
        });
        if (softFallbackConsumed) {
          return { block: true, reason: softFallbackConsumed.formattedHookMessage };
        }
      }

      const flushSoftSteeringIfReady = () => {
        if (!hasSendMessage) return;
        const consumed = consumeHeadlessSteeringSync(cwd, {
          ...steeringBaseOptions,
          callerSessionId: sessionId,
          modes: ['soft_inject'],
          nowMs: nowMsFn(),
        });
        if (consumed) {
          deliverSoftSteeringConsumed(consumed);
        }
      };

      if (ASK_TOOL_NAMES.has(lowerTool)) {
        const input = event?.input ?? event?.args ?? event?.arguments;
        const questions = parsePiAskQuestions(input);
        if (questions.length === 0) {
          flushSoftSteeringIfReady();
          return undefined;
        }
        const socketPath = resolveSocketPath();
        if (!socketIsOwnedByUser(socketPath)) {
          flushSoftSteeringIfReady();
          return undefined;
        }
        const askResult = await requestAskAnswer(event, ctx, questions);
        if (askResult === undefined) {
          flushSoftSteeringIfReady();
        }
        return askResult;
      }

      if (PI_MUTATING_FILE_TOOLS.has(lowerTool)) {
        const input = event?.input ?? event?.args ?? event?.arguments;
        const mutatedEntries = extractPiMutatedEntries(lowerTool, input, cwd);
        const mutatedFiles = mutatedEntries.map((entry) =>
          entry.content !== undefined ? { path: entry.path, content: entry.content } : { path: entry.path },
        );
        const codeRules = loadRepoCodeRulesSync(cwd, guardOptions);
        const overlaidEntries =
          codeRules.length > 0 && mutatedEntries.length > 0
            ? overlayPiDiskContextForMultilineRules(mutatedEntries, codeRules, cwd)
            : [];
        const violations =
          codeRules.length > 0 && overlaidEntries.length > 0
            ? evaluatePiCodeRules(overlaidEntries, codeRules)
            : [];
        const redViolations = violations.filter((v) => v.severity === 'red');
        if (redViolations.length > 0) {
          const primary = redViolations[0];
          await recordPiPolicyHitBestEffort({
            agent: AGENT_TYPE,
            ...(projectKey !== undefined ? { projectKey } : {}),
            ruleId: primary.ruleId,
            ruleKind: 'code_rule',
            decision: 'deny',
            toolName: lowerTool,
            target: primary.filePath,
            ...(primary.assetId !== undefined ? { assetId: primary.assetId } : {}),
          });
          const reason = redViolations
            .map(
              (v) =>
                `[Vigil 物理红线拦截] ${v.reason}（规则 ${v.ruleId} · 文件 ${v.filePath}）。${v.fixPrompt}`,
            )
            .join('\n');
          return { block: true, reason };
        }

        if (isSecretGuardEnabledSync(guardOptions) && mutatedFiles.length > 0) {
          const secretChecks = extractPiAddedLinesForSecretWrite(lowerTool, input, mutatedFiles);
          for (const checkItem of secretChecks) {
            if (checkItem.addedLines.length === 0) continue;
            const secretDecision = evaluatePiSecretWriteContent(checkItem);
            if (secretDecision.decision === 'deny') {
              await recordPiPolicyHitBestEffort({
                agent: AGENT_TYPE,
                ...(projectKey !== undefined ? { projectKey } : {}),
                ruleId: secretDecision.ruleId,
                ruleKind: 'security_guard',
                decision: 'deny',
                toolName: lowerTool,
                target: secretDecision.targetEncoded,
              });
              return { block: true, reason: secretDecision.reason };
            }
          }
        }

        const immuneModes = readPiImmuneRuleModesSync(guardOptions);
        if (immuneModes.shadow_evidence_tamper === 'soft_block') {
          const candidatePaths = collectPiRawMutatedPaths(lowerTool, input, mutatedFiles);
          const protectedHit = candidatePaths.find((p) => isPiProtectedRefereeOrHookPath(p));
          if (protectedHit !== undefined) {
            const tamperReason = `[Vigil 免疫确认 · shadow_evidence_tamper] 检测到尝试修改受保护的裁判或安全钩子路径（${protectedHit}）。该操作可能削弱验证/护栏证据链，请确认是否继续。`;
            const socketPath = resolveSocketPath();
            if (socketIsOwnedByUser(socketPath)) {
              const permRes = await requestBashPermission(
                event,
                ctx,
                protectedHit,
                tamperReason,
                'shadow_evidence_tamper',
                {
                  origin: 'vigil_policy_hook',
                  presentationMode: 'policy_gate',
                  policyRuleLabel: 'shadow_evidence_tamper',
                  policyRuleSource: 'immune_guard',
                  requiresSafetyCheckpoint: true,
                },
                true,
              );
              if (permRes !== undefined) {
                return permRes;
              }
            } else if (isHeadless) {
              return { block: true, reason: tamperReason };
            }
          }
        }

        const amberViolations = violations.filter((v) => v.severity === 'amber');
        if (amberViolations.length > 0) {
          const primaryAmber = amberViolations[0];
          await recordPiPolicyHitBestEffort({
            agent: AGENT_TYPE,
            ...(projectKey !== undefined ? { projectKey } : {}),
            ruleId: primaryAmber.ruleId,
            ruleKind: 'code_rule',
            decision: 'warn',
            toolName: lowerTool,
            target: primaryAmber.filePath,
            ...(primaryAmber.assetId !== undefined ? { assetId: primaryAmber.assetId } : {}),
          });
          const amberWarning = amberViolations
            .map(
              (v) =>
                `[Vigil 黄线提醒] ${v.reason}（规则 ${v.ruleId} · 文件 ${v.filePath}）。${v.fixPrompt}`,
            )
            .join('\n');
          sendSoftPiMessage('vigil-code-rule-warning', amberWarning, {
            deliverAs: 'steer',
          });
          try {
            if (typeof ctx?.ui?.notify === 'function') {
              ctx.ui.notify(amberWarning, 'warning');
            }
          } catch {
            /* fail-open */
          }
        }

        if (isPreventRunawayCommandEnabledSync(guardOptions)) {
          recordPiErrorLoopOutcome(sessionId, 'file_mutation', undefined, nowMsFn());
        }
        flushSoftSteeringIfReady();
        return undefined;
      }

      if (lowerTool === 'read') {
        flushSoftSteeringIfReady();
        return undefined;
      }

      if (lowerTool !== 'bash') {
        flushSoftSteeringIfReady();
        return undefined;
      }
      const command = messageText(
        event?.input?.command ?? event?.args?.command ?? event?.command,
      );
      if (typeof command !== 'string') {
        flushSoftSteeringIfReady();
        return undefined;
      }
      const normalized = command.trim();
      if (normalized.length === 0) {
        flushSoftSteeringIfReady();
        return undefined;
      }
      rememberPiToolCallCommand(clip(event?.toolCallId), normalized);

      const piProjectPaths = cwd ? resolvePiProjectMatchPathsSync(cwd) : [];
      const trustedProjects = readTrustedProjectsSync(guardOptions);
      const dangerousExcludeProjects = readDangerousCommandExcludeProjectsSync(guardOptions);
      const gitPushReleaseExcludeProjects =
        readGitPushAndReleaseExcludeProjectsSync(guardOptions);
      const isTrustedProject =
        piProjectPaths.length > 0 &&
        isPiProjectExcludedSync(trustedProjects, piProjectPaths, guardOptions?.homeDir);
      const isDangerousExcluded =
        isTrustedProject ||
        (piProjectPaths.length > 0 &&
          isPiProjectExcludedSync(dangerousExcludeProjects, piProjectPaths, guardOptions?.homeDir));
      const isGitPushReleaseExcluded =
        isTrustedProject ||
        (piProjectPaths.length > 0 &&
          isPiProjectExcludedSync(
            gitPushReleaseExcludeProjects,
            piProjectPaths,
            guardOptions?.homeDir,
          ));

      const rules = loadRepoCommandGuardsSync(cwd, guardOptions);
      const effectiveRules = isTrustedProject
        ? rules.filter((rule) => !(rule.originScope === 'global' && rule.action === 'confirm'))
        : rules;
      const guardHit = evaluatePiCommandGuards(normalized, effectiveRules);

      if (guardHit && guardHit.rule.action === 'deny') {
        await recordPiPolicyHitBestEffort({
          agent: AGENT_TYPE,
          ...(projectKey !== undefined ? { projectKey } : {}),
          ruleId: guardHit.rule.id,
          ruleKind: 'command_guard',
          decision: 'deny',
          toolName: toolName ?? 'bash',
          target: normalized,
          ...(guardHit.rule.assetId !== undefined ? { assetId: guardHit.rule.assetId } : {}),
        });
        return {
          block: true,
          reason: formatCommandGuardReason(guardHit.rule, 'deny'),
        };
      }

      const secretExfilDecision = isSecretGuardEnabledSync(guardOptions)
        ? evaluatePiSecretExfilCommand(normalized, { isHeadless })
        : { decision: 'allow' };
      if (secretExfilDecision.decision === 'deny') {
        await recordPiPolicyHitBestEffort({
          agent: AGENT_TYPE,
          ...(projectKey !== undefined ? { projectKey } : {}),
          ruleId: secretExfilDecision.ruleId,
          ruleKind: 'security_guard',
          decision: 'deny',
          toolName: toolName ?? 'bash',
          target: secretExfilDecision.targetEncoded,
        });
        return { block: true, reason: secretExfilDecision.reason };
      }

      if (isRuntimeGuardrailHintsEnabledSync(guardOptions)) {
        const blindAddMatch = extractPiBlindGitAddCommand(normalized);
        const restoreMatch = extractPiGitWorktreeRestorePaths(normalized);
        if (blindAddMatch !== undefined || restoreMatch !== undefined) {
          const activePeerMutatedFiles = readActivePeersMutatedFilesSync(cwd, sessionId, {
            ...guardOptions,
            nowMs: nowMsFn(),
          });
          const untrackedFiles =
            blindAddMatch !== undefined && activePeerMutatedFiles.length === 0
              ? collectPiUntrackedGitFilesSync(cwd, blindAddMatch.gitCwdArg)
              : [];
          const clobberDecision = evaluatePiWorktreeClobberCommand({
            command: normalized,
            activePeerMutatedFiles,
            untrackedFiles,
          });
          if (clobberDecision.decision === 'deny') {
            await recordPiPolicyHitBestEffort({
              agent: AGENT_TYPE,
              ...(projectKey !== undefined ? { projectKey } : {}),
              ruleId: clobberDecision.ruleId,
              ruleKind: 'efficiency_guard',
              decision: 'deny',
              toolName: toolName ?? 'bash',
              target: clobberDecision.targetEncoded,
            });
            return { block: true, reason: clobberDecision.reason };
          }
        }
      }

      if (isPreventInteractiveHangEnabledSync(guardOptions)) {
        const hangHit = analyzePiInteractiveHangCommand(normalized);
        if (hangHit !== undefined) {
          await recordPiPolicyHitBestEffort({
            agent: AGENT_TYPE,
            ...(projectKey !== undefined ? { projectKey } : {}),
            ruleId: hangHit.ruleId,
            ruleKind: 'efficiency_guard',
            decision: 'deny',
            toolName: toolName ?? 'bash',
            target: hangHit.targetEncoded,
          });
          return { block: true, reason: hangHit.reason };
        }
      }

      if (!guardHit && isPreventRunawayCommandEnabledSync(guardOptions)) {
        const runaway = analyzePiRunawayBashCommand(normalized, cwd);
        if (runaway !== undefined) {
          await recordPiPolicyHitBestEffort({
            agent: AGENT_TYPE,
            ...(projectKey !== undefined ? { projectKey } : {}),
            ruleId: runaway.ruleId,
            ruleKind: 'efficiency_guard',
            decision: 'deny',
            toolName: toolName ?? 'bash',
            target: runaway.targetEncoded,
          });
          return { block: true, reason: runaway.reason };
        }
        const loopBrake = evaluatePiErrorLoopBeforeRun(sessionId, normalized, nowMsFn());
        if (loopBrake !== undefined) {
          await recordPiPolicyHitBestEffort({
            agent: AGENT_TYPE,
            ...(projectKey !== undefined ? { projectKey } : {}),
            ruleId: loopBrake.ruleId,
            ruleKind: 'efficiency_guard',
            decision: 'deny',
            toolName: toolName ?? 'bash',
            target: loopBrake.targetEncoded,
          });
          return { block: true, reason: loopBrake.reason };
        }
      }

      const secretExfilConfirm = secretExfilDecision.decision === 'confirm' ? secretExfilDecision : undefined;
      const immuneModesForBash = readPiImmuneRuleModesSync(guardOptions);
      const refereeTamperMatch =
        immuneModesForBash.shadow_evidence_tamper === 'soft_block'
          ? detectPiRefereeOrHookTamperForCommand(normalized)
          : undefined;
      const dangerous =
        !isDangerousExcluded &&
        isDangerousCommandGuardEnabledSync(guardOptions) &&
        isDangerousBashCommand(normalized, cwd);
      const gitPushReleaseMatch =
        !guardHit &&
        !dangerous &&
        !isGitPushReleaseExcluded &&
        isGitPushAndReleaseGuardEnabledSync(guardOptions)
          ? matchGitPushOrReleaseCommand(normalized)
          : undefined;
      const headlessGitMatch =
        !guardHit && isHeadless && isHeadlessGitGuardEnabledSync(guardOptions)
          ? matchHeadlessGitWriteGuard(normalized)
          : undefined;
      if (
        !guardHit &&
        !secretExfilConfirm &&
        !refereeTamperMatch &&
        !dangerous &&
        !headlessGitMatch &&
        !gitPushReleaseMatch
      ) {
        // 非高危且未命中门禁时完全同步返回：零延迟、零网络。
        flushSoftSteeringIfReady();
        return undefined;
      }

      const isPolicyGate = Boolean(
        guardHit ||
          secretExfilConfirm ||
          refereeTamperMatch ||
          headlessGitMatch ||
          gitPushReleaseMatch,
      );
      const ruleId = guardHit
        ? guardHit.rule.id
        : secretExfilConfirm
          ? secretExfilConfirm.ruleId
          : refereeTamperMatch
            ? refereeTamperMatch.ruleId
            : headlessGitMatch
              ? `headless_git_write:${headlessGitMatch.kind}`
              : !dangerous && gitPushReleaseMatch
                ? GIT_PUSH_RELEASE_RULE_LABEL
                : undefined;
      const policyRuleLabel = guardHit
        ? guardHit.rule.id
        : secretExfilConfirm
          ? '凭据安全护栏'
          : refereeTamperMatch
            ? 'shadow_evidence_tamper'
            : headlessGitMatch
              ? headlessGitMatch.kind === 'git_push'
                ? '无窗防乱推护栏'
                : '无窗防乱提交护栏'
              : !dangerous && gitPushReleaseMatch
                ? GIT_PUSH_RELEASE_RULE_LABEL
                : undefined;
      if (!isPolicyGate && isAlwaysAllowedInSession(sessionId, normalized)) {
        rememberAllowedToolCall(clip(event?.toolCallId));
        flushSoftSteeringIfReady();
        return undefined;
      }

      const recordGateDecisionHit = async (decision) => {
        if (guardHit) {
          await recordPiPolicyHitBestEffort({
            agent: AGENT_TYPE,
            ...(projectKey !== undefined ? { projectKey } : {}),
            ruleId: guardHit.rule.id,
            ruleKind: 'command_guard',
            decision,
            toolName: toolName ?? 'bash',
            target: normalized,
            ...(guardHit.rule.assetId !== undefined ? { assetId: guardHit.rule.assetId } : {}),
          });
        } else if (secretExfilConfirm) {
          await recordPiPolicyHitBestEffort({
            agent: AGENT_TYPE,
            ...(projectKey !== undefined ? { projectKey } : {}),
            ruleId: secretExfilConfirm.ruleId,
            ruleKind: 'security_guard',
            decision,
            toolName: toolName ?? 'bash',
            target: secretExfilConfirm.targetEncoded,
          });
        }
      };

      const socketPath = resolveSocketPath();
      if (!socketIsOwnedByUser(socketPath)) {
        if (refereeTamperMatch && isHeadless && !guardHit && !secretExfilConfirm) {
          return { block: true, reason: refereeTamperMatch.reason };
        }
        await recordGateDecisionHit('confirm');
        flushSoftSteeringIfReady();
        return undefined;
      }

      const reasonText = guardHit
        ? formatCommandGuardReason(guardHit.rule, 'confirm')
        : secretExfilConfirm
          ? secretExfilConfirm.reason
          : refereeTamperMatch
            ? refereeTamperMatch.reason
            : headlessGitMatch
              ? headlessGitMatch.reason
              : !dangerous && gitPushReleaseMatch
                ? gitPushReleaseMatch.reason
                : 'Vigil 高危拦截（非 Pi 原生弹窗）';
      const policyRuleSource = guardHit
        ? 'command_guard'
        : secretExfilConfirm
          ? 'security_guard'
          : refereeTamperMatch
            ? 'immune_guard'
            : headlessGitMatch
              ? 'headless_git'
              : !dangerous && gitPushReleaseMatch
                ? 'git_push_release'
                : 'dangerous_command';
      const policyRuleOriginScope =
        guardHit && guardHit.rule.originScope !== undefined
          ? guardHit.rule.originScope
          : undefined;
      const extraRequestFields = {
        origin: 'vigil_policy_hook',
        presentationMode: 'policy_gate',
        policyRuleLabel: policyRuleLabel ?? '内置高危命令门禁',
        policyRuleSource,
        ...(policyRuleOriginScope !== undefined ? { policyRuleOriginScope } : {}),
        ...(refereeTamperMatch ? { requiresSafetyCheckpoint: true } : {}),
      };
      const permissionResult = await requestBashPermission(
        event,
        ctx,
        normalized,
        reasonText,
        ruleId,
        extraRequestFields,
        isPolicyGate,
        recordGateDecisionHit,
      );
      if (permissionResult === undefined) {
        flushSoftSteeringIfReady();
      }
      return permissionResult;
    } catch {
      // 任何异常都退让：绝不因为 AgentPulse 而拦住 Pi 的工具调用。
      return undefined;
    }
  });

  safeOn(pi, 'ui_prompt_start', (event, ctx) => {
    const sid = sessionIdOf(ctx);
    const kind = typeof event?.kind === 'string' ? event.kind.trim().toLowerCase() : '';
    const title = typeof event?.title === 'string' ? event.title.trim() : '';
    // 会话空闲时用户手动打开的 TUI 面板（如 /mcp、/model、/settings）不是 Agent 阻塞等待确认；
    // 且无标题的 custom 面板（如 MCP Servers 只带 kind='custom'）不得误报为「等待你确认」。
    if (!activeAgentTurnSessions.has(sid)) return;
    if (kind === 'custom' && title.length === 0) return;
    forwardedUiPromptSessions.add(sid);
    const parts = [];
    if (kind && kind !== 'custom') parts.push(kind);
    if (title) parts.push(title);
    emitBeacon('ui_prompt_start', ctx, {
      promptMessage: clip(parts.join(': ')),
    });
  });

  safeOn(pi, 'ui_prompt_end', (_event, ctx) => {
    const sid = sessionIdOf(ctx);
    if (!forwardedUiPromptSessions.delete(sid)) return;
    emitBeacon('ui_prompt_end', ctx, {});
  });

  safeOn(pi, 'session_before_compact', (event, ctx) => {
    const sid = sessionIdOf(ctx);
    if (autoCompactInFlightSessions.has(sid)) return;
    let usageTokens;
    try {
      usageTokens = toPolicyNonNegativeInt(ctx?.getContextUsage?.()?.tokens);
    } catch {
      usageTokens = undefined;
    }
    const tokensBefore = toPolicyPositiveInt(event?.tokensBefore) ?? usageTokens;
    nativeCompactPendingBySession.set(sid, {
      startedAt: nowMsFn(),
      ...(tokensBefore !== undefined ? { tokensBefore } : {}),
    });
    emitBeacon('compact_start', ctx, {
      stopReason: clip(event?.reason),
      compaction: {
        triggerSource: 'harness_native',
        ...(tokensBefore !== undefined ? { tokensBefore } : {}),
      },
    });
  });

  safeOn(pi, 'session_compact', (event, ctx) => {
    const sid = sessionIdOf(ctx);
    if (autoCompactInFlightSessions.has(sid)) return;
    const pending = nativeCompactPendingBySession.get(sid);
    nativeCompactPendingBySession.delete(sid);
    const finishedAt = nowMsFn();
    const durationMs = pending ? Math.max(0, finishedAt - pending.startedAt) : undefined;
    const tokensBefore =
      toPolicyPositiveInt(event?.compactionEntry?.tokensBefore) ??
      toPolicyPositiveInt(event?.tokensBefore) ??
      pending?.tokensBefore;
    let usage;
    let usageTokensAfter;
    try {
      usage = typeof ctx?.getContextUsage === 'function' ? ctx.getContextUsage() : undefined;
      usageTokensAfter = toPolicyNonNegativeInt(usage?.tokens);
    } catch {
      usage = undefined;
      usageTokensAfter = undefined;
    }
    const tokensAfter =
      toPolicyNonNegativeInt(event?.compactionEntry?.tokensAfter) ?? usageTokensAfter;
    let thresholdTokens;
    try {
      const env = pluginOptions?.env ?? process.env;
      const executionSurface = resolvePiExecutionSurface(ctx, env);
      const policy = readContextPolicySync(autoCompactPolicyOptions);
      const thresholdInfo = resolvePiAutoCompactThreshold({
        ctx,
        usage,
        policy,
        executionSurface,
        env,
      });
      thresholdTokens = thresholdInfo.isManaged ? thresholdInfo.thresholdTokens : undefined;
    } catch {
      thresholdTokens = undefined;
    }
    emitBeacon('compact_end', ctx, {
      compaction: {
        triggerSource: 'harness_native',
        outcome: 'succeeded',
        ...(tokensBefore !== undefined ? { tokensBefore } : {}),
        ...(tokensAfter !== undefined ? { tokensAfter } : {}),
        ...(durationMs !== undefined ? { durationMs } : {}),
        ...(thresholdTokens !== undefined ? { thresholdTokens } : {}),
      },
    });
  });

  safeOn(pi, 'agent_end', (event, ctx) => {
    const sid = sessionIdOf(ctx);
    activeAgentTurnSessions.delete(sid);
    forwardedUiPromptSessions.delete(sid);
    stopSteeringPoller(sid);
    if (event?.aborted !== true) {
      try {
        const cwd = cwdOf(ctx);
        const guardState = readPiWaivedChecklistState(sid, cwd);
        const immuneModes = readPiImmuneRuleModesSync(guardOptions);
        const usedBlocks = piStopAutoBlockCountBySession.get(sid) ?? 0;
        const diskBlockedCount =
          typeof guardState?.stopSoftBlockedCount === 'number'
            ? guardState.stopSoftBlockedCount
            : 0;
        const effectiveBlocks = Math.max(usedBlocks, diskBlockedCount);
        if (effectiveBlocks < MAX_PI_STOP_BLOCKS_PER_WAVE) {
          let blockedFps = piStopBlockedFingerprintsBySession.get(sid);
          if (!blockedFps) {
            blockedFps = new Set();
            piStopBlockedFingerprintsBySession.set(sid, blockedFps);
          }
          for (const dfp of guardState?.stopBlockedFingerprints ?? []) {
            if (typeof dfp === 'string' && dfp.length > 0) blockedFps.add(dfp);
          }

          const stopSections = [];
          const newFps = [];
          let notifyText;

          // 1) Checklist incomplete gate
          const checklist = piChecklistLedgers.get(sid);
          if (checklist && checklist.items.length > 0 && checklist.autoBlockCount < 1) {
            const diskWaivedNorms = new Set();
            for (const diskItem of guardState?.checklistLedger?.items ?? []) {
              if (diskItem?.confirmation === 'waived' && typeof diskItem?.title === 'string') {
                diskWaivedNorms.add(normalizePiChecklistTitle(diskItem.title));
              }
            }
            const diskAutoBlocks =
              typeof guardState?.checklistLedger?.autoBlockCount === 'number'
                ? guardState.checklistLedger.autoBlockCount
                : 0;
            const unresolved = checklist.items.filter(
              (item) =>
                item.status !== 'done' &&
                item.waived !== true &&
                !diskWaivedNorms.has(item.norm),
            );
            const checklistFp = `checklist:${unresolved.map((u) => u.norm).sort().join('|')}`;
            if (
              unresolved.length > 0 &&
              diskAutoBlocks < 1 &&
              !blockedFps.has(checklistFp) &&
              immuneModes.shadow_checklist_incomplete === 'soft_block'
            ) {
              checklist.autoBlockCount += 1;
              const resolvedCount = checklist.items.length - unresolved.length;
              const bullets = unresolved
                .slice(0, 8)
                .map(
                  (item) =>
                    `- [${item.status === 'dropped' ? '已从清单移除' : item.status === 'failed' ? '失败' : item.status === 'skipped' ? '未确认跳过' : '未完成'}] ${item.title}`,
                )
                .join('\n');
              stopSections.push(
                `[Vigil 清单完备性闸门 · shadow_checklist_incomplete] 本波已声明 ${checklist.items.length} 项任务，目前仅结案 ${resolvedCount} 项，仍有 ${unresolved.length} 项未结案：\n${bullets}\n` +
                  '请先补完上述遗漏项并调用 update_steps 更新为 done；若确已取消请向用户明确说明。',
              );
              newFps.push(checklistFp);
              notifyText = `[Vigil] 清单尚有 ${unresolved.length} 项未结案，已自动提示补全`;
            }
          }

          // 2) Evidence tamper gate (from shared guard state)
          if (immuneModes.shadow_evidence_tamper === 'soft_block') {
            const pendingTampers = Array.isArray(guardState?.pendingStopEvidenceTampers)
              ? guardState.pendingStopEvidenceTampers.filter(
                  (v) =>
                    v &&
                    typeof v.fingerprint === 'string' &&
                    typeof v.summary === 'string' &&
                    !blockedFps.has(v.fingerprint),
                )
              : [];
            if (pendingTampers.length > 0) {
              const bullets = pendingTampers
                .slice(0, 5)
                .map((v) => `- ${v.summary}`)
                .join('\n');
              stopSections.push(
                `[Vigil 证据完整性闸门 · shadow_evidence_tamper] 本轮检测到可能削弱测试/验证证据链的改动：\n${bullets}\n` +
                  '请恢复被删减/跳过的断言与校验，或明确说明合理理由后再结束本轮。',
              );
              for (const v of pendingTampers) newFps.push(v.fingerprint);
              notifyText ??= `[Vigil] 检测到 ${pendingTampers.length} 项测试证据削弱，已自动打回`;
            }
          }

          // 3) Code redline stop gate (from shared guard state)
          if (immuneModes.shadow_code_redline_stop === 'soft_block') {
            const pendingRedlines = Array.isArray(guardState?.pendingStopCodeRedlines)
              ? guardState.pendingStopCodeRedlines.filter(
                  (v) =>
                    v &&
                    typeof v.fingerprint === 'string' &&
                    typeof v.summary === 'string' &&
                    !blockedFps.has(v.fingerprint),
                )
              : [];
            if (pendingRedlines.length > 0) {
              const bullets = pendingRedlines
                .slice(0, 5)
                .map((v) => `- ${v.summary}`)
                .join('\n');
              stopSections.push(
                `[Vigil 代码红线停机闸门 · shadow_code_redline_stop] 当前仍有 ${pendingRedlines.length} 项未解决的红色代码规范违规：\n${bullets}\n` +
                  '请先修复上述红线违规后再结束本轮。',
              );
              for (const v of pendingRedlines) newFps.push(v.fingerprint);
              notifyText ??= `[Vigil] 尚有 ${pendingRedlines.length} 项代码红线违规，已自动打回`;
            }
          }

          // 4) Unverified mutation stop gate (from shared guard state)
          if (immuneModes.shadow_unverified_stop === 'soft_block') {
            const mutatedFiles = Array.isArray(guardState?.mutatedFiles)
              ? guardState.mutatedFiles.filter((f) => typeof f === 'string' && f.trim().length > 0)
              : [];
            const verifyCommands = Array.isArray(guardState?.verifyCommands)
              ? guardState.verifyCommands.filter((c) => typeof c === 'string' && c.trim().length > 0)
              : [];
            const hasVerifyCmd = verifyCommands.some((cmd) =>
              /\b(?:test|vitest|jest|pytest|typecheck|tsc|build|check|swift\s+test|cargo\s+test|go\s+test|mvn\s+test|gradle\s+test)\b/iu.test(cmd),
            );
            const unverifiedFp = `unverified:${mutatedFiles.slice().sort().join('|')}`;
            if (mutatedFiles.length > 0 && !hasVerifyCmd && !blockedFps.has(unverifiedFp)) {
              const sampleFiles = mutatedFiles.slice(0, 3).join('、');
              stopSections.push(
                `[Vigil 未验证停机提醒 · shadow_unverified_stop] 你本轮修改了 ${mutatedFiles.length} 个代码文件（${sampleFiles}），尚未运行验证命令。` +
                  '请先执行对应编译/测试命令确认无回归后再结束本轮。',
              );
              newFps.push(unverifiedFp);
              notifyText ??= `[Vigil] 修改了 ${mutatedFiles.length} 个文件尚缺验证，已自动打回`;
            }
          }

          if (stopSections.length > 0) {
            piStopAutoBlockCountBySession.set(sid, effectiveBlocks + 1);
            for (const fp of newFps) blockedFps.add(fp);
            const followUpPrompt = stopSections.join('\n\n');
            sendSoftPiMessage('vigil-checklist-gate', followUpPrompt, {
              deliverAs: 'followUp',
              triggerTurn: true,
            });
            try {
              if (notifyText && typeof ctx?.ui?.notify === 'function') {
                ctx.ui.notify(notifyText, 'warning');
              }
            } catch {
              /* fail-open */
            }
          }
        }
      } catch {
        /* fail-open */
      }
    }
    emitBeacon('agent_settled', ctx, {
      stopReason: event?.aborted === true ? 'aborted' : 'settled',
    });
  });

  safeOn(pi, 'agent_settled', (event, ctx) => {
    const sid = sessionIdOf(ctx);
    activeAgentTurnSessions.delete(sid);
    forwardedUiPromptSessions.delete(sid);
    stopSteeringPoller(sid);
    const pendingCompact = maybeStartPiAutoCompact(event, ctx);
    if (pendingCompact && typeof pendingCompact.then === 'function') {
      return pendingCompact.finally(() => {
        emitBeacon('agent_settled', ctx, {
          stopReason: event?.aborted === true ? 'aborted' : 'settled',
        });
      });
    }
    emitBeacon('agent_settled', ctx, {
      stopReason: event?.aborted === true ? 'aborted' : 'settled',
    });
    return undefined;
  });

  safeOn(pi, 'session_shutdown', (event, ctx) => {
    const sid = sessionIdOf(ctx);
    activeAgentTurnSessions.delete(sid);
    forwardedUiPromptSessions.delete(sid);
    stopSteeringPoller(sid);
    emitBeacon('session_end', ctx, {
      stopReason: clip(event?.reason),
    });
    clearSessionAlwaysAllow(sid);
    sessionSubagentTypes.delete(sid);
    sessionHandbookHinted.delete(sid);
    piLargeReadLedger.delete(sid);
    piErrorLoopState.delete(sid);
    piChecklistLedgers.delete(sid);
    piStopAutoBlockCountBySession.delete(sid);
    piStopBlockedFingerprintsBySession.delete(sid);
    const sidPrefix = `${sid}:`;
    for (const key of piToolUpdateHeartbeatAt.keys()) {
      if (key.startsWith(sidPrefix)) {
        piToolUpdateHeartbeatAt.delete(key);
      }
    }
    autoCompactInFlightSessions.delete(sid);
    nativeCompactPendingBySession.delete(sid);
    autoCompactMemoryStates.delete(sid);
    autoCompactTurnCounts.delete(sid);
    autoCompactPendingTurnBump.delete(sid);
  });
}
