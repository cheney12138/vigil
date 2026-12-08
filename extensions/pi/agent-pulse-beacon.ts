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

import { lstatSync, readFileSync, realpathSync, statSync, unlinkSync } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { connect } from 'node:net';
import { homedir } from 'node:os';
import { basename, isAbsolute, join, relative, resolve } from 'node:path';
import process from 'node:process';

export const PI_BEACON_VERSION = 2;

/** 命令/路径摘要截断上限（与 Daemon 侧存档策略一致）。 */
const MAX_SNIPPET_LENGTH = 512;
/** 连接 + 写入的整体超时；到期无条件放弃，不影响 Pi 主流程。 */
const CONNECT_TIMEOUT_MS = 500;
const WINDOWS_PIPE_PREFIX = '\\\\.\\pipe\\';
/** 高危 bash 命令确认的阻塞上限：用户在灵动岛里不表态就静默退回 Pi 原生流程。 */
const PERMISSION_TIMEOUT_MS = 60_000;
/** ask 问答阻塞等待上限（10 分钟，与 Daemon DEFAULT_INTERACTION_TTL_MS 对齐）。 */
const QUESTION_TIMEOUT_MS = 600_000;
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
        reason: '无窗托管会话触发 git push，已转灵动岛人工确认（拒绝理由将直接回注模型纠偏）',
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
        reason: '无窗托管会话触发 git commit，已转灵动岛人工确认（拒绝理由将直接回注模型纠偏）',
      }
    : undefined;
}

function normalizeHeadlessCwdKey(cwd) {
  const normalized = cwd.replace(/\\/gu, '/').trim();
  if (normalized.length <= 1) return normalized;
  return normalized.replace(/\/+$/u, '');
}

