import Foundation
import XCTest

@testable import AgentPulseNotch

@MainActor
final class Batch3MacOSCoreTests: XCTestCase {
    private var createdSuiteNames: [String] = []

    override func tearDown() {
        for suiteName in createdSuiteNames {
            UserDefaults(suiteName: suiteName)?.removePersistentDomain(forName: suiteName)
        }
        createdSuiteNames.removeAll()
        super.tearDown()
    }

    private func makeStore() -> PulseStore {
        let suiteName = "Batch3MacOSCoreTests.\(UUID().uuidString)"
        createdSuiteNames.append(suiteName)
        let defaults = UserDefaults(suiteName: suiteName)!
        defaults.removePersistentDomain(forName: suiteName)
        return PulseStore(
            socketPath: "/tmp/agent-pulse-batch3-\(UUID().uuidString).sock",
            userDefaults: defaults
        )
    }

    // MARK: - P2-7: ManagedAgentSourceId parity (including .copilot)

    func testManagedAgentSourceIdIncludesCopilotAndAllSevenSources() throws {
        XCTAssertEqual(ManagedAgentSourceId.allCases.count, 7)
        XCTAssertTrue(ManagedAgentSourceId.allCases.contains(.copilot))
        XCTAssertEqual(ManagedAgentSourceId.copilot.rawValue, "copilot")

        let json = """
        {
          "id": "copilot",
          "monitoringEnabled": true,
          "detectedOnDisk": true,
          "activeSessionCount": 2,
          "hookSupported": true,
          "hookInstalled": false,
          "hookConfigPath": "~/.copilot/hooks.json"
        }
        """
        let status = try JSONDecoder().decode(AgentSourceStatus.self, from: Data(json.utf8))
        XCTAssertEqual(status.parsedSourceId, .copilot)
        XCTAssertEqual(status.activeSessionCount, 2)
    }

    // MARK: - P2-7: LiveSessionSnapshot.stalledDiagnosis tolerant decoding

    func testLiveSessionSnapshotDecodesStalledDiagnosisAndUnknownEnumValuesTolerantly() throws {
        let json = """
        {
          "sessionId": "sess-stalled-1",
          "agentType": "codex",
          "cwd": "/Users/dev/project",
          "projectName": "project",
          "isActive": true,
          "lastActivityAt": 1759260200000,
          "liveState": "stalled",
          "headline": "命令疑似卡住",
          "stalledDiagnosis": {
            "commandKey": "grep",
            "tier": "T1_search",
            "elapsedMs": 32500,
            "expectedP95Ms": 4200,
            "effectiveTimeoutMs": 15000,
            "antiPatterns": ["unexcluded_recursive_grep", "future_unknown_antipattern"],
            "probeVerdict": "cpu_spin_runaway",
            "probeDetail": "pid 4321 cpu 99.2%",
            "diagnosisHeadline": "递归 grep 未排除 node_modules 导致 CPU 空转",
            "steeringPrompt": "请改用 rg 或排除 node_modules 后重试"
          }
        }
        """
        let snapshot = try JSONDecoder().decode(LiveSessionSnapshot.self, from: Data(json.utf8))
        let diagnosis = try XCTUnwrap(snapshot.stalledDiagnosis)
        XCTAssertEqual(diagnosis.commandKey, "grep")
        XCTAssertEqual(diagnosis.tier, .t1Search)
        XCTAssertEqual(diagnosis.elapsedMs, 32500)
        XCTAssertEqual(diagnosis.expectedP95Ms, 4200)
        XCTAssertEqual(diagnosis.effectiveTimeoutMs, 15000)
        XCTAssertEqual(diagnosis.antiPatterns, [.unexcludedRecursiveGrep])
        XCTAssertEqual(diagnosis.probeVerdict, .cpuSpinRunaway)
        XCTAssertEqual(diagnosis.probeDetail, "pid 4321 cpu 99.2%")
        XCTAssertEqual(diagnosis.diagnosisHeadline, "递归 grep 未排除 node_modules 导致 CPU 空转")
        XCTAssertEqual(diagnosis.steeringPrompt, "请改用 rg 或排除 node_modules 后重试")

        // Unknown tier & verdict degrade cleanly without throwing
        let futureJson = """
        {
          "sessionId": "sess-stalled-2",
          "agentType": "codex",
          "cwd": "/Users/dev/project",
          "projectName": "project",
          "isActive": true,
          "lastActivityAt": 1759260200000,
          "liveState": "stalled",
          "headline": "卡住",
          "stalledDiagnosis": {
            "commandKey": "custom",
            "tier": "T9_future",
            "elapsedMs": 1000,
            "effectiveTimeoutMs": 5000,
            "antiPatterns": [],
            "probeVerdict": "future_probe_verdict",
            "diagnosisHeadline": "未知原因",
            "steeringPrompt": "请检查进程"
          }
        }
        """
        let futureSnapshot = try JSONDecoder().decode(LiveSessionSnapshot.self, from: Data(futureJson.utf8))
        let futureDiag = try XCTUnwrap(futureSnapshot.stalledDiagnosis)
        XCTAssertEqual(futureDiag.tier, .unknown)
        XCTAssertEqual(futureDiag.probeVerdict, .unknown)

        // Preserved across `.with(liveState:)`
        let updated = snapshot.with(liveState: .idle)
        XCTAssertEqual(updated.stalledDiagnosis, diagnosis)
    }

