import AppKit
import Foundation
import SwiftUI
import XCTest

@testable import AgentPulseNotch

final class FocusMineFilterTests: XCTestCase {

    // MARK: - Helpers

    private func makeIsolatedDefaults() -> UserDefaults {
        let suiteName = "FocusMineFilterTests.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suiteName)!
        defaults.removePersistentDomain(forName: suiteName)
        return defaults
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

        func last() -> String? {
            lock.lock()
            defer { lock.unlock() }
            return lines.last
        }
    }

    private func decodeJsonObject(_ line: String) throws -> [String: Any] {
        let obj = try JSONSerialization.jsonObject(with: Data(line.utf8))
        return try XCTUnwrap(obj as? [String: Any])
    }

    private var defaultNotchMetrics: NotchMetrics {
        NotchMetrics(
            screenFrame: CGRect(x: 0, y: 0, width: 1512, height: 982),
            hasNotch: true,
            notchWidth: 210,
            notchHeight: 37,
            collapsedSize: CGSize(width: 340, height: 37),
            expandedSize: CGSize(width: 610, height: 420)
        )
    }

    private func makeMulticaWorkspace(
        id: String,
        projectName: String,
        issueId: String,
        rootIssueId: String? = nil,
        identifier: String? = nil,
        rootIdentifier: String? = nil,
        ownership: ExternalTaskOwnership?,
        ownerName: String? = nil,
        isBusy: Bool = true,
        includeWave: Bool = true,
        lastActivityAt: Double = 1_759_260_000_000
    ) -> WorkspaceSummary {
        let issue = ExternalTaskContext(
            issueId: issueId,
            identifier: identifier,
            title: "\(projectName) 需求",
            rootIssueId: rootIssueId,
            rootIdentifier: rootIdentifier,
            ownership: ownership,
            ownerUserId: ownership == .mine ? "user-me" : (ownership == .others ? "user-other" : nil),
            ownerName: ownerName
        )
        let wave = WorkWave(
            id: "wave-\(id)",
            mode: .singleTurn,
            title: "\(projectName) 执行波次",
            summary: "处理中",
            decisionNote: nil,
            userPrompt: "执行任务",
            agentTypes: ["codex"],
            orchestratorAgentType: nil,
            startedAt: lastActivityAt,
            endedAt: isBusy ? nil : lastActivityAt + 5_000,
            isRunning: isBusy,
            runningWorkerCount: isBusy ? 1 : 0,
            totalWorkerCount: 1,
            health: .healthy,
            evidenceLevel: .runtimeProbed,
            actionCount: 2,
            mutationCount: 1,
            verifyPassCount: 0,
            verifyFailCount: 0,
            touchedFiles: [],
            inspectedFiles: [],
            primarySessionId: "sess-\(id)",
            primaryTurnId: nil,
            turnNumber: 1,
            dominantPhase: .mutating,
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
            externalTask: issue,
            hasAiNarrative: nil,
            executionSurface: .headlessOrchestrated
        )
        return WorkspaceSummary(
            id: id,
            projectName: projectName,
            cwd: "/Users/dev/\(projectName)",
            agentTypes: ["codex"],
            primarySessionId: "sess-\(id)",
            isBusy: isBusy,
            activeWorkerCount: isBusy ? 1 : 0,
            totalSessionCount: 1,
            health: .healthy,
            lastActivityAt: lastActivityAt,
            headline: "\(projectName) 进度",
            waves: includeWave ? [wave] : [],
            externalTaskRequirement: issue,
            ownership: ownership,
            ownerName: ownerName
        )
    }

    private func makeLocalWorkspace(
        id: String = "local:/Users/dev/vigil",
        projectName: String = "VigilLocal",
        isBusy: Bool = true,
        lastActivityAt: Double = 1_759_260_100_000
    ) -> WorkspaceSummary {
        WorkspaceSummary(
            id: id,
            projectName: projectName,
            cwd: "/Users/dev/\(projectName)",
            agentTypes: ["claude-code"],
            primarySessionId: "sess-\(id)",
            isBusy: isBusy,
            activeWorkerCount: isBusy ? 1 : 0,
            totalSessionCount: 1,
            health: .healthy,
            lastActivityAt: lastActivityAt,
            headline: "本地项目开发",
            waves: []
        )
    }

