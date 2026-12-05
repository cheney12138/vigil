import AppKit
import Carbon.HIToolbox
import Foundation
import XCTest

@testable import AgentPulseNotch

final class SoundAndShortcutTests: XCTestCase {
    private var createdSuiteNames: [String] = []

    override func tearDown() {
        for suiteName in createdSuiteNames {
            UserDefaults(suiteName: suiteName)?.removePersistentDomain(forName: suiteName)
        }
        createdSuiteNames.removeAll()
        super.tearDown()
    }

    private func makeIsolatedDefaults() -> UserDefaults {
        let suiteName = "AgentPulseProtocolTests.SoundShortcut.\(UUID().uuidString)"
        createdSuiteNames.append(suiteName)
        let defaults = UserDefaults(suiteName: suiteName)!
        defaults.removePersistentDomain(forName: suiteName)
        return defaults
    }

    // MARK: - CardShortcutDispatcher（二段式防误批全分支）

    func testTogglePanelAlwaysTogglesRegardlessOfState() {
        let states: [(Bool, Bool)] = [(false, false), (false, true), (true, false), (true, true)]
        for (expanded, hasPending) in states {
            XCTAssertEqual(
                CardShortcutDispatcher.decide(
                    action: .togglePanel,
                    isExpanded: expanded,
                    hasPendingInteraction: hasPending
                ),
                .togglePanel
            )
        }
    }

    func testJumpToHostAlwaysJumpsRegardlessOfState() {
        let states: [(Bool, Bool)] = [(false, false), (false, true), (true, false), (true, true)]
        for (expanded, hasPending) in states {
            XCTAssertEqual(
                CardShortcutDispatcher.decide(
                    action: .jumpToHost,
                    isExpanded: expanded,
                    hasPendingInteraction: hasPending
                ),
                .jumpToHost
            )
        }
    }

    func testApproveTwoStageProtectionBranches() {
        // 收起态有待批卡片：先展开并聚焦，绝不盲批
        XCTAssertEqual(
            CardShortcutDispatcher.decide(action: .approve, isExpanded: false, hasPendingInteraction: true),
            .expandAndFocus
        )
        // 展开态有待批卡片：直接执行允许
        XCTAssertEqual(
            CardShortcutDispatcher.decide(action: .approve, isExpanded: true, hasPendingInteraction: true),
            .executeApprove
        )
        // 无待批卡片：收起态与展开态均空操作
        XCTAssertEqual(
            CardShortcutDispatcher.decide(action: .approve, isExpanded: false, hasPendingInteraction: false),
            .noop
        )
        XCTAssertEqual(
            CardShortcutDispatcher.decide(action: .approve, isExpanded: true, hasPendingInteraction: false),
            .noop
        )
    }

    func testDenyTwoStageProtectionBranches() {
        // 收起态有待批卡片：先展开并聚焦，绝不盲拒
        XCTAssertEqual(
            CardShortcutDispatcher.decide(action: .deny, isExpanded: false, hasPendingInteraction: true),
            .expandAndFocus
        )
        // 展开态有待批卡片：直接执行拒绝
        XCTAssertEqual(
            CardShortcutDispatcher.decide(action: .deny, isExpanded: true, hasPendingInteraction: true),
            .executeDeny
        )
        // 无待批卡片：收起态与展开态均空操作
        XCTAssertEqual(
            CardShortcutDispatcher.decide(action: .deny, isExpanded: false, hasPendingInteraction: false),
            .noop
        )
        XCTAssertEqual(
            CardShortcutDispatcher.decide(action: .deny, isExpanded: true, hasPendingInteraction: false),
            .noop
        )
    }

    // MARK: - VigilHotKeyCombo & 默认键表

    func testDefaultHotKeyTableCompletenessAndDisplayLabels() {
        let expected: [(VigilHotKeyAction, UInt32, String)] = [
            (.togglePanel, UInt32(kVK_ANSI_V), "⌘⇧V"),
            (.approve, UInt32(kVK_ANSI_A), "⌘⇧A"),
            (.deny, UInt32(kVK_ANSI_D), "⌘⇧D"),
            (.jumpToHost, UInt32(kVK_ANSI_J), "⌘⇧J"),
        ]

        XCTAssertEqual(VigilHotKeyDefaults.bindings.count, VigilHotKeyAction.allCases.count)
        for (action, expectedKeyCode, expectedLabel) in expected {
            let combo = VigilHotKeyDefaults.defaultCombo(for: action)
            XCTAssertEqual(combo.keyCode, expectedKeyCode)
            XCTAssertEqual(combo.carbonModifiers, UInt32(cmdKey | shiftKey))
            XCTAssertEqual(combo.displayLabel, expectedLabel)
            XCTAssertEqual(
                VigilHotKeyCombo.formatDisplayLabel(
                    keyCode: combo.keyCode,
                    carbonModifiers: combo.carbonModifiers
                ),
                expectedLabel
            )
        }
    }

