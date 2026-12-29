import AppKit
import ApplicationServices
import Carbon.HIToolbox
import Observation
import SwiftUI

// MARK: - NSPanel subclass

/// 无焦点抢占面板：常规悬停、弹窗展开、点击按钮、切 Tab、滚轮浏览全程 `canBecomeKey = false`，
/// 绝不从用户的终端或 IDE 抢走键盘焦点；仅在展开态且用户显式进入内联文本输入时才临时放行。
/// `constrainFrameRect` 原样返回，严防 AppKit 在唤醒 / 切屏 / 分辨率变化时把面板顶离刘海。
final class KeyablePanel: NSPanel {
    var allowsKeyWindow = false
    override var canBecomeKey: Bool { allowsKeyWindow }
    override var canBecomeMain: Bool { false }

    override func constrainFrameRect(_ frameRect: NSRect, to screen: NSScreen?) -> NSRect {
        frameRect
    }
}

// MARK: - NSHostingView subclass

/// 首次点击即生效（不浪费用户第一下点击去做「激活窗口」），且常态不调用 `makeKey()` 抢焦点。
final class FirstMouseHostingView<Content: View>: NSHostingView<Content> {
    var interactiveSizeProvider: (() -> CGSize?)?

    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }

    override func hitTest(_ point: NSPoint) -> NSView? {
        if let visibleSize = interactiveSizeProvider?() {
            let local = convert(point, from: superview)
            let minX = (bounds.width - visibleSize.width) / 2
            let maxX = (bounds.width + visibleSize.width) / 2
            let inX = local.x >= minX && local.x <= maxX
            let inY = isFlipped
                ? (local.y >= 0 && local.y <= visibleSize.height)
                : (local.y >= bounds.maxY - visibleSize.height && local.y <= bounds.maxY)
            if !inX || !inY {
                return nil
            }
        }
        return super.hitTest(point)
    }

    override func mouseDown(with event: NSEvent) {
        if let keyable = window as? KeyablePanel, keyable.allowsKeyWindow {
            keyable.makeKey()
        }
        super.mouseDown(with: event)
    }
}

// MARK: - Controller

/// 刘海面板生命周期控制器：负责窗口创建、几何同步、展开/收起灵动调整、
/// 点击外部自动收起、显示器参数变化后重新贴刘海。
@MainActor
final class NotchPanelController {

    /// 高于 `.statusBar`，保证压在系统菜单栏与普通浮动窗之上。
    private static let panelLevel = NSWindow.Level(rawValue: NSWindow.Level.statusBar.rawValue + 3)
    /// 展开态贴边容差（6pt）：紧贴岛体轮廓，消除过宽的隐形空气墙。
    private static let expandedHoverCushion: CGFloat = 6
    /// 贴边擦过防抖阈值（90ms）：仅在紧贴边缘 0~24pt 缓冲带内生效，防误触又不拖沓。
    private static let edgeHoverCollapseDelayNs: UInt64 = 90_000_000
    /// 果断离岛判定距离（超出容差框 ≥24pt）：一旦甩手移出直接 0ms 立即收起，彻底跟手。
    private static let decisiveExitDistancePt: CGFloat = 24

    private let store: PulseStore
    private let panel: KeyablePanel
    private let hostingView: FirstMouseHostingView<NotchRootView>

    private enum PresentationState: Equatable {
        case collapsed
        case peeking
        case expanded
    }

    private var metrics: NotchMetrics
    private var horizontalAvoidanceOffset: CGFloat = 0
    private var isWatchingExpansion = false
    private var isVisible = false
    private var isApplyingProgrammaticFrame = false
    private var isHiddenForFullscreen = false
    private var isHiddenForDoNotDisturb = false
    /// 任一外部策略（全屏自动隐藏或免打扰休眠）要求暂隐面板。
    private var isHiddenByOverlayPolicy: Bool {
        isHiddenForFullscreen || isHiddenForDoNotDisturb
    }
    private var dndHideTask: Task<Void, Never>?
    private var dndWakeTask: Task<Void, Never>?
    private var dndTransitionGeneration: UInt64 = 0
    /// 上一次观察到的显示形态（折叠 / 微展 / 展开）。
    /// 展开态期间 NSPanel 始终保持最大画布高度，不再因内容高度变化调 `setFrame`，
    /// 从根本上消灭 AppKit 底左坐标系变动引起的整岛顶边跳动。
    private var observedPresentation: PresentationState?
    private var observedPeekIsRollover: Bool = false
    /// 可取消的延迟缩窗任务：等收缩弹簧完全落稳后再把面板静默缩回折叠尺寸。
    private var collapseWindowTask: Task<Void, Never>?
    private var animationSettledWorkItem: DispatchWorkItem?
    private var pendingVisualRevealWorkItem: DispatchWorkItem?
    private var animationGeneration: UInt64 = 0
    private var fullscreenProbeTask: Task<Void, Never>?
    private var fullscreenProbeGeneration: UInt64 = 0

    /// 60Hz 级 Leading + Trailing 节流器：
    /// 高频移动时合并帧率省 CPU，且绝不丢弃鼠标甩出停住时的最后一帧（最多 16ms 必达），
    /// 彻底杜绝离开后干等 300ms 兜底定时器导致的滞后感。
    private final class HoverMoveThrottle: @unchecked Sendable {
        private let lock = NSLock()
        private var lastDispatchedAt: CFAbsoluteTime = 0
        private var hasPendingDispatch = false
        private var hasTrailingPending = false
        private let minInterval: CFAbsoluteTime = 0.016

        enum ScheduleDecision {
            case runNow
            case scheduleTrailing(delay: TimeInterval)
            case coalesced
        }

        func decideAsync() -> ScheduleDecision {
            lock.lock()
            defer { lock.unlock() }
            let now = CFAbsoluteTimeGetCurrent()
            let elapsed = now - lastDispatchedAt
            if !hasPendingDispatch && elapsed >= minInterval {
                hasPendingDispatch = true
                lastDispatchedAt = now
                return .runNow
            }
            if hasTrailingPending {
                return .coalesced
            }
            hasTrailingPending = true
            let delay = max(0.004, minInterval - elapsed)
            return .scheduleTrailing(delay: delay)
        }

        func decideSynchronous() -> ScheduleDecision {
            lock.lock()
            defer { lock.unlock() }
            let now = CFAbsoluteTimeGetCurrent()
            let elapsed = now - lastDispatchedAt
            if elapsed >= minInterval {
                lastDispatchedAt = now
                return .runNow
            }
            if hasTrailingPending {
                return .coalesced
            }
            hasTrailingPending = true
            let delay = max(0.004, minInterval - elapsed)
            return .scheduleTrailing(delay: delay)
        }

        func markAsyncCompleted() {
            lock.lock()
            hasPendingDispatch = false
            lastDispatchedAt = CFAbsoluteTimeGetCurrent()
            lock.unlock()
        }

        func markTrailingFired() {
            lock.lock()
            hasTrailingPending = false
            lastDispatchedAt = CFAbsoluteTimeGetCurrent()
            lock.unlock()
        }
    }

    private let hoverMoveThrottle = HoverMoveThrottle()

    private var globalClickMonitor: Any?
    private var localClickMonitor: Any?
    private var localTabKeyMonitor: Any?
    private var globalMouseMoveMonitor: Any?
    private var localMouseMoveMonitor: Any?
    private var hoverExpandTask: Task<Void, Never>?
    private var hoverCollapseTask: Task<Void, Never>?
    private var deferredKeyWindowReleaseWorkItem: DispatchWorkItem?
    private var gestureActivityObserverId: UUID?
    /// 手动收起或交互结束后若光标仍在刘海内，需等光标离开一次再允许悬停展开。
    private var suppressHoverExpandUntilExit = false
    /// 展开态下鼠标是否位于灵动岛交互区内（常驻钉住时用于避免劫持背后编辑器的 Tab 键）。
    private var isPointerInsideExpandedPanel = false
    /// 展开态纯 `Tab` 键切项目热键管理器（仅展开且满足安全边界时临时注册，收起即注销）。
    private var expandedTabHotKey: ExpandedTabHotKeyBridge?
    private var windowKeyBecomeObserver: NSObjectProtocol?
    private var windowKeyResignObserver: NSObjectProtocol?
    private var screenParametersObserver: NSObjectProtocol?
    private var workspaceObserver: NSObjectProtocol?
    private var screensDidWakeObserver: NSObjectProtocol?
    private var panelDidMoveObserver: NSObjectProtocol?
    private var activeSpaceObserver: NSObjectProtocol?
    private var activeApplicationObserver: NSObjectProtocol?
    private var deferredRepositionTask: Task<Void, Never>?
    /// 轻量低频轮询鼠标所在屏幕（300ms + tolerance，比全局 mouseMoved 监听更省电且零抖动）。
    private var mouseScreenTimer: Timer?
    private var lastPolledMouseLocation: CGPoint?
    /// 全屏应用状态低频兜底轮询（2.5s），捕获视频播放器/无 Space 切换的全屏进出。
    private var fullscreenPoller: Timer?
    private var lastFullscreenProbeTime: CFAbsoluteTime = 0

    // MARK: Init

    init(store: PulseStore) {
        self.store = store
        let metrics = NotchGeometry.metrics(for: NotchGeometry.preferredScreen(mode: store.screenPlacementMode))
        self.metrics = metrics
        let initialOffset = Self.recalculateHorizontalAvoidanceOffset(for: metrics)
        self.horizontalAvoidanceOffset = initialOffset

        let initialFrame = NotchGeometry.panelFrame(
            for: metrics,
            expanded: false,
            horizontalOffset: initialOffset
        )
        let panel = KeyablePanel(
            contentRect: initialFrame,
            styleMask: [.borderless, .nonactivatingPanel],
            backing: .buffered,
            defer: false
        )
        panel.isOpaque = false
        panel.backgroundColor = .clear
        panel.appearance = NSAppearance(named: .darkAqua)
        panel.hasShadow = false
        panel.level = Self.panelLevel
        panel.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .stationary, .ignoresCycle]
        panel.hidesOnDeactivate = false
        panel.isMovable = false
        panel.isMovableByWindowBackground = false
        panel.isReleasedWhenClosed = false
        panel.ignoresMouseEvents = false
        panel.animationBehavior = .none
        panel.title = "Vigil"
        panel.titleVisibility = .hidden
        panel.titlebarAppearsTransparent = true
        panel.acceptsMouseMovedEvents = true
        panel.becomesKeyOnlyIfNeeded = true
        self.panel = panel

        let hosting = FirstMouseHostingView(rootView: Self.makeRootView(store: store, metrics: metrics))
        hosting.sizingOptions = []
        hosting.autoresizingMask = [.width, .height]
        hosting.frame = CGRect(origin: .zero, size: initialFrame.size)
        panel.contentView = hosting
        self.hostingView = hosting

        hosting.interactiveSizeProvider = { [weak self] in
            guard let self else { return nil }
            if self.store.isExpanded {
                let clampedHeight = min(
                    max(self.store.desiredExpandedHeight, NotchGeometry.minExpandedHeight),
                    NotchGeometry.maxExpandedHeight
                )
                return CGSize(width: self.metrics.expandedSize.width, height: clampedHeight)
            }
            if self.store.visualPeek || self.store.completionPeek != nil {
                return NotchGeometry.peekSize(
                    for: self.metrics,
                    isRollover: self.store.completionPeek?.isPersistentRollover == true
                )
            }
            return nil
        }

