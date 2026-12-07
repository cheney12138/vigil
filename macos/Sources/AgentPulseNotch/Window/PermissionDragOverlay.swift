import AppKit
import ApplicationServices
import CoreGraphics

/// 贴身跟随「系统设置」右下角的拖拽授权辅助浮窗。
///
/// 当 Vigil 尚未获得辅助功能权限且「系统设置」处于打开状态时，浮窗贴附在设置主窗右下角，
/// 用户可将浮窗左侧 Vigil 图标直接拖入「辅助功能」权限列表。
@MainActor
public final class PermissionDragOverlay {
    public static let shared = PermissionDragOverlay()

    // MARK: - 常量

    private nonisolated static let settingsBundleID = "com.apple.systempreferences"
    private nonisolated static let minMainWindowWidth: CGFloat = 700
    private nonisolated static let minMainWindowHeight: CGFloat = 500
    private nonisolated static let panelSize = CGSize(width: 268, height: 108)
    private nonisolated static let anchorRight: CGFloat = 14
    private nonisolated static let anchorBottom: CGFloat = 18

    private static let tickInterval: TimeInterval = 0.1
    private static let tickStartDelay: TimeInterval = 0.6
    private static let permissionPollInterval: TimeInterval = 0.8
    private static let orphanGrace: TimeInterval = 10.0
    private static let grantedDismissDelay: TimeInterval = 1.2
    private static let retryHintDelay: TimeInterval = 6.0

    // MARK: - 状态与策略状态机

    internal enum PromptPhase: Equatable, Sendable {
        case initial
        case droppedWaiting
        case retryPrompt
        case granted
    }

    internal enum LifecycleEvent: Equatable, Sendable {
        case show(resetUserDismiss: Bool, isTrusted: Bool)
        case dropped
        case retryTimeout(isTrusted: Bool)
        case permissionPolled(isTrusted: Bool)
        case settingsWindowLostTimeout
        case reopenRequested(isTrusted: Bool)
        case userDismissed
        case settingsDeactivated
    }

    internal enum LifecycleEffect: Equatable, Sendable {
        case none
        case startRetryHintTimer
        case scheduleGrantedDismiss
        case dismissNow
    }

    internal struct LifecycleState: Equatable, Sendable {
        var isShown: Bool = false
        var phase: PromptPhase = .initial
        var dismissedForCurrentSettingsActivation: Bool = false
    }

    private var panel: NSPanel?
    private var tickTimer: Timer?
    private var pollTimer: Timer?
    private var dismissTimer: Timer?
    private var retryHintTimer: Timer?
    private var targetGoneSince: Date?

    private var tickStartAt = Date.distantPast
    private var hasSeenTarget = false
    private var lifecycleState = LifecycleState()

    private var isShown: Bool { lifecycleState.isShown }
    private var grantedPendingDismiss: Bool { lifecycleState.phase == .granted }

    private var activateObserver: NSObjectProtocol?
    private var deactivateObserver: NSObjectProtocol?
    private var onGranted: (@MainActor () -> Void)?

    private init() {}

