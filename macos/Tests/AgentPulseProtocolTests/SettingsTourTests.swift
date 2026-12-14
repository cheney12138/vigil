import AppKit
import Foundation
import SwiftUI
import XCTest

@testable import AgentPulseNotch

@MainActor
final class SettingsTourTests: XCTestCase {
    private var createdSuiteNames: [String] = []

    override func tearDown() {
        for suiteName in createdSuiteNames {
            UserDefaults(suiteName: suiteName)?.removePersistentDomain(forName: suiteName)
        }
        createdSuiteNames.removeAll()
        super.tearDown()
    }

    // MARK: - Helpers

    private func makeIsolatedDefaults() -> UserDefaults {
        let suiteName = "SettingsTourTests.\(UUID().uuidString)"
        createdSuiteNames.append(suiteName)
        let defaults = UserDefaults(suiteName: suiteName)!
        defaults.removePersistentDomain(forName: suiteName)
        return defaults
    }

    private func nonEmptyText(_ value: String?) -> Bool {
        guard let value else { return false }
        return !value.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }

    private func containsHalfWidthParentheses(_ value: String?) -> Bool {
        guard let value else { return false }
        return value.contains("(") || value.contains(")")
    }

    private func makeSampleAnchors(containerSize: CGSize = CGSize(width: 1040, height: 720)) -> [SettingsTourAnchorID: CGRect] {
        [
            .contentViewport: CGRect(x: 209, y: 0, width: containerSize.width - 209, height: containerSize.height),
            .sidebarNav: CGRect(x: 12, y: 68, width: 184, height: 320),
            .agentFleet: CGRect(x: 236, y: 92, width: 760, height: 220),
            .llmAssignment: CGRect(x: 236, y: 92, width: 760, height: 240),
            .rulesPreGate: CGRect(x: 236, y: 92, width: 760, height: 180),
            .rulesNativeForward: CGRect(x: 236, y: 120, width: 760, height: 220),
            .islandPlacement: CGRect(x: 236, y: 92, width: 760, height: 190),
            .workshopSummary: CGRect(x: 236, y: 112, width: 760, height: 160),
            .costControls: CGRect(x: 236, y: 92, width: 760, height: 210),
            .automationGuards: CGRect(x: 236, y: 92, width: 760, height: 220),
            .aboutPermissions: CGRect(x: 236, y: 92, width: 760, height: 200),
        ]
    }

    // MARK: - 1. 元数据完整性

    func testSettingsTourStepMetadataCompleteness() {
        let steps = SettingsTourStep.allCases
        XCTAssertEqual(steps.count, 10)
        XCTAssertEqual(steps.map(\.stepNumber), Array(1...10))

        for (index, step) in steps.enumerated() {
            XCTAssertEqual(step.totalSteps, 10)
            XCTAssertEqual(step.isFirst, index == 0)
            XCTAssertEqual(step.isLast, index == steps.count - 1)
            XCTAssertEqual(step.previous, index > 0 ? steps[index - 1] : nil)
            XCTAssertEqual(step.next, index < steps.count - 1 ? steps[index + 1] : nil)

            XCTAssertTrue(nonEmptyText(step.title), "step \(step) title 不能为空")
            XCTAssertTrue(nonEmptyText(step.body), "step \(step) body 不能为空")
            XCTAssertTrue(nonEmptyText(step.tip), "step \(step) tip 不能为空")
            XCTAssertTrue(nonEmptyText(step.icon), "step \(step) icon 不能为空")
            XCTAssertTrue(nonEmptyText(step.scrollTargetID), "step \(step) scrollTargetID 不能为空")

            XCTAssertFalse(containsHalfWidthParentheses(step.title), "step \(step) title 不应含半角括号")
            XCTAssertFalse(containsHalfWidthParentheses(step.body), "step \(step) body 不应含半角括号")
            XCTAssertFalse(containsHalfWidthParentheses(step.tip), "step \(step) tip 不应含半角括号")
        }

        let uniqueAnchors = Set(steps.map(\.anchorID))
        XCTAssertEqual(uniqueAnchors.count, steps.count, "10 个引导步骤应对应 10 个不重复的 anchorID")
        XCTAssertEqual(SettingsTab.costAudit.title, "省时防浪费")
        XCTAssertEqual(SettingsTourStep.costAudit.title, "省时防浪费")
    }

