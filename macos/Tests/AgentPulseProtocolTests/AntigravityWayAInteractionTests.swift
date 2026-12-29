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
            userDefaults: defaults,
            sceneMonitor: SceneMuteMonitor(),
            idleSecondsProvider: { 0 }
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
        XCTAssertFalse(
            AntigravityAXApprovalBridge.shouldPresentMountedHostCard(
                isAntigravityFrontmost: true,
                deferralMode: .guiOnly
            )
        )
        XCTAssertFalse(
            AntigravityAXApprovalBridge.shouldPresentMountedHostCard(
                isAntigravityFrontmost: true,
                deferralMode: .all
            )
        )
        XCTAssertTrue(
            AntigravityAXApprovalBridge.shouldPresentMountedHostCard(
                isAntigravityFrontmost: true,
                deferralMode: .off
            )
        )
        XCTAssertTrue(
            AntigravityAXApprovalBridge.shouldPresentMountedHostCard(
                isAntigravityFrontmost: false,
                deferralMode: .guiOnly
            )
        )
        XCTAssertEqual(AntigravityAXApprovalBridge.resolvedNativePresentationMode(), .hostPermission)
        XCTAssertEqual(AntigravityAXApprovalBridge.resolvedNativePresentationMode(hasMountedAxCard: true), .hostPermission)
        XCTAssertEqual(AntigravityAXApprovalBridge.resolvedNativePresentationMode(hasMountedAxCard: false), .openHostOnly)
        XCTAssertEqual(
            AntigravityAXApprovalBridge.selectRadioIndex(
                for: .deny,
                in: ["1 Yes, allow this time", "2 Yes, always allow for this conversation", "3 No"]
            ),
            2,
            "3 选项文件授权卡的 '3 No' 也必须精准命中拒绝单选框"
        )
        XCTAssertEqual(
            AntigravityAXApprovalBridge.selectRadioIndex(
                for: .deny,
                in: ["1 Allow once", "2 No, don't allow"]
            ),
            1,
            "2 选项授权卡的 '2 No, don't allow' 也必须精准命中拒绝单选框"
        )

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
            InteractionPromptCard.openHostOnlyNoticeText(
                isAccessibilityTrusted: true,
                reason: "Antigravity 位于其他桌面空间或已隐藏，无法后台静默点击"
            ),
            "Antigravity 位于其他桌面空间或已隐藏，无法后台静默点击，请点下方按钮切去确认"
        )
        XCTAssertEqual(
            InteractionPromptCard.openHostOnlyNoticeText(isAccessibilityTrusted: false),
            "开启系统「辅助功能」权限后，即可直接在灵动岛点允许/拒绝，不必切回原窗口"
        )
    }

    func testUnmountedWaitingUserWithoutPhysicalAxCardNeverSynthesizesForOrdinaryCommands() async throws {
        XCTAssertFalse(AntigravityAXApprovalBridge.enableHeuristicBackgroundSynthesis)
        XCTAssertFalse(AntigravityAXApprovalBridge.enableExplicitApprovalUnmountedReminder)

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

    func testExplicitBypassSandboxUnmountedTabAndOtherSpaceRemindWithClearReasonWhileMountedWhitelistStaysSilent() async throws {
        let store = makeStore()
        store.autoRetryEnabled = false
        let bridge = AntigravityAXApprovalBridge(store: store)
        bridge.skipLiveAXTreeScanForTesting = true
        bridge.backgroundSynthesisDwellSeconds = 0.05
        bridge.mockAccessibilityTrustedForTesting = true
        bridge.mockScanObservationForTesting = (mountedConversationIds: ["agy-main-1"], isTurboModeDetected: false)
        bridge.mockApprovalCardsForTesting = []

        // 1) 已在当前可见 DOM 挂载（agy-main-1）但物理 AX 扫描无审批卡（已被白名单自动放行）：绝不合成假卡
        let mountedWhitelistSession = try makeAntigravityWaitingSession(
            sessionId: "agy-main-1",
            toolName: "run_command",
            detail: "mcak dev",
            requiresApprovalHint: true,
            waitingPrompt: "等待你在宿主窗口确认命令执行"
        )
        // 2) 未挂载的后台 Tab（agy-bg-tab-2）即便带 BypassSandbox 标记，在从未物理扫到真实审批卡前也绝不凭空合成假卡
        //    （防止 Antigravity 云端安全审核/Always Allow 白名单排队期间误报「点回去什么都没有」）
        let unmountedBgMainSession = try makeAntigravityWaitingSession(
            sessionId: "agy-bg-tab-2",
            toolName: "run_command",
            detail: "cd macos && mcak dev",
            requiresApprovalHint: true,
            waitingPrompt: "等待你在宿主窗口确认命令授权"
        )
        store.applySnapshot(sessions: [mountedWhitelistSession, unmountedBgMainSession], workspaces: [])
        bridge.mockAntigravityFrontmostForTesting = true
        await bridge.performSingleScanForTesting()
        try await Task.sleep(nanoseconds: 80_000_000)
        await bridge.performSingleScanForTesting()

        XCTAssertTrue(
            store.pendingInteractions.isEmpty,
            "从未物理扫到真实 AX 审批卡时（无论已挂载白名单还是未挂载后台标签页），绝不得合成假卡"
        )

        // 3) 切到全屏 App / 另一个桌面 Space（mountedConversationIds 为空且非前台）：
        //    已物理验真过的审批卡 0 延迟保活为 .openHostOnly 并说明位于其他桌面空间
        let spaceStore = makeStore()
        spaceStore.autoRetryEnabled = false
        let spaceBridge = AntigravityAXApprovalBridge(store: spaceStore)
        spaceBridge.skipLiveAXTreeScanForTesting = true
        spaceBridge.backgroundSynthesisDwellSeconds = 10.0
        spaceBridge.mockAccessibilityTrustedForTesting = true
        spaceBridge.mockAntigravityFrontmostForTesting = false
        spaceBridge.mockScanObservationForTesting = (mountedConversationIds: ["agy-space-1"], isTurboModeDetected: false)
        spaceBridge.mockApprovalCardsForTesting = [
            .init(
                headline: "Allow command execution?",
                codePreview: "mcak dev",
                radioTitles: ["1 Yes, allow this time", "3 Yes, and always allow", "4 No"],
                webAreaURLs: ["antigravity://workspace/c/agy-space-1"]
            )
        ]
        let spaceSession = try makeAntigravityWaitingSession(sessionId: "agy-space-1", detail: "mcak dev")
        spaceStore.applySnapshot(sessions: [spaceSession], workspaces: [])
        await spaceBridge.performSingleScanForTesting()
        XCTAssertEqual(spaceStore.pendingInteractions.first?.presentationMode, .hostPermission)

        // 用户切入全屏 App / 另一 Space：AX 返回空窗口列表，但会话仍在 waitingUser -> 0 延迟保活为 .openHostOnly
        spaceBridge.mockScanObservationForTesting = (mountedConversationIds: [], isTurboModeDetected: false)
        spaceBridge.mockApprovalCardsForTesting = []
        await spaceBridge.performSingleScanForTesting()
        let offSpaceCard = try XCTUnwrap(
            spaceStore.pendingInteractions.first(where: { $0.sessionId == "agy-space-1" }),
            "已物理验真的审批卡在切去其他桌面空间后应立即保活，不得凭空消失"
        )
        XCTAssertEqual(offSpaceCard.presentationMode, .openHostOnly)
        XCTAssertTrue(offSpaceCard.reason?.contains("其他桌面空间") == true)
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
        store.setForegroundDeferralMode(.guiOnly)
        store.applySnapshot(sessions: [session], workspaces: [workspace])

        await bridge.performSingleScanForTesting()

        XCTAssertTrue(
            store.pendingInteractions.isEmpty,
            "开启仅桌面端退让且 AGY 在前台挂载原生审批卡时，应静默退让不推灵动岛卡"
        )
        XCTAssertFalse(store.isExpanded, "前台退让时不得自动展开灵动岛")
        XCTAssertEqual(
            store.sessions.first(where: { $0.sessionId == "agy-fg-1" })?.liveState,
            .waitingUser,
            "会话真实物理 AX 等待状态必须保持 waitingUser"
        )
        let displayedWave = try XCTUnwrap(store.workspaces.first?.waves.first)
        XCTAssertEqual(displayedWave.workers.first?.liveState, .waitingUser)
        XCTAssertTrue(displayedWave.hasWaitingUser, "波次状态芯片应真实显示等待确认，不能误覆写为执行工具")

        // 切换到「始终灵动岛（.off）」后，即使在前台也应接管展示 .hostPermission 卡片
        store.setForegroundDeferralMode(.off)
        await bridge.performSingleScanForTesting()
        let card = try XCTUnwrap(
            store.pendingInteractions.first(where: { $0.sessionId == "agy-fg-1" }),
            "关闭前台退让（始终灵动岛）后，AGY 在前台挂载原生审批卡也应呈现 .hostPermission 卡片"
        )
        XCTAssertEqual(card.origin, .hostNativePrompt)
        XCTAssertEqual(card.transport, .axMirror)
        XCTAssertEqual(card.presentationMode, .hostPermission)

        // 物理 AX 卡消失（宿主已处理/放行）但面板仍挂载 -> 立即清理卡片并降噪回 executingTool
        bridge.mockApprovalCardsForTesting = []
        await bridge.performSingleScanForTesting()
        XCTAssertTrue(store.pendingInteractions.isEmpty)
        XCTAssertEqual(
            store.sessions.first(where: { $0.sessionId == "agy-fg-1" })?.liveState,
            .executingTool
        )
        XCTAssertEqual(store.workspaces.first?.waves.first?.workers.first?.liveState, .executingTool)
    }

    func testSwitchingBetweenForegroundAndBackgroundKeepsHostPermissionCardWithoutBounce() async throws {
        let store = makeStore()
        store.autoRetryEnabled = false
        store.setForegroundDeferralMode(.guiOnly)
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

        // 1) AGY 在前台且模式为仅桌面端退让：静默退让，不推卡不展开
        bridge.mockAntigravityFrontmostForTesting = true
        await bridge.performSingleScanForTesting()
        XCTAssertTrue(store.pendingInteractions.isEmpty, "AGY 在前台且开启退让时不应推送冗余卡片")
        XCTAssertFalse(store.isExpanded)

        // 2) 切去 Chrome 等其他 App：立即由灵动岛接管呈现 .hostPermission
        bridge.mockAntigravityFrontmostForTesting = false
        await bridge.performSingleScanForTesting()
        let bgCard = try XCTUnwrap(store.pendingInteractions.first(where: { $0.sessionId == "agy-switch-1" }))
        XCTAssertEqual(bgCard.origin, .hostNativePrompt)
        XCTAssertEqual(bgCard.transport, .axMirror)
        XCTAssertEqual(bgCard.presentationMode, .hostPermission)
        XCTAssertEqual(
            bgCard.resolvedPipeline,
            InteractionRequest.ResolvedApprovalPipeline(
                origin: .hostNativePrompt,
                transport: .axMirror,
                mode: .hostPermission
            )
        )
        XCTAssertNil(store.toastMessage)

        // 3) 再次切回 AGY 前台：平滑退让隐藏卡片，不得误弹外部完成 Toast，并保留 seen 状态防回弹
        bridge.mockAntigravityFrontmostForTesting = true
        await bridge.performSingleScanForTesting()
        XCTAssertTrue(store.pendingInteractions.isEmpty)
        XCTAssertNil(store.toastMessage)
        XCTAssertTrue(store.isInteractionSeenForTesting(bgCard.requestId))
        XCTAssertFalse(store.isExpanded, "切回 AGY 前台退让时应自动收起灵动岛")

        // 3.5) 没在 AGY 内处理又第二次切走：必须可靠重新弹出灵动岛（修复二次切走不弹 Bug）
        bridge.mockAntigravityFrontmostForTesting = false
        await bridge.performSingleScanForTesting()
        XCTAssertEqual(store.pendingInteractions.first?.requestId, bgCard.requestId)
        XCTAssertTrue(store.isExpanded, "切回 AGY 未处理再次切走时，灵动岛必须重新展开提醒")

        // 切回 AGY 以便验证步骤 4（宿主内处理完再切走）
        bridge.mockAntigravityFrontmostForTesting = true
        await bridge.performSingleScanForTesting()
        XCTAssertTrue(store.pendingInteractions.isEmpty)

        // 4) 切去其他 App 且宿主内已点完批准后：卡片清理且 seenInteractionIds 清理
        bridge.mockAntigravityFrontmostForTesting = false
        bridge.mockApprovalCardsForTesting = []
        await bridge.performSingleScanForTesting()
        XCTAssertTrue(store.pendingInteractions.isEmpty)
        XCTAssertFalse(store.isInteractionSeenForTesting(bgCard.requestId))
    }

    func testForegroundMountedApprovalSuppressesNativeWaitingUserStrip() throws {
        let store = makeStore()
        store.setForegroundDeferralMode(.guiOnly)
        store.frontmostAppOverrideForTesting = (bundleId: "com.google.antigravity", appName: "Antigravity")
        let session = try makeAntigravityWaitingSession(sessionId: "agy-fg-strip-1")
        let workspaceJson = """
        {
          "id": "ws-fg-strip-1",
          "projectName": "projectA",
          "cwd": "/Users/dev/projectA",
          "agentTypes": ["antigravity"],
          "primarySessionId": "agy-fg-strip-1",
          "isBusy": true,
          "activeWorkerCount": 1,
          "totalSessionCount": 1,
          "health": "healthy",
          "lastActivityAt": 1759260120000,
          "headline": "waiting",
          "waves": [
            {
              "id": "wave-fg-strip-1",
              "primarySessionId": "agy-fg-strip-1",
              "agentTypes": ["antigravity"],
              "isRunning": true,
              "startedAt": 1759260100000,
              "workers": [
                {
                  "sessionId": "agy-fg-strip-1",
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
        store.updateAntigravityMountObservation(
            mountedCleanSessionIds: [],
            allMountedSessionIds: ["agy-fg-strip-1"],
            mountedApprovalSessionIds: ["agy-fg-strip-1"],
            isTurboMode: false
        )
        let wave = try XCTUnwrap(store.workspaces.first?.waves.first)

        XCTAssertTrue(
            store.isWaveWaitingUserSuppressedByForeground(wave, in: workspace),
            "AGY 在前台且物理审批卡已挂载在眼前时，应抑制卡片内冗余的『去原窗口确认』蓝条"
        )
        store.frontmostAppOverrideForTesting = (bundleId: "com.google.Chrome", appName: "Google Chrome")
        XCTAssertFalse(store.isWaveWaitingUserSuppressedByForeground(wave, in: workspace))
        store.frontmostAppOverrideForTesting = (bundleId: "com.google.antigravity", appName: "Antigravity")
        store.setForegroundDeferralMode(.off)
        XCTAssertFalse(store.isWaveWaitingUserSuppressedByForeground(wave, in: workspace))
    }

    func testWaitingUserAutoExpandDefersWhenDesktopHostIsFrontmost() throws {
        let store = makeStore()
        store.autoExpandOnApproval = true
        store.setForegroundDeferralMode(.guiOnly)
        store.frontmostAppOverrideForTesting = (bundleId: "com.google.antigravity", appName: "Antigravity")
        store.updateAntigravityMountObservation(
            mountedCleanSessionIds: ["agy-wait-1"],
            allMountedSessionIds: ["agy-wait-1"],
            mountedApprovalSessionIds: [],
            isTurboMode: false
        )

        let sessionJson = """
        {
          "sessionId": "agy-wait-1",
          "agentType": "antigravity",
          "projectName": "agentBuild",
          "cwd": "/Users/dev/agentBuild",
          "isActive": true,
          "liveState": "waiting_user",
          "waitingPrompt": "等待你回答问题",
          "activeTool": {
            "toolName": "ask_question",
            "toolUseId": "call-ask-1",
            "startedAt": 1759260120000
          },
          "lastActivityAt": 1759260120000
        }
        """
        let session = try JSONDecoder().decode(LiveSessionSnapshot.self, from: Data(sessionJson.utf8))
        let workspaceJson = """
        {
          "id": "ws-wait-1",
          "projectName": "agentBuild",
          "cwd": "/Users/dev/agentBuild",
          "agentTypes": ["antigravity"],
          "primarySessionId": "agy-wait-1",
          "isBusy": true,
          "activeWorkerCount": 1,
          "totalSessionCount": 1,
          "health": "healthy",
          "lastActivityAt": 1759260120000,
          "headline": "等待回答",
          "waves": [
            {
              "id": "wave-wait-1",
              "primarySessionId": "agy-wait-1",
              "agentTypes": ["antigravity"],
              "isRunning": true,
              "startedAt": 1759260100000,
              "workers": [
                {
                  "sessionId": "agy-wait-1",
                  "agentType": "antigravity",
                  "role": "worker",
                  "roleTitle": "Agent",
                  "promptSnippet": "ask question",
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

        // 1) Antigravity 在前台且当前面板已挂载：waiting_user 退让，绝不自动展开灵动岛
        store.applySnapshot(sessions: [session], workspaces: [workspace])
        XCTAssertFalse(store.isExpanded, "前台宿主已退让时，waiting_user 不得自动展开灵动岛")

        // 2) 切去 Chrome 等其他 App：立即自动展开提醒用户
        store.frontmostAppOverrideForTesting = (bundleId: "com.google.Chrome", appName: "Google Chrome")
        store.reevaluateWaitingUserAutoExpandForTesting()
        XCTAssertTrue(store.isExpanded, "切去后台后，仍在等待用户的任务应自动展开灵动岛提醒")

        // 3) 切回 Antigravity 前台：自动收起灵动岛避免遮挡
        store.frontmostAppOverrideForTesting = (bundleId: "com.google.antigravity", appName: "Antigravity")
        store.reevaluateWaitingUserAutoExpandForTesting()
        XCTAssertFalse(store.isExpanded, "切回前台宿主后，因 waiting_user 自动展开的灵动岛应自动收起")

        // 4) 改为「始终灵动岛（.off）」后，即使在前台也自动展开
        store.setForegroundDeferralMode(.off)
        XCTAssertTrue(store.isExpanded, "关闭前台退让（始终灵动岛）后应自动展开")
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
        store.autoExpandOnApproval = false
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

        // 2) ⌘Tab 切入 Antigravity 前台：触发前台退让隐藏灵动岛卡片，不弹虚假外部消失 Toast
        bridge.mockAntigravityFrontmostForTesting = true
        await bridge.performSingleScanForTesting()
        XCTAssertTrue(store.pendingInteractions.isEmpty)
        XCTAssertNil(store.toastMessage)

        // 3) 用户在 Antigravity 内点完批准后切回其他 App：未展开状态不该补弹虚假的外部完成 Toast
        bridge.mockApprovalCardsForTesting = []
        bridge.mockAntigravityFrontmostForTesting = false
        await bridge.performSingleScanForTesting()
        XCTAssertTrue(store.pendingInteractions.isEmpty)
        XCTAssertNil(store.toastMessage)
        XCTAssertFalse(store.isInteractionSeenForTesting(card.requestId))
    }

    private func waitUntil(
        timeoutNs: UInt64 = 1_000_000_000,
        condition: @MainActor () -> Bool
    ) async {
        let deadline = DispatchTime.now().uptimeNanoseconds + timeoutNs
        while !condition() && DispatchTime.now().uptimeNanoseconds < deadline {
            await Task.yield()
            try? await Task.sleep(nanoseconds: 5_000_000)
        }
    }

    func testMountedCardDirectClickAllowOnceAlwaysAndDenySucceedsWithoutSwitchingWindow() async throws {
        let store = makeStore()
        store.autoRetryEnabled = false
        let bridge = try XCTUnwrap(store.axApprovalBridgeForTesting)
        bridge.skipLiveAXTreeScanForTesting = true
        bridge.mockAccessibilityTrustedForTesting = true
        bridge.backgroundSynthesisDwellSeconds = 0
        bridge.mockAntigravityFrontmostForTesting = false

        var recordedCalls: [(choice: NativeAxApprovalChoice, requestId: String, radioIndex: Int?)] = []
        bridge.mockDirectClickExecutorForTesting = { choice, requestId, radioIndex in
            recordedCalls.append((choice, requestId, radioIndex))
            return .succeeded
        }

        let cases: [(sessionId: String, choice: NativeAxApprovalChoice, expectedRadioIndex: Int, expectedBadge: String)] = [
            ("agy-direct-once", .allowOnce, 0, "已放行"),
            ("agy-direct-always", .allowAlways, 1, "原窗口永久允许"),
            ("agy-direct-deny", .deny, 2, "已拦截"),
        ]

        for testCase in cases {
            bridge.mockScanObservationForTesting = (mountedConversationIds: [testCase.sessionId], isTurboModeDetected: false)
            bridge.mockApprovalCardsForTesting = [
                .init(
                    headline: "Allow command execution?",
                    codePreview: "swift test --filter \(testCase.sessionId)",
                    radioTitles: ["1 Yes, allow this time", "3 Yes, and always allow", "4 No"],
                    webAreaURLs: ["antigravity://workspace/c/\(testCase.sessionId)"]
                )
            ]
            let session = try makeAntigravityWaitingSession(
                sessionId: testCase.sessionId,
                detail: "swift test --filter \(testCase.sessionId)"
            )
            store.applySnapshot(sessions: [session], workspaces: [])
            await bridge.performSingleScanForTesting()

            let card = try XCTUnwrap(store.pendingInteractions.first(where: { $0.sessionId == testCase.sessionId }))
            XCTAssertEqual(card.presentationMode, .hostPermission)

            let expectedCallCount = recordedCalls.count + 1
            store.respondToNativeAxInteraction(requestId: card.requestId, choice: testCase.choice)
            await waitUntil { recordedCalls.count == expectedCallCount && store.completionPeek?.kind == .actionReceipt }

            XCTAssertEqual(recordedCalls.last?.choice, testCase.choice)
            XCTAssertEqual(recordedCalls.last?.requestId, card.requestId)
            XCTAssertEqual(recordedCalls.last?.radioIndex, testCase.expectedRadioIndex)
            XCTAssertEqual(store.completionPeek?.kind, .actionReceipt)
            XCTAssertEqual(store.completionPeek?.actionRequestId, card.requestId)
            XCTAssertEqual(store.completionPeek?.receiptBadgeText, testCase.expectedBadge)
            XCTAssertTrue(bridge.mockFallbackPanelActivatedRequestIdsForTesting.isEmpty)
            XCTAssertTrue(store.pendingInteractions.isEmpty)

            bridge.mockApprovalCardsForTesting = []
            await bridge.performSingleScanForTesting()
        }
    }

    func testMountedCardDirectClickFallsBackToHostWindowWhenVerificationFails() async throws {
        let store = makeStore()
        store.autoRetryEnabled = false
        let bridge = try XCTUnwrap(store.axApprovalBridgeForTesting)
        bridge.skipLiveAXTreeScanForTesting = true
        bridge.mockAccessibilityTrustedForTesting = true
        bridge.backgroundSynthesisDwellSeconds = 0
        bridge.mockAntigravityFrontmostForTesting = false
        bridge.mockScanObservationForTesting = (mountedConversationIds: ["agy-fallback-1"], isTurboModeDetected: false)
        bridge.mockApprovalCardsForTesting = [
            .init(
                headline: "Allow command execution?",
                codePreview: "swift test",
                radioTitles: ["1 Yes, allow this time", "3 Yes, and always allow", "4 No"],
                webAreaURLs: ["antigravity://workspace/c/agy-fallback-1"]
            )
        ]

        var executorCalled = false
        bridge.mockDirectClickExecutorForTesting = { _, _, _ in
            executorCalled = true
            return .fellBackToHostWindow
        }

        let session = try makeAntigravityWaitingSession(sessionId: "agy-fallback-1")
        store.applySnapshot(sessions: [session], workspaces: [])
        await bridge.performSingleScanForTesting()

        let card = try XCTUnwrap(store.pendingInteractions.first(where: { $0.sessionId == "agy-fallback-1" }))
        store.respondToNativeAxInteraction(requestId: card.requestId, choice: .allowOnce)
        await waitUntil {
            executorCalled
                && bridge.mockFallbackPanelActivatedRequestIdsForTesting.contains(card.requestId)
                && store.completionPeek?.receiptBadgeText == "已切原窗口"
        }

        XCTAssertTrue(executorCalled)
        XCTAssertEqual(bridge.mockFallbackPanelActivatedRequestIdsForTesting, [card.requestId])
        XCTAssertEqual(store.completionPeek?.kind, .actionReceipt)
        XCTAssertEqual(store.completionPeek?.tone, .warn)
        XCTAssertEqual(store.completionPeek?.receiptBadgeText, "已切原窗口")
        XCTAssertEqual(store.completionPeek?.subtitle, "后台点击未生效，已为你切回原窗口")
        XCTAssertTrue(store.pendingInteractions.isEmpty)

        // 冷却期内下一轮扫描不得将同一卡片反弹回灵动岛
        await bridge.performSingleScanForTesting()
        XCTAssertTrue(store.pendingInteractions.isEmpty)
    }

    func testMountedCardHotkeysDirectlyTriggerSilentAllowAndDeny() async throws {
        let store = makeStore()
        store.autoRetryEnabled = false
        let bridge = try XCTUnwrap(store.axApprovalBridgeForTesting)
        bridge.skipLiveAXTreeScanForTesting = true
        bridge.mockAccessibilityTrustedForTesting = true
        bridge.backgroundSynthesisDwellSeconds = 0
        bridge.mockAntigravityFrontmostForTesting = false

        var executedChoices: [(choice: NativeAxApprovalChoice, requestId: String, radioIndex: Int?)] = []
        bridge.mockDirectClickExecutorForTesting = { choice, requestId, radioIndex in
            executedChoices.append((choice, requestId, radioIndex))
            return .succeeded
        }

        // 1) .approve 快捷键触发静默放行 (.allowOnce)
        bridge.mockScanObservationForTesting = (mountedConversationIds: ["agy-hotkey-1"], isTurboModeDetected: false)
        bridge.mockApprovalCardsForTesting = [
            .init(
                headline: "Allow command execution?",
                codePreview: "swift test --filter hotkey1",
                radioTitles: ["1 Yes, allow this time", "3 Yes, and always allow", "4 No"],
                webAreaURLs: ["antigravity://workspace/c/agy-hotkey-1"]
            )
        ]
        let session1 = try makeAntigravityWaitingSession(sessionId: "agy-hotkey-1", detail: "swift test --filter hotkey1")
        store.applySnapshot(sessions: [session1], workspaces: [])
        await bridge.performSingleScanForTesting()

        let card1 = try XCTUnwrap(store.pendingInteractions.first(where: { $0.sessionId == "agy-hotkey-1" }))
        XCTAssertEqual(card1.presentationMode, .hostPermission)

        store.handleHotKeyAction(.approve)
        await waitUntil { executedChoices.count == 1 && store.toastMessage == "已静默放行 ✓" }
        XCTAssertEqual(executedChoices.last?.choice, .allowOnce)
        XCTAssertEqual(executedChoices.last?.requestId, card1.requestId)
        XCTAssertEqual(executedChoices.last?.radioIndex, 0)
        XCTAssertTrue(bridge.mockFallbackPanelActivatedRequestIdsForTesting.isEmpty)
        XCTAssertTrue(store.pendingInteractions.isEmpty)

        bridge.mockApprovalCardsForTesting = []
        await bridge.performSingleScanForTesting()

        // 2) .deny 快捷键触发静默拒绝 (.deny)
        bridge.mockScanObservationForTesting = (mountedConversationIds: ["agy-hotkey-2"], isTurboModeDetected: false)
        bridge.mockApprovalCardsForTesting = [
            .init(
                headline: "Allow command execution?",
                codePreview: "swift test --filter hotkey2",
                radioTitles: ["1 Yes, allow this time", "3 Yes, and always allow", "4 No"],
                webAreaURLs: ["antigravity://workspace/c/agy-hotkey-2"]
            )
        ]
        let session2 = try makeAntigravityWaitingSession(sessionId: "agy-hotkey-2", detail: "swift test --filter hotkey2")
        store.applySnapshot(sessions: [session2], workspaces: [])
        await bridge.performSingleScanForTesting()

        let card2 = try XCTUnwrap(store.pendingInteractions.first(where: { $0.sessionId == "agy-hotkey-2" }))
        XCTAssertEqual(card2.presentationMode, .hostPermission)

        store.handleHotKeyAction(.deny)
        await waitUntil { executedChoices.count == 2 && store.toastMessage == "已静默拒绝 ✓" }
        XCTAssertEqual(executedChoices.last?.choice, .deny)
        XCTAssertEqual(executedChoices.last?.requestId, card2.requestId)
        XCTAssertEqual(executedChoices.last?.radioIndex, 2)
        XCTAssertTrue(bridge.mockFallbackPanelActivatedRequestIdsForTesting.isEmpty)
        XCTAssertTrue(store.pendingInteractions.isEmpty)
    }

    func testUnmountedExplicitReminderRemainsOpenHostOnlyAndRoutesToPanel() async throws {
        let store = makeStore()
        store.autoRetryEnabled = false
        let bridge = try XCTUnwrap(store.axApprovalBridgeForTesting)
        bridge.skipLiveAXTreeScanForTesting = true
        bridge.mockAccessibilityTrustedForTesting = true
        bridge.backgroundSynthesisDwellSeconds = 0
        bridge.mockAntigravityFrontmostForTesting = false
        bridge.mockScanObservationForTesting = (mountedConversationIds: ["agy-other-panel"], isTurboModeDetected: false)
        bridge.mockApprovalCardsForTesting = []

        var directClickCalled = false
        bridge.mockDirectClickExecutorForTesting = { _, _, _ in
            directClickCalled = true
            return .succeeded
        }

        let reminder = InteractionRequest(
            requestId: "\(PulseStore.nativeAxRequestPrefix)open-host-explicit-test",
            kind: .permission,
            agentType: "antigravity",
            sessionId: "agy-unmounted-explicit",
            cwd: "/Users/dev/projectA",
            projectName: "projectA",
            toolName: "等待确认命令执行",
            command: "npx vitest run",
            origin: .hostNativePrompt,
            transport: .backgroundHint,
            presentationMode: .openHostOnly
        )
        store.syncNativeAxInteractions([reminder])
        XCTAssertEqual(reminder.presentationMode, .openHostOnly)
        XCTAssertEqual(reminder.transport, .backgroundHint)

        // deny 快捷键不得误拒 .openHostOnly 提醒卡
        store.handleHotKeyAction(.deny)
        XCTAssertEqual(store.pendingInteractions.count, 1)
        XCTAssertFalse(directClickCalled)

        // 通过 store approve 快捷键将 .openHostOnly 路由去原窗口（不尝试静默点击）
        store.handleHotKeyAction(.approve)
        XCTAssertTrue(store.pendingInteractions.isEmpty)
        XCTAssertFalse(directClickCalled)
        XCTAssertEqual(store.toastMessage, "已交回原窗口处理")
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

    func testUnsafeFlaggedAdvisorySubtitleIsFilteredAndRealCommandExtracted() async throws {
        // 1) normalizeCodePreview 过滤掉 AGY 风险副标题，不与命令拼成一行
        let cleaned = AntigravityAXApprovalBridge.normalizeCodePreview([
            "This action has been flagged as potentially unsafe.",
            "rm", " -rf ", "/var/folders/db/C/com.apple.dock.iconcache",
        ])
        XCTAssertEqual(cleaned, "rm -rf /var/folders/db/C/com.apple.dock.iconcache")

        // 2) 当 codePreview 仅抓到副标题时，回落到 session activeTool.detail 或选项中的长单引号命令
        let store = makeStore()
        store.autoRetryEnabled = false
        let bridge = AntigravityAXApprovalBridge(store: store)
        bridge.skipLiveAXTreeScanForTesting = true
        bridge.mockAccessibilityTrustedForTesting = true
        bridge.backgroundSynthesisDwellSeconds = 0
        bridge.mockAntigravityFrontmostForTesting = false
        bridge.mockScanObservationForTesting = (mountedConversationIds: ["agy-unsafe-1"], isTurboModeDetected: false)
        let longCmd = "rm -rf /var/folders/db/gsfg658n5j959075my3bdwjw0000gn/C/com.apple.dock.iconcache /tmp/test.png"
        bridge.mockApprovalCardsForTesting = [
            .init(
                headline: "Allow clear macOS user icon cache and temp files?",
                codePreview: "This action has been flagged as potentially unsafe.",
                radioTitles: [
                    "1 Yes, allow this time",
                    "2 Yes, and always allow '\(longCmd)'",
                    "4 No (tell the agent what to do instead)",
                ],
                webAreaURLs: ["antigravity://workspace/c/agy-unsafe-1"]
            )
        ]

        let session = try makeAntigravityWaitingSession(
            sessionId: "agy-unsafe-1",
            toolName: "run_command",
            detail: longCmd
        )
        store.applySnapshot(sessions: [session], workspaces: [])
        await bridge.performSingleScanForTesting()

        let card = try XCTUnwrap(store.pendingInteractions.first(where: { $0.sessionId == "agy-unsafe-1" }))
        XCTAssertEqual(card.command, longCmd, "灵动岛审批卡应展示真实 rm -rf 命令，绝不把警示副标题当命令")

        // 3) 即使没有 matchedSession.detail，也能从选项长单引号中兜底抽出完整命令
        let store2 = makeStore()
        store2.autoRetryEnabled = false
        let bridge2 = AntigravityAXApprovalBridge(store: store2)
        bridge2.skipLiveAXTreeScanForTesting = true
        bridge2.mockAccessibilityTrustedForTesting = true
        bridge2.mockAntigravityFrontmostForTesting = false
        bridge2.mockScanObservationForTesting = (mountedConversationIds: ["agy-unsafe-2"], isTurboModeDetected: false)
        bridge2.mockApprovalCardsForTesting = [
            .init(
                headline: "Allow clear macOS user icon cache and temp files?",
                codePreview: "This action has been flagged as potentially unsafe.",
                radioTitles: [
                    "1 Yes, allow this time",
                    "2 Yes, and always allow '\(longCmd)'",
                    "4 No",
                ],
                webAreaURLs: ["antigravity://workspace/c/agy-unsafe-2"]
            )
        ]
        let sessionNoDetail = try makeAntigravityWaitingSession(
            sessionId: "agy-unsafe-2",
            toolName: "run_command",
            detail: ""
        )
        store2.applySnapshot(sessions: [sessionNoDetail], workspaces: [])
        await bridge2.performSingleScanForTesting()
        let card2 = try XCTUnwrap(store2.pendingInteractions.first(where: { $0.sessionId == "agy-unsafe-2" }))
        XCTAssertEqual(card2.command, longCmd, "无 activeTool.detail 时应从 always allow 单引号长命令兜底")
    }

    func testWaitingUserAutoExpandDefersSubagentByAncestorAndMainSessionCount() throws {
        let store = makeStore()
        store.autoExpandOnApproval = true
        store.setForegroundDeferralMode(.guiOnly)
        store.frontmostAppOverrideForTesting = (bundleId: "com.google.antigravity", appName: "Antigravity")

        let rootSession = try makeAntigravityWaitingSession(sessionId: "agy-root-1")
        let childSession = try makeAntigravityWaitingSession(
            sessionId: "agy-sub-1",
            parentSessionId: "agy-root-1",
            toolName: "ask_user_question"
        )
        let grandchildSession = try makeAntigravityWaitingSession(
            sessionId: "agy-grandchild-1",
            parentSessionId: "agy-sub-1",
            toolName: "ask_user_question"
        )

        // 1) 当仅根会话挂载在 AGY 面板时，其子任务与孙任务也应通过祖先匹配触发前台退让
        store.applySnapshot(sessions: [rootSession, childSession, grandchildSession], workspaces: [])
        store.updateAntigravityMountObservation(
            mountedCleanSessionIds: ["agy-root-1"],
            allMountedSessionIds: ["agy-root-1"],
            mountedApprovalSessionIds: [],
            isTurboMode: false
        )
        XCTAssertTrue(store.shouldDeferWaitingUserAutoExpand(for: childSession))
        XCTAssertTrue(store.shouldDeferWaitingUserAutoExpand(for: grandchildSession))

        // 2) 当挂载列表为空、且会话存在环路时，安全终止且不崩溃
        let cycA = try makeAntigravityWaitingSession(sessionId: "cyc-a", parentSessionId: "cyc-b")
        let cycB = try makeAntigravityWaitingSession(sessionId: "cyc-b", parentSessionId: "cyc-a")
        store.applySnapshot(sessions: [cycA, cycB], workspaces: [])
        XCTAssertFalse(store.shouldDeferWaitingUserAutoExpand(for: cycA))

        // 3) 当 allMountedAntigravitySessionIds 为空时，distinctActiveMainSessionCount 排除已有根祖先的子会话
        let storeFallback = makeStore()
        storeFallback.autoExpandOnApproval = true
        storeFallback.setForegroundDeferralMode(.guiOnly)
        storeFallback.frontmostAppOverrideForTesting = (bundleId: "com.google.antigravity", appName: "Antigravity")
        storeFallback.applySnapshot(sessions: [rootSession, childSession], workspaces: [])
        XCTAssertTrue(
            storeFallback.shouldDeferWaitingUserAutoExpand(for: childSession),
            "仅有 1 个主会话及其子会话时应退让，不把子会话重复计为主会话"
        )

        let secondRoot = try makeAntigravityWaitingSession(sessionId: "agy-root-2")
        storeFallback.applySnapshot(sessions: [rootSession, childSession, secondRoot], workspaces: [])
        XCTAssertFalse(
            storeFallback.shouldDeferWaitingUserAutoExpand(for: childSession),
            "存在第 2 个独立活跃主会话且无 mounted 列表时应停止盲目退让"
        )
    }

    func testMountedAntigravityEmptyObservationDebouncesForFourSecondsWhenFrontmost() throws {
        final class MountedListRecorder: @unchecked Sendable {
            private let lock = NSLock()
            private var items: [[String]] = []
            func append(_ value: [String]) {
                lock.lock()
                items.append(value)
                lock.unlock()
            }
            func snapshot() -> [[String]] {
                lock.lock()
                defer { lock.unlock() }
                return items
            }
        }

        let client = PulseSocketClient(socketPath: "/tmp/agent-pulse-debounce-\(UUID().uuidString).sock")
        let recorder = MountedListRecorder()
        client.onSendForTesting = { message in
            if case let .clientFocusState(state) = message {
                recorder.append(state.mountedAntigravitySessionIds ?? [])
            }
        }
        let suiteName = "AntigravityDebounceTests.\(UUID().uuidString)"
        createdSuiteNames.append(suiteName)
        let defaults = UserDefaults(suiteName: suiteName)!
        defaults.removePersistentDomain(forName: suiteName)
        let store = PulseStore(
            socketPath: client.socketPath,
            client: client,
            userDefaults: defaults,
            sceneMonitor: SceneMuteMonitor(),
            idleSecondsProvider: { 0 }
        )
        defer { store.setConnectedRunningForTesting(false) }
        store.setConnectedRunningForTesting(true)
        store.frontmostAppOverrideForTesting = (bundleId: "com.google.antigravity", appName: "Antigravity")

        let t0 = Date(timeIntervalSince1970: 1_760_000_000)
        store.updateAntigravityMountObservation(
            mountedCleanSessionIds: ["conv-1"],
            allMountedSessionIds: ["conv-1"],
            mountedApprovalSessionIds: [],
            isTurboMode: false,
            now: t0
        )
        XCTAssertEqual(store.allMountedAntigravitySessionIds, ["conv-1"])
        XCTAssertEqual(recorder.snapshot().last, ["conv-1"])

        // 4 秒内的瞬间空帧（Electron DOM 重渲染）应保留上一次非空挂载集合且不刷空包
        store.updateAntigravityMountObservation(
            mountedCleanSessionIds: [],
            allMountedSessionIds: [],
            mountedApprovalSessionIds: [],
            isTurboMode: false,
            now: t0.addingTimeInterval(2.5)
        )
        XCTAssertEqual(store.allMountedAntigravitySessionIds, ["conv-1"])
        XCTAssertEqual(recorder.snapshot().count, 1)

        store.updateAntigravityMountObservation(
            mountedCleanSessionIds: [],
            allMountedSessionIds: [],
            mountedApprovalSessionIds: [],
            isTurboMode: false,
            now: t0.addingTimeInterval(4.0)
        )
        XCTAssertEqual(store.allMountedAntigravitySessionIds, ["conv-1"])
        XCTAssertEqual(recorder.snapshot().count, 1)

        // 超过 4 秒后应清空并同步给 daemon
        store.updateAntigravityMountObservation(
            mountedCleanSessionIds: [],
            allMountedSessionIds: [],
            mountedApprovalSessionIds: [],
            isTurboMode: false,
            now: t0.addingTimeInterval(4.1)
        )
        XCTAssertTrue(store.allMountedAntigravitySessionIds.isEmpty)
        XCTAssertEqual(recorder.snapshot().last, [])

        // 重新挂载后若 Antigravity 离开前台，空帧立即清空缓存
        let t1 = t0.addingTimeInterval(10)
        store.updateAntigravityMountObservation(
            mountedCleanSessionIds: ["conv-2"],
            allMountedSessionIds: ["conv-2"],
            mountedApprovalSessionIds: [],
            isTurboMode: false,
            now: t1
        )
        XCTAssertEqual(store.allMountedAntigravitySessionIds, ["conv-2"])

        store.frontmostAppOverrideForTesting = (bundleId: "com.google.Chrome", appName: "Google Chrome")
        store.updateAntigravityMountObservation(
            mountedCleanSessionIds: [],
            allMountedSessionIds: [],
            mountedApprovalSessionIds: [],
            isTurboMode: false,
            now: t1.addingTimeInterval(0.5)
        )
        XCTAssertTrue(store.allMountedAntigravitySessionIds.isEmpty)
        XCTAssertEqual(recorder.snapshot().last, [])
    }
}
