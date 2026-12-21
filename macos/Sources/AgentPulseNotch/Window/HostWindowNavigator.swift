import AppKit
import ApplicationServices
import Darwin
import Foundation

/// 宿主应用窗口与会话面板导航器：
/// 通过 macOS Accessibility (`AXUIElement`) 将 Antigravity 精准切到目标会话 Panel，
/// 或将多窗口 IDE / 终端精准前置到匹配当前项目的窗口。
@MainActor
public enum HostWindowNavigator {

    enum NavigationOutcome: Sendable {
        case switchedPanel
        case activatedWindow
        case needsAccessibilityPermission
        case appNotFound
    }

    struct AntigravityRouteSwitchReceipt: Sendable {
        let pid: pid_t
        let previousConversationId: String?
        let wasComposerFocused: Bool
        let didSwitchConversation: Bool
    }

    nonisolated static let sharedAXQueue = DispatchQueue(label: "com.agentpulse.ax-serial", qos: .userInitiated)
    nonisolated static let navigationQueue = DispatchQueue(
        label: "com.agentpulse.notch.host-navigator",
        qos: .userInteractive
    )
    private nonisolated static let maxSearchDepth = 42
    private nonisolated static let maxVisitedNodes = 18_000
    private static let initialTreeBuildDelayNs: UInt64 = 150_000_000
    private static let projectExpandDelayNs: UInt64 = 80_000_000

    private static let terminalAndIdeKeywords = [
        "elyterminal", "cmux", "ghostty", "iterm", "warp", "wezterm", "kitty", "alacritty", "terminal",
        "zed", "cursor", "trae", "qoder", "opencode", "catpaw", "code", "codex",
    ]

    private struct AXElementBox: @unchecked Sendable {
        let element: AXUIElement
    }

    private final class ManualAXPidCache: @unchecked Sendable {
        private let lock = NSLock()
        private var configuredPids = Set<pid_t>()

        func markIfNeeded(_ pid: pid_t) -> Bool {
            lock.lock()
            defer { lock.unlock() }
            return configuredPids.insert(pid).inserted
        }
    }

    private nonisolated static let manualAXCache = ManualAXPidCache()

    /// 校验并调用系统默认浏览器打开外部 Issue 链接（仅允许 http / https）。
    @discardableResult
    public static func openIssueURL(_ rawURL: String) -> Bool {
        let trimmed = rawURL.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty,
              let url = URL(string: trimmed),
              let scheme = url.scheme?.lowercased(),
              scheme == "http" || scheme == "https" else {
            return false
        }
        return NSWorkspace.shared.open(url)
    }

    nonisolated private static func runOnAXQueue<T: Sendable>(
        _ work: @escaping @Sendable () -> T
    ) async -> T {
        await withCheckedContinuation { continuation in
            sharedAXQueue.async {
                continuation.resume(returning: work())
            }
        }
    }

    nonisolated private static func runOnNavigationQueue<T: Sendable>(
        _ work: @escaping @Sendable () -> T
    ) async -> T {
        await withCheckedContinuation { continuation in
            navigationQueue.async {
                continuation.resume(returning: work())
            }
        }
    }

    nonisolated static func runNavigationActionForTesting<T: Sendable>(
        _ work: @escaping @Sendable () -> T
    ) async -> T {
        await runOnNavigationQueue(work)
    }

    nonisolated private static func runAXWork<T: Sendable>(
        interactive: Bool,
        _ work: @escaping @Sendable () -> T
    ) async -> T {
        if interactive {
            return await runOnNavigationQueue(work)
        }
        return await runOnAXQueue(work)
    }

    nonisolated private static func ensureManualAccessibility(appElem: AXUIElement, pid: pid_t) {
        if manualAXCache.markIfNeeded(pid) {
            _ = AXUIElementSetAttributeValue(appElem, "AXManualAccessibility" as CFString, kCFBooleanTrue)
        }
    }

    @discardableResult
    static func navigateToSession(
        agentType: String,
        sessionId: String,
        cwd: String,
        projectName: String,
        terminal: TerminalRoutingHint? = nil
    ) async -> NavigationOutcome {
        let trimmedSessionId = sessionId.trimmingCharacters(in: .whitespacesAndNewlines)
        return await navigateToSession(
            sessionIds: trimmedSessionId.isEmpty ? [] : [trimmedSessionId],
            projectName: projectName,
            cwd: cwd,
            agentType: agentType,
            terminal: terminal
        )
    }

    private static var isRunningUnderXCTest: Bool {
        ProcessInfo.processInfo.environment["XCTestConfigurationFilePath"] != nil
            || NSClassFromString("XCTestCase") != nil
    }

    static func navigateToSession(
        sessionIds: [String],
        projectName: String,
        cwd: String,
        agentType: String,
        terminal: TerminalRoutingHint? = nil
    ) async -> NavigationOutcome {
        if isRunningUnderXCTest {
            return .activatedWindow
        }
        let runningApps = NSWorkspace.shared.runningApplications.filter {
            $0.processIdentifier != ProcessInfo.processInfo.processIdentifier
        }
        let validIds = dedupedNonEmpty(sessionIds)
        let trimmedProject = projectName.trimmingCharacters(in: .whitespacesAndNewlines)

        let normalizedAgent = agentType.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let isAntigravityLike = normalizedAgent.contains("antigravity")
            || normalizedAgent.contains("gemini")
            || normalizedAgent.contains("agy")

        if isAntigravityLike,
           let antigravityApp = resolveHostApp(for: agentType, from: runningApps),
           appMatches(antigravityApp, keyword: "antigravity") {
            guard AXIsProcessTrusted() else {
                await activateApp(antigravityApp)
                return .activatedWindow
            }

            let pid = antigravityApp.processIdentifier
            await activateApp(antigravityApp)
            await waitUntilFrontmost(pid: pid)

            if await findAndPressAntigravityConversation(
                pid: pid,
                sessionIds: validIds,
                projectName: trimmedProject
            ) {
                return .switchedPanel
            }

            let targetWindow = await runOnNavigationQueue {
                let appElem = AXUIElementCreateApplication(pid)
                let matched = findMatchingWindow(appElem: appElem, projectName: trimmedProject, cwd: cwd)
                let fallback = matched ?? axWindows(of: appElem).first
                return fallback.map(AXElementBox.init)
            }
            if let targetWindow {
                await raiseAndFocusWindow(targetWindow.element)
            }
            await activateApp(antigravityApp)
            return .activatedWindow
        }

        if normalizedAgent.contains("antigravity") {
            return .appNotFound
        }

        if let herdrOutcome = await tryNavigateHerdrSession(
            sessionIds: validIds,
            projectName: trimmedProject,
            cwd: cwd,
            agentType: agentType,
            runningApps: runningApps
        ) {
            return herdrOutcome
        }

        let didActivateMultiplexer: Bool
        if let terminal {
            didActivateMultiplexer = await Task.detached(priority: .userInitiated) {
                await TerminalMultiplexerActivator.activate(terminal)
            }.value
        } else {
            didActivateMultiplexer = false
        }

        let isCodexLike = normalizedAgent.contains("codex") || normalizedAgent.contains("openai")
        let isWorkBuddyLike = normalizedAgent.contains("workbuddy")
            || normalizedAgent.contains("codebuddy")
            || normalizedAgent.contains("work-buddy")
        let codexApps = isCodexLike ? codexDesktopApps(from: runningApps) : []
        let workbuddyApps = isWorkBuddyLike ? workbuddyDesktopApps(from: runningApps) : []
        let initialHintedTerminalApp = terminal.flatMap { resolveTerminalApp(for: $0, from: runningApps) }
        let terminalApps = terminalAndIdeApps(from: runningApps)

        let effectiveTerminal: TerminalRoutingHint?
        let hintedTerminalApp: NSRunningApplication?
        let needsLiveProcessEnrichment: Bool = {
            if initialHintedTerminalApp == nil { return true }
            let missingTty = terminal?.tty?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ?? true
            let hasTmuxClientTty = !(terminal?.tmuxClientTty?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ?? true)
            return missingTty && !hasTmuxClientTty
        }()

        if needsLiveProcessEnrichment, !terminalApps.isEmpty {
            let desktopExclusionPids = Set((codexApps + workbuddyApps).map(\.processIdentifier))
            let candidateAppPids: Set<pid_t>
            if let initialHintedTerminalApp {
                candidateAppPids = [initialHintedTerminalApp.processIdentifier]
            } else {
                candidateAppPids = Set(
                    terminalApps
                        .map(\.processIdentifier)
                        .filter { !desktopExclusionPids.contains($0) }
                )
            }
            let rawHostPid = terminal?.hostPid.flatMap { $0 > 0 ? pid_t($0) : nil }
            let resolvedLive = await Task.detached(priority: .userInitiated) {
                LiveTerminalProcessResolver.resolve(
                    hostPid: rawHostPid,
                    cwd: cwd,
                    agentType: agentType,
                    terminalAppPids: candidateAppPids
                )
            }.value

            if let resolvedLive {
                let desktopAppRunning = (isCodexLike && !codexApps.isEmpty)
                    || (isWorkBuddyLike && !workbuddyApps.isEmpty)
                let shouldAdoptWithoutHint = terminal != nil
                    || resolvedLive.isAgentProcess
                    || !desktopAppRunning
                if shouldAdoptWithoutHint {
                    let merged = mergeTerminalHint(terminal, with: resolvedLive, preferResolvedHostPid: initialHintedTerminalApp == nil)
                    effectiveTerminal = merged
                    hintedTerminalApp = initialHintedTerminalApp
                        ?? runningApps.first(where: { $0.processIdentifier == resolvedLive.appPid })
                } else {
                    effectiveTerminal = terminal
                    hintedTerminalApp = initialHintedTerminalApp
                }
            } else {
                effectiveTerminal = terminal
                hintedTerminalApp = initialHintedTerminalApp
            }
        } else {
            effectiveTerminal = terminal
            hintedTerminalApp = initialHintedTerminalApp
        }

        let hasCliTerminalHint = hasExplicitCliTerminalContext(effectiveTerminal)

        guard AXIsProcessTrusted() else {
            guard let fallbackApp = hintedTerminalApp
                ?? workbuddyApps.first
                ?? codexApps.first
                ?? resolveHostApp(for: agentType, from: runningApps) else {
                return .appNotFound
            }
            let opts = ["AXTrustedCheckOptionPrompt": true] as CFDictionary
            _ = AXIsProcessTrustedWithOptions(opts)
            await activateAppSafely(fallbackApp, projectName: trimmedProject, cwd: cwd, terminal: effectiveTerminal)
            return .needsAccessibilityPermission
        }

        // 0) 若 TerminalRoutingHint 明确指明了宿主终端（termBundleId / hostPid / termProgram），
        //    即使同时开了多个终端 App，也精准激活该会话所在的终端与 Tab/Session。
        if let hintedTerminalApp {
            let pid = hintedTerminalApp.processIdentifier
            let targetBundleId = hintedTerminalApp.bundleIdentifier
            let targetAppName = hintedTerminalApp.localizedName
            let tabSwitched = await Task.detached(priority: .userInitiated) {
                await TerminalTabActivator.activateTabIfApplicable(
                    terminal: effectiveTerminal,
                    bundleId: targetBundleId,
                    appName: targetAppName,
                    appPid: pid,
                    cwd: cwd,
                    projectName: trimmedProject,
                    agentType: agentType
                )
            }.value

            if tabSwitched {
                await activateAppSafely(
                    hintedTerminalApp,
                    projectName: trimmedProject,
                    cwd: cwd,
                    terminal: effectiveTerminal,
                    skipTabSwitch: true
                )
                return .switchedPanel
            }

            let matchedWindow = await runOnNavigationQueue {
                let appElem = AXUIElementCreateApplication(pid)
                let windows = axWindows(of: appElem)
                return findMatchingWindow(in: windows, projectName: trimmedProject, cwd: cwd)
                    .map(AXElementBox.init)
            }
            if let matchedWindow {
                await raiseAndFocusWindow(matchedWindow.element)
                await activateAppSafely(
                    hintedTerminalApp,
                    projectName: trimmedProject,
                    cwd: cwd,
                    terminal: effectiveTerminal,
                    skipTabSwitch: true
                )
                return .switchedPanel
            }
            await activateAppSafely(
                hintedTerminalApp,
                projectName: trimmedProject,
                cwd: cwd,
                terminal: effectiveTerminal,
                skipTabSwitch: true
            )
            return didActivateMultiplexer ? .switchedPanel : .activatedWindow
        }

        // 1) WorkBuddy 桌面客户端（未走终端 CLI 时）：匹配项目窗口并前置。
        if isWorkBuddyLike, !workbuddyApps.isEmpty {
            let workbuddyPids = workbuddyApps.map(\.processIdentifier)
            let matchedWorkBuddy: (pid: pid_t, window: AXElementBox)? = await runOnNavigationQueue {
                for pid in workbuddyPids {
                    let appElem = AXUIElementCreateApplication(pid)
                    if let window = findMatchingWindow(appElem: appElem, projectName: trimmedProject, cwd: cwd) {
                        return (pid, AXElementBox(element: window))
                    }
                }
                return nil
            }
            if let matchedWorkBuddy,
               let workbuddyApp = workbuddyApps.first(where: { $0.processIdentifier == matchedWorkBuddy.pid }) {
                await raiseAndFocusWindow(matchedWorkBuddy.window.element)
                await activateAppSafely(workbuddyApp, projectName: trimmedProject, cwd: cwd, terminal: effectiveTerminal)
                return .switchedPanel
            }
            if let workbuddyApp = workbuddyApps.first {
                await activateAppSafely(workbuddyApp, projectName: trimmedProject, cwd: cwd, terminal: effectiveTerminal)
                return .activatedWindow
            }
        }

        // 1b) Codex Desktop 桌面客户端（无显式终端上下文时，优先直切回 Codex.app，避免被同目录 IDE 抢跳）。
        if isCodexLike, !hasCliTerminalHint, !codexApps.isEmpty {
            let codexPids = codexApps.map(\.processIdentifier)
            let matchedCodex: (pid: pid_t, window: AXElementBox)? = await runOnNavigationQueue {
                for pid in codexPids {
                    let appElem = AXUIElementCreateApplication(pid)
                    if let window = findMatchingWindow(appElem: appElem, projectName: trimmedProject, cwd: cwd) {
                        return (pid, AXElementBox(element: window))
                    }
                }
                return nil
            }
            if let matchedCodex,
               let codexApp = codexApps.first(where: { $0.processIdentifier == matchedCodex.pid }) {
                await raiseAndFocusWindow(matchedCodex.window.element)
                await activateAppSafely(codexApp, projectName: trimmedProject, cwd: cwd, terminal: effectiveTerminal)
                return .switchedPanel
            }
            if let codexApp = codexApps.first {
                await activateAppSafely(codexApp, projectName: trimmedProject, cwd: cwd, terminal: effectiveTerminal)
                return .activatedWindow
            }
        }

        // 2) 优先在运行中的终端 / IDE 窗口里寻找显式匹配 cwd / projectName 的窗口或后台 Tab
        //    （涵盖 Ghostty / iTerm2 / Terminal / Warp / WezTerm / Kitty / cmux / Zed / Cursor / Trae / Qoder / OpenCode / VS Code 等）。
        if !terminalApps.isEmpty {
            let mainstreamTerminals = terminalApps.filter { isMainstreamTabTerminal($0) }
            for terminalApp in mainstreamTerminals {
                let pid = terminalApp.processIdentifier
                let targetBundleId = terminalApp.bundleIdentifier
                let targetAppName = terminalApp.localizedName
                let tabSwitched = await Task.detached(priority: .userInitiated) {
                    await TerminalTabActivator.activateTabIfApplicable(
                        terminal: effectiveTerminal,
                        bundleId: targetBundleId,
                        appName: targetAppName,
                        appPid: pid,
                        cwd: cwd,
                        projectName: trimmedProject,
                        agentType: agentType
                    )
                }.value
                if tabSwitched {
                    await activateAppSafely(
                        terminalApp,
                        projectName: trimmedProject,
                        cwd: cwd,
                        terminal: effectiveTerminal,
                        skipTabSwitch: true
                    )
                    return .switchedPanel
                }
            }

            let terminalPids = terminalApps.map(\.processIdentifier)
            let matchedTerminal: (pid: pid_t, window: AXElementBox)? = await runOnNavigationQueue {
                for pid in terminalPids {
                    let appElem = AXUIElementCreateApplication(pid)
                    if let window = findMatchingWindow(appElem: appElem, projectName: trimmedProject, cwd: cwd) {
                        return (pid, AXElementBox(element: window))
                    }
                }
                return nil
            }
            if let matchedTerminal,
               let matchedApp = terminalApps.first(where: { $0.processIdentifier == matchedTerminal.pid }) {
                let targetBundleId = matchedApp.bundleIdentifier
                let targetAppName = matchedApp.localizedName
                let tabSwitched = await Task.detached(priority: .userInitiated) {
                    await TerminalTabActivator.activateTabIfApplicable(
                        terminal: effectiveTerminal,
                        bundleId: targetBundleId,
                        appName: targetAppName,
                        appPid: matchedTerminal.pid,
                        cwd: cwd,
                        projectName: trimmedProject,
                        agentType: agentType
                    )
                }.value
                await raiseAndFocusWindow(matchedTerminal.window.element)
                await activateAppSafely(
                    matchedApp,
                    projectName: trimmedProject,
                    cwd: cwd,
                    terminal: effectiveTerminal,
                    skipTabSwitch: tabSwitched || isMainstreamTabTerminal(matchedApp)
                )
                return .switchedPanel
            }
        }

        // 3) Codex 会话若无显式匹配的终端窗口，则定位独立 Codex.app 或 ChatGPT 内嵌 Codex（com.openai.codex）。
        if isCodexLike, !codexApps.isEmpty {
            let codexPids = codexApps.map(\.processIdentifier)
            let matchedCodex: (pid: pid_t, window: AXElementBox)? = await runOnNavigationQueue {
                for pid in codexPids {
                    let appElem = AXUIElementCreateApplication(pid)
                    if let window = findMatchingWindow(appElem: appElem, projectName: trimmedProject, cwd: cwd) {
                        return (pid, AXElementBox(element: window))
                    }
                }
                return nil
            }
            if let matchedCodex,
               let codexApp = codexApps.first(where: { $0.processIdentifier == matchedCodex.pid }) {
                await raiseAndFocusWindow(matchedCodex.window.element)
                await activateAppSafely(codexApp, projectName: trimmedProject, cwd: cwd, terminal: effectiveTerminal)
                return .switchedPanel
            }
            if let codexApp = codexApps.first {
                await activateAppSafely(codexApp, projectName: trimmedProject, cwd: cwd, terminal: effectiveTerminal)
                return .activatedWindow
            }
        }

        guard let targetApp = resolveHostApp(for: agentType, from: runningApps) else {
            return .appNotFound
        }

        let targetPid = targetApp.processIdentifier
        let matchedWindow = await runOnNavigationQueue {
            let appElem = AXUIElementCreateApplication(targetPid)
            return findMatchingWindow(appElem: appElem, projectName: trimmedProject, cwd: cwd)
                .map(AXElementBox.init)
        }
        if let matchedWindow {
            await raiseAndFocusWindow(matchedWindow.element)
        }
        await activateAppSafely(targetApp, projectName: trimmedProject, cwd: cwd, terminal: effectiveTerminal)
        return (matchedWindow != nil || didActivateMultiplexer) ? .switchedPanel : .activatedWindow
    }

    // MARK: - herdr TUI 多路复用器导航

