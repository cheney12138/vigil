import Foundation
import XCTest

import AgentPulseNotch

@MainActor
final class PulseStoreInteractionTests: XCTestCase {
    private static let pinnedDefaultsKey = "AgentPulse.isPinned"
    private var previousPinnedValue: Any?

    override func setUp() {
        super.setUp()
        previousPinnedValue = UserDefaults.standard.object(forKey: Self.pinnedDefaultsKey)
        UserDefaults.standard.removeObject(forKey: Self.pinnedDefaultsKey)
    }

    override func tearDown() {
        if let previousPinnedValue {
            UserDefaults.standard.set(previousPinnedValue, forKey: Self.pinnedDefaultsKey)
        } else {
            UserDefaults.standard.removeObject(forKey: Self.pinnedDefaultsKey)
        }
        super.tearDown()
    }

    // MARK: - Helpers

    private func makeStore() -> PulseStore {
        PulseStore(socketPath: "/tmp/agent-pulse-test-\(UUID().uuidString).sock")
    }

    private func makeWorkspace(id: String, name: String, cwd: String) throws -> WorkspaceSummary {
        let json = """
        {
          "id": "\(id)",
          "projectName": "\(name)",
          "cwd": "\(cwd)",
          "agentTypes": ["pi"],
          "primarySessionId": "sess-\(id)",
          "isBusy": true,
          "activeWorkerCount": 1,
          "totalSessionCount": 1,
          "health": "healthy",
          "lastActivityAt": 1759260120000,
          "headline": "running"
        }
        """
        return try JSONDecoder().decode(WorkspaceSummary.self, from: Data(json.utf8))
    }

    private func makeRequest(
        id: String,
        kind: InteractionKind = .question,
        cwd: String = "/Users/dev/projectA",
        projectName: String = "projectA",
        expiresAt: Double = 0
    ) -> InteractionRequest {
        InteractionRequest(
            requestId: id,
            kind: kind,
            agentType: "pi",
            sessionId: "sess-1",
            cwd: cwd,
            projectName: projectName,
            toolName: kind == .permission ? "bash" : "ask_question",
            createdAt: 1_759_260_000_000,
            expiresAt: expiresAt,
            command: kind == .permission ? "npm test" : nil,
            reason: kind == .permission ? "Run test suite" : nil,
            questions: kind == .question
                ? [InteractionQuestionItem(question: "Pick one", options: ["(Recommended) Option A", "Option B"])]
                : nil
        )
    }

    // MARK: - Tests

    func testAutoExpandsOnEnqueueInteractionAndCollapsesOnResponse() throws {
        let store = makeStore()
        let wsA = try makeWorkspace(id: "ws-a", name: "projectA", cwd: "/Users/dev/projectA")
        let wsB = try makeWorkspace(id: "ws-b", name: "projectB", cwd: "/Users/dev/projectB")
        store.applySnapshot(sessions: [], workspaces: [wsA, wsB])
        store.selectWorkspace("ws-b")

        XCTAssertFalse(store.isExpanded)
        XCTAssertEqual(store.selectedWorkspaceId, "ws-b")

        let req = makeRequest(id: "req-1", kind: .permission, cwd: "/Users/dev/projectA", projectName: "projectA")
        store.enqueueInteraction(req)

        XCTAssertTrue(store.isExpanded, "收到新的交互请求时应立即自动展开灵动岛")
        XCTAssertEqual(store.focusedInteractionRequestId, "req-1")
        XCTAssertEqual(store.selectedWorkspaceId, "ws-a", "应自动切换到交互请求所属工作区")
        XCTAssertEqual(store.pendingInteractions.count, 1)

        store.respondToInteraction(InteractionResponse(requestId: "req-1", action: .allow))

        XCTAssertTrue(store.pendingInteractions.isEmpty)
        XCTAssertFalse(store.isExpanded, "由交互自动展开且未钉住时，全部回答完应自动收起")
    }

