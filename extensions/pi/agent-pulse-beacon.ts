// @ts-nocheck
// vigil-pi-beacon-version: 2
/**
 * AgentPulse Beacon —— Pi 心跳 + 阻塞式确认与问答扩展（零依赖单文件，可直接安装）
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
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
} from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { connect } from 'node:net';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import process from 'node:process';

export const PI_BEACON_VERSION = 2;

/** 命令/路径摘要截断上限（与 Daemon 侧存档策略一致）。 */
const MAX_SNIPPET_LENGTH = 512;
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
  'multiedit',
  'multi_edit',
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

function readPiGuardConfigBoolFieldSync(fieldName, envKey, defaultValue, options = {}) {
  const env = options?.env ?? process.env;
  const fromEnv = parseGuardEnvToggle(env?.[envKey]);
  if (fromEnv !== undefined) {
    return fromEnv;
  }
  const explicitConfigPath =
    typeof options?.configPath === 'string' && options.configPath.trim().length > 0
      ? options.configPath.trim()
      : typeof env?.VIGIL_GUARD_CONFIG_PATH === 'string' && env.VIGIL_GUARD_CONFIG_PATH.trim().length > 0
        ? env.VIGIL_GUARD_CONFIG_PATH.trim()
        : typeof env?.AGENT_PULSE_GUARD_CONFIG_PATH === 'string' &&
            env.AGENT_PULSE_GUARD_CONFIG_PATH.trim().length > 0
          ? env.AGENT_PULSE_GUARD_CONFIG_PATH.trim()
          : undefined;
  const explicitHomeDir =
    typeof options?.homeDir === 'string' && options.homeDir.trim().length > 0
      ? options.homeDir.trim()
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

export function isPreventRepeatLargeReadEnabledSync(options = {}) {
  return readPiGuardConfigBoolFieldSync(
    'preventRepeatLargeReadEnabled',
    'VIGIL_PREVENT_REPEAT_LARGE_READ',
    true,
    options,
  );
}

export function isPreventRunawayCommandEnabledSync(options = {}) {
  return readPiGuardConfigBoolFieldSync(
    'preventRunawayCommandEnabled',
    'VIGIL_PREVENT_RUNAWAY_COMMAND',
    true,
    options,
  );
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

function parseValidSteeringPayload(raw) {
  const parsed = JSON.parse(raw);
  if (
    !parsed ||
    typeof parsed !== 'object' ||
    Array.isArray(parsed) ||
    typeof parsed.id !== 'string' ||
    parsed.id.length === 0 ||
    (parsed.mode !== 'soft_inject' && parsed.mode !== 'hard_brake') ||
    typeof parsed.message !== 'string' ||
    parsed.message.trim().length === 0 ||
    typeof parsed.createdAt !== 'number' ||
    !Number.isFinite(parsed.createdAt) ||
    typeof parsed.expiresAt !== 'number' ||
    !Number.isFinite(parsed.expiresAt)
  ) {
    return undefined;
  }
  return parsed;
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
  const formattedHookMessage =
    parsed.mode === 'hard_brake'
      ? `【Vigil 人类紧急叫停】请立即停止当前方向的改动，严禁继续执行 git commit / git push！人类指令：${msg}。请先汇报当前进度并等待下一步指示。`
      : `【Vigil 人类实时纠偏】请立刻采纳以下约束并调整当前执行方案：${msg}`;
  return {
    id: parsed.id,
    mode: parsed.mode,
    message: msg,
    createdAt: parsed.createdAt,
    formattedHookMessage,
  };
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
const UNSAFE_VAR_SENTINEL = '__VIGIL_UNSAFE_VAR__';
const NON_RM_DANGEROUS_PATTERNS = [
  /\bsudo\s+/,
  /\bchmod\s+(?:-[A-Za-z-]+\s+)*(?:0?777)\b/,
  /\bchown\s+(?:-[A-Za-z]+\s+)*-[A-Za-z]*R\b/,
  /\bgit\s+push\b[^\n]*?(?:--force(?:-with-lease|-if-includes)?\b|(?:^|\s)-[a-zA-Z]*f[a-zA-Z]*\b)/,
  /\bgit\s+reset\b[^\n]*--hard\b/,
  /\bmkfs(?:\.[A-Za-z0-9]+)?\b/,
  /\bdd\s+[^\n]*\bif=/,
  /\bkill\s+(?:-\S+\s+)*-9\b/,
];
const RECURSIVE_RM_PATTERN = /\brm\s+(?:-[a-zA-Z]*[rR][a-zA-Z]*|--recursive)\b/;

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

  let quote = 'none';
  let escaped = false;

  const flushPiece = () => {
    if (pieceBuf.length > 0) {
      currentPieces.push({ text: pieceBuf, singleQuoted: pieceSingleQuoted });
      pieceBuf = '';
    }
  };

  const flushToken = () => {
    flushPiece();
    if (!inToken) return;
    const plainText = currentPieces.map((p) => p.text).join('');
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
      segments.push({ raw, tokens });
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
      } else if (ch === '`' || (ch === '$' && next === '(')) {
        tokenHasCommandSub = true;
        pieceBuf += ch;
      } else {
        pieceBuf += ch;
      }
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
    if (ch === '(' || ch === ')') {
      return undefined;
    }
    if (ch === '`' || (ch === '$' && next === '(')) {
      inToken = true;
      tokenHasCommandSub = true;
      pieceBuf += ch;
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

    if (ch === '{' && (i === 0 || command[i - 1] !== '$')) {
      const closeBrace = command.indexOf('}', i + 1);
      if (closeBrace > i && command.slice(i + 1, closeBrace).includes(',')) {
        tokenHasUnsafeBrace = true;
      }
    }

    inToken = true;
    pieceSingleQuoted = false;
    pieceBuf += ch;
  }

  if (quote !== 'none' || escaped) {
    return undefined;
  }
  flushSegment(command.length);
  return segments;
}

function expandPiecesForTempCheck(pieces, envVars) {
  let out = '';
  for (const piece of pieces) {
    if (piece.singleQuoted) {
      out += piece.text;
      continue;
    }
    let failed = false;
    const replaced = piece.text.replace(
      /\$\{([A-Za-z_][A-Za-z0-9_]*)(?:%\/)?\}|\$([A-Za-z_][A-Za-z0-9_]*)/g,
      (_match, braced, bare) => {
        const name = braced ?? bare ?? '';
        if (envVars.has(name)) {
          const val = envVars.get(name);
          if (val === UNSAFE_VAR_SENTINEL) {
            failed = true;
            return '';
          }
          return val;
        }
        if (name === 'TMPDIR') {
          return SAFE_TMPDIR_SENTINEL;
        }
        failed = true;
        return '';
      },
    );
    if (failed || replaced.includes('$')) {
      return undefined;
    }
    out += replaced;
  }
  return out;
}

function resolveTempTokenValue(token, envVars) {
  if (token.hasCommandSub || token.hasUnsafeBraceExpansion) {
    return undefined;
  }
  return expandPiecesForTempCheck(token.pieces, envVars);
}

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

  let subPath;
  if (resolved.startsWith(`${SAFE_TMPDIR_SENTINEL}/`)) {
    subPath = resolved.slice(SAFE_TMPDIR_SENTINEL.length + 1);
  } else if (resolved.startsWith('/tmp/')) {
    subPath = resolved.slice('/tmp/'.length);
  } else if (resolved.startsWith('/private/tmp/')) {
    subPath = resolved.slice('/private/tmp/'.length);
  } else {
    return false;
  }

  const trimmedSub = subPath.replace(/\/+$/u, '');
  if (trimmedSub.length === 0) return false;

  const segments = trimmedSub.split('/').filter((segment) => segment.length > 0);
  if (segments.length === 0) return false;
  if (segments.some((segment) => segment === '.' || segment === '..')) return false;
  if (/[*?\[]/.test(segments[0])) return false;
  return true;
}

function parseAssignmentToken(token, envVars) {
  if (token.pieces.length === 0) return undefined;
  const first = token.pieces[0];
  if (first.singleQuoted) return undefined;
  const eqIdx = first.text.indexOf('=');
  if (eqIdx <= 0) return undefined;
  const name = first.text.slice(0, eqIdx);
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/u.test(name)) return undefined;

  if (token.hasCommandSub || token.hasUnsafeBraceExpansion) {
    return { name, value: UNSAFE_VAR_SENTINEL };
  }
  const valuePieces = [{ text: first.text.slice(eqIdx + 1), singleQuoted: false }, ...token.pieces.slice(1)];
  const expanded = expandPiecesForTempCheck(valuePieces, envVars);
  return { name, value: expanded ?? UNSAFE_VAR_SENTINEL };
}

function stripRedirectionTokens(tokens) {
  const out = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (!token.quoted) {
      if (/^(?:\d*(?:>>?|<<?)|&>>?)$/u.test(token.plainText)) {
        i += 1;
        continue;
      }
      if (/^(?:\d*(?:>>?|<<?)|&>>?).+$/u.test(token.plainText)) {
        continue;
      }
    }
    out.push(token);
  }
  return out;
}