    private static func tryNavigateHerdrSession(
        sessionIds: [String],
        projectName: String,
        cwd: String,
        agentType: String,
        runningApps: [NSRunningApplication]
    ) async -> NavigationOutcome? {
        let regularAppPids = Set(
            runningApps
                .filter { $0.activationPolicy == .regular }
                .map(\.processIdentifier)
        )
        let allAppPids = Set(runningApps.map(\.processIdentifier))

        let result = await Task.detached(priority: .userInitiated) {
            await HerdrNavigator.navigate(
                sessionIds: sessionIds,
                projectName: projectName,
                cwd: cwd,
                agentType: agentType,
                regularAppPids: regularAppPids,
                allAppPids: allAppPids
            )
        }.value

        guard let result, result.switched else {
            return nil
        }

        let targetApp = result.hostAppPid.flatMap { hostPid in
            runningApps.first(where: { $0.processIdentifier == hostPid })
        } ?? resolveHostApp(for: agentType, from: runningApps)

        if let targetApp {
            await activateAppSafely(targetApp, projectName: projectName, cwd: cwd, terminal: nil)
            if AXIsProcessTrusted() {
                let targetPid = targetApp.processIdentifier
                let windowHint = result.windowHint
                let matchedWindow = await runOnNavigationQueue { () -> AXElementBox? in
                    let appElem = AXUIElementCreateApplication(targetPid)
                    let windows = axWindows(of: appElem)
                    guard windows.count > 1 else { return nil }
                    if let hint = windowHint, !hint.isEmpty,
                       let hinted = findMatchingWindow(in: windows, projectName: hint, cwd: "") {
                        return AXElementBox(element: hinted)
                    }
                    if let matched = findMatchingWindow(in: windows, projectName: projectName, cwd: cwd) {
                        return AXElementBox(element: matched)
                    }
                    return windows.first.map(AXElementBox.init)
                }
                if let matchedWindow {
                    await raiseAndFocusWindow(matchedWindow.element)
                }
            }
        }

        return .switchedPanel
    }

    /// 后台静默将 Antigravity SPA 切换到指定会话路由（供灵动岛直批确认卡挂载 DOM 用）：
    /// 全程只发 `kAXPressAction`，绝不调用 `activateApp` 或 `raiseAndFocusWindow` 抢夺用户前台窗口焦点。
    static func switchAntigravityConversationSilently(
        sessionIds: [String],
        projectName: String
    ) async -> Bool {
        guard AXIsProcessTrusted() else { return false }
        let runningApps = NSWorkspace.shared.runningApplications.filter {
            $0.processIdentifier != ProcessInfo.processInfo.processIdentifier
        }
        guard let antigravityApp = resolveHostApp(for: "antigravity", from: runningApps),
              appMatches(antigravityApp, keyword: "antigravity") else {
            return false
        }

        let validIds = dedupedNonEmpty(sessionIds)
        guard !validIds.isEmpty else { return false }
        let trimmedProject = projectName.trimmingCharacters(in: .whitespacesAndNewlines)

        return await findAndPressAntigravityConversation(
            pid: antigravityApp.processIdentifier,
            sessionIds: validIds,
            projectName: trimmedProject,
            raiseWindow: false
        )
    }

    /// 临时后台静默切到目标会话以挂载确认卡/重试卡 DOM，并返回包含切前路由与输入框焦点状态的回执，
    /// 供调用方在交互提交完成后无感切回原会话。全程绝不调用 `activateApp` 或 `raiseAndFocusWindow`。
    static func switchAntigravityConversationTemporarily(
        sessionIds: [String],
        projectName: String
    ) async -> AntigravityRouteSwitchReceipt? {
        guard AXIsProcessTrusted() else { return nil }
        let runningApps = NSWorkspace.shared.runningApplications.filter {
            $0.processIdentifier != ProcessInfo.processInfo.processIdentifier
        }
        guard let antigravityApp = resolveHostApp(for: "antigravity", from: runningApps),
              appMatches(antigravityApp, keyword: "antigravity") else {
            return nil
        }

        let validIds = dedupedNonEmpty(sessionIds)
        guard !validIds.isEmpty else { return nil }
        let trimmedProject = projectName.trimmingCharacters(in: .whitespacesAndNewlines)
        let pid = antigravityApp.processIdentifier

        enum InitialProbeResult: @unchecked Sendable {
            case alreadyMounted
            case ready(AntigravityLinkHit)
            case needTreeBuildDelay
            case expandProject(AXElementBox)
            case notFound
        }

        @Sendable
        nonisolated func probeTree(allowExpandProject: Bool) -> InitialProbeResult {
            let appElem = AXUIElementCreateApplication(pid)
            ensureManualAccessibility(appElem: appElem, pid: pid)

            for window in axWindows(of: appElem) {
                if let activeId = findActiveConversationId(in: window),
                   validIds.contains(activeId) {
                    return .alreadyMounted
                }
            }

            let snapshot = scanAntigravityTree(
                appElem: appElem,
                targetSessionIds: validIds,
                projectName: trimmedProject
            )
            if let hit = snapshot.effectiveMatchedLink ?? matchingLink(sessionIds: validIds, in: snapshot.links) {
                return .ready(hit)
            }
            if snapshot.links.isEmpty && allowExpandProject {
                return .needTreeBuildDelay
            }
            if allowExpandProject, let projectButton = snapshot.projectButton {
                return .expandProject(AXElementBox(element: projectButton.element))
            }
            return .notFound
        }

        var probe = await runOnAXQueue { probeTree(allowExpandProject: true) }
        if case .needTreeBuildDelay = probe {
            try? await Task.sleep(nanoseconds: initialTreeBuildDelayNs)
            probe = await runOnAXQueue { probeTree(allowExpandProject: true) }
        }
        if case let .expandProject(buttonBox) = probe {
            await runOnAXQueue {
                _ = AXUIElementPerformAction(buttonBox.element, kAXPressAction as CFString)
            }
            try? await Task.sleep(nanoseconds: projectExpandDelayNs)
            probe = await runOnAXQueue { probeTree(allowExpandProject: false) }
        }

        let targetHit: AntigravityLinkHit
        switch probe {
        case .alreadyMounted:
            return AntigravityRouteSwitchReceipt(
                pid: pid,
                previousConversationId: nil,
                wasComposerFocused: false,
                didSwitchConversation: false
            )
        case let .ready(hit):
            targetHit = hit
        case .needTreeBuildDelay, .expandProject, .notFound:
            return nil
        }

        struct PreSwitchState: Sendable {
            let alreadyMounted: Bool
            let previousConversationId: String?
            let wasComposerFocused: Bool
            let didPress: Bool
        }

        let preSwitch = await runOnAXQueue { () -> PreSwitchState in
            let appElem = AXUIElementCreateApplication(pid)
            let prevId = findActiveConversationId(in: targetHit.window)
            if let prevId, validIds.contains(prevId) {
                return PreSwitchState(
                    alreadyMounted: true,
                    previousConversationId: prevId,
                    wasComposerFocused: false,
                    didPress: false
                )
            }
            let composerFocused = isComposerFocused(appElem: appElem)
            let pressed = AXUIElementPerformAction(targetHit.element, kAXPressAction as CFString) == .success
            return PreSwitchState(
                alreadyMounted: false,
                previousConversationId: prevId,
                wasComposerFocused: composerFocused,
                didPress: pressed
            )
        }

        if preSwitch.alreadyMounted {
            return AntigravityRouteSwitchReceipt(
                pid: pid,
                previousConversationId: nil,
                wasComposerFocused: false,
                didSwitchConversation: false
            )
        }

        var didPress = preSwitch.didPress
        var didSwitchToTarget = false
        let prevId = preSwitch.previousConversationId

        for attempt in 0..<10 {
            try? await Task.sleep(nanoseconds: 45_000_000)
            let poll = await runOnAXQueue { () -> (mounted: Bool, repressed: Bool) in
                let activeId = findActiveConversationId(in: targetHit.window)
                if let activeId, validIds.contains(activeId) {
                    return (true, false)
                }
                if attempt == 4 {
                    _ = AXUIElementPerformAction(targetHit.element, "AXScrollToVisible" as CFString)
                    let appElem = AXUIElementCreateApplication(pid)
                    let snapshot = scanAntigravityTree(
                        appElem: appElem,
                        targetSessionIds: validIds,
                        projectName: trimmedProject
                    )
                    let freshHit = snapshot.effectiveMatchedLink
                        ?? matchingLink(sessionIds: validIds, in: snapshot.links)
                        ?? targetHit
                    _ = AXUIElementPerformAction(freshHit.element, "AXScrollToVisible" as CFString)
                    let ok = AXUIElementPerformAction(freshHit.element, kAXPressAction as CFString) == .success
                    return (false, ok)
                }
                return (false, false)
            }
            if poll.repressed {
                didPress = true
            }
            if poll.mounted {
                didSwitchToTarget = true
                break
            }
        }

        guard didSwitchToTarget || didPress else {
            return nil
        }

        let didSwitchConversation = prevId.map { !validIds.contains($0) } ?? false
        return AntigravityRouteSwitchReceipt(
            pid: pid,
            previousConversationId: prevId,
            wasComposerFocused: preSwitch.wasComposerFocused,
            didSwitchConversation: didSwitchConversation
        )
    }

    /// 根据切换回执在后台静默切回用户原会话面板，并在条件满足时恢复输入框光标。
    /// 全程绝不调用 `activateApp` 或 `raiseAndFocusWindow`。
    static func restoreAntigravityConversationSilently(
        _ receipt: AntigravityRouteSwitchReceipt,
        previousProjectName: String = "",
        shouldRestoreComposerFocus: Bool
    ) async {
        guard receipt.didSwitchConversation,
              let prevId = receipt.previousConversationId?.trimmingCharacters(in: .whitespacesAndNewlines),
              !prevId.isEmpty,
              AXIsProcessTrusted() else {
            return
        }

        let pid = receipt.pid
        let trimmedPrevProject = previousProjectName.trimmingCharacters(in: .whitespacesAndNewlines)

        var restoredWindowBox: AXElementBox? = await runOnAXQueue {
            let appElem = AXUIElementCreateApplication(pid)
            for window in axWindows(of: appElem) {
                if findActiveConversationId(in: window) == prevId {
                    return AXElementBox(element: window)
                }
            }
            return nil
        }

        if restoredWindowBox == nil {
            _ = await findAndPressAntigravityConversation(
                pid: pid,
                sessionIds: [prevId],
                projectName: trimmedPrevProject,
                raiseWindow: false
            )

            for attempt in 0..<8 {
                try? await Task.sleep(nanoseconds: 45_000_000)
                let matchedWindow = await runOnAXQueue { () -> AXElementBox? in
                    let appElem = AXUIElementCreateApplication(pid)
                    for window in axWindows(of: appElem) {
                        if findActiveConversationId(in: window) == prevId {
                            return AXElementBox(element: window)
                        }
                    }
                    if attempt == 3 {
                        let snapshot = scanAntigravityTree(
                            appElem: appElem,
                            targetSessionIds: [prevId],
                            projectName: trimmedPrevProject
                        )
                        if let hit = snapshot.effectiveMatchedLink ?? matchingLink(sessionIds: [prevId], in: snapshot.links) {
                            _ = AXUIElementPerformAction(hit.element, "AXScrollToVisible" as CFString)
                            _ = AXUIElementPerformAction(hit.element, kAXPressAction as CFString)
                        }
                    }
                    return nil
                }
                if let matchedWindow {
                    restoredWindowBox = matchedWindow
                    break
                }
            }
        }

        guard let restoredWindowBox,
              receipt.wasComposerFocused,
              shouldRestoreComposerFocus else {
            return
        }

        try? await Task.sleep(nanoseconds: 50_000_000)
        await runOnAXQueue {
            guard let webArea = findActiveWebArea(in: restoredWindowBox.element, matchingConversationId: prevId) else {
                return
            }
            if let textArea = findBottomTextArea(in: webArea, maxVisitedNodes: 180) {
                _ = AXUIElementSetAttributeValue(textArea, kAXFocusedAttribute as CFString, kCFBooleanTrue)
            }
        }
    }

    // MARK: - Antigravity 精准切会话 Panel

    private struct AntigravityLinkHit: @unchecked Sendable {
        let element: AXUIElement
        let urlString: String
        let window: AXUIElement
        let isVisible: Bool
    }

    private struct AntigravityTreeSnapshot: @unchecked Sendable {
        var matchedLink: AntigravityLinkHit?
        var fallbackMatchedLink: AntigravityLinkHit?
        var links: [AntigravityLinkHit] = []
        var exactProjectButton: (element: AXUIElement, window: AXUIElement)?
        var fallbackProjectButton: (element: AXUIElement, window: AXUIElement)?
        var sidebarTopAnchor: (element: AXUIElement, window: AXUIElement)?

        var effectiveMatchedLink: AntigravityLinkHit? {
            matchedLink ?? fallbackMatchedLink
        }

        var projectButton: (element: AXUIElement, window: AXUIElement)? {
            exactProjectButton ?? fallbackProjectButton
        }
    }

    private static func waitUntilFrontmost(pid: pid_t, timeoutMs: Int = 320) async {
        guard !isRunningUnderXCTest else { return }
        let stepMs = 25
        let maxAttempts = max(1, timeoutMs / stepMs)
        for _ in 0..<maxAttempts {
            if NSWorkspace.shared.frontmostApplication?.processIdentifier == pid {
                return
            }
            try? await Task.sleep(nanoseconds: UInt64(stepMs) * 1_000_000)
        }
    }

