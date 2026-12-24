import XCTest
@testable import AgentPulseNotch

final class FloatingWindowGeometryTests: XCTestCase {
    private var suiteName: String!
    private var defaults: UserDefaults!

    override func setUp() {
        super.setUp()
        suiteName = "FloatingWindowGeometryTests.\(UUID().uuidString)"
        defaults = UserDefaults(suiteName: suiteName)!
        defaults.removePersistentDomain(forName: suiteName)
    }

    override func tearDown() {
        defaults.removePersistentDomain(forName: suiteName)
        defaults = nil
        suiteName = nil
        super.tearDown()
    }

    // MARK: - Preferences & PulseStore

    func testEnumMetadataAndDefaults() {
        XCTAssertEqual(WindowFormFactor.allCases, [.notch, .floatingWindow])
        XCTAssertEqual(WindowFormFactor.notch.rawValue, "notch")
        XCTAssertEqual(WindowFormFactor.notch.title, "灵动岛")
        XCTAssertEqual(WindowFormFactor.floatingWindow.rawValue, "floating_window")
        XCTAssertEqual(WindowFormFactor.floatingWindow.title, "悬浮窗条")

        XCTAssertEqual(FloatingBarExpandGesture.allCases, [.doubleClick, .singleClick])
        XCTAssertEqual(FloatingBarExpandGesture.doubleClick.rawValue, "double_click")
        XCTAssertEqual(FloatingBarExpandGesture.doubleClick.title, "双击展开")
        XCTAssertEqual(FloatingBarExpandGesture.singleClick.rawValue, "single_click")
        XCTAssertEqual(FloatingBarExpandGesture.singleClick.title, "单击展开")
    }

    @MainActor
    func testPulseStoreFloatingPreferencesPersistenceAndCallbacks() {
        let store = PulseStore(
            socketPath: "/tmp/vigil-test-\(UUID().uuidString).sock",
            userDefaults: defaults
        )

        XCTAssertEqual(store.windowFormFactor, .notch)
        XCTAssertTrue(store.floatingWindowAlwaysOnTop)
        XCTAssertEqual(store.floatingBarExpandGesture, .doubleClick)
        XCTAssertFalse(store.floatingWindowAutoShadeOnClickOutside)
        XCTAssertFalse(store.isFloatingWindowShaded)

        var formFactorEvents: [WindowFormFactor] = []
        var windowPrefChangeCount = 0
        var resetPositionCount = 0

        store.onWindowFormFactorChanged = { formFactorEvents.append($0) }
        store.onWindowPreferencesChanged = { windowPrefChangeCount += 1 }
        store.onResetFloatingWindowPositionRequested = { resetPositionCount += 1 }

        // No-op when setting same value
        store.setWindowFormFactor(.notch)
        store.setFloatingWindowAlwaysOnTop(true)
        store.setFloatingBarExpandGesture(.doubleClick)
        store.setFloatingWindowAutoShadeOnClickOutside(false)
        XCTAssertEqual(formFactorEvents, [])
        XCTAssertEqual(windowPrefChangeCount, 0)

        // Mutate all preferences
        store.setWindowFormFactor(.floatingWindow)
        store.setFloatingWindowAlwaysOnTop(false)
        store.setFloatingBarExpandGesture(.singleClick)
        store.setFloatingWindowAutoShadeOnClickOutside(true)
        store.requestResetFloatingWindowPosition()

        XCTAssertEqual(formFactorEvents, [.floatingWindow])
        XCTAssertEqual(windowPrefChangeCount, 4)
        XCTAssertEqual(resetPositionCount, 1)

        // Reload in a fresh store to verify UserDefaults round-trip
        let reloaded = PulseStore(
            socketPath: "/tmp/vigil-test-\(UUID().uuidString).sock",
            userDefaults: defaults
        )
        XCTAssertEqual(reloaded.windowFormFactor, .floatingWindow)
        XCTAssertFalse(reloaded.floatingWindowAlwaysOnTop)
        XCTAssertEqual(reloaded.floatingBarExpandGesture, .singleClick)
        XCTAssertTrue(reloaded.floatingWindowAutoShadeOnClickOutside)

        // Reset restores defaults and clears saved frames
        FloatingWindowGeometry.saveFrame(
            FloatingWindowDisplayFrameRecord(x: 120, topY: 700, isShaded: true),
            forDisplayKey: "id:1|1440x900",
            to: defaults
        )
        XCTAssertEqual(FloatingWindowGeometry.loadSavedFrames(from: defaults).count, 1)

        var resetFormFactorEvents: [WindowFormFactor] = []
        reloaded.onWindowFormFactorChanged = { resetFormFactorEvents.append($0) }
        reloaded.isFloatingWindowShaded = true
        reloaded.resetPreferencesToDefaults()

        XCTAssertEqual(reloaded.windowFormFactor, .notch)
        XCTAssertTrue(reloaded.floatingWindowAlwaysOnTop)
        XCTAssertEqual(reloaded.floatingBarExpandGesture, .doubleClick)
        XCTAssertFalse(reloaded.floatingWindowAutoShadeOnClickOutside)
        XCTAssertFalse(reloaded.isFloatingWindowShaded)
        XCTAssertEqual(resetFormFactorEvents, [.notch])
        XCTAssertTrue(FloatingWindowGeometry.loadSavedFrames(from: defaults).isEmpty)
    }