    // MARK: - 1. Decoding Ownership Fields & Backward Compatibility

    func testWorkspaceAndExternalTaskContextDecodingOwnershipAndLegacyFallback() throws {
        let mineJson = """
        {
          "id": "multica:issue-1",
          "projectName": "Checkout",
          "cwd": "/Users/dev/checkout",
          "ownership": "mine",
          "ownerName": "钱宇辰",
          "multicaRequirement": {
            "issueId": "issue-1",
            "identifier": "CHK-101",
            "title": "修复支付超时",
            "ownership": "mine",
            "ownerUserId": "u-001",
            "ownerName": "钱宇辰"
          }
        }
        """
        let mineWs = try JSONDecoder().decode(WorkspaceSummary.self, from: Data(mineJson.utf8))
        XCTAssertTrue(mineWs.isExternalTaskWorkspace)
        XCTAssertEqual(mineWs.ownership, .mine)
        XCTAssertEqual(mineWs.ownerName, "钱宇辰")
        XCTAssertEqual(mineWs.externalTaskRequirement?.ownership, .mine)
        XCTAssertEqual(mineWs.externalTaskRequirement?.ownerUserId, "u-001")
        XCTAssertEqual(mineWs.externalTaskRequirement?.ownerName, "钱宇辰")

        let othersJson = """
        {
          "id": "multica:issue-2",
          "projectName": "Billing",
          "cwd": "/Users/dev/billing",
          "ownership": "others",
          "ownerName": "Alice",
          "multicaRequirement": {
            "issueId": "issue-2",
            "ownership": "others",
            "ownerUserId": "u-002",
            "ownerName": "Alice"
          }
        }
        """
        let othersWs = try JSONDecoder().decode(WorkspaceSummary.self, from: Data(othersJson.utf8))
        XCTAssertEqual(othersWs.ownership, .others)
        XCTAssertEqual(othersWs.ownerName, "Alice")
        XCTAssertEqual(othersWs.externalTaskRequirement?.ownership, .others)
        XCTAssertEqual(othersWs.externalTaskRequirement?.ownerUserId, "u-002")

        let unknownAndFutureJson = """
        {
          "id": "multica:issue-3",
          "projectName": "Future",
          "cwd": "/Users/dev/future",
          "ownership": "future_role",
          "multicaRequirement": {
            "issueId": "issue-3",
            "ownership": "unknown"
          }
        }
        """
        let unknownWs = try JSONDecoder().decode(WorkspaceSummary.self, from: Data(unknownAndFutureJson.utf8))
        XCTAssertEqual(unknownWs.ownership, .unknown)
        XCTAssertEqual(unknownWs.externalTaskRequirement?.ownership, .unknown)

        // Legacy daemon payload without ownership/ownerUserId/ownerName
        let legacyJson = """
        {
          "id": "/Users/dev/legacy",
          "projectName": "Legacy",
          "cwd": "/Users/dev/legacy",
          "multicaRequirement": {
            "issueId": "issue-legacy",
            "title": "旧版格式"
          }
        }
        """
        let legacyWs = try JSONDecoder().decode(WorkspaceSummary.self, from: Data(legacyJson.utf8))
        XCTAssertTrue(legacyWs.isExternalTaskWorkspace)
        XCTAssertNil(legacyWs.ownership)
        XCTAssertNil(legacyWs.ownerName)
        XCTAssertNil(legacyWs.externalTaskRequirement?.ownership)
        XCTAssertNil(legacyWs.externalTaskRequirement?.ownerUserId)
        XCTAssertNil(legacyWs.externalTaskRequirement?.ownerName)

        let localJson = """
        {
          "id": "/Users/dev/local-repo",
          "projectName": "LocalRepo",
          "cwd": "/Users/dev/local-repo"
        }
        """
        let localWs = try JSONDecoder().decode(WorkspaceSummary.self, from: Data(localJson.utf8))
        XCTAssertFalse(localWs.isExternalTaskWorkspace)
    }