    func testComboFormattingAndModifierConversions() {
        let combo = VigilHotKeyCombo(
            keyCode: UInt32(kVK_ANSI_K),
            modifiers: [.control, .option, .command, .shift]
        )
        XCTAssertEqual(combo.displayLabel, "⌃⌥⌘⇧K")
        XCTAssertEqual(combo.modifierFlags, [.control, .option, .command, .shift])

        let spaceCombo = VigilHotKeyCombo(
            keyCode: UInt32(kVK_Space),
            carbonModifiers: UInt32(cmdKey)
        )
        XCTAssertEqual(spaceCombo.displayLabel, "⌘Space")
    }

    func testCustomBindingsPersistenceRoundtrip() {
        let defaults = makeIsolatedDefaults()
        XCTAssertTrue(VigilHotKeyDefaults.isEnabled(in: defaults))

        var custom = VigilHotKeyDefaults.bindings
        custom[.togglePanel] = VigilHotKeyCombo(
            keyCode: UInt32(kVK_ANSI_I),
            carbonModifiers: UInt32(cmdKey | optionKey)
        )
        VigilHotKeyDefaults.saveBindings(custom, to: defaults)

        let restored = VigilHotKeyDefaults.resolvedBindings(from: defaults)
        XCTAssertEqual(restored[.togglePanel]?.keyCode, UInt32(kVK_ANSI_I))
        XCTAssertEqual(restored[.togglePanel]?.displayLabel, "⌥⌘I")
        XCTAssertEqual(VigilHotKeyDefaults.displayLabel(for: .approve, userDefaults: defaults), "⌘⇧A")
    }

    // MARK: - VigilSoundGate（静音判定全场景）

    func testSoundGateMasterAndEventSwitches() {
        XCTAssertFalse(
            VigilSoundGate.shouldMute(event: .approval)
        )
        XCTAssertTrue(
            VigilSoundGate.shouldMute(event: .approval, masterEnabled: false)
        )
        XCTAssertTrue(
            VigilSoundGate.shouldMute(event: .completion, eventEnabled: false)
        )
    }

    func testSoundGateMutesOnQuietScene() {
        XCTAssertTrue(
            VigilSoundGate.shouldMute(
                event: .approval,
                isSceneQuiet: true
            )
        )
    }

    func testSoundGateCrossMidnightQuietHours() {
        // 23:00 (1380) – 08:00 (480)
        let start = 23 * 60
        let end = 8 * 60

        XCTAssertFalse(
            VigilSoundGate.shouldMute(
                event: .approval,
                quietHoursEnabled: true,
                quietStartMinutes: start,
                quietEndMinutes: end,
                currentMinutesSinceMidnight: 22 * 60 + 59
            )
        )
        XCTAssertTrue(
            VigilSoundGate.shouldMute(
                event: .approval,
                quietHoursEnabled: true,
                quietStartMinutes: start,
                quietEndMinutes: end,
                currentMinutesSinceMidnight: 23 * 60
            )
        )
        XCTAssertTrue(
            VigilSoundGate.shouldMute(
                event: .approval,
                quietHoursEnabled: true,
                quietStartMinutes: start,
                quietEndMinutes: end,
                currentMinutesSinceMidnight: 0
            )
        )
        XCTAssertTrue(
            VigilSoundGate.shouldMute(
                event: .approval,
                quietHoursEnabled: true,
                quietStartMinutes: start,
                quietEndMinutes: end,
                currentMinutesSinceMidnight: 7 * 60 + 59
            )
        )
        // 半开区间 [start, end)：08:00 整点解除静音
        XCTAssertFalse(
            VigilSoundGate.shouldMute(
                event: .approval,
                quietHoursEnabled: true,
                quietStartMinutes: start,
                quietEndMinutes: end,
                currentMinutesSinceMidnight: 8 * 60
            )
        )
    }

    func testSoundGateSameDayQuietHoursAndEqualBounds() {
        // 常规日间勿扰时段 13:00 – 15:00
        let start = 13 * 60
        let end = 15 * 60

        XCTAssertFalse(
            VigilSoundGate.shouldMute(
                event: .completion,
                quietHoursEnabled: true,
                quietStartMinutes: start,
                quietEndMinutes: end,
                currentMinutesSinceMidnight: 12 * 60 + 59
            )
        )
        XCTAssertTrue(
            VigilSoundGate.shouldMute(
                event: .completion,
                quietHoursEnabled: true,
                quietStartMinutes: start,
                quietEndMinutes: end,
                currentMinutesSinceMidnight: 13 * 60 + 30
            )
        )
        XCTAssertFalse(
            VigilSoundGate.shouldMute(
                event: .completion,
                quietHoursEnabled: true,
                quietStartMinutes: start,
                quietEndMinutes: end,
                currentMinutesSinceMidnight: 15 * 60
            )
        )

        // 起止相同视为未配置区间，不应全天静音
        XCTAssertFalse(
            VigilSoundGate.shouldMute(
                event: .completion,
                quietHoursEnabled: true,
                quietStartMinutes: 14 * 60,
                quietEndMinutes: 14 * 60,
                currentMinutesSinceMidnight: 14 * 60
            )
        )
    }