    /// 纯状态机转移：不依赖 AppKit 窗口实例，供生命周期与单测共用。
    internal nonisolated static func transitionLifecycle(
        state: LifecycleState,
        event: LifecycleEvent
    ) -> (state: LifecycleState, effect: LifecycleEffect) {
        switch event {
        case let .show(resetUserDismiss, isTrusted):
            var next = state
            if resetUserDismiss {
                next.dismissedForCurrentSettingsActivation = false
            }
            guard !isTrusted, !next.isShown else {
                return (next, .none)
            }
            next.isShown = true
            next.phase = .initial
            return (next, .none)

        case .dropped:
            guard state.isShown,
                  state.phase != .droppedWaiting,
                  state.phase != .granted else {
                return (state, .none)
            }
            var next = state
            next.phase = .droppedWaiting
            return (next, .startRetryHintTimer)

        case let .retryTimeout(isTrusted):
            guard state.isShown,
                  state.phase != .granted,
                  !isTrusted else {
                return (state, .none)
            }
            var next = state
            next.phase = .retryPrompt
            return (next, .none)

        case let .permissionPolled(isTrusted):
            guard state.isShown,
                  state.phase != .granted,
                  isTrusted else {
                return (state, .none)
            }
            var next = state
            next.phase = .granted
            return (next, .scheduleGrantedDismiss)

        case .settingsWindowLostTimeout:
            guard state.isShown else {
                return (state, .none)
            }
            var next = state
            next.isShown = false
            next.phase = .initial
            return (next, .dismissNow)

        case let .reopenRequested(isTrusted):
            guard !isTrusted else {
                return (state, .none)
            }
            if state.isShown, state.phase != .granted {
                var next = state
                next.dismissedForCurrentSettingsActivation = false
                next.phase = .initial
                return (next, .none)
            }
            return transitionLifecycle(
                state: state,
                event: .show(resetUserDismiss: true, isTrusted: false)
            )

        case .userDismissed:
            var next = state
            next.dismissedForCurrentSettingsActivation = true
            let wasShown = next.isShown
            next.isShown = false
            next.phase = .initial
            return (next, wasShown ? .dismissNow : .none)

        case .settingsDeactivated:
            var next = state
            next.dismissedForCurrentSettingsActivation = false
            return (next, .none)
        }
    }

    // MARK: - 纯几何与窗口匹配辅助方法（可单测）

    /// 将 CG 全局坐标（原点主屏左上，Y 向下）转换为 AppKit 全局坐标并锚定在目标窗口右下角内侧，同时钳位到屏幕 `visibleFrame`。
    public nonisolated static func anchoredPanelOrigin(
        targetCGFrame: CGRect,
        primaryScreenHeight: CGFloat,
        visibleFrame: CGRect,
        panelSize: CGSize
    ) -> CGPoint {
        let appKitMinY = primaryScreenHeight - targetCGFrame.maxY
        let targetAppKitFrame = CGRect(
            x: targetCGFrame.minX,
            y: appKitMinY,
            width: targetCGFrame.width,
            height: targetCGFrame.height
        )

        var origin = CGPoint(
            x: targetAppKitFrame.maxX - panelSize.width - anchorRight,
            y: targetAppKitFrame.minY + anchorBottom
        )

        let maxOriginX = max(visibleFrame.minX, visibleFrame.maxX - panelSize.width)
        let maxOriginY = max(visibleFrame.minY, visibleFrame.maxY - panelSize.height)
        origin.x = min(max(origin.x, visibleFrame.minX), maxOriginX)
        origin.y = min(max(origin.y, visibleFrame.minY), maxOriginY)
        return origin
    }

    /// 判别是否为系统设置主窗口：必须为 layer-0、尺寸不小于 700×500，且非空标题需包含系统设置、辅助功能或隐私安全相关关键词。
    public nonisolated static func matchesSystemSettingsWindow(
        width: CGFloat,
        height: CGFloat,
        layer: Int,
        title: String
    ) -> Bool {
        guard layer == 0 else { return false }
        guard width >= minMainWindowWidth, height >= minMainWindowHeight else { return false }
        if !title.isEmpty {
            let acceptedKeywords = [
                "设置",
                "settings",
                "辅助功能",
                "accessibility",
                "隐私",
                "privacy",
                "安全",
                "security",
            ]
            guard acceptedKeywords.contains(where: { title.localizedCaseInsensitiveContains($0) }) else {
                return false
            }
        }
        return true
    }

    // MARK: - 系统设置激活监听