    /// Antigravity 2.40.1+ 本地 Web 容器路由判定：允许 `/c/`、`http(s)://127.0.0.1` / `localhost`、`vscode-file://`、`file://`，
    /// 屏蔽 `data:` 预加载空白 WebArea 与无关外部 URL。
    nonisolated static func isRelevantAntigravityWebAreaURL(_ rawURL: String) -> Bool {
        let trimmed = rawURL.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return false }
        let lower = trimmed.lowercased()
        if lower.hasPrefix("data:") || lower.hasPrefix("about:") {
            return false
        }
        return trimmed.contains("/c/")
            || lower.hasPrefix("http://127.0.0.1:")
            || lower.hasPrefix("http://127.0.0.1/")
            || lower.hasPrefix("https://127.0.0.1:")
            || lower.hasPrefix("https://127.0.0.1/")
            || lower.hasPrefix("http://localhost:")
            || lower.hasPrefix("http://localhost/")
            || lower.hasPrefix("https://localhost:")
            || lower.hasPrefix("https://localhost/")
            || lower.hasPrefix("vscode-file://")
            || lower.hasPrefix("file://")
    }

    /// 校验当前焦点元素是否精确命中目标会话的 `AXLink`，作为发送 Return 键前的硬性安全门禁，
    /// 严防焦点停留在聊天输入框（`AXTextArea`）时误提交草稿。
    nonisolated static func isVerifiedFocusedConversationLink(
        focusedRole: String?,
        focusedURL: String?,
        isSameElement: Bool,
        targetSessionIds: [String]
    ) -> Bool {
        guard focusedRole == "AXLink" else { return false }
        if isSameElement { return true }
        guard let focusedURL, !focusedURL.isEmpty else { return false }
        return targetSessionIds.contains { focusedURL.contains("/c/\($0)") }
    }

    private static func findAndPressAntigravityConversation(
        pid: pid_t,
        sessionIds: [String],
        projectName: String,
        raiseWindow: Bool = true
    ) async -> Bool {
        // 第 0 优先级短路：目标会话已在某个 Antigravity 窗口挂载激活，直接置前窗口即可。
        if !sessionIds.isEmpty {
            let alreadyMountedWindow: AXElementBox? = await runAXWork(interactive: raiseWindow) {
                let appElem = AXUIElementCreateApplication(pid)
                ensureManualAccessibility(appElem: appElem, pid: pid)
                for window in axWindows(of: appElem) {
                    if let activeId = findActiveConversationId(in: window),
                       sessionIds.contains(activeId) {
                        return AXElementBox(element: window)
                    }
                }
                return nil
            }
            if let alreadyMountedWindow {
                if raiseWindow {
                    await raiseAndFocusWindow(alreadyMountedWindow.element)
                }
                return true
            }
        }

        var snapshot = await runAXWork(interactive: raiseWindow) {
            let appElem = AXUIElementCreateApplication(pid)
            ensureManualAccessibility(appElem: appElem, pid: pid)
            return scanAntigravityTree(
                appElem: appElem,
                targetSessionIds: sessionIds,
                projectName: projectName
            )
        }

        // 首次开启 AXManualAccessibility 或从后台刚激活恢复时，Electron 需要短暂时间重建 AXWindow / DOM AX 树
        if snapshot.effectiveMatchedLink == nil && snapshot.links.isEmpty {
            let retryDelaysNs: [UInt64] = [80_000_000, 100_000_000, 120_000_000]
            for delayNs in retryDelaysNs {
                try? await Task.sleep(nanoseconds: delayNs)
                snapshot = await runAXWork(interactive: raiseWindow) {
                    let appElem = AXUIElementCreateApplication(pid)
                    return scanAntigravityTree(
                        appElem: appElem,
                        targetSessionIds: sessionIds,
                        projectName: projectName
                    )
                }
                if snapshot.effectiveMatchedLink != nil || !snapshot.links.isEmpty {
                    break
                }
            }
        }

        if let targetHit = snapshot.effectiveMatchedLink ?? matchingLink(sessionIds: sessionIds, in: snapshot.links) {
            return await activateAntigravityLink(
                pid: pid,
                hit: targetHit,
                targetSessionIds: sessionIds,
                projectName: projectName,
                raiseWindow: raiseWindow
            )
        }

        // 第 1.5 优先级兜底：Antigravity 2.40.1 侧栏采用虚拟列表（约 25 条），向下滚过时顶部近期会话会被卸载；
        // 先将侧栏顶部锚点（Pinned / Recent / New Conversation）滚回可视区再重扫一次。
        if !sessionIds.isEmpty, let topAnchor = snapshot.sidebarTopAnchor {
            let anchorBox = AXElementBox(element: topAnchor.element)
            await runAXWork(interactive: raiseWindow) {
                _ = AXUIElementPerformAction(anchorBox.element, "AXScrollToVisible" as CFString)
            }
            try? await Task.sleep(nanoseconds: 120_000_000)

            let topSnapshot = await runAXWork(interactive: raiseWindow) {
                let appElem = AXUIElementCreateApplication(pid)
                return scanAntigravityTree(
                    appElem: appElem,
                    targetSessionIds: sessionIds,
                    projectName: projectName
                )
            }
            if let targetHit = topSnapshot.effectiveMatchedLink ?? matchingLink(sessionIds: sessionIds, in: topSnapshot.links) {
                return await activateAntigravityLink(
                    pid: pid,
                    hit: targetHit,
                    targetSessionIds: sessionIds,
                    projectName: projectName,
                    raiseWindow: raiseWindow
                )
            }
            if snapshot.projectButton == nil {
                snapshot.exactProjectButton = topSnapshot.exactProjectButton
                snapshot.fallbackProjectButton = topSnapshot.fallbackProjectButton
            }
        }

        // 第 2 优先级兜底：若目标会话所在项目分组处于折叠态，点击项目标题按钮展开后重试一次
        if !sessionIds.isEmpty, let projectButton = snapshot.projectButton {
            if raiseWindow {
                await raiseAndFocusWindow(projectButton.window)
            }
            let buttonBox = AXElementBox(element: projectButton.element)
            await runAXWork(interactive: raiseWindow) {
                _ = AXUIElementPerformAction(buttonBox.element, kAXPressAction as CFString)
            }
            try? await Task.sleep(nanoseconds: projectExpandDelayNs)

            let expandedSnapshot = await runAXWork(interactive: raiseWindow) {
                let appElem = AXUIElementCreateApplication(pid)
                return scanAntigravityTree(
                    appElem: appElem,
                    targetSessionIds: sessionIds,
                    projectName: projectName
                )
            }
            if let targetHit = expandedSnapshot.effectiveMatchedLink ?? matchingLink(sessionIds: sessionIds, in: expandedSnapshot.links) {
                return await activateAntigravityLink(
                    pid: pid,
                    hit: targetHit,
                    targetSessionIds: sessionIds,
                    projectName: projectName,
                    raiseWindow: raiseWindow
                )
            }
        }

        return false
    }

    /// 实证式触发 Antigravity 侧栏会话切换：
    /// - 前台交互跳转（`raiseWindow == true`）：优先用「滚动可见 → `AXFocused` → 严格校验 `kAXFocusedUIElementAttribute` 为目标 `AXLink` → `CGEvent.postToPid(Return)`」适配 Antigravity 2.40.1，并轮询确认路由真实切入；
    /// - 兜底 / 后台静默切换：尝试 `AXScrollToVisible + kAXPressAction` 并轮询确认路由真实切入，不再盲信 `AXPress == .success`。
    private static func activateAntigravityLink(
        pid: pid_t,
        hit: AntigravityLinkHit,
        targetSessionIds: [String],
        projectName: String,
        raiseWindow: Bool
    ) async -> Bool {
        if !targetSessionIds.isEmpty {
            let alreadyActive = await runAXWork(interactive: raiseWindow) {
                let appElem = AXUIElementCreateApplication(pid)
                if let activeId = findActiveConversationId(inApp: appElem) {
                    return targetSessionIds.contains(activeId)
                }
                return false
            }
            if alreadyActive {
                if raiseWindow {
                    await raiseAndFocusWindow(hit.window)
                }
                return true
            }
        }

        var activeHit = hit
        if raiseWindow {
            await raiseAndFocusWindow(activeHit.window)
            await waitUntilFrontmost(pid: pid, timeoutMs: 250)
        }

        if !activeHit.isVisible {
            let elemBox = AXElementBox(element: activeHit.element)
            await runAXWork(interactive: raiseWindow) {
                _ = AXUIElementPerformAction(elemBox.element, "AXScrollToVisible" as CFString)
            }
            try? await Task.sleep(nanoseconds: 50_000_000)
        }

        // 前台模式主路径：AXFocused + 严格焦点安全门禁 + CGEvent.postToPid(Return)（Antigravity 2.40.1 实测 ~100ms 稳健切换）
        if raiseWindow, !targetSessionIds.isEmpty {
            var didTriggerReturn = await tryFocusAndPostReturn(
                pid: pid,
                element: activeHit.element,
                targetSessionIds: targetSessionIds
            )
            // 若滚动或激活导致节点句柄过期，重扫一次获取最新句柄后再试一次
            if !didTriggerReturn {
                let refreshedHit: AntigravityLinkHit? = await runAXWork(interactive: true) {
                    let appElem = AXUIElementCreateApplication(pid)
                    let freshSnapshot = scanAntigravityTree(
                        appElem: appElem,
                        targetSessionIds: targetSessionIds,
                        projectName: projectName
                    )
                    return freshSnapshot.effectiveMatchedLink
                        ?? matchingLink(sessionIds: targetSessionIds, in: freshSnapshot.links)
                }
                if let refreshedHit {
                    activeHit = refreshedHit
                    if !refreshedHit.isVisible {
                        let box = AXElementBox(element: refreshedHit.element)
                        await runAXWork(interactive: true) {
                            _ = AXUIElementPerformAction(box.element, "AXScrollToVisible" as CFString)
                        }
                        try? await Task.sleep(nanoseconds: 50_000_000)
                    }
                    didTriggerReturn = await tryFocusAndPostReturn(
                        pid: pid,
                        element: refreshedHit.element,
                        targetSessionIds: targetSessionIds
                    )
                }
            }

            if didTriggerReturn {
                if await waitForActiveConversation(
                    pid: pid,
                    targetSessionIds: targetSessionIds,
                    interactive: true,
                    attempts: 12,
                    intervalNs: 45_000_000
                ) {
                    return true
                }
            }
        }

        // 兜底 / 旧版 Antigravity / 后台静默路径：AXScrollToVisible + kAXPressAction 并实证路由切换
        let pressBox = AXElementBox(element: activeHit.element)
        let didPress = await runAXWork(interactive: raiseWindow) {
            _ = AXUIElementPerformAction(pressBox.element, "AXScrollToVisible" as CFString)
            return AXUIElementPerformAction(pressBox.element, kAXPressAction as CFString) == .success
        }
        guard didPress else { return false }
        if targetSessionIds.isEmpty {
            return true
        }
        return await waitForActiveConversation(
            pid: pid,
            targetSessionIds: targetSessionIds,
            interactive: raiseWindow,
            attempts: 8,
            intervalNs: 45_000_000
        )
    }

    private static func tryFocusAndPostReturn(
        pid: pid_t,
        element: AXUIElement,
        targetSessionIds: [String]
    ) async -> Bool {
        let box = AXElementBox(element: element)
        let focusSet = await runAXWork(interactive: true) {
            AXUIElementSetAttributeValue(box.element, kAXFocusedAttribute as CFString, kCFBooleanTrue) == .success
        }
        guard focusSet else { return false }
        try? await Task.sleep(nanoseconds: 30_000_000)
        return await runAXWork(interactive: true) {
            let appElem = AXUIElementCreateApplication(pid)
            var focusedValue: CFTypeRef?
            guard AXUIElementCopyAttributeValue(appElem, kAXFocusedUIElementAttribute as CFString, &focusedValue) == .success,
                  let focusedValue,
                  CFGetTypeID(focusedValue) == AXUIElementGetTypeID() else {
                return false
            }
            let focusedElem = unsafeBitCast(focusedValue, to: AXUIElement.self)
            let focusedRole = axStringAttribute(focusedElem, kAXRoleAttribute as CFString)
            let focusedURL = axURLString(focusedElem)
            let isSame = CFEqual(focusedElem, box.element)
            guard isVerifiedFocusedConversationLink(
                focusedRole: focusedRole,
                focusedURL: focusedURL,
                isSameElement: isSame,
                targetSessionIds: targetSessionIds
            ) else {
                return false
            }
            guard let keyDown = CGEvent(keyboardEventSource: nil, virtualKey: 36, keyDown: true),
                  let keyUp = CGEvent(keyboardEventSource: nil, virtualKey: 36, keyDown: false) else {
                return false
            }
            keyDown.postToPid(pid)
            keyUp.postToPid(pid)
            return true
        }
    }

    private static func waitForActiveConversation(
        pid: pid_t,
        targetSessionIds: [String],
        interactive: Bool,
        attempts: Int,
        intervalNs: UInt64
    ) async -> Bool {
        for _ in 0..<attempts {
            try? await Task.sleep(nanoseconds: intervalNs)
            let matched = await runAXWork(interactive: interactive) {
                let appElem = AXUIElementCreateApplication(pid)
                if let activeId = findActiveConversationId(inApp: appElem) {
                    return targetSessionIds.contains(activeId)
                }
                return false
            }
            if matched {
                return true
            }
        }
        return false
    }

    nonisolated private static func matchingLink(
        sessionIds: [String],
        in links: [AntigravityLinkHit]
    ) -> AntigravityLinkHit? {
        for id in sessionIds {
            let needle = "/c/\(id)"
            if let visibleHit = links.first(where: { $0.isVisible && $0.urlString.contains(needle) }) {
                return visibleHit
            }
            if let hit = links.first(where: { $0.urlString.contains(needle) }) {
                return hit
            }
        }
        return nil
    }

    nonisolated private static func scanAntigravityTree(
        appElem: AXUIElement,
        targetSessionIds: [String],
        projectName: String
    ) -> AntigravityTreeSnapshot {
        var snapshot = AntigravityTreeSnapshot()
        var visitedNodes = 0

        for window in axWindows(of: appElem) {
            if snapshot.matchedLink != nil || visitedNodes >= maxVisitedNodes { break }
            traverseAntigravityNode(
                window,
                owningWindow: window,
                depth: 0,
                visitedNodes: &visitedNodes,
                targetSessionIds: targetSessionIds,
                projectName: projectName,
                snapshot: &snapshot
            )
        }

        return snapshot
    }

    nonisolated private static func traverseAntigravityNode(
        _ element: AXUIElement,
        owningWindow: AXUIElement,
        depth: Int,
        visitedNodes: inout Int,
        targetSessionIds: [String],
        projectName: String,
        snapshot: inout AntigravityTreeSnapshot
    ) {
        guard snapshot.matchedLink == nil,
              depth <= maxSearchDepth,
              visitedNodes < maxVisitedNodes else { return }
        visitedNodes += 1

        if let role = axStringAttribute(element, kAXRoleAttribute as CFString) {
            if depth > 0, role == "AXApplication" {
                return
            }
            if role == "AXWebArea",
               let rawURL = axURLString(element)?.trimmingCharacters(in: .whitespacesAndNewlines),
               !rawURL.isEmpty {
                if !isRelevantAntigravityWebAreaURL(rawURL) {
                    return
                }
            } else if role == "AXLink" {
                if let urlString = axURLString(element),
                   urlString.contains("/c/") {
                    let isVisible = isElementVisibleSize(element)
                    let hit = AntigravityLinkHit(
                        element: element,
                        urlString: urlString,
                        window: owningWindow,
                        isVisible: isVisible
                    )
                    snapshot.links.append(hit)
                    if targetSessionIds.contains(where: { urlString.contains("/c/\($0)") }) {
                        if isVisible {
                            snapshot.matchedLink = hit
                            return
                        } else if snapshot.fallbackMatchedLink == nil {
                            snapshot.fallbackMatchedLink = hit
                        }
                    }
                } else if snapshot.sidebarTopAnchor == nil,
                          let desc = axStringAttribute(element, kAXDescriptionAttribute as CFString)?
                              .trimmingCharacters(in: .whitespacesAndNewlines),
                          desc.caseInsensitiveCompare("New Conversation") == .orderedSame {
                    snapshot.sidebarTopAnchor = (element, owningWindow)
                }
            } else if role == "AXButton",
                      let rawTitle = axStringAttribute(element, kAXTitleAttribute as CFString) {
                let title = rawTitle.trimmingCharacters(in: .whitespacesAndNewlines)
                if snapshot.sidebarTopAnchor == nil,
                   title.caseInsensitiveCompare("Pinned") == .orderedSame
                    || title.caseInsensitiveCompare("Recent") == .orderedSame {
                    snapshot.sidebarTopAnchor = (element, owningWindow)
                }
                if !projectName.isEmpty {
                    if snapshot.exactProjectButton == nil, title == projectName {
                        snapshot.exactProjectButton = (element, owningWindow)
                    } else if snapshot.fallbackProjectButton == nil,
                              title.caseInsensitiveCompare(projectName) == .orderedSame {
                        snapshot.fallbackProjectButton = (element, owningWindow)
                    }
                }
            }
        }

        for child in axChildren(element) {
            if snapshot.matchedLink != nil || visitedNodes >= maxVisitedNodes { break }
            traverseAntigravityNode(
                child,
                owningWindow: owningWindow,
                depth: depth + 1,
                visitedNodes: &visitedNodes,
                targetSessionIds: targetSessionIds,
                projectName: projectName,
                snapshot: &snapshot
            )
        }
    }

    // MARK: - 多窗口 IDE / 终端窗口前置

    nonisolated private static func findMatchingWindow(
        appElem: AXUIElement,
        projectName: String,
        cwd: String
    ) -> AXUIElement? {
        let windows = axWindows(of: appElem)
        return findMatchingWindow(in: windows, projectName: projectName, cwd: cwd)
    }

    nonisolated private static func findMatchingWindow(
        in windows: [AXUIElement],
        projectName: String,
        cwd: String
    ) -> AXUIElement? {
        let trimmedCwd = cwd.trimmingCharacters(in: .whitespacesAndNewlines)
        let trimmedProject = projectName.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmedCwd.isEmpty || !trimmedProject.isEmpty else { return nil }
        guard !windows.isEmpty else { return nil }

        if !trimmedCwd.isEmpty,
           let cwdMatch = windows.first(where: { windowMatches($0, needle: trimmedCwd) }) {
            return cwdMatch
        }

        if !trimmedProject.isEmpty,
           let projectMatch = windows.first(where: { windowMatches($0, needle: trimmedProject) }) {
            return projectMatch
        }

        return nil
    }

    nonisolated private static func windowMatches(_ window: AXUIElement, needle: String) -> Bool {
        if let title = axStringAttribute(window, kAXTitleAttribute as CFString),
           title.localizedCaseInsensitiveContains(needle) {
            return true
        }
        if let document = axURLOrStringAttribute(window, kAXDocumentAttribute as CFString) {
            let decoded = document.removingPercentEncoding ?? document
            if document.localizedCaseInsensitiveContains(needle)
                || decoded.localizedCaseInsensitiveContains(needle) {
                return true
            }
        }
        return false
    }

    private static func raiseAndFocusWindow(_ window: AXUIElement) async {
        let windowBox = AXElementBox(element: window)
        await runOnNavigationQueue {
            _ = AXUIElementSetAttributeValue(windowBox.element, kAXMinimizedAttribute as CFString, kCFBooleanFalse)
            _ = AXUIElementPerformAction(windowBox.element, kAXRaiseAction as CFString)
            _ = AXUIElementSetAttributeValue(windowBox.element, kAXMainAttribute as CFString, kCFBooleanTrue)
        }
    }

    // MARK: - 宿主 App 解析与激活

    private static func resolveHostApp(
        for agentType: String,
        from runningApps: [NSRunningApplication]
    ) -> NSRunningApplication? {
        let normalized = agentType.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()

        func firstMatch(keywords: [String], preferActive: Bool) -> NSRunningApplication? {
            let regularApps = runningApps.filter { $0.activationPolicy == .regular }
            let searchPools = regularApps.isEmpty ? [runningApps] : [regularApps, runningApps]

            for pool in searchPools {
                if preferActive {
                    if let active = pool.first(where: { app in
                        app.isActive && keywords.contains { appMatches(app, keyword: $0) }
                    }) {
                        return active
                    }
                }
                for keyword in keywords {
                    if let matched = pool.first(where: { appMatches($0, keyword: keyword) }) {
                        return matched
                    }
                }
            }
            return nil
        }

        if normalized.contains("antigravity")
            || normalized.contains("gemini")
            || normalized.contains("agy") {
            if let antigravity = firstMatch(keywords: ["antigravity"], preferActive: false) {
                return antigravity
            }
            if normalized.contains("antigravity") {
                return nil
            }
        }

        if normalized.contains("codex") || normalized.contains("openai") {
            if let codex = codexDesktopApps(from: runningApps).first {
                return codex
            }
        }

        if normalized.contains("workbuddy") || normalized.contains("codebuddy") || normalized.contains("work-buddy") {
            if let workbuddy = workbuddyDesktopApps(from: runningApps).first {
                return workbuddy
            }
        }

        return firstMatch(keywords: terminalAndIdeKeywords, preferActive: true)
    }

    private static func resolveTerminalApp(
        for hint: TerminalRoutingHint,
        from runningApps: [NSRunningApplication]
    ) -> NSRunningApplication? {
        if let bundleId = hint.termBundleId?.trimmingCharacters(in: .whitespacesAndNewlines),
           !bundleId.isEmpty,
           let matched = runningApps.first(where: {
               $0.bundleIdentifier?.caseInsensitiveCompare(bundleId) == .orderedSame
           }) {
            return matched
        }

        if let hostPid = hint.hostPid, hostPid > 0,
           let matched = runningApps.first(where: { $0.processIdentifier == pid_t(hostPid) }) {
            return matched
        }

        if let program = hint.termProgram?.trimmingCharacters(in: .whitespacesAndNewlines),
           !program.isEmpty {
            let lower = program.lowercased()
            let mappedBundleOrKeyword: String
            switch lower {
            case "apple_terminal", "terminal":
                mappedBundleOrKeyword = "com.apple.Terminal"
            case "iterm.app", "iterm2", "iterm":
                mappedBundleOrKeyword = "iterm"
            case "warpterminal", "warp":
                mappedBundleOrKeyword = "warp"
            case "ghostty":
                mappedBundleOrKeyword = "ghostty"
            case "wezterm":
                mappedBundleOrKeyword = "wezterm"
            case "kitty":
                mappedBundleOrKeyword = "kitty"
            case "cmux":
                mappedBundleOrKeyword = "com.cmuxterm.app"
            case "alacritty":
                mappedBundleOrKeyword = "org.alacritty"
            case "vscode":
                mappedBundleOrKeyword = "com.microsoft.VSCode"
            case "cursor":
                mappedBundleOrKeyword = "com.todesktop.230313mzl4w4u92"
            case "zed":
                mappedBundleOrKeyword = "dev.zed.Zed"
            case "trae":
                mappedBundleOrKeyword = "com.trae.app"
            case "qoder":
                mappedBundleOrKeyword = "com.qoder.ide"
            case "opencode":
                mappedBundleOrKeyword = "ai.opencode.desktop"
            case "codex":
                mappedBundleOrKeyword = "com.openai.codex"
            case "workbuddy", "codebuddy":
                mappedBundleOrKeyword = "workbuddy"
            default:
                mappedBundleOrKeyword = lower
            }

            let regularApps = runningApps.filter { $0.activationPolicy == .regular }
            let searchPools = regularApps.isEmpty ? [runningApps] : [regularApps, runningApps]
            for pool in searchPools {
                if let exact = pool.first(where: {
                    $0.bundleIdentifier?.caseInsensitiveCompare(mappedBundleOrKeyword) == .orderedSame
                }) {
                    return exact
                }
                if let matched = pool.first(where: { appMatches($0, keyword: mappedBundleOrKeyword.lowercased()) }) {
                    return matched
                }
            }
            if lower == "trae",
               let cnTrae = runningApps.first(where: { $0.bundleIdentifier?.caseInsensitiveCompare("cn.trae.app") == .orderedSame }) {
                return cnTrae
            }
            if lower == "qoder",
               let qoderApp = runningApps.first(where: { $0.bundleIdentifier?.caseInsensitiveCompare("com.qoder.app") == .orderedSame }) {
                return qoderApp
            }
        }

        return nil
    }

    private static func hasExplicitCliTerminalContext(_ terminal: TerminalRoutingHint?) -> Bool {
        guard let terminal else { return false }
        let nonEmpty: (String?) -> Bool = {
            guard let val = $0?.trimmingCharacters(in: .whitespacesAndNewlines) else { return false }
            return !val.isEmpty
        }
        if nonEmpty(terminal.tty)
            || nonEmpty(terminal.tmuxPane)
            || nonEmpty(terminal.tmuxClientTty)
            || nonEmpty(terminal.itermSessionId)
            || nonEmpty(terminal.weztermPane)
            || nonEmpty(terminal.kittyWindowId)
            || nonEmpty(terminal.zellijPaneId)
            || nonEmpty(terminal.cmuxSurfaceId) {
            return true
        }
        if let bundle = terminal.termBundleId?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased(),
           !bundle.isEmpty,
           bundle != "com.openai.codex",
           !bundle.contains("workbuddy"),
           !bundle.contains("codebuddy") {
            return true
        }
        if let prog = terminal.termProgram?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased(),
           !prog.isEmpty,
           prog != "codex",
           !prog.contains("workbuddy") {
            return true
        }
        return false
    }

    private static func workbuddyDesktopApps(from runningApps: [NSRunningApplication]) -> [NSRunningApplication] {
        let regularApps = runningApps.filter { $0.activationPolicy == .regular }
        let pool = regularApps.isEmpty ? runningApps : regularApps + runningApps.filter { $0.activationPolicy != .regular }
        return pool.filter { app in
            let bundleId = app.bundleIdentifier?.lowercased() ?? ""
            let name = app.localizedName?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            return bundleId == "com.tencent.workbuddy.mac"
                || bundleId == "com.workbuddy.workbuddy"
                || name.caseInsensitiveCompare("WorkBuddy") == .orderedSame
        }
    }

    private static func codexDesktopApps(from runningApps: [NSRunningApplication]) -> [NSRunningApplication] {
        let regularApps = runningApps.filter { $0.activationPolicy == .regular }
        let pool = regularApps.isEmpty ? runningApps : regularApps + runningApps.filter { $0.activationPolicy != .regular }
        return pool.filter { app in
            let bundleId = app.bundleIdentifier?.lowercased() ?? ""
            let name = app.localizedName?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() ?? ""
            return bundleId == "com.openai.codex" || name == "codex"
        }
    }

    private static func terminalAndIdeApps(from runningApps: [NSRunningApplication]) -> [NSRunningApplication] {
        let regularApps = runningApps.filter { $0.activationPolicy == .regular }
        let pool = regularApps.isEmpty ? runningApps : regularApps
        var ordered: [NSRunningApplication] = []
        var seenPids = Set<pid_t>()

        for app in pool where app.isActive && terminalAndIdeKeywords.contains(where: { appMatches(app, keyword: $0) }) {
            if seenPids.insert(app.processIdentifier).inserted {
                ordered.append(app)
            }
        }
        for keyword in terminalAndIdeKeywords {
            for app in pool where appMatches(app, keyword: keyword) {
                if seenPids.insert(app.processIdentifier).inserted {
                    ordered.append(app)
                }
            }
        }
        return ordered
    }

    private static func appMatches(_ app: NSRunningApplication, keyword: String) -> Bool {
        let bundleId = app.bundleIdentifier?.lowercased() ?? ""
        let name = app.localizedName?.lowercased() ?? ""
        return bundleId.contains(keyword) || name.contains(keyword)
    }

    private static func isGhosttyApp(_ app: NSRunningApplication) -> Bool {
        let bundleId = app.bundleIdentifier?.lowercased() ?? ""
        let name = app.localizedName?.lowercased() ?? ""
        return bundleId == "com.mitchellh.ghostty" || name == "ghostty"
    }

    private static func isMainstreamTabTerminal(_ app: NSRunningApplication) -> Bool {
        let bundleId = app.bundleIdentifier?.lowercased() ?? ""
        let name = app.localizedName?.lowercased() ?? ""
        return bundleId == "com.mitchellh.ghostty"
            || name == "ghostty"
            || bundleId.contains("iterm")
            || name.contains("iterm")
            || bundleId == "com.apple.terminal"
            || name == "terminal"
    }

    private static func mergeTerminalHint(
        _ base: TerminalRoutingHint?,
        with resolved: LiveTerminalProcessResolver.ResolvedLiveTerminal,
        preferResolvedHostPid: Bool
    ) -> TerminalRoutingHint {
        let existingTty = base?.tty?.trimmingCharacters(in: .whitespacesAndNewlines)
        let mergedTty = (existingTty?.isEmpty == false) ? existingTty : resolved.tty
        let mergedHostPid: Int? = {
            if preferResolvedHostPid {
                return Int(resolved.appPid)
            }
            if let existingHostPid = base?.hostPid, existingHostPid > 0 {
                return existingHostPid
            }
            return Int(resolved.appPid)
        }()
        return TerminalRoutingHint(
            termProgram: base?.termProgram,
            termBundleId: base?.termBundleId,
            tty: mergedTty,
            tmuxPane: base?.tmuxPane,
            tmuxClientTty: base?.tmuxClientTty,
            itermSessionId: base?.itermSessionId,
            weztermPane: base?.weztermPane,
            kittyWindowId: base?.kittyWindowId,
            zellijPaneId: base?.zellijPaneId,
            cmuxSurfaceId: base?.cmuxSurfaceId,
            hostPid: mergedHostPid
        )
    }

    /// 统一宿主激活入口：对 Ghostty 严禁直接调 `app.activate()` 触发 Quick Terminal，
    /// 而是优先通过 AXUIElement 提升/解最小化普通窗口并用 `openApplication` 无感置前。
    private static func activateAppSafely(
        _ app: NSRunningApplication,
        projectName: String,
        cwd: String,
        terminal: TerminalRoutingHint?,
        skipTabSwitch: Bool = false
    ) async {
        guard !isRunningUnderXCTest else { return }
        if isGhosttyApp(app) {
            await activateGhosttySafely(
                app: app,
                projectName: projectName,
                cwd: cwd,
                terminal: terminal,
                skipTabSwitch: skipTabSwitch
            )
            return
        }
        if app.isHidden {
            app.unhide()
        }
        await activateApp(app)
    }

    private static func activateGhosttySafely(
        app: NSRunningApplication,
        projectName: String,
        cwd: String,
        terminal: TerminalRoutingHint?,
        skipTabSwitch: Bool = false
    ) async {
        if app.isHidden {
            app.unhide()
        }

        var hasNormalWindow = skipTabSwitch
        if !skipTabSwitch {
            let pid = app.processIdentifier
            let axResult: (hasNormalWindow: Bool, targetWindow: AXElementBox?) = await runOnNavigationQueue {
                guard AXIsProcessTrusted() else { return (false, nil) }
                let appElem = AXUIElementCreateApplication(pid)
                let allWindows = axWindows(of: appElem)
                let normalWindows = allWindows.filter { window in
                    let subrole = axStringAttribute(window, kAXSubroleAttribute as CFString)
                    if subrole == "AXStandardWindow" { return true }
                    if subrole == "AXFloatingWindow" || subrole == "AXSystemDialog" { return false }
                    let title = axStringAttribute(window, kAXTitleAttribute as CFString) ?? ""
                    return !title.isEmpty
                }
                guard !normalWindows.isEmpty else { return (false, nil) }

                let targetWindow = findMatchingWindow(in: normalWindows, projectName: projectName, cwd: cwd)
                    ?? normalWindows.first
                if let targetWindow {
                    var minValue: CFTypeRef?
                    if AXUIElementCopyAttributeValue(targetWindow, kAXMinimizedAttribute as CFString, &minValue) == .success,
                       let minimized = minValue as? Bool,
                       minimized {
                        _ = AXUIElementSetAttributeValue(targetWindow, kAXMinimizedAttribute as CFString, kCFBooleanFalse)
                    }
                }
                return (true, targetWindow.map(AXElementBox.init))
            }
            hasNormalWindow = axResult.hasNormalWindow
            if let targetWindowBox = axResult.targetWindow {
                await raiseAndFocusWindow(targetWindowBox.element)
            }

            _ = await Task.detached(priority: .userInitiated) {
                await TerminalTabActivator.activateGhosttyTab(
                    cwd: cwd,
                    projectName: projectName,
                    terminal: terminal,
                    allowAppleScriptActivate: hasNormalWindow
                )
            }.value
        }

        if let bundleURL = app.bundleURL
            ?? NSWorkspace.shared.urlForApplication(withBundleIdentifier: "com.mitchellh.ghostty") {
            let config = NSWorkspace.OpenConfiguration()
            config.activates = true
            _ = try? await NSWorkspace.shared.openApplication(at: bundleURL, configuration: config)
            return
        }

        // 仅在实在无任何普通窗口且无法通过 openApplication 唤起时才温和激活
        if !hasNormalWindow {
            await activateApp(app)
        }
    }

    private static func activateApp(_ app: NSRunningApplication) async {
        guard !isRunningUnderXCTest else { return }
        if app.isHidden {
            app.unhide()
        }
        if #available(macOS 14.0, *), NSApp.isActive {
            NSApp.yieldActivation(to: app)
        }
        _ = app.activate()
        let pid = app.processIdentifier
        await runOnNavigationQueue {
            guard AXIsProcessTrusted() else { return }
            let appElem = AXUIElementCreateApplication(pid)
            _ = AXUIElementSetAttributeValue(appElem, kAXFrontmostAttribute as CFString, kCFBooleanTrue)
        }
        // macOS 14+ 协同激活机制下，后台 LSUIElement / 非激活面板调用 `app.activate()`
        // 常被系统静默忽略且仍返回 true；若目标 App 仍未置前，必须通过 LaunchServices
        // `NSWorkspace.openApplication` 显式激活（跨 Space 有效且不依赖辅助功能权限）。
        let isAlreadyFrontmost = NSWorkspace.shared.frontmostApplication?.processIdentifier == pid
        if (!app.isActive || !isAlreadyFrontmost), let bundleURL = app.bundleURL {
            let config = NSWorkspace.OpenConfiguration()
            config.activates = true
            _ = try? await NSWorkspace.shared.openApplication(at: bundleURL, configuration: config)
        }
    }

    // MARK: - AX 属性读取工具

    nonisolated private static func findActiveConversationId(inApp appElem: AXUIElement) -> String? {
        for window in axWindows(of: appElem) {
            if let activeId = findActiveConversationId(in: window) {
                return activeId
            }
        }
        return nil
    }

    nonisolated private static func findActiveConversationId(in window: AXUIElement) -> String? {
        findActiveWebAreaAndId(in: window, matchingConversationId: nil)?.conversationId
    }

    nonisolated private static func findActiveWebArea(
        in window: AXUIElement,
        matchingConversationId targetId: String
    ) -> AXUIElement? {
        findActiveWebAreaAndId(in: window, matchingConversationId: targetId)?.webArea
    }

    nonisolated private static func findActiveWebAreaAndId(
        in window: AXUIElement,
        matchingConversationId targetId: String?
    ) -> (webArea: AXUIElement, conversationId: String)? {
        var visitedNodes = 0
        var queue: [(element: AXUIElement, depth: Int)] = [(window, 0)]
        var head = 0
        let maxDepth = 12
        let maxNodes = 120
        let leafRoles: Set<String> = [
            "AXButton", "AXLink", "AXStaticText", "AXTextArea", "AXTextField",
            "AXRadioButton", "AXCheckBox", "AXImage", "AXMenuItem",
        ]

        while head < queue.count, visitedNodes < maxNodes {
            let (element, depth) = queue[head]
            head += 1
            guard depth <= maxDepth else { continue }
            visitedNodes += 1

            let role = axStringAttribute(element, kAXRoleAttribute as CFString)
            if depth > 0, role == "AXApplication" {
                continue
            }
            if role == "AXWebArea" {
                if let rawURL = axURLString(element)?.trimmingCharacters(in: .whitespacesAndNewlines),
                   !rawURL.isEmpty {
                    if let convId = extractConversationId(from: rawURL) {
                        if targetId == nil || targetId == convId {
                            return (element, convId)
                        }
                        continue
                    }
                    if !isRelevantAntigravityWebAreaURL(rawURL) {
                        continue
                    }
                }
            } else if let role, leafRoles.contains(role) {
                continue
            }

            if depth < maxDepth {
                for child in axChildren(element).reversed() {
                    queue.append((child, depth + 1))
                }
            }
        }
        return nil
    }

    nonisolated private static func extractConversationId(from url: String) -> String? {
        guard let range = url.range(of: "/c/") else { return nil }
        let rest = url[range.upperBound...]
        let endIdx = rest.firstIndex(where: { $0 == "?" || $0 == "#" || $0 == "/" || $0.isWhitespace }) ?? rest.endIndex
        let candidate = String(rest[..<endIdx]).trimmingCharacters(in: .whitespacesAndNewlines)
        return candidate.isEmpty ? nil : candidate
    }

    nonisolated private static func isComposerFocused(appElem: AXUIElement) -> Bool {
        var focusedValue: CFTypeRef?
        guard AXUIElementCopyAttributeValue(appElem, kAXFocusedUIElementAttribute as CFString, &focusedValue) == .success,
              let focusedValue,
              CFGetTypeID(focusedValue) == AXUIElementGetTypeID() else {
            return false
        }
        let focusedElem = unsafeBitCast(focusedValue, to: AXUIElement.self)
        let role = axStringAttribute(focusedElem, kAXRoleAttribute as CFString)
        return role == "AXTextArea" || role == "AXTextField"
    }

    nonisolated private static func findBottomTextArea(
        in element: AXUIElement,
        maxVisitedNodes: Int = 180
    ) -> AXUIElement? {
        var visitedNodes = 0
        func dfs(_ node: AXUIElement, depth: Int) -> AXUIElement? {
            guard depth <= maxSearchDepth, visitedNodes < maxVisitedNodes else { return nil }
            visitedNodes += 1
            if axStringAttribute(node, kAXRoleAttribute as CFString) == "AXTextArea" {
                return node
            }
            for child in axChildren(node).reversed() {
                if visitedNodes >= maxVisitedNodes { break }
                if let found = dfs(child, depth: depth + 1) {
                    return found
                }
            }
            return nil
        }
        return dfs(element, depth: 0)
    }

    nonisolated private static func isElementVisibleSize(_ element: AXUIElement) -> Bool {
        var value: CFTypeRef?
        guard AXUIElementCopyAttributeValue(element, kAXSizeAttribute as CFString, &value) == .success,
              let value,
              CFGetTypeID(value) == AXValueGetTypeID() else {
            return false
        }
        let axValue = unsafeBitCast(value, to: AXValue.self)
        var size = CGSize.zero
        guard AXValueGetValue(axValue, .cgSize, &size) else {
            return false
        }
        return size.width > 1 && size.height > 1
    }

    nonisolated fileprivate static func axWindows(of appElem: AXUIElement) -> [AXUIElement] {
        var value: CFTypeRef?
        guard AXUIElementCopyAttributeValue(appElem, kAXWindowsAttribute as CFString, &value) == .success,
              let windows = value as? [AXUIElement] else {
            return []
        }
        var standardWindows: [AXUIElement] = []
        var otherWindows: [AXUIElement] = []
        for window in windows {
            guard axStringAttribute(window, kAXRoleAttribute as CFString) == "AXWindow" else {
                continue
            }
            if axStringAttribute(window, kAXSubroleAttribute as CFString) == "AXStandardWindow" {
                standardWindows.append(window)
            } else {
                otherWindows.append(window)
            }
        }
        return standardWindows + otherWindows
    }

    nonisolated fileprivate static func axChildren(_ elem: AXUIElement) -> [AXUIElement] {
        var value: CFTypeRef?
        guard AXUIElementCopyAttributeValue(elem, kAXChildrenAttribute as CFString, &value) == .success,
              let children = value as? [AXUIElement] else {
            return []
        }
        return children
    }

    nonisolated fileprivate static func axStringAttribute(_ elem: AXUIElement, _ attribute: CFString) -> String? {
        var value: CFTypeRef?
        guard AXUIElementCopyAttributeValue(elem, attribute, &value) == .success,
              let str = value as? String else {
            return nil
        }
        return str
    }

    nonisolated private static func axURLString(_ elem: AXUIElement) -> String? {
        axURLOrStringAttribute(elem, "AXURL" as CFString)
    }

    nonisolated private static func axURLOrStringAttribute(_ elem: AXUIElement, _ attribute: CFString) -> String? {
        var value: CFTypeRef?
        guard AXUIElementCopyAttributeValue(elem, attribute, &value) == .success,
              let value else {
            return nil
        }
        if let url = value as? URL {
            return url.absoluteString
        }
        if let str = value as? String {
            return str
        }
        return nil
    }

    private static func dedupedNonEmpty(_ rawIds: [String]) -> [String] {
        var seen = Set<String>()
        return rawIds
            .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
            .filter { !$0.isEmpty && seen.insert($0).inserted }
    }
}

