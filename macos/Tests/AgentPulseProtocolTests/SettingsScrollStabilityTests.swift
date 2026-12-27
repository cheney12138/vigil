import AppKit
import SwiftUI
import XCTest

@testable import AgentPulseNotch

final class SettingsScrollStabilityTests: XCTestCase {

    // MARK: - Helpers

    private final class FlippedDocumentView: NSView {
        override var isFlipped: Bool { true }
    }

    private final class UnflippedDocumentView: NSView {
        override var isFlipped: Bool { false }
    }

    private func makeScrollHarness(
        isFlipped: Bool,
        clipSize: NSSize = NSSize(width: 720, height: 500),
        docHeight: CGFloat = 1200,
        initialTopOffset: CGFloat = 300
    ) -> (
        scrollView: NSScrollView,
        clipView: NSClipView,
        documentView: NSView,
        probeView: SettingsScrollViewTopStabilizer.ProbeView,
        coordinator: SettingsScrollViewTopStabilizer.Coordinator
    ) {
        let scrollView = NSScrollView(frame: NSRect(origin: .zero, size: clipSize))
        let clipView = scrollView.contentView
        clipView.frame = NSRect(origin: .zero, size: clipSize)

        let documentView: NSView = isFlipped
            ? FlippedDocumentView(frame: NSRect(x: 0, y: 0, width: clipSize.width, height: docHeight))
            : UnflippedDocumentView(frame: NSRect(x: 0, y: 0, width: clipSize.width, height: docHeight))

        scrollView.documentView = documentView

        let startOriginY = SettingsScrollViewTopStabilizer.originY(
            forTopOffset: initialTopOffset,
            clipHeight: clipView.bounds.height,
            docHeight: docHeight,
            isFlipped: isFlipped
        )
        clipView.setBoundsOrigin(NSPoint(x: 0, y: startOriginY))
        scrollView.reflectScrolledClipView(clipView)

        let probeView = SettingsScrollViewTopStabilizer.ProbeView(frame: .zero)
        let coordinator = SettingsScrollViewTopStabilizer.Coordinator(initialProgrammaticScrollNonce: 0)
        probeView.coordinator = coordinator
        documentView.addSubview(probeView)
        coordinator.attach(to: probeView)

        return (scrollView, clipView, documentView, probeView, coordinator)
    }

    @MainActor
    private func makeIsolatedStore() -> PulseStore {
        let suiteName = "SettingsScrollStabilityTests.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suiteName)!
        defaults.removePersistentDomain(forName: suiteName)
        return PulseStore(userDefaults: defaults)
    }

    // MARK: - 1. Pure Math (Flipped & Unflipped)

    func testNormalizedTopOffsetAndOriginYFlipped() {
        let clipHeight: CGFloat = 500
        let initialDoc: CGFloat = 1200

        // Scrolled to 300pt from top
        let top = SettingsScrollViewTopStabilizer.normalizedTopOffset(
            boundsOriginY: 300,
            clipHeight: clipHeight,
            docHeight: initialDoc,
            isFlipped: true
        )
        XCTAssertEqual(top, 300, accuracy: 0.001)

        // Document grows +400pt -> originY remains 300pt from top
        let grownOrigin = SettingsScrollViewTopStabilizer.originY(
            forTopOffset: top,
            clipHeight: clipHeight,
            docHeight: initialDoc + 400,
            isFlipped: true
        )
        XCTAssertEqual(grownOrigin, 300, accuracy: 0.001)

        // Document shrinks -400pt (1200 -> 800, maxOffset = 300) -> originY remains 300
        let shrunkOrigin = SettingsScrollViewTopStabilizer.originY(
            forTopOffset: top,
            clipHeight: clipHeight,
            docHeight: initialDoc - 400,
            isFlipped: true
        )
        XCTAssertEqual(shrunkOrigin, 300, accuracy: 0.001)

        // Document shrinks so maxOffset = 150 -> clamps cleanly at bottom
        let clampedOrigin = SettingsScrollViewTopStabilizer.originY(
            forTopOffset: top,
            clipHeight: clipHeight,
            docHeight: 650,
            isFlipped: true
        )
        XCTAssertEqual(clampedOrigin, 150, accuracy: 0.001)

        // Document shorter than clipView -> clamps to 0
        let shortOrigin = SettingsScrollViewTopStabilizer.originY(
            forTopOffset: top,
            clipHeight: clipHeight,
            docHeight: 400,
            isFlipped: true
        )
        XCTAssertEqual(shortOrigin, 0, accuracy: 0.001)
    }