    public func startMonitoringSystemSettings(onGranted: (@MainActor () -> Void)? = nil) {
        self.onGranted = onGranted
        removeWorkspaceObservers()

        let nc = NSWorkspace.shared.notificationCenter
        activateObserver = nc.addObserver(
            forName: NSWorkspace.didActivateApplicationNotification,
            object: nil,
            queue: .main
        ) { [weak self] notification in
            let bundleID = (notification.userInfo?[NSWorkspace.applicationUserInfoKey] as? NSRunningApplication)?
                .bundleIdentifier
            Task { @MainActor [weak self] in
                self?.handleWorkspaceAppActivated(bundleIdentifier: bundleID)
            }
        }

        deactivateObserver = nc.addObserver(
            forName: NSWorkspace.didDeactivateApplicationNotification,
            object: nil,
            queue: .main
        ) { [weak self] notification in
            let bundleID = (notification.userInfo?[NSWorkspace.applicationUserInfoKey] as? NSRunningApplication)?
                .bundleIdentifier
            Task { @MainActor [weak self] in
                self?.handleWorkspaceAppDeactivated(bundleIdentifier: bundleID)
            }
        }

        if NSWorkspace.shared.frontmostApplication?.bundleIdentifier == Self.settingsBundleID,
           !AXIsProcessTrusted(),
           !lifecycleState.dismissedForCurrentSettingsActivation {
            show()
        }
    }

    public func stopMonitoring() {
        removeWorkspaceObservers()
        onGranted = nil
        dismiss()
    }

    private func removeWorkspaceObservers() {
        let nc = NSWorkspace.shared.notificationCenter
        if let activateObserver {
            nc.removeObserver(activateObserver)
            self.activateObserver = nil
        }
        if let deactivateObserver {
            nc.removeObserver(deactivateObserver)
            self.deactivateObserver = nil
        }
    }

    private func handleWorkspaceAppActivated(bundleIdentifier: String?) {
        guard bundleIdentifier == Self.settingsBundleID else { return }
        guard !AXIsProcessTrusted(), !lifecycleState.dismissedForCurrentSettingsActivation else { return }
        show()
    }

    private func handleWorkspaceAppDeactivated(bundleIdentifier: String?) {
        guard bundleIdentifier == Self.settingsBundleID else { return }
        lifecycleState = Self.transitionLifecycle(state: lifecycleState, event: .settingsDeactivated).state
    }

    // MARK: - 浮窗生命周期

    public func show(resetUserDismiss: Bool = false) {
        let wasShown = lifecycleState.isShown
        lifecycleState = Self.transitionLifecycle(
            state: lifecycleState,
            event: .show(resetUserDismiss: resetUserDismiss, isTrusted: AXIsProcessTrusted())
        ).state
        guard !wasShown, lifecycleState.isShown else { return }

        hasSeenTarget = false
        targetGoneSince = nil

        DragSourceCoordinator.shared.onDragEnd = { [weak self] in
            MainActor.assumeIsolated {
                self?.markDropped()
            }
        }

        panel = makePanel()
        tickStartAt = Date().addingTimeInterval(Self.tickStartDelay)

        AppTraceRecorder.shared.record("permission_drag_overlay_show")

        let tick = Timer(timeInterval: Self.tickInterval, repeats: true) { [weak self] _ in
            MainActor.assumeIsolated {
                self?.tick()
            }
        }
        RunLoop.main.add(tick, forMode: .common)
        tickTimer = tick

        let poll = Timer(timeInterval: Self.permissionPollInterval, repeats: true) { [weak self] _ in
            MainActor.assumeIsolated {
                self?.pollPermission()
            }
        }
        RunLoop.main.add(poll, forMode: .common)
        pollTimer = poll
    }

    public func openAccessibilitySettingsAndShow() {
        if let url = URL(string: "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility") {
            NSWorkspace.shared.open(url)
        }
        let isTrusted = AXIsProcessTrusted()
        if isShown, !isTrusted, !grantedPendingDismiss {
            lifecycleState = Self.transitionLifecycle(
                state: lifecycleState,
                event: .reopenRequested(isTrusted: isTrusted)
            ).state
            retryHintTimer?.invalidate()
            retryHintTimer = nil
            targetGoneSince = nil
            tickStartAt = Date().addingTimeInterval(Self.tickStartDelay)
            (panel?.contentView as? PermissionDragPanelContentView)?.updateForInitialPrompt()
            if let targetCGFrame = settingsWindowFrame(), let panel {
                hasSeenTarget = true
                place(panel: panel, atCGFrame: targetCGFrame)
                panel.orderFrontRegardless()
            } else {
                panel?.orderFrontRegardless()
            }
            return
        }
        show(resetUserDismiss: true)
    }

