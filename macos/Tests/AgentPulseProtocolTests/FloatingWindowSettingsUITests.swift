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
            store.setWindowFormFactor(mode)
            store.setFloatingBarExpandGesture(mode == .floatingWindow ? .singleClick : .doubleClick)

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
            XCTAssertGreaterThan(host.fittingSize.height, 0, "IslandScreenSettingsTab 应在 \(mode.rawValue) 形态下正常布局")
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
        store.requestResetFloatingWindowPosition()

        XCTAssertEqual(store.windowFormFactor, .floatingWindow)
        XCTAssertEqual(store.floatingBarExpandGesture, .singleClick)
        XCTAssertFalse(store.floatingWindowAlwaysOnTop)
        XCTAssertTrue(store.floatingWindowAutoShadeOnClickOutside)
        XCTAssertEqual(formFactorHistory, [.floatingWindow])
        XCTAssertEqual(windowPrefChanges, 4)
        XCTAssertEqual(resetRequests, 1)

        // 切回灵动岛并恢复部分设置
        store.setWindowFormFactor(.notch)
        store.setFloatingBarExpandGesture(.doubleClick)
        store.setFloatingWindowAlwaysOnTop(true)
        store.setFloatingWindowAutoShadeOnClickOutside(false)

        XCTAssertEqual(store.windowFormFactor, .notch)
        XCTAssertEqual(store.floatingBarExpandGesture, .doubleClick)
        XCTAssertTrue(store.floatingWindowAlwaysOnTop)
        XCTAssertFalse(store.floatingWindowAutoShadeOnClickOutside)
        XCTAssertEqual(formFactorHistory, [.floatingWindow, .notch])
        XCTAssertEqual(windowPrefChanges, 8)
    }
}
