import Darwin
import Foundation
import XCTest

@testable import AgentPulseNotch

@MainActor
final class P1MacOSCoreTests: XCTestCase {
    private var createdSuiteNames: [String] = []
    private var temporarySocketPaths: [String] = []

    override func tearDown() {
        for suiteName in createdSuiteNames {
            UserDefaults(suiteName: suiteName)?.removePersistentDomain(forName: suiteName)
        }
        createdSuiteNames.removeAll()
        for path in temporarySocketPaths {
            unlink(path)
        }
        temporarySocketPaths.removeAll()
        super.tearDown()
    }

    private func makeStore() -> PulseStore {
        let suiteName = "P1MacOSCoreTests.\(UUID().uuidString)"
        createdSuiteNames.append(suiteName)
        let defaults = UserDefaults(suiteName: suiteName)!
        defaults.removePersistentDomain(forName: suiteName)
        return PulseStore(
            socketPath: "/tmp/agent-pulse-p1-\(UUID().uuidString).sock",
            userDefaults: defaults
        )
    }

    private func makeRetryableBackgroundAntigravitySession(
        sessionId: String,
        activityMs: Double
    ) throws -> LiveSessionSnapshot {
        let json = """
        {
          "sessionId": "\(sessionId)",
          "agentType": "antigravity",
          "cwd": "/Users/dev/projectA",
          "projectName": "projectA",
          "isActive": false,
          "lastActivityAt": \(Int64(activityMs)),
          "liveState": "idle",
          "headline": "network error",
          "projection": {
            "sessionId": "\(sessionId)",
            "agentType": "antigravity",
            "cwd": "/Users/dev/projectA",
            "lifecycleState": "idle",
            "health": "attention",
            "currentTurnPrompt": "run task",
            "episodes": [],
            "turns": [
              {
                "id": "turn-1",
                "turnIndex": 0,
                "userPrompt": "run task",
                "startedAt": \(Int64(activityMs - 5_000)),
                "endedAt": \(Int64(activityMs)),
                "isRunning": false,
                "dominantPhase": "executing",
                "evidenceLevel": "full",
                "microSteps": [],
                "stopAttribution": {
                  "kind": "llm_api_error",
                  "retryable": true,
                  "reason": "EOF"
                }
              }
            ],
            "alerts": [],
            "annotations": []
          }
        }
        """
        return try JSONDecoder().decode(LiveSessionSnapshot.self, from: Data(json.utf8))
    }

    // MARK: - P1-18A: PulseSocketClient FD reuse / cancel-handler safety

