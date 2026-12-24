import AppKit
import SwiftUI
import XCTest

@testable import AgentPulseNotch

final class AutoGuardScorecardUITests: XCTestCase {
    func testZeroStateShowsWarmReadyCopyAndActiveGuardCount() {
        let presentation = RulesAndAuditView.resolveAutoGuardSavingsPresentation(
            scorecard: EfficiencyGuardScorecard(),
            autoRetryAudit: AutoRetryAuditSnapshot(),
            auditDays: 7,
            activeGuardCount: 8
        )

        XCTAssertEqual(presentation.savedTimeValue, "守护就绪")
        XCTAssertFalse(presentation.savedTimeValue.contains("0 分钟"))
        XCTAssertEqual(presentation.savedTimeSubtitle, "已开启 8 项自动保护 · 近 7 天零异常")
        XCTAssertEqual(presentation.interceptValue, "0 次")
        XCTAssertEqual(presentation.interceptSubtitle, "持续守护，命中后自动止损")
        XCTAssertEqual(presentation.savedResourceValue, "状态良好")
        XCTAssertEqual(presentation.savedResourceSubtitle, "减少无效上下文与重复读取")
        XCTAssertFalse(presentation.hasPositiveSavings)
    }

    func testMinuteScaleSavingsCombinesScorecardAndAutoRetryRecoveries() {
        let scorecard = EfficiencyGuardScorecard(
            repeatLargeReadIntercepts: 2,
            runawayCommandIntercepts: 3,
            errorLoopBrakeIntercepts: 1,
            coldCacheHandoffCount: 2,
            savedReadBytes: 24_576,
            estimatedSavedTokens: 48_500,
            estimatedSavedMinutes: 14.2,
            interactiveHangIntercepts: 4,
            secretGuardIntercepts: 1,
            worktreeClobberIntercepts: 1
        )
        let retryAudit = AutoRetryAuditSnapshot(
            totalTriggeredCount: 3,
            recoveredRoundCount: 2,
            exhaustedRoundCount: 1
        )

        let presentation = RulesAndAuditView.resolveAutoGuardSavingsPresentation(
            scorecard: scorecard,
            autoRetryAudit: retryAudit,
            auditDays: 7,
            activeGuardCount: 9
        )

        XCTAssertEqual(presentation.savedTimeValue, "约 16 分钟")
        XCTAssertTrue(presentation.savedTimeSubtitle.contains("近 7 天"))
        XCTAssertTrue(presentation.savedTimeSubtitle.contains("含 2 轮断网自恢复"))
        XCTAssertEqual(presentation.interceptValue, "15 次")
        XCTAssertEqual(
            presentation.interceptSubtitle,
            "挂死 4 · 慢搜 3 · 死循环 1 · 凭据 1 · 并发 1 · 重读 2 · 自动重试 3"
        )
        XCTAssertEqual(presentation.savedResourceValue, "~48.5k tok")
        XCTAssertTrue(presentation.savedResourceSubtitle.contains("含 2 次冷对话换窗"))
        XCTAssertTrue(presentation.hasPositiveSavings)
    }

    func testHourScaleSavingsStripsTrailingDotZero() {
        let fractional = RulesAndAuditView.resolveAutoGuardSavingsPresentation(
            scorecard: EfficiencyGuardScorecard(estimatedSavedMinutes: 90),
            autoRetryAudit: AutoRetryAuditSnapshot(),
            auditDays: 14,
            activeGuardCount: 6
        )
        XCTAssertEqual(fractional.savedTimeValue, "约 1.5 小时")
        XCTAssertTrue(fractional.hasPositiveSavings)

        let whole = RulesAndAuditView.resolveAutoGuardSavingsPresentation(
            scorecard: EfficiencyGuardScorecard(estimatedSavedMinutes: 120),
            autoRetryAudit: AutoRetryAuditSnapshot(),
            auditDays: 30,
            activeGuardCount: 6
        )
        XCTAssertEqual(whole.savedTimeValue, "约 2 小时")
        XCTAssertTrue(whole.hasPositiveSavings)
    }

    func testSubMinuteSavingsAndResourceFallbacks() {
        let subMinute = RulesAndAuditView.resolveAutoGuardSavingsPresentation(
            scorecard: EfficiencyGuardScorecard(
                savedReadBytes: 2_097_152,
                estimatedSavedMinutes: 0.5
            ),
            autoRetryAudit: AutoRetryAuditSnapshot(),
            auditDays: 7,
            activeGuardCount: 5
        )
        XCTAssertEqual(subMinute.savedTimeValue, "约 30 秒")
        XCTAssertEqual(subMinute.savedResourceValue, "少读 2 MB")
        XCTAssertTrue(subMinute.hasPositiveSavings)

        let coldHandoffOnly = RulesAndAuditView.resolveAutoGuardSavingsPresentation(
            scorecard: EfficiencyGuardScorecard(coldCacheHandoffCount: 3),
            autoRetryAudit: AutoRetryAuditSnapshot(),
            auditDays: 7,
            activeGuardCount: 5
        )
        XCTAssertEqual(coldHandoffOnly.savedTimeValue, "守护就绪")
        XCTAssertEqual(coldHandoffOnly.savedResourceValue, "换窗 3 次")
        XCTAssertTrue(coldHandoffOnly.savedResourceSubtitle.contains("含 3 次冷对话换窗"))
    }

    @MainActor
    func testAutoGuardsSubtabRendersOffscreenWithoutCrash() throws {
        let suiteName = "com.vigil.tests.autoguard.\(UUID().uuidString)"
        let defaults = try XCTUnwrap(UserDefaults(suiteName: suiteName))
        defer { defaults.removePersistentDomain(forName: suiteName) }

        let store = PulseStore(userDefaults: defaults)
        let nav = SettingsNavigationModel(initialTab: .rulesAndAudit)
        let monitor = AccessibilityTrustMonitor()

        let view = ScrollView(.vertical) {
            RulesAndAuditView(
                store: store,
                navigation: nav,
                accessibilityMonitor: monitor,
                initialSubtab: .autoGuards
            )
            .padding(24)
        }
        .frame(width: 780, height: 680)
        .background(VigilSettingsTheme.contentBackground)
        .environment(\.colorScheme, .dark)

        let renderer = ImageRenderer(content: view)
        renderer.scale = 2.0
        let image = try XCTUnwrap(renderer.cgImage, "autoGuards subtab failed to render offscreen")
        XCTAssertEqual(image.width, 780 * 2)
        XCTAssertEqual(image.height, 680 * 2)
    }
}
