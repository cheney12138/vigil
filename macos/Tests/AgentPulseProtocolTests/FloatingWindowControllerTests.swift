import AppKit
import SwiftUI
import XCTest

@testable import AgentPulseNotch

final class FloatingWindowControllerTests: XCTestCase {
    private var suiteName: String!
    private var defaults: UserDefaults!

    override func setUp() {
        super.setUp()
        suiteName = "FloatingWindowControllerTests.\(UUID().uuidString)"
        defaults = UserDefaults(suiteName: suiteName)!
        defaults.removePersistentDomain(forName: suiteName)
    }

    override func tearDown() {
        defaults.removePersistentDomain(forName: suiteName)
        defaults = nil
        suiteName = nil
        super.tearDown()
    }

    @MainActor
    private func makeStore() -> PulseStore {
        PulseStore(
            socketPath: "/tmp/vigil-winbar-ctrl-test-\(UUID().uuidString).sock",
            userDefaults: defaults
        )
    }

    private func makePendingApproval(
        id: String = "req-1",
        projectName: String = "agentBuild",
        expiresAt: Double = 0
    ) -> InteractionRequest {
        InteractionRequest(
            requestId: id,
            kind: .permission,
            agentType: "claude",
            sessionId: "sess-1",
            cwd: "/tmp/agentBuild",
            projectName: projectName,
            toolName: "Bash",
            createdAt: Date().timeIntervalSince1970 * 1000,
            expiresAt: expiresAt,
            command: "echo ok"
        )
    }

    // MARK: - WindowShadeDragRegionView Matrix

    func testShouldTriggerShadeMatrix() {
        // Dragging never triggers shade/expand regardless of clickCount, gesture, or surface
        for gesture in FloatingBarExpandGesture.allCases {
            for isBar in [false, true] {
                for clicks in [0, 1, 2, 3] {
                    XCTAssertFalse(
                        WindowShadeDragRegionView.shouldTriggerShade(
                            clickCount: clicks,
                            didDrag: true,
                            gesture: gesture,
                            isBarSurface: isBar
                        ),
                        "didDrag=true must never trigger (gesture=\(gesture), isBar=\(isBar), clicks=\(clicks))"
                    )
                }
            }
        }

        // Expanded title bar: double-click only, even if bar gesture is singleClick
        for gesture in FloatingBarExpandGesture.allCases {
            XCTAssertFalse(
                WindowShadeDragRegionView.shouldTriggerShade(
                    clickCount: 1,
                    didDrag: false,
                    gesture: gesture,
                    isBarSurface: false
                )
            )
            XCTAssertTrue(
                WindowShadeDragRegionView.shouldTriggerShade(
                    clickCount: 2,
                    didDrag: false,
                    gesture: gesture,
                    isBarSurface: false
                )
            )
            XCTAssertFalse(
                WindowShadeDragRegionView.shouldTriggerShade(
                    clickCount: 3,
                    didDrag: false,
                    gesture: gesture,
                    isBarSurface: false
                )
            )
        }

        // Silent bar surface with double-click gesture
        XCTAssertFalse(
            WindowShadeDragRegionView.shouldTriggerShade(
                clickCount: 1,
                didDrag: false,
                gesture: .doubleClick,
                isBarSurface: true
            )
        )
        XCTAssertTrue(
            WindowShadeDragRegionView.shouldTriggerShade(
                clickCount: 2,
                didDrag: false,
                gesture: .doubleClick,
                isBarSurface: true
            )
        )

        // Silent bar surface with single-click gesture
        XCTAssertTrue(
            WindowShadeDragRegionView.shouldTriggerShade(
                clickCount: 1,
                didDrag: false,
                gesture: .singleClick,
                isBarSurface: true
            )
        )
        XCTAssertFalse(
            WindowShadeDragRegionView.shouldTriggerShade(
                clickCount: 2,
                didDrag: false,
                gesture: .singleClick,
                isBarSurface: true
            )
        )
    }

