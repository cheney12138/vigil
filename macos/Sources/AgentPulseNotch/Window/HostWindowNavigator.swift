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
        let hintedTerminalApp = terminal.flatMap { resolveTerminalApp(for: $0, from: runningApps) }
        let terminalApps = terminalAndIdeApps(from: runningApps)
        let hasCliTerminalHint = hasExplicitCliTerminalContext(terminal)

        guard AXIsProcessTrusted() else {
            guard let fallbackApp = hintedTerminalApp
                ?? workbuddyApps.first
                ?? codexApps.first
                ?? resolveHostApp(for: agentType, from: runningApps) else {
                return .appNotFound
            }
            let opts = ["AXTrustedCheckOptionPrompt": true] as CFDictionary
            _ = AXIsProcessTrustedWithOptions(opts)
            await activateAppSafely(fallbackApp, projectName: trimmedProject, cwd: cwd, terminal: terminal)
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
                    terminal: terminal,
                    bundleId: targetBundleId,
                    appName: targetAppName,
                    cwd: cwd,
                    projectName: trimmedProject
                )
            }.value

            let matchedWindow = await runOnNavigationQueue {
                let appElem = AXUIElementCreateApplication(pid)
                let windows = axWindows(of: appElem)
                return findMatchingWindow(in: windows, projectName: trimmedProject, cwd: cwd)
                    .map(AXElementBox.init)
            }
            if let matchedWindow {
                await raiseAndFocusWindow(matchedWindow.element)
                await activateAppSafely(hintedTerminalApp, projectName: trimmedProject, cwd: cwd, terminal: terminal)
                return .switchedPanel
            }
            await activateAppSafely(hintedTerminalApp, projectName: trimmedProject, cwd: cwd, terminal: terminal)
            return (didActivateMultiplexer || tabSwitched) ? .switchedPanel : .activatedWindow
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
                await activateAppSafely(workbuddyApp, projectName: trimmedProject, cwd: cwd, terminal: terminal)
                return .switchedPanel
            }
            if let workbuddyApp = workbuddyApps.first {
                await activateAppSafely(workbuddyApp, projectName: trimmedProject, cwd: cwd, terminal: terminal)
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
                await activateAppSafely(codexApp, projectName: trimmedProject, cwd: cwd, terminal: terminal)
                return .switchedPanel
            }
            if let codexApp = codexApps.first {
                await activateAppSafely(codexApp, projectName: trimmedProject, cwd: cwd, terminal: terminal)
                return .activatedWindow
            }
        }

        // 2) 优先在运行中的终端 / IDE 窗口里寻找显式匹配 cwd / projectName 的窗口
        //    （涵盖 Ghostty / iTerm2 / Warp / WezTerm / Kitty / cmux / Terminal / Zed / Cursor / Trae / Qoder / OpenCode / VS Code 等）。
        if !terminalApps.isEmpty {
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
                _ = await Task.detached(priority: .userInitiated) {
                    await TerminalTabActivator.activateTabIfApplicable(
                        terminal: terminal,
                        bundleId: targetBundleId,
                        appName: targetAppName,
                        cwd: cwd,
                        projectName: trimmedProject
                    )
                }.value
                await raiseAndFocusWindow(matchedTerminal.window.element)
                await activateAppSafely(matchedApp, projectName: trimmedProject, cwd: cwd, terminal: terminal)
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
                await activateAppSafely(codexApp, projectName: trimmedProject, cwd: cwd, terminal: terminal)
                return .switchedPanel
            }
            if let codexApp = codexApps.first {
                await activateAppSafely(codexApp, projectName: trimmedProject, cwd: cwd, terminal: terminal)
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
        await activateAppSafely(targetApp, projectName: trimmedProject, cwd: cwd, terminal: terminal)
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

        var effectiveMatchedLink: AntigravityLinkHit? {
            matchedLink ?? fallbackMatchedLink
        }

        var projectButton: (element: AXUIElement, window: AXUIElement)? {
            exactProjectButton ?? fallbackProjectButton
        }
    }

    private static func findAndPressAntigravityConversation(
        pid: pid_t,
        sessionIds: [String],
        projectName: String,
        raiseWindow: Bool = true
    ) async -> Bool {
        var snapshot = await runAXWork(interactive: raiseWindow) {
            let appElem = AXUIElementCreateApplication(pid)
            ensureManualAccessibility(appElem: appElem, pid: pid)
            return scanAntigravityTree(
                appElem: appElem,
                targetSessionIds: sessionIds,
                projectName: projectName
            )
        }

        // 首次开启 AXManualAccessibility 时 Electron 需要异步构建 DOM AX 树
        if snapshot.effectiveMatchedLink == nil && snapshot.links.isEmpty {
            try? await Task.sleep(nanoseconds: initialTreeBuildDelayNs)
            snapshot = await runAXWork(interactive: raiseWindow) {
                let appElem = AXUIElementCreateApplication(pid)
                return scanAntigravityTree(
                    appElem: appElem,
                    targetSessionIds: sessionIds,
                    projectName: projectName
                )
            }
        }

        if let matchedLink = snapshot.effectiveMatchedLink {
            if await pressLinkAsync(matchedLink, raiseWindow: raiseWindow) {
                return true
            }
        }

        if !sessionIds.isEmpty,
           let candidateHit = matchingLink(sessionIds: sessionIds, in: snapshot.links) {
            if await pressLinkAsync(candidateHit, raiseWindow: raiseWindow) {
                return true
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
            if let matchedLink = expandedSnapshot.effectiveMatchedLink,
               await pressLinkAsync(matchedLink, raiseWindow: raiseWindow) {
                return true
            }
            if let candidateHit = matchingLink(sessionIds: sessionIds, in: expandedSnapshot.links),
               await pressLinkAsync(candidateHit, raiseWindow: raiseWindow) {
                return true
            }
        }

        return false
    }

    private static func pressLinkAsync(_ hit: AntigravityLinkHit, raiseWindow: Bool = true) async -> Bool {
        if raiseWindow {
            await raiseAndFocusWindow(hit.window)
        }
        return await runAXWork(interactive: raiseWindow) {
            AXUIElementPerformAction(hit.element, kAXPressAction as CFString) == .success
        }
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
            if role == "AXWebArea",
               let rawURL = axURLString(element)?.trimmingCharacters(in: .whitespacesAndNewlines),
               !rawURL.isEmpty {
                let lowerURL = rawURL.lowercased()
                let isRelevant = rawURL.contains("/c/")
                    || lowerURL.hasPrefix("vscode-file://")
                    || lowerURL.hasPrefix("file://")
                if !isRelevant {
                    return
                }
            } else if role == "AXLink",
                      let urlString = axURLString(element),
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
            } else if role == "AXButton",
                      !projectName.isEmpty,
                      let rawTitle = axStringAttribute(element, kAXTitleAttribute as CFString) {
                let title = rawTitle.trimmingCharacters(in: .whitespacesAndNewlines)
                if snapshot.exactProjectButton == nil, title == projectName {
                    snapshot.exactProjectButton = (element, owningWindow)
                } else if snapshot.fallbackProjectButton == nil,
                          title.caseInsensitiveCompare(projectName) == .orderedSame {
                    snapshot.fallbackProjectButton = (element, owningWindow)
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

    /// 统一宿主激活入口：对 Ghostty 严禁直接调 `app.activate()` 触发 Quick Terminal，
    /// 而是优先通过 AXUIElement 提升/解最小化普通窗口并用 `openApplication` 无感置前。
    private static func activateAppSafely(
        _ app: NSRunningApplication,
        projectName: String,
        cwd: String,
        terminal: TerminalRoutingHint?
    ) async {
        guard !isRunningUnderXCTest else { return }
        if isGhosttyApp(app) {
            await activateGhosttySafely(app: app, projectName: projectName, cwd: cwd, terminal: terminal)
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
        terminal: TerminalRoutingHint?
    ) async {
        if app.isHidden {
            app.unhide()
        }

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
        let hasNormalWindow = axResult.hasNormalWindow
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
        _ = app.activate(options: [.activateIgnoringOtherApps])
        let pid = app.processIdentifier
        await runOnNavigationQueue {
            guard AXIsProcessTrusted() else { return }
            let appElem = AXUIElementCreateApplication(pid)
            _ = AXUIElementSetAttributeValue(appElem, kAXFrontmostAttribute as CFString, kCFBooleanTrue)
        }
        // macOS 14+ 协同激活机制下，后台 LSUIElement / 非激活面板调用 `app.activate()`
        // 常被系统静默忽略且仍返回 true；若目标 App 仍未置前，必须通过 LaunchServices
        // `NSWorkspace.openApplication` 显式激活（跨 Space 有效且不依赖辅助功能权限）。
        if !app.isActive, let bundleURL = app.bundleURL {
            let config = NSWorkspace.OpenConfiguration()
            config.activates = true
            _ = try? await NSWorkspace.shared.openApplication(at: bundleURL, configuration: config)
        }
    }

    // MARK: - AX 属性读取工具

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
            if role == "AXWebArea" {
                if let rawURL = axURLString(element)?.trimmingCharacters(in: .whitespacesAndNewlines),
                   !rawURL.isEmpty {
                    if let convId = extractConversationId(from: rawURL) {
                        if targetId == nil || targetId == convId {
                            return (element, convId)
                        }
                        continue
                    }
                    let lowerURL = rawURL.lowercased()
                    let isRelevantContainer = lowerURL.hasPrefix("vscode-file://") || lowerURL.hasPrefix("file://")
                    if !isRelevantContainer {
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

    nonisolated private static func axWindows(of appElem: AXUIElement) -> [AXUIElement] {
        var value: CFTypeRef?
        guard AXUIElementCopyAttributeValue(appElem, kAXWindowsAttribute as CFString, &value) == .success,
              let windows = value as? [AXUIElement] else {
            return []
        }
        var standardWindows: [AXUIElement] = []
        var otherWindows: [AXUIElement] = []
        for window in windows {
            if axStringAttribute(window, kAXSubroleAttribute as CFString) == "AXStandardWindow" {
                standardWindows.append(window)
            } else {
                otherWindows.append(window)
            }
        }
        return standardWindows + otherWindows
    }

    nonisolated private static func axChildren(_ elem: AXUIElement) -> [AXUIElement] {
        var value: CFTypeRef?
        guard AXUIElementCopyAttributeValue(elem, kAXChildrenAttribute as CFString, &value) == .success,
              let children = value as? [AXUIElement] else {
            return []
        }
        return children
    }

    nonisolated private static func axStringAttribute(_ elem: AXUIElement, _ attribute: CFString) -> String? {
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
        let byteCount = pids.withUnsafeMutableBytes { buf in
            proc_listallpids(buf.baseAddress, Int32(buf.count))
        }
        guard byteCount > 0 else {
            return nil
        }

        let count = min(pids.count, max(0, Int(byteCount) / MemoryLayout<pid_t>.size))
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

// MARK: - 原生终端 Tab/Session 精准切换（iTerm2 / Terminal.app / Ghostty via osascript 子进程）

private enum TerminalTabActivator {
    private static let osascriptPath = "/usr/bin/osascript"
    private static let scriptTimeoutSeconds: TimeInterval = 1.5

    static func activateTabIfApplicable(
        terminal: TerminalRoutingHint?,
        bundleId: String?,
        appName: String?,
        cwd: String,
        projectName: String
    ) async -> Bool {
        let lowerBundle = bundleId?.lowercased() ?? ""
        let lowerName = appName?.lowercased() ?? ""
        let lowerProgram = terminal?.termProgram?.lowercased() ?? ""

        let inTmux = !(terminal?.tmuxPane?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ?? true)
        let effectiveTty = inTmux ? terminal?.tmuxClientTty : terminal?.tty

        if lowerBundle.contains("iterm") || lowerName.contains("iterm") || lowerProgram.contains("iterm") {
            return await activateITerm(
                sessionId: terminal?.itermSessionId,
                tty: effectiveTty,
                cwd: cwd,
                projectName: projectName
            )
        }

        if lowerBundle == "com.apple.terminal"
            || (lowerBundle.isEmpty && (lowerName == "terminal" || lowerProgram == "apple_terminal")) {
            return await activateTerminalApp(
                tty: effectiveTty,
                cwd: cwd,
                projectName: projectName
            )
        }

        if lowerBundle == "com.mitchellh.ghostty" || lowerName == "ghostty" || lowerProgram == "ghostty" {
            return await activateGhosttyTab(
                cwd: cwd,
                projectName: projectName,
                terminal: terminal,
                allowAppleScriptActivate: false
            )
        }

        return false
    }

    @discardableResult
    static func activateGhosttyTab(
        cwd: String,
        projectName: String,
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
        let home = NSHomeDirectory()
        let tildeCwd: String = {
            guard !trimmedCwd.isEmpty else { return "" }
            if trimmedCwd == home { return "~" }
            if trimmedCwd.hasPrefix(home + "/") { return "~" + String(trimmedCwd.dropFirst(home.count)) }
            return ""
        }()

        let activateLine = allowAppleScriptActivate ? "activate" : ""
        let script = """
        tell application "Ghostty"
            set allTerms to terminals
            set cwd1 to "\(escapeAppleScript(trimmedCwd))"
            set cwd2 to "\(escapeAppleScript(resolvedCwd))"
            set tildeCwd to "\(escapeAppleScript(tildeCwd))"
            set dirName to "\(escapeAppleScript(dirName))"
            set matches to {}

            if cwd1 is not "" then
                try
                    set matches to (every terminal whose working directory is cwd1)
                end try
            end if
            if (count of matches) = 0 and cwd2 is not "" and cwd2 is not cwd1 then
                try
                    set matches to (every terminal whose working directory is cwd2)
                end try
            end if
            if (count of matches) = 0 then
                repeat with t in allTerms
                    try
                        set tname to (name of t as text)
                        if (tildeCwd is not "" and tname contains tildeCwd) or (cwd1 is not "" and tname contains cwd1) or (dirName is not "" and tname contains dirName) then
                            set end of matches to t
                        end if
                    end try
                end repeat
            end if
            if (count of matches) > 0 then
                focus (item 1 of matches)
                \(activateLine)
                return "ok"
            end if
        end tell
        return "none"
        """
        return await runOsascriptBool(script)
    }

    private static func activateITerm(
        sessionId: String?,
        tty: String?,
        cwd: String,
        projectName: String
    ) async -> Bool {
        if let sid = sessionId?.trimmingCharacters(in: .whitespacesAndNewlines), !sid.isEmpty {
            let escapedSid = escapeAppleScript(sid)
            let script = """
            try
                tell application "iTerm2"
                    repeat with aWindow in windows
                        repeat with aTab in tabs of aWindow
                            repeat with aSession in sessions of aTab
                                try
                                    set uid to (unique ID of aSession as text)
                                    if uid is "\(escapedSid)" or "\(escapedSid)" ends with (":" & uid) or uid ends with (":" & "\(escapedSid)") then
                                        if miniaturized of aWindow then set miniaturized of aWindow to false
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
                end tell
            end try
            return "none"
            """
            if await runOsascriptBool(script) {
                return true
            }
        }

        if let rawTty = tty?.trimmingCharacters(in: .whitespacesAndNewlines), !rawTty.isEmpty {
            let fullTty = rawTty.hasPrefix("/dev/") ? rawTty : "/dev/\(rawTty)"
            let escapedTty = escapeAppleScript(fullTty)
            let script = """
            try
                tell application "iTerm2"
                    repeat with aWindow in windows
                        repeat with aTab in tabs of aWindow
                            repeat with aSession in sessions of aTab
                                try
                                    if tty of aSession is "\(escapedTty)" then
                                        if miniaturized of aWindow then set miniaturized of aWindow to false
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
                end tell
            end try
            return "none"
            """
            if await runOsascriptBool(script) {
                return true
            }
        }

        let dirName = cwd.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            ? projectName.trimmingCharacters(in: .whitespacesAndNewlines)
            : (cwd as NSString).lastPathComponent
        guard !dirName.isEmpty else { return false }
        let escapedDir = escapeAppleScript(dirName)
        let script = """
        try
            tell application "iTerm2"
                repeat with aWindow in windows
                    repeat with aTab in tabs of aWindow
                        repeat with aSession in sessions of aTab
                            try
                                if name of aSession contains "\(escapedDir)" or path of aSession contains "\(escapedDir)" then
                                    if miniaturized of aWindow then set miniaturized of aWindow to false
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
            end tell
        end try
        return "none"
        """
        return await runOsascriptBool(script)
    }

    private static func activateTerminalApp(
        tty: String?,
        cwd: String,
        projectName: String
    ) async -> Bool {
        let fullTty: String = {
            guard let raw = tty?.trimmingCharacters(in: .whitespacesAndNewlines), !raw.isEmpty else { return "" }
            return raw.hasPrefix("/dev/") ? raw : "/dev/\(raw)"
        }()
        let dirName = cwd.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            ? projectName.trimmingCharacters(in: .whitespacesAndNewlines)
            : (cwd as NSString).lastPathComponent
        guard !fullTty.isEmpty || !dirName.isEmpty else { return false }

        let escapedTty = escapeAppleScript(fullTty)
        let escapedDir = escapeAppleScript(dirName)
        let script = """
        tell application "Terminal"
            set targetTty to "\(escapedTty)"
            set targetDir to "\(escapedDir)"
            if targetTty is not "" then
                repeat with w in windows
                    try
                        repeat with t in tabs of w
                            try
                                if tty of t is targetTty then
                                    if miniaturized of w then set miniaturized of w to false
                                    set selected tab of w to t
                                    set index of w to 1
                                    return "ok"
                                end if
                            end try
                        end repeat
                    end try
                end repeat
            end if
            if targetDir is not "" then
                repeat with w in windows
                    try
                        repeat with t in tabs of w
                            try
                                if ((name of t as text) contains targetDir) or (custom title of t contains targetDir) then
                                    if miniaturized of w then set miniaturized of w to false
                                    set selected tab of w to t
                                    set index of w to 1
                                    return "ok"
                                end if
                            end try
                        end repeat
                    end try
                end repeat
            end if
        end tell
        return "none"
        """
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
