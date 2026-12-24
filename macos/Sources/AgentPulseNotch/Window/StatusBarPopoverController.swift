import AppKit
import Carbon.HIToolbox
import QuartzCore
import SwiftUI

// ============================================================================
// StatusBarPopoverController — 无边框深色 NSPanel 菜单栏面板控制器
//
// 彻底替代系统原生白色 NSMenu / NSPopover，杜绝 macOS 26 灰白箭头与材质串色：
// - 采用固定透明画布 NSPanel（hasShadow = false）+ 显式矢量 shadowPath，彻底消灭 WindowServer 阴影重算；
// - 精确定位在状态栏图标正下方 6pt，重写 constrainFrameRect 防止系统额外下推顶边；
// - 点开与关闭均由 CoreAnimation 图层动画（CASpringAnimation / CABasicAnimation）在 Render Server
//   离线驱动（窗口 frame 全程纹丝不动），与主线程解耦零冻结，支持连点打断丝滑接续；
// - 透明阴影边距点击透传并自动关闭，打开高亮状态栏图标，点击外部 / Esc / 屏幕参数变化 / 退出自动关闭。
// ============================================================================

enum StatusBarPopoverMotion {
    /// 打开起手位置相对目标位的向上偏移（AppKit 非 flipped 坐标系 +Y 向上，贴近菜单栏下沿落出）。
    static let openStartOffsetY: CGFloat = 15.0
    /// 欠阻尼二阶弹簧周期与阻尼比：约 13% 柔和过冲（~2pt 清晰微弹），无二次晃动。
    static let openResponse: TimeInterval = 0.29
    static let openDampingFraction: Double = 0.54
    /// 弹簧收敛总时长（到期精准落定到 targetOriginY）。
    static let openTotalDuration: TimeInterval = 0.34
    /// 入场透明度缓出时长（前 120ms 迅速实体显形，清晰展现后半段微弹落位）。
    static let openAlphaDuration: TimeInterval = 0.12

    /// 关闭轻收淡出参数（短促利落，立即透传点击）。
    static let closeEndOffsetY: CGFloat = 6.0
    static let closeDuration: TimeInterval = 0.10

    /// 与 `openResponse` / `openDampingFraction` 对齐的 `CASpringAnimation` 物理参数（单一事实源）。
    static var springStiffness: CGFloat {
        let omegaN = (2.0 * Double.pi) / openResponse
        return CGFloat(omegaN * omegaN)
    }

    static var springDamping: CGFloat {
        let omegaN = (2.0 * Double.pi) / openResponse
        return CGFloat(2.0 * openDampingFraction * omegaN)
    }

    /// 二阶欠阻尼弹簧归一化进度：t=0 为 0，约 0.17s 达微弹峰值（~1.13），0.34s 收敛到 1.0。
    static func springProgress(elapsed: TimeInterval) -> Double {
        if elapsed <= 0 { return 0 }
        if elapsed >= openTotalDuration { return 1 }

        let zeta = openDampingFraction
        let omegaN = (2.0 * Double.pi) / openResponse
        let root = sqrt(max(1e-6, 1.0 - zeta * zeta))
        let omegaD = omegaN * root
        let decay = exp(-zeta * omegaN * elapsed)
        let value = 1.0 - decay * (cos(omegaD * elapsed) + (zeta / root) * sin(omegaD * elapsed))
        return value
    }

    /// 入场透明度（Cubic ease-out，0 → 1）。
    static func openAlpha(elapsed: TimeInterval) -> CGFloat {
        if elapsed <= 0 { return 0 }
        if elapsed >= openAlphaDuration { return 1 }
        let u = elapsed / openAlphaDuration
        let eased = 1.0 - pow(1.0 - u, 3.0)
        return CGFloat(min(max(eased, 0), 1))
    }

    /// 退场缓动进度（Quadratic ease-out，0 → 1）。
    static func closeProgress(elapsed: TimeInterval) -> Double {
        if elapsed <= 0 { return 0 }
        if elapsed >= closeDuration { return 1 }
        let u = elapsed / closeDuration
        return 1.0 - (1.0 - u) * (1.0 - u)
    }
}

private final class StatusBarPopoverPanel: NSPanel {
    var onEscapePressed: (() -> Void)?

    override var canBecomeKey: Bool { true }
    override var canBecomeMain: Bool { false }

    override func constrainFrameRect(_ frameRect: NSRect, to screen: NSScreen?) -> NSRect {
        // 面板位置已由 computePopoverFrame 精确钳制在 screen.visibleFrame 内，
        // 禁止 AppKit 在刘海屏或透明画布外扩边距时自动额外下推窗口顶边。
        frameRect
    }

    override func cancelOperation(_ sender: Any?) {
        onEscapePressed?()
    }
}

private final class StatusBarPopoverCanvasView: NSView {
    weak var motionContainerView: StatusBarPopoverMotionContainerView?