    func testOnboardingGuideStepCopyAndContractPreserved() {
        let steps = OnboardingGuideStep.allCases
        XCTAssertEqual(steps, [.mascotNarrate, .jumpToHost, .keyboardShortcuts])
        XCTAssertEqual(steps.map(\.stepNumber), [1, 2, 3])
        for step in steps {
            XCTAssertEqual(step.totalSteps, 3)
            XCTAssertFalse(step.title.isEmpty)
            XCTAssertFalse(step.message.isEmpty)
            XCTAssertFalse(step.icon.isEmpty)
            XCTAssertFalse(containsHalfWidthParentheses(step.title))
            XCTAssertFalse(containsHalfWidthParentheses(step.message))
        }
    }

    // MARK: - 2. SettingsTourController 状态机

    func testControllerTriggerAdvanceJumpSkipAndCompletionWithoutPollutingHistory() {
        let defaults = makeIsolatedDefaults()
        let controller = SettingsTourController(userDefaults: defaults)

        let nav = SettingsNavigationModel(initialTab: .islandScreen)
        nav.navigate(to: .rulesAndAudit)
        nav.navigate(to: .costAudit)
        nav.goBack()

        let initialRoute = nav.currentRoute
        let expectedBackStack = nav.backStack
        let expectedForwardStack = nav.forwardStack
        XCTAssertFalse(expectedBackStack.isEmpty)
        XCTAssertFalse(expectedForwardStack.isEmpty)

        // 1) 首次触发从 .welcomeMap 开始
        XCTAssertFalse(controller.hasCompletedTour())
        XCTAssertFalse(controller.isActive)
        XCTAssertNil(controller.activeStep)

        let firstTriggered = controller.triggerIfEligible(navigation: nav)
        XCTAssertTrue(firstTriggered)
        XCTAssertTrue(controller.isActive)
        XCTAssertEqual(controller.activeStep, .welcomeMap)
        XCTAssertEqual(controller.savedRouteBeforeTour, initialRoute)
        XCTAssertEqual(nav.currentRoute, SettingsTourStep.welcomeMap.route)
        XCTAssertEqual(nav.backStack, expectedBackStack)
        XCTAssertEqual(nav.forwardStack, expectedForwardStack)

        // 2) 下一步到 .agentSources；进行中再次 triggerIfEligible 不重置当前步
        controller.goToNext(navigation: nav)
        XCTAssertEqual(controller.activeStep, .agentSources)
        XCTAssertEqual(nav.currentRoute, SettingsTourStep.agentSources.route)

        let retriggeredWhileActive = controller.triggerIfEligible(navigation: nav)
        XCTAssertFalse(retriggeredWhileActive)
        XCTAssertEqual(controller.activeStep, .agentSources)

        // 3) 上一步回到 .welcomeMap；首步再点上一步不越界
        controller.goToPrevious(navigation: nav)
        XCTAssertEqual(controller.activeStep, .welcomeMap)
        XCTAssertEqual(nav.currentRoute, SettingsTourStep.welcomeMap.route)

        controller.goToPrevious(navigation: nav)
        XCTAssertEqual(controller.activeStep, .welcomeMap)

        // 4) 任意跳转每一步均同步路由且不污染 backStack / forwardStack
        for step in SettingsTourStep.allCases {
            controller.jump(to: step, navigation: nav)
            XCTAssertEqual(controller.activeStep, step)
            XCTAssertEqual(nav.currentRoute, step.route)
            XCTAssertEqual(nav.backStack, expectedBackStack)
            XCTAssertEqual(nav.forwardStack, expectedForwardStack)
        }

        // 5) 最后一步调用 goToNext 自动完成、持久化并恢复原路由
        XCTAssertEqual(controller.activeStep, .permissionsAndReplay)
        controller.goToNext(navigation: nav)
        XCTAssertFalse(controller.isActive)
        XCTAssertNil(controller.activeStep)
        XCTAssertTrue(controller.hasCompletedTour())
        XCTAssertTrue(defaults.bool(forKey: VigilPreferenceKeys.hasCompletedSettingsTour))
        XCTAssertEqual(nav.currentRoute, initialRoute)
        XCTAssertEqual(nav.backStack, expectedBackStack)
        XCTAssertEqual(nav.forwardStack, expectedForwardStack)

        // 已完成后不再自动触发
        XCTAssertFalse(controller.triggerIfEligible(navigation: nav))
        XCTAssertFalse(controller.isActive)

        // 6) start(resetCompletion: true) 可重播，且 skip 持久化并恢复原路由
        controller.start(navigation: nav, initialStep: .modelSetup, resetCompletion: true)
        XCTAssertFalse(controller.hasCompletedTour())
        XCTAssertFalse(defaults.bool(forKey: VigilPreferenceKeys.hasCompletedSettingsTour))
        XCTAssertTrue(controller.isActive)
        XCTAssertEqual(controller.activeStep, .modelSetup)
        XCTAssertEqual(nav.currentRoute, SettingsTourStep.modelSetup.route)

        controller.skip(navigation: nav, restorePreviousRoute: true)
        XCTAssertFalse(controller.isActive)
        XCTAssertNil(controller.activeStep)
        XCTAssertTrue(controller.hasCompletedTour())
        XCTAssertTrue(defaults.bool(forKey: VigilPreferenceKeys.hasCompletedSettingsTour))
        XCTAssertEqual(nav.currentRoute, initialRoute)
        XCTAssertEqual(nav.backStack, expectedBackStack)
        XCTAssertEqual(nav.forwardStack, expectedForwardStack)

        // 7) complete(restorePreviousRoute: false) 停留在目标路由
        controller.start(navigation: nav, initialStep: .costAudit, resetCompletion: true)
        controller.complete(navigation: nav, restorePreviousRoute: false)
        XCTAssertFalse(controller.isActive)
        XCTAssertTrue(controller.hasCompletedTour())
        XCTAssertEqual(nav.currentRoute, SettingsTourStep.costAudit.route)
        XCTAssertEqual(nav.backStack, expectedBackStack)
        XCTAssertEqual(nav.forwardStack, expectedForwardStack)
    }