    func testExternalTaskNodeDecodingOwnershipFieldsAndLegacyFallback() throws {
        let json = """
        [
          {
            "id": "node-1",
            "identifier": "TRA-1848",
            "title": "本人子单",
            "status": "in_progress",
            "statusCategory": "started",
            "ownership": "mine",
            "ownerUserId": "u-me",
            "ownerName": "钱宇辰",
            "depth": 1
          },
          {
            "id": "node-2",
            "identifier": "TRA-1849",
            "title": "同事子单",
            "ownership": "others",
            "ownerUserId": "u-alice",
            "ownerName": "Alice",
            "depth": 1
          },
          {
            "id": "node-3",
            "identifier": "TRA-1850",
            "title": "未来未知归属",
            "ownership": "delegated_bot",
            "depth": 1
          },
          {
            "id": "node-legacy",
            "identifier": "TRA-1851",
            "title": "旧版节点缺少归属字段",
            "depth": 1
          }
        ]
        """
        let nodes = try JSONDecoder().decode([ExternalTaskNode].self, from: Data(json.utf8))
        XCTAssertEqual(nodes.count, 4)

        XCTAssertEqual(nodes[0].ownership, .mine)
        XCTAssertEqual(nodes[0].ownerUserId, "u-me")
        XCTAssertEqual(nodes[0].ownerName, "钱宇辰")

        XCTAssertEqual(nodes[1].ownership, .others)
        XCTAssertEqual(nodes[1].ownerUserId, "u-alice")
        XCTAssertEqual(nodes[1].ownerName, "Alice")

        XCTAssertEqual(nodes[2].ownership, .unknown)
        XCTAssertNil(nodes[2].ownerUserId)
        XCTAssertNil(nodes[2].ownerName)

        XCTAssertNil(nodes[3].ownership)
        XCTAssertNil(nodes[3].ownerUserId)
        XCTAssertNil(nodes[3].ownerName)
    }

    // MARK: - 2. Strict Multica Visibility & Tab Cycling

    @MainActor
    func testStrictMulticaVisibilityRequiresMineOwnershipAndLocalWavesAndCyclesVisibleTabs() {
        let defaults = makeIsolatedDefaults()
        let store = PulseStore(userDefaults: defaults)

        let localWs = makeLocalWorkspace(lastActivityAt: 4000)
        let mineWs = makeMulticaWorkspace(
            id: "multica:mine-1",
            projectName: "MineTask",
            issueId: "mine-1",
            ownership: .mine,
            ownerName: "我",
            lastActivityAt: 3000
        )
        let mineEmptyWavesWs = makeMulticaWorkspace(
            id: "multica:mine-empty-1",
            projectName: "MineRemoteOnly",
            issueId: "mine-empty-1",
            ownership: .mine,
            ownerName: "我",
            includeWave: false,
            lastActivityAt: 3500
        )
        let othersWs = makeMulticaWorkspace(
            id: "multica:others-1",
            projectName: "OthersTask",
            issueId: "others-1",
            ownership: .others,
            ownerName: "Bob",
            lastActivityAt: 5000
        )
        let unknownWs = makeMulticaWorkspace(
            id: "multica:unknown-1",
            projectName: "UnknownTask",
            issueId: "unknown-1",
            ownership: .unknown,
            lastActivityAt: 2000
        )
        let nilOwnershipMulticaWs = makeMulticaWorkspace(
            id: "multica:nil-1",
            projectName: "NilTask",
            issueId: "nil-1",
            ownership: nil,
            lastActivityAt: 1000
        )

        store.applySnapshot(
            sessions: [],
            workspaces: [localWs, mineWs, mineEmptyWavesWs, othersWs, unknownWs, nilOwnershipMulticaWs]
        )

        XCTAssertTrue(store.hasAnyExternalTaskWorkspace)
        XCTAssertEqual(store.allDeduplicatedWorkspaces.count, 6)
        XCTAssertTrue(store.isWorkspaceFocused(localWs))
        XCTAssertTrue(store.isWorkspaceFocused(mineWs))
        XCTAssertFalse(store.isWorkspaceFocused(mineEmptyWavesWs))
        XCTAssertFalse(store.isWorkspaceFocused(othersWs))
        XCTAssertFalse(store.isWorkspaceFocused(unknownWs))
        XCTAssertFalse(store.isWorkspaceFocused(nilOwnershipMulticaWs))
        XCTAssertEqual(store.displayWorkspaces.map(\.id), [localWs.id, mineWs.id])

        // Attempting to select any hidden workspace (others / unknown / mine with zero local waves) is ignored
        XCTAssertEqual(store.selectedWorkspaceId, localWs.id)
        store.selectWorkspace(othersWs.id)
        XCTAssertEqual(store.selectedWorkspaceId, localWs.id)
        store.selectWorkspace(unknownWs.id)
        XCTAssertEqual(store.selectedWorkspaceId, localWs.id)
        store.selectWorkspace(mineEmptyWavesWs.id)
        XCTAssertEqual(store.selectedWorkspaceId, localWs.id)

        // Tab cycling only visits visible workspaces: localWs -> mineWs -> localWs
        XCTAssertTrue(store.cycleWorkspaceTab())
        XCTAssertEqual(store.selectedWorkspaceId, mineWs.id)
        XCTAssertTrue(store.cycleWorkspaceTab())
        XCTAssertEqual(store.selectedWorkspaceId, localWs.id)

        // Re-applying snapshot keeps selection inside visible workspaces even if othersWs has newer activity
        store.applySnapshot(
            sessions: [],
            workspaces: [othersWs, unknownWs, nilOwnershipMulticaWs, mineEmptyWavesWs, localWs, mineWs]
        )
        XCTAssertTrue([localWs.id, mineWs.id].contains(store.selectedWorkspaceId))
    }

