import AppKit
import Carbon.HIToolbox
import QuartzCore
import SwiftUI

// ============================================================================
// StatusBarPopoverController — 无边框深色 NSPanel 菜单栏面板控制器
//
// 彻底替代系统原生白色 NSMenu / NSPopover，杜绝 macOS 26 灰白箭头与材质串色：
// - 固定 316pt 精确宽度与 AppKit 原生窗口阴影（hasShadow = true），零透明画布与阴影裁切边；
// - 精确定位在状态栏图标正下方 6pt，重写 constrainFrameRect 防止系统额外下推顶边；
// - 点开时由原生 CADisplayLink 驱动解析二阶物理弹簧做窗口级微弹滑落 + 淡入（零 SwiftUI 重绘，
//   120fps 不卡顿），关闭时轻收淡出并立即透传点击；
// - 打开高亮状态栏图标，点击外部 / Esc / 屏幕参数变化 / 退出自动关闭并彻底释放全部监听。
// ============================================================================

enum StatusBarPopoverMotion {
    /// 打开起手位置相对目标位的向上偏移（AppKit 屏幕坐标系 +Y 向上，贴近菜单栏下沿落出）。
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

private final class DisplayLinkProxy: NSObject {
    private let onTick: @MainActor (CADisplayLink) -> Void

    init(onTick: @escaping @MainActor (CADisplayLink) -> Void) {
        self.onTick = onTick
        super.init()
    }

    @objc func handleTick(_ link: CADisplayLink) {
        MainActor.assumeIsolated {
            onTick(link)
        }
    }
}

private final class StatusBarPopoverPanel: NSPanel {
    var onEscapePressed: (() -> Void)?

    override var canBecomeKey: Bool { true }
    override var canBecomeMain: Bool { false }

    override func constrainFrameRect(_ frameRect: NSRect, to screen: NSScreen?) -> NSRect {
        // 面板位置已由 computePopoverFrame 精确钳制在 screen.visibleFrame 内，
        // 禁止 AppKit 在刘海屏或弹簧起手偏移时自动额外下推窗口顶边。
        frameRect
    }