// MARK: - 后台 herdr CLI 与进程树探测（非 MainActor）

private enum HerdrNavigator {
    struct NavigationResult: Sendable {
        let switched: Bool
        let hostAppPid: pid_t?
        let windowHint: String?
    }

    private struct SubprocessResult: Sendable {
        let terminationStatus: Int32
        let stdout: Data
        let stderr: Data
        let timedOut: Bool
    }

    private final class SubprocessState: @unchecked Sendable {
        private let lock = NSLock()
        private var didResume = false
        private var stdout = Data()
        private var stderr = Data()
        private var timeoutItem: DispatchWorkItem?
        private let continuation: CheckedContinuation<SubprocessResult?, Never>

        init(continuation: CheckedContinuation<SubprocessResult?, Never>) {
            self.continuation = continuation
        }

        func setTimeoutItem(_ item: DispatchWorkItem) {
            lock.lock()
            let alreadyDone = didResume
            if !alreadyDone {
                timeoutItem = item
            }
            lock.unlock()
            if alreadyDone {
                item.cancel()
            }
        }

        func setStdout(_ data: Data) {
            lock.lock()
            stdout = data
            lock.unlock()
        }

        func setStderr(_ data: Data) {
            lock.lock()
            stderr = data
            lock.unlock()
        }

        func complete(status: Int32) {
            lock.lock()
            guard !didResume else {
                lock.unlock()
                return
            }
            didResume = true
            let out = stdout
            let err = stderr
            let item = timeoutItem
            timeoutItem = nil
            lock.unlock()

            item?.cancel()
            continuation.resume(
                returning: SubprocessResult(
                    terminationStatus: status,
                    stdout: out,
                    stderr: err,
                    timedOut: false
                )
            )
        }

        func timeout(process: Process) {
            lock.lock()
            guard !didResume else {
                lock.unlock()
                return
            }
            didResume = true
            timeoutItem = nil
            lock.unlock()

            if process.isRunning {
                process.terminate()
            }
            continuation.resume(
                returning: SubprocessResult(
                    terminationStatus: -1,
                    stdout: Data(),
                    stderr: Data(),
                    timedOut: true
                )
            )
        }

        func fail() {
            lock.lock()
            guard !didResume else {
                lock.unlock()
                return
            }
            didResume = true
            let item = timeoutItem
            timeoutItem = nil
            lock.unlock()

            item?.cancel()
            continuation.resume(returning: nil)
        }
    }

    private struct HerdrPaneListResponse: Decodable {
        let result: ResultBody?

        struct ResultBody: Decodable {
            let panes: [HerdrPane]
        }
    }

    private struct HerdrPane: Decodable {
        let pane_id: String
        let tab_id: String?
        let workspace_id: String
        let label: String?
        let cwd: String?
        let foreground_cwd: String?
        let agent: String?
        let agent_status: String?
        let focused: Bool?
        let agent_session: AgentSession?

        struct AgentSession: Decodable {
            let agent: String?
            let kind: String?
            let value: String?
        }
    }

    private struct HerdrWorkspaceListResponse: Decodable {
        let result: ResultBody?

        struct ResultBody: Decodable {
            let workspaces: [HerdrWorkspace]
        }
    }

    private struct HerdrWorkspace: Decodable {
        let workspace_id: String
        let active_tab_id: String?
        let label: String?
    }

    private static let nonInteractiveSubcommands: Set<String> = [
        "server", "pane", "agent", "workspace", "tab", "worktree",
        "notification", "status", "api", "completion", "config",
        "channel", "machine", "integration", "update", "session",
    ]

    private static let valueFlags: Set<String> = [
        "--session", "-s", "--socket", "--config", "-c",
    ]

    private static let activeAgentStatuses: Set<String> = [
        "blocked", "working", "done",
    ]

    static func navigate(
        sessionIds: [String],
        projectName: String,
        cwd: String,
        agentType: String,
        regularAppPids: Set<pid_t>,
        allAppPids: Set<pid_t>
    ) async -> NavigationResult? {
        let ppidByPid: [pid_t: pid_t]
        let interactiveClientPids: [pid_t]

        if let libprocSnapshot = scanProcessesViaLibproc() {
            ppidByPid = libprocSnapshot.ppidByPid
            interactiveClientPids = libprocSnapshot.interactiveHerdrClientPids
        } else {
            guard let psResult = await runSubprocess(
                executablePath: "/bin/ps",
                arguments: ["-ax", "-o", "pid=,ppid=,tty=,args="]
            ), !psResult.timedOut, psResult.terminationStatus == 0 else {
                return nil
            }
            let psText = String(data: psResult.stdout, encoding: .utf8) ?? ""
            let parsed = parseProcessTable(psText)
            ppidByPid = parsed.ppidByPid
            interactiveClientPids = parsed.interactiveClientPids
        }

        guard !interactiveClientPids.isEmpty else {
            return nil
        }

        let hostAppPid = resolveHostAppPid(
            for: interactiveClientPids,
            ppidByPid: ppidByPid,
            regularAppPids: regularAppPids,
            allAppPids: allAppPids
        )

        let socketPath = resolveHerdrSocketPath()
        var cachedHerdrPath: String?
        func herdrBinaryPath() -> String? {
            if let cachedHerdrPath { return cachedHerdrPath }
            let resolved = resolveHerdrBinaryPath()
            cachedHerdrPath = resolved
            return resolved
        }

        guard let panes = await fetchPanes(socketPath: socketPath, resolveBinaryPath: herdrBinaryPath) else {
            return nil
        }

        let homePath = normalizePath(FileManager.default.homeDirectoryForCurrentUser.path)
        let normalizedTargetCwd = normalizePath(cwd)
        let canonicalTargetAgent = canonicalAgentName(agentType)

        var bestPane: HerdrPane?
        var bestBaseScore = 0
        var bestTotalScore = 0

        for pane in panes {
            let baseScore = computePaneBaseScore(
                pane: pane,
                sessionIds: sessionIds,
                projectName: projectName,
                normalizedTargetCwd: normalizedTargetCwd,
                homePath: homePath
            )
            guard baseScore > 0 else { continue }

            let totalScore = baseScore + computePaneTieBreaker(
                pane: pane,
                canonicalTargetAgent: canonicalTargetAgent
            )
            let isBetter = bestPane == nil
                || totalScore > bestTotalScore
                || (totalScore == bestTotalScore && (pane.focused ?? false) && !(bestPane?.focused ?? false))
            if isBetter {
                bestPane = pane
                bestBaseScore = baseScore
                bestTotalScore = totalScore
            }
        }

        if let bestPane, bestBaseScore > 0 {
            let focused = await focusPane(
                bestPane,
                socketPath: socketPath,
                resolveBinaryPath: herdrBinaryPath
            )
            let hint = bestPane.label?.trimmingCharacters(in: .whitespacesAndNewlines)
            return focused
                ? NavigationResult(switched: true, hostAppPid: hostAppPid, windowHint: hint)
                : nil
        }

        if !projectName.isEmpty, projectName != "~" {
            if let matchedLabel = await focusMatchingWorkspace(
                projectName: projectName,
                socketPath: socketPath,
                resolveBinaryPath: herdrBinaryPath
            ) {
                return NavigationResult(switched: true, hostAppPid: hostAppPid, windowHint: matchedLabel)
            }
        }

        return nil
    }