    // MARK: - 3. SettingsTourPlacementEngine 定位与聚光灯算法

    func testComputeSpotlightCutoutClampsTruncatesAndHandlesSidebar() throws {
        let viewport = CGRect(x: 208, y: 40, width: 832, height: 660)

        // 非 sidebar 锚点与 viewport 求交并支持 maxHeight 截断
        let overflowingRect = CGRect(x: 236, y: 420, width: 760, height: 500)
        let clippedCutout = SettingsTourPlacementEngine.computeSpotlightCutout(
            rawRect: overflowingRect,
            viewportRect: viewport,
            isSidebarAnchor: false,
            padding: 6,
            maxHeight: nil
        )
        let unwrappedClipped = try XCTUnwrap(clippedCutout)
        XCTAssertLessThan(unwrappedClipped.height, overflowingRect.height)
        XCTAssertGreaterThan(unwrappedClipped.height, 0)

        let fullInsideRect = CGRect(x: 236, y: 100, width: 760, height: 420)
        let uncapped = SettingsTourPlacementEngine.computeSpotlightCutout(
            rawRect: fullInsideRect,
            viewportRect: viewport,
            isSidebarAnchor: false,
            padding: 6,
            maxHeight: nil
        )
        let capped = SettingsTourPlacementEngine.computeSpotlightCutout(
            rawRect: fullInsideRect,
            viewportRect: viewport,
            isSidebarAnchor: false,
            padding: 6,
            maxHeight: 180
        )
        XCTAssertNotNil(uncapped)
        XCTAssertNotNil(capped)
        if let uncapped, let capped {
            XCTAssertLessThan(capped.height, uncapped.height)
            XCTAssertLessThanOrEqual(capped.height, 192)
        }

        // 滚出可见视口之外时返回 nil
        let offscreenAbove = CGRect(x: 236, y: -320, width: 760, height: 200)
        XCTAssertNil(
            SettingsTourPlacementEngine.computeSpotlightCutout(
                rawRect: offscreenAbove,
                viewportRect: viewport,
                isSidebarAnchor: false
            )
        )
        let offscreenBelow = CGRect(x: 236, y: 820, width: 760, height: 200)
        XCTAssertNil(
            SettingsTourPlacementEngine.computeSpotlightCutout(
                rawRect: offscreenBelow,
                viewportRect: viewport,
                isSidebarAnchor: false
            )
        )

        // sidebar 锚点位于 contentViewport 左侧，不应被 contentViewport 裁掉
        let sidebarRect = CGRect(x: 12, y: 68, width: 184, height: 320)
        let sidebarCutout = SettingsTourPlacementEngine.computeSpotlightCutout(
            rawRect: sidebarRect,
            viewportRect: viewport,
            isSidebarAnchor: true,
            padding: 6
        )
        let unwrappedSidebar = try XCTUnwrap(sidebarCutout)
        XCTAssertLessThan(unwrappedSidebar.minX, viewport.minX)
        XCTAssertGreaterThanOrEqual(unwrappedSidebar.width, sidebarRect.width)
    }

