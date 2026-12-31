import AppKit
import Foundation
import Metal
import QuartzCore
import XCTest

@testable import AgentPulseNotch

final class MemoryDietHygieneTests: XCTestCase {
    private var createdSuiteNames: [String] = []

    override func tearDown() {
        for suiteName in createdSuiteNames {
            UserDefaults(suiteName: suiteName)?.removePersistentDomain(forName: suiteName)
        }
        createdSuiteNames.removeAll()
        super.tearDown()
    }

    @MainActor
    private func makeIsolatedStore(connected: Bool = true) -> PulseStore {
        let suiteName = "MemoryDietHygieneTests.\(UUID().uuidString)"
        createdSuiteNames.append(suiteName)
        let defaults = UserDefaults(suiteName: suiteName)!
        defaults.removePersistentDomain(forName: suiteName)
        let client = PulseSocketClient(socketPath: "/tmp/agent-pulse-memdiet-\(UUID().uuidString).sock")
        let store = PulseStore(
            socketPath: client.socketPath,
            client: client,
            userDefaults: defaults
        )
        store.setConnectedRunningForTesting(connected)
        return store
    }

    private func makeInteraction(id: String, expiresAtMs: Double) -> InteractionRequest {
        InteractionRequest(
            requestId: id,
            kind: .permission,
            agentType: "claude-code",
            sessionId: "sess-memdiet",
            cwd: "/tmp/vigil",
            projectName: "Vigil",
            toolName: "Bash",
            createdAt: expiresAtMs - 10_000,
            expiresAt: expiresAtMs,
            command: "swift test"
        )
    }

    private func makeWorkspace(id: String) throws -> WorkspaceSummary {
        let json = """
        {
          "id": "\(id)",
          "projectName": "Vigil",
          "cwd": "/tmp/vigil",
          "agentTypes": ["claude"],
          "primarySessionId": "sess-\(id)",
          "isBusy": true,
          "activeWorkerCount": 1,
          "totalSessionCount": 1,
          "health": "healthy",
          "lastActivityAt": 1759260000000,
          "headline": "测试项目",
          "waves": [
            {
              "id": "wave-\(id)",
              "mode": "single_turn",
              "title": "内存优化",
              "summary": "处理中",
              "userPrompt": "内存优化",
              "agentTypes": ["claude"],
              "startedAt": 1759260000000,
              "isRunning": true,
              "runningWorkerCount": 1,
              "totalWorkerCount": 1,
              "health": "healthy",
              "evidenceLevel": "runtime_probed",
              "actionCount": 1,
              "mutationCount": 0,
              "verifyPassCount": 0,
              "verifyFailCount": 0,
              "workers": [],
              "activeGuardrail": null
            }
          ]
        }
        """
        return try JSONDecoder().decode(WorkspaceSummary.self, from: Data(json.utf8))
    }

    private func macosRootURL() -> URL {
        URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
    }

    // MARK: - 1. Duplicate system_wake_reconnect debounce

    @MainActor
    func testHandleSystemWakeDebouncesDuplicateCallsWithinTwoSeconds() {
        let store = makeIsolatedStore(connected: true)
        let pastMs = (Date().timeIntervalSince1970 - 5) * 1000

        // First wake executes and prunes expired interaction
        store.enqueueInteraction(makeInteraction(id: "wake-1", expiresAtMs: pastMs))
        store.handleSystemWake(nowUptime: 100.0)
        XCTAssertTrue(store.pendingInteractions.isEmpty)

        // Second wake within 2.0s is debounced (early return, skips reconnect/prune)
        store.pendingInteractions = [makeInteraction(id: "wake-2", expiresAtMs: pastMs)]
        store.handleSystemWake(nowUptime: 100.006)
        XCTAssertEqual(store.pendingInteractions.map(\.requestId), ["wake-2"])

        store.handleSystemWake(nowUptime: 101.99)
        XCTAssertEqual(store.pendingInteractions.map(\.requestId), ["wake-2"])

        // After >= 2.0s elapsed, wake runs again
        store.handleSystemWake(nowUptime: 102.0)
        XCTAssertTrue(store.pendingInteractions.isEmpty)

        // Explicit force bypasses debounce
        store.pendingInteractions = [makeInteraction(id: "wake-3", expiresAtMs: pastMs)]
        store.handleSystemWake(force: true, nowUptime: 102.1)
        XCTAssertTrue(store.pendingInteractions.isEmpty)
    }

    // MARK: - 2. Cold Settings payload release preserves live workspaces & StatusBar/Approval state

