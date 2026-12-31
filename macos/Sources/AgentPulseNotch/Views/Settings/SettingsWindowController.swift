import AppKit
import ApplicationServices
import Observation
import ServiceManagement
import SwiftUI

// ============================================================================
// SettingsWindowController — Vigil 独立设置窗口控制器与系统权限/登录项桥接
// ============================================================================

@MainActor
@Observable
final class AccessibilityTrustMonitor {
    var isTrusted: Bool = AXIsProcessTrusted()

    var isPolling: Bool {
        if let pollTask {
            return !pollTask.isCancelled
        }
        return false
    }

    @ObservationIgnored private var pollTask: Task<Void, Never>?

    func refresh() {
        let latest = AXIsProcessTrusted()
        if isTrusted != latest {
            isTrusted = latest
        }
    }

    func openAccessibilitySettings() {
        let opts = ["AXTrustedCheckOptionPrompt": true] as CFDictionary
        _ = AXIsProcessTrustedWithOptions(opts)
        if let url = URL(string: "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility") {
            NSWorkspace.shared.open(url)
        }
        PermissionDragOverlay.shared.show(resetUserDismiss: true)
        refresh()
    }

    func startPolling(deferInitialRefresh: Bool = false) {
        if !deferInitialRefresh {
            refresh()
        }
        if let pollTask, !pollTask.isCancelled {
            return
        }
        pollTask = Task { @MainActor [weak self] in
            if deferInitialRefresh {
                self?.refresh()
            }
            while !Task.isCancelled {
                try? await Task.sleep(nanoseconds: 1_500_000_000)
                guard !Task.isCancelled, let self else { break }
                self.refresh()
            }
        }
    }

    func resumePolling(deferInitialRefresh: Bool = false) {
        startPolling(deferInitialRefresh: deferInitialRefresh)
    }

    func restartPolling() {
        stopPolling()
        startPolling()
    }

    func stopPolling() {
        pollTask?.cancel()
        pollTask = nil
    }
}

@MainActor
@Observable
final class SettingsWindowVisibilityModel {
    /// 设置窗口是否处于打开状态：关闭或未上屏预热时为 false，卸载重型视图树；
    /// 窗口打开后即便暂时被其他应用遮挡也保持为 true，保留后备缓冲与页面状态，避免 Cmd+Tab 切回先空白再重建。
    var isMounted: Bool
    /// 设置窗口是否真正在屏幕上可见且未被全屏遮挡：遮挡时为 false，暂停心电示波/Logo 动画与权限轮询。
    var isVisible: Bool

    init(isVisible: Bool = false, isMounted: Bool? = nil) {
        self.isVisible = isVisible
        self.isMounted = isMounted ?? isVisible
    }
}

private struct VigilSettingsWindowVisibleKey: EnvironmentKey {
    static let defaultValue: Bool = true
}

extension EnvironmentValues {
    var vigilSettingsWindowVisible: Bool {
        get { self[VigilSettingsWindowVisibleKey.self] }
        set { self[VigilSettingsWindowVisibleKey.self] = newValue }
    }
}

private struct SettingsWindowVisibilityHost<Content: View>: View {
    let visibilityModel: SettingsWindowVisibilityModel
    let store: PulseStore
    @State private var opticalGazeTracker = OpticalEyesGazeTracker()
    @ViewBuilder let content: () -> Content

    var body: some View {
        if visibilityModel.isMounted {
            content()
                .environment(\.vigilSettingsWindowVisible, visibilityModel.isVisible)
                .environment(\.vigilDrawerVisible, visibilityModel.isVisible)
                .environment(\.vigilOpticalEyeEngine, store.opticalEyeRenderEngine)
                .environment(\.vigilOpticalEyeFallbackArchetype, store.opticalEyeFallbackArchetype)
                .environment(\.vigilOpticalEyesGazeEnabled, store.opticalEyesGazeEnabled)
                .environment(\.vigilOpticalEyesGazeTracker, opticalGazeTracker)
        } else {
            VigilSettingsTheme.contentBackground
                .ignoresSafeArea()
        }
    }
}

@MainActor
@Observable
final class LoginItemStatusModel {
    var isEnabled: Bool = false
    var requiresApproval: Bool = false
    var errorMessage: String?

    init() {
        refresh()
    }

    func refresh() {
        let status = SMAppService.mainApp.status
        switch status {
        case .enabled:
            isEnabled = true
            requiresApproval = false
        case .requiresApproval:
            isEnabled = true
            requiresApproval = true
        case .notRegistered, .notFound:
            isEnabled = false
            requiresApproval = false
        @unknown default:
            isEnabled = false
            requiresApproval = false
        }
    }

