import AppKit
import ApplicationServices
import Foundation
import SwiftUI
import XCTest

@testable import AgentPulseNotch

@MainActor
final class PulseStoreInteractionTests: XCTestCase {
    private static let pinnedDefaultsKey = "AgentPulse.isPinned"
    private var previousPinnedValue: Any?
    private var createdSuiteNames: [String] = []

    override func setUp() {
        super.setUp()
        previousPinnedValue = UserDefaults.standard.object(forKey: Self.pinnedDefaultsKey)
        UserDefaults.standard.removeObject(forKey: Self.pinnedDefaultsKey)
    }

    override func tearDown() {
        for suiteName in createdSuiteNames {
            UserDefaults(suiteName: suiteName)?.removePersistentDomain(forName: suiteName)
        }
        createdSuiteNames.removeAll()
        if let previousPinnedValue {
            UserDefaults.standard.set(previousPinnedValue, forKey: Self.pinnedDefaultsKey)
        } else {
            UserDefaults.standard.removeObject(forKey: Self.pinnedDefaultsKey)
        }
        super.tearDown()
    }

    // MARK: - Helpers

    private func makeIsolatedDefaults() -> UserDefaults {
        let suiteName = "AgentPulseProtocolTests.\(UUID().uuidString)"
        createdSuiteNames.append(suiteName)
        let defaults = UserDefaults(suiteName: suiteName)!
        defaults.removePersistentDomain(forName: suiteName)
        return defaults
    }

    private func makeStore(userDefaults: UserDefaults? = nil) -> PulseStore {
        PulseStore(
            socketPath: "/tmp/agent-pulse-test-\(UUID().uuidString).sock",
            userDefaults: userDefaults ?? makeIsolatedDefaults()
        )
    }

