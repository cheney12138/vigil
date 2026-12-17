import AppKit
import Foundation
import SwiftUI
import XCTest

@testable import AgentPulseNotch

final class M8ExternalTaskProtocolTests: XCTestCase {

    // MARK: - Helpers

    private func makeIsolatedDefaults() -> UserDefaults {
        let suiteName = "M8ExternalTaskProtocolTests.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suiteName)!
        defaults.removePersistentDomain(forName: suiteName)
        return defaults
    }

    private func decodeJsonObject(_ line: String) throws -> [String: Any] {
        let obj = try JSONSerialization.jsonObject(with: Data(line.utf8))
        return try XCTUnwrap(obj as? [String: Any])
    }

    private final class SentRawJsonRecorder: @unchecked Sendable {
        private let lock = NSLock()
        private var lines: [String] = []

        func append(_ line: String) {
            lock.lock()
            lines.append(line)
            lock.unlock()
        }

        func last() -> String? {
            lock.lock()
            defer { lock.unlock() }
            return lines.last
        }
    }

    // MARK: - 1. Dual-Key Backward-Compatible Decoding & Provider Resolution

    func testDualKeyDecodingForNewExternalTaskAndLegacyMulticaPayloads() throws {
        // 1) 新协议 JSON：externalTask + externalTaskRequirement + provider + providerLabel
        let newWorkspaceJson = """
        {
          "id": "linear:ENG-42",
          "projectName": "core-api",
          "cwd": "/Users/dev/core-api",
          "agentTypes": ["codex"],
          "primarySessionId": "sess-linear-1",
          "isBusy": false,
          "activeWorkerCount": 0,
          "totalSessionCount": 1,
          "health": "healthy",
          "lastActivityAt": 1759260000000,
          "headline": "ENG-42",
          "ownership": "mine",
          "externalTaskRequirement": {
            "provider": "linear",
            "providerLabel": "Linear",
            "issueId": "lin-42",
            "identifier": "ENG-42",
            "title": "重构鉴权中间件",
            "issueUrl": "https://linear.app/acme/issue/ENG-42",
            "ownership": "mine"
          },
          "waves": [
            {
              "id": "wave-linear-1",
              "mode": "single_turn",
              "title": "重构鉴权中间件",
              "summary": "已完成",
              "userPrompt": "处理 Linear ENG-42",
              "agentTypes": ["codex"],
              "startedAt": 1759260000000,
              "endedAt": 1759260010000,
              "isRunning": false,
              "runningWorkerCount": 0,
              "totalWorkerCount": 1,
              "health": "healthy",
              "evidenceLevel": "verified_pass",
              "actionCount": 3,
              "mutationCount": 1,
              "verifyPassCount": 1,
              "verifyFailCount": 0,
              "touchedFiles": ["src/auth.ts"],
              "inspectedFiles": [],
              "primarySessionId": "sess-linear-1",
              "dominantPhase": "verifying",
              "microSteps": [],
              "workers": [
                {
                  "sessionId": "sess-linear-1",
                  "agentType": "codex",
                  "role": "orchestrator",
                  "roleTitle": "Linear 执行",
                  "promptSnippet": "处理 ENG-42",
                  "liveState": "idle",
                  "isRunning": false,
                  "health": "healthy",
                  "evidenceLevel": "verified_pass",
                  "startedAt": 1759260000000,
                  "actionCount": 3,
                  "mutationCount": 1,
                  "verifyPassCount": 1,
                  "verifyFailCount": 0,
                  "microSteps": [],
                  "touchedFiles": ["src/auth.ts"],
                  "inspectedFiles": [],
                  "externalTask": {
                    "provider": "linear",
                    "providerLabel": "Linear",
                    "issueId": "lin-42",
                    "identifier": "ENG-42",
                    "title": "重构鉴权中间件"
                  }
                }
              ],
              "externalTask": {
                "provider": "linear",
                "providerLabel": "Linear",
                "issueId": "lin-42",
                "identifier": "ENG-42",
                "title": "重构鉴权中间件",
                "issueUrl": "https://linear.app/acme/issue/ENG-42",
                "ownership": "mine"
              }
            }
          ]
        }
        """

        let newWs = try JSONDecoder().decode(WorkspaceSummary.self, from: Data(newWorkspaceJson.utf8))
        XCTAssertTrue(newWs.isExternalTaskWorkspace)
        XCTAssertEqual(newWs.externalTaskProvider, "linear")
        XCTAssertEqual(newWs.externalTaskRequirement?.provider, "linear")
        XCTAssertEqual(newWs.externalTaskRequirement?.providerLabel, "Linear")
        XCTAssertEqual(newWs.externalTaskRequirement?.displayProviderName, "Linear")
        XCTAssertEqual(newWs.waves.first?.externalTask?.identifier, "ENG-42")
        XCTAssertEqual(newWs.waves.first?.workers.first?.externalTask?.provider, "linear")
        XCTAssertEqual(newWs.waves.first?.isHeadlessOrchestrated, true)

        let newSessionJson = """
        {
          "sessionId": "sess-linear-1",
          "agentType": "codex",
          "cwd": "/Users/dev/core-api",
          "projectName": "core-api",
          "isActive": true,
          "lastActivityAt": 1759260000000,
          "liveState": "thinking",
          "headline": "分析鉴权链路",
          "externalTask": {
            "provider": "linear",
            "providerLabel": "Linear",
            "issueId": "lin-42",
            "identifier": "ENG-42"
          }
        }
        """
        let newSession = try JSONDecoder().decode(LiveSessionSnapshot.self, from: Data(newSessionJson.utf8))
        XCTAssertEqual(newSession.externalTask?.provider, "linear")
        XCTAssertEqual(newSession.externalTask?.identifier, "ENG-42")

        // 2) 旧协议 JSON：multicaRequirement + multicaIssue 仍无损回退解码
        let legacyWorkspaceJson = """
        {
          "id": "multica:TRA-9",
          "projectName": "agentBuild",
          "cwd": "/Users/dev/multica_workspaces/ws1/tra9/workdir",
          "agentTypes": ["pi"],
          "primarySessionId": "sess-legacy-1",
          "isBusy": false,
          "activeWorkerCount": 0,
          "totalSessionCount": 1,
          "health": "healthy",
          "lastActivityAt": 1759260000000,
          "headline": "TRA-9",
          "ownership": "mine",
          "multicaRequirement": {
            "issueId": "uuid-tra-9",
            "identifier": "TRA-9",
            "title": "旧协议兼容任务",
            "issueUrl": "https://app.multica.ai/issues/uuid-tra-9",
            "ownership": "mine"
          },
          "waves": [
            {
              "id": "wave-legacy-1",
              "mode": "single_turn",
              "title": "旧协议兼容任务",
              "summary": "完成",
              "userPrompt": "旧协议任务",
              "agentTypes": ["pi"],
              "startedAt": 1759260000000,
              "endedAt": 1759260010000,
              "isRunning": false,
              "runningWorkerCount": 0,
              "totalWorkerCount": 1,
              "health": "healthy",
              "evidenceLevel": "verified_pass",
              "actionCount": 1,
              "mutationCount": 0,
              "verifyPassCount": 1,
              "verifyFailCount": 0,
              "touchedFiles": [],
              "inspectedFiles": [],
              "primarySessionId": "sess-legacy-1",
              "dominantPhase": "verifying",
              "microSteps": [],
              "workers": [
                {
                  "sessionId": "sess-legacy-1",
                  "agentType": "pi",
                  "roleTitle": "worker",
                  "promptSnippet": "兼容测试",
                  "liveState": "idle",
                  "isRunning": false,
                  "health": "healthy",
                  "evidenceLevel": "verified_pass",
                  "startedAt": 1759260000000,
                  "actionCount": 1,
                  "mutationCount": 0,
                  "verifyPassCount": 1,
                  "verifyFailCount": 0,
                  "microSteps": [],
                  "touchedFiles": [],
                  "inspectedFiles": [],
                  "multicaIssue": {
                    "issueId": "uuid-tra-9",
                    "identifier": "TRA-9"
                  }
                }
              ],
              "multicaIssue": {
                "issueId": "uuid-tra-9",
                "identifier": "TRA-9",
                "title": "旧协议兼容任务",
                "issueUrl": "https://app.multica.ai/issues/uuid-tra-9"
              }
            }
          ]
        }
        """

        let legacyWs = try JSONDecoder().decode(WorkspaceSummary.self, from: Data(legacyWorkspaceJson.utf8))
        XCTAssertTrue(legacyWs.isExternalTaskWorkspace)
        XCTAssertEqual(legacyWs.externalTaskRequirement?.issueId, "uuid-tra-9")
        XCTAssertEqual(legacyWs.externalTaskRequirement?.resolvedProvider, "multica")
        XCTAssertEqual(legacyWs.externalTaskRequirement?.displayProviderName, "Multica")
        XCTAssertEqual(legacyWs.waves.first?.externalTask?.identifier, "TRA-9")
        XCTAssertEqual(legacyWs.waves.first?.workers.first?.externalTask?.issueId, "uuid-tra-9")
        XCTAssertEqual(legacyWs.waves.first?.isHeadlessOrchestrated, true)

        let legacySessionJson = """
        {
          "sessionId": "sess-legacy-1",
          "agentType": "pi",
          "cwd": "/Users/dev/workdir",
          "projectName": "workdir",
          "isActive": false,
          "lastActivityAt": 1759260000000,
          "liveState": "idle",
          "headline": "done",
          "multicaIssue": {
            "issueId": "uuid-tra-9",
            "identifier": "TRA-9"
          }
        }
        """
        let legacySession = try JSONDecoder().decode(LiveSessionSnapshot.self, from: Data(legacySessionJson.utf8))
        XCTAssertEqual(legacySession.externalTask?.issueId, "uuid-tra-9")
    }

