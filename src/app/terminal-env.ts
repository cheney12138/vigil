import { execFileSync } from 'node:child_process';

import type { TerminalRoutingHint } from '../ports/index.js';

const SUBPROCESS_TIMEOUT_MS = 80;
const MAX_PPID_CLIMB_HOPS = 4;

/** 已知桌面 GUI 客户端 Bundle ID（不应将继承的外层终端环境误判为 TUI 宿主）。 */
export const DESKTOP_GUI_BUNDLE_IDS: ReadonlySet<string> = new Set([
  'com.workbuddy.workbuddy',
  'com.tencent.workbuddy.mac',
  'com.tencent.codebuddy',
  'com.tencent.codebuddy.cn',
  'com.openai.codex',
  'com.google.antigravity',
  'com.anthropic.claudefordesktop',
  'com.xiaomi.mimo.desktop',
  'com.xiaomi.mimo.desktop-ai',
  'ai.opencode.desktop',
  'com.stepfun.app',
  'com.factory.app',
  'com.alipay.dtcoder.ide',
]);

export function isDesktopGuiBundleId(bundleId: string | undefined): boolean {
  if (typeof bundleId !== 'string') return false;
  const normalized = bundleId.trim().toLowerCase();
  if (normalized.length === 0) return false;
  if (DESKTOP_GUI_BUNDLE_IDS.has(normalized)) return true;
  return (
    normalized.includes('workbuddy') ||
    normalized.includes('codebuddy') ||
    normalized.includes('antigravity')
  );
}

