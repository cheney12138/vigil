import AppKit
import Foundation
import SwiftUI
import XCTest

@testable import AgentPulseNotch

final class WorktreeScopingAndNotchWidthTests: XCTestCase {

    // MARK: - Helpers

    private func makeIsolatedDefaults() -> UserDefaults {
        let suiteName = "WorktreeScopingAndNotchWidthTests.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suiteName)!
        defaults.removePersistentDomain(forName: suiteName)
        return defaults
    }

    private func makeWave(
        id: String,
        worktreeMeta: WorktreeMeta?
    ) -> WorkWave {
        WorkWave(
            id: id,
            mode: .singleTurn,
            title: "检查 Worktree 操作条作用域",
            summary: "已完成改动并跑通测试",
            decisionNote: nil,
            userPrompt: "优化 Worktree 分支显示",
            agentTypes: ["claude-code"],
            orchestratorAgentType: nil,
            startedAt: 1_759_260_000_000,
            endedAt: 1_759_260_030_000,
            isRunning: false,
            runningWorkerCount: 0,
            totalWorkerCount: 1,
            health: .healthy,
            evidenceLevel: .verifiedPass,
            actionCount: 3,
            mutationCount: 1,
            verifyPassCount: 1,
            verifyFailCount: 0,
            touchedFiles: ["src/index.ts"],
            inspectedFiles: [],
            primarySessionId: "sess-wt-scope",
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
            externalTask: nil,
            hasAiNarrative: nil,
            worktreeMeta: worktreeMeta
        )
    }

    // MARK: - 1. WorktreeMeta Decoding (Backward Compatible)

    func testWorktreeMetaDecodesWithAndWithoutNewOptionalFields() throws {
        let fullJson = """
        {
          "isWorktree": true,
          "mainRepoRoot": "/Users/qianyuchen/work/agentBuild",
          "branch": "vigil/fix-notch-width",
          "mainBranch": "main",
          "isVigilManaged": true,
          "siblingWorkspaceIds": ["ws-sibling-1"]
        }
        """
        let fullMeta = try JSONDecoder().decode(WorktreeMeta.self, from: Data(fullJson.utf8))
        XCTAssertTrue(fullMeta.isWorktree)
        XCTAssertEqual(fullMeta.mainRepoRoot, "/Users/qianyuchen/work/agentBuild")
        XCTAssertEqual(fullMeta.branch, "vigil/fix-notch-width")
        XCTAssertEqual(fullMeta.mainBranch, "main")
        XCTAssertEqual(fullMeta.isVigilManaged, true)
        XCTAssertEqual(fullMeta.siblingWorkspaceIds, ["ws-sibling-1"])

        let legacyJson = """
        {
          "isWorktree": true,
          "mainRepoRoot": "/Users/qianyuchen/work/project/train-active",
          "branch": "feature/add-taxi",
          "siblingWorkspaceIds": []
        }
        """
        let legacyMeta = try JSONDecoder().decode(WorktreeMeta.self, from: Data(legacyJson.utf8))
        XCTAssertTrue(legacyMeta.isWorktree)
        XCTAssertEqual(legacyMeta.mainRepoRoot, "/Users/qianyuchen/work/project/train-active")
        XCTAssertEqual(legacyMeta.branch, "feature/add-taxi")
        XCTAssertNil(legacyMeta.mainBranch)
        XCTAssertNil(legacyMeta.isVigilManaged)
        XCTAssertEqual(legacyMeta.siblingWorkspaceIds, [])
    }

    // MARK: - 2. Vigil-Managed Worktree Scoping