    // MARK: - 3. IPC Focus Filter Sync

    @MainActor
    func testSyncFocusFilterToDaemonSendsStrictMineOnlyWithEmptyClaimedKeys() throws {
        let defaults = makeIsolatedDefaults()
        let client = PulseSocketClient(socketPath: "/tmp/agent-pulse-focus-mine-\(UUID().uuidString).sock")
        let recorder = SentRawJsonRecorder()
        client.onSendRawJsonForTesting = { line in
            recorder.append(line)
        }
        let store = PulseStore(
            socketPath: client.socketPath,
            client: client,
            userDefaults: defaults
        )

        let othersWs = makeMulticaWorkspace(
            id: "multica:others-2",
            projectName: "SharedFeature",
            issueId: "issue-others-2",
            rootIssueId: "root-others-2",
            identifier: "SH-2",
            rootIdentifier: "SH-1",
            ownership: .others,
            ownerName: "Carol"
        )
        let unknownWs = makeMulticaWorkspace(
            id: "multica:unknown-2",
            projectName: "MysteryTask",
            issueId: "issue-unknown-2",
            ownership: .unknown
        )

        // First .snapshot message auto-syncs focus filter once with strict mine-only & empty claimedKeys
        store.handle(
            .snapshot(
                sessions: [],
                workspaces: [othersWs, unknownWs],
                llmUsage: nil,
                pendingInteractions: nil,
                notch: nil,
                agentSources: nil,
                harnessWorkshop: nil,
                managedArtifacts: nil,
                approvalAudit: nil,
                ts: 1_759_260_000_000
            )
        )
        let initialSync = try decodeJsonObject(try XCTUnwrap(recorder.last()))
        XCTAssertEqual(initialSync["type"] as? String, "focus_filter_update")
        XCTAssertEqual(initialSync["focusMineOnly"] as? Bool, true)
        XCTAssertEqual(initialSync["claimedKeys"] as? [String], [])
        XCTAssertTrue(store.displayWorkspaces.isEmpty)
        XCTAssertNil(store.selectedWorkspace)

        // Explicit syncFocusFilterToDaemon keeps sending focusMineOnly: true, claimedKeys: []
        store.syncFocusFilterToDaemon()
        let explicitSync = try decodeJsonObject(try XCTUnwrap(recorder.last()))
        XCTAssertEqual(explicitSync["type"] as? String, "focus_filter_update")
        XCTAssertEqual(explicitSync["focusMineOnly"] as? Bool, true)
        XCTAssertEqual(explicitSync["claimedKeys"] as? [String], [])
    }

    // MARK: - 4. Shared Parent Sub-Issue & Wave Filtering (TRA-1847 -> TRA-1850 / TRA-1851)