        store.onScreenPlacementChanged = { [weak self] in
            MainActor.assumeIsolated {
                self?.reposition()
            }
        }
        store.onExpandedIntentChanged = { [weak self] in
            MainActor.assumeIsolated {
                self?.syncPresentationStateIfNeeded()
            }
        }
        store.onMandatoryApprovalAttentionRequested = { [weak self] in
            MainActor.assumeIsolated {
                self?.ensureMandatoryApprovalVisibleOnTop()
            }
        }
    }

    private var currentPresentation: PresentationState {
        if store.isExpanded { return .expanded }
        if store.completionPeek != nil { return .peeking }
        return .collapsed
    }

    // MARK: Public-ish lifecycle

    /// 上屏：先按当前 store 状态布局，再 orderFrontRegardless（不抢焦点）。
    func show() {
        isVisible = true
        isHiddenForFullscreen = false
        isHiddenForDoNotDisturb = false
        cancelDndTransition(resetVisualRetract: true)
        fullscreenProbeTask?.cancel()
        fullscreenProbeTask = nil
        fullscreenProbeGeneration &+= 1
        pendingVisualRevealWorkItem?.cancel()
        pendingVisualRevealWorkItem = nil
        animationSettledWorkItem?.cancel()
        animationSettledWorkItem = nil
        animationGeneration &+= 1
        store.isAnimatingExpansion = false
        let presentation = currentPresentation
        if presentation == .collapsed {
            horizontalAvoidanceOffset = Self.recalculateHorizontalAvoidanceOffset(for: metrics)
        }
        store.visualExpanded = (presentation == .expanded)
        store.visualPeek = (presentation == .peeking)
        observedPresentation = presentation
        observedPeekIsRollover = store.completionPeek?.isPersistentRollover == true
        syncKeyWindowEligibility()
        applyPanelFrame(for: presentation)
        if store.isExpanded {
            installOutsideClickMonitors()
        } else {
            removeOutsideClickMonitors()
        }
        startScreenObservation()
        startExpansionObservation()
        startHoverObservation()
        startGestureSuppression()
        installWindowKeyObservers()
        syncFullscreenPollerState()
        syncFullscreenVisibility(force: true, allowDndAnimation: false)
        syncTabSwitchHotKey()
        if !isHiddenByOverlayPolicy {
            panel.orderFrontRegardless()
        }
    }

    /// 下屏并释放所有监听，避免残留全局事件 monitor。
    func hide() {
        isVisible = false
        isHiddenForFullscreen = false
        isHiddenForDoNotDisturb = false
        cancelDndTransition(resetVisualRetract: true)
        fullscreenProbeTask?.cancel()
        fullscreenProbeTask = nil
        fullscreenProbeGeneration &+= 1
        lastFullscreenProbeTime = 0
        isPointerInsideExpandedPanel = false
        deferredRepositionTask?.cancel()
        deferredRepositionTask = nil
        collapseWindowTask?.cancel()
        collapseWindowTask = nil
        pendingVisualRevealWorkItem?.cancel()
        pendingVisualRevealWorkItem = nil
        animationSettledWorkItem?.cancel()
        animationSettledWorkItem = nil
        animationGeneration &+= 1
        store.isAnimatingExpansion = false
        store.visualExpanded = false
        store.visualPeek = false
        observedPresentation = nil
        hoverExpandTask?.cancel()
        hoverExpandTask = nil
        hoverCollapseTask?.cancel()
        hoverCollapseTask = nil
        deferredKeyWindowReleaseWorkItem?.cancel()
        deferredKeyWindowReleaseWorkItem = nil
        suppressHoverExpandUntilExit = false
        stopGestureSuppression()
        stopHoverObservation()
        stopExpansionObservation()
        stopScreenObservation()
        removeWindowKeyObservers()
        teardownTabSwitchHotKey()
        removeOutsideClickMonitors()
        panel.orderOut(nil)
    }

    /// 菜单栏「重新定位到当前屏幕」：重算刘海几何 + 重建 rootView + 立刻贴顶。
    func reposition() {
        deferredRepositionTask?.cancel()
        deferredRepositionTask = nil
        fullscreenProbeTask?.cancel()
        fullscreenProbeTask = nil
        fullscreenProbeGeneration &+= 1
        pendingVisualRevealWorkItem?.cancel()
        pendingVisualRevealWorkItem = nil
        animationSettledWorkItem?.cancel()
        animationSettledWorkItem = nil
        animationGeneration &+= 1
        store.isAnimatingExpansion = false

        let previousScreenFrame = metrics.screenFrame
        let nextMetrics = NotchGeometry.metrics(for: NotchGeometry.preferredScreen(mode: store.screenPlacementMode))
        metrics = nextMetrics

        let presentation = currentPresentation
        if presentation == .collapsed
            || nextMetrics.screenFrame != previousScreenFrame
            || nextMetrics.hasPhysicalNotch
            || !VigilWindowPreferenceKeys.isMenuBarIconAvoidanceEnabled() {
            horizontalAvoidanceOffset = Self.recalculateHorizontalAvoidanceOffset(for: nextMetrics)
        }

        hostingView.rootView = Self.makeRootView(store: store, metrics: nextMetrics)
        store.visualExpanded = (presentation == .expanded)
        store.visualPeek = (presentation == .peeking)
        observedPresentation = presentation
        observedPeekIsRollover = store.completionPeek?.isPersistentRollover == true
        syncKeyWindowEligibility()
        applyPanelFrame(for: presentation)
        if store.isExpanded {
            installOutsideClickMonitors()
        }
        if isVisible {
            syncFullscreenPollerState()
            syncFullscreenVisibility(force: true, allowDndAnimation: false)
            if !isHiddenByOverlayPolicy {
                panel.orderFrontRegardless()
            }
        }
    }

    /// 供设置页切换「全屏自动隐藏」或「外接屏菜单栏图标避让」后立即刷新窗口布局与可见性。
    func refreshWindowPreferences() {
        reposition()
    }

    // MARK: Layout sync

    private func targetPanelFrame(for presentation: PresentationState) -> CGRect {
        switch presentation {
        case .expanded:
            return NotchGeometry.panelFrame(
                for: metrics,
                expanded: true,
                expandedHeight: NotchGeometry.maxExpandedHeight,
                alertBannerVisible: false,
                horizontalOffset: horizontalAvoidanceOffset
            )
        case .peeking:
            return NotchGeometry.peekPanelFrame(
                for: metrics,
                horizontalOffset: horizontalAvoidanceOffset,
                isRollover: store.completionPeek?.isPersistentRollover == true
            )
        case .collapsed:
            return NotchGeometry.panelFrame(
                for: metrics,
                expanded: false,
                expandedHeight: nil,
                alertBannerVisible: false,
                horizontalOffset: horizontalAvoidanceOffset
            )
        }
    }

    /// 窗口尺寸静默切换（`animate: false`）：所有看得见的形变都由 SwiftUI 完成，
    /// AppKit 只负责在折叠 / 微展 / 展开切换时一次性摆好画布尺寸。
    private func applyPanelFrame(for presentation: PresentationState, forceDisplay: Bool = false) {
        let targetFrame = targetPanelFrame(for: presentation)
        let displayNow = forceDisplay || (presentation == .collapsed)
        if panel.frame != targetFrame {
            isApplyingProgrammaticFrame = true
            panel.setFrame(targetFrame, display: displayNow, animate: false)
            isApplyingProgrammaticFrame = false
        }
        if presentation == .expanded || presentation == .peeking {
            hostingView.layoutSubtreeIfNeeded()
        }
    }

    // MARK: Pure Guard Helpers

    nonisolated static func shouldExecuteDeferredPanelUpdate(
        isControllerVisible: Bool,
        isPanelVisible: Bool,
        isStoreRunning: Bool
    ) -> Bool {
        isControllerVisible && isPanelVisible && isStoreRunning
    }

    nonisolated static func shouldCollapseOnOutsideClick(
        clickedInsidePanel: Bool,
        isExpanded: Bool,
        isPinned: Bool,
        isWithinAutoExpandGracePeriod: Bool,
        hasMandatoryPendingInteraction: Bool = false
    ) -> Bool {
        !clickedInsidePanel
            && isExpanded
            && !isPinned
            && !isWithinAutoExpandGracePeriod
            && !hasMandatoryPendingInteraction
    }

    nonisolated static func shouldSnapPanelFrameOnMove(
        isVisible: Bool,
        isHiddenForFullscreen: Bool,
        isApplyingProgrammaticFrame: Bool,
        isCollapseAnimationInFlight: Bool
    ) -> Bool {
        isVisible && !isHiddenForFullscreen && !isApplyingProgrammaticFrame && !isCollapseAnimationInFlight
    }

    /// 面板正切入或正在播放收起弹簧动画时，推迟通过 `orderOut + orderFrontRegardless`
    /// 强制释放 key 窗口，避免第 0 帧销毁并重建 WindowServer 合成表面造成掉帧。
    nonisolated static func shouldDeferKeyWindowRelease(
        isTransitioningToCollapsed: Bool,
        isCollapseAnimationInFlight: Bool
    ) -> Bool {
        isTransitioningToCollapsed || isCollapseAnimationInFlight
    }

    private nonisolated static let fullscreenProbeMinInterval: CFAbsoluteTime = 2.0

    nonisolated static func shouldRunFullscreenProbe(
        now: CFAbsoluteTime,
        lastProbeTime: CFAbsoluteTime,
        force: Bool,
        minInterval: CFAbsoluteTime = fullscreenProbeMinInterval
    ) -> Bool {
        if force {
            return true
        }
        return (now - lastProbeTime) >= minInterval
    }

    /// 面板正切入或正在播放收起动画时，暂缓同步全屏窗口探测（CGWindowList / AX IPC）与隐藏切出，
    /// 等收起落稳后再统一校准，避免阻塞动画首帧或半途 `orderOut` 截断回弹。
    nonisolated static func shouldDeferFullscreenVisibilitySync(
        isTransitioningToCollapsed: Bool,
        isCollapseAnimationInFlight: Bool
    ) -> Bool {
        isTransitioningToCollapsed || isCollapseAnimationInFlight
    }

    /// 两阶段「水滴下拉 / 完成微展 / 回弹收起」编排。
    private func handlePresentationChange(from previous: PresentationState?, to next: PresentationState) {
        hoverExpandTask?.cancel()
        hoverExpandTask = nil
        hoverCollapseTask?.cancel()
        hoverCollapseTask = nil
        pendingVisualRevealWorkItem?.cancel()
        pendingVisualRevealWorkItem = nil
        if next != .collapsed {
            collapseWindowTask?.cancel()
            collapseWindowTask = nil
        }
        let isShrinkingFromExpandedToPeeking = (previous == .expanded || store.visualExpanded)
            && (next == .peeking)
            && isVisible
            && panel.isVisible
            && store.isRunning
        let willAnimateCollapse = ((next == .collapsed) && isVisible && panel.isVisible && store.isRunning)
            || isShrinkingFromExpandedToPeeking
        syncKeyWindowEligibility(
            deferOrderCycle: Self.shouldDeferKeyWindowRelease(
                isTransitioningToCollapsed: willAnimateCollapse,
                isCollapseAnimationInFlight: collapseWindowTask != nil
            )
        )
        guard isVisible, store.isRunning else { return }

        switch next {
        case .expanded:
            let wasPeeking = (previous == .peeking) || store.visualPeek || store.completionPeek != nil
            animationSettledWorkItem?.cancel()
            animationSettledWorkItem = nil
            animationGeneration &+= 1
            let gen = animationGeneration
            store.isAnimatingExpansion = true

            let settledItem = DispatchWorkItem { [weak self] in
                MainActor.assumeIsolated {
                    guard let self,
                          self.animationGeneration == gen,
                          Self.shouldExecuteDeferredPanelUpdate(
                              isControllerVisible: self.isVisible,
                              isPanelVisible: self.panel.isVisible,
                              isStoreRunning: self.store.isRunning
                          ) else { return }
                    self.store.isAnimatingExpansion = false
                    if self.store.isExpanded && self.store.completionPeek != nil {
                        self.store.dismissCompletionPeek()
                    }
                    self.animationSettledWorkItem = nil
                }
            }
            animationSettledWorkItem = settledItem
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.44, execute: settledItem)

            suppressHoverExpandUntilExit = false
            collapseWindowTask?.cancel()
            collapseWindowTask = nil
            if !wasPeeking {
                store.visualPeek = false
            }

            // 若从折叠/隐藏态展开且处于「跟随鼠标屏幕」，展开前先把面板对齐到用户当前注视的屏幕，
            // 避免强制审批弹到另一块未注视的副屏。
            if previous != .expanded,
               store.screenPlacementMode == .followMouse,
               NSScreen.screens.count > 1,
               let targetScreen = NotchGeometry.screenContainingMouse() {
                let nextMetrics = NotchGeometry.metrics(for: targetScreen)
                if nextMetrics != metrics {
                    metrics = nextMetrics
                    horizontalAvoidanceOffset = Self.recalculateHorizontalAvoidanceOffset(for: nextMetrics)
                    hostingView.rootView = Self.makeRootView(store: store, metrics: nextMetrics)
                }
            }

            installOutsideClickMonitors()
            // 必须先解除全屏/免打扰隐藏并显式 orderFrontRegardless()，确保下一帧 `panel.isVisible == true`，
            // 防止全屏/隐藏态自动弹出审批时因 `panel.isVisible == false` 被跳过 `visualExpanded = true`。
            cancelDndTransition(resetVisualRetract: true)
            if isHiddenByOverlayPolicy {
                isHiddenForFullscreen = false
                isHiddenForDoNotDisturb = false
            }
            CATransaction.begin()
            CATransaction.setDisableActions(true)
            applyPanelFrame(for: .expanded, forceDisplay: wasPeeking || previous != .expanded)
            panel.displayIfNeeded()
            CATransaction.commit()
            panel.orderFrontRegardless()

            // 下一帧再开动画：先让窗口尺寸落地，避免 resize 与弹簧在同一帧内互相抢帧。
            // 从微展态展开时同帧原子翻转 visualExpanded = true 与 visualPeek = false，避免经过折叠态闪变。
            let revealItem = DispatchWorkItem { [weak self] in
                MainActor.assumeIsolated {
                    guard let self else { return }
                    self.pendingVisualRevealWorkItem = nil
                    guard self.animationGeneration == gen,
                          Self.shouldExecuteDeferredPanelUpdate(
                              isControllerVisible: self.isVisible,
                              isPanelVisible: self.panel.isVisible,
                              isStoreRunning: self.store.isRunning
                          ),
                          self.store.isExpanded else { return }
                    self.store.visualExpanded = true
                    self.store.visualPeek = false
                }
            }
            pendingVisualRevealWorkItem = revealItem
            DispatchQueue.main.async(execute: revealItem)

        case .peeking:
            let wasExpanded = (previous == .expanded) || store.visualExpanded
            animationSettledWorkItem?.cancel()
            animationSettledWorkItem = nil
            animationGeneration &+= 1
            let gen = animationGeneration
            removeOutsideClickMonitors()
            collapseWindowTask?.cancel()
            collapseWindowTask = nil

            if wasExpanded && panel.isVisible {
                // 从展开态一步直缩为微展回执：同帧保持展开期 NSPanel 画布不裁切，
                // 延后 1 个 runloop tick（<1ms）脱离 SwiftUI Button mouseUp 事务再翻转 visualExpanded，
                // 杜绝被点击按钮抢跑到 `.offset(y: -6)` 并丢失背景胶囊；280ms 弹簧落稳后再收紧面板。
                store.isAnimatingExpansion = true
                let collapseToPeekItem = DispatchWorkItem { [weak self] in
                    MainActor.assumeIsolated {
                        guard let self else { return }
                        self.pendingVisualRevealWorkItem = nil
                        guard self.animationGeneration == gen,
                              Self.shouldExecuteDeferredPanelUpdate(
                                  isControllerVisible: self.isVisible,
                                  isPanelVisible: self.panel.isVisible,
                                  isStoreRunning: self.store.isRunning
                              ),
                              !self.store.isExpanded,
                              self.store.completionPeek != nil else { return }
                        self.store.visualExpanded = false
                        self.store.visualPeek = true
                    }
                }
                pendingVisualRevealWorkItem = collapseToPeekItem
                DispatchQueue.main.async(execute: collapseToPeekItem)

                if NotchGeometry.collapsedHitRect(
                    for: metrics,
                    alertBannerVisible: false,
                    horizontalOffset: horizontalAvoidanceOffset
                ).contains(NSEvent.mouseLocation) {
                    suppressHoverExpandUntilExit = true
                }

                collapseWindowTask = Task { @MainActor [weak self] in
                    try? await Task.sleep(nanoseconds: 280_000_000)
                    guard !Task.isCancelled, let self else { return }
                    self.collapseWindowTask = nil
                    guard Self.shouldExecuteDeferredPanelUpdate(
                              isControllerVisible: self.isVisible,
                              isPanelVisible: self.panel.isVisible,
                              isStoreRunning: self.store.isRunning
                          ),
                          self.animationGeneration == gen,
                          !self.store.isExpanded,
                          !self.store.visualExpanded,
                          self.store.completionPeek != nil,
                          self.store.visualPeek else {
                        if self.animationGeneration == gen,
                           !self.store.isExpanded,
                           !self.store.visualExpanded {
                            self.store.isAnimatingExpansion = false
                            self.store.completePendingWorkspaceRestoreAfterCollapseIfNeeded()
                        }
                        return
                    }
                    self.store.isAnimatingExpansion = false
                    self.applyPanelFrame(for: .peeking)
                    self.store.completePendingWorkspaceRestoreAfterCollapseIfNeeded()
                    self.syncFullscreenVisibility(force: true)
                    self.syncKeyWindowEligibility(deferOrderCycle: false)
                    self.syncTabSwitchHotKey()
                }
            } else {
                store.isAnimatingExpansion = false
                store.visualExpanded = false
                store.completePendingWorkspaceRestoreAfterCollapseIfNeeded()
                let isActionReceipt = store.completionPeek?.kind == .actionReceipt
                if isActionReceipt {
                    if store.screenPlacementMode == .followMouse,
                       NSScreen.screens.count > 1,
                       let targetScreen = NotchGeometry.screenContainingMouse() {
                        let nextMetrics = NotchGeometry.metrics(for: targetScreen)
                        if nextMetrics != metrics {
                            metrics = nextMetrics
                            horizontalAvoidanceOffset = Self.recalculateHorizontalAvoidanceOffset(for: nextMetrics)
                            hostingView.rootView = Self.makeRootView(store: store, metrics: nextMetrics)
                        }
                    }
                    cancelDndTransition(resetVisualRetract: true)
                    if isHiddenByOverlayPolicy {
                        isHiddenForFullscreen = false
                        isHiddenForDoNotDisturb = false
                    }
                }
                applyPanelFrame(for: .peeking)
                if isActionReceipt {
                    panel.orderFrontRegardless()
                }
                let revealItem = DispatchWorkItem { [weak self] in
                    MainActor.assumeIsolated {
                        guard let self else { return }
                        self.pendingVisualRevealWorkItem = nil
                        guard self.animationGeneration == gen,
                              Self.shouldExecuteDeferredPanelUpdate(
                                  isControllerVisible: self.isVisible,
                                  isPanelVisible: self.panel.isVisible,
                                  isStoreRunning: self.store.isRunning
                              ),
                              !self.store.isExpanded,
                              self.store.completionPeek != nil else { return }
                        self.store.visualPeek = true
                    }
                }
                pendingVisualRevealWorkItem = revealItem
                DispatchQueue.main.async(execute: revealItem)
            }

        case .collapsed:
            let wasExpanded = (previous == .expanded) || store.visualExpanded || (collapseWindowTask != nil)
            removeOutsideClickMonitors()
            guard panel.isVisible else {
                store.visualExpanded = false
                store.visualPeek = false
                collapseWindowTask?.cancel()
                collapseWindowTask = nil
                animationSettledWorkItem?.cancel()
                animationSettledWorkItem = nil
                pendingVisualRevealWorkItem?.cancel()
                pendingVisualRevealWorkItem = nil
                animationGeneration &+= 1
                store.isAnimatingExpansion = false
                applyPanelFrame(for: .collapsed)
                store.completePendingWorkspaceRestoreAfterCollapseIfNeeded()
                return
            }

            animationSettledWorkItem?.cancel()
            animationSettledWorkItem = nil
            animationGeneration &+= 1
            let gen = animationGeneration

            if wasExpanded {
                store.isAnimatingExpansion = true

                let settledItem = DispatchWorkItem { [weak self] in
                    MainActor.assumeIsolated {
                        guard let self,
                              self.animationGeneration == gen,
                              Self.shouldExecuteDeferredPanelUpdate(
                                  isControllerVisible: self.isVisible,
                                  isPanelVisible: self.panel.isVisible,
                                  isStoreRunning: self.store.isRunning
                              ) else { return }
                        self.store.isAnimatingExpansion = false
                        self.animationSettledWorkItem = nil
                    }
                }
                animationSettledWorkItem = settledItem
                DispatchQueue.main.asyncAfter(deadline: .now() + 0.33, execute: settledItem)

                if NotchGeometry.collapsedHitRect(
                    for: metrics,
                    alertBannerVisible: false,
                    horizontalOffset: horizontalAvoidanceOffset
                ).contains(NSEvent.mouseLocation) {
                    suppressHoverExpandUntilExit = true
                }
            }

            // 严禁在 SwiftUI Button 的同步 mouseUp 事务内直接翻转 `visualExpanded = false` / `visualPeek = false`：
            // macOS 26 上被点击按钮自身处于 press-release 事务，会单独抢跑到 `.offset(y: -6)` 并脱离圆角底色，
            // 而同栏其余控件停在原位。延后 1 个 runloop tick（<1ms）在干净顶层事务中翻转，保证整层抽屉严丝合缝同步收起。
            let collapseVisualItem = DispatchWorkItem { [weak self] in
                MainActor.assumeIsolated {
                    guard let self else { return }
                    self.pendingVisualRevealWorkItem = nil
                    guard self.animationGeneration == gen,
                          Self.shouldExecuteDeferredPanelUpdate(
                              isControllerVisible: self.isVisible,
                              isPanelVisible: self.panel.isVisible,
                              isStoreRunning: self.store.isRunning
                          ),
                          !self.store.isExpanded,
                          self.store.completionPeek == nil else { return }
                    self.store.visualExpanded = false
                    self.store.visualPeek = false
                }
            }
            pendingVisualRevealWorkItem = collapseVisualItem
            DispatchQueue.main.async(execute: collapseVisualItem)

            let shrinkDelayNs: UInt64 = wasExpanded ? 330_000_000 : 280_000_000
            collapseWindowTask?.cancel()
            collapseWindowTask = Task { @MainActor [weak self] in
                try? await Task.sleep(nanoseconds: shrinkDelayNs)
                guard !Task.isCancelled, let self else { return }
                self.collapseWindowTask = nil
                guard Self.shouldExecuteDeferredPanelUpdate(
                          isControllerVisible: self.isVisible,
                          isPanelVisible: self.panel.isVisible,
                          isStoreRunning: self.store.isRunning
                      ),
                      !self.store.isExpanded,
                      !self.store.visualExpanded,
                      self.store.completionPeek == nil,
                      !self.store.visualPeek else {
                    if !self.store.isExpanded,
                       !self.store.visualExpanded,
                       self.observedPresentation == .collapsed {
                        self.animationSettledWorkItem?.cancel()
                        self.animationSettledWorkItem = nil
                        self.store.isAnimatingExpansion = false
                        self.applyPanelFrame(for: .collapsed)
                        self.store.completePendingWorkspaceRestoreAfterCollapseIfNeeded()
                    }
                    return
                }
                self.animationSettledWorkItem?.cancel()
                self.animationSettledWorkItem = nil
                self.store.isAnimatingExpansion = false
                self.horizontalAvoidanceOffset = Self.recalculateHorizontalAvoidanceOffset(for: self.metrics)
                self.applyPanelFrame(for: .collapsed)
                self.store.completePendingWorkspaceRestoreAfterCollapseIfNeeded()
                // 收起动画完全落稳后，先校准全屏隐藏（全屏下一次 orderOut 直接收尾），
                // 仍驻留桌面且残留 key 焦点时再无感释放焦点，避免收起首帧掉帧或闪烁。
                self.syncFullscreenVisibility(force: true)
                self.syncKeyWindowEligibility(deferOrderCycle: false)
                self.syncTabSwitchHotKey()
            }
        }
    }

    private static func makeRootView(store: PulseStore, metrics: NotchMetrics) -> NotchRootView {
        NotchRootView(
            store: store,
            metrics: metrics,
            onToggleExpanded: {
                MainActor.assumeIsolated {
                    store.toggleExpanded()
                }
            }
        )
    }

    // MARK: Expansion observation

    private func startExpansionObservation() {
        guard !isWatchingExpansion else { return }
        isWatchingExpansion = true
        observeExpansionChanges()
    }

    private func stopExpansionObservation() {
        isWatchingExpansion = false
    }

    /// 仅在展开态且用户显式激活内联文本输入时才允许面板获取 key 焦点；
    /// 审批/问答弹窗出现、点击放行/拒绝/跳过/选项按钮时严禁抢走用户焦点。
    static func shouldAllowKeyWindow(
        isExpanded: Bool,
        isInlineInputActive: Bool
    ) -> Bool {
        isExpanded && isInlineInputActive
    }

    var panelBecomesKeyOnlyIfNeededForTesting: Bool { panel.becomesKeyOnlyIfNeeded }
    var panelAllowsKeyWindowForTesting: Bool { panel.allowsKeyWindow }
    var panelCanBecomeKeyForTesting: Bool { panel.canBecomeKey }

    func syncKeyWindowEligibilityForTesting(deferOrderCycle: Bool = false) {
        syncKeyWindowEligibility(deferOrderCycle: deferOrderCycle)
    }

    /// 仅在展开态且用户显式激活内联文本输入时允许面板获取 key 焦点；
    /// 其余所有场景（含审批/问答弹窗展示期间）禁止抢焦点，若此前曾获取则立刻撤销 `allowsKeyWindow` 与 firstResponder；
    /// 展开态刚提交评论/插话时延后 0.26s 待内容缩高弹簧落稳再归还焦点，收起期间则延后到动画落稳后执行，避免动画第 0 帧闪帧。
    private func syncKeyWindowEligibility(deferOrderCycle: Bool = false) {
        let shouldAllowKey = Self.shouldAllowKeyWindow(
            isExpanded: store.isExpanded,
            isInlineInputActive: store.isInlineInputActive
        )
        panel.allowsKeyWindow = shouldAllowKey
        let isModalPickerOpen = store.isPresentingModalPicker || NSApp.keyWindow is NSOpenPanel
        if shouldAllowKey {
            deferredKeyWindowReleaseWorkItem?.cancel()
            deferredKeyWindowReleaseWorkItem = nil
            if store.isInlineInputActive && !panel.isKeyWindow && !isModalPickerOpen {
                panel.makeKey()
            }
        } else if panel.isKeyWindow {
            panel.makeFirstResponder(nil)
            if deferOrderCycle {
                deferredKeyWindowReleaseWorkItem?.cancel()
                deferredKeyWindowReleaseWorkItem = nil
                return
            }
            if store.isExpanded && !TrackpadGestureSuppressionGuard.isRunningUnderXCTest {
                deferredKeyWindowReleaseWorkItem?.cancel()
                let workItem = DispatchWorkItem { [weak self] in
                    MainActor.assumeIsolated {
                        guard let self else { return }
                        self.deferredKeyWindowReleaseWorkItem = nil
                        self.releaseKeyWindowViaOrderCycleIfNeeded()
                    }
                }
                deferredKeyWindowReleaseWorkItem = workItem
                DispatchQueue.main.asyncAfter(deadline: .now() + 0.26, execute: workItem)
                return
            }
            deferredKeyWindowReleaseWorkItem?.cancel()
            deferredKeyWindowReleaseWorkItem = nil
            releaseKeyWindowViaOrderCycleIfNeeded()
        }
    }

    private func releaseKeyWindowViaOrderCycleIfNeeded() {
        guard !panel.allowsKeyWindow, panel.isKeyWindow else { return }
        let shouldStayOrderedIn = isVisible && !isHiddenByOverlayPolicy && panel.isVisible
        panel.orderOut(nil)
        if shouldStayOrderedIn {
            panel.orderFrontRegardless()
        }
    }

    private func syncPresentationStateIfNeeded() {
        guard isWatchingExpansion else { return }
        let nextPresentation = currentPresentation
        let nextPeekIsRollover = store.completionPeek?.isPersistentRollover == true
        let isTransitioningToCollapsedOrShrinking = (nextPresentation != observedPresentation)
            && (nextPresentation == .collapsed
                || (nextPresentation == .peeking && (observedPresentation == .expanded || store.visualExpanded)))

        if nextPresentation != observedPresentation {
            let previous = observedPresentation
            observedPresentation = nextPresentation
            observedPeekIsRollover = nextPeekIsRollover
            // 尺寸切换分两阶段编排：窗口先落地，SwiftUI 水滴形变随后跟上。
            handlePresentationChange(from: previous, to: nextPresentation)
        } else {
            let deferKeyRelease = Self.shouldDeferKeyWindowRelease(
                isTransitioningToCollapsed: false,
                isCollapseAnimationInFlight: collapseWindowTask != nil
            )
            syncKeyWindowEligibility(deferOrderCycle: deferKeyRelease)
            if nextPresentation == .peeking && nextPeekIsRollover != observedPeekIsRollover {
                observedPeekIsRollover = nextPeekIsRollover
                if collapseWindowTask == nil {
                    applyPanelFrame(for: .peeking)
                }
            }
        }
        if !Self.shouldDeferFullscreenVisibilitySync(
            isTransitioningToCollapsed: isTransitioningToCollapsedOrShrinking,
            isCollapseAnimationInFlight: collapseWindowTask != nil
        ) {
            syncFullscreenVisibility()
        }
        syncTabSwitchHotKey()
    }

    /// `withObservationTracking` 是一次性的：每次回调后重新挂载，形成持续观察。
    /// 盯住展开意图与交互队列状态（控制是否允许获取 key 焦点）；收起态绝不因告警伸缩面板。
    private func observeExpansionChanges() {
        guard isWatchingExpansion else { return }
        withObservationTracking {
            let isExpanded = self.store.isExpanded
            _ = self.store.isPinned
            _ = self.store.isDoNotDisturbEnabled
            _ = self.store.completionPeek != nil
            _ = self.store.completionPeek?.isPersistentRollover
            _ = self.store.pendingInteractions.isEmpty
            _ = self.store.pendingInteractions.count
            _ = self.store.hasMandatoryPendingInteraction
            _ = self.store.isInlineInputActive
            if isExpanded {
                _ = self.store.workspaces.count
                _ = self.store.sessions.count
            }
        } onChange: { [weak self] in
            Task { @MainActor in
                guard let self, self.isWatchingExpansion else { return }
                self.syncPresentationStateIfNeeded()
                self.observeExpansionChanges()
            }
        }
    }

    /// 强制门禁审批（如无窗 `git push` / 高危命令）到达时，立即打断任何正在进行的收起动画、
    /// 解除全屏/免打扰隐藏并将面板提至最前，确保即使用户此刻已展开或刚滑出也不会丢掉弹窗。
    private func ensureMandatoryApprovalVisibleOnTop() {
        guard isVisible, store.isRunning, store.isExpanded else { return }
        hoverCollapseTask?.cancel()
        hoverCollapseTask = nil
        collapseWindowTask?.cancel()
        collapseWindowTask = nil
        cancelDndTransition(resetVisualRetract: true)
        if isHiddenByOverlayPolicy {
            isHiddenForFullscreen = false
            isHiddenForDoNotDisturb = false
        }
        if observedPresentation != .expanded {
            syncPresentationStateIfNeeded()
            return
        }
        if !store.visualExpanded && pendingVisualRevealWorkItem != nil {
            panel.orderFrontRegardless()
            syncKeyWindowEligibility(deferOrderCycle: false)
            return
        }
        applyPanelFrame(for: .expanded)
        panel.orderFrontRegardless()
        if !store.visualExpanded {
            store.visualExpanded = true
        }
        syncKeyWindowEligibility(deferOrderCycle: false)
    }

    // MARK: Outside click auto-collapse

    /// 展开态挂全局 monitor：点屏幕任何其他区域（含其他 App、菜单栏）自动收起。
    /// 但只要存在 Vigil 内置强制门禁审批（如 `git push` / 高危门禁），外部点击一律不自动收起，
    /// 防止用户专注工作时无意点了一下鼠标就把没有原生弹窗兜底的门禁关掉导致后台卡死。
    private func installOutsideClickMonitors() {
        guard globalClickMonitor == nil else { return }

        globalClickMonitor = NSEvent.addGlobalMonitorForEvents(
            matching: [.leftMouseDown, .rightMouseDown]
        ) { [weak self] _ in
            Task { @MainActor in
                guard let self,
                      !self.store.isPresentingModalPicker,
                      !(NSApp.keyWindow is NSOpenPanel) else { return }
                if Self.shouldCollapseOnOutsideClick(
                    clickedInsidePanel: false,
                    isExpanded: self.store.isExpanded,
                    isPinned: self.store.isPinned,
                    isWithinAutoExpandGracePeriod: self.store.isWithinAutoExpandGracePeriod,
                    hasMandatoryPendingInteraction: self.store.hasMandatoryPendingInteraction
                ) {
                    self.store.setExpanded(false)
                }
            }
        }

        // 本地 monitor 覆盖「点击本 App 自己的其他窗口」（全局 monitor 收不到本 App 事件）
        // 本地事件永远在主线程投递，`assumeIsolated` 安全。
        localClickMonitor = NSEvent.addLocalMonitorForEvents(
            matching: [.leftMouseDown, .rightMouseDown]
        ) { [weak self] event in
            guard let self else { return event }
            MainActor.assumeIsolated {
                let clickedInsidePanel = event.window === self.panel
                    || event.window is NSOpenPanel
                    || self.store.isPresentingModalPicker
                if Self.shouldCollapseOnOutsideClick(
                    clickedInsidePanel: clickedInsidePanel,
                    isExpanded: self.store.isExpanded,
                    isPinned: self.store.isPinned,
                    isWithinAutoExpandGracePeriod: self.store.isWithinAutoExpandGracePeriod,
                    hasMandatoryPendingInteraction: self.store.hasMandatoryPendingInteraction
                ) {
                    self.store.setExpanded(false)
                }
            }
            return event
        }
    }

    private func removeOutsideClickMonitors() {
        if let globalClickMonitor {
            NSEvent.removeMonitor(globalClickMonitor)
            self.globalClickMonitor = nil
        }
        if let localClickMonitor {
            NSEvent.removeMonitor(localClickMonitor)
            self.localClickMonitor = nil
        }
    }

    // MARK: Hover-to-expand & leave-to-collapse

    private func startHoverObservation() {
        let throttle = hoverMoveThrottle
        if globalMouseMoveMonitor == nil {
            globalMouseMoveMonitor = NSEvent.addGlobalMonitorForEvents(
                matching: [.mouseMoved, .leftMouseDragged]
            ) { [weak self] _ in
                switch throttle.decideAsync() {
                case .runNow:
                    DispatchQueue.main.async {
                        MainActor.assumeIsolated {
                            defer { throttle.markAsyncCompleted() }
                            self?.evaluateHoverAt(NSEvent.mouseLocation)
                        }
                    }
                case let .scheduleTrailing(delay):
                    DispatchQueue.main.asyncAfter(deadline: .now() + delay) {
                        MainActor.assumeIsolated {
                            defer { throttle.markTrailingFired() }
                            self?.evaluateHoverAt(NSEvent.mouseLocation)
                        }
                    }
                case .coalesced:
                    break
                }
            }
        }

        if localMouseMoveMonitor == nil {
            localMouseMoveMonitor = NSEvent.addLocalMonitorForEvents(
                matching: [.mouseMoved, .leftMouseDragged]
            ) { [weak self] event in
                guard let self else { return event }
                switch throttle.decideSynchronous() {
                case .runNow:
                    MainActor.assumeIsolated {
                        self.evaluateHoverAt(NSEvent.mouseLocation)
                    }
                case let .scheduleTrailing(delay):
                    DispatchQueue.main.asyncAfter(deadline: .now() + delay) { [weak self] in
                        MainActor.assumeIsolated {
                            defer { throttle.markTrailingFired() }
                            self?.evaluateHoverAt(NSEvent.mouseLocation)
                        }
                    }
                case .coalesced:
                    break
                }
                return event
            }
        }
    }

    private func stopHoverObservation() {
        if let globalMouseMoveMonitor {
            NSEvent.removeMonitor(globalMouseMoveMonitor)
            self.globalMouseMoveMonitor = nil
        }
        if let localMouseMoveMonitor {
            NSEvent.removeMonitor(localMouseMoveMonitor)
            self.localMouseMoveMonitor = nil
        }
    }

    private func startGestureSuppression() {
        guard gestureActivityObserverId == nil else { return }
        TrackpadGestureSuppressionGuard.shared.startObserving()
        gestureActivityObserverId = TrackpadGestureSuppressionGuard.shared.addGestureActivityObserver { [weak self] in
            self?.hoverExpandTask?.cancel()
            self?.hoverExpandTask = nil
        }
    }

    private func stopGestureSuppression() {
        if let id = gestureActivityObserverId {
            TrackpadGestureSuppressionGuard.shared.removeGestureActivityObserver(id)
            gestureActivityObserverId = nil
            TrackpadGestureSuppressionGuard.shared.stopObserving()
        }
    }

    private func shouldHoldExpanded() -> Bool {
        if store.isPinned { return true }
        if !store.pendingInteractions.isEmpty { return true }
        if store.isInlineInputActive { return true }
        if store.hasActiveReadingOverlay { return true }
        if store.isPresentingModalPicker { return true }
        if store.shouldHoldForAutoExpandedAttention { return true }
        if NSEvent.pressedMouseButtons != 0 { return true }
        if panel.isKeyWindow && panel.firstResponder is NSTextView { return true }
        return false
    }

    private func evaluateHoverAt(_ mouseLocation: CGPoint) {
        guard isVisible, !isHiddenByOverlayPolicy, !store.visualDndRetracted else { return }

        if !store.isExpanded {
            hoverCollapseTask?.cancel()
            hoverCollapseTask = nil

            let isPeeking = store.visualPeek || store.completionPeek != nil
            if isPeeking {
                let isRollover = store.completionPeek?.isPersistentRollover == true
                let peekRect = NotchGeometry.peekHitRect(
                    for: metrics,
                    horizontalOffset: horizontalAvoidanceOffset,
                    isRollover: isRollover
                )
                let topBarRect = NotchGeometry.peekTopBarExpandHitRect(
                    for: metrics,
                    horizontalOffset: horizontalAvoidanceOffset,
                    isRollover: isRollover
                )
                let inTopBar = topBarRect.contains(mouseLocation)
                let inPeekBody = peekRect.contains(mouseLocation) && !inTopBar
                if inPeekBody {
                    hoverExpandTask?.cancel()
                    hoverExpandTask = nil
                    store.setCompletionPeekHovered(true)
                    return
                }
                if !inTopBar {
                    hoverExpandTask?.cancel()
                    hoverExpandTask = nil
                    suppressHoverExpandUntilExit = false
                    store.setCompletionPeekHovered(false)
                    return
                }
                // 鼠标位于分割线上方的顶栏主条：保持微展不消失，同时允许直接按常规延迟悬停展开。
                store.setCompletionPeekHovered(true)
            } else {
                store.setCompletionPeekHovered(false)
            }

            guard store.hoverToExpandEnabled else {
                hoverExpandTask?.cancel()
                hoverExpandTask = nil
                return
            }

            if !isPeeking {
                let hitRect = NotchGeometry.collapsedHitRect(
                    for: metrics,
                    alertBannerVisible: false,
                    horizontalOffset: horizontalAvoidanceOffset
                )
                guard hitRect.contains(mouseLocation) else {
                    suppressHoverExpandUntilExit = false
                    hoverExpandTask?.cancel()
                    hoverExpandTask = nil
                    return
                }
            }

            guard !suppressHoverExpandUntilExit,
                  NSEvent.pressedMouseButtons == 0,
                  !TrackpadGestureSuppressionGuard.shared.isHoverWakeSuppressed() else {
                hoverExpandTask?.cancel()
                hoverExpandTask = nil
                return
            }

            if hoverExpandTask == nil {
                let delayNs = store.hoverExpandDelayPreset.nanoseconds
                hoverExpandTask = Task { @MainActor [weak self] in
                    try? await Task.sleep(nanoseconds: delayNs)
                    guard !Task.isCancelled, let self else { return }
                    self.hoverExpandTask = nil
                    let mouseLoc = NSEvent.mouseLocation
                    let stillPeeking = self.store.visualPeek || self.store.completionPeek != nil
                    let isInsideExpandTarget: Bool
                    if stillPeeking {
                        let topBarHitRect = NotchGeometry.peekTopBarExpandHitRect(
                            for: self.metrics,
                            horizontalOffset: self.horizontalAvoidanceOffset,
                            isRollover: self.store.completionPeek?.isPersistentRollover == true
                        )
                        isInsideExpandTarget = topBarHitRect.contains(mouseLoc)
                    } else {
                        let currentHitRect = NotchGeometry.collapsedHitRect(
                            for: self.metrics,
                            alertBannerVisible: false,
                            horizontalOffset: self.horizontalAvoidanceOffset
                        )
                        isInsideExpandTarget = currentHitRect.contains(mouseLoc)
                    }
                    guard self.isVisible,
                          !self.isHiddenByOverlayPolicy,
                          !self.store.visualDndRetracted,
                          !self.store.isExpanded,
                          self.store.hoverToExpandEnabled,
                          !self.suppressHoverExpandUntilExit,
                          NSEvent.pressedMouseButtons == 0,
                          !TrackpadGestureSuppressionGuard.shared.isHoverWakeSuppressed(),
                          isInsideExpandTarget else { return }
                    self.store.setExpandedFromHover()
                }
            }
        } else {
            store.setCompletionPeekHovered(false)
            hoverExpandTask?.cancel()
            hoverExpandTask = nil

            let actualHoverRect = NotchGeometry.expandedHoverRect(
                for: metrics,
                expandedHeight: store.desiredExpandedHeight,
                cushion: Self.expandedHoverCushion,
                horizontalOffset: horizontalAvoidanceOffset
            )
            let effectiveExpandedHeight = store.resolveHoverExpandedHeight(
                mouseInsideActualRect: actualHoverRect.contains(mouseLocation)
            )
            let hoverRect = NotchGeometry.expandedHoverRect(
                for: metrics,
                expandedHeight: effectiveExpandedHeight,
                cushion: Self.expandedHoverCushion,
                horizontalOffset: horizontalAvoidanceOffset
            )
            let insideExpanded = hoverRect.contains(mouseLocation)
            if insideExpanded != isPointerInsideExpandedPanel {
                isPointerInsideExpandedPanel = insideExpanded
                syncTabSwitchHotKey()
            }

            if shouldHoldExpanded() {
                hoverCollapseTask?.cancel()
                hoverCollapseTask = nil
                return
            }

            if insideExpanded {
                hoverCollapseTask?.cancel()
                hoverCollapseTask = nil
                return
            }

            // 计算光标超出容差框的距离：果断离岛（≥24pt）0ms 立即收起，紧贴边缘仅 90ms 轻防抖。
            let dx = max(hoverRect.minX - mouseLocation.x, mouseLocation.x - hoverRect.maxX, 0)
            let dy = max(hoverRect.minY - mouseLocation.y, mouseLocation.y - hoverRect.maxY, 0)
            let outsideDistance = max(dx, dy)

            if outsideDistance >= Self.decisiveExitDistancePt {
                hoverCollapseTask?.cancel()
                hoverCollapseTask = nil
                store.setExpanded(false)
                return
            }

            if hoverCollapseTask == nil {
                hoverCollapseTask = Task { @MainActor [weak self] in
                    try? await Task.sleep(nanoseconds: Self.edgeHoverCollapseDelayNs)
                    guard !Task.isCancelled, let self else { return }
                    self.hoverCollapseTask = nil
                    let currentMouse = NSEvent.mouseLocation
                    let recheckActualRect = NotchGeometry.expandedHoverRect(
                        for: self.metrics,
                        expandedHeight: self.store.desiredExpandedHeight,
                        cushion: Self.expandedHoverCushion,
                        horizontalOffset: self.horizontalAvoidanceOffset
                    )
                    let recheckEffectiveHeight = self.store.resolveHoverExpandedHeight(
                        mouseInsideActualRect: recheckActualRect.contains(currentMouse)
                    )
                    guard self.isVisible,
                          !self.isHiddenByOverlayPolicy,
                          self.store.isExpanded,
                          !self.shouldHoldExpanded(),
                          !NotchGeometry.expandedHoverRect(
                              for: self.metrics,
                              expandedHeight: recheckEffectiveHeight,
                              cushion: Self.expandedHoverCushion,
                              horizontalOffset: self.horizontalAvoidanceOffset
                          ).contains(currentMouse) else { return }
                    self.store.setExpanded(false)
                }
            }
        }
    }

    // MARK: Screen observation

    /// 显示器重排 / 分辨率变化 / 休眠唤醒 → 重算刘海几何并重新贴顶。
    private func startScreenObservation() {
        guard screenParametersObserver == nil else { return }

        screenParametersObserver = NotificationCenter.default.addObserver(
            forName: NSApplication.didChangeScreenParametersNotification,
            object: nil,
            queue: .main
        ) { [weak self] _ in
            Task { @MainActor in
                self?.scheduleScreenParameterReposition()
            }
        }

        panelDidMoveObserver = NotificationCenter.default.addObserver(
            forName: NSWindow.didMoveNotification,
            object: panel,
            queue: .main
        ) { [weak self] _ in
            MainActor.assumeIsolated {
                self?.handlePanelDidMove()
            }
        }

        workspaceObserver = NSWorkspace.shared.notificationCenter.addObserver(
            forName: NSWorkspace.didWakeNotification,
            object: nil,
            queue: .main
        ) { [weak self] _ in
            Task { @MainActor in
                self?.reposition()
                self?.store.handleSystemWake()
            }
        }

        screensDidWakeObserver = NSWorkspace.shared.notificationCenter.addObserver(
            forName: NSWorkspace.screensDidWakeNotification,
            object: nil,
            queue: .main
        ) { [weak self] _ in
            Task { @MainActor in
                self?.store.handleSystemWake()
            }
        }

        activeSpaceObserver = NSWorkspace.shared.notificationCenter.addObserver(
            forName: NSWorkspace.activeSpaceDidChangeNotification,
            object: nil,
            queue: .main
        ) { [weak self] _ in
            Task { @MainActor in
                self?.handleWorkspaceOrSpaceChange()
            }
        }

        activeApplicationObserver = NSWorkspace.shared.notificationCenter.addObserver(
            forName: NSWorkspace.didActivateApplicationNotification,
            object: nil,
            queue: .main
        ) { [weak self] _ in
            Task { @MainActor in
                self?.handleWorkspaceOrSpaceChange()
            }
        }

        if mouseScreenTimer == nil {
            let timer = Timer(timeInterval: 0.3, repeats: true) { [weak self] _ in
                Task { @MainActor in
                    guard let self else { return }
                    let mouseLocation = NSEvent.mouseLocation
                    let isFollowMouse = self.store.screenPlacementMode == .followMouse
                    if isFollowMouse {
                        self.followMouseScreenIfNeeded()
                    }
                    let isIdleCollapsed = !self.store.isExpanded
                        && !self.store.visualPeek
                        && self.store.completionPeek == nil
                    let mouseMoved = self.lastPolledMouseLocation.map {
                        abs($0.x - mouseLocation.x) >= 0.5 || abs($0.y - mouseLocation.y) >= 0.5
                    } ?? true
                    if !mouseMoved || (!isFollowMouse && isIdleCollapsed) {
                        return
                    }
                    self.lastPolledMouseLocation = mouseLocation
                    self.evaluateHoverAt(mouseLocation)
                }
            }
            timer.tolerance = 0.1
            RunLoop.main.add(timer, forMode: .common)
            mouseScreenTimer = timer
        }

        syncFullscreenPollerState()
    }

    private func stopScreenObservation() {
        deferredRepositionTask?.cancel()
        deferredRepositionTask = nil
        if let screenParametersObserver {
            NotificationCenter.default.removeObserver(screenParametersObserver)
            self.screenParametersObserver = nil
        }
        if let panelDidMoveObserver {
            NotificationCenter.default.removeObserver(panelDidMoveObserver)
            self.panelDidMoveObserver = nil
        }
        if let workspaceObserver {
            NSWorkspace.shared.notificationCenter.removeObserver(workspaceObserver)
            self.workspaceObserver = nil
        }
        if let screensDidWakeObserver {
            NSWorkspace.shared.notificationCenter.removeObserver(screensDidWakeObserver)
            self.screensDidWakeObserver = nil
        }
        if let activeSpaceObserver {
            NSWorkspace.shared.notificationCenter.removeObserver(activeSpaceObserver)
            self.activeSpaceObserver = nil
        }
        if let activeApplicationObserver {
            NSWorkspace.shared.notificationCenter.removeObserver(activeApplicationObserver)
            self.activeApplicationObserver = nil
        }
        mouseScreenTimer?.invalidate()
        mouseScreenTimer = nil
        lastPolledMouseLocation = nil
        fullscreenPoller?.invalidate()
        fullscreenPoller = nil
    }

    /// macOS 切外接屏或改分辨率时常延迟更新 `NSScreen.frame`，除立即定位外再挂 500ms 可取消二次防漂移。
    private func scheduleScreenParameterReposition() {
        reposition()
        deferredRepositionTask?.cancel()
        deferredRepositionTask = Task { @MainActor [weak self] in
            try? await Task.sleep(nanoseconds: 500_000_000)
            guard !Task.isCancelled, let self, self.isVisible else { return }
            self.reposition()
        }
    }

    /// 非程序主动 `setFrame` 期间若窗口顶边偏离目标 `maxY` 超过 1.5pt，立即拉回刘海顶边。
    /// 收起弹簧动画进行中（320ms 内）不中途强行 snap 回折叠 frame，避免打断收起动画。
    private func handlePanelDidMove() {
        let presentation = currentPresentation
        let isCollapseAnimationInFlight = (collapseWindowTask != nil)
            || (presentation == .collapsed && store.isAnimatingExpansion)
        guard Self.shouldSnapPanelFrameOnMove(
            isVisible: isVisible,
            isHiddenForFullscreen: isHiddenByOverlayPolicy,
            isApplyingProgrammaticFrame: isApplyingProgrammaticFrame,
            isCollapseAnimationInFlight: isCollapseAnimationInFlight
        ) else { return }
        let expectedFrame = targetPanelFrame(for: presentation)
        guard abs(panel.frame.maxY - expectedFrame.maxY) > 1.5 else { return }
        isApplyingProgrammaticFrame = true
        panel.setFrame(expectedFrame, display: presentation == .collapsed, animate: false)
        isApplyingProgrammaticFrame = false
    }

    private func handleWorkspaceOrSpaceChange() {
        guard isVisible else { return }
        if currentPresentation == .collapsed && collapseWindowTask == nil && !metrics.hasPhysicalNotch {
            let nextOffset = Self.recalculateHorizontalAvoidanceOffset(for: metrics)
            if abs(nextOffset - horizontalAvoidanceOffset) > 0.5 {
                horizontalAvoidanceOffset = nextOffset
                applyPanelFrame(for: .collapsed)
            }
        }
        syncFullscreenVisibility(force: true)
    }

    private func syncFullscreenPollerState() {
        let shouldPoll = isVisible && VigilWindowPreferenceKeys.isHideInFullscreenEnabled()
        if shouldPoll {
            guard fullscreenPoller == nil else { return }
            let timer = Timer(timeInterval: 2.5, repeats: true) { [weak self] _ in
                Task { @MainActor in
                    self?.syncFullscreenVisibility()
                }
            }
            timer.tolerance = 0.5
            RunLoop.main.add(timer, forMode: .common)
            fullscreenPoller = timer
        } else {
            fullscreenPoller?.invalidate()
            fullscreenPoller = nil
        }
    }

    nonisolated static func dndHideSettlementDelayNanoseconds(reduceMotion: Bool) -> UInt64 {
        reduceMotion ? 135_000_000 : 220_000_000
    }

    nonisolated static func shouldAnimateDndWake(
        wasHiddenForDnd: Bool,
        wasVisuallyRetracted: Bool,
        isFullscreenHidden: Bool
    ) -> Bool {
        !isFullscreenHidden && (wasHiddenForDnd || wasVisuallyRetracted)
    }

    private func cancelDndTransition(resetVisualRetract: Bool = false) {
        dndHideTask?.cancel()
        dndHideTask = nil
        dndWakeTask?.cancel()
        dndWakeTask = nil
        dndTransitionGeneration &+= 1
        if resetVisualRetract && store.visualDndRetracted {
            store.visualDndRetracted = false
        }
    }

    private func beginDndRetractHide(animated: Bool) {
        hoverExpandTask?.cancel()
        hoverExpandTask = nil
        hoverCollapseTask?.cancel()
        hoverCollapseTask = nil
        dndWakeTask?.cancel()
        dndWakeTask = nil

        if !animated {
            cancelDndTransition(resetVisualRetract: false)
            isHiddenForDoNotDisturb = true
            store.visualDndRetracted = true
            panel.orderOut(nil)
            return
        }

        if isHiddenForDoNotDisturb || dndHideTask != nil {
            return
        }

        dndTransitionGeneration &+= 1
        let gen = dndTransitionGeneration
        store.visualDndRetracted = true

        let reduceMotion = NSWorkspace.shared.accessibilityDisplayShouldReduceMotion
        let delayNs = Self.dndHideSettlementDelayNanoseconds(reduceMotion: reduceMotion)
        dndHideTask = Task { @MainActor [weak self] in
            try? await Task.sleep(nanoseconds: delayNs)
            guard !Task.isCancelled, let self else { return }
            guard self.dndTransitionGeneration == gen,
                  self.isVisible,
                  self.store.isDoNotDisturbEnabled,
                  !self.store.isExpanded,
                  self.store.pendingInteractions.isEmpty else {
                self.dndHideTask = nil
                if !self.store.isDoNotDisturbEnabled
                    || self.store.isExpanded
                    || !self.store.pendingInteractions.isEmpty {
                    self.store.visualDndRetracted = false
                }
                return
            }
            self.dndHideTask = nil
            self.isHiddenForDoNotDisturb = true
            self.panel.orderOut(nil)
        }
    }

    private func beginDndWakeReveal(wasPanelOrderedOut: Bool, animated: Bool) {
        dndHideTask?.cancel()
        dndHideTask = nil
        dndWakeTask?.cancel()
        dndWakeTask = nil
        dndTransitionGeneration &+= 1
        let gen = dndTransitionGeneration

        if !animated {
            store.visualDndRetracted = false
            applyPanelFrame(for: currentPresentation)
            panel.orderFrontRegardless()
            return
        }

        if !wasPanelOrderedOut {
            // 退隐途中被即时打断：直接从当前帧弹簧拉回并触发苏醒扫光，零闪烁。
            store.visualDndRetracted = false
            store.dndWakeSweepNonce &+= 1
            return
        }

        // 先确保首帧以退隐态（y=-14, opacity=0）挂上窗口，再在下一帧以弹簧轻落并触发自检扫光。
        if !store.visualDndRetracted {
            store.visualDndRetracted = true
        }
        applyPanelFrame(for: currentPresentation)
        panel.orderFrontRegardless()

        dndWakeTask = Task { @MainActor [weak self] in
            try? await Task.sleep(nanoseconds: 16_000_000)
            guard !Task.isCancelled, let self else { return }
            guard self.dndTransitionGeneration == gen,
                  self.isVisible,
                  !self.isHiddenByOverlayPolicy,
                  !self.store.isDoNotDisturbEnabled else {
                self.dndWakeTask = nil
                return
            }
            self.dndWakeTask = nil
            self.store.visualDndRetracted = false
            self.store.dndWakeSweepNonce &+= 1
        }
    }

    private func syncFullscreenVisibility(force: Bool = false, allowDndAnimation: Bool = true) {
        guard isVisible else { return }

        // 已展开、存在待处理审批/问答、或正在展示操作回执微展条时，保持可见并立即唤醒（免打扰/全屏下也必须让用户看到「已送达/已拦截/已放行」确认动效）。
        if store.isExpanded
            || !store.pendingInteractions.isEmpty
            || store.completionPeek?.kind == .actionReceipt {
            fullscreenProbeTask?.cancel()
            fullscreenProbeTask = nil
            fullscreenProbeGeneration &+= 1
            cancelDndTransition(resetVisualRetract: true)
            if isHiddenByOverlayPolicy {
                isHiddenForFullscreen = false
                isHiddenForDoNotDisturb = false
                applyPanelFrame(for: currentPresentation)
                panel.orderFrontRegardless()
            }
            return
        }

        // 收起弹簧进行中不执行隐藏切出，交由 collapseWindowTask 落稳后统一收尾。
        let isCollapseAnimationInFlight = (collapseWindowTask != nil)
            || (currentPresentation == .collapsed && store.isAnimatingExpansion)
        if !isHiddenByOverlayPolicy && isCollapseAnimationInFlight {
            return
        }

        // 菜单栏一键免打扰：无待处理审批且未手动展开时播放「入檐退隐」动效后再 orderOut。
        if store.isDoNotDisturbEnabled {
            fullscreenProbeTask?.cancel()
            fullscreenProbeTask = nil
            fullscreenProbeGeneration &+= 1
            if isHiddenForFullscreen {
                // 面板已因全屏处于离屏态，直接记为免打扰隐藏，无需空播动画。
                cancelDndTransition(resetVisualRetract: false)
                isHiddenForDoNotDisturb = true
                return
            }
            beginDndRetractHide(animated: allowDndAnimation)
            return
        }

        let wasHiddenForDnd = isHiddenForDoNotDisturb
        let wasVisuallyRetracted = store.visualDndRetracted || dndHideTask != nil
        let wasHiddenForFullscreen = isHiddenForFullscreen
        let wasPanelOrderedOut = isHiddenByOverlayPolicy || !panel.isVisible

        guard VigilWindowPreferenceKeys.isHideInFullscreenEnabled() else {
            fullscreenProbeTask?.cancel()
            fullscreenProbeTask = nil
            fullscreenProbeGeneration &+= 1
            isHiddenForFullscreen = false
            isHiddenForDoNotDisturb = false
            if Self.shouldAnimateDndWake(
                wasHiddenForDnd: wasHiddenForDnd,
                wasVisuallyRetracted: wasVisuallyRetracted,
                isFullscreenHidden: false
            ) {
                beginDndWakeReveal(wasPanelOrderedOut: wasPanelOrderedOut, animated: allowDndAnimation)
            } else if wasHiddenForFullscreen {
                cancelDndTransition(resetVisualRetract: true)
                applyPanelFrame(for: currentPresentation)
                panel.orderFrontRegardless()
            }
            return
        }

        let now = CFAbsoluteTimeGetCurrent()
        let shouldForceProbe = force || wasHiddenForDnd || wasVisuallyRetracted
        guard Self.shouldRunFullscreenProbe(
            now: now,
            lastProbeTime: lastFullscreenProbeTime,
            force: shouldForceProbe
        ) else {
            return
        }
        if !shouldForceProbe && fullscreenProbeTask != nil {
            return
        }
        lastFullscreenProbeTime = now

        guard let targetScreen = Self.screen(for: metrics),
              let primaryScreen = NSScreen.screens.first else {
            isHiddenForDoNotDisturb = false
            if Self.shouldAnimateDndWake(
                wasHiddenForDnd: wasHiddenForDnd,
                wasVisuallyRetracted: wasVisuallyRetracted,
                isFullscreenHidden: isHiddenForFullscreen
            ) {
                beginDndWakeReveal(wasPanelOrderedOut: wasPanelOrderedOut, animated: allowDndAnimation)
            } else {
                cancelDndTransition(resetVisualRetract: true)
            }
            return
        }
        let screenFrame = targetScreen.frame
        let primaryScreenMaxY = primaryScreen.frame.maxY
        let safeTopInset = max(0, targetScreen.safeAreaInsets.top)
        let ownPid = ProcessInfo.processInfo.processIdentifier

        fullscreenProbeTask?.cancel()
        fullscreenProbeGeneration &+= 1
        let probeGen = fullscreenProbeGeneration
        fullscreenProbeTask = Task.detached(priority: .utility) { [weak self] in
            let fullscreenActive = Self.probeFullscreenActiveOffMain(
                screenFrame: screenFrame,
                primaryScreenMaxY: primaryScreenMaxY,
                safeTopInset: safeTopInset,
                excludingPid: ownPid
            )
            await MainActor.run { [weak self] in
                guard let self,
                      self.fullscreenProbeGeneration == probeGen,
                      !Task.isCancelled else { return }
                self.fullscreenProbeTask = nil
                self.applyFullscreenProbeResult(
                    fullscreenActive,
                    wasHiddenForDnd: wasHiddenForDnd,
                    wasVisuallyRetracted: wasVisuallyRetracted,
                    wasHiddenForFullscreen: wasHiddenForFullscreen,
                    wasPanelOrderedOut: wasPanelOrderedOut,
                    allowDndAnimation: allowDndAnimation
                )
            }
        }
    }

    private func applyFullscreenProbeResult(
        _ fullscreenActive: Bool,
        wasHiddenForDnd: Bool,
        wasVisuallyRetracted: Bool,
        wasHiddenForFullscreen: Bool,
        wasPanelOrderedOut: Bool,
        allowDndAnimation: Bool
    ) {
        guard isVisible,
              VigilWindowPreferenceKeys.isHideInFullscreenEnabled(),
              !store.isDoNotDisturbEnabled,
              !store.isExpanded,
              store.pendingInteractions.isEmpty else {
            return
        }
        let isCollapseAnimationInFlight = (collapseWindowTask != nil)
            || (currentPresentation == .collapsed && store.isAnimatingExpansion)
        if !isHiddenByOverlayPolicy && isCollapseAnimationInFlight {
            return
        }

        let effectiveWasHiddenForDnd = wasHiddenForDnd || isHiddenForDoNotDisturb
        let effectiveWasVisuallyRetracted = wasVisuallyRetracted || store.visualDndRetracted || (dndHideTask != nil)
        let effectiveWasHiddenForFullscreen = wasHiddenForFullscreen || isHiddenForFullscreen
        let effectiveWasPanelOrderedOut = wasPanelOrderedOut || isHiddenByOverlayPolicy || !panel.isVisible

        if fullscreenActive {
            cancelDndTransition(resetVisualRetract: true)
            isHiddenForDoNotDisturb = false
            if !isHiddenForFullscreen {
                isHiddenForFullscreen = true
                hoverExpandTask?.cancel()
                hoverExpandTask = nil
                hoverCollapseTask?.cancel()
                hoverCollapseTask = nil
                panel.orderOut(nil)
            }
        } else {
            isHiddenForFullscreen = false
            isHiddenForDoNotDisturb = false
            if Self.shouldAnimateDndWake(
                wasHiddenForDnd: effectiveWasHiddenForDnd,
                wasVisuallyRetracted: effectiveWasVisuallyRetracted,
                isFullscreenHidden: false
            ) {
                beginDndWakeReveal(wasPanelOrderedOut: effectiveWasPanelOrderedOut, animated: allowDndAnimation)
            } else if effectiveWasHiddenForFullscreen {
                cancelDndTransition(resetVisualRetract: true)
                applyPanelFrame(for: currentPresentation)
                panel.orderFrontRegardless()
            }
        }
        syncTabSwitchHotKey()
    }

    nonisolated private static func probeFullscreenActiveOffMain(
        screenFrame: CGRect,
        primaryScreenMaxY: CGFloat,
        safeTopInset: CGFloat,
        excludingPid: pid_t
    ) -> Bool {
        guard let windowList = CGWindowListCopyWindowInfo(
            [.optionOnScreenOnly, .excludeDesktopElements],
            kCGNullWindowID
        ) as? [[String: Any]] else {
            return false
        }
        return FullscreenAppDetector.containsFullscreenWindow(
            in: windowList,
            screenFrame: screenFrame,
            primaryScreenMaxY: primaryScreenMaxY,
            excludingPid: excludingPid,
            safeTopInset: safeTopInset,
            axFullscreenCheck: { pid in
                Self.queryAXFullscreenStateOffMain(
                    pid: pid,
                    on: screenFrame,
                    primaryScreenMaxY: primaryScreenMaxY
                )
            }
        )
    }

    nonisolated private static func queryAXFullscreenStateOffMain(
        pid: pid_t,
        on screenFrame: CGRect,
        primaryScreenMaxY: CGFloat
    ) -> Bool? {
        guard AXIsProcessTrusted() else { return nil }
        let appElement = AXUIElementCreateApplication(pid)
        AXUIElementSetMessagingTimeout(appElement, 0.08)

        var windowsRef: CFTypeRef?
        guard AXUIElementCopyAttributeValue(appElement, kAXWindowsAttribute as CFString, &windowsRef) == .success,
              let windows = windowsRef as? [AXUIElement],
              !windows.isEmpty else {
            return nil
        }

        var sawExplicitFalseOnScreen = false
        for window in windows {
            if let axFrame = axWindowAppKitFrameOffMain(window, primaryScreenMaxY: primaryScreenMaxY) {
                let center = CGPoint(x: axFrame.midX, y: axFrame.midY)
                guard screenFrame.insetBy(dx: -8, dy: -8).contains(center) else { continue }
            }
            var fsRef: CFTypeRef?
            guard AXUIElementCopyAttributeValue(window, "AXFullScreen" as CFString, &fsRef) == .success,
                  let boolValue = (fsRef as? NSNumber)?.boolValue else {
                continue
            }
            if boolValue {
                return true
            }
            sawExplicitFalseOnScreen = true
        }
        return sawExplicitFalseOnScreen ? false : nil
    }

    nonisolated private static func axWindowAppKitFrameOffMain(
        _ window: AXUIElement,
        primaryScreenMaxY: CGFloat
    ) -> CGRect? {
        var posRef: CFTypeRef?
        var sizeRef: CFTypeRef?
        guard AXUIElementCopyAttributeValue(window, kAXPositionAttribute as CFString, &posRef) == .success,
              AXUIElementCopyAttributeValue(window, kAXSizeAttribute as CFString, &sizeRef) == .success,
              let posRef,
              let sizeRef,
              CFGetTypeID(posRef) == AXValueGetTypeID(),
              CFGetTypeID(sizeRef) == AXValueGetTypeID() else {
            return nil
        }
        var origin = CGPoint.zero
        var size = CGSize.zero
        let posAX = unsafeBitCast(posRef, to: AXValue.self)
        let sizeAX = unsafeBitCast(sizeRef, to: AXValue.self)
        guard AXValueGetValue(posAX, .cgPoint, &origin),
              AXValueGetValue(sizeAX, .cgSize, &size),
              size.width > 0,
              size.height > 0 else {
            return nil
        }
        let appKitMaxY = primaryScreenMaxY - origin.y
        return CGRect(
            x: origin.x,
            y: appKitMaxY - size.height,
            width: size.width,
            height: size.height
        )
    }

    private static func screen(for metrics: NotchMetrics) -> NSScreen? {
        NSScreen.screens.first { screen in
            abs(screen.frame.minX - metrics.screenFrame.minX) < 1
                && abs(screen.frame.minY - metrics.screenFrame.minY) < 1
                && abs(screen.frame.width - metrics.screenFrame.width) < 1
                && abs(screen.frame.height - metrics.screenFrame.height) < 1
        }
    }

    private static func recalculateHorizontalAvoidanceOffset(for metrics: NotchMetrics) -> CGFloat {
        guard !metrics.hasPhysicalNotch,
              VigilWindowPreferenceKeys.isMenuBarIconAvoidanceEnabled(),
              let targetScreen = screen(for: metrics) else {
            return 0
        }
        let pillWidth = metrics.collapsedSize.width
        let centeredOriginX = metrics.screenFrame.midX - pillWidth / 2
        let intervals = MenuBarIconAvoidance.queryMenuBarIconIntervals(
            on: targetScreen,
            excludingPid: ProcessInfo.processInfo.processIdentifier
        )
        return MenuBarIconAvoidance.computeHorizontalShift(
            screenFrame: metrics.screenFrame,
            centeredOriginX: centeredOriginX,
            pillWidth: pillWidth,
            iconIntervals: intervals
        )
    }

    /// 多屏场景下让折叠态灵动岛自动跟随鼠标切到当前工作屏。
    /// 展开态保持留在当前屏幕不动，避免用户钉住看卡片或移鼠标对照代码时抽屉被突然扯走。
    private func followMouseScreenIfNeeded() {
        guard store.screenPlacementMode == .followMouse else { return }
        guard isVisible, !isHiddenByOverlayPolicy, !store.isExpanded, !store.visualExpanded else { return }
        guard NSScreen.screens.count > 1 else { return }
        guard let targetScreen = NotchGeometry.screenContainingMouse() else { return }
        let nextMetrics = NotchGeometry.metrics(for: targetScreen)
        guard nextMetrics != metrics else { return }

        metrics = nextMetrics
        horizontalAvoidanceOffset = Self.recalculateHorizontalAvoidanceOffset(for: nextMetrics)
        hostingView.rootView = Self.makeRootView(store: store, metrics: nextMetrics)
        applyPanelFrame(for: currentPresentation)
        syncFullscreenVisibility(force: true, allowDndAnimation: false)
        if !isHiddenByOverlayPolicy {
            panel.orderFrontRegardless()
        }
    }

    // MARK: Expanded Tab Switch Shortcut (Pure `Tab` only)

    /// 展开态纯 `Tab` 切项目快捷键的安全判定（纯函数，便于测试）：
    /// - 仅在面板可见、展开、且可切项目 >= 2 时启用；
    /// - 正在编辑输入框或本 App 其他窗口（如设置窗）获焦时严禁抢占；
    /// - 开启「常驻钉住」时仅当鼠标位于展开的灵动岛区域内才启用，移开立刻释放给底层编辑器。
    static func shouldEnableExpandedTabSwitchHotKey(
        isVisible: Bool,
        isHiddenForFullscreen: Bool,
        isExpanded: Bool,
        isPinned: Bool,
        isPointerInsideExpandedPanel: Bool,
        isInlineInputActive: Bool,
        hasOtherKeyWindow: Bool,
        isPanelEditingText: Bool,
        switchableTabCount: Int
    ) -> Bool {
        guard isVisible,
              !isHiddenForFullscreen,
              isExpanded,
              switchableTabCount >= 2,
              !isInlineInputActive,
              !hasOtherKeyWindow,
              !isPanelEditingText else {
            return false
        }
        if isPinned {
            return isPointerInsideExpandedPanel
        }
        return true
    }

    private func installWindowKeyObservers() {
        guard windowKeyBecomeObserver == nil else { return }
        let nc = NotificationCenter.default
        windowKeyBecomeObserver = nc.addObserver(
            forName: NSWindow.didBecomeKeyNotification,
            object: nil,
            queue: .main
        ) { [weak self] _ in
            Task { @MainActor in
                self?.syncTabSwitchHotKey()
            }
        }
        windowKeyResignObserver = nc.addObserver(
            forName: NSWindow.didResignKeyNotification,
            object: nil,
            queue: .main
        ) { [weak self] _ in
            Task { @MainActor in
                self?.syncTabSwitchHotKey()
            }
        }
    }

    private func removeWindowKeyObservers() {
        let nc = NotificationCenter.default
        if let observer = windowKeyBecomeObserver {
            nc.removeObserver(observer)
            windowKeyBecomeObserver = nil
        }
        if let observer = windowKeyResignObserver {
            nc.removeObserver(observer)
            windowKeyResignObserver = nil
        }
    }

    private func syncTabSwitchHotKey() {
        if !store.isExpanded {
            isPointerInsideExpandedPanel = false
        } else if !isPointerInsideExpandedPanel {
            let hoverRect = NotchGeometry.expandedHoverRect(
                for: metrics,
                expandedHeight: store.desiredExpandedHeight,
                cushion: Self.expandedHoverCushion,
                horizontalOffset: horizontalAvoidanceOffset
            )
            if hoverRect.contains(NSEvent.mouseLocation) {
                isPointerInsideExpandedPanel = true
            }
        }

        let keyWindow = NSApp.keyWindow
        let hasOtherKeyWindow = (keyWindow != nil && keyWindow !== panel)
        let isPanelEditingText = panel.isKeyWindow && (panel.firstResponder is NSTextView || panel.firstResponder is NSTextField)
        let shouldEnable = Self.shouldEnableExpandedTabSwitchHotKey(
            isVisible: isVisible,
            isHiddenForFullscreen: isHiddenByOverlayPolicy,
            isExpanded: store.isExpanded,
            isPinned: store.isPinned,
            isPointerInsideExpandedPanel: isPointerInsideExpandedPanel,
            isInlineInputActive: store.isInlineInputActive,
            hasOtherKeyWindow: hasOtherKeyWindow,
            isPanelEditingText: isPanelEditingText,
            switchableTabCount: store.switchableHeaderTabCount
        )

        // 当本面板自身获得 key 焦点时走本地 monitor（实时感知 firstResponder 避免拦截输入框）；
        // 当无焦点抢占态（常态看灵动岛）时走 Carbon 纯 Tab 热键，干净吞掉按键不穿透到底层编辑器。
        let shouldRegisterCarbon = shouldEnable && !panel.isKeyWindow
        if shouldRegisterCarbon {
            if expandedTabHotKey == nil {
                let bridge = ExpandedTabHotKeyBridge { [weak self] in
                    self?.handleExpandedTabShortcut()
                }
                expandedTabHotKey = bridge
            }
            expandedTabHotKey?.register()
        } else {
            expandedTabHotKey?.unregister()
        }

        if shouldEnable && panel.isKeyWindow {
            installLocalTabKeyMonitorIfNeeded()
        } else {
            removeLocalTabKeyMonitor()
        }
    }

    private func handleExpandedTabShortcut() {
        let keyWindow = NSApp.keyWindow
        let hasOtherKeyWindow = (keyWindow != nil && keyWindow !== panel)
        let isPanelEditingText = panel.isKeyWindow && (panel.firstResponder is NSTextView || panel.firstResponder is NSTextField)
        guard Self.shouldEnableExpandedTabSwitchHotKey(
            isVisible: isVisible,
            isHiddenForFullscreen: isHiddenByOverlayPolicy,
            isExpanded: store.isExpanded,
            isPinned: store.isPinned,
            isPointerInsideExpandedPanel: isPointerInsideExpandedPanel,
            isInlineInputActive: store.isInlineInputActive,
            hasOtherKeyWindow: hasOtherKeyWindow,
            isPanelEditingText: isPanelEditingText,
            switchableTabCount: store.switchableHeaderTabCount
        ) else {
            return
        }
        _ = store.cycleWorkspaceTab()
    }

    private func installLocalTabKeyMonitorIfNeeded() {
        guard localTabKeyMonitor == nil else { return }
        localTabKeyMonitor = NSEvent.addLocalMonitorForEvents(matching: [.keyDown]) { [weak self] event in
            guard let self else { return event }
            var consumed = false
            MainActor.assumeIsolated {
                guard event.window === self.panel,
                      event.keyCode == UInt16(kVK_Tab) else { return }
                let flags = event.modifierFlags.intersection(.deviceIndependentFlagsMask)
                guard flags.isEmpty else { return }
                let isEditingText = self.panel.firstResponder is NSTextView || self.panel.firstResponder is NSTextField
                guard !isEditingText, !self.store.isInlineInputActive else { return }
                consumed = self.store.cycleWorkspaceTab()
            }
            return consumed ? nil : event
        }
    }

    private func removeLocalTabKeyMonitor() {
        if let localTabKeyMonitor {
            NSEvent.removeMonitor(localTabKeyMonitor)
            self.localTabKeyMonitor = nil
        }
    }

    private func teardownTabSwitchHotKey() {
        expandedTabHotKey?.unregister()
        expandedTabHotKey = nil
        removeLocalTabKeyMonitor()
    }
}

