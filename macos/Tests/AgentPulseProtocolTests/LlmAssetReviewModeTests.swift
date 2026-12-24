import AppKit
import SwiftUI
import XCTest

@testable import AgentPulseNotch

final class LlmAssetReviewModeTests: XCTestCase {
    func testAssetReviewModelModeTitlesAndRoundTripMapping() {
        XCTAssertEqual(
            AssetReviewModelMode.allCases.map(\.title),
            ["共用默认模型", "独立指定"]
        )
        XCTAssertEqual(Set(AssetReviewModelMode.allCases.map(\.id)).count, 2)

        XCTAssertEqual(AssetReviewModelMode.from(shareWithDiagnosis: true), .sharedWithDiagnosis)
        XCTAssertEqual(AssetReviewModelMode.from(shareWithDiagnosis: false), .dedicated)
        XCTAssertTrue(AssetReviewModelMode.sharedWithDiagnosis.sharesWithDiagnosis)
        XCTAssertFalse(AssetReviewModelMode.dedicated.sharesWithDiagnosis)
    }

    func testAssetReviewModelModeSnapshotAndDescriptionMapping() {
        XCTAssertEqual(AssetReviewModelMode.from(snapshot: nil), .sharedWithDiagnosis)

        let sharedSnapshot = LlmConfigSnapshot(
            enabled: true,
            diagnosis: LlmRoleBinding(
                profileId: "pi:catboss",
                model: "friday-personal/deepseek-v4.1-flash",
                apiFormat: "openai-responses"
            ),
            assetReview: nil
        )
        XCTAssertEqual(AssetReviewModelMode.from(snapshot: sharedSnapshot), .sharedWithDiagnosis)

        let dedicatedSnapshot = LlmConfigSnapshot(
            enabled: true,
            diagnosis: LlmRoleBinding(
                profileId: "pi:catboss",
                model: "friday-personal/deepseek-v4.1-flash",
                apiFormat: "openai-responses"
            ),
            assetReview: LlmRoleBinding(
                profileId: "custom:deepseek-main",
                model: "deepseek-reasoner",
                apiFormat: "openai-completions"
            )
        )
        XCTAssertEqual(AssetReviewModelMode.from(snapshot: dedicatedSnapshot), .dedicated)

        let summary = "catboss · friday-personal/deepseek-v4.1-flash"
        XCTAssertEqual(
            AssetReviewModelMode.sharedWithDiagnosis.description(sharedSummary: summary),
            "共用 catboss · friday-personal/deepseek-v4.1-flash"
        )
        XCTAssertEqual(
            AssetReviewModelMode.dedicated.description(sharedSummary: summary),
            "单独指定复核与改写模型"
        )
    }

    func testAssetReviewModelModePayloadMapping() {
        let sharedPayload = AssetReviewModelMode.assetReviewPayloadValue(
            mode: .sharedWithDiagnosis,
            profileId: "custom:deepseek-main",
            model: "deepseek-reasoner",
            apiFormat: "openai-completions"
        )
        XCTAssertTrue(sharedPayload is NSNull)

        let dedicatedPayload = AssetReviewModelMode.assetReviewPayloadValue(
            mode: .dedicated,
            profileId: "custom:deepseek-main",
            model: "  deepseek-reasoner  ",
            apiFormat: "openai-completions"
        )
        let dict = dedicatedPayload as? [String: String]
        XCTAssertEqual(dict?["profileId"], "custom:deepseek-main")
        XCTAssertEqual(dict?["model"], "deepseek-reasoner")
        XCTAssertEqual(dict?["apiFormat"], "openai-completions")

        XCTAssertNil(
            AssetReviewModelMode.assetReviewPayloadValue(
                mode: .dedicated,
                profileId: "",
                model: "deepseek-reasoner",
                apiFormat: "openai-completions"
            )
        )
        XCTAssertNil(
            AssetReviewModelMode.assetReviewPayloadValue(
                mode: .dedicated,
                profileId: "custom:deepseek-main",
                model: "   ",
                apiFormat: "openai-completions"
            )
        )
    }