    func testExternalTaskContextProviderAndDisplayNameMapping() {
        XCTAssertEqual(
            ExternalTaskContext(issueId: "1", provider: "linear", providerLabel: "Linear Workspace").displayProviderName,
            "Linear Workspace"
        )
        XCTAssertEqual(ExternalTaskContext(issueId: "1", provider: "multica").displayProviderName, "Multica")
        XCTAssertEqual(ExternalTaskContext(issueId: "1", provider: "linear").displayProviderName, "Linear")
        XCTAssertEqual(ExternalTaskContext(issueId: "1", provider: "github").displayProviderName, "GitHub")
        XCTAssertEqual(ExternalTaskContext(issueId: "1", provider: "jira").displayProviderName, "Jira")
        XCTAssertEqual(ExternalTaskContext(issueId: "1", provider: "cron").displayProviderName, "定时任务")
        XCTAssertEqual(ExternalTaskContext(issueId: "1", provider: "customAgent").displayProviderName, "CustomAgent")

        let unknownUrlTask = ExternalTaskContext(issueId: "1", issueUrl: "https://internal.example.com/task/1")
        XCTAssertNil(unknownUrlTask.resolvedProvider)
        XCTAssertEqual(unknownUrlTask.displayProviderName, "外部任务")

        let inferredLinear = ExternalTaskContext(issueId: "1", issueUrl: "https://linear.app/acme/issue/ENG-9")
        XCTAssertEqual(inferredLinear.resolvedProvider, "linear")
        XCTAssertEqual(inferredLinear.displayProviderName, "Linear")
    }

