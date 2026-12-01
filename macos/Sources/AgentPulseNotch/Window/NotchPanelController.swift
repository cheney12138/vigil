import AppKit
import Observation
import SwiftUI

// MARK: - NSPanel subclass

/// 无焦点抢占面板：常规悬停、点击按钮、切 Tab、滚轮浏览全程 `canBecomeKey = false`，
/// 绝不从用户的终端或 IDE 抢走键盘焦点；仅在展开态存在需要打字输入的待处理交互请求时才临时放行。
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
    var interactiveHeightProvider: (() -> CGFloat?)?

    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }

    override func hitTest(_ point: NSPoint) -> NSView? {
        if let visibleHeight = interactiveHeightProvider?() {
            let local = convert(point, from: superview)
            let margin = NotchGeometry.shadowMargin
            let inX = local.x >= margin && local.x <= bounds.width - margin
            let inY = isFlipped
                ? (local.y >= 0 && local.y <= visibleHeight)
                : (local.y >= bounds.maxY - visibleHeight && local.y <= bounds.maxY)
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
    /// 悬停展开驻留阈值（160ms）：掠过顶部菜单栏时不误触展开。
    private static let hoverExpandDelayNs: UInt64 = 160_000_000
    /// 移出收起防抖阈值（260ms）：鼠标擦过边缘再回到岛内时不闪退。
    private static let hoverCollapseDelayNs: UInt64 = 260_000_000

    private let store: PulseStore
    private let panel: KeyablePanel
    private let hostingView: FirstMouseHostingView<NotchRootView>

    private var metrics: NotchMetrics
    private var isWatchingExpansion = false
    private var isVisible = false
    /// 上一次观察到的展开意图。
    /// 展开态期间 NSPanel 始终保持最大画布高度，不再因内容高度变化调 `setFrame`，
    /// 从根本上消灭 AppKit 底左坐标系变动引起的整岛顶边跳动。
    private var observedExpanded: Bool?
    /// 可取消的延迟缩窗任务：等收缩弹簧完全落稳（340ms）后再把面板静默缩回折叠尺寸。
    private var collapseWindowTask: Task<Void, Never>?

    private var globalClickMonitor: Any?
    private var localClickMonitor: Any?
    private var globalMouseMoveMonitor: Any?
    private var localMouseMoveMonitor: Any?
    private var hoverExpandTask: Task<Void, Never>?
    private var hoverCollapseTask: Task<Void, Never>?
    /// 手动收起或交互结束后若光标仍在刘海内，需等光标离开一次再允许悬停展开。
    private var suppressHoverExpandUntilExit = false
    private var screenParametersObserver: NSObjectProtocol?
    private var workspaceObserver: NSObjectProtocol?
    private var screensDidWakeObserver: NSObjectProtocol?
    /// 轻量低频轮询鼠标所在屏幕（300ms + tolerance，比全局 mouseMoved 监听更省电且零抖动）。
    private var mouseScreenTimer: Timer?

    // MARK: Init

    init(store: PulseStore) {
        self.store = store
        let metrics = NotchGeometry.metrics(for: NotchGeometry.preferredScreen())
        self.metrics = metrics

        let initialFrame = NotchGeometry.panelFrame(for: metrics, expanded: false)
        let panel = KeyablePanel(
            contentRect: initialFrame,
            styleMask: [.borderless, .nonactivatingPanel],
            backing: .buffered,
            defer: false
        )
        panel.isOpaque = false
        panel.backgroundColor = .clear
        panel.hasShadow = false
        panel.level = Self.panelLevel
        panel.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .stationary, .ignoresCycle]
        panel.hidesOnDeactivate = false
        panel.isMovable = false
        panel.isMovableByWindowBackground = false
        panel.isReleasedWhenClosed = false
        panel.ignoresMouseEvents = false
        panel.animationBehavior = .none
        panel.titleVisibility = .hidden
        panel.titlebarAppearsTransparent = true
        panel.acceptsMouseMovedEvents = true
        self.panel = panel

        let hosting = FirstMouseHostingView(rootView: Self.makeRootView(store: store, metrics: metrics))
        hosting.sizingOptions = []
        hosting.interactiveHeightProvider = { [weak store] in
            guard let store, store.isExpanded else { return nil }
            return min(
                max(store.desiredExpandedHeight, NotchGeometry.minExpandedHeight),
                NotchGeometry.maxExpandedHeight
            )
        }
        hosting.autoresizingMask = [.width, .height]
        hosting.frame = CGRect(origin: .zero, size: initialFrame.size)
        panel.contentView = hosting
        self.hostingView = hosting
    }

    // MARK: Public-ish lifecycle

    /// 上屏：先按当前 store 状态布局，再 orderFrontRegardless（不抢焦点）。
    func show() {
        isVisible = true
        store.visualExpanded = store.isExpanded
        observedExpanded = store.isExpanded
        syncKeyWindowEligibility()
        applyPanelFrame(expanded: store.isExpanded)
        if store.isExpanded {
            installOutsideClickMonitors()
        } else {
            removeOutsideClickMonitors()
        }
        panel.orderFrontRegardless()
        startScreenObservation()
        startExpansionObservation()
        startHoverObservation()
    }

    /// 下屏并释放所有监听，避免残留全局事件 monitor。
    func hide() {
        isVisible = false
        collapseWindowTask?.cancel()
        collapseWindowTask = nil
        hoverExpandTask?.cancel()
        hoverExpandTask = nil
        hoverCollapseTask?.cancel()
        hoverCollapseTask = nil
        suppressHoverExpandUntilExit = false
        stopHoverObservation()
        stopExpansionObservation()
        stopScreenObservation()
        removeOutsideClickMonitors()
        panel.orderOut(nil)
    }

    /// 菜单栏「重新定位到当前屏幕」：重算刘海几何 + 重建 rootView + 立刻贴顶。
    func reposition() {
        metrics = NotchGeometry.metrics(for: NotchGeometry.preferredScreen())
        hostingView.rootView = Self.makeRootView(store: store, metrics: metrics)
        store.visualExpanded = store.isExpanded
        observedExpanded = store.isExpanded
        syncKeyWindowEligibility()
        applyPanelFrame(expanded: store.isExpanded)
        if store.isExpanded {
            installOutsideClickMonitors()
        }
        if isVisible {
            panel.orderFrontRegardless()
        }
    }

    // MARK: Layout sync

    /// 窗口尺寸静默切换（`animate: false`）：所有看得见的形变都由 SwiftUI 完成，
    /// AppKit 只负责在展开/收起切换时一次性摆好画布尺寸。
    /// 展开态恒用 `NotchGeometry.maxExpandedHeight` 固定透明画布高度，切 Tab / 展开折叠
    /// 绝不触发 `panel.setFrame`，岛体下方透明区域由 `FirstMouseHostingView.hitTest` 穿透。
    /// 收起态严格贴合刘海尺寸，绝不向岛外扩展任何横幅高度。
    private func applyPanelFrame(expanded: Bool) {
        let targetFrame = NotchGeometry.panelFrame(
            for: metrics,
            expanded: expanded,
            expandedHeight: expanded ? NotchGeometry.maxExpandedHeight : nil,
            alertBannerVisible: false
        )
        guard panel.frame != targetFrame else { return }
        panel.setFrame(targetFrame, display: true, animate: false)
    }

    /// 两阶段「水滴下拉 / 回弹收起」编排。
    ///
    /// 展开：① 取消挂起的缩窗 → ② 立即把窗口撑到「最大展开画布 + 阴影呼吸区」（此刻 visualExpanded
    /// 仍为 false，NotchRootView 顶对齐居中绘制 collapsedSize，屏幕上岛体一像素不跳）
    /// → ③ 挂外部点击监听 → ④ 下一帧把 visualExpanded 置 true，触发水滴弹性下滴。
    ///
    /// 收起：① 撤监听 → ② 立即把 visualExpanded 置 false，岛体向上平滑弹回折叠尺寸
    /// → ③ 延迟 340ms 等弹簧完全落稳，确认状态未翻转后，再把窗口静默缩回折叠尺寸。
    private func handleExpansionChange(expanded: Bool) {
        hoverExpandTask?.cancel()
        hoverExpandTask = nil
        hoverCollapseTask?.cancel()
        hoverCollapseTask = nil
        syncKeyWindowEligibility()

        if expanded {
            suppressHoverExpandUntilExit = false
            collapseWindowTask?.cancel()
            collapseWindowTask = nil

            installOutsideClickMonitors()
            applyPanelFrame(expanded: true)

            // 下一帧再开动画：先让窗口尺寸落地，避免 resize 与弹簧在同一帧内互相抢帧。
            DispatchQueue.main.async { [weak self] in
                MainActor.assumeIsolated {
                    guard let self, self.store.isExpanded else { return }
                    self.store.visualExpanded = true
                }
            }
        } else {
            if NotchGeometry.collapsedHitRect(
                for: metrics,
                alertBannerVisible: false
            ).contains(NSEvent.mouseLocation) {
                suppressHoverExpandUntilExit = true
            }
            removeOutsideClickMonitors()
            store.visualExpanded = false

            collapseWindowTask?.cancel()
            collapseWindowTask = Task { @MainActor [weak self] in
                try? await Task.sleep(nanoseconds: 340_000_000)
                guard !Task.isCancelled, let self else { return }
                // 期间用户可能又点开：状态已翻转就什么都不做，把缩窗机会留给下一次收起。
                guard !self.store.isExpanded, !self.store.visualExpanded else { return }
                self.applyPanelFrame(expanded: false)
                self.collapseWindowTask = nil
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

    /// 仅在展开态且存在需要键盘输入的交互请求时允许面板获取 key 焦点；
    /// 其余所有场景禁止抢焦点，若此前曾获取则立刻释放，把键盘焦点还给终端/IDE。
    private func syncKeyWindowEligibility() {
        let shouldAllowKey = store.isExpanded && !store.pendingInteractions.isEmpty
        panel.allowsKeyWindow = shouldAllowKey
        if !shouldAllowKey && panel.isKeyWindow {
            panel.resignKey()
        }
    }

    /// `withObservationTracking` 是一次性的：每次回调后重新挂载，形成持续观察。
    /// 盯住展开意图与交互队列状态（控制是否允许获取 key 焦点）；收起态绝不因告警伸缩面板。
    private func observeExpansionChanges() {
        guard isWatchingExpansion else { return }
        withObservationTracking {
            _ = self.store.isExpanded
            _ = self.store.pendingInteractions.isEmpty
        } onChange: { [weak self] in
            Task { @MainActor in
                guard let self, self.isWatchingExpansion else { return }
                let expanded = self.store.isExpanded

                self.syncKeyWindowEligibility()
                if expanded != self.observedExpanded {
                    self.observedExpanded = expanded
                    // 尺寸切换分两阶段编排：窗口先落地，SwiftUI 水滴形变随后跟上。
                    self.handleExpansionChange(expanded: expanded)
                }
                self.observeExpansionChanges()
            }
        }
    }

    // MARK: Outside click auto-collapse

    /// 展开态挂全局 monitor：点屏幕任何其他区域（含其他 App、菜单栏）自动收起。
    private func installOutsideClickMonitors() {
        guard globalClickMonitor == nil else { return }

        globalClickMonitor = NSEvent.addGlobalMonitorForEvents(
            matching: [.leftMouseDown, .rightMouseDown]
        ) { [weak self] _ in
            Task { @MainActor in
                guard let self, self.store.isExpanded, !self.store.isPinned else { return }
                self.store.setExpanded(false)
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
                if !clickedInsidePanel && self.store.isExpanded && !self.store.isPinned {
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
        if globalMouseMoveMonitor == nil {
            globalMouseMoveMonitor = NSEvent.addGlobalMonitorForEvents(
                matching: [.mouseMoved, .leftMouseDragged]
            ) { [weak self] _ in
                Task { @MainActor in
                    self?.evaluateHoverAt(NSEvent.mouseLocation)
                }
            }
        }

        if localMouseMoveMonitor == nil {
            localMouseMoveMonitor = NSEvent.addLocalMonitorForEvents(
                matching: [.mouseMoved, .leftMouseDragged]
            ) { [weak self] event in
                guard let self else { return event }
                MainActor.assumeIsolated {
                    self.evaluateHoverAt(NSEvent.mouseLocation)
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

    private func shouldHoldExpanded() -> Bool {
        if store.isPinned { return true }
        if !store.pendingInteractions.isEmpty { return true }
        if NSEvent.pressedMouseButtons != 0 { return true }
        if panel.isKeyWindow && panel.firstResponder is NSTextView { return true }
        return false
    }

    private func evaluateHoverAt(_ mouseLocation: CGPoint) {
        guard isVisible else { return }

        if !store.isExpanded {
            hoverCollapseTask?.cancel()
            hoverCollapseTask = nil

            let inCollapsed = NotchGeometry.collapsedHitRect(
                for: metrics,
                alertBannerVisible: false
            ).contains(mouseLocation)

            guard inCollapsed else {
                suppressHoverExpandUntilExit = false
                hoverExpandTask?.cancel()
                hoverExpandTask = nil
                return
            }

            guard !suppressHoverExpandUntilExit, NSEvent.pressedMouseButtons == 0 else { return }

            if hoverExpandTask == nil {
                hoverExpandTask = Task { @MainActor [weak self] in
                    try? await Task.sleep(nanoseconds: Self.hoverExpandDelayNs)
                    guard !Task.isCancelled, let self else { return }
                    self.hoverExpandTask = nil
                    guard self.isVisible,
                          !self.store.isExpanded,
                          !self.suppressHoverExpandUntilExit,
                          NSEvent.pressedMouseButtons == 0,
                          NotchGeometry.collapsedHitRect(
                              for: self.metrics,
                              alertBannerVisible: false
                          ).contains(NSEvent.mouseLocation) else { return }
                    self.store.setExpanded(true)
                }
            }
        } else {
            hoverExpandTask?.cancel()
            hoverExpandTask = nil

            if shouldHoldExpanded() {
                hoverCollapseTask?.cancel()
                hoverCollapseTask = nil
                return
            }

            let inExpanded = NotchGeometry.expandedHoverRect(
                for: metrics,
                expandedHeight: store.desiredExpandedHeight
            ).contains(mouseLocation)

            if inExpanded {
                hoverCollapseTask?.cancel()
                hoverCollapseTask = nil
                return
            }

            if hoverCollapseTask == nil {
                hoverCollapseTask = Task { @MainActor [weak self] in
                    try? await Task.sleep(nanoseconds: Self.hoverCollapseDelayNs)
                    guard !Task.isCancelled, let self else { return }
                    self.hoverCollapseTask = nil
                    guard self.isVisible,
                          self.store.isExpanded,
                          !self.shouldHoldExpanded(),
                          !NotchGeometry.expandedHoverRect(
                              for: self.metrics,
                              expandedHeight: self.store.desiredExpandedHeight
                          ).contains(NSEvent.mouseLocation) else { return }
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
                self?.reposition()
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

        if mouseScreenTimer == nil {
            let timer = Timer(timeInterval: 0.3, repeats: true) { [weak self] _ in
                Task { @MainActor in
                    self?.followMouseScreenIfNeeded()
                    self?.evaluateHoverAt(NSEvent.mouseLocation)
                }
            }
            timer.tolerance = 0.1
            RunLoop.main.add(timer, forMode: .common)
            mouseScreenTimer = timer
        }
    }

    private func stopScreenObservation() {
        if let screenParametersObserver {
            NotificationCenter.default.removeObserver(screenParametersObserver)
            self.screenParametersObserver = nil
        }
        if let workspaceObserver {
            NSWorkspace.shared.notificationCenter.removeObserver(workspaceObserver)
            self.workspaceObserver = nil
        }
        if let screensDidWakeObserver {
            NSWorkspace.shared.notificationCenter.removeObserver(screensDidWakeObserver)
            self.screensDidWakeObserver = nil
        }
        mouseScreenTimer?.invalidate()
        mouseScreenTimer = nil
    }

    /// 多屏场景下让折叠态灵动岛自动跟随鼠标切到当前工作屏。
    /// 展开态保持留在当前屏幕不动，避免用户钉住看卡片或移鼠标对照代码时抽屉被突然扯走。
    private func followMouseScreenIfNeeded() {
        guard isVisible, !store.isExpanded, !store.visualExpanded else { return }
        guard NSScreen.screens.count > 1 else { return }
        guard let targetScreen = NotchGeometry.screenContainingMouse() else { return }
        let nextMetrics = NotchGeometry.metrics(for: targetScreen)
        guard nextMetrics != metrics else { return }

        metrics = nextMetrics
        hostingView.rootView = Self.makeRootView(store: store, metrics: nextMetrics)
        applyPanelFrame(expanded: false)
        panel.orderFrontRegardless()
    }
}