    func testPulseSocketClientClosesFdInDispatchSourceCancelHandlerWithoutClosingReusedFd() async throws {
        let socketPath = "/tmp/ap-p1-fd-\(UUID().uuidString.prefix(8)).sock"
        temporarySocketPaths.append(socketPath)
        unlink(socketPath)

        let listenFd = socket(AF_UNIX, SOCK_STREAM, 0)
        XCTAssertGreaterThanOrEqual(listenFd, 0)
        defer { Darwin.close(listenFd) }

        var address = sockaddr_un()
        address.sun_family = sa_family_t(AF_UNIX)
        address.sun_len = UInt8(MemoryLayout<sockaddr_un>.size)
        let pathBytes = Array(socketPath.utf8)
        let capacity = MemoryLayout.size(ofValue: address.sun_path)
        XCTAssertLessThan(pathBytes.count, capacity)
        withUnsafeMutablePointer(to: &address.sun_path) { ptr in
            ptr.withMemoryRebound(to: CChar.self, capacity: capacity) { dest in
                for (i, b) in pathBytes.enumerated() {
                    dest[i] = CChar(bitPattern: b)
                }
                dest[pathBytes.count] = 0
            }
        }

        let bindResult = withUnsafePointer(to: &address) { ptr -> Int32 in
            ptr.withMemoryRebound(to: sockaddr.self, capacity: 1) { sockPtr in
                Darwin.bind(listenFd, sockPtr, socklen_t(MemoryLayout<sockaddr_un>.size))
            }
        }
        XCTAssertEqual(bindResult, 0)
        XCTAssertEqual(Darwin.listen(listenFd, 4), 0)

        let connectedExpectation = expectation(description: "socket connected")
        let disconnectedExpectation = expectation(description: "socket disconnected")

        var client: PulseSocketClient? = PulseSocketClient(socketPath: socketPath)
        client?.start(
            onMessage: { _ in },
            onStatusChange: { connected in
                if connected {
                    connectedExpectation.fulfill()
                } else {
                    disconnectedExpectation.fulfill()
                }
            }
        )

        var pfd = pollfd(fd: listenFd, events: Int16(POLLIN), revents: 0)
        let pollReady = Darwin.poll(&pfd, 1, 2_000)
        guard pollReady > 0 else {
            client?.stop()
            client = nil
            throw XCTSkip("Unix domain socket connect blocked in restricted sandbox environment")
        }
        let acceptedFd = Darwin.accept(listenFd, nil, nil)
        XCTAssertGreaterThanOrEqual(acceptedFd, 0)
        await fulfillment(of: [connectedExpectation], timeout: 2.0)

        // Rapidly stop and release client, then immediately allocate new FDs in the same process.
        client?.stop()
        await fulfillment(of: [disconnectedExpectation], timeout: 2.0)
        client = nil

        var pipeFds: [Int32] = [-1, -1]
        XCTAssertEqual(Darwin.pipe(&pipeFds), 0)
        defer {
            if pipeFds[0] >= 0 { Darwin.close(pipeFds[0]) }
            if pipeFds[1] >= 0 { Darwin.close(pipeFds[1]) }
        }
        Darwin.close(acceptedFd)

        // Allow any async DispatchSource cancel handlers to finish.
        try await Task.sleep(nanoseconds: 100_000_000)

        XCTAssertNotEqual(fcntl(pipeFds[0], F_GETFD), -1, "Newly allocated read pipe FD must remain valid")
        XCTAssertNotEqual(fcntl(pipeFds[1], F_GETFD), -1, "Newly allocated write pipe FD must remain valid")
    }

    // MARK: - P1-18B: AppDelegate SIGTERM clean termination & duplicate guard

    func testAppDelegateSigtermHandlerFiresOnceAndCancelsCleanly() async {
        let delegate = AppDelegate()
        var terminateCalls = 0
        let firstSignalExpectation = expectation(description: "SIGTERM handled once")

        delegate.installSigtermHandler {
            terminateCalls += 1
            if terminateCalls == 1 {
                firstSignalExpectation.fulfill()
            }
        }

        // Send SIGTERM twice back-to-back; duplicate-trigger guard must keep count at 1.
        kill(getpid(), SIGTERM)
        kill(getpid(), SIGTERM)

        await fulfillment(of: [firstSignalExpectation], timeout: 2.0)
        try? await Task.sleep(nanoseconds: 50_000_000)
        XCTAssertEqual(terminateCalls, 1)

        // After cancelling, another SIGTERM must not trigger termination callback.
        delegate.cancelSigtermHandlerForTesting()
        kill(getpid(), SIGTERM)
        try? await Task.sleep(nanoseconds: 50_000_000)
        XCTAssertEqual(terminateCalls, 1)
    }

    // MARK: - P1-18C: Poll-stop vs in-flight AX scan generation guard