    public func dismissByUser() {
        let result = Self.transitionLifecycle(state: lifecycleState, event: .userDismissed)
        lifecycleState = result.state
        if result.effect == .dismissNow {
            tearDownPanelAndTimers()
        }
    }

    public func dismiss() {
        guard isShown else { return }
        lifecycleState = Self.transitionLifecycle(state: lifecycleState, event: .settingsWindowLostTimeout).state
        tearDownPanelAndTimers()
    }

    private func tearDownPanelAndTimers() {
        tickTimer?.invalidate()
        pollTimer?.invalidate()
        dismissTimer?.invalidate()
        retryHintTimer?.invalidate()
        tickTimer = nil
        pollTimer = nil
        dismissTimer = nil
        retryHintTimer = nil
        DragSourceCoordinator.shared.onDragEnd = nil
        panel?.orderOut(nil)
        panel = nil
        targetGoneSince = nil
        AppTraceRecorder.shared.record("permission_drag_overlay_dismiss")
    }

    private func markDropped() {
        let result = Self.transitionLifecycle(state: lifecycleState, event: .dropped)
        guard result.effect == .startRetryHintTimer else { return }
        lifecycleState = result.state
        (panel?.contentView as? PermissionDragPanelContentView)?.updateForDropped()
        AppTraceRecorder.shared.record("permission_drag_overlay_dropped")

        retryHintTimer?.invalidate()
        retryHintTimer = Timer.scheduledTimer(
            withTimeInterval: Self.retryHintDelay,
            repeats: false
        ) { [weak self] _ in
            MainActor.assumeIsolated {
                self?.handleRetryHintTimeout()
            }
        }
    }

    private func handleRetryHintTimeout() {
        retryHintTimer = nil
        let previousPhase = lifecycleState.phase
        let result = Self.transitionLifecycle(
            state: lifecycleState,
            event: .retryTimeout(isTrusted: AXIsProcessTrusted())
        )
        lifecycleState = result.state
        guard previousPhase != .retryPrompt, lifecycleState.phase == .retryPrompt else { return }
        (panel?.contentView as? PermissionDragPanelContentView)?.updateForRetryPrompt()
        AppTraceRecorder.shared.record("permission_drag_overlay_retry_hint")
    }

    // MARK: - 窗体构建