/// 仅供展开态灵动岛临时占用的纯 `Tab` 键 Carbon 热键桥（修饰键 = 0，不碰 `⌘Tab`/`⌃Tab`/`⌥Tab`）。
@MainActor
final class ExpandedTabHotKeyBridge {
    private static let signature: OSType = 0x56475442 // "VGTB"
    private static let hotKeyNumericID: UInt32 = 1

    private final class CallbackBox: @unchecked Sendable {
        weak var owner: ExpandedTabHotKeyBridge?
    }

    private let onTrigger: @MainActor () -> Void
    private let box = CallbackBox()
    private var hotKeyRef: EventHotKeyRef?
    private var eventHandlerRef: EventHandlerRef?

    init(onTrigger: @escaping @MainActor () -> Void) {
        self.onTrigger = onTrigger
        self.box.owner = self
    }

    func register() {
        guard hotKeyRef == nil else { return }
        installHandlerIfNeeded()
        let hotKeyID = EventHotKeyID(signature: Self.signature, id: Self.hotKeyNumericID)
        var ref: EventHotKeyRef?
        let status = RegisterEventHotKey(
            UInt32(kVK_Tab),
            0,
            hotKeyID,
            GetApplicationEventTarget(),
            0,
            &ref
        )
        if status == noErr, let ref {
            hotKeyRef = ref
        }
    }