    func testNormalizedTopOffsetAndOriginYUnflipped() {
        let clipHeight: CGFloat = 500
        let initialDoc: CGFloat = 1200

        // Unflipped: top of document is originY = docHeight - clipHeight = 700.
        // Scrolled 300pt down from top => originY = 400.
        let top = SettingsScrollViewTopStabilizer.normalizedTopOffset(
            boundsOriginY: 400,
            clipHeight: clipHeight,
            docHeight: initialDoc,
            isFlipped: false
        )
        XCTAssertEqual(top, 300, accuracy: 0.001)

        // Document grows +400pt (1200 -> 1600):
        // To keep 300pt from top, originY must shift from 400 to 800 (1600 - 500 - 300).
        let grownOrigin = SettingsScrollViewTopStabilizer.originY(
            forTopOffset: top,
            clipHeight: clipHeight,
            docHeight: initialDoc + 400,
            isFlipped: false
        )
        XCTAssertEqual(grownOrigin, 800, accuracy: 0.001)
        XCTAssertEqual(
            SettingsScrollViewTopStabilizer.normalizedTopOffset(
                boundsOriginY: grownOrigin,
                clipHeight: clipHeight,
                docHeight: initialDoc + 400,
                isFlipped: false
            ),
            300,
            accuracy: 0.001
        )

        // Document shrinks -400pt (1200 -> 800): maxOffset = 300 => originY = 0
        let shrunkOrigin = SettingsScrollViewTopStabilizer.originY(
            forTopOffset: top,
            clipHeight: clipHeight,
            docHeight: initialDoc - 400,
            isFlipped: false
        )
        XCTAssertEqual(shrunkOrigin, 0, accuracy: 0.001)

        // Document shrinks to 650 (maxOffset = 150) => clamps to bottom (originY = 0)
        let clampedOrigin = SettingsScrollViewTopStabilizer.originY(
            forTopOffset: top,
            clipHeight: clipHeight,
            docHeight: 650,
            isFlipped: false
        )
        XCTAssertEqual(clampedOrigin, 0, accuracy: 0.001)

        // Document shorter than clipView => originY = 0 (non-negative)
        let shortOrigin = SettingsScrollViewTopStabilizer.originY(
            forTopOffset: top,
            clipHeight: clipHeight,
            docHeight: 400,
            isFlipped: false
        )
        XCTAssertEqual(shortOrigin, 0, accuracy: 0.001)
    }

    // MARK: - 2. Live AppKit NSScrollView Preservation

    func testLiveStabilizerPreservesTopOffsetOnHeightGrowShrinkUnflipped() {
        let harness = makeScrollHarness(
            isFlipped: false,
            clipSize: NSSize(width: 720, height: 500),
            docHeight: 1200,
            initialTopOffset: 300
        )
        defer { harness.coordinator.detach() }

        // Expand +400pt while leaving clipView.bounds.origin.y at 400 (simulating bottom-anchor jump)
        harness.documentView.setFrameSize(NSSize(width: 720, height: 1600))
        let topAfterGrow = SettingsScrollViewTopStabilizer.normalizedTopOffset(
            boundsOriginY: harness.clipView.bounds.origin.y,
            clipHeight: harness.clipView.bounds.height,
            docHeight: harness.documentView.frame.height,
            isFlipped: false
        )
        XCTAssertEqual(topAfterGrow, 300, accuracy: 1.0, "文档增高 +400pt 后顶偏移必须保持在 300pt")

        // Shrink -400pt (1600 -> 1200)
        harness.documentView.setFrameSize(NSSize(width: 720, height: 1200))
        let topAfterShrink = SettingsScrollViewTopStabilizer.normalizedTopOffset(
            boundsOriginY: harness.clipView.bounds.origin.y,
            clipHeight: harness.clipView.bounds.height,
            docHeight: harness.documentView.frame.height,
            isFlipped: false
        )
        XCTAssertEqual(topAfterShrink, 300, accuracy: 1.0, "文档收缩 -400pt 后顶偏移必须保持在 300pt")

        // Shrink further so maxOffset = 150 -> clamps cleanly at bottom
        harness.documentView.setFrameSize(NSSize(width: 720, height: 650))
        let topAfterClamp = SettingsScrollViewTopStabilizer.normalizedTopOffset(
            boundsOriginY: harness.clipView.bounds.origin.y,
            clipHeight: harness.clipView.bounds.height,
            docHeight: harness.documentView.frame.height,
            isFlipped: false
        )
        XCTAssertEqual(topAfterClamp, 150, accuracy: 1.0, "文档缩至不足时顶偏移应收敛到底部 150pt")
    }

