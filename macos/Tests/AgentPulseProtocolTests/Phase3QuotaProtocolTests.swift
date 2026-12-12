import AppKit
import SwiftUI
import XCTest

@testable import AgentPulseNotch

final class Phase3QuotaProtocolTests: XCTestCase {

    func testDecodesExplicitDailyAutoDiagnoseLimitZeroAndCustomValue() throws {
        let pausedJson = """
        {
          "enabled": true,
          "dailyAutoDiagnoseLimit": 0,
          "profiles": [],
          "presets": [],
          "configPath": "~/.vigil/models.json",
          "updatedAt": 1759261000000
        }
        """
        let paused = try JSONDecoder().decode(LlmConfigSnapshot.self, from: Data(pausedJson.utf8))
        XCTAssertEqual(paused.dailyAutoDiagnoseLimit, 0)
        XCTAssertEqual(paused.resolvedDailyAutoDiagnoseLimit, 0)

        let customJson = """
        {
          "enabled": true,
          "dailyAutoDiagnoseLimit": 100,
          "profiles": [],
          "presets": [],
          "configPath": "~/.vigil/models.json",
          "updatedAt": 1759261000000
        }
        """
        let custom = try JSONDecoder().decode(LlmConfigSnapshot.self, from: Data(customJson.utf8))
        XCTAssertEqual(custom.dailyAutoDiagnoseLimit, 100)
        XCTAssertEqual(custom.resolvedDailyAutoDiagnoseLimit, 100)
    }

    func testDecodesLegacySnapshotMissingDailyAutoDiagnoseLimitWithDefault40() throws {
        let legacyJson = """
        {
          "enabled": true,
          "profiles": [],
          "presets": [],
          "configPath": "~/.vigil/models.json",
          "updatedAt": 1759261000000
        }
        """
        let snapshot = try JSONDecoder().decode(LlmConfigSnapshot.self, from: Data(legacyJson.utf8))
        XCTAssertEqual(snapshot.dailyAutoDiagnoseLimit, 40)
        XCTAssertEqual(snapshot.resolvedDailyAutoDiagnoseLimit, 40)
    }

    func testEncodesAndDecodesLlmConfigSaveRequestWithDailyAutoDiagnoseLimit() throws {
        let request = LlmConfigSaveRequest(enabled: true, dailyAutoDiagnoseLimit: 200)
        let data = try JSONEncoder().encode(request)
        let decoded = try JSONDecoder().decode(LlmConfigSaveRequest.self, from: data)
        XCTAssertEqual(decoded.enabled, true)
        XCTAssertEqual(decoded.dailyAutoDiagnoseLimit, 200)

        let partialData = Data(#"{"dailyAutoDiagnoseLimit": 0}"#.utf8)
        let partialDecoded = try JSONDecoder().decode(LlmConfigSaveRequest.self, from: partialData)
        XCTAssertNil(partialDecoded.enabled)
        XCTAssertEqual(partialDecoded.dailyAutoDiagnoseLimit, 0)
    }

    func testHelperCountsOnlyAutoBypassCategoriesAndFormatsStatusCopy() {
        let audit = LlmUsageAuditSnapshot(
            generatedAt: 1_765_500_500_000,
            today: LlmUsageWindowStats(
                remoteCalls: 15,
                localCacheHits: 3,
                degradedCalls: 2,
                byCategory: [
                    LlmUsageCategoryBreakdown(
                        reason: "alert_review",
                        label: "异常告警诊断",
                        triggerNote: "",
                        remoteCalls: 5,
                        localCacheHits: 2,
                        degradedCalls: 1
                    ),
                    LlmUsageCategoryBreakdown(
                        reason: "episode_closed",
                        label: "片段复盘诊断",
                        triggerNote: "",
                        remoteCalls: 4,
                        localCacheHits: 1,
                        degradedCalls: 1
                    ),
                    LlmUsageCategoryBreakdown(
                        reason: "manual_request",
                        label: "灵动岛手动解读",
                        triggerNote: "",
                        remoteCalls: 4,
                        localCacheHits: 0,
                        degradedCalls: 0
                    ),
                    LlmUsageCategoryBreakdown(
                        reason: "project_retrospective",
                        label: "项目深度复盘",
                        triggerNote: "",
                        remoteCalls: 2,
                        localCacheHits: 0,
                        degradedCalls: 0
                    ),
                ]
            )
        )

        // (5 + 1) + (4 + 1) = 11; 排除 localCacheHits、manual_request 与 project_retrospective
        let used = LlmUsageAuditHelper.todayAutoDiagnoseUsedCount(in: audit)
        XCTAssertEqual(used, 11)

        XCTAssertEqual(
            LlmUsageAuditHelper.dailyAutoDiagnoseStatusText(usedToday: used, limit: 40),
            "今日已用 11 / 40 次（不影响手动点击与项目深度复盘）"
        )
        XCTAssertEqual(
            LlmUsageAuditHelper.dailyAutoDiagnoseStatusText(usedToday: used, limit: 0),
            "今日已用 11 次 · 自动旁路诊断已暂停（不影响手动点击与项目深度复盘）"
        )
    }

    @MainActor
    func testLlmSettingsViewRendersDailyAutoDiagnoseQuotaSectionOffscreen() {
        let defaults = UserDefaults(suiteName: "Phase3QuotaView-\(UUID().uuidString)") ?? .standard
        let store = PulseStore(userDefaults: defaults)
        store.handle(.llmConfigSnapshot(
            snapshot: LlmConfigSnapshot(
                enabled: true,
                dailyAutoDiagnoseLimit: 100,
                profiles: [],
                presets: [],
                configPath: "~/.vigil/models.json",
                updatedAt: 1_759_261_200_000
            ),
            ts: 1_759_261_200_000
        ))

        let view = LlmSettingsView(store: store)
            .frame(width: 720, height: 760)
        let hostingView = NSHostingView(rootView: view)
        hostingView.frame = NSRect(x: 0, y: 0, width: 720, height: 760)
        hostingView.layoutSubtreeIfNeeded()
        XCTAssertEqual(hostingView.frame.width, 720)
    }
}
