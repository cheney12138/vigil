import AppKit
import Foundation
import SwiftUI
import XCTest

@testable import AgentPulseNotch

final class Phase6WorktreeTests: XCTestCase {

    // MARK: - Helpers

    private func makeIsolatedDefaults() -> UserDefaults {
        let suiteName = "Phase6WorktreeTests.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suiteName)!
        defaults.removePersistentDomain(forName: suiteName)
        return defaults
    }

    private func encodeToJsonObject(_ message: IpcClientMessage) throws -> [String: Any] {
        let data = try JSONEncoder().encode(message)
        let raw = try JSONSerialization.jsonObject(with: data)
        return try XCTUnwrap(raw as? [String: Any])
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

    private func makeWave(
        id: String = "wave-wt-1",
        isRunning: Bool = false,
        worktreeMeta: WorktreeMeta? = nil,
        siblingWorktreeOverlaps: [SiblingWorktreeOverlap]? = nil,
        fileConflicts: [FileConflictDetail]? = nil
    ) -> WorkWave {
        WorkWave(
            id: id,
            mode: .singleTurn,
            title: "隔离修复鉴权冲突",
            summary: "已完成 auth.ts 修改并通过校验",
            decisionNote: nil,
            userPrompt: "在独立 Worktree 修复 token 刷新边界",
            agentTypes: ["claude-code"],
            orchestratorAgentType: nil,
            startedAt: 1_759_260_000_000,
            endedAt: isRunning ? nil : 1_759_260_030_000,
            isRunning: isRunning,
            runningWorkerCount: isRunning ? 1 : 0,
            totalWorkerCount: 1,
            health: .healthy,
            evidenceLevel: isRunning ? .runtimeProbed : .verifiedPass,
            actionCount: 4,
            mutationCount: 2,
            verifyPassCount: isRunning ? 0 : 1,
            verifyFailCount: 0,
            touchedFiles: ["src/auth.ts"],
            inspectedFiles: [],
            primarySessionId: "sess-wt-1",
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
            deliveryReceipt: isRunning ? nil : DeliveryReceipt(
                verdict: "verified_pass",
                summary: "已实测通过 · 改 1 个文件",
                mutatedSourceFiles: 1
            ),
            activeGuardrail: nil,
            fileConflicts: fileConflicts,
            handoffSummary: nil,
            policyViolations: nil,
            historicalTrap: nil,
            stopAttribution: nil,
            externalTask: nil,
            hasAiNarrative: nil,
            worktreeMeta: worktreeMeta,
            siblingWorktreeOverlaps: siblingWorktreeOverlaps
        )
    }

    // MARK: - 1. Model Decoding & Backward Compatibility

    func testWorktreeModelsAndWorkspaceWaveDecodingWithBackwardCompatibility() throws {
        // Full WorktreeMeta, SiblingWorktreeOverlap, WorktreeActionResult
        let workspaceJson = """
        {
          "id": "ws-wt-1",
          "projectName": "Vigil",
          "cwd": "/Users/dev/work/agentBuild-wt-auth",
          "agentTypes": ["claude-code"],
          "primarySessionId": "sess-1",
          "isBusy": false,
          "activeWorkerCount": 0,
          "totalSessionCount": 1,
          "health": "healthy",
          "lastActivityAt": 1759260000000,
          "headline": "Worktree 测试",
          "worktreeMeta": {
            "isWorktree": true,
            "mainRepoRoot": "/Users/dev/work/agentBuild",
            "branch": "worktree/fix-auth",
            "siblingWorkspaceIds": ["ws-main", "ws-wt-2"]
          },
          "siblingWorktreeOverlaps": [
            {
              "filePath": "src/auth.ts",
              "fileName": "auth.ts",
              "siblingWorkspaceId": "ws-wt-2",
              "siblingWorkspaceName": "agentBuild-wt-2",
              "siblingBranch": "feat/sso-refresh"
            }
          ],
          "waves": [
            {
              "id": "wave-1",
              "mode": "single_turn",
              "title": "修复 auth",
              "summary": "完成",
              "userPrompt": "修 auth",
              "agentTypes": ["claude-code"],
              "startedAt": 1759260000000,
              "isRunning": false,
              "runningWorkerCount": 0,
              "totalWorkerCount": 1,
              "health": "healthy",
              "evidenceLevel": "verified_pass",
              "actionCount": 2,
              "mutationCount": 1,
              "verifyPassCount": 1,
              "verifyFailCount": 0,
              "touchedFiles": ["src/auth.ts"],
              "inspectedFiles": [],
              "primarySessionId": "sess-1",
              "dominantPhase": "verifying",
              "microSteps": [],
              "workers": [],
              "worktreeMeta": {
                "isWorktree": true,
                "mainRepoRoot": "/Users/dev/work/agentBuild",
                "branch": "worktree/fix-auth",
                "siblingWorkspaceIds": ["ws-main"]
              },
              "siblingWorktreeOverlaps": [
                {
                  "filePath": "src/auth.ts",
                  "fileName": "",
                  "siblingWorkspaceId": "ws-wt-2",
                  "siblingWorkspaceName": "agentBuild-wt-2"
                }
              ]
            }
          ]
        }
        """

        let ws = try JSONDecoder().decode(WorkspaceSummary.self, from: Data(workspaceJson.utf8))
        XCTAssertEqual(ws.worktreeMeta?.isWorktree, true)
        XCTAssertEqual(ws.worktreeMeta?.mainRepoRoot, "/Users/dev/work/agentBuild")
        XCTAssertEqual(ws.worktreeMeta?.branch, "worktree/fix-auth")
        XCTAssertEqual(ws.worktreeMeta?.siblingWorkspaceIds, ["ws-main", "ws-wt-2"])

        let wsOverlap = try XCTUnwrap(ws.siblingWorktreeOverlaps?.first)
        XCTAssertEqual(wsOverlap.id, "ws-wt-2::src/auth.ts")
        XCTAssertEqual(wsOverlap.fileName, "auth.ts")
        XCTAssertEqual(wsOverlap.siblingBranch, "feat/sso-refresh")

        let wave = try XCTUnwrap(ws.waves.first)
        XCTAssertEqual(wave.worktreeMeta?.branch, "worktree/fix-auth")
        XCTAssertEqual(wave.siblingWorktreeOverlaps?.first?.fileName, "auth.ts")
        let copiedWave = wave.with(workers: [], activeAlertBanner: "note")
        XCTAssertEqual(copiedWave.worktreeMeta, wave.worktreeMeta)
        XCTAssertEqual(copiedWave.siblingWorktreeOverlaps, wave.siblingWorktreeOverlaps)

        // Legacy Daemon JSON without worktreeMeta / siblingWorktreeOverlaps
        let legacyWorkspaceJson = """
        {
          "id": "ws-legacy",
          "projectName": "Legacy",
          "cwd": "/Users/dev/legacy",
          "waves": [
            {
              "id": "wave-legacy",
              "mode": "single_turn",
              "title": "旧版波次",
              "workers": []
            }
          ]
        }
        """
        let legacyWs = try JSONDecoder().decode(WorkspaceSummary.self, from: Data(legacyWorkspaceJson.utf8))
        XCTAssertNil(legacyWs.worktreeMeta)
        XCTAssertNil(legacyWs.siblingWorktreeOverlaps)
        XCTAssertNil(legacyWs.waves.first?.worktreeMeta)
        XCTAssertNil(legacyWs.waves.first?.siblingWorktreeOverlaps)

        // Tolerant decoding for partial WorktreeMeta / WorktreeActionResult
        let partialMeta = try JSONDecoder().decode(WorktreeMeta.self, from: Data("{}".utf8))
        XCTAssertFalse(partialMeta.isWorktree)
        XCTAssertEqual(partialMeta.mainRepoRoot, "")
        XCTAssertNil(partialMeta.branch)
        XCTAssertEqual(partialMeta.siblingWorkspaceIds, [])

        let actionResultJson = """
        {
          "action": "inspect",
          "ok": true,
          "summary": "ahead 2 commits",
          "worktreePath": "/Users/dev/wt-1",
          "diffSummary": {
            "worktreePath": "/Users/dev/wt-1",
            "branch": "wt/foo",
            "baseRef": "main",
            "aheadCommitCount": 2,
            "dirtyFileCount": 1,
            "changedFiles": ["a.swift", "b.swift"],
            "addedLines": 42,
            "removedLines": 7
          }
        }
        """
        let actionResult = try JSONDecoder().decode(WorktreeActionResult.self, from: Data(actionResultJson.utf8))
        XCTAssertTrue(actionResult.ok)
        XCTAssertEqual(actionResult.diffSummary?.aheadCommitCount, 2)
        XCTAssertEqual(actionResult.diffSummary?.changedFiles, ["a.swift", "b.swift"])
        XCTAssertEqual(actionResult.diffSummary?.addedLines, 42)
        XCTAssertEqual(actionResult.diffSummary?.removedLines, 7)
    }

    // MARK: - 2. IpcClientMessage Encoding & IpcServerMessage Decoding

    func testIpcWorktreeMessagesEncodeAndDecode() throws {
        let createObj = try encodeToJsonObject(
            .worktreeCreate(
                requestId: "req-c1",
                repoRoot: "/Users/dev/repo",
                baseRef: "main",
                branchSlug: "fix-auth",
                targetDir: "/Users/dev/repo-wt-fix-auth"
            )
        )
        XCTAssertEqual(createObj["type"] as? String, "worktree_create")
        XCTAssertEqual(createObj["requestId"] as? String, "req-c1")
        XCTAssertEqual(createObj["repoRoot"] as? String, "/Users/dev/repo")
        XCTAssertEqual(createObj["baseRef"] as? String, "main")
        XCTAssertEqual(createObj["branchSlug"] as? String, "fix-auth")
        XCTAssertEqual(createObj["targetDir"] as? String, "/Users/dev/repo-wt-fix-auth")

        let inspectObj = try encodeToJsonObject(
            .worktreeInspect(
                requestId: "req-i1",
                worktreePath: "/Users/dev/repo-wt-fix-auth",
                baseRef: nil
            )
        )
        XCTAssertEqual(inspectObj["type"] as? String, "worktree_inspect")
        XCTAssertEqual(inspectObj["requestId"] as? String, "req-i1")
        XCTAssertEqual(inspectObj["worktreePath"] as? String, "/Users/dev/repo-wt-fix-auth")
        XCTAssertNil(inspectObj["baseRef"])

        let mergeObj = try encodeToJsonObject(
            .worktreeMergeBack(
                requestId: "req-m1",
                mainRepoRoot: "/Users/dev/repo",
                worktreePath: "/Users/dev/repo-wt-fix-auth",
                branch: "worktree/fix-auth",
                strategy: "merge_no_ff"
            )
        )
        XCTAssertEqual(mergeObj["type"] as? String, "worktree_merge_back")
        XCTAssertEqual(mergeObj["requestId"] as? String, "req-m1")
        XCTAssertEqual(mergeObj["mainRepoRoot"] as? String, "/Users/dev/repo")
        XCTAssertEqual(mergeObj["worktreePath"] as? String, "/Users/dev/repo-wt-fix-auth")
        XCTAssertEqual(mergeObj["branch"] as? String, "worktree/fix-auth")
        XCTAssertEqual(mergeObj["strategy"] as? String, "merge_no_ff")

        let removeObj = try encodeToJsonObject(
            .worktreeRemove(
                requestId: "req-r1",
                mainRepoRoot: "/Users/dev/repo",
                worktreePath: "/Users/dev/repo-wt-fix-auth",
                deleteBranch: true,
                force: false
            )
        )
        XCTAssertEqual(removeObj["type"] as? String, "worktree_remove")
        XCTAssertEqual(removeObj["requestId"] as? String, "req-r1")
        XCTAssertEqual(removeObj["mainRepoRoot"] as? String, "/Users/dev/repo")
        XCTAssertEqual(removeObj["worktreePath"] as? String, "/Users/dev/repo-wt-fix-auth")
        XCTAssertEqual(removeObj["deleteBranch"] as? Bool, true)
        XCTAssertEqual(removeObj["force"] as? Bool, false)

        // Nested result shape
        let nestedServerJson = """
        {
          "type": "worktree_action_result",
          "requestId": "req-m1",
          "result": {
            "action": "merge_back",
            "ok": false,
            "summary": "存在合回冲突",
            "worktreePath": "/Users/dev/repo-wt-fix-auth",
            "mainRepoRoot": "/Users/dev/repo",
            "branch": "worktree/fix-auth",
            "checkpointRef": "refs/vigil/pre-merge-1",
            "conflictFiles": ["src/auth.ts", "src/router.ts"],
            "error": "CONFLICT in src/auth.ts"
          }
        }
        """
        let decodedNested = try JSONDecoder().decode(IpcServerMessage.self, from: Data(nestedServerJson.utf8))
        guard case let .worktreeActionResult(reqId, nestedResult) = decodedNested else {
            return XCTFail("Expected .worktreeActionResult")
        }
        XCTAssertEqual(reqId, "req-m1")
        XCTAssertEqual(nestedResult.action, "merge_back")
        XCTAssertFalse(nestedResult.ok)
        XCTAssertEqual(nestedResult.checkpointRef, "refs/vigil/pre-merge-1")
        XCTAssertEqual(nestedResult.conflictFiles, ["src/auth.ts", "src/router.ts"])

        // Flat fallback shape
        let flatServerJson = """
        {
          "type": "worktree_action_result",
          "requestId": "req-c1",
          "action": "create",
          "ok": true,
          "summary": "已创建隔离 Worktree",
          "worktreePath": "/Users/dev/repo-wt-fix-auth",
          "mainRepoRoot": "/Users/dev/repo",
          "branch": "worktree/fix-auth"
        }
        """
        let decodedFlat = try JSONDecoder().decode(IpcServerMessage.self, from: Data(flatServerJson.utf8))
        guard case let .worktreeActionResult(flatReqId, flatResult) = decodedFlat else {
            return XCTFail("Expected .worktreeActionResult")
        }
        XCTAssertEqual(flatReqId, "req-c1")
        XCTAssertEqual(flatResult.action, "create")
        XCTAssertTrue(flatResult.ok)
        XCTAssertEqual(flatResult.worktreePath, "/Users/dev/repo-wt-fix-auth")
    }

    // MARK: - 3. CrossAgentHandoffBuilder.buildWorktreeIsolationHandoff

    func testBuildWorktreeIsolationHandoffContainsPathBranchFilesAndHardConstraint() {
        let handoff = CrossAgentHandoffBuilder.buildWorktreeIsolationHandoff(
            projectName: "Vigil",
            sourceCwd: "/Users/dev/work/agentBuild",
            worktreePath: "/Users/dev/work/agentBuild-wt-auth",
            branch: "worktree/fix-auth",
            goal: "修复 token 自动续期并发竞态",
            conflictingFiles: ["src/auth.ts", "src/session.ts"]
        )

        XCTAssertTrue(handoff.contains("/Users/dev/work/agentBuild-wt-auth"))
        XCTAssertTrue(handoff.contains("worktree/fix-auth"))
        XCTAssertTrue(handoff.contains("/Users/dev/work/agentBuild"))
        XCTAssertTrue(handoff.contains("严禁修改原主仓路径"))
        XCTAssertTrue(handoff.contains("所有文件改动与命令执行必须在上述新 Worktree 路径内进行"))
        XCTAssertTrue(handoff.contains("src/auth.ts"))
        XCTAssertTrue(handoff.contains("src/session.ts"))
        XCTAssertTrue(handoff.contains("修复 token 自动续期并发竞态"))
    }

    // MARK: - 4. PulseStore Worktree State Flow

    @MainActor
    func testPulseStoreWorktreeLifecycleCreateMergeBackConflictAndRemove() throws {
        let defaults = makeIsolatedDefaults()
        let client = PulseSocketClient(socketPath: "/tmp/agent-pulse-phase6-wt-\(UUID().uuidString).sock")
        let recorder = SentRawJsonRecorder()
        client.onSendRawJsonForTesting = { line in
            recorder.append(line)
        }

        let store = PulseStore(
            socketPath: client.socketPath,
            client: client,
            userDefaults: defaults
        )

        let mainRepo = "/Users/dev/work/agentBuild"
        let wtPath = "/Users/dev/work/agentBuild-wt-auth"
        let wtBranch = "worktree/fix-auth"

        // 1) Create isolated worktree
        store.createIsolatedWorktree(
            repoRoot: mainRepo,
            projectName: "Vigil",
            branchSlug: "fix-auth",
            goal: "修复认证锁",
            conflictingFiles: ["src/auth.ts"]
        )
        XCTAssertTrue(store.worktreeBusyPaths.contains(mainRepo))

        let createObj = try decodeJsonObject(try XCTUnwrap(recorder.last()))
        let createReqId = try XCTUnwrap(createObj["requestId"] as? String)
        XCTAssertEqual(createObj["type"] as? String, "worktree_create")

        store.handle(
            .worktreeActionResult(
                requestId: createReqId,
                result: WorktreeActionResult(
                    action: "create",
                    ok: true,
                    summary: "已创建 Worktree",
                    worktreePath: wtPath,
                    mainRepoRoot: mainRepo,
                    branch: wtBranch
                )
            )
        )
        XCTAssertFalse(store.worktreeBusyPaths.contains(mainRepo))
        XCTAssertEqual(store.lastCreatedWorktreePath, wtPath)
        XCTAssertEqual(store.lastCreatedWorktreeBranch, wtBranch)
        XCTAssertEqual(store.toastMessage, "已创建隔离 Worktree 并复制交接包")
        XCTAssertTrue(store.lastCreatedWorktreeHandoff?.contains(wtPath) == true)
        XCTAssertTrue(store.lastCreatedWorktreeHandoff?.contains("严禁修改原主仓路径") == true)

        // 2) Merge back with conflicts
        store.mergeWorktreeBack(
            mainRepoRoot: mainRepo,
            worktreePath: wtPath,
            branch: wtBranch
        )
        XCTAssertTrue(store.worktreeBusyPaths.contains(wtPath))
        let mergeReqId = try XCTUnwrap(
            try decodeJsonObject(try XCTUnwrap(recorder.last()))["requestId"] as? String
        )

        store.handle(
            .worktreeActionResult(
                requestId: mergeReqId,
                result: WorktreeActionResult(
                    action: "merge_back",
                    ok: false,
                    summary: "合并冲突",
                    worktreePath: wtPath,
                    mainRepoRoot: mainRepo,
                    branch: wtBranch,
                    conflictFiles: ["src/auth.ts", "src/store.ts"],
                    error: "merge conflict"
                )
            )
        )
        XCTAssertFalse(store.worktreeBusyPaths.contains(wtPath))
        XCTAssertEqual(store.lastWorktreeActionResult?.conflictFiles, ["src/auth.ts", "src/store.ts"])
        XCTAssertTrue(store.toastMessage?.contains("auth.ts") == true)

        // 3) Merge back succeeds
        store.mergeWorktreeBack(
            mainRepoRoot: mainRepo,
            worktreePath: wtPath,
            branch: wtBranch
        )
        let mergeOkReqId = try XCTUnwrap(
            try decodeJsonObject(try XCTUnwrap(recorder.last()))["requestId"] as? String
        )
        store.handle(
            .worktreeActionResult(
                requestId: mergeOkReqId,
                result: WorktreeActionResult(
                    action: "merge_back",
                    ok: true,
                    summary: "已合回",
                    worktreePath: wtPath,
                    mainRepoRoot: mainRepo,
                    branch: wtBranch,
                    checkpointRef: "refs/vigil/snap-1"
                )
            )
        )
        XCTAssertFalse(store.worktreeBusyPaths.contains(wtPath))
        XCTAssertEqual(store.toastMessage, "已拍照并安全合回主分支")

        // 3.5) Finder / Terminal openers are no-ops under XCTest
        store.openWorktreeInFinder(wtPath)
        store.openWorktreeInTerminal(wtPath)

        // 4) Remove worktree
        store.removeWorktree(
            mainRepoRoot: mainRepo,
            worktreePath: wtPath,
            deleteBranch: true,
            force: false
        )
        XCTAssertTrue(store.worktreeBusyPaths.contains(wtPath))
        let removeReqId = try XCTUnwrap(
            try decodeJsonObject(try XCTUnwrap(recorder.last()))["requestId"] as? String
        )
        store.handle(
            .worktreeActionResult(
                requestId: removeReqId,
                result: WorktreeActionResult(
                    action: "remove",
                    ok: true,
                    summary: "已清理 Worktree",
                    worktreePath: wtPath,
                    mainRepoRoot: mainRepo,
                    branch: wtBranch
                )
            )
        )
        XCTAssertFalse(store.worktreeBusyPaths.contains(wtPath))
        XCTAssertNil(store.lastCreatedWorktreePath)
        XCTAssertNil(store.lastCreatedWorktreeBranch)
        XCTAssertEqual(store.toastMessage, "已清理 Worktree")
    }

    // MARK: - 5. Offscreen View Rendering (WaveCard Worktree & SiblingWorktreeOverlapBanner)

    @MainActor
    func testWaveCardWorktreeSettledAndSiblingOverlapBannerRenderOffscreen() {
        let defaults = makeIsolatedDefaults()
        let store = PulseStore(userDefaults: defaults)
        store.isExpanded = true
        store.visualExpanded = true

        let overlaps = [
            SiblingWorktreeOverlap(
                filePath: "src/auth.ts",
                fileName: "auth.ts",
                siblingWorkspaceId: "ws-wt-2",
                siblingWorkspaceName: "agentBuild-wt-2",
                siblingBranch: "feat/sso-refresh"
            )
        ]

        let settledWorktreeWave = makeWave(
            id: "wave-wt-settled",
            isRunning: false,
            worktreeMeta: WorktreeMeta(
                isWorktree: true,
                mainRepoRoot: "/Users/dev/work/agentBuild",
                branch: "worktree/fix-auth",
                siblingWorkspaceIds: ["ws-wt-2"]
            ),
            siblingWorktreeOverlaps: overlaps
        )

        let runningConflictWave = makeWave(
            id: "wave-wt-conflict",
            isRunning: true,
            fileConflicts: [
                FileConflictDetail(
                    filePath: "src/auth.ts",
                    fileName: "auth.ts",
                    sessionIds: ["sess-1", "sess-2"],
                    agentLabels: ["Claude", "Codex"]
                )
            ]
        )

        let workspace = WorkspaceSummary(
            id: "ws-wt-render",
            projectName: "Vigil",
            cwd: "/Users/dev/work/agentBuild-wt-auth",
            agentTypes: ["claude-code"],
            primarySessionId: "sess-wt-1",
            isBusy: false,
            waves: [settledWorktreeWave, runningConflictWave],
            worktreeMeta: settledWorktreeWave.worktreeMeta,
            siblingWorktreeOverlaps: overlaps
        )
        store.applySnapshot(sessions: [], workspaces: [workspace])
        store.handle(
            .worktreeActionResult(
                requestId: "req-render-conflict",
                result: WorktreeActionResult(
                    action: "merge_back",
                    ok: false,
                    summary: "存在合并冲突",
                    worktreePath: "/Users/dev/work/agentBuild-wt-auth",
                    mainRepoRoot: "/Users/dev/work/agentBuild",
                    branch: "worktree/fix-auth",
                    conflictFiles: ["src/auth.ts"]
                )
            )
        )

        for wave in [settledWorktreeWave, runningConflictWave] {
            let card = WaveCard(store: store, wave: wave, isFocusCard: true)
                .frame(width: 580)
                .environment(\.colorScheme, .dark)
            let host = NSHostingView(rootView: card)
            host.frame = NSRect(x: 0, y: 0, width: 580, height: 360)
            host.layoutSubtreeIfNeeded()
            XCTAssertEqual(host.frame.width, 580)
            XCTAssertGreaterThan(host.fittingSize.height, 0)
        }

        let overlapBanner = SiblingWorktreeOverlapBanner(overlaps: overlaps)
            .frame(width: 560)
            .environment(\.colorScheme, .dark)
        let bannerHost = NSHostingView(rootView: overlapBanner)
        bannerHost.frame = NSRect(x: 0, y: 0, width: 560, height: 80)
        bannerHost.layoutSubtreeIfNeeded()
        XCTAssertGreaterThan(bannerHost.fittingSize.height, 0)

        let conflictBanner = FileConflictBanner(
            conflicts: runningConflictWave.fileConflicts ?? [],
            activeConflictPrompt: "请先协调",
            workspaceCwd: "/Users/dev/work/agentBuild",
            onCopyPrompt: { _ in },
            onIsolateWorktree: {},
            isIsolatingWorktree: false
        )
        .frame(width: 560)
        .environment(\.colorScheme, .dark)
        let conflictHost = NSHostingView(rootView: conflictBanner)
        conflictHost.frame = NSRect(x: 0, y: 0, width: 560, height: 100)
        conflictHost.layoutSubtreeIfNeeded()
        XCTAssertGreaterThan(conflictHost.fittingSize.height, 0)
    }

    @MainActor
    func testFileConflictBannerFocusModesAndSuppressedWaveCardRenderCleanly() {
        let defaults = makeIsolatedDefaults()
        let store = PulseStore(userDefaults: defaults)
        store.isExpanded = true
        store.visualExpanded = true

        let conflicts = [
            FileConflictDetail(
                filePath: "src/auth.ts",
                fileName: "auth.ts",
                sessionIds: ["s1", "s2"],
                agentLabels: ["Antigravity 主控", "Snapcut Phase 4 Wave"]
            )
        ]

        // 1. Plain metadata mode (`focusableSessionIds: []`)
        let plainBanner = FileConflictBanner(
            conflicts: conflicts,
            activeConflictPrompt: "请先协调",
            workspaceCwd: "/Users/dev/work/agentBuild",
            onCopyPrompt: { _ in },
            onFocusSession: { _ in },
            focusableSessionIds: [],
            onIsolateWorktree: {},
            isIsolatingWorktree: false
        )
        .frame(width: 560)
        .environment(\.colorScheme, .dark)
        let plainHost = NSHostingView(rootView: plainBanner)
        plainHost.frame = NSRect(x: 0, y: 0, width: 560, height: 100)
        plainHost.layoutSubtreeIfNeeded()
        XCTAssertGreaterThan(plainHost.fittingSize.height, 0)

        // 2. Cross-window focusable mode (`focusableSessionIds: ["s1", "s2"]`)
        let focusableBanner = FileConflictBanner(
            conflicts: conflicts,
            activeConflictPrompt: "请先协调",
            workspaceCwd: "/Users/dev/work/agentBuild",
            onCopyPrompt: { _ in },
            onFocusSession: { _ in },
            focusableSessionIds: Set(["s1", "s2"]),
            onIsolateWorktree: {},
            isIsolatingWorktree: false
        )
        .frame(width: 560)
        .environment(\.colorScheme, .dark)
        let focusableHost = NSHostingView(rootView: focusableBanner)
        focusableHost.frame = NSRect(x: 0, y: 0, width: 560, height: 100)
        focusableHost.layoutSubtreeIfNeeded()
        XCTAssertGreaterThan(focusableHost.fittingSize.height, 0)

        // 3. Suppressed guardrail wave card omits duplicate isolation strip
        let runningConflictWave = makeWave(
            id: "wave-wt-suppressed",
            isRunning: true,
            fileConflicts: conflicts
        )
        let workspace = WorkspaceSummary(
            id: "ws-suppressed",
            projectName: "Vigil",
            cwd: "/Users/dev/work/agentBuild",
            agentTypes: ["antigravity"],
            primarySessionId: "s1",
            isBusy: true,
            waves: [runningConflictWave],
            fileConflicts: conflicts
        )
        store.applySnapshot(sessions: [], workspaces: [workspace])

        let suppressedCard = WaveCard(
            store: store,
            wave: runningConflictWave,
            isFocusCard: true,
            workspaceFileConflicts: conflicts,
            workspaceConflictPrompt: "请先协调",
            suppressFileConflictGuardrail: true
        )
        .frame(width: 580)
        .environment(\.colorScheme, .dark)
        let suppressedHost = NSHostingView(rootView: suppressedCard)
        suppressedHost.frame = NSRect(x: 0, y: 0, width: 580, height: 360)
        suppressedHost.layoutSubtreeIfNeeded()
        XCTAssertGreaterThan(suppressedHost.fittingSize.height, 0)

        let unsuppressedCard = WaveCard(
            store: store,
            wave: runningConflictWave,
            isFocusCard: true,
            workspaceFileConflicts: conflicts,
            workspaceConflictPrompt: "请先协调",
            suppressFileConflictGuardrail: false
        )
        .frame(width: 580)
        .environment(\.colorScheme, .dark)
        let unsuppressedHost = NSHostingView(rootView: unsuppressedCard)
        unsuppressedHost.frame = NSRect(x: 0, y: 0, width: 580, height: 360)
        unsuppressedHost.layoutSubtreeIfNeeded()
        XCTAssertLessThan(suppressedHost.fittingSize.height, unsuppressedHost.fittingSize.height)
    }

    func testFocusableConflictSessionIdsDeduplicatesSameHostAndSubagents() {
        let makeSession: (String, String, String?, TerminalRoutingHint?) -> LiveSessionSnapshot = {
            sid, agentType, parentId, terminal in
            LiveSessionSnapshot(
                sessionId: sid,
                agentType: agentType,
                cwd: "/Users/dev/work/agentBuild",
                projectName: "Vigil",
                parentSessionId: parentId,
                isActive: true,
                lastActivityAt: 1_759_260_000_000,
                liveState: .executingTool,
                headline: "working",
                terminal: terminal,
                projection: .empty(sessionId: sid, agentType: agentType, cwd: "/Users/dev/work/agentBuild")
            )
        }

        // Case A: Host + in-host subagent -> 1 window -> empty set (plain text)
        let agMain = makeSession("ag-main", "antigravity", nil, nil)
        let agSub = makeSession("ag-sub", "antigravity", "ag-main", nil)
        let inHostConflict = [
            FileConflictDetail(
                filePath: "src/a.ts",
                fileName: "a.ts",
                sessionIds: ["ag-main", "ag-sub"],
                agentLabels: ["Antigravity 主控", "Snapcut Phase 4 Wave"]
            )
        ]
        XCTAssertEqual(
            FileConflictBanner.focusableSessionIds(for: inHostConflict, in: nil, sessions: [agMain, agSub]),
            []
        )

        // Case B: Distinct terminal hosts -> both focusable
        let claudeTerm = makeSession(
            "cc-1",
            "claude-code",
            nil,
            TerminalRoutingHint(termProgram: "iTerm.app", tty: "/dev/ttys001", hostPid: 101)
        )
        let codexTerm = makeSession(
            "cx-1",
            "codex",
            nil,
            TerminalRoutingHint(termProgram: "ghostty", tty: "/dev/ttys002", hostPid: 202)
        )
        let crossTermConflict = [
            FileConflictDetail(
                filePath: "src/a.ts",
                fileName: "a.ts",
                sessionIds: ["cc-1", "cx-1"],
                agentLabels: ["Claude Code", "Codex"]
            )
        ]
        XCTAssertEqual(
            FileConflictBanner.focusableSessionIds(for: crossTermConflict, in: nil, sessions: [claudeTerm, codexTerm]),
            Set(["cc-1", "cx-1"])
        )

        // Case C: Same host GUI + subagent + distinct Codex terminal -> main & Codex focusable, subagent excluded
        let mixedConflict = [
            FileConflictDetail(
                filePath: "src/a.ts",
                fileName: "a.ts",
                sessionIds: ["ag-main", "ag-sub", "cx-1"],
                agentLabels: ["Antigravity 主控", "Snapcut Phase 4 Wave", "Codex"]
            )
        ]
        XCTAssertEqual(
            FileConflictBanner.focusableSessionIds(for: mixedConflict, in: nil, sessions: [agMain, agSub, codexTerm]),
            Set(["ag-main", "cx-1"])
        )
    }
}
