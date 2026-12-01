// @ts-nocheck
/**
 * AgentPulse Beacon —— Pi 心跳 + 阻塞式高危命令确认扩展（零依赖单文件，可直接安装）
 *
 * 安装方式（不需要任何 repo 内文件）：
 *     cp extensions/pi/agent-pulse-beacon.ts ~/.pi/agent/extensions/
 *
 * 设计红线（为什么写得这么"怂"）：
 * 1. 默认只读：普通事件只订阅心跳，不修改 prompt、不改工具入参、不介入 Agent 决策。
 * 2. 唯一例外（v0.9）：高危 bash 命令（rm -rf / sudo / chmod 777 / git push --force /
 *    git reset --hard）会阻塞一次，等灵动岛里的用户许可：
 *    allow → 放行；deny → { block: true, reason }；超时/离线/异常 → 静默放行。
 * 3. 零干扰：Daemon 未运行 / socket 不存在 / 权限不对 / 连接失败，全部静默跳过；
 *    任何异常都在本地 try/catch 内消化，绝不向 Pi 抛出、绝不阻塞对话。
 * 4. 零阻塞：心跳用 unref() + 超时销毁；高危确认超时（60s）后自动退回原生流程。
 * 5. 安全：连接前 lstat 校验 socket 文件归属当前 uid 且不是符号链接，
 *    防止他人放置同名 socket 劫持会话元数据/伪造确认。
 *
 * 协议：
 *     心跳   {"type":"beacon","event":{...BeaconEvent}}\n
 *     确认   {"type":"interaction_request","request":{...}}\n
 *            → 等 {"type":"interaction_result","response":{...}}\n
 */

import { lstatSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { connect } from 'node:net';
import process from 'node:process';

/** 命令/路径摘要截断上限（与 Daemon 侧存档策略一致）。 */
const MAX_SNIPPET_LENGTH = 160;
/** 连接 + 写入的整体超时；到期无条件放弃，不影响 Pi 主流程。 */
const CONNECT_TIMEOUT_MS = 500;
const WINDOWS_PIPE_PREFIX = '\\\\.\\pipe\\';
/** 高危 bash 命令确认的阻塞上限：用户在灵动岛里不表态就静默退回 Pi 原生流程。 */
const PERMISSION_TIMEOUT_MS = 60_000;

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

/** 纯函数：判断 bash 命令是否需要灵动岛里的阻塞式确认。 */
export function isDangerousBashCommand(command) {
  if (typeof command !== 'string') return false;
  const trimmed = command.trim();
  if (trimmed.length === 0) return false;
  return DANGEROUS_PATTERNS.some((pattern) => pattern.test(trimmed));
}

export const AGENT_TYPE = 'pi';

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

// ============================================================================
// Beacon 事件构造与发送
// ============================================================================

/**
 * 构造符合 Daemon `BeaconEvent` 契约的事件对象。
 * undefined 字段由 JSON.stringify 自动丢弃，因此可以放心留空。
 */
export function buildBeaconEvent(kind, ctx, extra) {
  const event = {
    kind,
    agentType: AGENT_TYPE,
    sessionId: sessionIdOf(ctx),
    sessionPath: sessionPathOf(ctx),
    cwd: cwdOf(ctx),
    parentSessionId: parentSessionIdOf(),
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
 * 高危 bash 命令走灵动岛拿许可。
 * 返回 undefined（放行）或 { block: true, reason }；永不抛异常、永不真阻塞 Pi。
 */
async function requestBashPermission(event, ctx, command) {
  const toolCallId = clip(event?.toolCallId);
  const cwd = cwdOf(ctx);
  const toolName = clip(event?.toolName) ?? 'bash';
  const now = Date.now();
  const request = {
    requestId: randomUUID(),
    kind: 'permission',
    agentType: AGENT_TYPE,
    sessionId: sessionIdOf(ctx),
    cwd: typeof cwd === 'string' ? cwd : '',
    projectName: projectNameOf(cwd),
    toolName,
    createdAt: now,
    expiresAt: now + PERMISSION_TIMEOUT_MS,
    command,
    reason: '高危终端命令确认',
  };

  // 让看板/灵动岛先进入「等待用户」状态，用户体验上不是凭空卡住。
  emitBeacon('ui_prompt_start', ctx, {
    toolName,
    toolCallId,
    promptMessage: clip('高危命令确认：' + command),
    ...describeToolArgs(event?.input ?? event?.args),
  });

  const response = await requestInteraction(
    request,
    PERMISSION_TIMEOUT_MS,
    ctx?.signal,
  );

  emitBeacon('ui_prompt_end', ctx, { toolName, toolCallId });

  if (response.action === 'allow') {
    rememberAllowedToolCall(toolCallId);
    return undefined;
  }
  if (response.action === 'deny') {
    const reason =
      typeof response.reason === 'string' && response.reason.trim().length > 0
        ? response.reason
        : '用户在 AgentPulse 灵动岛拒绝了该命令执行';
    return { block: true, reason };
  }
  // fallback_native / 超时 / 离线：静默放行，交给 Pi 原生流程。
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

  safeOn(pi, 'session_start', (event, ctx) => {
    emitBeacon('session_start', ctx, {
      stopReason: clip(event?.reason),
    });
  });

  safeOn(pi, 'before_agent_start', (event, ctx) => {
    emitBeacon('user_prompt_submit', ctx, {
      promptMessage: clip(messageText(event?.prompt ?? event?.message?.content)),
    });
  });

  safeOn(pi, 'tool_execution_start', (event, ctx) => {
    emitBeacon('tool_start', ctx, {
      toolName: clip(event?.toolName),
      toolCallId: clip(event?.toolCallId),
      ...describeToolArgs(event?.args),
    });
  });

  safeOn(pi, 'tool_execution_end', (event, ctx) => {
    emitBeacon('tool_end', ctx, {
      toolName: clip(event?.toolName),
      toolCallId: clip(event?.toolCallId),
      isError: event?.isError === true,
      ...describeToolArgs(event?.args),
    });
  });

  // v0.9 阻塞式确认：只有「高危 bash 命令」才会在此异步等待灵动岛作答。
  // tool_call 在 tool_execution_start 之后触发，tool_start 心跳已照常发出。
  safeOn(pi, 'tool_call', async (event, ctx) => {
    try {
      if (clip(event?.toolName) !== 'bash') return undefined;
      const command = messageText(
        event?.input?.command ?? event?.args?.command ?? event?.command,
      );
      if (typeof command !== 'string') return undefined;
      const normalized = command.trim();
      if (!isDangerousBashCommand(normalized)) {
        // 非高危命令完全同步返回：零延迟、零网络。
        return undefined;
      }
      const socketPath = resolveSocketPath();
      if (!socketIsOwnedByUser(socketPath)) return undefined;
      return await requestBashPermission(event, ctx, normalized);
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
    emitBeacon('session_end', ctx, {
      stopReason: clip(event?.reason),
    });
  });
}