    private static func scanProcessesViaLibproc() -> (ppidByPid: [pid_t: pid_t], interactiveHerdrClientPids: [pid_t])? {
        let estimated = proc_listallpids(nil, 0)
        guard estimated > 0 else {
            return nil
        }

        var pids = [pid_t](repeating: 0, count: Int(estimated) + 64)
        // proc_listallpids 返回的是写入的 PID 个数（不是字节数），不能再除以 sizeof(pid_t)，
        // 否则只扫描前 25% 的进程，系统进程数较多时会漏掉排在后面的 herdr 客户端进程。
        let actualCount = pids.withUnsafeMutableBytes { buf in
            proc_listallpids(buf.baseAddress, Int32(buf.count))
        }
        guard actualCount > 0 else {
            return nil
        }

        let count = min(pids.count, Int(actualCount))
        let infoSize = Int32(MemoryLayout<proc_bsdinfo>.size)

        var ppidByPid: [pid_t: pid_t] = [:]
        ppidByPid.reserveCapacity(count)
        var interactiveHerdrClientPids: [pid_t] = []

        for index in 0..<count {
            let pid = pids[index]
            guard pid > 0 else { continue }

            var info = proc_bsdinfo()
            let readSize = proc_pidinfo(pid, PROC_PIDTBSDINFO, 0, &info, infoSize)
            guard readSize == infoSize else { continue }

            ppidByPid[pid] = pid_t(info.pbi_ppid)

            let hasTty = info.e_tdev != UInt32.max && info.e_tdev != 0
            guard hasTty else { continue }

            let name = extractCString(info.pbi_name)
            let procName = name.isEmpty ? extractCString(info.pbi_comm) : name
            if procName == "herdr" {
                interactiveHerdrClientPids.append(pid)
            }
        }

        return (ppidByPid, interactiveHerdrClientPids)
    }

    private static func extractCString<T>(_ tuple: T) -> String {
        withUnsafeBytes(of: tuple) { rawBuffer in
            let bytes = rawBuffer.prefix(while: { $0 != 0 })
            return String(decoding: bytes, as: UTF8.self)
        }
    }

    private static func resolveHerdrSocketPath() -> String {
        if let configPath = ProcessInfo.processInfo.environment["HERDR_CONFIG_PATH"]?
            .trimmingCharacters(in: .whitespacesAndNewlines),
           !configPath.isEmpty {
            return URL(fileURLWithPath: configPath)
                .deletingLastPathComponent()
                .appendingPathComponent("herdr.sock")
                .path
        }
        return FileManager.default.homeDirectoryForCurrentUser
            .appendingPathComponent(".config/herdr/herdr.sock")
            .path
    }

    private static func herdrSocketRPC(
        socketPath: String,
        requestJSON: [String: Any],
        timeoutMs: Int = 400
    ) -> Data? {
        guard FileManager.default.fileExists(atPath: socketPath) else {
            return nil
        }

        var addr = sockaddr_un()
        let pathBytes = Array(socketPath.utf8)
        guard pathBytes.count < MemoryLayout.size(ofValue: addr.sun_path) else {
            return nil
        }

        addr.sun_len = UInt8(MemoryLayout<sockaddr_un>.size)
        addr.sun_family = sa_family_t(AF_UNIX)
        withUnsafeMutableBytes(of: &addr.sun_path) { dest in
            dest.initializeMemory(as: UInt8.self, repeating: 0)
            pathBytes.withUnsafeBytes { src in
                dest.copyMemory(from: src)
            }
        }

        let fd = Darwin.socket(AF_UNIX, SOCK_STREAM, 0)
        guard fd >= 0 else { return nil }
        defer { Darwin.close(fd) }

        var one: Int32 = 1
        _ = setsockopt(fd, SOL_SOCKET, SO_NOSIGPIPE, &one, socklen_t(MemoryLayout<Int32>.size))

        var tv = timeval(
            tv_sec: timeoutMs / 1000,
            tv_usec: Int32((timeoutMs % 1000) * 1000)
        )
        _ = setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &tv, socklen_t(MemoryLayout<timeval>.size))
        _ = setsockopt(fd, SOL_SOCKET, SO_SNDTIMEO, &tv, socklen_t(MemoryLayout<timeval>.size))

        let connectResult = withUnsafePointer(to: &addr) { ptr in
            ptr.withMemoryRebound(to: sockaddr.self, capacity: 1) { sockPtr in
                Darwin.connect(fd, sockPtr, socklen_t(MemoryLayout<sockaddr_un>.size))
            }
        }
        guard connectResult == 0 else { return nil }

        guard var payload = try? JSONSerialization.data(withJSONObject: requestJSON) else {
            return nil
        }
        payload.append(0x0A)

        let writeSucceeded = payload.withUnsafeBytes { rawBuffer -> Bool in
            guard let base = rawBuffer.baseAddress else { return false }
            var totalSent = 0
            while totalSent < rawBuffer.count {
                let sent = Darwin.send(fd, base.advanced(by: totalSent), rawBuffer.count - totalSent, 0)
                if sent < 0 {
                    if errno == EINTR { continue }
                    return false
                }
                if sent == 0 { return false }
                totalSent += sent
            }
            return true
        }
        guard writeSucceeded else { return nil }
        _ = Darwin.shutdown(fd, SHUT_WR)

        var response = Data()
        var chunk = [UInt8](repeating: 0, count: 16 * 1024)
        let maxResponseBytes = 1024 * 1024

        while response.count < maxResponseBytes {
            let remaining = maxResponseBytes - response.count
            let toRead = min(chunk.count, remaining)
            let bytesRead = chunk.withUnsafeMutableBytes { buf in
                Darwin.recv(fd, buf.baseAddress, toRead, 0)
            }
            if bytesRead < 0 {
                if errno == EINTR { continue }
                return nil
            }
            if bytesRead == 0 {
                break
            }
            response.append(chunk, count: bytesRead)
        }

        guard !response.isEmpty else { return nil }
        if let newlineIndex = response.firstIndex(of: 0x0A) {
            return response.prefix(upTo: newlineIndex)
        }
        return response
    }

    private static func isHerdrSocketSuccess(_ data: Data?) -> Bool {
        guard let data,
              let dict = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] else {
            return false
        }
        let hasResult = (dict["result"] != nil) && !(dict["result"] is NSNull)
        let hasError = (dict["error"] != nil) && !(dict["error"] is NSNull)
        return hasResult && !hasError
    }

    private static func fetchPanes(
        socketPath: String,
        resolveBinaryPath: () -> String?
    ) async -> [HerdrPane]? {
        if let socketData = herdrSocketRPC(
            socketPath: socketPath,
            requestJSON: ["id": "1", "method": "pane.list", "params": [:]]
        ) {
            guard isHerdrSocketSuccess(socketData) else { return nil }
            return (try? JSONDecoder().decode(HerdrPaneListResponse.self, from: socketData))?
                .result?.panes ?? []
        }

        guard let herdrPath = resolveBinaryPath(),
              let paneResult = await runSubprocess(
                  executablePath: herdrPath,
                  arguments: ["pane", "list"]
              ), !paneResult.timedOut, paneResult.terminationStatus == 0 else {
            return nil
        }

        return (try? JSONDecoder().decode(HerdrPaneListResponse.self, from: paneResult.stdout))?
            .result?.panes ?? []
    }

    private static func resolveHerdrBinaryPath() -> String? {
        let fm = FileManager.default
        var candidates: [String] = [
            fm.homeDirectoryForCurrentUser.appendingPathComponent(".local/bin/herdr").path,
            "/opt/homebrew/bin/herdr",
            "/usr/local/bin/herdr",
        ]
        if let pathEnv = ProcessInfo.processInfo.environment["PATH"] {
            for dir in pathEnv.split(separator: ":") where !dir.isEmpty {
                candidates.append(URL(fileURLWithPath: String(dir)).appendingPathComponent("herdr").path)
            }
        }
        var seen = Set<String>()
        for candidate in candidates where seen.insert(candidate).inserted {
            var isDir: ObjCBool = false
            if fm.fileExists(atPath: candidate, isDirectory: &isDir),
               !isDir.boolValue,
               fm.isExecutableFile(atPath: candidate) {
                return candidate
            }
        }
        return nil
    }

    private static func parseProcessTable(
        _ output: String
    ) -> (ppidByPid: [pid_t: pid_t], interactiveClientPids: [pid_t]) {
        var ppidByPid: [pid_t: pid_t] = [:]
        var interactiveClientPids: [pid_t] = []

        for rawLine in output.split(whereSeparator: \.isNewline) {
            let line = rawLine.trimmingCharacters(in: .whitespaces)
            guard !line.isEmpty else { continue }

            let fields = line.split(
                maxSplits: 3,
                omittingEmptySubsequences: true,
                whereSeparator: { $0 == " " || $0 == "\t" }
            )
            guard fields.count == 4,
                  let pid = pid_t(fields[0]),
                  let ppid = pid_t(fields[1]) else {
                continue
            }

            ppidByPid[pid] = ppid

            let tty = String(fields[2])
            guard !tty.isEmpty, tty != "??", tty != "?" else {
                continue
            }

            let args = String(fields[3]).trimmingCharacters(in: .whitespaces)
            if isInteractiveHerdrClient(args: args) {
                interactiveClientPids.append(pid)
            }
        }

        return (ppidByPid, interactiveClientPids)
    }

    private static func isInteractiveHerdrClient(args: String) -> Bool {
        let tokens = args
            .split(omittingEmptySubsequences: true, whereSeparator: { $0 == " " || $0 == "\t" })
            .map(String.init)
        guard let execToken = tokens.first,
              (execToken as NSString).lastPathComponent == "herdr" else {
            return false
        }

        var positional: [String] = []
        var index = 1
        while index < tokens.count {
            let token = tokens[index]
            if token.hasPrefix("-") {
                if valueFlags.contains(token), !token.contains("=") {
                    index += 2
                } else {
                    index += 1
                }
                continue
            }
            positional.append(token)
            index += 1
        }

        guard let firstPositional = positional.first else {
            return true
        }
        if firstPositional == "session",
           positional.count >= 2,
           positional[1] == "attach" {
            return true
        }
        return !nonInteractiveSubcommands.contains(firstPositional)
    }

    private static func resolveHostAppPid(
        for clientPids: [pid_t],
        ppidByPid: [pid_t: pid_t],
        regularAppPids: Set<pid_t>,
        allAppPids: Set<pid_t>
    ) -> pid_t? {
        var fallbackPid: pid_t?

        for clientPid in clientPids {
            var current = clientPid
            var visited = Set<pid_t>()

            for _ in 0..<16 {
                guard current > 1, visited.insert(current).inserted,
                      let parent = ppidByPid[current],
                      parent > 0, parent != current else {
                    break
                }
                if regularAppPids.contains(parent) {
                    return parent
                }
                if fallbackPid == nil, allAppPids.contains(parent) {
                    fallbackPid = parent
                }
                current = parent
            }
        }

        return fallbackPid
    }

    private static func computePaneBaseScore(
        pane: HerdrPane,
        sessionIds: [String],
        projectName: String,
        normalizedTargetCwd: String,
        homePath: String
    ) -> Int {
        var baseScore = 0

        if let sessionValue = pane.agent_session?.value,
           sessionIds.contains(where: { $0.count >= 6 && sessionValue.localizedCaseInsensitiveContains($0) }) {
            baseScore = max(baseScore, 1000)
        }

        let normalizedForegroundCwd = normalizePath(pane.foreground_cwd)
        let normalizedPaneCwd = normalizePath(pane.cwd)

        if !normalizedTargetCwd.isEmpty,
           normalizedForegroundCwd == normalizedTargetCwd || normalizedPaneCwd == normalizedTargetCwd {
            baseScore = max(baseScore, 500)
        } else if !normalizedTargetCwd.isEmpty,
                  normalizedTargetCwd != homePath,
                  pathBoundaryMatches(normalizedForegroundCwd, normalizedTargetCwd, homePath: homePath)
                    || pathBoundaryMatches(normalizedPaneCwd, normalizedTargetCwd, homePath: homePath) {
            baseScore = max(baseScore, 260)
        } else if !projectName.isEmpty,
                  projectName != "~",
                  lastPathComponentMatches(normalizedForegroundCwd, projectName: projectName)
                    || lastPathComponentMatches(normalizedPaneCwd, projectName: projectName) {
            baseScore = max(baseScore, 150)
        }

        return baseScore
    }

    private static func computePaneTieBreaker(
        pane: HerdrPane,
        canonicalTargetAgent: String
    ) -> Int {
        var bonus = 0
        if let agent = pane.agent, !agent.isEmpty {
            bonus += 60
            if !canonicalTargetAgent.isEmpty, canonicalAgentName(agent) == canonicalTargetAgent {
                bonus += 30
            }
        }
        if let status = pane.agent_status?.lowercased(), activeAgentStatuses.contains(status) {
            bonus += 15
        }
        return bonus
    }

    private static func focusPane(
        _ pane: HerdrPane,
        socketPath: String,
        resolveBinaryPath: () -> String?
    ) async -> Bool {
        let isDoneAgent = (pane.agent?.isEmpty == false)
            && pane.agent_status?.lowercased() == "done"

        if isDoneAgent {
            if let agentResp = herdrSocketRPC(
                socketPath: socketPath,
                requestJSON: ["id": "1", "method": "agent.focus", "params": ["target": pane.pane_id]]
            ) {
                if isHerdrSocketSuccess(agentResp) {
                    return true
                }
            }
        }

        if let paneResp = herdrSocketRPC(
            socketPath: socketPath,
            requestJSON: ["id": "1", "method": "pane.focus", "params": ["pane_id": pane.pane_id]]
        ) {
            return isHerdrSocketSuccess(paneResp)
        }

        guard let herdrPath = resolveBinaryPath() else {
            return false
        }

        if let agent = pane.agent, !agent.isEmpty {
            if let agentFocusResult = await runSubprocess(
                executablePath: herdrPath,
                arguments: ["agent", "focus", pane.pane_id]
            ), !agentFocusResult.timedOut, agentFocusResult.terminationStatus == 0 {
                return true
            }
        }

        return await focusWorkspaceAndOptionalTab(
            workspaceId: pane.workspace_id,
            tabId: pane.tab_id,
            herdrPath: herdrPath
        )
    }

    private static func focusMatchingWorkspace(
        projectName: String,
        socketPath: String,
        resolveBinaryPath: () -> String?
    ) async -> String? {
        if let wsSocketData = herdrSocketRPC(
            socketPath: socketPath,
            requestJSON: ["id": "1", "method": "workspace.list", "params": [:]]
        ) {
            guard isHerdrSocketSuccess(wsSocketData) else {
                return nil
            }
            let workspaces = (try? JSONDecoder().decode(HerdrWorkspaceListResponse.self, from: wsSocketData))?
                .result?.workspaces ?? []
            guard let matched = matchingWorkspace(for: projectName, in: workspaces) else {
                return nil
            }
            let focusData = herdrSocketRPC(
                socketPath: socketPath,
                requestJSON: ["id": "1", "method": "workspace.focus", "params": ["workspace_id": matched.workspace_id]]
            )
            return isHerdrSocketSuccess(focusData)
                ? matched.label?.trimmingCharacters(in: .whitespacesAndNewlines)
                : nil
        }

        guard let herdrPath = resolveBinaryPath(),
              let wsResult = await runSubprocess(
                  executablePath: herdrPath,
                  arguments: ["workspace", "list"]
              ), !wsResult.timedOut, wsResult.terminationStatus == 0 else {
            return nil
        }

        let workspaces = (try? JSONDecoder().decode(HerdrWorkspaceListResponse.self, from: wsResult.stdout))?
            .result?.workspaces ?? []

        guard let matched = matchingWorkspace(for: projectName, in: workspaces) else {
            return nil
        }

        let ok = await focusWorkspaceAndOptionalTab(
            workspaceId: matched.workspace_id,
            tabId: matched.active_tab_id,
            herdrPath: herdrPath
        )
        return ok ? matched.label?.trimmingCharacters(in: .whitespacesAndNewlines) : nil
    }

    private static func matchingWorkspace(
        for projectName: String,
        in workspaces: [HerdrWorkspace]
    ) -> HerdrWorkspace? {
        workspaces.first { workspace in
            guard let label = workspace.label?.trimmingCharacters(in: .whitespacesAndNewlines),
                  !label.isEmpty else {
                return false
            }
            return label.caseInsensitiveCompare(projectName) == .orderedSame
        }
    }

    private static func focusWorkspaceAndOptionalTab(
        workspaceId: String,
        tabId: String?,
        herdrPath: String
    ) async -> Bool {
        guard let wsFocusResult = await runSubprocess(
            executablePath: herdrPath,
            arguments: ["workspace", "focus", workspaceId]
        ), !wsFocusResult.timedOut, wsFocusResult.terminationStatus == 0 else {
            return false
        }

        if let tabId = tabId?.trimmingCharacters(in: .whitespacesAndNewlines), !tabId.isEmpty {
            _ = await runSubprocess(
                executablePath: herdrPath,
                arguments: ["tab", "focus", tabId]
            )
        }

        return true
    }

    private static func normalizePath(_ raw: String?) -> String {
        guard let raw else { return "" }
        var path = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        while path.count > 1 && path.hasSuffix("/") {
            path.removeLast()
        }
        return path
    }

    private static func pathBoundaryMatches(_ a: String, _ b: String, homePath: String) -> Bool {
        guard !a.isEmpty, !b.isEmpty, a != "/", b != "/", a != homePath, b != homePath else {
            return false
        }
        return a.hasPrefix(b + "/") || b.hasPrefix(a + "/")
    }

    private static func lastPathComponentMatches(_ path: String, projectName: String) -> Bool {
        guard !path.isEmpty else { return false }
        let lastComponent = (path as NSString).lastPathComponent
        return !lastComponent.isEmpty
            && lastComponent.caseInsensitiveCompare(projectName) == .orderedSame
    }

    private static func canonicalAgentName(_ raw: String?) -> String {
        let normalized = (raw ?? "")
            .trimmingCharacters(in: .whitespacesAndNewlines)
            .lowercased()
        if normalized == "claude-code" {
            return "claude"
        }
        if normalized == "openai" {
            return "codex"
        }
        if normalized == "codebuddy" || normalized == "work-buddy" {
            return "workbuddy"
        }
        if normalized == "deepseek" || normalized == "deepseek-harness" || normalized == "deepseek_harness" {
            return "dsh"
        }
        if normalized == "copilot" || normalized == "github-copilot" || normalized == "github_copilot" || normalized == "gh-copilot" {
            return "copilot"
        }
        return normalized
    }

    private static func runSubprocess(
        executablePath: String,
        arguments: [String],
        timeoutSeconds: TimeInterval = 1.5
    ) async -> SubprocessResult? {
        await withCheckedContinuation { continuation in
            let process = Process()
            process.executableURL = URL(fileURLWithPath: executablePath)
            process.arguments = arguments
            process.standardInput = FileHandle.nullDevice

            let stdoutPipe = Pipe()
            let stderrPipe = Pipe()
            process.standardOutput = stdoutPipe
            process.standardError = stderrPipe

            let state = SubprocessState(continuation: continuation)
            let group = DispatchGroup()

            group.enter()
            group.enter()
            group.enter()

            process.terminationHandler = { _ in
                group.leave()
            }

            let timeoutItem = DispatchWorkItem {
                state.timeout(process: process)
            }
            state.setTimeoutItem(timeoutItem)

            do {
                try process.run()
            } catch {
                group.leave()
                group.leave()
                group.leave()
                state.fail()
                return
            }

            let ioQueue = DispatchQueue.global(qos: .userInitiated)
            ioQueue.async {
                let data = (try? stdoutPipe.fileHandleForReading.readToEnd()) ?? Data()
                state.setStdout(data)
                group.leave()
            }
            ioQueue.async {
                let data = (try? stderrPipe.fileHandleForReading.readToEnd()) ?? Data()
                state.setStderr(data)
                group.leave()
            }
            group.notify(queue: ioQueue) {
                state.complete(status: process.terminationStatus)
            }
            ioQueue.asyncAfter(deadline: .now() + timeoutSeconds, execute: timeoutItem)
        }
    }
}