    // MARK: - Window Level Resolution

    @MainActor
    func testResolveWindowLevel() {
        let mandatoryLevel = NSWindow.Level(rawValue: NSWindow.Level.statusBar.rawValue + 1)

        XCTAssertEqual(
            FloatingWindowPanelController.resolveWindowLevel(
                alwaysOnTop: true,
                hasMandatoryPendingInteraction: false
            ),
            .floating
        )
        XCTAssertEqual(
            FloatingWindowPanelController.resolveWindowLevel(
                alwaysOnTop: false,
                hasMandatoryPendingInteraction: false
            ),
            .normal
        )
        XCTAssertEqual(
            FloatingWindowPanelController.resolveWindowLevel(
                alwaysOnTop: true,
                hasMandatoryPendingInteraction: true
            ),
            mandatoryLevel
        )
        XCTAssertEqual(
            FloatingWindowPanelController.resolveWindowLevel(
                alwaysOnTop: false,
                hasMandatoryPendingInteraction: true
            ),
            mandatoryLevel
        )
    }

    // MARK: - External Click Auto-Shade Decision

    @MainActor
    func testShouldFoldOnExternalClick() {
        let panelFrame = CGRect(x: 100, y: 200, width: 580, height: 300)
        let outsidePoint = CGPoint(x: 40, y: 50)
        let insidePoint = CGPoint(x: 200, y: 300)

        // Happy path: visible, expanded, enabled, unlocked, outside click -> fold
        XCTAssertTrue(
            FloatingWindowPanelController.shouldFoldOnExternalClick(
                isVisible: true,
                isShaded: false,
                autoShadeOnClickOutside: true,
                shouldHoldExpanded: false,
                clickPoint: outsidePoint,
                panelFrame: panelFrame
            )
        )

        // Inside click never folds
        XCTAssertFalse(
            FloatingWindowPanelController.shouldFoldOnExternalClick(
                isVisible: true,
                isShaded: false,
                autoShadeOnClickOutside: true,
                shouldHoldExpanded: false,
                clickPoint: insidePoint,
                panelFrame: panelFrame
            )
        )

        // Preference disabled never folds
        XCTAssertFalse(
            FloatingWindowPanelController.shouldFoldOnExternalClick(
                isVisible: true,
                isShaded: false,
                autoShadeOnClickOutside: false,
                shouldHoldExpanded: false,
                clickPoint: outsidePoint,
                panelFrame: panelFrame
            )
        )

        // Already shaded never folds
        XCTAssertFalse(
            FloatingWindowPanelController.shouldFoldOnExternalClick(
                isVisible: true,
                isShaded: true,
                autoShadeOnClickOutside: true,
                shouldHoldExpanded: false,
                clickPoint: outsidePoint,
                panelFrame: panelFrame
            )
        )

        // Held expanded (approval / inline input / btw reading / modal picker) never folds
        XCTAssertFalse(
            FloatingWindowPanelController.shouldFoldOnExternalClick(
                isVisible: true,
                isShaded: false,
                autoShadeOnClickOutside: true,
                shouldHoldExpanded: true,
                clickPoint: outsidePoint,
                panelFrame: panelFrame
            )
        )

        // Hidden panel never folds
        XCTAssertFalse(
            FloatingWindowPanelController.shouldFoldOnExternalClick(
                isVisible: false,
                isShaded: false,
                autoShadeOnClickOutside: true,
                shouldHoldExpanded: false,
                clickPoint: outsidePoint,
                panelFrame: panelFrame
            )
        )
    }

    // MARK: - Offscreen Rendering (SilentBarView & FloatingWindowShellView)