    override init(frame frameRect: NSRect) {
        super.init(frame: frameRect)
        wantsLayer = true
        layer?.backgroundColor = NSColor.clear.cgColor
        layer?.masksToBounds = false
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) {
        fatalError("init(coder:) has not been implemented")
    }

    override func layout() {
        super.layout()
        guard let motionContainerView else { return }
        let contentWidth = max(0, bounds.width - StatusBarPopoverController.ShadowInsets.horizontal * 2.0)
        let contentHeight = max(
            0,
            bounds.height - StatusBarPopoverController.ShadowInsets.bottom - StatusBarPopoverController.ShadowInsets.top
        )
        let insetRect = StatusBarPopoverController.contentFrameInCanvas(
            contentSize: CGSize(width: contentWidth, height: contentHeight)
        )
        if motionContainerView.frame != insetRect {
            motionContainerView.frame = insetRect
        }
        motionContainerView.updateShadowPath()
    }

    func isPointInContentArea(_ pointInCanvas: NSPoint) -> Bool {
        guard let motionContainerView else { return false }
        let contentRect = motionContainerView.frame
        guard contentRect.contains(pointInCanvas) else { return false }
        let corner = min(StatusBarPopoverLayout.cornerRadius, min(contentRect.width, contentRect.height) / 2.0)
        let roundedPath = CGPath(roundedRect: contentRect, cornerWidth: corner, cornerHeight: corner, transform: nil)
        return roundedPath.contains(pointInCanvas)
    }

    override func hitTest(_ point: NSPoint) -> NSView? {
        let pointInCanvas = superview.map { convert(point, from: $0) } ?? point
        guard isPointInContentArea(pointInCanvas) else {
            return nil
        }
        return super.hitTest(point)
    }
}

private final class StatusBarPopoverMotionContainerView: NSView {
    override init(frame frameRect: NSRect) {
        super.init(frame: frameRect)
        wantsLayer = true
        layer?.backgroundColor = NSColor.clear.cgColor
        layer?.masksToBounds = false
        layer?.shadowColor = NSColor.black.cgColor
        layer?.shadowOpacity = 0.48
        layer?.shadowRadius = 20
        layer?.shadowOffset = CGSize(width: 0, height: -8)
        updateShadowPath()
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) {
        fatalError("init(coder:) has not been implemented")
    }

    override func layout() {
        super.layout()
        updateShadowPath()
    }

    func updateShadowPath() {
        guard bounds.width > 0, bounds.height > 0 else { return }
        let corner = min(StatusBarPopoverLayout.cornerRadius, min(bounds.width, bounds.height) / 2.0)
        layer?.shadowPath = CGPath(
            roundedRect: bounds,
            cornerWidth: corner,
            cornerHeight: corner,
            transform: nil
        )
    }
}

private final class StatusBarPopoverHostingView<Content: View>: NSHostingView<Content> {
    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }
}

private struct StatusBarPopoverHostContainer: View {
    let store: PulseStore
    let actions: StatusBarPopoverActions
    let resourceMonitor: VigilResourceMonitor
    let onMeasuredHeightChange: (CGFloat) -> Void

    var body: some View {
        ScrollView(.vertical, showsIndicators: false) {
            StatusBarPopoverView(
                store: store,
                actions: actions,
                resourceMonitor: resourceMonitor
            )
        }
        .scrollBounceBehavior(.basedOnSize)
        .frame(width: StatusBarPopoverLayout.width)
        .frame(maxHeight: .infinity, alignment: .top)
        .background(Color.clear)
        .onPreferenceChange(StatusBarPopoverHeightPreferenceKey.self) { height in
            guard height > 0 else { return }
            onMeasuredHeightChange(height)
        }
    }
}

@MainActor
final class StatusBarPopoverController: NSObject {

    enum ShadowInsets {
        static let horizontal: CGFloat = 28
        static let bottom: CGFloat = 30
        /// 严格 <= `computePopoverFrame` 的菜单栏下沿间距（6pt）：
        /// 保证 `.popUpMenu` 层级透明阴影画布顶边永不侵入菜单栏（`canvasFrame.maxY <= visibleFrame.maxY`），
        /// 避免半透明阴影像素覆盖隔壁菜单栏图标导致 WindowServer 吞掉第一下点击。
        static let top: CGFloat = 6
    }

    private enum WindowAnimationKind {
        case none
        case opening
        case closing
    }

    private let store: PulseStore
    private let actions: StatusBarPopoverActions
    private let resourceMonitor = VigilResourceMonitor()
    private var panel: StatusBarPopoverPanel?
    private var canvasView: StatusBarPopoverCanvasView?
    private var motionContainerView: StatusBarPopoverMotionContainerView?
    private var hostingView: StatusBarPopoverHostingView<StatusBarPopoverHostContainer>?

    private weak var anchorButton: NSStatusBarButton?
    private var lastAnchorButtonFrame: NSRect = .zero
    private var lastAnchorScreenFrame: NSRect?
    private var measuredContentHeight: CGFloat = 432
    private var currentSettledFrame: NSRect = .zero
    private var presentationGeneration: UInt64 = 0
    private var hasPrewarmed: Bool = false
    private var prewarmDismissTask: Task<Void, Never>?
    private var hasPendingHeightSync: Bool = false
    private var isAnimatingWindow: Bool = false
    private var activeAnimation: WindowAnimationKind = .none