    func testAutoExpandsViaSnapshotAndRespectsManualCollapse() throws {
        let store = makeStore()
        let ws = try makeWorkspace(id: "ws-a", name: "projectA", cwd: "/Users/dev/projectA")
        let req = makeRequest(id: "req-snap-1", cwd: "/Users/dev/projectA", projectName: "projectA")

        store.applySnapshot(sessions: [], workspaces: [ws], pendingInteractions: [req])

        XCTAssertTrue(store.isExpanded)
        XCTAssertEqual(store.focusedInteractionRequestId, "req-snap-1")

        // 用户手动点外部收起，交互转入收起态常驻冒泡。
        store.setExpanded(false)
        XCTAssertFalse(store.isExpanded)
        XCTAssertEqual(store.transientAlertBanner?.isInteraction, true)
        XCTAssertEqual(store.transientAlertBanner?.requestId, "req-snap-1")

        // 同一请求再次随 snapshot 到达时，不应强行抢回展开态。
        store.applySnapshot(sessions: [], workspaces: [ws], pendingInteractions: [req])
        XCTAssertFalse(store.isExpanded, "已处理过自动展开的请求重复下发时，不得覆盖用户手动收起")

        // 全新 ID 的请求到达，再次自动展开。
        let req2 = makeRequest(id: "req-snap-2", cwd: "/Users/dev/projectA", projectName: "projectA")
        store.applySnapshot(sessions: [], workspaces: [ws], pendingInteractions: [req, req2])
        XCTAssertTrue(store.isExpanded)
        XCTAssertEqual(store.focusedInteractionRequestId, "req-snap-2")

        // 队列从 snapshot 清空时自动收起。
        store.applySnapshot(sessions: [], workspaces: [ws], pendingInteractions: [])
        XCTAssertFalse(store.isExpanded)
    }

    func testDoesNotAutoCollapseWhenUserManuallyOpenedDrawerBeforeInteraction() {
        let store = makeStore()
        store.setExpanded(true)
        XCTAssertTrue(store.isExpanded)

        let req = makeRequest(id: "req-manual-open")
        store.enqueueInteraction(req)

        XCTAssertTrue(store.isExpanded)
        XCTAssertEqual(store.focusedInteractionRequestId, "req-manual-open")

        store.removeInteraction("req-manual-open")
        XCTAssertTrue(store.pendingInteractions.isEmpty)
        XCTAssertTrue(store.isExpanded, "用户原本手动展开的抽屉，交互完成后绝不能擅自收起")
    }

    func testPinnedClearsAutoExpandAndPreventsAutoCollapse() {
        let store = makeStore()
        let req = makeRequest(id: "req-pin")
        store.enqueueInteraction(req)
        XCTAssertTrue(store.isExpanded)

        store.togglePinned()
        XCTAssertTrue(store.isPinned)

        // 即使取消钉住，之前因钉住清除过 autoExpandedForInteraction，回答后仍保持展开。
        store.togglePinned()
        XCTAssertFalse(store.isPinned)

        store.respondToInteraction(InteractionResponse(requestId: "req-pin", action: .answer, answers: []))
        XCTAssertTrue(store.isExpanded)
    }

    func testExpiredInteractionsDoNotAutoExpandAndPruneCollapsesAutoExpandedDrawer() {
        let store = makeStore()
        let pastMs = (Date().timeIntervalSince1970 - 60) * 1000
        let expired = makeRequest(id: "req-expired", expiresAt: pastMs)

        store.enqueueInteraction(expired)
        XCTAssertFalse(store.isExpanded, "已过期的请求不得触发自动展开")
        XCTAssertTrue(store.pendingInteractions.isEmpty)

        // 插入一个即将过期的请求，使用可立即验证的将来时间 + remove/prune 逻辑：
        let soonMs = (Date().timeIntervalSince1970 + 0.05) * 1000
        let live = makeRequest(id: "req-soon", expiresAt: soonMs)
        store.enqueueInteraction(live)
        XCTAssertTrue(store.isExpanded)

        let exp = expectation(description: "wait until request expires")
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.1) {
            exp.fulfill()
        }
        wait(for: [exp], timeout: 1.0)

