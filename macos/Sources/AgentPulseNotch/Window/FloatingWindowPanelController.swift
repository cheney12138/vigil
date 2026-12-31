import AppKit
import ApplicationServices
import Carbon.HIToolbox
import Observation
import os
import SwiftUI

// ============================================================================
// DesktopOverlayController — shared lifecycle contract for Notch & FloatingBar
// ============================================================================

@MainActor
protocol DesktopOverlayController: AnyObject {
    func show()
    func hide()
    func reposition()
    func refreshWindowPreferences()
}

extension NotchPanelController: DesktopOverlayController {}

// ============================================================================
// FloatingWindowPanelController — independent WindowShade floating bar controller
//
// Design guarantees:
//   - Zero behavioral impact on NotchPanelController
//   - Native AppKit window shadow (hasShadow = true, no SwiftUI outer shadow margin)
//   - Zero focus stealing unless an expanded interaction/inline input needs keys
//   - Strict top-edge (maxY) anchoring & bottom push-up / restore on shade toggle
//   - 16pt magnetic edge snap + per-display fingerprint persistence
//   - Safe pure `Tab` switching only when pointer is inside the expanded window
// ============================================================================

@MainActor
final class FloatingWindowPanelController: DesktopOverlayController {

    private static let curtainCollapseSettleDelay: TimeInterval = 0.24
    private static let curtainExpandSettleDelay: TimeInterval = 0.42
    private static let snapAnimationDuration: TimeInterval = 0.12
    private static let magneticLatchAnimationDuration: TimeInterval = 0.15
    private static let sideStripAnimationDuration: TimeInterval = 0.17
    private static let sideStripHoverSlideOutDelay: TimeInterval = 0.14
    private static let sideStripAutoCollapseDelay: TimeInterval = 0.38
    private nonisolated static let hoverExpandedCushion: CGFloat = 14
    private static let hoverDecisiveExitDistance: CGFloat = 24
    private static let hoverEdgeCollapseDelay: TimeInterval = 0.12
    private static let postDragHoverSuppressCooldown: CFAbsoluteTime = 0.24
    private static let dynamicHeightAnimationDuration: TimeInterval = 0.26
    private static let dynamicHeightSettleDelay: TimeInterval = 0.30
    private static let deferredKeyWindowReleaseDelay: TimeInterval = 0.26
    private static let repositionAnimationDuration: TimeInterval = 0.18
    private static let fullscreenProbeMinInterval: CFAbsoluteTime = 2.0
    private nonisolated static let pointerCheckThrottleInterval: CFAbsoluteTime = 0.016
    private static let magneticCaptureHapticCooldown: CFAbsoluteTime = 0.12
    private static let magneticLatchHapticMinGap: CFAbsoluteTime = 0.09

    private static var isRunningUnderXCTest: Bool {
        let env = ProcessInfo.processInfo.environment
        return env["XCTestConfigurationFilePath"] != nil || NSClassFromString("XCTestCase") != nil
    }

    private let store: PulseStore
    private let userDefaults: UserDefaults
    private let panel: KeyablePanel
    private let shadeState = FloatingWindowShadeState(isShadedTarget: false)
    private let magneticCoilOverlay = MagneticCoilOverlayController()
    private var hostingView: FirstMouseHostingView<FloatingWindowShellView>!

    private var metrics: NotchMetrics
    private var isVisible = false
    private var isWatching = false
    private var isApplyingTransition = false
    private var isHiddenForFullscreen = false
    private var isUserDragging = false
    private let isUserDraggingAtomic = OSAllocatedUnfairLock(initialState: false)
    private var isShellHovered = false
    private var dockedEdge: FloatingDockEdge = .none
    private var isSideStripCollapsed = false
    private var sideStripSlideOutWorkItem: DispatchWorkItem?
    private var sideStripCollapseWorkItem: DispatchWorkItem?
    private var hoverExpandTask: Task<Void, Never>?
    private var hoverCollapseTask: Task<Void, Never>?
    private var suppressHoverExpandUntilExit = false
    private var dragHoverSuppressCooldownUntil: CFAbsoluteTime = 0
    private var gestureActivityObserverId: UUID?
    private var lastMagneticEvaluation: FloatingMagneticFieldEvaluation = .none
    private var lastLockedMagneticEdge: FloatingDockEdge = .none
    private var dragCachedScreens: [(frame: CGRect, visibleFrame: CGRect, dockableFrame: CGRect)] = []
    private var dragCachedAccentColor: Color = PulsePalette.sky
    private var lastMagneticHapticAt: CFAbsoluteTime = 0
    private var sideStripAnchorMidY: CGFloat?
    private var shadeTransitionGeneration: UInt64 = 0
    private var curtainStartFrame: CGRect?
    private var curtainTargetFrame: CGRect?
    private var curtainStartedAt: CFAbsoluteTime = 0
    private var curtainDuration: TimeInterval = 0
    private var dragCollapseLogicalRect: CGRect?
    private var dragCollapsePendingDropFrame: CGRect?
    private var dragCollapseStartedAt: CFAbsoluteTime = 0
    private var dragCollapseSettleWorkItem: DispatchWorkItem?
    private var heightMorphGeneration: UInt64 = 0
    private var heightMorphStartFrame: CGRect?
    private var heightMorphFinalFrame: CGRect?
    private var heightMorphStartedAt: CFAbsoluteTime = 0
    private var observedShaded = false
    private var observedInlineInputActive = false
    private var observedExpandedHeight: CGFloat = FloatingWindowGeometry.minExpandedHeight
    private var expandedSessionHeightFloor: CGFloat?
    private var dynamicHeightAnimationUntil: CFAbsoluteTime = 0
    private var deferredKeyWindowReleaseWorkItem: DispatchWorkItem?
    private var savedPrePushTopY: CGFloat?
    private var autoExpandedForApprovalFromShade = false
    private var isPointerInsidePanel = false
    private let lastPointerMoveEvaluationAt = OSAllocatedUnfairLock<CFAbsoluteTime>(initialState: 0)

    private var screenParametersObserver: NSObjectProtocol?
    private var windowKeyBecomeObserver: NSObjectProtocol?
    private var windowKeyResignObserver: NSObjectProtocol?
    private var globalMouseDownMonitor: Any?
    private var globalMouseMoveMonitor: Any?
    private var localMouseMoveMonitor: Any?
    private var localTabKeyMonitor: Any?
    private var expandedTabHotKey: ExpandedTabHotKeyBridge?

    private var fullscreenPoller: Timer?
    private var fullscreenProbeTask: Task<Void, Never>?
    private var fullscreenProbeGeneration: UInt64 = 0
    private var lastFullscreenProbeTime: CFAbsoluteTime = 0

    // MARK: - Pure Testable Helpers

    static func resolveWindowLevel(
        alwaysOnTop: Bool,
        hasMandatoryPendingInteraction: Bool,
        isInTopMenuBarZone: Bool = false
    ) -> NSWindow.Level {
        if isInTopMenuBarZone {
            return NSWindow.Level(rawValue: NSWindow.Level.statusBar.rawValue + 2)
        }
        if hasMandatoryPendingInteraction {
            return NSWindow.Level(rawValue: NSWindow.Level.statusBar.rawValue + 1)
        }
        return alwaysOnTop ? .floating : .normal
    }

    static func resolvedMagneticAccentColor(for snapshot: CollapsedStatusSnapshot) -> Color {
        if snapshot.isAlerting {
            return PulsePalette.coral
        }
        if snapshot.isWaitingUser {
            return PulsePalette.amber
        }
        if snapshot.isBusy {
            return PulsePalette.emerald
        }
        return PulsePalette.sky
    }

    /// 统一四边（顶/底/左/右）磁吸触觉反馈防抖与合并策略，避免侧边拼缝连震叠加或快甩顶边波形互相衰减。
    static func shouldPerformMagneticHaptic(
        now: CFAbsoluteTime,
        lastPerformedAt: CFAbsoluteTime,
        minInterval: CFAbsoluteTime
    ) -> Bool {
        guard lastPerformedAt > 0 else { return true }
        return (now - lastPerformedAt) >= minInterval
    }

    static func shouldAutoCollapseToSideStrip(
        isVisible: Bool,
        isShaded: Bool,
        dockedEdge: FloatingDockEdge,
        magneticSnapEnabled: Bool,
        isUserDragging: Bool,
        isHovered: Bool,
        hasAlivePendingInteraction: Bool,
        isAlerting: Bool,
        hasActiveCompletionPeek: Bool
    ) -> Bool {
        isVisible
            && isShaded
            && dockedEdge.isSideEdge
            && magneticSnapEnabled
            && !isUserDragging
            && !isHovered
            && !hasAlivePendingInteraction
            && !isAlerting
            && !hasActiveCompletionPeek
    }

    static func shouldTriggerSideStripHoverSlideOut(
        isVisible: Bool,
        isHiddenForFullscreen: Bool,
        isUserDragging: Bool,
        isShaded: Bool,
        dockedEdge: FloatingDockEdge,
        magneticSnapEnabled: Bool,
        isSideStripCollapsed: Bool,
        pressedMouseButtons: Int,
        isGestureSuppressed: Bool
    ) -> Bool {
        isVisible
            && !isHiddenForFullscreen
            && !isUserDragging
            && isShaded
            && dockedEdge.isSideEdge
            && magneticSnapEnabled
            && isSideStripCollapsed
            && pressedMouseButtons == 0
            && !isGestureSuppressed
    }

    /// 侧壁停靠场景下是否启用「12×88pt 磁条 ⇄ 580pt 抽屉」一段式无缝直展/直收形变（跳过 352×34pt 中间态停顿）。
    static func shouldUseDirectSideStripMorph(
        dockedEdge: FloatingDockEdge,
        magneticSnapEnabled: Bool,
        expandGesture: FloatingBarExpandGesture,
        isExpandingFromSideStrip: Bool,
        targetShaded: Bool,
        canAutoCollapseToSideStrip: Bool
    ) -> Bool {
        guard dockedEdge.isSideEdge, magneticSnapEnabled else { return false }
        if !targetShaded {
            return isExpandingFromSideStrip
        }
        return expandGesture == .hover && canAutoCollapseToSideStrip
    }

    /// 悬停模式展开态的宽容容差区：非贴壁侧向外留 14pt 缓冲防贴边滚动误收，贴壁侧贴紧物理边缘。
    static func expandedHoverRect(
        for panelFrame: CGRect,
        dockedEdge: FloatingDockEdge,
        cushion: CGFloat = hoverExpandedCushion
    ) -> CGRect {
        let minXPad: CGFloat = (dockedEdge == .left) ? 2 : cushion
        let maxXPad: CGFloat = (dockedEdge == .right) ? 2 : cushion
        let minYPad: CGFloat = (dockedEdge == .bottom) ? 2 : cushion
        let maxYPad: CGFloat = (dockedEdge == .top) ? 2 : cushion
        return CGRect(
            x: panelFrame.minX - minXPad,
            y: panelFrame.minY - minYPad,
            width: panelFrame.width + minXPad + maxXPad,
            height: panelFrame.height + minYPad + maxYPad
        )
    }

    /// 展开态内容骤缩（例如切到较矮标签、提交评论收起警告条或折叠卡片）时的悬停包络框：
    /// - 常规顶边锚定：锁定顶边 `maxY`，在宽限期内将底边延续至旧高度；
    /// - 底边贴附 / 底边向上顶升态（`anchorBottom == true`）：锁定底边 `minY`，在宽限期内将顶边向上延续至旧高度，
    ///   避免从高标签切到矮标签时顶栏下移把停在标签栏上的光标甩出触发误收起。
    nonisolated static func effectiveHoverPanelFrame(
        actualFrame: CGRect,
        resolvedExpandedHeight: CGFloat,
        anchorBottom: Bool = false
    ) -> CGRect {
        let effectiveHeight = max(actualFrame.height, resolvedExpandedHeight)
        guard effectiveHeight > actualFrame.height + 0.5 else { return actualFrame }
        let originY = anchorBottom
            ? actualFrame.minY
            : (actualFrame.maxY - effectiveHeight)
        return CGRect(
            x: actualFrame.minX,
            y: originY,
            width: actualFrame.width,
            height: effectiveHeight
        )
    }

    /// 正在播放卷帘过渡、动态调高或刚退出内联输入时，延后 `orderOut + orderFrontRegardless` 归还键盘焦点，
    /// 避免在动画第 0 帧撕裂 WindowServer 合成表面造成两段式跳帧。
    nonisolated static func shouldDeferKeyWindowRelease(
        isTransitioningShade: Bool,
        isDynamicHeightAnimating: Bool,
        wasInlineInputActive: Bool
    ) -> Bool {
        isTransitioningShade || isDynamicHeightAnimating || wasInlineInputActive
    }

    /// 方案 C — 底置锚定（底边吸附或底缘顶升）时，在同一次展开会话内启用高度棘轮：
    /// 切到更高 Tab 时平滑增高并抬升棘轮下限，切到更矮 Tab 时维持当前展开高度，
    /// 保持顶部 Tab 栏在光标下纹丝不动；收起/隐藏/起拖后重置下限。
    nonisolated static func effectiveExpandedHeightForSession(
        desiredHeight: CGFloat,
        sessionHeightFloor: CGFloat?,
        isBottomAnchored: Bool
    ) -> (resolvedHeight: CGFloat, nextSessionFloor: CGFloat?) {
        let clamped = FloatingWindowGeometry.clampedExpandedHeight(desiredHeight)
        guard isBottomAnchored else {
            return (clamped, nil)
        }
        let nextFloor = max(clamped, sessionHeightFloor ?? clamped)
        return (nextFloor, nextFloor)
    }

    struct DragCollapsePlan: Equatable {
        let barFrame: CGRect
        let canvasFrame: CGRect
        let logicalBarRectInWindow: CGRect
        let curtainBarLocalRect: CGRect
        let curtainExpandedLocalRect: CGRect
    }

    nonisolated static func dragCollapsePlan(
        expandedFrame: CGRect,
        cursorLocation: CGPoint,
        dockBounds: CGRect
    ) -> DragCollapsePlan {
        let barFrame = FloatingWindowGeometry.dragCollapsedBarFrame(
            around: cursorLocation,
            in: dockBounds
        )
        let canvasFrame = expandedFrame.union(barFrame)
        let logicalBarRectInWindow = CGRect(
            x: barFrame.minX - canvasFrame.minX,
            y: barFrame.minY - canvasFrame.minY,
            width: barFrame.width,
            height: barFrame.height
        )
        return DragCollapsePlan(
            barFrame: barFrame,
            canvasFrame: canvasFrame,
            logicalBarRectInWindow: logicalBarRectInWindow,
            curtainBarLocalRect: FloatingWindowGeometry.localCurtainRect(barFrame, in: canvasFrame),
            curtainExpandedLocalRect: FloatingWindowGeometry.localCurtainRect(expandedFrame, in: canvasFrame)
        )
    }

    nonisolated static func liveBarFrame(
        panelFrame: CGRect,
        logicalBarRectInWindow: CGRect?
    ) -> CGRect {
        guard let logical = logicalBarRectInWindow else { return panelFrame }
        return CGRect(
            x: panelFrame.minX + logical.minX,
            y: panelFrame.minY + logical.minY,
            width: logical.width,
            height: logical.height
        )
    }

    nonisolated static func targetCanvasFrame(
        forBarFrame barFrame: CGRect,
        canvasSize: CGSize,
        logicalBarRectInWindow: CGRect
    ) -> CGRect {
        CGRect(
            x: barFrame.minX - logicalBarRectInWindow.minX,
            y: barFrame.minY - logicalBarRectInWindow.minY,
            width: canvasSize.width,
            height: canvasSize.height
        )
    }

    private var isBottomAnchoredExpanded: Bool {
        dockedEdge == .bottom || savedPrePushTopY != nil
    }