    private var globalClickMonitor: Any?
    private var localClickMonitor: Any?
    private var localKeyMonitor: Any?
    private var screenParametersObserver: NSObjectProtocol?
    private var appWillTerminateObserver: NSObjectProtocol?
    private var appDidResignActiveObserver: NSObjectProtocol?

    var onVisibilityChanged: (@MainActor (Bool) -> Void)?
    private(set) var isShown: Bool = false

    var panelFrame: NSRect {
        if isShown, currentSettledFrame != .zero {
            return currentSettledFrame
        }
        return panel?.frame ?? .zero
    }

    private static var isRunningTests: Bool {
        ProcessInfo.processInfo.environment["XCTestConfigurationFilePath"] != nil
            || NSClassFromString("XCTestCase") != nil
    }

    init(store: PulseStore, actions: StatusBarPopoverActions) {
        self.store = store
        self.actions = actions
        super.init()
    }

    deinit {
        prewarmDismissTask?.cancel()
        if let globalClickMonitor {
            NSEvent.removeMonitor(globalClickMonitor)
        }
        if let localClickMonitor {
            NSEvent.removeMonitor(localClickMonitor)
        }
        if let localKeyMonitor {
            NSEvent.removeMonitor(localKeyMonitor)
        }
        if let screenParametersObserver {
            NotificationCenter.default.removeObserver(screenParametersObserver)
        }
        if let appWillTerminateObserver {
            NotificationCenter.default.removeObserver(appWillTerminateObserver)
        }
        if let appDidResignActiveObserver {
            NotificationCenter.default.removeObserver(appDidResignActiveObserver)
        }
    }

    struct ScreenGeometry: Equatable {
        let frame: NSRect
        let visibleFrame: NSRect
    }

    struct ResolvedAnchor: Equatable {
        let buttonFrameInScreen: NSRect
        let screenVisibleFrame: NSRect
    }

    /// 针对 macOS 26 控制中心跨进程托管 `NSStatusItem` 及双屏菜单栏副本的定位校准：
    /// - 当点击确实发生在某块屏的顶部菜单栏区域内时，用真实 `mouseLocation` 交叉验证 `button.window?.frame`；
    /// - 若 `buttonWindowFrame` 为空、落在另一块屏、或横向偏离点击点超过图标容差（如卡在屏幕最右边缘），
    ///   立刻以 `mouseLocation.x` + 该屏菜单栏下沿 `visibleFrame.maxY` 合成精确锚点，杜绝面板飘到最右侧；
    /// - 同时将锚点底边钳制到 `<= visibleFrame.maxY`，保证面板顶边与菜单栏之间始终有清晰 6pt 间距。
    static func resolveAnchor(
        buttonFrameInScreen: NSRect?,
        buttonScreenGeometry: ScreenGeometry?,
        mouseLocation: NSPoint?,
        screens: [ScreenGeometry],
        buttonWidth: CGFloat = 30.0
    ) -> ResolvedAnchor {
        let safeButtonWidth = max(24.0, buttonWidth)
        let validButtonFrame: NSRect? = {
            guard let frame = buttonFrameInScreen,
                  frame.width > 0,
                  frame.height > 0,
                  frame.origin.x.isFinite,
                  frame.origin.y.isFinite else {
                return nil
            }
            return frame
        }()

        // 1. 若当前鼠标确实位于某块屏幕的顶部菜单栏带内（真实点击状态栏图标场景），以点击屏为准
        if let mouse = mouseLocation,
           let mouseScreen = screens.first(where: { $0.frame.contains(mouse) }) {
            let menuBarBottomY = mouseScreen.visibleFrame.maxY
            let menuBarTopY = mouseScreen.frame.maxY
            let isInMenuBarBand = mouse.y >= (menuBarBottomY - 6.0) && mouse.y <= (menuBarTopY + 2.0)

            if isInMenuBarBand {
                let tolerance = max(safeButtonWidth, 36.0)
                if let btnFrame = validButtonFrame,
                   mouseScreen.frame.minX - 4.0 <= btnFrame.midX,
                   btnFrame.midX <= mouseScreen.frame.maxX + 4.0,
                   abs(btnFrame.midX - mouse.x) <= tolerance {
                    let clampedMinY = min(btnFrame.minY, menuBarBottomY)
                    let normalized = NSRect(
                        x: btnFrame.origin.x,
                        y: clampedMinY,
                        width: btnFrame.width,
                        height: max(btnFrame.height, menuBarTopY - clampedMinY)
                    )
                    return ResolvedAnchor(
                        buttonFrameInScreen: normalized,
                        screenVisibleFrame: mouseScreen.visibleFrame
                    )
                }

                // button.window?.frame 缺失、滞后卡在右侧、或指向了双屏中的另一块屏 → 精准锚定到真实点击位置
                let barHeight = max(22.0, menuBarTopY - menuBarBottomY)
                let synthesized = NSRect(
                    x: mouse.x - safeButtonWidth / 2.0,
                    y: menuBarBottomY,
                    width: safeButtonWidth,
                    height: barHeight
                )
                return ResolvedAnchor(
                    buttonFrameInScreen: synthesized,
                    screenVisibleFrame: mouseScreen.visibleFrame
                )
            }
        }

        // 2. 非鼠标点击菜单栏触发（如单测或代码/快捷键唤起）：优先采用有效的 buttonWindowFrame
        if let btnFrame = validButtonFrame {
            let matchedScreen = buttonScreenGeometry
                ?? screens.first(where: { $0.frame.intersects(btnFrame) })
                ?? screens.first
            let visible = matchedScreen?.visibleFrame ?? NSRect(x: 0, y: 0, width: 1440, height: 900)
            let clampedMinY = min(btnFrame.minY, visible.maxY)
            let normalized = NSRect(
                x: btnFrame.origin.x,
                y: clampedMinY,
                width: btnFrame.width,
                height: btnFrame.height
            )
            return ResolvedAnchor(
                buttonFrameInScreen: normalized,
                screenVisibleFrame: visible
            )
        }

        // 3. 兜底回落
        let fallbackVisible = buttonScreenGeometry?.visibleFrame
            ?? screens.first?.visibleFrame
            ?? NSRect(x: 0, y: 0, width: 1440, height: 900)
        return ResolvedAnchor(
            buttonFrameInScreen: NSRect(x: fallbackVisible.maxX - 80, y: fallbackVisible.maxY, width: safeButtonWidth, height: 24),
            screenVisibleFrame: fallbackVisible
        )
    }