    @MainActor
    func testReleaseColdSettingsPayloadsClearsSettingsOnlyAndPreservesActiveState() throws {
        let store = makeIsolatedStore(connected: true)
        let workspace = try makeWorkspace(id: "ws-active")
        store.workspaces = [workspace]

        // Populate Settings-only cold payloads
        store.handle(.assetCandidatesUpdate(
            assetCandidates: [
                AssetCandidate(
                    id: "cand-keep",
                    fingerprint: "fp-keep",
                    projectName: "Vigil",
                    title: "保留候选",
                    draftContent: "正文",
                    targetPath: "/tmp/AGENTS.md",
                    displayTargetPath: "AGENTS.md"
                ),
            ],
            lastDecision: nil,
            rejectedCandidates: [
                RejectedAtomRecord(atomId: "rej-1", fingerprint: "fp-rej", title: "已过滤规则"),
            ],
            distillPolicy: nil,
            migrationNotice: nil,
            legacyAuditFindings: [],
            idleBudgetStatus: nil,
            liveDistillPrompts: nil,
            unreadCandidateCount: 0,
            ts: 1_760_000_000_000
        ))
        store.applyManagedArtifactsUpdate(ManagedArtifactsSnapshot(scannedAt: 1000))
        store.llmUsageAudit = LlmUsageAuditSnapshot(generatedAt: 1000)
        store.handle(.hygieneSessionAuditResult(
            requestId: nil,
            ok: true,
            snapshot: SessionHygieneAuditSnapshot(generatedAt: 1000),
            ts: 1000
        ))
        store.applyAutoCompactAuditSnapshot(AutoCompactAuditSnapshot(generatedAt: 1000))
        store.applyCacheKeepaliveAuditSnapshot(CacheKeepaliveAuditSnapshot(generatedAt: 1000))
        store.applyLocalHooksUpdateForTesting(LocalHooksSnapshot())

        // Populate non-Settings badge / approval state that MUST stay intact
        store.handle(.contextAblationSnapshot(
            requestId: "r-ablation",
            ok: true,
            snapshot: ContextAblationSnapshot(zombieCount: 2, mechanicalCandidateCount: 1),
            error: nil,
            ts: 1000
        ))
        let approvalRule = PersistedCommandGuardSummary(
            id: "vigil-preset-confirm-git-push",
            scope: .global,
            filePath: "/Users/dev/.agentpulse/rules.json",
            pattern: #"\bgit\s+push\b"#,
            action: "confirm",
            reason: "推送代码到远程仓库前需人工确认",
            enabled: true,
            hitCount: 0
        )
        store.handle(.approvalAuditUpdate(
            audit: ApprovalAuditSnapshot(persistedRules: [approvalRule]),
            lastRuleNotice: nil,
            ts: 1000
        ))

        let controller = SettingsWindowController(store: store)
        controller.showWindow(tab: .about)
        controller.closeSilently()

        // Settings-only payloads are released
        XCTAssertTrue(store.rejectedAssetCandidates.isEmpty)
        XCTAssertNil(store.managedArtifacts)
        XCTAssertNil(store.llmUsageAudit)
        XCTAssertNil(store.hygieneSessionAudit)
        XCTAssertNil(store.autoCompactAudit)
        XCTAssertNil(store.cacheKeepaliveAudit)
        XCTAssertNil(store.localHooksSnapshot)

        // Active workspaces, approval cards, and StatusBarPopover badge sources remain intact
        XCTAssertEqual(store.workspaces.map(\.id), ["ws-active"])
        XCTAssertEqual(store.assetCandidates.map(\.id), ["cand-keep"])
        XCTAssertEqual(store.approvalAudit.persistedRules.count, 1)
        XCTAssertEqual(store.contextAblationSnapshot?.zombieCount, 2)
    }

    // MARK: - 3. ApprovalDiffReviewWindowController idle teardown

    @MainActor
    func testApprovalDiffReviewWindowControllerIdleTeardownCancelsOnReopenAndReleasesWhenIdle() {
        let store = makeIsolatedStore(connected: true)
        let controller = ApprovalDiffReviewWindowController.shared
        addTeardownBlock { @MainActor in
            controller.releaseWindowResourcesNowForTesting()
        }

        controller.showFlightAnchorDiff(
            projectName: "Vigil",
            cwd: "/tmp/vigil",
            checkpointId: "cp-memdiet-1",
            anchorTitle: "测试锚点",
            capturedAt: 1_760_000_000_000,
            diff: nil,
            isLoading: false,
            store: store
        )
        XCTAssertTrue(controller.isWindowVisible)
        XCTAssertTrue(controller.hasRetainedWindow)
        XCTAssertFalse(controller.isIdleTeardownScheduled)

        controller.close()
        XCTAssertFalse(controller.isWindowVisible)
        XCTAssertTrue(controller.isIdleTeardownScheduled)
        XCTAssertTrue(controller.hasRetainedWindow)

        // Reopening cancels pending teardown and retains the window
        controller.showFlightAnchorDiff(
            projectName: "Vigil",
            cwd: "/tmp/vigil",
            checkpointId: "cp-memdiet-2",
            anchorTitle: "重新打开",
            capturedAt: 1_760_000_001_000,
            diff: nil,
            isLoading: false,
            store: store
        )
        XCTAssertTrue(controller.isWindowVisible)
        XCTAssertFalse(controller.isIdleTeardownScheduled)
        XCTAssertTrue(controller.hasRetainedWindow)

        // Closing again and releasing when idle tears down window resources
        controller.close()
        XCTAssertTrue(controller.releaseWindowIfClosed())
        XCTAssertFalse(controller.hasRetainedWindow)
    }

