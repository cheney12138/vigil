import AppKit
import Foundation
import XCTest

@testable import AgentPulseNotch

@MainActor
final class AntigravityWayAInteractionTests: XCTestCase {
    private var createdSuiteNames: [String] = []

    override func tearDown() {
        for suiteName in createdSuiteNames {
            UserDefaults(suiteName: suiteName)?.removePersistentDomain(forName: suiteName)
        }
        createdSuiteNames.removeAll()
        super.tearDown()
    }

    private func makeStore() -> PulseStore {
        let suiteName = "AntigravityWayATests.\(UUID().uuidString)"
        createdSuiteNames.append(suiteName)
        let defaults = UserDefaults(suiteName: suiteName)!
        defaults.removePersistentDomain(forName: suiteName)
        return PulseStore(
            socketPath: "/tmp/agent-pulse-way-a-\(UUID().uuidString).sock",
            userDefaults: defaults
        )
    }

    private func makeAntigravityWaitingSession(
        sessionId: String,
        parentSessionId: String? = nil,
        toolName: String = "run_command",
        detail: String = "swift test",
        requiresApprovalHint: Bool = true,
        waitingPrompt: String? = "等待确认命令执行"
    ) throws -> LiveSessionSnapshot {
        let parentField = parentSessionId.map { "\"parentSessionId\": \"\($0)\"," } ?? ""
        let json = """
        {
          "sessionId": "\(sessionId)",
          \(parentField)
          "agentType": "antigravity",
          "cwd": "/Users/dev/projectA",
          "projectName": "projectA",
          "isActive": true,
          "lastActivityAt": 1759260120000,
          "liveState": "waiting_user",
          "headline": "running",
          "waitingPrompt": "\(waitingPrompt ?? "")",
          "activeTool": {
            "toolName": "\(toolName)",
            "startedAt": 1759260120000,
            "detail": "\(detail)",
            "callId": "call-\(sessionId)",
            "requiresApprovalHint": \(requiresApprovalHint ? "true" : "false")
          },
          "projection": {
            "sessionId": "\(sessionId)",
            "agentType": "antigravity",
            "cwd": "/Users/dev/projectA",
            "lifecycleState": "waiting_user",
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

    func testStaticWayAPolicyHelpers() {
        XCTAssertFalse(AntigravityAXApprovalBridge.enableHeuristicBackgroundSynthesis)
        XCTAssertFalse(AntigravityAXApprovalBridge.shouldPresentMountedHostCard(isAntigravityFrontmost: true))
        XCTAssertTrue(AntigravityAXApprovalBridge.shouldPresentMountedHostCard(isAntigravityFrontmost: false))
        XCTAssertEqual(AntigravityAXApprovalBridge.resolvedNativePresentationMode(), .openHostOnly)

        // Prompt card 3 处遗留 UI 清理策略断言
        XCTAssertTrue(InteractionPromptCard.shouldShowRulesButton(origin: .vigilPolicyHook))
        XCTAssertFalse(InteractionPromptCard.shouldShowRulesButton(origin: .hostNativePrompt))

        XCTAssertFalse(InteractionPromptCard.shouldShowTopFallbackButton(origin: .vigilPolicyHook, mode: .policyGate))
        XCTAssertFalse(InteractionPromptCard.shouldShowTopFallbackButton(origin: .hostNativePrompt, mode: .openHostOnly))
        XCTAssertTrue(InteractionPromptCard.shouldShowTopFallbackButton(origin: .hostNativePrompt, mode: .hostPermission))
        XCTAssertTrue(InteractionPromptCard.shouldShowTopFallbackButton(origin: .hostNativePrompt, mode: .singleSelect))

        XCTAssertEqual(
            InteractionPromptCard.openHostOnlyNoticeText(isAccessibilityTrusted: true),
            "Antigravity 原生权限请求，请点下方按钮切回原窗口确认"
        )
        XCTAssertEqual(
            InteractionPromptCard.openHostOnlyNoticeText(isAccessibilityTrusted: false),
            "未开启辅助功能，无法读取原窗口确认状态，请切回原窗口查看"
        )
    }

    func testUnmountedWaitingUserWithoutPhysicalAxCardNeverSynthesizesForOrdinaryCommands() async throws {
        XCTAssertFalse(AntigravityAXApprovalBridge.enableHeuristicBackgroundSynthesis)
        XCTAssertTrue(AntigravityAXApprovalBridge.enableExplicitApprovalUnmountedReminder)

        for (frontmost, trusted) in [(false, true), (false, false), (true, true)] {
            let store = makeStore()
            store.autoRetryEnabled = false
            let bridge = AntigravityAXApprovalBridge(store: store)
            bridge.skipLiveAXTreeScanForTesting = true
            bridge.backgroundSynthesisDwellSeconds = 0
            bridge.mockAntigravityFrontmostForTesting = frontmost
            bridge.mockAccessibilityTrustedForTesting = trusted
            bridge.mockScanObservationForTesting = (mountedConversationIds: ["agy-other-panel"], isTurboModeDetected: false)
            bridge.mockApprovalCardsForTesting = []

            let session = try makeAntigravityWaitingSession(
                sessionId: "agy-ordinary-\(frontmost)-\(trusted)",
                toolName: "run_command",
                detail: "mcak dev",
                requiresApprovalHint: false,
                waitingPrompt: "等待确认命令执行"
            )
            store.applySnapshot(sessions: [session], workspaces: [])

            await bridge.performSingleScanForTesting()

            XCTAssertTrue(
                store.pendingInteractions.isEmpty,
                "普通命令（requiresApprovalHint=false）在无物理 AX 卡时绝不得合成后台假卡 (frontmost=\(frontmost), trusted=\(trusted))"
            )
            XCTAssertEqual(
                store.sessions.first(where: { $0.sessionId == session.sessionId })?.liveState,
                .executingTool,
                "普通未提权工具在无真实 AX 弹窗时，状态应降噪为 executingTool"
            )
        }
    }

    func testExplicitBypassSandboxSubagentAndCrossAppReminderShowsOpenHostOnlyCard() async throws {
        let store = makeStore()
        store.autoRetryEnabled = false
        let bridge = AntigravityAXApprovalBridge(store: store)
        bridge.skipLiveAXTreeScanForTesting = true
        bridge.backgroundSynthesisDwellSeconds = 0.05
        bridge.mockAccessibilityTrustedForTesting = true
        bridge.mockScanObservationForTesting = (mountedConversationIds: ["agy-main-1"], isTurboModeDetected: false)
        bridge.mockApprovalCardsForTesting = []

        // 1) 主对话在前台、子代理未挂载且带 requiresApprovalHint=true：
        //    dwell 前不抢跑，过 dwell 后弹出 .openHostOnly 提醒卡，且会话保持 waitingUser
        bridge.mockAntigravityFrontmostForTesting = true
        let subagent = try makeAntigravityWaitingSession(
            sessionId: "agy-sub-1",
            parentSessionId: "agy-main-1",
            toolName: "run_command",
            detail: "npx vitest run tests/adapters/p1-policy-and-steering.test.ts",
            requiresApprovalHint: true,
            waitingPrompt: "等待你在宿主窗口确认命令执行"
        )
        store.applySnapshot(sessions: [subagent], workspaces: [])
        await bridge.performSingleScanForTesting()
        XCTAssertTrue(
            store.pendingInteractions.isEmpty,
            "未过 dwell 防抖前不得提前弹出未挂载提醒"
        )

        try await Task.sleep(nanoseconds: 80_000_000)
        await bridge.performSingleScanForTesting()

        let subCard = try XCTUnwrap(
            store.pendingInteractions.first(where: { $0.sessionId == "agy-sub-1" }),
            "已过 dwell 的未挂载提权子代理会话应推送 .openHostOnly 提醒卡"
        )
        XCTAssertEqual(subCard.origin, .hostNativePrompt)
        XCTAssertEqual(subCard.transport, .backgroundHint)
        XCTAssertEqual(subCard.presentationMode, .openHostOnly)
        XCTAssertEqual(
            store.sessions.first(where: { $0.sessionId == "agy-sub-1" })?.liveState,
            .waitingUser
        )

        // 2) 用户切到 Antigravity 另一个面板（agy-main-1 在前台可见且无 AX 卡，agy-bg-tab-2 被 Electron 卸载 DOM）
        let mountedMainSession = try makeAntigravityWaitingSession(
            sessionId: "agy-main-1",
            toolName: "run_command",
            detail: "mcak dev",
            requiresApprovalHint: true,
            waitingPrompt: "等待你在宿主窗口确认命令执行"
        )
        let unmountedBgMainSession = try makeAntigravityWaitingSession(
            sessionId: "agy-bg-tab-2",
            toolName: "read_file",
            detail: "/Users/qianyuchen/.agent-pulse/usage-ledger.jsonl",
            requiresApprovalHint: true,
            waitingPrompt: "等待你在宿主窗口确认文件读取权限"
        )
        store.applySnapshot(sessions: [mountedMainSession, unmountedBgMainSession], workspaces: [])
        bridge.mockAntigravityFrontmostForTesting = true
        await bridge.performSingleScanForTesting()
        XCTAssertNil(
            store.pendingInteractions.first(where: { $0.sessionId == "agy-main-1" }),
            "已挂载的主会话无物理 AX 弹窗时，以物理 DOM 为真源不合成假卡"
        )
        XCTAssertEqual(
            store.sessions.first(where: { $0.sessionId == "agy-main-1" })?.liveState,
            .executingTool,
            "已挂载且无物理 AX 弹窗的会话应降噪回 executingTool"
        )

        try await Task.sleep(nanoseconds: 80_000_000)
        await bridge.performSingleScanForTesting()
        let bgTabCard = try XCTUnwrap(
            store.pendingInteractions.first(where: { $0.sessionId == "agy-bg-tab-2" }),
            "即使 Antigravity 在前台，切到别的面板导致原等待确认面板 DOM 被卸载时，仍须推送 .openHostOnly 提醒卡"
        )
        XCTAssertEqual(bgTabCard.presentationMode, .openHostOnly)
        XCTAssertEqual(bgTabCard.origin, .hostNativePrompt)
        XCTAssertEqual(bgTabCard.transport, .backgroundHint)
        XCTAssertEqual(
            store.sessions.first(where: { $0.sessionId == "agy-bg-tab-2" })?.liveState,
            .waitingUser
        )
    }

    func testForegroundMountedCardIsSilentAndDoesNotFallbackToBackgroundSynthesis() async throws {
        let store = makeStore()
        store.autoRetryEnabled = false
        let bridge = AntigravityAXApprovalBridge(store: store)
        bridge.skipLiveAXTreeScanForTesting = true
        bridge.mockAccessibilityTrustedForTesting = true
        bridge.backgroundSynthesisDwellSeconds = 0
        bridge.mockAntigravityFrontmostForTesting = true
        bridge.mockScanObservationForTesting = (mountedConversationIds: ["agy-fg-1"], isTurboModeDetected: false)
        bridge.mockApprovalCardsForTesting = [
            .init(
                headline: "Allow command execution?",
                codePreview: "swift test",
                radioTitles: ["1 Yes, allow this time", "3 Yes, and always allow", "4 No"],
                webAreaURLs: ["antigravity://workspace/c/agy-fg-1"]
            )
        ]

        let session = try makeAntigravityWaitingSession(sessionId: "agy-fg-1")
        let workspaceJson = """
        {
          "id": "ws-agy-fg-1",
          "projectName": "projectA",
          "cwd": "/Users/dev/projectA",
          "agentTypes": ["antigravity"],
          "primarySessionId": "agy-fg-1",
          "isBusy": true,
          "activeWorkerCount": 1,
          "totalSessionCount": 1,
          "health": "healthy",
          "lastActivityAt": 1759260120000,
          "headline": "waiting",
          "waves": [
            {
              "id": "wave-fg-1",
              "primarySessionId": "agy-fg-1",
              "agentTypes": ["antigravity"],
              "isRunning": true,
              "startedAt": 1759260100000,
              "workers": [
                {
                  "sessionId": "agy-fg-1",
                  "agentType": "antigravity",
                  "role": "worker",
                  "roleTitle": "Agent",
                  "promptSnippet": "run task",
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
        store.applySnapshot(sessions: [session], workspaces: [workspace])

        await bridge.performSingleScanForTesting()

        XCTAssertTrue(
            store.pendingInteractions.isEmpty,
            "AGY 在前台且审批卡已挂载在当前窗口时，灵动岛不应弹冗余卡片，也不应回落成后台合成卡"
        )
        XCTAssertEqual(
            store.sessions.first(where: { $0.sessionId == "agy-fg-1" })?.liveState,
            .waitingUser,
            "前台免打扰仅隐藏冗余弹卡，会话真实物理 AX 等待状态必须保持 waitingUser"
        )
        let displayedWave = try XCTUnwrap(store.workspaces.first?.waves.first)
        XCTAssertEqual(displayedWave.workers.first?.liveState, .waitingUser)
        XCTAssertTrue(displayedWave.hasWaitingUser, "波次状态芯片应真实显示等待确认，不能误覆写为执行工具")

        // 物理 AX 卡消失（宿主已处理/放行）但面板仍挂载 -> 立即降噪回 executingTool
        bridge.mockApprovalCardsForTesting = []
        await bridge.performSingleScanForTesting()
        XCTAssertTrue(store.pendingInteractions.isEmpty)
        XCTAssertEqual(
            store.sessions.first(where: { $0.sessionId == "agy-fg-1" })?.liveState,
            .executingTool
        )
        XCTAssertEqual(store.workspaces.first?.waves.first?.workers.first?.liveState, .executingTool)
    }

    func testSwitchingOutOfAntigravityPushesOpenHostOnlyCardAndSwitchingBackDismissesIt() async throws {
        let store = makeStore()
        store.autoRetryEnabled = false
        let bridge = AntigravityAXApprovalBridge(store: store)
        bridge.skipLiveAXTreeScanForTesting = true
        bridge.mockAccessibilityTrustedForTesting = true
        bridge.backgroundSynthesisDwellSeconds = 0
        bridge.mockScanObservationForTesting = (mountedConversationIds: ["agy-switch-1"], isTurboModeDetected: false)
        bridge.mockApprovalCardsForTesting = [
            .init(
                headline: "Allow command execution?",
                codePreview: "swift test",
                radioTitles: ["1 Yes, allow this time", "3 Yes, and always allow", "4 No"],
                webAreaURLs: ["antigravity://workspace/c/agy-switch-1"]
            )
        ]

        let session = try makeAntigravityWaitingSession(sessionId: "agy-switch-1")
        store.applySnapshot(sessions: [session], workspaces: [])

        // 1) AGY 在前台：免打扰
        bridge.mockAntigravityFrontmostForTesting = true
        await bridge.performSingleScanForTesting()
        XCTAssertTrue(store.pendingInteractions.isEmpty)

        // 2) 切去 Chrome 等其他 App：立即推送跨应用提醒，且统一收敛为 .openHostOnly
        bridge.mockAntigravityFrontmostForTesting = false
        await bridge.performSingleScanForTesting()

        let card = try XCTUnwrap(
            store.pendingInteractions.first(where: { $0.sessionId == "agy-switch-1" }),
            "切出 Antigravity 后应推送跨应用审批提醒"
        )
        XCTAssertEqual(card.origin, .hostNativePrompt)
        XCTAssertEqual(card.transport, .axMirror)
        XCTAssertEqual(card.presentationMode, .openHostOnly)
        XCTAssertEqual(
            card.resolvedPipeline,
            InteractionRequest.ResolvedApprovalPipeline(
                origin: .hostNativePrompt,
                transport: .axMirror,
                mode: .openHostOnly
            )
        )

        // 3) 切回 AGY 前台：免打扰立即消退，且不得误弹「原操作已自行完成或已在原窗口处理」Toast
        bridge.mockAntigravityFrontmostForTesting = true
        await bridge.performSingleScanForTesting()
        XCTAssertTrue(store.pendingInteractions.isEmpty, "切回 Antigravity 前台后应立即消退冗余卡片")
        XCTAssertNil(store.toastMessage, "⌘Tab 切回前台静默隐藏卡片时，不得误报外部完成 Toast")
        XCTAssertTrue(store.isInteractionSeenForTesting(card.requestId), "前台静默隐藏期间应保留 seenInteractionIds，防止切出后重复响铃")

        // 4) 再次切出 AGY 弹出 .openHostOnly 提醒卡，校验快捷键：deny 不误拒，approve 路由去原窗口
        bridge.mockAntigravityFrontmostForTesting = false
        await bridge.performSingleScanForTesting()
        XCTAssertEqual(store.pendingInteractions.count, 1)
        store.handleHotKeyAction(.deny)
        XCTAssertEqual(store.pendingInteractions.count, 1)
        store.handleHotKeyAction(.approve)
        XCTAssertTrue(store.pendingInteractions.isEmpty)
        XCTAssertEqual(store.toastMessage, "已交回原窗口处理")
    }

    func testOpenPanelRecordsInFlightCooldownSoNextPollDoesNotBounceCardBack() async throws {
        let store = makeStore()
        store.autoRetryEnabled = false
        let bridge = try XCTUnwrap(store.axApprovalBridgeForTesting)
        bridge.skipLiveAXTreeScanForTesting = true
        bridge.mockAccessibilityTrustedForTesting = true
        bridge.backgroundSynthesisDwellSeconds = 0
        bridge.mockAntigravityFrontmostForTesting = false
        bridge.mockScanObservationForTesting = (mountedConversationIds: ["agy-open-1"], isTurboModeDetected: false)
        bridge.mockApprovalCardsForTesting = [
            .init(
                headline: "Allow command execution?",
                codePreview: "swift test",
                radioTitles: ["1 Yes, allow this time", "3 Yes, and always allow", "4 No"],
                webAreaURLs: ["antigravity://workspace/c/agy-open-1"]
            )
        ]

        let session = try makeAntigravityWaitingSession(sessionId: "agy-open-1")
        store.applySnapshot(sessions: [session], workspaces: [])

        await bridge.performSingleScanForTesting()
        let card = try XCTUnwrap(store.pendingInteractions.first(where: { $0.sessionId == "agy-open-1" }))

        // 用户点击「去原窗口确认」(.openPanel)：记录桥接冷却并乐观移出卡片
        store.respondToNativeAxInteraction(requestId: card.requestId, choice: .openPanel)
        XCTAssertTrue(store.pendingInteractions.isEmpty)
        XCTAssertEqual(store.toastMessage, "已交回原窗口处理")

        // 1.2s 轮询再次触发（此时仍在非前台 / 原窗口审批卡尚未消失）：冷却期内不得反弹回卡片
        await bridge.performSingleScanForTesting()
        XCTAssertTrue(store.pendingInteractions.isEmpty, ".openPanel 后冷却期内轮询不得把同一审批卡重新弹回灵动岛")
        XCTAssertEqual(store.toastMessage, "已交回原窗口处理")
    }

    func testForegroundSuppressionResolvedInsideHostDoesNotFlashStaleExternalDismissToastWhenSwitchingAway() async throws {
        let store = makeStore()
        store.autoRetryEnabled = false
        let bridge = try XCTUnwrap(store.axApprovalBridgeForTesting)
        bridge.skipLiveAXTreeScanForTesting = true
        bridge.mockAccessibilityTrustedForTesting = true
        bridge.backgroundSynthesisDwellSeconds = 0
        bridge.mockScanObservationForTesting = (mountedConversationIds: ["agy-fg-resolve-1"], isTurboModeDetected: false)
        bridge.mockApprovalCardsForTesting = [
            .init(
                headline: "Allow command execution?",
                codePreview: "npm test",
                radioTitles: ["1 Yes, allow this time", "4 No"],
                webAreaURLs: ["antigravity://workspace/c/agy-fg-resolve-1"]
            )
        ]

        let session = try makeAntigravityWaitingSession(sessionId: "agy-fg-resolve-1")
        store.applySnapshot(sessions: [session], workspaces: [])

        // 1) 后台时弹出提醒卡
        bridge.mockAntigravityFrontmostForTesting = false
        await bridge.performSingleScanForTesting()
        let card = try XCTUnwrap(store.pendingInteractions.first)
        XCTAssertTrue(store.isInteractionSeenForTesting(card.requestId))

        // 2) ⌘Tab 切入 Antigravity 前台：静默隐藏，不弹外部消失 Toast
        bridge.mockAntigravityFrontmostForTesting = true
        await bridge.performSingleScanForTesting()
        XCTAssertTrue(store.pendingInteractions.isEmpty)
        XCTAssertNil(store.toastMessage)

        // 3) 用户在 Antigravity 内点完批准后切回其他 App：不该补弹虚假的「原操作已自行完成」Toast
        bridge.mockApprovalCardsForTesting = []
        bridge.mockAntigravityFrontmostForTesting = false
        await bridge.performSingleScanForTesting()
        XCTAssertTrue(store.pendingInteractions.isEmpty)
        XCTAssertNil(store.toastMessage)
        XCTAssertFalse(store.isInteractionSeenForTesting(card.requestId))
    }

    func testVigilPolicyGateAndHookHostsRemainDirectlyActionable() {
        let store = makeStore()

        let vigilPolicyReq = InteractionRequest(
            requestId: "req-policy-way-a",
            kind: .permission,
            agentType: "antigravity",
            sessionId: "agy-policy-1",
            cwd: "/Users/dev/projectA",
            projectName: "projectA",
            toolName: "Bash",
            command: "git push --force origin main",
            reason: "命中仓库门禁：禁止强推 main",
            origin: .vigilPolicyHook,
            transport: .protocolHook,
            presentationMode: .policyGate,
            policyRuleLabel: "protect-main-branch"
        )
        let claudeReq = InteractionRequest(
            requestId: "req-claude-way-a",
            kind: .permission,
            agentType: "claude-code",
            sessionId: "claude-1",
            cwd: "/Users/dev/projectA",
            projectName: "projectA",
            toolName: "Bash",
            command: "npm test",
            origin: .hostNativePrompt,
            transport: .protocolHook,
            presentationMode: .hostPermission
        )
        let codexReq = InteractionRequest(
            requestId: "req-codex-way-a",
            kind: .permission,
            agentType: "codex",
            sessionId: "codex-1",
            cwd: "/Users/dev/projectA",
            projectName: "projectA",
            toolName: "Bash",
            command: "cargo test",
            origin: .hostNativePrompt,
            transport: .protocolHook,
            presentationMode: .hostPermission
        )

        store.enqueueInteraction(vigilPolicyReq)
        store.enqueueInteraction(claudeReq)
        store.enqueueInteraction(codexReq)

        XCTAssertEqual(store.pendingInteractions.count, 3)
        XCTAssertEqual(
            store.pendingInteractions.first(where: { $0.requestId == "req-policy-way-a" })?.resolvedPipeline.mode,
            .policyGate
        )
        XCTAssertEqual(
            store.pendingInteractions.first(where: { $0.requestId == "req-claude-way-a" })?.resolvedPipeline.mode,
            .hostPermission
        )
        XCTAssertEqual(
            store.pendingInteractions.first(where: { $0.requestId == "req-codex-way-a" })?.resolvedPipeline.mode,
            .hostPermission
        )

        store.respondToInteraction(InteractionResponse(requestId: "req-policy-way-a", action: .allow))
        store.respondToInteraction(InteractionResponse(requestId: "req-claude-way-a", action: .allow))
        store.respondToInteraction(InteractionResponse(requestId: "req-codex-way-a", action: .deny))
        XCTAssertTrue(store.pendingInteractions.isEmpty)
    }
}