    @MainActor
    func testSharedParentOthersRequirementWithLocalMineSubIssueWavesIsVisibleAndFiltersStrictly() {
        let defaults = makeIsolatedDefaults()
        let store = PulseStore(userDefaults: defaults)

        func makeSubWave(
            id: String,
            issueId: String,
            identifier: String,
            ownership: ExternalTaskOwnership?,
            ownerName: String?,
            isRunning: Bool,
            startedAt: Double
        ) -> WorkWave {
            let issue = ExternalTaskContext(
                issueId: issueId,
                identifier: identifier,
                title: "子单 \(identifier)",
                rootIssueId: "root-1847",
                rootIdentifier: "TRA-1847",
                rootTitle: "共享父需求",
                ownership: ownership,
                ownerUserId: ownership == .mine ? "u-me" : "u-other",
                ownerName: ownerName
            )
            return WorkWave(
                id: id,
                mode: .singleTurn,
                title: "子单波次 \(identifier)",
                summary: "处理中",
                decisionNote: nil,
                userPrompt: "执行子单 \(identifier)",
                agentTypes: ["codex"],
                orchestratorAgentType: nil,
                startedAt: startedAt,
                endedAt: isRunning ? nil : startedAt + 1000,
                isRunning: isRunning,
                runningWorkerCount: isRunning ? 1 : 0,
                totalWorkerCount: 1,
                health: .healthy,
                evidenceLevel: .runtimeProbed,
                actionCount: 1,
                mutationCount: 0,
                verifyPassCount: 0,
                verifyFailCount: 0,
                touchedFiles: [],
                inspectedFiles: [],
                primarySessionId: "sess-\(id)",
                primaryTurnId: nil,
                turnNumber: 1,
                dominantPhase: .mutating,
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
                externalTask: issue,
                hasAiNarrative: nil,
                executionSurface: .headlessOrchestrated
            )
        }

        let tree: [ExternalTaskNode] = [
            ExternalTaskNode(id: "sub-1850", identifier: "TRA-1850", title: "我的子单 A", status: "in_progress", statusCategory: "started", parentIssueId: "root-1847", assignee: "我", depth: 1, ownership: .mine, ownerUserId: "u-me", ownerName: "我"),
            ExternalTaskNode(id: "sub-1851", identifier: "TRA-1851", title: "我的子单 B", status: "in_progress", statusCategory: "started", parentIssueId: "root-1847", assignee: "我", depth: 1, ownership: .mine, ownerUserId: "u-me", ownerName: "我"),
            ExternalTaskNode(id: "sub-1852", identifier: "TRA-1852", title: "我的远端未运行子单", status: "todo", statusCategory: "unstarted", parentIssueId: "root-1847", assignee: "我", depth: 1, ownership: .mine, ownerUserId: "u-me", ownerName: "我"),
            ExternalTaskNode(id: "sub-1853", identifier: "TRA-1853", title: "同事子单", status: "in_progress", statusCategory: "started", parentIssueId: "root-1847", assignee: "Alice", depth: 1, ownership: .others, ownerUserId: "u-alice", ownerName: "Alice"),
            ExternalTaskNode(id: "sub-1854", identifier: "TRA-1854", title: "未知归属子单", status: "in_progress", statusCategory: "started", parentIssueId: "root-1847", depth: 1, ownership: .unknown)
        ]

        let waves: [WorkWave] = [
            makeSubWave(id: "wave-1850", issueId: "sub-1850", identifier: "TRA-1850", ownership: .mine, ownerName: "我", isRunning: true, startedAt: 1_759_260_001_000),
            makeSubWave(id: "wave-1851", issueId: "sub-1851", identifier: "TRA-1851", ownership: .mine, ownerName: "我", isRunning: false, startedAt: 1_759_260_002_000),
            makeSubWave(id: "wave-1853", issueId: "sub-1853", identifier: "TRA-1853", ownership: .others, ownerName: "Alice", isRunning: true, startedAt: 1_759_260_003_000),
            makeSubWave(id: "wave-1854", issueId: "sub-1854", identifier: "TRA-1854", ownership: .unknown, ownerName: nil, isRunning: false, startedAt: 1_759_260_004_000)
        ]

        let rootReq = ExternalTaskContext(
            issueId: "root-1847",
            identifier: "TRA-1847",
            title: "同事主导的父需求",
            rootIssueId: "root-1847",
            rootIdentifier: "TRA-1847",
            rootTitle: "同事主导的父需求",
            rootIssueUrl: "https://multica.example.com/issues/TRA-1847",
            issueTree: tree,
            ownership: .others,
            ownerUserId: "u-alice",
            ownerName: "Alice"
        )
        let sharedWs = WorkspaceSummary(
            id: "multica:root-1847",
            projectName: "SharedParent",
            cwd: "/Users/dev/SharedParent",
            agentTypes: ["codex"],
            primarySessionId: "sess-wave-1850",
            isBusy: true,
            activeWorkerCount: 1,
            totalSessionCount: 1,
            health: .healthy,
            lastActivityAt: 1_759_260_004_000,
            headline: "共享父需求推进中",
            waves: waves,
            externalTaskRequirement: rootReq,
            ownership: .others,
            ownerName: "Alice"
        )

        // Root requirement is .others, but local sub-issue waves (TRA-1850, TRA-1851) are .mine -> workspace IS visible!
        XCTAssertTrue(store.isWorkspaceFocused(sharedWs))

        let focusedWaves = waves.filter { store.isWaveFocused($0, in: sharedWs) }
        XCTAssertEqual(focusedWaves.map(\.id), ["wave-1850", "wave-1851"])

        let visibleNodes = tree.filter { store.isIssueNodeFocused($0, in: waves, workspace: sharedWs) }
        XCTAssertEqual(visibleNodes.map(\.identifier), ["TRA-1850", "TRA-1851"])

        // Remote-only .mine node (TRA-1852 with zero local waves) is hidden!
        XCTAssertFalse(store.isIssueNodeFocused(tree[2], in: waves, workspace: sharedWs))
        // .others and .unknown nodes are hidden even though waves exist!
        XCTAssertFalse(store.isIssueNodeFocused(tree[3], in: waves, workspace: sharedWs))
        XCTAssertFalse(store.isIssueNodeFocused(tree[4], in: waves, workspace: sharedWs))

        // Legacy node with ownership == nil: visible only if matching local mine wave exists
        let legacyMineNode = ExternalTaskNode(id: "sub-1850", identifier: "TRA-1850", title: "旧版本人子单", ownership: nil)
        let legacyOthersNode = ExternalTaskNode(id: "sub-1853", identifier: "TRA-1853", title: "旧版他人子单", ownership: nil)
        let legacyRemoteNode = ExternalTaskNode(id: "sub-1852", identifier: "TRA-1852", title: "旧版远端无波次子单", ownership: nil)
        XCTAssertTrue(store.isIssueNodeFocused(legacyMineNode, in: waves, workspace: sharedWs))
        XCTAssertFalse(store.isIssueNodeFocused(legacyOthersNode, in: waves, workspace: sharedWs))
        XCTAssertFalse(store.isIssueNodeFocused(legacyRemoteNode, in: waves, workspace: sharedWs))
    }