    // MARK: - 2. WorkspaceSummary.isExternalTaskWorkspaceId Boundary Cases

    func testIsExternalTaskWorkspaceIdBoundaries() {
        // Valid external workspace IDs
        XCTAssertTrue(WorkspaceSummary.isExternalTaskWorkspaceId("multica:TRA-1"))
        XCTAssertTrue(WorkspaceSummary.isExternalTaskWorkspaceId("linear:ENG-42"))
        XCTAssertTrue(WorkspaceSummary.isExternalTaskWorkspaceId("github:org/repo#1"))
        XCTAssertTrue(WorkspaceSummary.isExternalTaskWorkspaceId("task:cron-1"))
        XCTAssertTrue(WorkspaceSummary.isExternalTaskWorkspaceId("my_bot-2:job-99"))

        // Invalid / local / reserved / Windows paths
        XCTAssertFalse(WorkspaceSummary.isExternalTaskWorkspaceId(""))
        XCTAssertFalse(WorkspaceSummary.isExternalTaskWorkspaceId("   "))
        XCTAssertFalse(WorkspaceSummary.isExternalTaskWorkspaceId("/Users/foo/work"))
        XCTAssertFalse(WorkspaceSummary.isExternalTaskWorkspaceId("~/repo"))
        XCTAssertFalse(WorkspaceSummary.isExternalTaskWorkspaceId("session:abc"))
        XCTAssertFalse(WorkspaceSummary.isExternalTaskWorkspaceId("local:project"))
        XCTAssertFalse(WorkspaceSummary.isExternalTaskWorkspaceId("file:///Users/foo"))
        XCTAssertFalse(WorkspaceSummary.isExternalTaskWorkspaceId("http://localhost:3000"))
        XCTAssertFalse(WorkspaceSummary.isExternalTaskWorkspaceId("https://linear.app/issue"))
        XCTAssertFalse(WorkspaceSummary.isExternalTaskWorkspaceId("C:/work"))
        XCTAssertFalse(WorkspaceSummary.isExternalTaskWorkspaceId("c:/work"))
        XCTAssertFalse(WorkspaceSummary.isExternalTaskWorkspaceId("multica:"))
        XCTAssertFalse(WorkspaceSummary.isExternalTaskWorkspaceId("Linear:ENG-42"))
        XCTAssertFalse(WorkspaceSummary.isExternalTaskWorkspaceId("a:short"))
        XCTAssertFalse(WorkspaceSummary.isExternalTaskWorkspaceId("/Users/foo/repo:bar"))

        let linearWsNoReq = WorkspaceSummary(id: "linear:ENG-42", projectName: "core", cwd: "/Users/dev/core")
        XCTAssertTrue(linearWsNoReq.isExternalTaskWorkspace)
        XCTAssertEqual(linearWsNoReq.externalTaskProvider, "linear")

        let genericTaskWsNoReq = WorkspaceSummary(id: "task:cron-1", projectName: "cron", cwd: "/Users/dev/core")
        XCTAssertTrue(genericTaskWsNoReq.isExternalTaskWorkspace)
        XCTAssertNil(genericTaskWsNoReq.externalTaskProvider)
    }