    func testBridgeDropsInFlightScanResultWhenStopPollingOccursDuringScan() async throws {
        let store = makeStore()
        store.autoRetryEnabled = false
        store.setConnectedRunningForTesting(true)

        let bridge = try XCTUnwrap(store.axApprovalBridgeForTesting)
        bridge.skipLiveAXTreeScanForTesting = true
        bridge.mockAccessibilityTrustedForTesting = true
        bridge.mockAntigravityFrontmostForTesting = false
        bridge.mockScanObservationForTesting = (mountedConversationIds: ["agy-p1-18c"], isTurboModeDetected: false)
        bridge.mockApprovalCardsForTesting = [
            .init(
                headline: "Allow command execution?",
                codePreview: "swift test",
                radioTitles: ["1 Yes, allow this time", "4 No"],
                webAreaURLs: ["antigravity://workspace/c/agy-p1-18c"]
            )
        ]

        let scanStartedExpectation = expectation(description: "in-flight scan suspended")
        let scanSuspended = AsyncStream<Void>.makeStream()
        var suspensionEntered = false

        bridge.onAsyncScanSuspensionForTesting = {
            if !suspensionEntered {
                suspensionEntered = true
                scanStartedExpectation.fulfill()
                for await _ in scanSuspended.stream {
                    break
                }
            }
        }

        let scanTask = Task { @MainActor in
            await bridge.performSingleScanForTesting()
        }

        await fulfillment(of: [scanStartedExpectation], timeout: 2.0)
        let generationBeforeStop = bridge.pollGeneration

        // Stop polling while the async AX scan is still in flight.
        bridge.stopPolling()
        XCTAssertEqual(bridge.pollGeneration, generationBeforeStop + 1)

        // Resume the stale in-flight scan and await completion.
        scanSuspended.continuation.yield(())
        scanSuspended.continuation.finish()
        await scanTask.value

        XCTAssertTrue(
            store.pendingInteractions.isEmpty,
            "Stale scan completed after stopPolling() must not publish zombie interaction cards"
        )
    }

    // MARK: - P1-19A: Background auto-retry path B respects allowBackgroundTabSwitchApproval

    func testBackgroundAutoRetryPathBRespectsAllowBackgroundTabSwitchApproval() async throws {
        XCTAssertFalse(
            AntigravityAXApprovalBridge.shouldExecuteBackgroundRetryTabSwitch(
                autoRetryEnabled: true,
                allowBackgroundTabSwitchApproval: false
            )
        )
        XCTAssertTrue(
            AntigravityAXApprovalBridge.shouldExecuteBackgroundRetryTabSwitch(
                autoRetryEnabled: true,
                allowBackgroundTabSwitchApproval: true
            )
        )

        let store = makeStore()
        store.autoRetryEnabled = true
        store.allowBackgroundTabSwitchApproval = false

        let bridge = try XCTUnwrap(store.axApprovalBridgeForTesting)
        bridge.skipLiveAXTreeScanForTesting = true
        bridge.mockAccessibilityTrustedForTesting = true
        bridge.mockAntigravityFrontmostForTesting = false
        bridge.retryFirstBackoffOverrideForTesting = 0

        var switchedSessionIds: [String] = []
        bridge.backgroundRetrySwitchHandlerForTesting = { sessionId in
            switchedSessionIds.append(sessionId)
            return true
        }

        let nowMs = Date().timeIntervalSince1970 * 1000
        let retryableSession = try makeRetryableBackgroundAntigravitySession(
            sessionId: "agy-p1-19a",
            activityMs: nowMs - 1_000
        )
        store.applySnapshot(sessions: [retryableSession], workspaces: [])

        // With allowBackgroundTabSwitchApproval == false, path B must never switch tabs.
        await bridge.performSingleScanForTesting()
        XCTAssertTrue(switchedSessionIds.isEmpty)

        // When user explicitly enables allowBackgroundTabSwitchApproval, path B proceeds.
        store.allowBackgroundTabSwitchApproval = true
        await bridge.performSingleScanForTesting()
        XCTAssertEqual(switchedSessionIds, ["agy-p1-19a"])
    }

    // MARK: - P1-19B: HostWindowNavigator dedicated navigationQueue offloads off MainActor & sharedAXQueue