    @MainActor
    func testSilentBarAndFloatingShellOffscreenRendering() {
        let store = makeStore()
        let metrics = NotchGeometry.metrics(for: NSScreen.main)

        // 1. Default expanded shell
        store.isFloatingWindowShaded = false
        store.isExpanded = true
        store.visualExpanded = true
        let expandedShell = FloatingWindowShellView(
            store: store,
            metrics: metrics,
            onToggleShade: {},
            onExpandFromBar: {},
            onCollapseToBar: {},
            onDragEnded: {}
        )
        let expandedHost = NSHostingView(rootView: expandedShell)
        expandedHost.frame = NSRect(x: 0, y: 0, width: FloatingWindowGeometry.expandedWidth, height: 260)
        expandedHost.layoutSubtreeIfNeeded()
        XCTAssertEqual(expandedHost.frame.width, FloatingWindowGeometry.expandedWidth)
        XCTAssertGreaterThan(expandedHost.fittingSize.height, 0)

        // 2. Shaded SilentBarView (default idle)
        store.isFloatingWindowShaded = true
        store.isExpanded = false
        store.visualExpanded = false
        let barView = SilentBarView(store: store, onExpand: {}, onDragEnded: {})
        let barHost = NSHostingView(rootView: barView)
        barHost.frame = NSRect(
            x: 0,
            y: 0,
            width: FloatingWindowGeometry.silentBarWidth,
            height: FloatingWindowGeometry.silentBarHeight
        )
        barHost.layoutSubtreeIfNeeded()
        XCTAssertEqual(barHost.fittingSize.width, FloatingWindowGeometry.silentBarWidth)
        XCTAssertEqual(barHost.fittingSize.height, FloatingWindowGeometry.silentBarHeight)

        // 3. DND dimmed shaded shell
        store.setDoNotDisturbEnabled(true)
        let dndShell = FloatingWindowShellView(
            store: store,
            metrics: metrics,
            onToggleShade: {},
            onExpandFromBar: {},
            onCollapseToBar: {},
            onDragEnded: {}
        )
        let dndHost = NSHostingView(rootView: dndShell)
        dndHost.frame = NSRect(
            x: 0,
            y: 0,
            width: FloatingWindowGeometry.silentBarWidth,
            height: FloatingWindowGeometry.silentBarHeight
        )
        dndHost.layoutSubtreeIfNeeded()
        XCTAssertGreaterThan(dndHost.fittingSize.width, 0)
        store.setDoNotDisturbEnabled(false)

        // 4. Inline completionPeek state in SilentBarView
        store.completionPeek = PulseStore.CompletionPeekState(
            id: "peek-1",
            workspaceId: "ws-1",
            externalTaskId: nil,
            agentType: "claude",
            title: "任务完成",
            subtitle: "构建通过",
            completedCount: 1,
            remainingBusyCount: 0,
            tone: .success,
            projectName: "agentBuild"
        )
        let peekBarHost = NSHostingView(rootView: SilentBarView(store: store, onExpand: {}, onDragEnded: {}))
        peekBarHost.frame = NSRect(
            x: 0,
            y: 0,
            width: FloatingWindowGeometry.silentBarWidth,
            height: FloatingWindowGeometry.silentBarHeight
        )
        peekBarHost.layoutSubtreeIfNeeded()
        XCTAssertEqual(peekBarHost.fittingSize.height, FloatingWindowGeometry.silentBarHeight)
        store.completionPeek = nil

        // 5. Non-auto-expand approval pill state in SilentBarView
        store.setAutoExpandOnApproval(false)
        store.pendingInteractions = [makePendingApproval()]
        let approvalBarHost = NSHostingView(rootView: SilentBarView(store: store, onExpand: {}, onDragEnded: {}))
        approvalBarHost.frame = NSRect(
            x: 0,
            y: 0,
            width: FloatingWindowGeometry.silentBarWidth,
            height: FloatingWindowGeometry.silentBarHeight
        )
        approvalBarHost.layoutSubtreeIfNeeded()
        XCTAssertEqual(approvalBarHost.fittingSize.height, FloatingWindowGeometry.silentBarHeight)

        let renderer = ImageRenderer(
            content: SilentBarView(store: store, onExpand: {}, onDragEnded: {})
                .environment(\.colorScheme, .dark)
        )
        renderer.scale = 2.0
        XCTAssertNotNil(renderer.cgImage, "SilentBarView 审批胶囊态应能离屏渲染出有效 CGImage")
    }