    func testLiveStabilizerPreservesTopOffsetAcrossSecondLayoutPassFlipped() {
        let harness = makeScrollHarness(
            isFlipped: true,
            clipSize: NSSize(width: 720, height: 500),
            docHeight: 1200,
            initialTopOffset: 320
        )
        defer { harness.coordinator.detach() }

        // Expand +400pt
        harness.documentView.setFrameSize(NSSize(width: 720, height: 1600))
        // Simulate SwiftUI second layout pass abruptly jumping clipView to bottom (+400pt jump)
        harness.clipView.setBoundsOrigin(NSPoint(x: 0, y: 720))
        harness.scrollView.reflectScrolledClipView(harness.clipView)

        let expectation = expectation(description: "Async verification pass restores topOffset")
        DispatchQueue.main.async {
            expectation.fulfill()
        }
        wait(for: [expectation], timeout: 1.0)

        let restoredTop = SettingsScrollViewTopStabilizer.normalizedTopOffset(
            boundsOriginY: harness.clipView.bounds.origin.y,
            clipHeight: harness.clipView.bounds.height,
            docHeight: harness.documentView.frame.height,
            isFlipped: true
        )
        XCTAssertEqual(restoredTop, 320, accuracy: 1.0, "异步复核 pass 必须拉回被二次布局打偏的视口")
    }

    func testLiveStabilizerYieldsDuringProgrammaticScrollAndLiveScroll() {
        let harness = makeScrollHarness(
            isFlipped: true,
            clipSize: NSSize(width: 720, height: 500),
            docHeight: 1200,
            initialTopOffset: 360
        )
        defer { harness.coordinator.detach() }

        // Trigger programmatic scroll nonce change and jump to top (y = 0)
        harness.coordinator.updateProgrammaticScrollNonce(1)
        harness.clipView.setBoundsOrigin(NSPoint(x: 0, y: 0))
        harness.scrollView.reflectScrolledClipView(harness.clipView)
        harness.documentView.setFrameSize(NSSize(width: 720, height: 1600))

        XCTAssertEqual(
            harness.clipView.bounds.origin.y,
            0,
            accuracy: 1.0,
            "编程式滚顶 200ms 宽限期内严禁把视口拉回旧偏移"
        )

        // Simulate user live scrolling: stabilizer must yield during active gesture
        NotificationCenter.default.post(
            name: NSScrollView.willStartLiveScrollNotification,
            object: harness.scrollView
        )
        XCTAssertTrue(harness.coordinator.isLiveScrolling)
        harness.clipView.setBoundsOrigin(NSPoint(x: 0, y: 500))
        harness.scrollView.reflectScrolledClipView(harness.clipView)
        harness.documentView.setFrameSize(NSSize(width: 720, height: 1900))
        XCTAssertEqual(harness.clipView.bounds.origin.y, 500, accuracy: 1.0)

        NotificationCenter.default.post(
            name: NSScrollView.didEndLiveScrollNotification,
            object: harness.scrollView
        )
        XCTAssertFalse(harness.coordinator.isLiveScrolling)
        XCTAssertEqual(harness.coordinator.lastTopOffset, 500, accuracy: 1.0)
    }