export function consumeHeadlessSteeringSync(cwd, sessionId, options = {}) {
  try {
    if (typeof cwd !== 'string' || cwd.trim().length === 0) {
      return undefined;
    }
    const steeringDir =
      options?.steeringDir ?? join(options?.homeDir ?? homedir(), '.agentpulse', 'steering');
    const hash = createHash('sha256')
      .update(normalizeHeadlessCwdKey(cwd))
      .digest('hex')
      .slice(0, 16);
    const filePath = join(steeringDir, `${hash}.json`);
    const raw = readFileSync(filePath, 'utf8');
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
    const nowMs = options?.nowMs ?? Date.now();
    if (parsed.expiresAt <= nowMs) {
      try {
        unlinkSync(filePath);
      } catch {
        /* 忽略过期清理异常 */
      }
      return undefined;
    }
    const storedSid =
      typeof parsed.sessionId === 'string' && parsed.sessionId.trim().length > 0
        ? parsed.sessionId.trim()
        : undefined;
    const callerSid =
      typeof sessionId === 'string' && sessionId.trim().length > 0 ? sessionId.trim() : undefined;
    if (
      storedSid !== undefined &&
      callerSid !== undefined &&
      callerSid !== 'unknown' &&
      storedSid !== callerSid
    ) {
      return undefined;
    }

    unlinkSync(filePath);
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
  } catch {
    return undefined;
  }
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
  if (!DANGEROUS_PATTERNS.some((pattern) => pattern.test(trimmed))) {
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

export function computeVigilProjectSlug(repoRoot) {
  let canonical;
  try {
    canonical = realpathSync(repoRoot);
  } catch {
    canonical = resolve(repoRoot);
  }
  canonical = canonical.replace(/[\\/]+$/u, '') || canonical;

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
      rules.push({
        id,
        pattern,
        action,
        reason,
        enabled: obj.enabled !== false,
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

/**
 * 轻量读取 3 层合并的 `commandGuards`（纯 node:fs，零外部依赖）。
 * 优先级（后层按 `id` 覆盖前层）：
 *   1. Global (`~/.agentpulse/rules.json`)
 *   2. Private Project (`~/.vigil/projects/<slug>/rules.json`)
 *   3. Repo (`<cwd>/.agentpulse/rules.json`)
 * 文件不存在、体积超限、JSON 损坏或正则非法均静默忽略。
 */
export function loadRepoCommandGuardsSync(cwd, options) {
  const home = nonEmptyTrimmed(options?.homeDir) ?? homedir();
  const globalPath = nonEmptyTrimmed(options?.globalPolicyPath) ?? join(home, '.agentpulse', 'rules.json');
  const trimmedCwd = nonEmptyTrimmed(cwd);

  const layers = [readCommandGuardFileSync(globalPath, 'global')];
  if (trimmedCwd !== undefined) {
    const slug = computeVigilProjectSlug(trimmedCwd);
    const privatePath = join(resolveVigilRoot(options), 'projects', slug, 'rules.json');
    const repoPath = join(trimmedCwd, '.agentpulse', 'rules.json');
    layers.push(readCommandGuardFileSync(privatePath, 'private_project'));
    layers.push(readCommandGuardFileSync(repoPath, 'repo'));
  }

  const byId = new Map();
  for (const rules of layers) {
    for (const rule of rules) {
      byId.set(rule.id, rule);
    }
  }
  return [...byId.values()].filter((rule) => rule.enabled !== false);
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
 * 优先级：Global (~/.agentpulse/rules.json) -> Private Project (~/.vigil/projects/<slug>/rules.json) -> Repo (<cwd>/.agentpulse/rules.json)
 */
export function loadRepoCodeRulesSync(cwd, options) {
  const home = nonEmptyTrimmed(options?.homeDir) ?? homedir();
  const globalPath = nonEmptyTrimmed(options?.globalPolicyPath) ?? join(home, '.agentpulse', 'rules.json');
  const trimmedCwd = nonEmptyTrimmed(cwd);

  const layers = [readCodeRuleFileSync(globalPath)];
  if (trimmedCwd !== undefined) {
    const slug = computeVigilProjectSlug(trimmedCwd);
    const privatePath = join(resolveVigilRoot(options), 'projects', slug, 'rules.json');
    const repoPath = join(trimmedCwd, '.agentpulse', 'rules.json');
    layers.push(readCodeRuleFileSync(privatePath));
    layers.push(readCodeRuleFileSync(repoPath));
  }

  const byId = new Map();
  for (const rules of layers) {
    for (const rule of rules) {
      byId.set(rule.id, rule);
    }
  }
  return [...byId.values()].filter((rule) => rule.enabled !== false);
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

/**
 * 纯函数：评估 `.agentpulse/rules.json` 的 `commandGuards`。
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
    const matched = regex.exec(trimmed);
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

function captureTerminalHint() {
  try {
    const env = process.env ?? {};
    const out = {};
    if (typeof env.TERM_PROGRAM === 'string' && env.TERM_PROGRAM.trim()) {
      out.termProgram = env.TERM_PROGRAM.trim();
    }
    if (typeof env.__CFBundleIdentifier === 'string' && env.__CFBundleIdentifier.trim()) {
      out.termBundleId = env.__CFBundleIdentifier.trim();
    }
    if (typeof env.TMUX_PANE === 'string' && env.TMUX_PANE.trim()) {
      out.tmuxPane = env.TMUX_PANE.trim();
    }
    if (typeof env.ITERM_SESSION_ID === 'string' && env.ITERM_SESSION_ID.trim()) {
      const raw = env.ITERM_SESSION_ID.trim();
      const colon = raw.indexOf(':');
      out.itermSessionId = colon >= 0 ? raw.slice(colon + 1) : raw;
    }
    if (typeof env.WEZTERM_PANE === 'string' && env.WEZTERM_PANE.trim()) {
      out.weztermPane = env.WEZTERM_PANE.trim();
    }
    if (typeof env.KITTY_WINDOW_ID === 'string' && env.KITTY_WINDOW_ID.trim()) {
      out.kittyWindowId = env.KITTY_WINDOW_ID.trim();
    }
    if (typeof env.ZELLIJ_PANE_ID === 'string' && env.ZELLIJ_PANE_ID.trim()) {
      out.zellijPaneId = env.ZELLIJ_PANE_ID.trim();
    }
    if (typeof env.CMUX_SURFACE_ID === 'string' && env.CMUX_SURFACE_ID.trim()) {
      out.cmuxSurfaceId = env.CMUX_SURFACE_ID.trim();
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

// ============================================================================
// 阻塞式交互：高危 bash 命令 → 灵动岛确认（v0.9）
// ============================================================================

function projectNameOf(cwd) {
  if (typeof cwd !== 'string') return 'unknown';
  const segments = cwd.split(/[\\/]+/).filter((segment) => segment.length > 0);
  return segments.length === 0 ? 'unknown' : segments[segments.length - 1];
}

/**
 * 发一次阻塞式 interaction_request，等带相同 requestId 的 interaction_result。
 * 任何异常路径（socket 不存在 / 非本人 socket / 连接失败 / 超时 / 中止 / EOF）
 * 一律 resolve 成 fallback_native —— 调用方据此静默退回 Pi 原生流程。
 */
export function requestInteraction(request, timeoutMs, signal) {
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
    const timer = setTimeout(() => finish(fallback), Math.max(1, timeoutMs));
    timer.unref?.();

    function onAbort() {
      finish(fallback);
    }

    function finish(response) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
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
    expiresAt: now + PERMISSION_TIMEOUT_MS,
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
      PERMISSION_TIMEOUT_MS,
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
    return undefined;
  }
  if (response.action === 'allow') {
    rememberAllowedToolCall(toolCallId);
    return undefined;
  }
  if (response.action === 'deny') {
    const reason =
      typeof response.reason === 'string' && response.reason.trim().length > 0
        ? response.reason
        : '用户在 Vigil 灵动岛拒绝了该命令执行';
    return { block: true, reason };
  }
  // fallback_native / 超时 / 离线：静默放行，交给 Pi 原生流程。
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
    expiresAt: now + QUESTION_TIMEOUT_MS,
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
      QUESTION_TIMEOUT_MS,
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

export default function agentPulseBeacon(pi) {
  if (!pi || typeof pi.on !== 'function') return;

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

  safeOn(pi, 'tool_execution_start', (event, ctx) => {
    if (clip(event?.toolName)?.toLowerCase() === UPDATE_STEPS_TOOL_NAME) return;
    emitBeacon('tool_start', ctx, {
      toolName: clip(event?.toolName),
      toolCallId: clip(event?.toolCallId),
      ...describeToolArgs(event?.args),
    });
  });

  safeOn(pi, 'tool_execution_end', (event, ctx) => {
    if (clip(event?.toolName)?.toLowerCase() === UPDATE_STEPS_TOOL_NAME) return;
    emitBeacon('tool_end', ctx, {
      toolName: clip(event?.toolName),
      toolCallId: clip(event?.toolCallId),
      isError: event?.isError === true,
      ...describeToolArgs(event?.args),
    });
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
      const isHeadless = isHeadlessOrchestratedCwd(cwd);
      if (isHeadless) {
        const steeringDirective = consumeHeadlessSteeringSync(cwd, sessionId);
        if (steeringDirective) {
          return { block: true, reason: steeringDirective.formattedHookMessage };
        }
      }

      if (ASK_TOOL_NAMES.has(lowerTool)) {
        const input = event?.input ?? event?.args ?? event?.arguments;
        const questions = parsePiAskQuestions(input);
        if (questions.length === 0) return undefined;
        const socketPath = resolveSocketPath();
        if (!socketIsOwnedByUser(socketPath)) return undefined;
        return await requestAskAnswer(event, ctx, questions);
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
              const reason = redViolations
                .map(
                  (v) =>
                    `[Vigil 物理红线拦截] ${v.reason}（规则 ${v.ruleId} · 文件 ${v.filePath}）。${v.fixPrompt}`,
                )
                .join('\n');
              return { block: true, reason };
            }
          }
        }
        return undefined;
      }

      if (lowerTool !== 'bash') return undefined;
      const command = messageText(
        event?.input?.command ?? event?.args?.command ?? event?.command,
      );
      if (typeof command !== 'string') return undefined;
      const normalized = command.trim();
      if (normalized.length === 0) return undefined;

      const rules = loadRepoCommandGuardsSync(cwd);
      const guardHit = evaluatePiCommandGuards(normalized, rules);

      if (guardHit && guardHit.rule.action === 'deny') {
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
        // 非高危且未命中门禁时完全同步返回：零延迟、零网络。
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
        return undefined;
      }

      const socketPath = resolveSocketPath();
      if (!socketIsOwnedByUser(socketPath)) return undefined;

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
      return await requestBashPermission(
        event,
        ctx,
        normalized,
        reasonText,
        ruleId,
        extraRequestFields,
        isPolicyGate,
      );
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
    emitBeacon('agent_settled', ctx, {
      stopReason: event?.aborted === true ? 'aborted' : 'settled',
    });
  });

  safeOn(pi, 'agent_settled', (event, ctx) => {
    emitBeacon('agent_settled', ctx, {
      stopReason: event?.aborted === true ? 'aborted' : 'settled',
    });
  });

  safeOn(pi, 'session_shutdown', (event, ctx) => {
    const sid = sessionIdOf(ctx);
    emitBeacon('session_end', ctx, {
      stopReason: clip(event?.reason),
    });
    clearSessionAlwaysAllow(sid);
    sessionSubagentTypes.delete(sid);
    sessionHandbookHinted.delete(sid);
  });
}