    /// 展开态连续快速切换标签打断上一段 GPU 高度形变时，按缓出曲线估算当前视觉 frame 作为新段起点，避免跳帧。
    nonisolated static func interpolatedMorphFrame(
        from start: CGRect,
        to target: CGRect,
        elapsed: CFAbsoluteTime,
        duration: TimeInterval
    ) -> CGRect {
        guard duration > 0 else { return target }
        let u = min(1.0, max(0.0, elapsed / duration))
        let eased = CGFloat(1.0 - pow(1.0 - u, 3.0))
        return CGRect(
            x: start.minX + (target.minX - start.minX) * eased,
            y: start.minY + (target.minY - start.minY) * eased,
            width: start.width + (target.width - start.width) * eased,
            height: start.height + (target.height - start.height) * eased
        )
    }

    static func shouldScheduleHoverExpand(
        isVisible: Bool,
        isHiddenForFullscreen: Bool,
        isUserDragging: Bool,
        isShaded: Bool,
        isTransitioning: Bool,
        expandGesture: FloatingBarExpandGesture,
        suppressUntilExit: Bool,
        pressedMouseButtons: Int,
        isGestureSuppressed: Bool,
        pointerInsideCollapsed: Bool
    ) -> Bool {
        isVisible
            && !isHiddenForFullscreen
            && !isUserDragging
            && isShaded
            && !isTransitioning
            && expandGesture == .hover
            && !suppressUntilExit
            && pressedMouseButtons == 0
            && !isGestureSuppressed
            && pointerInsideCollapsed
    }

    static func shouldCollapseOnDragStart(
        isShaded: Bool,
        isTransitioning: Bool,
        hasMandatoryPendingInteraction: Bool,
        isInlineInputActive: Bool
    ) -> Bool {
        !hasMandatoryPendingInteraction && !isInlineInputActive && (!isShaded || isTransitioning)
    }

    static func shouldSuppressHoverExpandAfterDrag(
        isShaded: Bool,
        expandGesture: FloatingBarExpandGesture
    ) -> Bool {
        isShaded && expandGesture == .hover
    }

    static func shouldClearHoverSuppressOnExit(
        now: CFAbsoluteTime,
        cooldownUntil: CFAbsoluteTime
    ) -> Bool {
        now >= cooldownUntil
    }

    static func shouldCollapseOnHoverExit(
        isVisible: Bool,
        isHiddenForFullscreen: Bool,
        isShaded: Bool,
        isTransitioning: Bool,
        expandGesture: FloatingBarExpandGesture,
        shouldHoldExpanded: Bool,
        pointerInsideHoverRect: Bool
    ) -> Bool {
        isVisible
            && !isHiddenForFullscreen
            && !isShaded
            && !isTransitioning
            && expandGesture == .hover
            && !shouldHoldExpanded
            && !pointerInsideHoverRect
    }

    static func shouldFoldOnExternalClick(
        isVisible: Bool,
        isShaded: Bool,
        autoShadeOnClickOutside: Bool,
        shouldHoldExpanded: Bool,
        clickPoint: CGPoint,
        panelFrame: CGRect
    ) -> Bool {
        guard isVisible,
              !isShaded,
              autoShadeOnClickOutside,
              !shouldHoldExpanded,
              !panelFrame.contains(clickPoint) else {
            return false
        }
        return true
    }

    // MARK: - Init

    init(store: PulseStore, userDefaults: UserDefaults = .standard) {
        self.store = store
        self.userDefaults = userDefaults

        let initialScreen = Self.preferredScreen()
        self.metrics = NotchGeometry.metrics(for: initialScreen)
        let initialSize = CGSize(
            width: FloatingWindowGeometry.expandedWidth,
            height: FloatingWindowGeometry.clampedExpandedHeight(store.desiredExpandedHeight)
        )
        let initialFrame: NSRect
        if let visibleFrame = initialScreen?.visibleFrame {
            initialFrame = FloatingWindowGeometry.defaultFrame(size: initialSize, in: visibleFrame)
        } else {
            initialFrame = NSRect(origin: CGPoint(x: 200, y: 400), size: initialSize)
        }

        let panel = KeyablePanel(
            contentRect: initialFrame,
            styleMask: [.borderless, .nonactivatingPanel],
            backing: .buffered,
            defer: false
        )
        panel.isOpaque = false
        panel.backgroundColor = .clear
        panel.appearance = NSAppearance(named: .darkAqua)
        panel.hasShadow = true
        panel.animationBehavior = .none
        panel.isMovableByWindowBackground = false
        panel.hidesOnDeactivate = false
        panel.becomesKeyOnlyIfNeeded = true
        panel.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .stationary, .ignoresCycle]
        panel.level = Self.resolveWindowLevel(
            alwaysOnTop: store.floatingWindowAlwaysOnTop,
            hasMandatoryPendingInteraction: store.pendingInteractions.contains(where: { !$0.isExpired() })
        )
        self.panel = panel

        let hosting = FirstMouseHostingView(
            rootView: FloatingWindowShellView(
                store: store,
                metrics: self.metrics,
                shadeState: self.shadeState,
                onToggleShade: {},
                onExpandFromBar: {},
                onCollapseToBar: {},
                onPressStarted: nil,
                onDragStarted: nil,
                onDragMoved: nil,
                onDragEnded: {},
                onSideStripHoverChanged: { _ in },
                dragLogicalRectProvider: nil
            )
        )
        hosting.interactiveSizeProvider = nil
        hosting.sizingOptions = []
        hosting.autoresizingMask = [.width, .height]
        hosting.wantsLayer = true
        hosting.layer?.cornerRadius = 0
        hosting.layer?.masksToBounds = false
        hosting.frame = NSRect(origin: .zero, size: initialFrame.size)
        self.hostingView = hosting

        panel.contentView = hosting
        panel.contentView?.wantsLayer = true
        panel.contentView?.layer?.cornerRadius = 0
        panel.contentView?.layer?.masksToBounds = false