    func testLiveStabilizerDetachRemovesObserversCleanly() {
        let harness = makeScrollHarness(
            isFlipped: false,
            clipSize: NSSize(width: 720, height: 500),
            docHeight: 1200,
            initialTopOffset: 300
        )
        let coordinator = harness.coordinator
        SettingsScrollViewTopStabilizer.dismantleNSView(harness.probeView, coordinator: coordinator)
        XCTAssertNil(harness.probeView.coordinator)
        XCTAssertNil(coordinator.observedScrollView)
        XCTAssertNil(coordinator.observedClipView)
        XCTAssertNil(coordinator.observedDocumentView)

        // Resizing after dismantle should leave clipView untouched
        let originBefore = harness.clipView.bounds.origin.y
        harness.documentView.setFrameSize(NSSize(width: 720, height: 1600))
        XCTAssertEqual(harness.clipView.bounds.origin.y, originBefore, accuracy: 0.001)
    }

    // MARK: - 3. SettingsNavigationModel Promoted-Rule Banner Contract

    @MainActor
    func testPromotedRuleBannerShowDismissAndClearsOnTabChange() {
        let navigation = SettingsNavigationModel(initialTab: .savingsAndCleanup)
        XCTAssertNil(navigation.promotedRuleBannerMessage)
        XCTAssertNil(navigation.promotedRuleBannerAction)

        var actionInvoked = false
        navigation.showPromotedRuleBanner("已转为生效中规则") {
            actionInvoked = true
        }
        XCTAssertEqual(navigation.promotedRuleBannerMessage, "已转为生效中规则")
        XCTAssertNotNil(navigation.promotedRuleBannerAction)

        navigation.promotedRuleBannerAction?()
        XCTAssertTrue(actionInvoked)

        // Explicit dismiss clears both message and closure
        navigation.dismissPromotedRuleBanner()
        XCTAssertNil(navigation.promotedRuleBannerMessage)
        XCTAssertNil(navigation.promotedRuleBannerAction)

        // Changing selectedTab via navigate(to:) clears banner
        navigation.showPromotedRuleBanner("规则已生效") {}
        navigation.navigate(to: .rulesAndAudit)
        XCTAssertNil(navigation.promotedRuleBannerMessage)
        XCTAssertNil(navigation.promotedRuleBannerAction)

        // Direct selectedTab mutation also clears banner
        navigation.showPromotedRuleBanner("规则已生效") {}
        navigation.selectedTab = .toolsAndRuntime
        XCTAssertNil(navigation.promotedRuleBannerMessage)
        XCTAssertNil(navigation.promotedRuleBannerAction)

        // Setting same selectedTab does not wipe banner
        navigation.showPromotedRuleBanner("保持显示") {}
        navigation.selectedTab = .toolsAndRuntime
        XCTAssertEqual(navigation.promotedRuleBannerMessage, "保持显示")
    }

    // MARK: - 4. Offscreen Render with Floating Banner Active

    @MainActor
    func testSettingsRootViewRendersOffscreenWithPromotedRuleBanner() {
        let store = makeIsolatedStore()
        let accessibilityMonitor = AccessibilityTrustMonitor()
        let loginItemModel = LoginItemStatusModel()
        let navigation = SettingsNavigationModel(initialTab: .savingsAndCleanup)
        navigation.showPromotedRuleBanner("已将 1 条建议转为生效中规则") {}

        let root = SettingsView(
            store: store,
            accessibilityMonitor: accessibilityMonitor,
            loginItemModel: loginItemModel,
            navigation: navigation
        )
        .frame(width: 960, height: 640)
        .environment(\.colorScheme, .dark)
        .environment(\.vigilEmbedInScrollView, false)

        let host = NSHostingView(rootView: root)
        host.frame = NSRect(x: 0, y: 0, width: 960, height: 640)
        host.layoutSubtreeIfNeeded()
        XCTAssertEqual(host.frame.width, 960)
        XCTAssertEqual(host.frame.height, 640)
    }

    // MARK: - 5. macOS 26 NSScrollPocket Suppression & Remote Notify Scroll Hygiene