    func setEnabled(_ enabled: Bool) {
        errorMessage = nil
        do {
            if enabled {
                try SMAppService.mainApp.register()
            } else {
                try SMAppService.mainApp.unregister()
            }
            refresh()
        } catch {
            refresh()
            errorMessage = "当前运行包暂无法直接修改登录项（\(error.localizedDescription)），请通过打包后的 Vigil.app 启用或在系统设置中手动添加。"
        }
    }

    func openSystemLoginItemsSettings() {
        SMAppService.openSystemSettingsLoginItems()
    }
}

final class SettingsPanelWindow: NSWindow {
    var onToggleSearch: (() -> Void)?
    var onEscapeKey: (() -> Bool)?

    override var canBecomeKey: Bool { true }
    override var canBecomeMain: Bool { true }

    override func selectNextKeyView(_ sender: Any?) {}
    override func selectPreviousKeyView(_ sender: Any?) {}

    override func makeFirstResponder(_ responder: NSResponder?) -> Bool {
        if let responder, responder !== self, !(responder is NSText) {
            return super.makeFirstResponder(nil)
        }
        return super.makeFirstResponder(responder)
    }

    override func sendEvent(_ event: NSEvent) {
        if (event.type == .keyDown || event.type == .keyUp), event.keyCode == 48 {
            return
        }
        super.sendEvent(event)
    }

    override func keyDown(with event: NSEvent) {
        super.keyDown(with: event)
    }

    override func cancelOperation(_ sender: Any?) {
        performClose(sender)
    }

    override func performKeyEquivalent(with event: NSEvent) -> Bool {
        let flags = event.modifierFlags.intersection(.deviceIndependentFlagsMask)
        if event.keyCode == 48 {
            return true
        }
        if flags == .command, event.charactersIgnoringModifiers?.lowercased() == "w" {
            performClose(nil)
            return true
        }
        if flags == .command, event.charactersIgnoringModifiers?.lowercased() == "k" {
            onToggleSearch?()
            return true
        }
        if flags.isEmpty, event.keyCode == 53 {
            if onEscapeKey?() == true {
                return true
            }
            performClose(nil)
            return true
        }
        return super.performKeyEquivalent(with: event)
    }
}

@MainActor
final class SettingsWindowController: NSObject, NSWindowDelegate {
    @MainActor
    private static weak var activeController: SettingsWindowController?
    @MainActor
    private static var fallbackControllers: [ObjectIdentifier: SettingsWindowController] = [:]

    private let store: PulseStore
    let accessibilityMonitor = AccessibilityTrustMonitor()
    private let loginItemModel = LoginItemStatusModel()
    let navigation = SettingsNavigationModel()
    let visibilityModel = SettingsWindowVisibilityModel()

    nonisolated static let idleTeardownDelayNanoseconds: UInt64 = 20_000_000_000

    private var window: SettingsPanelWindow?
    private var appBecomeActiveObserver: NSObjectProtocol?
    private var pendingSystemRefreshTask: Task<Void, Never>?
    private var idleTeardownTask: Task<Void, Never>?
    private var didReleaseColdPayloads = false
    var onIdleTeardown: (@MainActor () -> Void)?

    static func shouldPollAccessibility(for tab: SettingsTab) -> Bool {
        tab == .about || tab == .rulesAndAudit
    }

    var isWindowVisible: Bool {
        visibilityModel.isVisible
    }

    var isWindowMounted: Bool {
        visibilityModel.isMounted
    }

    var isAccessibilityPollingActive: Bool {
        accessibilityMonitor.isPolling
    }

    var hasRetainedWindow: Bool {
        window != nil
    }

    var isIdleTeardownScheduled: Bool {
        idleTeardownTask != nil
    }

    init(store: PulseStore) {
        self.store = store
        super.init()
        let key = ObjectIdentifier(store)
        if let existingFallback = Self.fallbackControllers.removeValue(forKey: key) {
            navigation.selectedTab = existingFallback.navigation.selectedTab
            navigation.dataSourcesSubtab = existingFallback.navigation.dataSourcesSubtab
            navigation.workshopSubtab = existingFallback.navigation.workshopSubtab
            navigation.rulesSubtab = existingFallback.navigation.rulesSubtab
            existingFallback.window?.close()
        }
        Self.activeController = self
    }