function nonEmptyEnv(env: NodeJS.ProcessEnv, key: string): string | undefined {
  const raw = env[key];
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function normalizeTty(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined;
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

function extractItermSessionId(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined;
  const colonIdx = raw.indexOf(':');
  if (colonIdx >= 0 && colonIdx + 1 < raw.length) {
    const guid = raw.slice(colonIdx + 1).trim();
    if (guid.length > 0) return guid;
  }
  return raw;
}

function normalizeZellijPaneId(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed.startsWith('plugin_')) {
    return undefined;
  }
  return trimmed;
}

function inferTermProgramFromEnv(env: NodeJS.ProcessEnv): string | undefined {
  if (nonEmptyEnv(env, 'CMUX_SURFACE_ID') !== undefined || nonEmptyEnv(env, 'CMUX_WORKSPACE_ID') !== undefined) {
    return 'cmux';
  }
  if (nonEmptyEnv(env, 'KITTY_WINDOW_ID') !== undefined) {
    return 'kitty';
  }
  if (nonEmptyEnv(env, 'WEZTERM_PANE') !== undefined) {
    return 'WezTerm';
  }
  if (nonEmptyEnv(env, 'ITERM_SESSION_ID') !== undefined) {
    return 'iTerm.app';
  }
  const term = nonEmptyEnv(env, 'TERM')?.toLowerCase();
  if (term === 'xterm-ghostty') {
    return 'ghostty';
  }
  if (term === 'xterm-kitty') {
    return 'kitty';
  }
  return undefined;
}

export function parsePsPpidTtyOutput(raw: string): { ppid?: number; tty?: string } {
  const firstLine = raw
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .find((line) => line.length > 0);
  if (firstLine === undefined) return {};

  const parts = firstLine.split(/\s+/u);
  const ppidRaw = parts[0];
  if (ppidRaw === undefined || !/^\d+$/u.test(ppidRaw)) {
    return {};
  }

  const parsedPpid = Number(ppidRaw);
  const ppid = Number.isSafeInteger(parsedPpid) ? parsedPpid : undefined;
  const tty = normalizeTty(parts[1]);

  return {
    ...(ppid === undefined ? {} : { ppid }),
    ...(tty === undefined ? {} : { tty }),
  };
}

function detectTtyFromPpid(ppid: number): string | undefined {
  let currentPid = ppid;
  const visited = new Set<number>();

  for (let hop = 0; hop < MAX_PPID_CLIMB_HOPS; hop += 1) {
    if (!Number.isInteger(currentPid) || currentPid <= 1 || visited.has(currentPid)) {
      return undefined;
    }
    visited.add(currentPid);

    try {
      const out = execFileSync('ps', ['-o', 'ppid=,tty=', '-p', String(currentPid)], {
        encoding: 'utf8',
        timeout: SUBPROCESS_TIMEOUT_MS,
        stdio: ['ignore', 'pipe', 'ignore'],
      });
      const parsed = parsePsPpidTtyOutput(out);
      if (parsed.tty !== undefined) {
        return parsed.tty;
      }
      if (parsed.ppid === undefined || parsed.ppid <= 1 || visited.has(parsed.ppid)) {
        return undefined;
      }
      currentPid = parsed.ppid;
    } catch {
      return undefined;
    }
  }
  return undefined;
}

function detectTmuxClientTty(tmuxPane: string, env: NodeJS.ProcessEnv): string | undefined {
  try {
    const tmuxEnv = nonEmptyEnv(env, 'TMUX');
    const out = execFileSync(
      'tmux',
      ['display-message', '-p', '-t', tmuxPane, '-F', '#{client_tty}'],
      {
        encoding: 'utf8',
        timeout: SUBPROCESS_TIMEOUT_MS,
        stdio: ['ignore', 'pipe', 'ignore'],
        ...(tmuxEnv === undefined ? {} : { env: { ...process.env, TMUX: tmuxEnv } }),
      },
    );
    return normalizeTty(out);
  } catch {
    return undefined;
  }
}

export interface CaptureTerminalRoutingOptions {
  readonly ppid?: number;
  readonly skipSubprocess?: boolean;
  /** 可选宿主来源标识（如 'workbuddy'）：桌面 GUI 宿主且无真实 TTY 时避免误贴外层终端环境。 */
  readonly hostSource?: string;
}

/**
 * Best-effort, fast (<80ms) capture of terminal routing hints from hook process
 * environment and parent process TTY, so the Notch UI can jump back to the exact
 * terminal tab/pane where the hook fired.
 *
 * 注记：`TerminalRoutingHint`（`src/ports/live.ts`）暂未声明 `tmuxSocket` 字段，
 * 因此 `$TMUX` 仅用于探测 `tmuxClientTty`，不向返回对象附加未声明字段。
 */
export function captureTerminalRoutingHint(
  env: NodeJS.ProcessEnv = process.env,
  options: CaptureTerminalRoutingOptions = {},
): TerminalRoutingHint | undefined {
  const termBundleId = nonEmptyEnv(env, '__CFBundleIdentifier');
  const rawPpid = options.ppid ?? process.ppid;
  const hostPid =
    typeof rawPpid === 'number' && Number.isFinite(rawPpid) && rawPpid > 0 ? rawPpid : undefined;

  // 若 __CFBundleIdentifier 明确指向桌面 GUI 宿主（如 WorkBuddy.app / Codex.app），
  // 继承自外层终端的 TERM_PROGRAM / tmux / iTerm / Zellij 变量一律不透传，防止错贴路由。
  if (isDesktopGuiBundleId(termBundleId)) {
    return {
      ...(termBundleId === undefined ? {} : { termBundleId }),
      ...(hostPid === undefined ? {} : { hostPid }),
    };
  }

  const skipSubprocess = options.skipSubprocess === true;
  const tty =
    normalizeTty(nonEmptyEnv(env, 'SSH_TTY') ?? nonEmptyEnv(env, 'TTY')) ??
    (skipSubprocess || hostPid === undefined ? undefined : detectTtyFromPpid(hostPid));

  // 当调用方声明为 WorkBuddy 宿主且无真实 TTY（如从终端直接拉起 .app 二进制），剥离继承的外层终端 env。
  if (options.hostSource?.trim().toLowerCase() === 'workbuddy' && tty === undefined) {
    return hostPid === undefined ? undefined : { hostPid };
  }

  const termProgram = nonEmptyEnv(env, 'TERM_PROGRAM') ?? inferTermProgramFromEnv(env);
  const itermSessionId = extractItermSessionId(nonEmptyEnv(env, 'ITERM_SESSION_ID'));
  const weztermPane = nonEmptyEnv(env, 'WEZTERM_PANE');
  const kittyWindowId = nonEmptyEnv(env, 'KITTY_WINDOW_ID');
  const zellijPaneId = normalizeZellijPaneId(nonEmptyEnv(env, 'ZELLIJ_PANE_ID'));
  const cmuxSurfaceId = nonEmptyEnv(env, 'CMUX_SURFACE_ID');
  const tmuxPane = nonEmptyEnv(env, 'TMUX_PANE');
  const tmuxClientTty =
    tmuxPane !== undefined && !skipSubprocess ? detectTmuxClientTty(tmuxPane, env) : undefined;

  const hasAny =
    termProgram !== undefined ||
    termBundleId !== undefined ||
    tty !== undefined ||
    tmuxPane !== undefined ||
    tmuxClientTty !== undefined ||
    itermSessionId !== undefined ||
    weztermPane !== undefined ||
    kittyWindowId !== undefined ||
    zellijPaneId !== undefined ||
    cmuxSurfaceId !== undefined ||
    hostPid !== undefined;

  if (!hasAny) {
    return undefined;
  }

  return {
    ...(termProgram === undefined ? {} : { termProgram }),
    ...(termBundleId === undefined ? {} : { termBundleId }),
    ...(tty === undefined ? {} : { tty }),
    ...(tmuxPane === undefined ? {} : { tmuxPane }),
    ...(tmuxClientTty === undefined ? {} : { tmuxClientTty }),
    ...(itermSessionId === undefined ? {} : { itermSessionId }),
    ...(weztermPane === undefined ? {} : { weztermPane }),
    ...(kittyWindowId === undefined ? {} : { kittyWindowId }),
    ...(zellijPaneId === undefined ? {} : { zellijPaneId }),
    ...(cmuxSurfaceId === undefined ? {} : { cmuxSurfaceId }),
    ...(hostPid === undefined ? {} : { hostPid }),
  };
}