    // MARK: - 3. Non-Multica (Linear) End-to-End Flow in PulseStore, Strip & WaveCard

    @MainActor
    func testLinearWorkspaceEndToEndInStoreStripAndWaveCard() throws {
        let defaults = makeIsolatedDefaults()
        let client = PulseSocketClient(socketPath: "/tmp/agent-pulse-m8-\(UUID().uuidString).sock")
        let recorder = SentRawJsonRecorder()
        client.onSendRawJsonForTesting = { line in
            recorder.append(line)
        }
        let store = PulseStore(
            socketPath: client.socketPath,
            client: client,
            userDefaults: defaults
        )
        store.isExpanded = true
        store.visualExpanded = true

        var openedURLs: [String] = []
        store.externalURLOpener = { url in
            openedURLs.append(url)
            return true
        }

        let linearSubNode = ExternalTaskNode(
            id: "lin-sub-42",
            identifier: "ENG-42",
            title: "修复 OAuth Token 刷新竞态",
            status: "in_progress",
            statusCategory: "started",
            parentIssueId: "lin-root-1",
            depth: 1,
            ownership: .mine
        )
        let linearSubNode2 = ExternalTaskNode(
            id: "lin-sub-43",
            identifier: "ENG-43",
            title: "补充单测",
            status: "todo",
            statusCategory: "unstarted",
            parentIssueId: "lin-root-1",
            depth: 1,
            ownership: .mine
        )
        let linearCtx = ExternalTaskContext(
            issueId: "lin-sub-42",
            identifier: "ENG-42",
            title: "修复 OAuth Token 刷新竞态",
            triggerKind: "comment",
            targetRepo: "acme/core-api",
            issueUrl: "https://linear.app/acme/issue/ENG-42",
            rootIssueId: "lin-root-1",
            rootIdentifier: "ENG-40",
            rootTitle: "认证体系升级",
            rootIssueUrl: "https://linear.app/acme/issue/ENG-40",
            issueTree: [linearSubNode, linearSubNode2],
            ownership: .mine,
            provider: "linear",
            providerLabel: "Linear"
        )
        let settledLinearWave = WorkWave(
            id: "wave-linear-42",
            mode: .singleTurn,
            title: "修复 OAuth Token 刷新竞态",
            summary: "已修复并发刷新竞态",
            decisionNote: nil,
            userPrompt: "处理 Linear ENG-42",
            agentTypes: ["codex"],
            orchestratorAgentType: nil,
            startedAt: 1_759_260_000_000,
            endedAt: 1_759_260_010_000,
            isRunning: false,
            runningWorkerCount: 0,
            totalWorkerCount: 1,
            health: .healthy,
            evidenceLevel: .verifiedPass,
            actionCount: 4,
            mutationCount: 1,
            verifyPassCount: 1,
            verifyFailCount: 0,
            touchedFiles: ["src/oauth.ts"],
            inspectedFiles: [],
            primarySessionId: "sess-linear-42",
            primaryTurnId: nil,
            turnNumber: 1,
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
            externalTask: linearCtx,
            hasAiNarrative: false,
            executionSurface: .headlessOrchestrated
        )
        let linearWs = WorkspaceSummary(
            id: "linear:ENG-40",
            projectName: "core-api",
            cwd: "/Users/dev/core-api",
            agentTypes: ["codex"],
            primarySessionId: "sess-linear-42",
            isBusy: false,
            activeWorkerCount: 0,
            totalSessionCount: 1,
            health: .healthy,
            lastActivityAt: 1_759_260_010_000,
            headline: "ENG-42",
            waves: [settledLinearWave],
            externalTaskRequirement: linearCtx,
            ownership: .mine
        )

        store.applySnapshot(sessions: [], workspaces: [linearWs])
        XCTAssertTrue(store.hasAnyExternalTaskWorkspace)
        XCTAssertTrue(store.isWorkspaceFocused(linearWs))
        XCTAssertEqual(store.displayWorkspaces.map(\.id), ["linear:ENG-40"])

        // 即使不在 /multica_workspaces/ 或 /workdir 目录下，只要无本地终端路由，也能解析 Linear 外链并打开浏览器
        let resolvedUrl = store.resolvedExternalTaskURL(
            for: settledLinearWave,
            in: linearWs,
            candidateCwds: ["/Users/dev/core-api"],
            terminal: nil
        )
        XCTAssertEqual(resolvedUrl, "https://linear.app/acme/issue/ENG-42")
        store.activateWavePanel(settledLinearWave, workspace: linearWs)
        XCTAssertEqual(openedURLs, ["https://linear.app/acme/issue/ENG-42"])

        // 默认 postOrchestratorComment 从 wave/workspace 动态解析 "linear"
        store.postOrchestratorComment(
            issueId: "lin-sub-42",
            cwd: "/Users/dev/core-api",
            content: "请补充边界测试",
            wave: settledLinearWave,
            workspace: linearWs
        )
        let sentObj = try decodeJsonObject(try XCTUnwrap(recorder.last()))
        XCTAssertEqual(sentObj["type"] as? String, "orchestrator_post_comment")
        XCTAssertEqual(sentObj["provider"] as? String, "linear")
        XCTAssertEqual(sentObj["issueId"] as? String, "lin-sub-42")

        // 无上下文兜底应回退到 "external"，绝不再是 "multica"
        store.postOrchestratorComment(
            issueId: "generic-1",
            cwd: "/Users/dev/other-repo",
            content: "兜底评论"
        )
        let fallbackObj = try decodeJsonObject(try XCTUnwrap(recorder.last()))
        XCTAssertEqual(fallbackObj["provider"] as? String, "external")

        // 离屏渲染 ExternalTaskRequirementStrip 与 WaveCard（Linear 场景）
        XCTAssertTrue(WaveCard.shouldShowSettledExternalTaskReworkTrigger(for: settledLinearWave))

        let strip = ExternalTaskRequirementStrip(
            req: linearCtx,
            waves: [settledLinearWave],
            visibleTree: [linearSubNode, linearSubNode2],
            displayedWave: settledLinearWave,
            selectedIssueId: .constant("lin-sub-42"),
            onOpenURL: { _ in }
        )
        .frame(width: 580)
        .environment(\.colorScheme, .dark)
        let stripHost = NSHostingView(rootView: strip)
        stripHost.frame = NSRect(x: 0, y: 0, width: 580, height: 36)
        stripHost.layoutSubtreeIfNeeded()
        XCTAssertEqual(stripHost.frame.width, 580)

        let card = WaveCard(
            store: store,
            wave: settledLinearWave,
            isFocusCard: true,
            externalTaskBannerIdentifier: nil,
            externalTaskBannerTitle: nil,
            hasExternalTaskRequirementRail: true
        )
        .frame(width: 580)
        .environment(\.colorScheme, .dark)
        let cardHost = NSHostingView(rootView: card)
        cardHost.frame = NSRect(x: 0, y: 0, width: 580, height: 280)
        cardHost.layoutSubtreeIfNeeded()
        XCTAssertGreaterThan(cardHost.fittingSize.height, 0)
    }
}