    @MainActor
    static func open(tab: SettingsTab, store: PulseStore) {
        if let activeController {
            activeController.showWindow(tab: tab)
            return
        }
        let key = ObjectIdentifier(store)
        let controller = fallbackControllers[key] ?? SettingsWindowController(store: store)
        fallbackControllers[key] = controller
        controller.showWindow(tab: tab)
    }

    deinit {
        pendingSystemRefreshTask?.cancel()
        idleTeardownTask?.cancel()
        if let appBecomeActiveObserver {
            NotificationCenter.default.removeObserver(appBecomeActiveObserver)
        }
    }

    /// 在菜单栏面板打开后异步预热设置窗口与 SwiftUI 宿主，避免首次点击瓷砖时冷启动停顿。
    func preloadWindowIfNeeded() {
        guard !Self.isRunningTests, window == nil else { return }
        _ = ensureWindow()
    }

    private func scheduleDeferredSystemStatusRefresh() {
        guard !Self.isRunningTests else { return }
        pendingSystemRefreshTask?.cancel()
        pendingSystemRefreshTask = Task { @MainActor [weak self] in
            await Task.yield()
            guard !Task.isCancelled, let self else { return }
            self.accessibilityMonitor.refresh()
            self.loginItemModel.refresh()
        }
    }

    private static var isRunningTests: Bool {
        ProcessInfo.processInfo.environment["XCTestConfigurationFilePath"] != nil
            || NSClassFromString("XCTestCase") != nil
    }

    var isWindowRestorable: Bool {
        window?.isRestorable ?? false
    }

    var isNativeWindowOnScreen: Bool {
        window?.isVisible ?? false
    }

    func closeSilently() {
        idleTeardownTask?.cancel()
        idleTeardownTask = nil
        visibilityModel.isVisible = false
        visibilityModel.isMounted = false
        accessibilityMonitor.stopPolling()
        releaseWindowResources()
    }

    func scheduleIdleTeardown(afterNanoseconds delayNs: UInt64 = idleTeardownDelayNanoseconds) {
        idleTeardownTask?.cancel()
        idleTeardownTask = Task { @MainActor [weak self] in
            do {
                try await Task.sleep(nanoseconds: delayNs)
            } catch {
                return
            }
            guard !Task.isCancelled, let self else { return }
            self.idleTeardownTask = nil
            self.releaseWindowIfClosed()
        }
    }

    @discardableResult
    func releaseWindowIfClosed() -> Bool {
        guard !visibilityModel.isMounted, !visibilityModel.isVisible else { return false }
        releaseWindowResources()
        onIdleTeardown?()
        return true
    }

    private func releaseWindowResources() {
        pendingSystemRefreshTask?.cancel()
        pendingSystemRefreshTask = nil
        if let appBecomeActiveObserver {
            NotificationCenter.default.removeObserver(appBecomeActiveObserver)
            self.appBecomeActiveObserver = nil
        }
        if let existing = window {
            existing.delegate = nil
            existing.orderOut(nil)
            existing.contentViewController = nil
            window = nil
        }
        didReleaseColdPayloads = true
        store.releaseColdSettingsPayloads()
    }

    func show(
        tab: SettingsTab? = nil,
        workshopSubtab: HarnessWorkshopSubtab? = nil,
        rulesSubtab: ApprovalRulesSubtab? = nil,
        rulesCleanupFilter: RulesCleanupTopFilter? = nil,
        expandRetrospective: Bool = false
    ) {
        showWindow(
            tab: tab,
            workshopSubtab: workshopSubtab,
            rulesSubtab: rulesSubtab,
            rulesCleanupFilter: rulesCleanupFilter,
            expandRetrospective: expandRetrospective
        )
    }