    @MainActor
    func testLlmSettingsViewRendersSharedAndDedicatedAssetReviewModesOffscreen() {
        let suiteName = "LlmAssetReviewModeTests-\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suiteName) ?? .standard
        defer {
            UserDefaults(suiteName: suiteName)?.removePersistentDomain(forName: suiteName)
        }

        let store = PulseStore(userDefaults: defaults)
        let profiles = [
            LlmProviderProfileView(
                id: "pi:catboss",
                name: "catboss",
                source: "pi-models-json",
                sourceDetail: "~/.pi/agent/models.json",
                apiFormat: "openai-responses",
                authHeaderMode: "bearer",
                baseUrl: "http://127.0.0.1:3425/v1",
                defaultModel: "friday-personal/deepseek-v4.1-flash",
                models: [
                    LlmModelOption(id: "friday-personal/deepseek-v4.1-flash", apiFormat: "openai-responses"),
                    LlmModelOption(id: "deepseek-reasoner", apiFormat: "openai-completions"),
                ],
                hasApiKey: true,
                maskedApiKey: "catb***",
                readOnly: true
            ),
            LlmProviderProfileView(
                id: "custom:deepseek-main",
                name: "DeepSeek 主力",
                source: "vigil-config",
                sourceDetail: "~/.vigil/models.json",
                apiFormat: "openai-completions",
                authHeaderMode: "bearer",
                baseUrl: "https://api.deepseek.com/v1",
                defaultModel: "deepseek-reasoner",
                models: [
                    LlmModelOption(id: "deepseek-chat", apiFormat: "openai-completions"),
                    LlmModelOption(id: "deepseek-reasoner", apiFormat: "openai-completions"),
                ],
                hasApiKey: true,
                maskedApiKey: "sk-9***a1f0",
                readOnly: false
            ),
        ]

        let sharedSnapshot = LlmConfigSnapshot(
            enabled: true,
            diagnosis: LlmRoleBinding(
                profileId: "pi:catboss",
                model: "friday-personal/deepseek-v4.1-flash",
                apiFormat: "openai-responses"
            ),
            assetReview: nil,
            activeDiagnosis: LlmActiveRoleView(
                profileId: "pi:catboss",
                providerName: "catboss",
                model: "friday-personal/deepseek-v4.1-flash",
                apiFormat: "openai-responses",
                authHeaderMode: "bearer",
                baseUrl: "http://127.0.0.1:3425/v1",
                source: "pi-models-json",
                sourceDetail: "~/.pi/agent/models.json",
                hasApiKey: true,
                maskedApiKey: "catb***"
            ),
            profiles: profiles,
            presets: [],
            configPath: "~/.vigil/models.json",
            updatedAt: 1_759_261_200_000
        )
        store.handle(.llmConfigSnapshot(snapshot: sharedSnapshot, ts: 1_759_261_200_000))

        let sharedHost = NSHostingView(
            rootView: LlmSettingsView(store: store)
                .frame(width: 720, height: 760)
        )
        sharedHost.frame = NSRect(x: 0, y: 0, width: 720, height: 760)
        sharedHost.layoutSubtreeIfNeeded()
        XCTAssertEqual(sharedHost.frame.width, 720)

        let dedicatedSnapshot = LlmConfigSnapshot(
            enabled: true,
            diagnosis: sharedSnapshot.diagnosis,
            assetReview: LlmRoleBinding(
                profileId: "custom:deepseek-main",
                model: "deepseek-reasoner",
                apiFormat: "openai-completions"
            ),
            activeDiagnosis: sharedSnapshot.activeDiagnosis,
            activeAssetReview: LlmActiveRoleView(
                profileId: "custom:deepseek-main",
                providerName: "DeepSeek 主力",
                model: "deepseek-reasoner",
                apiFormat: "openai-completions",
                authHeaderMode: "bearer",
                baseUrl: "https://api.deepseek.com/v1",
                source: "vigil-config",
                sourceDetail: "~/.vigil/models.json",
                hasApiKey: true,
                maskedApiKey: "sk-9***a1f0"
            ),
            profiles: profiles,
            presets: [],
            configPath: "~/.vigil/models.json",
            updatedAt: 1_759_261_210_000
        )
        store.handle(.llmConfigSnapshot(snapshot: dedicatedSnapshot, ts: 1_759_261_210_000))

        let dedicatedHost = NSHostingView(
            rootView: LlmSettingsView(store: store)
                .frame(width: 495, height: 820)
        )
        dedicatedHost.frame = NSRect(x: 0, y: 0, width: 495, height: 820)
        dedicatedHost.layoutSubtreeIfNeeded()
        XCTAssertEqual(dedicatedHost.frame.width, 495)
    }

    func testAssetReviewRowUsesSegmentedPickerWithoutInvertedToggle() throws {
        let llmViewPath = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .appendingPathComponent("Sources/AgentPulseNotch/Views/Settings/LlmSettingsView.swift")
        let source = try String(contentsOf: llmViewPath, encoding: .utf8)

        let startRange = try XCTUnwrap(
            source.range(of: "// Row 3：单条经验复核与改写"),
            "LlmSettingsView.swift 应保留 Row 3 注释锚点"
        )
        let endRange = try XCTUnwrap(
            source.range(of: "if assetReviewMode == .dedicated", range: startRange.upperBound..<source.endIndex),
            "Row 3 应通过 assetReviewMode == .dedicated 展开独立经验复核模型区块"
        )
        let rowSlice = String(source[startRange.lowerBound..<endRange.lowerBound])
        XCTAssertTrue(rowSlice.contains("VigilSegmentedPicker"))
        XCTAssertTrue(rowSlice.contains("AssetReviewModelMode.allCases"))
        XCTAssertTrue(rowSlice.contains("expands: false"))
        XCTAssertFalse(rowSlice.contains("VigilAnimatedToggle"))
    }
}
