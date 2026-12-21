import { execFile } from 'node:child_process';
import { basename } from 'node:path';
import { homedir } from 'node:os';
import { promisify } from 'node:util';

import { isHeadlessOrchestratedWorkdir } from '../../domain/headless-control.js';
import { isMulticaHeadlessWorkdir } from '../../adapters/multica/provider.js';
import { isUserAway } from '../../domain/remote-notify.js';
import type {
  ClientFocusState,
  InteractionRequest,
  TerminalRoutingHint,
} from '../../ports/index.js';
import { isDesktopGuiBundleId } from '../terminal-env.js';
import { nonEmpty } from './session-helpers.js';

const execFileAsync = promisify(execFile);

/** 终端面板焦点探针默认超时（毫秒，< 250ms）：超时或异常一律 Fail-Open 返回 false。 */
const PROBE_TIMEOUT_MS = 200;

/** 同一宿主家族关键词（用于不同版本号/渠道 Bundle ID 的容错匹配）。 */
const HOST_FAMILY_KEYWORDS = [
  'ghostty',
  'iterm',
  'wezterm',
  'kitty',
  'cmux',
  'alacritty',
  'apple.terminal',
  'warp',
  'vscode',
  'cursor',
  'zed',
  'trae',
  'qoder',
  'opencode',
  'antigravity',
] as const;

export interface ForegroundDeferralDecision {
  readonly defer: boolean;
  readonly reason: string;
}

export interface ActiveSessionRef {
  readonly sessionId: string;
  readonly agentType: string;
  readonly parentSessionId?: string;
  readonly terminal?: TerminalRoutingHint;
  readonly isActive: boolean;
}

export interface PaneFocusProber {
  isTmuxPaneFocused?(paneId: string): Promise<boolean>;
  isWezTermPaneFocused?(paneId: string): Promise<boolean>;
  isITermSessionFocused?(sessionId: string): Promise<boolean>;
  isZellijPaneFocused?(paneId: string): Promise<boolean>;
  isKittyWindowFocused?(windowId: string): Promise<boolean>;
  isTerminalAppTabFocused?(tty: string): Promise<boolean>;
  isGhosttyTabFocused?(hint: {
    readonly cwd: string;
    readonly agentType: string;
  }): Promise<boolean>;
  isCmuxSurfaceFocused?(surfaceId: string): Promise<boolean>;
}

function parseZellijPaneId(raw: string): number | undefined {
  const trimmed = raw.trim();
  if (/^\d+$/u.test(trimmed)) {
    return Number(trimmed);
  }
  if (trimmed.startsWith('terminal_')) {
    const rest = trimmed.slice('terminal_'.length);
    if (/^\d+$/u.test(rest)) {
      return Number(rest);
    }
  }
  return undefined;
}

function normalizeTtyPath(raw: string): string {
  const trimmed = raw.trim();
  return trimmed.startsWith('/') ? trimmed : `/dev/${trimmed}`;
}