    func showWindow(
        tab: SettingsTab? = nil,
        workshopSubtab: HarnessWorkshopSubtab? = nil,
        rulesSubtab: ApprovalRulesSubtab? = nil,
        rulesCleanupFilter: RulesCleanupTopFilter? = nil,
        expandRetrospective: Bool = false
    ) {
        idleTeardownTask?.cancel()
        idleTeardownTask = nil
        if didReleaseColdPayloads {
            didReleaseColdPayloads = false
            if !Self.isRunningTests,
               store.isConnected,
               store.totalRejectedCandidateCount > 0,
               store.rejectedAssetCandidates.isEmpty {
                store.refreshSnapshot()
            }
        }
        Self.activeController = self
        var instantTx = Transaction()
        instantTx.disablesAnimations = true
        withTransaction(instantTx) {
            if visibilityModel.isMounted {
                if let tab {
                    navigation.navigate(to: tab, workshopSubtab: workshopSubtab)
                } else if let workshopSubtab {
                    navigation.selectWorkshopSubtab(workshopSubtab)
                }
                if let rulesSubtab {
                    navigation.selectRulesSubtab(rulesSubtab)
                }
                if let rulesCleanupFilter {
                    navigation.openRulesCleanup(filter: rulesCleanupFilter)
                }
            } else {
                if let tab {
                    navigation.selectedTab = tab
                }
                if let workshopSubtab {
                    navigation.workshopSubtab = workshopSubtab
                }
                if let rulesSubtab {
                    navigation.rulesSubtab = rulesSubtab
                }
                if let rulesCleanupFilter {
                    navigation.selectedTab = .savingsAndCleanup
                    navigation.workshopSubtab = rulesCleanupFilter.targetWorkshopSubtab
                    navigation.stageRulesCleanupFilter(rulesCleanupFilter)
                }
            }
            if expandRetrospective {
                store.pendingExpandRetrospectiveSection = true
                navigation.requestExpandRetrospective()
            }
        }
        let targetWindow = ensureWindow()
        visibilityModel.isMounted = true
        visibilityModel.isVisible = true
        if Self.shouldPollAccessibility(for: navigation.selectedTab) {
            accessibilityMonitor.resumePolling(deferInitialRefresh: !Self.isRunningTests)
        } else {
            accessibilityMonitor.stopPolling()
            if Self.isRunningTests {
                accessibilityMonitor.refresh()
            }
        }

        // 单元测试环境下不抢占前台焦点、不上屏真实设置窗口，避免每次跑 swift test 弹出设置面板。
        if !Self.isRunningTests {
            // 上屏前同步刷新 SwiftUI 宿主视图与窗口后备缓冲，彻底消除打开瞬间闪现旧 Tab 再切页的残影。
            CATransaction.begin()
            CATransaction.setDisableActions(true)
            targetWindow.contentView?.needsLayout = true
            targetWindow.contentView?.layoutSubtreeIfNeeded()
            targetWindow.displayIfNeeded()
            CATransaction.commit()

            NSApp?.activate(ignoringOtherApps: true)
            targetWindow.makeKeyAndOrderFront(nil)
            targetWindow.orderFrontRegardless()
            _ = targetWindow.makeFirstResponder(nil)
            scheduleDeferredSystemStatusRefresh()
        } else {
            loginItemModel.refresh()
        }
    }

    static func openLogsDirectory() {
        let logsURL = FileManager.default.homeDirectoryForCurrentUser
            .appendingPathComponent("Library/Logs/Vigil", isDirectory: true)
        try? FileManager.default.createDirectory(at: logsURL, withIntermediateDirectories: true)
        NSWorkspace.shared.open(logsURL)
    }

    // MARK: - NSWindowDelegate

    func windowDidBecomeKey(_ notification: Notification) {
        idleTeardownTask?.cancel()
        idleTeardownTask = nil
        _ = window?.makeFirstResponder(nil)
        if window?.isVisible == true {
            if !visibilityModel.isMounted {
                visibilityModel.isMounted = true
            }
            if !visibilityModel.isVisible {
                visibilityModel.isVisible = true
            }
        }
        if visibilityModel.isVisible && Self.shouldPollAccessibility(for: navigation.selectedTab) {
            accessibilityMonitor.resumePolling(deferInitialRefresh: !Self.isRunningTests)
        }
        if Self.isRunningTests {
            accessibilityMonitor.refresh()
            loginItemModel.refresh()
        } else {
            scheduleDeferredSystemStatusRefresh()
        }
    }

    nonisolated static func resolvedVisibility(
        isWindowOnScreen: Bool,
        occlusionState: NSWindow.OcclusionState
    ) -> Bool {
        isWindowOnScreen && occlusionState.contains(.visible)
    }

    nonisolated static func resolvedMounted(isWindowOnScreen: Bool) -> Bool {
        isWindowOnScreen
    }