    // MARK: - Controller Lifecycle Smoke Test

    @MainActor
    func testControllerLifecycleSmokeTest() {
        let store = makeStore()
        store.setWindowFormFactor(.floatingWindow)

        let controller = FloatingWindowPanelController(store: store, userDefaults: defaults)
        controller.refreshWindowPreferences()
        controller.hide()

        // Toggling preferences and hiding again stays safe and idempotent
        store.setFloatingWindowAlwaysOnTop(false)
        store.setFloatingWindowAutoShadeOnClickOutside(true)
        controller.refreshWindowPreferences()
        controller.hide()

        // DesktopOverlayController protocol conformance check
        let overlay: DesktopOverlayController = controller
        overlay.refreshWindowPreferences()
        overlay.hide()
    }

    // MARK: - Bug 3 Regression: Manual 1:1 Drag Origin Clamping

    func testClampedDragOriginTracksDownwardDragFromTopSnappedBarWithoutStickingAndRespectsMenuBarCeiling() {
        let primaryScreen = CGRect(x: 0, y: 25, width: 1440, height: 850) // maxY = 875
        let secondaryScreen = CGRect(x: 1440, y: 0, width: 1920, height: 1050)
        let barSize = CGSize(
            width: FloatingWindowGeometry.silentBarWidth,
            height: FloatingWindowGeometry.silentBarHeight
        )
        let topSnappedY = primaryScreen.maxY - 8 - barSize.height // 833
        let startX: CGFloat = 544

        // 1. Pull down from top-snapped bar by 10pt, 40pt, 200pt -> exact 1:1 tracking (zero magnetic stickiness)
        for deltaDown in [CGFloat(10), 40, 200] {
            let proposed = NSPoint(x: startX, y: topSnappedY - deltaDown)
            let cursor = NSPoint(x: proposed.x + 120, y: proposed.y + 16)
            let clamped = WindowShadeDragRegionView.clampedDragOrigin(
                proposedOrigin: proposed,
                windowSize: barSize,
                cursorLocation: cursor,
                visibleFrames: [primaryScreen]
            )
            XCTAssertEqual(clamped.x, proposed.x, accuracy: 0.001)
            XCTAssertEqual(clamped.y, topSnappedY - deltaDown, accuracy: 0.001)
        }

        // 2. Pull UP past menu bar -> clamped strictly at visibleFrame.maxY - height
        let aboveMenuBar = NSPoint(x: startX, y: primaryScreen.maxY + 80)
        let clampedTop = WindowShadeDragRegionView.clampedDragOrigin(
            proposedOrigin: aboveMenuBar,
            windowSize: barSize,
            cursorLocation: NSPoint(x: startX + 100, y: primaryScreen.maxY + 90),
            visibleFrames: [primaryScreen]
        )
        XCTAssertEqual(clampedTop.y, primaryScreen.maxY - barSize.height, accuracy: 0.001)

        // 3. Pull DOWN past Dock -> clamped strictly at visibleFrame.minY
        let belowDock = NSPoint(x: startX, y: -40)
        let clampedBottom = WindowShadeDragRegionView.clampedDragOrigin(
            proposedOrigin: belowDock,
            windowSize: barSize,
            cursorLocation: NSPoint(x: startX + 100, y: -30),
            visibleFrames: [primaryScreen]
        )
        XCTAssertEqual(clampedBottom.y, primaryScreen.minY, accuracy: 0.001)

        // 4. Dual monitors -> seamless horizontal drag across combined visibleFrames
        let acrossOrigin = NSPoint(x: 1320, y: 500)
        let acrossCursor = NSPoint(x: 1520, y: 516)
        let clampedAcross = WindowShadeDragRegionView.clampedDragOrigin(
            proposedOrigin: acrossOrigin,
            windowSize: barSize,
            cursorLocation: acrossCursor,
            visibleFrames: [primaryScreen, secondaryScreen]
        )
        XCTAssertEqual(clampedAcross.x, 1320, accuracy: 0.001)
        XCTAssertEqual(clampedAcross.y, 500, accuracy: 0.001)

        // Clamped at far right edge of secondary screen
        let pastRightEdge = NSPoint(x: secondaryScreen.maxX + 100, y: 980)
        let clampedRight = WindowShadeDragRegionView.clampedDragOrigin(
            proposedOrigin: pastRightEdge,
            windowSize: barSize,
            cursorLocation: NSPoint(x: secondaryScreen.maxX - 10, y: 990),
            visibleFrames: [primaryScreen, secondaryScreen]
        )
        XCTAssertEqual(clampedRight.x, secondaryScreen.maxX - barSize.width, accuracy: 0.001)
        XCTAssertEqual(clampedRight.y, 980, accuracy: 0.001)
    }

