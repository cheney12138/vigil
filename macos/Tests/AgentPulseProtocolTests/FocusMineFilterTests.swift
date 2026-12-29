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

    @MainActor
    func testActiveMineChildNodeStaysAggregatedUnderOwnedParentAndRootTabDeduplicatesIdentifier() {
        let defaults = makeIsolatedDefaults()
        let store = PulseStore(userDefaults: defaults)

        let rootNode = ExternalTaskNode(
            id: "root-2125",
            identifier: "TRA-2125",
            title: "研发：打车券新增点位",
            status: "in_progress",
            statusCategory: "started",
            depth: 0,
            ownership: .mine,
            ownerName: "我"
        )
        let childInReview = ExternalTaskNode(
            id: "sub-2133",
            identifier: "TRA-2133",
            title: "执行：填单页打车券不显示产品名（train-server + train_mrn_app_main）",
            status: "in_review",
            statusCategory: "in_review",
            parentIssueId: "root-2125",
            depth: 1,
            ownership: .mine,
            ownerName: "我"
        )
        let childTodo = ExternalTaskNode(
            id: "sub-2134",
            identifier: "TRA-2134",
            title: "执行：未开始子单",
            status: "todo",
            statusCategory: "unstarted",
            parentIssueId: "root-2125",
            depth: 1,
            ownership: .mine,
            ownerName: "我"
        )
        let childOthers = ExternalTaskNode(
            id: "sub-2135",
            identifier: "TRA-2135",
            title: "执行：同事子单",
            status: "in_review",
            statusCategory: "in_review",
            parentIssueId: "root-2125",
            depth: 1,
            ownership: .others,
            ownerName: "Alice"
        )

        let req = ExternalTaskContext(
            issueId: "root-2125",
            identifier: "TRA-2125",
            title: "研发：打车券新增点位",
            rootIssueId: "root-2125",
            rootIdentifier: "TRA-2125",
            rootTitle: "研发：打车券新增点位",
            rootIssueUrl: "https://multica.example.com/traffic/issues/root-2125",
            issueTree: [rootNode, childInReview, childTodo, childOthers],
            ownership: .mine,
            ownerName: "我"
        )
        let parentWs = makeMulticaWorkspace(
            id: "multica:TRA-2125",
            projectName: "TRA-2125",
            issueId: "root-2125",
            rootIssueId: "root-2125",
            identifier: "TRA-2125",
            rootIdentifier: "TRA-2125",
            ownership: .mine,
            ownerName: "我"
        )
        let enrichedWs = WorkspaceSummary(
            id: parentWs.id,
            projectName: parentWs.projectName,
            cwd: parentWs.cwd,
            agentTypes: parentWs.agentTypes,
            primarySessionId: parentWs.primarySessionId,
            isBusy: parentWs.isBusy,
            activeWorkerCount: parentWs.activeWorkerCount,
            totalSessionCount: parentWs.totalSessionCount,
            health: parentWs.health,
            lastActivityAt: parentWs.lastActivityAt,
            headline: parentWs.headline,
            waves: parentWs.waves,
            externalTaskRequirement: req,
            ownership: .mine,
            ownerName: "我"
        )

        // TRA-2133 即使暂无本机活跃波次，因归属本人且处于 in_review 且父工作区归属本人，仍聚合可见
        XCTAssertTrue(store.isIssueNodeFocused(rootNode, in: enrichedWs.waves, workspace: enrichedWs))
        XCTAssertTrue(store.isIssueNodeFocused(childInReview, in: enrichedWs.waves, workspace: enrichedWs))
        // 未开始（todo）与同事（others）子单仍隐藏
        XCTAssertFalse(store.isIssueNodeFocused(childTodo, in: enrichedWs.waves, workspace: enrichedWs))
        XCTAssertFalse(store.isIssueNodeFocused(childOthers, in: enrichedWs.waves, workspace: enrichedWs))

        // 二级切换条首项常驻「全部」，自动剔除与顶栏工作区重复的父单 TRA-2125，仅列具体子单
        let visibleTree = req.issueTree?.filter {
            store.isIssueNodeFocused($0, in: enrichedWs.waves, workspace: enrichedWs)
        } ?? []
        XCTAssertEqual(visibleTree.map(\.identifier), ["TRA-2125", "TRA-2133"])
        XCTAssertTrue(ExternalTaskRequirementStrip.isRootParentNode(rootNode, req: req))
        XCTAssertFalse(ExternalTaskRequirementStrip.isRootParentNode(childInReview, req: req))

        let legacyDepthZeroChild = ExternalTaskNode(
            id: "sub-2165",
            identifier: "TRA-2165",
            title: "订详页车站卡加打车入口",
            depth: 0
        )
        XCTAssertFalse(
            ExternalTaskRequirementStrip.isRootParentNode(legacyDepthZeroChild, req: req),
            "当 rootIssueId 已明确指向父单时，缺省 depth=0 的子单不得被误判为父单"
        )

        let subTabs = ExternalTaskRequirementStrip.subIssueNodes(from: visibleTree, req: req)
        XCTAssertEqual(subTabs.map(\.identifier), ["TRA-2133"])
        XCTAssertTrue(ExternalTaskRequirementStrip.shouldShowSubIssueStrip(visibleTree: visibleTree, req: req))
        XCTAssertFalse(ExternalTaskRequirementStrip.shouldShowSubIssueStrip(visibleTree: [rootNode], req: req))
    }

    @MainActor
    func testPinnedTopLevelParentShowsAllNonCancelledChildrenRegardlessOfStatusOrOwnership() {
        let defaults = makeIsolatedDefaults()
        let store = PulseStore(userDefaults: defaults)

        let rootNode = ExternalTaskNode(
            id: "root-2149",
            identifier: "TRA-2149",
            title: "占座优化-登录引导优化C端部分",
            status: "in_progress",
            statusCategory: "started",
            depth: 0,
            ownership: .mine,
            ownerName: "我"
        )
        let childMineDev = ExternalTaskNode(
            id: "sub-2150",
            identifier: "TRA-2150",
            title: "研发：占座优化-登录引导优化C端部分",
            status: "in_progress",
            statusCategory: "started",
            parentIssueId: "root-2149",
            depth: 1,
            ownership: .mine,
            ownerName: "我"
        )
        let childTeammateFrontend = ExternalTaskNode(
            id: "sub-2153",
            identifier: "TRA-2153",
            title: "占座优化-登录引导优化C端部分｜前端开发",
            status: "in_progress",
            statusCategory: "started",
            parentIssueId: "root-2149",
            depth: 1,
            ownership: .others,
            ownerName: "Bob"
        )
        let childTodo = ExternalTaskNode(
            id: "sub-2160",
            identifier: "TRA-2160",
            title: "执行：埋点联调验证",
            status: "todo",
            statusCategory: "unstarted",
            parentIssueId: "sub-2150",
            depth: 2,
            ownership: .mine,
            ownerName: "我"
        )
        let childDone = ExternalTaskNode(
            id: "sub-2161",
            identifier: "TRA-2161",
            title: "执行：接口契约评审",
            status: "done",
            statusCategory: "completed",
            parentIssueId: "sub-2150",
            depth: 2,
            ownership: .unknown
        )
        let childCancelled = ExternalTaskNode(
            id: "sub-2162",
            identifier: "TRA-2162",
            title: "执行：废弃方案",
            status: "cancelled",
            statusCategory: "cancelled",
            parentIssueId: "root-2149",
            depth: 1,
            ownership: .mine
        )

        let fullTree = [rootNode, childMineDev, childTeammateFrontend, childTodo, childDone, childCancelled]
        let req = ExternalTaskContext(
            issueId: "root-2149",
            identifier: "TRA-2149",
            title: "占座优化-登录引导优化C端部分",
            rootIssueId: "root-2149",
            rootIdentifier: "TRA-2149",
            rootTitle: "占座优化-登录引导优化C端部分",
            rootIssueUrl: "https://multica.example.com/traffic/issues/root-2149",
            issueTree: fullTree,
            ownership: .mine,
            ownerName: "我"
        )
        let baseWs = makeMulticaWorkspace(
            id: "multica:TRA-2149",
            projectName: "TRA-2149",
            issueId: "root-2149",
            rootIssueId: "root-2149",
            identifier: "TRA-2149",
            rootIdentifier: "TRA-2149",
            ownership: .mine,
            ownerName: "我"
        )
        let ws = WorkspaceSummary(
            id: baseWs.id,
            projectName: baseWs.projectName,
            cwd: baseWs.cwd,
            agentTypes: baseWs.agentTypes,
            primarySessionId: baseWs.primarySessionId,
            isBusy: baseWs.isBusy,
            activeWorkerCount: baseWs.activeWorkerCount,
            totalSessionCount: baseWs.totalSessionCount,
            health: baseWs.health,
            lastActivityAt: baseWs.lastActivityAt,
            headline: baseWs.headline,
            waves: baseWs.waves,
            externalTaskRequirement: req,
            ownership: .mine,
            ownerName: "我"
        )

        // 1. 未 Pin 时：同事子单 / todo / 无活跃波次的 done / cancelled 保持隐藏
        let unpinnedVisible = fullTree.filter { store.isIssueNodeFocused($0, in: ws.waves, workspace: ws) }
        XCTAssertEqual(unpinnedVisible.map(\.identifier), ["TRA-2149", "TRA-2150"])

        // 2. Pin 顶级父节点后：只放宽状态限制（展示待执行、已关单、多级孙节点），
        //    但 Owner 明确是同事（ownership == .others）的协作子单与已取消子单仍严格过滤。
        store.toggleWorkspacePin("multica:TRA-2149")
        let pinnedVisible = fullTree.filter { store.isIssueNodeFocused($0, in: ws.waves, workspace: ws) }
        XCTAssertEqual(
            pinnedVisible.map(\.identifier),
            ["TRA-2149", "TRA-2150", "TRA-2160", "TRA-2161"]
        )
        XCTAssertFalse(store.isIssueNodeFocused(childTeammateFrontend, in: ws.waves, workspace: ws))

        let pinnedSubTabs = ExternalTaskRequirementStrip.subIssueNodes(from: pinnedVisible, req: req)
        XCTAssertEqual(
            pinnedSubTabs.map(\.identifier),
            ["TRA-2150", "TRA-2160", "TRA-2161"]
        )
        XCTAssertTrue(ExternalTaskRequirementStrip.shouldShowSubIssueStrip(visibleTree: pinnedVisible, req: req))

        let overview = ExternalTaskOverviewTreeModel.build(
            req: req,
            visibleTree: pinnedVisible,
            focusedWaves: ws.waves
        )
        XCTAssertEqual(overview.children.map(\.node.identifier), ["TRA-2150", "TRA-2160", "TRA-2161"])
        XCTAssertEqual(ExternalTaskOverviewTreeModel.remoteStatusText(for: childCancelled), "已取消")
    }

    @MainActor
    func testExternalTaskRemoteNodeCardRendersWithMascotAtDrawerWidth() {
        let defaults = makeIsolatedDefaults()
        let store = PulseStore(userDefaults: defaults)

        let childNode = ExternalTaskNode(
            id: "sub-2133",
            identifier: "TRA-2133",
            title: "执行：填单页打车券不显示产品名（train-server + train_mrn_app_main）",
            status: "in_review",
            statusCategory: "in_review",
            parentIssueId: "root-2125",
            depth: 1,
            ownership: .mine,
            ownerName: "我"
        )
        let req = ExternalTaskContext(
            issueId: "root-2125",
            identifier: "TRA-2125",
            title: "研发：打车券新增点位",
            rootIssueId: "root-2125",
            rootIdentifier: "TRA-2125",
            rootTitle: "研发：打车券新增点位",
            rootIssueUrl: "https://multica.example.com/traffic/issues/root-2125",
            issueTree: [childNode],
            ownership: .mine,
            ownerName: "我"
        )
        let workspace = makeMulticaWorkspace(
            id: "multica:TRA-2125",
            projectName: "TRA-2125",
            issueId: "root-2125",
            rootIssueId: "root-2125",
            identifier: "TRA-2125",
            rootIdentifier: "TRA-2125",
            ownership: .mine,
            ownerName: "我",
            includeWave: false
        )

        var openedURLs: [String] = []
        let view = ExternalTaskRemoteNodeCard(
            store: store,
            workspace: workspace,
            req: req,
            node: childNode,
            onOpenURL: { openedURLs.append($0) }
        )
        .frame(width: 548)
        .environment(\.colorScheme, .dark)

        let host = NSHostingView(rootView: view)
        host.frame = NSRect(x: 0, y: 0, width: 548, height: 220)
        host.layoutSubtreeIfNeeded()
        XCTAssertEqual(host.frame.width, 548)
        XCTAssertGreaterThan(host.fittingSize.height, 0)
        XCTAssertTrue(openedURLs.isEmpty)
    }

    // MARK: - 5. All-Tab Multi-Sub-Issue Display

    private func makeExternalTaskWave(
        id: String,
        issueId: String,
        identifier: String,
        title: String,
        isRunning: Bool,
        startedAt: Double = 1_759_260_000_000
    ) -> WorkWave {
        let task = ExternalTaskContext(
            issueId: issueId,
            identifier: identifier,
            title: title,
            rootIssueId: "root-2125",
            rootIdentifier: "TRA-2125",
            ownership: .mine,
            ownerUserId: "user-me",
            ownerName: "我"
        )
        return WorkWave(
            id: id,
            mode: .singleTurn,
            title: title,
            summary: isRunning ? "处理中" : "已完成",
            decisionNote: nil,
            userPrompt: "执行任务",
            agentTypes: ["codex"],
            orchestratorAgentType: nil,
            startedAt: startedAt,
            endedAt: isRunning ? nil : startedAt + 5_000,
            isRunning: isRunning,
            runningWorkerCount: isRunning ? 1 : 0,
            totalWorkerCount: 1,
            health: .healthy,
            evidenceLevel: .runtimeProbed,
            actionCount: 2,
            mutationCount: 1,
            verifyPassCount: isRunning ? 0 : 1,
            verifyFailCount: 0,
            touchedFiles: [],
            inspectedFiles: [],
            primarySessionId: "sess-\(id)",
            primaryTurnId: nil,
            turnNumber: 1,
            dominantPhase: isRunning ? .mutating : .verifying,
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
            externalTask: task,
            hasAiNarrative: nil,
            executionSurface: .headlessOrchestrated
        )
    }

    private func makeSubIssueNode(
        id: String,
        identifier: String,
        title: String,
        status: String = "in_review"
    ) -> ExternalTaskNode {
        ExternalTaskNode(
            id: id,
            identifier: identifier,
            title: title,
            status: status,
            statusCategory: status == "in_progress" ? "started" : "in_review",
            parentIssueId: "root-2125",
            depth: 1,
            ownership: .mine,
            ownerName: "我"
        )
    }

    func testAllTabDisplayShowsRunningAndSettledSubIssuesRunningFirst() {
        let node2133 = makeSubIssueNode(
            id: "sub-2133",
            identifier: "TRA-2133",
            title: "执行：填单页打车券不显示产品名",
            status: "in_progress"
        )
        let node2165 = makeSubIssueNode(
            id: "sub-2165",
            identifier: "TRA-2165",
            title: "订详页车站卡加打车入口",
            status: "in_review"
        )
        // Intentionally place settled wave before running wave to verify running-first ordering.
        let settled2165 = makeExternalTaskWave(
            id: "wave-2165",
            issueId: "sub-2165",
            identifier: "TRA-2165",
            title: "订详页车站卡加打车入口",
            isRunning: false,
            startedAt: 2_000
        )
        let running2133 = makeExternalTaskWave(
            id: "wave-2133",
            issueId: "sub-2133",
            identifier: "TRA-2133",
            title: "填单页打车券不显示产品名",
            isRunning: true,
            startedAt: 1_000
        )

        let resolved = ExpandedDrawerView.resolveAllTabExternalTaskDisplay(
            focusedWaves: [settled2165, running2133],
            subIssueTabs: [node2133, node2165]
        )

        XCTAssertEqual(resolved.waves.map(\.id), ["wave-2133", "wave-2165"])
        XCTAssertEqual(resolved.waves.map { $0.externalTask?.identifier }, ["TRA-2133", "TRA-2165"])
        XCTAssertTrue(resolved.remoteNodes.isEmpty)
    }

    func testAllTabDisplayShowsMultipleSettledSubIssuesAndDeduplicatesSameSubIssue() {
        let node2133 = makeSubIssueNode(
            id: "sub-2133",
            identifier: "TRA-2133",
            title: "执行：填单页打车券不显示产品名"
        )
        let node2165 = makeSubIssueNode(
            id: "sub-2165",
            identifier: "TRA-2165",
            title: "订详页车站卡加打车入口"
        )
        let wave2133Latest = makeExternalTaskWave(
            id: "wave-2133-latest",
            issueId: "sub-2133",
            identifier: "TRA-2133",
            title: "填单页打车券不显示产品名",
            isRunning: false,
            startedAt: 3_000
        )
        let wave2133OlderLowercase = makeExternalTaskWave(
            id: "wave-2133-older",
            issueId: "sub-2133",
            identifier: "tra-2133",
            title: "填单页打车券不显示产品名（旧）",
            isRunning: false,
            startedAt: 1_500
        )
        let wave2165 = makeExternalTaskWave(
            id: "wave-2165",
            issueId: "sub-2165",
            identifier: "TRA-2165",
            title: "订详页车站卡加打车入口",
            isRunning: false,
            startedAt: 2_000
        )

        let resolved = ExpandedDrawerView.resolveAllTabExternalTaskDisplay(
            focusedWaves: [wave2133Latest, wave2133OlderLowercase, wave2165],
            subIssueTabs: [node2133, node2165]
        )

        XCTAssertEqual(resolved.waves.map(\.id), ["wave-2133-latest", "wave-2165"])
        XCTAssertTrue(resolved.remoteNodes.isEmpty)
    }

    @MainActor
    func testAllTabDisplayIncludesRemoteOnlySubIssuesAndCapsTotalAtSix() {
        let node2133 = makeSubIssueNode(
            id: "sub-2133",
            identifier: "TRA-2133",
            title: "执行：填单页打车券不显示产品名（train-server + train_mrn_app_main）"
        )
        let node2165 = makeSubIssueNode(
            id: "sub-2165",
            identifier: "TRA-2165",
            title: "订详页车站卡加打车入口",
            status: "in_progress"
        )
        let active2165 = makeExternalTaskWave(
            id: "wave-2165",
            issueId: "sub-2165",
            identifier: "TRA-2165",
            title: "订详页车站卡加打车入口",
            isRunning: true
        )

        let resolved = ExpandedDrawerView.resolveAllTabExternalTaskDisplay(
            focusedWaves: [active2165],
            subIssueTabs: [node2133, node2165]
        )

        XCTAssertEqual(resolved.waves.map(\.id), ["wave-2165"])
        XCTAssertEqual(resolved.remoteNodes.map(\.identifier), ["TRA-2133"])
        XCTAssertEqual(
            ExternalTaskRemoteNodeCard.compactContextHeaderText(for: node2133),
            "TRA-2133 · 填单页打车券不显示产品名"
        )

        // Cap total rendered items (waves + remoteNodes) at 6 while preserving subIssueTabs order.
        let extraNodes = (1...6).map { index in
            makeSubIssueNode(
                id: "sub-extra-\(index)",
                identifier: "TRA-300\(index)",
                title: "子任务 \(index)"
            )
        }
        let capped = ExpandedDrawerView.resolveAllTabExternalTaskDisplay(
            focusedWaves: [active2165],
            subIssueTabs: [node2133, node2165] + extraNodes
        )
        XCTAssertEqual(capped.waves.count, 1)
        XCTAssertEqual(capped.remoteNodes.count, 5)
        XCTAssertEqual(
            capped.remoteNodes.map(\.identifier),
            ["TRA-2133", "TRA-3001", "TRA-3002", "TRA-3003", "TRA-3004"]
        )

        // Compact header variant of ExternalTaskRemoteNodeCard lays out cleanly.
        let defaults = makeIsolatedDefaults()
        let store = PulseStore(userDefaults: defaults)
        let req = ExternalTaskContext(
            issueId: "root-2125",
            identifier: "TRA-2125",
            title: "研发：打车券新增点位",
            rootIssueId: "root-2125",
            rootIdentifier: "TRA-2125",
            rootIssueUrl: "https://multica.example.com/traffic/issues/root-2125",
            issueTree: [node2133, node2165],
            ownership: .mine,
            ownerName: "我"
        )
        let workspace = makeMulticaWorkspace(
            id: "multica:TRA-2125",
            projectName: "TRA-2125",
            issueId: "root-2125",
            rootIssueId: "root-2125",
            identifier: "TRA-2125",
            rootIdentifier: "TRA-2125",
            ownership: .mine,
            ownerName: "我",
            includeWave: false
        )
        let viewWithHeader = ExternalTaskRemoteNodeCard(
            store: store,
            workspace: workspace,
            req: req,
            node: node2133,
            showCompactContextHeader: true,
            onOpenURL: { _ in }
        )
        .frame(width: 548)
        .environment(\.colorScheme, .dark)
        let host = NSHostingView(rootView: viewWithHeader)
        host.frame = NSRect(x: 0, y: 0, width: 548, height: 240)
        host.layoutSubtreeIfNeeded()
        XCTAssertGreaterThan(host.fittingSize.height, 0)
    }

    func testSpecificSubIssueTabStillSelectsOnlyLatestWaveOrRemoteCard() {
        let node2133 = makeSubIssueNode(
            id: "sub-2133",
            identifier: "TRA-2133",
            title: "填单页打车券不显示产品名",
            status: "in_progress"
        )
        let node2165 = makeSubIssueNode(
            id: "sub-2165",
            identifier: "TRA-2165",
            title: "订详页车站卡加打车入口"
        )
        let nodeRemote = makeSubIssueNode(
            id: "sub-2199",
            identifier: "TRA-2199",
            title: "纯远端待验收子单"
        )
        let settled2133New = makeExternalTaskWave(
            id: "wave-2133-settled-new",
            issueId: "sub-2133",
            identifier: "TRA-2133",
            title: "填单页打车券不显示产品名",
            isRunning: false,
            startedAt: 4_000
        )
        let running2133 = makeExternalTaskWave(
            id: "wave-2133-running",
            issueId: "sub-2133",
            identifier: "TRA-2133",
            title: "填单页打车券不显示产品名",
            isRunning: true,
            startedAt: 3_000
        )
        let settled2165Latest = makeExternalTaskWave(
            id: "wave-2165-latest",
            issueId: "sub-2165",
            identifier: "TRA-2165",
            title: "订详页车站卡加打车入口",
            isRunning: false,
            startedAt: 2_500
        )
        let settled2165Older = makeExternalTaskWave(
            id: "wave-2165-older",
            issueId: "sub-2165",
            identifier: "TRA-2165",
            title: "订详页车站卡加打车入口（旧）",
            isRunning: false,
            startedAt: 1_000
        )
        let allWaves = [settled2133New, running2133, settled2165Latest, settled2165Older]

        // Running sub-issue tab: picks only the latest running wave for that sub-issue.
        let picked2133 = ExpandedDrawerView.resolveSelectedSubIssueWaves(
            focusedWaves: allWaves,
            activeIssueNode: node2133
        )
        XCTAssertEqual(picked2133.map(\.id), ["wave-2133-running"])

        // Settled sub-issue tab: picks only the latest 1 settled wave for that sub-issue.
        let picked2165 = ExpandedDrawerView.resolveSelectedSubIssueWaves(
            focusedWaves: allWaves,
            activeIssueNode: node2165
        )
        XCTAssertEqual(picked2165.map(\.id), ["wave-2165-latest"])

        // Remote-only sub-issue tab: returns empty so ExternalTaskRemoteNodeCard renders.
        let pickedRemote = ExpandedDrawerView.resolveSelectedSubIssueWaves(
            focusedWaves: allWaves,
            activeIssueNode: nodeRemote
        )
        XCTAssertTrue(pickedRemote.isEmpty)
    }

    // MARK: - 6. All-Tab Overview Tree Model & Card

    private func makeTreeNode(
        id: String,
        identifier: String,
        title: String,
        status: String = "in_review",
        parentIssueId: String? = "root-2125",
        depth: Int = 1
    ) -> ExternalTaskNode {
        ExternalTaskNode(
            id: id,
            identifier: identifier,
            title: title,
            status: status,
            statusCategory: status == "in_progress" ? "started" : (status == "done" ? "completed" : "in_review"),
            parentIssueId: parentIssueId,
            depth: depth,
            ownership: .mine,
            ownerName: "我"
        )
    }

    private func makeTreeWave(
        id: String,
        issueId: String,
        identifier: String,
        title: String,
        isRunning: Bool,
        health: HealthLevel = .healthy,
        startedAt: Double = 1_759_260_000_000,
        currentStepLabel: String? = nil,
        summary: String? = nil,
        deliveryReceipt: DeliveryReceipt? = nil,
        activeGuardrail: GuardrailAlert? = nil,
        liveTelemetry: WaveLiveTelemetry? = nil
    ) -> WorkWave {
        let task = ExternalTaskContext(
            issueId: issueId,
            identifier: identifier,
            title: title,
            rootIssueId: "root-2125",
            rootIdentifier: "TRA-2125",
            ownership: .mine,
            ownerUserId: "user-me",
            ownerName: "我"
        )
        return WorkWave(
            id: id,
            mode: .singleTurn,
            title: title,
            summary: summary ?? (isRunning ? "处理中" : "已完成"),
            decisionNote: nil,
            userPrompt: "执行任务",
            agentTypes: ["codex"],
            orchestratorAgentType: nil,
            startedAt: startedAt,
            endedAt: isRunning ? nil : startedAt + 12_000,
            isRunning: isRunning,
            runningWorkerCount: isRunning ? 1 : 0,
            totalWorkerCount: 1,
            health: health,
            evidenceLevel: .runtimeProbed,
            actionCount: 3,
            mutationCount: 1,
            verifyPassCount: isRunning ? 0 : 1,
            verifyFailCount: 0,
            touchedFiles: [],
            inspectedFiles: [],
            primarySessionId: "sess-\(id)",
            primaryTurnId: nil,
            turnNumber: 1,
            dominantPhase: isRunning ? .mutating : .verifying,
            microSteps: [],
            cacheHit: nil,
            workers: [],
            steeringGuidance: nil,
            timeline: nil,
            codeChanges: nil,
            subagents: nil,
            currentStepStartedAt: isRunning ? startedAt : nil,
            currentStepLabel: currentStepLabel,
            activeAlertBanner: nil,
            liveProgressNote: nil,
            planSteps: nil,
            deliveryReceipt: deliveryReceipt,
            activeGuardrail: activeGuardrail,
            fileConflicts: nil,
            handoffSummary: nil,
            policyViolations: nil,
            historicalTrap: nil,
            stopAttribution: nil,
            externalTask: task,
            hasAiNarrative: nil,
            liveTelemetry: liveTelemetry,
            executionSurface: .headlessOrchestrated
        )
    }

    func testOverviewTreeModelIdentifiesParentWaveOrdersDFSMultiLevelAndHighlightsRunning() {
        let rootNode = makeTreeNode(
            id: "root-2125",
            identifier: "TRA-2125",
            title: "研发：打车券新增点位",
            status: "in_progress",
            parentIssueId: nil,
            depth: 0
        )
        let childSettled = makeTreeNode(
            id: "sub-2133",
            identifier: "TRA-2133",
            title: "执行：填单页打车券不显示产品名",
            status: "in_review",
            parentIssueId: "root-2125",
            depth: 1
        )
        let childRunning = makeTreeNode(
            id: "sub-2165",
            identifier: "TRA-2165",
            title: "订详页车站卡加打车入口",
            status: "in_progress",
            parentIssueId: "root-2125",
            depth: 1
        )
        let grandChildPending = makeTreeNode(
            id: "sub-2170",
            identifier: "TRA-2170",
            title: "埋点字段联调",
            status: "todo",
            parentIssueId: "sub-2165",
            depth: 2
        )
        let greatGrandChild = makeTreeNode(
            id: "sub-2171",
            identifier: "TRA-2171",
            title: "补充单测覆盖",
            status: "todo",
            parentIssueId: "sub-2170",
            depth: 3
        )
        let depth4Child = makeTreeNode(
            id: "sub-2172",
            identifier: "TRA-2172",
            title: "四级视觉缩进封顶验证",
            status: "todo",
            parentIssueId: "sub-2171",
            depth: 4
        )
        let parentSettledWave = makeTreeWave(
            id: "wave-root-old",
            issueId: "root-2125",
            identifier: "TRA-2125",
            title: "研发：打车券新增点位",
            isRunning: false,
            startedAt: 1_000
        )
        let parentRunningWave = makeTreeWave(
            id: "wave-root-run",
            issueId: "root-2125",
            identifier: "TRA-2125",
            title: "研发：打车券新增点位",
            isRunning: true,
            startedAt: 2_000,
            currentStepLabel: "协调子任务进度"
        )
        let wave2133 = makeTreeWave(
            id: "wave-2133",
            issueId: "sub-2133",
            identifier: "TRA-2133",
            title: "填单页打车券不显示产品名",
            isRunning: false,
            startedAt: 3_000,
            deliveryReceipt: DeliveryReceipt(verdict: "verified_pass", summary: "已修复并验证", mutatedSourceFiles: 2)
        )
        let wave2165 = makeTreeWave(
            id: "wave-2165",
            issueId: "sub-2165",
            identifier: "TRA-2165",
            title: "订详页车站卡加打车入口",
            isRunning: true,
            startedAt: 4_000,
            currentStepLabel: "编辑车站卡组件"
        )
        let req = ExternalTaskContext(
            issueId: "root-2125",
            identifier: "TRA-2125",
            title: "研发：打车券新增点位",
            rootIssueId: "root-2125",
            rootIdentifier: "TRA-2125",
            rootTitle: "研发：打车券新增点位",
            issueTree: [rootNode, childSettled, childRunning, grandChildPending, greatGrandChild, depth4Child],
            ownership: .mine,
            ownerName: "我"
        )

        let model = ExternalTaskOverviewTreeModel.build(
            req: req,
            visibleTree: [rootNode, childSettled, childRunning, grandChildPending, greatGrandChild, depth4Child],
            focusedWaves: [parentSettledWave, parentRunningWave, wave2133, wave2165]
        )

        XCTAssertEqual(model.rootNode?.id, "root-2125")
        XCTAssertEqual(model.rootIdentifier, "TRA-2125")
        XCTAssertEqual(model.rootTitle, "研发：打车券新增点位")
        XCTAssertEqual(model.parentWave?.id, "wave-root-run")

        // Running child sub-2165 moves ahead of settled sub-2133; DFS keeps nested descendants contiguous.
        XCTAssertEqual(
            model.children.map(\.node.id),
            ["sub-2165", "sub-2170", "sub-2171", "sub-2172", "sub-2133"]
        )
        XCTAssertEqual(model.children.map(\.depth), [1, 2, 3, 4, 1])
        XCTAssertEqual(model.children.map(\.level), [1, 2, 3, 3, 1])
        XCTAssertEqual(model.runningCount, 1)
        XCTAssertEqual(model.alertCount, 0)
        XCTAssertEqual(model.doneCount, 1)
        XCTAssertFalse(model.isAllDone)

        // Running rail color rule: ONLY running child elbows get railRunning; all others stay railNeutral.
        XCTAssertEqual(model.children[0].elbowColor, TopologyOLED.railRunning)
        XCTAssertEqual(model.children[1].elbowColor, TopologyOLED.railNeutral)
        XCTAssertEqual(model.children[4].elbowColor, TopologyOLED.railNeutral)

        // Clean title strips leading prefix without truncating full text.
        XCTAssertEqual(
            ExternalTaskOverviewTreeModel.cleanDisplayTitle("执行：填单页打车券不显示产品名（train-server）"),
            "填单页打车券不显示产品名（train-server）"
        )
    }

    func testOverviewTreeModelRailHighlightPrecedenceAlertAllDoneAndNeutral() {
        let nodeA = makeTreeNode(id: "sub-a", identifier: "TRA-1", title: "子单 A", status: "in_progress")
        let nodeB = makeTreeNode(id: "sub-b", identifier: "TRA-2", title: "子单 B", status: "in_progress")
        let nodeC = makeTreeNode(id: "sub-c", identifier: "TRA-3", title: "子单 C", status: "todo")
        let req = ExternalTaskContext(
            issueId: "root-2125",
            identifier: "TRA-2125",
            title: "父需求",
            rootIssueId: "root-2125",
            rootIdentifier: "TRA-2125",
            issueTree: [nodeA, nodeB, nodeC],
            ownership: .mine
        )

        // 1. Alert takes precedence over running: only alert child elbow turns railAlert.
        let runningWaveA = makeTreeWave(id: "wa", issueId: "sub-a", identifier: "TRA-1", title: "A", isRunning: true)
        let alertWaveB = makeTreeWave(id: "wb", issueId: "sub-b", identifier: "TRA-2", title: "B", isRunning: true, health: .alert)
        let alertModel = ExternalTaskOverviewTreeModel.build(
            req: req,
            visibleTree: [nodeA, nodeB, nodeC],
            focusedWaves: [runningWaveA, alertWaveB]
        )
        XCTAssertNil(alertModel.rootNode)
        XCTAssertNil(alertModel.parentWave)
        XCTAssertEqual(alertModel.rootIdentifier, "TRA-2125")
        XCTAssertEqual(alertModel.alertCount, 1)
        XCTAssertEqual(alertModel.children.map(\.node.id), ["sub-a", "sub-b", "sub-c"])
        XCTAssertEqual(alertModel.children[0].elbowColor, TopologyOLED.railNeutral)
        XCTAssertEqual(alertModel.children[1].elbowColor, TopologyOLED.railAlert)
        XCTAssertEqual(alertModel.children[2].elbowColor, TopologyOLED.railNeutral)

        // 2. All done: every elbow turns railAllDone.
        let doneNodeA = makeTreeNode(id: "sub-a", identifier: "TRA-1", title: "子单 A", status: "done")
        let doneNodeB = makeTreeNode(id: "sub-b", identifier: "TRA-2", title: "子单 B", status: "in_review")
        let settledWaveB = makeTreeWave(id: "wb-done", issueId: "sub-b", identifier: "TRA-2", title: "B", isRunning: false)
        let allDoneModel = ExternalTaskOverviewTreeModel.build(
            req: req,
            visibleTree: [doneNodeA, doneNodeB],
            focusedWaves: [settledWaveB]
        )
        XCTAssertTrue(allDoneModel.isAllDone)
        XCTAssertEqual(allDoneModel.doneCount, 2)
        XCTAssertTrue(allDoneModel.children.allSatisfy { $0.elbowColor == TopologyOLED.railAllDone })

        // 3. Only pending remote nodes: every elbow stays railNeutral.
        let pendingModel = ExternalTaskOverviewTreeModel.build(
            req: req,
            visibleTree: [nodeC],
            focusedWaves: []
        )
        XCTAssertFalse(pendingModel.isAllDone)
        XCTAssertEqual(pendingModel.children.map(\.elbowColor), [TopologyOLED.railNeutral])
    }

    @MainActor
    func testExternalTaskAllOverviewTreeCardOffscreenRenderAt540Width() {
        let defaults = makeIsolatedDefaults()
        let store = PulseStore(userDefaults: defaults)

        let rootNode = makeTreeNode(
            id: "root-2125",
            identifier: "TRA-2125",
            title: "研发：打车券新增点位",
            status: "in_progress",
            parentIssueId: nil,
            depth: 0
        )
        let childRunning = makeTreeNode(
            id: "sub-2133",
            identifier: "TRA-2133",
            title: "执行：填单页打车券不显示产品名",
            status: "in_progress"
        )
        let childSettled = makeTreeNode(
            id: "sub-2165",
            identifier: "TRA-2165",
            title: "订详页车站卡加打车入口",
            status: "in_review"
        )
        let childRemote = makeTreeNode(
            id: "sub-2199",
            identifier: "TRA-2199",
            title: "埋点回归验收",
            status: "in_review"
        )

        let parentWave = makeTreeWave(
            id: "wave-root",
            issueId: "root-2125",
            identifier: "TRA-2125",
            title: "研发：打车券新增点位",
            isRunning: true,
            currentStepLabel: "推进两个研发子单"
        )
        let runningWave = makeTreeWave(
            id: "wave-2133",
            issueId: "sub-2133",
            identifier: "TRA-2133",
            title: "填单页打车券不显示产品名",
            isRunning: true,
            currentStepLabel: "正在修改 CheckoutCouponView"
        )
        let settledWave = makeTreeWave(
            id: "wave-2165",
            issueId: "sub-2165",
            identifier: "TRA-2165",
            title: "订详页车站卡加打车入口",
            isRunning: false,
            deliveryReceipt: DeliveryReceipt(verdict: "verified_pass", summary: "车站卡入口已就绪", mutatedSourceFiles: 3)
        )

        let visibleTree = [rootNode, childRunning, childSettled, childRemote]
        let focusedWaves = [parentWave, runningWave, settledWave]
        let req = ExternalTaskContext(
            issueId: "root-2125",
            identifier: "TRA-2125",
            title: "研发：打车券新增点位",
            rootIssueId: "root-2125",
            rootIdentifier: "TRA-2125",
            rootTitle: "研发：打车券新增点位",
            issueTree: visibleTree,
            ownership: .mine,
            ownerName: "我"
        )
        let workspace = makeMulticaWorkspace(
            id: "multica:TRA-2125",
            projectName: "TRA-2125",
            issueId: "root-2125",
            rootIssueId: "root-2125",
            identifier: "TRA-2125",
            rootIdentifier: "TRA-2125",
            ownership: .mine,
            ownerName: "我",
            includeWave: false
        )

        let view = ExternalTaskAllOverviewTreeCard(
            store: store,
            workspace: workspace,
            req: req,
            visibleTree: visibleTree,
            focusedWaves: focusedWaves,
            onSelectSubIssue: { _ in },
            onInspectParentWave: {}
        )
        .frame(width: 540)
        .environment(\.colorScheme, .dark)
        .environment(\.vigilDrawerVisible, false)

        let host = NSHostingView(rootView: view)
        host.frame = NSRect(x: 0, y: 0, width: 540, height: 320)
        host.layoutSubtreeIfNeeded()
        XCTAssertEqual(host.frame.width, 540)
        XCTAssertGreaterThan(host.fittingSize.height, 80)
        XCTAssertLessThan(host.fittingSize.height, 360)

        // Variant without parentWave also lays out cleanly.
        let noParentView = ExternalTaskAllOverviewTreeCard(
            store: store,
            workspace: workspace,
            req: req,
            visibleTree: [childRunning, childSettled, childRemote],
            focusedWaves: [runningWave, settledWave],
            onSelectSubIssue: { _ in },
            onInspectParentWave: {}
        )
        .frame(width: 540)
        .environment(\.colorScheme, .dark)
        .environment(\.vigilDrawerVisible, false)

        let noParentHost = NSHostingView(rootView: noParentView)
        noParentHost.frame = NSRect(x: 0, y: 0, width: 540, height: 320)
        noParentHost.layoutSubtreeIfNeeded()
        XCTAssertGreaterThan(noParentHost.fittingSize.height, 80)
    }
}