        store.pruneExpiredInteractions()
        XCTAssertTrue(store.pendingInteractions.isEmpty)
        XCTAssertFalse(store.isExpanded, "唯一待处理请求过期清扫后，自动展开的抽屉应随之收起")
    }

    func testHandleSystemWakePrunesExpiredInteractions() {
        let store = makeStore()
        let soonMs = (Date().timeIntervalSince1970 + 0.05) * 1000
        let live = makeRequest(id: "req-wake-expire", expiresAt: soonMs)
        store.enqueueInteraction(live)
        XCTAssertEqual(store.pendingInteractions.count, 1)
        XCTAssertTrue(store.isExpanded)

        let exp = expectation(description: "wait until request expires across simulated sleep")
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.1) {
            exp.fulfill()
        }
        wait(for: [exp], timeout: 1.0)

        store.handleSystemWake()
        XCTAssertTrue(store.pendingInteractions.isEmpty)
        XCTAssertFalse(store.isExpanded, "唤醒时清扫过期交互后，自动展开的抽屉应随之收起")
    }

    func testActiveWorkerCountStrictlyTrustsNotchStateSSOT() throws {
        let store = makeStore()
        let stalledSessionJson = """
        {
          "sessionId": "pi-stalled-1",
          "agentType": "pi",
          "cwd": "/Users/dev/projectA",
          "projectName": "projectA",
          "isActive": true,
          "lastActivityAt": 1759260120000,
          "liveState": "stalled",
          "headline": "长时间无动作",
          "projection": {
            "sessionId": "pi-stalled-1",
            "agentType": "pi",
            "cwd": "/Users/dev/projectA",
            "lifecycleState": "stalled",
            "health": "alert",
            "currentTurnPrompt": "执行测试",
            "episodes": [],
            "alerts": [],
            "annotations": [],
            "summary": {
              "totalTurns": 1,
              "totalFacts": 2,
              "totalActions": 1,
              "totalMutations": 0,
              "totalVerifies": 0,
              "verifyPassCount": 0,
              "verifyFailCount": 0,
              "probeCount": 0,
              "errorCount": 0,
              "compactionCount": 0,
              "uniqueTouchedFiles": [],
              "durationMs": 1000,
              "unverifiedMutationsRemaining": 0
            }
          }
        }
        """
        let busySessionJson = stalledSessionJson.replacingOccurrences(of: "\"stalled\"", with: "\"thinking\"")
            .replacingOccurrences(of: "\"pi-stalled-1\"", with: "\"pi-busy-2\"")
        let stalledSession = try JSONDecoder().decode(LiveSessionSnapshot.self, from: Data(stalledSessionJson.utf8))
        let busySession = try JSONDecoder().decode(LiveSessionSnapshot.self, from: Data(busySessionJson.utf8))
        let busyWorkspace = try makeWorkspace(id: "ws-a", name: "projectA", cwd: "/Users/dev/projectA")

        // 1) 当 SSOT notchState 存在时，严格信任 notch.activeTaskCount（即使存在 stalled / busy 会话或工作区）
        let idleNotch = NotchPillState(
            isBouncing: false,
            dotTone: .alert,
            brandAgentType: "antigravity",
            activeTaskCount: 0,
            focusWorkspaceId: "ws-a",
            workspaceCount: 1
        )
        store.handle(.snapshot(
            sessions: [stalledSession, busySession],
            workspaces: [busyWorkspace],
            llmUsage: nil,
            pendingInteractions: nil,
            notch: idleNotch,
            ts: 1_759_260_500_000
        ))
        XCTAssertEqual(store.notchState, idleNotch)
        XCTAssertEqual(store.activeWorkerCount, 0)
        XCTAssertFalse(LifecycleState.stalled.isBusy)

        // 2) 当 notchState 指示并行任务数为 3 时，直接反映 3
        let activeNotch = NotchPillState(
            isBouncing: true,
            dotTone: .active,
            brandAgentType: "antigravity",
            activeTaskCount: 3,
            focusWorkspaceId: "ws-a",
            workspaceCount: 1
        )
        store.applySnapshot(
            sessions: [stalledSession],
            workspaces: [busyWorkspace],
            notch: activeNotch
        )
        XCTAssertEqual(store.activeWorkerCount, 3)

        // 3) 当 notchState == nil 但 workspaces 非空时，严格从 workspaces 聚合，不越过 workspaces 读 raw sessions
        let idleWorkspaceJson = """
        {
          "id": "ws-idle",
          "projectName": "projectIdle",
          "cwd": "/Users/dev/projectIdle",
          "agentTypes": ["pi"],
          "primarySessionId": "pi-busy-2",
          "isBusy": false,
          "activeWorkerCount": 2,
          "totalSessionCount": 1,
          "health": "healthy",
          "lastActivityAt": 1759260120000,
          "headline": "done"
        }
        """
        let idleWorkspace = try JSONDecoder().decode(WorkspaceSummary.self, from: Data(idleWorkspaceJson.utf8))
        store.applySnapshot(
            sessions: [busySession],
            workspaces: [idleWorkspace],
            notch: nil
        )
        XCTAssertNil(store.notchState)
        XCTAssertEqual(store.activeWorkerCount, 0)

        // 4) 仅在旧版 daemon（notchState == nil 且 workspaces 为空）时回落会话级计数
        store.applySnapshot(
            sessions: [stalledSession, busySession],
            workspaces: [],
            notch: nil
        )
        XCTAssertEqual(store.activeWorkerCount, 1)
    }
}
