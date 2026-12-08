import Foundation
import XCTest

@testable import AgentPulseNotch

@MainActor
final class P0CoreFixesTests: XCTestCase {
    private var createdSuiteNames: [String] = []

    override func tearDown() {
        for suiteName in createdSuiteNames {
            UserDefaults(suiteName: suiteName)?.removePersistentDomain(forName: suiteName)
        }
        createdSuiteNames.removeAll()
        super.tearDown()
    }

    private func makeStore() -> PulseStore {
        let suiteName = "P0CoreFixesTests.\(UUID().uuidString)"
        createdSuiteNames.append(suiteName)
        let defaults = UserDefaults(suiteName: suiteName)!
        defaults.removePersistentDomain(forName: suiteName)
        return PulseStore(
            socketPath: "/tmp/agent-pulse-p0-\(UUID().uuidString).sock",
            userDefaults: defaults
        )
    }

    // MARK: - P0-11: Tolerant decoding for core snapshot / projection / enum models

    func testSnapshotTolerantDecodingHandlesUnknownEnumsMissingOptionalFieldsAndBadSessionElement() throws {
        let json = """
        {
          "type": "snapshot",
          "ts": 1759260200000,
          "sessions": [
            {
              "sessionId": "sess-tolerant-1",
              "agentType": "codex",
              "cwd": "/Users/dev/project",
              "projectName": "project",
              "isActive": true,
              "lastActivityAt": 1759260200000,
              "liveState": "future_paused_state",
              "headline": "Future state session",
              "futureSessionField": { "nested": true },
              "projection": {
                "sessionId": "sess-tolerant-1",
                "agentType": "codex",
                "cwd": "/Users/dev/project",
                "lifecycleState": "future_paused_state",
                "health": "degraded_future",
                "currentTurnPrompt": "fix bug",
                "episodes": [
                  {
                    "id": "ep-1",
                    "turnIndex": 0,
                    "phase": "future_phase",
                    "startedAt": 1759260100000,
                    "evidenceLevel": "future_evidence",
                    "ruleAlerts": [
                      {
                        "id": "alert-1",
                        "code": "future_rule",
                        "severity": "critical_future",
                        "episodeId": "ep-1",
                        "title": "Future alert",
                        "detail": "Details"
                      }
                    ]
                  }
                ],
                "turns": [
                  {
                    "id": "turn-1",
                    "turnIndex": 0,
                    "userPrompt": "fix bug",
                    "startedAt": 1759260100000,
                    "isRunning": true,
                    "dominantPhase": "future_phase",
                    "evidenceLevel": "future_evidence",
                    "microSteps": [
                      { "phase": "future_phase", "actionCount": 2 }
                    ],
                    "futureTurnField": 42
                  }
                ],
                "alerts": [
                  {
                    "id": "alert-top",
                    "code": "future_rule",
                    "severity": "critical_future",
                    "episodeId": "ep-1",
                    "title": "Top alert"
                  }
                ],
                "annotations": [
                  {
                    "id": "ann-1",
                    "targetEpisodeId": "ep-1",
                    "oneLineSummary": "Summary"
                  }
                ]
              }
            },
            "corrupt_non_object_session_entry"
          ],
          "workspaces": []
        }
        """

        let decoded = try JSONDecoder().decode(IpcServerMessage.self, from: Data(json.utf8))
        guard case let .snapshot(sessions, workspaces, _, _, _, _, _, _, _, ts) = decoded else {
            return XCTFail("Expected .snapshot message")
        }

        XCTAssertEqual(ts, 1_759_260_200_000)
        XCTAssertEqual(workspaces, [])
        XCTAssertEqual(sessions.count, 1, "损坏的单条 session 元素应被过滤，不影响有效 session 解码")

        let session = try XCTUnwrap(sessions.first)
        XCTAssertEqual(session.sessionId, "sess-tolerant-1")
        XCTAssertEqual(session.liveState, .idle)
        XCTAssertEqual(session.projection.lifecycleState, .idle)
        XCTAssertEqual(session.projection.health, .healthy)
        XCTAssertEqual(session.projection.summary, .empty)
        XCTAssertEqual(session.projection.episodes.first?.phase, .exploring)
        XCTAssertEqual(session.projection.episodes.first?.evidenceLevel, .staticOnly)
        XCTAssertEqual(session.projection.episodes.first?.ruleAlerts.first?.severity, .watch)
        XCTAssertEqual(session.projection.turns.first?.dominantPhase, .exploring)
        XCTAssertEqual(session.projection.turns.first?.evidenceLevel, .staticOnly)
        XCTAssertEqual(session.projection.turns.first?.microSteps.first?.phase, .exploring)
        XCTAssertEqual(session.projection.turns.first?.microSteps.first?.actionCount, 2)
        XCTAssertEqual(session.projection.alerts.first?.severity, .watch)
        XCTAssertEqual(session.projection.annotations.first?.oneLineSummary, "Summary")
    }