    // MARK: - Display Fingerprints & Clamping Helpers

    func testDisplayFingerprintDeterminism() {
        XCTAssertEqual(
            FloatingWindowGeometry.displayFingerprint(
                displayID: 42,
                localizedName: "Built-in Retina Display",
                frameSize: CGSize(width: 1512.2, height: 982.4)
            ),
            "id:42|1512x982"
        )
        XCTAssertEqual(
            FloatingWindowGeometry.displayFingerprint(
                displayID: nil,
                localizedName: "  Studio|Display ",
                frameSize: CGSize(width: 2560, height: 1440)
            ),
            "name:studio_display|2560x1440"
        )
        XCTAssertEqual(
            FloatingWindowGeometry.displayFingerprint(
                displayID: 0,
                localizedName: "",
                frameSize: CGSize(width: 1920, height: 1080)
            ),
            "name:unknown|1920x1080"
        )
    }

    func testClampedExpandedHeight() {
        XCTAssertEqual(FloatingWindowGeometry.clampedExpandedHeight(40), FloatingWindowGeometry.minExpandedHeight)
        XCTAssertEqual(FloatingWindowGeometry.clampedExpandedHeight(320), 320)
        XCTAssertEqual(FloatingWindowGeometry.clampedExpandedHeight(999), FloatingWindowGeometry.maxExpandedHeight)
        XCTAssertEqual(FloatingWindowGeometry.clampedExpandedHeight(.nan), FloatingWindowGeometry.minExpandedHeight)
    }

    func testDefaultFrameAndOffScreenClamping() {
        let visible = CGRect(x: 0, y: 0, width: 1440, height: 900)
        let size = CGSize(width: FloatingWindowGeometry.expandedWidth, height: 260)

        let def = FloatingWindowGeometry.defaultFrame(size: size, in: visible)
        XCTAssertEqual(def.midX, visible.midX, accuracy: 0.001)
        XCTAssertEqual(def.maxY, visible.maxY - 24, accuracy: 0.001)
        XCTAssertEqual(def.size, size)

        // Off-screen / unplugged monitor recovery
        let offScreen = CGRect(x: 2600, y: -400, width: size.width, height: size.height)
        let clamped = FloatingWindowGeometry.clampedFrame(offScreen, in: visible)
        XCTAssertEqual(clamped.maxX, visible.maxX - FloatingWindowGeometry.safeEdgeMargin, accuracy: 0.001)
        XCTAssertEqual(clamped.minY, visible.minY + FloatingWindowGeometry.safeEdgeMargin, accuracy: 0.001)

        // Saved record from larger monitor clamps cleanly into smaller laptop screen
        let record = FloatingWindowDisplayFrameRecord(x: 2100, topY: 1350, isShaded: false)
        let restored = FloatingWindowGeometry.frameFromSavedRecord(record, size: size, in: visible)
        XCTAssertEqual(restored.maxX, visible.maxX - FloatingWindowGeometry.safeEdgeMargin, accuracy: 0.001)
        XCTAssertEqual(restored.maxY, visible.maxY - FloatingWindowGeometry.safeEdgeMargin, accuracy: 0.001)

        // Small visible frame smaller than window does not crash
        let tinyVisible = CGRect(x: 10, y: 20, width: 200, height: 80)
        let tinyClamped = FloatingWindowGeometry.clampedFrame(offScreen, in: tinyVisible)
        XCTAssertEqual(tinyClamped.size, size)
        XCTAssertEqual(tinyClamped.midX, tinyVisible.midX, accuracy: 0.001)
        XCTAssertEqual(tinyClamped.maxY, tinyVisible.maxY, accuracy: 0.001)
    }