    private func captureAnchor(relativeTo button: NSStatusBarButton?, useMouseLocation: Bool) {
        let screens = NSScreen.screens.map { ScreenGeometry(frame: $0.frame, visibleFrame: $0.visibleFrame) }
        let buttonWindow = button?.window
        let buttonScreenGeom = buttonWindow?.screen.map { ScreenGeometry(frame: $0.frame, visibleFrame: $0.visibleFrame) }
            ?? NSScreen.main.map { ScreenGeometry(frame: $0.frame, visibleFrame: $0.visibleFrame) }
        let resolved = Self.resolveAnchor(
            buttonFrameInScreen: buttonWindow?.frame,
            buttonScreenGeometry: buttonScreenGeom,
            mouseLocation: useMouseLocation ? NSEvent.mouseLocation : nil,
            screens: screens,
            buttonWidth: button?.bounds.width ?? 30.0
        )
        lastAnchorButtonFrame = resolved.buttonFrameInScreen
        lastAnchorScreenFrame = resolved.screenVisibleFrame
    }

    // MARK: - Public Lifecycle

    /// 启动后静默预热：提前完成 SwiftUI 首帧建树、精准高度测量与 Metal 着色器预热，
    /// 随后立即 `orderOut`，消除重启后第一次点开菜单栏面板时的冷启动掉帧。
    func prewarm(relativeTo button: NSStatusBarButton? = nil) {
        guard !Self.isRunningTests, !hasPrewarmed, !isShown else { return }
        hasPrewarmed = true

        let targetPanel = ensurePanel()
        captureAnchor(relativeTo: button, useMouseLocation: false)

        hostingView?.layoutSubtreeIfNeeded()
        if let fitHeight = hostingView?.fittingSize.height, fitHeight >= 200 {
            measuredContentHeight = fitHeight
        }

        let contentFrame = currentTargetFrame(contentHeight: measuredContentHeight)
        currentSettledFrame = contentFrame
        let canvasFrame = applyCanvasLayout(forContentFrame: contentFrame)

        targetPanel.ignoresMouseEvents = true
        targetPanel.alphaValue = 0.0
        targetPanel.setFrame(canvasFrame, display: true)
        targetPanel.orderFrontRegardless()
        targetPanel.displayIfNeeded()

        prewarmDismissTask?.cancel()
        prewarmDismissTask = Task { @MainActor [weak self, weak targetPanel] in
            try? await Task.sleep(nanoseconds: 80_000_000)
            guard let self, let targetPanel, !Task.isCancelled, !self.isShown else { return }
            targetPanel.orderOut(nil)
            targetPanel.alphaValue = 1.0
        }
    }

    func toggle(relativeTo button: NSStatusBarButton) {
        if isShown {
            close()
        } else {
            show(relativeTo: button)
        }
    }