    func unregister() {
        if let ref = hotKeyRef {
            UnregisterEventHotKey(ref)
            hotKeyRef = nil
        }
        if let handler = eventHandlerRef {
            RemoveEventHandler(handler)
            eventHandlerRef = nil
        }
    }

    private func installHandlerIfNeeded() {
        guard eventHandlerRef == nil else { return }
        var eventSpec = EventTypeSpec(
            eventClass: OSType(kEventClassKeyboard),
            eventKind: UInt32(kEventHotKeyPressed)
        )
        let userData = Unmanaged.passUnretained(box).toOpaque()
        var handler: EventHandlerRef?
        let status = InstallEventHandler(
            GetApplicationEventTarget(),
            { _, event, userData in
                guard let event, let userData else { return OSStatus(eventNotHandledErr) }
                var hotKeyID = EventHotKeyID()
                let err = GetEventParameter(
                    event,
                    EventParamName(kEventParamDirectObject),
                    EventParamType(typeEventHotKeyID),
                    nil,
                    MemoryLayout<EventHotKeyID>.size,
                    nil,
                    &hotKeyID
                )
                guard err == noErr,
                      hotKeyID.signature == ExpandedTabHotKeyBridge.signature,
                      hotKeyID.id == ExpandedTabHotKeyBridge.hotKeyNumericID else {
                    return OSStatus(eventNotHandledErr)
                }
                let callbackBox = Unmanaged<CallbackBox>.fromOpaque(userData).takeUnretainedValue()
                DispatchQueue.main.async {
                    MainActor.assumeIsolated {
                        callbackBox.owner?.onTrigger()
                    }
                }
                return noErr
            },
            1,
            &eventSpec,
            userData,
            &handler
        )
        if status == noErr {
            eventHandlerRef = handler
        }
    }

    deinit {
        if let ref = hotKeyRef {
            UnregisterEventHotKey(ref)
        }
        if let handler = eventHandlerRef {
            RemoveEventHandler(handler)
        }
    }
}