    func windowDidChangeOcclusionState(_ notification: Notification) {
        let targetWindow = (notification.object as? NSWindow) ?? self.window
        guard let targetWindow else { return }
        let nextMounted = Self.resolvedMounted(isWindowOnScreen: targetWindow.isVisible)
        let nextVisible = Self.resolvedVisibility(
            isWindowOnScreen: targetWindow.isVisible,
            occlusionState: targetWindow.occlusionState
        )
        if visibilityModel.isMounted != nextMounted {
            visibilityModel.isMounted = nextMounted
        }
        if visibilityModel.isVisible != nextVisible {
            visibilityModel.isVisible = nextVisible
        }
        if nextVisible {
            if Self.shouldPollAccessibility(for: navigation.selectedTab) {
                accessibilityMonitor.resumePolling(deferInitialRefresh: !Self.isRunningTests)
            }
        } else {
            accessibilityMonitor.stopPolling()
        }
    }

    func windowWillClose(_ notification: Notification) {
        visibilityModel.isVisible = false
        visibilityModel.isMounted = false
        accessibilityMonitor.stopPolling()
        if !Self.isRunningTests {
            scheduleIdleTeardown()
        }
    }

    // MARK: - Private

    private func ensureWindow() -> SettingsPanelWindow {
        if let existing = window {
            return existing
        }

        let defaultSize = clampedDefaultSize()
        let newWindow = SettingsPanelWindow(
            contentRect: NSRect(origin: .zero, size: defaultSize),
            styleMask: [.titled, .closable, .miniaturizable, .resizable, .fullSizeContentView],
            backing: .buffered,
            defer: false
        )
        newWindow.minSize = NSSize(width: 840, height: 580)
        newWindow.title = "Vigil 设置"
        newWindow.appearance = NSAppearance(named: .darkAqua)
        newWindow.titleVisibility = .hidden
        newWindow.titlebarAppearsTransparent = true
        newWindow.isMovableByWindowBackground = false
        newWindow.isReleasedWhenClosed = false
        newWindow.isRestorable = false
        newWindow.autorecalculatesKeyViewLoop = false
        newWindow.initialFirstResponder = nil
        newWindow.backgroundColor = NSColor(
            srgbRed: 0x10 / 255.0,
            green: 0x14 / 255.0,
            blue: 0x1C / 255.0,
            alpha: 1.0
        )
        newWindow.delegate = self

        let settingsView = SettingsView(
            store: store,
            accessibilityMonitor: accessibilityMonitor,
            loginItemModel: loginItemModel,
            navigation: navigation
        )
        let rootView = SettingsWindowVisibilityHost(visibilityModel: visibilityModel, store: store) {
            settingsView
        }
        let hostingController = NSHostingController(rootView: rootView)
        hostingController.title = "Vigil 设置"
        hostingController.view.focusRingType = .none
        newWindow.contentViewController = hostingController
        newWindow.title = "Vigil 设置"
        newWindow.onToggleSearch = { [weak navigation] in
            navigation?.toggleSearch()
        }
        newWindow.onEscapeKey = { [weak navigation] in
            guard let navigation, navigation.isSearchPresented else { return false }
            navigation.dismissSearch()
            return true
        }

        positionSlightlyAboveCenter(newWindow, size: defaultSize)

        if appBecomeActiveObserver == nil {
            appBecomeActiveObserver = NotificationCenter.default.addObserver(
                forName: NSApplication.didBecomeActiveNotification,
                object: nil,
                queue: .main
            ) { [weak self] _ in
                Task { @MainActor [weak self] in
                    self?.scheduleDeferredSystemStatusRefresh()
                }
            }
        }

        self.window = newWindow
        return newWindow
    }

    private func positionSlightlyAboveCenter(_ window: NSWindow, size: NSSize) {
        let targetScreen = NSScreen.main
            ?? NotchGeometry.preferredScreen(mode: store.screenPlacementMode)
            ?? NSScreen.screens.first
        guard let visible = targetScreen?.visibleFrame else {
            window.center()
            return
        }

        let x = visible.midX - size.width / 2
        let desiredY = visible.midY - size.height / 2 + visible.height * 0.05
        let clampedY = min(
            max(desiredY, visible.minY + 24),
            max(visible.minY + 24, visible.maxY - size.height - 24)
        )
        window.setFrame(NSRect(x: x, y: clampedY, width: size.width, height: size.height), display: false)
    }

    private func clampedDefaultSize() -> NSSize {
        let targetScreen = NSScreen.main
            ?? NotchGeometry.preferredScreen(mode: store.screenPlacementMode)
            ?? NSScreen.screens.first
        guard let visible = targetScreen?.visibleFrame else {
            return NSSize(width: 1040, height: 720)
        }
        let width = min(1040, max(840, visible.width - 64))
        let height = min(720, max(580, visible.height - 64))
        return NSSize(width: width, height: height)
    }
}