    // MARK: - Transition Anchoring & Push-Up Restoration

    func testComputeTransitionFrameLocksTopEdgeAndHorizontalSide() {
        let visible = CGRect(x: 0, y: 0, width: 1440, height: 900)

        // Left half: collapsing locks minX and maxY
        let leftExpanded = CGRect(x: 100, y: 500, width: 580, height: 300) // midX = 390 < 720, maxY = 800
        let leftBarResult = FloatingWindowGeometry.computeTransitionFrame(
            current: leftExpanded,
            targetSize: CGSize(width: 352, height: 34),
            visibleFrame: visible,
            isShadingToBar: true,
            savedPrePushTopY: nil
        )
        XCTAssertEqual(leftBarResult.frame.minX, 100, accuracy: 0.001)
        XCTAssertEqual(leftBarResult.frame.maxY, 800, accuracy: 0.001)
        XCTAssertEqual(leftBarResult.frame.width, 352, accuracy: 0.001)
        XCTAssertEqual(leftBarResult.frame.height, 34, accuracy: 0.001)
        XCTAssertNil(leftBarResult.pushedUpFromTopY)

        // Left half: expanding back locks minX and maxY
        let leftReexpand = FloatingWindowGeometry.computeTransitionFrame(
            current: leftBarResult.frame,
            targetSize: CGSize(width: 580, height: 300),
            visibleFrame: visible,
            isShadingToBar: false,
            savedPrePushTopY: nil
        )
        XCTAssertEqual(leftReexpand.frame, leftExpanded)
        XCTAssertNil(leftReexpand.pushedUpFromTopY)

        // Right half: collapsing locks maxX and maxY
        let rightExpanded = CGRect(x: 800, y: 480, width: 580, height: 320) // midX = 1090 > 720, maxX = 1380, maxY = 800
        let rightBarResult = FloatingWindowGeometry.computeTransitionFrame(
            current: rightExpanded,
            targetSize: CGSize(width: 352, height: 34),
            visibleFrame: visible,
            isShadingToBar: true,
            savedPrePushTopY: nil
        )
        XCTAssertEqual(rightBarResult.frame.maxX, 1380, accuracy: 0.001)
        XCTAssertEqual(rightBarResult.frame.maxY, 800, accuracy: 0.001)
        XCTAssertNil(rightBarResult.pushedUpFromTopY)

        // Right half: expanding back locks maxX and maxY
        let rightReexpand = FloatingWindowGeometry.computeTransitionFrame(
            current: rightBarResult.frame,
            targetSize: CGSize(width: 580, height: 320),
            visibleFrame: visible,
            isShadingToBar: false,
            savedPrePushTopY: nil
        )
        XCTAssertEqual(rightReexpand.frame, rightExpanded)
        XCTAssertNil(rightReexpand.pushedUpFromTopY)
    }

    func testComputeTransitionFrameBottomPushUpAndExactRestore() {
        let visible = CGRect(x: 0, y: 0, width: 1440, height: 900)
        // Bar resting near bottom edge: topY = 90
        let nearBottomBar = CGRect(x: 120, y: 56, width: 352, height: 34)

        let expanded = FloatingWindowGeometry.computeTransitionFrame(
            current: nearBottomBar,
            targetSize: CGSize(width: 580, height: 320),
            visibleFrame: visible,
            isShadingToBar: false,
            savedPrePushTopY: nil
        )
        XCTAssertEqual(expanded.frame.minY, FloatingWindowGeometry.safeEdgeMargin, accuracy: 0.001)
        XCTAssertEqual(expanded.frame.maxY, FloatingWindowGeometry.safeEdgeMargin + 320, accuracy: 0.001)
        XCTAssertEqual(expanded.pushedUpFromTopY, 90)

        // Further growth while already pushed up preserves original pre-push topY
        let grown = FloatingWindowGeometry.computeTransitionFrame(
            current: expanded.frame,
            targetSize: CGSize(width: 580, height: 420),
            visibleFrame: visible,
            isShadingToBar: false,
            savedPrePushTopY: expanded.pushedUpFromTopY
        )
        XCTAssertEqual(grown.frame.minY, FloatingWindowGeometry.safeEdgeMargin, accuracy: 0.001)
        XCTAssertEqual(grown.pushedUpFromTopY, 90)

        // Collapsing back restores exact original topY = 90
        let collapsed = FloatingWindowGeometry.computeTransitionFrame(
            current: grown.frame,
            targetSize: CGSize(width: 352, height: 34),
            visibleFrame: visible,
            isShadingToBar: true,
            savedPrePushTopY: grown.pushedUpFromTopY
        )
        XCTAssertEqual(collapsed.frame.maxY, 90, accuracy: 0.001)
        XCTAssertEqual(collapsed.frame.minY, 56, accuracy: 0.001)
        XCTAssertNil(collapsed.pushedUpFromTopY)
    }