    // MARK: - 4. PulseSocketClient receiveBuffer shrink helper

    func testPulseSocketClientShrinksReceiveBufferAfterLargeFrame() {
        // Under threshold: do not shrink
        var smallBuffer = Data()
        var smallPeak = 128 * 1024
        XCTAssertFalse(PulseSocketClient.shrinkReceiveBufferIfNeeded(&smallBuffer, peakBytes: &smallPeak))
        XCTAssertEqual(smallPeak, 128 * 1024)

        // Non-empty buffer above threshold: wait until drained
        var nonEmptyBuffer = Data(repeating: 0x61, count: 16)
        var nonEmptyPeak = 320 * 1024
        XCTAssertFalse(PulseSocketClient.shrinkReceiveBufferIfNeeded(&nonEmptyBuffer, peakBytes: &nonEmptyPeak))
        XCTAssertEqual(nonEmptyPeak, 320 * 1024)

        // Drained buffer above 256 KB threshold: shrink and reset peak
        var largeBuffer = Data(repeating: 0x78, count: 320 * 1024)
        var largePeak = largeBuffer.count
        largeBuffer.removeAll(keepingCapacity: true)
        XCTAssertTrue(PulseSocketClient.shrinkReceiveBufferIfNeeded(&largeBuffer, peakBytes: &largePeak))
        XCTAssertEqual(largePeak, 0)
        XCTAssertTrue(largeBuffer.isEmpty)
    }

    // MARK: - 5. OpticalEyesMetalNSView double buffering

    @MainActor
    func testOpticalEyesMetalNSViewUsesDoubleBuffering() throws {
        guard MTLCreateSystemDefaultDevice() != nil else {
            throw XCTSkip("No Metal device available in test environment")
        }
        let view = OpticalEyesMetalNSView(frame: NSRect(x: 0, y: 0, width: 52, height: 32))
        let metalLayer = try XCTUnwrap(view.makeBackingLayer() as? CAMetalLayer)
        XCTAssertEqual(metalLayer.maximumDrawableCount, 2)
    }

    // MARK: - 6. FloatingWindowPanelController throttles pointer events before Task

    func testFloatingWindowPanelControllerThrottlesPointerEventsBeforeSpawningTask() throws {
        let controllerURL = macosRootURL()
            .appendingPathComponent("Sources/AgentPulseNotch/Window/FloatingWindowPanelController.swift")
        let source = try String(contentsOf: controllerURL, encoding: .utf8)

        let fnRange = try XCTUnwrap(source.range(of: "private func installPointerMoveMonitors()"))
        let endRange = try XCTUnwrap(source.range(of: "private func removePointerMoveMonitors()", range: fnRange.upperBound..<source.endIndex))
        let body = String(source[fnRange.lowerBound..<endRange.lowerBound])

        let throttleCheckIndex = try XCTUnwrap(body.range(of: "pointerCheckThrottleInterval")?.lowerBound)
        let taskSpawnIndex = try XCTUnwrap(body.range(of: "Task { @MainActor")?.lowerBound)
        XCTAssertLessThan(
            throttleCheckIndex,
            taskSpawnIndex,
            "installPointerMoveMonitors 必须在 spawn Task { @MainActor } 之前同步节流指针事件"
        )
    }

    // MARK: - 7. VigilBrandIconAsset downsampling

    func testVigilBrandIconAssetDownsamplesTo256px() throws {
        let icon = try XCTUnwrap(VigilBrandIconAsset.image)
        let cgImage = try XCTUnwrap(icon.cgImage(forProposedRect: nil, context: nil, hints: nil))
        XCTAssertLessThanOrEqual(cgImage.width, VigilBrandIconAsset.maxIconPixelSize)
        XCTAssertLessThanOrEqual(cgImage.height, VigilBrandIconAsset.maxIconPixelSize)
    }
}