    func testHostWindowNavigatorUsesDedicatedHighPriorityQueueIndependentOfSharedAXQueue() async {
        XCTAssertEqual(HostWindowNavigator.navigationQueue.label, "com.agentpulse.notch.host-navigator")
        XCTAssertEqual(HostWindowNavigator.navigationQueue.qos, .userInteractive)
        XCTAssertNotEqual(
            HostWindowNavigator.navigationQueue.label,
            HostWindowNavigator.sharedAXQueue.label
        )

        let sharedQueueEntered = DispatchSemaphore(value: 0)
        let releaseSharedQueue = DispatchSemaphore(value: 0)

        // Simulate a heavy 36,000-node AX scan holding sharedAXQueue.
        HostWindowNavigator.sharedAXQueue.async {
            sharedQueueEntered.signal()
            _ = releaseSharedQueue.wait(timeout: .now() + 5.0)
        }
        XCTAssertEqual(sharedQueueEntered.wait(timeout: .now() + 2.0), .success)

        // Navigation queue must execute immediately off MainActor without blocking on sharedAXQueue.
        let executedOffMainThread = await HostWindowNavigator.runNavigationActionForTesting {
            !Thread.isMainThread
        }
        releaseSharedQueue.signal()

        XCTAssertTrue(executedOffMainThread)
    }

    func testAntigravityWebAreaURLRelevanceAndFocusedLinkSafetyGuard() {
        // Antigravity 2.40.1+ 本地 Web 容器路由（首页、设置、对话页）均应放行，data:/外部 URL 应拦截
        XCTAssertTrue(HostWindowNavigator.isRelevantAntigravityWebAreaURL("http://127.0.0.1:59879/"))
        XCTAssertTrue(HostWindowNavigator.isRelevantAntigravityWebAreaURL("http://127.0.0.1:59879/settings"))
        XCTAssertTrue(HostWindowNavigator.isRelevantAntigravityWebAreaURL("http://127.0.0.1:59879/c/ed5a6cc6-ddb1-443d-a86c-079f1f21c614"))
        XCTAssertTrue(HostWindowNavigator.isRelevantAntigravityWebAreaURL("http://localhost:59879/powertools"))
        XCTAssertTrue(HostWindowNavigator.isRelevantAntigravityWebAreaURL("vscode-file://vscode-app/index.html"))
        XCTAssertTrue(HostWindowNavigator.isRelevantAntigravityWebAreaURL("file:///Applications/Antigravity.app/index.html"))
        XCTAssertFalse(HostWindowNavigator.isRelevantAntigravityWebAreaURL("data:text/html,<html></html>"))
        XCTAssertFalse(HostWindowNavigator.isRelevantAntigravityWebAreaURL("about:blank"))
        XCTAssertFalse(HostWindowNavigator.isRelevantAntigravityWebAreaURL("https://example.com/docs"))
        XCTAssertFalse(HostWindowNavigator.isRelevantAntigravityWebAreaURL("   "))

        // 发送 Return 键前必须确认焦点落在目标会话 AXLink 上，严防焦点在输入框（AXTextArea）时误发回车
        XCTAssertTrue(
            HostWindowNavigator.isVerifiedFocusedConversationLink(
                focusedRole: "AXLink",
                focusedURL: "http://127.0.0.1:59879/c/8b922ee2-55cd-4071-b902-b5aa4cc30f61",
                isSameElement: false,
                targetSessionIds: ["8b922ee2-55cd-4071-b902-b5aa4cc30f61"]
            )
        )
        XCTAssertTrue(
            HostWindowNavigator.isVerifiedFocusedConversationLink(
                focusedRole: "AXLink",
                focusedURL: nil,
                isSameElement: true,
                targetSessionIds: ["8b922ee2-55cd-4071-b902-b5aa4cc30f61"]
            )
        )
        XCTAssertFalse(
            HostWindowNavigator.isVerifiedFocusedConversationLink(
                focusedRole: "AXTextArea",
                focusedURL: "http://127.0.0.1:59879/c/8b922ee2-55cd-4071-b902-b5aa4cc30f61",
                isSameElement: true,
                targetSessionIds: ["8b922ee2-55cd-4071-b902-b5aa4cc30f61"]
            )
        )
        XCTAssertFalse(
            HostWindowNavigator.isVerifiedFocusedConversationLink(
                focusedRole: "AXLink",
                focusedURL: "http://127.0.0.1:59879/c/other-session-id",
                isSameElement: false,
                targetSessionIds: ["8b922ee2-55cd-4071-b902-b5aa4cc30f61"]
            )
        )
    }
}