    private func makeWorkspace(
        id: String,
        name: String,
        cwd: String,
        isBusy: Bool = true,
        lastActivityAt: Double = 1_759_260_120_000
    ) throws -> WorkspaceSummary {
        let json = """
        {
          "id": "\(id)",
          "projectName": "\(name)",
          "cwd": "\(cwd)",
          "agentTypes": ["pi"],
          "primarySessionId": "sess-\(id)",
          "isBusy": \(isBusy ? "true" : "false"),
          "activeWorkerCount": \(isBusy ? 1 : 0),
          "totalSessionCount": 1,
          "health": "healthy",
          "lastActivityAt": \(String(format: "%.0f", lastActivityAt)),
          "headline": "\(isBusy ? "running" : "done")"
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

    private func makeAntigravitySession(
        sessionId: String = "agy-sess-1",
        parentSessionId: String? = nil,
        liveState: LifecycleState = .waitingUser,
        toolName: String? = nil,
        toolSummary: String? = nil,
        detail: String? = nil,
        callId: String? = nil,
        requiresApprovalHint: Bool? = nil,
        waitingPrompt: String? = nil,
        lastActivityAt: Double = 1_759_260_120_000
    ) throws -> LiveSessionSnapshot {
        let activeToolJson: String
        if let toolName {
            let summaryPart = toolSummary.map { ", \"toolSummary\": \(encodeJsonString($0))" } ?? ""
            let detailPart = detail.map { ", \"detail\": \(encodeJsonString($0))" } ?? ""
            let callIdPart = callId.map { ", \"callId\": \(encodeJsonString($0))" } ?? ""
            let hintPart = requiresApprovalHint.map { ", \"requiresApprovalHint\": \($0 ? "true" : "false")" } ?? ""
            activeToolJson = ", \"activeTool\": { \"toolName\": \(encodeJsonString(toolName)), \"startedAt\": 1759260120000\(summaryPart)\(detailPart)\(callIdPart)\(hintPart) }"
        } else {
            activeToolJson = ""
        }
        let parentPart = parentSessionId.map { ", \"parentSessionId\": \(encodeJsonString($0))" } ?? ""
        let waitingPromptJson = waitingPrompt.map { ", \"waitingPrompt\": \(encodeJsonString($0))" } ?? ""
        let json = """
        {
          "sessionId": \(encodeJsonString(sessionId)),
          "agentType": "antigravity",
          "cwd": "/Users/dev/projectA",
          "projectName": "projectA"\(parentPart),
          "isActive": true,
          "lastActivityAt": \(String(format: "%.0f", lastActivityAt)),
          "liveState": \(encodeJsonString(liveState.rawValue)),
          "headline": "running"\(activeToolJson)\(waitingPromptJson),
          "projection": {
            "sessionId": \(encodeJsonString(sessionId)),
            "agentType": "antigravity",
            "cwd": "/Users/dev/projectA",
            "lifecycleState": \(encodeJsonString(liveState.rawValue)),
            "health": "healthy",
            "currentTurnPrompt": "run task",
            "episodes": [],
            "alerts": [],
            "annotations": [],
            "summary": {
              "totalTurns": 1,
              "totalFacts": 1,
              "totalActions": 1,
              "totalMutations": 0,
              "totalVerifies": 0,
              "verifyPassCount": 0,
              "verifyFailCount": 0,
              "probeCount": 0,
              "errorCount": 0,
              "compactionCount": 0,
              "uniqueTouchedFiles": [],
              "durationMs": 500,
              "unverifiedMutationsRemaining": 0
            }
          }
        }
        """
        return try JSONDecoder().decode(LiveSessionSnapshot.self, from: Data(json.utf8))
    }

    private func encodeJsonString(_ value: String) -> String {
        let data = try? JSONEncoder().encode(value)
        return data.flatMap { String(data: $0, encoding: .utf8) } ?? "\"\""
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
            agentSources: nil,
            harnessWorkshop: nil,
            managedArtifacts: nil,
            approvalAudit: nil,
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

    func testFormatSynthesizedHeadlineForFileMcpCommandAndWaitingPrompt() throws {
        let readSession = try makeAntigravitySession(
            toolName: "read_file",
            detail: "/Users/dev/projectA/README.md"
        )
        XCTAssertEqual(
            AntigravityAXApprovalBridge.formatSynthesizedHeadline(for: readSession),
            "Allow read access to this path?"
        )

        let editSession = try makeAntigravitySession(
            toolName: "edit_file",
            detail: "/Users/dev/projectA/Sources/App.swift"
        )
        XCTAssertEqual(
            AntigravityAXApprovalBridge.formatSynthesizedHeadline(for: editSession),
            "Allow write access to this path?"
        )

        let mcpSession = try makeAntigravitySession(
            toolName: "mcp_demo_server_fetch",
            toolSummary: "Fetch external item"
        )
        XCTAssertEqual(
            AntigravityAXApprovalBridge.formatSynthesizedHeadline(for: mcpSession),
            "Allow using this MCP tool?"
        )

        let runCommandWithSummary = try makeAntigravitySession(
            toolName: "run_command",
            toolSummary: "Run unit tests.",
            detail: "swift test"
        )
        XCTAssertEqual(
            AntigravityAXApprovalBridge.formatSynthesizedHeadline(for: runCommandWithSummary),
            "Allow run unit tests?"
        )

        let promptReadFallback = try makeAntigravitySession(
            waitingPrompt: "等待确认文件读取权限"
        )
        XCTAssertEqual(
            AntigravityAXApprovalBridge.formatSynthesizedHeadline(for: promptReadFallback),
            "Allow read access to this path?"
        )

        let promptWriteFallback = try makeAntigravitySession(
            waitingPrompt: "等待确认文件写入权限"
        )
        XCTAssertEqual(
            AntigravityAXApprovalBridge.formatSynthesizedHeadline(for: promptWriteFallback),
            "Allow write access to this path?"
        )

        let defaultFallback = try makeAntigravitySession(toolName: "run_command")
        XCTAssertEqual(
            AntigravityAXApprovalBridge.formatSynthesizedHeadline(for: defaultFallback),
            "Allow command execution?"
        )
    }

    func testWaitingUserSessionTriggersZeroDelayAxScanWithoutSynthesizingFakeInteraction() async throws {
        XCTAssertFalse(AntigravityAXApprovalBridge.enableHeuristicBackgroundSynthesis)

        let store = makeStore()
        store.autoRetryEnabled = false
        defer {
            store.setConnectedRunningForTesting(false)
            store.stop()
        }

        // 先启动轮询并注入 thinking 状态会话，让轮询 Task 进入 1.2s 休眠窗口。
        let thinkingSession = try makeAntigravitySession(
            sessionId: "agy-zero-delay-1",
            liveState: .thinking
        )
        store.setBackgroundSynthesisDwellSecondsForTesting(0)
        store.setMockAntigravityScanObservationForTesting(
            mountedConversationIds: [],
            isTurboModeDetected: false
        )
        store.setConnectedRunningForTesting(true)
        store.applySnapshot(sessions: [thinkingSession], workspaces: [])
        XCTAssertFalse(store.hasWaitingUserNeedingImmediateAxScan())
        XCTAssertTrue(store.pendingInteractions.isEmpty)

        // ask_question / 等待你回答问题 不应触发确认卡扫描。
        let askSession = try makeAntigravitySession(
            sessionId: "agy-ask-1",
            liveState: .waitingUser,
            toolName: "ask_question",
            waitingPrompt: "等待你回答问题"
        )
        store.handle(.sessionUpdate(
            session: askSession,
            workspaces: nil,
            llmUsage: nil,
            notch: nil,
            ts: 1_759_260_121_000
        ))
        XCTAssertFalse(store.hasWaitingUserNeedingImmediateAxScan())

        // Antigravity 会话转为 waitingUser 时可零延迟唤醒物理 AX 扫描，
        // 但未扫到真实 AX DOM 弹窗时，绝不再凭空合成 AGY 后台待确认假卡。
        let waitingReadSession = try makeAntigravitySession(
            sessionId: "agy-zero-delay-1",
            liveState: .waitingUser,
            toolName: "read_file",
            detail: "/Users/dev/projectA/Sources/Main.swift",
            callId: "call-zero-delay-read"
        )
        store.handle(.sessionUpdate(
            session: waitingReadSession,
            workspaces: nil,
            llmUsage: nil,
            notch: nil,
            ts: 1_759_260_122_000
        ))
        XCTAssertTrue(store.hasWaitingUserNeedingImmediateAxScan())

        store.triggerAntigravityScanNowForTesting()
        try await Task.sleep(nanoseconds: 120_000_000)

        XCTAssertTrue(
            store.pendingInteractions.isEmpty,
            "默认禁用启发式后台合成后，未扫到真实 AX DOM 弹窗时不应凭空合成确认卡"
        )
    }

    private func makeNativeAxRequest(
        id: String,
        sessionId: String,
        cwd: String,
        projectName: String
    ) -> InteractionRequest {
        InteractionRequest(
            requestId: id,
            kind: .permission,
            agentType: "antigravity",
            sessionId: sessionId,
            cwd: cwd,
            projectName: projectName,
            toolName: "Allow command execution?",
            createdAt: 1_759_260_000_000,
            expiresAt: 0,
            command: "swift test",
            reason: nil,
            questions: [
                InteractionQuestionItem(
                    question: "Allow command execution?",
                    options: ["1 Yes, allow this time", "3 Yes, and always allow", "4 No"],
                    isMultiSelect: false
                )
            ]
        )
    }

    func testNativeAxInteractionAutoFocusesAndRestoresPreviousWorkspaceOnAllowOnce() throws {
        let store = makeStore()
        let wsA = try makeWorkspace(id: "ws-agentbuild", name: "agentBuild", cwd: "/Users/dev/agentBuild")
        let wsB = try makeWorkspace(id: "ws-glance", name: "glance", cwd: "/Users/dev/glance")
        store.applySnapshot(sessions: [], workspaces: [wsA, wsB])
        store.selectWorkspace("ws-agentbuild")

        XCTAssertEqual(store.selectedWorkspaceId, "ws-agentbuild")

        let axReq = makeNativeAxRequest(
            id: "\(PulseStore.nativeAxRequestPrefix)call:test-restore-1",
            sessionId: "sess-glance-1",
            cwd: "/Users/dev/glance",
            projectName: "glance"
        )
        store.syncNativeAxInteractions([axReq])

        XCTAssertEqual(store.selectedWorkspaceId, "ws-glance", "后台工作区弹出原生 AX 授权卡时应临时聚焦到工作区 B")
        XCTAssertTrue(store.isExpanded)

        store.respondToNativeAxInteraction(requestId: axReq.requestId, choice: .allowOnce)

        XCTAssertTrue(store.pendingInteractions.isEmpty)
        XCTAssertEqual(store.selectedWorkspaceId, "ws-agentbuild", "点击允许本次清空交互后应自动恢复到原工作区 A")
        XCTAssertFalse(store.isExpanded)
    }

    func testNativeAxInteractionDefersWorkspaceRestoreWhileVisualExpandedCollapses() throws {
        let store = makeStore()
        let wsA = try makeWorkspace(id: "ws-agentbuild", name: "agentBuild", cwd: "/Users/dev/agentBuild")
        let wsB = try makeWorkspace(id: "ws-glance", name: "glance", cwd: "/Users/dev/glance")
        store.applySnapshot(sessions: [], workspaces: [wsA, wsB])
        store.selectWorkspace("ws-agentbuild")

        let axReq = makeNativeAxRequest(
            id: "\(PulseStore.nativeAxRequestPrefix)call:test-restore-defer-1",
            sessionId: "sess-glance-1",
            cwd: "/Users/dev/glance",
            projectName: "glance"
        )
        store.syncNativeAxInteractions([axReq])
        // 模拟 NotchPanelController 已把抽屉渲染到视觉展开态
        store.visualExpanded = true

        XCTAssertEqual(store.selectedWorkspaceId, "ws-glance")
        XCTAssertTrue(store.isExpanded)

        // 点击允许触发自动收起：收起动画首帧不得立即卸载重建原工作区子树
        store.respondToNativeAxInteraction(requestId: axReq.requestId, choice: .allowOnce)
        XCTAssertTrue(store.pendingInteractions.isEmpty)
        XCTAssertFalse(store.isExpanded)
        XCTAssertEqual(store.selectedWorkspaceId, "ws-glance", "视觉展开态触发收起时应延后恢复原工作区，避免首帧子树重建卡顿")

        // 模拟收起动画落稳后控制器回调
        store.visualExpanded = false
        store.completePendingWorkspaceRestoreAfterCollapseIfNeeded()
        XCTAssertEqual(store.selectedWorkspaceId, "ws-agentbuild", "收起动画落稳后应静默恢复回原工作区 A")
    }

    func testNativeAxInteractionOpenPanelKeepsTargetWorkspace() throws {
        let store = makeStore()
        let wsA = try makeWorkspace(id: "ws-agentbuild", name: "agentBuild", cwd: "/Users/dev/agentBuild")
        let wsB = try makeWorkspace(id: "ws-glance", name: "glance", cwd: "/Users/dev/glance")
        store.applySnapshot(sessions: [], workspaces: [wsA, wsB])
        store.selectWorkspace("ws-agentbuild")

        let axReq = makeNativeAxRequest(
            id: "\(PulseStore.nativeAxRequestPrefix)call:test-open-panel",
            sessionId: "sess-glance-2",
            cwd: "/Users/dev/glance",
            projectName: "glance"
        )
        store.syncNativeAxInteractions([axReq])
        XCTAssertEqual(store.selectedWorkspaceId, "ws-glance")

        store.respondToNativeAxInteraction(requestId: axReq.requestId, choice: .openPanel)

        XCTAssertTrue(store.pendingInteractions.isEmpty)
        XCTAssertEqual(store.selectedWorkspaceId, "ws-glance", "点击去原窗口后应保持在工作区 B，不回退到 A")
    }

    func testManualWorkspaceSwitchDuringInteractionOverridesAutoRestore() throws {
        let store = makeStore()
        let wsA = try makeWorkspace(id: "ws-agentbuild", name: "agentBuild", cwd: "/Users/dev/agentBuild")
        let wsB = try makeWorkspace(id: "ws-glance", name: "glance", cwd: "/Users/dev/glance")
        let wsC = try makeWorkspace(id: "ws-other", name: "other", cwd: "/Users/dev/other")
        store.applySnapshot(sessions: [], workspaces: [wsA, wsB, wsC])
        store.selectWorkspace("ws-agentbuild")

        let axReq = makeNativeAxRequest(
            id: "\(PulseStore.nativeAxRequestPrefix)call:test-manual-override",
            sessionId: "sess-glance-3",
            cwd: "/Users/dev/glance",
            projectName: "glance"
        )
        store.syncNativeAxInteractions([axReq])
        XCTAssertEqual(store.selectedWorkspaceId, "ws-glance")

        store.selectWorkspace("ws-other")
        XCTAssertEqual(store.selectedWorkspaceId, "ws-other")

        store.respondToNativeAxInteraction(requestId: axReq.requestId, choice: .allowOnce)

        XCTAssertTrue(store.pendingInteractions.isEmpty)
        XCTAssertEqual(store.selectedWorkspaceId, "ws-other", "用户手动切换过工作区 Tab 后，交互清空应保留用户的手动选择")
    }

    // MARK: - Completion Peek Tests

    private func makeWorkspaceWithWave(
        id: String,
        name: String,
        cwd: String,
        isBusy: Bool,
        waveId: String,
        waveRunning: Bool,
        actionCount: Int = 3,
        endedAt: Double? = nil,
        touchedFiles: [String] = []
    ) throws -> WorkspaceSummary {
        let endedAtPart = endedAt.map { ", \"endedAt\": \($0)" } ?? ""
        let filesJson = touchedFiles.map { encodeJsonString($0) }.joined(separator: ", ")
        let json = """
        {
          "id": \(encodeJsonString(id)),
          "projectName": \(encodeJsonString(name)),
          "cwd": \(encodeJsonString(cwd)),
          "agentTypes": ["antigravity", "pi"],
          "primarySessionId": \(encodeJsonString("sess-\(id)")),
          "isBusy": \(isBusy ? "true" : "false"),
          "activeWorkerCount": \(isBusy ? 1 : 0),
          "totalSessionCount": 1,
          "health": "healthy",
          "lastActivityAt": 1759260120000,
          "headline": \(encodeJsonString(isBusy ? "running" : "done")),
          "waves": [
            {
              "id": \(encodeJsonString(waveId)),
              "primarySessionId": \(encodeJsonString("sess-\(id)")),
              "agentTypes": ["antigravity"],
              "isRunning": \(waveRunning ? "true" : "false"),
              "startedAt": 1759260100000\(endedAtPart),
              "actionCount": \(actionCount),
              "touchedFiles": [\(filesJson)],
              "workers": []
            }
          ]
        }
        """
        return try JSONDecoder().decode(WorkspaceSummary.self, from: Data(json.utf8))
    }

    func testCompletionPeekDoesNotTriggerOnInitialSeedSnapshot() throws {
        let store = makeStore()
        let runningAlpha = try makeWorkspaceWithWave(
            id: "ws-alpha",
            name: "alpha",
            cwd: "/Users/dev/alpha",
            isBusy: true,
            waveId: "ws-alpha:latest",
            waveRunning: true
        )
        let doneGamma = try makeWorkspaceWithWave(
            id: "ws-gamma",
            name: "gamma",
            cwd: "/Users/dev/gamma",
            isBusy: false,
            waveId: "ws-gamma:turn-1",
            waveRunning: false,
            endedAt: 1_759_260_115_000
        )

        store.applySnapshot(sessions: [], workspaces: [runningAlpha, doneGamma])
        XCTAssertNil(store.completionPeek, "首帧快照只建立基线，绝不触发完成微展提示")
    }

    func testCompletionPeekTriggersOnParallelTaskFinishAndMergesSubsequentFinish() throws {
        let store = makeStore()
        defer { store.dismissCompletionPeek() }

        let runningAlpha = try makeWorkspaceWithWave(
            id: "ws-alpha",
            name: "alpha",
            cwd: "/Users/dev/alpha",
            isBusy: true,
            waveId: "ws-alpha:latest",
            waveRunning: true
        )
        let runningBeta = try makeWorkspaceWithWave(
            id: "ws-beta",
            name: "beta",
            cwd: "/Users/dev/beta",
            isBusy: true,
            waveId: "ws-beta:latest",
            waveRunning: true
        )
        store.applySnapshot(sessions: [], workspaces: [runningAlpha, runningBeta])
        XCTAssertNil(store.completionPeek)

        // alpha 完成，beta 仍在跑
        let doneAlpha = try makeWorkspaceWithWave(
            id: "ws-alpha",
            name: "alpha",
            cwd: "/Users/dev/alpha",
            isBusy: false,
            waveId: "ws-alpha:turn-1",
            waveRunning: false,
            actionCount: 4,
            endedAt: 1_759_260_130_000,
            touchedFiles: ["/Users/dev/alpha/Main.swift"]
        )
        store.applySnapshot(sessions: [], workspaces: [doneAlpha, runningBeta])

        let firstPeek = try XCTUnwrap(store.completionPeek)
        XCTAssertEqual(firstPeek.title, "alpha")
        XCTAssertEqual(firstPeek.workspaceId, "ws-alpha")
        XCTAssertEqual(firstPeek.remainingBusyCount, 1)
        XCTAssertEqual(firstPeek.completedCount, 1)
        XCTAssertEqual(firstPeek.tone, .success)

        // 1.85s 悬停期内 beta 也完成 -> 合并计入 completedCount == 2，remainingBusyCount == 0
        let doneBeta = try makeWorkspaceWithWave(
            id: "ws-beta",
            name: "beta",
            cwd: "/Users/dev/beta",
            isBusy: false,
            waveId: "ws-beta:turn-1",
            waveRunning: false,
            actionCount: 2,
            endedAt: 1_759_260_131_000
        )
        store.applySnapshot(sessions: [], workspaces: [doneAlpha, doneBeta])

        let mergedPeek = try XCTUnwrap(store.completionPeek)
        XCTAssertEqual(mergedPeek.title, "beta")
        XCTAssertEqual(mergedPeek.completedCount, 2)
        XCTAssertEqual(mergedPeek.remainingBusyCount, 0)
        XCTAssertEqual(mergedPeek.subtitle, "等 2 个任务已完成")

        store.activateCompletionPeek()
        XCTAssertTrue(store.isExpanded)
        XCTAssertNil(store.completionPeek)
        XCTAssertEqual(store.selectedWorkspaceId, "ws-beta")
    }

    func testCompletionPeekDoesNotFalseTriggerWhenRunningWaveIdChanges() throws {
        let store = makeStore()
        let latestAlpha = try makeWorkspaceWithWave(
            id: "ws-alpha",
            name: "alpha",
            cwd: "/Users/dev/alpha",
            isBusy: true,
            waveId: "ws-alpha:latest",
            waveRunning: true
        )
        store.applySnapshot(sessions: [], workspaces: [latestAlpha])

        let turnAlpha = try makeWorkspaceWithWave(
            id: "ws-alpha",
            name: "alpha",
            cwd: "/Users/dev/alpha",
            isBusy: true,
            waveId: "ws-alpha:turn-1",
            waveRunning: true
        )
        store.applySnapshot(sessions: [], workspaces: [turnAlpha])

        XCTAssertNil(store.completionPeek, "运行中波次仅切换 wave.id 时绝不误触发完成提示")
    }

    func testCompletionPeekSuppressedWhenExpanded() throws {
        let store = makeStore()
        let runningAlpha = try makeWorkspaceWithWave(
            id: "ws-alpha",
            name: "alpha",
            cwd: "/Users/dev/alpha",
            isBusy: true,
            waveId: "ws-alpha:latest",
            waveRunning: true
        )
        store.applySnapshot(sessions: [], workspaces: [runningAlpha])
        store.setExpanded(true)
        XCTAssertTrue(store.isExpanded)

        let doneAlpha = try makeWorkspaceWithWave(
            id: "ws-alpha",
            name: "alpha",
            cwd: "/Users/dev/alpha",
            isBusy: false,
            waveId: "ws-alpha:turn-1",
            waveRunning: false,
            endedAt: 1_759_260_140_000
        )
        store.applySnapshot(sessions: [], workspaces: [doneAlpha])

        XCTAssertNil(store.completionPeek, "展开态下任务完成不触发微展提示")
    }

    func testCompletionPeekTracksMulticaSubIssueAndSetsPendingFocusOnActivate() throws {
        let store = makeStore()
        defer { store.dismissCompletionPeek() }

        let runningMulticaJson = """
        {
          "id": "ws-multica",
          "projectName": "multica-proj",
          "cwd": "/Users/dev/multica-proj",
          "agentTypes": ["antigravity"],
          "primarySessionId": "sess-multica",
          "isBusy": true,
          "activeWorkerCount": 2,
          "totalSessionCount": 2,
          "health": "healthy",
          "lastActivityAt": 1759260120000,
          "headline": "running",
          "ownership": "mine",
          "multicaRequirement": {
            "issueId": "issue-root",
            "identifier": "TRA-1600",
            "title": "主需求",
            "issueTree": [
              { "id": "issue-1", "identifier": "TRA-1669", "title": "完成灵动岛轻量微展提示功能", "isCompleted": false, "isInProgress": true },
              { "id": "issue-2", "identifier": "TRA-1670", "title": "验证动画稳定性", "isCompleted": false, "isInProgress": true }
            ]
          },
          "waves": [
            {
              "id": "wave-1",
              "primarySessionId": "sess-m1",
              "agentTypes": ["antigravity"],
              "isRunning": true,
              "startedAt": 1759260100000,
              "actionCount": 2,
              "touchedFiles": [],
              "workers": [],
              "multicaIssue": { "issueId": "issue-1", "identifier": "TRA-1669", "title": "完成灵动岛轻量微展提示功能" }
            },
            {
              "id": "wave-2",
              "primarySessionId": "sess-m2",
              "agentTypes": ["antigravity"],
              "isRunning": true,
              "startedAt": 1759260105000,
              "actionCount": 1,
              "touchedFiles": [],
              "workers": [],
              "multicaIssue": { "issueId": "issue-2", "identifier": "TRA-1670", "title": "验证动画稳定性" }
            }
          ]
        }
        """
        let runningMultica = try JSONDecoder().decode(WorkspaceSummary.self, from: Data(runningMulticaJson.utf8))
        store.applySnapshot(sessions: [], workspaces: [runningMultica])
        XCTAssertNil(store.completionPeek)

        let partialDoneJson = """
        {
          "id": "ws-multica",
          "projectName": "multica-proj",
          "cwd": "/Users/dev/multica-proj",
          "agentTypes": ["antigravity"],
          "primarySessionId": "sess-multica",
          "isBusy": true,
          "activeWorkerCount": 1,
          "totalSessionCount": 2,
          "health": "healthy",
          "lastActivityAt": 1759260125000,
          "headline": "running",
          "ownership": "mine",
          "multicaRequirement": {
            "issueId": "issue-root",
            "identifier": "TRA-1600",
            "title": "主需求",
            "issueTree": [
              { "id": "issue-1", "identifier": "TRA-1669", "title": "完成灵动岛轻量微展提示功能", "isCompleted": true, "isInProgress": false },
              { "id": "issue-2", "identifier": "TRA-1670", "title": "验证动画稳定性", "isCompleted": false, "isInProgress": true }
            ]
          },
          "waves": [
            {
              "id": "wave-1",
              "primarySessionId": "sess-m1",
              "agentTypes": ["antigravity"],
              "isRunning": false,
              "startedAt": 1759260100000,
              "endedAt": 1759260125000,
              "actionCount": 5,
              "touchedFiles": ["/Users/dev/multica-proj/A.swift"],
              "workers": [],
              "multicaIssue": { "issueId": "issue-1", "identifier": "TRA-1669", "title": "完成灵动岛轻量微展提示功能" }
            },
            {
              "id": "wave-2",
              "primarySessionId": "sess-m2",
              "agentTypes": ["antigravity"],
              "isRunning": true,
              "startedAt": 1759260105000,
              "actionCount": 1,
              "touchedFiles": [],
              "workers": [],
              "multicaIssue": { "issueId": "issue-2", "identifier": "TRA-1670", "title": "验证动画稳定性" }
            }
          ]
        }
        """
        let partialDone = try JSONDecoder().decode(WorkspaceSummary.self, from: Data(partialDoneJson.utf8))
        store.applySnapshot(sessions: [], workspaces: [partialDone])

        let peek = try XCTUnwrap(store.completionPeek)
        XCTAssertEqual(peek.title, "TRA-1669 · 完成灵动岛轻量微展提示功…")
        XCTAssertEqual(peek.externalTaskId, "issue-1")
        XCTAssertEqual(peek.remainingBusyCount, 1)
        XCTAssertEqual(peek.tone, .success)

        store.activateCompletionPeek()
        XCTAssertTrue(store.isExpanded)
        XCTAssertEqual(store.selectedWorkspaceId, "ws-multica")
        XCTAssertEqual(store.pendingExternalTaskFocusId, "issue-1")
        XCTAssertNil(store.completionPeek)
    }

    func testPeekGeometryKeepsShadowMarginAndExcludesItFromHitRect() {
        let metrics = NotchMetrics(
            screenFrame: CGRect(x: 0, y: 0, width: 1512, height: 982),
            hasNotch: true,
            notchWidth: 180,
            notchHeight: 34,
            collapsedSize: CGSize(width: 288, height: 34),
            expandedSize: NotchGeometry.expandedSize
        )
        let peekSize = NotchGeometry.peekSize(for: metrics)
        XCTAssertEqual(peekSize.width, 388)
        XCTAssertEqual(peekSize.height, 82)

        let panelFrame = NotchGeometry.peekPanelFrame(for: metrics)
        XCTAssertEqual(panelFrame.width, peekSize.width + NotchGeometry.shadowMargin * 2)
        XCTAssertEqual(panelFrame.height, peekSize.height + NotchGeometry.shadowMargin)
        XCTAssertEqual(panelFrame.maxY, metrics.screenFrame.maxY)

        let hitRect = NotchGeometry.peekHitRect(for: metrics)
        XCTAssertEqual(hitRect.width, peekSize.width)
        XCTAssertEqual(hitRect.height, peekSize.height + 4)
        XCTAssertEqual(hitRect.minY, metrics.screenFrame.maxY - peekSize.height)
    }

    // MARK: - Preferences persistence & runtime linkage

    func testPreferencesPersistAndRestoreAcrossStoreInstances() {
        let defaults = makeIsolatedDefaults()
        let store = makeStore(userDefaults: defaults)

        XCTAssertEqual(store.screenPlacementMode, .followMouse)
        XCTAssertTrue(store.hoverToExpandEnabled)
        XCTAssertEqual(store.hoverExpandDelayPreset, .standard)
        XCTAssertFalse(store.isPinned)
        XCTAssertTrue(store.autoExpandOnApproval)
        XCTAssertTrue(store.completionPeekEnabled)
        XCTAssertTrue(store.hygieneOverloadPeekEnabled)
        XCTAssertEqual(store.completionPeekDurationPreset, .standard)
        XCTAssertTrue(store.alertBannerEnabled)
        XCTAssertEqual(store.alertBannerDurationPreset, .standard)
        XCTAssertTrue(store.restorePanelAfterBackgroundApproval)
        XCTAssertTrue(store.autoRetryEnabled)
        XCTAssertEqual(store.autoRetryLimitPreset, .three)

        var placementCallbackCount = 0
        store.onScreenPlacementChanged = {
            placementCallbackCount += 1
        }

        store.setScreenPlacementMode(.builtInNotch)
        store.setHoverToExpandEnabled(false)
        store.setHoverExpandDelayPreset(.relaxed)
        store.setPinned(true, showFeedbackToast: false)
        XCTAssertNil(store.toastMessage, "showFeedbackToast: false 时不应弹出 Toast")
        store.setAutoExpandOnApproval(false)
        store.setCompletionPeekEnabled(false)
        store.setCompletionPeekDurationPreset(.lingering)
        store.setAlertBannerEnabled(false)
        store.setAlertBannerDurationPreset(.long)
        store.setRestorePanelAfterBackgroundApproval(false)
        store.setAutoRetryEnabled(false, showFeedbackToast: false)
        XCTAssertNil(store.toastMessage, "showFeedbackToast: false 时不应弹出 Toast")
        store.setAutoRetryLimitPreset(.five)

        XCTAssertEqual(placementCallbackCount, 1)
        XCTAssertEqual(defaults.string(forKey: VigilPreferenceKeys.screenPlacement), ScreenPlacementMode.builtInNotch.rawValue)
        XCTAssertEqual(defaults.object(forKey: VigilPreferenceKeys.hoverToExpandEnabled) as? Bool, false)
        XCTAssertEqual(defaults.string(forKey: VigilPreferenceKeys.hoverExpandDelayPreset), HoverDelayPreset.relaxed.rawValue)
        XCTAssertEqual(defaults.object(forKey: VigilPreferenceKeys.isPinned) as? Bool, true)
        XCTAssertEqual(defaults.object(forKey: VigilPreferenceKeys.autoExpandOnApproval) as? Bool, false)
        XCTAssertEqual(defaults.object(forKey: VigilPreferenceKeys.completionPeekEnabled) as? Bool, false)
        XCTAssertEqual(defaults.string(forKey: VigilPreferenceKeys.completionPeekDurationPreset), PeekDurationPreset.lingering.rawValue)
        XCTAssertEqual(defaults.object(forKey: VigilPreferenceKeys.alertBannerEnabled) as? Bool, false)
        XCTAssertEqual(defaults.string(forKey: VigilPreferenceKeys.alertBannerDurationPreset), AlertDurationPreset.long.rawValue)
        XCTAssertEqual(defaults.object(forKey: VigilPreferenceKeys.restorePanelAfterBackgroundApproval) as? Bool, false)
        XCTAssertEqual(defaults.object(forKey: VigilPreferenceKeys.autoRetryEnabled) as? Bool, false)
        XCTAssertEqual(defaults.object(forKey: VigilPreferenceKeys.autoRetryLimitPreset) as? Int, AutoRetryLimitPreset.five.rawValue)

        let restored = makeStore(userDefaults: defaults)
        XCTAssertEqual(restored.screenPlacementMode, .builtInNotch)
        XCTAssertFalse(restored.hoverToExpandEnabled)
        XCTAssertEqual(restored.hoverExpandDelayPreset, .relaxed)
        XCTAssertTrue(restored.isPinned)
        XCTAssertFalse(restored.autoExpandOnApproval)
        XCTAssertFalse(restored.completionPeekEnabled)
        XCTAssertEqual(restored.completionPeekDurationPreset, .lingering)
        XCTAssertFalse(restored.alertBannerEnabled)
        XCTAssertEqual(restored.alertBannerDurationPreset, .long)
        XCTAssertFalse(restored.restorePanelAfterBackgroundApproval)
        XCTAssertFalse(restored.autoRetryEnabled)
        XCTAssertEqual(restored.autoRetryLimitPreset, .five)
    }

    func testAutoExpandOnApprovalDisabledShowsBannerWithoutOpeningDrawer() throws {
        let store = makeStore()
        let ws = try makeWorkspace(id: "ws-a", name: "projectA", cwd: "/Users/dev/projectA")
        store.applySnapshot(sessions: [], workspaces: [ws])
        store.setAutoExpandOnApproval(false)

        let req = makeRequest(id: "req-quiet-1", kind: .permission, cwd: "/Users/dev/projectA", projectName: "projectA")
        store.enqueueInteraction(req)

        XCTAssertFalse(store.isExpanded, "关闭自动展开后，收到新交互不应弹开完整抽屉")
        XCTAssertEqual(store.pendingInteractions.count, 1)
        let banner = try XCTUnwrap(store.transientAlertBanner)
        XCTAssertTrue(banner.isInteraction)
        XCTAssertEqual(banner.requestId, "req-quiet-1")

        // 即使关闭普通告警冒泡，交互确认冒泡仍应保留。
        store.setAlertBannerEnabled(false)
        XCTAssertEqual(store.transientAlertBanner?.requestId, "req-quiet-1")

        // 同一请求在 snapshot 中重发也不应自动展开。
        store.applySnapshot(sessions: [], workspaces: [ws], pendingInteractions: [req])
        XCTAssertFalse(store.isExpanded)

        // 原生 waiting_user 同样不自动弹开抽屉。
        let waitingSession = try makeAntigravitySession(
            sessionId: "agy-wait-quiet",
            liveState: .waitingUser,
            toolName: "ask_user_question",
            waitingPrompt: "等待你回答问题"
        )
        store.applySnapshot(sessions: [waitingSession], workspaces: [ws], pendingInteractions: [req])
        XCTAssertFalse(store.isExpanded)
    }

    func testMandatoryVigilPolicyGateForceExpandsAndNeverAutoDismisses() throws {
        let store = makeStore()
        store.externalURLOpener = { _ in true }
        let ws = try makeWorkspace(id: "ws-a", name: "projectA", cwd: "/Users/dev/projectA")
        store.applySnapshot(sessions: [], workspaces: [ws])
        // 即便关闭常规审批自动展开，Vigil 内置门禁（无宿主原生弹窗）仍必须强制展开
        store.setAutoExpandOnApproval(false)

        var attentionRequestedCount = 0
        store.onMandatoryApprovalAttentionRequested = {
            attentionRequestedCount += 1
        }

        let gitPushGate = InteractionRequest(
            requestId: "req-git-push-gate-1",
            kind: .permission,
            agentType: "pi",
            sessionId: "sess-push-1",
            cwd: "/Users/dev/projectA",
            projectName: "projectA",
            toolName: "bash",
            createdAt: Date().timeIntervalSince1970 * 1000,
            expiresAt: 0,
            command: "git push origin main",
            reason: "后台任务准备推送代码到远程",
            origin: .vigilPolicyHook,
            transport: .protocolHook,
            presentationMode: .policyGate,
            policyRuleLabel: "无窗防乱推护栏"
        )
        XCTAssertTrue(gitPushGate.requiresMandatoryConfirmation)

        store.enqueueInteraction(gitPushGate)
        XCTAssertTrue(store.isExpanded, "Vigil 内置门禁审批（git push）无宿主原生弹窗，必须强制展开")
        XCTAssertTrue(store.hasMandatoryPendingInteraction)
        XCTAssertEqual(attentionRequestedCount, 1)

        // 顺手打开外链、开启免打扰、确认完成卡片均不能把强制门禁弹窗收起
        store.openExternalURL("https://example.com/issue/1")
        XCTAssertTrue(store.isExpanded, "存在强制门禁审批时打开外链不应自动收起弹窗")

        store.setDoNotDisturbEnabled(true)
        XCTAssertTrue(store.isExpanded, "存在强制门禁审批时切免打扰不应自动收起弹窗")
        store.setDoNotDisturbEnabled(false)

        store.acknowledgeCompletedWave()
        XCTAssertTrue(store.isExpanded, "存在强制门禁审批时确认完成卡片不应自动收起弹窗")

        // 用户仍可主动手动折叠，折叠后顶部必须挂出 isCritical 常驻关键提醒
        store.toggleExpanded()
        XCTAssertFalse(store.isExpanded)
        let banner = try XCTUnwrap(store.transientAlertBanner)
        XCTAssertTrue(banner.isInteraction)
        XCTAssertTrue(banner.isCritical)
        XCTAssertEqual(banner.message, "🔒 需确认 · 无窗防乱推护栏")

        // 用户最终审批通过后，恢复正常自动收起状态
        store.removeInteraction(gitPushGate.requestId)
        XCTAssertFalse(store.hasMandatoryPendingInteraction)
        XCTAssertNil(store.transientAlertBanner)
    }

    func testCompletionPeekDisabledSuppressesAutoPeekAndPreviewStillWorks() throws {
        let store = makeStore()
        defer { store.dismissCompletionPeek() }

        let runningAlpha = try makeWorkspaceWithWave(
            id: "ws-alpha",
            name: "alpha",
            cwd: "/Users/dev/alpha",
            isBusy: true,
            waveId: "ws-alpha:latest",
            waveRunning: true
        )
        let runningBeta = try makeWorkspaceWithWave(
            id: "ws-beta",
            name: "beta",
            cwd: "/Users/dev/beta",
            isBusy: true,
            waveId: "ws-beta:latest",
            waveRunning: true
        )
        store.applySnapshot(sessions: [], workspaces: [runningAlpha, runningBeta])

        store.setCompletionPeekEnabled(false)
        let doneAlpha = try makeWorkspaceWithWave(
            id: "ws-alpha",
            name: "alpha",
            cwd: "/Users/dev/alpha",
            isBusy: false,
            waveId: "ws-alpha:turn-1",
            waveRunning: false,
            actionCount: 3,
            endedAt: 1_759_260_130_000,
            touchedFiles: ["/Users/dev/alpha/Main.swift"]
        )
        store.applySnapshot(sessions: [], workspaces: [doneAlpha, runningBeta])
        XCTAssertNil(store.completionPeek, "关闭完成微展后，任务完成不应触发微展")

        // 重新开启后，先前已完成的任务不得因基线缺失而重放。
        store.setCompletionPeekEnabled(true)
        store.applySnapshot(sessions: [], workspaces: [doneAlpha, runningBeta])
        XCTAssertNil(store.completionPeek)

        // 展开且未钉住时点击预览微展：先收起抽屉再展示微展预览。
        store.setExpanded(true)
        store.selectWorkspace("ws-alpha")
        XCTAssertTrue(store.isExpanded)

        store.triggerCompletionPeekPreview()
        XCTAssertFalse(store.isExpanded)
        let preview = try XCTUnwrap(store.completionPeek)
        XCTAssertEqual(preview.title, "alpha")
        XCTAssertEqual(preview.subtitle, "改 3 文件 +84 -19 · 校验通过")
        XCTAssertTrue(preview.hasCodeChanges)
        XCTAssertEqual(preview.completedCount, 1)
        XCTAssertEqual(preview.remainingBusyCount, 1)
        XCTAssertEqual(preview.tone, .success)

        // 再次关闭开关时应立即收起正在展示的微展。
        store.setCompletionPeekEnabled(false)
        XCTAssertNil(store.completionPeek)
    }

    func testResetPreferencesToDefaultsRestoresAllValuesAndNotifies() {
        let defaults = makeIsolatedDefaults()
        let store = makeStore(userDefaults: defaults)

        store.setScreenPlacementMode(.primaryDisplay)
        store.setHoverToExpandEnabled(false)
        store.setHoverExpandDelayPreset(.fast)
        store.setPinned(true, showFeedbackToast: false)
        store.setAutoExpandOnApproval(false)
        store.setCompletionPeekEnabled(false)
        store.setHygieneOverloadPeekEnabled(false)
        store.setCompletionPeekDurationPreset(.brief)
        store.setAlertBannerEnabled(false)
        store.setAlertBannerDurationPreset(.short)
        store.setRestorePanelAfterBackgroundApproval(false)
        store.setAutoRetryEnabled(false, showFeedbackToast: false)
        store.setAutoRetryLimitPreset(.one)
        store.setForegroundDeferralMode(.off)

        var placementCallbackCount = 0
        store.onScreenPlacementChanged = {
            placementCallbackCount += 1
        }

        store.resetPreferencesToDefaults()

        XCTAssertEqual(placementCallbackCount, 1)
        XCTAssertEqual(store.screenPlacementMode, .followMouse)
        XCTAssertTrue(store.hoverToExpandEnabled)
        XCTAssertEqual(store.hoverExpandDelayPreset, .standard)
        XCTAssertFalse(store.isPinned)
        XCTAssertTrue(store.autoExpandOnApproval)
        XCTAssertTrue(store.completionPeekEnabled)
        XCTAssertTrue(store.hygieneOverloadPeekEnabled)
        XCTAssertEqual(store.completionPeekDurationPreset, .standard)
        XCTAssertTrue(store.alertBannerEnabled)
        XCTAssertEqual(store.alertBannerDurationPreset, .standard)
        XCTAssertTrue(store.restorePanelAfterBackgroundApproval)
        XCTAssertTrue(store.autoRetryEnabled)
        XCTAssertEqual(store.autoRetryLimitPreset, .three)
        XCTAssertEqual(store.foregroundDeferralMode, .all)

        let reloaded = makeStore(userDefaults: defaults)
        XCTAssertEqual(reloaded.screenPlacementMode, .followMouse)
        XCTAssertTrue(reloaded.hoverToExpandEnabled)
        XCTAssertEqual(reloaded.hoverExpandDelayPreset, .standard)
        XCTAssertFalse(reloaded.isPinned)
        XCTAssertTrue(reloaded.autoExpandOnApproval)
        XCTAssertTrue(reloaded.completionPeekEnabled)
        XCTAssertTrue(reloaded.hygieneOverloadPeekEnabled)
        XCTAssertEqual(reloaded.completionPeekDurationPreset, .standard)
        XCTAssertTrue(reloaded.alertBannerEnabled)
        XCTAssertEqual(reloaded.alertBannerDurationPreset, .standard)
        XCTAssertTrue(reloaded.restorePanelAfterBackgroundApproval)
        XCTAssertTrue(reloaded.autoRetryEnabled)
        XCTAssertEqual(reloaded.autoRetryLimitPreset, .three)
        XCTAssertEqual(reloaded.foregroundDeferralMode, .all)
    }

    func testSettingsViewRendersAllTabsCleanly() throws {
        let store = makeStore()
        let monitor = AccessibilityTrustMonitor()
        let loginModel = LoginItemStatusModel()

        let outputDirPath = ProcessInfo.processInfo.environment["VIGIL_SNAPSHOT_DIR"]?
            .trimmingCharacters(in: .whitespacesAndNewlines)
        let outputDirURL: URL? = if let outputDirPath, !outputDirPath.isEmpty {
            URL(fileURLWithPath: outputDirPath, isDirectory: true)
        } else {
            nil
        }

        if let outputDirURL {
            try FileManager.default.createDirectory(at: outputDirURL, withIntermediateDirectories: true)
        }

        for tab in SettingsTab.allCases {
            let view = SettingsView(
                store: store,
                accessibilityMonitor: monitor,
                loginItemModel: loginModel,
                initialTab: tab
            )
            .frame(width: 780, height: 640)
            .environment(\.colorScheme, .dark)
            .environment(\.vigilEmbedInScrollView, false)

            let renderer = ImageRenderer(content: view)
            renderer.scale = 2.0

            let cgImage = try XCTUnwrap(renderer.cgImage, "SettingsTab.\(tab.rawValue) 应能离屏渲染为 CGImage")
            XCTAssertEqual(cgImage.width, 780 * 2)
            XCTAssertEqual(cgImage.height, 640 * 2)

            if let outputDirURL {
                let rep = NSBitmapImageRep(cgImage: cgImage)
                let pngData = try XCTUnwrap(rep.representation(using: .png, properties: [:]))
                let fileURL = outputDirURL.appendingPathComponent("settings-\(tab.rawValue).png")
                try pngData.write(to: fileURL)
            }
        }
    }

    func testDataSourcesTabRendersPopulatedUsageAndFleetOverviewCleanly() throws {
        let store = makeStore()
        let nowMs = Date().timeIntervalSince1970 * 1000
        let populatedSources = [
            AgentSourceStatus(
                id: "claude-code",
                monitoringEnabled: true,
                detectedOnDisk: true,
                activeSessionCount: 1,
                hookSupported: true,
                hookInstalled: true,
                hookConfigPath: "~/.claude/settings.json",
                usage: AgentSourceUsage(
                    trackedSessions: 3,
                    totalTurns: 18,
                    totalActions: 72,
                    totalTokens: 1_850_000,
                    outputTokens: 96_000,
                    lastActivityAt: nowMs - 30_000,
                    latestModel: "claude-sonnet-4"
                )
            ),
            AgentSourceStatus(
                id: "codex",
                monitoringEnabled: true,
                detectedOnDisk: true,
                activeSessionCount: 0,
                hookSupported: true,
                hookInstalled: false,
                hookConfigPath: "~/.codex/hooks.json",
                usage: AgentSourceUsage(
                    trackedSessions: 2,
                    totalTurns: 9,
                    totalActions: 41,
                    totalTokens: 186_000,
                    outputTokens: 12_400,
                    lastActivityAt: nowMs - 420_000,
                    latestModel: "gpt-5-codex"
                )
            ),
            AgentSourceStatus(
                id: "workbuddy",
                monitoringEnabled: true,
                detectedOnDisk: true,
                activeSessionCount: 0,
                hookSupported: true,
                hookInstalled: false,
                hookConfigPath: "~/.workbuddy/settings.json"
            ),
            AgentSourceStatus(
                id: "antigravity",
                monitoringEnabled: true,
                detectedOnDisk: true,
                activeSessionCount: 2,
                hookSupported: true,
                hookInstalled: true,
                hookConfigPath: "~/.gemini/antigravity",
                usage: AgentSourceUsage(
                    trackedSessions: 4,
                    totalTurns: 28,
                    totalActions: 165,
                    totalTokens: 4_764_000,
                    outputTokens: 320_000,
                    lastActivityAt: nowMs - 5_000,
                    latestModel: "gemini-4-neon-high"
                )
            ),
            AgentSourceStatus(
                id: "pi",
                monitoringEnabled: false,
                detectedOnDisk: false,
                activeSessionCount: 0,
                hookSupported: true,
                hookInstalled: false,
                hookConfigPath: "~/.pi/agent/extensions"
            ),
        ]

        store.handle(.snapshot(
            sessions: [],
            workspaces: nil,
            llmUsage: nil,
            pendingInteractions: nil,
            notch: nil,
            agentSources: populatedSources,
            harnessWorkshop: nil,
            managedArtifacts: nil,
            approvalAudit: nil,
            ts: nowMs
        ))

        let view = SettingsView(
            store: store,
            accessibilityMonitor: AccessibilityTrustMonitor(),
            loginItemModel: LoginItemStatusModel(),
            initialTab: .toolsAndRuntime
        )
        .frame(width: 780, height: 820)
        .environment(\.colorScheme, .dark)
        .environment(\.vigilEmbedInScrollView, false)

        let renderer = ImageRenderer(content: view)
        renderer.scale = 2.0
        let cgImage = try XCTUnwrap(renderer.cgImage)
        XCTAssertEqual(cgImage.width, 780 * 2)
        XCTAssertEqual(cgImage.height, 820 * 2)

        // 验证任意偶数 / 多于 5 个数据源时，顶部全员总览条 + 下方 2 列等大网格均可稳定渲染
        let sixSources = populatedSources + [
            AgentSourceStatus(
                id: "custom-agent",
                monitoringEnabled: true,
                detectedOnDisk: true,
                activeSessionCount: 1,
                hookSupported: false,
                hookInstalled: false,
                hookConfigPath: nil
            )
        ]
        store.handle(.snapshot(
            sessions: [],
            workspaces: nil,
            llmUsage: nil,
            pendingInteractions: nil,
            notch: nil,
            agentSources: sixSources,
            harnessWorkshop: nil,
            managedArtifacts: nil,
            approvalAudit: nil,
            ts: nowMs
        ))
        let sixView = SettingsView(
            store: store,
            accessibilityMonitor: AccessibilityTrustMonitor(),
            loginItemModel: LoginItemStatusModel(),
            initialTab: .toolsAndRuntime
        )
        .frame(width: 780, height: 920)
        .environment(\.colorScheme, .dark)
        .environment(\.vigilEmbedInScrollView, false)

        let sixRenderer = ImageRenderer(content: sixView)
        sixRenderer.scale = 2.0
        let sixImage = try XCTUnwrap(sixRenderer.cgImage)
        XCTAssertEqual(sixImage.width, 780 * 2)
        XCTAssertEqual(sixImage.height, 920 * 2)
    }

    func testMulticaIssuePillStatusFusesLocalWavesAndRemoteStatus() throws {
        let runningNode = ExternalTaskNode(
            id: "issue-run",
            identifier: "VIG-11",
            title: "运行中子任务",
            status: "in_progress",
            statusCategory: "started"
        )
        let alertNode = ExternalTaskNode(
            id: "issue-alert",
            identifier: "VIG-12",
            title: "异常告警子任务",
            status: "in_progress",
            statusCategory: "started"
        )
        let waitingNode = ExternalTaskNode(
            id: "issue-wait",
            identifier: "VIG-13",
            title: "待确认子任务",
            status: "in_progress",
            statusCategory: "started"
        )
        let localDoneNode = ExternalTaskNode(
            id: "issue-local-done",
            identifier: "VIG-14",
            title: "本机跑完但远端未关单",
            status: "in_review",
            statusCategory: "started"
        )
        let completedNode = ExternalTaskNode(
            id: "issue-done",
            identifier: "VIG-15",
            title: "远端已关单",
            status: "done",
            statusCategory: "completed"
        )
        let pendingRemoteInProgressNode = ExternalTaskNode(
            id: "issue-pending",
            identifier: "VIG-16",
            title: "远端进行中但本机未执行",
            status: "in_progress",
            statusCategory: "started"
        )

        let wavesJson = """
        [
          {
            "id": "w-run",
            "mode": "single_turn",
            "isRunning": true,
            "startedAt": 1759260100000,
            "agentTypes": ["codex"],
            "primarySessionId": "s-1",
            "health": "healthy",
            "evidenceLevel": "static_only",
            "workers": [],
            "multicaIssue": { "issueId": "issue-run", "identifier": "VIG-11" }
          },
          {
            "id": "w-alert",
            "mode": "single_turn",
            "isRunning": true,
            "startedAt": 1759260101000,
            "agentTypes": ["codex"],
            "primarySessionId": "s-2",
            "health": "alert",
            "evidenceLevel": "static_only",
            "workers": [],
            "activeGuardrail": {
              "code": "error_loop",
              "severity": "red",
              "proactiveBanner": true,
              "reason": "连续失败 3 次",
              "steeringPrompt": "请检查错误日志"
            },
            "multicaIssue": { "issueId": "issue-alert", "identifier": "VIG-12" }
          },
          {
            "id": "w-wait",
            "mode": "single_turn",
            "isRunning": true,
            "startedAt": 1759260102000,
            "agentTypes": ["claude-code"],
            "primarySessionId": "s-3",
            "health": "healthy",
            "evidenceLevel": "static_only",
            "workers": [
              {
                "sessionId": "s-3",
                "agentType": "claude-code",
                "liveState": "waiting_user",
                "isRunning": true,
                "multicaIssue": { "issueId": "issue-wait", "identifier": "VIG-13" }
              }
            ]
          },
          {
            "id": "w-local-done",
            "mode": "single_turn",
            "isRunning": false,
            "startedAt": 1759260000000,
            "endedAt": 1759260050000,
            "agentTypes": ["pi"],
            "primarySessionId": "s-4",
            "health": "healthy",
            "evidenceLevel": "verified_pass",
            "workers": [],
            "multicaIssue": { "issueId": "issue-local-done", "identifier": "VIG-14" }
          }
        ]
        """
        let waves = try JSONDecoder().decode([WorkWave].self, from: Data(wavesJson.utf8))

        XCTAssertEqual(
            ExternalTaskWaveMatcher.status(for: runningNode, in: waves),
            .running(hasRedAlert: false, hasWaitingUser: false)
        )
        XCTAssertEqual(
            ExternalTaskWaveMatcher.status(for: alertNode, in: waves),
            .running(hasRedAlert: true, hasWaitingUser: false)
        )
        XCTAssertEqual(
            ExternalTaskWaveMatcher.status(for: waitingNode, in: waves),
            .running(hasRedAlert: false, hasWaitingUser: true)
        )
        XCTAssertEqual(
            ExternalTaskWaveMatcher.status(for: localDoneNode, in: waves),
            .localDone
        )
        XCTAssertEqual(
            ExternalTaskWaveMatcher.status(for: completedNode, in: waves),
            .completed
        )
        XCTAssertEqual(
            ExternalTaskWaveMatcher.status(for: pendingRemoteInProgressNode, in: waves),
            .pending
        )

        // 验证包含 Multica 需求条与混合状态子 Issue 的 ExpandedDrawerView 离屏渲染正常
        let multicaWorkspaceJson = """
        {
          "id": "ws-multica-render",
          "projectName": "agentBuild",
          "cwd": "/Users/dev/agentBuild",
          "agentTypes": ["codex"],
          "primarySessionId": "s-1",
          "isBusy": true,
          "activeWorkerCount": 3,
          "totalSessionCount": 4,
          "health": "healthy",
          "lastActivityAt": 1759260120000,
          "headline": "Multica 多子任务并行",
          "multicaRequirement": {
            "issueId": "root-1",
            "identifier": "VIG-10",
            "title": "主需求",
            "rootIssueId": "root-1",
            "rootIdentifier": "VIG-10",
            "rootTitle": "主需求",
            "issueTree": [
              { "id": "issue-run", "identifier": "VIG-11", "title": "运行中子任务", "status": "in_progress", "statusCategory": "started", "depth": 1 },
              { "id": "issue-local-done", "identifier": "VIG-14", "title": "本机跑完未关单", "status": "in_review", "statusCategory": "started", "depth": 1 },
              { "id": "issue-done", "identifier": "VIG-15", "title": "远端已关单", "status": "done", "statusCategory": "completed", "depth": 1 },
              { "id": "issue-pending", "identifier": "VIG-16", "title": "远端进行中未执行", "status": "in_progress", "statusCategory": "started", "depth": 1 }
            ]
          },
          "waves": \(wavesJson)
        }
        """
        let multicaWs = try JSONDecoder().decode(WorkspaceSummary.self, from: Data(multicaWorkspaceJson.utf8))
        let store = makeStore()
        store.applySnapshot(sessions: [], workspaces: [multicaWs])
        store.selectWorkspace("ws-multica-render")

        let drawer = ExpandedDrawerView(
            store: store,
            metrics: NotchMetrics(
                screenFrame: CGRect(x: 0, y: 0, width: 1512, height: 982),
                hasNotch: true,
                notchWidth: 210,
                notchHeight: 37,
                collapsedSize: CGSize(width: 340, height: 37),
                expandedSize: CGSize(width: 610, height: 420)
            ),
            onCollapse: {}
        )
        .frame(width: 610, height: 420)
        .environment(\.colorScheme, .dark)

        let renderer = ImageRenderer(content: drawer)
        renderer.scale = 2.0
        let cgImage = try XCTUnwrap(renderer.cgImage)
        XCTAssertEqual(cgImage.width, 610 * 2)
        XCTAssertEqual(cgImage.height, 420 * 2)
    }

    func testAgentSourcesSnapshotAndOptimisticReconciliation() throws {
        let store = makeStore()
        XCTAssertEqual(
            store.agentSources.map(\.id),
            ["claude-code", "codex", "workbuddy", "antigravity", "pi", "dsh", "copilot"]
        )

        let snapshotSources = [
            AgentSourceStatus(
                id: "claude-code",
                monitoringEnabled: true,
                detectedOnDisk: true,
                activeSessionCount: 1,
                hookSupported: true,
                hookInstalled: false,
                hookConfigPath: "~/.claude/settings.json"
            ),
            AgentSourceStatus(
                id: "codex",
                monitoringEnabled: true,
                detectedOnDisk: true,
                activeSessionCount: 0,
                hookSupported: true,
                hookInstalled: false,
                hookConfigPath: "~/.codex/hooks.json"
            ),
        ]

        store.handle(.snapshot(
            sessions: [],
            workspaces: nil,
            llmUsage: nil,
            pendingInteractions: nil,
            notch: nil,
            agentSources: snapshotSources,
            harnessWorkshop: nil,
            managedArtifacts: nil,
            approvalAudit: nil,
            ts: 1_759_260_700_000
        ))
        XCTAssertEqual(store.agentSources, snapshotSources)

        // 乐观切换监听开关
        store.setAgentSourceMonitoring(sourceId: "claude-code", enabled: false)
        XCTAssertEqual(store.agentSources.first(where: { $0.id == "claude-code" })?.monitoringEnabled, false)

        // Hook 挂载进入 in-flight 状态，且重复点击幂等拦截
        store.toggleAgentSourceHook(sourceId: "codex", install: true)
        XCTAssertTrue(store.inFlightSourceIds.contains("codex"))

        // 收到 daemon agent_sources_update 回执后自动对账并清除 in-flight
        let reconciledSources = [
            AgentSourceStatus(
                id: "claude-code",
                monitoringEnabled: false,
                detectedOnDisk: true,
                activeSessionCount: 1,
                hookSupported: true,
                hookInstalled: false,
                hookConfigPath: "~/.claude/settings.json"
            ),
            AgentSourceStatus(
                id: "codex",
                monitoringEnabled: true,
                detectedOnDisk: true,
                activeSessionCount: 0,
                hookSupported: true,
                hookInstalled: true,
                hookConfigPath: "~/.codex/hooks.json"
            ),
        ]
        let controlResult = SourceControlResult(
            sourceId: "codex",
            op: .installHook,
            ok: true,
            message: "已写入 ~/.codex/hooks.json"
        )
        store.handle(.agentSourcesUpdate(
            agentSources: reconciledSources,
            lastResult: controlResult,
            ts: 1_759_260_701_000
        ))

        XCTAssertEqual(store.agentSources, reconciledSources)
        XCTAssertFalse(store.inFlightSourceIds.contains("codex"))
        XCTAssertEqual(store.lastSourceControlResult, controlResult)
        XCTAssertEqual(store.toastMessage, "已写入 ~/.codex/hooks.json")
    }

    func testToggleAgentSourceHarnessPackInFlightIsolationAndReconciliation() throws {
        let store = makeStore()

        let defaultsById = Dictionary(uniqueKeysWithValues: PulseStore.defaultAgentSources.map { ($0.id, $0) })
        XCTAssertEqual(defaultsById["claude-code"]?.harnessPackSupported, true)
        XCTAssertEqual(defaultsById["claude-code"]?.harnessPackPath, "~/.claude/CLAUDE.md")
        XCTAssertEqual(defaultsById["codex"]?.harnessPackSupported, true)
        XCTAssertEqual(defaultsById["codex"]?.harnessPackPath, "~/.codex/AGENTS.md")
        XCTAssertEqual(defaultsById["workbuddy"]?.harnessPackSupported, true)
        XCTAssertEqual(defaultsById["workbuddy"]?.harnessPackPath, "~/.workbuddy/AGENTS.md")
        XCTAssertEqual(defaultsById["pi"]?.harnessPackSupported, true)
        XCTAssertEqual(defaultsById["pi"]?.harnessPackPath, "~/.pi/agent/AGENTS.md")
        XCTAssertEqual(defaultsById["antigravity"]?.harnessPackSupported, false)
        XCTAssertNil(defaultsById["antigravity"]?.harnessPackPath)

        // 点击效能增强进入独立 in-flight 状态，不阻塞同一 source 的 Hook 按钮
        store.toggleAgentSourceHarnessPack(sourceId: "codex", install: true)
        XCTAssertTrue(store.inFlightHarnessPackIds.contains("codex"))
        XCTAssertFalse(store.inFlightSourceIds.contains("codex"))

        // 此时仍可同时发起 Hook 挂载，两者互不干扰
        store.toggleAgentSourceHook(sourceId: "codex", install: true)
        XCTAssertTrue(store.inFlightSourceIds.contains("codex"))
        XCTAssertTrue(store.inFlightHarnessPackIds.contains("codex"))

        // 收到 install_harness_pack 回执后，仅清除 harnessPack in-flight，保留 hook in-flight
        let packUpdatedSources = [
            AgentSourceStatus(
                id: "codex",
                monitoringEnabled: true,
                detectedOnDisk: true,
                activeSessionCount: 0,
                hookSupported: true,
                hookInstalled: false,
                hookConfigPath: "~/.codex/hooks.json",
                harnessPackSupported: true,
                harnessPackInstalled: true,
                harnessPackPath: "~/.codex/AGENTS.md"
            ),
        ]
        let packResult = SourceControlResult(
            sourceId: "codex",
            op: .installHarnessPack,
            ok: true,
            message: "已写入 ~/.codex/AGENTS.md"
        )
        store.handle(.agentSourcesUpdate(
            agentSources: packUpdatedSources,
            lastResult: packResult,
            ts: 1_759_260_710_000
        ))

        XCTAssertEqual(store.agentSources, packUpdatedSources)
        XCTAssertFalse(store.inFlightHarnessPackIds.contains("codex"))
        XCTAssertTrue(store.inFlightSourceIds.contains("codex"))
        XCTAssertEqual(store.lastSourceControlResult, packResult)
        XCTAssertEqual(store.toastMessage, "已写入 ~/.codex/AGENTS.md")

        // 收到 install_hook 回执后清除 hook in-flight
        let hookResult = SourceControlResult(
            sourceId: "codex",
            op: .installHook,
            ok: true,
            message: "已写入 ~/.codex/hooks.json"
        )
        store.handle(.agentSourcesUpdate(
            agentSources: packUpdatedSources,
            lastResult: hookResult,
            ts: 1_759_260_711_000
        ))
        XCTAssertFalse(store.inFlightSourceIds.contains("codex"))
    }

    func testMountedCleanAntigravitySessionSuppressesHeuristicWaitingUserAndSynthesis() async throws {
        let store = makeStore()
        store.autoRetryEnabled = false
        defer {
            store.setConnectedRunningForTesting(false)
            store.stop()
        }

        let mountedSession = try makeAntigravitySession(
            sessionId: "agy-mounted-clean",
            liveState: .waitingUser,
            toolName: "run_command",
            toolSummary: "locate codeisland source",
            detail: "find . -name codeisland",
            callId: "call-mounted-clean"
        )
        let askSession = try makeAntigravitySession(
            sessionId: "agy-mounted-ask",
            liveState: .waitingUser,
            toolName: "ask_user_question",
            waitingPrompt: "等待你回答问题"
        )
        let workspaceJson = """
        {
          "id": "ws-agy-mounted",
          "projectName": "projectA",
          "cwd": "/Users/dev/projectA",
          "agentTypes": ["antigravity"],
          "primarySessionId": "agy-mounted-clean",
          "isBusy": true,
          "activeWorkerCount": 1,
          "totalSessionCount": 1,
          "health": "healthy",
          "lastActivityAt": 1759260120000,
          "headline": "running",
          "activeAlertBanner": "等待你确认操作",
          "waves": [
            {
              "id": "wave-mounted",
              "primarySessionId": "agy-mounted-clean",
              "agentTypes": ["antigravity"],
              "isRunning": true,
              "startedAt": 1759260100000,
              "activeAlertBanner": "等待你确认操作",
              "workers": [
                {
                  "sessionId": "agy-mounted-clean",
                  "agentType": "antigravity",
                  "role": "worker",
                  "roleTitle": "Agent",
                  "promptSnippet": "locate",
                  "liveState": "waiting_user",
                  "isRunning": true,
                  "health": "healthy",
                  "evidenceLevel": "static_only",
                  "startedAt": 1759260100000
                }
              ]
            }
          ]
        }
        """
        let workspace = try JSONDecoder().decode(WorkspaceSummary.self, from: Data(workspaceJson.utf8))

        store.setMockAntigravityScanObservationForTesting(
            mountedConversationIds: ["agy-mounted-clean", "agy-mounted-ask"],
            isTurboModeDetected: false
        )
        store.setConnectedRunningForTesting(true)
        store.applySnapshot(sessions: [mountedSession, askSession], workspaces: [workspace])
        store.triggerAntigravityScanNowForTesting()

        // 等待 AX bridge 扫描周期完成并同步 observation
        for _ in 0..<40 {
            if store.mountedCleanAntigravitySessionIds.contains("agy-mounted-clean") {
                break
            }
            try await Task.sleep(nanoseconds: 15_000_000)
        }

        XCTAssertTrue(store.mountedCleanAntigravitySessionIds.contains("agy-mounted-clean"))
        XCTAssertTrue(store.pendingInteractions.isEmpty, "前台已挂载且无 AX 弹窗时，绝不能后台合成假阳性确认卡")
        XCTAssertEqual(
            store.sessions.first(where: { $0.sessionId == "agy-mounted-clean" })?.liveState,
            .executingTool,
            "前台已挂载且无 pending interaction 时，启发式 waiting_user 应按 executingTool 展示"
        )
        XCTAssertEqual(
            store.sessions.first(where: { $0.sessionId == "agy-mounted-ask" })?.liveState,
            .waitingUser,
            "确定性问答（等待你回答问题）不应被抑制"
        )
        let displayedWave = try XCTUnwrap(store.workspaces.first?.waves.first)
        XCTAssertEqual(displayedWave.workers.first?.liveState, .executingTool)
        XCTAssertFalse(displayedWave.hasWaitingUser)
        XCTAssertNil(displayedWave.activeAlertBanner)
    }

    func testTurboModeUpdatesObservationAndSuppressesHeuristicSynthesis() async throws {
        XCTAssertFalse(AntigravityAXApprovalBridge.enableHeuristicBackgroundSynthesis)

        let store = makeStore()
        store.autoRetryEnabled = false
        defer {
            store.setConnectedRunningForTesting(false)
            store.stop()
        }

        let ordinaryCmdSession = try makeAntigravitySession(
            sessionId: "agy-turbo-cmd",
            liveState: .waitingUser,
            toolName: "run_command",
            toolSummary: "locate codeisland source",
            detail: "rg codeisland",
            callId: "call-turbo-cmd"
        )
        let ordinarySubagentSession = try makeAntigravitySession(
            sessionId: "agy-turbo-subagent-ordinary",
            parentSessionId: "agy-turbo-cmd",
            liveState: .waitingUser,
            toolName: "run_command",
            toolSummary: "run helper command",
            detail: "echo hello",
            callId: "call-turbo-subagent-ordinary"
        )
        let subagentFileSession = try makeAntigravitySession(
            sessionId: "agy-turbo-subagent",
            parentSessionId: "agy-turbo-cmd",
            liveState: .waitingUser,
            toolName: "edit_file",
            detail: "/tmp/out.txt",
            callId: "call-turbo-subagent",
            requiresApprovalHint: true,
            waitingPrompt: "等待确认文件写入权限"
        )
        let outsideFileSession = try makeAntigravitySession(
            sessionId: "agy-turbo-file",
            liveState: .waitingUser,
            toolName: "edit_file",
            detail: "/Users/other/outside.txt",
            callId: "call-turbo-file",
            waitingPrompt: "等待确认文件写入权限"
        )
        let hintedCmdSession = try makeAntigravitySession(
            sessionId: "agy-turbo-hinted",
            liveState: .waitingUser,
            toolName: "run_command",
            toolSummary: "Run dangerous command",
            detail: "rm -rf /tmp/demo",
            callId: "call-turbo-hinted",
            requiresApprovalHint: true
        )

        store.setBackgroundSynthesisDwellSecondsForTesting(0)
        store.setMockAntigravityScanObservationForTesting(
            mountedConversationIds: [],
            isTurboModeDetected: true
        )
        store.setConnectedRunningForTesting(true)
        store.applySnapshot(
            sessions: [ordinaryCmdSession, ordinarySubagentSession, subagentFileSession, outsideFileSession, hintedCmdSession],
            workspaces: []
        )
        store.triggerAntigravityScanNowForTesting()

        for _ in 0..<40 {
            if store.isAntigravityTurboMode {
                break
            }
            try await Task.sleep(nanoseconds: 15_000_000)
        }
        try await Task.sleep(nanoseconds: 60_000_000)

        XCTAssertTrue(store.isAntigravityTurboMode, "关闭启发式合成后，Turbo 模式探测仍须正常同步至 store")
        XCTAssertTrue(
            store.pendingInteractions.isEmpty,
            "无真实 AX DOM 弹窗时，即使处于 Turbo 模式且携带 requiresApprovalHint / 文件提示，也不应启发式合成假卡"
        )

        XCTAssertEqual(
            store.sessions.first(where: { $0.sessionId == "agy-turbo-cmd" })?.liveState,
            .executingTool,
            "Turbo 模式下无 approval hint 的启发式 waiting_user 应降噪为 executingTool"
        )
        XCTAssertEqual(
            store.sessions.first(where: { $0.sessionId == "agy-turbo-file" })?.liveState,
            .executingTool,
            "无 Hook / 无物理 AX 弹窗时，启发式文件审批 waiting_user 同样应降噪为 executingTool"
        )

        store.setMockAntigravityScanObservationForTesting(
            mountedConversationIds: ["agy-turbo-cmd"],
            isTurboModeDetected: true
        )
        store.triggerAntigravityScanNowForTesting()

        for _ in 0..<40 {
            if store.mountedCleanAntigravitySessionIds.contains("agy-turbo-cmd") {
                break
            }
            try await Task.sleep(nanoseconds: 15_000_000)
        }

        XCTAssertTrue(store.mountedCleanAntigravitySessionIds.contains("agy-turbo-cmd"), "挂载观测仍须正常更新")
        // 关闭无物理 AX 卡的后台猜想合成后，任何无物理 AX 审批卡的会话均严禁合成假弹窗。
        XCTAssertTrue(store.pendingInteractions.isEmpty)
    }

    func testCompletionPeekDoesNotPrematurelyFireOnSubagentFinishOrIncompletePlanSteps() throws {
        let store = makeStore()
        defer { store.dismissCompletionPeek() }

        let parentIdleWaitingWakeup = try makeAntigravitySession(
            sessionId: "parent-orch",
            liveState: .idle,
            lastActivityAt: 1_759_260_100_000
        )
        let runningSubagent = try makeAntigravitySession(
            sessionId: "subagent-1",
            parentSessionId: "parent-orch",
            liveState: .executingTool,
            toolName: "run_command",
            detail: "npm test",
            callId: "c1",
            lastActivityAt: 1_759_260_110_000
        )

        func makeOrchestrationWorkspace(
            isBusy: Bool,
            waveRunning: Bool,
            stepStatuses: [String]
        ) throws -> WorkspaceSummary {
            let stepsJson = stepStatuses.enumerated().map { idx, st in
                #"{"title":"Step \#(idx + 1)","status":"\#(st)"}"#
            }.joined(separator: ",")
            let json = """
            {
              "id": "/Users/test/agentBuild",
              "cwd": "/Users/test/agentBuild",
              "projectName": "agentBuild",
              "agentTypes": ["antigravity"],
              "primarySessionId": "parent-orch",
              "isBusy": \(isBusy ? "true" : "false"),
              "activeWorkerCount": \(isBusy ? 1 : 0),
              "totalSessionCount": 2,
              "health": "healthy",
              "lastActivityAt": 1759260120000,
              "headline": "orchestrating",
              "waves": [
                {
                  "id": "wave-orch-1",
                  "primarySessionId": "parent-orch",
                  "agentTypes": ["antigravity"],
                  "isRunning": \(waveRunning ? "true" : "false"),
                  "startedAt": 1759260100000,
                  "endedAt": \(waveRunning ? "null" : "1759260120000"),
                  "actionCount": 5,
                  "planSteps": [\(stepsJson)],
                  "workers": [
                    {
                      "sessionId": "parent-orch",
                      "agentType": "antigravity",
                      "role": "orchestrator",
                      "roleTitle": "Main",
                      "promptSnippet": "adapt",
                      "liveState": "\(waveRunning ? "thinking" : "idle")",
                      "isRunning": \(waveRunning ? "true" : "false"),
                      "health": "healthy",
                      "evidenceLevel": "static_only",
                      "startedAt": 1759260100000
                    }
                  ]
                }
              ]
            }
            """
            return try JSONDecoder().decode(WorkspaceSummary.self, from: Data(json.utf8))
        }

        // 1) 首帧建基线（主任务运行中，步骤 1/2 完成）
        store.applySnapshot(
            sessions: [parentIdleWaitingWakeup, runningSubagent],
            workspaces: [try makeOrchestrationWorkspace(isBusy: true, waveRunning: true, stepStatuses: ["done", "in_progress"])]
        )
        XCTAssertNil(store.completionPeek)

        // 2) 子代理刚结束（lastActivityAt = 120s > parent 100s），主控尚未唤醒汇总，且步骤 2 仍未 done -> 严禁谎报完工！
        let finishedSubagent = try makeAntigravitySession(
            sessionId: "subagent-1",
            parentSessionId: "parent-orch",
            liveState: .idle,
            lastActivityAt: 1_759_260_120_000
        )
        store.applySnapshot(
            sessions: [parentIdleWaitingWakeup, finishedSubagent],
            workspaces: [try makeOrchestrationWorkspace(isBusy: false, waveRunning: false, stepStatuses: ["done", "in_progress"])]
        )
        XCTAssertNil(store.completionPeek, "子代理完成但主控尚未汇总且清单未走完时，绝不能触发任务完成微展")

        // 3) 主控唤醒完成收尾并把全部 planSteps 标记为 done（parent lastActivityAt = 150s > child 120s）-> 此时才真正触发完成微展！
        let settledParent = try makeAntigravitySession(
            sessionId: "parent-orch",
            liveState: .idle,
            lastActivityAt: 1_759_260_150_000
        )
        store.applySnapshot(
            sessions: [settledParent, finishedSubagent],
            workspaces: [try makeOrchestrationWorkspace(isBusy: false, waveRunning: false, stepStatuses: ["done", "done"])]
        )
        let finalPeek = try XCTUnwrap(store.completionPeek, "主控真正汇总收尾且步骤全部 done 后应正常弹出完成微展")
        XCTAssertEqual(finalPeek.title, "agentBuild")
    }

    private final class SentMessageRecorder: @unchecked Sendable {
        private let lock = NSLock()
        private var messages: [IpcClientMessage] = []

        func append(_ message: IpcClientMessage) {
            lock.lock()
            messages.append(message)
            lock.unlock()
        }

        func snapshot() -> [IpcClientMessage] {
            lock.lock()
            defer { lock.unlock() }
            return messages
        }
    }

    func testForegroundDeferralModeDefaultPersistenceResetAndFocusPush() throws {
        let defaults = makeIsolatedDefaults()
        let client = PulseSocketClient(socketPath: "/tmp/agent-pulse-test-\(UUID().uuidString).sock")
        let recorder = SentMessageRecorder()
        client.onSendForTesting = { message in
            recorder.append(message)
        }
        let store = PulseStore(
            socketPath: client.socketPath,
            client: client,
            userDefaults: defaults
        )
        defer { store.setConnectedRunningForTesting(false) }

        XCTAssertEqual(store.foregroundDeferralMode, .all)

        store.setConnectedRunningForTesting(true)
        store.setForegroundDeferralMode(.guiOnly)
        XCTAssertEqual(store.foregroundDeferralMode, .guiOnly)
        XCTAssertEqual(
            defaults.string(forKey: VigilPreferenceKeys.foregroundDeferralMode),
            ForegroundDeferralMode.guiOnly.rawValue
        )

        let focusPush = recorder.snapshot().last
        guard case let .clientFocusState(state)? = focusPush else {
            return XCTFail("expected .clientFocusState push, got \(String(describing: focusPush))")
        }
        XCTAssertEqual(state.deferralMode, "gui_only")

        let reloaded = makeStore(userDefaults: defaults)
        XCTAssertEqual(reloaded.foregroundDeferralMode, .guiOnly)

        store.resetPreferencesToDefaults()
        XCTAssertEqual(store.foregroundDeferralMode, .all)
        XCTAssertEqual(
            defaults.string(forKey: VigilPreferenceKeys.foregroundDeferralMode),
            ForegroundDeferralMode.all.rawValue
        )
    }

    func testHarnessWorkshopPlaybookInFlightAndUpdateConvergence() throws {
        let client = PulseSocketClient(socketPath: "/tmp/agent-pulse-test-\(UUID().uuidString).sock")
        let recorder = SentMessageRecorder()
        client.onSendForTesting = { message in
            recorder.append(message)
        }
        let store = PulseStore(
            socketPath: client.socketPath,
            client: client,
            userDefaults: makeIsolatedDefaults()
        )
        defer { store.setConnectedRunningForTesting(false) }
        store.setConnectedRunningForTesting(true)

        store.setHarnessPlaybook(sourceId: "codex", playbookId: "checklist-anchoring", enabled: true)
        XCTAssertTrue(store.inFlightPlaybookKeys.contains("codex:checklist-anchoring"))

        // 重复点击同一按钮会被 inFlight 幂等拦截
        store.setHarnessPlaybook(sourceId: "codex", playbookId: "checklist-anchoring", enabled: true)
        let sentAfterPlaybook = recorder.snapshot()
        XCTAssertEqual(sentAfterPlaybook.count, 1)
        guard case let .sourceControl(action) = sentAfterPlaybook[0] else {
            return XCTFail("expected .sourceControl, got \(sentAfterPlaybook[0])")
        }
        XCTAssertEqual(action.sourceId, "codex")
        XCTAssertEqual(action.op, .setHarnessPlaybook)
        XCTAssertEqual(action.enabled, true)
        XCTAssertEqual(action.playbookId, "checklist-anchoring")

        // 收到 harnessWorkshopUpdate 后更新快照并清除 inFlight
        let readyWorkshop = HarnessWorkshopSnapshot(
            status: .ready,
            days: 14,
            minSamples: 5,
            scannedSessions: 10,
            totalEpisodes: 25,
            mutatingEpisodes: 12,
            scaleCounts: HarnessScaleCounts(S: 4, M: 5, L: 3),
            playbooks: [
                HarnessPlaybookItem(
                    id: "checklist-anchoring",
                    title: "清单锚定",
                    agents: [HarnessPlaybookAgentState(sourceId: "codex", enabled: true)]
                )
            ]
        )
        store.handle(.harnessWorkshopUpdate(workshop: readyWorkshop, ts: 1_759_260_900_000))
        XCTAssertEqual(store.harnessWorkshop, readyWorkshop)
        XCTAssertFalse(store.inFlightPlaybookKeys.contains("codex:checklist-anchoring"))
        XCTAssertNotNil(store.harnessWorkshopFeedbackMessage)

        // refreshHarnessWorkshop 在已连接状态下乐观切为 analyzing 并发送 refresh 指令
        store.refreshHarnessWorkshop(days: 30)
        XCTAssertEqual(store.harnessWorkshop?.status, .analyzing)
        XCTAssertEqual(store.harnessWorkshop?.days, 30)
        guard case let .harnessWorkshopRefresh(days)? = recorder.snapshot().last else {
            return XCTFail("expected .harnessWorkshopRefresh")
        }
        XCTAssertEqual(days, 30)
    }

    func testUpdateAntigravityMountObservationUpdatesAllMountedSessionIdsAndPushesFocus() throws {
        let client = PulseSocketClient(socketPath: "/tmp/agent-pulse-test-\(UUID().uuidString).sock")
        let recorder = SentMessageRecorder()
        client.onSendForTesting = { message in
            recorder.append(message)
        }
        let store = PulseStore(
            socketPath: client.socketPath,
            client: client,
            userDefaults: makeIsolatedDefaults()
        )
        defer { store.setConnectedRunningForTesting(false) }
        store.setConnectedRunningForTesting(true)

        store.updateAntigravityMountObservation(
            mountedCleanSessionIds: ["conv-clean"],
            allMountedSessionIds: ["conv-clean", "conv-busy"],
            mountedApprovalSessionIds: ["conv-busy"],
            isTurboMode: false
        )
        XCTAssertEqual(store.mountedCleanAntigravitySessionIds, ["conv-clean"])
        XCTAssertEqual(store.allMountedAntigravitySessionIds, ["conv-clean", "conv-busy"])

        guard case let .clientFocusState(state)? = recorder.snapshot().last else {
            return XCTFail("expected .clientFocusState push")
        }
        XCTAssertEqual(state.mountedAntigravitySessionIds, ["conv-busy", "conv-clean"])
    }

    func testMountedApprovalSessionPreservesWaitingUserWhileForegroundSuppressesPopup() throws {
        let store = makeStore()
        let mountedSession = try makeAntigravitySession(
            sessionId: "agy-fg-approval",
            liveState: .waitingUser,
            toolName: "read_file",
            detail: "/Users/qianyuchen/.agent-pulse/usage-ledger.jsonl",
            callId: "call-fg-approval",
            requiresApprovalHint: true,
            waitingPrompt: "等待确认文件读取权限"
        )
        let workspaceJson = """
        {
          "id": "ws-agy-fg-approval",
          "projectName": "projectA",
          "cwd": "/Users/dev/projectA",
          "agentTypes": ["antigravity"],
          "primarySessionId": "agy-fg-approval",
          "isBusy": true,
          "activeWorkerCount": 1,
          "totalSessionCount": 1,
          "health": "healthy",
          "lastActivityAt": 1759260120000,
          "headline": "waiting",
          "waves": [
            {
              "id": "wave-fg-approval",
              "primarySessionId": "agy-fg-approval",
              "agentTypes": ["antigravity"],
              "isRunning": true,
              "startedAt": 1759260100000,
              "workers": [
                {
                  "sessionId": "agy-fg-approval",
                  "agentType": "antigravity",
                  "role": "worker",
                  "roleTitle": "Agent",
                  "promptSnippet": "read file",
                  "liveState": "waiting_user",
                  "isRunning": true,
                  "health": "healthy",
                  "evidenceLevel": "static_only",
                  "startedAt": 1759260100000
                }
              ]
            }
          ]
        }
        """
        let workspace = try JSONDecoder().decode(WorkspaceSummary.self, from: Data(workspaceJson.utf8))
        store.applySnapshot(sessions: [mountedSession], workspaces: [workspace])

        // 尚未观测到物理 AX 弹窗时，启发式 waitingUser 应被降噪为 executingTool
        XCTAssertEqual(store.sessions.first?.liveState, .executingTool)
        XCTAssertEqual(store.workspaces.first?.waves.first?.workers.first?.liveState, .executingTool)

        // 前台观测到物理 AX 审批卡（因前台免打扰未写入 pendingInteractions），但传入 mountedApprovalSessionIds -> 恢复 waitingUser 真相
        store.updateAntigravityMountObservation(
            mountedCleanSessionIds: [],
            allMountedSessionIds: ["agy-fg-approval"],
            mountedApprovalSessionIds: ["agy-fg-approval"],
            isTurboMode: false
        )
        XCTAssertTrue(store.pendingInteractions.isEmpty)
        XCTAssertEqual(store.sessions.first?.liveState, .waitingUser)
        XCTAssertEqual(store.workspaces.first?.waves.first?.workers.first?.liveState, .waitingUser)

        // 物理 AX 弹窗消失、会话仍挂载（干净）-> 恢复降噪为 executingTool
        store.updateAntigravityMountObservation(
            mountedCleanSessionIds: ["agy-fg-approval"],
            allMountedSessionIds: ["agy-fg-approval"],
            mountedApprovalSessionIds: [],
            isTurboMode: false
        )
        XCTAssertEqual(store.sessions.first?.liveState, .executingTool)
        XCTAssertEqual(store.workspaces.first?.waves.first?.workers.first?.liveState, .executingTool)
    }

    private final class SentRawJsonRecorder: @unchecked Sendable {
        private let lock = NSLock()
        private var lines: [String] = []

        func append(_ line: String) {
            lock.lock()
            lines.append(line)
            lock.unlock()
        }

        func snapshot() -> [String] {
            lock.lock()
            defer { lock.unlock() }
            return lines
        }
    }

    private func decodeJsonObject(_ jsonLine: String) throws -> [String: Any] {
        let data = Data(jsonLine.utf8)
        let raw = try JSONSerialization.jsonObject(with: data)
        return try XCTUnwrap(raw as? [String: Any])
    }

    func testWorkspaceTabPreferencesDefaultPersistenceResetAndPush() throws {
        let defaults = makeIsolatedDefaults()
        let client = PulseSocketClient(socketPath: "/tmp/agent-pulse-test-\(UUID().uuidString).sock")
        let recorder = SentRawJsonRecorder()
        client.onSendRawJsonForTesting = { line in
            recorder.append(line)
        }
        let store = PulseStore(
            socketPath: client.socketPath,
            client: client,
            userDefaults: defaults
        )
        defer { store.setConnectedRunningForTesting(false) }

        XCTAssertEqual(store.completedTabRetentionPreset, .twoHours)
        XCTAssertEqual(store.maxWorkspaceTabsPreset, .unlimited)

        store.setConnectedRunningForTesting(true)
        store.setCompletedTabRetentionPreset(.thirtyMinutes)
        XCTAssertEqual(store.completedTabRetentionPreset, .thirtyMinutes)
        XCTAssertEqual(defaults.integer(forKey: VigilPreferenceKeys.completedTabRetentionMinutes), 30)

        let firstPayload = try decodeJsonObject(try XCTUnwrap(recorder.snapshot().last))
        XCTAssertEqual(firstPayload["type"] as? String, "workspace_display_config")
        XCTAssertEqual(firstPayload["idleRetentionMinutes"] as? Int, 30)
        XCTAssertEqual(firstPayload["maxWorkspaces"] as? Int, 0)

        store.setMaxWorkspaceTabsPreset(.eight)
        XCTAssertEqual(store.maxWorkspaceTabsPreset, .eight)
        XCTAssertEqual(defaults.integer(forKey: VigilPreferenceKeys.maxWorkspaceTabs), 8)

        let secondPayload = try decodeJsonObject(try XCTUnwrap(recorder.snapshot().last))
        XCTAssertEqual(secondPayload["type"] as? String, "workspace_display_config")
        XCTAssertEqual(secondPayload["idleRetentionMinutes"] as? Int, 30)
        XCTAssertEqual(secondPayload["maxWorkspaces"] as? Int, 8)

        let reloaded = makeStore(userDefaults: defaults)
        XCTAssertEqual(reloaded.completedTabRetentionPreset, .thirtyMinutes)
        XCTAssertEqual(reloaded.maxWorkspaceTabsPreset, .eight)

        store.resetPreferencesToDefaults()
        XCTAssertEqual(store.completedTabRetentionPreset, .twoHours)
        XCTAssertEqual(store.maxWorkspaceTabsPreset, .unlimited)
        XCTAssertEqual(defaults.integer(forKey: VigilPreferenceKeys.completedTabRetentionMinutes), 120)
        XCTAssertEqual(defaults.integer(forKey: VigilPreferenceKeys.maxWorkspaceTabs), 0)

        let resetConfigLine = try XCTUnwrap(
            recorder.snapshot().last { line in
                (try? decodeJsonObject(line)["type"] as? String) == "workspace_display_config"
            }
        )
        let resetPayload = try decodeJsonObject(resetConfigLine)
        XCTAssertEqual(resetPayload["idleRetentionMinutes"] as? Int, 120)
        XCTAssertEqual(resetPayload["maxWorkspaces"] as? Int, 0)
    }

    func testClearCompletedWorkspacesRemovesOnlyIdleUpdatesSelectionAndSendsIPC() throws {
        let client = PulseSocketClient(socketPath: "/tmp/agent-pulse-test-\(UUID().uuidString).sock")
        let recorder = SentRawJsonRecorder()
        client.onSendRawJsonForTesting = { line in
            recorder.append(line)
        }
        let store = PulseStore(
            socketPath: client.socketPath,
            client: client,
            userDefaults: makeIsolatedDefaults()
        )
        defer { store.setConnectedRunningForTesting(false) }
        store.setConnectedRunningForTesting(true)

        let busyWs = try makeWorkspace(id: "ws-busy", name: "busyProject", cwd: "/Users/dev/busy", isBusy: true)
        let doneWs1 = try makeWorkspace(id: "ws-done-1", name: "doneOne", cwd: "/Users/dev/done1", isBusy: false)
        let doneWs2 = try makeWorkspace(id: "ws-done-2", name: "doneTwo", cwd: "/Users/dev/done2", isBusy: false)
        store.applySnapshot(sessions: [], workspaces: [doneWs1, busyWs, doneWs2])
        store.selectWorkspace("ws-done-1")

        XCTAssertEqual(store.selectedWorkspaceId, "ws-done-1")
        XCTAssertEqual(store.clearableCompletedWorkspaceCount, 2)
        XCTAssertTrue(store.hasClearableCompletedWorkspaces)

        store.clearCompletedWorkspaces()

        XCTAssertEqual(store.workspaces.map(\.id), ["ws-busy"])
        XCTAssertEqual(store.clearableCompletedWorkspaceCount, 0)
        XCTAssertFalse(store.hasClearableCompletedWorkspaces)
        XCTAssertEqual(store.selectedWorkspaceId, "ws-busy")
        XCTAssertEqual(store.toastMessage, "已清理 2 个已完成任务")

        let sent = recorder.snapshot()
        XCTAssertEqual(sent.count, 1)
        let clearPayload = try decodeJsonObject(try XCTUnwrap(sent.first))
        XCTAssertEqual(clearPayload["type"] as? String, "clear_completed_workspaces")

        // 无已完成工作区时再次触发应安全无副作用
        store.clearCompletedWorkspaces()
        XCTAssertEqual(recorder.snapshot().count, 1)
    }

    func testRuntimeGuardrailHintsDefaultPersistenceResetAndIPC() throws {
        let defaults = makeIsolatedDefaults()
        let client = PulseSocketClient(socketPath: "/tmp/agent-pulse-test-\(UUID().uuidString).sock")
        let recorder = SentRawJsonRecorder()
        client.onSendRawJsonForTesting = { line in
            recorder.append(line)
        }
        let store = PulseStore(
            socketPath: client.socketPath,
            client: client,
            userDefaults: defaults
        )
        defer { store.setConnectedRunningForTesting(false) }

        XCTAssertFalse(store.runtimeGuardrailHintsEnabled)
        XCTAssertNil(defaults.object(forKey: VigilPreferenceKeys.runtimeGuardrailHintsEnabled))

        store.setConnectedRunningForTesting(true)
        store.setRuntimeGuardrailHintsEnabled(true)
        XCTAssertTrue(store.runtimeGuardrailHintsEnabled)
        XCTAssertTrue(defaults.bool(forKey: VigilPreferenceKeys.runtimeGuardrailHintsEnabled))

        let enabledPayload = try decodeJsonObject(try XCTUnwrap(recorder.snapshot().last))
        XCTAssertEqual(enabledPayload["type"] as? String, "runtime_guardrail_config")
        XCTAssertEqual(enabledPayload["enabled"] as? Bool, true)

        let reloaded = makeStore(userDefaults: defaults)
        XCTAssertTrue(reloaded.runtimeGuardrailHintsEnabled)

        store.resetPreferencesToDefaults()
        XCTAssertFalse(store.runtimeGuardrailHintsEnabled)
        XCTAssertFalse(defaults.bool(forKey: VigilPreferenceKeys.runtimeGuardrailHintsEnabled))

        let resetGuardrailLine = try XCTUnwrap(
            recorder.snapshot().last { line in
                (try? decodeJsonObject(line)["type"] as? String) == "runtime_guardrail_config"
            }
        )
        let resetPayload = try decodeJsonObject(resetGuardrailLine)
        XCTAssertEqual(resetPayload["enabled"] as? Bool, false)
    }

    func testDangerousCommandGuardDefaultPersistenceAtomicFileAndIPC() throws {
        // 1. 验证 IpcClientMessage.runtimeGuardrailConfig 单参数与双参数编码契约
        let singleArgData = try JSONEncoder().encode(IpcClientMessage.runtimeGuardrailConfig(enabled: true))
        let singleArgLine = try XCTUnwrap(String(data: singleArgData, encoding: .utf8))
        let singleArgJson = try decodeJsonObject(singleArgLine)
        XCTAssertEqual(singleArgJson["type"] as? String, "runtime_guardrail_config")
        XCTAssertEqual(singleArgJson["enabled"] as? Bool, true)
        XCTAssertNil(singleArgJson["dangerousCommandGuardEnabled"])

        let dualArgData = try JSONEncoder().encode(
            IpcClientMessage.runtimeGuardrailConfig(enabled: false, dangerousCommandGuardEnabled: true)
        )
        let dualArgLine = try XCTUnwrap(String(data: dualArgData, encoding: .utf8))
        let dualArgJson = try decodeJsonObject(dualArgLine)
        XCTAssertEqual(dualArgJson["type"] as? String, "runtime_guardrail_config")
        XCTAssertEqual(dualArgJson["enabled"] as? Bool, false)
        XCTAssertEqual(dualArgJson["dangerousCommandGuardEnabled"] as? Bool, true)

        // 2. 验证默认关闭、UserDefaults 持久化、guard-config.json 原子落盘与 IPC 同步
        let defaults = makeIsolatedDefaults()
        let tempDir = FileManager.default.temporaryDirectory
            .appendingPathComponent("vigil-guard-test-\(UUID().uuidString)", isDirectory: true)
        defer { try? FileManager.default.removeItem(at: tempDir) }
        let guardConfigURL = tempDir.appendingPathComponent(".agentpulse/guard-config.json", isDirectory: false)

        let client = PulseSocketClient(socketPath: "/tmp/agent-pulse-test-\(UUID().uuidString).sock")
        let recorder = SentRawJsonRecorder()
        client.onSendRawJsonForTesting = { line in
            recorder.append(line)
        }
        let store = PulseStore(
            socketPath: client.socketPath,
            client: client,
            userDefaults: defaults,
            guardConfigURL: guardConfigURL
        )
        defer { store.setConnectedRunningForTesting(false) }

        XCTAssertFalse(store.dangerousCommandGuardEnabled)
        XCTAssertNil(defaults.object(forKey: VigilPreferenceKeys.dangerousCommandGuardEnabled))

        // 断线状态下切换开关：依然立即写入 UserDefaults 与 guard-config.json（0ms 生效）
        store.setDangerousCommandGuardEnabled(true)
        XCTAssertTrue(store.dangerousCommandGuardEnabled)
        XCTAssertTrue(defaults.bool(forKey: VigilPreferenceKeys.dangerousCommandGuardEnabled))

        let writtenData = try Data(contentsOf: guardConfigURL)
        let writtenJson = try decodeJsonObject(try XCTUnwrap(String(data: writtenData, encoding: .utf8)))
        XCTAssertEqual(writtenJson["dangerousCommandGuardEnabled"] as? Bool, true)
        XCTAssertNotNil(writtenJson["updatedAt"] as? Double)

        // 建连成功时自动同步 dangerousCommandGuardEnabled
        store.setConnectedRunningForTesting(true)
        store.handleConnectionStatusChanged(true)
        let connectGuardrailLine = try XCTUnwrap(
            recorder.snapshot().last { line in
                (try? decodeJsonObject(line)["type"] as? String) == "runtime_guardrail_config"
            }
        )
        let connectPayload = try decodeJsonObject(connectGuardrailLine)
        XCTAssertEqual(connectPayload["enabled"] as? Bool, false)
        XCTAssertEqual(connectPayload["dangerousCommandGuardEnabled"] as? Bool, true)

        // 重载 Store 应恢复 true
        let reloaded = PulseStore(
            socketPath: client.socketPath,
            client: PulseSocketClient(socketPath: client.socketPath),
            userDefaults: defaults,
            guardConfigURL: guardConfigURL
        )
        XCTAssertTrue(reloaded.dangerousCommandGuardEnabled)

        // 恢复默认配置应归零
        store.resetPreferencesToDefaults()
        XCTAssertFalse(store.dangerousCommandGuardEnabled)
        XCTAssertFalse(defaults.bool(forKey: VigilPreferenceKeys.dangerousCommandGuardEnabled))
        let resetData = try Data(contentsOf: guardConfigURL)
        let resetFileJson = try decodeJsonObject(try XCTUnwrap(String(data: resetData, encoding: .utf8)))
        XCTAssertEqual(resetFileJson["dangerousCommandGuardEnabled"] as? Bool, false)

        let resetGuardrailLine = try XCTUnwrap(
            recorder.snapshot().last { line in
                (try? decodeJsonObject(line)["type"] as? String) == "runtime_guardrail_config"
            }
        )
        let resetPayload = try decodeJsonObject(resetGuardrailLine)
        XCTAssertEqual(resetPayload["dangerousCommandGuardEnabled"] as? Bool, false)
    }

    // MARK: - Expand smart auto-focus

    private func makeWaveWorkspace(
        id: String,
        name: String,
        cwd: String,
        isBusy: Bool,
        waveRunning: Bool,
        health: String = "healthy",
        workerLiveState: String? = nil,
        redAlert: Bool = false
    ) throws -> WorkspaceSummary {
        let workersJson: String
        if let workerLiveState {
            workersJson = """
            [
              {
                "sessionId": "sess-\(id)",
                "agentType": "pi",
                "liveState": "\(workerLiveState)",
                "isRunning": \(waveRunning ? "true" : "false"),
                "turnId": "turn-\(id)"
              }
            ]
            """
        } else {
            workersJson = "[]"
        }

        let receiptField = redAlert
            ? """
            ,
              "deliveryReceipt": {
                "verdict": "failing_exit",
                "summary": "校验失败",
                "mutatedSourceFiles": 1
              }
            """
            : ""

        let json = """
        {
          "id": "\(id)",
          "projectName": "\(name)",
          "cwd": "\(cwd)",
          "agentTypes": ["pi"],
          "primarySessionId": "sess-\(id)",
          "isBusy": \(isBusy ? "true" : "false"),
          "activeWorkerCount": \(isBusy ? 1 : 0),
          "totalSessionCount": 1,
          "health": "\(health)",
          "lastActivityAt": 1759260120000,
          "headline": "\(isBusy ? "running" : "done")",
          "waves": [
            {
              "id": "wave-\(id)",
              "mode": "single_turn",
              "isRunning": \(waveRunning ? "true" : "false"),
              "startedAt": 1759260100000,
              "agentTypes": ["pi"],
              "primarySessionId": "sess-\(id)",
              "primaryTurnId": "turn-\(id)",
              "health": "\(health)",
              "evidenceLevel": "static_only",
              "workers": \(workersJson),
              "summary": "summary"\(receiptField)
            }
          ]
        }
        """
        return try JSONDecoder().decode(WorkspaceSummary.self, from: Data(json.utf8))
    }

    func testExpandAutoFocusesByPriorityWhenCurrentWorkspaceIsIdle() throws {
        let store = makeStore()
        store.setAutoExpandOnApproval(false)

        let idleWs = try makeWaveWorkspace(
            id: "ws-idle",
            name: "idleApp",
            cwd: "/Users/dev/idle",
            isBusy: false,
            waveRunning: false
        )
        let runningWs = try makeWaveWorkspace(
            id: "ws-running",
            name: "runningApp",
            cwd: "/Users/dev/running",
            isBusy: true,
            waveRunning: true
        )
        let redWs = try makeWaveWorkspace(
            id: "ws-red",
            name: "redApp",
            cwd: "/Users/dev/red",
            isBusy: false,
            waveRunning: false,
            health: "alert",
            redAlert: true
        )
        let waitingWs = try makeWaveWorkspace(
            id: "ws-waiting",
            name: "waitingApp",
            cwd: "/Users/dev/waiting",
            isBusy: true,
            waveRunning: true,
            workerLiveState: "waiting_user"
        )

        // 1) waitingUser 优先级最高
        store.applySnapshot(sessions: [], workspaces: [idleWs, runningWs, redWs, waitingWs])
        store.selectWorkspace("ws-idle")
        XCTAssertFalse(store.isExpanded)

        store.setExpanded(true)
        XCTAssertEqual(store.selectedWorkspaceId, "ws-waiting")

        // 已展开状态下手动切换回闲置 Tab，绝不回跳
        store.selectWorkspace("ws-idle")
        XCTAssertEqual(store.selectedWorkspaceId, "ws-idle")

        // 2) 次高优先级：红色异常 > 正在运行
        store.setExpanded(false)
        store.applySnapshot(sessions: [], workspaces: [idleWs, runningWs, redWs])
        store.selectWorkspace("ws-idle")
        store.setExpanded(true)
        XCTAssertEqual(store.selectedWorkspaceId, "ws-red")

        // 3) 第三优先级：正在运行
        store.setExpanded(false)
        store.applySnapshot(sessions: [], workspaces: [idleWs, runningWs])
        store.selectWorkspace("ws-idle")
        store.setExpanded(true)
        XCTAssertEqual(store.selectedWorkspaceId, "ws-running")

        // 4) 待确认交互也属于最高优先级（即便工作区本身未标 waiting_user）
        store.setExpanded(false)
        let pendingWs = try makeWaveWorkspace(
            id: "ws-pending",
            name: "pendingApp",
            cwd: "/Users/dev/pending",
            isBusy: false,
            waveRunning: false
        )
        store.applySnapshot(sessions: [], workspaces: [idleWs, runningWs, pendingWs])
        store.selectWorkspace("ws-idle")
        store.enqueueInteraction(
            makeRequest(
                id: "req-focus-1",
                kind: .permission,
                cwd: "/Users/dev/pending",
                projectName: "pendingApp"
            )
        )
        store.setExpanded(true)
        XCTAssertEqual(store.selectedWorkspaceId, "ws-pending")
    }

    func testExpandKeepsCurrentWorkspaceWhenCurrentIsAlreadyBusy() throws {
        let store = makeStore()

        let currentRunning = try makeWaveWorkspace(
            id: "ws-current-running",
            name: "currentRunning",
            cwd: "/Users/dev/current",
            isBusy: true,
            waveRunning: true
        )
        let backgroundWaiting = try makeWaveWorkspace(
            id: "ws-bg-waiting",
            name: "bgWaiting",
            cwd: "/Users/dev/bg",
            isBusy: true,
            waveRunning: true,
            workerLiveState: "waiting_user"
        )

        store.applySnapshot(sessions: [], workspaces: [currentRunning, backgroundWaiting])
        store.selectWorkspace("ws-current-running")
        XCTAssertFalse(store.isExpanded)

        store.setExpanded(true)
        XCTAssertEqual(store.selectedWorkspaceId, "ws-current-running")
    }

    // MARK: - Ghost Interaction Card Prevention (Reconnect / Disconnect)

    func testSnapshotEmptyPendingInteractionsClearsGhostDaemonCardsWhilePreservingNativeAx() throws {
        let store = makeStore()
        defer { store.setConnectedRunningForTesting(false) }
        store.setConnectedRunningForTesting(true)

        let ws = try makeWorkspace(id: "ws-a", name: "projectA", cwd: "/Users/dev/projectA")
        let agySession = try makeAntigravitySession(
            sessionId: "conv-1",
            liveState: .waitingUser
        )
        store.applySnapshot(sessions: [agySession], workspaces: [ws])

        let daemonReq = makeRequest(
            id: "req-ghost-1",
            kind: .permission,
            cwd: "/Users/dev/projectA",
            projectName: "projectA"
        )
        let nativeAxReq = makeNativeAxRequest(
            id: "agy-ax:conv-1:allow_once",
            sessionId: "conv-1",
            cwd: "/Users/dev/projectA",
            projectName: "projectA"
        )

        store.enqueueInteraction(daemonReq)
        XCTAssertEqual(store.focusedInteractionRequestId, "req-ghost-1")
        store.syncNativeAxInteractions([nativeAxReq])
        XCTAssertTrue(store.isExpanded)
        XCTAssertEqual(store.focusedInteractionRequestId, "agy-ax:conv-1:allow_once")
        XCTAssertEqual(Set(store.pendingInteractions.map(\.requestId)), ["req-ghost-1", "agy-ax:conv-1:allow_once"])

        // Daemon 重启后下发权威空队列 pendingInteractions: [] -> 彻底清除旧 Daemon 幽灵卡，保留原生 AX 卡
        store.applySnapshot(sessions: [agySession], workspaces: [ws], pendingInteractions: [])
        XCTAssertEqual(store.pendingInteractions.map(\.requestId), ["agy-ax:conv-1:allow_once"])
        XCTAssertEqual(store.focusedInteractionRequestId, "agy-ax:conv-1:allow_once")

        // 若本地也没有原生 AX 卡，下发空数组 [] 后队列清空且由交互自动展开的抽屉自动收起
        store.syncNativeAxInteractions([])
        store.enqueueInteraction(makeRequest(id: "req-ghost-2", cwd: "/Users/dev/projectA", projectName: "projectA"))
        XCTAssertTrue(store.isExpanded)
        XCTAssertEqual(store.focusedInteractionRequestId, "req-ghost-2")
        store.applySnapshot(sessions: [agySession], workspaces: [ws], pendingInteractions: [])
        XCTAssertTrue(store.pendingInteractions.isEmpty)
        XCTAssertNil(store.focusedInteractionRequestId)
        XCTAssertFalse(store.isExpanded)
        XCTAssertNil(store.transientAlertBanner)
    }

    func testDisconnectResetsDaemonPendingInteractionsAndClearsBanner() throws {
        let store = makeStore()
        defer { store.setConnectedRunningForTesting(false) }
        store.setConnectedRunningForTesting(true)

        let ws = try makeWorkspace(id: "ws-a", name: "projectA", cwd: "/Users/dev/projectA")
        store.applySnapshot(sessions: [], workspaces: [ws])

        let daemonReq = makeRequest(
            id: "req-disconnect-1",
            kind: .permission,
            cwd: "/Users/dev/projectA",
            projectName: "projectA"
        )
        store.enqueueInteraction(daemonReq)
        XCTAssertTrue(store.isExpanded)
        XCTAssertEqual(store.pendingInteractions.count, 1)

        // 用户手动收起使交互转成收起态冒泡
        store.setExpanded(false)
        XCTAssertEqual(store.transientAlertBanner?.requestId, "req-disconnect-1")

        // 断连：Daemon IPC 交互卡、焦点与常驻冒泡一并清理
        store.handleConnectionStatusChanged(false)
        XCTAssertTrue(store.pendingInteractions.isEmpty)
        XCTAssertNil(store.focusedInteractionRequestId)
        XCTAssertNil(store.transientAlertBanner)

        // 若交互正处于自动展开状态，断连清理后抽屉随之收起
        store.setConnectedRunningForTesting(true)
        store.enqueueInteraction(makeRequest(id: "req-disconnect-2", cwd: "/Users/dev/projectA", projectName: "projectA"))
        XCTAssertTrue(store.isExpanded)
        XCTAssertEqual(store.pendingInteractions.count, 1)

        store.handleConnectionStatusChanged(false)
        XCTAssertTrue(store.pendingInteractions.isEmpty)
        XCTAssertFalse(store.isExpanded)
    }

    // MARK: - Stage 5: Global HotKeys, Window Preferences & Sound Triggers

    func testHandleHotKeyActionTwoStageApprovalAndTogglePanel() throws {
        let defaults = makeIsolatedDefaults()
        let client = PulseSocketClient(socketPath: "/tmp/agent-pulse-test-\(UUID().uuidString).sock")
        let recorder = SentMessageRecorder()
        client.onSendForTesting = { message in
            recorder.append(message)
        }
        let store = PulseStore(
            socketPath: client.socketPath,
            client: client,
            userDefaults: defaults
        )

        let wsA = try makeWorkspace(id: "ws-a", name: "projectA", cwd: "/Users/dev/projectA")
        let wsB = try makeWorkspace(id: "ws-b", name: "projectB", cwd: "/Users/dev/projectB")
        store.applySnapshot(sessions: [], workspaces: [wsA, wsB])
        store.selectWorkspace("ws-a")

        // 先验证 togglePanel 在收起/展开态之间正确切换
        XCTAssertFalse(store.isExpanded)
        store.handleHotKeyAction(.togglePanel)
        XCTAssertTrue(store.isExpanded)
        store.handleHotKeyAction(.togglePanel)
        XCTAssertFalse(store.isExpanded)

        // 禁用自动弹开，模拟收起态挂着一条 ws-b 的待审批请求
        store.setAutoExpandOnApproval(false)
        let req = makeRequest(
            id: "req-hk-1",
            kind: .permission,
            cwd: "/Users/dev/projectB",
            projectName: "projectB"
        )
        store.enqueueInteraction(req)
        XCTAssertFalse(store.isExpanded)
        XCTAssertEqual(store.pendingInteractions.count, 1)

        // 切回 ws-a，验证收起态首次按 .approve 仅展开并聚焦 ws-b 与 req-hk-1，绝不盲批
        store.selectWorkspace("ws-a")
        store.handleHotKeyAction(.approve)

        XCTAssertTrue(store.isExpanded, "收起态按 .approve 应先展开面板")
        XCTAssertEqual(store.selectedWorkspaceId, "ws-b", "收起态按 .approve 应自动聚焦到交互所属工作区")
        XCTAssertEqual(store.focusedInteractionRequestId, "req-hk-1")
        XCTAssertEqual(store.pendingInteractions.count, 1, "首次按 .approve 不得直接消费待审批卡片")
        let sentAfterFirstPress = recorder.snapshot().filter {
            if case .interactionResponse = $0 { return true }
            return false
        }
        XCTAssertTrue(sentAfterFirstPress.isEmpty, "收起态首次按 .approve 绝不能发送决策")

        // 展开态再次按 .approve 才真正发出批准
        store.handleHotKeyAction(.approve)

        let interactionResponses: [InteractionResponse] = recorder.snapshot().compactMap { msg in
            if case let .interactionResponse(response) = msg { return response }
            return nil
        }
        XCTAssertEqual(interactionResponses.count, 1)
        XCTAssertEqual(interactionResponses.first?.requestId, "req-hk-1")
        XCTAssertEqual(interactionResponses.first?.action, .allow)
        XCTAssertTrue(store.pendingInteractions.isEmpty)
    }

    func testHandleHotKeyActionTwoStageDenyAndQuestionSafety() throws {
        let defaults = makeIsolatedDefaults()
        let client = PulseSocketClient(socketPath: "/tmp/agent-pulse-test-\(UUID().uuidString).sock")
        let recorder = SentMessageRecorder()
        client.onSendForTesting = { message in
            recorder.append(message)
        }
        let store = PulseStore(
            socketPath: client.socketPath,
            client: client,
            userDefaults: defaults
        )

        let ws = try makeWorkspace(id: "ws-a", name: "projectA", cwd: "/Users/dev/projectA")
        store.applySnapshot(sessions: [], workspaces: [ws])
        store.setAutoExpandOnApproval(false)

        // 1) permission 请求：收起态按 .deny 只展开聚焦，展开态再按才提交 .deny
        let permReq = makeRequest(
            id: "req-hk-deny",
            kind: .permission,
            cwd: "/Users/dev/projectA",
            projectName: "projectA"
        )
        store.enqueueInteraction(permReq)
        XCTAssertFalse(store.isExpanded)

        store.handleHotKeyAction(.deny)
        XCTAssertTrue(store.isExpanded)
        XCTAssertEqual(store.focusedInteractionRequestId, "req-hk-deny")
        XCTAssertEqual(store.pendingInteractions.count, 1)

        store.handleHotKeyAction(.deny)
        let denyResponses: [InteractionResponse] = recorder.snapshot().compactMap { msg in
            if case let .interactionResponse(response) = msg { return response }
            return nil
        }
        XCTAssertEqual(denyResponses.count, 1)
        XCTAssertEqual(denyResponses.first?.requestId, "req-hk-deny")
        XCTAssertEqual(denyResponses.first?.action, .deny)

        // 2) question 请求：即使处于展开态，按 .approve / .deny 也不乱提交，保持聚焦
        store.setExpanded(true)
        let questionReq = makeRequest(
            id: "req-hk-question",
            kind: .question,
            cwd: "/Users/dev/projectA",
            projectName: "projectA"
        )
        store.enqueueInteraction(questionReq)
        XCTAssertTrue(store.isExpanded)

        store.handleHotKeyAction(.approve)
        store.handleHotKeyAction(.deny)

        let totalResponses: [InteractionResponse] = recorder.snapshot().compactMap { msg in
            if case let .interactionResponse(response) = msg { return response }
            return nil
        }
        XCTAssertEqual(totalResponses.count, 1, "question 类型不得由审批快捷键代为提交")
        XCTAssertEqual(store.focusedInteractionRequestId, "req-hk-question")
        XCTAssertEqual(store.pendingInteractions.count, 1)
    }

    func testNotifyWindowPreferencesChangedAndSoundEventTransitions() throws {
        let defaults = makeIsolatedDefaults()
        var noonComponents = DateComponents()
        noonComponents.year = 2026
        noonComponents.month = 6
        noonComponents.day = 15
        noonComponents.hour = 12
        noonComponents.minute = 0
        let noonDate = try XCTUnwrap(Calendar.current.date(from: noonComponents))

        var playedEvents: [VigilSoundEvent] = []
        let soundManager = VigilSoundManager(
            userDefaults: defaults,
            sceneMonitor: SceneMuteMonitor(),
            uptimeProvider: { 3600 },
            nowProvider: { noonDate }
        )
        soundManager.playSink = { event, _ in
            playedEvents.append(event)
        }

        let store = PulseStore(
            socketPath: "/tmp/agent-pulse-test-\(UUID().uuidString).sock",
            userDefaults: defaults,
            soundManager: soundManager
        )
        defer { store.dismissCompletionPeek() }

        var windowPrefCallbackCount = 0
        store.onWindowPreferencesChanged = {
            windowPrefCallbackCount += 1
        }
        store.notifyWindowPreferencesChanged()
        XCTAssertEqual(windowPrefCallbackCount, 1)

        // 1) 首帧运行中波次仅建基线，不误播声音
        let runningAlpha = try makeWorkspaceWithWave(
            id: "ws-alpha",
            name: "alpha",
            cwd: "/Users/dev/alpha",
            isBusy: true,
            waveId: "ws-alpha:w1",
            waveRunning: true
        )
        store.applySnapshot(sessions: [], workspaces: [runningAlpha])
        XCTAssertTrue(playedEvents.isEmpty)

        // 2) 完成跃迁触发 .completion（随后展开态被交互抢走前先验证）
        let doneAlpha = try makeWorkspaceWithWave(
            id: "ws-alpha",
            name: "alpha",
            cwd: "/Users/dev/alpha",
            isBusy: false,
            waveId: "ws-alpha:w1",
            waveRunning: false,
            actionCount: 3,
            endedAt: 1_759_260_130_000,
            touchedFiles: ["/Users/dev/alpha/Main.swift"]
        )
        store.applySnapshot(sessions: [], workspaces: [doneAlpha])
        XCTAssertEqual(playedEvents, [.completion])

        // 3) 首次进入 pendingInteractions 触发 .approval，同一 requestId 重放不重复播
        let req = makeRequest(id: "req-sound-1", kind: .permission, cwd: "/Users/dev/alpha", projectName: "alpha")
        store.enqueueInteraction(req)
        store.enqueueInteraction(req)
        XCTAssertEqual(playedEvents, [.completion, .approval])

        // 4) 从非 .red 跃迁到 .red 触发 .alert，后续快照维持 .red 不刷屏
        let redJson = """
        {
          "id": "ws-alpha",
          "projectName": "alpha",
          "cwd": "/Users/dev/alpha",
          "agentTypes": ["antigravity"],
          "primarySessionId": "sess-ws-alpha",
          "isBusy": true,
          "activeWorkerCount": 1,
          "totalSessionCount": 1,
          "health": "alert",
          "lastActivityAt": 1759260140000,
          "headline": "stalled",
          "waves": [
            {
              "id": "ws-alpha:w2",
              "primarySessionId": "sess-ws-alpha",
              "agentTypes": ["antigravity"],
              "isRunning": true,
              "startedAt": 1759260135000,
              "actionCount": 1,
              "workers": [],
              "activeGuardrail": {
                "code": "stalled",
                "severity": "red",
                "title": "疑似停滞",
                "detail": "超过 120s 无进展",
                "proactiveBanner": true
              }
            }
          ]
        }
        """
        let redWorkspace = try JSONDecoder().decode(WorkspaceSummary.self, from: Data(redJson.utf8))
        store.applySnapshot(sessions: [], workspaces: [redWorkspace])
        store.applySnapshot(sessions: [], workspaces: [redWorkspace])
        XCTAssertEqual(playedEvents, [.completion, .approval, .alert])
    }

    func testOnboardingGuideTriggerAdvanceDismissAndReplay() {
        let defaults = makeIsolatedDefaults()
        let store = makeStore(userDefaults: defaults)

        XCTAssertNil(store.activeOnboardingStep)
        XCTAssertFalse(defaults.bool(forKey: VigilPreferenceKeys.hasCompletedOnboardingGuide))

        // 1) 未展开时即使有卡片也不触发
        store.triggerOnboardingIfEligible(hasWaveCard: true, defaults: defaults)
        XCTAssertNil(store.activeOnboardingStep)

        // 2) 已展开但无波次卡片时不触发
        store.setExpanded(true)
        store.triggerOnboardingIfEligible(hasWaveCard: false, defaults: defaults)
        XCTAssertNil(store.activeOnboardingStep)

        // 3) 首次展开且有卡片 → 进入 Step 1 (.mascotNarrate)
        store.triggerOnboardingIfEligible(hasWaveCard: true, defaults: defaults)
        XCTAssertEqual(store.activeOnboardingStep, .mascotNarrate)
        XCTAssertEqual(store.activeOnboardingStep?.stepNumber, 1)
        XCTAssertEqual(store.activeOnboardingStep?.totalSteps, 3)

        // 4) 推进状态机：0 -> 1 -> 2 -> nil，仅在最后一步完成时写入持久化
        store.advanceOnboardingStep(defaults: defaults)
        XCTAssertEqual(store.activeOnboardingStep, .jumpToHost)
        XCTAssertFalse(defaults.bool(forKey: VigilPreferenceKeys.hasCompletedOnboardingGuide))

        // 引导进行中再次触发不会重置回第一步
        store.triggerOnboardingIfEligible(hasWaveCard: true, defaults: defaults)
        XCTAssertEqual(store.activeOnboardingStep, .jumpToHost)

        store.advanceOnboardingStep(defaults: defaults)
        XCTAssertEqual(store.activeOnboardingStep, .keyboardShortcuts)
        XCTAssertTrue(store.activeOnboardingStep?.isLast == true)
        XCTAssertFalse(defaults.bool(forKey: VigilPreferenceKeys.hasCompletedOnboardingGuide))

        store.advanceOnboardingStep(defaults: defaults)
        XCTAssertNil(store.activeOnboardingStep)
        XCTAssertTrue(defaults.bool(forKey: VigilPreferenceKeys.hasCompletedOnboardingGuide))

        // 空态再调用 advance 为空操作
        store.advanceOnboardingStep(defaults: defaults)
        XCTAssertNil(store.activeOnboardingStep)

        // 5) 已完成后再次展开不再触发
        store.triggerOnboardingIfEligible(hasWaveCard: true, defaults: defaults)
        XCTAssertNil(store.activeOnboardingStep)

        // 6) 在设置中重播引导：重置持久化、切回监控模式、展开灵动岛并回到 Step 1
        store.setDrawerMode(.assets)
        store.setExpanded(false)
        XCTAssertEqual(store.drawerMode, .assets)
        XCTAssertFalse(store.isExpanded)

        store.replayOnboardingGuide(defaults: defaults)
        XCTAssertFalse(defaults.bool(forKey: VigilPreferenceKeys.hasCompletedOnboardingGuide))
        XCTAssertEqual(store.drawerMode, .runtime)
        XCTAssertTrue(store.isExpanded)
        XCTAssertEqual(store.activeOnboardingStep, .mascotNarrate)

        // 7) 跳过引导：立即关闭并写入完成标志，之后不再自动触发
        store.dismissOnboardingGuide(defaults: defaults)
        XCTAssertNil(store.activeOnboardingStep)
        XCTAssertTrue(defaults.bool(forKey: VigilPreferenceKeys.hasCompletedOnboardingGuide))

        store.triggerOnboardingIfEligible(hasWaveCard: true, defaults: defaults)
        XCTAssertNil(store.activeOnboardingStep)
    }

    func testApplyHarnessPlaybooksBatchExecutesSeriallyAndTracksProgress() throws {
        let client = PulseSocketClient(socketPath: "/tmp/agent-pulse-test-\(UUID().uuidString).sock")
        let recorder = SentMessageRecorder()
        client.onSendForTesting = { message in
            recorder.append(message)
        }
        let store = PulseStore(
            socketPath: client.socketPath,
            client: client,
            userDefaults: makeIsolatedDefaults()
        )
        defer { store.setConnectedRunningForTesting(false) }
        store.setConnectedRunningForTesting(true)

        let targets = [
            HarnessPlaybookBatchTarget(sourceId: "pi", playbookId: "checklist-anchoring"),
            HarnessPlaybookBatchTarget(sourceId: "pi", playbookId: "file-mutex-parallel"),
            HarnessPlaybookBatchTarget(sourceId: "pi", playbookId: "checklist-anchoring"),
        ]

        store.applyHarnessPlaybooksBatch(targets)

        XCTAssertTrue(store.isBatchApplyingPlaybooks)
        XCTAssertEqual(store.batchPlaybookTotalCount, 2)
        XCTAssertEqual(store.batchPlaybookCompletedCount, 0)

        let sentAfterStart = recorder.snapshot()
        XCTAssertEqual(sentAfterStart.count, 1, "批处理应串行派发，初始只发送第 1 条 IPC 指令")
        guard case let .sourceControl(firstAction) = sentAfterStart[0] else {
            return XCTFail("expected .sourceControl, got \(sentAfterStart[0])")
        }
        XCTAssertEqual(firstAction.sourceId, "pi")
        XCTAssertEqual(firstAction.op, .setHarnessPlaybook)
        XCTAssertEqual(firstAction.playbookId, "checklist-anchoring")
        XCTAssertEqual(firstAction.enabled, true)
        XCTAssertTrue(store.inFlightPlaybookKeys.contains("pi:checklist-anchoring"))

        let firstUpdate = HarnessWorkshopSnapshot(
            status: .ready,
            days: 14,
            minSamples: 5,
            playbooks: [
                HarnessPlaybookItem(
                    id: "checklist-anchoring",
                    title: "清单锚定",
                    agents: [HarnessPlaybookAgentState(sourceId: "pi", enabled: true)]
                ),
                HarnessPlaybookItem(
                    id: "file-mutex-parallel",
                    title: "并行拆分",
                    agents: [HarnessPlaybookAgentState(sourceId: "pi", enabled: false, recommended: true)]
                ),
            ]
        )
        store.applyHarnessWorkshopUpdate(firstUpdate)

        XCTAssertTrue(store.isBatchApplyingPlaybooks)
        XCTAssertEqual(store.batchPlaybookCompletedCount, 1)
        let sentAfterFirst = recorder.snapshot()
        XCTAssertEqual(sentAfterFirst.count, 2, "第 1 条完成后应自动串行派发第 2 条")
        guard case let .sourceControl(secondAction) = sentAfterFirst[1] else {
            return XCTFail("expected .sourceControl, got \(sentAfterFirst[1])")
        }
        XCTAssertEqual(secondAction.sourceId, "pi")
        XCTAssertEqual(secondAction.playbookId, "file-mutex-parallel")
        XCTAssertEqual(secondAction.enabled, true)

        let secondUpdate = HarnessWorkshopSnapshot(
            status: .ready,
            days: 14,
            minSamples: 5,
            playbooks: [
                HarnessPlaybookItem(
                    id: "checklist-anchoring",
                    title: "清单锚定",
                    agents: [HarnessPlaybookAgentState(sourceId: "pi", enabled: true)]
                ),
                HarnessPlaybookItem(
                    id: "file-mutex-parallel",
                    title: "并行拆分",
                    agents: [HarnessPlaybookAgentState(sourceId: "pi", enabled: true)]
                ),
            ]
        )
        store.applyHarnessWorkshopUpdate(secondUpdate)

        XCTAssertFalse(store.isBatchApplyingPlaybooks)
        XCTAssertEqual(store.batchPlaybookCompletedCount, 2)
        XCTAssertEqual(store.batchPlaybookTotalCount, 2)
        XCTAssertTrue(store.harnessWorkshopFeedbackMessage?.contains("2 项") == true)
    }

    func testApplyHarnessPlaybooksBatchAdvancesOnFailureWithoutStalling() throws {
        let client = PulseSocketClient(socketPath: "/tmp/agent-pulse-test-\(UUID().uuidString).sock")
        let recorder = SentMessageRecorder()
        client.onSendForTesting = { message in
            recorder.append(message)
        }
        let store = PulseStore(
            socketPath: client.socketPath,
            client: client,
            userDefaults: makeIsolatedDefaults()
        )
        defer { store.setConnectedRunningForTesting(false) }
        store.setConnectedRunningForTesting(true)

        let targets = [
            HarnessPlaybookBatchTarget(sourceId: "pi", playbookId: "checklist-anchoring"),
            HarnessPlaybookBatchTarget(sourceId: "codex", playbookId: "file-mutex-parallel"),
        ]
        store.applyHarnessPlaybooksBatch(targets)
        XCTAssertTrue(store.isBatchApplyingPlaybooks)
        XCTAssertEqual(recorder.snapshot().count, 1)

        // 第 1 条返回失败，不应卡死队列，应自动推进到第 2 条
        store.applyAgentSourcesUpdate(
            [],
            lastResult: SourceControlResult(
                sourceId: "pi",
                op: .setHarnessPlaybook,
                ok: false,
                message: "写入 AGENTS.md 失败"
            )
        )

        XCTAssertTrue(store.isBatchApplyingPlaybooks)
        XCTAssertEqual(store.batchPlaybookCompletedCount, 0)
        XCTAssertFalse(store.inFlightPlaybookKeys.contains("pi:checklist-anchoring"))
        XCTAssertTrue(store.inFlightPlaybookKeys.contains("codex:file-mutex-parallel"))
        let sentAfterFailure = recorder.snapshot()
        XCTAssertEqual(sentAfterFailure.count, 2)
        guard case let .sourceControl(secondAction) = sentAfterFailure[1] else {
            return XCTFail("expected .sourceControl, got \(sentAfterFailure[1])")
        }
        XCTAssertEqual(secondAction.sourceId, "codex")
        XCTAssertEqual(secondAction.playbookId, "file-mutex-parallel")

        // 第 2 条成功完成后批处理正常收尾
        let finalUpdate = HarnessWorkshopSnapshot(
            status: .ready,
            days: 14,
            minSamples: 5,
            playbooks: [
                HarnessPlaybookItem(
                    id: "file-mutex-parallel",
                    title: "并行拆分",
                    agents: [HarnessPlaybookAgentState(sourceId: "codex", enabled: true)]
                ),
            ]
        )
        store.applyHarnessWorkshopUpdate(finalUpdate)

        XCTAssertFalse(store.isBatchApplyingPlaybooks)
        XCTAssertEqual(store.batchPlaybookCompletedCount, 1)
        XCTAssertEqual(store.harnessWorkshopFeedbackMessage, "写入 AGENTS.md 失败")
    }

    func testManagedArtifactsActionsAndUpdateLifecycle() throws {
        let client = PulseSocketClient(socketPath: "/tmp/agent-pulse-test-\(UUID().uuidString).sock")
        let recorder = SentMessageRecorder()
        client.onSendForTesting = { message in
            recorder.append(message)
        }
        let store = PulseStore(
            socketPath: client.socketPath,
            client: client,
            userDefaults: makeIsolatedDefaults()
        )
        defer { store.setConnectedRunningForTesting(false) }
        store.setConnectedRunningForTesting(true)

        // 1) refreshManagedArtifacts 设置刷新态并发送 managed_artifacts_refresh
        store.refreshManagedArtifacts()
        XCTAssertTrue(store.isManagedArtifactsRefreshing)
        guard case .managedArtifactsRefresh? = recorder.snapshot().last else {
            return XCTFail("expected .managedArtifactsRefresh")
        }

        let initialSnapshot = ManagedArtifactsSnapshot(
            scannedAt: 1_759_261_000_000,
            vigilRoot: "~/.vigil",
            handbookDir: "~/.vigil/handbook",
            items: [
                ManagedArtifactItem(
                    id: "legacy-agents-1",
                    category: .legacyRule,
                    scope: .global,
                    sourceId: "codex",
                    title: "旧版 AGENTS.md 散落规则",
                    description: "直接写入在全局 AGENTS.md 中的历史沉淀",
                    origin: "历史沉淀",
                    targetPath: "/Users/test/.codex/AGENTS.md",
                    displayPath: "~/.codex/AGENTS.md",
                    status: .legacy,
                    removable: true,
                    lineCount: 20,
                    estimatedTokens: 180,
                    preview: "## Old Rule"
                ),
                ManagedArtifactItem(
                    id: "fence-claude",
                    category: .efficiencyFence,
                    scope: .global,
                    sourceId: "claude-code",
                    title: "Claude Code 指令围栏",
                    description: "L0 常驻围栏",
                    origin: "能效工坊",
                    targetPath: "/Users/test/.claude/CLAUDE.md",
                    displayPath: "~/.claude/CLAUDE.md",
                    status: .active,
                    removable: true,
                    lineCount: 12,
                    estimatedTokens: 96,
                    preview: "<!-- vigil:start -->"
                ),
            ],
            summary: ManagedArtifactsSummary(
                activeCount: 1,
                legacyCount: 1,
                hookCount: 0,
                fenceCount: 1,
                handbookRuleCount: 0,
                policyGuardCount: 0,
                totalEstimatedTokens: 276
            )
        )

        store.handle(.snapshot(
            sessions: [],
            workspaces: nil,
            llmUsage: nil,
            pendingInteractions: nil,
            notch: nil,
            agentSources: nil,
            harnessWorkshop: nil,
            managedArtifacts: initialSnapshot,
            approvalAudit: nil,
            ts: 1_759_261_000_000
        ))
        XCTAssertFalse(store.isManagedArtifactsRefreshing)
        XCTAssertEqual(store.managedArtifacts, initialSnapshot)

        // 2) migrateLegacyManagedArtifacts 设置 inFlight 并发送 managed_artifacts_migrate
        store.migrateLegacyManagedArtifacts()
        XCTAssertEqual(store.inFlightManagedArtifactAction, "migrate")
        guard case .managedArtifactsMigrate? = recorder.snapshot().last else {
            return XCTFail("expected .managedArtifactsMigrate")
        }

        let migratedSnapshot = ManagedArtifactsSnapshot(
            scannedAt: 1_759_261_050_000,
            vigilRoot: "~/.vigil",
            handbookDir: "~/.vigil/handbook",
            items: [
                ManagedArtifactItem(
                    id: "handbook-rule-1",
                    category: .handbookRule,
                    scope: .global,
                    title: "迁回的开发规范",
                    description: "L1 按需加载",
                    origin: "历史沉淀迁回",
                    targetPath: "/Users/test/.vigil/handbook/rules/migrated.md",
                    displayPath: "~/.vigil/handbook/rules/migrated.md",
                    status: .active,
                    removable: true
                )
            ],
            summary: ManagedArtifactsSummary(
                activeCount: 1,
                legacyCount: 0,
                hookCount: 0,
                fenceCount: 0,
                handbookRuleCount: 1,
                policyGuardCount: 0,
                totalEstimatedTokens: 42
            )
        )
        store.handle(.managedArtifactsUpdate(
            snapshot: migratedSnapshot,
            lastActionMessage: "已自动迁回 1 项历史规则",
            lastActionOk: true,
            ts: 1_759_261_050_000
        ))
        XCTAssertNil(store.inFlightManagedArtifactAction)
        XCTAssertEqual(store.managedArtifacts, migratedSnapshot)
        XCTAssertEqual(store.managedArtifactsFeedbackMessage, "已自动迁回 1 项历史规则")
        XCTAssertFalse(store.managedArtifactsFeedbackIsError)

        // 3) uninstallManagedArtifact(id:) 与失败反馈闭环
        store.uninstallManagedArtifact(id: "handbook-rule-1")
        XCTAssertEqual(store.inFlightManagedArtifactAction, "item:handbook-rule-1")
        XCTAssertNil(store.managedArtifactsFeedbackMessage)
        guard case let .managedArtifactsUninstall(artifactId, category, mode)? = recorder.snapshot().last else {
            return XCTFail("expected .managedArtifactsUninstall")
        }
        XCTAssertEqual(artifactId, "handbook-rule-1")
        XCTAssertNil(category)
        XCTAssertNil(mode)

        store.applyManagedArtifactsUpdate(
            migratedSnapshot,
            message: "文件权限不足，移除失败",
            ok: false
        )
        XCTAssertNil(store.inFlightManagedArtifactAction)
        XCTAssertEqual(store.managedArtifactsFeedbackMessage, "文件权限不足，移除失败")
        XCTAssertTrue(store.managedArtifactsFeedbackIsError)

        // 4) uninstallManagedArtifacts(category:)
        store.uninstallManagedArtifacts(category: .efficiencyFence)
        XCTAssertEqual(store.inFlightManagedArtifactAction, "category:efficiency_fence")
        guard case let .managedArtifactsUninstall(catArtifactId, catCategory, catMode)? = recorder.snapshot().last else {
            return XCTFail("expected .managedArtifactsUninstall for category")
        }
        XCTAssertNil(catArtifactId)
        XCTAssertEqual(catCategory, .efficiencyFence)
        XCTAssertNil(catMode)

        store.applyManagedArtifactsUpdate(migratedSnapshot, message: "已清理围栏", ok: true)

        // 5) uninstallAllManagedArtifacts(mode:)
        store.uninstallAllManagedArtifacts(mode: .externalOnly)
        XCTAssertEqual(store.inFlightManagedArtifactAction, "all:external_only")
        guard case let .managedArtifactsUninstall(allArtifactId, allCategory, allMode)? = recorder.snapshot().last else {
            return XCTFail("expected .managedArtifactsUninstall for externalOnly")
        }
        XCTAssertNil(allArtifactId)
        XCTAssertNil(allCategory)
        XCTAssertEqual(allMode, .externalOnly)

        let emptySnapshot = ManagedArtifactsSnapshot(
            scannedAt: 1_759_261_100_000,
            vigilRoot: "~/.vigil",
            handbookDir: "~/.vigil/handbook",
            items: [],
            summary: ManagedArtifactsSummary()
        )
        store.applyManagedArtifactsUpdate(emptySnapshot, message: "已无痕撤回全部外部注入", ok: true)
        XCTAssertNil(store.inFlightManagedArtifactAction)
        XCTAssertEqual(store.managedArtifacts, emptySnapshot)
        XCTAssertEqual(store.managedArtifactsFeedbackMessage, "已无痕撤回全部外部注入")
        XCTAssertFalse(store.managedArtifactsFeedbackIsError)

        // 6) purgeLocalData 模式与断连清理
        store.uninstallAllManagedArtifacts(mode: .purgeLocalData)
        XCTAssertEqual(store.inFlightManagedArtifactAction, "all:purge_local_data")
        guard case let .managedArtifactsUninstall(_, _, purgeMode)? = recorder.snapshot().last else {
            return XCTFail("expected .managedArtifactsUninstall for purgeLocalData")
        }
        XCTAssertEqual(purgeMode, .purgeLocalData)

        store.handleConnectionStatusChanged(false)
        XCTAssertNil(store.inFlightManagedArtifactAction)
        XCTAssertFalse(store.isManagedArtifactsRefreshing)
    }

    func testManagedArtifactsViewRendersPopulatedSnapshotOffscreen() throws {
        let store = makeStore()
        let populated = ManagedArtifactsSnapshot(
            scannedAt: 1_759_261_200_000,
            vigilRoot: "~/.vigil",
            handbookDir: "~/.vigil/handbook",
            items: [
                ManagedArtifactItem(
                    id: "legacy-1",
                    category: .legacyRule,
                    scope: .global,
                    sourceId: "codex",
                    title: "旧版 AGENTS.md 散落规则",
                    description: "直接写入在全局 AGENTS.md",
                    origin: "历史沉淀",
                    targetPath: "~/.codex/AGENTS.md",
                    displayPath: "~/.codex/AGENTS.md",
                    status: .legacy,
                    removable: true,
                    lineCount: 16,
                    estimatedTokens: 140,
                    preview: "## Legacy"
                ),
                ManagedArtifactItem(
                    id: "fence-1",
                    category: .efficiencyFence,
                    scope: .global,
                    sourceId: "claude-code",
                    title: "Claude Code 首轮围栏",
                    description: "仅含 L0 围栏指令",
                    origin: "能效工坊",
                    targetPath: "~/.claude/CLAUDE.md",
                    displayPath: "~/.claude/CLAUDE.md",
                    status: .active,
                    removable: true,
                    lineCount: 10,
                    estimatedTokens: 84,
                    preview: "<!-- vigil -->"
                ),
                ManagedArtifactItem(
                    id: "skill-1",
                    category: .handbookSkill,
                    scope: .global,
                    sourceId: "claude-code",
                    title: "vigil-handbook Skill 软链接",
                    description: "渐进式按需加载入口",
                    origin: "沉淀工坊",
                    targetPath: "~/.claude/skills/vigil-handbook",
                    displayPath: "~/.claude/skills/vigil-handbook",
                    status: .active,
                    removable: true
                ),
                ManagedArtifactItem(
                    id: "rule-1",
                    category: .handbookRule,
                    scope: .project,
                    title: "六边形架构约束",
                    description: "domain 禁止依赖 adapters",
                    origin: "历史沉淀迁回",
                    targetPath: "~/.vigil/handbook/projects/agentBuild/arch.md",
                    displayPath: "~/.vigil/handbook/projects/agentBuild/arch.md",
                    status: .active,
                    removable: true,
                    projectName: "agentBuild"
                ),
                ManagedArtifactItem(
                    id: "guard-1",
                    category: .policyGuard,
                    scope: .project,
                    title: "禁止跳过类型检查",
                    description: "拦截 --no-verify",
                    origin: "门禁规则",
                    targetPath: "~/.vigil/projects/agentBuild/rules.json",
                    displayPath: "~/.vigil/projects/agentBuild/rules.json",
                    status: .active,
                    removable: true,
                    projectName: "agentBuild"
                ),
                ManagedArtifactItem(
                    id: "hook-1",
                    category: .hook,
                    scope: .global,
                    sourceId: "pi",
                    title: "Pi Beacon 扩展",
                    description: "心跳与高危拦截",
                    origin: "数据源接入",
                    targetPath: "~/.pi/agent/extensions/agent-pulse-beacon.ts",
                    displayPath: "~/.pi/agent/extensions/agent-pulse-beacon.ts",
                    status: .active,
                    removable: true
                ),
            ],
            summary: ManagedArtifactsSummary(
                activeCount: 5,
                legacyCount: 1,
                hookCount: 1,
                fenceCount: 1,
                handbookRuleCount: 2,
                policyGuardCount: 1,
                totalEstimatedTokens: 224
            )
        )
        store.applyManagedArtifactsUpdate(populated, message: "扫描完成", ok: true)

        let view = ManagedArtifactsView(store: store)
            .padding(28)
            .frame(width: 780, height: 960, alignment: .topLeading)
            .background(VigilSettingsTheme.contentBackground)
            .environment(\.colorScheme, .dark)

        let renderer = ImageRenderer(content: view)
        renderer.scale = 2.0
        let cgImage = try XCTUnwrap(renderer.cgImage)
        XCTAssertEqual(cgImage.width, 780 * 2)
        XCTAssertEqual(cgImage.height, 960 * 2)
    }

    // MARK: - 经验沉淀按需 AI 复核、本地沙箱与双页签渲染

    func testAssetAiReviewAndRefineAndDecisionConvergence() throws {
        let client = PulseSocketClient(socketPath: "/tmp/agent-pulse-test-\(UUID().uuidString).sock")
        let recorder = SentMessageRecorder()
        client.onSendForTesting = { message in
            recorder.append(message)
        }
        let store = PulseStore(
            socketPath: client.socketPath,
            client: client,
            userDefaults: makeIsolatedDefaults()
        )
        defer { store.setConnectedRunningForTesting(false) }
        store.setConnectedRunningForTesting(true)

        let embeddedReview = AssetAiReview(
            candidateId: "cand-1",
            sourceDigest: "digest-1",
            modelId: "deepseek-v4.1-flash",
            verdict: .narrowScope,
            summary: "旧版复核结论",
            risks: ["规则偏宽"],
            proposals: [],
            reviewedAt: 100
        )
        let candidate = AssetCandidate(
            id: "cand-1",
            fingerprint: "fp-1",
            exportKind: .l3Hook,
            scope: "project",
            projectName: "agentBuild",
            title: "禁止直接 push main",
            draftContent: #"{"kind":"commandGuard","rule":{"id":"no-push","pattern":"\\bgit\\s+push\\b","action":"deny","reason":"请走 PR"}}"#,
            targetPath: "/tmp/policy.json",
            displayTargetPath: "~/.vigil/projects/agentbuild/policy.json",
            canWrite: true,
            sourceDigest: "digest-1",
            aiReview: embeddedReview
        )

        store.applyAssetCandidatesUpdate([candidate])
        XCTAssertEqual(store.aiReview(for: candidate)?.summary, "旧版复核结论")

        // 1) 发起强制 AI 复核，进入 inFlight，随后收到失败报错
        store.requestAssetAiReview(candidateId: "cand-1", force: true)
        XCTAssertTrue(store.inFlightAssetReviewIds.contains("cand-1"))

        store.handle(.assetAiReviewResult(
            candidateId: "cand-1",
            ok: false,
            review: nil,
            error: "网络抖动",
            ts: 200
        ))
        XCTAssertFalse(store.inFlightAssetReviewIds.contains("cand-1"))
        XCTAssertEqual(store.assetReviewErrorByCandidateId["cand-1"], "网络抖动")

        // 2) 发起 AI 精修，收到成功更新并清空错误；之后若下发旧 candidate snapshot 不得覆盖更新的 review
        store.requestAssetAiRefine(
            candidateId: "cand-1",
            instruction: "只拦截 force push",
            currentTitle: "禁止强推",
            currentDraft: candidate.draftContent,
            currentExportKind: .l3Hook
        )
        XCTAssertTrue(store.inFlightAssetReviewIds.contains("cand-1"))
        XCTAssertNil(store.assetReviewErrorByCandidateId["cand-1"])

        let newerReview = AssetAiReview(
            candidateId: "cand-1",
            sourceDigest: "digest-1",
            modelId: "deepseek-v4.1-flash",
            verdict: .promote,
            summary: "已收窄为仅拦截 force push",
            risks: [],
            proposals: [
                AssetReviewProposal(
                    id: "p-force",
                    label: "仅拦 --force",
                    exportKind: .l3Hook,
                    title: "禁止 git push --force",
                    draftContent: #"{"kind":"commandGuard","rule":{"id":"no-force-push","pattern":"\\bgit\\s+push\\b.*--force","action":"deny","reason":"禁止强推"}}"#
                )
            ],
            reviewedAt: 300
        )
        store.handle(.assetAiReviewResult(
            candidateId: "cand-1",
            ok: true,
            review: newerReview,
            error: nil,
            ts: 300
        ))
        XCTAssertFalse(store.inFlightAssetReviewIds.contains("cand-1"))
        XCTAssertNil(store.assetReviewErrorByCandidateId["cand-1"])
        XCTAssertEqual(store.aiReview(for: candidate)?.summary, "已收窄为仅拦截 force push")

        // 再次收到随旧 candidate（reviewedAt: 100）的列表更新时，不得回退覆盖 reviewedAt: 300 的新复核
        store.applyAssetCandidatesUpdate([candidate])
        XCTAssertEqual(store.aiReview(for: candidate)?.reviewedAt, 300)

        // 3) 提交带 overrideDraft 的 promote 决策，与 archiveCovered 决策
        let overrideDraft = AssetOverrideDraft(
            title: "禁止 git push --force",
            draftContent: #"{"kind":"commandGuard","rule":{"id":"no-force-push","pattern":"\\bgit\\s+push\\b.*--force","action":"deny","reason":"禁止强推"}}"#,
            exportKind: .l3Hook,
            origin: "ai_refined"
        )
        store.submitAssetDecision(
            candidateId: "cand-1",
            action: .promote,
            targetOptionId: "vigil:policy:project",
            overrideDraft: overrideDraft
        )
        XCTAssertTrue(store.inFlightAssetIds.contains("cand-1"))

        let sent = recorder.snapshot()
        XCTAssertEqual(sent.count, 3)
        guard case let .assetAiReview(reviewId, forceFlag) = sent[0] else {
            return XCTFail("expected .assetAiReview")
        }
        XCTAssertEqual(reviewId, "cand-1")
        XCTAssertEqual(forceFlag, true)

        guard case let .assetAiRefine(refineId, instruction, curTitle, _, curKind) = sent[1] else {
            return XCTFail("expected .assetAiRefine")
        }
        XCTAssertEqual(refineId, "cand-1")
        XCTAssertEqual(instruction, "只拦截 force push")
        XCTAssertEqual(curTitle, "禁止强推")
        XCTAssertEqual(curKind, .l3Hook)

        guard case let .assetDecision(req) = sent[2] else {
            return XCTFail("expected .assetDecision")
        }
        XCTAssertEqual(req.action, .promote)
        XCTAssertEqual(req.overrideDraft, overrideDraft)
    }

    func testL3RuleEditorPlainPhraseCompilationAndSandboxMatching() throws {
        let initialDraft = #"{"kind":"commandGuard","rule":{"id":"g1","pattern":"\\bgit\\s+checkout\\s+-b\\b","action":"deny","reason":"请使用 worktree"}}"#
        var editor = L3RuleEditorState.parse(from: initialDraft)
        XCTAssertEqual(editor.envelopeKind, "commandGuard")
        XCTAssertEqual(editor.action, .deny)
        XCTAssertTrue(editor.isRegexMode)
        XCTAssertEqual(editor.evaluateSandbox(sample: "git checkout -b feat/x"), .matched)
        XCTAssertEqual(editor.evaluateSandbox(sample: "git status"), .allowed)

        // 切换为普通短语模式：用户输入不带正则元字符的短语，自动转为合法安全词正则
        editor.isRegexMode = false
        editor.patternInput = "git push --force"
        editor.action = .confirm
        editor.reasonInput = "强推前请弹窗确认"

        XCTAssertEqual(editor.compiledRegexPattern, #"\bgit\s+push\s+--force\b"#)
        XCTAssertEqual(editor.evaluateSandbox(sample: "git push --force origin main"), .matched)
        XCTAssertEqual(editor.evaluateSandbox(sample: "git push origin main"), .allowed)

        let compiledJson = editor.compiledDraftJson()
        let reparsed = L3RuleEditorState.parse(from: compiledJson)
        XCTAssertEqual(reparsed.action, .confirm)
        XCTAssertEqual(reparsed.reasonInput, "强推前请弹窗确认")

        // 非法正则在沙箱中报 .invalidRegex 而不崩溃
        editor.isRegexMode = true
        editor.patternInput = "(unclosed["
        if case .invalidRegex = editor.evaluateSandbox(sample: "anything") {
            // expected
        } else {
            XCTFail("expected .invalidRegex")
        }
    }

    func testL3RuleEditorPreservesExamplesAndFilesScopeThroughRoundTrip() throws {
        // 场景 A：旧版 JSON 不含 examples，应自动从 fallbackPreviewDiff 兜底提取会拦截/会放行
        let legacyDraft = #"{"kind":"codeRule","rule":{"id":"json-prop","files":["**/*.java"],"forbidPattern":"@JsonProperty\\(\"[a-z]+_[a-z]+\"\\)","severity":"red","reason":"禁止在 @JsonProperty 中使用下划线"}}"#
        let fallbackDiff = """
        + 生效方式：改文件前 5ms 自动拦截
        + 作用范围：**/*.java
        + 拦截规则：禁止在 @JsonProperty 中使用下划线
        + ❌ 会拦截：@JsonProperty("user_id")
        + ✅ 会放行：@JsonProperty("userId")
        """

        var legacyEditor = L3RuleEditorState.parse(from: legacyDraft, fallbackPreviewDiff: fallbackDiff)
        XCTAssertEqual(legacyEditor.envelopeKind, "codeRule")
        XCTAssertEqual(legacyEditor.filesInput, "**/*.java")
        XCTAssertEqual(legacyEditor.blockedExample, #"@JsonProperty("user_id")"#)
        XCTAssertEqual(legacyEditor.allowedExample, #"@JsonProperty("userId")"#)

        legacyEditor.filesInput = "src/**/*.java, api/**/*.java"
        let compiledLegacy = legacyEditor.compiledDraftJson()
        let legacyPreview = AssetCandidate.formatL3HookPreviewLines(previewDiff: "", draftContent: compiledLegacy)
        XCTAssertTrue(legacyPreview.contains(where: { $0.contains("作用范围：src/**/*.java, api/**/*.java") }))
        XCTAssertTrue(legacyPreview.contains(where: { $0.contains(#"会拦截：❌ @JsonProperty("user_id")"#) }))
        XCTAssertTrue(legacyPreview.contains(where: { $0.contains(#"会放行：✅ @JsonProperty("userId")"#) }))

        // 场景 B：新版 JSON 直接携带 examples，经 parse -> compiledDraftJson -> formatL3HookPreviewLines 后示例完整保留
        let draftWithExamples = #"{"kind":"commandGuard","rule":{"id":"g-examples","pattern":"\\brm\\s+-rf\\b","action":"deny","reason":"禁止无确认执行递归强制删除"},"examples":{"blocked":"rm -rf /tmp/build","allowed":"rm -f /tmp/build.log"}}"#
        var exampleEditor = L3RuleEditorState.parse(from: draftWithExamples)
        XCTAssertEqual(exampleEditor.blockedExample, "rm -rf /tmp/build")
        XCTAssertEqual(exampleEditor.allowedExample, "rm -f /tmp/build.log")

        exampleEditor.reasonInput = "高危删除前必须改用安全清理"
        let compiledWithExamples = exampleEditor.compiledDraftJson()
        let reparsed = L3RuleEditorState.parse(from: compiledWithExamples)
        XCTAssertEqual(reparsed.blockedExample, "rm -rf /tmp/build")
        XCTAssertEqual(reparsed.allowedExample, "rm -f /tmp/build.log")

        let formattedLines = AssetCandidate.formatL3HookPreviewLines(previewDiff: "", draftContent: compiledWithExamples)
        XCTAssertTrue(formattedLines.contains(where: { $0.contains("会拦截：❌ rm -rf /tmp/build") }))
        XCTAssertTrue(formattedLines.contains(where: { $0.contains("会放行：✅ rm -f /tmp/build.log") }))
    }

    func testExperienceDistillWorkshopAndSlimHeaderRenderCleanly() throws {
        let store = makeStore()
        let review = AssetAiReview(
            candidateId: "cand-ui-1",
            sourceDigest: "d-ui-1",
            modelId: "deepseek-v4.1-flash",
            verdict: .narrowScope,
            summary: "建议仅在 Swift 视图目录拦截模糊修饰符。",
            risks: ["需保留测试夹具例外"],
            coveredBy: AssetReviewCoveredBy(
                filePath: "~/.vigil/handbook/projects/agentBuild/ui.md",
                excerpt: "macOS 26 禁用模糊与合成组"
            ),
            proposals: [
                AssetReviewProposal(
                    id: "p-ui-1",
                    label: "只拦 Views 目录",
                    exportKind: .l3Hook,
                    title: "禁止 Views 目录使用 .blur()",
                    draftContent: #"{"kind":"codeRule","rule":{"id":"no-blur","files":["macos/Sources/**/Views/**"],"forbidPattern":"\\.blur\\(","severity":"red","reason":"禁止使用 .blur()"}}"#,
                    previewExamples: [
                        AssetReviewPreviewExample(input: ".blur(radius: 8)", outcome: "block"),
                        AssetReviewPreviewExample(input: ".background(Color.black)", outcome: "allow"),
                    ]
                )
            ],
            reviewedAt: 1_759_260_999_000
        )

        let candidate = AssetCandidate(
            id: "cand-ui-1",
            fingerprint: "fp-ui-1",
            exportKind: .l3Hook,
            scope: "project",
            projectName: "agentBuild",
            title: "禁止 .blur() 与 .compositingGroup()",
            draftContent: #"{"kind":"codeRule","rule":{"id":"no-blur","files":["macos/**/*.swift"],"forbidPattern":"\\.(blur|compositingGroup)\\(","severity":"red","reason":"macOS 26 禁用"}}"#,
            targetPath: "/tmp/policy.json",
            displayTargetPath: "~/.vigil/projects/agentbuild/policy.json",
            canWrite: true,
            hitCount: 3,
            distinctSessionCount: 2,
            confidence: 0.94,
            evidences: [
                AssetEvidenceSnippet(id: "ev-ui-1", timestamp: 1_759_260_800_000, quote: "全目录禁止使用 .blur 和 .compositingGroup")
            ],
            sourceDigest: "d-ui-1",
            aiReview: review
        )

        store.applyAssetCandidatesUpdate([candidate])

        let settingsView = SettingsView(
            store: store,
            accessibilityMonitor: AccessibilityTrustMonitor(),
            loginItemModel: LoginItemStatusModel(),
            initialTab: .savingsAndCleanup,
            initialWorkshopSubtab: .rulesAndCleanup
        )
        .frame(width: 820, height: 860)
        .environment(\.colorScheme, .dark)
        .environment(\.vigilEmbedInScrollView, false)

        let settingsRenderer = ImageRenderer(content: settingsView)
        settingsRenderer.scale = 2.0
        let settingsImage = try XCTUnwrap(settingsRenderer.cgImage)
        XCTAssertEqual(settingsImage.width, 820 * 2)
        XCTAssertEqual(settingsImage.height, 860 * 2)

        let headerView = DrawerHeaderView(store: store, onCollapse: {})
            .frame(width: 610, height: 36)
            .environment(\.colorScheme, .dark)

        let headerRenderer = ImageRenderer(content: headerView)
        headerRenderer.scale = 2.0
        let headerImage = try XCTUnwrap(headerRenderer.cgImage)
        XCTAssertEqual(headerImage.width, 610 * 2)
        XCTAssertEqual(headerImage.height, 36 * 2)
    }

    func testWaveCardUnifiedLeftLayoutRendersOffscreen() throws {
        let wavesJson = """
        [
          {
            "id": "w-thinking",
            "mode": "single_turn",
            "title": "梳理架构设计与边界条件",
            "userPrompt": "梳理架构设计与边界条件",
            "isRunning": true,
            "startedAt": 1759260100000,
            "agentTypes": ["codex"],
            "primarySessionId": "s-think",
            "health": "healthy",
            "evidenceLevel": "static_only",
            "workers": [
              { "sessionId": "s-think", "agentType": "codex", "liveState": "thinking", "isRunning": true }
            ]
          },
          {
            "id": "w-exec",
            "mode": "single_turn",
            "title": "执行 swift test 全量回归验证",
            "userPrompt": "执行 swift test 全量回归验证",
            "isRunning": true,
            "runningWorkerCount": 2,
            "totalWorkerCount": 2,
            "startedAt": 1759260101000,
            "agentTypes": ["claude-code"],
            "primarySessionId": "s-exec",
            "health": "healthy",
            "evidenceLevel": "static_only",
            "workers": [
              { "sessionId": "s-exec", "agentType": "claude-code", "liveState": "executing_tool", "isRunning": true }
            ]
          },
          {
            "id": "w-alert",
            "mode": "single_turn",
            "title": "卡住重试中的异常任务",
            "userPrompt": "卡住重试中的异常任务",
            "isRunning": true,
            "startedAt": 1759260102000,
            "agentTypes": ["pi"],
            "primarySessionId": "s-alert",
            "health": "alert",
            "evidenceLevel": "static_only",
            "workers": [
              { "sessionId": "s-alert", "agentType": "pi", "liveState": "stalled", "isRunning": true }
            ]
          },
          {
            "id": "w-done",
            "mode": "single_turn",
            "title": "已完成的历史任务卡片",
            "userPrompt": "已完成的历史任务卡片",
            "isRunning": false,
            "startedAt": 1759260000000,
            "endedAt": 1759260045000,
            "agentTypes": ["pi"],
            "primarySessionId": "s-done",
            "health": "healthy",
            "evidenceLevel": "verified_pass",
            "workers": []
          }
        ]
        """
        let waves = try JSONDecoder().decode([WorkWave].self, from: Data(wavesJson.utf8))
        let thinkingWave = waves[0]
        let execWave = waves[1]
        let alertWave = waves[2]
        let doneWave = waves[3]

        let store = makeStore()
        store.setExpanded(true)
        for wave in [thinkingWave, execWave, alertWave, doneWave] {
            let card = WaveCard(store: store, wave: wave, isFocusCard: wave.id == "w-exec")
                .frame(width: 574)
                .padding(12)
                .background(Color.black)
                .environment(\.colorScheme, .dark)

            let renderer = ImageRenderer(content: card)
            renderer.scale = 2.0
            let cgImage = try XCTUnwrap(renderer.cgImage, "WaveCard(\(wave.id)) 应能离屏渲染为 CGImage")
            XCTAssertGreaterThan(cgImage.width, 0)
            XCTAssertGreaterThan(cgImage.height, 0)
        }
    }

    func testInterpretAXBoolHandlesBoolNSNumberStringAndInvalidValues() {
        XCTAssertEqual(AntigravityAXApprovalBridge.interpretAXBool(true), true)
        XCTAssertEqual(AntigravityAXApprovalBridge.interpretAXBool(false), false)
        XCTAssertEqual(AntigravityAXApprovalBridge.interpretAXBool(kCFBooleanTrue), true)
        XCTAssertEqual(AntigravityAXApprovalBridge.interpretAXBool(kCFBooleanFalse), false)

        XCTAssertEqual(AntigravityAXApprovalBridge.interpretAXBool(NSNumber(value: 1)), true)
        XCTAssertEqual(AntigravityAXApprovalBridge.interpretAXBool(NSNumber(value: 0)), false)

        XCTAssertEqual(AntigravityAXApprovalBridge.interpretAXBool("1"), true)
        XCTAssertEqual(AntigravityAXApprovalBridge.interpretAXBool("true"), true)
        XCTAssertEqual(AntigravityAXApprovalBridge.interpretAXBool("  TrUe \n"), true)
        XCTAssertEqual(AntigravityAXApprovalBridge.interpretAXBool("0"), false)
        XCTAssertEqual(AntigravityAXApprovalBridge.interpretAXBool("false"), false)
        XCTAssertEqual(AntigravityAXApprovalBridge.interpretAXBool(" FALSE "), false)

        XCTAssertNil(AntigravityAXApprovalBridge.interpretAXBool("yes"))
        XCTAssertNil(AntigravityAXApprovalBridge.interpretAXBool(""))
        XCTAssertNil(AntigravityAXApprovalBridge.interpretAXBool(nil))
        XCTAssertNil(AntigravityAXApprovalBridge.interpretAXBool(["unexpected"]))
    }

    func testIsPressLikelyUnmountedClassification() {
        XCTAssertTrue(AntigravityAXApprovalBridge.isPressLikelyUnmounted(.success))
        XCTAssertTrue(AntigravityAXApprovalBridge.isPressLikelyUnmounted(.invalidUIElement))
        XCTAssertTrue(AntigravityAXApprovalBridge.isPressLikelyUnmounted(.cannotComplete))

        XCTAssertFalse(AntigravityAXApprovalBridge.isPressLikelyUnmounted(.actionUnsupported))
        XCTAssertFalse(AntigravityAXApprovalBridge.isPressLikelyUnmounted(.attributeUnsupported))
        XCTAssertFalse(AntigravityAXApprovalBridge.isPressLikelyUnmounted(.failure))
        XCTAssertFalse(AntigravityAXApprovalBridge.isPressLikelyUnmounted(.illegalArgument))
    }

    func testSelectRadioIndexEdgeCases() {
        let standard = [
            "1 Allow this time",
            "2 Always allow 'git status'",
            "3 Always allow terminal commands",
            "4 No (esc)",
        ]
        XCTAssertEqual(AntigravityAXApprovalBridge.selectRadioIndex(for: .allowOnce, in: standard), 0)
        XCTAssertEqual(AntigravityAXApprovalBridge.selectRadioIndex(for: .allowAlways, in: standard), 2)
        XCTAssertEqual(AntigravityAXApprovalBridge.selectRadioIndex(for: .deny, in: standard), 3)
        XCTAssertNil(AntigravityAXApprovalBridge.selectRadioIndex(for: .openPanel, in: standard))

        // 无 "1 " 前缀时优先匹配 "allow this time"，否则回退首项
        let reorderedOnce = ["0 Something else", "Allow This Time"]
        XCTAssertEqual(AntigravityAXApprovalBridge.selectRadioIndex(for: .allowOnce, in: reorderedOnce), 1)
        XCTAssertEqual(AntigravityAXApprovalBridge.selectRadioIndex(for: .allowOnce, in: ["Option A", "Option B"]), 0)

        // 无 "3 " 前缀时，allowAlways 回退最后一个含 "always allow" 的选项
        let twoAlways = ["Allow once", "Always allow this command", "Always allow all"]
        XCTAssertEqual(AntigravityAXApprovalBridge.selectRadioIndex(for: .allowAlways, in: twoAlways), 2)
        XCTAssertNil(AntigravityAXApprovalBridge.selectRadioIndex(for: .allowAlways, in: ["Allow once", "No"]))

        // 无 "4 " 前缀时匹配 "no ("，缺失则返回 nil（交由 Skip 按钮兜底）
        XCTAssertEqual(AntigravityAXApprovalBridge.selectRadioIndex(for: .deny, in: ["Allow once", "No (tell agent)"]), 1)
        XCTAssertNil(AntigravityAXApprovalBridge.selectRadioIndex(for: .deny, in: ["1 Allow this time", "2 Always allow"]))

        // 空数组一律返回 nil
        XCTAssertNil(AntigravityAXApprovalBridge.selectRadioIndex(for: .allowOnce, in: []))
        XCTAssertNil(AntigravityAXApprovalBridge.selectRadioIndex(for: .allowAlways, in: []))
        XCTAssertNil(AntigravityAXApprovalBridge.selectRadioIndex(for: .deny, in: []))
    }

    func testHeuristicBackgroundSynthesisDisabledSuppressesUnmountedWaitingUserEvenAfterDwell() async throws {
        XCTAssertFalse(AntigravityAXApprovalBridge.enableHeuristicBackgroundSynthesis)

        let store = makeStore()
        store.autoRetryEnabled = false
        defer {
            store.setConnectedRunningForTesting(false)
            store.stop()
        }

        XCTAssertEqual(store.backgroundSynthesisDwellSecondsForTesting(), 2.5, accuracy: 0.001)

        store.setBackgroundSynthesisDwellSecondsForTesting(0.05)
        store.setMockAntigravityScanObservationForTesting(
            mountedConversationIds: [],
            isTurboModeDetected: false
        )
        store.setConnectedRunningForTesting(true)

        let waitingReadSession = try makeAntigravitySession(
            sessionId: "agy-dwell-1",
            liveState: .waitingUser,
            toolName: "read_file",
            detail: "/Users/dev/projectA/Sources/Dwell.swift",
            callId: "call-dwell-1"
        )
        store.applySnapshot(sessions: [waitingReadSession], workspaces: [])
        store.triggerAntigravityScanNowForTesting()
        try await Task.sleep(nanoseconds: 150_000_000)
        store.triggerAntigravityScanNowForTesting()
        try await Task.sleep(nanoseconds: 60_000_000)

        XCTAssertTrue(store.pendingInteractions.isEmpty, "默认已禁用启发式后台合成，即使超过 dwell 也不得凭空合成假卡")
        XCTAssertFalse(store.isExpanded, "不得因假阳合成弹出或展开灵动岛")
    }

    func testExternalNativeAxDismissShowsClarifyingToastWhileUserResponseDoesNot() throws {
        let store = makeStore()
        let ws = try makeWorkspace(id: "ws-a", name: "projectA", cwd: "/Users/dev/projectA")
        store.applySnapshot(sessions: [], workspaces: [ws])

        // 1) 外部自行完成/在原窗口处理导致卡片消失时，应弹出澄清 Toast
        let externalReq = makeNativeAxRequest(
            id: "\(PulseStore.nativeAxRequestPrefix)call:external-dismiss-1",
            sessionId: "sess-a-1",
            cwd: "/Users/dev/projectA",
            projectName: "projectA"
        )
        store.syncNativeAxInteractions([externalReq])
        XCTAssertTrue(store.isExpanded)
        XCTAssertNil(store.toastMessage)

        store.syncNativeAxInteractions([])
        XCTAssertTrue(store.pendingInteractions.isEmpty)
        XCTAssertFalse(store.isExpanded)
        XCTAssertNil(
            store.toastMessage,
            "外部消退时应安静收起卡片，不再弹出易引发误解的自动放行 Toast"
        )

        // 2) 用户主动点击批准后，不应弹出外部消退澄清 Toast
        let store2 = makeStore()
        store2.applySnapshot(sessions: [], workspaces: [ws])
        let userHandledReq = makeNativeAxRequest(
            id: "\(PulseStore.nativeAxRequestPrefix)call:user-handled-1",
            sessionId: "sess-a-2",
            cwd: "/Users/dev/projectA",
            projectName: "projectA"
        )
        store2.syncNativeAxInteractions([userHandledReq])
        XCTAssertTrue(store2.isExpanded)

        store2.respondToNativeAxInteraction(requestId: userHandledReq.requestId, choice: .allowOnce)
        store2.syncNativeAxInteractions([])
        XCTAssertTrue(store2.pendingInteractions.isEmpty)
        XCTAssertFalse(store2.isExpanded)
        XCTAssertNotEqual(
            store2.toastMessage,
            "原操作已自行完成或已在原窗口处理，无需再确认"
        )
        XCTAssertNil(store2.toastMessage)

        // 3) 用户点击「去原窗口」后，保留「已交回原窗口处理」提示且不被外部消退提示覆盖
        let openPanelReq = makeNativeAxRequest(
            id: "\(PulseStore.nativeAxRequestPrefix)call:open-panel-1",
            sessionId: "sess-a-3",
            cwd: "/Users/dev/projectA",
            projectName: "projectA"
        )
        store2.syncNativeAxInteractions([openPanelReq])
        store2.respondToNativeAxInteraction(requestId: openPanelReq.requestId, choice: .openPanel)
        store2.syncNativeAxInteractions([])
        XCTAssertEqual(store2.toastMessage, "已交回原窗口处理")
    }

    func testResolvedPipelineClassifiesTwoOriginsAndSixModesWithBackwardsCompatibility() throws {
        // 1) 显式 vigil_policy_hook + policy_gate + policyRuleLabel
        let explicitPolicyJson = """
        {
          "requestId": "req-policy-1",
          "kind": "permission",
          "agentType": "claude-code",
          "sessionId": "sess-p1",
          "cwd": "/Users/dev/agentBuild",
          "projectName": "agentBuild",
          "toolName": "Bash",
          "createdAt": 1759260000000,
          "expiresAt": 0,
          "command": "git push --force origin main",
          "reason": "命中仓库门禁规则",
          "origin": "vigil_policy_hook",
          "transport": "protocol_hook",
          "presentationMode": "policy_gate",
          "policyRuleLabel": "no-force-push"
        }
        """
        let explicitPolicy = try JSONDecoder().decode(InteractionRequest.self, from: Data(explicitPolicyJson.utf8))
        XCTAssertEqual(explicitPolicy.origin, .vigilPolicyHook)
        XCTAssertEqual(explicitPolicy.transport, .protocolHook)
        XCTAssertEqual(explicitPolicy.presentationMode, .policyGate)
        XCTAssertEqual(explicitPolicy.policyRuleLabel, "no-force-push")
        XCTAssertEqual(
            explicitPolicy.resolvedPipeline,
            InteractionRequest.ResolvedApprovalPipeline(
                origin: .vigilPolicyHook,
                transport: .protocolHook,
                mode: .policyGate
            )
        )

        // 2) 旧版 daemon 无新字段：按 reason 含「仓库门禁 / 红线」兼容推导 vigilPolicyHook + policyGate
        let legacyPolicyJson = """
        {
          "requestId": "req-policy-legacy",
          "kind": "permission",
          "agentType": "pi",
          "toolName": "bash",
          "command": "rm -rf /tmp/foo",
          "reason": "触发项目红线拦截"
        }
        """
        let legacyPolicy = try JSONDecoder().decode(InteractionRequest.self, from: Data(legacyPolicyJson.utf8))
        XCTAssertNil(legacyPolicy.origin)
        XCTAssertNil(legacyPolicy.transport)
        XCTAssertNil(legacyPolicy.presentationMode)
        XCTAssertEqual(
            legacyPolicy.resolvedPipeline,
            InteractionRequest.ResolvedApprovalPipeline(
                origin: .vigilPolicyHook,
                transport: .protocolHook,
                mode: .policyGate
            )
        )

        // 3) 未来未知枚举值宽容回落 nil，并经 resolvedPipeline 安全收敛
        let futureUnknownJson = """
        {
          "requestId": "req-future-1",
          "kind": "permission",
          "agentType": "codex",
          "toolName": "Bash",
          "command": "npm test",
          "origin": "future_origin_v9",
          "transport": "future_transport_v9",
          "presentationMode": "future_mode_v9"
        }
        """
        let futureReq = try JSONDecoder().decode(InteractionRequest.self, from: Data(futureUnknownJson.utf8))
        XCTAssertNil(futureReq.origin)
        XCTAssertNil(futureReq.transport)
        XCTAssertNil(futureReq.presentationMode)
        XCTAssertEqual(
            futureReq.resolvedPipeline,
            InteractionRequest.ResolvedApprovalPipeline(
                origin: .hostNativePrompt,
                transport: .protocolHook,
                mode: .hostPermission
            )
        )

        // 4) host_native_prompt (protocol_hook): single_select / multi_select / plan_review / host_permission
        let singleSelectReq = InteractionRequest(
            requestId: "req-q-single",
            kind: .question,
            agentType: "claude-code",
            toolName: "ask_question",
            questions: [
                InteractionQuestionItem(question: "Pick one", options: ["A", "B"], isMultiSelect: false)
            ]
        )
        XCTAssertEqual(
            singleSelectReq.resolvedPipeline,
            InteractionRequest.ResolvedApprovalPipeline(
                origin: .hostNativePrompt,
                transport: .protocolHook,
                mode: .singleSelect
            )
        )

        let multiSelectReq = InteractionRequest(
            requestId: "req-q-multi",
            kind: .question,
            agentType: "pi",
            toolName: "ask_question",
            questions: [
                InteractionQuestionItem(question: "Pick many", options: ["A", "B"], isMultiSelect: true)
            ]
        )
        XCTAssertEqual(
            multiSelectReq.resolvedPipeline,
            InteractionRequest.ResolvedApprovalPipeline(
                origin: .hostNativePrompt,
                transport: .protocolHook,
                mode: .multiSelect
            )
        )

        let planReviewReq = InteractionRequest(
            requestId: "req-plan-1",
            kind: .permission,
            agentType: "claude-code",
            toolName: "exit_plan_mode",
            command: "1. Edit A\n2. Run tests"
        )
        XCTAssertEqual(
            planReviewReq.resolvedPipeline,
            InteractionRequest.ResolvedApprovalPipeline(
                origin: .hostNativePrompt,
                transport: .protocolHook,
                mode: .planReview
            )
        )

        let axLegacyReq = makeNativeAxRequest(
            id: "\(PulseStore.nativeAxRequestPrefix)legacy-ax",
            sessionId: "sess-ax-1",
            cwd: "/Users/dev/projectA",
            projectName: "projectA"
        )
        XCTAssertEqual(
            axLegacyReq.resolvedPipeline,
            InteractionRequest.ResolvedApprovalPipeline(
                origin: .hostNativePrompt,
                transport: .axMirror,
                mode: .hostPermission
            )
        )
    }

    func testHeuristicBackgroundSynthesisDisabledAcrossAccessibilityTrustStates() async throws {
        XCTAssertFalse(AntigravityAXApprovalBridge.enableHeuristicBackgroundSynthesis)

        for isTrusted in [false, true] {
            let store = makeStore()
            store.autoRetryEnabled = false
            defer {
                store.setConnectedRunningForTesting(false)
                store.stop()
            }

            store.setBackgroundSynthesisDwellSecondsForTesting(0)
            store.frontmostAppOverrideForTesting = (bundleId: "com.google.Chrome", appName: "Google Chrome")
            store.axApprovalBridgeForTesting?.mockAntigravityFrontmostForTesting = false
            store.setMockAntigravityScanObservationForTesting(
                mountedConversationIds: [],
                isTurboModeDetected: false
            )
            store.setMockAccessibilityTrustedForTesting(isTrusted)
            store.setConnectedRunningForTesting(true)

            let heuristicSession = try makeAntigravitySession(
                sessionId: "agy-no-heuristic-\(isTrusted)",
                liveState: .waitingUser,
                toolName: "read_file",
                detail: "/Users/dev/projectA/Sources/Safe.swift",
                callId: "call-no-heuristic-\(isTrusted)",
                requiresApprovalHint: false,
                waitingPrompt: "等待读取项目文件"
            )
            store.applySnapshot(sessions: [heuristicSession], workspaces: [])
            store.triggerAntigravityScanNowForTesting()
            try await Task.sleep(nanoseconds: 120_000_000)

            XCTAssertTrue(
                store.pendingInteractions.isEmpty,
                "未扫到真实 AX DOM 审批卡且无显式提权标记时，无论辅助功能是否授权(\(isTrusted))，都不应合成 AGY 后台假卡"
            )

            let explicitApprovalSession = try makeAntigravitySession(
                sessionId: "agy-explicit-\(isTrusted)",
                liveState: .waitingUser,
                toolName: "read_file",
                detail: "/Users/dev/outside/secret.txt",
                callId: "call-explicit-\(isTrusted)",
                requiresApprovalHint: true,
                waitingPrompt: "等待确认文件读取权限"
            )
            store.applySnapshot(sessions: [explicitApprovalSession], workspaces: [])
            store.triggerAntigravityScanNowForTesting()
            try await Task.sleep(nanoseconds: 120_000_000)

            XCTAssertTrue(
                store.pendingInteractions.isEmpty,
                "未物理扫到真实 AX 审批卡时，即便带显式提权标记且辅助功能已授权(\(isTrusted))，也绝不得凭空合成后台假卡"
            )
        }
    }

    func testInteractionPromptCardRendersPolicyGateAndOpenHostOnlyOffscreen() {
        let store = makeStore()
        let policyReq = InteractionRequest(
            requestId: "req-render-policy",
            kind: .permission,
            agentType: "claude-code",
            sessionId: "sess-r1",
            cwd: "/Users/dev/agentBuild",
            projectName: "agentBuild",
            toolName: "Bash",
            command: "git push --force origin main",
            reason: "命中仓库门禁：禁止强推 main",
            origin: .vigilPolicyHook,
            transport: .protocolHook,
            presentationMode: .policyGate,
            policyRuleLabel: "protect-main-branch"
        )
        let openHostReq = InteractionRequest(
            requestId: "\(PulseStore.nativeAxRequestPrefix)render-open-host",
            kind: .permission,
            agentType: "antigravity",
            sessionId: "sess-r2",
            cwd: "/Users/dev/agentBuild",
            projectName: "agentBuild",
            toolName: "Allow read access to this path?",
            command: "/Users/dev/outside/secret.txt",
            origin: .hostNativePrompt,
            transport: .axMirror,
            presentationMode: .openHostOnly
        )

        for req in [policyReq, openHostReq] {
            let view = InteractionPromptCard(store: store, requests: [req])
                .frame(width: 440)
                .background(Color.black)
                .environment(store)
                .environment(\.colorScheme, .dark)
            let renderer = ImageRenderer(content: view)
            renderer.scale = 2.0
            XCTAssertNotNil(renderer.cgImage, "请求 \(req.requestId) 应能离屏渲染")
        }
    }

    func testSessionAlwaysAllowSupportsAllSevenAgentsAndForbidsHighRiskCommands() {
        let supportedAgents = [
            "claude-code",
            "claude",
            "codex",
            "workbuddy",
            "dsh",
            "pi",
            "copilot",
            "antigravity",
        ]

        for agent in supportedAgents {
            XCTAssertTrue(
                InteractionPromptCard.supportsSessionAlwaysAllow(agentType: agent),
                "\(agent) 应支持会话级 always_allow 放行前缀"
            )
            XCTAssertTrue(
                InteractionPromptCard.supportsSessionAlwaysAllow(agentType: " \(agent.uppercased()) "),
                "\(agent) 大小写与前后空白归一化后应支持 always_allow"
            )
        }
        XCTAssertFalse(InteractionPromptCard.supportsSessionAlwaysAllow(agentType: "unknown-agent"))

        let safeBrief = LocalApprovalBriefAnalyzer.analyze(
            command: "npm test",
            toolName: "bash",
            reason: "Run tests",
            cwd: "/Users/dev/agentBuild",
            hasActiveWaveCheckpoint: false
        )
        XCTAssertNotEqual(safeBrief.riskLevel, .high)

        let highRiskBrief = LocalApprovalBriefAnalyzer.analyze(
            command: "rm -rf /tmp/prod && git push --force origin main",
            toolName: "bash",
            reason: "Dangerous operation",
            cwd: "/Users/dev/agentBuild",
            hasActiveWaveCheckpoint: false
        )
        XCTAssertEqual(highRiskBrief.riskLevel, .high)

        for agent in supportedAgents {
            XCTAssertTrue(
                InteractionPromptCard.showsSessionAlwaysAllowButton(
                    agentType: agent,
                    riskLevel: safeBrief.riskLevel
                ),
                "\(agent) 对安全命令应展示「放行前缀」按钮"
            )
            XCTAssertFalse(
                InteractionPromptCard.showsSessionAlwaysAllowButton(
                    agentType: agent,
                    riskLevel: highRiskBrief.riskLevel
                ),
                "\(agent) 对高危命令绝不可展示「始终允许/放行前缀」按钮"
            )
            XCTAssertFalse(
                InteractionPromptCard.showsSessionAlwaysAllowInMoreMenu(
                    agentType: agent,
                    riskLevel: .medium,
                    reversibility: .irreversibleExternal
                ),
                "\(agent) 对不可撤回外发动作（如 git push）不得在更多菜单中提供同类免审"
            )
            XCTAssertTrue(
                InteractionPromptCard.showsSessionAlwaysAllowInMoreMenu(
                    agentType: agent,
                    riskLevel: .low,
                    reversibility: .reversibleSnapshot
                ),
                "\(agent) 对可回退低风险命令可在更多菜单中提供同类免审"
            )
        }
        XCTAssertFalse(
            InteractionPromptCard.shouldDisplaySupplementaryReason(
                "【全局门禁 · vigil-preset-confirm-git-push】",
                headline: "远端推送确认"
            ),
            "仅有方括号来源标签而无解释正文的文案不应占行"
        )
        XCTAssertFalse(
            InteractionPromptCard.shouldDisplaySupplementaryReason(
                "内置高危命令门禁",
                headline: "高危命令确认"
            ),
            "纯内部标签噪音不应占行"
        )
        XCTAssertTrue(
            InteractionPromptCard.shouldDisplaySupplementaryReason(
                "【全局门禁 · vigil-preset-confirm-git-push】推送代码到远程仓库前需人工确认",
                headline: "远端推送确认"
            ),
            "附带实质解释说明的预设门禁原因应保留展示"
        )
        XCTAssertTrue(
            InteractionPromptCard.shouldDisplaySupplementaryReason(
                "检测到跨仓库依赖未升级，请确认是否继续",
                headline: "远端推送确认"
            ),
            "有价值的自定义说明应保留展示"
        )

        // 空改动 Diff 快照（且无 prePushWarning）必须隐藏审阅条，杜绝「工作区暂无文本改动 · 审阅 >」空入口
        let emptySnapshot = ApprovalRepoDiffSnapshot(
            repoPath: "/tmp/honour",
            repoDisplayName: "honour",
            scopeLabel: "待提交",
            commitSummary: nil,
            files: [],
            emptyReason: "工作区暂无文本改动"
        )
        XCTAssertFalse(
            InteractionPromptCard.shouldRenderGitChangesSummaryStrip(
                snapshot: emptySnapshot,
                isLoading: false
            )
        )
        XCTAssertTrue(
            InteractionPromptCard.shouldRenderGitChangesSummaryStrip(
                snapshot: nil,
                isLoading: true
            )
        )
        let warningOnlySnapshot = ApprovalRepoDiffSnapshot(
            repoPath: "/tmp/honour",
            repoDisplayName: "honour",
            scopeLabel: "待推送",
            commitSummary: nil,
            files: [],
            emptyReason: nil,
            prePushWarning: "命令在推送前内嵌了未执行的改文件脚本"
        )
        // 0 个已落盘文件时绝不渲染「看 Diff」入口条（由独立 prePushWarningBanner 展示告警，避免“无 Diff 却亮看 Diff”自相矛盾）
        XCTAssertFalse(
            InteractionPromptCard.shouldRenderGitChangesSummaryStrip(
                snapshot: warningOnlySnapshot,
                isLoading: false
            )
        )

        // 动态变量目录 `cd $NEW && git merge ...` 不得回退误读外层 fallbackCwd
        let dynamicWorktreeCmd = "git -C $B/09762446/workdir/honour worktree add -q $NEW feature/a; cd $NEW && git merge --no-ff --no-edit origin/feature/b"
        let dynamicTargets = ApprovalGitDiffInspector.extractInspectableGitRepos(
            command: dynamicWorktreeCmd,
            fallbackCwd: "/Users/qianyuchen/multica_workspaces/ws/75f6edb9/workdir"
        )
        XCTAssertTrue(
            dynamicTargets.isEmpty,
            "动态变量 cd $NEW 后的 git merge 无法静态确定工作区目录，不得回退误检外层目录"
        )
    }

    @MainActor
    func testEfficiencyGuardrailsDefaultsMergeWriteConfigIncrementalIpcAndColdCacheHandoff() throws {
        // 1. 验证 runtimeGuardrailConfig 增量编码：仅传入非 nil 参数才序列化（含新开关与兼容旧字段）
        let partialData = try JSONEncoder().encode(
            IpcClientMessage.runtimeGuardrailConfig(
                preventRepeatLargeReadEnabled: false,
                preventInteractiveHangEnabled: false,
                secretGuardEnabled: true,
                coldCacheAlertEnabled: true
            )
        )
        let partialJson = try decodeJsonObject(try XCTUnwrap(String(data: partialData, encoding: .utf8)))
        XCTAssertEqual(partialJson["type"] as? String, "runtime_guardrail_config")
        XCTAssertNil(partialJson["enabled"])
        XCTAssertNil(partialJson["dangerousCommandGuardEnabled"])
        XCTAssertNil(partialJson["headlessGitGuardEnabled"])
        XCTAssertEqual(partialJson["preventRepeatLargeReadEnabled"] as? Bool, false)
        XCTAssertEqual(partialJson["preventInteractiveHangEnabled"] as? Bool, false)
        XCTAssertNil(partialJson["preventRunawayCommandEnabled"])
        XCTAssertEqual(partialJson["secretGuardEnabled"] as? Bool, true)
        XCTAssertEqual(partialJson["coldCacheAlertEnabled"] as? Bool, true)

        // 2. 验证 4 个护栏开关默认开启、UserDefaults 持久化、guard-config.json 安全合并写盘与重置
        let defaults = makeIsolatedDefaults()
        let tempDir = FileManager.default.temporaryDirectory
            .appendingPathComponent("vigil-efficiency-guard-test-\(UUID().uuidString)", isDirectory: true)
        defer { try? FileManager.default.removeItem(at: tempDir) }
        let guardConfigURL = tempDir.appendingPathComponent(".agentpulse/guard-config.json", isDirectory: false)
        try FileManager.default.createDirectory(
            at: guardConfigURL.deletingLastPathComponent(),
            withIntermediateDirectories: true
        )
        // 预先写入已有字段与自定义键，确保后续任意单个开关写盘不会覆盖掉其他键
        let seedDict: [String: Any] = [
            "dangerousCommandGuardEnabled": true,
            "customExternalFlag": "keep-me",
        ]
        let seedData = try JSONSerialization.data(withJSONObject: seedDict)
        try seedData.write(to: guardConfigURL, options: .atomic)

        let client = PulseSocketClient(socketPath: "/tmp/agent-pulse-eff-guard-\(UUID().uuidString).sock")
        let recorder = SentRawJsonRecorder()
        client.onSendRawJsonForTesting = { line in
            recorder.append(line)
        }
        let store = PulseStore(
            socketPath: client.socketPath,
            client: client,
            userDefaults: defaults,
            guardConfigURL: guardConfigURL
        )
        defer { store.setConnectedRunningForTesting(false) }

        XCTAssertTrue(store.preventInteractiveHangEnabled)
        XCTAssertTrue(store.preventRunawayCommandEnabled)
        XCTAssertTrue(store.secretGuardEnabled)
        XCTAssertTrue(store.coldCacheAlertEnabled)

        store.setDangerousCommandGuardEnabled(true)
        store.setPreventInteractiveHangEnabled(false)
        store.setPreventRunawayCommandEnabled(false)
        store.setSecretGuardEnabled(false)
        store.setColdCacheAlertEnabled(false)

        XCTAssertFalse(store.preventInteractiveHangEnabled)
        XCTAssertFalse(store.preventRunawayCommandEnabled)
        XCTAssertFalse(store.secretGuardEnabled)
        XCTAssertFalse(store.coldCacheAlertEnabled)
        XCTAssertEqual(defaults.object(forKey: VigilPreferenceKeys.preventInteractiveHangEnabled) as? Bool, false)
        XCTAssertEqual(defaults.object(forKey: VigilPreferenceKeys.preventRunawayCommandEnabled) as? Bool, false)
        XCTAssertEqual(defaults.object(forKey: VigilPreferenceKeys.secretGuardEnabled) as? Bool, false)
        XCTAssertEqual(defaults.object(forKey: VigilPreferenceKeys.coldCacheAlertEnabled) as? Bool, false)

        let mergedData = try Data(contentsOf: guardConfigURL)
        let mergedJson = try decodeJsonObject(try XCTUnwrap(String(data: mergedData, encoding: .utf8)))
        XCTAssertEqual(mergedJson["customExternalFlag"] as? String, "keep-me")
        XCTAssertEqual(mergedJson["dangerousCommandGuardEnabled"] as? Bool, true)
        XCTAssertEqual(mergedJson["preventInteractiveHangEnabled"] as? Bool, false)
        XCTAssertEqual(mergedJson["preventRunawayCommandEnabled"] as? Bool, false)
        XCTAssertEqual(mergedJson["secretGuardEnabled"] as? Bool, false)
        XCTAssertEqual(mergedJson["coldCacheAlertEnabled"] as? Bool, false)

        // 重载 Store 应恢复关闭状态
        let reloaded = PulseStore(
            socketPath: client.socketPath,
            client: PulseSocketClient(socketPath: client.socketPath),
            userDefaults: defaults,
            guardConfigURL: guardConfigURL
        )
        XCTAssertFalse(reloaded.preventInteractiveHangEnabled)
        XCTAssertFalse(reloaded.preventRunawayCommandEnabled)
        XCTAssertFalse(reloaded.secretGuardEnabled)
        XCTAssertFalse(reloaded.coldCacheAlertEnabled)

        // 建连后同步全部护栏开关至 daemon
        store.setConnectedRunningForTesting(true)
        store.handleConnectionStatusChanged(true)
        let connectLine = try XCTUnwrap(
            recorder.snapshot().last { line in
                (try? decodeJsonObject(line)["type"] as? String) == "runtime_guardrail_config"
            }
        )
        let connectPayload = try decodeJsonObject(connectLine)
        XCTAssertEqual(connectPayload["preventInteractiveHangEnabled"] as? Bool, false)
        XCTAssertEqual(connectPayload["preventRunawayCommandEnabled"] as? Bool, false)
        XCTAssertEqual(connectPayload["secretGuardEnabled"] as? Bool, false)
        XCTAssertEqual(connectPayload["coldCacheAlertEnabled"] as? Bool, false)
        XCTAssertNil(connectPayload["preventRepeatLargeReadEnabled"])

        // 3. 验证冷对话一键开新窗打点上报 record_live_correction
        let coldHygiene = SessionHygieneReport(
            sessionId: "sess-cold-handoff",
            level: "watch",
            headline: "长对话闲置变冷",
            summary: "已闲置 16 分钟",
            reasons: [
                SessionHygieneReason(
                    code: "idle_cache_cold",
                    severity: "warn",
                    label: "长对话变冷",
                    detail: "185K 上下文闲置 16 分钟"
                ),
            ],
            turnCount: 8,
            latestContextTokens: 185_000,
            idleMinutes: 16
        )
        let coldWave = WorkWave(
            id: "wave-cold-1",
            mode: .singleTurn,
            title: "梳理设置页状态流",
            summary: "已完成",
            decisionNote: nil,
            userPrompt: "梳理设置页",
            agentTypes: ["pi"],
            orchestratorAgentType: nil,
            startedAt: 1_759_260_000_000,
            endedAt: 1_759_260_100_000,
            isRunning: false,
            runningWorkerCount: 0,
            totalWorkerCount: 1,
            health: .healthy,
            evidenceLevel: .verifiedPass,
            actionCount: 4,
            mutationCount: 1,
            verifyPassCount: 1,
            verifyFailCount: 0,
            touchedFiles: [],
            inspectedFiles: [],
            primarySessionId: "sess-cold-handoff",
            primaryTurnId: nil,
            turnNumber: 8,
            dominantPhase: .verifying,
            microSteps: [],
            cacheHit: nil,
            workers: [],
            steeringGuidance: nil,
            timeline: nil,
            codeChanges: nil,
            subagents: nil,
            currentStepStartedAt: nil,
            currentStepLabel: nil,
            activeAlertBanner: nil,
            liveProgressNote: nil,
            planSteps: nil,
            deliveryReceipt: nil,
            activeGuardrail: nil,
            fileConflicts: nil,
            handoffSummary: nil,
            policyViolations: nil,
            historicalTrap: nil,
            stopAttribution: nil,
            externalTask: nil,
            hasAiNarrative: false,
            liveTelemetry: nil,
            sessionHygiene: coldHygiene
        )

        // 含 idle_cache_cold 的 watch 态仅在开启冷缓存提醒且为聚焦已收口卡时展示
        XCTAssertTrue(
            WaveCard.shouldShowSettledHygieneCallout(
                wave: coldWave,
                isFocusCard: true,
                coldCacheAlertEnabled: true,
                isSnoozed: false
            )
        )
        XCTAssertFalse(
            WaveCard.shouldShowSettledHygieneCallout(
                wave: coldWave,
                isFocusCard: true,
                coldCacheAlertEnabled: false,
                isSnoozed: false
            )
        )

        // 离屏渲染含 idle_cache_cold 的 WaveCard
        let cardView = WaveCard(store: store, wave: coldWave, isFocusCard: true)
            .frame(width: 460)
            .background(Color.black)
            .environment(\.colorScheme, .dark)
        let renderer = ImageRenderer(content: cardView)
        renderer.scale = 2.0
        XCTAssertNotNil(renderer.cgImage)

        store.recordColdCacheHandoff(wave: coldWave, hygiene: coldHygiene)
        let correctionLine = try XCTUnwrap(
            recorder.snapshot().last { line in
                (try? decodeJsonObject(line)["type"] as? String) == "record_live_correction"
            }
        )
        let correctionObj = try decodeJsonObject(correctionLine)
        XCTAssertEqual(correctionObj["kind"] as? String, "cold_cache_handoff")
        XCTAssertEqual(correctionObj["title"] as? String, "冷对话一键开新窗")
        XCTAssertEqual(correctionObj["detail"] as? String, "185000|16")
        XCTAssertEqual(correctionObj["agent"] as? String, "pi")
        XCTAssertEqual(correctionObj["sessionId"] as? String, "sess-cold-handoff")

        // 4. resetPreferencesToDefaults 恢复全部护栏开关为 true
        store.resetPreferencesToDefaults()
        XCTAssertTrue(store.preventInteractiveHangEnabled)
        XCTAssertTrue(store.preventRunawayCommandEnabled)
        XCTAssertTrue(store.secretGuardEnabled)
        XCTAssertTrue(store.coldCacheAlertEnabled)
        XCTAssertEqual(defaults.object(forKey: VigilPreferenceKeys.preventInteractiveHangEnabled) as? Bool, true)
        XCTAssertEqual(defaults.object(forKey: VigilPreferenceKeys.preventRunawayCommandEnabled) as? Bool, true)
        XCTAssertEqual(defaults.object(forKey: VigilPreferenceKeys.secretGuardEnabled) as? Bool, true)
        XCTAssertEqual(defaults.object(forKey: VigilPreferenceKeys.coldCacheAlertEnabled) as? Bool, true)
    }

    func testMulticaChildTaskWorkdirApprovalMatchesRootWorkspaceAndAutoFocusesOnExpand() throws {
        let store = makeStore()

        let agentBuildWs = try makeWorkspace(
            id: "ws-agentbuild",
            name: "agentBuild",
            cwd: "/Users/dev/work/agentBuild"
        )

        let multicaRootJson = """
        {
          "id": "multica:issue-1847",
          "projectName": "TRA-1847",
          "cwd": "/Users/dev/multica_workspaces/ws-uuid-1/1847aaaa/workdir",
          "agentTypes": ["antigravity"],
          "primarySessionId": "sess-1847-root",
          "isBusy": true,
          "activeWorkerCount": 1,
          "totalSessionCount": 2,
          "health": "healthy",
          "lastActivityAt": 1759260200000,
          "headline": "running",
          "ownership": "mine",
          "multicaRequirement": {
            "workspaceId": "ws-uuid-1",
            "taskShortId": "1847aaaa",
            "issueId": "1847aaaa-0000-0000-0000-000000000001",
            "identifier": "TRA-1847",
            "rootIssueId": "1847aaaa-0000-0000-0000-000000000001",
            "rootIdentifier": "TRA-1847",
            "title": "主需求",
            "issueTree": [
              { "id": "1847aaaa-0000-0000-0000-000000000001", "identifier": "TRA-1847", "title": "主需求", "depth": 0 },
              { "id": "1851bbbb-0000-0000-0000-000000000002", "identifier": "TRA-1851", "title": "子任务", "depth": 1 }
            ]
          },
          "waves": [
            {
              "id": "wave-1851",
              "primarySessionId": "sess-wave-1851",
              "agentTypes": ["antigravity"],
              "isRunning": true,
              "startedAt": 1759260150000,
              "actionCount": 3,
              "touchedFiles": [],
              "workers": [
                { "sessionId": "sess-worker-1851", "agentType": "pi", "role": "worker", "roleTitle": "子任务执行" }
              ],
              "multicaIssue": {
                "workspaceId": "ws-uuid-1",
                "taskShortId": "1851bbbb",
                "issueId": "1851bbbb-0000-0000-0000-000000000002",
                "identifier": "TRA-1851",
                "title": "子任务"
              }
            }
          ]
        }
        """
        let tra1847Ws = try JSONDecoder().decode(WorkspaceSummary.self, from: Data(multicaRootJson.utf8))

        store.applySnapshot(sessions: [], workspaces: [agentBuildWs, tra1847Ws])
        store.selectWorkspace("ws-agentbuild")
        XCTAssertEqual(store.selectedWorkspaceId, "ws-agentbuild")
        XCTAssertFalse(store.isExpanded)

        // 1. 通过 worker sessionId 把子任务 TRA-1851 的 workdir 审批精准归属到 TRA-1847
        let childWorkerApproval = InteractionRequest(
            requestId: "req-1851-worker",
            kind: .permission,
            agentType: "pi",
            sessionId: "sess-worker-1851",
            cwd: "/Users/dev/multica_workspaces/ws-uuid-1/1851bbbb/workdir",
            projectName: "workdir",
            toolName: "bash",
            command: "git commit -m 'subtask fix'"
        )
        XCTAssertTrue(PulseStore.interaction(childWorkerApproval, belongsTo: tra1847Ws))
        XCTAssertFalse(PulseStore.interaction(childWorkerApproval, belongsTo: agentBuildWs))
        XCTAssertEqual(store.owningWorkspace(for: childWorkerApproval)?.id, tra1847Ws.id)

        // 2. 即使 sessionId 不在 wave 中，按 multica_workspaces/<ws>/<task> 路径也能归属到 TRA-1847
        let cwdMatchedApproval = InteractionRequest(
            requestId: "req-1851-cwd",
            kind: .permission,
            agentType: "pi",
            sessionId: "unknown",
            cwd: "/Users/dev/multica_workspaces/ws-uuid-1/1851bbbb/workdir",
            projectName: "workdir",
            toolName: "bash",
            command: "git push"
        )
        XCTAssertTrue(PulseStore.interaction(cwdMatchedApproval, belongsTo: tra1847Ws))
        XCTAssertFalse(PulseStore.interaction(cwdMatchedApproval, belongsTo: agentBuildWs))

        // 3. 过滤 workdir 裸名噪声，不误匹配同名工作区；但 issueTree 中的 TRA-1851 编号可命中 TRA-1847
        let identifierApproval = InteractionRequest(
            requestId: "req-1851-id",
            kind: .permission,
            agentType: "pi",
            sessionId: "",
            cwd: "/tmp/other",
            projectName: "TRA-1851",
            toolName: "bash",
            command: "npm test"
        )
        XCTAssertTrue(PulseStore.interaction(identifierApproval, belongsTo: tra1847Ws))

        // 4. 新审批到达并自动展开灵动岛时，自动将 selectedWorkspaceId 切到所属工作区 TRA-1847
        store.enqueueInteraction(childWorkerApproval)
        XCTAssertTrue(store.isExpanded)
        XCTAssertEqual(store.selectedWorkspaceId, tra1847Ws.id, "灵动岛自动展开时应自动切到审批所属的 TRA-1847 工作区")
    }

    func testStableWorkspaceOrderLocksTabsAcrossReorderAppendRemovalAndTabCycle() throws {
        let store = makeStore()

        // 1. 初始快照 [A(busy), B(busy), C(idle)] 锁定初序 [A, B, C]
        let wsA1 = try makeWorkspace(id: "ws-a", name: "projectA", cwd: "/Users/dev/projectA", isBusy: true, lastActivityAt: 3000)
        let wsB1 = try makeWorkspace(id: "ws-b", name: "projectB", cwd: "/Users/dev/projectB", isBusy: true, lastActivityAt: 2000)
        let wsC1 = try makeWorkspace(id: "ws-c", name: "projectC", cwd: "/Users/dev/projectC", isBusy: false, lastActivityAt: 1000)
        store.applySnapshot(sessions: [], workspaces: [wsA1, wsB1, wsC1])

        XCTAssertEqual(store.displayWorkspaces.map(\.id), ["ws-a", "ws-b", "ws-c"])
        XCTAssertEqual(store.workspaces.map(\.id), ["ws-a", "ws-b", "ws-c"])

        // 2. 后续更新中 C 变 busy 且 lastActivityAt 最新（Daemon 传来 [C, B, A]），Tab 顺序仍锁在 [A, B, C]
        let wsC2 = try makeWorkspace(id: "ws-c", name: "projectC", cwd: "/Users/dev/projectC", isBusy: true, lastActivityAt: 9000)
        let wsB2 = try makeWorkspace(id: "ws-b", name: "projectB", cwd: "/Users/dev/projectB", isBusy: true, lastActivityAt: 5000)
        let wsA2 = try makeWorkspace(id: "ws-a", name: "projectA", cwd: "/Users/dev/projectA", isBusy: true, lastActivityAt: 4000)
        store.applySnapshot(sessions: [], workspaces: [wsC2, wsB2, wsA2])

        XCTAssertEqual(store.displayWorkspaces.map(\.id), ["ws-a", "ws-b", "ws-c"])
        XCTAssertEqual(store.displayWorkspaces.last?.isBusy, true)
        XCTAssertEqual(store.displayWorkspaces.last?.lastActivityAt, 9000)

        // 3. 新工作区 D(busy) 到达（Daemon 传来 [D, C, B, A]），D 追加到末尾 [A, B, C, D]
        let wsD1 = try makeWorkspace(id: "ws-d", name: "projectD", cwd: "/Users/dev/projectD", isBusy: true, lastActivityAt: 12000)
        store.applySnapshot(sessions: [], workspaces: [wsD1, wsC2, wsB2, wsA2])

        XCTAssertEqual(store.displayWorkspaces.map(\.id), ["ws-a", "ws-b", "ws-c", "ws-d"])

        // 4. Tab 键切换与锁定后的视觉顺序完全一致：A -> B -> C -> D -> A
        store.selectWorkspace("ws-a")
        XCTAssertEqual(store.selectedWorkspaceId, "ws-a")
        XCTAssertTrue(store.cycleWorkspaceTab())
        XCTAssertEqual(store.selectedWorkspaceId, "ws-b")
        XCTAssertTrue(store.cycleWorkspaceTab())
        XCTAssertEqual(store.selectedWorkspaceId, "ws-c")
        XCTAssertTrue(store.cycleWorkspaceTab())
        XCTAssertEqual(store.selectedWorkspaceId, "ws-d")
        XCTAssertTrue(store.cycleWorkspaceTab())
        XCTAssertEqual(store.selectedWorkspaceId, "ws-a")

        // 5. B 消失后变为 [A, C, D]，其余相对顺序不变，Tab 键切换随之对齐
        store.applySnapshot(sessions: [], workspaces: [wsD1, wsC2, wsA2])

        XCTAssertEqual(store.displayWorkspaces.map(\.id), ["ws-a", "ws-c", "ws-d"])
        XCTAssertTrue(store.cycleWorkspaceTab())
        XCTAssertEqual(store.selectedWorkspaceId, "ws-c")
        XCTAssertTrue(store.cycleWorkspaceTab())
        XCTAssertEqual(store.selectedWorkspaceId, "ws-d")
        XCTAssertTrue(store.cycleWorkspaceTab())
        XCTAssertEqual(store.selectedWorkspaceId, "ws-a")
    }

    func testClearCompletedWorkspacesTrimsStabilityKeysAndEmptyResetClearsOrder() throws {
        let store = makeStore()
        let wsA = try makeWorkspace(id: "ws-a", name: "projectA", cwd: "/Users/dev/projectA", isBusy: true, lastActivityAt: 3000)
        let wsBIdle = try makeWorkspace(id: "ws-b", name: "projectB", cwd: "/Users/dev/projectB", isBusy: false, lastActivityAt: 2000)
        let wsC = try makeWorkspace(id: "ws-c", name: "projectC", cwd: "/Users/dev/projectC", isBusy: true, lastActivityAt: 1000)

        store.applySnapshot(sessions: [], workspaces: [wsA, wsBIdle, wsC])
        XCTAssertEqual(store.displayWorkspaces.map(\.id), ["ws-a", "ws-b", "ws-c"])

        // 清理已完成工作区后只剩 [A, C]，且后续 Daemon 重排 [C, A] 仍锁在 [A, C]
        store.clearCompletedWorkspaces()
        XCTAssertEqual(store.displayWorkspaces.map(\.id), ["ws-a", "ws-c"])

        let wsCNewer = try makeWorkspace(id: "ws-c", name: "projectC", cwd: "/Users/dev/projectC", isBusy: true, lastActivityAt: 9000)
        store.applySnapshot(sessions: [], workspaces: [wsCNewer, wsA])
        XCTAssertEqual(store.displayWorkspaces.map(\.id), ["ws-a", "ws-c"])

        // 之前被清理的 B 再次出现时，应视为新成员追加到末尾，不得保留旧槽位
        let wsBBusy = try makeWorkspace(id: "ws-b", name: "projectB", cwd: "/Users/dev/projectB", isBusy: true, lastActivityAt: 10000)
        store.applySnapshot(sessions: [], workspaces: [wsBBusy, wsCNewer, wsA])
        XCTAssertEqual(store.displayWorkspaces.map(\.id), ["ws-a", "ws-c", "ws-b"])

        // 工作区全部清空后，槽位表也同步清空，下一次按新快照初序重新锁定
        store.applySnapshot(sessions: [], workspaces: [])
        XCTAssertTrue(store.displayWorkspaces.isEmpty)

        store.applySnapshot(sessions: [], workspaces: [wsCNewer, wsA])
        XCTAssertEqual(store.displayWorkspaces.map(\.id), ["ws-c", "ws-a"])
    }

    func testStableWorkspaceOrderDeduplicatesLocalProjectsAndKeepsMulticaById() throws {
        let store = makeStore()
        let json = """
        [
          {
            "id": "ws-a",
            "projectName": "agentBuild",
            "cwd": "/Users/dev/agentBuild",
            "agentTypes": ["pi"],
            "primarySessionId": "s-a1",
            "isBusy": true,
            "activeWorkerCount": 1,
            "totalSessionCount": 1,
            "health": "healthy",
            "lastActivityAt": 5000,
            "headline": "a1",
            "waves": []
          },
          {
            "id": "ws-a-dup",
            "projectName": "agentBuild",
            "cwd": "/Users/dev/agentBuild",
            "agentTypes": ["codex"],
            "primarySessionId": "s-a2",
            "isBusy": false,
            "activeWorkerCount": 0,
            "totalSessionCount": 1,
            "health": "healthy",
            "lastActivityAt": 4000,
            "headline": "a2",
            "waves": []
          },
          {
            "id": "multica:issue-1",
            "projectName": "agentBuild",
            "cwd": "/Users/dev/multica/1",
            "agentTypes": ["pi"],
            "primarySessionId": "s-m1",
            "isBusy": true,
            "activeWorkerCount": 1,
            "totalSessionCount": 1,
            "health": "healthy",
            "lastActivityAt": 3000,
            "headline": "m1",
            "ownership": "mine",
            "waves": [
              {
                "id": "w-m1",
                "mode": "single_turn",
                "title": "m1",
                "summary": "running",
                "agentTypes": ["pi"],
                "startedAt": 2900,
                "isRunning": true,
                "runningWorkerCount": 1,
                "totalWorkerCount": 1,
                "health": "healthy",
                "evidenceLevel": "runtime_probed",
                "actionCount": 1,
                "mutationCount": 0,
                "verifyPassCount": 0,
                "verifyFailCount": 0,
                "touchedFiles": [],
                "inspectedFiles": [],
                "primarySessionId": "s-m1",
                "dominantPhase": "exploring",
                "microSteps": [],
                "workers": [],
                "executionSurface": "headless_orchestrated",
                "multicaIssue": {
                  "issueId": "issue-1",
                  "ownership": "mine"
                }
              }
            ]
          },
          {
            "id": "multica:issue-2",
            "projectName": "agentBuild",
            "cwd": "/Users/dev/multica/2",
            "agentTypes": ["pi"],
            "primarySessionId": "s-m2",
            "isBusy": false,
            "activeWorkerCount": 0,
            "totalSessionCount": 1,
            "health": "healthy",
            "lastActivityAt": 2000,
            "headline": "m2",
            "ownership": "mine",
            "waves": [
              {
                "id": "w-m2",
                "mode": "single_turn",
                "title": "m2",
                "summary": "done",
                "agentTypes": ["pi"],
                "startedAt": 1900,
                "endedAt": 2000,
                "isRunning": false,
                "runningWorkerCount": 0,
                "totalWorkerCount": 1,
                "health": "healthy",
                "evidenceLevel": "runtime_probed",
                "actionCount": 1,
                "mutationCount": 0,
                "verifyPassCount": 0,
                "verifyFailCount": 0,
                "touchedFiles": [],
                "inspectedFiles": [],
                "primarySessionId": "s-m2",
                "dominantPhase": "exploring",
                "microSteps": [],
                "workers": [],
                "executionSurface": "headless_orchestrated",
                "multicaIssue": {
                  "issueId": "issue-2",
                  "ownership": "mine"
                }
              }
            ]
          }
        ]
        """
        let initial = try JSONDecoder().decode([WorkspaceSummary].self, from: Data(json.utf8))
        store.applySnapshot(sessions: [], workspaces: initial)

        XCTAssertEqual(store.displayWorkspaces.map(\.id), ["ws-a", "multica:issue-1", "multica:issue-2"])

        // 后续 Daemon 把 multica:issue-2 排到首位，且同名本地项目只保留最新代表项，但三者槽位仍锁定不变
        let reordered = [initial[3], initial[0], initial[2]]
        store.applySnapshot(sessions: [], workspaces: reordered)
        XCTAssertEqual(store.displayWorkspaces.map(\.id), ["ws-a", "multica:issue-1", "multica:issue-2"])
    }

    // MARK: - Dynamic Island Approval Completion & Collapse Sync

    func testOnExpandedIntentChangedDefersWorkspaceRestoreWhileAnimatingCollapse() throws {
        let store = makeStore()
        let wsA = try makeWorkspace(id: "ws-a", name: "projectA", cwd: "/Users/dev/projectA")
        let wsB = try makeWorkspace(id: "ws-b", name: "projectB", cwd: "/Users/dev/projectB")
        store.applySnapshot(sessions: [], workspaces: [wsA, wsB])
        store.selectWorkspace("ws-a")

        var callbackCount = 0
        var lastExpandedInCallback: Bool?
        store.onExpandedIntentChanged = {
            callbackCount += 1
            lastExpandedInCallback = store.isExpanded
            if !store.isExpanded {
                store.isAnimatingExpansion = true
            }
        }

        let req = makeRequest(id: "req-sync-collapse", kind: .permission, cwd: "/Users/dev/projectB", projectName: "projectB")
        store.enqueueInteraction(req)
        XCTAssertEqual(callbackCount, 1)
        XCTAssertEqual(lastExpandedInCallback, true)
        XCTAssertEqual(store.selectedWorkspaceId, "ws-b")

        store.respondToInteraction(InteractionResponse(requestId: req.requestId, action: .allow))
        XCTAssertEqual(callbackCount, 2)
        XCTAssertEqual(lastExpandedInCallback, false)
        XCTAssertFalse(store.isExpanded)
        XCTAssertTrue(store.isAnimatingExpansion)
        XCTAssertEqual(store.selectedWorkspaceId, "ws-b", "收起动画尚未落稳时不得在 Frame 0 切回原工作区")

        store.isAnimatingExpansion = false
        store.completePendingWorkspaceRestoreAfterCollapseIfNeeded()
        XCTAssertEqual(store.selectedWorkspaceId, "ws-a", "收起动画落稳后应恢复到原工作区")
    }

    func testWaitingUserAutoExpandPromotesToInteractionAutoExpandAndCollapsesImmediately() throws {
        let store = makeStore()
        store.frontmostAppOverrideForTesting = (bundleId: "com.apple.Finder", appName: "Finder")

        let waitingSession = try makeAntigravitySession(
            sessionId: "agy-wait-promote",
            liveState: .waitingUser,
            toolName: "ask_user_question",
            waitingPrompt: "等待你回答问题"
        )
        let ws = try makeWaveWorkspace(
            id: "ws-promote",
            name: "projectA",
            cwd: "/Users/dev/projectA",
            isBusy: true,
            waveRunning: true,
            workerLiveState: "waiting_user"
        )
        let wsJson = """
        {
          "id": "ws-promote",
          "projectName": "projectA",
          "cwd": "/Users/dev/projectA",
          "agentTypes": ["antigravity"],
          "primarySessionId": "agy-wait-promote",
          "isBusy": true,
          "activeWorkerCount": 1,
          "totalSessionCount": 1,
          "health": "healthy",
          "lastActivityAt": 1759260120000,
          "headline": "waiting",
          "waves": [
            {
              "id": "wave-promote",
              "mode": "single_turn",
              "isRunning": true,
              "startedAt": 1759260100000,
              "agentTypes": ["antigravity"],
              "primarySessionId": "agy-wait-promote",
              "workers": [
                {
                  "sessionId": "agy-wait-promote",
                  "agentType": "antigravity",
                  "liveState": "waiting_user",
                  "isRunning": true,
                  "turnId": "turn-promote"
                }
              ]
            }
          ]
        }
        """
        _ = ws
        let promotedWs = try JSONDecoder().decode(WorkspaceSummary.self, from: Data(wsJson.utf8))
        store.applySnapshot(sessions: [waitingSession], workspaces: [promotedWs])

        XCTAssertTrue(store.isExpanded, "waiting_user 应自动展开灵动岛")
        XCTAssertTrue(store.shouldHoldForAutoExpandedAttention)

        let axReq = makeNativeAxRequest(
            id: "\(PulseStore.nativeAxRequestPrefix)call:promote-1",
            sessionId: "agy-wait-promote",
            cwd: "/Users/dev/projectA",
            projectName: "projectA"
        )
        store.syncNativeAxInteractions([axReq])
        XCTAssertTrue(store.isExpanded)
        XCTAssertFalse(store.shouldHoldForAutoExpandedAttention, "真实审批卡落地后应升级为交互自动展开并清除 waitingUser 持有标记")

        // 即使 daemon 尚未清掉 waitingUser，点击批准后仍应立即一步收起
        store.respondToNativeAxInteraction(requestId: axReq.requestId, choice: .allowOnce)
        XCTAssertTrue(store.pendingInteractions.isEmpty)
        XCTAssertFalse(store.isExpanded, "升级为交互自动展开后，响应审批应立刻一步收起而不等 daemon 清除 waitingUser")
    }

    func testSetExpandedFromHoverAutoCollapsesOnlyWhenPendingInteractionExistedAtHover() throws {
        // Case 1: 悬停时已有待处理交互 -> 处理完立即收起
        let storeWithPending = makeStore()
        let ws = try makeWorkspace(id: "ws-hover", name: "projectA", cwd: "/Users/dev/projectA")
        storeWithPending.applySnapshot(sessions: [], workspaces: [ws])
        storeWithPending.setAutoExpandOnApproval(false)

        let req1 = makeRequest(id: "req-hover-1", kind: .permission, cwd: "/Users/dev/projectA", projectName: "projectA")
        storeWithPending.enqueueInteraction(req1)
        XCTAssertFalse(storeWithPending.isExpanded)

        storeWithPending.setExpandedFromHover()
        XCTAssertTrue(storeWithPending.isExpanded)

        storeWithPending.respondToInteraction(InteractionResponse(requestId: req1.requestId, action: .allow))
        XCTAssertFalse(storeWithPending.isExpanded, "有待审批时悬停展开，审批完应立刻一步收起")

        // Case 2: 悬停时无待处理交互（用户主动浏览）-> 后续到达交互且处理完仍保持展开
        let storeEmptyHover = makeStore()
        storeEmptyHover.applySnapshot(sessions: [], workspaces: [ws])
        storeEmptyHover.setExpandedFromHover()
        XCTAssertTrue(storeEmptyHover.isExpanded)

        let req2 = makeRequest(id: "req-hover-2", kind: .permission, cwd: "/Users/dev/projectA", projectName: "projectA")
        storeEmptyHover.enqueueInteraction(req2)
        storeEmptyHover.respondToInteraction(InteractionResponse(requestId: req2.requestId, action: .allow))
        XCTAssertTrue(storeEmptyHover.isExpanded, "无待审批时悬停手动浏览，不应被后续到达的交互顺带自动收起")
    }

    func testRecentlyRespondedInteractionGracePeriodAndFallbackExclusion() throws {
        let store = makeStore()
        let ws = try makeWaveWorkspace(
            id: "ws-grace",
            name: "projectA",
            cwd: "/Users/dev/projectA",
            isBusy: true,
            waveRunning: true
        )
        store.applySnapshot(sessions: [], workspaces: [ws])
        let wave = try XCTUnwrap(store.workspaces.first?.waves.first)

        // 1. fallbackNative 不触发乐观冷却
        let fallbackReq = InteractionRequest(
            requestId: "req-fallback",
            kind: .permission,
            agentType: "pi",
            sessionId: wave.primarySessionId,
            cwd: "/Users/dev/projectA",
            projectName: "projectA",
            toolName: "bash",
            command: "ls"
        )
        store.enqueueInteraction(fallbackReq)
        store.respondToInteraction(InteractionResponse(requestId: fallbackReq.requestId, action: .fallbackNative))
        XCTAssertFalse(store.hasRecentlyRespondedInteraction(for: wave))

        // 2. allow 触发乐观冷却，且超过 2.5s 宽限期后失效
        let allowReq = InteractionRequest(
            requestId: "req-allow",
            kind: .permission,
            agentType: "pi",
            sessionId: wave.primarySessionId,
            cwd: "/Users/dev/projectA",
            projectName: "projectA",
            toolName: "bash",
            command: "swift test"
        )
        store.enqueueInteraction(allowReq)
        store.respondToInteraction(InteractionResponse(requestId: allowReq.requestId, action: .allow))
        XCTAssertTrue(store.hasRecentlyRespondedInteraction(for: wave))
        XCTAssertFalse(
            store.hasRecentlyRespondedInteraction(
                for: wave,
                now: Date().addingTimeInterval(3.0)
            )
        )
    }

    // MARK: - Action Delivery Receipt & Micro-Peek

    func testRespondToInteractionDiffFeedbackPresentsActionReceiptPeekWhenCollapsed() throws {
        let store = makeStore()
        store.setConnectedRunningForTesting(true)
        store.setCompletionPeekEnabled(false)
        store.setAutoExpandOnApproval(false)

        let ws = try makeWorkspace(id: "ws-diff-peek", name: "agentBuild", cwd: "/Users/dev/agentBuild", isBusy: true)
        store.applySnapshot(sessions: [], workspaces: [ws])

        let req = makeRequest(
            id: "req-diff-feedback",
            kind: .permission,
            cwd: "/Users/dev/agentBuild",
            projectName: "agentBuild"
        )
        store.enqueueInteraction(req)
        XCTAssertFalse(store.isExpanded)

        let wrappedFeedback = "用户在改动审阅浮窗退回了本次操作并给出修改意见：「任何开发任务, 不要写单测」。请不要中止任务，直接按此意见修改并重新验证后再继续。"
        store.respondToInteraction(
            InteractionResponse(
                requestId: req.requestId,
                action: .deny,
                reason: wrappedFeedback
            )
        )

        XCTAssertFalse(store.isExpanded)
        let peek = try XCTUnwrap(store.completionPeek, "即使关闭了 completionPeekEnabled，用户操作的交付回执微展条也应显示")
        XCTAssertEqual(peek.kind, .actionReceipt)
        XCTAssertEqual(peek.actionRequestId, req.requestId)
        XCTAssertEqual(peek.receiptBadgeText, "已送达")
        XCTAssertEqual(peek.subtitle, "修改意见：「任何开发任务, 不要写单测」")
        XCTAssertEqual(peek.tone, .warn)
        XCTAssertEqual(peek.customLingerSeconds, 2.6)

        // 后续快照显示工作区仍在忙碌推进，不得把操作回执误当成旧完工微展给清掉
        store.applySnapshot(sessions: [], workspaces: [ws])
        XCTAssertEqual(store.completionPeek?.actionRequestId, req.requestId)
    }

    func testRespondToInteractionInAutoExpandedDrawerTransitionsDirectlyToReceiptPeek() throws {
        let store = makeStore()
        store.setConnectedRunningForTesting(true)

        let ws = try makeWorkspace(id: "ws-qa-peek", name: "agentBuild", cwd: "/Users/dev/agentBuild", isBusy: true)
        store.applySnapshot(sessions: [], workspaces: [ws])

        let req = makeRequest(
            id: "req-qa-answer",
            kind: .question,
            cwd: "/Users/dev/agentBuild",
            projectName: "agentBuild"
        )
        store.enqueueInteraction(req)
        XCTAssertTrue(store.isExpanded)

        store.respondToInteraction(
            InteractionResponse(
                requestId: req.requestId,
                action: .answer,
                answers: [
                    InteractionAnswer(
                        questionIndex: 0,
                        selectedOptions: ["Option A"],
                        customText: "优先最小改动"
                    )
                ]
            )
        )

        XCTAssertFalse(store.isExpanded)
        let peek = try XCTUnwrap(store.completionPeek)
        XCTAssertEqual(peek.kind, .actionReceipt)
        XCTAssertEqual(peek.actionRequestId, req.requestId)
        XCTAssertEqual(peek.receiptBadgeText, "已回复")
        XCTAssertEqual(peek.tone, .success)
        XCTAssertEqual(peek.subtitle, "已选：Option A · 优先最小改动")
        XCTAssertEqual(peek.customLingerSeconds, 2.6)
    }

    func testRespondToInteractionKeepsDrawerOpenAndShowsToastWhenPinnedOrMorePending() throws {
        // Case 1: 队列仍有下一项待确认时，抽屉保持展开并弹轻量 Toast（不设置微展条）
        let storeMulti = makeStore()
        storeMulti.setConnectedRunningForTesting(true)
        let ws = try makeWorkspace(id: "ws-stay-open", name: "agentBuild", cwd: "/Users/dev/agentBuild")
        storeMulti.applySnapshot(sessions: [], workspaces: [ws])

        let req1 = makeRequest(id: "req-multi-1", kind: .permission, cwd: "/Users/dev/agentBuild", projectName: "agentBuild")
        let req2 = makeRequest(id: "req-multi-2", kind: .permission, cwd: "/Users/dev/agentBuild", projectName: "agentBuild")
        storeMulti.enqueueInteraction(req1)
        storeMulti.enqueueInteraction(req2)
        XCTAssertTrue(storeMulti.isExpanded)

        storeMulti.respondToInteraction(InteractionResponse(requestId: req1.requestId, action: .allow))
        XCTAssertTrue(storeMulti.isExpanded)
        XCTAssertNil(storeMulti.completionPeek)
        let multiToast = try XCTUnwrap(storeMulti.toastMessage)
        XCTAssertTrue(multiToast.contains("已放行"), "Toast 应包含动作摘要，实际：\(multiToast)")
        XCTAssertTrue(multiToast.contains("剩余 1 项待确认"), "Toast 应提示剩余待确认数，实际：\(multiToast)")

        // Case 2: 抽屉被钉住时，处理完最后一项也保持展开并用 Toast 回执
        let storePinned = makeStore()
        storePinned.setConnectedRunningForTesting(true)
        storePinned.applySnapshot(sessions: [], workspaces: [ws])
        let reqPin = makeRequest(id: "req-pin-toast", kind: .permission, cwd: "/Users/dev/agentBuild", projectName: "agentBuild")
        storePinned.enqueueInteraction(reqPin)
        storePinned.togglePinned()
        XCTAssertTrue(storePinned.isPinned)

        storePinned.respondToInteraction(InteractionResponse(requestId: reqPin.requestId, action: .allow))
        XCTAssertTrue(storePinned.isExpanded)
        XCTAssertNil(storePinned.completionPeek)
        let pinnedToast = try XCTUnwrap(storePinned.toastMessage)
        XCTAssertTrue(pinnedToast.contains("已放行"), "钉住态应通过 Toast 反馈，实际：\(pinnedToast)")
    }

    func testInteractionResponseAckFailureUpgradesReceiptToFailed() throws {
        let store = makeStore()
        store.setConnectedRunningForTesting(true)

        let ws = try makeWorkspace(id: "ws-ack-fail", name: "agentBuild", cwd: "/Users/dev/agentBuild")
        store.applySnapshot(sessions: [], workspaces: [ws])

        let req = makeRequest(id: "req-ack-fail", kind: .permission, cwd: "/Users/dev/agentBuild", projectName: "agentBuild")
        store.enqueueInteraction(req)
        XCTAssertTrue(store.isExpanded)

        store.respondToInteraction(InteractionResponse(requestId: req.requestId, action: .allow))
        XCTAssertFalse(store.isExpanded)
        XCTAssertEqual(store.completionPeek?.tone, .success)

        store.handle(.ack(requestType: "interaction_response", ok: false, detail: "request expired", ts: 1_759_260_150_000))
        let failedPeek = try XCTUnwrap(store.completionPeek)
        XCTAssertEqual(failedPeek.kind, .actionReceipt)
        XCTAssertEqual(failedPeek.tone, .failed)
        XCTAssertEqual(failedPeek.receiptBadgeText, "未送达")
        XCTAssertTrue(failedPeek.subtitle.contains("request expired"), "失败回执应透传错误原因，实际：\(failedPeek.subtitle)")
        XCTAssertEqual(failedPeek.customLingerSeconds, 4.0)
    }

    func testActionReceiptPeekOffscreenRender() {
        let warnReceipt = PulseStore.CompletionPeekState(
            id: "render-warn-receipt",
            workspaceId: "ws-1",
            externalTaskId: nil,
            agentType: "codex",
            title: "已送达 · TRA-1850",
            subtitle: "修改意见：「请补充边界单测并再跑一次校验」",
            completedCount: 1,
            remainingBusyCount: 0,
            tone: .warn,
            cwd: "/Users/dev/agentBuild",
            sessionId: "sess-1",
            projectName: "TRA-1850",
            kind: .actionReceipt,
            actionRequestId: "req-render-1",
            receiptBadgeText: "已送达",
            receiptSymbolName: "arrow.uturn.backward.circle.fill",
            customLingerSeconds: 2.6
        )
        let warnBar = CompletionPeekBarView(
            peek: warnReceipt,
            onTap: {},
            onJumpToHost: {}
        )
        .frame(width: 410, height: NotchGeometry.completionPeekShelfHeight)
        .background(Color.black)
        .environment(\.colorScheme, .dark)

        let warnRenderer = ImageRenderer(content: warnBar)
        warnRenderer.scale = 2.0
        XCTAssertNotNil(warnRenderer.cgImage, "CompletionPeekBarView (.actionReceipt warn) 应可正常离屏渲染")

        let failedReceipt = PulseStore.CompletionPeekState(
            id: "render-failed-receipt",
            workspaceId: "ws-1",
            externalTaskId: nil,
            agentType: "claude-code",
            title: "未送达 · agentBuild",
            subtitle: "request expired",
            completedCount: 1,
            remainingBusyCount: 0,
            tone: .failed,
            cwd: "/Users/dev/agentBuild",
            sessionId: "sess-2",
            projectName: "agentBuild",
            kind: .actionReceipt,
            actionRequestId: "req-render-2",
            receiptBadgeText: "未送达",
            receiptSymbolName: "exclamationmark.triangle.fill",
            customLingerSeconds: 4.0
        )
        let failedBar = CompletionPeekBarView(
            peek: failedReceipt,
            onTap: {},
            onJumpToHost: {}
        )
        .frame(width: 410, height: NotchGeometry.completionPeekShelfHeight)
        .background(Color.black)
        .environment(\.colorScheme, .dark)

        let failedRenderer = ImageRenderer(content: failedBar)
        failedRenderer.scale = 2.0
        XCTAssertNotNil(failedRenderer.cgImage, "CompletionPeekBarView (.actionReceipt failed) 应可正常离屏渲染")
    }

    func testContextDisplayModeDefaultsAndPersists() {
        let defaults = makeIsolatedDefaults()
        let store = makeStore(userDefaults: defaults)
        XCTAssertEqual(store.contextDisplayMode, .ringPercent, "默认应仅显示百分比圆环")

        store.setContextDisplayMode(.ringPercentTokens)
        XCTAssertEqual(store.contextDisplayMode, .ringPercentTokens)
        XCTAssertEqual(
            defaults.string(forKey: VigilPreferenceKeys.contextDisplayMode),
            ContextDisplayMode.ringPercentTokens.rawValue
        )

        let restored = makeStore(userDefaults: defaults)
        XCTAssertEqual(restored.contextDisplayMode, .ringPercentTokens)

        restored.setContextDisplayMode(.hidden)
        XCTAssertEqual(restored.contextDisplayMode, .hidden)
        XCTAssertEqual(
            defaults.string(forKey: VigilPreferenceKeys.contextDisplayMode),
            ContextDisplayMode.hidden.rawValue
        )
    }

    func testPeekTopBarExpandHitRectCoversTopBarOnly() {
        let metrics = NotchMetrics(
            screenFrame: CGRect(x: 0, y: 0, width: 1440, height: 900),
            hasNotch: true,
            notchWidth: 180,
            notchHeight: 32,
            collapsedSize: CGSize(width: 252, height: 32),
            expandedSize: NotchGeometry.expandedSize
        )

        for isRollover in [false, true] {
            let peekRect = NotchGeometry.peekHitRect(for: metrics, horizontalOffset: 0, isRollover: isRollover)
            let topBarRect = NotchGeometry.peekTopBarExpandHitRect(for: metrics, horizontalOffset: 0, isRollover: isRollover)

            XCTAssertEqual(topBarRect.minX, peekRect.minX, accuracy: 0.001)
            XCTAssertEqual(topBarRect.width, peekRect.width, accuracy: 0.001)
            XCTAssertEqual(topBarRect.maxY, peekRect.maxY, accuracy: 0.001)
            XCTAssertEqual(topBarRect.height, max(28, metrics.notchHeight) + 4, accuracy: 0.001)

            let topBarPoint = CGPoint(x: topBarRect.midX, y: metrics.screenFrame.maxY - metrics.notchHeight / 2)
            XCTAssertTrue(topBarRect.contains(topBarPoint))
            XCTAssertTrue(peekRect.contains(topBarPoint))

            let bodyPoint = CGPoint(x: peekRect.midX, y: metrics.screenFrame.maxY - metrics.notchHeight - 12)
            XCTAssertTrue(peekRect.contains(bodyPoint))
            XCTAssertFalse(topBarRect.contains(bodyPoint))
        }
    }
}
