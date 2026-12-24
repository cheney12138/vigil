import AppKit
import Foundation
import SwiftUI
import XCTest

@testable import AgentPulseNotch

@MainActor
final class SettingsMergedControlTests: XCTestCase {

    private var createdSuiteNames: [String] = []

    override func tearDown() {
        for suiteName in createdSuiteNames {
            UserDefaults(suiteName: suiteName)?.removePersistentDomain(forName: suiteName)
        }
        createdSuiteNames.removeAll()
        super.tearDown()
    }

    private func makeIsolatedDefaults() -> UserDefaults {
        let suiteName = "SettingsMergedControlTests.\(UUID().uuidString)"
        createdSuiteNames.append(suiteName)
        let defaults = UserDefaults(suiteName: suiteName)!
        defaults.removePersistentDomain(forName: suiteName)
        return defaults
    }

    private func makeIsolatedStore(userDefaults: UserDefaults? = nil) -> PulseStore {
        let defaults = userDefaults ?? makeIsolatedDefaults()
        return PulseStore(
            socketPath: "/tmp/nonexistent-\(UUID().uuidString).sock",
            userDefaults: defaults
        )
    }

    private func makePeekState(kind: PulseStore.CompletionPeekKind) -> PulseStore.CompletionPeekState {
        PulseStore.CompletionPeekState(
            id: "peek-\(UUID().uuidString)",
            workspaceId: "ws-1",
            externalTaskId: nil,
            agentType: "claude",
            title: "测试任务",
            subtitle: "已完成",
            completedCount: 1,
            remainingBusyCount: 0,
            tone: .success,
            kind: kind
        )
    }

    // MARK: - A1. AutoRetryMergedOption

    func testAutoRetryMergedOptionListTitlesAndDefault() {
        XCTAssertEqual(
            AutoRetryMergedOption.allCases,
            [.off, .limit(.one), .limit(.two), .limit(.three), .limit(.five)]
        )
        XCTAssertEqual(
            AutoRetryMergedOption.allCases.map(\.title),
            ["关闭", "1 次", "2 次", "3 次", "5 次"]
        )

        let store = makeIsolatedStore()
        XCTAssertEqual(AutoRetryMergedOption.current(from: store), .limit(.three))
    }

    func testAutoRetryMergedOptionTransitionsAndBackwardCompatibility() {
        let defaults = makeIsolatedDefaults()
        defaults.set(false, forKey: VigilPreferenceKeys.autoRetryEnabled)
        defaults.set(AutoRetryLimitPreset.five.rawValue, forKey: VigilPreferenceKeys.autoRetryLimitPreset)

        let store = makeIsolatedStore(userDefaults: defaults)
        XCTAssertEqual(AutoRetryMergedOption.current(from: store), .off)
        XCTAssertEqual(store.autoRetryLimitPreset, .five)

        AutoRetryMergedOption.apply(.limit(.two), to: store)
        XCTAssertTrue(store.autoRetryEnabled)
        XCTAssertEqual(store.autoRetryLimitPreset, .two)
        XCTAssertEqual(AutoRetryMergedOption.current(from: store), .limit(.two))
        XCTAssertNil(store.toastMessage, "合并分段器切换不应弹出额外 Toast")
        XCTAssertEqual(defaults.object(forKey: VigilPreferenceKeys.autoRetryEnabled) as? Bool, true)
        XCTAssertEqual(defaults.object(forKey: VigilPreferenceKeys.autoRetryLimitPreset) as? Int, AutoRetryLimitPreset.two.rawValue)

        AutoRetryMergedOption.apply(.off, to: store)
        XCTAssertFalse(store.autoRetryEnabled)
        XCTAssertEqual(store.autoRetryLimitPreset, .two, "关闭时应保留原预设值供旧逻辑兼容")
        XCTAssertEqual(AutoRetryMergedOption.current(from: store), .off)
        XCTAssertNil(store.toastMessage)
        XCTAssertEqual(defaults.object(forKey: VigilPreferenceKeys.autoRetryEnabled) as? Bool, false)
        XCTAssertEqual(defaults.object(forKey: VigilPreferenceKeys.autoRetryLimitPreset) as? Int, AutoRetryLimitPreset.two.rawValue)

        AutoRetryMergedOption.apply(.limit(.five), to: store)
        let restored = makeIsolatedStore(userDefaults: defaults)
        XCTAssertEqual(AutoRetryMergedOption.current(from: restored), .limit(.five))
        XCTAssertTrue(restored.autoRetryEnabled)
        XCTAssertEqual(restored.autoRetryLimitPreset, .five)
    }