    override func cancelOperation(_ sender: Any?) {
        onEscapePressed?()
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

    private enum WindowAnimationKind {
        case opening(
            startOffsetY: CGFloat,
            startAlpha: CGFloat
        )
        case closing(
            startOffsetY: CGFloat,
            startAlpha: CGFloat,
            generation: UInt64
        )
    }

    private let store: PulseStore
    private let actions: StatusBarPopoverActions
    private let resourceMonitor = VigilResourceMonitor()
    private var panel: StatusBarPopoverPanel?
    private var hostingView: StatusBarPopoverHostingView<StatusBarPopoverHostContainer>?

    private weak var anchorButton: NSStatusBarButton?
    private var lastAnchorButtonFrame: NSRect = .zero
    private var lastAnchorScreenFrame: NSRect?
    private var measuredContentHeight: CGFloat = 432
    private var currentSettledFrame: NSRect = .zero
    private var presentationGeneration: UInt64 = 0
    private var hasPrewarmed: Bool = false
    private var hasValidShadowCache: Bool = false
    private var prewarmDismissTask: Task<Void, Never>?
    private var needsShadowInvalidationOnOpenEnd: Bool = false
    private var pendingResourceSamplingAfterOpen: Bool = false

    private var activeAnimation: WindowAnimationKind?
    private var animationStartTimestamp: CFTimeInterval?
    private var displayLink: CADisplayLink?
    private var displayLinkProxy: DisplayLinkProxy?

    private var globalClickMonitor: Any?
    private var localClickMonitor: Any?
    private var localKeyMonitor: Any?
    private var screenParametersObserver: NSObjectProtocol?
    private var appWillTerminateObserver: NSObjectProtocol?
    private var appDidResignActiveObserver: NSObjectProtocol?

    private(set) var isShown: Bool = false

    var panelFrame: NSRect {
        panel?.frame ?? .zero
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
        displayLink?.invalidate()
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

    /// 启动后静默预热：提前完成 SwiftUI 首帧建树、精准高度测量、Metal 着色器与 WindowServer 阴影缓存，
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

        let warmupFrame = currentTargetFrame(contentHeight: measuredContentHeight)
        targetPanel.ignoresMouseEvents = true
        targetPanel.alphaValue = 0.0
        targetPanel.setFrame(warmupFrame, display: true)
        targetPanel.orderFrontRegardless()
        targetPanel.displayIfNeeded()
        targetPanel.invalidateShadow()
        hasValidShadowCache = true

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
        needsShadowInvalidationOnOpenEnd = false
        pendingResourceSamplingAfterOpen = false

        let targetPanel = ensurePanel()
        let wasClosingVisible: Bool = {
            if case .closing = activeAnimation, targetPanel.isVisible {
                return true
            }
            return false
        }()
        let interruptedOriginY = targetPanel.frame.origin.y
        let interruptedAlpha = targetPanel.alphaValue

        stopWindowAnimation()
        presentationGeneration &+= 1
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

        let targetFrame = currentTargetFrame(contentHeight: measuredContentHeight)
        currentSettledFrame = targetFrame
        let shouldAnimate = !Self.isRunningTests && !NSWorkspace.shared.accessibilityDisplayShouldReduceMotion

        targetPanel.ignoresMouseEvents = false

        isShown = true
        button.highlight(true)
        // AppKit 在左键松手后可能重置按钮高亮，下一轮主线程再同步一次确保打开态高亮稳定。
        DispatchQueue.main.async { [weak self, weak button] in
            guard let self, self.isShown else { return }
            button?.highlight(true)
        }

        installDismissMonitors()

        guard !Self.isRunningTests else {
            targetPanel.setFrame(targetFrame, display: true)
            targetPanel.alphaValue = 1.0
            return
        }

        if shouldAnimate {
            let startOffsetY: CGFloat = wasClosingVisible
                ? max(4.0, interruptedOriginY - targetFrame.origin.y)
                : StatusBarPopoverMotion.openStartOffsetY
            let startAlpha: CGFloat = wasClosingVisible ? interruptedAlpha : 0.0

            var initialFrame = targetFrame
            initialFrame.origin.y += startOffsetY
            let sizeChanged = abs(targetPanel.frame.width - initialFrame.width) >= 0.5
                || abs(targetPanel.frame.height - initialFrame.height) >= 0.5

            targetPanel.alphaValue = startAlpha
            if sizeChanged || !hasValidShadowCache {
                targetPanel.setFrame(initialFrame, display: false)
                needsShadowInvalidationOnOpenEnd = true
            } else {
                // 尺寸与阴影缓存未变：仅移动窗口原点，避免首帧强制全树 displayIfNeeded + 阴影重算掉帧。
                targetPanel.setFrameOrigin(initialFrame.origin)
            }
            targetPanel.orderFrontRegardless()

            // 资源采样延后到入场弹簧落定后启动，杜绝点击瞬间同步 proc_pidinfo 与 @Observable 重绘抢帧。
            pendingResourceSamplingAfterOpen = true
            startWindowAnimation(
                on: targetPanel,
                kind: .opening(startOffsetY: startOffsetY, startAlpha: startAlpha)
            )
        } else {
            targetPanel.alphaValue = 1.0
            targetPanel.setFrame(targetFrame, display: true)
            targetPanel.invalidateShadow()
            hasValidShadowCache = true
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
        stopWindowAnimation()
        presentationGeneration &+= 1
        let generation = presentationGeneration

        pendingResourceSamplingAfterOpen = false
        resourceMonitor.stopSampling()
        removeDismissMonitors()
        anchorButton?.highlight(false)
        anchorButton = nil
        isShown = false

        guard let panel else { return }
        panel.ignoresMouseEvents = true

        let shouldAnimateDismiss = !immediate
            && wasShown
            && !Self.isRunningTests
            && !NSWorkspace.shared.accessibilityDisplayShouldReduceMotion
            && panel.isVisible

        if shouldAnimateDismiss {
            let currentOffsetY = panel.frame.origin.y - currentSettledFrame.origin.y
            startWindowAnimation(
                on: panel,
                kind: .closing(
                    startOffsetY: currentOffsetY,
                    startAlpha: panel.alphaValue,
                    generation: generation
                )
            )
        } else {
            panel.orderOut(nil)
            panel.alphaValue = 1.0
        }
    }

    // MARK: - DisplayLink Window Animation

    private func startWindowAnimation(on panel: StatusBarPopoverPanel, kind: WindowAnimationKind) {
        stopWindowAnimation()
        activeAnimation = kind
        // 首帧回调时再锚定 t = 0，避免 orderFrontRegardless() 提交耗时吃掉前几帧造成跳帧卡顿。
        animationStartTimestamp = nil

        let proxy = DisplayLinkProxy { [weak self] link in
            self?.stepWindowAnimation(link)
        }
        let link = panel.displayLink(target: proxy, selector: #selector(DisplayLinkProxy.handleTick(_:)))
        link.add(to: .main, forMode: .common)
        displayLinkProxy = proxy
        displayLink = link
    }

    private func stopWindowAnimation() {
        displayLink?.invalidate()
        displayLink = nil
        displayLinkProxy = nil
        activeAnimation = nil
        animationStartTimestamp = nil
    }

    private func stepWindowAnimation(_ link: CADisplayLink) {
        guard let panel, let kind = activeAnimation else {
            stopWindowAnimation()
            return
        }

        let startTs: CFTimeInterval
        if let existing = animationStartTimestamp {
            startTs = existing
        } else {
            // 首帧给半帧起步（~6ms）避免静止多停留一帧，同时完整走完弹簧曲线。
            startTs = link.timestamp - 0.006
            animationStartTimestamp = startTs
        }

        let elapsed = max(0, link.timestamp - startTs)

        switch kind {
        case .opening(let startOffsetY, let startAlpha):
            let progress = StatusBarPopoverMotion.springProgress(elapsed: elapsed)
            let alphaProgress = StatusBarPopoverMotion.openAlpha(elapsed: elapsed)
            let currentOffsetY = startOffsetY * CGFloat(1.0 - progress)
            let currentAlpha = startAlpha + (1.0 - startAlpha) * alphaProgress

            panel.alphaValue = currentAlpha
            panel.setFrameOrigin(NSPoint(
                x: currentSettledFrame.origin.x,
                y: currentSettledFrame.origin.y + currentOffsetY
            ))

            if elapsed >= StatusBarPopoverMotion.openTotalDuration {
                panel.alphaValue = 1.0
                panel.setFrameOrigin(currentSettledFrame.origin)
                if needsShadowInvalidationOnOpenEnd {
                    needsShadowInvalidationOnOpenEnd = false
                    panel.invalidateShadow()
                    hasValidShadowCache = true
                }
                let shouldStartSampling = pendingResourceSamplingAfterOpen
                pendingResourceSamplingAfterOpen = false
                stopWindowAnimation()
                if shouldStartSampling {
                    startResourceMonitoringIfShown()
                }
            }

        case .closing(let startOffsetY, let startAlpha, let generation):
            guard !isShown, presentationGeneration == generation else {
                stopWindowAnimation()
                return
            }
            let progress = StatusBarPopoverMotion.closeProgress(elapsed: elapsed)
            let currentOffsetY = startOffsetY + (StatusBarPopoverMotion.closeEndOffsetY - startOffsetY) * CGFloat(progress)
            let currentAlpha = startAlpha * CGFloat(1.0 - progress)

            panel.alphaValue = currentAlpha
            panel.setFrameOrigin(NSPoint(
                x: currentSettledFrame.origin.x,
                y: currentSettledFrame.origin.y + currentOffsetY
            ))

            if elapsed >= StatusBarPopoverMotion.closeDuration {
                stopWindowAnimation()
                panel.orderOut(nil)
                panel.alphaValue = 1.0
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

    private func handleMeasuredHeightChange(_ newHeight: CGFloat) {
        guard newHeight > 0, abs(newHeight - measuredContentHeight) >= 0.5 else { return }
        measuredContentHeight = newHeight

        guard isShown, let panel else { return }
        let targetFrame = currentTargetFrame(contentHeight: newHeight)
        let previousSettled = currentSettledFrame
        currentSettledFrame = targetFrame

        guard abs(previousSettled.height - targetFrame.height) >= 0.5
            || abs(previousSettled.origin.y - targetFrame.origin.y) >= 0.5 else {
            return
        }

        // 若正在播入场微弹动画，保留当前弹性偏移并静默同步高度，把阴影重算推迟到落定帧避免中途掉帧。
        if case .opening = activeAnimation {
            let currentOffsetY = panel.frame.origin.y - previousSettled.origin.y
            var adjusted = targetFrame
            adjusted.origin.y += currentOffsetY
            panel.setFrame(adjusted, display: false)
            needsShadowInvalidationOnOpenEnd = true
            return
        }

        if Self.isRunningTests || NSWorkspace.shared.accessibilityDisplayShouldReduceMotion {
            panel.setFrame(targetFrame, display: true)
            panel.invalidateShadow()
        } else {
            NSAnimationContext.runAnimationGroup({ context in
                context.duration = 0.18
                context.timingFunction = CAMediaTimingFunction(name: .easeInEaseOut)
                panel.animator().setFrame(targetFrame, display: true)
            }, completionHandler: { [weak panel] in
                Task { @MainActor in
                    panel?.invalidateShadow()
                }
            })
        }
    }

    // MARK: - Panel Setup

    private func ensurePanel() -> StatusBarPopoverPanel {
        if let panel {
            return panel
        }

        let created = StatusBarPopoverPanel(
            contentRect: NSRect(x: 0, y: 0, width: StatusBarPopoverLayout.width, height: measuredContentHeight),
            styleMask: [.borderless, .nonactivatingPanel],
            backing: .buffered,
            defer: false
        )
        created.isOpaque = false
        created.backgroundColor = .clear
        created.hasShadow = true
        created.level = .popUpMenu
        created.appearance = NSAppearance(named: .darkAqua)
        created.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .transient, .ignoresCycle]
        created.animationBehavior = .none
        created.isReleasedWhenClosed = false
        created.isMovable = false
        created.onEscapePressed = { [weak self] in
            self?.close()
        }

        let host = StatusBarPopoverHostingView(rootView: makeRootContainer())
        if #available(macOS 13.0, *) {
            host.sizingOptions = []
        }
        host.wantsLayer = true
        host.layer?.backgroundColor = NSColor.clear.cgColor
        host.autoresizingMask = [.width, .height]
        host.frame = created.contentView?.bounds ?? NSRect(x: 0, y: 0, width: StatusBarPopoverLayout.width, height: measuredContentHeight)

        created.contentView = host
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
                    if self.lastAnchorButtonFrame.insetBy(dx: -8, dy: -4).contains(clickPoint) {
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