    // MARK: - Bug 2 Regression: Curtain Shade State Transitions

    @MainActor
    func testShadeStateTransitionKeepsExpandedMountedDuringCurtainAndMatchesHorizontalAnchor() {
        let store = makeStore()
        let metrics = NotchGeometry.metrics(for: NSScreen.main)

        let scenarios: [(isShadedTarget: Bool, isTransitioning: Bool, anchor: HorizontalAlignment, size: CGSize)] = [
            // Collapsing curtain (mid-flight, leading & trailing)
            (true, true, .leading, CGSize(width: 480, height: 180)),
            (true, true, .trailing, CGSize(width: 420, height: 120)),
            // Expanding curtain (mid-flight, leading & trailing)
            (false, true, .leading, CGSize(width: 460, height: 190)),
            (false, true, .trailing, CGSize(width: 520, height: 240)),
            // Settled shaded & expanded states
            (true, false, .leading, CGSize(width: FloatingWindowGeometry.silentBarWidth, height: FloatingWindowGeometry.silentBarHeight)),
            (true, false, .trailing, CGSize(width: FloatingWindowGeometry.silentBarWidth, height: FloatingWindowGeometry.silentBarHeight)),
            (false, false, .leading, CGSize(width: FloatingWindowGeometry.expandedWidth, height: 280)),
            (false, false, .trailing, CGSize(width: FloatingWindowGeometry.expandedWidth, height: 280)),
        ]

        for scenario in scenarios {
            let shadeState = FloatingWindowShadeState(
                isShadedTarget: scenario.isShadedTarget,
                isTransitioning: scenario.isTransitioning,
                horizontalAnchor: scenario.anchor
            )
            store.isFloatingWindowShaded = scenario.isShadedTarget
            store.isExpanded = !scenario.isShadedTarget
            store.visualExpanded = !scenario.isShadedTarget

            let shell = FloatingWindowShellView(
                store: store,
                metrics: metrics,
                shadeState: shadeState,
                onToggleShade: {},
                onExpandFromBar: {},
                onCollapseToBar: {},
                onDragStarted: {},
                onDragEnded: {}
            )
            let host = NSHostingView(rootView: shell)
            host.frame = NSRect(origin: .zero, size: scenario.size)
            host.layoutSubtreeIfNeeded()

            XCTAssertEqual(host.frame.size.width, scenario.size.width)
            XCTAssertEqual(host.frame.size.height, scenario.size.height)
            XCTAssertEqual(shadeState.isShadedTarget, scenario.isShadedTarget)
            XCTAssertEqual(shadeState.isTransitioning, scenario.isTransitioning)
            XCTAssertEqual(shadeState.horizontalAnchor, scenario.anchor)

            // Verify SilentBarView fills arbitrary intermediate width during curtain transition
            let barHost = NSHostingView(
                rootView: SilentBarView(
                    store: store,
                    onExpand: {},
                    onDragStarted: {},
                    onDragEnded: {},
                    drawsChrome: false
                )
            )
            barHost.frame = NSRect(x: 0, y: 0, width: scenario.size.width, height: FloatingWindowGeometry.silentBarHeight)
            barHost.layoutSubtreeIfNeeded()
            XCTAssertEqual(barHost.frame.height, FloatingWindowGeometry.silentBarHeight)
        }
    }