    func show(relativeTo button: NSStatusBarButton) {
        let wasPrewarmed = hasPrewarmed
        prewarmDismissTask?.cancel()
        prewarmDismissTask = nil
        hasPrewarmed = true
        hasPendingHeightSync = false

        let targetPanel = ensurePanel()
        guard let motionLayer = motionContainerView?.layer else { return }

        let wasClosingVisible = (activeAnimation == .closing) && targetPanel.isVisible
        let presentationLayer = motionLayer.presentation()
        let interruptedTy = (presentationLayer?.value(forKeyPath: "transform.translation.y") as? NSNumber)
            .map { CGFloat($0.doubleValue) }
            ?? presentationLayer?.affineTransform().ty
        let interruptedOpacity = presentationLayer?.opacity

        presentationGeneration &+= 1
        let generation = presentationGeneration
        motionLayer.removeAllAnimations()
        activeAnimation = .none
        isAnimatingWindow = false

        anchorButton = button
        captureAnchor(relativeTo: button, useMouseLocation: !Self.isRunningTests)

        // 已完成预热且已有合法测量高度时，跳过首帧同步 layoutSubtreeIfNeeded + fittingSize 阻塞；
        // 若内容高度确有变化，SwiftUI 的 StatusBarPopoverHeightPreferenceKey 会无缝回调同步。
        if !wasPrewarmed || measuredContentHeight < 200 {
            if let hostingView {
                hostingView.layoutSubtreeIfNeeded()
                let fitHeight = hostingView.fittingSize.height
                if fitHeight >= 200 {
                    measuredContentHeight = fitHeight
                }
            }
        }

        let contentFrame = currentTargetFrame(contentHeight: measuredContentHeight)
        currentSettledFrame = contentFrame
        let canvasFrame = applyCanvasLayout(forContentFrame: contentFrame)
        let shouldAnimate = !Self.isRunningTests && !NSWorkspace.shared.accessibilityDisplayShouldReduceMotion

        targetPanel.ignoresMouseEvents = false
        isShown = true
        button.highlight(true)
        onVisibilityChanged?(true)

        installDismissMonitors()

        // 固定透明画布一次性到位，整个动画期间窗口 frame 绝不改动。
        let frameNeedsUpdate = abs(targetPanel.frame.origin.x - canvasFrame.origin.x) >= 0.5
            || abs(targetPanel.frame.origin.y - canvasFrame.origin.y) >= 0.5
            || abs(targetPanel.frame.width - canvasFrame.width) >= 0.5
            || abs(targetPanel.frame.height - canvasFrame.height) >= 0.5
        if frameNeedsUpdate {
            targetPanel.setFrame(canvasFrame, display: !shouldAnimate)
        }
        canvasView?.layoutSubtreeIfNeeded()
        targetPanel.alphaValue = 1.0

        guard !Self.isRunningTests else {
            CATransaction.begin()
            CATransaction.setDisableActions(true)
            motionLayer.transform = CATransform3DIdentity
            motionLayer.opacity = 1.0
            CATransaction.commit()
            return
        }

        if shouldAnimate {
            let startTy: CGFloat = wasClosingVisible
                ? (interruptedTy ?? StatusBarPopoverMotion.openStartOffsetY)
                : StatusBarPopoverMotion.openStartOffsetY
            let startAlpha: Float = wasClosingVisible
                ? (interruptedOpacity ?? 0.0)
                : 0.0

            activeAnimation = .opening
            isAnimatingWindow = true

            let springAnim = CASpringAnimation(keyPath: "transform.translation.y")
            springAnim.mass = 1.0
            springAnim.stiffness = StatusBarPopoverMotion.springStiffness
            springAnim.damping = StatusBarPopoverMotion.springDamping
            springAnim.initialVelocity = 0.0
            springAnim.fromValue = startTy
            springAnim.toValue = 0.0
            springAnim.duration = min(0.45, max(StatusBarPopoverMotion.openTotalDuration, springAnim.settlingDuration))
            springAnim.fillMode = .backwards

            let alphaAnim = CABasicAnimation(keyPath: "opacity")
            alphaAnim.fromValue = startAlpha
            alphaAnim.toValue = Float(1.0)
            alphaAnim.duration = StatusBarPopoverMotion.openAlphaDuration
            alphaAnim.timingFunction = CAMediaTimingFunction(controlPoints: 0.215, 0.61, 0.355, 1.0)
            alphaAnim.fillMode = .backwards

            CATransaction.begin()
            CATransaction.setDisableActions(true)
            CATransaction.setCompletionBlock { [weak self] in
                Task { @MainActor [weak self] in
                    guard let self,
                          self.presentationGeneration == generation,
                          self.isShown else { return }
                    self.activeAnimation = .none
                    self.isAnimatingWindow = false
                    if self.hasPendingHeightSync {
                        self.hasPendingHeightSync = false
                        self.applySettledFrame(animated: false)
                    }
                    self.startResourceMonitoringIfShown()
                }
            }
            motionLayer.transform = CATransform3DIdentity
            motionLayer.opacity = 1.0
            motionLayer.add(springAnim, forKey: "popover.open.translationY")
            motionLayer.add(alphaAnim, forKey: "popover.open.opacity")
            CATransaction.commit()

            targetPanel.orderFrontRegardless()
        } else {
            CATransaction.begin()
            CATransaction.setDisableActions(true)
            motionLayer.transform = CATransform3DIdentity
            motionLayer.opacity = 1.0
            CATransaction.commit()
            targetPanel.orderFrontRegardless()
            startResourceMonitoringIfShown()
        }
    }