function escapeAppleScriptString(raw: string): string {
  return raw.replace(/\\/gu, '\\\\').replace(/"/gu, '\\"');
}

/**
 * 创建默认的终端面板焦点探针（tmux / WezTerm / iTerm2 / Zellij / kitty / Terminal.app / Ghostty）：
 * 所有探测均限制 200ms (< 250ms) 超时，任何异常或超时均 Fail-Open 返回 `false`。
 */
export function createDefaultPaneFocusProber(): PaneFocusProber {
  return {
    async isTmuxPaneFocused(paneId: string): Promise<boolean> {
      const targetId = nonEmpty(paneId);
      if (targetId === undefined) return false;
      try {
        const { stdout } = await execFileAsync(
          'tmux',
          ['list-panes', '-a', '-F', '#{pane_id}\t#{pane_active}\t#{window_active}\t#{session_attached}'],
          { timeout: PROBE_TIMEOUT_MS },
        );
        for (const line of stdout.split(/\r?\n/u)) {
          if (line.length === 0) continue;
          const [id, paneActive, windowActive, sessionAttached] = line.split('\t');
          if (
            id === targetId &&
            paneActive === '1' &&
            windowActive === '1' &&
            Number(sessionAttached) > 0
          ) {
            return true;
          }
        }
        return false;
      } catch {
        return false;
      }
    },

    async isWezTermPaneFocused(paneId: string): Promise<boolean> {
      const targetId = nonEmpty(paneId);
      if (targetId === undefined) return false;
      try {
        const { stdout } = await execFileAsync(
          'wezterm',
          ['cli', 'list', '--format', 'json'],
          { timeout: PROBE_TIMEOUT_MS },
        );
        const parsed: unknown = JSON.parse(stdout);
        if (!Array.isArray(parsed)) return false;
        return parsed.some((item) => {
          if (item === null || typeof item !== 'object') return false;
          const record = item as Record<string, unknown>;
          return String(record.pane_id) === String(targetId) && record.is_active === true;
        });
      } catch {
        return false;
      }
    },

    async isITermSessionFocused(sessionId: string): Promise<boolean> {
      const targetId = nonEmpty(sessionId);
      if (targetId === undefined || process.platform !== 'darwin') return false;
      try {
        const { stdout } = await execFileAsync(
          'osascript',
          ['-e', 'tell application "iTerm2" to get unique id of current session of current tab of current window'],
          { timeout: PROBE_TIMEOUT_MS },
        );
        const out = stdout.trim();
        if (out.length === 0) return false;
        return (
          out === targetId ||
          targetId.endsWith(`:${out}`) ||
          out.endsWith(`:${targetId}`)
        );
      } catch {
        return false;
      }
    },

    async isZellijPaneFocused(paneId: string): Promise<boolean> {
      const targetId = nonEmpty(paneId);
      if (targetId === undefined) return false;
      const numericId = parseZellijPaneId(targetId);
      if (numericId === undefined) return false;
      try {
        const { stdout } = await execFileAsync(
          'zellij',
          ['action', 'list-panes', '--json', '--tab'],
          { timeout: PROBE_TIMEOUT_MS },
        );
        const parsed: unknown = JSON.parse(stdout);
        const panes: unknown[] = Array.isArray(parsed)
          ? parsed
          : parsed !== null && typeof parsed === 'object'
            ? Object.values(parsed as Record<string, unknown>).flatMap((v) =>
                Array.isArray(v) ? v : [],
              )
            : [];
        for (const item of panes) {
          if (item === null || typeof item !== 'object') continue;
          const record = item as Record<string, unknown>;
          if (record.id !== numericId) continue;
          if (typeof record.is_focused === 'boolean') return record.is_focused;
          if (typeof record.is_active === 'boolean') return record.is_active;
          return false;
        }
        return false;
      } catch {
        return false;
      }
    },

    async isKittyWindowFocused(windowId: string): Promise<boolean> {
      const targetId = nonEmpty(windowId);
      if (targetId === undefined) return false;
      try {
        const { stdout } = await execFileAsync(
          'kitten',
          ['@', 'ls'],
          { timeout: PROBE_TIMEOUT_MS },
        );
        const parsed: unknown = JSON.parse(stdout);
        if (!Array.isArray(parsed)) return false;
        for (const osWin of parsed) {
          if (osWin === null || typeof osWin !== 'object') continue;
          const osWinRec = osWin as Record<string, unknown>;
          if (osWinRec.is_focused !== true || !Array.isArray(osWinRec.tabs)) continue;
          for (const tab of osWinRec.tabs) {
            if (tab === null || typeof tab !== 'object') continue;
            const tabRec = tab as Record<string, unknown>;
            if (tabRec.is_focused !== true || !Array.isArray(tabRec.windows)) continue;
            for (const win of tabRec.windows) {
              if (win === null || typeof win !== 'object') continue;
              const winRec = win as Record<string, unknown>;
              if (winRec.is_focused === true && String(winRec.id) === targetId) {
                return true;
              }
            }
          }
        }
        return false;
      } catch {
        return false;
      }
    },

    async isTerminalAppTabFocused(tty: string): Promise<boolean> {
      const targetTty = nonEmpty(tty);
      if (targetTty === undefined || process.platform !== 'darwin') return false;
      const normalizedTarget = normalizeTtyPath(targetTty);
      try {
        const { stdout } = await execFileAsync(
          'osascript',
          ['-e', 'tell application "Terminal" to get tty of selected tab of front window'],
          { timeout: PROBE_TIMEOUT_MS },
        );
        const out = stdout.trim();
        if (out.length === 0) return false;
        return normalizeTtyPath(out) === normalizedTarget;
      } catch {
        return false;
      }
    },

    async isGhosttyTabFocused(hint: { readonly cwd: string; readonly agentType: string }): Promise<boolean> {
      const cwd = nonEmpty(hint.cwd);
      if (cwd === undefined || process.platform !== 'darwin') return false;
      try {
        const script =
          'tell application "System Events" to tell process "Ghostty" to get name of front window';
        const { stdout } = await execFileAsync(
          'osascript',
          ['-e', script],
          { timeout: PROBE_TIMEOUT_MS },
        );
        const title = stdout.trim().toLowerCase();
        if (title.length === 0) return false;
        const dirName = basename(cwd).toLowerCase();
        const home = homedir();
        const tildeCwd =
          cwd === home ? '~' : cwd.startsWith(`${home}/`) ? `~${cwd.slice(home.length)}` : '';
        return (
          (dirName.length > 0 && title.includes(dirName)) ||
          title.includes(cwd.toLowerCase()) ||
          (tildeCwd.length > 0 && title.includes(tildeCwd.toLowerCase()))
        );
      } catch {
        return false;
      }
    },

    async isCmuxSurfaceFocused(surfaceId: string): Promise<boolean> {
      const targetId = nonEmpty(surfaceId);
      if (targetId === undefined) return false;
      try {
        const { stdout } = await execFileAsync(
          'cmux',
          ['identify', '--json'],
          { timeout: PROBE_TIMEOUT_MS },
        );
        const parsed: unknown = JSON.parse(stdout);
        if (parsed === null || typeof parsed !== 'object') return false;
        const record = parsed as Record<string, unknown>;
        const focused = record.focused as Record<string, unknown> | undefined;
        const activeSurface =
          nonEmpty(typeof record.surface_id === 'string' ? record.surface_id : undefined) ??
          nonEmpty(typeof focused?.surface_id === 'string' ? focused.surface_id : undefined);
        return activeSurface !== undefined && activeSurface === targetId;
      } catch {
        return false;
      }
    },
  };
}

function hasTerminalWindowHint(terminal: TerminalRoutingHint | undefined): boolean {
  if (terminal === undefined) return false;
  return (
    nonEmpty(terminal.termProgram) !== undefined ||
    nonEmpty(terminal.termBundleId) !== undefined ||
    nonEmpty(terminal.tty) !== undefined ||
    nonEmpty(terminal.tmuxPane) !== undefined ||
    nonEmpty(terminal.tmuxClientTty) !== undefined ||
    nonEmpty(terminal.weztermPane) !== undefined ||
    nonEmpty(terminal.itermSessionId) !== undefined ||
    nonEmpty(terminal.kittyWindowId) !== undefined ||
    nonEmpty(terminal.zellijPaneId) !== undefined ||
    nonEmpty(terminal.cmuxSurfaceId) !== undefined
  );
}

function hasTerminalHint(terminal: TerminalRoutingHint | undefined): boolean {
  if (terminal === undefined) return false;
  return (
    hasTerminalWindowHint(terminal) ||
    (terminal.hostPid !== undefined && Number.isFinite(terminal.hostPid))
  );
}

function hasMultiplexerHint(terminal: TerminalRoutingHint | undefined): boolean {
  if (terminal === undefined) return false;
  return (
    nonEmpty(terminal.tmuxPane) !== undefined ||
    nonEmpty(terminal.weztermPane) !== undefined ||
    nonEmpty(terminal.itermSessionId) !== undefined ||
    nonEmpty(terminal.kittyWindowId) !== undefined ||
    nonEmpty(terminal.zellijPaneId) !== undefined ||
    nonEmpty(terminal.cmuxSurfaceId) !== undefined
  );
}

function matchesTermProgram(
  termProgram: string,
  frontBundle: string,
  frontApp: string,
): boolean {
  switch (termProgram) {
    case 'ghostty':
      return frontBundle.includes('ghostty') || frontApp.includes('ghostty');
    case 'iterm.app':
    case 'iterm':
    case 'iterm2':
      return frontBundle.includes('iterm') || frontApp.includes('iterm');
    case 'wezterm':
      return frontBundle.includes('wezterm') || frontApp.includes('wezterm');
    case 'kitty':
      return frontBundle.includes('kitty') || frontApp.includes('kitty');
    case 'cmux':
      return frontBundle.includes('cmux') || frontApp.includes('cmux');
    case 'alacritty':
      return frontBundle.includes('alacritty') || frontApp.includes('alacritty');
    case 'apple_terminal':
      if (frontBundle.length > 0) {
        return frontBundle.includes('apple.terminal');
      }
      return (
        frontApp === 'terminal' ||
        frontApp === 'terminal.app' ||
        frontApp === 'apple_terminal'
      );
    case 'warpterminal':
    case 'warp':
      return frontBundle.includes('warp') || frontApp.includes('warp');
    case 'vscode':
      return (
        frontBundle.includes('vscode') ||
        frontApp.includes('vscode') ||
        frontApp.includes('visual studio code') ||
        frontApp === 'code' ||
        frontBundle.endsWith('.code')
      );
    case 'cursor':
      return frontBundle.includes('cursor') || frontApp.includes('cursor');
    case 'zed':
      return frontBundle.includes('zed') || frontApp === 'zed';
    case 'trae':
      return frontBundle.includes('trae') || frontApp.includes('trae');
    case 'qoder':
      return frontBundle.includes('qoder') || frontApp.includes('qoder');
    case 'opencode':
      return frontBundle.includes('opencode') || frontApp.includes('opencode');
    case 'antigravity':
      return frontBundle.includes('antigravity') || frontApp.includes('antigravity');
    default:
      return (
        (frontBundle.length > 0 && frontBundle.includes(termProgram)) ||
        (frontApp.length > 0 && frontApp.includes(termProgram))
      );
  }
}

/**
 * 判断交互请求关联的终端是否正是当前前台 App（Fail-Open：信息不足返回 false）。
 */
export function matchesTerminalFrontmost(
  terminal: TerminalRoutingHint | undefined,
  focus: ClientFocusState,
): boolean {
  if (terminal === undefined) return false;

  const frontBundle = nonEmpty(focus.frontmostBundleId)?.toLowerCase() ?? '';
  const frontApp = nonEmpty(focus.frontmostAppName)?.toLowerCase() ?? '';
  if (frontBundle.length === 0 && frontApp.length === 0) return false;

  const termBundle = nonEmpty(terminal.termBundleId)?.toLowerCase();
  if (termBundle !== undefined) {
    if (frontBundle.length > 0) {
      if (termBundle === frontBundle) return true;
      for (const keyword of HOST_FAMILY_KEYWORDS) {
        if (termBundle.includes(keyword) && frontBundle.includes(keyword)) {
          return true;
        }
      }
      return false;
    }
    // 仅有 frontmostAppName 时，退回用宿主关键词比对
    for (const keyword of HOST_FAMILY_KEYWORDS) {
      const appKeyword = keyword === 'apple.terminal' ? 'terminal' : keyword;
      if (termBundle.includes(keyword) && frontApp.includes(appKeyword)) {
        if (appKeyword === 'terminal' && (frontApp.includes('warp') || frontApp.includes('iterm'))) {
          continue;
        }
        return true;
      }
    }
  }

  const termProgram = nonEmpty(terminal.termProgram)?.toLowerCase();
  if (termProgram !== undefined) {
    return matchesTermProgram(termProgram, frontBundle, frontApp);
  }

  return false;
}

function isTerminalAppHost(terminal: TerminalRoutingHint | undefined, focus: ClientFocusState): boolean {
  const termBundle = nonEmpty(terminal?.termBundleId)?.toLowerCase() ?? '';
  const termProgram = nonEmpty(terminal?.termProgram)?.toLowerCase() ?? '';
  const frontBundle = nonEmpty(focus.frontmostBundleId)?.toLowerCase() ?? '';
  if (termBundle.includes('apple.terminal') || frontBundle.includes('apple.terminal')) {
    return true;
  }
  return termBundle.length === 0 && termProgram === 'apple_terminal';
}

function isGhosttyHost(terminal: TerminalRoutingHint | undefined, focus: ClientFocusState): boolean {
  const termBundle = nonEmpty(terminal?.termBundleId)?.toLowerCase() ?? '';
  const termProgram = nonEmpty(terminal?.termProgram)?.toLowerCase() ?? '';
  const frontBundle = nonEmpty(focus.frontmostBundleId)?.toLowerCase() ?? '';
  const frontApp = nonEmpty(focus.frontmostAppName)?.toLowerCase() ?? '';
  return (
    termBundle.includes('ghostty') ||
    termProgram === 'ghostty' ||
    frontBundle.includes('ghostty') ||
    frontApp.includes('ghostty')
  );
}

function buildParentBySessionId(
  activeSessions: readonly ActiveSessionRef[],
): ReadonlyMap<string, string> {
  const parentBySessionId = new Map<string, string>();
  for (const session of activeSessions) {
    const sid = nonEmpty(session.sessionId);
    const pid = nonEmpty(session.parentSessionId);
    if (sid !== undefined && pid !== undefined && sid !== pid) {
      parentBySessionId.set(sid, pid);
    }
  }
  return parentBySessionId;
}

function isSessionOrAncestorMounted(
  sessionId: string,
  mountedSet: ReadonlySet<string>,
  parentBySessionId: ReadonlyMap<string, string>,
  agentId?: string,
): boolean {
  const startIds = [nonEmpty(sessionId), nonEmpty(agentId)].filter(
    (id): id is string => id !== undefined,
  );
  for (const startId of startIds) {
    let current: string | undefined = startId;
    const visited = new Set<string>();
    for (let depth = 0; depth <= 6 && current !== undefined; depth += 1) {
      if (mountedSet.has(current)) {
        return true;
      }
      if (visited.has(current)) {
        break;
      }
      visited.add(current);
      current = parentBySessionId.get(current);
    }
  }
  return false;
}

function countDistinctActiveMainSessions(
  activeSessions: readonly ActiveSessionRef[],
  requestSessionId: string,
  predicate: (session: ActiveSessionRef) => boolean,
): number {
  const ids = new Set<string>();
  const activeMainIds = new Set<string>();
  const parentBySessionId = buildParentBySessionId(activeSessions);

  for (const session of activeSessions) {
    if (!session.isActive) continue;
    if (nonEmpty(session.parentSessionId) !== undefined) continue;
    if (predicate(session)) {
      ids.add(session.sessionId);
      activeMainIds.add(session.sessionId);
    }
  }

  // 仅当请求者没有活跃的根主会话祖先时，才将其自身计入去重主会话集合
  if (!isSessionOrAncestorMounted(requestSessionId, activeMainIds, parentBySessionId)) {
    ids.add(requestSessionId);
  }
  return ids.size;
}

async function safeProbe<T>(
  fn: ((arg: T) => Promise<boolean>) | undefined,
  arg: T,
): Promise<boolean> {
  if (fn === undefined) return false;
  try {
    return (await fn(arg)) === true;
  } catch {
    return false;
  }
}

/**
 * 全宿主 Panel 级前台退让引擎：
 * 双重证实（App 前台 + 具体 Panel/Pane 正面证实），任意环节无法确认一律 Fail-Open 到灵动岛，绝不漏弹窗。
 */
export async function evaluateForegroundDeferral(
  request: InteractionRequest,
  focus: ClientFocusState | undefined,
  activeSessions: readonly ActiveSessionRef[],
  prober?: PaneFocusProber,
): Promise<ForegroundDeferralDecision> {
  if (focus === undefined) {
    return { defer: false, reason: 'no_focus_state' };
  }

  const mode = focus.deferralMode ?? 'all';
  if (mode === 'off') {
    return { defer: false, reason: 'deferral_off' };
  }

  if (isUserAway(focus, Date.now())) {
    return { defer: false, reason: 'user_away' };
  }

  if (
    isHeadlessOrchestratedWorkdir(request.cwd) ||
    (process.env['VIGIL_DISABLE_MULTICA_ADAPTER'] !== '1' && isMulticaHeadlessWorkdir(request.cwd))
  ) {
    return { defer: false, reason: 'headless_orchestrated_workdir' };
  }

  const agent = request.agentType.trim().toLowerCase();

  // Antigravity 在 fallback_native 时会返回 `{ decision: 'ask' }` 由原生面板接管询问；
  // 其他宿主（如 Pi）fallback_native 会静默放行，因此非 AGY 宿主的策略门禁绝不退让。
  if (
    agent !== 'antigravity' &&
    (request.origin === 'vigil_policy_hook' ||
      request.presentationMode === 'policy_gate' ||
      (request.reason !== undefined &&
        /【(?:仓库|全局|项目)(?:门禁|红线)/u.test(request.reason)))
  ) {
    return { defer: false, reason: 'explicit_policy_guard' };
  }

  const frontBundle = nonEmpty(focus.frontmostBundleId)?.toLowerCase() ?? '';
  const frontApp = nonEmpty(focus.frontmostAppName)?.toLowerCase() ?? '';
  if (frontBundle.length === 0 && frontApp.length === 0) {
    return { defer: false, reason: 'unknown_frontmost' };
  }

  const hasTermWindowHint = hasTerminalWindowHint(request.terminal);
  const termBundleIsDesktopGui = isDesktopGuiBundleId(request.terminal?.termBundleId);
  const hasTty = nonEmpty(request.terminal?.tty) !== undefined;
  const hasMux = hasMultiplexerHint(request.terminal);

  // 1. Antigravity GUI 宿主
  if (agent === 'antigravity') {
    const isAntigravityFrontmost =
      frontBundle.includes('antigravity') || frontApp.includes('antigravity');
    if (!isAntigravityFrontmost) {
      return { defer: false, reason: 'antigravity_not_frontmost' };
    }

    const mounted = focus.mountedAntigravitySessionIds;
    if (mounted !== undefined && mounted.length > 0) {
      const mountedSet = new Set(mounted);
      const parentBySessionId = buildParentBySessionId(activeSessions);
      if (
        isSessionOrAncestorMounted(
          request.sessionId,
          mountedSet,
          parentBySessionId,
          request.agentId,
        )
      ) {
        return { defer: true, reason: 'antigravity_mounted_panel' };
      }
      return { defer: false, reason: 'antigravity_other_panel' };
    }

    const count = countDistinctActiveMainSessions(
      activeSessions,
      request.sessionId,
      (session) => session.agentType.trim().toLowerCase() === 'antigravity',
    );
    return count <= 1
      ? { defer: true, reason: 'antigravity_single_active_session' }
      : { defer: false, reason: 'antigravity_unverified_multi_session' };
  }

  // 2. WorkBuddy 桌面 GUI 宿主（含从终端拉起继承 TERM_PROGRAM / hostPid 的情形）
  const isWorkbuddyFrontmost =
    frontBundle.includes('workbuddy') ||
    frontBundle.includes('codebuddy') ||
    frontApp.includes('workbuddy') ||
    frontApp.includes('codebuddy');
  if (
    agent === 'workbuddy' &&
    (isWorkbuddyFrontmost || termBundleIsDesktopGui || !hasTermWindowHint || (!hasTty && !hasMux))
  ) {
    if (!isWorkbuddyFrontmost) {
      return { defer: false, reason: 'workbuddy_not_frontmost' };
    }
    const count = countDistinctActiveMainSessions(
      activeSessions,
      request.sessionId,
      (session) => session.agentType.trim().toLowerCase() === 'workbuddy',
    );
    return count <= 1
      ? { defer: true, reason: 'workbuddy_gui_single_session' }
      : { defer: false, reason: 'workbuddy_gui_multi_session' };
  }

  // 3. Codex 桌面 GUI 宿主（含从终端拉起继承 TERM_PROGRAM / hostPid 的情形）
  const isCodexFrontmost = frontBundle === 'com.openai.codex' || frontApp === 'codex';
  if (
    agent === 'codex' &&
    (termBundleIsDesktopGui || !hasTermWindowHint || (isCodexFrontmost && !hasTty && !hasMux))
  ) {
    if (!isCodexFrontmost) {
      return { defer: false, reason: 'codex_not_frontmost' };
    }
    const count = countDistinctActiveMainSessions(
      activeSessions,
      request.sessionId,
      (session) => session.agentType.trim().toLowerCase() === 'codex',
    );
    return count <= 1
      ? { defer: true, reason: 'codex_gui_single_session' }
      : { defer: false, reason: 'codex_gui_multi_session' };
  }

  // 4. TUI 宿主路径（pi / claude-code / 带终端信息的 codex 或 workbuddy）
  if (mode === 'gui_only') {
    return { defer: false, reason: 'gui_only_mode' };
  }

  if (!matchesTerminalFrontmost(request.terminal, focus)) {
    return { defer: false, reason: 'terminal_not_frontmost' };
  }

  const zellijPaneId = nonEmpty(request.terminal?.zellijPaneId);
  if (zellijPaneId !== undefined) {
    const focused = await safeProbe(prober?.isZellijPaneFocused, zellijPaneId);
    return focused
      ? { defer: true, reason: 'zellij_pane_focused' }
      : { defer: false, reason: 'zellij_pane_not_focused' };
  }

  const tmuxPane = nonEmpty(request.terminal?.tmuxPane);
  if (tmuxPane !== undefined) {
    const focused = await safeProbe(prober?.isTmuxPaneFocused, tmuxPane);
    return focused
      ? { defer: true, reason: 'tmux_pane_focused' }
      : { defer: false, reason: 'tmux_pane_not_focused' };
  }

  const weztermPane = nonEmpty(request.terminal?.weztermPane);
  if (weztermPane !== undefined) {
    const focused = await safeProbe(prober?.isWezTermPaneFocused, weztermPane);
    return focused
      ? { defer: true, reason: 'wezterm_pane_focused' }
      : { defer: false, reason: 'wezterm_pane_not_focused' };
  }

  const itermSessionId = nonEmpty(request.terminal?.itermSessionId);
  if (itermSessionId !== undefined) {
    const focused = await safeProbe(prober?.isITermSessionFocused, itermSessionId);
    return focused
      ? { defer: true, reason: 'iterm_session_focused' }
      : { defer: false, reason: 'iterm_session_not_focused' };
  }

  const kittyWindowId = nonEmpty(request.terminal?.kittyWindowId);
  if (kittyWindowId !== undefined) {
    const focused = await safeProbe(prober?.isKittyWindowFocused, kittyWindowId);
    return focused
      ? { defer: true, reason: 'kitty_window_focused' }
      : { defer: false, reason: 'kitty_window_not_focused' };
  }

  const cmuxSurfaceId = nonEmpty(request.terminal?.cmuxSurfaceId);
  if (cmuxSurfaceId !== undefined && prober?.isCmuxSurfaceFocused !== undefined) {
    const focused = await safeProbe(prober.isCmuxSurfaceFocused, cmuxSurfaceId);
    return focused
      ? { defer: true, reason: 'cmux_surface_focused' }
      : { defer: false, reason: 'cmux_surface_not_focused' };
  }

  if (isTerminalAppHost(request.terminal, focus)) {
    const effectiveTty = nonEmpty(request.terminal?.tmuxClientTty) ?? nonEmpty(request.terminal?.tty);
    if (effectiveTty !== undefined && prober?.isTerminalAppTabFocused !== undefined) {
      const focused = await safeProbe(prober.isTerminalAppTabFocused, effectiveTty);
      return focused
        ? { defer: true, reason: 'terminal_app_tab_focused' }
        : { defer: false, reason: 'terminal_app_tab_not_focused' };
    }
  }

  if (isGhosttyHost(request.terminal, focus)) {
    const cwd = nonEmpty(request.cwd);
    if (cwd !== undefined && prober?.isGhosttyTabFocused !== undefined) {
      const focused = await safeProbe(prober.isGhosttyTabFocused, {
        cwd,
        agentType: request.agentType,
      });
      return focused
        ? { defer: true, reason: 'ghostty_tab_focused' }
        : { defer: false, reason: 'ghostty_tab_not_focused' };
    }
  }

  // 无多路复用器（裸 Ghostty / Terminal.app / cmux 等）：仅当同终端下活跃主会话 <= 1 时退让
  const sameTerminalCount = countDistinctActiveMainSessions(
    activeSessions,
    request.sessionId,
    (session) =>
      matchesTerminalFrontmost(session.terminal, focus) ||
      (!hasTerminalHint(session.terminal) && session.agentType.trim().toLowerCase() === agent),
  );

  return sameTerminalCount <= 1
    ? { defer: true, reason: 'terminal_single_active_session' }
    : { defer: false, reason: 'terminal_multi_tab_unverified' };
}

export { escapeAppleScriptString };
