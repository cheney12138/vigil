import { describe, expect, it, vi } from 'vitest';

import {
  createDefaultPaneFocusProber,
  evaluateForegroundDeferral,
  matchesTerminalFrontmost,
  type ActiveSessionRef,
  type PaneFocusProber,
} from '../src/app/daemon/foreground-deferral.js';
import { InteractionBroker } from '../src/app/daemon/interaction-broker.js';
import type { SessionRecord } from '../src/app/daemon/session-helpers.js';
import { SessionEngine } from '../src/domain/index.js';
import type {
  ClientFocusState,
  InteractionRequest,
  IpcServerMessage,
  TerminalRoutingHint,
} from '../src/ports/index.js';

const NOW = 1_735_000_000_000;

function makeRequest(overrides: Partial<InteractionRequest> = {}): InteractionRequest {
  return {
    requestId: 'req-1',
    kind: 'permission',
    agentType: 'pi',
    sessionId: 'sess-1',
    cwd: '/tmp/workspace',
    projectName: 'workspace',
    toolName: 'bash',
    command: 'ls -la',
    createdAt: NOW,
    expiresAt: NOW + 60_000,
    ...overrides,
  };
}

function makeSessionRef(overrides: Partial<ActiveSessionRef> = {}): ActiveSessionRef {
  return {
    sessionId: 'sess-1',
    agentType: 'pi',
    isActive: true,
    ...overrides,
  };
}

function makeMockSessionRecord(overrides: Partial<SessionRecord> = {}): SessionRecord {
  return {
    key: 'pi:sess-1',
    sessionId: 'sess-1',
    aliases: new Set(['sess-1']),
    agentType: 'pi',
    cwd: '/tmp/workspace',
    projectName: 'workspace',
    isActive: true,
    lastActivityAt: NOW,
    liveState: 'thinking',
    activeToolFromFacts: false,
    pendingToolCalls: new Map(),
    beaconDriven: true,
    engine: new SessionEngine(),
    facts: [],
    diagnosedEpisodes: new Set(),
    diagnosedTurnSignatures: new Set(),
    autoDiagnosedAlertKeys: new Set(),
    previewedRunningTurns: new Set(),
    inFlightEpisodes: new Set(),
    l2Issued: 0,
    draining: false,
    ...overrides,
  };
}