        refreshRootView()
    }

    // MARK: - DesktopOverlayController

    func show() {
        let targetScreen = Self.preferredScreen()
        metrics = NotchGeometry.metrics(for: targetScreen)
        refreshRootView()

        let savedFrames = FloatingWindowGeometry.loadSavedFrames(from: userDefaults)
        let screenFingerprint = targetScreen.map(FloatingWindowGeometry.displayFingerprint(for:))
        let matchedRecord = screenFingerprint.flatMap { savedFrames[$0] }

        let targetShaded = matchedRecord?.isShaded ?? false
        let restoredDockEdge: FloatingDockEdge = store.floatingWindowMagneticSnapEnabled
            ? (matchedRecord?.dockEdge ?? .none)
            : .none
        let targetSize = Self.targetSize(
            isShaded: targetShaded,
            desiredExpandedHeight: store.desiredExpandedHeight
        )

        cancelHoverTasks()
        suppressHoverExpandUntilExit = false
        dragHoverSuppressCooldownUntil = 0
        cancelSideStripSlideOut()
        cancelSideStripCollapse()
        magneticCoilOverlay.hideImmediately()
        dockedEdge = restoredDockEdge
        isSideStripCollapsed = false
        isShellHovered = false
        lastMagneticEvaluation = .none
        lastLockedMagneticEdge = .none
        sideStripAnchorMidY = nil

        let targetFrame: CGRect
        if let targetScreen {
            let visibleFrame = targetScreen.visibleFrame
            let dockBounds = FloatingWindowGeometry.dockableBounds(for: targetScreen)
            let baseFrame: CGRect
            if let record = matchedRecord {
                let restoreBounds = (restoredDockEdge == .top) ? dockBounds : visibleFrame
                let rawFrame = FloatingWindowGeometry.frameFromSavedRecord(
                    record,
                    size: targetSize,
                    in: restoreBounds
                )
                baseFrame = restoredDockEdge.isDocked
                    ? FloatingWindowGeometry.dockedFrame(for: rawFrame, edge: restoredDockEdge, in: dockBounds)
                    : rawFrame
            } else {
                baseFrame = FloatingWindowGeometry.defaultFrame(
                    size: targetSize,
                    in: visibleFrame
                )
            }

            let startAsSideStrip = Self.shouldAutoCollapseToSideStrip(
                isVisible: true,
                isShaded: targetShaded,
                dockedEdge: restoredDockEdge,
                magneticSnapEnabled: store.floatingWindowMagneticSnapEnabled,
                isUserDragging: false,
                isHovered: false,
                hasAlivePendingInteraction: hasAlivePendingInteraction,
                isAlerting: isAlertingStatus,
                hasActiveCompletionPeek: hasActiveCompletionPeek
            )
            if startAsSideStrip {
                isSideStripCollapsed = true
                sideStripAnchorMidY = baseFrame.midY
                targetFrame = FloatingWindowGeometry.sideEdgeStripFrame(
                    anchorMidY: baseFrame.midY,
                    edge: restoredDockEdge,
                    in: visibleFrame
                )
            } else {
                targetFrame = baseFrame
            }
        } else {
            targetFrame = NSRect(origin: panel.frame.origin, size: targetSize)
        }

        isApplyingTransition = true
        store.isFloatingWindowShaded = targetShaded
        store.isExpanded = !targetShaded
        store.visualExpanded = !targetShaded
        store.isAnimatingExpansion = false
        observedShaded = targetShaded
        observedInlineInputActive = store.isInlineInputActive
        observedExpandedHeight = FloatingWindowGeometry.clampedExpandedHeight(store.desiredExpandedHeight)
        dynamicHeightAnimationUntil = 0
        cancelDragCollapseTransition(snapToLiveBarFrame: false)
        curtainStartFrame = nil
        curtainTargetFrame = nil
        curtainStartedAt = 0
        curtainDuration = 0
        cancelHeightMorph(snapToVisibleFrame: false)
        cancelDeferredKeyWindowRelease()
        savedPrePushTopY = nil
        expandedSessionHeightFloor = (!targetShaded && isBottomAnchoredExpanded) ? observedExpandedHeight : nil
        autoExpandedForApprovalFromShade = false
        isHiddenForFullscreen = false
        setUserDragging(false)
        shadeTransitionGeneration &+= 1
        shadeState.isShadedTarget = targetShaded
        shadeState.isTransitioning = false
        shadeState.curtainProgress = targetShaded ? 0 : 1
        shadeState.dockedEdge = dockedEdge
        shadeState.isSideStripCollapsed = isSideStripCollapsed
        shadeState.isSideStripCurtain = false
        shadeState.magneticPreviewEdge = .none
        shadeState.magneticPreviewIntensity = 0
        shadeState.magneticPreviewLocked = false
        if dockedEdge.isSideEdge {
            shadeState.horizontalAnchor = (dockedEdge == .right) ? .trailing : .leading
        }
        panel.hasShadow = true
        isApplyingTransition = false

        isVisible = true
        shadeState.isPanelVisible = true
        syncLayerCornerRadius(isShaded: targetShaded)
        applyPanelFrame(targetFrame, animated: false, duration: 0)
        syncWindowLevel()
        syncKeyWindowEligibility()
        panel.orderFrontRegardless()
        panel.invalidateShadow()

        updatePointerInsideState(at: NSEvent.mouseLocation)
        startObservation()
        installScreenParametersObserver()
        installWindowKeyObservers()
        installGlobalMouseDownMonitor()
        installPointerMoveMonitors()
        startGestureSuppression()
        syncFullscreenPollerState()
        syncFullscreenVisibility(force: true)
        syncTabSwitchHotKey()
    }

    func hide() {
        isVisible = false
        isWatching = false
        isPointerInsidePanel = false
        isShellHovered = false
        isHiddenForFullscreen = false
        setUserDragging(false)
        dockedEdge = .none
        isSideStripCollapsed = false
        sideStripAnchorMidY = nil
        lastMagneticEvaluation = .none
        lastLockedMagneticEdge = .none
        cancelHoverTasks()
        suppressHoverExpandUntilExit = false
        dragHoverSuppressCooldownUntil = 0
        cancelSideStripSlideOut()
        cancelSideStripCollapse()
        cancelDeferredKeyWindowRelease()
        observedInlineInputActive = false
        dynamicHeightAnimationUntil = 0
        cancelDragCollapseTransition(snapToLiveBarFrame: false)
        curtainStartFrame = nil
        curtainTargetFrame = nil
        curtainStartedAt = 0
        curtainDuration = 0
        expandedSessionHeightFloor = nil
        cancelHeightMorph(snapToVisibleFrame: false)
        magneticCoilOverlay.hideImmediately()
        store.isAnimatingExpansion = false
        savedPrePushTopY = nil
        autoExpandedForApprovalFromShade = false
        shadeTransitionGeneration &+= 1
        shadeState.isPanelVisible = false
        shadeState.isTransitioning = false
        shadeState.isShadedTarget = store.isFloatingWindowShaded
        shadeState.curtainProgress = store.isFloatingWindowShaded ? 0 : 1
        shadeState.dockedEdge = .none
        shadeState.isSideStripCollapsed = false
        shadeState.isSideStripCurtain = false
        shadeState.magneticPreviewEdge = .none
        shadeState.magneticPreviewIntensity = 0
        shadeState.magneticPreviewLocked = false
        panel.hasShadow = true

        fullscreenPoller?.invalidate()
        fullscreenPoller = nil
        fullscreenProbeTask?.cancel()
        fullscreenProbeTask = nil
        fullscreenProbeGeneration &+= 1

        removeScreenParametersObserver()
        removeWindowKeyObservers()
        removeGlobalMouseDownMonitor()
        removePointerMoveMonitors()
        stopGestureSuppression()
        teardownTabSwitchHotKey()

        panel.allowsKeyWindow = false
        if panel.isKeyWindow {
            panel.makeFirstResponder(nil)
        }
        panel.orderOut(nil)
    }

    func reposition() {
        FloatingWindowGeometry.clearSavedFrames(in: userDefaults)
        cancelHoverTasks()
        suppressHoverExpandUntilExit = false
        dragHoverSuppressCooldownUntil = 0
        cancelSideStripSlideOut()
        cancelSideStripCollapse()
        cancelDeferredKeyWindowRelease()
        dynamicHeightAnimationUntil = 0
        cancelDragCollapseTransition(snapToLiveBarFrame: false)
        curtainStartFrame = nil
        curtainTargetFrame = nil
        curtainStartedAt = 0
        curtainDuration = 0
        expandedSessionHeightFloor = nil
        cancelHeightMorph(snapToVisibleFrame: false)
        magneticCoilOverlay.hideImmediately()
        store.isAnimatingExpansion = false
        dockedEdge = .none
        isSideStripCollapsed = false
        sideStripAnchorMidY = nil
        lastMagneticEvaluation = .none
        lastLockedMagneticEdge = .none
        shadeTransitionGeneration &+= 1
        shadeState.isTransitioning = false
        shadeState.curtainProgress = store.isFloatingWindowShaded ? 0 : 1
        shadeState.dockedEdge = .none
        shadeState.isSideStripCollapsed = false
        shadeState.isSideStripCurtain = false
        shadeState.magneticPreviewEdge = .none
        shadeState.magneticPreviewIntensity = 0
        shadeState.magneticPreviewLocked = false
        panel.hasShadow = true
        savedPrePushTopY = nil
        autoExpandedForApprovalFromShade = false

        let targetScreen = Self.preferredScreen()
        metrics = NotchGeometry.metrics(for: targetScreen)
        refreshRootView()

        let isShaded = store.isFloatingWindowShaded
        let targetSize = Self.targetSize(
            isShaded: isShaded,
            desiredExpandedHeight: store.desiredExpandedHeight
        )
        let targetFrame: CGRect
        if let visibleFrame = targetScreen?.visibleFrame {
            targetFrame = FloatingWindowGeometry.defaultFrame(size: targetSize, in: visibleFrame)
        } else {
            targetFrame = NSRect(origin: panel.frame.origin, size: targetSize)
        }

        syncLayerCornerRadius(isShaded: isShaded)
        syncWindowLevel(isInTopMenuBarZoneOverride: false)
        applyPanelFrame(targetFrame, animated: true, duration: Self.repositionAnimationDuration)
        panel.invalidateShadow()

        if let targetScreen {
            saveCurrentFrameRecord(
                frame: targetFrame,
                topY: targetFrame.maxY,
                isShaded: isShaded,
                dockEdge: .none,
                on: targetScreen
            )
        }
        if isVisible && !isHiddenForFullscreen {
            panel.orderFrontRegardless()
        }
        syncTabSwitchHotKey()
    }

    func refreshWindowPreferences() {
        syncWindowLevel()
        syncFullscreenPollerState()
        syncFullscreenVisibility(force: true)
        syncKeyWindowEligibility()
        syncTabSwitchHotKey()
    }

    // MARK: - Shade / Expand State Machine

    func toggleShade() {
        let nextShaded = !store.isFloatingWindowShaded
        setShaded(nextShaded, animated: true, fromAutoApproval: false, fromManualAction: true)
    }

    func setShaded(
        _ nextShaded: Bool,
        animated: Bool,
        fromAutoApproval: Bool = false,
        fromManualAction: Bool = false
    ) {
        if nextShaded == store.isFloatingWindowShaded && observedShaded == nextShaded {
            if store.isExpanded != !nextShaded {
                store.isExpanded = !nextShaded
            }
            if store.visualExpanded != !nextShaded {
                store.visualExpanded = !nextShaded
            }
            return
        }

        if fromAutoApproval && !nextShaded {
            autoExpandedForApprovalFromShade = true
        } else {
            autoExpandedForApprovalFromShade = false
        }

        if fromManualAction && nextShaded && store.floatingBarExpandGesture == .hover {
            if !Self.isRunningUnderXCTest && panel.frame.contains(NSEvent.mouseLocation) {
                suppressHoverExpandUntilExit = true
            }
        } else if !nextShaded {
            suppressHoverExpandUntilExit = false
            dragHoverSuppressCooldownUntil = 0
        }

        cancelHoverTasks()
        cancelSideStripSlideOut()
        cancelSideStripCollapse()
        cancelDragCollapseTransition(snapToLiveBarFrame: true)
        cancelHeightMorph(snapToVisibleFrame: true)
        expandedSessionHeightFloor = nil
        if nextShaded {
            store.clearExpandedHeightShrinkHold()
        }

        let targetSize = Self.targetSize(
            isShaded: nextShaded,
            desiredExpandedHeight: store.desiredExpandedHeight
        )
        let targetScreen = Self.screen(containing: panel.frame) ?? Self.preferredScreen()
        let visibleFrame: CGRect
        if let targetScreen {
            visibleFrame = (dockedEdge == .top)
                ? FloatingWindowGeometry.dockableBounds(for: targetScreen)
                : targetScreen.visibleFrame
        } else {
            visibleFrame = panel.frame
        }

        let directSideStripExpand = Self.shouldUseDirectSideStripMorph(
            dockedEdge: dockedEdge,
            magneticSnapEnabled: store.floatingWindowMagneticSnapEnabled,
            expandGesture: store.floatingBarExpandGesture,
            isExpandingFromSideStrip: isSideStripCollapsed,
            targetShaded: nextShaded,
            canAutoCollapseToSideStrip: false
        )
        let canAutoCollapseSide = nextShaded && Self.shouldAutoCollapseToSideStrip(
            isVisible: isVisible,
            isShaded: true,
            dockedEdge: dockedEdge,
            magneticSnapEnabled: store.floatingWindowMagneticSnapEnabled,
            isUserDragging: isUserDragging,
            isHovered: false,
            hasAlivePendingInteraction: hasAlivePendingInteraction,
            isAlerting: isAlertingStatus,
            hasActiveCompletionPeek: hasActiveCompletionPeek
        )
        let directSideStripCollapse = Self.shouldUseDirectSideStripMorph(
            dockedEdge: dockedEdge,
            magneticSnapEnabled: store.floatingWindowMagneticSnapEnabled,
            expandGesture: store.floatingBarExpandGesture,
            isExpandingFromSideStrip: false,
            targetShaded: nextShaded,
            canAutoCollapseToSideStrip: canAutoCollapseSide
        )
        let isSideStripMorph = directSideStripExpand || directSideStripCollapse

        let transitionCurrentFrame: CGRect
        let resolvedSideAnchorMidY: CGFloat?
        if directSideStripExpand {
            let anchorMidY = sideStripAnchorMidY ?? panel.frame.midY
            sideStripAnchorMidY = anchorMidY
            resolvedSideAnchorMidY = anchorMidY
            isSideStripCollapsed = false
            shadeState.isSideStripCollapsed = false
            transitionCurrentFrame = panel.frame
        } else if isSideStripCollapsed {
            let restoredEdge = dockedEdge
            isSideStripCollapsed = false
            shadeState.isSideStripCollapsed = false
            resolvedSideAnchorMidY = sideStripAnchorMidY ?? panel.frame.midY
            if !nextShaded && restoredEdge.isSideEdge {
                transitionCurrentFrame = FloatingWindowGeometry.sideEdgeSlideOutBarFrame(
                    fromStripFrame: panel.frame,
                    edge: restoredEdge,
                    in: visibleFrame
                )
            } else {
                transitionCurrentFrame = panel.frame
            }
        } else {
            resolvedSideAnchorMidY = dockedEdge.isSideEdge ? (sideStripAnchorMidY ?? panel.frame.midY) : nil
            transitionCurrentFrame = panel.frame
        }

        let prePushBaselineTopY = savedPrePushTopY
        let transition: FloatingWindowTransitionResult
        if directSideStripExpand, let anchorMidY = resolvedSideAnchorMidY {
            let expandedFrame = FloatingWindowGeometry.sideEdgeExpandedFrame(
                anchorMidY: anchorMidY,
                targetSize: targetSize,
                edge: dockedEdge,
                in: visibleFrame
            )
            transition = FloatingWindowTransitionResult(frame: expandedFrame, pushedUpFromTopY: nil)
        } else if directSideStripCollapse, let anchorMidY = resolvedSideAnchorMidY {
            sideStripAnchorMidY = anchorMidY
            let stripFrame = FloatingWindowGeometry.sideEdgeStripFrame(
                anchorMidY: anchorMidY,
                edge: dockedEdge,
                in: visibleFrame
            )
            isSideStripCollapsed = true
            shadeState.isSideStripCollapsed = true
            transition = FloatingWindowTransitionResult(frame: stripFrame, pushedUpFromTopY: nil)
        } else {
            transition = FloatingWindowGeometry.computeTransitionFrame(
                current: transitionCurrentFrame,
                targetSize: targetSize,
                visibleFrame: visibleFrame,
                isShadingToBar: nextShaded,
                savedPrePushTopY: prePushBaselineTopY,
                dockEdge: dockedEdge
            )
        }
        savedPrePushTopY = transition.pushedUpFromTopY

        let horizontalAnchor: HorizontalAlignment
        switch dockedEdge {
        case .left:
            horizontalAnchor = .leading
        case .right:
            horizontalAnchor = .trailing
        case .none, .top, .bottom:
            horizontalAnchor = (transitionCurrentFrame.midX > visibleFrame.midX)
                ? .trailing
                : .leading
        }
        shadeState.horizontalAnchor = horizontalAnchor
        shadeState.dockedEdge = dockedEdge
        shadeTransitionGeneration &+= 1
        let gen = shadeTransitionGeneration

        let shouldAnimate = animated
            && !Self.isRunningUnderXCTest
            && !NSWorkspace.shared.accessibilityDisplayShouldReduceMotion

        isApplyingTransition = true
        store.isFloatingWindowShaded = nextShaded
        store.isExpanded = !nextShaded
        store.visualExpanded = !nextShaded
        observedShaded = nextShaded
        observedExpandedHeight = FloatingWindowGeometry.clampedExpandedHeight(store.desiredExpandedHeight)
        isApplyingTransition = false

        syncLayerCornerRadius(isShaded: nextShaded)

        if shouldAnimate {
            let currentFrame = transitionCurrentFrame
            var finalTargetFrame = transition.frame
            let initialCanvasFrame = currentFrame.union(finalTargetFrame)

            shadeState.curtainBarLocalRect = FloatingWindowGeometry.localCurtainRect(
                nextShaded ? finalTargetFrame : currentFrame,
                in: initialCanvasFrame
            )
            shadeState.curtainExpandedLocalRect = FloatingWindowGeometry.localCurtainRect(
                nextShaded ? currentFrame : finalTargetFrame,
                in: initialCanvasFrame
            )
            shadeState.isCollapsingCurtain = nextShaded
            shadeState.isSideStripCurtain = isSideStripMorph

            store.isAnimatingExpansion = true
            panel.hasShadow = false
            curtainStartFrame = currentFrame
            curtainTargetFrame = finalTargetFrame
            curtainStartedAt = CFAbsoluteTimeGetCurrent()
            curtainDuration = nextShaded ? Self.curtainCollapseSettleDelay : Self.curtainExpandSettleDelay

            CATransaction.begin()
            CATransaction.setDisableActions(true)
            var initTx = Transaction()
            initTx.disablesAnimations = true
            withTransaction(initTx) {
                shadeState.curtainProgress = nextShaded ? 1 : 0
                shadeState.isTransitioning = true
                shadeState.isShadedTarget = nextShaded
            }
            if panel.frame != initialCanvasFrame {
                panel.setFrame(initialCanvasFrame, display: false)
            }
            // 展开首帧在不可见的静默条/侧壁磁条背后强制完成一次布局测高，确保拿到真实内容高度后再启动弹簧，
            // 彻底杜绝「先按旧高度横向拓宽 → 测完高度再二次下拉」的两段式视觉割裂。
            if !nextShaded {
                hostingView.layoutSubtreeIfNeeded()
            }
            CATransaction.commit()

            let launchDelay: TimeInterval = nextShaded ? 0.004 : 0.024
            DispatchQueue.main.asyncAfter(deadline: .now() + launchDelay) { [weak self] in
                MainActor.assumeIsolated {
                    guard let self, self.shadeTransitionGeneration == gen else { return }

                    if !nextShaded {
                        let freshHeight = FloatingWindowGeometry.clampedExpandedHeight(self.store.desiredExpandedHeight)
                        if abs(freshHeight - self.observedExpandedHeight) > 0.5 {
                            self.observedExpandedHeight = freshHeight
                            let freshTargetSize = CGSize(
                                width: FloatingWindowGeometry.expandedWidth,
                                height: freshHeight
                            )
                            if directSideStripExpand, let anchorMidY = resolvedSideAnchorMidY {
                                self.savedPrePushTopY = nil
                                finalTargetFrame = FloatingWindowGeometry.sideEdgeExpandedFrame(
                                    anchorMidY: anchorMidY,
                                    targetSize: freshTargetSize,
                                    edge: self.dockedEdge,
                                    in: visibleFrame
                                )
                            } else {
                                let freshTransition = FloatingWindowGeometry.computeTransitionFrame(
                                    current: currentFrame,
                                    targetSize: freshTargetSize,
                                    visibleFrame: visibleFrame,
                                    isShadingToBar: false,
                                    savedPrePushTopY: prePushBaselineTopY,
                                    dockEdge: self.dockedEdge
                                )
                                self.savedPrePushTopY = freshTransition.pushedUpFromTopY
                                finalTargetFrame = freshTransition.frame
                            }
                            let freshCanvasFrame = currentFrame.union(finalTargetFrame)
                            self.curtainTargetFrame = finalTargetFrame
                            self.curtainStartedAt = CFAbsoluteTimeGetCurrent()
                            if self.panel.frame != freshCanvasFrame {
                                self.panel.setFrame(freshCanvasFrame, display: false)
                            }
                            var recalcTx = Transaction()
                            recalcTx.disablesAnimations = true
                            withTransaction(recalcTx) {
                                self.shadeState.curtainBarLocalRect = FloatingWindowGeometry.localCurtainRect(
                                    currentFrame,
                                    in: freshCanvasFrame
                                )
                                self.shadeState.curtainExpandedLocalRect = FloatingWindowGeometry.localCurtainRect(
                                    finalTargetFrame,
                                    in: freshCanvasFrame
                                )
                            }
                        }
                    }

                    if nextShaded {
                        withAnimation(NotchMotion.panelCollapse) {
                            self.shadeState.curtainProgress = 0
                        }
                    } else {
                        withAnimation(NotchMotion.panelExpand) {
                            self.shadeState.curtainProgress = 1
                        }
                    }

                    let settleDelay = nextShaded
                        ? Self.curtainCollapseSettleDelay
                        : Self.curtainExpandSettleDelay
                    DispatchQueue.main.asyncAfter(deadline: .now() + settleDelay) { [weak self] in
                        MainActor.assumeIsolated {
                            guard let self, self.shadeTransitionGeneration == gen else { return }
                            var settledFrame = finalTargetFrame
                            if !nextShaded {
                                let settledHeight = FloatingWindowGeometry.clampedExpandedHeight(self.store.desiredExpandedHeight)
                                if abs(settledHeight - self.observedExpandedHeight) > 0.5 {
                                    self.observedExpandedHeight = settledHeight
                                    let settledTargetSize = CGSize(
                                        width: FloatingWindowGeometry.expandedWidth,
                                        height: settledHeight
                                    )
                                    if directSideStripExpand, let anchorMidY = resolvedSideAnchorMidY {
                                        self.savedPrePushTopY = nil
                                        settledFrame = FloatingWindowGeometry.sideEdgeExpandedFrame(
                                            anchorMidY: anchorMidY,
                                            targetSize: settledTargetSize,
                                            edge: self.dockedEdge,
                                            in: visibleFrame
                                        )
                                    } else {
                                        let adjusted = FloatingWindowGeometry.computeTransitionFrame(
                                            current: currentFrame,
                                            targetSize: settledTargetSize,
                                            visibleFrame: visibleFrame,
                                            isShadingToBar: false,
                                            savedPrePushTopY: prePushBaselineTopY,
                                            dockEdge: self.dockedEdge
                                        )
                                        self.savedPrePushTopY = adjusted.pushedUpFromTopY
                                        settledFrame = adjusted.frame
                                    }
                                }
                            }
                            var settleTx = Transaction()
                            settleTx.disablesAnimations = true
                            withTransaction(settleTx) {
                                self.shadeState.isTransitioning = false
                                self.shadeState.isSideStripCurtain = false
                                self.shadeState.curtainProgress = nextShaded ? 0 : 1
                            }
                            if self.panel.frame != settledFrame {
                                self.panel.setFrame(settledFrame, display: true)
                            }
                            self.panel.hasShadow = true
                            self.panel.invalidateShadow()
                            self.store.isAnimatingExpansion = false
                            self.curtainStartFrame = nil
                            self.curtainTargetFrame = nil
                            self.curtainStartedAt = 0
                            self.curtainDuration = 0
                            if !nextShaded && self.isBottomAnchoredExpanded {
                                self.expandedSessionHeightFloor = self.observedExpandedHeight
                            }
                            if let targetScreen {
                                let frameToPersist: CGRect
                                if directSideStripCollapse {
                                    frameToPersist = FloatingWindowGeometry.sideEdgeSlideOutBarFrame(
                                        fromStripFrame: settledFrame,
                                        edge: self.dockedEdge,
                                        in: visibleFrame
                                    )
                                } else {
                                    frameToPersist = settledFrame
                                }
                                let persistedTopY = self.savedPrePushTopY ?? frameToPersist.maxY
                                self.saveCurrentFrameRecord(
                                    frame: frameToPersist,
                                    topY: persistedTopY,
                                    isShaded: nextShaded,
                                    dockEdge: self.dockedEdge,
                                    on: targetScreen
                                )
                            }
                            if nextShaded && self.dockedEdge.isSideEdge && !directSideStripCollapse {
                                self.sideStripAnchorMidY = settledFrame.midY
                                self.scheduleSideStripAutoCollapseIfEligible(delay: Self.sideStripAutoCollapseDelay)
                            }
                            self.syncKeyWindowEligibility(deferOrderCycle: false)
                            if self.store.floatingBarExpandGesture == .hover {
                                self.evaluateHoverMode(at: NSEvent.mouseLocation)
                            }
                        }
                    }
                }
            }
        } else {
            store.isAnimatingExpansion = false
            curtainStartFrame = nil
            curtainTargetFrame = nil
            curtainStartedAt = 0
            curtainDuration = 0
            var settleTx = Transaction()
            settleTx.disablesAnimations = true
            withTransaction(settleTx) {
                shadeState.isTransitioning = false
                shadeState.isSideStripCurtain = false
                shadeState.isShadedTarget = nextShaded
                shadeState.curtainProgress = nextShaded ? 0 : 1
            }
            panel.setFrame(transition.frame, display: true)
            panel.hasShadow = true
            panel.invalidateShadow()
            if !nextShaded && isBottomAnchoredExpanded {
                expandedSessionHeightFloor = observedExpandedHeight
            }
            if nextShaded && dockedEdge.isSideEdge && !directSideStripCollapse {
                sideStripAnchorMidY = transition.frame.midY
                scheduleSideStripAutoCollapseIfEligible(delay: Self.sideStripAutoCollapseDelay)
            }
        }

        if let targetScreen {
            let frameToPersist: CGRect
            if directSideStripCollapse {
                frameToPersist = FloatingWindowGeometry.sideEdgeSlideOutBarFrame(
                    fromStripFrame: transition.frame,
                    edge: dockedEdge,
                    in: visibleFrame
                )
            } else {
                frameToPersist = transition.frame
            }
            let persistedTopY = savedPrePushTopY ?? frameToPersist.maxY
            saveCurrentFrameRecord(
                frame: frameToPersist,
                topY: persistedTopY,
                isShaded: nextShaded,
                dockEdge: dockedEdge,
                on: targetScreen
            )
        }

        syncWindowLevel()
        syncKeyWindowEligibility(deferOrderCycle: shouldAnimate && shadeState.isTransitioning)
        updatePointerInsideState(at: NSEvent.mouseLocation)
        syncTabSwitchHotKey()
    }

    // MARK: - Drag Handling

    private func setUserDragging(_ dragging: Bool) {
        isUserDragging = dragging
        isUserDraggingAtomic.withLock { $0 = dragging }
        if shadeState.isUserDragging != dragging {
            shadeState.isUserDragging = dragging
        }
    }

    var panelHasShadowForTesting: Bool {
        panel.hasShadow
    }

    var suppressHoverExpandUntilExitForTesting: Bool {
        suppressHoverExpandUntilExit
    }

    var panelFrameForTesting: CGRect {
        panel.frame
    }

    var isShadedForTesting: Bool {
        store.isFloatingWindowShaded
    }

    var expandedSessionHeightFloorForTesting: CGFloat? {
        expandedSessionHeightFloor
    }

    func setDockedEdgeForTesting(_ edge: FloatingDockEdge) {
        dockedEdge = edge
        shadeState.dockedEdge = edge
    }

    func simulateDragPressForTesting() {
        handleDragPressStarted()
    }

    func simulateDragLifecycleForTesting(started: Bool, cursorLocation: CGPoint? = nil) {
        if started {
            handleDragStarted(at: cursorLocation)
        } else {
            handleDragEnded()
        }
    }

    func setPanelFrameForTesting(_ frame: CGRect) {
        panel.setFrame(frame, display: false)
    }

    private func handleDragPressStarted() {
        cancelHoverTasks()
        cancelSideStripSlideOut()
    }

    private func cancelDragCollapseTransition(snapToLiveBarFrame: Bool) {
        dragCollapseSettleWorkItem?.cancel()
        dragCollapseSettleWorkItem = nil
        let settledFrame = dragCollapsePendingDropFrame ?? dragCollapseLogicalRect.map {
            Self.liveBarFrame(panelFrame: panel.frame, logicalBarRectInWindow: $0)
        }
        dragCollapseLogicalRect = nil
        dragCollapsePendingDropFrame = nil
        dragCollapseStartedAt = 0
        if snapToLiveBarFrame, let settledFrame {
            CATransaction.begin()
            CATransaction.setDisableActions(true)
            var resetTx = Transaction()
            resetTx.disablesAnimations = true
            withTransaction(resetTx) {
                shadeState.isTransitioning = false
                shadeState.isSideStripCurtain = false
                shadeState.curtainProgress = store.isFloatingWindowShaded ? 0 : 1
            }
            if panel.frame != settledFrame {
                panel.setFrame(settledFrame, display: false)
            }
            CATransaction.commit()
        }
    }

    private func scheduleDragCollapseSettle(gen: UInt64, delay: TimeInterval) {
        dragCollapseSettleWorkItem?.cancel()
        let workItem = DispatchWorkItem { [weak self] in
            MainActor.assumeIsolated {
                guard let self,
                      self.shadeTransitionGeneration == gen,
                      let logicalRect = self.dragCollapseLogicalRect else {
                    return
                }
                let settledFrame = self.dragCollapsePendingDropFrame
                    ?? Self.liveBarFrame(panelFrame: self.panel.frame, logicalBarRectInWindow: logicalRect)
                self.dragCollapseSettleWorkItem = nil
                self.dragCollapseLogicalRect = nil
                self.dragCollapsePendingDropFrame = nil
                self.dragCollapseStartedAt = 0

                CATransaction.begin()
                CATransaction.setDisableActions(true)
                var settleTx = Transaction()
                settleTx.disablesAnimations = true
                withTransaction(settleTx) {
                    self.shadeState.isTransitioning = false
                    self.shadeState.isSideStripCurtain = false
                    self.shadeState.curtainProgress = 0
                }
                if self.panel.frame != settledFrame {
                    self.panel.setFrame(settledFrame, display: true)
                }
                CATransaction.commit()

                if !self.isUserDragging {
                    self.store.isAnimatingExpansion = false
                    self.panel.hasShadow = true
                    self.panel.invalidateShadow()
                    if self.dockedEdge.isSideEdge && self.store.isFloatingWindowShaded {
                        self.sideStripAnchorMidY = settledFrame.midY
                        self.scheduleSideStripAutoCollapseIfEligible(delay: Self.sideStripAutoCollapseDelay)
                    }
                    self.syncKeyWindowEligibility(deferOrderCycle: false)
                    if !Self.isRunningUnderXCTest {
                        self.updatePointerInsideState(at: NSEvent.mouseLocation)
                    }
                    if self.hasAlivePendingInteraction && self.store.isFloatingWindowShaded && self.store.autoExpandOnApproval {
                        self.setShaded(false, animated: true, fromAutoApproval: true)
                    }
                } else {
                    self.syncKeyWindowEligibility(deferOrderCycle: false)
                }
            }
        }
        dragCollapseSettleWorkItem = workItem
        DispatchQueue.main.asyncAfter(deadline: .now() + max(0.01, delay), execute: workItem)
    }

    private func handleDragStarted(at explicitCursorLocation: CGPoint? = nil) {
        cancelHoverTasks()
        suppressHoverExpandUntilExit = false
        dragHoverSuppressCooldownUntil = 0
        cancelSideStripSlideOut()
        cancelSideStripCollapse()
        cancelHeightMorph(snapToVisibleFrame: true)
        if dragCollapseLogicalRect != nil {
            cancelDragCollapseTransition(snapToLiveBarFrame: true)
        }
        let sourceExpandedFrame: CGRect
        if shadeState.isTransitioning,
           let start = curtainStartFrame,
           let target = curtainTargetFrame,
           curtainDuration > 0 {
            sourceExpandedFrame = Self.interpolatedMorphFrame(
                from: start,
                to: target,
                elapsed: CFAbsoluteTimeGetCurrent() - curtainStartedAt,
                duration: curtainDuration
            )
        } else {
            sourceExpandedFrame = panel.frame
        }
        curtainStartFrame = nil
        curtainTargetFrame = nil
        curtainStartedAt = 0
        curtainDuration = 0
        setUserDragging(true)
        store.isAnimatingExpansion = true
        savedPrePushTopY = nil
        autoExpandedForApprovalFromShade = false
        shadeTransitionGeneration &+= 1
        let gen = shadeTransitionGeneration
        // 拖拽透明无边框 NSPanel 时关闭 WindowServer 动态 alpha 阴影，消除 ProMotion 120Hz 暗色拖影。
        if panel.hasShadow {
            panel.hasShadow = false
        }

        let cursorLocation = explicitCursorLocation ?? NSEvent.mouseLocation
        let targetScreen = NSScreen.screens.first(where: { $0.frame.contains(cursorLocation) })
            ?? Self.screen(containing: sourceExpandedFrame)
            ?? Self.preferredScreen()
        let dockBounds = targetScreen.map(FloatingWindowGeometry.dockableBounds(for:)) ?? sourceExpandedFrame

        let shouldCollapse = Self.shouldCollapseOnDragStart(
            isShaded: store.isFloatingWindowShaded,
            isTransitioning: shadeState.isTransitioning,
            hasMandatoryPendingInteraction: hasAlivePendingInteraction,
            isInlineInputActive: store.isInlineInputActive
        )

        if shouldCollapse {
            expandedSessionHeightFloor = nil
            store.clearExpandedHeightShrinkHold()
            let plan = Self.dragCollapsePlan(
                expandedFrame: sourceExpandedFrame,
                cursorLocation: cursorLocation,
                dockBounds: dockBounds
            )
            var effectiveDockedEdge = dockedEdge
            if effectiveDockedEdge.isDocked {
                let inferred = FloatingWindowGeometry.inferredDockEdge(
                    for: plan.barFrame,
                    in: dockBounds,
                    tolerance: FloatingWindowGeometry.magneticEscapeThreshold
                )
                if inferred != effectiveDockedEdge {
                    effectiveDockedEdge = .none
                }
            }
            dockedEdge = effectiveDockedEdge
            isSideStripCollapsed = false
            sideStripAnchorMidY = nil

            isApplyingTransition = true
            store.isFloatingWindowShaded = true
            store.isExpanded = false
            store.visualExpanded = false
            observedShaded = true
            isApplyingTransition = false

            let shouldAnimate = !Self.isRunningUnderXCTest
                && !NSWorkspace.shared.accessibilityDisplayShouldReduceMotion
                && (sourceExpandedFrame.width > FloatingWindowGeometry.silentBarWidth + 4
                    || sourceExpandedFrame.height > FloatingWindowGeometry.silentBarHeight + 4)

            if shouldAnimate {
                dragCollapseLogicalRect = plan.logicalBarRectInWindow
                dragCollapsePendingDropFrame = nil
                dragCollapseStartedAt = CFAbsoluteTimeGetCurrent()

                CATransaction.begin()
                CATransaction.setDisableActions(true)
                var initTx = Transaction()
                initTx.disablesAnimations = true
                withTransaction(initTx) {
                    shadeState.curtainBarLocalRect = plan.curtainBarLocalRect
                    shadeState.curtainExpandedLocalRect = plan.curtainExpandedLocalRect
                    shadeState.isCollapsingCurtain = true
                    shadeState.isSideStripCurtain = false
                    shadeState.isSideStripCollapsed = false
                    shadeState.dockedEdge = effectiveDockedEdge
                    shadeState.curtainProgress = 1
                    shadeState.isTransitioning = true
                    shadeState.isShadedTarget = true
                }
                syncLayerCornerRadius(isShaded: true)
                if panel.frame != plan.canvasFrame {
                    panel.setFrame(plan.canvasFrame, display: false)
                }
                hostingView.layoutSubtreeIfNeeded()
                CATransaction.commit()

                DispatchQueue.main.asyncAfter(deadline: .now() + 0.004) { [weak self] in
                    MainActor.assumeIsolated {
                        guard let self,
                              self.shadeTransitionGeneration == gen,
                              self.dragCollapseLogicalRect != nil else {
                            return
                        }
                        withAnimation(NotchMotion.panelCollapse) {
                            self.shadeState.curtainProgress = 0
                        }
                    }
                }
                scheduleDragCollapseSettle(gen: gen, delay: Self.curtainCollapseSettleDelay)
                syncWindowLevel()
                syncKeyWindowEligibility(deferOrderCycle: true)
                syncTabSwitchHotKey()
            } else {
                var collapseTx = Transaction()
                collapseTx.disablesAnimations = true
                withTransaction(collapseTx) {
                    shadeState.isTransitioning = false
                    shadeState.isSideStripCurtain = false
                    shadeState.isSideStripCollapsed = false
                    shadeState.isShadedTarget = true
                    shadeState.curtainProgress = 0
                    shadeState.dockedEdge = effectiveDockedEdge
                }
                syncLayerCornerRadius(isShaded: true)
                CATransaction.begin()
                CATransaction.setDisableActions(true)
                panel.setFrame(plan.barFrame, display: false)
                if !Self.isRunningUnderXCTest {
                    hostingView.layoutSubtreeIfNeeded()
                    panel.displayIfNeeded()
                }
                CATransaction.commit()
                syncWindowLevel()
                syncKeyWindowEligibility(deferOrderCycle: false)
                syncTabSwitchHotKey()
            }
        } else {
            if shadeState.isTransitioning {
                let settledSize = Self.targetSize(
                    isShaded: store.isFloatingWindowShaded,
                    desiredExpandedHeight: store.desiredExpandedHeight
                )
                let settledLocalRect = FloatingWindowGeometry.curtainSnapshot(
                    barRect: shadeState.curtainBarLocalRect,
                    expandedRect: shadeState.curtainExpandedLocalRect,
                    progress: store.isFloatingWindowShaded ? 0 : 1,
                    isCollapsing: shadeState.isCollapsingCurtain
                ).frame
                var resetTx = Transaction()
                resetTx.disablesAnimations = true
                withTransaction(resetTx) {
                    shadeState.isTransitioning = false
                    shadeState.isSideStripCurtain = false
                    shadeState.curtainProgress = store.isFloatingWindowShaded ? 0 : 1
                }
                if settledLocalRect.width > 0 && settledLocalRect.height > 0 {
                    let targetOrigin = CGPoint(
                        x: panel.frame.minX + settledLocalRect.minX,
                        y: panel.frame.maxY - settledLocalRect.maxY
                    )
                    panel.setFrame(CGRect(origin: targetOrigin, size: settledSize), display: true)
                } else if panel.frame.size != settledSize {
                    panel.setFrame(CGRect(origin: panel.frame.origin, size: settledSize), display: true)
                }
            }

            if isSideStripCollapsed {
                let restoredBarFrame = FloatingWindowGeometry.dragCollapsedBarFrame(
                    around: cursorLocation,
                    in: dockBounds
                )
                isSideStripCollapsed = false
                sideStripAnchorMidY = nil
                shadeState.isSideStripCollapsed = false
                syncLayerCornerRadius(isShaded: store.isFloatingWindowShaded)
                applyPanelFrame(restoredBarFrame, animated: false, duration: 0)
            }
        }

        dragCachedScreens = NSScreen.screens.map {
            (
                frame: $0.frame,
                visibleFrame: $0.visibleFrame,
                dockableFrame: FloatingWindowGeometry.dockableBounds(for: $0)
            )
        }
        dragCachedAccentColor = currentMagneticAccentColor
        lastMagneticHapticAt = 0
        lastLockedMagneticEdge = dockedEdge
        lastMagneticEvaluation = .none
    }

    private func handleDragMoved(
        proposedOrigin: NSPoint,
        cursorLocation: NSPoint,
        windowSize: CGSize
    ) -> NSPoint? {
        let screens = dragCachedScreens.isEmpty
            ? NSScreen.screens.map {
                (
                    frame: $0.frame,
                    visibleFrame: $0.visibleFrame,
                    dockableFrame: FloatingWindowGeometry.dockableBounds(for: $0)
                )
            }
            : dragCachedScreens
        let proposedRect = CGRect(origin: proposedOrigin, size: windowSize)
        let center = CGPoint(x: proposedRect.midX, y: proposedRect.midY)
        let matchedScreen =
            screens.first(where: { $0.frame.contains(center) })
            ?? screens.max(by: { lhs, rhs in
                let lArea = lhs.frame.intersection(proposedRect)
                let rArea = rhs.frame.intersection(proposedRect)
                return (lArea.width * lArea.height) < (rArea.width * rArea.height)
            })
            ?? screens.first(where: { $0.frame.contains(cursorLocation) })
            ?? screens.first

        guard let targetScreenInfo = matchedScreen else {
            return proposedOrigin
        }

        let dockBounds = targetScreenInfo.dockableFrame
        let eval = FloatingWindowGeometry.evaluateMagneticField(
            proposedOrigin: proposedOrigin,
            windowSize: windowSize,
            in: dockBounds,
            allVisibleFrames: screens.map(\.dockableFrame),
            previousLockedEdge: lastLockedMagneticEdge,
            enabled: store.floatingWindowMagneticSnapEnabled
        )

        let wasLocked = lastMagneticEvaluation.isLocked
        let previousLockedEdge = lastLockedMagneticEdge
        let justCaptured = eval.isLocked && !wasLocked && eval.edge != previousLockedEdge
        let switchedLockedEdge = eval.isLocked && wasLocked && eval.edge != previousLockedEdge
        if justCaptured || switchedLockedEdge {
            performUniformMagneticHaptic(minInterval: Self.magneticCaptureHapticCooldown)
        }

        if !eval.isLocked && dockedEdge != .none {
            dockedEdge = .none
            sideStripAnchorMidY = nil
            if shadeState.dockedEdge != .none {
                shadeState.dockedEdge = .none
            }
        }

        lastMagneticEvaluation = eval
        lastLockedMagneticEdge = eval.isLocked ? eval.edge : .none

        // 拖拽进入菜单栏区域或触发顶边感应时即时抬升窗口层级至菜单栏之上，离顶回落原层级。
        let draggingTopY = eval.pulledOrigin.y + windowSize.height
        let isInTopBand = eval.edge == .top
            || dockedEdge == .top
            || draggingTopY > targetScreenInfo.visibleFrame.maxY - 1
        syncWindowLevel(isInTopMenuBarZoneOverride: isInTopBand)

        // 严格去重后再写入 @Observable，确保自由拖拽桌面中段 0 次 SwiftUI 重绘、0 次覆盖层 IPC。
        if shadeState.magneticPreviewEdge != eval.edge {
            shadeState.magneticPreviewEdge = eval.edge
        }
        if eval.inductionIntensity == 0 {
            if shadeState.magneticPreviewIntensity != 0 {
                shadeState.magneticPreviewIntensity = 0
            }
        } else if abs(shadeState.magneticPreviewIntensity - eval.inductionIntensity) >= 0.025
            || (eval.inductionIntensity >= 0.99 && shadeState.magneticPreviewIntensity < 0.99)
        {
            shadeState.magneticPreviewIntensity = eval.inductionIntensity
        }
        if shadeState.magneticPreviewLocked != eval.isLocked {
            shadeState.magneticPreviewLocked = eval.isLocked
        }

        magneticCoilOverlay.updateField(
            evaluation: eval,
            visibleFrame: dockBounds,
            accentColor: dragCachedAccentColor,
            windowLevel: panel.level
        )
        return eval.pulledOrigin
    }

    private func handleDragEnded() {
        setUserDragging(false)
        let activeDragCollapseLogicalRect = dragCollapseLogicalRect
        if activeDragCollapseLogicalRect == nil {
            store.isAnimatingExpansion = false
        }
        dragCachedScreens = []
        savedPrePushTopY = nil
        autoExpandedForApprovalFromShade = false

        let finalEval = lastMagneticEvaluation
        lastMagneticEvaluation = .none
        lastLockedMagneticEdge = .none

        if shadeState.magneticPreviewEdge != .none {
            shadeState.magneticPreviewEdge = .none
        }
        if shadeState.magneticPreviewIntensity != 0 {
            shadeState.magneticPreviewIntensity = 0
        }
        if shadeState.magneticPreviewLocked {
            shadeState.magneticPreviewLocked = false
        }

        let currentBarFrame = Self.liveBarFrame(
            panelFrame: panel.frame,
            logicalBarRectInWindow: activeDragCollapseLogicalRect
        )
        guard let targetScreen = Self.screen(containing: currentBarFrame) ?? Self.preferredScreen() else {
            if activeDragCollapseLogicalRect != nil {
                cancelDragCollapseTransition(snapToLiveBarFrame: true)
                store.isAnimatingExpansion = false
            }
            magneticCoilOverlay.hideImmediately()
            panel.hasShadow = true
            panel.invalidateShadow()
            return
        }
        let nextMetrics = NotchGeometry.metrics(for: targetScreen)
        if nextMetrics.screenFrame != metrics.screenFrame {
            metrics = nextMetrics
            refreshRootView()
        }

        let dockBounds = FloatingWindowGeometry.dockableBounds(for: targetScreen)
        let persistedFrame: CGRect
        if let logicalRect = activeDragCollapseLogicalRect {
            let remainingCurtain = max(0, (dragCollapseStartedAt + Self.curtainCollapseSettleDelay) - CFAbsoluteTimeGetCurrent())
            if store.floatingWindowMagneticSnapEnabled && finalEval.isLocked && finalEval.edge.isDocked {
                dockedEdge = finalEval.edge
                syncWindowLevel()
                let candidate = CGRect(origin: finalEval.snappedOrigin, size: currentBarFrame.size)
                let latchedFrame = FloatingWindowGeometry.dockedFrame(
                    for: candidate,
                    edge: dockedEdge,
                    in: dockBounds
                )
                sideStripAnchorMidY = dockedEdge.isSideEdge ? latchedFrame.midY : nil
                shadeState.dockedEdge = dockedEdge
                shadeState.magneticLatchPulseGeneration &+= 1
                if dockedEdge.isSideEdge {
                    shadeState.horizontalAnchor = (dockedEdge == .right) ? .trailing : .leading
                }
                syncLayerCornerRadius(isShaded: store.isFloatingWindowShaded)

                let targetCanvas = Self.targetCanvasFrame(
                    forBarFrame: latchedFrame,
                    canvasSize: panel.frame.size,
                    logicalBarRectInWindow: logicalRect
                )
                dragCollapsePendingDropFrame = latchedFrame
                let latchTiming = CAMediaTimingFunction(controlPoints: 0.16, 1.0, 0.30, 1.0)
                applyPanelFrame(
                    targetCanvas,
                    animated: true,
                    duration: Self.magneticLatchAnimationDuration,
                    timingFunction: latchTiming,
                    restoreShadowOnComplete: false
                )
                performUniformMagneticHaptic(minInterval: Self.magneticLatchHapticMinGap)
                magneticCoilOverlay.triggerLatchDischarge(
                    edge: dockedEdge,
                    railSpanCenter: finalEval.railSpanCenter,
                    railSpanLength: finalEval.railSpanLength,
                    visibleFrame: dockBounds,
                    accentColor: currentMagneticAccentColor,
                    windowLevel: panel.level
                )
                persistedFrame = latchedFrame
                scheduleDragCollapseSettle(
                    gen: shadeTransitionGeneration,
                    delay: max(remainingCurtain, Self.magneticLatchAnimationDuration + 0.015)
                )
            } else {
                dockedEdge = .none
                sideStripAnchorMidY = nil
                shadeState.dockedEdge = .none
                syncWindowLevel()
                magneticCoilOverlay.hideImmediately()
                syncLayerCornerRadius(isShaded: store.isFloatingWindowShaded)

                let clamped = FloatingWindowGeometry.clampedFrame(currentBarFrame, in: targetScreen.visibleFrame)
                let moved = abs(clamped.minX - currentBarFrame.minX) > 0.5
                    || abs(clamped.minY - currentBarFrame.minY) > 0.5
                    || abs(clamped.width - currentBarFrame.width) > 0.5
                    || abs(clamped.height - currentBarFrame.height) > 0.5
                dragCollapsePendingDropFrame = clamped
                if moved {
                    let targetCanvas = Self.targetCanvasFrame(
                        forBarFrame: clamped,
                        canvasSize: panel.frame.size,
                        logicalBarRectInWindow: logicalRect
                    )
                    applyPanelFrame(
                        targetCanvas,
                        animated: true,
                        duration: Self.snapAnimationDuration,
                        restoreShadowOnComplete: false
                    )
                    scheduleDragCollapseSettle(
                        gen: shadeTransitionGeneration,
                        delay: max(remainingCurtain, Self.snapAnimationDuration + 0.015)
                    )
                } else {
                    scheduleDragCollapseSettle(
                        gen: shadeTransitionGeneration,
                        delay: max(0.01, remainingCurtain)
                    )
                }
                persistedFrame = clamped
            }
        } else if store.floatingWindowMagneticSnapEnabled && finalEval.isLocked && finalEval.edge.isDocked {
            dockedEdge = finalEval.edge
            syncWindowLevel()
            let candidate = CGRect(origin: finalEval.snappedOrigin, size: currentBarFrame.size)
            let latchedFrame = FloatingWindowGeometry.dockedFrame(
                for: candidate,
                edge: dockedEdge,
                in: dockBounds
            )
            sideStripAnchorMidY = dockedEdge.isSideEdge ? latchedFrame.midY : nil
            shadeState.dockedEdge = dockedEdge
            shadeState.magneticLatchPulseGeneration &+= 1
            if dockedEdge.isSideEdge {
                shadeState.horizontalAnchor = (dockedEdge == .right) ? .trailing : .leading
            }
            syncLayerCornerRadius(isShaded: store.isFloatingWindowShaded)

            let latchTiming = CAMediaTimingFunction(controlPoints: 0.16, 1.0, 0.30, 1.0)
            applyPanelFrame(
                latchedFrame,
                animated: true,
                duration: Self.magneticLatchAnimationDuration,
                timingFunction: latchTiming,
                restoreShadowOnComplete: true
            )
            performUniformMagneticHaptic(minInterval: Self.magneticLatchHapticMinGap)
            magneticCoilOverlay.triggerLatchDischarge(
                edge: dockedEdge,
                railSpanCenter: finalEval.railSpanCenter,
                railSpanLength: finalEval.railSpanLength,
                visibleFrame: dockBounds,
                accentColor: currentMagneticAccentColor,
                windowLevel: panel.level
            )
            persistedFrame = latchedFrame

            if dockedEdge.isSideEdge && store.isFloatingWindowShaded {
                scheduleSideStripAutoCollapseIfEligible(delay: Self.sideStripAutoCollapseDelay)
            }
        } else {
            dockedEdge = .none
            sideStripAnchorMidY = nil
            shadeState.dockedEdge = .none
            syncWindowLevel()
            magneticCoilOverlay.hideImmediately()
            syncLayerCornerRadius(isShaded: store.isFloatingWindowShaded)

            let clamped = FloatingWindowGeometry.clampedFrame(currentBarFrame, in: targetScreen.visibleFrame)
            let moved = abs(clamped.minX - currentBarFrame.minX) > 0.5
                || abs(clamped.minY - currentBarFrame.minY) > 0.5
                || abs(clamped.width - currentBarFrame.width) > 0.5
                || abs(clamped.height - currentBarFrame.height) > 0.5
            if moved {
                applyPanelFrame(
                    clamped,
                    animated: true,
                    duration: Self.snapAnimationDuration,
                    restoreShadowOnComplete: true
                )
            } else {
                panel.hasShadow = true
                panel.invalidateShadow()
            }
            persistedFrame = clamped
        }

        saveCurrentFrameRecord(
            frame: persistedFrame,
            topY: persistedFrame.maxY,
            isShaded: store.isFloatingWindowShaded,
            dockEdge: dockedEdge,
            on: targetScreen
        )
        if Self.shouldSuppressHoverExpandAfterDrag(
            isShaded: store.isFloatingWindowShaded,
            expandGesture: store.floatingBarExpandGesture
        ) {
            suppressHoverExpandUntilExit = true
            dragHoverSuppressCooldownUntil = CFAbsoluteTimeGetCurrent() + Self.postDragHoverSuppressCooldown
            cancelHoverTasks()
        }
        if !Self.isRunningUnderXCTest {
            updatePointerInsideState(at: NSEvent.mouseLocation)
        }
        syncTabSwitchHotKey()
        if activeDragCollapseLogicalRect == nil
            && hasAlivePendingInteraction
            && store.isFloatingWindowShaded
            && store.autoExpandOnApproval
        {
            setShaded(false, animated: true, fromAutoApproval: true)
        }
    }

    private func performUniformMagneticHaptic(minInterval: CFAbsoluteTime) {
        let now = CFAbsoluteTimeGetCurrent()
        guard Self.shouldPerformMagneticHaptic(
            now: now,
            lastPerformedAt: lastMagneticHapticAt,
            minInterval: minInterval
        ) else {
            return
        }
        lastMagneticHapticAt = now
        guard !Self.isRunningUnderXCTest else { return }
        NSHapticFeedbackManager.defaultPerformer.perform(.alignment, performanceTime: .now)
    }

    // MARK: - Side-Edge Strip & Hover-to-Expand State Machine

    private func cancelHoverTasks() {
        hoverExpandTask?.cancel()
        hoverExpandTask = nil
        hoverCollapseTask?.cancel()
        hoverCollapseTask = nil
    }

    private func evaluateHoverMode(at mouseLocation: CGPoint) {
        guard store.floatingBarExpandGesture == .hover else { return }
        guard isVisible, !isHiddenForFullscreen, !isUserDragging else {
            cancelHoverTasks()
            return
        }

        if store.isFloatingWindowShaded {
            hoverCollapseTask?.cancel()
            hoverCollapseTask = nil

            let collapsedHitRect = isSideStripCollapsed
                ? panel.frame.insetBy(dx: -1, dy: 0)
                : panel.frame
            let insideCollapsed = collapsedHitRect.contains(mouseLocation)
            isShellHovered = insideCollapsed

            if !insideCollapsed {
                if Self.shouldClearHoverSuppressOnExit(
                    now: CFAbsoluteTimeGetCurrent(),
                    cooldownUntil: dragHoverSuppressCooldownUntil
                ) {
                    suppressHoverExpandUntilExit = false
                }
                hoverExpandTask?.cancel()
                hoverExpandTask = nil
                if !isSideStripCollapsed && dockedEdge.isSideEdge && sideStripCollapseWorkItem == nil {
                    scheduleSideStripAutoCollapseIfEligible(delay: Self.sideStripAutoCollapseDelay)
                }
                return
            }

            cancelSideStripCollapse()

            guard Self.shouldScheduleHoverExpand(
                isVisible: isVisible,
                isHiddenForFullscreen: isHiddenForFullscreen,
                isUserDragging: isUserDragging,
                isShaded: store.isFloatingWindowShaded,
                isTransitioning: shadeState.isTransitioning,
                expandGesture: store.floatingBarExpandGesture,
                suppressUntilExit: suppressHoverExpandUntilExit || !Self.shouldClearHoverSuppressOnExit(
                    now: CFAbsoluteTimeGetCurrent(),
                    cooldownUntil: dragHoverSuppressCooldownUntil
                ),
                pressedMouseButtons: NSEvent.pressedMouseButtons,
                isGestureSuppressed: TrackpadGestureSuppressionGuard.shared.isHoverWakeSuppressed(),
                pointerInsideCollapsed: insideCollapsed
            ) else {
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
                    let currentMouse = NSEvent.mouseLocation
                    let currentHitRect = self.isSideStripCollapsed
                        ? self.panel.frame.insetBy(dx: -1, dy: 0)
                        : self.panel.frame
                    guard Self.shouldScheduleHoverExpand(
                        isVisible: self.isVisible,
                        isHiddenForFullscreen: self.isHiddenForFullscreen,
                        isUserDragging: self.isUserDragging,
                        isShaded: self.store.isFloatingWindowShaded,
                        isTransitioning: self.shadeState.isTransitioning,
                        expandGesture: self.store.floatingBarExpandGesture,
                        suppressUntilExit: self.suppressHoverExpandUntilExit || !Self.shouldClearHoverSuppressOnExit(
                            now: CFAbsoluteTimeGetCurrent(),
                            cooldownUntil: self.dragHoverSuppressCooldownUntil
                        ),
                        pressedMouseButtons: NSEvent.pressedMouseButtons,
                        isGestureSuppressed: TrackpadGestureSuppressionGuard.shared.isHoverWakeSuppressed(),
                        pointerInsideCollapsed: currentHitRect.contains(currentMouse)
                    ) else {
                        return
                    }
                    self.setShaded(false, animated: true, fromAutoApproval: false, fromManualAction: false)
                }
            }
        } else {
            hoverExpandTask?.cancel()
            hoverExpandTask = nil

            guard !shadeState.isTransitioning else {
                hoverCollapseTask?.cancel()
                hoverCollapseTask = nil
                return
            }

            let actualHoverRect = Self.expandedHoverRect(for: panel.frame, dockedEdge: dockedEdge)
            let resolvedExpandedHeight = store.resolveHoverExpandedHeight(
                mouseInsideActualRect: actualHoverRect.contains(mouseLocation)
            )
            let anchorBottom = dockedEdge == .bottom || savedPrePushTopY != nil
            let effectiveFrame = Self.effectiveHoverPanelFrame(
                actualFrame: panel.frame,
                resolvedExpandedHeight: resolvedExpandedHeight,
                anchorBottom: anchorBottom
            )
            let hoverRect = Self.expandedHoverRect(for: effectiveFrame, dockedEdge: dockedEdge)
            let insideHoverRect = hoverRect.contains(mouseLocation)
            guard Self.shouldCollapseOnHoverExit(
                isVisible: isVisible,
                isHiddenForFullscreen: isHiddenForFullscreen,
                isShaded: store.isFloatingWindowShaded,
                isTransitioning: shadeState.isTransitioning,
                expandGesture: store.floatingBarExpandGesture,
                shouldHoldExpanded: shouldHoldExpanded(),
                pointerInsideHoverRect: insideHoverRect
            ) else {
                hoverCollapseTask?.cancel()
                hoverCollapseTask = nil
                return
            }

            let dx = max(hoverRect.minX - mouseLocation.x, mouseLocation.x - hoverRect.maxX, 0)
            let dy = max(hoverRect.minY - mouseLocation.y, mouseLocation.y - hoverRect.maxY, 0)
            let outsideDistance = max(dx, dy)

            if outsideDistance >= Self.hoverDecisiveExitDistance {
                hoverCollapseTask?.cancel()
                hoverCollapseTask = nil
                setShaded(true, animated: true, fromAutoApproval: false, fromManualAction: false)
            } else if hoverCollapseTask == nil {
                let delayNs = UInt64(Self.hoverEdgeCollapseDelay * 1_000_000_000)
                hoverCollapseTask = Task { @MainActor [weak self] in
                    try? await Task.sleep(nanoseconds: delayNs)
                    guard !Task.isCancelled, let self else { return }
                    self.hoverCollapseTask = nil
                    let currentMouse = NSEvent.mouseLocation
                    let recheckActualRect = Self.expandedHoverRect(
                        for: self.panel.frame,
                        dockedEdge: self.dockedEdge
                    )
                    let recheckHeight = self.store.resolveHoverExpandedHeight(
                        mouseInsideActualRect: recheckActualRect.contains(currentMouse)
                    )
                    let recheckAnchorBottom = self.dockedEdge == .bottom || self.savedPrePushTopY != nil
                    let recheckEffectiveFrame = Self.effectiveHoverPanelFrame(
                        actualFrame: self.panel.frame,
                        resolvedExpandedHeight: recheckHeight,
                        anchorBottom: recheckAnchorBottom
                    )
                    let currentHoverRect = Self.expandedHoverRect(
                        for: recheckEffectiveFrame,
                        dockedEdge: self.dockedEdge
                    )
                    guard Self.shouldCollapseOnHoverExit(
                        isVisible: self.isVisible,
                        isHiddenForFullscreen: self.isHiddenForFullscreen,
                        isShaded: self.store.isFloatingWindowShaded,
                        isTransitioning: self.shadeState.isTransitioning,
                        expandGesture: self.store.floatingBarExpandGesture,
                        shouldHoldExpanded: self.shouldHoldExpanded(),
                        pointerInsideHoverRect: currentHoverRect.contains(currentMouse)
                    ) else {
                        return
                    }
                    self.setShaded(true, animated: true, fromAutoApproval: false, fromManualAction: false)
                }
            }
        }
    }

    private func handleSideStripHoverChanged(_ hovering: Bool) {
        isShellHovered = hovering
        if store.floatingBarExpandGesture == .hover {
            cancelSideStripSlideOut()
            if hovering {
                cancelSideStripCollapse()
            }
            evaluateHoverMode(at: NSEvent.mouseLocation)
            return
        }

        if hovering {
            if isSideStripCollapsed {
                guard Self.shouldTriggerSideStripHoverSlideOut(
                    isVisible: isVisible,
                    isHiddenForFullscreen: isHiddenForFullscreen,
                    isUserDragging: isUserDragging,
                    isShaded: store.isFloatingWindowShaded,
                    dockedEdge: dockedEdge,
                    magneticSnapEnabled: store.floatingWindowMagneticSnapEnabled,
                    isSideStripCollapsed: isSideStripCollapsed,
                    pressedMouseButtons: NSEvent.pressedMouseButtons,
                    isGestureSuppressed: TrackpadGestureSuppressionGuard.shared.isHoverWakeSuppressed()
                ) else {
                    cancelSideStripSlideOut()
                    return
                }
                cancelSideStripCollapse()
                scheduleSideStripHoverSlideOutIfEligible()
            } else {
                cancelSideStripCollapse()
            }
        } else {
            cancelSideStripSlideOut()
            scheduleSideStripAutoCollapseIfEligible(delay: Self.sideStripAutoCollapseDelay)
        }
    }

    private func handleSideStripClickSlideOut() {
        guard store.floatingBarExpandGesture != .hover else { return }
        guard isVisible,
              !isHiddenForFullscreen,
              !isUserDragging,
              isSideStripCollapsed,
              store.isFloatingWindowShaded,
              dockedEdge.isSideEdge,
              store.floatingWindowMagneticSnapEnabled,
              !TrackpadGestureSuppressionGuard.shared.isClickWakeSuppressed() else {
            return
        }
        cancelSideStripSlideOut()
        cancelSideStripCollapse()
        isShellHovered = true
        setSideStripCollapsed(false, animated: true)
    }

    private func cancelSideStripSlideOut() {
        sideStripSlideOutWorkItem?.cancel()
        sideStripSlideOutWorkItem = nil
    }

    private func scheduleSideStripHoverSlideOutIfEligible(
        delay: TimeInterval? = nil
    ) {
        guard sideStripSlideOutWorkItem == nil else { return }
        let resolvedDelay = delay ?? Self.sideStripHoverSlideOutDelay
        let workItem = DispatchWorkItem { [weak self] in
            MainActor.assumeIsolated {
                guard let self else { return }
                self.sideStripSlideOutWorkItem = nil
                guard Self.shouldTriggerSideStripHoverSlideOut(
                    isVisible: self.isVisible,
                    isHiddenForFullscreen: self.isHiddenForFullscreen,
                    isUserDragging: self.isUserDragging,
                    isShaded: self.store.isFloatingWindowShaded,
                    dockedEdge: self.dockedEdge,
                    magneticSnapEnabled: self.store.floatingWindowMagneticSnapEnabled,
                    isSideStripCollapsed: self.isSideStripCollapsed,
                    pressedMouseButtons: NSEvent.pressedMouseButtons,
                    isGestureSuppressed: TrackpadGestureSuppressionGuard.shared.isHoverWakeSuppressed()
                ) else {
                    return
                }
                if !Self.isRunningUnderXCTest {
                    let mouseLocation = NSEvent.mouseLocation
                    guard self.panel.frame.insetBy(dx: -1, dy: 0).contains(mouseLocation) else {
                        self.isShellHovered = false
                        return
                    }
                }
                self.setSideStripCollapsed(false, animated: true)
            }
        }
        sideStripSlideOutWorkItem = workItem
        DispatchQueue.main.asyncAfter(deadline: .now() + resolvedDelay, execute: workItem)
    }

    private func cancelSideStripCollapse() {
        sideStripCollapseWorkItem?.cancel()
        sideStripCollapseWorkItem = nil
    }

    private func scheduleSideStripAutoCollapseIfEligible(
        delay: TimeInterval? = nil
    ) {
        let resolvedDelay = delay ?? Self.sideStripAutoCollapseDelay
        cancelSideStripCollapse()
        guard Self.shouldAutoCollapseToSideStrip(
            isVisible: isVisible,
            isShaded: store.isFloatingWindowShaded,
            dockedEdge: dockedEdge,
            magneticSnapEnabled: store.floatingWindowMagneticSnapEnabled,
            isUserDragging: isUserDragging,
            isHovered: isShellHovered,
            hasAlivePendingInteraction: hasAlivePendingInteraction,
            isAlerting: isAlertingStatus,
            hasActiveCompletionPeek: hasActiveCompletionPeek
        ) else {
            return
        }

        let workItem = DispatchWorkItem { [weak self] in
            MainActor.assumeIsolated {
                guard let self else { return }
                self.sideStripCollapseWorkItem = nil
                guard !self.isSideStripCollapsed,
                      Self.shouldAutoCollapseToSideStrip(
                        isVisible: self.isVisible,
                        isShaded: self.store.isFloatingWindowShaded,
                        dockedEdge: self.dockedEdge,
                        magneticSnapEnabled: self.store.floatingWindowMagneticSnapEnabled,
                        isUserDragging: self.isUserDragging,
                        isHovered: self.isShellHovered,
                        hasAlivePendingInteraction: self.hasAlivePendingInteraction,
                        isAlerting: self.isAlertingStatus,
                        hasActiveCompletionPeek: self.hasActiveCompletionPeek
                      ) else {
                    return
                }
                self.setSideStripCollapsed(true, animated: true)
            }
        }
        sideStripCollapseWorkItem = workItem
        DispatchQueue.main.asyncAfter(deadline: .now() + resolvedDelay, execute: workItem)
    }

    private func setSideStripCollapsed(_ collapsed: Bool, animated: Bool) {
        guard isSideStripCollapsed != collapsed else { return }
        if collapsed {
            guard dockedEdge.isSideEdge else { return }
        }
        cancelSideStripSlideOut()
        cancelSideStripCollapse()

        let targetScreen = Self.screen(containing: panel.frame) ?? Self.preferredScreen()
        let visibleFrame = targetScreen?.visibleFrame ?? panel.frame

        let targetFrame: CGRect
        if collapsed {
            let anchorMidY = sideStripAnchorMidY ?? panel.frame.midY
            sideStripAnchorMidY = anchorMidY
            targetFrame = FloatingWindowGeometry.sideEdgeStripFrame(
                anchorMidY: anchorMidY,
                edge: dockedEdge,
                in: visibleFrame
            )
            if !Self.isRunningUnderXCTest && !targetFrame.insetBy(dx: -1, dy: 0).contains(NSEvent.mouseLocation) {
                suppressHoverExpandUntilExit = false
            }
        } else {
            var slidFrame = FloatingWindowGeometry.sideEdgeSlideOutBarFrame(
                fromStripFrame: panel.frame,
                edge: dockedEdge,
                in: visibleFrame
            )
            // 若用户悬停在 88pt 侧壁磁条的偏上或偏下端触发滑出，微调 34pt 长条 Y 坐标以稳稳接住光标，
            // 避免滑出后光标瞬间落到长条外侧引发 380ms 误回缩。
            if !Self.isRunningUnderXCTest {
                let mouseY = NSEvent.mouseLocation.y
                let stripVerticalRange = (panel.frame.minY - 4)...(panel.frame.maxY + 4)
                if stripVerticalRange.contains(mouseY),
                   mouseY < slidFrame.minY || mouseY > slidFrame.maxY {
                    let minY = visibleFrame.minY + FloatingWindowGeometry.safeEdgeMargin
                    let maxY = max(minY, visibleFrame.maxY - FloatingWindowGeometry.safeEdgeMargin - slidFrame.height)
                    slidFrame.origin.y = min(maxY, max(minY, mouseY - slidFrame.height * 0.5))
                }
            }
            targetFrame = slidFrame
            sideStripAnchorMidY = targetFrame.midY
        }

        isSideStripCollapsed = collapsed
        shadeState.isSideStripCollapsed = collapsed
        shadeState.dockedEdge = dockedEdge
        if dockedEdge.isSideEdge {
            shadeState.horizontalAnchor = (dockedEdge == .right) ? .trailing : .leading
        }
        syncLayerCornerRadius(isShaded: store.isFloatingWindowShaded)

        let slideTiming = CAMediaTimingFunction(controlPoints: 0.22, 1.0, 0.36, 1.0)
        applyPanelFrame(
            targetFrame,
            animated: animated,
            duration: Self.sideStripAnimationDuration,
            timingFunction: slideTiming
        )
        panel.invalidateShadow()
    }

    // MARK: - Root View & Frame Helpers

    private func refreshRootView() {
        let currentMetrics = metrics
        hostingView.rootView = FloatingWindowShellView(
            store: store,
            metrics: currentMetrics,
            shadeState: shadeState,
            onToggleShade: { [weak self] in
                self?.toggleShade()
            },
            onExpandFromBar: { [weak self] in
                self?.setShaded(false, animated: true, fromAutoApproval: false, fromManualAction: true)
            },
            onCollapseToBar: { [weak self] in
                self?.setShaded(true, animated: true, fromAutoApproval: false, fromManualAction: true)
            },
            onPressStarted: { [weak self] in
                self?.handleDragPressStarted()
            },
            onDragStarted: { [weak self] in
                self?.handleDragStarted()
            },
            onDragMoved: { [weak self] proposedOrigin, cursorLocation, windowSize in
                self?.handleDragMoved(
                    proposedOrigin: proposedOrigin,
                    cursorLocation: cursorLocation,
                    windowSize: windowSize
                )
            },
            onDragEnded: { [weak self] in
                self?.handleDragEnded()
            },
            onSideStripHoverChanged: { [weak self] hovering in
                self?.handleSideStripHoverChanged(hovering)
            },
            onSideStripClickSlideOut: { [weak self] in
                self?.handleSideStripClickSlideOut()
            },
            onExpandWithWorkspace: { [weak self] workspaceId in
                guard let self else { return }
                if let workspaceId,
                   !workspaceId.isEmpty,
                   self.store.selectedWorkspaceId != workspaceId {
                    self.store.selectWorkspace(workspaceId)
                }
                self.setShaded(false, animated: true, fromAutoApproval: false, fromManualAction: true)
            },
            dragLogicalRectProvider: { [weak self] in
                self?.dragCollapseLogicalRect
            }
        )
    }

    private func syncLayerCornerRadius(isShaded: Bool) {
        _ = isShaded
        hostingView.layer?.cornerRadius = 0
        hostingView.layer?.masksToBounds = false
        panel.contentView?.layer?.cornerRadius = 0
        panel.contentView?.layer?.masksToBounds = false
    }

    private func applyPanelFrame(
        _ frame: CGRect,
        animated: Bool,
        duration: TimeInterval,
        timingFunction: CAMediaTimingFunction = CAMediaTimingFunction(name: .easeInEaseOut),
        restoreShadowOnComplete: Bool = false
    ) {
        let shouldAnimate = animated
            && duration > 0
            && !Self.isRunningUnderXCTest
            && !NSWorkspace.shared.accessibilityDisplayShouldReduceMotion

        if shouldAnimate {
            NSAnimationContext.runAnimationGroup({ context in
                context.duration = duration
                context.timingFunction = timingFunction
                panel.animator().setFrame(frame, display: true)
            }, completionHandler: { [weak self] in
                Task { @MainActor [weak self] in
                    guard let self else { return }
                    if restoreShadowOnComplete {
                        self.panel.hasShadow = true
                    }
                    if restoreShadowOnComplete || self.panel.hasShadow {
                        self.panel.invalidateShadow()
                    }
                }
            })
        } else {
            panel.setFrame(frame, display: true)
            if restoreShadowOnComplete {
                panel.hasShadow = true
                panel.invalidateShadow()
            }
        }
    }

    private func saveCurrentFrameRecord(
        frame: CGRect,
        topY: CGFloat,
        isShaded: Bool,
        dockEdge: FloatingDockEdge,
        on screen: NSScreen
    ) {
        let record = FloatingWindowDisplayFrameRecord(
            x: Double(frame.minX),
            topY: Double(topY),
            isShaded: isShaded,
            dockEdge: dockEdge
        )
        let key = FloatingWindowGeometry.displayFingerprint(for: screen)
        FloatingWindowGeometry.saveFrame(record, forDisplayKey: key, to: userDefaults)
    }

    private static func targetSize(isShaded: Bool, desiredExpandedHeight: CGFloat) -> CGSize {
        if isShaded {
            return CGSize(
                width: FloatingWindowGeometry.silentBarWidth,
                height: FloatingWindowGeometry.silentBarHeight
            )
        }
        return CGSize(
            width: FloatingWindowGeometry.expandedWidth,
            height: FloatingWindowGeometry.clampedExpandedHeight(desiredExpandedHeight)
        )
    }

    private static func preferredScreen() -> NSScreen? {
        let mouse = NSEvent.mouseLocation
        if let screenWithMouse = NSScreen.screens.first(where: { $0.frame.contains(mouse) }) {
            return screenWithMouse
        }
        return NSScreen.main ?? NSScreen.screens.first
    }

    private static func screen(containing frame: CGRect) -> NSScreen? {
        let center = CGPoint(x: frame.midX, y: frame.midY)
        if let containing = NSScreen.screens.first(where: { $0.frame.contains(center) }) {
            return containing
        }
        return NSScreen.screens.max(by: { lhs, rhs in
            let lArea = lhs.frame.intersection(frame)
            let rArea = rhs.frame.intersection(frame)
            return (lArea.width * lArea.height) < (rArea.width * rArea.height)
        })
    }

    // MARK: - Window Level & Focus Policy

    private var hasAlivePendingInteraction: Bool {
        store.pendingInteractions.contains(where: { !$0.isExpired() })
    }

    private var hasActiveCompletionPeek: Bool {
        store.completionPeekEnabled && store.completionPeek != nil
    }

    private var isAlertingStatus: Bool {
        CollapsedStatusSnapshot.resolve(for: store).isAlerting
    }

    private var currentMagneticAccentColor: Color {
        Self.resolvedMagneticAccentColor(for: CollapsedStatusSnapshot.resolve(for: store))
    }

    private func syncWindowLevel(isInTopMenuBarZoneOverride: Bool? = nil) {
        let inTopZone: Bool
        if let override = isInTopMenuBarZoneOverride {
            inTopZone = override
        } else {
            let screen = Self.screen(containing: panel.frame) ?? Self.preferredScreen()
            let visibleMaxY = screen?.visibleFrame.maxY ?? panel.frame.maxY
            inTopZone = dockedEdge == .top
                || shadeState.magneticPreviewEdge == .top
                || (isUserDragging && panel.frame.maxY > visibleMaxY - 1)
        }
        let targetLevel = Self.resolveWindowLevel(
            alwaysOnTop: store.floatingWindowAlwaysOnTop,
            hasMandatoryPendingInteraction: hasAlivePendingInteraction,
            isInTopMenuBarZone: inTopZone
        )
        if panel.level != targetLevel {
            panel.level = targetLevel
        }
    }

    private func cancelDeferredKeyWindowRelease() {
        deferredKeyWindowReleaseWorkItem?.cancel()
        deferredKeyWindowReleaseWorkItem = nil
    }

    private func scheduleDeferredKeyWindowRelease() {
        cancelDeferredKeyWindowRelease()
        guard !Self.isRunningUnderXCTest else {
            releaseKeyWindowViaOrderCycleIfNeeded()
            return
        }
        let workItem = DispatchWorkItem { [weak self] in
            MainActor.assumeIsolated {
                guard let self else { return }
                self.deferredKeyWindowReleaseWorkItem = nil
                self.releaseKeyWindowViaOrderCycleIfNeeded()
            }
        }
        deferredKeyWindowReleaseWorkItem = workItem
        DispatchQueue.main.asyncAfter(
            deadline: .now() + Self.deferredKeyWindowReleaseDelay,
            execute: workItem
        )
    }

    private func releaseKeyWindowViaOrderCycleIfNeeded() {
        guard !panel.allowsKeyWindow, panel.isKeyWindow, !shadeState.isTransitioning else { return }
        let shouldStayVisible = isVisible && !isHiddenForFullscreen && panel.isVisible
        panel.orderOut(nil)
        if shouldStayVisible {
            panel.orderFrontRegardless()
        }
    }

    /// 仅在悬浮窗未收起为底栏且用户显式激活内联文本输入时才允许面板获取 key 焦点；
    /// 审批/问答弹窗出现或点击非输入按钮时严禁抢走用户焦点。
    static func shouldAllowKeyWindow(
        isFloatingWindowShaded: Bool,
        isInlineInputActive: Bool
    ) -> Bool {
        !isFloatingWindowShaded && isInlineInputActive
    }

    var panelBecomesKeyOnlyIfNeededForTesting: Bool { panel.becomesKeyOnlyIfNeeded }
    var panelAllowsKeyWindowForTesting: Bool { panel.allowsKeyWindow }
    var panelCanBecomeKeyForTesting: Bool { panel.canBecomeKey }

    func syncKeyWindowEligibilityForTesting(deferOrderCycle: Bool = false) {
        syncKeyWindowEligibility(deferOrderCycle: deferOrderCycle)
    }

    private func syncKeyWindowEligibility(deferOrderCycle: Bool = false) {
        let shouldAllowKey = Self.shouldAllowKeyWindow(
            isFloatingWindowShaded: store.isFloatingWindowShaded,
            isInlineInputActive: store.isInlineInputActive
        )
        panel.allowsKeyWindow = shouldAllowKey
        let isModalPickerOpen = store.isPresentingModalPicker || NSApp.keyWindow is NSOpenPanel
        if shouldAllowKey {
            cancelDeferredKeyWindowRelease()
            if store.isInlineInputActive && !panel.isKeyWindow && !isModalPickerOpen {
                panel.makeKey()
            }
        } else if panel.isKeyWindow {
            panel.makeFirstResponder(nil)
            if shadeState.isTransitioning {
                cancelDeferredKeyWindowRelease()
                return
            }
            if deferOrderCycle {
                scheduleDeferredKeyWindowRelease()
                return
            }
            cancelDeferredKeyWindowRelease()
            releaseKeyWindowViaOrderCycleIfNeeded()
        }
    }

    private func shouldHoldExpanded() -> Bool {
        if isUserDragging { return true }
        if CFAbsoluteTimeGetCurrent() < dynamicHeightAnimationUntil { return true }
        if store.floatingBarExpandGesture == .hover && store.isPinned { return true }
        if hasAlivePendingInteraction { return true }
        if store.isInlineInputActive { return true }
        if store.hasActiveReadingOverlay { return true }
        if store.isPresentingModalPicker { return true }
        if NSEvent.pressedMouseButtons != 0 { return true }
        if panel.isKeyWindow && panel.firstResponder is NSTextView { return true }
        return false
    }

    // MARK: - Observation Loop

    private func startObservation() {
        guard !isWatching else { return }
        isWatching = true
        observeStoreChanges()
    }

    private func observeStoreChanges() {
        guard isWatching else { return }
        withObservationTracking { [weak self] in
            guard let self else { return }
            _ = self.store.pendingInteractions
            _ = self.store.desiredExpandedHeight
            _ = self.store.isFloatingWindowShaded
            _ = self.store.isExpanded
            _ = self.store.isInlineInputActive
            _ = self.store.hasActiveReadingOverlay
            _ = self.store.isPresentingModalPicker
            _ = self.store.floatingWindowAlwaysOnTop
            _ = self.store.floatingWindowAutoShadeOnClickOutside
            _ = self.store.floatingWindowMagneticSnapEnabled
            _ = self.store.floatingBarExpandGesture
            _ = self.store.hoverExpandDelayPreset
            _ = self.store.isPinned
            _ = self.store.autoExpandOnApproval
            _ = self.store.completionPeek
            _ = self.store.completionPeekEnabled
            _ = self.store.displayWorkspaces.count
            _ = self.store.displayWorkspaces.contains(where: \.hasVisibleRedAlert)
            _ = self.store.displayWorkspaces.contains(where: \.hasActiveFileConflict)
            _ = self.store.notchState?.dotTone
            _ = self.store.switchableHeaderTabCount
            _ = self.store.isDoNotDisturbEnabled
        } onChange: { [weak self] in
            Task { @MainActor [weak self] in
                guard let self, self.isWatching else { return }
                self.handleObservedStoreChange()
                self.observeStoreChanges()
            }
        }
    }

    private func handleObservedStoreChange() {
        guard !isApplyingTransition else { return }

        syncWindowLevel()

        let hasApproval = hasAlivePendingInteraction

        if store.floatingBarExpandGesture != .hover {
            cancelHoverTasks()
            suppressHoverExpandUntilExit = false
            dragHoverSuppressCooldownUntil = 0
        }

        if !store.floatingWindowMagneticSnapEnabled {
            magneticCoilOverlay.hideImmediately()
            cancelSideStripSlideOut()
            cancelSideStripCollapse()
            if isSideStripCollapsed || dockedEdge.isDocked {
                let previousEdge = dockedEdge
                dockedEdge = .none
                sideStripAnchorMidY = nil
                shadeState.dockedEdge = .none
                let targetScreen = Self.screen(containing: panel.frame) ?? Self.preferredScreen()
                let visibleFrame = targetScreen?.visibleFrame ?? panel.frame
                let restoredFrame: CGRect
                if isSideStripCollapsed {
                    isSideStripCollapsed = false
                    shadeState.isSideStripCollapsed = false
                    let barFrame = FloatingWindowGeometry.sideEdgeSlideOutBarFrame(
                        fromStripFrame: panel.frame,
                        edge: previousEdge,
                        in: visibleFrame
                    )
                    restoredFrame = FloatingWindowGeometry.clampedFrame(barFrame, in: visibleFrame)
                } else {
                    restoredFrame = FloatingWindowGeometry.clampedFrame(panel.frame, in: visibleFrame)
                }
                syncLayerCornerRadius(isShaded: store.isFloatingWindowShaded)
                applyPanelFrame(restoredFrame, animated: false, duration: 0)
                panel.invalidateShadow()
                if let targetScreen {
                    saveCurrentFrameRecord(
                        frame: restoredFrame,
                        topY: savedPrePushTopY ?? restoredFrame.maxY,
                        isShaded: store.isFloatingWindowShaded,
                        dockEdge: .none,
                        on: targetScreen
                    )
                }
            }
        }

        if hasApproval && isHiddenForFullscreen {
            isHiddenForFullscreen = false
            shadeState.isPanelVisible = isVisible
            panel.orderFrontRegardless()
        }

        if !isUserDragging {
            // External toggle (e.g. menu bar `store.toggleExpanded()` or approval auto-expand in PulseStore)
            let desiredShadedFromStoreExpanded = !store.isExpanded
            if store.isFloatingWindowShaded != observedShaded {
                setShaded(store.isFloatingWindowShaded, animated: true, fromAutoApproval: false)
            } else if desiredShadedFromStoreExpanded != observedShaded {
                let isAutoApprovalExpand = !desiredShadedFromStoreExpanded
                    && observedShaded
                    && hasApproval
                    && store.autoExpandOnApproval
                setShaded(
                    desiredShadedFromStoreExpanded,
                    animated: true,
                    fromAutoApproval: isAutoApprovalExpand
                )
            } else if hasApproval && store.isFloatingWindowShaded && store.autoExpandOnApproval {
                setShaded(false, animated: true, fromAutoApproval: true)
            } else if !hasApproval && autoExpandedForApprovalFromShade {
                autoExpandedForApprovalFromShade = false
                if !store.isFloatingWindowShaded {
                    setShaded(true, animated: true, fromAutoApproval: false)
                }
            }

            // Side-strip auto slide-out on alert / completionPeek / non-auto-expand approval
            if store.isFloatingWindowShaded && dockedEdge.isSideEdge && store.floatingWindowMagneticSnapEnabled {
                let canCollapse = Self.shouldAutoCollapseToSideStrip(
                    isVisible: isVisible,
                    isShaded: store.isFloatingWindowShaded,
                    dockedEdge: dockedEdge,
                    magneticSnapEnabled: store.floatingWindowMagneticSnapEnabled,
                    isUserDragging: isUserDragging,
                    isHovered: isShellHovered,
                    hasAlivePendingInteraction: hasApproval,
                    isAlerting: isAlertingStatus,
                    hasActiveCompletionPeek: hasActiveCompletionPeek
                )
                if isSideStripCollapsed && !canCollapse {
                    setSideStripCollapsed(false, animated: true)
                } else if !isSideStripCollapsed && canCollapse && sideStripCollapseWorkItem == nil {
                    scheduleSideStripAutoCollapseIfEligible(delay: Self.sideStripAutoCollapseDelay)
                }
            }
        }

        // Dynamic content height changes while expanded (120Hz GPU shell morph, zero per-frame NSWindow resize)
        let wasInlineInputActive = observedInlineInputActive
        observedInlineInputActive = store.isInlineInputActive
        var startedDynamicHeightAnimation = false
        if !store.isFloatingWindowShaded && !isUserDragging && !shadeState.isTransitioning {
            let (nextHeight, nextFloor) = Self.effectiveExpandedHeightForSession(
                desiredHeight: store.desiredExpandedHeight,
                sessionHeightFloor: expandedSessionHeightFloor,
                isBottomAnchored: isBottomAnchoredExpanded
            )
            expandedSessionHeightFloor = nextFloor
            if abs(nextHeight - observedExpandedHeight) > 0.5 {
                observedExpandedHeight = nextHeight
                let targetSize = CGSize(
                    width: FloatingWindowGeometry.expandedWidth,
                    height: nextHeight
                )
                let baseFrame = activeHeightMorphVisualFrame() ?? panel.frame
                let targetScreen = Self.screen(containing: baseFrame) ?? Self.preferredScreen()
                let bounds: CGRect
                if let targetScreen {
                    bounds = (dockedEdge == .top)
                        ? FloatingWindowGeometry.dockableBounds(for: targetScreen)
                        : targetScreen.visibleFrame
                } else {
                    bounds = baseFrame
                }
                let transition = FloatingWindowGeometry.computeTransitionFrame(
                    current: baseFrame,
                    targetSize: targetSize,
                    visibleFrame: bounds,
                    isShadingToBar: false,
                    savedPrePushTopY: savedPrePushTopY,
                    dockEdge: dockedEdge
                )
                savedPrePushTopY = transition.pushedUpFromTopY
                if isBottomAnchoredExpanded {
                    expandedSessionHeightFloor = max(nextHeight, expandedSessionHeightFloor ?? nextHeight)
                }
                startedDynamicHeightAnimation = startDynamicHeightMorph(
                    from: baseFrame,
                    to: transition.frame
                )
            }
        }

        let deferKeyRelease = Self.shouldDeferKeyWindowRelease(
            isTransitioningShade: shadeState.isTransitioning,
            isDynamicHeightAnimating: startedDynamicHeightAnimation
                || CFAbsoluteTimeGetCurrent() < dynamicHeightAnimationUntil,
            wasInlineInputActive: wasInlineInputActive && !store.isInlineInputActive
        )
        syncKeyWindowEligibility(deferOrderCycle: deferKeyRelease)
        syncTabSwitchHotKey()
    }

    private func activeHeightMorphVisualFrame() -> CGRect? {
        guard shadeState.isHeightMorphing,
              let start = heightMorphStartFrame,
              let target = heightMorphFinalFrame else {
            return nil
        }
        return Self.interpolatedMorphFrame(
            from: start,
            to: target,
            elapsed: CFAbsoluteTimeGetCurrent() - heightMorphStartedAt,
            duration: Self.dynamicHeightAnimationDuration
        )
    }

    private func cancelHeightMorph(snapToVisibleFrame: Bool) {
        heightMorphGeneration &+= 1
        let liveFrame = snapToVisibleFrame ? activeHeightMorphVisualFrame() : nil
        heightMorphStartFrame = nil
        heightMorphFinalFrame = nil
        heightMorphStartedAt = 0
        if shadeState.isHeightMorphing || shadeState.heightMorphProgress != 1 {
            var resetTx = Transaction()
            resetTx.disablesAnimations = true
            withTransaction(resetTx) {
                shadeState.isHeightMorphing = false
                shadeState.heightMorphProgress = 1
            }
        }
        if let liveFrame, panel.frame != liveFrame {
            CATransaction.begin()
            CATransaction.setDisableActions(true)
            panel.setFrame(liveFrame, display: false)
            CATransaction.commit()
        }
    }

    private func startDynamicHeightMorph(from startFrame: CGRect, to finalFrame: CGRect) -> Bool {
        let shouldAnimate = !Self.isRunningUnderXCTest
            && !NSWorkspace.shared.accessibilityDisplayShouldReduceMotion
        guard shouldAnimate else {
            cancelHeightMorph(snapToVisibleFrame: false)
            applyPanelFrame(finalFrame, animated: false, duration: 0)
            panel.hasShadow = true
            panel.invalidateShadow()
            return false
        }

        heightMorphGeneration &+= 1
        let morphGen = heightMorphGeneration
        let canvasFrame = startFrame.union(finalFrame)
        heightMorphStartFrame = startFrame
        heightMorphFinalFrame = finalFrame
        heightMorphStartedAt = CFAbsoluteTimeGetCurrent()
        dynamicHeightAnimationUntil = heightMorphStartedAt + Self.dynamicHeightSettleDelay

        CATransaction.begin()
        CATransaction.setDisableActions(true)
        panel.hasShadow = false
        var initTx = Transaction()
        initTx.disablesAnimations = true
        withTransaction(initTx) {
            shadeState.heightMorphStartLocalRect = FloatingWindowGeometry.localCurtainRect(
                startFrame,
                in: canvasFrame
            )
            shadeState.heightMorphTargetLocalRect = FloatingWindowGeometry.localCurtainRect(
                finalFrame,
                in: canvasFrame
            )
            shadeState.heightMorphProgress = 0
            shadeState.isHeightMorphing = true
        }
        if panel.frame != canvasFrame {
            panel.setFrame(canvasFrame, display: false)
        }
        hostingView.layoutSubtreeIfNeeded()
        CATransaction.commit()

        DispatchQueue.main.async { [weak self] in
            MainActor.assumeIsolated {
                guard let self, self.heightMorphGeneration == morphGen else { return }
                withAnimation(NotchMotion.contentResize) {
                    self.shadeState.heightMorphProgress = 1
                }
            }
        }

        DispatchQueue.main.asyncAfter(deadline: .now() + Self.dynamicHeightSettleDelay) { [weak self] in
            MainActor.assumeIsolated {
                guard let self, self.heightMorphGeneration == morphGen else { return }
                self.heightMorphStartFrame = nil
                self.heightMorphFinalFrame = nil
                self.heightMorphStartedAt = 0
                CATransaction.begin()
                CATransaction.setDisableActions(true)
                var settleTx = Transaction()
                settleTx.disablesAnimations = true
                withTransaction(settleTx) {
                    self.shadeState.isHeightMorphing = false
                    self.shadeState.heightMorphProgress = 1
                }
                if self.panel.frame != finalFrame {
                    self.panel.setFrame(finalFrame, display: true)
                }
                self.panel.hasShadow = true
                self.panel.invalidateShadow()
                CATransaction.commit()
                self.syncKeyWindowEligibility(deferOrderCycle: false)
                if self.store.floatingBarExpandGesture == .hover {
                    self.evaluateHoverMode(at: NSEvent.mouseLocation)
                }
            }
        }
        return true
    }

    // MARK: - Screen Parameters & External Click

    private func installScreenParametersObserver() {
        guard screenParametersObserver == nil else { return }
        screenParametersObserver = NotificationCenter.default.addObserver(
            forName: NSApplication.didChangeScreenParametersNotification,
            object: nil,
            queue: .main
        ) { [weak self] _ in
            Task { @MainActor [weak self] in
                self?.handleScreenParametersChanged()
            }
        }
    }

    private func removeScreenParametersObserver() {
        if let observer = screenParametersObserver {
            NotificationCenter.default.removeObserver(observer)
            screenParametersObserver = nil
        }
    }

    private func handleScreenParametersChanged() {
        guard isVisible, !isUserDragging else { return }
        cancelDragCollapseTransition(snapToLiveBarFrame: true)
        cancelHeightMorph(snapToVisibleFrame: true)
        let targetScreen = Self.screen(containing: panel.frame) ?? Self.preferredScreen()
        guard let targetScreen else { return }

        metrics = NotchGeometry.metrics(for: targetScreen)
        refreshRootView()

        let dockBounds = FloatingWindowGeometry.dockableBounds(for: targetScreen)
        let adjusted: CGRect
        if isSideStripCollapsed && dockedEdge.isSideEdge {
            let anchorMidY = sideStripAnchorMidY ?? panel.frame.midY
            adjusted = FloatingWindowGeometry.sideEdgeStripFrame(
                anchorMidY: anchorMidY,
                edge: dockedEdge,
                in: targetScreen.visibleFrame
            )
        } else if dockedEdge.isDocked {
            adjusted = FloatingWindowGeometry.dockedFrame(
                for: panel.frame,
                edge: dockedEdge,
                in: dockBounds
            )
        } else {
            adjusted = FloatingWindowGeometry.clampedFrame(panel.frame, in: targetScreen.visibleFrame)
        }
        syncWindowLevel()
        if abs(adjusted.minX - panel.frame.minX) > 0.5
            || abs(adjusted.minY - panel.frame.minY) > 0.5
            || abs(adjusted.width - panel.frame.width) > 0.5
            || abs(adjusted.height - panel.frame.height) > 0.5 {
            applyPanelFrame(adjusted, animated: false, duration: 0)
            panel.invalidateShadow()
        }
        saveCurrentFrameRecord(
            frame: adjusted,
            topY: savedPrePushTopY ?? adjusted.maxY,
            isShaded: store.isFloatingWindowShaded,
            dockEdge: dockedEdge,
            on: targetScreen
        )
        syncFullscreenVisibility(force: true)
    }

    private func installGlobalMouseDownMonitor() {
        guard globalMouseDownMonitor == nil else { return }
        globalMouseDownMonitor = NSEvent.addGlobalMonitorForEvents(
            matching: [.leftMouseDown, .rightMouseDown]
        ) { [weak self] _ in
            Task { @MainActor [weak self] in
                self?.handleExternalMouseDown(at: NSEvent.mouseLocation)
            }
        }
    }

    private func removeGlobalMouseDownMonitor() {
        if let monitor = globalMouseDownMonitor {
            NSEvent.removeMonitor(monitor)
            globalMouseDownMonitor = nil
        }
    }

    private func handleExternalMouseDown(at clickPoint: CGPoint) {
        guard Self.shouldFoldOnExternalClick(
            isVisible: isVisible,
            isShaded: store.isFloatingWindowShaded,
            autoShadeOnClickOutside: store.floatingWindowAutoShadeOnClickOutside
                || store.floatingBarExpandGesture == .hover,
            shouldHoldExpanded: shouldHoldExpanded(),
            clickPoint: clickPoint,
            panelFrame: panel.frame
        ) else {
            return
        }
        setShaded(true, animated: true, fromAutoApproval: false, fromManualAction: false)
    }

    // MARK: - Pointer Tracking & Pure `Tab` Hotkey

    private func installPointerMoveMonitors() {
        guard globalMouseMoveMonitor == nil else { return }
        let lastEvaluatedAt = lastPointerMoveEvaluationAt
        let isDraggingAtomic = isUserDraggingAtomic
        globalMouseMoveMonitor = NSEvent.addGlobalMonitorForEvents(
            matching: [.mouseMoved, .leftMouseDragged]
        ) { [weak self] _ in
            guard !isDraggingAtomic.withLock({ $0 }) else { return }
            let now = CFAbsoluteTimeGetCurrent()
            let shouldRun = lastEvaluatedAt.withLock { last -> Bool in
                guard now - last >= Self.pointerCheckThrottleInterval else { return false }
                last = now
                return true
            }
            guard shouldRun else { return }
            Task { @MainActor [weak self] in
                guard let self, !self.isUserDragging else { return }
                self.updatePointerInsideState(at: NSEvent.mouseLocation)
            }
        }
        localMouseMoveMonitor = NSEvent.addLocalMonitorForEvents(
            matching: [.mouseMoved, .leftMouseDragged]
        ) { [weak self] event in
            guard !isDraggingAtomic.withLock({ $0 }) else { return event }
            let now = CFAbsoluteTimeGetCurrent()
            let shouldRun = lastEvaluatedAt.withLock { last -> Bool in
                guard now - last >= Self.pointerCheckThrottleInterval else { return false }
                last = now
                return true
            }
            guard shouldRun else { return event }
            MainActor.assumeIsolated {
                guard let self, !self.isUserDragging else { return }
                self.updatePointerInsideState(at: NSEvent.mouseLocation)
            }
            return event
        }
    }

    private func removePointerMoveMonitors() {
        if let monitor = globalMouseMoveMonitor {
            NSEvent.removeMonitor(monitor)
            globalMouseMoveMonitor = nil
        }
        if let monitor = localMouseMoveMonitor {
            NSEvent.removeMonitor(monitor)
            localMouseMoveMonitor = nil
        }
    }

    private func updatePointerInsideState(at mouseLocation: CGPoint) {
        guard !isUserDragging else { return }
        let inside = isVisible && !isHiddenForFullscreen && panel.frame.contains(mouseLocation)
        if inside != isPointerInsidePanel {
            isPointerInsidePanel = inside
            syncTabSwitchHotKey()
        }

        // 悬停展开模式（与灵动岛一致）：直接由统一悬停状态机驱动展开与离岛收起（含侧壁磁条无缝直展/直收）。
        if store.floatingBarExpandGesture == .hover {
            evaluateHoverMode(at: mouseLocation)
            return
        }

        // AppKit 级兜底：在非激活浮窗上，SwiftUI .onHover 偶尔会在高速贴屏边甩鼠时漏发事件；
        // 借用全局光标监听确保 Fitts's Law 侧壁甩鼠 100% 灵敏滑出，移出后可靠回缩。
        guard isVisible,
              !isHiddenForFullscreen,
              !isUserDragging,
              store.isFloatingWindowShaded,
              dockedEdge.isSideEdge,
              store.floatingWindowMagneticSnapEnabled else {
            return
        }

        if isSideStripCollapsed {
            if panel.frame.insetBy(dx: -1, dy: 0).contains(mouseLocation) {
                if NSEvent.pressedMouseButtons == 0
                    && !TrackpadGestureSuppressionGuard.shared.isHoverWakeSuppressed()
                {
                    handleSideStripHoverChanged(true)
                } else {
                    cancelSideStripSlideOut()
                }
            } else if sideStripSlideOutWorkItem != nil || isShellHovered {
                isShellHovered = false
                cancelSideStripSlideOut()
            }
        } else if isShellHovered && !panel.frame.insetBy(dx: -4, dy: -4).contains(mouseLocation) {
            handleSideStripHoverChanged(false)
        }
    }

    private func startGestureSuppression() {
        guard gestureActivityObserverId == nil else { return }
        TrackpadGestureSuppressionGuard.shared.startObserving()
        gestureActivityObserverId = TrackpadGestureSuppressionGuard.shared.addGestureActivityObserver { [weak self] in
            self?.cancelSideStripSlideOut()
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
        let keyWindow = NSApp.keyWindow
        let hasOtherKeyWindow = (keyWindow != nil && keyWindow !== panel)
        let isPanelEditingText = panel.isKeyWindow
            && (panel.firstResponder is NSTextView || panel.firstResponder is NSTextField)

        // Pass `isPinned: true` so `shouldEnableExpandedTabSwitchHotKey` strictly requires
        // the pointer to be inside the floating window — pure `Tab` never steals IDE indentation.
        let shouldEnable = NotchPanelController.shouldEnableExpandedTabSwitchHotKey(
            isVisible: isVisible,
            isHiddenForFullscreen: isHiddenForFullscreen,
            isExpanded: !store.isFloatingWindowShaded,
            isPinned: true,
            isPointerInsideExpandedPanel: isPointerInsidePanel,
            isInlineInputActive: store.isInlineInputActive,
            hasOtherKeyWindow: hasOtherKeyWindow,
            isPanelEditingText: isPanelEditingText,
            switchableTabCount: store.switchableHeaderTabCount
        )

        let shouldRegisterCarbon = shouldEnable && !panel.isKeyWindow
        if shouldRegisterCarbon {
            if expandedTabHotKey == nil {
                expandedTabHotKey = ExpandedTabHotKeyBridge { [weak self] in
                    self?.handleExpandedTabShortcut()
                }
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
        updatePointerInsideState(at: NSEvent.mouseLocation)
        let keyWindow = NSApp.keyWindow
        let hasOtherKeyWindow = (keyWindow != nil && keyWindow !== panel)
        let isPanelEditingText = panel.isKeyWindow
            && (panel.firstResponder is NSTextView || panel.firstResponder is NSTextField)
        guard NotchPanelController.shouldEnableExpandedTabSwitchHotKey(
            isVisible: isVisible,
            isHiddenForFullscreen: isHiddenForFullscreen,
            isExpanded: !store.isFloatingWindowShaded,
            isPinned: true,
            isPointerInsideExpandedPanel: isPointerInsidePanel,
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
                let isEditingText = self.panel.firstResponder is NSTextView
                    || self.panel.firstResponder is NSTextField
                guard !isEditingText, !self.store.isInlineInputActive else { return }
                consumed = self.store.cycleWorkspaceTab()
            }
            return consumed ? nil : event
        }
    }

    private func removeLocalTabKeyMonitor() {
        if let monitor = localTabKeyMonitor {
            NSEvent.removeMonitor(monitor)
            localTabKeyMonitor = nil
        }
    }

    private func teardownTabSwitchHotKey() {
        expandedTabHotKey?.unregister()
        expandedTabHotKey = nil
        removeLocalTabKeyMonitor()
    }

    // MARK: - Fullscreen Auto-Hide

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

    private func syncFullscreenVisibility(force: Bool = false) {
        guard isVisible else { return }

        guard VigilWindowPreferenceKeys.isHideInFullscreenEnabled() else {
            fullscreenProbeTask?.cancel()
            fullscreenProbeTask = nil
            fullscreenProbeGeneration &+= 1
            if isHiddenForFullscreen {
                isHiddenForFullscreen = false
                shadeState.isPanelVisible = isVisible
                panel.orderFrontRegardless()
                syncTabSwitchHotKey()
            }
            return
        }

        if hasAlivePendingInteraction {
            fullscreenProbeTask?.cancel()
            fullscreenProbeTask = nil
            fullscreenProbeGeneration &+= 1
            if isHiddenForFullscreen {
                isHiddenForFullscreen = false
                shadeState.isPanelVisible = isVisible
                panel.orderFrontRegardless()
                syncTabSwitchHotKey()
            }
            return
        }

        let now = CFAbsoluteTimeGetCurrent()
        guard NotchPanelController.shouldRunFullscreenProbe(
            now: now,
            lastProbeTime: lastFullscreenProbeTime,
            force: force,
            minInterval: Self.fullscreenProbeMinInterval
        ) else {
            return
        }
        if !force && fullscreenProbeTask != nil {
            return
        }
        lastFullscreenProbeTime = now

        guard let targetScreen = Self.screen(containing: panel.frame) ?? Self.preferredScreen(),
              let primaryScreen = NSScreen.screens.first else {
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
                self.applyFullscreenProbeResult(fullscreenActive)
            }
        }
    }

    private func applyFullscreenProbeResult(_ fullscreenActive: Bool) {
        guard isVisible,
              VigilWindowPreferenceKeys.isHideInFullscreenEnabled(),
              !hasAlivePendingInteraction else {
            return
        }

        if fullscreenActive {
            if !isHiddenForFullscreen {
                isHiddenForFullscreen = true
                shadeState.isPanelVisible = false
                panel.orderOut(nil)
            }
        } else if isHiddenForFullscreen {
            isHiddenForFullscreen = false
            shadeState.isPanelVisible = true
            panel.orderFrontRegardless()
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
}