    // MARK: - A2. HoverExpandMergedOption

    func testHoverExpandMergedOptionListTitlesAndDefault() {
        XCTAssertEqual(
            HoverExpandMergedOption.allCases,
            [.off, .delay(.fast), .delay(.standard), .delay(.relaxed)]
        )
        XCTAssertEqual(
            HoverExpandMergedOption.allCases.map(\.title),
            ["关闭", "100ms", "160ms", "280ms"]
        )

        let store = makeIsolatedStore()
        XCTAssertEqual(HoverExpandMergedOption.current(from: store), .delay(.standard))
    }

    func testHoverExpandMergedOptionTransitionsAndBackwardCompatibility() {
        let defaults = makeIsolatedDefaults()
        defaults.set(false, forKey: VigilPreferenceKeys.hoverToExpandEnabled)
        defaults.set(HoverDelayPreset.relaxed.rawValue, forKey: VigilPreferenceKeys.hoverExpandDelayPreset)

        let store = makeIsolatedStore(userDefaults: defaults)
        XCTAssertEqual(HoverExpandMergedOption.current(from: store), .off)
        XCTAssertEqual(store.hoverExpandDelayPreset, .relaxed)

        HoverExpandMergedOption.apply(.delay(.fast), to: store)
        XCTAssertTrue(store.hoverToExpandEnabled)
        XCTAssertEqual(store.hoverExpandDelayPreset, .fast)
        XCTAssertEqual(HoverExpandMergedOption.current(from: store), .delay(.fast))
        XCTAssertEqual(defaults.object(forKey: VigilPreferenceKeys.hoverToExpandEnabled) as? Bool, true)
        XCTAssertEqual(defaults.string(forKey: VigilPreferenceKeys.hoverExpandDelayPreset), HoverDelayPreset.fast.rawValue)

        HoverExpandMergedOption.apply(.off, to: store)
        XCTAssertFalse(store.hoverToExpandEnabled)
        XCTAssertEqual(store.hoverExpandDelayPreset, .fast)
        XCTAssertEqual(HoverExpandMergedOption.current(from: store), .off)
        XCTAssertEqual(defaults.object(forKey: VigilPreferenceKeys.hoverToExpandEnabled) as? Bool, false)
        XCTAssertEqual(defaults.string(forKey: VigilPreferenceKeys.hoverExpandDelayPreset), HoverDelayPreset.fast.rawValue)

        HoverExpandMergedOption.apply(.delay(.relaxed), to: store)
        let restored = makeIsolatedStore(userDefaults: defaults)
        XCTAssertEqual(HoverExpandMergedOption.current(from: restored), .delay(.relaxed))
        XCTAssertTrue(restored.hoverToExpandEnabled)
        XCTAssertEqual(restored.hoverExpandDelayPreset, .relaxed)
    }

    // MARK: - A3. CompletionPeekMergedOption

    func testCompletionPeekMergedOptionListTitlesAndDefault() {
        XCTAssertEqual(
            CompletionPeekMergedOption.allCases,
            [.off, .duration(.brief), .duration(.standard), .duration(.lingering)]
        )
        XCTAssertEqual(
            CompletionPeekMergedOption.allCases.map(\.title),
            ["关闭", "1.2s", "1.85s", "3.0s"]
        )

        let store = makeIsolatedStore()
        XCTAssertEqual(CompletionPeekMergedOption.current(from: store), .duration(.standard))
    }