describe('foreground-deferral engine', () => {
  it('1. Antigravity 前台且 mountedAntigravitySessionIds 包含当前 sessionId 时退让', async () => {
    const req = makeRequest({ agentType: 'antigravity', sessionId: 'conv-abc' });
    const focus: ClientFocusState = {
      frontmostBundleId: 'com.google.antigravity',
      frontmostAppName: 'Antigravity',
      mountedAntigravitySessionIds: ['conv-xyz', 'conv-abc'],
    };

    const decision = await evaluateForegroundDeferral(req, focus, [
      makeSessionRef({ sessionId: 'conv-abc', agentType: 'antigravity' }),
      makeSessionRef({ sessionId: 'conv-xyz', agentType: 'antigravity' }),
    ]);

    expect(decision).toEqual({ defer: true, reason: 'antigravity_mounted_panel' });
  });

  it('2. Antigravity 前台但用户停在别的 Panel（mountedAntigravitySessionIds 仅含其他 sessionId）时绝不退让', async () => {
    const req = makeRequest({ agentType: 'antigravity', sessionId: 'conv-abc' });
    const focus: ClientFocusState = {
      frontmostBundleId: 'com.google.antigravity',
      frontmostAppName: 'Antigravity',
      mountedAntigravitySessionIds: ['conv-other'],
    };

    const decision = await evaluateForegroundDeferral(req, focus, [
      makeSessionRef({ sessionId: 'conv-abc', agentType: 'antigravity' }),
    ]);

    expect(decision).toEqual({ defer: false, reason: 'antigravity_other_panel' });
  });

  it('2b. Antigravity 子 Agent（多级 parentSessionId / agentId）命中已挂载父面板时退让，且循环/超深安全', async () => {
    const focus: ClientFocusState = {
      frontmostBundleId: 'com.google.antigravity',
      frontmostAppName: 'Antigravity',
      mountedAntigravitySessionIds: ['conv-root'],
    };
    const sessions: ActiveSessionRef[] = [
      makeSessionRef({ sessionId: 'conv-root', agentType: 'antigravity' }),
      makeSessionRef({ sessionId: 'conv-child', agentType: 'antigravity', parentSessionId: 'conv-root' }),
      makeSessionRef({
        sessionId: 'conv-grandchild',
        agentType: 'antigravity',
        parentSessionId: 'conv-child',
      }),
      makeSessionRef({ sessionId: 'conv-other', agentType: 'antigravity' }),
      makeSessionRef({
        sessionId: 'conv-other-child',
        agentType: 'antigravity',
        parentSessionId: 'conv-other',
      }),
      // 循环链测试
      makeSessionRef({ sessionId: 'cycle-a', agentType: 'antigravity', parentSessionId: 'cycle-b' }),
      makeSessionRef({ sessionId: 'cycle-b', agentType: 'antigravity', parentSessionId: 'cycle-a' }),
    ];

    expect(
      await evaluateForegroundDeferral(
        makeRequest({ agentType: 'antigravity', sessionId: 'conv-child' }),
        focus,
        sessions,
      ),
    ).toEqual({ defer: true, reason: 'antigravity_mounted_panel' });

    expect(
      await evaluateForegroundDeferral(
        makeRequest({ agentType: 'antigravity', sessionId: 'conv-grandchild' }),
        focus,
        sessions,
      ),
    ).toEqual({ defer: true, reason: 'antigravity_mounted_panel' });

    expect(
      await evaluateForegroundDeferral(
        makeRequest({
          agentType: 'antigravity',
          sessionId: 'ephemeral-sub-id',
          agentId: 'conv-child',
        }),
        focus,
        sessions,
      ),
    ).toEqual({ defer: true, reason: 'antigravity_mounted_panel' });

    expect(
      await evaluateForegroundDeferral(
        makeRequest({ agentType: 'antigravity', sessionId: 'conv-other-child' }),
        focus,
        sessions,
      ),
    ).toEqual({ defer: false, reason: 'antigravity_other_panel' });

    expect(
      await evaluateForegroundDeferral(
        makeRequest({ agentType: 'antigravity', sessionId: 'cycle-a' }),
        focus,
        sessions,
      ),
    ).toEqual({ defer: false, reason: 'antigravity_other_panel' });

    // AX 未授权（mounted 为空）时：子 Agent 若其根主会话不活跃且另有其他主会话，应计为多会话 Fail-Open
    const unmountedFocus: ClientFocusState = {
      frontmostBundleId: 'com.google.antigravity',
      frontmostAppName: 'Antigravity',
      mountedAntigravitySessionIds: [],
    };
    expect(
      await evaluateForegroundDeferral(
        makeRequest({ agentType: 'antigravity', sessionId: 'conv-root-child' }),
        unmountedFocus,
        [
          makeSessionRef({ sessionId: 'conv-root', agentType: 'antigravity', isActive: false }),
          makeSessionRef({
            sessionId: 'conv-root-child',
            agentType: 'antigravity',
            parentSessionId: 'conv-root',
            isActive: true,
          }),
          makeSessionRef({ sessionId: 'conv-2', agentType: 'antigravity', isActive: true }),
        ],
      ),
    ).toEqual({ defer: false, reason: 'antigravity_unverified_multi_session' });
  });

  it('3. Antigravity 前台但 AX 未授权（mounted 为空）：多活跃会话 Fail-Open，单活跃会话退让', async () => {
    const req = makeRequest({ agentType: 'antigravity', sessionId: 'conv-1' });
    const focus: ClientFocusState = {
      frontmostBundleId: 'com.google.antigravity',
      frontmostAppName: 'Antigravity',
      mountedAntigravitySessionIds: [],
    };

    const multiDecision = await evaluateForegroundDeferral(req, focus, [
      makeSessionRef({ sessionId: 'conv-1', agentType: 'antigravity' }),
      makeSessionRef({ sessionId: 'conv-2', agentType: 'antigravity' }),
    ]);
    expect(multiDecision).toEqual({
      defer: false,
      reason: 'antigravity_unverified_multi_session',
    });

    // subagent 不计入主会话数
    const singleWithSubagent = await evaluateForegroundDeferral(req, focus, [
      makeSessionRef({ sessionId: 'conv-1', agentType: 'antigravity' }),
      makeSessionRef({
        sessionId: 'conv-1-sub',
        agentType: 'antigravity',
        parentSessionId: 'conv-1',
      }),
    ]);
    expect(singleWithSubagent).toEqual({
      defer: true,
      reason: 'antigravity_single_active_session',
    });
  });

  it('4. Antigravity 在后台（例如用户在 Chrome）时不退让', async () => {
    const req = makeRequest({ agentType: 'antigravity', sessionId: 'conv-1' });
    const focus: ClientFocusState = {
      frontmostBundleId: 'com.google.Chrome',
      frontmostAppName: 'Google Chrome',
      mountedAntigravitySessionIds: ['conv-1'],
    };

    const decision = await evaluateForegroundDeferral(req, focus, [
      makeSessionRef({ sessionId: 'conv-1', agentType: 'antigravity' }),
    ]);
    expect(decision).toEqual({ defer: false, reason: 'antigravity_not_frontmost' });
  });

  it('5. 显式仓库红线/门禁：非 AGY 宿主永不退让；AGY 在前台同面板时退让由原生 ask 接管，未挂载/后台仍弹岛', async () => {
    const reqGate = makeRequest({
      agentType: 'antigravity',
      sessionId: 'conv-1',
      origin: 'vigil_policy_hook',
      presentationMode: 'policy_gate',
      reason: '【仓库门禁 · no-git-commit-push】禁止自动执行 git commit',
    });
    const reqRedline = makeRequest({
      agentType: 'pi',
      sessionId: 'pi-1',
      origin: 'vigil_policy_hook',
      presentationMode: 'policy_gate',
      terminal: { termBundleId: 'com.mitchellh.ghostty' },
      reason: '【仓库红线】高危命令拦截',
    });
    const focusAgyMounted: ClientFocusState = {
      frontmostBundleId: 'com.google.antigravity',
      mountedAntigravitySessionIds: ['conv-1'],
    };
    const focusAgyOther: ClientFocusState = {
      frontmostBundleId: 'com.google.antigravity',
      mountedAntigravitySessionIds: ['conv-other'],
    };
    const focusGhostty: ClientFocusState = {
      frontmostBundleId: 'com.mitchellh.ghostty',
    };

    expect(await evaluateForegroundDeferral(reqGate, focusAgyMounted, [])).toEqual({
      defer: true,
      reason: 'antigravity_mounted_panel',
    });
    expect(await evaluateForegroundDeferral(reqGate, focusAgyOther, [])).toEqual({
      defer: false,
      reason: 'antigravity_other_panel',
    });
    expect(await evaluateForegroundDeferral(reqGate, focusGhostty, [])).toEqual({
      defer: false,
      reason: 'antigravity_not_frontmost',
    });
    expect(await evaluateForegroundDeferral(reqRedline, focusGhostty, [])).toEqual({
      defer: false,
      reason: 'explicit_policy_guard',
    });
  });

  it('6. Pi / Claude 在 Ghostty + tmux 前台：依据 isTmuxPaneFocused 正面证实退让或回退', async () => {
    const terminal: TerminalRoutingHint = {
      termBundleId: 'com.mitchellh.ghostty',
      termProgram: 'ghostty',
      tmuxPane: '%12',
    };
    const req = makeRequest({ agentType: 'claude-code', sessionId: 'cc-1', terminal });
    const focus: ClientFocusState = {
      frontmostBundleId: 'com.mitchellh.ghostty',
      frontmostAppName: 'Ghostty',
    };

    const focusedProber: PaneFocusProber = {
      isTmuxPaneFocused: vi.fn(async (paneId) => paneId === '%12'),
    };
    const unfocusedProber: PaneFocusProber = {
      isTmuxPaneFocused: vi.fn(async () => false),
    };

    expect(await evaluateForegroundDeferral(req, focus, [], focusedProber)).toEqual({
      defer: true,
      reason: 'tmux_pane_focused',
    });
    expect(await evaluateForegroundDeferral(req, focus, [], unfocusedProber)).toEqual({
      defer: false,
      reason: 'tmux_pane_not_focused',
    });
    // 未提供 prober 时 Fail-Open
    expect(await evaluateForegroundDeferral(req, focus, [])).toEqual({
      defer: false,
      reason: 'tmux_pane_not_focused',
    });
  });

  it('7. WezTerm / iTerm2 焦点 pane 匹配退让，非焦点 pane 不退让', async () => {
    const wezReq = makeRequest({
      agentType: 'pi',
      terminal: { termProgram: 'WezTerm', weztermPane: '42' },
    });
    const wezFocus: ClientFocusState = {
      frontmostBundleId: 'com.github.wez.wezterm',
      frontmostAppName: 'WezTerm',
    };

    expect(
      await evaluateForegroundDeferral(wezReq, wezFocus, [], {
        isWezTermPaneFocused: async (id) => id === '42',
      }),
    ).toEqual({ defer: true, reason: 'wezterm_pane_focused' });

    expect(
      await evaluateForegroundDeferral(wezReq, wezFocus, [], {
        isWezTermPaneFocused: async () => false,
      }),
    ).toEqual({ defer: false, reason: 'wezterm_pane_not_focused' });

    const itermReq = makeRequest({
      agentType: 'codex',
      terminal: { termProgram: 'iTerm.app', itermSessionId: 'w0t0p0:UUID-123' },
    });
    const itermFocus: ClientFocusState = {
      frontmostBundleId: 'com.googlecode.iterm2',
      frontmostAppName: 'iTerm2',
    };

    expect(
      await evaluateForegroundDeferral(itermReq, itermFocus, [], {
        isITermSessionFocused: async (id) => id === 'w0t0p0:UUID-123',
      }),
    ).toEqual({ defer: true, reason: 'iterm_session_focused' });

    expect(
      await evaluateForegroundDeferral(itermReq, itermFocus, [], {
        isITermSessionFocused: async () => false,
      }),
    ).toEqual({ defer: false, reason: 'iterm_session_not_focused' });
  });

  it('8. 裸 Ghostty 无 tmux：单活跃会话退让，2 个活跃会话（多 Tab 无法确认焦点）Fail-Open', async () => {
    const terminal: TerminalRoutingHint = {
      termBundleId: 'com.mitchellh.ghostty',
      termProgram: 'ghostty',
    };
    const req = makeRequest({ agentType: 'pi', sessionId: 'pi-1', terminal });
    const focus: ClientFocusState = {
      frontmostBundleId: 'com.mitchellh.ghostty',
      frontmostAppName: 'Ghostty',
    };

    expect(
      await evaluateForegroundDeferral(req, focus, [
        makeSessionRef({ sessionId: 'pi-1', agentType: 'pi', terminal }),
      ]),
    ).toEqual({ defer: true, reason: 'terminal_single_active_session' });

    expect(
      await evaluateForegroundDeferral(req, focus, [
        makeSessionRef({ sessionId: 'pi-1', agentType: 'pi', terminal }),
        makeSessionRef({ sessionId: 'pi-2', agentType: 'claude-code', terminal }),
      ]),
    ).toEqual({ defer: false, reason: 'terminal_multi_tab_unverified' });
  });

  it('9. deferralMode === gui_only 时 GUI 退让、TUI 不退让；off 时全部不退让', async () => {
    const agyReq = makeRequest({ agentType: 'antigravity', sessionId: 'conv-1' });
    const piReq = makeRequest({
      agentType: 'pi',
      sessionId: 'pi-1',
      terminal: { termBundleId: 'com.mitchellh.ghostty' },
    });

    const guiOnlyAgyFocus: ClientFocusState = {
      frontmostBundleId: 'com.google.antigravity',
      mountedAntigravitySessionIds: ['conv-1'],
      deferralMode: 'gui_only',
    };
    const guiOnlyTuiFocus: ClientFocusState = {
      frontmostBundleId: 'com.mitchellh.ghostty',
      deferralMode: 'gui_only',
    };
    const offFocus: ClientFocusState = {
      frontmostBundleId: 'com.google.antigravity',
      mountedAntigravitySessionIds: ['conv-1'],
      deferralMode: 'off',
    };

    expect(await evaluateForegroundDeferral(agyReq, guiOnlyAgyFocus, [])).toEqual({
      defer: true,
      reason: 'antigravity_mounted_panel',
    });
    expect(await evaluateForegroundDeferral(piReq, guiOnlyTuiFocus, [])).toEqual({
      defer: false,
      reason: 'gui_only_mode',
    });
    expect(await evaluateForegroundDeferral(agyReq, offFocus, [])).toEqual({
      defer: false,
      reason: 'deferral_off',
    });
  });

  it('10. InteractionBroker.handleRequest 集成：命中退让零延迟返回 fallback_native 且不入队不广播；未命中正常广播', async () => {
    const broadcasts: IpcServerMessage[] = [];
    const sessionRecord = makeMockSessionRecord({
      key: 'antigravity:conv-1',
      sessionId: 'conv-1',
      agentType: 'antigravity',
      liveState: 'thinking',
    });

    // 10a: 命中前台退让
    const deferBroker = new InteractionBroker({
      findSession: () => sessionRecord,
      getSessionByKey: (key) => (key === sessionRecord.key ? sessionRecord : undefined),
      onSessionUpdated: vi.fn(),
      broadcast: (msg) => broadcasts.push(msg),
      now: () => NOW,
      log: vi.fn(),
      shouldDeferToForeground: () => ({
        defer: true,
        reason: 'antigravity_mounted_panel',
      }),
    });

    const deferResp = await deferBroker.handleRequest(
      makeRequest({ requestId: 'req-defer', agentType: 'antigravity', sessionId: 'conv-1' }),
      { hasSubscribers: true },
    );

    expect(deferResp).toEqual({
      requestId: 'req-defer',
      action: 'fallback_native',
      reason: 'foreground_host:antigravity_mounted_panel',
    });
    expect(broadcasts).toHaveLength(0);
    expect(deferBroker.getPendingInteractions()).toHaveLength(0);
    expect(sessionRecord.liveState).toBe('thinking');

    // 10b: 未命中退让（或 shouldDeferToForeground 抛异常 Fail-Open）正常入队广播
    const normalBroadcasts: IpcServerMessage[] = [];
    const normalBroker = new InteractionBroker({
      findSession: () => sessionRecord,
      getSessionByKey: (key) => (key === sessionRecord.key ? sessionRecord : undefined),
      onSessionUpdated: vi.fn(),
      broadcast: (msg) => normalBroadcasts.push(msg),
      now: () => NOW,
      log: vi.fn(),
      shouldDeferToForeground: async () => ({
        defer: false,
        reason: 'antigravity_other_panel',
      }),
    });

    const pendingPromise = normalBroker.handleRequest(
      makeRequest({ requestId: 'req-prompt', agentType: 'antigravity', sessionId: 'conv-1' }),
      { hasSubscribers: true },
    );

    // 等待微任务让 async shouldDeferToForeground 完成并入队
    await vi.waitFor(() => {
      expect(normalBroker.getPendingInteractions()).toHaveLength(1);
    });
    expect(normalBroadcasts.some((m) => m.type === 'interaction_prompt')).toBe(true);
    expect(sessionRecord.liveState).toBe('waiting_user');

    normalBroker.handleResponse({
      requestId: 'req-prompt',
      action: 'allow',
    });
    const resolved = await pendingPromise;
    expect(resolved).toEqual({ requestId: 'req-prompt', action: 'allow' });
    expect(normalBroker.getPendingInteractions()).toHaveLength(0);
    expect(sessionRecord.liveState).toBe('thinking');
  });

  it('额外边界：WorkBuddy / Codex 桌面 GUI、TERM_PROGRAM 匹配、missing focus 与默认探针 Fail-Open', async () => {
    expect(await evaluateForegroundDeferral(makeRequest(), undefined, [])).toEqual({
      defer: false,
      reason: 'no_focus_state',
    });

    expect(
      await evaluateForegroundDeferral(makeRequest(), { frontmostBundleId: '', frontmostAppName: '' }, []),
    ).toEqual({ defer: false, reason: 'unknown_frontmost' });

    // WorkBuddy GUI 单会话 vs 多会话
    const wbReq = makeRequest({ agentType: 'workbuddy', sessionId: 'wb-1' });
    const wbFocus: ClientFocusState = { frontmostAppName: 'WorkBuddy' };
    expect(await evaluateForegroundDeferral(wbReq, wbFocus, [])).toEqual({
      defer: true,
      reason: 'workbuddy_gui_single_session',
    });
    expect(
      await evaluateForegroundDeferral(wbReq, wbFocus, [
        makeSessionRef({ sessionId: 'wb-1', agentType: 'workbuddy' }),
        makeSessionRef({ sessionId: 'wb-2', agentType: 'workbuddy' }),
      ]),
    ).toEqual({ defer: false, reason: 'workbuddy_gui_multi_session' });

    // Codex GUI vs Codex TUI
    const codexGuiReq = makeRequest({ agentType: 'codex', sessionId: 'cx-1' });
    expect(
      await evaluateForegroundDeferral(
        codexGuiReq,
        { frontmostBundleId: 'com.openai.codex', frontmostAppName: 'Codex' },
        [],
      ),
    ).toEqual({ defer: true, reason: 'codex_gui_single_session' });

    // Apple_Terminal TERM_PROGRAM 不会误匹配 WarpTerminal
    expect(
      matchesTerminalFrontmost(
        { termProgram: 'Apple_Terminal' },
        { frontmostAppName: 'WarpTerminal', frontmostBundleId: 'dev.warp.Warp-Stable' },
      ),
    ).toBe(false);
    expect(
      matchesTerminalFrontmost(
        { termProgram: 'Apple_Terminal' },
        { frontmostBundleId: 'com.apple.Terminal', frontmostAppName: 'Terminal' },
      ),
    ).toBe(true);

    // 默认探针对不存在的 paneId 应安全 Fail-Open 返回 false
    const defaultProber = createDefaultPaneFocusProber();
    expect(await defaultProber.isTmuxPaneFocused?.('')).toBe(false);
    expect(await defaultProber.isWezTermPaneFocused?.('')).toBe(false);
    expect(await defaultProber.isITermSessionFocused?.('')).toBe(false);
    expect(await defaultProber.isZellijPaneFocused?.('')).toBe(false);
    expect(await defaultProber.isZellijPaneFocused?.('plugin_1')).toBe(false);
    expect(await defaultProber.isKittyWindowFocused?.('')).toBe(false);
    expect(await defaultProber.isTerminalAppTabFocused?.('')).toBe(false);
    expect(await defaultProber.isGhosttyTabFocused?.({ cwd: '', agentType: 'pi' })).toBe(false);
    expect(await defaultProber.isCmuxSurfaceFocused?.('')).toBe(false);
  });

  it('11. 回归：WorkBuddy / Codex Desktop 从终端拉起继承 TERM_PROGRAM 时仍优先按 GUI 宿主退让', async () => {
    // WorkBuddy.app 从 Ghostty 拉起，继承 TERM_PROGRAM / termBundleId / hostPid
    const wbInheritedReq = makeRequest({
      agentType: 'workbuddy',
      sessionId: 'wb-inherited-1',
      terminal: {
        termProgram: 'ghostty',
        termBundleId: 'com.mitchellh.ghostty',
        hostPid: 4321,
      },
    });
    expect(
      await evaluateForegroundDeferral(
        wbInheritedReq,
        { frontmostBundleId: 'com.tencent.workbuddy.mac', frontmostAppName: 'WorkBuddy' },
        [],
      ),
    ).toEqual({ defer: true, reason: 'workbuddy_gui_single_session' });

    // WorkBuddy 显式桌面 bundle，即便在后台也不退让
    const wbDesktopReq = makeRequest({
      agentType: 'workbuddy',
      sessionId: 'wb-desktop-1',
      terminal: {
        termProgram: 'ghostty',
        termBundleId: 'com.workbuddy.workbuddy',
        hostPid: 4321,
      },
    });
    expect(
      await evaluateForegroundDeferral(
        wbDesktopReq,
        { frontmostBundleId: 'com.google.Chrome', frontmostAppName: 'Google Chrome' },
        [],
      ),
    ).toEqual({ defer: false, reason: 'workbuddy_not_frontmost' });

    // Codex Desktop 从 Ghostty 拉起（无 tty / 无 multiplexer），Codex 在前台时退让
    const codexInheritedReq = makeRequest({
      agentType: 'codex',
      sessionId: 'cx-inherited-1',
      terminal: {
        termProgram: 'ghostty',
        termBundleId: 'com.mitchellh.ghostty',
        hostPid: 5432,
      },
    });
    expect(
      await evaluateForegroundDeferral(
        codexInheritedReq,
        { frontmostBundleId: 'com.openai.codex', frontmostAppName: 'Codex' },
        [],
      ),
    ).toEqual({ defer: true, reason: 'codex_gui_single_session' });

    // 真正的 Codex CLI（在 Ghostty + tmux + tty 中运行），即便 Codex.app 在前台也不应误退让
    const codexCliInTmux = makeRequest({
      agentType: 'codex',
      sessionId: 'cx-cli-1',
      terminal: {
        termProgram: 'ghostty',
        termBundleId: 'com.mitchellh.ghostty',
        tty: '/dev/ttys004',
        tmuxPane: '%9',
      },
    });
    expect(
      await evaluateForegroundDeferral(
        codexCliInTmux,
        { frontmostBundleId: 'com.openai.codex', frontmostAppName: 'Codex' },
        [],
      ),
    ).toEqual({ defer: false, reason: 'terminal_not_frontmost' });
  });

  it('12. 补齐 Zellij / kitty / Terminal.app / Ghostty / cmux 精确焦点探针与终端匹配', async () => {
    // Zellij pane
    const zellijReq = makeRequest({
      agentType: 'pi',
      terminal: { termBundleId: 'com.mitchellh.ghostty', zellijPaneId: 'terminal_7' },
    });
    const ghosttyFocus: ClientFocusState = {
      frontmostBundleId: 'com.mitchellh.ghostty',
      frontmostAppName: 'Ghostty',
    };
    expect(
      await evaluateForegroundDeferral(zellijReq, ghosttyFocus, [], {
        isZellijPaneFocused: async (id) => id === 'terminal_7',
      }),
    ).toEqual({ defer: true, reason: 'zellij_pane_focused' });
    expect(
      await evaluateForegroundDeferral(zellijReq, ghosttyFocus, [], {
        isZellijPaneFocused: async () => false,
      }),
    ).toEqual({ defer: false, reason: 'zellij_pane_not_focused' });

    // kitty window
    const kittyReq = makeRequest({
      agentType: 'claude-code',
      terminal: { termBundleId: 'net.kovidgoyal.kitty', kittyWindowId: '15' },
    });
    const kittyFocus: ClientFocusState = {
      frontmostBundleId: 'net.kovidgoyal.kitty',
      frontmostAppName: 'kitty',
    };
    expect(
      await evaluateForegroundDeferral(kittyReq, kittyFocus, [], {
        isKittyWindowFocused: async (id) => id === '15',
      }),
    ).toEqual({ defer: true, reason: 'kitty_window_focused' });
    expect(
      await evaluateForegroundDeferral(kittyReq, kittyFocus, [], {
        isKittyWindowFocused: async () => false,
      }),
    ).toEqual({ defer: false, reason: 'kitty_window_not_focused' });

    // Terminal.app TTY tab probe
    const termAppReq = makeRequest({
      agentType: 'pi',
      terminal: { termBundleId: 'com.apple.Terminal', tty: '/dev/ttys012' },
    });
    const termAppFocus: ClientFocusState = {
      frontmostBundleId: 'com.apple.Terminal',
      frontmostAppName: 'Terminal',
    };
    expect(
      await evaluateForegroundDeferral(termAppReq, termAppFocus, [], {
        isTerminalAppTabFocused: async (tty) => tty === '/dev/ttys012',
      }),
    ).toEqual({ defer: true, reason: 'terminal_app_tab_focused' });
    expect(
      await evaluateForegroundDeferral(termAppReq, termAppFocus, [], {
        isTerminalAppTabFocused: async () => false,
      }),
    ).toEqual({ defer: false, reason: 'terminal_app_tab_not_focused' });

    // Ghostty tab probe
    const ghosttyReq = makeRequest({
      agentType: 'pi',
      cwd: '/work/agentBuild',
      terminal: { termBundleId: 'com.mitchellh.ghostty', termProgram: 'ghostty' },
    });
    expect(
      await evaluateForegroundDeferral(ghosttyReq, ghosttyFocus, [], {
        isGhosttyTabFocused: async ({ cwd }) => cwd === '/work/agentBuild',
      }),
    ).toEqual({ defer: true, reason: 'ghostty_tab_focused' });
    expect(
      await evaluateForegroundDeferral(ghosttyReq, ghosttyFocus, [], {
        isGhosttyTabFocused: async () => false,
      }),
    ).toEqual({ defer: false, reason: 'ghostty_tab_not_focused' });

    // cmux surface probe + 常见 IDE/终端匹配
    const cmuxReq = makeRequest({
      agentType: 'claude-code',
      terminal: { termBundleId: 'com.cmuxterm.app', termProgram: 'cmux', cmuxSurfaceId: 'surf-1' },
    });
    const cmuxFocus: ClientFocusState = {
      frontmostBundleId: 'com.cmuxterm.app',
      frontmostAppName: 'cmux',
    };
    expect(
      await evaluateForegroundDeferral(cmuxReq, cmuxFocus, [], {
        isCmuxSurfaceFocused: async (id) => id === 'surf-1',
      }),
    ).toEqual({ defer: true, reason: 'cmux_surface_focused' });

    expect(
      matchesTerminalFrontmost(
        { termProgram: 'zed' },
        { frontmostBundleId: 'dev.zed.Zed', frontmostAppName: 'Zed' },
      ),
    ).toBe(true);
    expect(
      matchesTerminalFrontmost(
        { termProgram: 'trae' },
        { frontmostBundleId: 'com.trae.app', frontmostAppName: 'Trae' },
      ),
    ).toBe(true);
  });

  it('11. 挂起的原生问答（ask_question）在用户切回前台面板后应自动退让交回原窗口，不影响策略门禁权限卡', async () => {
    const broadcasts: IpcServerMessage[] = [];
    const sessionRecord = {
      key: 'antigravity:conv-return',
      sessionId: 'conv-return',
      agentType: 'antigravity',
      cwd: '/work/agentBuild',
      projectName: 'agentBuild',
      liveState: 'thinking' as LiveSessionState,
      lastActivityAt: NOW,
      hasSeenRealActivity: true,
    };

    let agyReturnedToForeground = false;
    const broker = new InteractionBroker({
      findSession: () => sessionRecord,
      getSessionByKey: (key) => (key === sessionRecord.key ? sessionRecord : undefined),
      onSessionUpdated: vi.fn(),
      broadcast: (msg) => broadcasts.push(msg),
      now: () => NOW,
      log: vi.fn(),
      shouldDeferToForeground: async (req) => {
        if (req.origin === 'vigil_policy_hook') {
          return { defer: false, reason: 'explicit_policy_guard' };
        }
        return agyReturnedToForeground
          ? { defer: true, reason: 'antigravity_mounted_panel' }
          : { defer: false, reason: 'antigravity_other_panel' };
      },
    });

    // 1. 刚触发时用户还在别的 Tab，问题卡与策略门禁卡均先入队
    const qPromise = broker.handleRequest(
      makeRequest({
        requestId: 'req-q-return',
        kind: 'question',
        origin: 'host_native_prompt',
        agentType: 'antigravity',
        sessionId: 'conv-return',
        toolName: 'ask_question',
      }),
      { hasSubscribers: true },
    );
    const guardPromise = broker.handleRequest(
      makeRequest({
        requestId: 'req-guard-stay',
        kind: 'permission',
        origin: 'vigil_policy_hook',
        presentationMode: 'policy_gate',
        agentType: 'antigravity',
        sessionId: 'conv-return',
        toolName: 'run_command',
      }),
      { hasSubscribers: true },
    );

    await vi.waitFor(() => {
      expect(broker.getPendingInteractions()).toHaveLength(2);
    });

    // 2. 用户切回 Antigravity 对应会话面板并上报焦点更新 → 仅问答卡自动 fallback_native 退让
    agyReturnedToForeground = true;
    const deferredCount = await broker.recheckPendingForegroundDeferrals();
    expect(deferredCount).toBe(1);

    const qRes = await qPromise;
    expect(qRes).toEqual({
      requestId: 'req-q-return',
      action: 'fallback_native',
      reason: 'foreground_host_returned:antigravity_mounted_panel',
    });

    // 策略门禁权限卡必须纹丝不动保留在灵动岛里
    expect(broker.getPendingInteractions().map((item) => item.requestId)).toEqual(['req-guard-stay']);
    broker.handleResponse({ requestId: 'req-guard-stay', action: 'allow' });
    await expect(guardPromise).resolves.toEqual({ requestId: 'req-guard-stay', action: 'allow' });
  });
});