    func testSoundGateAlert60SecondDebounce() {
        let t0 = Date(timeIntervalSince1970: 1_750_000_000)

        XCTAssertFalse(
            VigilSoundGate.shouldMute(event: .alert, lastPlayedAt: nil, now: t0)
        )
        XCTAssertTrue(
            VigilSoundGate.shouldMute(
                event: .alert,
                lastPlayedAt: t0,
                now: t0.addingTimeInterval(59.9)
            )
        )
        XCTAssertFalse(
            VigilSoundGate.shouldMute(
                event: .alert,
                lastPlayedAt: t0,
                now: t0.addingTimeInterval(60.0)
            )
        )
        XCTAssertFalse(
            VigilSoundGate.shouldMute(
                event: .alert,
                lastPlayedAt: t0,
                now: t0.addingTimeInterval(10.0),
                ignoreDebounce: true
            )
        )
        // 非告警事件无 60s 防抖限制
        XCTAssertFalse(
            VigilSoundGate.shouldMute(
                event: .approval,
                lastPlayedAt: t0,
                now: t0.addingTimeInterval(1.0)
            )
        )
    }

    func testSoundGateBoot180SecondGraceWindow() {
        XCTAssertTrue(
            VigilSoundGate.shouldMute(event: .approval, systemUptimeSeconds: 0)
        )
        XCTAssertTrue(
            VigilSoundGate.shouldMute(event: .approval, systemUptimeSeconds: 179.9)
        )
        XCTAssertFalse(
            VigilSoundGate.shouldMute(event: .approval, systemUptimeSeconds: 180.0)
        )
    }

    // MARK: - VigilSceneMuteState & VigilSoundManager

    func testSceneMuteStateIndependentSignalsAndUnlockReset() {
        var state = VigilSceneMuteState()
        XCTAssertFalse(state.isQuiet)

        XCTAssertTrue(state.apply(.displaysSlept))
        XCTAssertTrue(state.isQuiet)

        // 息屏期间锁屏，quiet 保持 true（状态未变）
        XCTAssertFalse(state.apply(.screenLocked))
        XCTAssertTrue(state.isQuiet)

        // 仅屏幕唤醒，仍处于锁屏态
        XCTAssertFalse(state.apply(.displaysWoke))
        XCTAssertTrue(state.isQuiet)

        // 解锁一并清理残余状态
        XCTAssertTrue(state.apply(.screenUnlocked))
        XCTAssertFalse(state.isQuiet)
    }

    func testScreenLockedSessionDictionaryProbe() {
        XCTAssertNil(SceneMuteMonitor.screenLocked(fromSession: nil))
        XCTAssertEqual(SceneMuteMonitor.screenLocked(fromSession: ["CGSSessionScreenIsLocked": NSNumber(value: true)]), true)
        XCTAssertEqual(SceneMuteMonitor.screenLocked(fromSession: ["kCGSSessionOnConsoleKey": NSNumber(value: false)]), true)
        XCTAssertEqual(
            SceneMuteMonitor.screenLocked(fromSession: [
                "CGSSessionScreenIsLocked": NSNumber(value: false),
                "kCGSSessionOnConsoleKey": NSNumber(value: true),
            ]),
            false
        )
    }

    @MainActor
    func testSoundManagerPlayDebounceAndPreviewBypass() {
        let defaults = makeIsolatedDefaults()
        let monitor = SceneMuteMonitor()
        var currentNow = Date(timeIntervalSince1970: 1_750_000_000)
        var currentUptime: TimeInterval = 500
        var played: [VigilSoundEvent] = []

        let manager = VigilSoundManager(
            userDefaults: defaults,
            sceneMonitor: monitor,
            uptimeProvider: { currentUptime },
            nowProvider: { currentNow }
        )
        manager.playSink = { event, _ in
            played.append(event)
        }

        // 开机 180s 内被静默
        currentUptime = 45
        manager.play(.approval)
        XCTAssertTrue(played.isEmpty)

        // 试听无视开机保护与场景静音
        monitor.apply(.screenLocked)
        manager.preview(.approval)
        XCTAssertEqual(played, [.approval])

        // 恢复正常状态并测试 60s 告警冷却
        played.removeAll()
        monitor.apply(.screenUnlocked)
        currentUptime = 600

        manager.play(.alert)
        currentNow = currentNow.addingTimeInterval(20)
        manager.play(.alert) // 20s 内被防抖抑制
        currentNow = currentNow.addingTimeInterval(45)
        manager.play(.alert) // 累计 65s 放行

        XCTAssertEqual(played, [.alert, .alert])
    }
}