    func testCompletionPeekMergedOptionTransitionsAndPeekDismissal() {
        let defaults = makeIsolatedDefaults()
        defaults.set(false, forKey: VigilPreferenceKeys.completionPeekEnabled)
        defaults.set(PeekDurationPreset.lingering.rawValue, forKey: VigilPreferenceKeys.completionPeekDurationPreset)

        let store = makeIsolatedStore(userDefaults: defaults)
        XCTAssertEqual(CompletionPeekMergedOption.current(from: store), .off)
        XCTAssertEqual(store.completionPeekDurationPreset, .lingering)

        CompletionPeekMergedOption.apply(.duration(.brief), to: store)
        XCTAssertTrue(store.completionPeekEnabled)
        XCTAssertEqual(store.completionPeekDurationPreset, .brief)
        XCTAssertEqual(CompletionPeekMergedOption.current(from: store), .duration(.brief))
        XCTAssertEqual(defaults.object(forKey: VigilPreferenceKeys.completionPeekEnabled) as? Bool, true)
        XCTAssertEqual(defaults.string(forKey: VigilPreferenceKeys.completionPeekDurationPreset), PeekDurationPreset.brief.rawValue)

        // Closing completion peek dismisses non-actionReceipt peek
        store.completionPeek = makePeekState(kind: .taskCompleted)
        CompletionPeekMergedOption.apply(.off, to: store)
        XCTAssertFalse(store.completionPeekEnabled)
        XCTAssertNil(store.completionPeek, "关闭完成提示时应立即收起非 actionReceipt 的提示条")
        XCTAssertEqual(store.completionPeekDurationPreset, .brief)
        XCTAssertEqual(CompletionPeekMergedOption.current(from: store), .off)
        XCTAssertEqual(defaults.object(forKey: VigilPreferenceKeys.completionPeekEnabled) as? Bool, false)
        XCTAssertEqual(defaults.string(forKey: VigilPreferenceKeys.completionPeekDurationPreset), PeekDurationPreset.brief.rawValue)

        // Re-enabling updates both keys, and actionReceipt survives disabling
        CompletionPeekMergedOption.apply(.duration(.lingering), to: store)
        let restored = makeIsolatedStore(userDefaults: defaults)
        XCTAssertEqual(CompletionPeekMergedOption.current(from: restored), .duration(.lingering))

        let receiptPeek = makePeekState(kind: .actionReceipt)
        restored.completionPeek = receiptPeek
        CompletionPeekMergedOption.apply(.off, to: restored)
        XCTAssertEqual(restored.completionPeek, receiptPeek, "关闭完成提示不应收起 actionReceipt 回执条")
    }

    // MARK: - A4. ContextDisplayMode

    func testContextDisplayModeTitles() {
        XCTAssertEqual(
            ContextDisplayMode.allCases,
            [.hidden, .ringPercent, .ringPercentTokens]
        )
        XCTAssertEqual(
            ContextDisplayMode.allCases.map(\.title),
            ["关闭", "百分比圆环", "含 Token 数值"]
        )
    }

    // MARK: - Offscreen Render Layout Smoke Tests

    func testAutoRetrySettingsSectionRendersOffscreenAcrossStatesAndWidths() {
        let store = makeIsolatedStore()
        for option in [AutoRetryMergedOption.off, .limit(.three), .limit(.five)] {
            AutoRetryMergedOption.apply(option, to: store)
            for width: CGFloat in [564, 780] {
                let view = AutoRetrySettingsSection(store: store)
                    .frame(width: width)
                    .environment(\.colorScheme, .dark)
                    .environment(\.vigilSettingsWindowVisible, true)
                let host = NSHostingView(rootView: view)
                host.frame = NSRect(x: 0, y: 0, width: width, height: 320)
                host.layoutSubtreeIfNeeded()
                XCTAssertEqual(host.frame.width, width)
                XCTAssertGreaterThan(host.fittingSize.height, 0)
            }
        }
    }

    func testIslandScreenSettingsTabRendersOffscreenAcrossStatesAndWidths() {
        let store = makeIsolatedStore()
        let navigation = SettingsNavigationModel(
            initialTab: .islandScreen,
            initialIslandScreenSubtab: .notchAndSound
        )

        let states: [(HoverExpandMergedOption, CompletionPeekMergedOption)] = [
            (.off, .off),
            (.delay(.standard), .duration(.standard)),
            (.delay(.relaxed), .duration(.lingering)),
        ]
        for (hoverOption, peekOption) in states {
            HoverExpandMergedOption.apply(hoverOption, to: store)
            CompletionPeekMergedOption.apply(peekOption, to: store)
            for width: CGFloat in [564, 780] {
                let view = VStack(alignment: .leading, spacing: 0) {
                    IslandScreenSettingsTab(store: store, navigation: navigation)
                }
                .frame(width: width)
                .environment(\.colorScheme, .dark)
                .environment(\.vigilSettingsWindowVisible, true)
                let host = NSHostingView(rootView: view)
                host.frame = NSRect(x: 0, y: 0, width: width, height: 1400)
                host.layoutSubtreeIfNeeded()
                XCTAssertEqual(host.frame.width, width)
                XCTAssertGreaterThan(host.fittingSize.height, 0)
            }
        }
    }
}