// MARK: - 终端 / 多路复用器精准激活（tmux / wezterm / kitty / cmux / zellij / osascript Tab）

private enum TerminalMultiplexerActivator {
    private static let commandTimeoutSeconds: TimeInterval = 0.35

    static func activate(_ terminal: TerminalRoutingHint) async -> Bool {
        var didSwitch = false

        if let zellijPane = terminal.zellijPaneId?.trimmingCharacters(in: .whitespacesAndNewlines),
           !zellijPane.isEmpty,
           let paneIdInt = parseZellijPaneId(zellijPane) {
            let (zellijPath, prefixArgs) = resolveExecutable(
                name: "zellij",
                preferredPaths: [
                    FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent(".local/bin/zellij").path,
                    "/opt/homebrew/bin/zellij",
                    "/usr/local/bin/zellij",
                    "/usr/bin/zellij",
                ]
            )
            if let listData = await runShortProcessOutput(
                executablePath: zellijPath,
                arguments: prefixArgs + ["action", "list-panes", "--json", "--tab"]
            ),
               let tabPosition = extractZellijTabPosition(from: listData, paneId: paneIdInt) {
                if await runShortProcess(
                    executablePath: zellijPath,
                    arguments: prefixArgs + ["action", "go-to-tab", "\(tabPosition + 1)"]
                ) {
                    didSwitch = true
                }
            } else if await runShortProcess(
                executablePath: zellijPath,
                arguments: prefixArgs + ["action", "go-to-pane", "\(paneIdInt)"]
            ) {
                didSwitch = true
            }
        }

        if let cmuxSurface = terminal.cmuxSurfaceId?.trimmingCharacters(in: .whitespacesAndNewlines),
           !cmuxSurface.isEmpty {
            let (cmuxPath, prefixArgs) = resolveExecutable(
                name: "cmux",
                preferredPaths: [
                    "/Applications/cmux.app/Contents/Resources/bin/cmux",
                    FileManager.default.homeDirectoryForCurrentUser
                        .appendingPathComponent("Applications/cmux.app/Contents/Resources/bin/cmux").path,
                    "/opt/homebrew/bin/cmux",
                    "/usr/local/bin/cmux",
                ]
            )
            var cmuxOk = await runShortProcess(
                executablePath: cmuxPath,
                arguments: prefixArgs + ["focus-panel", "--surface", cmuxSurface]
            )
            if !cmuxOk {
                cmuxOk = await runShortProcess(
                    executablePath: cmuxPath,
                    arguments: prefixArgs + ["focus-panel", "--panel", cmuxSurface]
                )
            }
            if cmuxOk {
                didSwitch = true
            }
        }

        if let tmuxPane = terminal.tmuxPane?.trimmingCharacters(in: .whitespacesAndNewlines),
           !tmuxPane.isEmpty {
            let (tmuxPath, prefixArgs) = resolveExecutable(
                name: "tmux",
                preferredPaths: ["/opt/homebrew/bin/tmux", "/usr/local/bin/tmux", "/usr/bin/tmux"]
            )
            let winOk = await runShortProcess(
                executablePath: tmuxPath,
                arguments: prefixArgs + ["select-window", "-t", tmuxPane]
            )
            let paneOk = await runShortProcess(
                executablePath: tmuxPath,
                arguments: prefixArgs + ["select-pane", "-t", tmuxPane]
            )
            var clientOk = false
            if let clientTty = terminal.tmuxClientTty?.trimmingCharacters(in: .whitespacesAndNewlines),
               !clientTty.isEmpty {
                clientOk = await runShortProcess(
                    executablePath: tmuxPath,
                    arguments: prefixArgs + ["switch-client", "-c", clientTty, "-t", tmuxPane]
                )
            }
            if winOk || paneOk || clientOk {
                didSwitch = true
            }
        }

        if let weztermPane = terminal.weztermPane?.trimmingCharacters(in: .whitespacesAndNewlines),
           !weztermPane.isEmpty {
            let (weztermPath, prefixArgs) = resolveExecutable(
                name: "wezterm",
                preferredPaths: [
                    "/opt/homebrew/bin/wezterm",
                    "/usr/local/bin/wezterm",
                    "/Applications/WezTerm.app/Contents/MacOS/wezterm",
                ]
            )
            if await runShortProcess(
                executablePath: weztermPath,
                arguments: prefixArgs + ["cli", "activate-pane", "--pane-id", weztermPane]
            ) {
                didSwitch = true
            }
        }

        if let kittyWindowId = terminal.kittyWindowId?.trimmingCharacters(in: .whitespacesAndNewlines),
           !kittyWindowId.isEmpty {
            let (kittenPath, prefixArgs) = resolveExecutable(
                name: "kitten",
                preferredPaths: [
                    "/opt/homebrew/bin/kitten",
                    "/usr/local/bin/kitten",
                    "/Applications/kitty.app/Contents/MacOS/kitten",
                ]
            )
            if await runShortProcess(
                executablePath: kittenPath,
                arguments: prefixArgs + ["@", "focus-window", "--match", "id:\(kittyWindowId)"]
            ) {
                didSwitch = true
            }
        }

        return didSwitch
    }

    static func parseZellijPaneId(_ raw: String) -> Int? {
        if let n = Int(raw) { return n }
        if raw.hasPrefix("terminal_"), let n = Int(raw.dropFirst("terminal_".count)) { return n }
        return nil
    }

    private static func extractZellijTabPosition(from jsonData: Data, paneId: Int) -> Int? {
        guard let parsed = try? JSONSerialization.jsonObject(with: jsonData) else { return nil }
        let panes: [[String: Any]]
        if let arr = parsed as? [[String: Any]] {
            panes = arr
        } else if let dict = parsed as? [String: [[String: Any]]] {
            panes = dict.values.flatMap { $0 }
        } else {
            panes = []
        }
        return panes.first(where: { ($0["id"] as? Int) == paneId })?["tab_position"] as? Int
    }

    private static func resolveExecutable(
        name: String,
        preferredPaths: [String]
    ) -> (executablePath: String, prefixArguments: [String]) {
        let fm = FileManager.default
        var candidates = preferredPaths
        if let pathEnv = ProcessInfo.processInfo.environment["PATH"] {
            for dir in pathEnv.split(separator: ":") where !dir.isEmpty {
                candidates.append(URL(fileURLWithPath: String(dir)).appendingPathComponent(name).path)
            }
        }
        var seen = Set<String>()
        for candidate in candidates where seen.insert(candidate).inserted {
            var isDir: ObjCBool = false
            if fm.fileExists(atPath: candidate, isDirectory: &isDir),
               !isDir.boolValue,
               fm.isExecutableFile(atPath: candidate) {
                return (candidate, [])
            }
        }
        return ("/usr/bin/env", [name])
    }

    private final class ProcessOutputGate: @unchecked Sendable {
        private let lock = NSLock()
        private var resumed = false
        private var stdout = Data()
        private var timeoutWorkItem: DispatchWorkItem?
        private let continuation: CheckedContinuation<Data?, Never>

        init(continuation: CheckedContinuation<Data?, Never>) {
            self.continuation = continuation
        }

        func setTimeoutItem(_ item: DispatchWorkItem) {
            lock.lock()
            let done = resumed
            if !done {
                timeoutWorkItem = item
            }
            lock.unlock()
            if done {
                item.cancel()
            }
        }

        func setStdout(_ data: Data) {
            lock.lock()
            stdout = data
            lock.unlock()
        }

        func finish(status: Int32?) {
            lock.lock()
            guard !resumed else {
                lock.unlock()
                return
            }
            resumed = true
            let item = timeoutWorkItem
            timeoutWorkItem = nil
            let data = stdout
            lock.unlock()
            item?.cancel()
            if status == 0 {
                continuation.resume(returning: data)
            } else {
                continuation.resume(returning: nil)
            }
        }
    }

    fileprivate static func runShortProcessOutput(
        executablePath: String,
        arguments: [String],
        timeoutSeconds: TimeInterval = commandTimeoutSeconds
    ) async -> Data? {
        await withCheckedContinuation { continuation in
            let process = Process()
            process.executableURL = URL(fileURLWithPath: executablePath)
            process.arguments = arguments
            process.standardInput = FileHandle.nullDevice
            let stdoutPipe = Pipe()
            process.standardOutput = stdoutPipe
            process.standardError = FileHandle.nullDevice

            let gate = ProcessOutputGate(continuation: continuation)
            let group = DispatchGroup()
            group.enter()
            group.enter()

            let timeoutItem = DispatchWorkItem {
                if process.isRunning {
                    process.terminate()
                }
                gate.finish(status: nil)
            }
            gate.setTimeoutItem(timeoutItem)

            process.terminationHandler = { _ in
                group.leave()
            }

            do {
                try process.run()
            } catch {
                group.leave()
                group.leave()
                gate.finish(status: nil)
                return
            }

            let ioQueue = DispatchQueue.global(qos: .userInitiated)
            ioQueue.async {
                let data = (try? stdoutPipe.fileHandleForReading.readToEnd()) ?? Data()
                gate.setStdout(data)
                group.leave()
            }
            group.notify(queue: ioQueue) {
                gate.finish(status: process.terminationStatus)
            }
            ioQueue.asyncAfter(deadline: .now() + timeoutSeconds, execute: timeoutItem)
        }
    }

    private final class ProcessGate: @unchecked Sendable {
        private let lock = NSLock()
        private var resumed = false
        private var timeoutWorkItem: DispatchWorkItem?
        private let continuation: CheckedContinuation<Bool, Never>

        init(continuation: CheckedContinuation<Bool, Never>) {
            self.continuation = continuation
        }

        func setTimeoutItem(_ item: DispatchWorkItem) {
            lock.lock()
            let done = resumed
            if !done {
                timeoutWorkItem = item
            }
            lock.unlock()
            if done {
                item.cancel()
            }
        }

        func finish(success: Bool) {
            lock.lock()
            guard !resumed else {
                lock.unlock()
                return
            }
            resumed = true
            let item = timeoutWorkItem
            timeoutWorkItem = nil
            lock.unlock()
            item?.cancel()
            continuation.resume(returning: success)
        }
    }

    private static func runShortProcess(
        executablePath: String,
        arguments: [String],
        timeoutSeconds: TimeInterval = commandTimeoutSeconds
    ) async -> Bool {
        await withCheckedContinuation { continuation in
            let process = Process()
            process.executableURL = URL(fileURLWithPath: executablePath)
            process.arguments = arguments
            process.standardInput = FileHandle.nullDevice
            process.standardOutput = FileHandle.nullDevice
            process.standardError = FileHandle.nullDevice

            let gate = ProcessGate(continuation: continuation)
            let timeoutItem = DispatchWorkItem {
                if process.isRunning {
                    process.terminate()
                }
                gate.finish(success: false)
            }
            gate.setTimeoutItem(timeoutItem)

            process.terminationHandler = { proc in
                gate.finish(success: proc.terminationStatus == 0)
            }

            do {
                try process.run()
            } catch {
                gate.finish(success: false)
                return
            }

            DispatchQueue.global(qos: .userInitiated).asyncAfter(
                deadline: .now() + timeoutSeconds,
                execute: timeoutItem
            )
        }
    }
}

// MARK: - Darwin libproc 进程-TTY 实时解析（零子进程）

internal enum LiveTerminalProcessResolver {
    struct ResolvedLiveTerminal: Equatable, Sendable {
        let appPid: pid_t
        let tty: String
        let processPid: pid_t
        let isAgentProcess: Bool
    }

    private static let devnameLock = NSLock()

    private static let knownCodingAgentKeywords = [
        "claude", "claude-code", "codex", "pi", "pi-coding-agent",
        "opencode", "gemini", "copilot", "dsh", "deepseek",
        "aider", "goose", "kiro", "cursor-agent",
    ]

    private static let knownShellKeywords = [
        "zsh", "bash", "fish", "sh", "nu", "pwsh", "elvish", "xonsh",
    ]

    static func resolve(
        hostPid: pid_t?,
        cwd: String,
        agentType: String,
        terminalAppPids: Set<pid_t>
    ) -> ResolvedLiveTerminal? {
        guard !terminalAppPids.isEmpty else { return nil }

        // Step 1: If hostPid is a live CLI process with a real TTY and an ancestor in terminalAppPids,
        // return exact (appPid, tty, hostPid) immediately.
        if let hostPid, hostPid > 0, let hostBsd = readBSDInfo(pid: hostPid),
           let hostTty = ttyPath(for: hostBsd.e_tdev) {
            if let appPid = findTerminalAncestor(
                startingAt: hostPid,
                initialParent: pid_t(hostBsd.pbi_ppid),
                terminalAppPids: terminalAppPids,
                ppidCache: [:]
            ) {
                let comm = readComm(from: hostBsd)
                let args = readProcessArgs(pid: hostPid)
                let isAgent = isKnownAgentProcess(comm: comm, args: args, agentType: agentType)
                return ResolvedLiveTerminal(
                    appPid: appPid,
                    tty: hostTty,
                    processPid: hostPid,
                    isAgentProcess: isAgent
                )
            }
        }

        // Step 2: Scan live processes via proc_listallpids and match by ancestor + cwd + cmdline.
        let trimmedCwd = stripTrailingSlashes(cwd.trimmingCharacters(in: .whitespacesAndNewlines))
        guard !trimmedCwd.isEmpty else { return nil }

        let estimatedCount = proc_listallpids(nil, 0)
        guard estimatedCount > 0 else { return nil }
        let capacity = Int(estimatedCount) + 64
        var pids = [pid_t](repeating: 0, count: capacity)
        let actualCount = pids.withUnsafeMutableBytes { buffer -> Int32 in
            guard let base = buffer.baseAddress else { return 0 }
            return proc_listallpids(base, Int32(buffer.count))
        }
        guard actualCount > 0 else { return nil }

        var bsdByPid: [pid_t: proc_bsdinfo] = [:]
        var ppidByPid: [pid_t: pid_t] = [:]
        var ttyCandidates: [(pid: pid_t, bsd: proc_bsdinfo, tty: String)] = []

        for pid in pids.prefix(Int(actualCount)) where pid > 0 {
            guard let bsd = readBSDInfo(pid: pid) else { continue }
            bsdByPid[pid] = bsd
            ppidByPid[pid] = pid_t(bsd.pbi_ppid)
            if let tty = ttyPath(for: bsd.e_tdev) {
                ttyCandidates.append((pid, bsd, tty))
            }
        }

        var bestCandidate: (score: Int, resolved: ResolvedLiveTerminal)?
        for candidate in ttyCandidates {
            guard let appPid = findTerminalAncestor(
                startingAt: candidate.pid,
                initialParent: pid_t(candidate.bsd.pbi_ppid),
                terminalAppPids: terminalAppPids,
                ppidCache: ppidByPid
            ) else {
                continue
            }
            guard let processCwd = readProcessCwd(pid: candidate.pid) else { continue }
            let comm = readComm(from: candidate.bsd)
            let args = readProcessArgs(pid: candidate.pid)
            let score = scoreLiveProcessCandidate(
                processCwd: processCwd,
                targetCwd: trimmedCwd,
                comm: comm,
                args: args,
                agentType: agentType
            )
            guard score > 0 else { continue }

            let isAgent = isKnownAgentProcess(comm: comm, args: args, agentType: agentType)
            let resolved = ResolvedLiveTerminal(
                appPid: appPid,
                tty: candidate.tty,
                processPid: candidate.pid,
                isAgentProcess: isAgent
            )

            if let currentBest = bestCandidate {
                let isBetter: Bool
                if score != currentBest.score {
                    isBetter = score > currentBest.score
                } else if isAgent != currentBest.resolved.isAgentProcess {
                    isBetter = isAgent
                } else {
                    isBetter = resolved.processPid > currentBest.resolved.processPid
                }
                if isBetter {
                    bestCandidate = (score, resolved)
                }
            } else {
                bestCandidate = (score, resolved)
            }
        }

        return bestCandidate?.resolved
    }

    internal static func scoreLiveProcessCandidate(
        processCwd: String,
        targetCwd: String,
        comm: String,
        args: String,
        agentType: String
    ) -> Int {
        let normProcess = normalizePath(processCwd)
        let normTarget = normalizePath(targetCwd)
        guard !normProcess.isEmpty, !normTarget.isEmpty else { return 0 }

        let home = normalizePath(NSHomeDirectory())
        let isExactCwd = normProcess == normTarget
        let isSubdir: Bool = {
            if isExactCwd { return false }
            guard normProcess != "/", normTarget != "/", normProcess != home, normTarget != home else {
                return false
            }
            return normProcess.hasPrefix(normTarget + "/") || normTarget.hasPrefix(normProcess + "/")
        }()

        guard isExactCwd || isSubdir else { return 0 }

        let agentKeywords = TerminalTabActivator.agentMatchKeywords(for: agentType)
        let combinedProc = "\(comm) \(args)"
        let matchesTargetAgent = !agentKeywords.isEmpty && matchesProcessTokens(combinedProc, tokens: agentKeywords)
        let matchesKnownAgent = matchesProcessTokens(combinedProc, tokens: knownCodingAgentKeywords)
        let matchesShell = isShellProcess(comm: comm, args: args)

        if isExactCwd {
            if matchesTargetAgent { return 120 }
            if matchesKnownAgent { return 95 }
            if matchesShell { return 70 }
            return 50
        } else {
            if matchesTargetAgent { return 85 }
            if matchesKnownAgent { return 55 }
            if matchesShell { return 45 }
            return 25
        }
    }

    private static func isKnownAgentProcess(comm: String, args: String, agentType: String) -> Bool {
        let combined = "\(comm) \(args)"
        let targetKeywords = TerminalTabActivator.agentMatchKeywords(for: agentType)
        if !targetKeywords.isEmpty && matchesProcessTokens(combined, tokens: targetKeywords) {
            return true
        }
        return matchesProcessTokens(combined, tokens: knownCodingAgentKeywords)
    }