    private func startResourceMonitoringIfShown() {
        guard isShown, !Self.isRunningTests else { return }
        resourceMonitor.startSampling { [weak self] in
            self?.store.connectedDaemonPid
        }
    }

    func close(immediate: Bool = false) {
        let wasShown = isShown
        let wasVisible = panel?.isVisible ?? false

        let presentationLayer = motionContainerView?.layer?.presentation()
        let currentTy = (presentationLayer?.value(forKeyPath: "transform.translation.y") as? NSNumber)
            .map { CGFloat($0.doubleValue) }
            ?? presentationLayer?.affineTransform().ty
            ?? 0.0
        let currentOpacity = presentationLayer?.opacity ?? 1.0

        presentationGeneration &+= 1
        let generation = presentationGeneration
        motionContainerView?.layer?.removeAllAnimations()
        activeAnimation = .none
        isAnimatingWindow = false
        hasPendingHeightSync = false

        resourceMonitor.stopSampling()
        removeDismissMonitors()
        anchorButton?.highlight(false)
        anchorButton = nil
        isShown = false
        if wasShown {
            onVisibilityChanged?(false)
        }

        guard let panel else { return }
        panel.ignoresMouseEvents = true

        let shouldAnimateDismiss = !immediate
            && wasShown
            && !Self.isRunningTests
            && !NSWorkspace.shared.accessibilityDisplayShouldReduceMotion
            && wasVisible

        if shouldAnimateDismiss, let motionLayer = motionContainerView?.layer {
            activeAnimation = .closing
            isAnimatingWindow = true

            let translateAnim = CABasicAnimation(keyPath: "transform.translation.y")
            translateAnim.fromValue = currentTy
            translateAnim.toValue = StatusBarPopoverMotion.closeEndOffsetY
            translateAnim.duration = StatusBarPopoverMotion.closeDuration
            translateAnim.timingFunction = CAMediaTimingFunction(controlPoints: 0.25, 0.46, 0.45, 0.94)
            translateAnim.fillMode = .backwards

            let alphaAnim = CABasicAnimation(keyPath: "opacity")
            alphaAnim.fromValue = currentOpacity
            alphaAnim.toValue = Float(0.0)
            alphaAnim.duration = StatusBarPopoverMotion.closeDuration
            alphaAnim.timingFunction = CAMediaTimingFunction(controlPoints: 0.25, 0.46, 0.45, 0.94)
            alphaAnim.fillMode = .backwards

            CATransaction.begin()
            CATransaction.setDisableActions(true)
            CATransaction.setCompletionBlock { [weak self, weak panel] in
                Task { @MainActor [weak self, weak panel] in
                    guard let self,
                          !self.isShown,
                          self.presentationGeneration == generation else { return }
                    self.activeAnimation = .none
                    self.isAnimatingWindow = false
                    panel?.orderOut(nil)
                    if let layer = self.motionContainerView?.layer {
                        CATransaction.begin()
                        CATransaction.setDisableActions(true)
                        layer.transform = CATransform3DIdentity
                        layer.opacity = 1.0
                        CATransaction.commit()
                    }
                }
            }
            motionLayer.transform = CATransform3DMakeTranslation(0, StatusBarPopoverMotion.closeEndOffsetY, 0)
            motionLayer.opacity = 0.0
            motionLayer.add(translateAnim, forKey: "popover.close.translationY")
            motionLayer.add(alphaAnim, forKey: "popover.close.opacity")
            CATransaction.commit()
        } else {
            panel.orderOut(nil)
            panel.alphaValue = 1.0
            if let motionLayer = motionContainerView?.layer {
                CATransaction.begin()
                CATransaction.setDisableActions(true)
                motionLayer.transform = CATransform3DIdentity
                motionLayer.opacity = 1.0
                CATransaction.commit()
            }
        }
    }

    // MARK: - Geometry

    static func computePopoverFrame(
        buttonFrameInScreen: NSRect,
        screenVisibleFrame: NSRect,
        contentHeight: CGFloat,
        width: CGFloat = StatusBarPopoverLayout.width
    ) -> CGRect {
        let topEdgeY = buttonFrameInScreen.minY - 6.0
        let bottomLimitY = screenVisibleFrame.minY + 8.0
        let availableHeight = max(200.0, topEdgeY - bottomLimitY)
        let clampedHeight = min(max(contentHeight, 200.0), availableHeight)

        let idealX = buttonFrameInScreen.midX - (width / 2.0)
        let minX = screenVisibleFrame.minX + 8.0
        let maxX = max(minX, screenVisibleFrame.maxX - width - 8.0)
        let clampedX = min(max(idealX, minX), maxX)

        let originY = topEdgeY - clampedHeight
        return CGRect(x: clampedX, y: originY, width: width, height: clampedHeight)
    }

