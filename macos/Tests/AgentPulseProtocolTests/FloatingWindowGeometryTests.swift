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

        XCTAssertEqual(FloatingBarExpandGesture.allCases, [.doubleClick, .singleClick, .hover])
        XCTAssertEqual(FloatingBarExpandGesture.doubleClick.rawValue, "double_click")
        XCTAssertEqual(FloatingBarExpandGesture.doubleClick.title, "双击切换")
        XCTAssertEqual(FloatingBarExpandGesture.singleClick.rawValue, "single_click")
        XCTAssertEqual(FloatingBarExpandGesture.singleClick.title, "单击切换")
        XCTAssertEqual(FloatingBarExpandGesture.hover.rawValue, "hover")
        XCTAssertEqual(FloatingBarExpandGesture.hover.title, "悬停展开")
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
        XCTAssertTrue(store.floatingWindowMagneticSnapEnabled)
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
        store.setFloatingWindowMagneticSnapEnabled(true)
        XCTAssertEqual(formFactorEvents, [])
        XCTAssertEqual(windowPrefChangeCount, 0)

        // Mutate all preferences
        store.setWindowFormFactor(.floatingWindow)
        store.setFloatingWindowAlwaysOnTop(false)
        store.setFloatingBarExpandGesture(.singleClick)
        store.setFloatingWindowAutoShadeOnClickOutside(true)
        store.setFloatingWindowMagneticSnapEnabled(false)
        store.requestResetFloatingWindowPosition()

        XCTAssertEqual(formFactorEvents, [.floatingWindow])
        XCTAssertEqual(windowPrefChangeCount, 5)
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
        XCTAssertFalse(reloaded.floatingWindowMagneticSnapEnabled)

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
        XCTAssertTrue(reloaded.floatingWindowMagneticSnapEnabled)
        XCTAssertFalse(reloaded.isFloatingWindowShaded)
        XCTAssertEqual(resetFormFactorEvents, [.notch])
        XCTAssertTrue(FloatingWindowGeometry.loadSavedFrames(from: defaults).isEmpty)
    }

    func testSideEdgeExpandedFrameCentersAroundStripAndStaysFlushToBezel() {
        let screen = CGRect(x: 0, y: 0, width: 1920, height: 1050)
        let targetSize = CGSize(width: FloatingWindowGeometry.expandedWidth, height: 360)

        // Right-edge mid-screen strip -> drawer sits flush to right edge and vertically centered on strip
        let rightExpanded = FloatingWindowGeometry.sideEdgeExpandedFrame(
            anchorMidY: 540,
            targetSize: targetSize,
            edge: .right,
            in: screen
        )
        XCTAssertEqual(rightExpanded.maxX, screen.maxX, accuracy: 0.001)
        XCTAssertEqual(rightExpanded.midY, 540, accuracy: 0.001)
        XCTAssertEqual(rightExpanded.width, FloatingWindowGeometry.expandedWidth, accuracy: 0.001)
        XCTAssertEqual(rightExpanded.height, 360, accuracy: 0.001)

        // Left-edge top-clamped strip -> drawer stays flush to left edge and inside safe top margin
        let leftTopExpanded = FloatingWindowGeometry.sideEdgeExpandedFrame(
            anchorMidY: 1000,
            targetSize: targetSize,
            edge: .left,
            in: screen
        )
        XCTAssertEqual(leftTopExpanded.minX, screen.minX, accuracy: 0.001)
        XCTAssertEqual(leftTopExpanded.maxY, screen.maxY - FloatingWindowGeometry.safeEdgeMargin, accuracy: 0.001)

        // Left-edge bottom-clamped strip -> drawer stays inside safe bottom margin
        let leftBottomExpanded = FloatingWindowGeometry.sideEdgeExpandedFrame(
            anchorMidY: 40,
            targetSize: targetSize,
            edge: .left,
            in: screen
        )
        XCTAssertEqual(leftBottomExpanded.minX, screen.minX, accuracy: 0.001)
        XCTAssertEqual(leftBottomExpanded.minY, screen.minY + FloatingWindowGeometry.safeEdgeMargin, accuracy: 0.001)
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

        // Switching from a tall tab to a shorter tab while pushed up MUST stay bottom-anchored
        // instead of floating upward off the bottom edge!
        let shrunk = FloatingWindowGeometry.computeTransitionFrame(
            current: grown.frame,
            targetSize: CGSize(width: 580, height: 250),
            visibleFrame: visible,
            isShadingToBar: false,
            savedPrePushTopY: grown.pushedUpFromTopY
        )
        XCTAssertEqual(shrunk.frame.minY, FloatingWindowGeometry.safeEdgeMargin, accuracy: 0.001)
        XCTAssertEqual(shrunk.frame.maxY, FloatingWindowGeometry.safeEdgeMargin + 250, accuracy: 0.001)
        XCTAssertEqual(shrunk.pushedUpFromTopY, 90)

        // Collapsing back restores exact original topY = 90
        let collapsed = FloatingWindowGeometry.computeTransitionFrame(
            current: shrunk.frame,
            targetSize: CGSize(width: 352, height: 34),
            visibleFrame: visible,
            isShadingToBar: true,
            savedPrePushTopY: shrunk.pushedUpFromTopY
        )
        XCTAssertEqual(collapsed.frame.maxY, 90, accuracy: 0.001)
        XCTAssertEqual(collapsed.frame.minY, 56, accuracy: 0.001)
        XCTAssertNil(collapsed.pushedUpFromTopY)
    }

    func testComputeTransitionFrameBottomDockedStaysPinnedAcrossGrowShrinkAndCollapse() {
        let visible = CGRect(x: 0, y: 0, width: 1440, height: 900)
        let bottomY = visible.minY + FloatingWindowGeometry.dockedHorizontalMargin
        let barSize = CGSize(width: FloatingWindowGeometry.silentBarWidth, height: FloatingWindowGeometry.silentBarHeight)
        let bottomBar = CGRect(x: 8, y: bottomY, width: barSize.width, height: barSize.height)

        let shortTab = FloatingWindowGeometry.computeTransitionFrame(
            current: bottomBar,
            targetSize: CGSize(width: 580, height: 230),
            visibleFrame: visible,
            isShadingToBar: false,
            savedPrePushTopY: nil,
            dockEdge: .bottom
        )
        XCTAssertEqual(shortTab.frame.minY, bottomY, accuracy: 0.001)
        XCTAssertEqual(shortTab.frame.maxY, bottomY + 230, accuracy: 0.001)

        let tallTab = FloatingWindowGeometry.computeTransitionFrame(
            current: shortTab.frame,
            targetSize: CGSize(width: 580, height: 360),
            visibleFrame: visible,
            isShadingToBar: false,
            savedPrePushTopY: shortTab.pushedUpFromTopY,
            dockEdge: .bottom
        )
        XCTAssertEqual(tallTab.frame.minY, bottomY, accuracy: 0.001)
        XCTAssertEqual(tallTab.frame.maxY, bottomY + 360, accuracy: 0.001)

        let backToShortTab = FloatingWindowGeometry.computeTransitionFrame(
            current: tallTab.frame,
            targetSize: CGSize(width: 580, height: 250),
            visibleFrame: visible,
            isShadingToBar: false,
            savedPrePushTopY: tallTab.pushedUpFromTopY,
            dockEdge: .bottom
        )
        XCTAssertEqual(backToShortTab.frame.minY, bottomY, accuracy: 0.001)
        XCTAssertEqual(backToShortTab.frame.maxY, bottomY + 250, accuracy: 0.001)

        let collapsed = FloatingWindowGeometry.computeTransitionFrame(
            current: backToShortTab.frame,
            targetSize: barSize,
            visibleFrame: visible,
            isShadingToBar: true,
            savedPrePushTopY: backToShortTab.pushedUpFromTopY,
            dockEdge: .bottom
        )
        XCTAssertEqual(collapsed.frame.minY, bottomY, accuracy: 0.001)
        XCTAssertEqual(collapsed.frame.maxY, bottomY + barSize.height, accuracy: 0.001)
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

    // MARK: - Display Frame Record Backward Compatibility

    func testDisplayFrameRecordLegacyJSONDecodingAndDockEdgeRoundTrip() throws {
        let legacyJSON = #"{"x":140.5,"topY":820.25,"isShaded":true}"#.data(using: .utf8)!
        let decodedLegacy = try JSONDecoder().decode(FloatingWindowDisplayFrameRecord.self, from: legacyJSON)
        XCTAssertEqual(decodedLegacy.x, 140.5)
        XCTAssertEqual(decodedLegacy.topY, 820.25)
        XCTAssertTrue(decodedLegacy.isShaded)
        XCTAssertEqual(decodedLegacy.dockEdge, .none)

        let dockedRecord = FloatingWindowDisplayFrameRecord(x: 0, topY: 700, isShaded: true, dockEdge: .right)
        let encoded = try JSONEncoder().encode(dockedRecord)
        let decodedDocked = try JSONDecoder().decode(FloatingWindowDisplayFrameRecord.self, from: encoded)
        XCTAssertEqual(decodedDocked, dockedRecord)
        XCTAssertTrue(decodedDocked.dockEdge.isDocked)
        XCTAssertTrue(decodedDocked.dockEdge.isSideEdge)
        XCTAssertFalse(decodedDocked.dockEdge.isHorizontalEdge)
        XCTAssertTrue(FloatingDockEdge.top.isHorizontalEdge)
        XCTAssertFalse(FloatingDockEdge.none.isDocked)
    }

    // MARK: - Magnetic Field Induction & Hysteresis

    func testEvaluateMagneticFieldProximityCurveAndHysteresis() {
        let visible = CGRect(x: 0, y: 0, width: 1440, height: 900)
        let size = CGSize(width: 352, height: 34)
        let topTargetY = visible.maxY - FloatingWindowGeometry.dockedTopMargin - size.height // 866

        // Beyond 44pt induction threshold -> .none with unchanged origins
        let farOrigin = CGPoint(x: 500, y: topTargetY - 45)
        let farEval = FloatingWindowGeometry.evaluateMagneticField(
            proposedOrigin: farOrigin,
            windowSize: size,
            in: visible
        )
        XCTAssertEqual(farEval.edge, .none)
        XCTAssertEqual(farEval.inductionIntensity, 0, accuracy: 0.0001)
        XCTAssertFalse(farEval.isLocked)
        XCTAssertEqual(farEval.pulledOrigin, farOrigin)
        XCTAssertEqual(farEval.snappedOrigin, farOrigin)

        // Quadratic intensity ramp from 44pt -> 0pt
        let midEval = FloatingWindowGeometry.evaluateMagneticField(
            proposedOrigin: CGPoint(x: 500, y: topTargetY - 22),
            windowSize: size,
            in: visible
        )
        XCTAssertEqual(midEval.edge, .top)
        XCTAssertEqual(midEval.rawDistance, 22, accuracy: 0.001)
        XCTAssertEqual(midEval.inductionIntensity, 0.25, accuracy: 0.001) // (1 - 22/44)^2 = 0.25
        XCTAssertFalse(midEval.isLocked) // 22 > 18 capture threshold
        XCTAssertEqual(midEval.pulledOrigin.y, topTargetY - 22, accuracy: 0.001)

        let zeroEval = FloatingWindowGeometry.evaluateMagneticField(
            proposedOrigin: CGPoint(x: 500, y: topTargetY),
            windowSize: size,
            in: visible
        )
        XCTAssertEqual(zeroEval.edge, .top)
        XCTAssertEqual(zeroEval.inductionIntensity, 1.0, accuracy: 0.001)
        XCTAssertTrue(zeroEval.isLocked)
        XCTAssertEqual(zeroEval.pulledOrigin.y, topTargetY, accuracy: 0.001)

        // Capture at 16pt
        let captureEval = FloatingWindowGeometry.evaluateMagneticField(
            proposedOrigin: CGPoint(x: 500, y: topTargetY - 16),
            windowSize: size,
            in: visible,
            previousLockedEdge: .none
        )
        XCTAssertTrue(captureEval.isLocked)
        XCTAssertLessThan(captureEval.rawDistance, 16.001)
        XCTAssertGreaterThan(captureEval.pulledOrigin.y, topTargetY - 16) // pulled toward target

        // Stay locked between 16pt and 18pt when previously locked
        let hysteresisOrigin = CGPoint(x: 500, y: topTargetY - 17)
        let lockedHysteresis = FloatingWindowGeometry.evaluateMagneticField(
            proposedOrigin: hysteresisOrigin,
            windowSize: size,
            in: visible,
            previousLockedEdge: .top
        )
        XCTAssertTrue(lockedHysteresis.isLocked)
        XCTAssertGreaterThan(lockedHysteresis.pulledOrigin.y, hysteresisOrigin.y)

        // Exact C1 escape boundary at 18pt: still locked, pulledOrigin == proposedOrigin
        let escapeBoundaryOrigin = CGPoint(x: 500, y: topTargetY - 18)
        let escapeBoundaryEval = FloatingWindowGeometry.evaluateMagneticField(
            proposedOrigin: escapeBoundaryOrigin,
            windowSize: size,
            in: visible,
            previousLockedEdge: .top
        )
        XCTAssertTrue(escapeBoundaryEval.isLocked)
        XCTAssertEqual(escapeBoundaryEval.pulledOrigin.x, escapeBoundaryOrigin.x, accuracy: 0.0001)
        XCTAssertEqual(escapeBoundaryEval.pulledOrigin.y, escapeBoundaryOrigin.y, accuracy: 0.0001)

        // Past 18pt escapes lock
        let escapedEval = FloatingWindowGeometry.evaluateMagneticField(
            proposedOrigin: CGPoint(x: 500, y: topTargetY - 18.5),
            windowSize: size,
            in: visible,
            previousLockedEdge: .top
        )
        XCTAssertFalse(escapedEval.isLocked)
        XCTAssertEqual(escapedEval.pulledOrigin.y, topTargetY - 18.5, accuracy: 0.0001)

        // Priority tie-breaker: top > right > left > bottom within 0.5pt
        let topRightTie = FloatingWindowGeometry.evaluateMagneticField(
            proposedOrigin: CGPoint(x: visible.maxX - size.width - 10, y: topTargetY - 10.2),
            windowSize: size,
            in: visible
        )
        XCTAssertEqual(topRightTie.edge, .top)

        // Disabled bypasses magnetic field completely
        let disabledOrigin = CGPoint(x: 0, y: topTargetY)
        let disabledEval = FloatingWindowGeometry.evaluateMagneticField(
            proposedOrigin: disabledOrigin,
            windowSize: size,
            in: visible,
            previousLockedEdge: .top,
            enabled: false
        )
        XCTAssertEqual(disabledEval.edge, .none)
        XCTAssertEqual(disabledEval.inductionIntensity, 0)
        XCTAssertFalse(disabledEval.isLocked)
        XCTAssertEqual(disabledEval.pulledOrigin, disabledOrigin)
        XCTAssertEqual(disabledEval.snappedOrigin, disabledOrigin)
    }

    func testEvaluateMagneticFieldSupportsSharedSeamSnapAndPushThroughEscape() {
        // 模拟用户真实双屏布局：MacBook 内建屏在左 (-1728..0)，外接 27 寸主屏在右 (0..1920)
        let leftScreen = CGRect(x: -1728, y: 0, width: 1728, height: 1080)
        let mainScreen = CGRect(x: 0, y: 0, width: 1920, height: 1080)
        let both = [leftScreen, mainScreen]
        let size = CGSize(width: 352, height: 34)

        // 1. 主屏左缘（与左屏共享 x = 0 拼缝）+30pt 处唤醒 .left 电磁感应，尚未锁定
        let approachEval = FloatingWindowGeometry.evaluateMagneticField(
            proposedOrigin: CGPoint(x: 30, y: 400),
            windowSize: size,
            in: mainScreen,
            allVisibleFrames: both
        )
        XCTAssertEqual(approachEval.edge, .left)
        XCTAssertEqual(approachEval.rawDistance, 30, accuracy: 0.001)
        XCTAssertGreaterThan(approachEval.inductionIntensity, 0)
        XCTAssertFalse(approachEval.isLocked)

        // 2. 主屏左缘 +12pt 处正常锁定并产生向左磁吸牵引
        let captureEval = FloatingWindowGeometry.evaluateMagneticField(
            proposedOrigin: CGPoint(x: 12, y: 400),
            windowSize: size,
            in: mainScreen,
            allVisibleFrames: both
        )
        XCTAssertEqual(captureEval.edge, .left)
        XCTAssertTrue(captureEval.isLocked)
        XCTAssertEqual(captureEval.snappedOrigin.x, 0, accuracy: 0.001)
        XCTAssertLessThan(captureEval.pulledOrigin.x, 12)

        // 3. 轻微探过拼缝 -10pt 仍保持 .left 锁定并温柔拉回 x = 0
        let slightOvershoot = FloatingWindowGeometry.evaluateMagneticField(
            proposedOrigin: CGPoint(x: -10, y: 400),
            windowSize: size,
            in: mainScreen,
            allVisibleFrames: both,
            previousLockedEdge: .left
        )
        XCTAssertEqual(slightOvershoot.edge, .left)
        XCTAssertEqual(slightOvershoot.rawDistance, 10, accuracy: 0.001)
        XCTAssertTrue(slightOvershoot.isLocked)
        XCTAssertGreaterThan(slightOvershoot.pulledOrigin.x, -10)
        XCTAssertLessThan(slightOvershoot.pulledOrigin.x, 0)

        // 4. 推过 -18pt 逃逸边界：C1 连续零跳变，继续推到 -19pt 平滑脱锁
        let escapeBoundary = FloatingWindowGeometry.evaluateMagneticField(
            proposedOrigin: CGPoint(x: -18, y: 400),
            windowSize: size,
            in: mainScreen,
            allVisibleFrames: both,
            previousLockedEdge: .left
        )
        XCTAssertEqual(escapeBoundary.edge, .left)
        XCTAssertTrue(escapeBoundary.isLocked)
        XCTAssertEqual(escapeBoundary.pulledOrigin.x, -18, accuracy: 0.0001)

        let escaped = FloatingWindowGeometry.evaluateMagneticField(
            proposedOrigin: CGPoint(x: -19, y: 400),
            windowSize: size,
            in: mainScreen,
            allVisibleFrames: both,
            previousLockedEdge: .left
        )
        XCTAssertEqual(escaped.edge, .left)
        XCTAssertFalse(escaped.isLocked)
        XCTAssertEqual(escaped.pulledOrigin.x, -19, accuracy: 0.0001)

        // 5. 推过 -46pt（> 44pt 感应范围）彻底关闭感应，丝滑进入邻屏
        let farIntoNeighbor = FloatingWindowGeometry.evaluateMagneticField(
            proposedOrigin: CGPoint(x: -46, y: 400),
            windowSize: size,
            in: mainScreen,
            allVisibleFrames: both,
            previousLockedEdge: .left
        )
        XCTAssertEqual(farIntoNeighbor.edge, .none)
        XCTAssertEqual(farIntoNeighbor.inductionIntensity, 0, accuracy: 0.0001)
        XCTAssertFalse(farIntoNeighbor.isLocked)
        XCTAssertEqual(farIntoNeighbor.pulledOrigin.x, -46, accuracy: 0.0001)

        // 6. 左屏右缘（同一拼缝 x = 0）同理支持吸附与正向推过跨屏脱锁
        let leftScreenRightEdge = FloatingWindowGeometry.evaluateMagneticField(
            proposedOrigin: CGPoint(x: leftScreen.maxX - size.width - 8, y: 400),
            windowSize: size,
            in: leftScreen,
            allVisibleFrames: both
        )
        XCTAssertEqual(leftScreenRightEdge.edge, .right)
        XCTAssertTrue(leftScreenRightEdge.isLocked)
        XCTAssertEqual(leftScreenRightEdge.snappedOrigin.x, leftScreen.maxX - size.width, accuracy: 0.001)

        let leftScreenPushThrough = FloatingWindowGeometry.evaluateMagneticField(
            proposedOrigin: CGPoint(x: leftScreen.maxX - size.width + 25, y: 400),
            windowSize: size,
            in: leftScreen,
            allVisibleFrames: both,
            previousLockedEdge: .right
        )
        XCTAssertFalse(leftScreenPushThrough.isLocked)
        XCTAssertEqual(leftScreenPushThrough.pulledOrigin.x, leftScreen.maxX - size.width + 25, accuracy: 0.0001)

        // 7. 物理外边（左屏左缘）仍保持单侧距离语义
        let outerLeft = FloatingWindowGeometry.evaluateMagneticField(
            proposedOrigin: CGPoint(x: leftScreen.minX + 4, y: 400),
            windowSize: size,
            in: leftScreen,
            allVisibleFrames: both
        )
        XCTAssertEqual(outerLeft.edge, .left)
        XCTAssertTrue(outerLeft.isLocked)
        XCTAssertEqual(outerLeft.snappedOrigin.x, leftScreen.minX, accuracy: 0.001)
    }

    func testCurtainSnapshotUnifiedIslandMorph() {
        let barRect = CGRect(x: 228, y: 0, width: 352, height: 34)
        let expandedRect = CGRect(x: 0, y: 0, width: 580, height: 320)

        // localCurtainRect AppKit -> SwiftUI top-left conversion
        let canvasAppKit = CGRect(x: 100, y: 400, width: 580, height: 320)
        let barAppKit = CGRect(x: 328, y: 686, width: 352, height: 34)
        let expandedAppKit = CGRect(x: 100, y: 400, width: 580, height: 320)
        XCTAssertEqual(FloatingWindowGeometry.localCurtainRect(barAppKit, in: canvasAppKit), barRect)
        XCTAssertEqual(FloatingWindowGeometry.localCurtainRect(expandedAppKit, in: canvasAppKit), expandedRect)

        // Endpoints match exact rects for both expanding and collapsing
        let expandStart = FloatingWindowGeometry.curtainSnapshot(
            barRect: barRect, expandedRect: expandedRect, progress: 0, isCollapsing: false
        )
        let expandEnd = FloatingWindowGeometry.curtainSnapshot(
            barRect: barRect, expandedRect: expandedRect, progress: 1, isCollapsing: false
        )
        XCTAssertEqual(expandStart.frame, barRect)
        XCTAssertEqual(expandStart.widthProgress, 0, accuracy: 0.0001)
        XCTAssertEqual(expandStart.heightProgress, 0, accuracy: 0.0001)
        XCTAssertEqual(expandEnd.frame, expandedRect)
        XCTAssertEqual(expandEnd.widthProgress, 1, accuracy: 0.0001)
        XCTAssertEqual(expandEnd.heightProgress, 1, accuracy: 0.0001)

        let collapseStart = FloatingWindowGeometry.curtainSnapshot(
            barRect: barRect, expandedRect: expandedRect, progress: 1, isCollapsing: true
        )
        let collapseEnd = FloatingWindowGeometry.curtainSnapshot(
            barRect: barRect, expandedRect: expandedRect, progress: 0, isCollapsing: true
        )
        XCTAssertEqual(collapseStart.frame, expandedRect)
        XCTAssertEqual(collapseEnd.frame, barRect)

        // Unified island morph: width and height move in lockstep on both expand and collapse
        let expandMid = FloatingWindowGeometry.curtainSnapshot(
            barRect: barRect, expandedRect: expandedRect, progress: 0.5, isCollapsing: false
        )
        XCTAssertEqual(expandMid.widthProgress, 0.5, accuracy: 0.0001)
        XCTAssertEqual(expandMid.heightProgress, 0.5, accuracy: 0.0001)
        XCTAssertEqual(expandMid.frame.width, (barRect.width + expandedRect.width) * 0.5, accuracy: 0.001)
        XCTAssertEqual(expandMid.frame.height, (barRect.height + expandedRect.height) * 0.5, accuracy: 0.001)

        let collapseMid = FloatingWindowGeometry.curtainSnapshot(
            barRect: barRect, expandedRect: expandedRect, progress: 0.5, isCollapsing: true
        )
        XCTAssertEqual(collapseMid.widthProgress, 0.5, accuracy: 0.0001)
        XCTAssertEqual(collapseMid.heightProgress, 0.5, accuracy: 0.0001)
        XCTAssertEqual(collapseMid.frame, expandMid.frame)

        // Clamping out-of-range spring overshoot
        let overshoot = FloatingWindowGeometry.curtainSnapshot(
            barRect: barRect, expandedRect: expandedRect, progress: 1.15, isCollapsing: false
        )
        XCTAssertEqual(overshoot.frame, expandedRect)
        let undershoot = FloatingWindowGeometry.curtainSnapshot(
            barRect: barRect, expandedRect: expandedRect, progress: -0.1, isCollapsing: true
        )
        XCTAssertEqual(undershoot.frame, barRect)
    }

    // MARK: - Side Edge Strip & Docked Transition Geometry

    func testSideEdgeStripAndSlideOutBarSymmetryAndClamping() {
        let visible = CGRect(x: 0, y: 0, width: 1440, height: 900)

        let leftStrip = FloatingWindowGeometry.sideEdgeStripFrame(anchorMidY: 450, edge: .left, in: visible)
        let rightStrip = FloatingWindowGeometry.sideEdgeStripFrame(anchorMidY: 450, edge: .right, in: visible)
        XCTAssertEqual(leftStrip.width, FloatingWindowGeometry.sideEdgeStripWidth)
        XCTAssertEqual(leftStrip.height, FloatingWindowGeometry.sideEdgeStripHeight)
        XCTAssertEqual(leftStrip.minX, visible.minX, accuracy: 0.001)
        XCTAssertEqual(rightStrip.maxX, visible.maxX, accuracy: 0.001)
        XCTAssertEqual(leftStrip.midY, 450, accuracy: 0.001)
        XCTAssertEqual(rightStrip.midY, 450, accuracy: 0.001)

        // Clamping extreme Y
        let topClampedStrip = FloatingWindowGeometry.sideEdgeStripFrame(anchorMidY: 1000, edge: .left, in: visible)
        XCTAssertEqual(topClampedStrip.maxY, visible.maxY - FloatingWindowGeometry.safeEdgeMargin, accuracy: 0.001)
        let bottomClampedStrip = FloatingWindowGeometry.sideEdgeStripFrame(anchorMidY: -50, edge: .right, in: visible)
        XCTAssertEqual(bottomClampedStrip.minY, visible.minY + FloatingWindowGeometry.safeEdgeMargin, accuracy: 0.001)

        // Slide-out bars stay flush against respective side edges and centered vertically on strips
        let leftBar = FloatingWindowGeometry.sideEdgeSlideOutBarFrame(fromStripFrame: leftStrip, edge: .left, in: visible)
        let rightBar = FloatingWindowGeometry.sideEdgeSlideOutBarFrame(fromStripFrame: rightStrip, edge: .right, in: visible)
        XCTAssertEqual(leftBar.width, FloatingWindowGeometry.silentBarWidth)
        XCTAssertEqual(leftBar.height, FloatingWindowGeometry.silentBarHeight)
        XCTAssertEqual(leftBar.minX, visible.minX, accuracy: 0.001)
        XCTAssertEqual(rightBar.maxX, visible.maxX, accuracy: 0.001)
        XCTAssertEqual(leftBar.midY, leftStrip.midY, accuracy: 0.001)
        XCTAssertEqual(rightBar.midY, rightStrip.midY, accuracy: 0.001)

        // Inferred dock edge & dockedFrame helper
        XCTAssertEqual(FloatingWindowGeometry.inferredDockEdge(for: leftStrip, in: visible), .left)
        XCTAssertEqual(FloatingWindowGeometry.inferredDockEdge(for: rightStrip, in: visible), .right)
        let floatingMid = CGRect(x: 400, y: 400, width: 352, height: 34)
        XCTAssertEqual(FloatingWindowGeometry.inferredDockEdge(for: floatingMid, in: visible), .none)
        let dockedTop = FloatingWindowGeometry.dockedFrame(for: floatingMid, edge: .top, in: visible)
        XCTAssertEqual(dockedTop.maxY, visible.maxY - FloatingWindowGeometry.dockedTopMargin, accuracy: 0.001)
        XCTAssertEqual(FloatingWindowGeometry.inferredDockEdge(for: dockedTop, in: visible), .top)

        // Dockable bounds extend ceiling to physical screen top while preserving Dock bottom/side insets
        let screenFrame = CGRect(x: 0, y: 0, width: 1920, height: 1080)
        let visibleFrame = CGRect(x: 0, y: 40, width: 1920, height: 1010)
        let dockBounds = FloatingWindowGeometry.dockableBounds(screenFrame: screenFrame, visibleFrame: visibleFrame)
        XCTAssertEqual(dockBounds.minX, 0)
        XCTAssertEqual(dockBounds.minY, 40)
        XCTAssertEqual(dockBounds.maxX, 1920)
        XCTAssertEqual(dockBounds.maxY, 1080)
    }

    func testComputeTransitionFrameWithDockEdgeNeverDrifts() {
        let visible = CGRect(x: 0, y: 0, width: 1440, height: 900)
        let barSize = CGSize(width: FloatingWindowGeometry.silentBarWidth, height: FloatingWindowGeometry.silentBarHeight)
        let expandedSize = CGSize(width: FloatingWindowGeometry.expandedWidth, height: 280)

        // Docked left: stays flush to left edge on expand and collapse
        let leftBar = CGRect(x: 0, y: 600, width: barSize.width, height: barSize.height)
        let leftExpanded = FloatingWindowGeometry.computeTransitionFrame(
            current: leftBar,
            targetSize: expandedSize,
            visibleFrame: visible,
            isShadingToBar: false,
            savedPrePushTopY: nil,
            dockEdge: .left
        )
        XCTAssertEqual(leftExpanded.frame.minX, visible.minX + FloatingWindowGeometry.dockedSideMargin, accuracy: 0.001)
        XCTAssertEqual(leftExpanded.frame.maxY, leftBar.maxY, accuracy: 0.001)
        let leftCollapsed = FloatingWindowGeometry.computeTransitionFrame(
            current: leftExpanded.frame,
            targetSize: barSize,
            visibleFrame: visible,
            isShadingToBar: true,
            savedPrePushTopY: leftExpanded.pushedUpFromTopY,
            dockEdge: .left
        )
        XCTAssertEqual(leftCollapsed.frame.minX, visible.minX + FloatingWindowGeometry.dockedSideMargin, accuracy: 0.001)
        XCTAssertEqual(leftCollapsed.frame.maxY, leftBar.maxY, accuracy: 0.001)

        // Docked right: stays flush to right edge on expand and collapse
        let rightBar = CGRect(x: visible.maxX - barSize.width, y: 600, width: barSize.width, height: barSize.height)
        let rightExpanded = FloatingWindowGeometry.computeTransitionFrame(
            current: rightBar,
            targetSize: expandedSize,
            visibleFrame: visible,
            isShadingToBar: false,
            savedPrePushTopY: nil,
            dockEdge: .right
        )
        XCTAssertEqual(rightExpanded.frame.maxX, visible.maxX - FloatingWindowGeometry.dockedSideMargin, accuracy: 0.001)
        XCTAssertEqual(rightExpanded.frame.maxY, rightBar.maxY, accuracy: 0.001)
        let rightCollapsed = FloatingWindowGeometry.computeTransitionFrame(
            current: rightExpanded.frame,
            targetSize: barSize,
            visibleFrame: visible,
            isShadingToBar: true,
            savedPrePushTopY: rightExpanded.pushedUpFromTopY,
            dockEdge: .right
        )
        XCTAssertEqual(rightCollapsed.frame.maxX, visible.maxX - FloatingWindowGeometry.dockedSideMargin, accuracy: 0.001)
        XCTAssertEqual(rightCollapsed.frame.maxY, rightBar.maxY, accuracy: 0.001)

        // Docked top: stays anchored flush at maxY - dockedTopMargin on expand and collapse
        let dockedTopY = visible.maxY - FloatingWindowGeometry.dockedTopMargin
        let topBar = CGRect(x: 400, y: dockedTopY - barSize.height, width: barSize.width, height: barSize.height)
        let topExpanded = FloatingWindowGeometry.computeTransitionFrame(
            current: topBar,
            targetSize: expandedSize,
            visibleFrame: visible,
            isShadingToBar: false,
            savedPrePushTopY: nil,
            dockEdge: .top
        )
        XCTAssertEqual(topExpanded.frame.maxY, dockedTopY, accuracy: 0.001)
        let topCollapsed = FloatingWindowGeometry.computeTransitionFrame(
            current: topExpanded.frame,
            targetSize: barSize,
            visibleFrame: visible,
            isShadingToBar: true,
            savedPrePushTopY: topExpanded.pushedUpFromTopY,
            dockEdge: .top
        )
        XCTAssertEqual(topCollapsed.frame.maxY, dockedTopY, accuracy: 0.001)
    }
}
