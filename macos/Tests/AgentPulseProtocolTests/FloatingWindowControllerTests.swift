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

        // Expanded title bar symmetrically follows the configured expand/collapse gesture
        XCTAssertFalse(
            WindowShadeDragRegionView.shouldTriggerShade(
                clickCount: 1,
                didDrag: false,
                gesture: .doubleClick,
                isBarSurface: false
            )
        )
        XCTAssertTrue(
            WindowShadeDragRegionView.shouldTriggerShade(
                clickCount: 2,
                didDrag: false,
                gesture: .doubleClick,
                isBarSurface: false
            )
        )
        XCTAssertTrue(
            WindowShadeDragRegionView.shouldTriggerShade(
                clickCount: 1,
                didDrag: false,
                gesture: .singleClick,
                isBarSurface: false
            )
        )
        XCTAssertFalse(
            WindowShadeDragRegionView.shouldTriggerShade(
                clickCount: 2,
                didDrag: false,
                gesture: .singleClick,
                isBarSurface: false
            )
        )
        XCTAssertFalse(
            WindowShadeDragRegionView.shouldTriggerShade(
                clickCount: 3,
                didDrag: false,
                gesture: .doubleClick,
                isBarSurface: false
            )
        )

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
        let topMenuBarLevel = NSWindow.Level(rawValue: NSWindow.Level.statusBar.rawValue + 2)
        XCTAssertEqual(
            FloatingWindowPanelController.resolveWindowLevel(
                alwaysOnTop: true,
                hasMandatoryPendingInteraction: false,
                isInTopMenuBarZone: true
            ),
            topMenuBarLevel
        )
        XCTAssertEqual(
            FloatingWindowPanelController.resolveWindowLevel(
                alwaysOnTop: false,
                hasMandatoryPendingInteraction: false,
                isInTopMenuBarZone: true
            ),
            topMenuBarLevel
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
            shadeState: FloatingWindowShadeState(isShadedTarget: false),
            onToggleShade: {},
            onExpandFromBar: {},
            onCollapseToBar: {},
            onDragStarted: nil,
            onDragMoved: nil,
            onDragEnded: {},
            onSideStripHoverChanged: nil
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
            shadeState: FloatingWindowShadeState(isShadedTarget: true),
            onToggleShade: {},
            onExpandFromBar: {},
            onCollapseToBar: {},
            onDragStarted: nil,
            onDragMoved: nil,
            onDragEnded: {},
            onSideStripHoverChanged: nil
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
                onDragMoved: nil,
                onDragEnded: {},
                onSideStripHoverChanged: nil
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

    @MainActor
    func testWindowShadeCurtainMidFlightOffscreenRenderingWithLocalRects() {
        let store = makeStore()
        let metrics = NotchGeometry.metrics(for: NSScreen.main)
        let expandedRect = CGRect(x: 0, y: 0, width: FloatingWindowGeometry.expandedWidth, height: 300)
        let barRect = CGRect(
            x: 0,
            y: 0,
            width: FloatingWindowGeometry.silentBarWidth,
            height: FloatingWindowGeometry.silentBarHeight
        )
        let rightBarRect = CGRect(
            x: expandedRect.width - FloatingWindowGeometry.silentBarWidth,
            y: 0,
            width: FloatingWindowGeometry.silentBarWidth,
            height: FloatingWindowGeometry.silentBarHeight
        )

        let cases: [(name: String, bar: CGRect, progress: CGFloat, collapsing: Bool, docked: FloatingDockEdge)] = [
            ("expand-rail-lead", barRect, 0.30, false, .none),
            ("expand-mid-drop", rightBarRect, 0.55, false, .right),
            ("collapse-mid-retract", barRect, 0.45, true, .left),
            ("collapse-rail-shrink", barRect, 0.18, true, .none),
        ]

        for testCase in cases {
            let shadeState = FloatingWindowShadeState(
                isShadedTarget: testCase.collapsing,
                isTransitioning: true,
                horizontalAnchor: testCase.docked == .right ? .trailing : .leading,
                dockedEdge: testCase.docked,
                curtainProgress: testCase.progress,
                isCollapsingCurtain: testCase.collapsing,
                curtainBarLocalRect: testCase.bar,
                curtainExpandedLocalRect: expandedRect
            )
            store.isFloatingWindowShaded = testCase.collapsing
            store.isExpanded = !testCase.collapsing
            store.visualExpanded = !testCase.collapsing

            let shell = FloatingWindowShellView(
                store: store,
                metrics: metrics,
                shadeState: shadeState,
                onToggleShade: {},
                onExpandFromBar: {},
                onCollapseToBar: {},
                onDragStarted: {},
                onDragMoved: nil,
                onDragEnded: {},
                onSideStripHoverChanged: nil
            )
            .frame(width: expandedRect.width, height: expandedRect.height)

            let host = NSHostingView(rootView: shell)
            host.frame = NSRect(origin: .zero, size: expandedRect.size)
            host.layoutSubtreeIfNeeded()
            XCTAssertEqual(host.frame.size, expandedRect.size, "\(testCase.name) 卷帘画布尺寸必须恒定零 resize")

            let renderer = ImageRenderer(content: shell.environment(\.colorScheme, .dark))
            renderer.scale = 1.0
            XCTAssertNotNil(renderer.cgImage, "\(testCase.name) 卷帘中途帧应离屏渲染出有效 CGImage")
        }

        // Verify AnimatableUnevenRoundedRect corner radius morphing stays finite & non-empty
        let barRadii = FloatingWindowShellView.cornerRadii(isShaded: true, dockedEdge: .none, isSideStripCollapsed: false)
        let leftRadii = FloatingWindowShellView.cornerRadii(isShaded: true, dockedEdge: .left, isSideStripCollapsed: false)
        var shape = AnimatableUnevenRoundedRect(radii: barRadii)
        shape.animatableData = AnimatablePair(
            AnimatablePair(leftRadii.topLeading, leftRadii.bottomLeading),
            AnimatablePair(leftRadii.bottomTrailing, leftRadii.topTrailing)
        )
        let bounds = shape.path(in: barRect).boundingRect
        XCTAssertEqual(bounds.size.width, barRect.width, accuracy: 0.5)
        XCTAssertEqual(bounds.size.height, barRect.height, accuracy: 0.5)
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

    // MARK: - Side-Edge Strip Auto-Collapse Matrix

    @MainActor
    func testShouldAutoCollapseToSideStripMatrix() {
        // Happy paths: left & right side edges while visible, shaded, magnetic enabled, idle
        XCTAssertTrue(
            FloatingWindowPanelController.shouldAutoCollapseToSideStrip(
                isVisible: true,
                isShaded: true,
                dockedEdge: .left,
                magneticSnapEnabled: true,
                isUserDragging: false,
                isHovered: false,
                hasAlivePendingInteraction: false,
                isAlerting: false,
                hasActiveCompletionPeek: false
            )
        )
        XCTAssertTrue(
            FloatingWindowPanelController.shouldAutoCollapseToSideStrip(
                isVisible: true,
                isShaded: true,
                dockedEdge: .right,
                magneticSnapEnabled: true,
                isUserDragging: false,
                isHovered: false,
                hasAlivePendingInteraction: false,
                isAlerting: false,
                hasActiveCompletionPeek: false
            )
        )

        // Non-side edges never collapse to side strip
        for edge in [FloatingDockEdge.none, .top, .bottom] {
            XCTAssertFalse(
                FloatingWindowPanelController.shouldAutoCollapseToSideStrip(
                    isVisible: true,
                    isShaded: true,
                    dockedEdge: edge,
                    magneticSnapEnabled: true,
                    isUserDragging: false,
                    isHovered: false,
                    hasAlivePendingInteraction: false,
                    isAlerting: false,
                    hasActiveCompletionPeek: false
                ),
                "dockedEdge=\(edge) must not auto-collapse to side strip"
            )
        }

        // Guard flags that must block collapse
        XCTAssertFalse(
            FloatingWindowPanelController.shouldAutoCollapseToSideStrip(
                isVisible: false, isShaded: true, dockedEdge: .left, magneticSnapEnabled: true,
                isUserDragging: false, isHovered: false, hasAlivePendingInteraction: false,
                isAlerting: false, hasActiveCompletionPeek: false
            )
        )
        XCTAssertFalse(
            FloatingWindowPanelController.shouldAutoCollapseToSideStrip(
                isVisible: true, isShaded: false, dockedEdge: .left, magneticSnapEnabled: true,
                isUserDragging: false, isHovered: false, hasAlivePendingInteraction: false,
                isAlerting: false, hasActiveCompletionPeek: false
            )
        )
        XCTAssertFalse(
            FloatingWindowPanelController.shouldAutoCollapseToSideStrip(
                isVisible: true, isShaded: true, dockedEdge: .left, magneticSnapEnabled: false,
                isUserDragging: false, isHovered: false, hasAlivePendingInteraction: false,
                isAlerting: false, hasActiveCompletionPeek: false
            )
        )
        XCTAssertFalse(
            FloatingWindowPanelController.shouldAutoCollapseToSideStrip(
                isVisible: true, isShaded: true, dockedEdge: .right, magneticSnapEnabled: true,
                isUserDragging: true, isHovered: false, hasAlivePendingInteraction: false,
                isAlerting: false, hasActiveCompletionPeek: false
            )
        )
        XCTAssertFalse(
            FloatingWindowPanelController.shouldAutoCollapseToSideStrip(
                isVisible: true, isShaded: true, dockedEdge: .right, magneticSnapEnabled: true,
                isUserDragging: false, isHovered: true, hasAlivePendingInteraction: false,
                isAlerting: false, hasActiveCompletionPeek: false
            )
        )
        XCTAssertFalse(
            FloatingWindowPanelController.shouldAutoCollapseToSideStrip(
                isVisible: true, isShaded: true, dockedEdge: .left, magneticSnapEnabled: true,
                isUserDragging: false, isHovered: false, hasAlivePendingInteraction: true,
                isAlerting: false, hasActiveCompletionPeek: false
            )
        )
        XCTAssertFalse(
            FloatingWindowPanelController.shouldAutoCollapseToSideStrip(
                isVisible: true, isShaded: true, dockedEdge: .left, magneticSnapEnabled: true,
                isUserDragging: false, isHovered: false, hasAlivePendingInteraction: false,
                isAlerting: true, hasActiveCompletionPeek: false
            )
        )
        XCTAssertFalse(
            FloatingWindowPanelController.shouldAutoCollapseToSideStrip(
                isVisible: true, isShaded: true, dockedEdge: .right, magneticSnapEnabled: true,
                isUserDragging: false, isHovered: false, hasAlivePendingInteraction: false,
                isAlerting: false, hasActiveCompletionPeek: true
            )
        )
    }

    // MARK: - Magnetic Accent Color Mapping

    @MainActor
    func testResolvedMagneticAccentColorMapping() {
        func makeSnapshot(
            isAlerting: Bool = false,
            isWaitingUser: Bool = false,
            isBusy: Bool = false
        ) -> CollapsedStatusSnapshot {
            CollapsedStatusSnapshot(
                pulseColor: PulsePalette.sky,
                dotMotionStyle: .still,
                activeWorkspace: nil,
                workerCount: 0,
                isAlerting: isAlerting,
                isWaitingUser: isWaitingUser,
                isWatching: false,
                isBusy: isBusy,
                hasActiveFileConflict: false,
                statusSummaryText: ""
            )
        }

        XCTAssertEqual(
            FloatingWindowPanelController.resolvedMagneticAccentColor(for: makeSnapshot(isAlerting: true, isWaitingUser: true, isBusy: true)),
            PulsePalette.coral
        )
        XCTAssertEqual(
            FloatingWindowPanelController.resolvedMagneticAccentColor(for: makeSnapshot(isWaitingUser: true, isBusy: true)),
            PulsePalette.amber
        )
        XCTAssertEqual(
            FloatingWindowPanelController.resolvedMagneticAccentColor(for: makeSnapshot(isBusy: true)),
            PulsePalette.emerald
        )
        XCTAssertEqual(
            FloatingWindowPanelController.resolvedMagneticAccentColor(for: makeSnapshot()),
            PulsePalette.sky
        )
    }

    @MainActor
    func testUniformMagneticHapticCooldownSuppressesRapidStackedPulses() {
        XCTAssertTrue(
            FloatingWindowPanelController.shouldPerformMagneticHaptic(
                now: 10.0,
                lastPerformedAt: 0,
                minInterval: 0.12
            )
        )
        XCTAssertFalse(
            FloatingWindowPanelController.shouldPerformMagneticHaptic(
                now: 10.05,
                lastPerformedAt: 10.0,
                minInterval: 0.12
            )
        )
        XCTAssertFalse(
            FloatingWindowPanelController.shouldPerformMagneticHaptic(
                now: 10.08,
                lastPerformedAt: 10.0,
                minInterval: 0.09
            )
        )
        XCTAssertTrue(
            FloatingWindowPanelController.shouldPerformMagneticHaptic(
                now: 10.10,
                lastPerformedAt: 10.0,
                minInterval: 0.09
            )
        )
        XCTAssertTrue(
            FloatingWindowPanelController.shouldPerformMagneticHaptic(
                now: 10.13,
                lastPerformedAt: 10.0,
                minInterval: 0.12
            )
        )
    }

    // MARK: - WindowShadeDragRegionView onDragMoved Hook & Zero Regression

    @MainActor
    func testWindowShadeDragRegionOnDragMovedHook() {
        var captured: (origin: NSPoint, cursor: NSPoint, size: CGSize)?
        let expectedOverride = NSPoint(x: 42, y: 84)
        let region = WindowShadeDragRegionView(
            triggerOnSingleClick: true,
            dragThreshold: 4,
            onTrigger: {},
            onDragStarted: {},
            onDragMoved: { origin, cursor, size in
                captured = (origin, cursor, size)
                return expectedOverride
            },
            onDragEnded: {}
        )
        let nsView = WindowShadeDragRegionNSView()
        nsView.onDragMoved = region.onDragMoved
        let result = nsView.onDragMoved?(
            NSPoint(x: 100, y: 200),
            NSPoint(x: 150, y: 215),
            CGSize(width: FloatingWindowGeometry.silentBarWidth, height: FloatingWindowGeometry.silentBarHeight)
        )
        XCTAssertEqual(result, expectedOverride)
        XCTAssertEqual(captured?.origin, NSPoint(x: 100, y: 200))
        XCTAssertEqual(captured?.cursor, NSPoint(x: 150, y: 215))
        XCTAssertEqual(
            captured?.size,
            CGSize(width: FloatingWindowGeometry.silentBarWidth, height: FloatingWindowGeometry.silentBarHeight)
        )

        // DrawerHeaderView & ExpandedDrawerView optional hook passthrough compiles and keeps default nil
        let store = makeStore()
        let metrics = NotchGeometry.metrics(for: NSScreen.main)
        let headerWithHook = DrawerHeaderView(
            store: store,
            onCollapse: {},
            horizontalEarInset: 0,
            titleBarDragEnabled: true,
            onTitleBarDoubleClick: {},
            onTitleBarDragStarted: {},
            onTitleBarDragMoved: { origin, _, _ in origin },
            onTitleBarDragEnded: {}
        )
        XCTAssertTrue(headerWithHook.onTitleBarDragMoved != nil)

        let drawerWithHook = ExpandedDrawerView(
            store: store,
            metrics: metrics,
            onCollapse: {},
            titleBarDragEnabled: true,
            onTitleBarDragMoved: { origin, _, _ in origin }
        )
        XCTAssertTrue(drawerWithHook.onTitleBarDragMoved != nil)

        // Zero regression on existing clampedDragOrigin pure clamping
        let screen = CGRect(x: 0, y: 0, width: 1440, height: 900)
        let barSize = CGSize(width: 352, height: 34)
        let clamped = WindowShadeDragRegionView.clampedDragOrigin(
            proposedOrigin: NSPoint(x: 500, y: 1000),
            windowSize: barSize,
            cursorLocation: NSPoint(x: 600, y: 890),
            visibleFrames: [screen]
        )
        XCTAssertEqual(clamped.x, 500, accuracy: 0.001)
        XCTAssertEqual(clamped.y, 900 - 34, accuracy: 0.001)
    }

    // MARK: - Five-Finger Gesture & Dock Exposé Suppression

    func testTrackpadGestureSuppressionStateLifecycleAndScrollTolerance() {
        var state = TrackpadGestureSuppressionState()
        XCTAssertFalse(state.isHoverWakeSuppressed(at: 100.0, dockOverlayActive: false))
        XCTAssertFalse(state.isClickWakeSuppressed(at: 100.0, dockOverlayActive: false))

        // Active generic gesture (e.g. start of 5-finger spread or 2-finger scroll) blocks both hover & click
        state.recordBeginGesture(at: 100.0)
        XCTAssertTrue(state.isHoverWakeSuppressed(at: 100.2, dockOverlayActive: false))
        XCTAssertTrue(state.isClickWakeSuppressed(at: 100.2, dockOverlayActive: false))

        // Safety auto-expire if system Exposé swallows endGesture
        XCTAssertFalse(state.isHoverWakeSuppressed(at: 101.6, dockOverlayActive: false))
        XCTAssertFalse(state.isClickWakeSuppressed(at: 101.6, dockOverlayActive: false))

        // End of generic gesture: brief 160ms hover settle, does NOT block normal click
        state.recordEndGesture(at: 100.3)
        XCTAssertTrue(state.isHoverWakeSuppressed(at: 100.40, dockOverlayActive: false))
        XCTAssertFalse(state.isClickWakeSuppressed(at: 100.40, dockOverlayActive: false))
        XCTAssertFalse(state.isHoverWakeSuppressed(at: 100.50, dockOverlayActive: false))

        // Specific pinch / spread / swipe / space change: full 450ms cooldown blocks both hover & click
        state.recordSpecificGesture(at: 200.0)
        XCTAssertTrue(state.isHoverWakeSuppressed(at: 200.30, dockOverlayActive: false))
        XCTAssertTrue(state.isClickWakeSuppressed(at: 200.30, dockOverlayActive: false))
        XCTAssertFalse(state.isHoverWakeSuppressed(at: 200.50, dockOverlayActive: false))
        XCTAssertFalse(state.isClickWakeSuppressed(at: 200.50, dockOverlayActive: false))

        // Active Dock Show Desktop / Launchpad / Mission Control overlay always suppresses
        XCTAssertTrue(state.isHoverWakeSuppressed(at: 300.0, dockOverlayActive: true))
        XCTAssertTrue(state.isClickWakeSuppressed(at: 300.0, dockOverlayActive: true))
    }

    func testDockSystemOverlayDetectorIgnoresWallpaperAndNormalDockBar() {
        let dockPid: pid_t = 4242
        let screenFrames = [
            CGRect(x: 0, y: 0, width: 1920, height: 1080),
            CGRect(x: -1728, y: -37, width: 1728, height: 1117),
        ]
        let primaryMaxY: CGFloat = 1080

        // Wallpaper (negative layer) + normal Dock bar (thin strip at bottom) -> NOT active
        let normalWindows: [[String: Any]] = [
            [
                kCGWindowOwnerPID as String: NSNumber(value: dockPid),
                kCGWindowLayer as String: NSNumber(value: -2_147_483_624),
                kCGWindowAlpha as String: NSNumber(value: 1.0),
                kCGWindowBounds as String: ["X": 0.0, "Y": 0.0, "Width": 1920.0, "Height": 1080.0],
            ],
            [
                kCGWindowOwnerPID as String: NSNumber(value: dockPid),
                kCGWindowLayer as String: NSNumber(value: 20),
                kCGWindowAlpha as String: NSNumber(value: 1.0),
                kCGWindowBounds as String: ["X": 200.0, "Y": 1010.0, "Width": 1200.0, "Height": 70.0],
            ],
        ]
        XCTAssertFalse(
            DockSystemOverlayDetector.isDockSystemOverlayActive(
                in: normalWindows,
                dockPid: dockPid,
                screenFrames: screenFrames,
                primaryScreenMaxY: primaryMaxY
            )
        )

        // Fullscreen Dock Launchpad / Show Desktop / Exposé overlay on Built-in display (layer 20) -> active
        let exposeWindows: [[String: Any]] = normalWindows + [
            [
                kCGWindowOwnerPID as String: NSNumber(value: dockPid),
                kCGWindowLayer as String: NSNumber(value: 20),
                kCGWindowAlpha as String: NSNumber(value: 1.0),
                kCGWindowBounds as String: ["X": -1728.0, "Y": 0.0, "Width": 1728.0, "Height": 1117.0],
            ],
        ]
        XCTAssertTrue(
            DockSystemOverlayDetector.isDockSystemOverlayActive(
                in: exposeWindows,
                dockPid: dockPid,
                screenFrames: screenFrames,
                primaryScreenMaxY: primaryMaxY
            )
        )
    }

    @MainActor
    func testWindowShadeClickAndSideStripHoverRespectGestureSuppression() {
        XCTAssertFalse(
            WindowShadeDragRegionView.shouldTriggerShade(
                clickCount: 1,
                didDrag: false,
                gesture: .singleClick,
                isBarSurface: true,
                suppressedByGesture: true
            )
        )
        XCTAssertFalse(
            WindowShadeDragRegionView.shouldTriggerShade(
                clickCount: 2,
                didDrag: false,
                gesture: .doubleClick,
                isBarSurface: true,
                suppressedByGesture: true
            )
        )

        XCTAssertTrue(
            FloatingWindowPanelController.shouldTriggerSideStripHoverSlideOut(
                isVisible: true,
                isHiddenForFullscreen: false,
                isUserDragging: false,
                isShaded: true,
                dockedEdge: .right,
                magneticSnapEnabled: true,
                isSideStripCollapsed: true,
                pressedMouseButtons: 0,
                isGestureSuppressed: false
            )
        )
        XCTAssertFalse(
            FloatingWindowPanelController.shouldTriggerSideStripHoverSlideOut(
                isVisible: true,
                isHiddenForFullscreen: false,
                isUserDragging: false,
                isShaded: true,
                dockedEdge: .right,
                magneticSnapEnabled: true,
                isSideStripCollapsed: true,
                pressedMouseButtons: 1,
                isGestureSuppressed: false
            )
        )
        XCTAssertFalse(
            FloatingWindowPanelController.shouldTriggerSideStripHoverSlideOut(
                isVisible: true,
                isHiddenForFullscreen: false,
                isUserDragging: false,
                isShaded: true,
                dockedEdge: .right,
                magneticSnapEnabled: true,
                isSideStripCollapsed: true,
                pressedMouseButtons: 0,
                isGestureSuppressed: true
            )
        )
    }

    // MARK: - Hover Expand Mode & Direct Side-Strip Morph

    @MainActor
    func testHoverModeDisablesClickTriggerAndUsesDirectSideStripMorph() {
        // Hover mode is strictly mutually exclusive with click expand/collapse on both surfaces
        for isBar in [false, true] {
            for clicks in [1, 2] {
                XCTAssertFalse(
                    WindowShadeDragRegionView.shouldTriggerShade(
                        clickCount: clicks,
                        didDrag: false,
                        gesture: .hover,
                        isBarSurface: isBar
                    )
                )
            }
        }

        // Direct side-strip expand (12×88 -> 580×H) skips intermediate 352×34 bar
        XCTAssertTrue(
            FloatingWindowPanelController.shouldUseDirectSideStripMorph(
                dockedEdge: .right,
                magneticSnapEnabled: true,
                expandGesture: .hover,
                isExpandingFromSideStrip: true,
                targetShaded: false,
                canAutoCollapseToSideStrip: false
            )
        )
        // Direct side-strip collapse (580×H -> 12×88) active in hover mode when strip auto-collapse eligible
        XCTAssertTrue(
            FloatingWindowPanelController.shouldUseDirectSideStripMorph(
                dockedEdge: .left,
                magneticSnapEnabled: true,
                expandGesture: .hover,
                isExpandingFromSideStrip: false,
                targetShaded: true,
                canAutoCollapseToSideStrip: true
            )
        )
        // When alert/peek prevents strip auto-collapse, collapse falls back to 352×34 bar instead of hiding status
        XCTAssertFalse(
            FloatingWindowPanelController.shouldUseDirectSideStripMorph(
                dockedEdge: .left,
                magneticSnapEnabled: true,
                expandGesture: .hover,
                isExpandingFromSideStrip: false,
                targetShaded: true,
                canAutoCollapseToSideStrip: false
            )
        )
        // Click modes keep classic bar collapse (no forced direct strip skip)
        XCTAssertFalse(
            FloatingWindowPanelController.shouldUseDirectSideStripMorph(
                dockedEdge: .right,
                magneticSnapEnabled: true,
                expandGesture: .doubleClick,
                isExpandingFromSideStrip: false,
                targetShaded: true,
                canAutoCollapseToSideStrip: true
            )
        )

        // Expanded hover cushion pins to docked bezel while cushioning open sides
        let rightDrawer = CGRect(x: 1340, y: 360, width: 580, height: 360)
        let hoverRect = FloatingWindowPanelController.expandedHoverRect(
            for: rightDrawer,
            dockedEdge: .right,
            cushion: 14
        )
        XCTAssertEqual(hoverRect.minX, 1326, accuracy: 0.001)
        XCTAssertEqual(hoverRect.maxX, 1922, accuracy: 0.001)
        XCTAssertEqual(hoverRect.minY, 346, accuracy: 0.001)
        XCTAssertEqual(hoverRect.maxY, 734, accuracy: 0.001)

        // Hover expand & leave gating matrices
        XCTAssertTrue(
            FloatingWindowPanelController.shouldScheduleHoverExpand(
                isVisible: true,
                isHiddenForFullscreen: false,
                isUserDragging: false,
                isShaded: true,
                isTransitioning: false,
                expandGesture: .hover,
                suppressUntilExit: false,
                pressedMouseButtons: 0,
                isGestureSuppressed: false,
                pointerInsideCollapsed: true
            )
        )
        XCTAssertFalse(
            FloatingWindowPanelController.shouldScheduleHoverExpand(
                isVisible: true,
                isHiddenForFullscreen: false,
                isUserDragging: false,
                isShaded: true,
                isTransitioning: false,
                expandGesture: .hover,
                suppressUntilExit: true,
                pressedMouseButtons: 0,
                isGestureSuppressed: false,
                pointerInsideCollapsed: true
            )
        )
        XCTAssertTrue(
            FloatingWindowPanelController.shouldCollapseOnHoverExit(
                isVisible: true,
                isHiddenForFullscreen: false,
                isShaded: false,
                isTransitioning: false,
                expandGesture: .hover,
                shouldHoldExpanded: false,
                pointerInsideHoverRect: false
            )
        )
        XCTAssertFalse(
            FloatingWindowPanelController.shouldCollapseOnHoverExit(
                isVisible: true,
                isHiddenForFullscreen: false,
                isShaded: false,
                isTransitioning: false,
                expandGesture: .hover,
                shouldHoldExpanded: true,
                pointerInsideHoverRect: false
            )
        )
    }

    // MARK: - Native ScrollView Drag Pass-Through & Zero-Interception Click Safety

    @MainActor
    func testScrollViewBackgroundDragRegionDoesNotInterceptNativeButtonClicks() {
        var clickCount = 0

        let hosting = FirstMouseHostingView(
            rootView: ScrollView(.vertical, showsIndicators: false) {
                VStack(alignment: .leading, spacing: 8) {
                    HStack(spacing: 8) {
                        Text("Non-interactive headline")
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .allowsHitTesting(false)
                        Button(action: { clickCount += 1 }) {
                            Text("Jump")
                                .frame(width: 44, height: 28)
                                .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                    }
                    .frame(height: 36)
                }
                .padding(14)
                .frame(width: 280, alignment: .leading)
                .background {
                    WindowShadeDragRegionView(
                        triggerOnSingleClick: false,
                        triggerGesture: .hover,
                        onTrigger: {}
                    )
                }
            }
            .frame(width: 280, height: 100)
        )
        let offscreenWindow = NSWindow(
            contentRect: NSRect(x: -20_000, y: -20_000, width: 280, height: 100),
            styleMask: [.borderless],
            backing: .buffered,
            defer: false
        )
        offscreenWindow.animationBehavior = .none
        offscreenWindow.alphaValue = 0
        hosting.frame = NSRect(x: 0, y: 0, width: 280, height: 100)
        offscreenWindow.contentView = hosting
        offscreenWindow.layoutIfNeeded()
        RunLoop.main.run(until: Date().addingTimeInterval(0.05))

        // Non-interactive headline & outer margins hit WindowShadeDragRegionNSView directly
        let marginHit = hosting.hitTest(NSPoint(x: 6, y: 68))
        XCTAssertTrue(marginHit is WindowShadeDragRegionNSView, "抽屉边距留白应直达原生 WindowShadeDragRegionNSView")
        let headlineHit = hosting.hitTest(NSPoint(x: 90, y: 68))
        XCTAssertTrue(headlineHit is WindowShadeDragRegionNSView, "非交互卡片文案应穿透至 WindowShadeDragRegionNSView")

        // Sibling Button must NOT be shadowed by WindowShadeDragRegionNSView
        let buttonHit = hosting.hitTest(NSPoint(x: 244, y: 68))
        XCTAssertFalse(buttonHit is WindowShadeDragRegionNSView, "按钮区域严禁被拖拽热区遮挡")
        XCTAssertEqual(clickCount, 0)
    }

    @MainActor
    func testHoverShrinkEnvelopeAndDeferredKeyReleaseRules() {
        // 底边上缩时锁定顶边 maxY 并延续旧包络高度，避免光标停在底栏被甩出触发二次收起
        let shrunkFrame = CGRect(x: 1340, y: 400, width: 580, height: 220)
        let envelope = FloatingWindowPanelController.effectiveHoverPanelFrame(
            actualFrame: shrunkFrame,
            resolvedExpandedHeight: 244
        )
        XCTAssertEqual(envelope.minX, 1340, accuracy: 0.001)
        XCTAssertEqual(envelope.maxY, shrunkFrame.maxY, accuracy: 0.001)
        XCTAssertEqual(envelope.minY, 376, accuracy: 0.001)
        XCTAssertEqual(envelope.height, 244, accuracy: 0.001)

        // 无缩高宽限时直接返回真实窗口框
        XCTAssertEqual(
            FloatingWindowPanelController.effectiveHoverPanelFrame(
                actualFrame: shrunkFrame,
                resolvedExpandedHeight: 220
            ),
            shrunkFrame
        )

        // 退出内联输入、动态高度缩放中或卷帘过渡中均须延后 orderOut/orderFrontRegardless 归还焦点
        XCTAssertTrue(
            FloatingWindowPanelController.shouldDeferKeyWindowRelease(
                isTransitioningShade: true,
                isDynamicHeightAnimating: false,
                wasInlineInputActive: false
            )
        )
        XCTAssertTrue(
            FloatingWindowPanelController.shouldDeferKeyWindowRelease(
                isTransitioningShade: false,
                isDynamicHeightAnimating: true,
                wasInlineInputActive: false
            )
        )
        XCTAssertTrue(
            FloatingWindowPanelController.shouldDeferKeyWindowRelease(
                isTransitioningShade: false,
                isDynamicHeightAnimating: false,
                wasInlineInputActive: true
            )
        )
        XCTAssertFalse(
            FloatingWindowPanelController.shouldDeferKeyWindowRelease(
                isTransitioningShade: false,
                isDynamicHeightAnimating: false,
                wasInlineInputActive: false
            )
        )
    }

    // MARK: - Multi-Agent Horizontal Silent Bar Ticker

    private func makeTickerWave(
        id: String,
        isRunning: Bool = true,
        agentTypes: [String] = ["claude"],
        summary: String = "正在修改视图",
        currentStepLabel: String? = nil,
        liveProgressNote: String? = nil,
        workers: [WaveWorkerSummary] = [],
        fileConflicts: [FileConflictDetail]? = nil,
        activeGuardrail: GuardrailAlert? = nil,
        externalTask: ExternalTaskContext? = nil
    ) -> WorkWave {
        WorkWave(
            id: id,
            mode: workers.count >= 2 ? .parallelWave : .singleTurn,
            title: "波次 \(id)",
            summary: summary,
            decisionNote: nil,
            userPrompt: "执行测试任务",
            agentTypes: agentTypes,
            orchestratorAgentType: nil,
            startedAt: 1_765_000_000_000,
            endedAt: isRunning ? nil : 1_765_000_010_000,
            isRunning: isRunning,
            runningWorkerCount: isRunning ? max(1, workers.filter(\.isRunning).count) : 0,
            totalWorkerCount: max(1, workers.count),
            health: .healthy,
            evidenceLevel: isRunning ? .runtimeProbed : .verifiedPass,
            actionCount: 3,
            mutationCount: 1,
            verifyPassCount: 0,
            verifyFailCount: 0,
            touchedFiles: [],
            inspectedFiles: [],
            primarySessionId: "sess-\(id)",
            primaryTurnId: id,
            turnNumber: 1,
            dominantPhase: .mutating,
            microSteps: [],
            cacheHit: nil,
            workers: workers,
            steeringGuidance: nil,
            timeline: nil,
            codeChanges: nil,
            subagents: nil,
            currentStepStartedAt: nil,
            currentStepLabel: currentStepLabel,
            activeAlertBanner: nil,
            liveProgressNote: liveProgressNote,
            planSteps: nil,
            deliveryReceipt: nil,
            activeGuardrail: activeGuardrail,
            fileConflicts: fileConflicts,
            handoffSummary: nil,
            policyViolations: nil,
            historicalTrap: nil,
            stopAttribution: nil,
            externalTask: externalTask,
            hasAiNarrative: false
        )
    }

    private func makeTickerWorker(
        sessionId: String,
        agentType: String = "pi",
        roleTitle: String,
        stageTitle: String? = nil,
        liveState: LifecycleState = .executingTool,
        isRunning: Bool = true,
        health: HealthLevel = .healthy
    ) -> WaveWorkerSummary {
        WaveWorkerSummary(
            sessionId: sessionId,
            agentType: agentType,
            role: "worker",
            roleTitle: roleTitle,
            promptSnippet: roleTitle,
            liveState: liveState,
            isRunning: isRunning,
            health: health,
            evidenceLevel: .runtimeProbed,
            turnId: "turn-\(sessionId)",
            representativeEpisodeId: nil,
            stageTitle: stageTitle,
            whatChanged: nil,
            decisionNote: nil,
            cacheHit: nil,
            startedAt: 1_765_000_000_000,
            endedAt: isRunning ? nil : 1_765_000_005_000,
            actionCount: 2,
            mutationCount: 0,
            verifyPassCount: 0,
            verifyFailCount: 0,
            microSteps: [],
            touchedFiles: [],
            inspectedFiles: [],
            steeringGuidance: nil,
            externalTask: nil
        )
    }

    private func makeTickerSession(
        sessionId: String,
        projectName: String,
        agentType: String = "claude",
        liveState: LifecycleState = .executingTool,
        health: HealthLevel = .healthy,
        headline: String = "正在跑测试",
        activeToolSummary: String? = nil
    ) -> LiveSessionSnapshot {
        LiveSessionSnapshot(
            sessionId: sessionId,
            agentType: agentType,
            cwd: "/tmp/\(projectName)",
            projectName: projectName,
            isActive: liveState.isBusy || liveState == .waitingUser || health == .alert,
            lastActivityAt: 1_765_000_000_000,
            liveState: liveState,
            headline: headline,
            activeTool: activeToolSummary.map {
                ActiveToolStatus(toolName: "Bash", startedAt: 1_765_000_000_000, toolSummary: $0)
            },
            projection: SessionProjection(
                sessionId: sessionId,
                agentType: agentType,
                cwd: "/tmp/\(projectName)",
                lifecycleState: liveState,
                health: health,
                currentTurnPrompt: headline,
                episodes: [],
                turns: [],
                alerts: [],
                steeringGuidance: nil,
                annotations: [],
                summary: .empty
            )
        )
    }

    func testSilentBarTickerShouldRotateMatrix() {
        // Horizontal / free-floating edges rotate when all guards pass
        for edge in [FloatingDockEdge.none, .top, .bottom] {
            XCTAssertTrue(
                SilentBarTickerBuilder.shouldRotate(
                    dockedEdge: edge,
                    itemCount: 2,
                    showsApprovalPill: false,
                    hasCompletionPeek: false,
                    isHovered: false,
                    reduceMotion: false,
                    isDndRetracted: false,
                    isPanelVisible: true,
                    isTransitioning: false
                ),
                "edge=\(edge) should rotate with >=2 active items"
            )
        }

        // Side edges never rotate
        for edge in [FloatingDockEdge.left, .right] {
            XCTAssertFalse(
                SilentBarTickerBuilder.shouldRotate(
                    dockedEdge: edge,
                    itemCount: 3,
                    showsApprovalPill: false,
                    hasCompletionPeek: false,
                    isHovered: false,
                    reduceMotion: false,
                    isDndRetracted: false,
                    isPanelVisible: true,
                    isTransitioning: false
                ),
                "side edge=\(edge) must not rotate"
            )
        }

        // Fewer than 2 items never rotates
        XCTAssertFalse(
            SilentBarTickerBuilder.shouldRotate(
                dockedEdge: .none, itemCount: 0, showsApprovalPill: false,
                hasCompletionPeek: false, isHovered: false, reduceMotion: false,
                isDndRetracted: false, isPanelVisible: true, isTransitioning: false
            )
        )
        XCTAssertFalse(
            SilentBarTickerBuilder.shouldRotate(
                dockedEdge: .none, itemCount: 1, showsApprovalPill: false,
                hasCompletionPeek: false, isHovered: false, reduceMotion: false,
                isDndRetracted: false, isPanelVisible: true, isTransitioning: false
            )
        )

        // Every stop condition cancels rotation
        XCTAssertFalse(
            SilentBarTickerBuilder.shouldRotate(
                dockedEdge: .none, itemCount: 2, showsApprovalPill: true,
                hasCompletionPeek: false, isHovered: false, reduceMotion: false,
                isDndRetracted: false, isPanelVisible: true, isTransitioning: false
            )
        )
        XCTAssertFalse(
            SilentBarTickerBuilder.shouldRotate(
                dockedEdge: .none, itemCount: 2, showsApprovalPill: false,
                hasCompletionPeek: true, isHovered: false, reduceMotion: false,
                isDndRetracted: false, isPanelVisible: true, isTransitioning: false
            )
        )
        XCTAssertFalse(
            SilentBarTickerBuilder.shouldRotate(
                dockedEdge: .none, itemCount: 2, showsApprovalPill: false,
                hasCompletionPeek: false, isHovered: true, reduceMotion: false,
                isDndRetracted: false, isPanelVisible: true, isTransitioning: false
            )
        )
        XCTAssertFalse(
            SilentBarTickerBuilder.shouldRotate(
                dockedEdge: .none, itemCount: 2, showsApprovalPill: false,
                hasCompletionPeek: false, isHovered: false, reduceMotion: true,
                isDndRetracted: false, isPanelVisible: true, isTransitioning: false
            )
        )
        XCTAssertFalse(
            SilentBarTickerBuilder.shouldRotate(
                dockedEdge: .none, itemCount: 2, showsApprovalPill: false,
                hasCompletionPeek: false, isHovered: false, reduceMotion: false,
                isDndRetracted: true, isPanelVisible: true, isTransitioning: false
            )
        )
        XCTAssertFalse(
            SilentBarTickerBuilder.shouldRotate(
                dockedEdge: .none, itemCount: 2, showsApprovalPill: false,
                hasCompletionPeek: false, isHovered: false, reduceMotion: false,
                isDndRetracted: false, isPanelVisible: false, isTransitioning: false
            )
        )
        XCTAssertFalse(
            SilentBarTickerBuilder.shouldRotate(
                dockedEdge: .none, itemCount: 2, showsApprovalPill: false,
                hasCompletionPeek: false, isHovered: false, reduceMotion: false,
                isDndRetracted: false, isPanelVisible: true, isTransitioning: true
            )
        )
    }

    func testSilentBarTickerIndexHelpers() {
        XCTAssertEqual(SilentBarTickerBuilder.clampedIndex(-1, count: 0), 0)
        XCTAssertEqual(SilentBarTickerBuilder.clampedIndex(5, count: 0), 0)
        XCTAssertEqual(SilentBarTickerBuilder.clampedIndex(-3, count: 3), 0)
        XCTAssertEqual(SilentBarTickerBuilder.clampedIndex(1, count: 3), 1)
        XCTAssertEqual(SilentBarTickerBuilder.clampedIndex(9, count: 3), 2)

        XCTAssertEqual(SilentBarTickerBuilder.nextIndex(after: 0, count: 0), 0)
        XCTAssertEqual(SilentBarTickerBuilder.nextIndex(after: 0, count: 1), 0)
        XCTAssertEqual(SilentBarTickerBuilder.nextIndex(after: 0, count: 3), 1)
        XCTAssertEqual(SilentBarTickerBuilder.nextIndex(after: 1, count: 3), 2)
        XCTAssertEqual(SilentBarTickerBuilder.nextIndex(after: 2, count: 3), 0)
        XCTAssertEqual(SilentBarTickerBuilder.nextIndex(after: 99, count: 3), 0)
    }

    @MainActor
    func testSilentBarTickerItemsSelectionPriorityAndSSOT() {
        let store = makeStore()

        // Disconnected always yields empty ticker
        store.isConnected = false
        store.workspaces = [
            WorkspaceSummary(id: "ws-a", projectName: "alpha", cwd: "/tmp/alpha", isBusy: true),
            WorkspaceSummary(id: "ws-b", projectName: "beta", cwd: "/tmp/beta", isBusy: true),
        ]
        XCTAssertTrue(SilentBarTickerBuilder.items(for: store).isEmpty)

        // Connected: Case A (multi active workspaces) sorts by priority desc, then stable id
        store.isConnected = true
        let busyWave = makeTickerWave(
            id: "w-busy",
            summary: "摘要文案",
            currentStepLabel: "编辑 SilentBarView.swift",
            workers: [
                makeTickerWorker(sessionId: "s-1", roleTitle: "主执行"),
                makeTickerWorker(sessionId: "s-2", roleTitle: "测试校验"),
            ]
        )
        let waitingWave = makeTickerWave(
            id: "w-wait",
            liveProgressNote: "等待确认删除指令",
            workers: [
                makeTickerWorker(sessionId: "s-wait", roleTitle: "审批", liveState: .waitingUser),
            ]
        )
        let amberGuardrail = GuardrailAlert(
            code: "unverified",
            severity: "amber",
            proactiveBanner: false,
            reason: "改动待跑测试",
            steeringPrompt: "请运行测试验证"
        )
        let amberWave = makeTickerWave(
            id: "w-amber",
            summary: "重构解析逻辑",
            activeGuardrail: amberGuardrail
        )
        let conflictWave = makeTickerWave(
            id: "w-conflict",
            summary: "修改共享协议"
        )
        let conflict = FileConflictDetail(
            filePath: "Sources/Shared.swift",
            fileName: "Shared.swift",
            sessionIds: ["s-a", "s-b"],
            agentLabels: ["Claude", "Codex"]
        )

        store.workspaces = [
            WorkspaceSummary(
                id: "ws-busy",
                projectName: "busy-proj",
                cwd: "/tmp/busy",
                isBusy: true,
                activeWorkerCount: 2,
                waves: [busyWave]
            ),
            WorkspaceSummary(
                id: "ws-idle",
                projectName: "idle-proj",
                cwd: "/tmp/idle",
                isBusy: false
            ),
            WorkspaceSummary(
                id: "ws-amber",
                projectName: "amber-proj",
                cwd: "/tmp/amber",
                isBusy: true,
                waves: [amberWave]
            ),
            WorkspaceSummary(
                id: "ws-wait",
                projectName: "wait-proj",
                cwd: "/tmp/wait",
                isBusy: true,
                waves: [waitingWave]
            ),
            WorkspaceSummary(
                id: "ws-conflict",
                projectName: "conflict-proj",
                cwd: "/tmp/conflict",
                isBusy: true,
                waves: [conflictWave],
                fileConflicts: [conflict]
            ),
        ]

        let multiItems = SilentBarTickerBuilder.items(for: store)
        XCTAssertEqual(
            multiItems.map(\.workspaceId),
            ["ws-conflict", "ws-wait", "ws-amber", "ws-busy"]
        )
        XCTAssertEqual(multiItems[0].dotMotionStyle, .bounce)
        XCTAssertTrue(multiItems[0].isAlerting)
        XCTAssertEqual(multiItems[1].dotMotionStyle, .urgentBreath)
        XCTAssertTrue(multiItems[1].isWaitingUser)
        XCTAssertEqual(multiItems[2].dotColor, PulsePalette.warn)
        XCTAssertEqual(multiItems[3].dotColor, PulsePalette.emerald)
        XCTAssertTrue(multiItems[3].detailText.contains("编辑 SilentBarView.swift"))
        XCTAssertTrue(multiItems[3].detailText.contains("2 任务"))

        // Case B1: single active workspace with >= 2 running waves drills down per wave
        let extWave1 = makeTickerWave(
            id: "w-1",
            agentTypes: ["claude"],
            currentStepLabel: "实现登录态",
            externalTask: ExternalTaskContext(issueId: "i-1", identifier: "VIG-101")
        )
        let extWave2 = makeTickerWave(
            id: "w-2",
            agentTypes: ["codex"],
            liveProgressNote: "补齐单元测试"
        )
        store.workspaces = [
            WorkspaceSummary(
                id: "ws-solo",
                projectName: "solo-proj",
                cwd: "/tmp/solo",
                isBusy: true,
                waves: [extWave2, extWave1]
            ),
        ]
        let waveDrillItems = SilentBarTickerBuilder.items(for: store)
        XCTAssertEqual(waveDrillItems.count, 2)
        XCTAssertEqual(waveDrillItems.map(\.id), ["wave:ws-solo:w-1", "wave:ws-solo:w-2"])
        XCTAssertEqual(waveDrillItems[0].badgeLabel, "VIG-101")
        XCTAssertEqual(waveDrillItems[0].detailText, "Claude · 实现登录态")
        XCTAssertEqual(waveDrillItems[1].badgeLabel, "solo-proj")
        XCTAssertEqual(waveDrillItems[1].detailText, "Codex · 补齐单元测试")

        // Case B2: single active workspace with 1 running wave & >= 2 running workers drills down per worker
        let workerWave = makeTickerWave(
            id: "w-workers",
            workers: [
                makeTickerWorker(sessionId: "wk-b", agentType: "codex", roleTitle: "单测", stageTitle: "跑 XCTest"),
                makeTickerWorker(sessionId: "wk-a", agentType: "claude", roleTitle: "实现", stageTitle: "改视图层"),
            ]
        )
        store.workspaces = [
            WorkspaceSummary(
                id: "ws-wk",
                projectName: "wk-proj",
                cwd: "/tmp/wk",
                isBusy: true,
                waves: [workerWave]
            ),
        ]
        let workerDrillItems = SilentBarTickerBuilder.items(for: store)
        XCTAssertEqual(workerDrillItems.map(\.id), ["worker:ws-wk:w-workers:wk-a", "worker:ws-wk:w-workers:wk-b"])
        XCTAssertEqual(workerDrillItems[0].detailText, "实现 · 改视图层")
        XCTAssertEqual(workerDrillItems[1].detailText, "单测 · 跑 XCTest")

        // Single active workspace with 1 running wave and 1 worker yields 1 item (no rotation)
        store.workspaces = [
            WorkspaceSummary(
                id: "ws-one",
                projectName: "one-proj",
                cwd: "/tmp/one",
                isBusy: true,
                waves: [makeTickerWave(id: "w-one", currentStepLabel: "单任务执行中")]
            ),
        ]
        XCTAssertEqual(SilentBarTickerBuilder.items(for: store).count, 1)

        // SSOT guard: non-empty workspaces NEVER leaks raw sessions when no workspace is active
        store.workspaces = [
            WorkspaceSummary(id: "ws-idle-only", projectName: "idle-only", cwd: "/tmp/idle", isBusy: false),
        ]
        store.sessions = [
            makeTickerSession(sessionId: "raw-1", projectName: "leaked-a", activeToolSummary: "不应出现"),
            makeTickerSession(sessionId: "raw-2", projectName: "leaked-b", activeToolSummary: "不应出现"),
        ]
        XCTAssertTrue(SilentBarTickerBuilder.items(for: store).isEmpty)

        // Case C: legacy daemon (workspaces.isEmpty) falls back to active sessions
        store.workspaces = []
        let fallbackItems = SilentBarTickerBuilder.items(for: store)
        XCTAssertEqual(fallbackItems.map(\.id), ["session:raw-1", "session:raw-2"])
        XCTAssertNil(fallbackItems[0].workspaceId)
        XCTAssertEqual(fallbackItems[0].badgeLabel, "leaked-a")
    }

    @MainActor
    func testSilentBarMultiAgentTickerOffscreenRendering() {
        let store = makeStore()
        store.isConnected = true
        store.isFloatingWindowShaded = true
        store.isExpanded = false
        store.visualExpanded = false
        store.workspaces = [
            WorkspaceSummary(
                id: "ws-1",
                projectName: "alpha-project",
                cwd: "/tmp/alpha",
                isBusy: true,
                waves: [makeTickerWave(id: "w-1", currentStepLabel: "重构浮窗长条布局")]
            ),
            WorkspaceSummary(
                id: "ws-2",
                projectName: "beta-project",
                cwd: "/tmp/beta",
                isBusy: true,
                waves: [makeTickerWave(id: "w-2", currentStepLabel: "编写离线渲染测试")]
            ),
        ]

        for edge in [FloatingDockEdge.none, .top, .left] {
            let barView = SilentBarView(
                store: store,
                onExpand: {},
                dockedEdge: edge,
                onDragEnded: {},
                isActiveSurface: true,
                onExpandWithWorkspace: { _ in }
            )
            let host = NSHostingView(rootView: barView)
            host.frame = NSRect(
                x: 0,
                y: 0,
                width: FloatingWindowGeometry.silentBarWidth,
                height: FloatingWindowGeometry.silentBarHeight
            )
            host.layoutSubtreeIfNeeded()
            XCTAssertEqual(
                host.fittingSize.height,
                FloatingWindowGeometry.silentBarHeight,
                "SilentBarView multi-agent ticker edge=\(edge) must preserve 34pt height"
            )

            let renderer = ImageRenderer(
                content: barView.environment(\.colorScheme, .dark)
            )
            renderer.scale = 2.0
            XCTAssertNotNil(renderer.cgImage, "SilentBarView multi-agent ticker edge=\(edge) should render valid CGImage")
        }
    }
}