    // MARK: - Magnetic Snapping

    func testSnappedFrameAllFourEdgesAndThreshold() {
        let visible = CGRect(x: 0, y: 0, width: 1440, height: 900)
        let margin = FloatingWindowGeometry.safeEdgeMargin // 8
        let size = CGSize(width: 352, height: 34)

        // Left within 16pt (margin + 12 = 20) -> snaps to 8
        let nearLeft = CGRect(x: margin + 12, y: 400, width: size.width, height: size.height)
        XCTAssertEqual(FloatingWindowGeometry.snappedFrame(nearLeft, in: visible).minX, margin, accuracy: 0.001)

        // Right within 16pt -> snaps to maxX - margin
        let nearRight = CGRect(x: visible.maxX - margin - size.width - 15, y: 400, width: size.width, height: size.height)
        XCTAssertEqual(FloatingWindowGeometry.snappedFrame(nearRight, in: visible).maxX, visible.maxX - margin, accuracy: 0.001)

        // Bottom within 16pt -> snaps to margin
        let nearBottom = CGRect(x: 500, y: margin + 16, width: size.width, height: size.height)
        XCTAssertEqual(FloatingWindowGeometry.snappedFrame(nearBottom, in: visible).minY, margin, accuracy: 0.001)

        // Top within 16pt -> snaps to maxY - margin
        let nearTop = CGRect(x: 500, y: visible.maxY - margin - size.height - 10, width: size.width, height: size.height)
        XCTAssertEqual(FloatingWindowGeometry.snappedFrame(nearTop, in: visible).maxY, visible.maxY - margin, accuracy: 0.001)

        // Beyond threshold (17pt away from margin on every axis) -> does not snap
        let beyondLeftBottom = CGRect(x: margin + 17, y: margin + 17, width: size.width, height: size.height)
        let result = FloatingWindowGeometry.snappedFrame(beyondLeftBottom, in: visible)
        XCTAssertEqual(result.minX, margin + 17, accuracy: 0.001)
        XCTAssertEqual(result.minY, margin + 17, accuracy: 0.001)
    }

    // MARK: - Persistence Round-Trip

    func testSavedFramesRoundTripAndClear() {
        XCTAssertTrue(FloatingWindowGeometry.loadSavedFrames(from: defaults).isEmpty)

        let builtIn = FloatingWindowDisplayFrameRecord(x: 120.5, topY: 910.25, isShaded: false)
        let external = FloatingWindowDisplayFrameRecord(x: 2048.0, topY: 1380.0, isShaded: true)

        FloatingWindowGeometry.saveFrame(builtIn, forDisplayKey: "id:1|1512x982", to: defaults)
        FloatingWindowGeometry.saveFrame(external, forDisplayKey: "id:2|2560x1440", to: defaults)

        let loaded = FloatingWindowGeometry.loadSavedFrames(from: defaults)
        XCTAssertEqual(loaded.count, 2)
        XCTAssertEqual(loaded["id:1|1512x982"], builtIn)
        XCTAssertEqual(loaded["id:2|2560x1440"], external)

        // Overwrite existing display key without clobbering the other
        let updatedBuiltIn = FloatingWindowDisplayFrameRecord(x: 300, topY: 850, isShaded: true)
        FloatingWindowGeometry.saveFrame(updatedBuiltIn, forDisplayKey: "id:1|1512x982", to: defaults)
        let loadedAfterUpdate = FloatingWindowGeometry.loadSavedFrames(from: defaults)
        XCTAssertEqual(loadedAfterUpdate["id:1|1512x982"], updatedBuiltIn)
        XCTAssertEqual(loadedAfterUpdate["id:2|2560x1440"], external)

        FloatingWindowGeometry.clearSavedFrames(in: defaults)
        XCTAssertTrue(FloatingWindowGeometry.loadSavedFrames(from: defaults).isEmpty)
    }
}