    func testComputePlacementDirectionsFlipAndTinyWindowFallback() {
        let containerSize = CGSize(width: 1040, height: 720)
        let cardSize = CGSize(width: 360, height: 220)
        let margin: CGFloat = 16
        let gap: CGFloat = 14

        // 1) .trailing 放右侧且尖角在 .leading
        let sidebarCutout = CGRect(x: 10, y: 72, width: 190, height: 320)
        let trailingResult = SettingsTourPlacementEngine.computePlacement(
            containerSize: containerSize,
            cutoutRect: sidebarCutout,
            cardSize: cardSize,
            preferredSide: .trailing,
            margin: margin,
            gap: gap
        )
        XCTAssertGreaterThanOrEqual(trailingResult.cardOrigin.x, sidebarCutout.maxX + gap - 0.5)
        guard case .leading = trailingResult.pointerEdge else {
            return XCTFail("expected .leading pointerEdge, got \(trailingResult.pointerEdge)")
        }

        // 2) .bottom 放下方且尖角在 .top
        let topSectionCutout = CGRect(x: 236, y: 84, width: 760, height: 150)
        let bottomResult = SettingsTourPlacementEngine.computePlacement(
            containerSize: containerSize,
            cutoutRect: topSectionCutout,
            cardSize: cardSize,
            preferredSide: .bottom,
            margin: margin,
            gap: gap
        )
        XCTAssertGreaterThanOrEqual(bottomResult.cardOrigin.y, topSectionCutout.maxY + gap - 0.5)
        guard case .top = bottomResult.pointerEdge else {
            return XCTFail("expected .top pointerEdge, got \(bottomResult.pointerEdge)")
        }

        // 3) 下方空间不足自动翻转到 .top（尖角 .bottom）
        let lowerSectionCutout = CGRect(x: 236, y: 450, width: 760, height: 210)
        let flippedResult = SettingsTourPlacementEngine.computePlacement(
            containerSize: containerSize,
            cutoutRect: lowerSectionCutout,
            cardSize: cardSize,
            preferredSide: .bottom,
            margin: margin,
            gap: gap
        )
        XCTAssertLessThanOrEqual(flippedResult.cardOrigin.y + cardSize.height, lowerSectionCutout.minY - gap + 0.5)
        guard case .bottom = flippedResult.pointerEdge else {
            return XCTFail("expected .bottom pointerEdge after flip, got \(flippedResult.pointerEdge)")
        }

        // 4) 极小窗口 840x580 + 全屏高锚点 fallback 返回 .none 且卡片不溢出边界
        let tinyContainer = CGSize(width: 840, height: 580)
        let giantCutout = CGRect(x: 210, y: 20, width: 610, height: 540)
        let fallbackResult = SettingsTourPlacementEngine.computePlacement(
            containerSize: tinyContainer,
            cutoutRect: giantCutout,
            cardSize: cardSize,
            preferredSide: .bottom,
            margin: margin,
            gap: gap
        )
        XCTAssertEqual(fallbackResult.pointerEdge, .none)
        XCTAssertGreaterThanOrEqual(fallbackResult.cardOrigin.x, margin - 0.5)
        XCTAssertGreaterThanOrEqual(fallbackResult.cardOrigin.y, margin - 0.5)
        XCTAssertLessThanOrEqual(fallbackResult.cardOrigin.x + fallbackResult.cardWidth, tinyContainer.width - margin + 0.5)
        XCTAssertLessThanOrEqual(fallbackResult.cardOrigin.y + cardSize.height, tinyContainer.height - margin + 0.5)

        // 5) cutoutRect == nil 时安全居中且不溢出
        let nilCutoutResult = SettingsTourPlacementEngine.computePlacement(
            containerSize: tinyContainer,
            cutoutRect: nil,
            cardSize: cardSize,
            preferredSide: .bottom,
            margin: margin,
            gap: gap
        )
        XCTAssertNil(nilCutoutResult.cutoutRect)
        XCTAssertEqual(nilCutoutResult.pointerEdge, .none)
        XCTAssertGreaterThanOrEqual(nilCutoutResult.cardOrigin.x, margin - 0.5)
        XCTAssertGreaterThanOrEqual(nilCutoutResult.cardOrigin.y, margin - 0.5)
        XCTAssertLessThanOrEqual(nilCutoutResult.cardOrigin.x + nilCutoutResult.cardWidth, tinyContainer.width - margin + 0.5)
        XCTAssertLessThanOrEqual(nilCutoutResult.cardOrigin.y + cardSize.height, tinyContainer.height - margin + 0.5)
    }

