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
        ownership: MulticaOwnership?,
        ownerName: String? = nil,
        isBusy: Bool = true,
        lastActivityAt: Double = 1_759_260_000_000
    ) -> WorkspaceSummary {
        let issue = MulticaIssueContext(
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
            multicaIssue: issue,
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
            waves: [wave],
            multicaRequirement: issue,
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

    func testWorkspaceAndMulticaIssueContextDecodingOwnershipAndLegacyFallback() throws {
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
        XCTAssertTrue(mineWs.isMulticaWorkspace)
        XCTAssertEqual(mineWs.ownership, .mine)
        XCTAssertEqual(mineWs.ownerName, "钱宇辰")
        XCTAssertEqual(mineWs.multicaRequirement?.ownership, .mine)
        XCTAssertEqual(mineWs.multicaRequirement?.ownerUserId, "u-001")
        XCTAssertEqual(mineWs.multicaRequirement?.ownerName, "钱宇辰")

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
        XCTAssertEqual(othersWs.multicaRequirement?.ownership, .others)
        XCTAssertEqual(othersWs.multicaRequirement?.ownerUserId, "u-002")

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
        XCTAssertEqual(unknownWs.multicaRequirement?.ownership, .unknown)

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
        XCTAssertTrue(legacyWs.isMulticaWorkspace)
        XCTAssertNil(legacyWs.ownership)
        XCTAssertNil(legacyWs.ownerName)
        XCTAssertNil(legacyWs.multicaRequirement?.ownership)
        XCTAssertNil(legacyWs.multicaRequirement?.ownerUserId)
        XCTAssertNil(legacyWs.multicaRequirement?.ownerName)

        let localJson = """
        {
          "id": "/Users/dev/local-repo",
          "projectName": "LocalRepo",
          "cwd": "/Users/dev/local-repo"
        }
        """
        let localWs = try JSONDecoder().decode(WorkspaceSummary.self, from: Data(localJson.utf8))
        XCTAssertFalse(localWs.isMulticaWorkspace)
    }

    // MARK: - 2. Focus Filter Behavior & Tab Cycling

    @MainActor
    func testFocusMineOnlyFiltersDisplayWorkspacesCountsHiddenAndCyclesVisibleTabs() {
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
            workspaces: [localWs, mineWs, othersWs, unknownWs, nilOwnershipMulticaWs]
        )

        XCTAssertFalse(store.focusMineOnly)
        XCTAssertTrue(store.hasAnyMulticaWorkspace)
        XCTAssertEqual(store.allDeduplicatedWorkspaces.count, 5)
        XCTAssertEqual(store.displayWorkspaces.count, 5)
        XCTAssertEqual(store.hiddenUnfocusedWorkspaceCount, 0)

        // Select an others workspace, then enable focusMineOnly
        store.selectWorkspace(othersWs.id)
        XCTAssertEqual(store.selectedWorkspaceId, othersWs.id)

        store.toggleFocusMineOnly()
        XCTAssertTrue(store.focusMineOnly)
        XCTAssertEqual(store.toastMessage, "已只看我的任务")
        XCTAssertEqual(store.displayWorkspaces.map(\.id), [localWs.id, mineWs.id])
        XCTAssertEqual(store.hiddenUnfocusedWorkspaceCount, 3)

        // Selection automatically moved away from hidden othersWs to first visible workspace
        XCTAssertEqual(store.selectedWorkspaceId, localWs.id)

        // Attempting to select a hidden workspace while focusMineOnly == true is ignored
        store.selectWorkspace(othersWs.id)
        XCTAssertEqual(store.selectedWorkspaceId, localWs.id)
        store.selectWorkspace(unknownWs.id)
        XCTAssertEqual(store.selectedWorkspaceId, localWs.id)

        // Tab cycling only visits visible workspaces: localWs -> mineWs -> localWs
        XCTAssertTrue(store.cycleWorkspaceTab())
        XCTAssertEqual(store.selectedWorkspaceId, mineWs.id)
        XCTAssertTrue(store.cycleWorkspaceTab())
        XCTAssertEqual(store.selectedWorkspaceId, localWs.id)

        // Re-applying snapshot keeps selection inside visible workspaces even if othersWs has newer activity
        store.applySnapshot(
            sessions: [],
            workspaces: [othersWs, unknownWs, nilOwnershipMulticaWs, localWs, mineWs]
        )
        XCTAssertTrue([localWs.id, mineWs.id].contains(store.selectedWorkspaceId))
    }

    // MARK: - 3. Manual Claim / Unclaim & IPC Sync

    @MainActor
    func testToggleClaimWorkspaceUpdatesVisibilityPersistenceAndSendsIpcMessage() throws {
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

        // First .snapshot message auto-syncs focus filter once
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
        XCTAssertEqual(initialSync["focusMineOnly"] as? Bool, false)
        XCTAssertEqual(initialSync["claimedKeys"] as? [String], [])

        // Enable focusMineOnly -> both hidden
        store.toggleFocusMineOnly()
        XCTAssertTrue(store.displayWorkspaces.isEmpty)
        XCTAssertEqual(store.hiddenUnfocusedWorkspaceCount, 2)
        XCTAssertNil(store.selectedWorkspace)

        let filterOnMsg = try decodeJsonObject(try XCTUnwrap(recorder.last()))
        XCTAssertEqual(filterOnMsg["type"] as? String, "focus_filter_update")
        XCTAssertEqual(filterOnMsg["focusMineOnly"] as? Bool, true)
        XCTAssertEqual(filterOnMsg["claimedKeys"] as? [String], [])

        // Claim othersWs -> immediately visible
        store.toggleClaimWorkspace(othersWs)
        XCTAssertTrue(store.isWorkspaceClaimed(othersWs))
        XCTAssertEqual(store.toastMessage, "已认领，在「只看我的」中会持续显示")
        XCTAssertEqual(store.displayWorkspaces.map(\.id), [othersWs.id])
        XCTAssertEqual(store.hiddenUnfocusedWorkspaceCount, 1)

        let claimMsg = try decodeJsonObject(try XCTUnwrap(recorder.last()))
        XCTAssertEqual(claimMsg["type"] as? String, "focus_filter_update")
        XCTAssertEqual(claimMsg["focusMineOnly"] as? Bool, true)
        let claimedKeys = Set(claimMsg["claimedKeys"] as? [String] ?? [])
        XCTAssertTrue(claimedKeys.contains("multica:others-2"))
        XCTAssertTrue(claimedKeys.contains("root-others-2"))

        // Reload from same UserDefaults verifies persistence of both flags & claimed keys
        let reloaded = PulseStore(userDefaults: defaults)
        XCTAssertTrue(reloaded.focusMineOnly)
        XCTAssertTrue(reloaded.isWorkspaceClaimed(othersWs))
        XCTAssertFalse(reloaded.isWorkspaceClaimed(unknownWs))

        // Claim unknownWs -> visible, then unclaim -> hidden again
        store.toggleClaimWorkspace(unknownWs)
        XCTAssertTrue(store.isWorkspaceClaimed(unknownWs))
        XCTAssertEqual(store.displayWorkspaces.map(\.id), [othersWs.id, unknownWs.id])
        XCTAssertEqual(store.hiddenUnfocusedWorkspaceCount, 0)

        store.toggleClaimWorkspace(unknownWs)
        XCTAssertFalse(store.isWorkspaceClaimed(unknownWs))
        XCTAssertEqual(store.toastMessage, "已取消认领")
        XCTAssertEqual(store.displayWorkspaces.map(\.id), [othersWs.id])
        XCTAssertEqual(store.hiddenUnfocusedWorkspaceCount, 1)

        let unclaimMsg = try decodeJsonObject(try XCTUnwrap(recorder.last()))
        XCTAssertEqual(unclaimMsg["type"] as? String, "focus_filter_update")
        let remainingKeys = Set(unclaimMsg["claimedKeys"] as? [String] ?? [])
        XCTAssertFalse(remainingKeys.contains("multica:unknown-2"))
        XCTAssertFalse(remainingKeys.contains("issue-unknown-2"))
        XCTAssertTrue(remainingKeys.contains("multica:others-2"))
    }

    // MARK: - 4. Offscreen SwiftUI Rendering (Header, Filtered & Empty-Filter Views)

    @MainActor
    func testDrawerHeaderAndExpandedDrawerRenderOffscreenInFilteredAndEmptyFilterStates() {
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
        let unknownWs = makeMulticaWorkspace(
            id: "multica:unknown-ui",
            projectName: "UnknownFeature",
            issueId: "issue-ui-2",
            identifier: "UI-13",
            ownership: .unknown
        )

        store.applySnapshot(sessions: [], workspaces: [othersWs, unknownWs])
        store.selectWorkspace(othersWs.id)

        // 1) Normal state with Multica ownership + claim button in ExpandedDrawerView & FocusMineToggleButton in header
        let headerNormal = DrawerHeaderView(store: store, onCollapse: {})
            .frame(width: 610)
            .environment(\.colorScheme, .dark)
        let headerHost1 = NSHostingView(rootView: headerNormal)
        headerHost1.frame = NSRect(x: 0, y: 0, width: 610, height: 42)
        headerHost1.layoutSubtreeIfNeeded()
        XCTAssertGreaterThan(headerHost1.fittingSize.height, 0)

        let drawerNormal = ExpandedDrawerView(store: store, metrics: defaultNotchMetrics, onCollapse: {})
            .frame(width: 610, height: 420)
            .environment(\.colorScheme, .dark)
        let drawerHost1 = NSHostingView(rootView: drawerNormal)
        drawerHost1.frame = NSRect(x: 0, y: 0, width: 610, height: 420)
        drawerHost1.layoutSubtreeIfNeeded()
        XCTAssertEqual(drawerHost1.frame.width, 610)

        // 2) focusMineOnly == true with 0 visible workspaces -> empty-filter fallback card
        store.toggleFocusMineOnly()
        XCTAssertTrue(store.displayWorkspaces.isEmpty)
        XCTAssertEqual(store.hiddenUnfocusedWorkspaceCount, 2)

        let headerFilteredEmpty = DrawerHeaderView(store: store, onCollapse: {})
            .frame(width: 610)
            .environment(\.colorScheme, .dark)
        let headerHost2 = NSHostingView(rootView: headerFilteredEmpty)
        headerHost2.frame = NSRect(x: 0, y: 0, width: 610, height: 42)
        headerHost2.layoutSubtreeIfNeeded()
        XCTAssertGreaterThan(headerHost2.fittingSize.height, 0)

        let drawerEmptyFilter = ExpandedDrawerView(store: store, metrics: defaultNotchMetrics, onCollapse: {})
            .frame(width: 610, height: 320)
            .environment(\.colorScheme, .dark)
        let drawerHost2 = NSHostingView(rootView: drawerEmptyFilter)
        drawerHost2.frame = NSRect(x: 0, y: 0, width: 610, height: 320)
        drawerHost2.layoutSubtreeIfNeeded()
        XCTAssertEqual(drawerHost2.frame.width, 610)

        // 3) Claim one workspace while focusMineOnly == true -> claimed state renders cleanly
        store.toggleClaimWorkspace(othersWs)
        store.selectWorkspace(othersWs.id)
        let drawerClaimed = ExpandedDrawerView(store: store, metrics: defaultNotchMetrics, onCollapse: {})
            .frame(width: 610, height: 420)
            .environment(\.colorScheme, .dark)
        let drawerHost3 = NSHostingView(rootView: drawerClaimed)
        drawerHost3.frame = NSRect(x: 0, y: 0, width: 610, height: 420)
        drawerHost3.layoutSubtreeIfNeeded()
        XCTAssertEqual(drawerHost3.frame.width, 610)
    }
}