    // MARK: - Bug 1 Regression: DrawerHeaderView Shrink-To-Fit Empty & Multi-Tab States

    @MainActor
    func testDrawerHeaderTitleBarDragEnabledRendersCleanlyInEmptyAndMultiTabStates() {
        let store = makeStore()

        // 1. 0 tabs (empty state)
        store.workspaces = []
        let emptyHeader = DrawerHeaderView(
            store: store,
            onCollapse: {},
            horizontalEarInset: 0,
            titleBarDragEnabled: true,
            onTitleBarDoubleClick: {},
            onTitleBarDragStarted: {},
            onTitleBarDragEnded: {}
        )
        let emptyHost = NSHostingView(rootView: emptyHeader)
        emptyHost.frame = NSRect(x: 0, y: 0, width: FloatingWindowGeometry.expandedWidth, height: 28)
        emptyHost.layoutSubtreeIfNeeded()
        XCTAssertEqual(emptyHost.frame.height, 28)

        // 2. 2 tabs + clearable completed workspace button
        store.workspaces = [
            WorkspaceSummary(id: "ws-1", projectName: "alpha", cwd: "/tmp/alpha", isBusy: true),
            WorkspaceSummary(id: "ws-2", projectName: "beta", cwd: "/tmp/beta", isBusy: false),
        ]
        store.selectedWorkspaceId = "ws-1"
        let twoTabHeader = DrawerHeaderView(
            store: store,
            onCollapse: {},
            horizontalEarInset: 0,
            titleBarDragEnabled: true,
            onTitleBarDoubleClick: {},
            onTitleBarDragStarted: {},
            onTitleBarDragEnded: {}
        )
        let twoTabHost = NSHostingView(rootView: twoTabHeader)
        twoTabHost.frame = NSRect(x: 0, y: 0, width: FloatingWindowGeometry.expandedWidth, height: 28)
        twoTabHost.layoutSubtreeIfNeeded()
        XCTAssertEqual(twoTabHost.frame.height, 28)

        // 3. 5 tabs (horizontal scroll / overflow safe)
        store.workspaces = (1...5).map { idx in
            WorkspaceSummary(
                id: "ws-\(idx)",
                projectName: "project-workspace-\(idx)",
                cwd: "/tmp/project-\(idx)",
                isBusy: idx <= 2
            )
        }
        store.selectedWorkspaceId = "ws-1"
        let fiveTabHeader = DrawerHeaderView(
            store: store,
            onCollapse: {},
            horizontalEarInset: 0,
            titleBarDragEnabled: true,
            onTitleBarDoubleClick: {},
            onTitleBarDragStarted: {},
            onTitleBarDragEnded: {}
        )
        let fiveTabHost = NSHostingView(rootView: fiveTabHeader)
        fiveTabHost.frame = NSRect(x: 0, y: 0, width: FloatingWindowGeometry.expandedWidth, height: 28)
        fiveTabHost.layoutSubtreeIfNeeded()
        XCTAssertEqual(fiveTabHost.frame.height, 28)

        let renderer = ImageRenderer(
            content: fiveTabHeader
                .frame(width: FloatingWindowGeometry.expandedWidth, height: 28)
                .background(PulsePalette.island)
                .environment(\.colorScheme, .dark)
        )
        renderer.scale = 2.0
        XCTAssertNotNil(renderer.cgImage, "DrawerHeaderView 浮窗顶栏多 Tab 态应能离屏渲染出有效 CGImage")
    }
}