    func testAnchorsDifferTolerance() {
        let base: [SettingsTourAnchorID: CGRect] = [
            .sidebarNav: CGRect(x: 12, y: 68, width: 184, height: 320),
            .agentFleet: CGRect(x: 236, y: 92, width: 760, height: 220),
        ]
        XCTAssertFalse(SettingsTourPlacementEngine.anchorsDiffer(base, base))

        var withinTolerance = base
        withinTolerance[.sidebarNav] = CGRect(x: 12.4, y: 68.2, width: 184.5, height: 319.6)
        XCTAssertFalse(SettingsTourPlacementEngine.anchorsDiffer(base, withinTolerance, tolerance: 0.5))

        var beyondTolerance = base
        beyondTolerance[.sidebarNav] = CGRect(x: 12.8, y: 68, width: 184, height: 320)
        XCTAssertTrue(SettingsTourPlacementEngine.anchorsDiffer(base, beyondTolerance, tolerance: 0.5))

        var missingKey = base
        missingKey.removeValue(forKey: .agentFleet)
        XCTAssertTrue(SettingsTourPlacementEngine.anchorsDiffer(base, missingKey))
    }

    // MARK: - 4. 离屏渲染冒烟

    func testSettingsTourOverlayOffscreenHostingLayoutSmoke() {
        let size = CGSize(width: 1040, height: 720)
        let anchors = makeSampleAnchors(containerSize: size)

        for step in [SettingsTourStep.welcomeMap, .agentSources, .permissionsAndReplay] {
            let overlay = SettingsTourOverlay(
                step: step,
                anchors: anchors,
                onSelectStep: { _ in },
                onPrevious: {},
                onNext: {},
                onSkip: {},
                onReplayNotchGuide: {}
            )
            .frame(width: size.width, height: size.height)
            .environment(\.colorScheme, .dark)

            let host = NSHostingView(rootView: overlay)
            host.frame = NSRect(origin: .zero, size: size)
            host.layoutSubtreeIfNeeded()
            XCTAssertEqual(host.frame.size, size)
            XCTAssertGreaterThan(host.fittingSize.width, 0)
            XCTAssertGreaterThan(host.fittingSize.height, 0)
        }
    }

    func testOnboardingCoachmarkBubbleOffscreenLayoutSmoke() {
        for step in OnboardingGuideStep.allCases {
            let bubble = OnboardingCoachmarkBubble(
                step: step,
                pointerEdge: step == .mascotNarrate ? .topLeading(inset: 28) : .none,
                onSkip: {},
                onNext: {},
                onOpenSettingsTour: {}
            )
            .frame(width: 380)
            .environment(\.colorScheme, .dark)

            let host = NSHostingView(rootView: bubble)
            host.frame = NSRect(x: 0, y: 0, width: 380, height: 220)
            host.layoutSubtreeIfNeeded()
            XCTAssertEqual(host.frame.width, 380)
            XCTAssertGreaterThan(host.fittingSize.height, 0)
        }
    }

    func testSettingsWindowControllerDoesNotAutoTriggerTourOnFirstOpenAndSupportsDeepLinkRouting() throws {
        let controllerURL = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .appendingPathComponent("Sources/AgentPulseNotch/Views/Settings/SettingsWindowController.swift")
        let source = try String(contentsOf: controllerURL, encoding: .utf8)
        XCTAssertFalse(
            source.contains("tourController.triggerIfEligible("),
            "SettingsWindowController.showWindow 不得再自动弹出 10 步导览"
        )

        let defaults = makeIsolatedDefaults()
        let store = PulseStore(
            socketPath: "/tmp/nonexistent-settings-tour-\(UUID().uuidString).sock",
            userDefaults: defaults
        )
        let controller = SettingsWindowController(store: store)
        addTeardownBlock { @MainActor in
            controller.windowWillClose(Notification(name: NSWindow.willCloseNotification))
        }

        controller.showWindow()
        XCTAssertTrue(controller.isWindowVisible)
        XCTAssertFalse(controller.tourController.isActive)

        controller.show(tab: .rulesAndAudit, rulesSubtab: .hostNativeForward)
        XCTAssertEqual(controller.navigation.selectedTab, .rulesAndAudit)
        XCTAssertEqual(controller.navigation.rulesSubtab, .hostNativeForward)

        controller.show(rulesCleanupFilter: .unused)
        XCTAssertEqual(controller.navigation.selectedTab, .assets)
        XCTAssertEqual(controller.navigation.workshopSubtab, .activeRules)
        XCTAssertEqual(controller.navigation.consumePendingRulesCleanupFilter(), .unused)
        XCTAssertNil(controller.navigation.consumePendingRulesCleanupFilter())
    }
}