    // MARK: - 5. Offscreen SwiftUI Rendering & Source Guardrail Verification

    @MainActor
    func testDrawerHeaderAndExpandedDrawerRenderOffscreenAndSourceHasNoLegacyFilterOrEmptyCard() throws {
        let defaults = makeIsolatedDefaults()
        let store = PulseStore(userDefaults: defaults)
        store.isExpanded = true
        store.visualExpanded = true

        let othersWs = makeMulticaWorkspace(
            id: "multica:others-ui",
            projectName: "RemoteFeature",
            issueId: "issue-ui-1",
            identifier: "UI-12",
            ownership: .others,
            ownerName: "David"
        )
        let mineEmptyWs = makeMulticaWorkspace(
            id: "multica:mine-empty-ui",
            projectName: "MineEmptyFeature",
            issueId: "issue-ui-2",
            identifier: "UI-13",
            ownership: .mine,
            ownerName: "我",
            includeWave: false
        )

        // 1) All workspaces hidden (others + mine-without-local-waves) -> falls through to standard empty state cleanly
        store.applySnapshot(sessions: [], workspaces: [othersWs, mineEmptyWs])
        XCTAssertTrue(store.displayWorkspaces.isEmpty)

        let headerEmpty = DrawerHeaderView(store: store, onCollapse: {})
            .frame(width: 610)
            .environment(\.colorScheme, .dark)
        let headerHost1 = NSHostingView(rootView: headerEmpty)
        headerHost1.frame = NSRect(x: 0, y: 0, width: 610, height: 42)
        headerHost1.layoutSubtreeIfNeeded()
        XCTAssertGreaterThan(headerHost1.fittingSize.height, 0)

        let drawerEmpty = ExpandedDrawerView(store: store, metrics: defaultNotchMetrics, onCollapse: {})
            .frame(width: 610, height: 320)
            .environment(\.colorScheme, .dark)
        let drawerHost1 = NSHostingView(rootView: drawerEmpty)
        drawerHost1.frame = NSRect(x: 0, y: 0, width: 610, height: 320)
        drawerHost1.layoutSubtreeIfNeeded()
        XCTAssertEqual(drawerHost1.frame.width, 610)

        // 2) Shared parent requirement with 2 local mine sub-issues renders cleanly offscreen
        let sharedTree: [ExternalTaskNode] = [
            ExternalTaskNode(id: "s1", identifier: "TRA-1850", title: "本人子单 A", status: "in_progress", statusCategory: "started", depth: 1, ownership: .mine, ownerName: "我"),
            ExternalTaskNode(id: "s2", identifier: "TRA-1851", title: "本人子单 B", status: "in_progress", statusCategory: "started", depth: 1, ownership: .mine, ownerName: "我"),
            ExternalTaskNode(id: "s3", identifier: "TRA-1852", title: "远端未执行子单", status: "todo", statusCategory: "unstarted", depth: 1, ownership: .mine, ownerName: "我"),
            ExternalTaskNode(id: "s4", identifier: "TRA-1853", title: "同事子单 C", status: "in_progress", statusCategory: "started", depth: 1, ownership: .others, ownerName: "Alice"),
        ]
        let sharedReq = ExternalTaskContext(
            issueId: "s1",
            identifier: "TRA-1850",
            title: "本人子单 A",
            rootIssueId: "root-1847",
            rootIdentifier: "TRA-1847",
            rootTitle: "共享父需求",
            rootIssueUrl: "https://multica.example.com/issues/TRA-1847",
            issueTree: sharedTree,
            ownership: .others,
            ownerName: "Alice"
        )
        let mineWs1 = makeMulticaWorkspace(
            id: "multica:s1",
            projectName: "SharedParent",
            issueId: "s1",
            rootIssueId: "root-1847",
            identifier: "TRA-1850",
            rootIdentifier: "TRA-1847",
            ownership: .mine,
            ownerName: "我"
        )
        let mineWs2 = makeMulticaWorkspace(
            id: "multica:s2",
            projectName: "SharedParent",
            issueId: "s2",
            rootIssueId: "root-1847",
            identifier: "TRA-1851",
            rootIdentifier: "TRA-1847",
            ownership: .mine,
            ownerName: "我"
        )
        let sharedWs = WorkspaceSummary(
            id: "multica:root-1847",
            projectName: "SharedParent",
            cwd: "/Users/dev/SharedParent",
            agentTypes: ["codex"],
            primarySessionId: "sess-multica:s1",
            isBusy: true,
            activeWorkerCount: 2,
            totalSessionCount: 2,
            health: .healthy,
            lastActivityAt: 1_759_260_200_000,
            headline: "共享父需求推进中",
            waves: mineWs1.waves + mineWs2.waves,
            externalTaskRequirement: sharedReq,
            ownership: .others,
            ownerName: "Alice"
        )
        store.applySnapshot(sessions: [], workspaces: [sharedWs, othersWs, mineEmptyWs])
        XCTAssertEqual(store.displayWorkspaces.map(\.id), [sharedWs.id])
        XCTAssertEqual(store.selectedWorkspaceId, sharedWs.id)

        let drawerShared = ExpandedDrawerView(store: store, metrics: defaultNotchMetrics, onCollapse: {})
            .frame(width: 610, height: 420)
            .environment(\.colorScheme, .dark)
        let drawerHost2 = NSHostingView(rootView: drawerShared)
        drawerHost2.frame = NSRect(x: 0, y: 0, width: 610, height: 420)
        drawerHost2.layoutSubtreeIfNeeded()
        XCTAssertEqual(drawerHost2.frame.width, 610)

        // 3) Source check: ExpandedDrawerView.swift contains no legacy filter/claim/empty-placeholder copy
        let testsDir = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
        let drawerSourceURL = testsDir.appendingPathComponent("Sources/AgentPulseNotch/Views/ExpandedDrawerView.swift")
        let drawerSource = try String(contentsOf: drawerSourceURL, encoding: .utf8)
        XCTAssertFalse(drawerSource.contains("看全队"))
        XCTAssertFalse(drawerSource.contains("只看我的"))
        XCTAssertFalse(drawerSource.contains("该 Issue 暂无本机执行记录"))
    }
}