    // MARK: - P0-9: Collapse / stop clears activeInlineInputIds

    func testSetExpandedFalseAndStopClearActiveInlineInputIds() {
        let store = makeStore()
        store.setExpanded(true)
        store.setInlineInputActive(id: "headless-correction-1", active: true)
        XCTAssertTrue(store.isInlineInputActive)
        XCTAssertEqual(store.activeInlineInputIds, ["headless-correction-1"])

        store.setExpanded(false)
        XCTAssertFalse(store.isExpanded)
        XCTAssertFalse(store.isInlineInputActive)
        XCTAssertTrue(store.activeInlineInputIds.isEmpty)

        // stop() also clears activeInlineInputIds when running
        store.setConnectedRunningForTesting(true)
        store.setExpanded(true)
        store.setInlineInputActive(id: "headless-correction-2", active: true)
        XCTAssertTrue(store.isInlineInputActive)

        store.stop()
        XCTAssertFalse(store.isInlineInputActive)
        XCTAssertTrue(store.activeInlineInputIds.isEmpty)
    }

    // MARK: - P0-10: Way-A openPanel cooldown + foreground suppression

    func testWayAOpenPanelAndForegroundSuppressionBehaveWithoutBounceOrFalseToast() async throws {
        let store = makeStore()
        store.autoRetryEnabled = false
        let bridge = try XCTUnwrap(store.axApprovalBridgeForTesting)
        bridge.skipLiveAXTreeScanForTesting = true
        bridge.mockAccessibilityTrustedForTesting = true
        bridge.backgroundSynthesisDwellSeconds = 0
        bridge.mockScanObservationForTesting = (mountedConversationIds: ["agy-p010-1"], isTurboModeDetected: false)
        bridge.mockApprovalCardsForTesting = [
            .init(
                headline: "Allow command execution?",
                codePreview: "swift test",
                radioTitles: ["1 Yes, allow this time", "4 No"],
                webAreaURLs: ["antigravity://workspace/c/agy-p010-1"]
            )
        ]

        let sessionJson = """
        {
          "sessionId": "agy-p010-1",
          "agentType": "antigravity",
          "cwd": "/Users/dev/projectA",
          "projectName": "projectA",
          "isActive": true,
          "lastActivityAt": 1759260120000,
          "liveState": "waiting_user",
          "headline": "waiting"
        }
        """
        let session = try JSONDecoder().decode(LiveSessionSnapshot.self, from: Data(sessionJson.utf8))
        store.applySnapshot(sessions: [session], workspaces: [])

        // 后台弹出卡片
        bridge.mockAntigravityFrontmostForTesting = false
        await bridge.performSingleScanForTesting()
        let card = try XCTUnwrap(store.pendingInteractions.first)

        // ⌘Tab 切入 Antigravity：不再退避，卡片稳定留在灵动岛、无虚假 Toast、保留 seen
        bridge.mockAntigravityFrontmostForTesting = true
        await bridge.performSingleScanForTesting()
        XCTAssertEqual(store.pendingInteractions.count, 1)
        XCTAssertEqual(store.pendingInteractions.first?.presentationMode, .hostPermission)
        XCTAssertNil(store.toastMessage)
        XCTAssertTrue(store.isInteractionSeenForTesting(card.requestId))

        // 切回后台卡片继续稳定存在，点 .openPanel 后再次轮询不得反弹
        bridge.mockAntigravityFrontmostForTesting = false
        await bridge.performSingleScanForTesting()
        XCTAssertEqual(store.pendingInteractions.count, 1)

        store.respondToNativeAxInteraction(requestId: card.requestId, choice: .openPanel)
        XCTAssertTrue(store.pendingInteractions.isEmpty)
        XCTAssertEqual(store.toastMessage, "已交回原窗口处理")

        await bridge.performSingleScanForTesting()
        XCTAssertTrue(store.pendingInteractions.isEmpty)
        XCTAssertEqual(store.toastMessage, "已交回原窗口处理")
    }
}