const QUOTED_HEREDOC_OP_PATTERN =
  /<<(-?)\s*(?:'([A-Za-z_][A-Za-z0-9_-]*)'|"([A-Za-z_][A-Za-z0-9_-]*)"|\\([A-Za-z_][A-Za-z0-9_-]*))/gu;

function stripSafeQuotedHeredocBodies(command) {
  if (!command.includes('<<')) {
    return command;
  }
  const lines = command.split('\n');
  const kept = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    const pending = [];
    QUOTED_HEREDOC_OP_PATTERN.lastIndex = 0;
    let match;
    while ((match = QUOTED_HEREDOC_OP_PATTERN.exec(line)) !== null) {
      const delim = match[2] ?? match[3] ?? match[4];
      if (delim) {
        pending.push({ stripTabs: match[1] === '-', delim });
      }
    }
    if (pending.length === 0) {
      kept.push(line);
      i += 1;
      continue;
    }
    kept.push(line.replace(QUOTED_HEREDOC_OP_PATTERN, ' '));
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
    }
  }
  return kept.join('\n');
}

export function isSafeTempCleanupCommand(command) {
  if (typeof command !== 'string') return false;
  const trimmed = command.trim();
  if (trimmed.length === 0) return false;
  if (NON_RM_DANGEROUS_PATTERNS.some((pattern) => pattern.test(trimmed))) return false;
  if (!RECURSIVE_RM_PATTERN.test(trimmed)) return false;

  const sanitized = stripSafeQuotedHeredocBodies(trimmed);
  if (sanitized === undefined) return false;
  const segments = splitShellSegments(sanitized);
  if (!segments || segments.length === 0) return false;

  const envVars = new Map();
  let foundRecursiveRm = false;

  for (const segment of segments) {
    const tokens = stripRedirectionTokens(segment.tokens);
    if (tokens.length === 0) continue;

    let idx = 0;
    while (idx < tokens.length) {
      const assignment = parseAssignmentToken(tokens[idx], envVars);
      if (!assignment) break;
      envVars.set(assignment.name, assignment.value);
      idx += 1;
    }
    if (idx >= tokens.length) continue;

    const cmdToken = tokens[idx];
    if (cmdToken.hasCommandSub) return false;
    const cmdName = resolveTempTokenValue(cmdToken, envVars) ?? cmdToken.plainText;
    const cmdBase = cmdName.split('/').pop() ?? cmdName;

    if (cmdBase === 'export') {
      for (let j = idx + 1; j < tokens.length; j += 1) {
        const assignment = parseAssignmentToken(tokens[j], envVars);
        if (assignment) {
          envVars.set(assignment.name, assignment.value);
        } else if (/^[A-Za-z_][A-Za-z0-9_]*$/u.test(tokens[j].plainText)) {
          continue;
        } else {
          return false;
        }
      }
      continue;
    }

    if (cmdBase !== 'rm') {
      if (RECURSIVE_RM_PATTERN.test(segment.raw)) return false;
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

    if (!isRecursive) continue;
    if (targets.length === 0) return false;

    foundRecursiveRm = true;
    for (const target of targets) {
      const resolved = resolveTempTokenValue(target, envVars);
      if (resolved === undefined || !isSafeExpandedTempPath(resolved)) {
        return false;
      }
    }
  }

  return foundRecursiveRm;
}

/**
 * 高危命令模式（与 AGY hook 侧同一套语义）。
 * 刻意避开 `npm test` / `git status` / `hc run` 这类日常命令。
 */
const DANGEROUS_PATTERNS = [
  /\brm\s+(?:-[a-zA-Z]*[rR][a-zA-Z]*|--recursive)\b/,
  /\bsudo\s+/,
  /\bchmod\s+(?:-[A-Za-z-]+\s+)*(?:0?777)\b/,
  /\bgit\s+push\b[^\n]*?(?:--force(?:-with-lease|-if-includes)?\b|(?:^|\s)-[a-zA-Z]*f[a-zA-Z]*\b)/,
  /\bgit\s+reset\b[^\n]*--hard\b/,
];

/** 纯函数：判断 bash 命令是否需要灵动岛里的阻塞式确认（自动豁免安全 /tmp 清理）。 */
export function isDangerousBashCommand(command) {
  if (typeof command !== 'string') return false;
  const trimmed = command.trim();
  if (trimmed.length === 0) return false;
  const scanSurface = buildPiCommandGuardScanSurface(trimmed);
  if (scanSurface.length === 0) return false;
  if (!DANGEROUS_PATTERNS.some((pattern) => pattern.test(scanSurface))) {
    return false;
  }
  if (isSafeTempCleanupCommand(trimmed)) {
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
      const assetId = nonEmptyTrimmed(obj.assetId);
      rules.push({
        id,
        pattern,
        action,
        reason,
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

  const globalRules = readCommandGuardFileSync(globalPath, 'global');
  let privateRules = [];
  let repoRules = [];
  if (trimmedCwd !== undefined) {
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
      const fixHint = nonEmptyTrimmed(obj.fixHint);
      const assetId = nonEmptyTrimmed(obj.assetId);
      rules.push({
        id,
        files,
        ...(exclude.length > 0 ? { exclude } : {}),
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

  const globalRules = readCodeRuleFileSync(globalPath);
  let privateRules = [];
  let repoRules = [];
  if (trimmedCwd !== undefined) {
    const canonicalRoot = resolveCanonicalProjectRootSync(trimmedCwd);
    const slug = computeVigilProjectSlug(canonicalRoot);
    const privatePath = join(resolveVigilRoot(options), 'projects', slug, 'rules.json');
    const repoPath = join(canonicalRoot, '.agentpulse', 'rules.json');
    privateRules = readCodeRuleFileSync(privatePath);
    repoRules = readCodeRuleFileSync(repoPath);
  }

  return mergePiRulesLayers(globalRules, privateRules, repoRules, 'codeRules');
}

/**
 * 检查当前工作区是否存在私密项目手册 `~/.vigil/handbook/projects/<slug>.md` 并生成轻量首轮提示。
 */
export function buildPrivateProjectHandbookHintSync(cwd, options) {
  const trimmedCwd = nonEmptyTrimmed(cwd);
  if (trimmedCwd === undefined) return undefined;
  const slug = computeVigilProjectSlug(trimmedCwd);
  const handbookPath = join(resolveVigilRoot(options), 'handbook', 'projects', `${slug}.md`);
  try {
    const info = statSync(handbookPath);
    if (!info.isFile() || info.size === 0 || info.size > MAX_POLICY_FILE_BYTES) {
      return undefined;
    }
    const content = readFileSync(handbookPath, 'utf8');
    if (content.trim().length === 0) return undefined;
    const matches = content.match(/<!--\s*vigil-rule\b/gu);
    const ruleCount = matches !== null && matches.length > 0 ? matches.length : 1;
    const home = (nonEmptyTrimmed(options?.homeDir) ?? homedir()).replace(/[\\/]+$/u, '');
    const displayPath =
      home.length > 0 && (handbookPath.startsWith(home + '/') || handbookPath.startsWith(home + '\\'))
        ? '~' + handbookPath.slice(home.length)
        : handbookPath;
    return `[Vigil] 本仓库私密手册含 ${ruleCount} 条规则，按需查阅 ${displayPath}。`;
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
  /(^|\s)(--?(?:m|message|grep|title|notes|body|prompt|description|summary|content))(\s+|=)(?:"(?:\\.|[^"\\])*"|'[^']*')/gu;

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
    const executesAsCode = isPiHeredocExecutedAsCode(line.slice(0, heredocMatch.index));
    let endIdx = -1;
    for (let j = i + 1; j < lines.length; j += 1) {
      const candidate = allowTabIndent ? lines[j].replace(/^\t+/u, '') : lines[j];
      if (candidate === delimiter) {
        endIdx = j;
        break;
      }
    }
    if (endIdx < 0 || executesAsCode) {
      outLines.push(line);
      i += 1;
      continue;
    }
    outLines.push(line);
    if (quoteChar !== "'") {
      const bodyText = lines.slice(i + 1, endIdx).join('\n');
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

function extractPiMutatedFiles(toolName, rawInput, cwd) {
  const obj = asPlainObject(rawInput);
  if (!obj) return [];
  const byPath = new Map();
  const record = (rawPath, chunk) => {
    if (typeof rawPath !== 'string' || rawPath.trim().length === 0) return;
    const rel = toPiRelativePolicyPath(rawPath, cwd);
    if (rel.length === 0) return;
    let entry = byPath.get(rel);
    if (!entry) {
      entry = [];
      byPath.set(rel, entry);
    }
    if (typeof chunk === 'string' && chunk.length > 0) {
      entry.push(chunk);
    }
  };

  const pathKeys = ['path', 'file_path', 'filePath', 'target_file', 'TargetFile', 'notebook_path', 'file'];
  const contentKeys = [
    'content',
    'newText',
    'new_string',
    'new_str',
    'replacement',
    'ReplacementContent',
    'new_source',
    'file_text',
  ];
  const pickRaw = (rec, keys) => {
    for (const k of keys) {
      if (typeof rec[k] === 'string' && rec[k].length > 0) return rec[k];
    }
    return undefined;
  };

  const topPath = pickFirstString(obj, pathKeys);
  const directContent = pickRaw(obj, contentKeys);
  if (topPath !== undefined) {
    record(topPath, directContent);
  }

  if (Array.isArray(obj.edits)) {
    for (const item of obj.edits) {
      const editObj = asPlainObject(item);
      if (!editObj) continue;
      record(pickFirstString(editObj, pathKeys) ?? topPath, pickRaw(editObj, contentKeys));
    }
  }

  const patchText = pickRaw(obj, ['input', 'patch', 'diff']);
  if (patchText !== undefined && (toolName === 'apply_patch' || toolName === 'patch_file')) {
    let currentFile = topPath;
    let addedLines = [];
    const flush = () => {
      if (currentFile !== undefined) {
        record(currentFile, addedLines.length > 0 ? addedLines.join('\n') : undefined);
      }
      addedLines = [];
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
        addedLines.push(line.slice(1));
      }
    }
    flush();
  }

  const out = [];
  for (const [filePath, chunks] of byPath.entries()) {
    out.push(chunks.length > 0 ? { path: filePath, content: chunks.join('\n') } : { path: filePath });
  }
  return out;
}

/**
 * 纯函数：评估 `.agentpulse/rules.json` 的 `codeRules`（`protectPath` + `forbidPattern`）。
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
    if (typeof rule.forbidPattern === 'string' && rule.forbidPattern.trim().length > 0) {
      try {
        forbidRegex = new RegExp(rule.forbidPattern, 'u');
      } catch {
        forbidRegex = undefined;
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

      const lines = file.content.split(/\r?\n/u);
      for (let idx = 0; idx < lines.length; idx += 1) {
        const rawLine = lines[idx] ?? '';
        if (ignoreComments && isPiCommentOnlyLine(rawLine)) continue;
        if (forbidRegex.test(rawLine)) {
          const lineNo = idx + 1;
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
      hit?.ruleKind === 'other'
        ? hit.ruleKind
        : 'other';
    const decision =
      hit?.decision === 'deny' || hit?.decision === 'confirm' || hit?.decision === 'allow'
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

const PI_LARGE_READ_MIN_BYTES = 12_288;
const PI_LARGE_READ_WINDOW_MS = 15 * 60_000;
const PI_LARGE_READ_ESCAPE_MS = 60_000;
const PI_MAX_LARGE_READ_ENTRIES = 40;
const PI_ERROR_LOOP_WINDOW_MS = 5 * 60_000;
const PI_ERROR_LOOP_MIN_FAILURES = 2;
const PI_GIANT_CAT_MIN_BYTES = 65_536;
const PI_MAX_TOOL_CALL_COMMANDS = 100;
const PI_LARGE_DIR_NAMES = ['.git', 'node_modules', '.build', 'dist'];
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

function isPiRunawayGrepStage(tokens, cmdIdx) {
  if (cmdIdx >= tokens.length) return false;
  const cmdName = headlessCommandBasename(tokens[cmdIdx].value);
  if (cmdName !== 'grep' && cmdName !== 'egrep' && cmdName !== 'fgrep') return false;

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
        if (val.includes('.git') || val.includes('node_modules')) hasExcludeLargeDir = true;
        continue;
      }
      if (tok === '--exclude-dir') {
        const val = tokens[i + 1]?.value ?? '';
        if (val.includes('.git') || val.includes('node_modules')) hasExcludeLargeDir = true;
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
        if (tok.includes('e') || tok.includes('f')) hasExplicitPatternFlag = true;
        continue;
      }
      if (PI_GREP_VALUE_FLAGS.has(tok)) {
        i += 1;
      }
      continue;
    }
    positionalArgs.push(tok);
  }

  if (!isRecursive || hasExcludeLargeDir) return false;
  const targetArgs = hasExplicitPatternFlag ? positionalArgs : positionalArgs.slice(1);
  if (targetArgs.length === 0) return true;
  return !targetArgs.every((arg) => isPiExplicitSingleFilePath(arg));
}

function isPiRunawayFindStage(tokens, cmdIdx) {
  if (cmdIdx >= tokens.length) return false;
  const cmdName = headlessCommandBasename(tokens[cmdIdx].value);
  if (cmdName !== 'find') return false;

  let hasMaxDepth = false;
  let hasPrune = false;
  let hasExplicitLargeDirExclusion = false;

  for (let i = cmdIdx + 1; i < tokens.length; i += 1) {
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
      const next = tokens[i + 1]?.value;
      const pattern = tokens[i + 2]?.value ?? '';
      if (
        (next === '-path' || next === '-wholename' || next === '-ipath') &&
        (pattern.includes('.git') || pattern.includes('node_modules'))
      ) {
        hasExplicitLargeDirExclusion = true;
        break;
      }
    }
  }
  return !hasMaxDepth && !hasPrune && !hasExplicitLargeDirExclusion;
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

export function analyzePiRunawayBashCommand(command, cwd) {
  if (typeof command !== 'string' || command.trim().length === 0) return undefined;
  const cleanCwd = nonEmptyTrimmed(cwd);
  let hasLargeDirs = true;
  if (cleanCwd !== undefined) {
    try {
      hasLargeDirs = PI_LARGE_DIR_NAMES.some((dir) => existsSync(join(cleanCwd, dir)));
    } catch {
      hasLargeDirs = true;
    }
  }

  const segments = splitPiShellSegments(command);
  for (const segment of segments) {
    const stages = splitPiPipelineStages(segment);
    for (const stage of stages) {
      const tokens = tokenizePiStage(stage);
      const cmdIdx = unwrapPiCommandIndex(tokens);
      if (isPiRunawayGrepStage(tokens, cmdIdx)) {
        return {
          ruleId: 'efficiency_runaway_search',
          reason:
            '【防浪费护栏】检测到未排除大目录的递归 grep（容易扫描 .git / node_modules 卡住数分钟）。请改用 rg（自动跳过忽略目录），或补充 --exclude-dir=.git --exclude-dir=node_modules --exclude-dir=.build --exclude-dir=dist 后再执行。',
          targetEncoded: `grep|${clipPiTarget(stage)}`,
        };
      }
      if (hasLargeDirs && isPiRunawayFindStage(tokens, cmdIdx)) {
        return {
          ruleId: 'efficiency_runaway_search',
          reason:
            "【防浪费护栏】检测到未限制深度的全目录 find（容易扫进 .git / node_modules 导致卡顿）。请改用 rg --files，或加上 -maxdepth 3 及 -not -path '*/.git/*' -not -path '*/node_modules/*' 后再执行。",
          targetEncoded: `find|${clipPiTarget(stage)}`,
        };
      }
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
    await onPolicyDecision?.('allow');
    return undefined;
  }
  if (response.action === 'allow') {
    rememberAllowedToolCall(toolCallId);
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
// Pi 扩展入口：只注册监听，不注册工具、不改任何 Pi 行为
// ============================================================================

export default function agentPulseBeacon(pi, pluginOptions = {}) {
  if (!pi || typeof pi.on !== 'function') return;
  const guardOptions = {
    ...(nonEmptyTrimmed(pluginOptions?.homeDir) ? { homeDir: pluginOptions.homeDir.trim() } : {}),
    ...(nonEmptyTrimmed(pluginOptions?.guardConfigPath)
      ? { configPath: pluginOptions.guardConfigPath.trim() }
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
      return sendSoftPiMessage('vigil-headless-steering', consumed.formattedHookMessage, {
        deliverAs: 'steer',
      });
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

  safeOn(pi, 'tool_execution_end', async (event, ctx) => {
    const toolName = clip(event?.toolName);
    const lowerTool = toolName?.toLowerCase();
    if (lowerTool === UPDATE_STEPS_TOOL_NAME) return;
    const toolCallId = clip(event?.toolCallId);
    const isError = event?.isError === true;
    const sid = sessionIdOf(ctx);
    const bashCommand =
      lowerTool === 'bash'
        ? (messageText(event?.args?.command ?? event?.input?.command ?? event?.command) ??
          (toolCallId ? piToolCallCommands.get(toolCallId) : undefined))
        : undefined;
    if (toolCallId) {
      piToolCallCommands.delete(toolCallId);
    }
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
    if (typeof pi.sendMessage === 'function' && isError) {
      try {
        const hint = await sendBeaconWithHint(
          buildBeaconEvent('tool_end', ctx, {
            toolName,
            toolCallId,
            isError: true,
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
          sendSoftPiMessage('vigil-headless-steering', consumed.formattedHookMessage, {
            deliverAs: 'steer',
          });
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
        const codeRules = loadRepoCodeRulesSync(cwd);
        if (codeRules.length > 0) {
          const mutatedFiles = extractPiMutatedFiles(lowerTool, input, cwd);
          if (mutatedFiles.length > 0) {
            const violations = evaluatePiCodeRules(mutatedFiles, codeRules);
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
          }
        }
        if (isPreventRunawayCommandEnabledSync(guardOptions)) {
          recordPiErrorLoopOutcome(sessionId, 'file_mutation', undefined, nowMsFn());
        }
        flushSoftSteeringIfReady();
        return undefined;
      }

      if (lowerTool === 'read') {
        if (isPreventRepeatLargeReadEnabledSync(guardOptions)) {
          const input = event?.input ?? event?.args ?? event?.arguments;
          const repeatDecision = evaluatePiRepeatLargeRead(sessionId, input, cwd, nowMsFn());
          if (repeatDecision !== undefined) {
            await recordPiPolicyHitBestEffort({
              agent: AGENT_TYPE,
              ...(projectKey !== undefined ? { projectKey } : {}),
              ruleId: repeatDecision.ruleId,
              ruleKind: 'efficiency_guard',
              decision: 'deny',
              toolName: lowerTool,
              target: repeatDecision.targetEncoded,
            });
            return { block: true, reason: repeatDecision.reason };
          }
        }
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

      const rules = loadRepoCommandGuardsSync(cwd);
      const guardHit = evaluatePiCommandGuards(normalized, rules);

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

      const dangerous =
        isDangerousCommandGuardEnabledSync() && isDangerousBashCommand(normalized);
      const headlessGitMatch =
        !guardHit && isHeadless && isHeadlessGitGuardEnabledSync()
          ? matchHeadlessGitWriteGuard(normalized)
          : undefined;
      if (!guardHit && !dangerous && !headlessGitMatch) {
        if (isPreventRunawayCommandEnabledSync(guardOptions)) {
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
        // 非高危且未命中门禁时完全同步返回：零延迟、零网络。
        flushSoftSteeringIfReady();
        return undefined;
      }

      const isPolicyGate = Boolean(guardHit || headlessGitMatch);
      const ruleId = guardHit
        ? guardHit.rule.id
        : headlessGitMatch
          ? `headless_git_write:${headlessGitMatch.kind}`
          : undefined;
      const policyRuleLabel = guardHit
        ? guardHit.rule.id
        : headlessGitMatch
          ? headlessGitMatch.kind === 'git_push'
            ? '无窗防乱推护栏'
            : '无窗防乱提交护栏'
          : undefined;
      if (!isPolicyGate && isAlwaysAllowedInSession(sessionId, normalized)) {
        rememberAllowedToolCall(clip(event?.toolCallId));
        flushSoftSteeringIfReady();
        return undefined;
      }

      const recordCommandGuardHit = async (decision) => {
        if (!guardHit) return;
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
      };

      const socketPath = resolveSocketPath();
      if (!socketIsOwnedByUser(socketPath)) {
        await recordCommandGuardHit('confirm');
        flushSoftSteeringIfReady();
        return undefined;
      }

      const reasonText = guardHit
        ? formatCommandGuardReason(guardHit.rule, 'confirm')
        : headlessGitMatch
          ? headlessGitMatch.reason
          : 'Vigil 高危拦截（非 Pi 原生弹窗）';
      const extraRequestFields = {
        origin: 'vigil_policy_hook',
        presentationMode: 'policy_gate',
        policyRuleLabel: policyRuleLabel ?? '内置高危命令门禁',
      };
      const permissionResult = await requestBashPermission(
        event,
        ctx,
        normalized,
        reasonText,
        ruleId,
        extraRequestFields,
        isPolicyGate,
        recordCommandGuardHit,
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
    const parts = [];
    if (typeof event?.kind === 'string') parts.push(event.kind);
    if (typeof event?.title === 'string') parts.push(event.title);
    emitBeacon('ui_prompt_start', ctx, {
      promptMessage: clip(parts.join(': ')),
    });
  });

  safeOn(pi, 'ui_prompt_end', (_event, ctx) => {
    emitBeacon('ui_prompt_end', ctx, {});
  });

  safeOn(pi, 'session_before_compact', (event, ctx) => {
    emitBeacon('compact_start', ctx, {
      stopReason: clip(event?.reason),
    });
  });

  safeOn(pi, 'session_compact', (_event, ctx) => {
    emitBeacon('compact_end', ctx, {});
  });

  safeOn(pi, 'agent_end', (event, ctx) => {
    stopSteeringPoller(sessionIdOf(ctx));
    emitBeacon('agent_settled', ctx, {
      stopReason: event?.aborted === true ? 'aborted' : 'settled',
    });
  });

  safeOn(pi, 'agent_settled', (event, ctx) => {
    stopSteeringPoller(sessionIdOf(ctx));
    emitBeacon('agent_settled', ctx, {
      stopReason: event?.aborted === true ? 'aborted' : 'settled',
    });
  });

  safeOn(pi, 'session_shutdown', (event, ctx) => {
    const sid = sessionIdOf(ctx);
    stopSteeringPoller(sid);
    emitBeacon('session_end', ctx, {
      stopReason: clip(event?.reason),
    });
    clearSessionAlwaysAllow(sid);
    sessionSubagentTypes.delete(sid);
    sessionHandbookHinted.delete(sid);
    piLargeReadLedger.delete(sid);
    piErrorLoopState.delete(sid);
  });
}
