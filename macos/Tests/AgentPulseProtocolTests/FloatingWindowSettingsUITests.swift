import AppKit
import SwiftUI
import XCTest

@testable import AgentPulseNotch

final class FloatingWindowSettingsUITests: XCTestCase {
    private var suiteName: String!
    private var defaults: UserDefaults!

    override func setUp() {
        super.setUp()
        suiteName = "FloatingWindowSettingsUITests.\(UUID().uuidString)"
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
            socketPath: "/tmp/vigil-winbar-ui-test-\(UUID().uuidString).sock",
            userDefaults: defaults
        )
    }

    @MainActor
    func testIslandScreenSettingsTabRendersInNotchAndFloatingWindowModes() {
        let store = makeStore()
        let navigation = SettingsNavigationModel(
            initialTab: .islandScreen,
            initialIslandScreenSubtab: .notchAndSound
        )

        for mode in WindowFormFactor.allCases {
            let gesturesToCheck: [FloatingBarExpandGesture] = mode == .floatingWindow
                ? FloatingBarExpandGesture.allCases
                : [.doubleClick]
            for gesture in gesturesToCheck {
                store.setWindowFormFactor(mode)
                store.setFloatingBarExpandGesture(gesture)

                let view = ScrollView {
                    VStack(alignment: .leading, spacing: 0) {
                        IslandScreenSettingsTab(store: store, navigation: navigation)
                    }
                    .padding(20)
                    .frame(width: 680, alignment: .leading)
                }
                .frame(width: 680, height: 760)
                .environment(\.colorScheme, .dark)
                .environment(\.vigilSettingsWindowVisible, true)

                let host = NSHostingView(rootView: view)
                host.frame = NSRect(x: 0, y: 0, width: 680, height: 760)
                host.layoutSubtreeIfNeeded()

                XCTAssertEqual(host.frame.width, 680)
                XCTAssertGreaterThan(host.fittingSize.height, 0, "IslandScreenSettingsTab 应在 \(mode.rawValue)/\(gesture.rawValue) 形态下正常布局")
            }
        }
    }

    @MainActor
    func testIslandScreenSchematicBannerRendersInBothFormFactors() {
        for mode in WindowFormFactor.allCases {
            for gesture in FloatingBarExpandGesture.allCases {
                let banner = IslandScreenSchematicBanner(
                    placementMode: .followMouse,
                    hoverToExpandEnabled: true,
                    hoverDelayPreset: .standard,
                    isPinned: false,
                    formFactor: mode,
                    expandGesture: gesture
                )
                .frame(width: 620)
                .environment(\.colorScheme, .dark)
                .environment(\.vigilSettingsWindowVisible, true)

                let host = NSHostingView(rootView: banner)
                host.frame = NSRect(x: 0, y: 0, width: 620, height: 96)
                host.layoutSubtreeIfNeeded()

                XCTAssertEqual(host.frame.width, 620)
                XCTAssertGreaterThan(host.fittingSize.height, 0)

                let renderer = ImageRenderer(content: banner)
                renderer.scale = 2.0
                XCTAssertNotNil(
                    renderer.cgImage,
                    "IslandScreenSchematicBanner 应在 \(mode.rawValue)/\(gesture.rawValue) 下离屏渲染出有效 CGImage"
                )
            }
        }
    }

    @MainActor
    func testStatusBarPopoverRendersInBothModesAndToggleActionSwitchesFormFactor() {
        let store = makeStore()
        XCTAssertEqual(store.windowFormFactor, .notch)

        // 1. 两个形态均能离屏渲染出有效 CGImage
        for mode in WindowFormFactor.allCases {
            store.setWindowFormFactor(mode)
            let popover = StatusBarPopoverView(
                store: store,
                actions: StatusBarPopoverActions(),
                initialMaintenanceExpanded: true
            )
            let host = NSHostingView(rootView: popover)
            host.frame = NSRect(x: 0, y: 0, width: StatusBarPopoverLayout.width, height: 640)
            host.layoutSubtreeIfNeeded()
            XCTAssertGreaterThan(host.fittingSize.height, 0)

            let renderer = ImageRenderer(content: popover)
            renderer.scale = 2.0
            XCTAssertNotNil(
                renderer.cgImage,
                "StatusBarPopoverView 应在 \(mode.rawValue) 形态下离屏渲染出有效 CGImage"
            )
        }

        // 2. 默认 fallback toggle（未注入 onToggleWindowFormFactor）直接切换 store.windowFormFactor
        store.setWindowFormFactor(.notch)
        let defaultActions = StatusBarPopoverActions()
        XCTAssertNil(defaultActions.onToggleWindowFormFactor)

        StatusBarPopoverView.performWindowFormFactorToggle(store: store, actions: defaultActions)
        XCTAssertEqual(store.windowFormFactor, .floatingWindow)

        StatusBarPopoverView.performWindowFormFactorToggle(store: store, actions: defaultActions)
        XCTAssertEqual(store.windowFormFactor, .notch)

        // 3. 注入自定义回调时优先走外部回调，不直接覆写 store
        var customToggleCount = 0
        let customActions = StatusBarPopoverActions(
            onToggleWindowFormFactor: { customToggleCount += 1 }
        )
        StatusBarPopoverView.performWindowFormFactorToggle(store: store, actions: customActions)
        XCTAssertEqual(customToggleCount, 1)
        XCTAssertEqual(store.windowFormFactor, .notch)
    }

    @MainActor
    func testPulseStoreFloatingWindowSettingsMutationFlow() {
        let store = makeStore()
        var formFactorHistory: [WindowFormFactor] = []
        var windowPrefChanges = 0
        var resetRequests = 0

        store.onWindowFormFactorChanged = { formFactorHistory.append($0) }
        store.onWindowPreferencesChanged = { windowPrefChanges += 1 }
        store.onResetFloatingWindowPositionRequested = { resetRequests += 1 }

        store.setWindowFormFactor(.floatingWindow)
        store.setFloatingBarExpandGesture(.singleClick)
        store.setFloatingWindowAlwaysOnTop(false)
        store.setFloatingWindowAutoShadeOnClickOutside(true)
        store.setFloatingWindowMagneticSnapEnabled(false)
        store.requestResetFloatingWindowPosition()

        XCTAssertEqual(store.windowFormFactor, .floatingWindow)
        XCTAssertEqual(store.floatingBarExpandGesture, .singleClick)
        XCTAssertFalse(store.floatingWindowAlwaysOnTop)
        XCTAssertTrue(store.floatingWindowAutoShadeOnClickOutside)
        XCTAssertFalse(store.floatingWindowMagneticSnapEnabled)
        XCTAssertEqual(formFactorHistory, [.floatingWindow])
        XCTAssertEqual(windowPrefChanges, 5)
        XCTAssertEqual(resetRequests, 1)

        // 切回灵动岛并恢复部分设置
        store.setWindowFormFactor(.notch)
        store.setFloatingBarExpandGesture(.doubleClick)
        store.setFloatingWindowAlwaysOnTop(true)
        store.setFloatingWindowAutoShadeOnClickOutside(false)
        store.setFloatingWindowMagneticSnapEnabled(true)

        XCTAssertEqual(store.windowFormFactor, .notch)
        XCTAssertEqual(store.floatingBarExpandGesture, .doubleClick)
        XCTAssertTrue(store.floatingWindowAlwaysOnTop)
        XCTAssertFalse(store.floatingWindowAutoShadeOnClickOutside)
        XCTAssertTrue(store.floatingWindowMagneticSnapEnabled)
        XCTAssertEqual(formFactorHistory, [.floatingWindow, .notch])
        XCTAssertEqual(windowPrefChanges, 10)
    }

    func testFloatingWindowShellCornerRadiiAllStates() {
        // 展开态：贴顶/贴左/贴右时贴壁两角齐平 0pt（与侧壁磁条无缝衔接），其余角 16pt
        for edge in FloatingDockEdge.allCases {
            let r = FloatingWindowShellView.cornerRadii(isShaded: false, dockedEdge: edge, isSideStripCollapsed: false)
            switch edge {
            case .top:
                XCTAssertEqual(r, RectangleCornerRadii(topLeading: 0, bottomLeading: 16, bottomTrailing: 16, topTrailing: 0))
            case .left:
                XCTAssertEqual(r, RectangleCornerRadii(topLeading: 0, bottomLeading: 0, bottomTrailing: 16, topTrailing: 16))
            case .right:
                XCTAssertEqual(r, RectangleCornerRadii(topLeading: 16, bottomLeading: 16, bottomTrailing: 0, topTrailing: 0))
            case .none, .bottom:
                XCTAssertEqual(r, RectangleCornerRadii(topLeading: 16, bottomLeading: 16, bottomTrailing: 16, topTrailing: 16))
            }
        }

        // 静默长条态
        let noneBar = FloatingWindowShellView.cornerRadii(isShaded: true, dockedEdge: .none, isSideStripCollapsed: false)
        XCTAssertEqual(noneBar, RectangleCornerRadii(topLeading: 17, bottomLeading: 17, bottomTrailing: 17, topTrailing: 17))

        let topBar = FloatingWindowShellView.cornerRadii(isShaded: true, dockedEdge: .top, isSideStripCollapsed: false)
        XCTAssertEqual(topBar, RectangleCornerRadii(topLeading: 0, bottomLeading: 16, bottomTrailing: 16, topTrailing: 0))

        let bottomBar = FloatingWindowShellView.cornerRadii(isShaded: true, dockedEdge: .bottom, isSideStripCollapsed: false)
        XCTAssertEqual(bottomBar, RectangleCornerRadii(topLeading: 16, bottomLeading: 6, bottomTrailing: 6, topTrailing: 16))

        let leftBar = FloatingWindowShellView.cornerRadii(isShaded: true, dockedEdge: .left, isSideStripCollapsed: false)
        XCTAssertEqual(leftBar, RectangleCornerRadii(topLeading: 6, bottomLeading: 6, bottomTrailing: 17, topTrailing: 17))

        let rightBar = FloatingWindowShellView.cornerRadii(isShaded: true, dockedEdge: .right, isSideStripCollapsed: false)
        XCTAssertEqual(rightBar, RectangleCornerRadii(topLeading: 17, bottomLeading: 17, bottomTrailing: 6, topTrailing: 6))

        // 侧壁极细磁条态
        let leftStrip = FloatingWindowShellView.cornerRadii(isShaded: true, dockedEdge: .left, isSideStripCollapsed: true)
        XCTAssertEqual(leftStrip, RectangleCornerRadii(topLeading: 0, bottomLeading: 0, bottomTrailing: 8, topTrailing: 8))

        let rightStrip = FloatingWindowShellView.cornerRadii(isShaded: true, dockedEdge: .right, isSideStripCollapsed: true)
        XCTAssertEqual(rightStrip, RectangleCornerRadii(topLeading: 8, bottomLeading: 8, bottomTrailing: 0, topTrailing: 0))

        let fallbackStrip = FloatingWindowShellView.cornerRadii(isShaded: true, dockedEdge: .top, isSideStripCollapsed: true)
        XCTAssertEqual(fallbackStrip, RectangleCornerRadii(topLeading: 8, bottomLeading: 8, bottomTrailing: 8, topTrailing: 8))
    }

    @MainActor
    func testMagneticCoilOverlayFrameRemainsNarrowBand() {
        let visibleFrame = CGRect(x: 0, y: 0, width: 1440, height: 900)

        let topFrame = MagneticCoilOverlayController.overlayFrame(
            edge: .top,
            railSpanCenter: 720,
            railSpanLength: 260,
            in: visibleFrame
        )
        XCTAssertEqual(topFrame.height, MagneticCoilOverlayController.bandThickness)
        XCTAssertEqual(topFrame.maxY, visibleFrame.maxY)
        XCTAssertEqual(topFrame.width, 380)
        XCTAssertLessThan(topFrame.height, visibleFrame.height * 0.1)

        let leftFrame = MagneticCoilOverlayController.overlayFrame(
            edge: .left,
            railSpanCenter: 10,
            railSpanLength: 140,
            in: visibleFrame
        )
        XCTAssertEqual(leftFrame.width, MagneticCoilOverlayController.bandThickness)
        XCTAssertEqual(leftFrame.minX, visibleFrame.minX)
        XCTAssertEqual(leftFrame.minY, visibleFrame.minY)
        XCTAssertEqual(leftFrame.height, 260)

        let rightFrame = MagneticCoilOverlayController.overlayFrame(
            edge: .right,
            railSpanCenter: 890,
            railSpanLength: 140,
            in: visibleFrame
        )
        XCTAssertEqual(rightFrame.width, MagneticCoilOverlayController.bandThickness)
        XCTAssertEqual(rightFrame.maxX, visibleFrame.maxX)
        XCTAssertEqual(rightFrame.maxY, visibleFrame.maxY)

        XCTAssertEqual(
            MagneticCoilOverlayController.overlayFrame(edge: .none, railSpanCenter: 100, railSpanLength: 100, in: visibleFrame),
            .zero
        )
    }

    @MainActor
    func testSideDockedMagneticStripAndMagneticCoilRenderOffscreen() {
        let store = makeStore()

        // 侧壁极细磁条左/右两态离屏渲染
        for edge in [FloatingDockEdge.left, .right] {
            let strip = SideDockedMagneticStripView(
                store: store,
                dockedEdge: edge,
                onExpand: {},
                onSlideOut: {},
                onDragEnded: {}
            )
            .environment(\.colorScheme, .dark)

            let host = NSHostingView(rootView: strip)
            host.frame = NSRect(
                x: 0,
                y: 0,
                width: FloatingWindowGeometry.sideEdgeStripWidth,
                height: FloatingWindowGeometry.sideEdgeStripHeight
            )
            host.layoutSubtreeIfNeeded()
            XCTAssertEqual(host.frame.width, FloatingWindowGeometry.sideEdgeStripWidth)
            XCTAssertEqual(host.frame.height, FloatingWindowGeometry.sideEdgeStripHeight)

            let renderer = ImageRenderer(content: strip)
            renderer.scale = 2.0
            XCTAssertNotNil(renderer.cgImage, "SideDockedMagneticStripView (\(edge.rawValue)) 应离屏渲染有效 CGImage")
        }

        // 顶/底带磁吸锚线静默长条离屏渲染
        for edge in [FloatingDockEdge.top, .bottom] {
            let bar = SilentBarView(
                store: store,
                onExpand: {},
                dockedEdge: edge,
                onDragEnded: {}
            )
            .frame(width: FloatingWindowGeometry.silentBarWidth, height: FloatingWindowGeometry.silentBarHeight)
            .environment(\.colorScheme, .dark)

            let renderer = ImageRenderer(content: bar)
            renderer.scale = 2.0
            XCTAssertNotNil(renderer.cgImage, "SilentBarView (\(edge.rawValue)) 应离屏渲染有效 CGImage")
        }

        // 电磁定子线圈四边在感应/锁定/闭合脉冲态下离屏渲染
        for edge in [FloatingDockEdge.top, .bottom, .left, .right] {
            let size = edge.isHorizontalEdge ? CGSize(width: 380, height: 56) : CGSize(width: 56, height: 220)
            let canvas = MagneticCoilCanvas(
                edge: edge,
                railSpanLength: edge.isHorizontalEdge ? 260 : 120,
                accentColor: Color(agentPulseHex: 0x6AA8FF),
                intensity: 0.85,
                lockedProgress: 1.0,
                latchProgress: 0.35
            )
            .frame(width: size.width, height: size.height)

            let host = NSHostingView(rootView: canvas)
            host.frame = CGRect(origin: .zero, size: size)
            host.layoutSubtreeIfNeeded()

            let renderer = ImageRenderer(content: canvas)
            renderer.scale = 2.0
            XCTAssertNotNil(renderer.cgImage, "MagneticCoilCanvas (\(edge.rawValue)) 应离屏渲染有效 CGImage")

            let fieldView = MagneticCoilFieldView(
                edge: edge,
                intensity: 0.72,
                isLocked: true,
                railSpanLength: edge.isHorizontalEdge ? 260 : 120
            )
            .frame(width: size.width, height: size.height)

            let fieldHost = NSHostingView(rootView: fieldView)
            fieldHost.frame = CGRect(origin: .zero, size: size)
            fieldHost.layoutSubtreeIfNeeded()
            XCTAssertEqual(fieldHost.frame.size, size)
        }
    }

    func testMagneticDockSettingsAndViewsRespectRenderingRedlines() throws {
        let root = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .appendingPathComponent("Sources/AgentPulseNotch", isDirectory: true)

        let settingsSource = try String(
            contentsOf: root.appendingPathComponent("Views/Settings/SettingsView.swift"),
            encoding: .utf8
        )
        XCTAssertTrue(settingsSource.contains("title: \"边缘磁吸停靠\""))
        XCTAssertTrue(settingsSource.contains("store.floatingWindowMagneticSnapEnabled"))
        XCTAssertTrue(settingsSource.contains("store.setFloatingWindowMagneticSnapEnabled(enabled)"))

        let silentBarSource = try String(
            contentsOf: root.appendingPathComponent("Views/SilentBarView.swift"),
            encoding: .utf8
        )
        let stripMarker = "struct SideDockedMagneticStripView"
        let splitParts = silentBarSource.components(separatedBy: stripMarker)
        XCTAssertEqual(splitParts.count, 2, "SilentBarView.swift 应包含唯一的 SideDockedMagneticStripView 定义")
        XCTAssertTrue(splitParts[0].contains("OpticalEyesView("), "横向静默长条 SilentBarView 应渲染 OpticalEyesView")
        XCTAssertFalse(splitParts[1].contains("OpticalEyesView("), "侧壁磁条 SideDockedMagneticStripView 严禁渲染 OpticalEyesView")

        let guardedRelativePaths = [
            "Window/MagneticCoilOverlayController.swift",
            "Views/MagneticCoilFieldView.swift",
            "Views/SilentBarView.swift",
            "Views/FloatingWindowShellView.swift",
        ]
        let forbiddenTokens = [".blur(", ".compositingGroup(", "matchedGeometryEffect(", ".popover(", "Menu(", "LazyVStack", "@available(macOS 26", "TimelineView("]
        for rel in guardedRelativePaths {
            let src = try String(contentsOf: root.appendingPathComponent(rel), encoding: .utf8)
            let codeOnly = src
                .components(separatedBy: .newlines)
                .filter { !$0.trimmingCharacters(in: .whitespaces).hasPrefix("//") }
                .joined(separator: "\n")
            for token in forbiddenTokens {
                XCTAssertFalse(codeOnly.contains(token), "\(rel) 禁止使用 \(token)")
            }
        }
    }
}