    @MainActor
    func testDisableMacOS26ScrollPocketClearsBackdropAndPortalLayers() {
        let scrollView = NSScrollView(frame: NSRect(x: 0, y: 0, width: 760, height: 600))
        SettingsScrollViewTopStabilizer.disableMacOS26ScrollPocketIfPresent(on: scrollView)

        func countBackdropAndPortalLayers(_ view: NSView) -> (backdrops: Int, portals: Int) {
            var backdrops = (view.layer.map { String(describing: type(of: $0)) } == "CABackdropLayer") ? 1 : 0
            var portals = (view.layer.map { String(describing: type(of: $0)) } == "CAPortalLayer") ? 1 : 0
            for sub in view.subviews {
                let child = countBackdropAndPortalLayers(sub)
                backdrops += child.backdrops
                portals += child.portals
            }
            return (backdrops, portals)
        }

        let counts = countBackdropAndPortalLayers(scrollView)
        XCTAssertEqual(counts.backdrops, 0)
        XCTAssertEqual(counts.portals, 0)
    }

    func testTopStabilizerPreservesTitlebarTopContentInsetAcrossShortAndTallTabs() {
        // Under `.fullSizeContentView` + transparent titlebar, clipView.contentInsets.top ≈ 28pt.
        // Switching between a short tab (docHeight < clipHeight) and a tall tab MUST preserve origin.y = -28pt.
        let topInset: CGFloat = 28
        let clipHeight: CGFloat = 680

        let topAtShort = SettingsScrollViewTopStabilizer.normalizedTopOffset(
            boundsOriginY: -topInset,
            clipHeight: clipHeight,
            docHeight: 420,
            isFlipped: true,
            topInset: topInset
        )
        XCTAssertEqual(topAtShort, 0, accuracy: 0.001)

        let originAtTall = SettingsScrollViewTopStabilizer.originY(
            forTopOffset: topAtShort,
            clipHeight: clipHeight,
            docHeight: 1400,
            isFlipped: true,
            topInset: topInset
        )
        XCTAssertEqual(originAtTall, -topInset, accuracy: 0.001)

        let scrolledOrigin = SettingsScrollViewTopStabilizer.originY(
            forTopOffset: 120,
            clipHeight: clipHeight,
            docHeight: 1400,
            isFlipped: true,
            topInset: topInset
        )
        XCTAssertEqual(scrolledOrigin, 92, accuracy: 0.001)
        XCTAssertEqual(
            SettingsScrollViewTopStabilizer.normalizedTopOffset(
                boundsOriginY: scrolledOrigin,
                clipHeight: clipHeight,
                docHeight: 1400,
                isFlipped: true,
                topInset: topInset
            ),
            120,
            accuracy: 0.001
        )
    }

    @MainActor
    func testSelectIslandScreenSubtabRequestsScrollToTopAndRemoteNotifyAvoidsEagerSecureField() {
        let store = makeIsolatedStore()
        let navigation = SettingsNavigationModel(initialTab: .islandScreen, initialIslandScreenSubtab: .notchAndSound)
        let nonceBefore = navigation.scrollTargetNonce

        navigation.selectIslandScreenSubtab(.remoteNotify)
        XCTAssertEqual(navigation.islandScreenSubtab, .remoteNotify)
        XCTAssertEqual(navigation.scrollTargetId, "settingsTopAnchor")
        XCTAssertGreaterThan(navigation.scrollTargetNonce, nonceBefore)

        let host = NSHostingView(
            rootView: IslandScreenSettingsTab(store: store, navigation: navigation)
                .frame(width: 680)
                .environment(\.colorScheme, .dark)
                .environment(\.vigilSettingsWindowVisible, true)
        )
        host.frame = NSRect(x: 0, y: 0, width: 680, height: 760)
        host.layoutSubtreeIfNeeded()

        func containsSecureTextField(_ view: NSView) -> Bool {
            if view is NSSecureTextField { return true }
            return view.subviews.contains(where: containsSecureTextField)
        }
        XCTAssertFalse(
            containsSecureTextField(host),
            "离桌远程通知在非编辑态浏览/滚动期间不应常驻挂载 NSSecureTextField，防止拖慢 ScrollView 合成"
        )
    }
}