    private static func isShellProcess(comm: String, args: String) -> Bool {
        let cleanComm = stripLeadingDash(comm.trimmingCharacters(in: .whitespacesAndNewlines).lowercased())
        if knownShellKeywords.contains(cleanComm) {
            return true
        }
        let firstArg = args
            .split(omittingEmptySubsequences: true, whereSeparator: { $0 == " " || $0 == "\t" })
            .first
            .map { stripLeadingDash((String($0) as NSString).lastPathComponent.lowercased()) } ?? ""
        return !firstArg.isEmpty && knownShellKeywords.contains(firstArg)
    }

    private static func stripLeadingDash(_ s: String) -> String {
        s.hasPrefix("-") ? String(s.dropFirst()) : s
    }

    private static func matchesProcessTokens(_ combined: String, tokens: [String]) -> Bool {
        if tokens.contains(where: { TerminalTabActivator.containsBoundaryToken(combined, token: $0) }) {
            return true
        }
        // Also check basenames of command tokens (e.g. "/opt/homebrew/bin/pi" -> "pi")
        let parts = combined.split(omittingEmptySubsequences: true, whereSeparator: { $0 == " " || $0 == "\t" })
        for part in parts {
            let base = stripLeadingDash((String(part) as NSString).lastPathComponent.lowercased())
            if tokens.contains(base) {
                return true
            }
        }
        return false
    }

    private static func findTerminalAncestor(
        startingAt pid: pid_t,
        initialParent: pid_t,
        terminalAppPids: Set<pid_t>,
        ppidCache: [pid_t: pid_t]
    ) -> pid_t? {
        if terminalAppPids.contains(pid) {
            return pid
        }
        var current = initialParent
        var visited: Set<pid_t> = [pid]
        for _ in 0..<24 {
            guard current > 1, visited.insert(current).inserted else {
                return nil
            }
            if terminalAppPids.contains(current) {
                return current
            }
            let nextParent: pid_t
            if let cached = ppidCache[current] {
                nextParent = cached
            } else if let bsd = readBSDInfo(pid: current) {
                nextParent = pid_t(bsd.pbi_ppid)
            } else {
                return nil
            }
            if nextParent == current {
                return nil
            }
            current = nextParent
        }
        return nil
    }

    private static func readBSDInfo(pid: pid_t) -> proc_bsdinfo? {
        var info = proc_bsdinfo()
        let size = Int32(MemoryLayout<proc_bsdinfo>.stride)
        let res = withUnsafeMutablePointer(to: &info) { ptr in
            proc_pidinfo(pid, PROC_PIDTBSDINFO, 0, ptr, size)
        }
        guard res == size else { return nil }
        return info
    }

    private static func ttyPath(for e_tdev: UInt32) -> String? {
        guard e_tdev != 0 && e_tdev != UInt32.max else { return nil }
        devnameLock.lock()
        defer { devnameLock.unlock() }
        guard let cStr = devname(dev_t(bitPattern: e_tdev), S_IFCHR) else { return nil }
        let name = String(cString: cStr).trimmingCharacters(in: .whitespacesAndNewlines)
        guard !name.isEmpty, name != "??", !name.contains("?") else { return nil }
        return name.hasPrefix("/dev/") ? name : "/dev/\(name)"
    }

    private static func readProcessCwd(pid: pid_t) -> String? {
        var vnode = proc_vnodepathinfo()
        let size = Int32(MemoryLayout<proc_vnodepathinfo>.stride)
        let res = withUnsafeMutablePointer(to: &vnode) { ptr in
            proc_pidinfo(pid, PROC_PIDVNODEPATHINFO, 0, ptr, size)
        }
        guard res == size else { return nil }
        return withUnsafePointer(to: &vnode.pvi_cdir.vip_path) { tuplePtr in
            tuplePtr.withMemoryRebound(to: CChar.self, capacity: Int(MAXPATHLEN)) { cStrPtr in
                let path = String(cString: cStrPtr).trimmingCharacters(in: .whitespacesAndNewlines)
                return path.isEmpty ? nil : path
            }
        }
    }

    private static func readComm(from bsd: proc_bsdinfo) -> String {
        var comm = bsd.pbi_comm
        return withUnsafePointer(to: &comm) { tuplePtr in
            tuplePtr.withMemoryRebound(to: CChar.self, capacity: Int(MAXCOMLEN)) { cStrPtr in
                String(cString: cStrPtr).trimmingCharacters(in: .whitespacesAndNewlines)
            }
        }
    }

    private static func readProcessArgs(pid: pid_t) -> String {
        var mib: [Int32] = [CTL_KERN, KERN_PROCARGS2, pid]
        var argMaxSize = 0
        guard sysctl(&mib, 3, nil, &argMaxSize, nil, 0) == 0, argMaxSize > 4 else {
            return ""
        }
        let cappedSize = min(argMaxSize, 16 * 1024)
        var buffer = [UInt8](repeating: 0, count: cappedSize)
        var actualSize = cappedSize
        guard sysctl(&mib, 3, &buffer, &actualSize, nil, 0) == 0, actualSize > 4 else {
            return ""
        }
        let data = buffer.prefix(actualSize)
        let argc: Int32 = data.withUnsafeBytes { raw in
            raw.load(as: Int32.self)
        }
        guard argc > 0 else { return "" }

        var index = 4
        while index < data.count && data[index] != 0 {
            index += 1
        }
        while index < data.count && data[index] == 0 {
            index += 1
        }

        var args: [String] = []
        args.reserveCapacity(min(Int(argc), 24))
        while index < data.count && args.count < Int(argc) && args.count < 24 {
            let start = index
            while index < data.count && data[index] != 0 {
                index += 1
            }
            if index > start,
               let arg = String(bytes: data[start..<index], encoding: .utf8),
               !arg.isEmpty {
                args.append(arg)
            }
            index += 1
        }
        return args.joined(separator: " ")
    }

    private static func normalizePath(_ raw: String) -> String {
        var path = stripTrailingSlashes(raw.trimmingCharacters(in: .whitespacesAndNewlines))
        if path.hasPrefix("/private/var/") || path.hasPrefix("/private/tmp/") || path == "/private/tmp" {
            // Leave non-existent test paths consistent unless symlink resolution maps cleanly
            if FileManager.default.fileExists(atPath: path) {
                path = stripTrailingSlashes(URL(fileURLWithPath: path).resolvingSymlinksInPath().path)
            }
        } else if !path.isEmpty, FileManager.default.fileExists(atPath: path) {
            path = stripTrailingSlashes(URL(fileURLWithPath: path).resolvingSymlinksInPath().path)
        }
        return path
    }

    private static func stripTrailingSlashes(_ path: String) -> String {
        var result = path
        while result.count > 1, result.hasSuffix("/") {
            result.removeLast()
        }
        return result
    }
}

// MARK: - 原生终端 Tab/Session 精准切换（iTerm2 / Terminal.app / Ghostty via osascript + AXTabGroup 兜底）

internal enum TerminalTabActivator {
    private static let osascriptPath = "/usr/bin/osascript"
    private static let scriptTimeoutSeconds: TimeInterval = 1.5

    static func activateTabIfApplicable(
        terminal: TerminalRoutingHint?,
        bundleId: String?,
        appName: String?,
        appPid: pid_t? = nil,
        cwd: String,
        projectName: String,
        agentType: String = ""
    ) async -> Bool {
        let lowerBundle = bundleId?.lowercased() ?? ""
        let lowerName = appName?.lowercased() ?? ""
        let lowerProgram = terminal?.termProgram?.lowercased() ?? ""

        let inTmux = !(terminal?.tmuxPane?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ?? true)
        let effectiveTty = inTmux ? terminal?.tmuxClientTty : terminal?.tty

        if lowerBundle.contains("iterm") || lowerName.contains("iterm") || lowerProgram.contains("iterm") {
            if await activateITerm(
                sessionId: terminal?.itermSessionId,
                tty: effectiveTty,
                cwd: cwd,
                projectName: projectName,
                agentType: agentType
            ) {
                return true
            }
            if let appPid, appPid > 0 {
                return await activateNativeAXTab(
                    pid: appPid,
                    cwd: cwd,
                    projectName: projectName,
                    agentType: agentType
                )
            }
            return false
        }

        if lowerBundle == "com.apple.terminal"
            || lowerName == "terminal"
            || (lowerBundle.isEmpty && (lowerName == "terminal" || lowerProgram == "apple_terminal")) {
            if await activateTerminalApp(
                tty: effectiveTty,
                cwd: cwd,
                projectName: projectName,
                agentType: agentType
            ) {
                return true
            }
            if let appPid, appPid > 0 {
                return await activateNativeAXTab(
                    pid: appPid,
                    cwd: cwd,
                    projectName: projectName,
                    agentType: agentType
                )
            }
            return false
        }

        if lowerBundle == "com.mitchellh.ghostty" || lowerName == "ghostty" || lowerProgram == "ghostty" {
            if await activateGhosttyTab(
                cwd: cwd,
                projectName: projectName,
                agentType: agentType,
                terminal: terminal,
                allowAppleScriptActivate: true
            ) {
                return true
            }
            if let appPid, appPid > 0 {
                return await activateNativeAXTab(
                    pid: appPid,
                    cwd: cwd,
                    projectName: projectName,
                    agentType: agentType
                )
            }
            return false
        }

        return false
    }

    // MARK: Pure Matching & Script Builder Helpers

    internal static func agentMatchKeywords(for agentType: String) -> [String] {
        let normalized = agentType.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        guard !normalized.isEmpty else { return [] }

        switch normalized {
        case "claude", "claude-code", "claudecode":
            return ["claude", "claude-code"]
        case "codex", "openai":
            return ["codex"]
        case "pi", "pi-agent", "pi-coding-agent":
            return ["pi", "pi-coding-agent"]
        case "opencode":
            return ["opencode"]
        case "gemini", "gemini-cli":
            return ["gemini"]
        case "copilot", "github-copilot", "github_copilot", "gh-copilot":
            return ["copilot"]
        case "dsh", "deepseek", "deepseek-harness", "deepseek_harness":
            return ["dsh", "deepseek"]
        case "aider":
            return ["aider"]
        case "goose":
            return ["goose"]
        case "kiro":
            return ["kiro"]
        case "cursor", "cursor-agent":
            return ["cursor-agent", "cursor"]
        default:
            return [normalized]
        }
    }

    internal static func containsBoundaryToken(_ haystack: String, token: String) -> Bool {
        let trimmedToken = token.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmedToken.isEmpty, !haystack.isEmpty else { return false }

        let lowerHaystack = haystack.lowercased()
        let lowerToken = trimmedToken.lowercased()

        var searchStart = lowerHaystack.startIndex
        while searchStart < lowerHaystack.endIndex,
              let range = lowerHaystack.range(of: lowerToken, range: searchStart..<lowerHaystack.endIndex) {
            let beforeOK: Bool
            if range.lowerBound == lowerHaystack.startIndex {
                beforeOK = true
            } else {
                let beforeChar = lowerHaystack[lowerHaystack.index(before: range.lowerBound)]
                beforeOK = isBoundaryCharacter(beforeChar)
            }

            let afterOK: Bool
            if range.upperBound == lowerHaystack.endIndex {
                afterOK = true
            } else {
                let afterChar = lowerHaystack[range.upperBound]
                afterOK = isBoundaryCharacter(afterChar)
            }

            if beforeOK && afterOK {
                return true
            }
            searchStart = lowerHaystack.index(after: range.lowerBound)
        }
        return false
    }

    private static func isBoundaryCharacter(_ ch: Character) -> Bool {
        !(ch.isLetter || ch.isNumber || ch == "_" || ch == "-")
    }

    internal static func scoreTabTitle(
        _ title: String,
        cwd: String,
        projectName: String,
        agentType: String
    ) -> Int {
        let trimmedTitle = title.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmedTitle.isEmpty else { return 0 }

        let trimmedCwd = stripTrailingSlashes(cwd.trimmingCharacters(in: .whitespacesAndNewlines))
        let trimmedProject = projectName.trimmingCharacters(in: .whitespacesAndNewlines)
        let dirName = trimmedCwd.isEmpty ? trimmedProject : (trimmedCwd as NSString).lastPathComponent
        let home = stripTrailingSlashes(NSHomeDirectory())
        let tildeCwd = makeTildePath(cwd: trimmedCwd, home: home)

        let matchesFullPath =
            (!trimmedCwd.isEmpty && trimmedCwd != "/" && trimmedCwd != home && containsBoundaryToken(trimmedTitle, token: trimmedCwd))
            || (!tildeCwd.isEmpty && tildeCwd != "~" && containsBoundaryToken(trimmedTitle, token: tildeCwd))

        let matchesDirOrProject =
            (!dirName.isEmpty && dirName != "/" && dirName != "~" && containsBoundaryToken(trimmedTitle, token: dirName))
            || (!trimmedProject.isEmpty && trimmedProject != "/" && trimmedProject != "~" && containsBoundaryToken(trimmedTitle, token: trimmedProject))

        guard matchesFullPath || matchesDirOrProject else { return 0 }

        let keywords = agentMatchKeywords(for: agentType)
        let hasAgentKeyword = keywords.contains { containsBoundaryToken(trimmedTitle, token: $0) }

        if matchesFullPath {
            return hasAgentKeyword ? 120 : 95
        }
        return hasAgentKeyword ? 85 : 60
    }

    internal static func buildTerminalAppScript(
        tty: String,
        cwd: String,
        projectName: String,
        agentKeywords: [String]
    ) -> String {
        let trimmedTty = tty.trimmingCharacters(in: .whitespacesAndNewlines)
        let fullTty = trimmedTty.isEmpty ? "" : (trimmedTty.hasPrefix("/dev/") ? trimmedTty : "/dev/\(trimmedTty)")
        let trimmedCwd = stripTrailingSlashes(cwd.trimmingCharacters(in: .whitespacesAndNewlines))
        let resolvedCwd = trimmedCwd.isEmpty
            ? ""
            : stripTrailingSlashes(URL(fileURLWithPath: trimmedCwd).resolvingSymlinksInPath().path)
        let trimmedProject = projectName.trimmingCharacters(in: .whitespacesAndNewlines)
        let dirName = trimmedCwd.isEmpty ? trimmedProject : (trimmedCwd as NSString).lastPathComponent
        let home = stripTrailingSlashes(NSHomeDirectory())
        let tildeCwd = makeTildePath(cwd: trimmedCwd, home: home)

        let keywordListLiteral = appleScriptStringListLiteral(agentKeywords)

        return """
        \(appleScriptBoundaryHelpers())

        tell application "Terminal"
            set targetTty to "\(escapeAppleScript(fullTty))"
            set cwd1 to "\(escapeAppleScript(trimmedCwd))"
            set cwd2 to "\(escapeAppleScript(resolvedCwd))"
            set tildeCwd to "\(escapeAppleScript(tildeCwd))"
            set targetDir to "\(escapeAppleScript(dirName))"
            set targetProject to "\(escapeAppleScript(trimmedProject))"
            set agentKeywords to \(keywordListLiteral)

            if targetTty is not "" then
                repeat with w in windows
                    try
                        repeat with t in tabs of w
                            try
                                if tty of t is targetTty then
                                    try
                                        if miniaturized of w then set miniaturized of w to false
                                    end try
                                    set selected tab of w to t
                                    try
                                        set frontmost of w to true
                                    end try
                                    set index of w to 1
                                    return "ok"
                                end if
                            end try
                        end repeat
                    end try
                end repeat
            end if

            set bestScore to 0
            set bestWin to missing value
            set bestTab to missing value

            repeat with w in windows
                try
                    set winTitle to ""
                    try
                        set winTitle to (name of w as text)
                    end try
                    repeat with t in tabs of w
                        try
                            set customTitle to ""
                            try
                                set customTitle to (custom title of t as text)
                            end try
                            set isSelectedTab to false
                            try
                                set isSelectedTab to (selected of t as boolean)
                            end try
                            set procText to ""
                            try
                                set procList to processes of t
                                set AppleScript's text item delimiters to " "
                                set procText to procList as text
                                set AppleScript's text item delimiters to ""
                            end try

                            set tabTitle to customTitle
                            if isSelectedTab and winTitle is not "" then
                                set tabTitle to (customTitle & " " & winTitle)
                            end if
                            set combinedMeta to (tabTitle & " " & procText)

                            set hasCwdMatch to false
                            if cwd1 is not "" and cwd1 is not "/" then
                                if my hasBoundaryToken(tabTitle, cwd1) then set hasCwdMatch to true
                            end if
                            if not hasCwdMatch and cwd2 is not "" and cwd2 is not "/" and cwd2 is not cwd1 then
                                if my hasBoundaryToken(tabTitle, cwd2) then set hasCwdMatch to true
                            end if
                            if not hasCwdMatch and tildeCwd is not "" and tildeCwd is not "~" then
                                if my hasBoundaryToken(tabTitle, tildeCwd) then set hasCwdMatch to true
                            end if

                            set hasDirMatch to false
                            if targetDir is not "" and targetDir is not "/" and targetDir is not "~" then
                                if my hasBoundaryToken(tabTitle, targetDir) then set hasDirMatch to true
                            end if
                            if not hasDirMatch and targetProject is not "" and targetProject is not "/" and targetProject is not "~" then
                                if my hasBoundaryToken(tabTitle, targetProject) then set hasDirMatch to true
                            end if

                            if hasCwdMatch or hasDirMatch then
                                set hasAgentMatch to false
                                repeat with kw in agentKeywords
                                    if my hasBoundaryToken(combinedMeta, (kw as text)) then
                                        set hasAgentMatch to true
                                        exit repeat
                                    end if
                                end repeat

                                set tabScore to 0
                                if hasCwdMatch then
                                    if hasAgentMatch then
                                        set tabScore to 120
                                    else
                                        set tabScore to 95
                                    end if
                                else if hasDirMatch then
                                    if hasAgentMatch then
                                        set tabScore to 85
                                    else
                                        set tabScore to 60
                                    end if
                                end if

                                if tabScore > bestScore then
                                    set bestScore to tabScore
                                    set bestWin to w
                                    set bestTab to t
                                end if
                            end if
                        end try
                    end repeat
                end try
            end repeat

            if bestScore > 0 and bestWin is not missing value and bestTab is not missing value then
                try
                    if miniaturized of bestWin then set miniaturized of bestWin to false
                end try
                set selected tab of bestWin to bestTab
                try
                    set frontmost of bestWin to true
                end try
                set index of bestWin to 1
                return "ok"
            end if
        end tell
        return "none"
        """
    }

