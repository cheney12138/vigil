import AppKit
import ApplicationServices
import Carbon.HIToolbox
import Observation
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

    private static let collapseAnimationDuration: TimeInterval = 0.19
    private static let expandAnimationDuration: TimeInterval = 0.22
    private static let snapAnimationDuration: TimeInterval = 0.12
    private static let repositionAnimationDuration: TimeInterval = 0.18
    private static let fullscreenProbeMinInterval: CFAbsoluteTime = 2.0
    private static let pointerCheckThrottleInterval: CFAbsoluteTime = 0.016

    private static var isRunningUnderXCTest: Bool {
        let env = ProcessInfo.processInfo.environment
        return env["XCTestConfigurationFilePath"] != nil || NSClassFromString("XCTestCase") != nil
    }

    private let store: PulseStore
    private let userDefaults: UserDefaults
    private let panel: KeyablePanel
    private let shadeState = FloatingWindowShadeState(isShadedTarget: false)
    private var hostingView: FirstMouseHostingView<FloatingWindowShellView>!

    private var metrics: NotchMetrics
    private var isVisible = false
    private var isWatching = false
    private var isApplyingTransition = false
    private var isHiddenForFullscreen = false
    private var isUserDragging = false
    private var shadeTransitionGeneration: UInt64 = 0
    private var observedShaded = false
    private var observedExpandedHeight: CGFloat = FloatingWindowGeometry.minExpandedHeight
    private var savedPrePushTopY: CGFloat?
    private var autoExpandedForApprovalFromShade = false
    private var isPointerInsidePanel = false
    private var lastPointerMoveEvaluationAt: CFAbsoluteTime = 0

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
        hasMandatoryPendingInteraction: Bool
    ) -> NSWindow.Level {
        if hasMandatoryPendingInteraction {
            return NSWindow.Level(rawValue: NSWindow.Level.statusBar.rawValue + 1)
        }
        return alwaysOnTop ? .floating : .normal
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
        panel.hasShadow = true
        panel.isMovableByWindowBackground = false
        panel.hidesOnDeactivate = false
        panel.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .ignoresCycle]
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
                onDragStarted: nil,
                onDragEnded: {}
            )
        )
        hosting.interactiveSizeProvider = nil
        hosting.sizingOptions = []
        hosting.autoresizingMask = [.width, .height]
        hosting.wantsLayer = true
        hosting.layer?.cornerRadius = FloatingWindowGeometry.cornerRadiusExpanded
        hosting.layer?.masksToBounds = false
        hosting.frame = NSRect(origin: .zero, size: initialFrame.size)
        self.hostingView = hosting

        panel.contentView = hosting
        panel.contentView?.wantsLayer = true
        panel.contentView?.layer?.cornerRadius = FloatingWindowGeometry.cornerRadiusExpanded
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
        let targetSize = Self.targetSize(
            isShaded: targetShaded,
            desiredExpandedHeight: store.desiredExpandedHeight
        )

        let targetFrame: CGRect
        if let visibleFrame = targetScreen?.visibleFrame {
            if let record = matchedRecord {
                targetFrame = FloatingWindowGeometry.frameFromSavedRecord(
                    record,
                    size: targetSize,
                    in: visibleFrame
                )
            } else {
                targetFrame = FloatingWindowGeometry.defaultFrame(
                    size: targetSize,
                    in: visibleFrame
                )
            }
        } else {
            targetFrame = NSRect(origin: panel.frame.origin, size: targetSize)
        }

        isApplyingTransition = true
        store.isFloatingWindowShaded = targetShaded
        store.isExpanded = !targetShaded
        store.visualExpanded = !targetShaded
        observedShaded = targetShaded
        observedExpandedHeight = FloatingWindowGeometry.clampedExpandedHeight(store.desiredExpandedHeight)
        savedPrePushTopY = nil
        autoExpandedForApprovalFromShade = false
        isHiddenForFullscreen = false
        isUserDragging = false
        shadeTransitionGeneration &+= 1
        shadeState.isShadedTarget = targetShaded
        shadeState.isTransitioning = false
        isApplyingTransition = false

        isVisible = true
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
        syncFullscreenPollerState()
        syncFullscreenVisibility(force: true)
        syncTabSwitchHotKey()
    }

    func hide() {
        isVisible = false
        isWatching = false
        isPointerInsidePanel = false
        isHiddenForFullscreen = false
        isUserDragging = false
        savedPrePushTopY = nil
        autoExpandedForApprovalFromShade = false
        shadeTransitionGeneration &+= 1
        shadeState.isTransitioning = false
        shadeState.isShadedTarget = store.isFloatingWindowShaded

        fullscreenPoller?.invalidate()
        fullscreenPoller = nil
        fullscreenProbeTask?.cancel()
        fullscreenProbeTask = nil
        fullscreenProbeGeneration &+= 1

        removeScreenParametersObserver()
        removeWindowKeyObservers()
        removeGlobalMouseDownMonitor()
        removePointerMoveMonitors()
        teardownTabSwitchHotKey()

        panel.allowsKeyWindow = false
        if panel.isKeyWindow {
            panel.makeFirstResponder(nil)
        }
        panel.orderOut(nil)
    }

    func reposition() {
        FloatingWindowGeometry.clearSavedFrames(in: userDefaults)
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
        applyPanelFrame(targetFrame, animated: true, duration: Self.repositionAnimationDuration)
        panel.invalidateShadow()

        if let targetScreen {
            saveCurrentFrameRecord(
                frame: targetFrame,
                topY: targetFrame.maxY,
                isShaded: isShaded,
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
        setShaded(!store.isFloatingWindowShaded, animated: true, fromAutoApproval: false)
    }

    func setShaded(
        _ nextShaded: Bool,
        animated: Bool,
        fromAutoApproval: Bool = false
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

        let targetSize = Self.targetSize(
            isShaded: nextShaded,
            desiredExpandedHeight: store.desiredExpandedHeight
        )
        let targetScreen = Self.screen(containing: panel.frame) ?? Self.preferredScreen()
        let visibleFrame = targetScreen?.visibleFrame ?? panel.frame

        let transition = FloatingWindowGeometry.computeTransitionFrame(
            current: panel.frame,
            targetSize: targetSize,
            visibleFrame: visibleFrame,
            isShadingToBar: nextShaded,
            savedPrePushTopY: savedPrePushTopY
        )
        savedPrePushTopY = transition.pushedUpFromTopY

        let horizontalAnchor: HorizontalAlignment = (panel.frame.midX > visibleFrame.midX)
            ? .trailing
            : .leading
        shadeState.horizontalAnchor = horizontalAnchor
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
        let duration = nextShaded ? Self.collapseAnimationDuration : Self.expandAnimationDuration

        if shouldAnimate {
            shadeState.isTransitioning = true
            shadeState.isShadedTarget = nextShaded
            NSAnimationContext.runAnimationGroup({ context in
                context.duration = duration
                context.timingFunction = CAMediaTimingFunction(controlPoints: 0.22, 1.0, 0.36, 1.0)
                panel.animator().setFrame(transition.frame, display: true)
            }, completionHandler: { [weak self] in
                Task { @MainActor [weak self] in
                    guard let self, self.shadeTransitionGeneration == gen else { return }
                    self.shadeState.isTransitioning = false
                    self.panel.invalidateShadow()
                }
            })
        } else {
            shadeState.isTransitioning = false
            shadeState.isShadedTarget = nextShaded
            panel.setFrame(transition.frame, display: true)
            panel.invalidateShadow()
        }

        if let targetScreen {
            let persistedTopY = savedPrePushTopY ?? transition.frame.maxY
            saveCurrentFrameRecord(
                frame: transition.frame,
                topY: persistedTopY,
                isShaded: nextShaded,
                on: targetScreen
            )
        }

        syncWindowLevel()
        syncKeyWindowEligibility()
        updatePointerInsideState(at: NSEvent.mouseLocation)
        syncTabSwitchHotKey()
    }

    // MARK: - Drag Handling

    private func handleDragStarted() {
        isUserDragging = true
        savedPrePushTopY = nil
        autoExpandedForApprovalFromShade = false
        shadeTransitionGeneration &+= 1
        if shadeState.isTransitioning {
            shadeState.isTransitioning = false
        }
    }

    private func handleDragEnded() {
        isUserDragging = false
        savedPrePushTopY = nil
        autoExpandedForApprovalFromShade = false

        guard let targetScreen = Self.screen(containing: panel.frame) ?? Self.preferredScreen() else {
            return
        }
        let nextMetrics = NotchGeometry.metrics(for: targetScreen)
        if nextMetrics.screenFrame != metrics.screenFrame {
            metrics = nextMetrics
            refreshRootView()
        }

        let snapped = FloatingWindowGeometry.snappedFrame(panel.frame, in: targetScreen.visibleFrame)
        let moved = abs(snapped.minX - panel.frame.minX) > 0.5
            || abs(snapped.minY - panel.frame.minY) > 0.5
            || abs(snapped.width - panel.frame.width) > 0.5
            || abs(snapped.height - panel.frame.height) > 0.5

        if moved {
            applyPanelFrame(snapped, animated: true, duration: Self.snapAnimationDuration)
            panel.invalidateShadow()
        }

        saveCurrentFrameRecord(
            frame: snapped,
            topY: snapped.maxY,
            isShaded: store.isFloatingWindowShaded,
            on: targetScreen
        )
        updatePointerInsideState(at: NSEvent.mouseLocation)
        syncTabSwitchHotKey()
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
                self?.setShaded(false, animated: true, fromAutoApproval: false)
            },
            onCollapseToBar: { [weak self] in
                self?.setShaded(true, animated: true, fromAutoApproval: false)
            },
            onDragStarted: { [weak self] in
                self?.handleDragStarted()
            },
            onDragEnded: { [weak self] in
                self?.handleDragEnded()
            }
        )
    }

    private func syncLayerCornerRadius(isShaded: Bool) {
        let radius = isShaded
            ? FloatingWindowGeometry.cornerRadiusBar
            : FloatingWindowGeometry.cornerRadiusExpanded
        hostingView.layer?.cornerRadius = radius
        panel.contentView?.layer?.cornerRadius = radius
    }

    private func applyPanelFrame(_ frame: CGRect, animated: Bool, duration: TimeInterval) {
        let shouldAnimate = animated
            && duration > 0
            && !Self.isRunningUnderXCTest
            && !NSWorkspace.shared.accessibilityDisplayShouldReduceMotion

        if shouldAnimate {
            NSAnimationContext.runAnimationGroup({ context in
                context.duration = duration
                context.timingFunction = CAMediaTimingFunction(name: .easeInEaseOut)
                panel.animator().setFrame(frame, display: true)
            }, completionHandler: { [weak self] in
                Task { @MainActor [weak self] in
                    self?.panel.invalidateShadow()
                }
            })
        } else {
            panel.setFrame(frame, display: true)
        }
    }

    private func saveCurrentFrameRecord(
        frame: CGRect,
        topY: CGFloat,
        isShaded: Bool,
        on screen: NSScreen
    ) {
        let record = FloatingWindowDisplayFrameRecord(
            x: Double(frame.minX),
            topY: Double(topY),
            isShaded: isShaded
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

    private func syncWindowLevel() {
        let targetLevel = Self.resolveWindowLevel(
            alwaysOnTop: store.floatingWindowAlwaysOnTop,
            hasMandatoryPendingInteraction: hasAlivePendingInteraction
        )
        if panel.level != targetLevel {
            panel.level = targetLevel
        }
    }

    private func syncKeyWindowEligibility() {
        let shouldAllowKey = !store.isFloatingWindowShaded
            && (hasAlivePendingInteraction || store.isInlineInputActive)
        panel.allowsKeyWindow = shouldAllowKey
        let isModalPickerOpen = store.isPresentingModalPicker || NSApp.keyWindow is NSOpenPanel
        if shouldAllowKey && store.isInlineInputActive && !panel.isKeyWindow && !isModalPickerOpen {
            panel.makeKey()
        } else if !shouldAllowKey && panel.isKeyWindow {
            panel.makeFirstResponder(nil)
            let shouldStayVisible = isVisible && !isHiddenForFullscreen && panel.isVisible
            panel.orderOut(nil)
            if shouldStayVisible {
                panel.orderFrontRegardless()
            }
        }
    }

    private func shouldHoldExpanded() -> Bool {
        if isUserDragging { return true }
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
            _ = self.store.autoExpandOnApproval
            _ = self.store.displayWorkspaces.count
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

        if hasApproval && isHiddenForFullscreen {
            isHiddenForFullscreen = false
            panel.orderFrontRegardless()
        }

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

        // Dynamic content height changes while expanded
        if !store.isFloatingWindowShaded && !isUserDragging {
            let nextHeight = FloatingWindowGeometry.clampedExpandedHeight(store.desiredExpandedHeight)
            if abs(nextHeight - observedExpandedHeight) > 0.5 {
                observedExpandedHeight = nextHeight
                let targetSize = CGSize(
                    width: FloatingWindowGeometry.expandedWidth,
                    height: nextHeight
                )
                let targetScreen = Self.screen(containing: panel.frame) ?? Self.preferredScreen()
                let visibleFrame = targetScreen?.visibleFrame ?? panel.frame
                let transition = FloatingWindowGeometry.computeTransitionFrame(
                    current: panel.frame,
                    targetSize: targetSize,
                    visibleFrame: visibleFrame,
                    isShadingToBar: false,
                    savedPrePushTopY: savedPrePushTopY
                )
                savedPrePushTopY = transition.pushedUpFromTopY
                applyPanelFrame(transition.frame, animated: false, duration: 0)
                panel.invalidateShadow()
            }
        }

        syncKeyWindowEligibility()
        syncTabSwitchHotKey()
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
        let targetScreen = Self.screen(containing: panel.frame) ?? Self.preferredScreen()
        guard let targetScreen else { return }

        metrics = NotchGeometry.metrics(for: targetScreen)
        refreshRootView()

        let clamped = FloatingWindowGeometry.clampedFrame(panel.frame, in: targetScreen.visibleFrame)
        if abs(clamped.minX - panel.frame.minX) > 0.5
            || abs(clamped.minY - panel.frame.minY) > 0.5
            || abs(clamped.width - panel.frame.width) > 0.5
            || abs(clamped.height - panel.frame.height) > 0.5 {
            applyPanelFrame(clamped, animated: false, duration: 0)
            panel.invalidateShadow()
        }
        saveCurrentFrameRecord(
            frame: clamped,
            topY: savedPrePushTopY ?? clamped.maxY,
            isShaded: store.isFloatingWindowShaded,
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
            autoShadeOnClickOutside: store.floatingWindowAutoShadeOnClickOutside,
            shouldHoldExpanded: shouldHoldExpanded(),
            clickPoint: clickPoint,
            panelFrame: panel.frame
        ) else {
            return
        }
        setShaded(true, animated: true, fromAutoApproval: false)
    }

    // MARK: - Pointer Tracking & Pure `Tab` Hotkey

    private func installPointerMoveMonitors() {
        guard globalMouseMoveMonitor == nil else { return }
        globalMouseMoveMonitor = NSEvent.addGlobalMonitorForEvents(
            matching: [.mouseMoved, .leftMouseDragged]
        ) { [weak self] _ in
            let now = CFAbsoluteTimeGetCurrent()
            Task { @MainActor [weak self] in
                guard let self, now - self.lastPointerMoveEvaluationAt >= Self.pointerCheckThrottleInterval else { return }
                self.lastPointerMoveEvaluationAt = now
                self.updatePointerInsideState(at: NSEvent.mouseLocation)
            }
        }
        localMouseMoveMonitor = NSEvent.addLocalMonitorForEvents(
            matching: [.mouseMoved, .leftMouseDragged]
        ) { [weak self] event in
            let now = CFAbsoluteTimeGetCurrent()
            MainActor.assumeIsolated {
                guard let self, now - self.lastPointerMoveEvaluationAt >= Self.pointerCheckThrottleInterval else { return }
                self.lastPointerMoveEvaluationAt = now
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
        let inside = isVisible && !isHiddenForFullscreen && panel.frame.contains(mouseLocation)
        if inside != isPointerInsidePanel {
            isPointerInsidePanel = inside
            syncTabSwitchHotKey()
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
                panel.orderOut(nil)
            }
        } else if isHiddenForFullscreen {
            isHiddenForFullscreen = false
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
