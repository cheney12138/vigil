import AppKit
import SwiftUI
import XCTest

@testable import AgentPulseNotch

final class Batch3SwiftUIConsolidationTests: XCTestCase {

    // MARK: - Helpers

    private func makeSessionSnapshot(
        id: String,
        agentType: String,
        lastActivityAt: Double,
        totalTurns: Int,
        totalActions: Int,
        totalTokens: Int,
        outputTokens: Int,
        model: String?
    ) throws -> LiveSessionSnapshot {
        let modelJson: String
        if let model {
            let escaped = model
                .replacingOccurrences(of: "\\", with: "\\\\")
                .replacingOccurrences(of: "\"", with: "\\\"")
            modelJson = "\"\(escaped)\""
        } else {
            modelJson = "null"
        }

        let json = """
        {
          "sessionId": "\(id)",
          "agentType": "\(agentType)",
          "cwd": "/tmp/project",
          "projectName": "project",
          "isActive": true,
          "lastActivityAt": \(lastActivityAt),
          "liveState": "thinking",
          "headline": "Running",
          "projection": {
            "sessionId": "\(id)",
            "agentType": "\(agentType)",
            "cwd": "/tmp/project",
            "lifecycleState": "thinking",
            "health": "healthy",
            "currentTurnPrompt": "check",
            "episodes": [],
            "turns": [
              {
                "id": "turn-1",
                "turnIndex": 1,
                "userPrompt": "check",
                "startedAt": \(lastActivityAt),
                "isRunning": false,
                "stopAttribution": {
                  "totalTokens": \(totalTokens),
                  "outputTokens": \(outputTokens),
                  "model": \(modelJson)
                }
              }
            ],
            "alerts": [],
            "annotations": [],
            "summary": {
              "totalTurns": \(totalTurns),
              "totalActions": \(totalActions)
            }
          }
        }
        """
        return try JSONDecoder().decode(LiveSessionSnapshot.self, from: Data(json.utf8))
    }

    // MARK: - 1. Arch #6: VitalWaveSynth Shared Math

    func testVitalWaveSynthOutputsAreDeterministicFiniteAndBounded() {
        let xs = stride(from: -10.0, through: 10.0, by: 0.07)

        for x in xs {
            let noise = VitalWaveSynth.smoothNoise1D(x, seed: 71)
            XCTAssertTrue(noise.isFinite)
            XCTAssertGreaterThanOrEqual(noise, -1.000001)
            XCTAssertLessThanOrEqual(noise, 1.000001)
            XCTAssertEqual(noise, VitalWaveSynth.smoothNoise1D(x, seed: 71))

            let lobe = VitalWaveSynth.lobeWave1D(x, seed: 101)
            XCTAssertTrue(lobe.isFinite)
            XCTAssertGreaterThanOrEqual(lobe, -1.000001)
            XCTAssertLessThanOrEqual(lobe, 1.000001)
            XCTAssertEqual(lobe, VitalWaveSynth.lobeWave1D(x, seed: 101))

            let ecg = VitalWaveSynth.ecgComplex(x, seed: 701)
            XCTAssertTrue(ecg.isFinite)
            XCTAssertGreaterThanOrEqual(ecg, -0.75)
            XCTAssertLessThanOrEqual(ecg, 1.45)
            XCTAssertEqual(ecg, VitalWaveSynth.ecgComplex(x, seed: 701))

            let alert = VitalWaveSynth.alertPulseComplex(x, seed: 313)
            XCTAssertTrue(alert.isFinite)
            XCTAssertGreaterThanOrEqual(alert, -0.95)
            XCTAssertLessThanOrEqual(alert, 1.85)
            XCTAssertEqual(alert, VitalWaveSynth.alertPulseComplex(x, seed: 313))
        }

        // Verify QRS peak near u = 0.39 dominates baseline
        let baseline = abs(VitalWaveSynth.ecgComplex(1.05, seed: 701))
        let qrsPeak = VitalWaveSynth.ecgComplex(1.39, seed: 701)
        XCTAssertGreaterThan(qrsPeak, 0.8)
        XCTAssertGreaterThan(qrsPeak, baseline * 4.0)
    }