    func testIsVigilManagedWorktreeScoping() {
        let businessPath = "/Users/qianyuchen/work/project/train-active-taxi"
        let businessExplicitFalse = WorktreeMeta(
            isWorktree: true,
            mainRepoRoot: "/Users/qianyuchen/work/project/train-active",
            branch: "feature/add-taxi",
            mainBranch: "master",
            isVigilManaged: false
        )
        XCTAssertFalse(
            WaveCard.isVigilManagedWorktree(meta: businessExplicitFalse, worktreePath: businessPath)
        )

        let businessLegacyNil = WorktreeMeta(
            isWorktree: true,
            mainRepoRoot: "/Users/qianyuchen/work/project/train-active",
            branch: "feature/add-taxi",
            mainBranch: nil,
            isVigilManaged: nil
        )
        XCTAssertFalse(
            WaveCard.isVigilManagedWorktree(meta: businessLegacyNil, worktreePath: businessPath)
        )

        let explicitFalseOverridesHeuristics = WorktreeMeta(
            isWorktree: true,
            mainRepoRoot: "/Users/qianyuchen/work/agentBuild",
            branch: "vigil/manual-opt-out",
            isVigilManaged: false
        )
        XCTAssertFalse(
            WaveCard.isVigilManagedWorktree(
                meta: explicitFalseOverridesHeuristics,
                worktreePath: "/Users/qianyuchen/work/.vigil-worktrees/manual-opt-out",
                lastCreatedPath: "/Users/qianyuchen/work/.vigil-worktrees/manual-opt-out",
                lastCreatedBranch: "vigil/manual-opt-out"
            )
        )

        let explicitTrue = WorktreeMeta(
            isWorktree: true,
            mainRepoRoot: "/Users/qianyuchen/work/agentBuild",
            branch: "feature/custom-name",
            isVigilManaged: true
        )
        XCTAssertTrue(
            WaveCard.isVigilManagedWorktree(meta: explicitTrue, worktreePath: "/tmp/custom-wt")
        )

        let byHiddenDirPath = WorktreeMeta(
            isWorktree: true,
            mainRepoRoot: "/Users/qianyuchen/work/agentBuild",
            branch: "fix/header-align",
            isVigilManaged: nil
        )
        XCTAssertTrue(
            WaveCard.isVigilManagedWorktree(
                meta: byHiddenDirPath,
                worktreePath: "/Users/qianyuchen/work/agentBuild/.vigil-worktrees/fix-header-align"
            )
        )

        let byBranchPrefix = WorktreeMeta(
            isWorktree: true,
            mainRepoRoot: "/Users/qianyuchen/work/agentBuild",
            branch: "vigil/isolate-auth",
            isVigilManaged: nil
        )
        XCTAssertTrue(
            WaveCard.isVigilManagedWorktree(
                meta: byBranchPrefix,
                worktreePath: "/tmp/arbitrary-dir"
            )
        )

        let byLastCreatedPath = WorktreeMeta(
            isWorktree: true,
            mainRepoRoot: "/Users/qianyuchen/work/agentBuild",
            branch: "chore/quick-fix",
            isVigilManaged: nil
        )
        XCTAssertTrue(
            WaveCard.isVigilManagedWorktree(
                meta: byLastCreatedPath,
                worktreePath: "/Users/qianyuchen/work/agentBuild-wt-1",
                lastCreatedPath: "/Users/qianyuchen/work/agentBuild-wt-1"
            )
        )
    }

    // MARK: - 3. Merge-Back Label Resolution

    func testResolvedMergeBackLabelUsesRealLocalBranchAndSafeFallback() {
        let metaWithMaster = WorktreeMeta(
            isWorktree: true,
            mainRepoRoot: "/Users/qianyuchen/work/repo",
            branch: "vigil/task-a",
            mainBranch: "master",
            isVigilManaged: true
        )
        XCTAssertEqual(
            WaveCard.resolvedMergeBackLabel(meta: metaWithMaster, fallbackMainBranch: "main"),
            "合并回本地 master"
        )

        let metaWithoutMainBranch = WorktreeMeta(
            isWorktree: true,
            mainRepoRoot: "/Users/qianyuchen/work/repo",
            branch: "vigil/task-b",
            mainBranch: nil,
            isVigilManaged: true
        )
        XCTAssertEqual(
            WaveCard.resolvedMergeBackLabel(meta: metaWithoutMainBranch, fallbackMainBranch: "main"),
            "合并回本地 main"
        )
        XCTAssertEqual(
            WaveCard.resolvedMergeBackLabel(meta: metaWithoutMainBranch, fallbackMainBranch: "refs/heads/main"),
            "合并回本地 main"
        )
        XCTAssertEqual(
            WaveCard.resolvedMergeBackLabel(meta: metaWithoutMainBranch, fallbackMainBranch: nil),
            "合并回本地主仓"
        )

        let metaDetached = WorktreeMeta(
            isWorktree: true,
            mainRepoRoot: "/Users/qianyuchen/work/repo",
            branch: "vigil/task-c",
            mainBranch: "HEAD",
            isVigilManaged: true
        )
        XCTAssertEqual(
            WaveCard.resolvedMergeBackLabel(meta: metaDetached, fallbackMainBranch: "HEAD"),
            "合并回本地主仓"
        )
    }

