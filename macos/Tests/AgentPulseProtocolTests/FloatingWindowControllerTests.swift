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

        // 底边贴附 / 底边向上顶升后缩高：锁定底边 minY 并向上延续旧包络高度，避免切矮标签时顶栏下移甩出光标误收起
        let bottomShrunkFrame = CGRect(x: 8, y: 2, width: 580, height: 250)
        let bottomEnvelope = FloatingWindowPanelController.effectiveHoverPanelFrame(
            actualFrame: bottomShrunkFrame,
            resolvedExpandedHeight: 360,
            anchorBottom: true
        )
        XCTAssertEqual(bottomEnvelope.minX, 8, accuracy: 0.001)
        XCTAssertEqual(bottomEnvelope.minY, 2, accuracy: 0.001)
        XCTAssertEqual(bottomEnvelope.maxY, 362, accuracy: 0.001)
        XCTAssertEqual(bottomEnvelope.height, 360, accuracy: 0.001)

        // 无缩高宽限时直接返回真实窗口框
        XCTAssertEqual(
            FloatingWindowPanelController.effectiveHoverPanelFrame(
                actualFrame: shrunkFrame,
                resolvedExpandedHeight: 220
            ),
            shrunkFrame
        )
    }

    func testCurtainContainerPlacementPinsSideAndBottomEdgesWithZeroOffset() {
        // Right-edge side-strip expand (centered vertically): trailing + center, zero X/Y offset
        let fullSize = CGSize(width: 580, height: 280)
        let rightStrip = CGRect(x: 568, y: 96, width: 12, height: 88)
        let expanded = CGRect(x: 0, y: 0, width: 580, height: 280)
        let midSnap = FloatingWindowGeometry.curtainSnapshot(
            barRect: rightStrip,
            expandedRect: expanded,
            progress: 0.35,
            isCollapsing: false
        )
        let rightPlacement = FloatingWindowShellView.curtainContainerPlacement(
            fullSize: fullSize,
            barRect: rightStrip,
            expandedRect: expanded,
            snapFrame: midSnap.frame
        )
        XCTAssertEqual(rightPlacement.alignment, .trailing)
        XCTAssertEqual(rightPlacement.offsetX, 0, accuracy: 0.001)
        XCTAssertEqual(rightPlacement.offsetY, 0, accuracy: 0.001)

        // Left-edge side-strip expand (near top): leading + top residual offset
        let leftStripTop = CGRect(x: 0, y: 20, width: 12, height: 88)
        let leftSnap = FloatingWindowGeometry.curtainSnapshot(
            barRect: leftStripTop,
            expandedRect: expanded,
            progress: 0.5,
            isCollapsing: false
        )
        let leftPlacement = FloatingWindowShellView.curtainContainerPlacement(
            fullSize: fullSize,
            barRect: leftStripTop,
            expandedRect: expanded,
            snapFrame: leftSnap.frame
        )
        XCTAssertEqual(leftPlacement.alignment, .topLeading)
        XCTAssertEqual(leftPlacement.offsetX, 0, accuracy: 0.001)
        XCTAssertEqual(leftPlacement.offsetY, 10, accuracy: 0.001)

        // Bottom-left bar expand: bottomLeading, zero X/Y offset
        let bottomBar = CGRect(x: 0, y: 246, width: 184, height: 34)
        let bottomSnap = FloatingWindowGeometry.curtainSnapshot(
            barRect: bottomBar,
            expandedRect: expanded,
            progress: 0.4,
            isCollapsing: false
        )
        let bottomPlacement = FloatingWindowShellView.curtainContainerPlacement(
            fullSize: fullSize,
            barRect: bottomBar,
            expandedRect: expanded,
            snapFrame: bottomSnap.frame
        )
        XCTAssertEqual(bottomPlacement.alignment, .bottomLeading)
        XCTAssertEqual(bottomPlacement.offsetX, 0, accuracy: 0.001)
        XCTAssertEqual(bottomPlacement.offsetY, 0, accuracy: 0.001)

        // Interruptible GPU height morph interpolation stays bottom-anchored across start/mid/end
        let morphStart = CGRect(x: 8, y: 2, width: 580, height: 230)
        let morphEnd = CGRect(x: 8, y: 2, width: 580, height: 360)
        let midMorph = FloatingWindowPanelController.interpolatedMorphFrame(
            from: morphStart,
            to: morphEnd,
            elapsed: 0.13,
            duration: 0.26
        )
        XCTAssertEqual(midMorph.minY, 2, accuracy: 0.001)
        XCTAssertGreaterThan(midMorph.height, 295)
        XCTAssertLessThan(midMorph.height, 360)
        let settledMorph = FloatingWindowPanelController.interpolatedMorphFrame(
            from: morphStart,
            to: morphEnd,
            elapsed: 0.5,
            duration: 0.26
        )
        XCTAssertEqual(settledMorph, morphEnd)
    }

    @MainActor
    func testDeferredKeyReleaseRulesStandalone() {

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
        orchestratorAgentType: String? = nil,
        summary: String = "正在修改视图",
        currentStepLabel: String? = nil,
        liveProgressNote: String? = nil,
        planSteps: [PlanStepItem]? = nil,
        workers: [WaveWorkerSummary] = [],
        fileConflicts: [FileConflictDetail]? = nil,
        activeGuardrail: GuardrailAlert? = nil,
        externalTask: ExternalTaskContext? = nil,
        checklistAudit: ChecklistCompletionAudit? = nil
    ) -> WorkWave {
        WorkWave(
            id: id,
            mode: workers.count >= 2 ? .parallelWave : .singleTurn,
            title: "波次 \(id)",
            summary: summary,
            decisionNote: nil,
            userPrompt: "执行测试任务",
            agentTypes: agentTypes,
            orchestratorAgentType: orchestratorAgentType,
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
            planSteps: planSteps,
            deliveryReceipt: nil,
            activeGuardrail: activeGuardrail,
            fileConflicts: fileConflicts,
            handoffSummary: nil,
            policyViolations: nil,
            historicalTrap: nil,
            stopAttribution: nil,
            externalTask: externalTask,
            hasAiNarrative: false,
            checklistAudit: checklistAudit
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

    // MARK: - 120Hz Pixel Alignment & Drag Shadow Hygiene

    func testPixelAlignedOriginAcrossDisplayScales() {
        // 1x non-Retina
        XCTAssertEqual(
            WindowShadeDragRegionView.pixelAlignedOrigin(NSPoint(x: 100.3, y: 200.7), backingScaleFactor: 1),
            NSPoint(x: 100, y: 201)
        )
        // 2x Retina
        XCTAssertEqual(
            WindowShadeDragRegionView.pixelAlignedOrigin(NSPoint(x: 100.3, y: 200.7), backingScaleFactor: 2),
            NSPoint(x: 100.5, y: 200.5)
        )
        // 3x scale
        let aligned3x = WindowShadeDragRegionView.pixelAlignedOrigin(NSPoint(x: 10.4, y: 20.8), backingScaleFactor: 3)
        XCTAssertEqual(aligned3x.x, 10.0 + 1.0 / 3.0, accuracy: 0.0001)
        XCTAssertEqual(aligned3x.y, 20.0 + 2.0 / 3.0, accuracy: 0.0001)
        // Invalid scale falls back safely to 1x
        XCTAssertEqual(
            WindowShadeDragRegionView.pixelAlignedOrigin(NSPoint(x: 12.6, y: 8.2), backingScaleFactor: 0),
            NSPoint(x: 13, y: 8)
        )
    }

    @MainActor
    func testDragLifecycleDisablesAndRestoresPanelShadow() {
        let store = makeStore()
        let controller = FloatingWindowPanelController(store: store, userDefaults: defaults)
        XCTAssertTrue(controller.panelHasShadowForTesting)

        controller.simulateDragLifecycleForTesting(started: true)
        XCTAssertFalse(controller.panelHasShadowForTesting, "拖拽期间必须关闭动态 alpha shadow 防止 120Hz 拖影")

        controller.simulateDragLifecycleForTesting(started: false)
        XCTAssertTrue(controller.panelHasShadowForTesting, "拖拽结束后必须恢复原生窗口阴影")
    }

    // MARK: - SilentBarView Fraction & Optical Eye Semantics

    func testSilentBarResolvedSingleTaskFraction() {
        // nil workspace / no waves -> nil
        XCTAssertNil(SilentBarView.resolvedSingleTaskFraction(for: nil))
        XCTAssertNil(
            SilentBarView.resolvedSingleTaskFraction(
                for: WorkspaceSummary(id: "ws-empty", projectName: "empty", cwd: "/tmp/empty", isBusy: true)
            )
        )

        // checklistAudit takes priority over planSteps
        let auditItems = [
            ChecklistLedgerItemDTO(itemId: "1", title: "step 1", rawStatus: "done", confirmation: "confirmed_done"),
            ChecklistLedgerItemDTO(itemId: "2", title: "step 2", rawStatus: "in_progress"),
            ChecklistLedgerItemDTO(itemId: "3", title: "step 3", rawStatus: "pending"),
        ]
        let audit = ChecklistCompletionAudit(
            highWaterTotal: 3,
            resolvedCount: 1,
            unresolvedCount: 2,
            isGateViolated: false,
            items: auditItems,
            summary: ""
        )
        let auditWave = makeTickerWave(
            id: "w-audit",
            planSteps: [
                PlanStepItem(title: "p1", status: "done"),
                PlanStepItem(title: "p2", status: "done"),
            ],
            checklistAudit: audit
        )
        let auditWs = WorkspaceSummary(
            id: "ws-audit",
            projectName: "audit-proj",
            cwd: "/tmp/audit",
            isBusy: true,
            waves: [auditWave]
        )
        XCTAssertEqual(SilentBarView.resolvedSingleTaskFraction(for: auditWs), "1/3")

        // Falls back to planSteps when checklistAudit is absent
        let planWave = makeTickerWave(
            id: "w-plan",
            planSteps: [
                PlanStepItem(title: "p1", status: "done"),
                PlanStepItem(title: "p2", status: "in_progress"),
                PlanStepItem(title: "p3", status: "done"),
            ]
        )
        let planWs = WorkspaceSummary(
            id: "ws-plan",
            projectName: "plan-proj",
            cwd: "/tmp/plan",
            isBusy: true,
            waves: [planWave]
        )
        XCTAssertEqual(SilentBarView.resolvedSingleTaskFraction(for: planWs), "2/3")

        // No checklist and no planSteps -> nil
        let bareWave = makeTickerWave(id: "w-bare")
        let bareWs = WorkspaceSummary(
            id: "ws-bare",
            projectName: "bare-proj",
            cwd: "/tmp/bare",
            isBusy: true,
            waves: [bareWave]
        )
        XCTAssertNil(SilentBarView.resolvedSingleTaskFraction(for: bareWs))
    }

    @MainActor
    func testSilentBarEyeEmotionAndTickerAgentTypeResolution() {
        func makeStatus(alerting: Bool = false, waiting: Bool = false, busy: Bool = false) -> CollapsedStatusSnapshot {
            CollapsedStatusSnapshot(
                pulseColor: .green,
                dotMotionStyle: .calmBreath,
                activeWorkspace: nil,
                workerCount: 1,
                isAlerting: alerting,
                isWaitingUser: waiting,
                isWatching: false,
                isBusy: busy,
                hasActiveFileConflict: false,
                statusSummaryText: ""
            )
        }

        XCTAssertEqual(SilentBarView.resolvedEyeEmotion(showsApprovalPill: true, status: makeStatus(alerting: true), isHovered: false), .waiting)
        XCTAssertEqual(SilentBarView.resolvedEyeEmotion(showsApprovalPill: false, status: makeStatus(waiting: true), isHovered: false), .waiting)
        XCTAssertEqual(SilentBarView.resolvedEyeEmotion(showsApprovalPill: false, status: makeStatus(alerting: true), isHovered: false), .alert)
        XCTAssertEqual(SilentBarView.resolvedEyeEmotion(showsApprovalPill: false, status: makeStatus(busy: true), isHovered: false), .working)
        XCTAssertEqual(SilentBarView.resolvedEyeEmotion(showsApprovalPill: false, status: makeStatus(), isHovered: true), .happy)
        XCTAssertEqual(SilentBarView.resolvedEyeEmotion(showsApprovalPill: false, status: makeStatus(), isHovered: false), .idle)

        let store = makeStore()
        store.isConnected = true
        let ws1 = WorkspaceSummary(
            id: "ws-claude",
            projectName: "alpha",
            cwd: "/tmp/alpha",
            agentTypes: ["codex"],
            isBusy: true,
            waves: [makeTickerWave(id: "w-c", agentTypes: ["gemini"], orchestratorAgentType: "claude")]
        )
        let ws2 = WorkspaceSummary(
            id: "ws-wait",
            projectName: "beta",
            cwd: "/tmp/beta",
            agentTypes: ["codex"],
            isBusy: true,
            waves: [
                makeTickerWave(
                    id: "w-w",
                    agentTypes: ["codex"],
                    workers: [makeTickerWorker(sessionId: "sw", agentType: "codex", roleTitle: "审批", liveState: .waitingUser)]
                )
            ]
        )
        store.workspaces = [ws1, ws2]
        let items = SilentBarTickerBuilder.items(for: store)
        XCTAssertEqual(items.count, 2)
        XCTAssertEqual(items[0].agentType, "codex")
        XCTAssertEqual(items[0].emotion, .waiting)
        XCTAssertEqual(items[1].agentType, "claude")
        XCTAssertEqual(items[1].emotion, .working)
    }

    @MainActor
    func testSilentBarSingleTaskFractionWithEyesOffscreenRendering() {
        let store = makeStore()
        store.isConnected = true
        store.isFloatingWindowShaded = true
        store.isExpanded = false
        store.visualExpanded = false
        store.workspaces = [
            WorkspaceSummary(
                id: "ws-fraction",
                projectName: "agentBuild",
                cwd: "/tmp/agentBuild",
                agentTypes: ["claude"],
                isBusy: true,
                waves: [
                    makeTickerWave(
                        id: "w-frac",
                        agentTypes: ["claude"],
                        orchestratorAgentType: "claude",
                        checklistAudit: ChecklistCompletionAudit(
                            highWaterTotal: 3,
                            resolvedCount: 1,
                            unresolvedCount: 2,
                            isGateViolated: false,
                            items: [
                                ChecklistLedgerItemDTO(itemId: "1", title: "a", rawStatus: "done", confirmation: "confirmed_done"),
                                ChecklistLedgerItemDTO(itemId: "2", title: "b", rawStatus: "in_progress"),
                                ChecklistLedgerItemDTO(itemId: "3", title: "c", rawStatus: "pending"),
                            ],
                            summary: ""
                        )
                    )
                ]
            ),
        ]

        let barView = SilentBarView(
            store: store,
            onExpand: {},
            onDragEnded: {},
            isActiveSurface: true,
            isDragging: false
        )
        let host = NSHostingView(rootView: barView)
        host.frame = NSRect(
            x: 0,
            y: 0,
            width: FloatingWindowGeometry.silentBarWidth,
            height: FloatingWindowGeometry.silentBarHeight
        )
        host.layoutSubtreeIfNeeded()
        XCTAssertEqual(host.fittingSize.height, FloatingWindowGeometry.silentBarHeight)

        let renderer = ImageRenderer(content: barView.environment(\.colorScheme, .dark))
        renderer.scale = 2.0
        XCTAssertNotNil(renderer.cgImage, "SilentBarView 单任务眼眸 + 分数进度态应能离屏渲染出有效 CGImage")

        let draggingRenderer = ImageRenderer(
            content: SilentBarView(
                store: store,
                onExpand: {},
                onDragEnded: {},
                isActiveSurface: true,
                isDragging: true
            )
            .environment(\.colorScheme, .dark)
        )
        draggingRenderer.scale = 2.0
        XCTAssertNotNil(draggingRenderer.cgImage, "SilentBarView 拖拽冻结态应能离屏渲染出有效 CGImage")
    }

    // MARK: - Drag-Collapse & Hover-Expand Separation

    func testDragCollapsedBarFrameCentersAndClampsWithinDockableBounds() {
        let bounds = CGRect(x: 0, y: 0, width: 1440, height: 900)
        let expectedSize = CGSize(
            width: FloatingWindowGeometry.silentBarWidth,
            height: FloatingWindowGeometry.silentBarHeight
        )

        // 1. Center of screen: centered cleanly under cursor
        let centerCursor = CGPoint(x: 720, y: 450)
        let centerFrame = FloatingWindowGeometry.dragCollapsedBarFrame(around: centerCursor, in: bounds)
        XCTAssertEqual(centerFrame.size, expectedSize)
        XCTAssertEqual(centerFrame.midX, centerCursor.x, accuracy: 0.001)
        XCTAssertEqual(centerFrame.midY, centerCursor.y, accuracy: 0.001)
        XCTAssertTrue(centerFrame.contains(centerCursor))

        // 2. Near top edge
        let topCursor = CGPoint(x: 700, y: 896)
        let topFrame = FloatingWindowGeometry.dragCollapsedBarFrame(around: topCursor, in: bounds)
        XCTAssertEqual(topFrame.size, expectedSize)
        XCTAssertEqual(topFrame.maxY, bounds.maxY, accuracy: 0.001)
        XCTAssertTrue(topFrame.contains(topCursor))

        // 3. Near left edge (e.g. grabbing 12×88 side strip)
        let leftCursor = CGPoint(x: 4, y: 500)
        let leftFrame = FloatingWindowGeometry.dragCollapsedBarFrame(around: leftCursor, in: bounds)
        XCTAssertEqual(leftFrame.size, expectedSize)
        XCTAssertEqual(leftFrame.minX, bounds.minX, accuracy: 0.001)
        XCTAssertTrue(leftFrame.contains(leftCursor))

        // 4. Near right edge (e.g. grabbing 12×88 side strip)
        let rightCursor = CGPoint(x: 1436, y: 300)
        let rightFrame = FloatingWindowGeometry.dragCollapsedBarFrame(around: rightCursor, in: bounds)
        XCTAssertEqual(rightFrame.size, expectedSize)
        XCTAssertEqual(rightFrame.maxX, bounds.maxX, accuracy: 0.001)
        XCTAssertTrue(rightFrame.contains(rightCursor))

        // 5. Near bottom edge
        let bottomCursor = CGPoint(x: 400, y: 4)
        let bottomFrame = FloatingWindowGeometry.dragCollapsedBarFrame(around: bottomCursor, in: bounds)
        XCTAssertEqual(bottomFrame.size, expectedSize)
        XCTAssertEqual(bottomFrame.minY, bounds.minY, accuracy: 0.001)
        XCTAssertTrue(bottomFrame.contains(bottomCursor))
    }

    @MainActor
    func testShouldCollapseOnDragStartRules() {
        // Expanded -> collapse
        XCTAssertTrue(
            FloatingWindowPanelController.shouldCollapseOnDragStart(
                isShaded: false,
                isTransitioning: false,
                hasMandatoryPendingInteraction: false,
                isInlineInputActive: false
            )
        )
        // Mid-transition (even if target is shaded) -> collapse immediately
        XCTAssertTrue(
            FloatingWindowPanelController.shouldCollapseOnDragStart(
                isShaded: true,
                isTransitioning: true,
                hasMandatoryPendingInteraction: false,
                isInlineInputActive: false
            )
        )
        // Already shaded and settled -> do not re-collapse
        XCTAssertFalse(
            FloatingWindowPanelController.shouldCollapseOnDragStart(
                isShaded: true,
                isTransitioning: false,
                hasMandatoryPendingInteraction: false,
                isInlineInputActive: false
            )
        )
        // Mandatory pending interaction -> stay open
        XCTAssertFalse(
            FloatingWindowPanelController.shouldCollapseOnDragStart(
                isShaded: false,
                isTransitioning: false,
                hasMandatoryPendingInteraction: true,
                isInlineInputActive: false
            )
        )
        // Inline input active -> stay open
        XCTAssertFalse(
            FloatingWindowPanelController.shouldCollapseOnDragStart(
                isShaded: false,
                isTransitioning: true,
                hasMandatoryPendingInteraction: false,
                isInlineInputActive: true
            )
        )
    }

    @MainActor
    func testPostDragHoverSuppressionHelpers() {
        XCTAssertTrue(
            FloatingWindowPanelController.shouldSuppressHoverExpandAfterDrag(
                isShaded: true,
                expandGesture: .hover
            )
        )
        XCTAssertFalse(
            FloatingWindowPanelController.shouldSuppressHoverExpandAfterDrag(
                isShaded: false,
                expandGesture: .hover
            )
        )
        XCTAssertFalse(
            FloatingWindowPanelController.shouldSuppressHoverExpandAfterDrag(
                isShaded: true,
                expandGesture: .doubleClick
            )
        )
        XCTAssertFalse(
            FloatingWindowPanelController.shouldSuppressHoverExpandAfterDrag(
                isShaded: true,
                expandGesture: .singleClick
            )
        )

        XCTAssertFalse(
            FloatingWindowPanelController.shouldClearHoverSuppressOnExit(now: 100.0, cooldownUntil: 100.24)
        )
        XCTAssertTrue(
            FloatingWindowPanelController.shouldClearHoverSuppressOnExit(now: 100.24, cooldownUntil: 100.24)
        )
        XCTAssertTrue(
            FloatingWindowPanelController.shouldClearHoverSuppressOnExit(now: 101.0, cooldownUntil: 100.24)
        )
    }

    @MainActor
    func testDragCollapseLifecycleAndApprovalPreservation() {
        let store = makeStore()
        store.floatingBarExpandGesture = .hover
        store.isFloatingWindowShaded = false
        store.isExpanded = true
        store.visualExpanded = true
        store.pendingInteractions = []

        let controller = FloatingWindowPanelController(store: store, userDefaults: defaults)
        let targetScreen = NSScreen.main ?? NSScreen.screens.first
        let dockBounds = targetScreen.map(FloatingWindowGeometry.dockableBounds(for:))
            ?? CGRect(x: 0, y: 0, width: 1440, height: 900)
        let expandedFrame = CGRect(
            x: dockBounds.midX - FloatingWindowGeometry.expandedWidth * 0.5,
            y: dockBounds.midY - 180,
            width: FloatingWindowGeometry.expandedWidth,
            height: 360
        )
        controller.setPanelFrameForTesting(expandedFrame)

        let grabPoint = CGPoint(x: expandedFrame.minX + 60, y: expandedFrame.maxY - 18)
        controller.simulateDragPressForTesting()
        controller.simulateDragLifecycleForTesting(started: true, cursorLocation: grabPoint)

        XCTAssertTrue(controller.isShadedForTesting)
        XCTAssertEqual(
            controller.panelFrameForTesting.size,
            CGSize(
                width: FloatingWindowGeometry.silentBarWidth,
                height: FloatingWindowGeometry.silentBarHeight
            )
        )
        XCTAssertTrue(
            controller.panelFrameForTesting.contains(grabPoint),
            "起拖收起后的静默长条必须包裹当前光标位置，防止脱手"
        )
        XCTAssertFalse(controller.panelHasShadowForTesting)

        controller.simulateDragLifecycleForTesting(started: false)
        XCTAssertTrue(controller.isShadedForTesting)
        XCTAssertTrue(
            controller.suppressHoverExpandUntilExitForTesting,
            "hover 模式下拖拽结束且处于收起态必须抑制立即重展开"
        )
        XCTAssertTrue(controller.panelHasShadowForTesting)

        // Active mandatory pending approval must keep expanded card open while dragging aside
        let approvalStore = makeStore()
        approvalStore.floatingBarExpandGesture = .hover
        approvalStore.isFloatingWindowShaded = false
        approvalStore.isExpanded = true
        approvalStore.visualExpanded = true
        approvalStore.pendingInteractions = [makePendingApproval(id: "req-drag-keep")]

        let approvalController = FloatingWindowPanelController(store: approvalStore, userDefaults: defaults)
        approvalController.setPanelFrameForTesting(expandedFrame)
        approvalController.simulateDragLifecycleForTesting(started: true, cursorLocation: grabPoint)
        XCTAssertFalse(
            approvalController.isShadedForTesting,
            "存在待处理审批时起拖不得收起抽屉，方便用户将其移开查看后方代码"
        )
        approvalController.simulateDragLifecycleForTesting(started: false)
        XCTAssertFalse(approvalController.isShadedForTesting)
    }

    // MARK: - Option C: Bottom-Anchored Session Height Ratchet

    @MainActor
    func testBottomAnchoredSessionHeightRatchetHoldsFloorOnShrinkAndResetsOnCollapse() {
        // 1. Bottom-anchored: grows 220 -> 420, holds 420 on 420 -> 210, grows 420 -> 480
        let step1 = FloatingWindowPanelController.effectiveExpandedHeightForSession(
            desiredHeight: 220,
            sessionHeightFloor: nil,
            isBottomAnchored: true
        )
        XCTAssertEqual(step1.resolvedHeight, 220, accuracy: 0.001)
        XCTAssertEqual(step1.nextSessionFloor ?? -1, 220, accuracy: 0.001)

        let step2 = FloatingWindowPanelController.effectiveExpandedHeightForSession(
            desiredHeight: 420,
            sessionHeightFloor: step1.nextSessionFloor,
            isBottomAnchored: true
        )
        XCTAssertEqual(step2.resolvedHeight, 420, accuracy: 0.001)
        XCTAssertEqual(step2.nextSessionFloor ?? -1, 420, accuracy: 0.001)

        let step3 = FloatingWindowPanelController.effectiveExpandedHeightForSession(
            desiredHeight: 210,
            sessionHeightFloor: step2.nextSessionFloor,
            isBottomAnchored: true
        )
        XCTAssertEqual(step3.resolvedHeight, 420, accuracy: 0.001)
        XCTAssertEqual(step3.nextSessionFloor ?? -1, 420, accuracy: 0.001)

        let step4 = FloatingWindowPanelController.effectiveExpandedHeightForSession(
            desiredHeight: 480,
            sessionHeightFloor: step3.nextSessionFloor,
            isBottomAnchored: true
        )
        XCTAssertEqual(step4.resolvedHeight, 480, accuracy: 0.001)
        XCTAssertEqual(step4.nextSessionFloor ?? -1, 480, accuracy: 0.001)

        // 2. Non-bottom-anchored (free-floating or top-anchored): shrinks immediately and clears floor
        let freeGrow = FloatingWindowPanelController.effectiveExpandedHeightForSession(
            desiredHeight: 420,
            sessionHeightFloor: nil,
            isBottomAnchored: false
        )
        XCTAssertEqual(freeGrow.resolvedHeight, 420, accuracy: 0.001)
        XCTAssertNil(freeGrow.nextSessionFloor)

        let freeShrink = FloatingWindowPanelController.effectiveExpandedHeightForSession(
            desiredHeight: 210,
            sessionHeightFloor: 420,
            isBottomAnchored: false
        )
        XCTAssertEqual(freeShrink.resolvedHeight, 210, accuracy: 0.001)
        XCTAssertNil(freeShrink.nextSessionFloor)

        // 3. Clamp below minExpandedHeight
        let clampedMin = FloatingWindowPanelController.effectiveExpandedHeightForSession(
            desiredHeight: 40,
            sessionHeightFloor: nil,
            isBottomAnchored: true
        )
        XCTAssertEqual(clampedMin.resolvedHeight, FloatingWindowGeometry.minExpandedHeight, accuracy: 0.001)
        XCTAssertEqual(clampedMin.nextSessionFloor ?? -1, FloatingWindowGeometry.minExpandedHeight, accuracy: 0.001)

        // 4. Controller lifecycle: bottom-docked expand latches floor, collapse and drag clear floor
        let store = makeStore()
        store.isFloatingWindowShaded = true
        store.isExpanded = false
        store.visualExpanded = false
        let controller = FloatingWindowPanelController(store: store, userDefaults: defaults)
        controller.setDockedEdgeForTesting(.bottom)
        XCTAssertNil(controller.expandedSessionHeightFloorForTesting)

        controller.setShaded(false, animated: false)
        XCTAssertNotNil(controller.expandedSessionHeightFloorForTesting)

        controller.setShaded(true, animated: false)
        XCTAssertNil(controller.expandedSessionHeightFloorForTesting)

        controller.setShaded(false, animated: false)
        XCTAssertNotNil(controller.expandedSessionHeightFloorForTesting)
        controller.simulateDragLifecycleForTesting(started: true, cursorLocation: CGPoint(x: 400, y: 120))
        XCTAssertNil(controller.expandedSessionHeightFloorForTesting)
        controller.simulateDragLifecycleForTesting(started: false)

        // Top-anchored expand leaves floor nil
        controller.setDockedEdgeForTesting(.top)
        controller.setShaded(false, animated: false)
        XCTAssertNil(controller.expandedSessionHeightFloorForTesting)
    }

    // MARK: - Smooth GPU Drag-Collapse Geometry

    @MainActor
    func testDragCollapsePlanAndLogicalOriginConversionPreserveZeroJumpGeometry() {
        let dockBounds = CGRect(x: 0, y: 0, width: 1440, height: 900)
        let expandedFrame = CGRect(x: 120, y: 200, width: FloatingWindowGeometry.expandedWidth, height: 360)

        // Case A: grab near top-left outside edge so barFrame.minX < expandedFrame.minX and barFrame.maxY > expandedFrame.maxY
        let cases: [(String, CGPoint)] = [
            ("left-top-overhang", CGPoint(x: 130, y: 562)),
            ("right-corner", CGPoint(x: expandedFrame.maxX - 10, y: expandedFrame.maxY - 10)),
            ("center-header", CGPoint(x: expandedFrame.midX, y: expandedFrame.maxY - 16)),
        ]

        for (label, cursor) in cases {
            let plan = FloatingWindowPanelController.dragCollapsePlan(
                expandedFrame: expandedFrame,
                cursorLocation: cursor,
                dockBounds: dockBounds
            )
            XCTAssertTrue(plan.canvasFrame.contains(expandedFrame), "\(label): canvas must contain expandedFrame")
            XCTAssertTrue(plan.canvasFrame.contains(plan.barFrame), "\(label): canvas must contain barFrame")

            // Curtain snapshot at p=1 (expanded) and p=0 (bar) must match screen coordinates pixel-for-pixel
            let snapExpanded = FloatingWindowGeometry.curtainSnapshot(
                barRect: plan.curtainBarLocalRect,
                expandedRect: plan.curtainExpandedLocalRect,
                progress: 1,
                isCollapsing: true
            ).frame
            let screenExpanded = CGRect(
                x: plan.canvasFrame.minX + snapExpanded.minX,
                y: plan.canvasFrame.maxY - snapExpanded.maxY,
                width: snapExpanded.width,
                height: snapExpanded.height
            )
            XCTAssertEqual(screenExpanded.minX, expandedFrame.minX, accuracy: 0.001, label)
            XCTAssertEqual(screenExpanded.minY, expandedFrame.minY, accuracy: 0.001, label)
            XCTAssertEqual(screenExpanded.width, expandedFrame.width, accuracy: 0.001, label)
            XCTAssertEqual(screenExpanded.height, expandedFrame.height, accuracy: 0.001, label)

            let snapBar = FloatingWindowGeometry.curtainSnapshot(
                barRect: plan.curtainBarLocalRect,
                expandedRect: plan.curtainExpandedLocalRect,
                progress: 0,
                isCollapsing: true
            ).frame
            let screenBar = CGRect(
                x: plan.canvasFrame.minX + snapBar.minX,
                y: plan.canvasFrame.maxY - snapBar.maxY,
                width: snapBar.width,
                height: snapBar.height
            )
            XCTAssertEqual(screenBar.minX, plan.barFrame.minX, accuracy: 0.001, label)
            XCTAssertEqual(screenBar.minY, plan.barFrame.minY, accuracy: 0.001, label)
            XCTAssertEqual(screenBar.width, plan.barFrame.width, accuracy: 0.001, label)
            XCTAssertEqual(screenBar.height, plan.barFrame.height, accuracy: 0.001, label)

            // Logical origin round-trip and zero-jump mid-drag settle verification
            let startLogical = WindowShadeDragRegionView.logicalOrigin(
                forWindowOrigin: plan.canvasFrame.origin,
                logicalRectInWindow: plan.logicalBarRectInWindow
            )
            XCTAssertEqual(startLogical.x, plan.barFrame.minX, accuracy: 0.001, label)
            XCTAssertEqual(startLogical.y, plan.barFrame.minY, accuracy: 0.001, label)

            let roundTrippedWindowOrigin = WindowShadeDragRegionView.windowOrigin(
                forLogicalOrigin: startLogical,
                logicalRectInWindow: plan.logicalBarRectInWindow
            )
            XCTAssertEqual(roundTrippedWindowOrigin.x, plan.canvasFrame.minX, accuracy: 0.001, label)
            XCTAssertEqual(roundTrippedWindowOrigin.y, plan.canvasFrame.minY, accuracy: 0.001, label)

            // Simulate dragging by (+45, -80) during collapse, settling mid-drag, then dragging by (+46, -81)
            let movedLogicalMid = NSPoint(x: startLogical.x + 45, y: startLogical.y - 80)
            let canvasDuringDrag = CGRect(
                origin: WindowShadeDragRegionView.windowOrigin(
                    forLogicalOrigin: movedLogicalMid,
                    logicalRectInWindow: plan.logicalBarRectInWindow
                ),
                size: plan.canvasFrame.size
            )
            let settledBarFrame = FloatingWindowPanelController.liveBarFrame(
                panelFrame: canvasDuringDrag,
                logicalBarRectInWindow: plan.logicalBarRectInWindow
            )
            XCTAssertEqual(settledBarFrame.origin.x, movedLogicalMid.x, accuracy: 0.001, label)
            XCTAssertEqual(settledBarFrame.origin.y, movedLogicalMid.y, accuracy: 0.001, label)
            XCTAssertEqual(settledBarFrame.size, plan.barFrame.size, label)

            // After settle clears logicalBarRectInWindow to nil, next tick uses zero-offset rect
            let postSettleRect = CGRect(origin: .zero, size: settledBarFrame.size)
            let nextLogical = NSPoint(x: startLogical.x + 46, y: startLogical.y - 81)
            let nextWindowOrigin = WindowShadeDragRegionView.windowOrigin(
                forLogicalOrigin: nextLogical,
                logicalRectInWindow: postSettleRect
            )
            XCTAssertEqual(nextWindowOrigin.x - settledBarFrame.minX, 1.0, accuracy: 0.001, label)
            XCTAssertEqual(nextWindowOrigin.y - settledBarFrame.minY, -1.0, accuracy: 0.001, label)

            // Early drop targetCanvasFrame keeps liveBarFrame identical to persistedFrame
            let persistedFrame = CGRect(x: 900, y: 320, width: plan.barFrame.width, height: plan.barFrame.height)
            let targetCanvas = FloatingWindowPanelController.targetCanvasFrame(
                forBarFrame: persistedFrame,
                canvasSize: plan.canvasFrame.size,
                logicalBarRectInWindow: plan.logicalBarRectInWindow
            )
            let alignedLiveBar = FloatingWindowPanelController.liveBarFrame(
                panelFrame: targetCanvas,
                logicalBarRectInWindow: plan.logicalBarRectInWindow
            )
            XCTAssertEqual(alignedLiveBar.minX, persistedFrame.minX, accuracy: 0.001, label)
            XCTAssertEqual(alignedLiveBar.minY, persistedFrame.minY, accuracy: 0.001, label)
            XCTAssertEqual(alignedLiveBar.width, persistedFrame.width, accuracy: 0.001, label)
            XCTAssertEqual(alignedLiveBar.height, persistedFrame.height, accuracy: 0.001, label)
        }
    }
}