    // MARK: - 2. P2-10: CommandGuardRegexValidator

    func testCommandGuardRegexValidatorRejectsInvalidAndAcceptsValidPatterns() {
        let empty = CommandGuardRegexValidator.validate("   \n\t ")
        XCTAssertFalse(empty.isValid)
        XCTAssertNil(empty.errorMessage)

        let invalidBracket = CommandGuardRegexValidator.validate("[unclosed")
        XCTAssertFalse(invalidBracket.isValid)
        XCTAssertNotNil(invalidBracket.errorMessage)

        let invalidParen = CommandGuardRegexValidator.validate("(git|push")
        XCTAssertFalse(invalidParen.isValid)
        XCTAssertNotNil(invalidParen.errorMessage)

        let invalidQuantifier = CommandGuardRegexValidator.validate("*push")
        XCTAssertFalse(invalidQuantifier.isValid)
        XCTAssertNotNil(invalidQuantifier.errorMessage)

        let validSimple = CommandGuardRegexValidator.validate(#"git\s+push"#)
        XCTAssertTrue(validSimple.isValid)
        XCTAssertNil(validSimple.errorMessage)

        let validPreset = CommandGuardRegexValidator.validate(#"\bgit\s+push\b[^\n]*(?:--force\b|-f\b)"#)
        XCTAssertTrue(validPreset.isValid)
        XCTAssertNil(validPreset.errorMessage)
    }

    @MainActor
    func testRulesAndAuditViewRendersOffscreen() {
        let suiteName = "Batch3SwiftUIConsolidationTests.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suiteName)!
        defaults.removePersistentDomain(forName: suiteName)
        let store = PulseStore(userDefaults: defaults)

        let view = RulesAndAuditView(store: store)
            .frame(width: 680)
            .environment(\.colorScheme, .dark)
        let host = NSHostingView(rootView: view)
        host.frame = NSRect(x: 0, y: 0, width: 680, height: 720)
        host.layoutSubtreeIfNeeded()
        XCTAssertEqual(host.frame.width, 680)
        XCTAssertGreaterThan(host.fittingSize.height, 0)
    }

    // MARK: - 3. P2-11: DataSourcesSessionGrouping

    func testDataSourcesSessionGroupingAggregatesCountsAndMetricsInSinglePass() throws {
        let sessions = [
            try makeSessionSnapshot(
                id: "s1",
                agentType: "claude-code",
                lastActivityAt: 1000,
                totalTurns: 3,
                totalActions: 8,
                totalTokens: 1200,
                outputTokens: 300,
                model: "claude-sonnet-4"
            ),
            try makeSessionSnapshot(
                id: "s2",
                agentType: "anthropic",
                lastActivityAt: 2500,
                totalTurns: 5,
                totalActions: 12,
                totalTokens: 2800,
                outputTokens: 700,
                model: "claude-opus-4"
            ),
            try makeSessionSnapshot(
                id: "s3",
                agentType: "antigravity",
                lastActivityAt: 1800,
                totalTurns: 2,
                totalActions: 4,
                totalTokens: 900,
                outputTokens: 200,
                model: "gemini-2.5-pro"
            ),
            try makeSessionSnapshot(
                id: "s4",
                agentType: "agy",
                lastActivityAt: 2200,
                totalTurns: 1,
                totalActions: 2,
                totalTokens: 500,
                outputTokens: 100,
                model: "   "
            ),
            try makeSessionSnapshot(
                id: "s5",
                agentType: "openai",
                lastActivityAt: 900,
                totalTurns: 4,
                totalActions: 9,
                totalTokens: 1500,
                outputTokens: 400,
                model: "gpt-5"
            ),
        ]

        let counts = DataSourcesSessionGrouping.groupedSessionCounts(from: sessions)
        XCTAssertEqual(counts["claude"], 2)
        XCTAssertEqual(counts["gemini"], 2)
        XCTAssertEqual(counts["codex"], 1)
        XCTAssertNil(counts["pi"])

        let grouped = DataSourcesSessionGrouping.groupedUsage(from: sessions)
        let claude = try XCTUnwrap(grouped["claude"])
        XCTAssertEqual(claude.sessionCount, 2)
        XCTAssertEqual(claude.totalTurns, 8)
        XCTAssertEqual(claude.totalActions, 20)
        XCTAssertEqual(claude.totalTokens, 4000)
        XCTAssertEqual(claude.outputTokens, 1000)
        XCTAssertEqual(claude.lastActivityAt, 2500)
        XCTAssertEqual(claude.latestModel, "claude-opus-4")

        let gemini = try XCTUnwrap(grouped["gemini"])
        XCTAssertEqual(gemini.sessionCount, 2)
        XCTAssertEqual(gemini.totalTurns, 3)
        XCTAssertEqual(gemini.totalActions, 6)
        XCTAssertEqual(gemini.totalTokens, 1400)
        XCTAssertEqual(gemini.outputTokens, 300)
        XCTAssertEqual(gemini.lastActivityAt, 2200)
        // Whitespace-only model on newer s4 should fall back to s3's non-empty model
        XCTAssertEqual(gemini.latestModel, "gemini-2.5-pro")

        let codex = try XCTUnwrap(grouped["codex"])
        XCTAssertEqual(codex.sessionCount, 1)
        XCTAssertEqual(codex.latestModel, "gpt-5")
    }

    // MARK: - 4. P2-8: NotchPanelController Guards

    func testNotchPanelControllerGuardHelpers() {
        // 1. Deferred callbacks must not mutate state after hiding or stopping
        XCTAssertTrue(
            NotchPanelController.shouldExecuteDeferredPanelUpdate(
                isControllerVisible: true,
                isPanelVisible: true,
                isStoreRunning: true
            )
        )
        XCTAssertFalse(
            NotchPanelController.shouldExecuteDeferredPanelUpdate(
                isControllerVisible: false,
                isPanelVisible: true,
                isStoreRunning: true
            )
        )
        XCTAssertFalse(
            NotchPanelController.shouldExecuteDeferredPanelUpdate(
                isControllerVisible: true,
                isPanelVisible: false,
                isStoreRunning: true
            )
        )
        XCTAssertFalse(
            NotchPanelController.shouldExecuteDeferredPanelUpdate(
                isControllerVisible: true,
                isPanelVisible: true,
                isStoreRunning: false
            )
        )

        // 2. Local outside-click monitor must respect auto-expand grace period
        XCTAssertFalse(
            NotchPanelController.shouldCollapseOnOutsideClick(
                clickedInsidePanel: false,
                isExpanded: true,
                isPinned: false,
                isWithinAutoExpandGracePeriod: true
            )
        )
        XCTAssertTrue(
            NotchPanelController.shouldCollapseOnOutsideClick(
                clickedInsidePanel: false,
                isExpanded: true,
                isPinned: false,
                isWithinAutoExpandGracePeriod: false
            )
        )
        XCTAssertFalse(
            NotchPanelController.shouldCollapseOnOutsideClick(
                clickedInsidePanel: true,
                isExpanded: true,
                isPinned: false,
                isWithinAutoExpandGracePeriod: false
            )
        )
        XCTAssertFalse(
            NotchPanelController.shouldCollapseOnOutsideClick(
                clickedInsidePanel: false,
                isExpanded: true,
                isPinned: true,
                isWithinAutoExpandGracePeriod: false
            )
        )
        // 2b. Vigil 内置强制门禁审批（如 git push）期间，即使过了保护期，点击屏幕外部也绝不能自动收起
        XCTAssertFalse(
            NotchPanelController.shouldCollapseOnOutsideClick(
                clickedInsidePanel: false,
                isExpanded: true,
                isPinned: false,
                isWithinAutoExpandGracePeriod: false,
                hasMandatoryPendingInteraction: true
            )
        )

        // 3. windowDidMove must not hard-snap frame mid-collapse spring animation
        XCTAssertFalse(
            NotchPanelController.shouldSnapPanelFrameOnMove(
                isVisible: true,
                isHiddenForFullscreen: false,
                isApplyingProgrammaticFrame: false,
                isCollapseAnimationInFlight: true
            )
        )
        XCTAssertTrue(
            NotchPanelController.shouldSnapPanelFrameOnMove(
                isVisible: true,
                isHiddenForFullscreen: false,
                isApplyingProgrammaticFrame: false,
                isCollapseAnimationInFlight: false
            )
        )

        // 4. Key-window order cycle & fullscreen sync must defer during collapse spring animation
        XCTAssertTrue(
            NotchPanelController.shouldDeferKeyWindowRelease(
                isTransitioningToCollapsed: true,
                isCollapseAnimationInFlight: false
            )
        )
        XCTAssertTrue(
            NotchPanelController.shouldDeferKeyWindowRelease(
                isTransitioningToCollapsed: false,
                isCollapseAnimationInFlight: true
            )
        )
        XCTAssertFalse(
            NotchPanelController.shouldDeferKeyWindowRelease(
                isTransitioningToCollapsed: false,
                isCollapseAnimationInFlight: false
            )
        )
        XCTAssertTrue(
            NotchPanelController.shouldDeferFullscreenVisibilitySync(
                isTransitioningToCollapsed: true,
                isCollapseAnimationInFlight: false
            )
        )
        XCTAssertTrue(
            NotchPanelController.shouldDeferFullscreenVisibilitySync(
                isTransitioningToCollapsed: false,
                isCollapseAnimationInFlight: true
            )
        )
        XCTAssertFalse(
            NotchPanelController.shouldDeferFullscreenVisibilitySync(
                isTransitioningToCollapsed: false,
                isCollapseAnimationInFlight: false
            )
        )

        // 5. ExpandedDrawerView must freeze desired height on Frame 0 the instant isExpanded flips false
        XCTAssertTrue(ExpandedDrawerView.shouldReportDesiredHeight(isExpanded: true))
        XCTAssertFalse(ExpandedDrawerView.shouldReportDesiredHeight(isExpanded: false))

        // 6. ExpandedDrawerView.displayedInteractions freezes pre-collapse snapshot when collapsing
        let liveReq = InteractionRequest(
            requestId: "req-live",
            kind: .permission,
            agentType: "pi",
            sessionId: "sess-1",
            cwd: "/tmp/project",
            projectName: "project",
            toolName: "bash",
            createdAt: 1000,
            expiresAt: 0,
            command: "echo live"
        )
        let frozenReq = InteractionRequest(
            requestId: "req-frozen",
            kind: .permission,
            agentType: "pi",
            sessionId: "sess-1",
            cwd: "/tmp/project",
            projectName: "project",
            toolName: "bash",
            createdAt: 1000,
            expiresAt: 0,
            command: "echo frozen"
        )
        XCTAssertEqual(
            ExpandedDrawerView.displayedInteractions(
                liveAlive: [liveReq],
                frozenForCollapse: [frozenReq],
                isExpanded: true
            ).map(\.requestId),
            ["req-live"]
        )
        XCTAssertEqual(
            ExpandedDrawerView.displayedInteractions(
                liveAlive: [],
                frozenForCollapse: [frozenReq],
                isExpanded: false
            ).map(\.requestId),
            ["req-frozen"]
        )
    }
}