    // MARK: - 4. Expanded Notch Width, Concentric Radius & Offscreen Rendering

    @MainActor
    func testExpandedNotchGeometryConcentricityAndOffscreenRenderAt580pt() {
        XCTAssertEqual(NotchGeometry.expandedSize.width, 580)
        XCTAssertEqual(NotchShape.expandedCornerRadius, 20)
        let cardCornerRadius: CGFloat = 14
        XCTAssertEqual(NotchShape.expandedCornerRadius - cardCornerRadius, 6)

        let defaults = makeIsolatedDefaults()
        let store = PulseStore(userDefaults: defaults)
        store.isExpanded = true
        store.visualExpanded = true

        let managedMeta = WorktreeMeta(
            isWorktree: true,
            mainRepoRoot: "/Users/qianyuchen/work/agentBuild",
            branch: "vigil/narrow-notch",
            mainBranch: "master",
            isVigilManaged: true
        )
        let businessMeta = WorktreeMeta(
            isWorktree: true,
            mainRepoRoot: "/Users/qianyuchen/work/project/train-active",
            branch: "feature/add-taxi",
            mainBranch: "master",
            isVigilManaged: false
        )

        let managedWave = makeWave(id: "wave-managed", worktreeMeta: managedMeta)
        let businessWave = makeWave(id: "wave-business", worktreeMeta: businessMeta)

        let managedWorkspace = WorkspaceSummary(
            id: "ws-managed",
            projectName: "Vigil",
            cwd: "/Users/qianyuchen/work/agentBuild/.vigil-worktrees/narrow-notch",
            agentTypes: ["claude-code"],
            primarySessionId: "sess-wt-scope",
            isBusy: false,
            waves: [managedWave],
            worktreeMeta: managedMeta
        )
        let businessWorkspace = WorkspaceSummary(
            id: "ws-business",
            projectName: "train-active-taxi",
            cwd: "/Users/qianyuchen/work/project/train-active-taxi",
            agentTypes: ["claude-code"],
            primarySessionId: "sess-wt-biz",
            isBusy: false,
            waves: [businessWave],
            worktreeMeta: businessMeta
        )
        store.applySnapshot(sessions: [], workspaces: [managedWorkspace, businessWorkspace])
        store.selectWorkspace("ws-managed")

        let metrics = NotchMetrics(
            screenFrame: CGRect(x: 0, y: 0, width: 1512, height: 982),
            hasNotch: true,
            notchWidth: 180,
            notchHeight: 32,
            collapsedSize: CGSize(width: 252, height: 32),
            expandedSize: NotchGeometry.expandedSize
        )

        for wave in [managedWave, businessWave] {
            let card = WaveCard(store: store, wave: wave, isFocusCard: true)
                .frame(width: 548)
                .environment(\.colorScheme, .dark)
            let cardHost = NSHostingView(rootView: card)
            cardHost.frame = NSRect(x: 0, y: 0, width: 548, height: 320)
            cardHost.layoutSubtreeIfNeeded()
            XCTAssertEqual(cardHost.frame.width, 548)
            XCTAssertGreaterThan(cardHost.fittingSize.height, 0)
        }

        let drawer = ExpandedDrawerView(store: store, metrics: metrics, onCollapse: {})
            .frame(width: NotchGeometry.expandedSize.width, height: 420)
            .environment(\.colorScheme, .dark)
        let drawerHost = NSHostingView(rootView: drawer)
        drawerHost.frame = NSRect(x: 0, y: 0, width: NotchGeometry.expandedSize.width, height: 420)
        drawerHost.layoutSubtreeIfNeeded()
        XCTAssertEqual(drawerHost.frame.width, 580)
        XCTAssertGreaterThan(drawerHost.fittingSize.height, 0)
    }
}