    static func computeCanvasFrame(forContentFrame contentFrame: CGRect) -> CGRect {
        CGRect(
            x: contentFrame.origin.x - ShadowInsets.horizontal,
            y: contentFrame.origin.y - ShadowInsets.bottom,
            width: contentFrame.width + ShadowInsets.horizontal * 2.0,
            height: contentFrame.height + ShadowInsets.bottom + ShadowInsets.top
        )
    }

    static func contentFrameInCanvas(contentSize: CGSize) -> CGRect {
        CGRect(
            x: ShadowInsets.horizontal,
            y: ShadowInsets.bottom,
            width: contentSize.width,
            height: contentSize.height
        )
    }

    @discardableResult
    private func applyCanvasLayout(forContentFrame contentFrame: CGRect) -> CGRect {
        Self.computeCanvasFrame(forContentFrame: contentFrame)
    }

    private func currentTargetFrame(contentHeight: CGFloat) -> NSRect {
        // 严格沿用本次 show() 已通过 mouseLocation 交叉校验并冻结的锚点与屏幕，
        // 避免高度回测时再次读取 macOS 26 脏掉的 anchorButton?.window?.frame 导致面板跳回右边缘。
        let anchorFrame: NSRect = lastAnchorButtonFrame != .zero
            ? lastAnchorButtonFrame
            : (anchorButton?.window?.frame ?? .zero)
        let screenVisibleFrame: NSRect = {
            if let lastAnchorScreenFrame {
                return lastAnchorScreenFrame
            }
            if let matched = NSScreen.screens.first(where: { $0.frame.intersects(anchorFrame) }) {
                return matched.visibleFrame
            }
            return NSScreen.main?.visibleFrame
                ?? NSScreen.screens.first?.visibleFrame
                ?? NSRect(x: 0, y: 0, width: 1440, height: 900)
        }()

        return Self.computePopoverFrame(
            buttonFrameInScreen: anchorFrame,
            screenVisibleFrame: screenVisibleFrame,
            contentHeight: contentHeight
        )
    }

    private func applySettledFrame(animated: Bool) {
        guard isShown, let panel else { return }
        let contentFrame = currentTargetFrame(contentHeight: measuredContentHeight)
        let previousSettled = currentSettledFrame
        currentSettledFrame = contentFrame

        guard abs(previousSettled.height - contentFrame.height) >= 0.5
            || abs(previousSettled.origin.y - contentFrame.origin.y) >= 0.5
            || abs(previousSettled.width - contentFrame.width) >= 0.5 else {
            return
        }

        let canvasFrame = applyCanvasLayout(forContentFrame: contentFrame)
        if !animated || Self.isRunningTests || NSWorkspace.shared.accessibilityDisplayShouldReduceMotion {
            panel.setFrame(canvasFrame, display: true)
        } else {
            NSAnimationContext.runAnimationGroup { context in
                context.duration = 0.18
                context.timingFunction = CAMediaTimingFunction(name: .easeInEaseOut)
                panel.animator().setFrame(canvasFrame, display: true)
            }
        }
    }

    private func handleMeasuredHeightChange(_ newHeight: CGFloat) {
        guard newHeight > 0, abs(newHeight - measuredContentHeight) >= 0.5 else { return }
        measuredContentHeight = newHeight

        guard isShown else { return }

        // 开/关动画进行期间严禁调整窗口 frame，仅缓存待同步标记，待动画结束后统一落位。
        if isAnimatingWindow {
            hasPendingHeightSync = true
            return
        }

        applySettledFrame(animated: true)
    }

    // MARK: - Panel Setup

    private func ensurePanel() -> StatusBarPopoverPanel {
        if let panel {
            return panel
        }

        let initialContentSize = CGSize(width: StatusBarPopoverLayout.width, height: measuredContentHeight)
        let initialCanvasSize = CGSize(
            width: initialContentSize.width + ShadowInsets.horizontal * 2.0,
            height: initialContentSize.height + ShadowInsets.bottom + ShadowInsets.top
        )

        let created = StatusBarPopoverPanel(
            contentRect: NSRect(origin: .zero, size: initialCanvasSize),
            styleMask: [.borderless, .nonactivatingPanel],
            backing: .buffered,
            defer: false
        )
        created.isOpaque = false
        created.backgroundColor = .clear
        created.hasShadow = false
        created.level = .popUpMenu
        created.appearance = NSAppearance(named: .darkAqua)
        created.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .transient, .ignoresCycle]
        created.animationBehavior = .none
        created.isReleasedWhenClosed = false
        created.isMovable = false
        created.onEscapePressed = { [weak self] in
            self?.close()
        }

        let canvas = StatusBarPopoverCanvasView(frame: NSRect(origin: .zero, size: initialCanvasSize))
        let motionContainer = StatusBarPopoverMotionContainerView(
            frame: Self.contentFrameInCanvas(contentSize: initialContentSize)
        )
        motionContainer.autoresizingMask = []