    func testIpcSnapshotAcceptsOptionalAssetCandidatesAndLlmConfig() throws {
        let json = """
        {
          "type": "snapshot",
          "sessions": [],
          "assetCandidates": [],
          "llmConfig": {
            "enabled": true,
            "profiles": [],
            "presets": [],
            "configPath": "~/.vigil/models.json",
            "updatedAt": 1759260000000
          },
          "ts": 1759260500000
        }
        """
        let message = try JSONDecoder().decode(IpcServerMessage.self, from: Data(json.utf8))
        guard case let .snapshot(sessions, _, _, _, _, _, _, _, _, _, _, _, _, _, ts) = message else {
            return XCTFail("Expected .snapshot message")
        }
        XCTAssertTrue(sessions.isEmpty)
        XCTAssertEqual(ts, 1_759_260_500_000)
    }

    // MARK: - P2-10: PersistedCommandGuardSummary deterministic fallback id

    func testPersistedCommandGuardSummaryProducesDeterministicIdWhenMissingOrEmpty() throws {
        let missingIdJson = """
        {
          "scope": "repo",
          "filePath": "/Users/dev/project/.agentpulse/rules.json",
          "cwd": "/Users/dev/project",
          "pattern": "git\\\\s+push\\\\s+--force",
          "action": "deny",
          "reason": "禁止强推"
        }
        """
        let first = try JSONDecoder().decode(PersistedCommandGuardSummary.self, from: Data(missingIdJson.utf8))
        let second = try JSONDecoder().decode(PersistedCommandGuardSummary.self, from: Data(missingIdJson.utf8))
        XCTAssertFalse(first.id.isEmpty)
        XCTAssertEqual(first.id, second.id)
        XCTAssertEqual(first, second)

        let emptyIdJson = """
        {
          "id": "   ",
          "scope": "repo",
          "filePath": "/Users/dev/project/.agentpulse/rules.json",
          "cwd": "/Users/dev/project",
          "pattern": "git\\\\s+push\\\\s+--force",
          "action": "deny",
          "reason": "禁止强推"
        }
        """
        let fromEmptyId = try JSONDecoder().decode(PersistedCommandGuardSummary.self, from: Data(emptyIdJson.utf8))
        XCTAssertEqual(fromEmptyId.id, first.id)

        // Different scope/action yields distinct stable id
        let otherAction = PersistedCommandGuardSummary(
            scope: .repo,
            filePath: "/Users/dev/project/.agentpulse/rules.json",
            cwd: "/Users/dev/project",
            pattern: #"git\s+push\s+--force"#,
            action: "confirm"
        )
        XCTAssertNotEqual(otherAction.id, first.id)

        // Explicit id is preserved verbatim
        let explicit = PersistedCommandGuardSummary(
            id: "explicit-rule-id",
            scope: .global,
            pattern: "rm -rf /",
            action: "deny"
        )
        XCTAssertEqual(explicit.id, "explicit-rule-id")
    }

    // MARK: - Arch #1: Slimmed AntigravityAXApprovalBridge preserves Way A behavior

    func testSlimmedBridgePerformChoiceRoutesToOpenPanelAndRecordsCooldown() async throws {
        let store = makeStore()
        store.autoRetryEnabled = false
        let bridge = try XCTUnwrap(store.axApprovalBridgeForTesting)
        bridge.skipLiveAXTreeScanForTesting = true
        bridge.mockAccessibilityTrustedForTesting = true
        bridge.mockAntigravityFrontmostForTesting = false
        bridge.mockScanObservationForTesting = (mountedConversationIds: ["agy-batch3-1"], isTurboModeDetected: false)
        bridge.mockApprovalCardsForTesting = [
            .init(
                headline: "Allow command execution?",
                codePreview: "swift test",
                radioTitles: ["1 Yes, allow this time", "4 No"],
                webAreaURLs: ["antigravity://workspace/c/agy-batch3-1"]
            )
        ]

        let sessionJson = """
        {
          "sessionId": "agy-batch3-1",
          "agentType": "antigravity",
          "cwd": "/Users/dev/projectA",
          "projectName": "projectA",
          "isActive": true,
          "lastActivityAt": 1759260120000,
          "liveState": "waiting_user",
          "headline": "running",
          "activeTool": {
            "toolName": "run_command",
            "startedAt": 1759260120000,
            "detail": "swift test",
            "callId": "call-batch3-1",
            "requiresApprovalHint": true
          }
        }
        """
        let session = try JSONDecoder().decode(LiveSessionSnapshot.self, from: Data(sessionJson.utf8))
        store.applySnapshot(sessions: [session], workspaces: [])
        await bridge.performSingleScanForTesting()

        let card = try XCTUnwrap(store.pendingInteractions.first(where: { $0.sessionId == "agy-batch3-1" }))
        XCTAssertEqual(card.presentationMode, .hostPermission)

        await bridge.performChoice(.openPanel, for: card.requestId)
        await bridge.performSingleScanForTesting()
        XCTAssertTrue(store.pendingInteractions.isEmpty, "performChoice records inFlightCooldown so next scan suppresses bounce-back")
    }
}