    internal static func buildITermScript(
        sessionId: String?,
        tty: String?,
        cwd: String,
        projectName: String,
        agentKeywords: [String]
    ) -> String {
        let trimmedSid = sessionId?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let trimmedTty = tty?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let fullTty = trimmedTty.isEmpty ? "" : (trimmedTty.hasPrefix("/dev/") ? trimmedTty : "/dev/\(trimmedTty)")
        let trimmedCwd = stripTrailingSlashes(cwd.trimmingCharacters(in: .whitespacesAndNewlines))
        let resolvedCwd = trimmedCwd.isEmpty
            ? ""
            : stripTrailingSlashes(URL(fileURLWithPath: trimmedCwd).resolvingSymlinksInPath().path)
        let trimmedProject = projectName.trimmingCharacters(in: .whitespacesAndNewlines)
        let dirName = trimmedCwd.isEmpty ? trimmedProject : (trimmedCwd as NSString).lastPathComponent
        let home = stripTrailingSlashes(NSHomeDirectory())
        let tildeCwd = makeTildePath(cwd: trimmedCwd, home: home)

        let keywordListLiteral = appleScriptStringListLiteral(agentKeywords)

        return """
        \(appleScriptBoundaryHelpers())

        try
            tell application "iTerm2"
                set targetSid to "\(escapeAppleScript(trimmedSid))"
                set targetTty to "\(escapeAppleScript(fullTty))"
                set cwd1 to "\(escapeAppleScript(trimmedCwd))"
                set cwd2 to "\(escapeAppleScript(resolvedCwd))"
                set tildeCwd to "\(escapeAppleScript(tildeCwd))"
                set homeDir to "\(escapeAppleScript(home))"
                set targetDir to "\(escapeAppleScript(dirName))"
                set targetProject to "\(escapeAppleScript(trimmedProject))"
                set agentKeywords to \(keywordListLiteral)

                if targetSid is not "" then
                    repeat with aWindow in windows
                        repeat with aTab in tabs of aWindow
                            repeat with aSession in sessions of aTab
                                try
                                    set uid to (unique ID of aSession as text)
                                    if uid is targetSid or targetSid ends with (":" & uid) or uid ends with (":" & targetSid) then
                                        try
                                            if miniaturized of aWindow then set miniaturized of aWindow to false
                                        end try
                                        try
                                            select aWindow
                                        end try
                                        select aTab
                                        select aSession
                                        set index of aWindow to 1
                                        return "ok"
                                    end if
                                end try
                            end repeat
                        end repeat
                    end repeat
                end if

                if targetTty is not "" then
                    repeat with aWindow in windows
                        repeat with aTab in tabs of aWindow
                            repeat with aSession in sessions of aTab
                                try
                                    if tty of aSession is targetTty then
                                        try
                                            if miniaturized of aWindow then set miniaturized of aWindow to false
                                        end try
                                        try
                                            select aWindow
                                        end try
                                        select aTab
                                        select aSession
                                        set index of aWindow to 1
                                        return "ok"
                                    end if
                                end try
                            end repeat
                        end repeat
                    end repeat
                end if

                set bestScore to 0
                set bestWin to missing value
                set bestTab to missing value
                set bestSess to missing value

                repeat with aWindow in windows
                    repeat with aTab in tabs of aWindow
                        repeat with aSession in sessions of aTab
                            try
                                set sessName to ""
                                try
                                    set sessName to (name of aSession as text)
                                end try
                                set sessPath to ""
                                tell aSession
                                    try
                                        set sessPath to (variable named "path" as text)
                                    end try
                                end tell
                                set sessPath to my trimTrailingSlash(sessPath)

                                set hasAgentMatch to false
                                repeat with kw in agentKeywords
                                    if my hasBoundaryToken(sessName, (kw as text)) then
                                        set hasAgentMatch to true
                                        exit repeat
                                    end if
                                end repeat

                                set sessScore to 0
                                set exactPathMatch to false
                                if sessPath is not "" then
                                    if (cwd1 is not "" and sessPath is cwd1) or (cwd2 is not "" and sessPath is cwd2) then
                                        set exactPathMatch to true
                                    end if
                                end if

                                if exactPathMatch then
                                    if hasAgentMatch then
                                        set sessScore to 120
                                    else
                                        set sessScore to 100
                                    end if
                                else
                                    set prefixPathMatch to false
                                    if sessPath is not "" and sessPath is not "/" and sessPath is not homeDir then
                                        if cwd1 is not "" and cwd1 is not "/" and cwd1 is not homeDir then
                                            if (sessPath starts with (cwd1 & "/")) or (cwd1 starts with (sessPath & "/")) then
                                                set prefixPathMatch to true
                                            end if
                                        end if
                                        if not prefixPathMatch and cwd2 is not "" and cwd2 is not "/" and cwd2 is not homeDir then
                                            if (sessPath starts with (cwd2 & "/")) or (cwd2 starts with (sessPath & "/")) then
                                                set prefixPathMatch to true
                                            end if
                                        end if
                                    end if

                                    if prefixPathMatch then
                                        if hasAgentMatch then
                                            set sessScore to 85
                                        else
                                            set sessScore to 70
                                        end if
                                    else
                                        set titleCwdMatch to false
                                        if cwd1 is not "" and cwd1 is not "/" and my hasBoundaryToken(sessName, cwd1) then set titleCwdMatch to true
                                        if not titleCwdMatch and tildeCwd is not "" and tildeCwd is not "~" and my hasBoundaryToken(sessName, tildeCwd) then set titleCwdMatch to true

                                        set titleDirMatch to false
                                        if targetDir is not "" and targetDir is not "/" and targetDir is not "~" and my hasBoundaryToken(sessName, targetDir) then set titleDirMatch to true
                                        if not titleDirMatch and targetProject is not "" and targetProject is not "/" and targetProject is not "~" and my hasBoundaryToken(sessName, targetProject) then set titleDirMatch to true

                                        if titleCwdMatch then
                                            if hasAgentMatch then
                                                set sessScore to 60
                                            else
                                                set sessScore to 35
                                            end if
                                        else if titleDirMatch then
                                            if hasAgentMatch then
                                                set sessScore to 45
                                            else
                                                set sessScore to 25
                                            end if
                                        end if
                                    end if
                                end if

                                if sessScore > bestScore then
                                    set bestScore to sessScore
                                    set bestWin to aWindow
                                    set bestTab to aTab
                                    set bestSess to aSession
                                end if
                            end try
                        end repeat
                    end repeat
                end repeat

                if bestScore > 0 and bestWin is not missing value and bestTab is not missing value and bestSess is not missing value then
                    try
                        if miniaturized of bestWin then set miniaturized of bestWin to false
                    end try
                    try
                        select bestWin
                    end try
                    select bestTab
                    select bestSess
                    set index of bestWin to 1
                    return "ok"
                end if
            end tell
        end try
        return "none"
        """
    }

    internal static func buildGhosttyScript(
        cwd: String,
        resolvedCwd: String,
        tildeCwd: String,
        dirName: String,
        agentKeywords: [String],
        allowAppleScriptActivate: Bool
    ) -> String {
        let home = stripTrailingSlashes(NSHomeDirectory())
        let keywordListLiteral = appleScriptStringListLiteral(agentKeywords)
        let activateWindowLine = allowAppleScriptActivate
            ? """
                        try
                            activate window bestWin
                        end try
            """
            : ""

        return """
        \(appleScriptBoundaryHelpers())

        try
            tell application "Ghostty"
                set cwd1 to "\(escapeAppleScript(cwd))"
                set cwd2 to "\(escapeAppleScript(resolvedCwd))"
                set tildeCwd to "\(escapeAppleScript(tildeCwd))"
                set homeDir to "\(escapeAppleScript(home))"
                set dirName to "\(escapeAppleScript(dirName))"
                set agentKeywords to \(keywordListLiteral)

                set bestScore to 0
                set bestWin to missing value
                set bestTab to missing value
                set bestTerm to missing value

                repeat with w in windows
                    try
                        repeat with tb in tabs of w
                            try
                                set tabTitle to ""
                                try
                                    set tabTitle to (name of tb as text)
                                end try
                                repeat with tm in terminals of tb
                                    try
                                        set termDir to ""
                                        try
                                            set termDir to (working directory of tm as text)
                                        end try
                                        set termDir to my trimTrailingSlash(termDir)

                                        set termTitle to ""
                                        try
                                            set termTitle to (name of tm as text)
                                        end try
                                        set combinedTitle to (termTitle & " " & tabTitle)

                                        set hasAgentMatch to false
                                        repeat with kw in agentKeywords
                                            if my hasBoundaryToken(combinedTitle, (kw as text)) then
                                                set hasAgentMatch to true
                                                exit repeat
                                            end if
                                        end repeat

                                        set termScore to 0
                                        set exactDirMatch to false
                                        if termDir is not "" then
                                            if (cwd1 is not "" and termDir is cwd1) or (cwd2 is not "" and termDir is cwd2) then
                                                set exactDirMatch to true
                                            end if
                                        end if

                                        if exactDirMatch then
                                            if hasAgentMatch then
                                                set termScore to 120
                                            else
                                                set termScore to 100
                                            end if
                                        else
                                            set subdirMatch to false
                                            if termDir is not "" and termDir is not "/" and termDir is not homeDir then
                                                if cwd1 is not "" and cwd1 is not "/" and cwd1 is not homeDir then
                                                    if (termDir starts with (cwd1 & "/")) or (cwd1 starts with (termDir & "/")) then
                                                        set subdirMatch to true
                                                    end if
                                                end if
                                                if not subdirMatch and cwd2 is not "" and cwd2 is not "/" and cwd2 is not homeDir then
                                                    if (termDir starts with (cwd2 & "/")) or (cwd2 starts with (termDir & "/")) then
                                                        set subdirMatch to true
                                                    end if
                                                end if
                                            end if

                                            if subdirMatch then
                                                if hasAgentMatch then
                                                    set termScore to 80
                                                else
                                                    set termScore to 70
                                                end if
                                            else
                                                set titleCwdMatch to false
                                                if cwd1 is not "" and cwd1 is not "/" and my hasBoundaryToken(combinedTitle, cwd1) then set titleCwdMatch to true
                                                if not titleCwdMatch and tildeCwd is not "" and tildeCwd is not "~" and my hasBoundaryToken(combinedTitle, tildeCwd) then set titleCwdMatch to true

                                                set titleDirMatch to false
                                                if dirName is not "" and dirName is not "/" and dirName is not "~" and my hasBoundaryToken(combinedTitle, dirName) then set titleDirMatch to true

                                                if titleCwdMatch then
                                                    if hasAgentMatch then
                                                        set termScore to 60
                                                    else
                                                        set termScore to 50
                                                    end if
                                                else if titleDirMatch then
                                                    if hasAgentMatch then
                                                        set termScore to 45
                                                    else
                                                        set termScore to 25
                                                    end if
                                                end if
                                            end if
                                        end if

                                        if termScore > bestScore then
                                            set bestScore to termScore
                                            set bestWin to w
                                            set bestTab to tb
                                            set bestTerm to tm
                                        end if
                                    end try
                                end repeat
                            end try
                        end repeat
                    end try
                end repeat

                if bestScore > 0 and bestWin is not missing value and bestTab is not missing value and bestTerm is not missing value then
                    try
                        select tab bestTab
                    end try
                    try
                        focus bestTerm
                    end try
        \(activateWindowLine)
                    return "ok"
                end if
            end tell
        end try
        return "none"
        """
    }

    // MARK: Native AXTabGroup -> AXRadioButton Fallback

    static func activateNativeAXTab(
        pid: pid_t,
        cwd: String,
        projectName: String,
        agentType: String
    ) async -> Bool {
        guard pid > 0, AXIsProcessTrusted() else { return false }
        let trimmedCwd = stripTrailingSlashes(cwd.trimmingCharacters(in: .whitespacesAndNewlines))
        let trimmedProject = projectName.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmedCwd.isEmpty || !trimmedProject.isEmpty else { return false }

        return await withCheckedContinuation { continuation in
            HostWindowNavigator.navigationQueue.async {
                let appElem = AXUIElementCreateApplication(pid)
                let windows = HostWindowNavigator.axWindows(of: appElem).filter { window in
                    let subrole = HostWindowNavigator.axStringAttribute(window, kAXSubroleAttribute as CFString)
                    return subrole != "AXFloatingWindow" && subrole != "AXSystemDialog"
                }

                var bestScore = 0
                var bestWindow: AXUIElement?
                var bestButton: AXUIElement?

                for window in windows {
                    let tabGroups = findAXTabGroups(in: window, maxDepth: 6, maxVisitedNodes: 400)
                    for tabGroup in tabGroups {
                        let buttons = collectAXRadioButtons(in: tabGroup, maxDepth: 2)
                        for button in buttons {
                            let labelParts = [
                                HostWindowNavigator.axStringAttribute(button, kAXTitleAttribute as CFString),
                                HostWindowNavigator.axStringAttribute(button, kAXDescriptionAttribute as CFString),
                                HostWindowNavigator.axStringAttribute(button, kAXHelpAttribute as CFString),
                            ].compactMap { raw -> String? in
                                let trimmed = raw?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
                                return trimmed.isEmpty ? nil : trimmed
                            }
                            let combinedLabel = labelParts.joined(separator: " ")
                            let score = scoreTabTitle(
                                combinedLabel,
                                cwd: trimmedCwd,
                                projectName: trimmedProject,
                                agentType: agentType
                            )
                            if score > bestScore {
                                bestScore = score
                                bestWindow = window
                                bestButton = button
                            }
                        }
                    }
                }

                guard bestScore > 0, let bestWindow, let bestButton else {
                    continuation.resume(returning: false)
                    return
                }

                var minValue: CFTypeRef?
                if AXUIElementCopyAttributeValue(bestWindow, kAXMinimizedAttribute as CFString, &minValue) == .success,
                   let minimized = minValue as? Bool,
                   minimized {
                    _ = AXUIElementSetAttributeValue(bestWindow, kAXMinimizedAttribute as CFString, kCFBooleanFalse)
                }
                _ = AXUIElementPerformAction(bestWindow, kAXRaiseAction as CFString)
                _ = AXUIElementSetAttributeValue(bestWindow, kAXMainAttribute as CFString, kCFBooleanTrue)

                let pressed = AXUIElementPerformAction(bestButton, kAXPressAction as CFString) == .success
                var alreadySelected = false
                var valRef: CFTypeRef?
                if AXUIElementCopyAttributeValue(bestButton, kAXValueAttribute as CFString, &valRef) == .success {
                    if let num = valRef as? Int {
                        alreadySelected = (num == 1)
                    } else if let flag = valRef as? Bool {
                        alreadySelected = flag
                    }
                }

                continuation.resume(returning: pressed || alreadySelected)
            }
        }
    }

    nonisolated private static func findAXTabGroups(
        in root: AXUIElement,
        maxDepth: Int,
        maxVisitedNodes: Int
    ) -> [AXUIElement] {
        var result: [AXUIElement] = []
        var queue: [(element: AXUIElement, depth: Int)] = [(root, 0)]
        var head = 0
        var visited = 0

        while head < queue.count, visited < maxVisitedNodes {
            let (elem, depth) = queue[head]
            head += 1
            guard depth <= maxDepth else { continue }
            visited += 1

            let role = HostWindowNavigator.axStringAttribute(elem, kAXRoleAttribute as CFString)
            if role == "AXTabGroup" {
                result.append(elem)
                continue
            }
            if depth < maxDepth {
                for child in HostWindowNavigator.axChildren(elem) {
                    queue.append((child, depth + 1))
                }
            }
        }
        return result
    }

    nonisolated private static func collectAXRadioButtons(
        in tabGroup: AXUIElement,
        maxDepth: Int
    ) -> [AXUIElement] {
        var buttons: [AXUIElement] = []
        var queue: [(element: AXUIElement, depth: Int)] = [(tabGroup, 0)]
        var head = 0
        var visited = 0

        while head < queue.count, visited < 120 {
            let (elem, depth) = queue[head]
            head += 1
            visited += 1

            if depth > 0 {
                let role = HostWindowNavigator.axStringAttribute(elem, kAXRoleAttribute as CFString)
                if role == "AXRadioButton" {
                    buttons.append(elem)
                    continue
                }
            }
            if depth < maxDepth {
                for child in HostWindowNavigator.axChildren(elem) {
                    queue.append((child, depth + 1))
                }
            }
        }
        return buttons
    }

    // MARK: AppleScript Execution

    @discardableResult
    static func activateGhosttyTab(
        cwd: String,
        projectName: String,
        agentType: String = "",
        terminal: TerminalRoutingHint?,
        allowAppleScriptActivate: Bool
    ) async -> Bool {
        let trimmedCwd = stripTrailingSlashes(cwd.trimmingCharacters(in: .whitespacesAndNewlines))
        let trimmedProject = projectName.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmedCwd.isEmpty || !trimmedProject.isEmpty else { return false }

        let resolvedCwd = trimmedCwd.isEmpty
            ? ""
            : stripTrailingSlashes(URL(fileURLWithPath: trimmedCwd).resolvingSymlinksInPath().path)
        let dirName = trimmedCwd.isEmpty ? trimmedProject : (trimmedCwd as NSString).lastPathComponent
        let home = stripTrailingSlashes(NSHomeDirectory())
        let tildeCwd = makeTildePath(cwd: trimmedCwd, home: home)
        let keywords = agentMatchKeywords(for: agentType)

        let script = buildGhosttyScript(
            cwd: trimmedCwd,
            resolvedCwd: resolvedCwd,
            tildeCwd: tildeCwd,
            dirName: dirName,
            agentKeywords: keywords,
            allowAppleScriptActivate: allowAppleScriptActivate
        )
        return await runOsascriptBool(script)
    }

    private static func activateITerm(
        sessionId: String?,
        tty: String?,
        cwd: String,
        projectName: String,
        agentType: String
    ) async -> Bool {
        let trimmedSid = sessionId?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let trimmedTty = tty?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let trimmedCwd = stripTrailingSlashes(cwd.trimmingCharacters(in: .whitespacesAndNewlines))
        let trimmedProject = projectName.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmedSid.isEmpty || !trimmedTty.isEmpty || !trimmedCwd.isEmpty || !trimmedProject.isEmpty else {
            return false
        }

        let script = buildITermScript(
            sessionId: trimmedSid.isEmpty ? nil : trimmedSid,
            tty: trimmedTty.isEmpty ? nil : trimmedTty,
            cwd: trimmedCwd,
            projectName: trimmedProject,
            agentKeywords: agentMatchKeywords(for: agentType)
        )
        return await runOsascriptBool(script)
    }

    private static func activateTerminalApp(
        tty: String?,
        cwd: String,
        projectName: String,
        agentType: String
    ) async -> Bool {
        let trimmedTty = tty?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let trimmedCwd = stripTrailingSlashes(cwd.trimmingCharacters(in: .whitespacesAndNewlines))
        let trimmedProject = projectName.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmedTty.isEmpty || !trimmedCwd.isEmpty || !trimmedProject.isEmpty else {
            return false
        }

        let script = buildTerminalAppScript(
            tty: trimmedTty,
            cwd: trimmedCwd,
            projectName: trimmedProject,
            agentKeywords: agentMatchKeywords(for: agentType)
        )
        return await runOsascriptBool(script)
    }

    private static func runOsascriptBool(_ source: String) async -> Bool {
        guard let data = await TerminalMultiplexerActivator.runShortProcessOutput(
            executablePath: osascriptPath,
            arguments: ["-e", source],
            timeoutSeconds: scriptTimeoutSeconds
        ) else {
            return false
        }
        let text = String(data: data, encoding: .utf8)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        return text == "ok"
    }

    private static func makeTildePath(cwd: String, home: String) -> String {
        guard !cwd.isEmpty else { return "" }
        if cwd == home { return "~" }
        if !home.isEmpty && cwd.hasPrefix(home + "/") {
            return "~" + String(cwd.dropFirst(home.count))
        }
        return ""
    }

    private static func appleScriptStringListLiteral(_ items: [String]) -> String {
        if items.isEmpty { return "{}" }
        let quoted = items.map { "\"\(escapeAppleScript($0))\"" }
        return "{\(quoted.joined(separator: ", "))}"
    }

    private static func appleScriptBoundaryHelpers() -> String {
        """
        on trimTrailingSlash(p)
            set s to p
            repeat while (length of s) > 1 and s ends with "/"
                set s to text 1 thru -2 of s
            end repeat
            return s
        end trimTrailingSlash

        on isBoundaryChar(ch)
            if ch is "" then return true
            return ("abcdefghijklmnopqrstuvwxyz0123456789_-" does not contain ch)
        end isBoundaryChar

        on hasBoundaryToken(haystackText, tokenText)
            if tokenText is "" or haystackText is "" then return false
            set searchText to haystackText
            set tokenLen to length of tokenText
            repeat
                set pos to offset of tokenText in searchText
                if pos = 0 then return false
                set beforeChar to ""
                if pos > 1 then set beforeChar to character (pos - 1) of searchText
                set afterPos to pos + tokenLen
                set afterChar to ""
                if afterPos <= (length of searchText) then set afterChar to character afterPos of searchText
                if my isBoundaryChar(beforeChar) and my isBoundaryChar(afterChar) then return true
                if (length of searchText) <= pos then return false
                set searchText to text (pos + 1) thru -1 of searchText
            end repeat
        end hasBoundaryToken
        """
    }

    private static func stripTrailingSlashes(_ path: String) -> String {
        var result = path
        while result.count > 1, result.hasSuffix("/") {
            result.removeLast()
        }
        return result
    }

    private static func escapeAppleScript(_ s: String) -> String {
        s.replacingOccurrences(of: "\\", with: "\\\\")
            .replacingOccurrences(of: "\"", with: "\\\"")
    }
}