        let host = StatusBarPopoverHostingView(rootView: makeRootContainer())
        if #available(macOS 13.0, *) {
            host.sizingOptions = []
        }
        host.wantsLayer = true
        host.layer?.backgroundColor = NSColor.clear.cgColor
        host.autoresizingMask = [.width, .height]
        host.frame = motionContainer.bounds

        motionContainer.addSubview(host)
        canvas.addSubview(motionContainer)
        canvas.motionContainerView = motionContainer
        created.contentView = canvas

        self.canvasView = canvas
        self.motionContainerView = motionContainer
        self.hostingView = host
        self.panel = created
        return created
    }

    private func makeRootContainer() -> StatusBarPopoverHostContainer {
        StatusBarPopoverHostContainer(
            store: store,
            actions: actions,
            resourceMonitor: resourceMonitor,
            onMeasuredHeightChange: { [weak self] newHeight in
                self?.handleMeasuredHeightChange(newHeight)
            }
        )
    }

    // MARK: - Event Monitors & Lifecycle Observers

    private func installDismissMonitors() {
        if globalClickMonitor == nil {
            globalClickMonitor = NSEvent.addGlobalMonitorForEvents(
                matching: [.leftMouseDown, .rightMouseDown]
            ) { [weak self] _ in
                Task { @MainActor [weak self] in
                    guard let self, self.isShown else { return }
                    let clickPoint = NSEvent.mouseLocation
                    if self.lastAnchorButtonFrame.insetBy(dx: 0, dy: -2).contains(clickPoint) {
                        return
                    }
                    if let buttonFrame = self.anchorButton?.window?.frame,
                       buttonFrame.contains(clickPoint) {
                        return
                    }
                    self.close()
                }
            }
        }

        if localClickMonitor == nil {
            localClickMonitor = NSEvent.addLocalMonitorForEvents(
                matching: [.leftMouseDown, .rightMouseDown]
            ) { [weak self] event in
                guard let self else { return event }
                MainActor.assumeIsolated {
                    guard self.isShown else { return }
                    if event.window === self.panel {
                        if let canvasView = self.canvasView {
                            let pointInCanvas = canvasView.convert(event.locationInWindow, from: nil)
                            if canvasView.isPointInContentArea(pointInCanvas) {
                                return
                            }
                        }
                        self.close()
                        return
                    }
                    if self.lastAnchorButtonFrame.insetBy(dx: 0, dy: -2).contains(NSEvent.mouseLocation) {
                        return
                    }
                    if let anchorButton = self.anchorButton,
                       let buttonWindow = anchorButton.window,
                       event.window === buttonWindow {
                        let pointInButton = anchorButton.convert(event.locationInWindow, from: nil)
                        if anchorButton.bounds.contains(pointInButton) {
                            return
                        }
                    }
                    self.close()
                }
                return event
            }
        }

        if localKeyMonitor == nil {
            localKeyMonitor = NSEvent.addLocalMonitorForEvents(matching: [.keyDown]) { [weak self] event in
                guard let self else { return event }
                var consumed = false
                MainActor.assumeIsolated {
                    if self.isShown, event.keyCode == UInt16(kVK_Escape) {
                        self.close()
                        consumed = true
                    }
                }
                return consumed ? nil : event
            }
        }

        if screenParametersObserver == nil {
            screenParametersObserver = NotificationCenter.default.addObserver(
                forName: NSApplication.didChangeScreenParametersNotification,
                object: nil,
                queue: .main
            ) { [weak self] _ in
                Task { @MainActor [weak self] in
                    self?.close(immediate: true)
                }
            }
        }

        if appWillTerminateObserver == nil {
            appWillTerminateObserver = NotificationCenter.default.addObserver(
                forName: NSApplication.willTerminateNotification,
                object: nil,
                queue: .main
            ) { [weak self] _ in
                Task { @MainActor [weak self] in
                    self?.close(immediate: true)
                }
            }
        }

        if appDidResignActiveObserver == nil {
            appDidResignActiveObserver = NotificationCenter.default.addObserver(
                forName: NSApplication.didResignActiveNotification,
                object: nil,
                queue: .main
            ) { [weak self] _ in
                Task { @MainActor [weak self] in
                    self?.close()
                }
            }
        }
    }

    private func removeDismissMonitors() {
        if let globalClickMonitor {
            NSEvent.removeMonitor(globalClickMonitor)
            self.globalClickMonitor = nil
        }
        if let localClickMonitor {
            NSEvent.removeMonitor(localClickMonitor)
            self.localClickMonitor = nil
        }
        if let localKeyMonitor {
            NSEvent.removeMonitor(localKeyMonitor)
            self.localKeyMonitor = nil
        }
        if let screenParametersObserver {
            NotificationCenter.default.removeObserver(screenParametersObserver)
            self.screenParametersObserver = nil
        }
        if let appWillTerminateObserver {
            NotificationCenter.default.removeObserver(appWillTerminateObserver)
            self.appWillTerminateObserver = nil
        }
        if let appDidResignActiveObserver {
            NotificationCenter.default.removeObserver(appDidResignActiveObserver)
            self.appDidResignActiveObserver = nil
        }
    }
}