    private func makePanel() -> NSPanel {
        let frame = NSRect(x: 0, y: 0, width: Self.panelSize.width, height: Self.panelSize.height)
        let panel = NSPanel(
            contentRect: frame,
            styleMask: [.borderless, .nonactivatingPanel],
            backing: .buffered,
            defer: false
        )
        panel.level = .floating
        panel.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary]
        panel.hidesOnDeactivate = false
        // 必须关闭：否则 mouseDown 阶段整窗被拖走，图标无法起拖
        panel.isMovableByWindowBackground = false
        panel.isOpaque = false
        panel.backgroundColor = .clear
        panel.hasShadow = true
        panel.isReleasedWhenClosed = false
        panel.contentView = PermissionDragPanelContentView(frame: frame, overlay: self)
        return panel
    }

    // MARK: - 锚定跟随（100ms tick）

    private func tick() {
        guard Date() >= tickStartAt else { return }

        // 拖拽进行中冻结一切重定位与隐藏
        if DragSourceCoordinator.shared.isDragging || (NSEvent.pressedMouseButtons & 1) != 0 {
            return
        }

        guard let panel, isShown else { return }

        if let targetCGFrame = settingsWindowFrame() {
            hasSeenTarget = true
            targetGoneSince = nil
            if !panel.isVisible {
                panel.orderFrontRegardless()
            }
            place(panel: panel, atCGFrame: targetCGFrame)
        } else if hasSeenTarget {
            if panel.isVisible {
                panel.orderOut(nil)
            }
            if targetGoneSince == nil {
                targetGoneSince = Date()
            } else if Date().timeIntervalSince(targetGoneSince!) > Self.orphanGrace {
                dismiss()
            }
        }
    }

    private func place(panel: NSPanel, atCGFrame targetCGFrame: CGRect) {
        let primaryScreenHeight = NSScreen.screens.first?.frame.height ?? 0
        let appKitMid = CGPoint(
            x: targetCGFrame.midX,
            y: primaryScreenHeight - targetCGFrame.midY
        )
        let screen = NSScreen.screens.first { NSMouseInRect(appKitMid, $0.frame, false) }
            ?? NSScreen.main
            ?? NSScreen.screens.first
        let visible = screen?.visibleFrame ?? CGRect(
            x: 0,
            y: 0,
            width: max(targetCGFrame.maxX, Self.panelSize.width),
            height: max(primaryScreenHeight, targetCGFrame.maxY)
        )
        let origin = Self.anchoredPanelOrigin(
            targetCGFrame: targetCGFrame,
            primaryScreenHeight: primaryScreenHeight,
            visibleFrame: visible,
            panelSize: Self.panelSize
        )
        panel.setFrameOrigin(origin)
    }

    /// 四道闸匹配系统设置主窗（返回 CG 全局坐标矩形）
    private func settingsWindowFrame() -> CGRect? {
        guard let settingsApp = NSRunningApplication
            .runningApplications(withBundleIdentifier: Self.settingsBundleID).first else {
            return nil
        }
        // Gate 1: 必须为 regular 进程（排除 TCC 后台确认弹窗载体）
        guard settingsApp.activationPolicy == .regular else {
            return nil
        }

        let infoList = CGWindowListCopyWindowInfo([.optionOnScreenOnly], kCGNullWindowID)
            as? [[String: Any]] ?? []
        var best: CGRect?
        var bestArea: CGFloat = 0

        for info in infoList {
            // Gate 2: 归属 System Settings PID 且 layer == 0
            guard let pid = info[kCGWindowOwnerPID as String] as? Int32,
                  pid == settingsApp.processIdentifier,
                  let layer = info[kCGWindowLayer as String] as? Int,
                  let boundsDict = info[kCGWindowBounds as String] as? [String: Any],
                  let bounds = Self.cgRect(fromDict: boundsDict) else {
                continue
            }

            let title = info[kCGWindowName as String] as? String ?? ""
            // Gate 3 & 4: 尺寸 >= 700×500，且非空标题含「设置」或 "settings"
            guard Self.matchesSystemSettingsWindow(
                width: bounds.width,
                height: bounds.height,
                layer: layer,
                title: title
            ) else {
                continue
            }

            let area = bounds.width * bounds.height
            if area > bestArea {
                bestArea = area
                best = bounds
            }
        }
        return best
    }

    private static func cgRect(fromDict dict: [String: Any]) -> CGRect? {
        guard let x = (dict["X"] as? NSNumber)?.doubleValue,
              let y = (dict["Y"] as? NSNumber)?.doubleValue,
              let w = (dict["Width"] as? NSNumber)?.doubleValue,
              let h = (dict["Height"] as? NSNumber)?.doubleValue else {
            return nil
        }
        return CGRect(x: x, y: y, width: w, height: h)
    }

    // MARK: - 授权轮询

    private func pollPermission() {
        let result = Self.transitionLifecycle(
            state: lifecycleState,
            event: .permissionPolled(isTrusted: AXIsProcessTrusted())
        )
        guard result.effect == .scheduleGrantedDismiss else { return }
        lifecycleState = result.state

        retryHintTimer?.invalidate()
        retryHintTimer = nil
        (panel?.contentView as? PermissionDragPanelContentView)?.updateForGranted()
        AppTraceRecorder.shared.record("permission_drag_overlay_granted")
        onGranted?()

        dismissTimer?.invalidate()
        dismissTimer = Timer.scheduledTimer(
            withTimeInterval: Self.grantedDismissDelay,
            repeats: false
        ) { [weak self] _ in
            MainActor.assumeIsolated {
                self?.dismiss()
            }
        }
    }
}
