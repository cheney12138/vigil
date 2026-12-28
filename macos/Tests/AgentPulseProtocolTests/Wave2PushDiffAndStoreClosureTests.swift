import Foundation
import XCTest

@testable import AgentPulseNotch

final class Wave2PushDiffAndStoreClosureTests: XCTestCase {

    // MARK: - Helpers

    private func makeIsolatedDefaults() -> UserDefaults {
        let suiteName = "Wave2PushDiffAndStoreClosureTests.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suiteName)!
        defaults.removePersistentDomain(forName: suiteName)
        return defaults
    }

    private func makeTempDir(prefix: String) throws -> URL {
        let dir = FileManager.default.temporaryDirectory
            .appendingPathComponent("\(prefix)-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        addTeardownBlock {
            try? FileManager.default.removeItem(at: dir)
        }
        return dir
    }

    @discardableResult
    private func runGitSync(in dir: URL, _ args: [String]) throws -> String {
        let process = Process()
        process.executableURL = URL(fileURLWithPath: "/usr/bin/git")
        process.arguments = args
        process.currentDirectoryURL = dir
        let outPipe = Pipe()
        let errPipe = Pipe()
        process.standardOutput = outPipe
        process.standardError = errPipe
        try process.run()
        process.waitUntilExit()
        let stdout = String(data: outPipe.fileHandleForReading.readDataToEndOfFile(), encoding: .utf8) ?? ""
        let stderr = String(data: errPipe.fileHandleForReading.readDataToEndOfFile(), encoding: .utf8) ?? ""
        if process.terminationStatus != 0 {
            throw NSError(
                domain: "git",
                code: Int(process.terminationStatus),
                userInfo: [NSLocalizedDescriptionKey: "git \(args.joined(separator: " ")) failed: \(stderr)"]
            )
        }
        return stdout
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

    private func decodeJsonObject(_ line: String) throws -> [String: Any] {
        let obj = try JSONSerialization.jsonObject(with: Data(line.utf8))
        return try XCTUnwrap(obj as? [String: Any])
    }

    private func makeWorkspace(
        id: String,
        name: String,
        cwd: String,
        isBusy: Bool,
        externalTask: ExternalTaskContext? = nil
    ) -> WorkspaceSummary {
        WorkspaceSummary(
            id: id,
            projectName: name,
            cwd: cwd,
            isBusy: isBusy,
            activeWorkerCount: isBusy ? 1 : 0,
            lastActivityAt: 1_765_000_000_000,
            waves: [],
            externalTaskRequirement: externalTask
        )
    }

    private func makeApprovalRequest(
        id: String,
        cwd: String,
        command: String
    ) -> InteractionRequest {
        InteractionRequest(
            requestId: id,
            kind: .permission,
            agentType: "codex",
            sessionId: "sess-wave2",
            cwd: cwd,
            projectName: "Vigil",
            toolName: "Bash",
            createdAt: Date().timeIntervalSince1970 * 1000,
            expiresAt: Date().timeIntervalSince1970 * 1000 + 120_000,
            command: command,
            reason: "需要确认推送范围"
        )
    }

    // MARK: - 1. PulseStore Wave Acknowledgement & Reading Overlay

    @MainActor
    func testAcknowledgeCompletedWaveMarksIdAndShowsToastWhenPinned() {
        let store = PulseStore(
            socketPath: "/tmp/wave2-ack-\(UUID().uuidString).sock",
            userDefaults: makeIsolatedDefaults()
        )
        store.setPinned(true)
        store.setExpanded(true)

        XCTAssertFalse(store.isWaveAcknowledged("wave-42"))
        store.acknowledgeCompletedWave(waveId: "  wave-42  ")
        XCTAssertTrue(store.isWaveAcknowledged("wave-42"))
        XCTAssertTrue(store.isExpanded)
        XCTAssertEqual(store.toastMessage, "已标为已阅")

        store.setPinned(false)
        store.acknowledgeCompletedWave(waveId: "wave-43")
        XCTAssertTrue(store.isWaveAcknowledged("wave-43"))
        XCTAssertFalse(store.isExpanded)
    }

    @MainActor
    func testReadingOverlayStateClearsOnCollapse() {
        let store = PulseStore(
            socketPath: "/tmp/wave2-overlay-\(UUID().uuidString).sock",
            userDefaults: makeIsolatedDefaults()
        )
        store.setExpanded(true)
        XCTAssertFalse(store.hasActiveReadingOverlay)

        store.setReadingOverlayActive(true, id: "popover-1")
        XCTAssertTrue(store.hasActiveReadingOverlay)

        store.setReadingOverlayActive(false, id: "popover-1")
        XCTAssertFalse(store.hasActiveReadingOverlay)

        store.setReadingOverlayActive(true, id: "popover-2")
        XCTAssertTrue(store.hasActiveReadingOverlay)
        store.setExpanded(false)
        XCTAssertFalse(store.hasActiveReadingOverlay)
    }

    // MARK: - 2. PulseStore Action Completion Callbacks & Rollback

    @MainActor
    func testHeadlessSteeringCommentAndRollbackCallbacksFireOnce() throws {
        let client = PulseSocketClient(socketPath: "/tmp/wave2-cb-\(UUID().uuidString).sock")
        let recorder = SentRawJsonRecorder()
        client.onSendRawJsonForTesting = { recorder.append($0) }
        let store = PulseStore(
            socketPath: client.socketPath,
            client: client,
            userDefaults: makeIsolatedDefaults()
        )
        defer { store.setConnectedRunningForTesting(false) }
        store.setConnectedRunningForTesting(true)

        var steerResults: [Bool] = []
        store.enqueueHeadlessSteering(
            cwd: "/tmp/proj-a",
            sessionId: "sess-1",
            mode: .softInject,
            message: "先停一下",
            onResult: { steerResults.append($0) }
        )
        let steerReqId = try XCTUnwrap(decodeJsonObject(try XCTUnwrap(recorder.snapshot().last))["requestId"] as? String)
        store.handle(.headlessControlResult(HeadlessControlActionResult(
            requestId: steerReqId,
            action: "steer_enqueue",
            cwd: "/tmp/proj-a",
            ok: true,
            summary: "已排队",
            ts: 0
        )))
        // Duplicate ACK must not double-fire
        store.handle(.headlessControlResult(HeadlessControlActionResult(
            requestId: steerReqId,
            action: "steer_enqueue",
            cwd: "/tmp/proj-a",
            ok: false,
            summary: "重复",
            ts: 0
        )))
        XCTAssertEqual(steerResults, [true])

        var commentResults: [Bool] = []
        store.postOrchestratorComment(
            provider: "multica",
            issueId: "UFIIP-2025",
            cwd: "/tmp/proj-b",
            content: "补充说明",
            onResult: { commentResults.append($0) }
        )
        let commentReqId = try XCTUnwrap(decodeJsonObject(try XCTUnwrap(recorder.snapshot().last))["requestId"] as? String)
        store.handle(.headlessControlResult(HeadlessControlActionResult(
            requestId: commentReqId,
            action: "orchestrator_post_comment",
            cwd: "/tmp/proj-b",
            ok: false,
            summary: "失败",
            error: "网络超时",
            ts: 0
        )))
        XCTAssertEqual(commentResults, [false])

        var rollbackResults: [Bool] = []
        store.rollbackWaveCheckpoint(
            cwd: "/tmp/proj-c",
            waveId: "wave-rb-1",
            checkpointId: "cp-1",
            filePaths: nil,
            onResult: { rollbackResults.append($0) }
        )
        // Disconnect while in flight must resolve callback with false
        store.setConnectedRunningForTesting(false)
        XCTAssertEqual(rollbackResults, [false])
    }

    @MainActor
    func testImmuneTraceFeedbackRollsBackOnDisconnect() {
        let client = PulseSocketClient(socketPath: "/tmp/wave2-immune-\(UUID().uuidString).sock")
        let store = PulseStore(
            socketPath: client.socketPath,
            client: client,
            userDefaults: makeIsolatedDefaults()
        )
        defer { store.setConnectedRunningForTesting(false) }
        store.setConnectedRunningForTesting(true)

        store.submitImmuneTraceFeedback(traceId: "trace-disconnect-1", feedback: "false_positive")
        XCTAssertEqual(store.immuneTraceFeedbackById["trace-disconnect-1"], "false_positive")

        store.setConnectedRunningForTesting(false)
        XCTAssertEqual(store.immuneTraceFeedbackById["trace-disconnect-1"], "none")
    }

    @MainActor
    func testClearCompletedWorkspacesUsesDisplayWorkspacesOnly() {
        let client = PulseSocketClient(socketPath: "/tmp/wave2-clear-\(UUID().uuidString).sock")
        let recorder = SentRawJsonRecorder()
        client.onSendRawJsonForTesting = { recorder.append($0) }
        let store = PulseStore(
            socketPath: client.socketPath,
            client: client,
            userDefaults: makeIsolatedDefaults()
        )
        defer { store.setConnectedRunningForTesting(false) }
        store.setConnectedRunningForTesting(true)

        let mineDone = makeWorkspace(id: "ws-mine-done", name: "mine", cwd: "/tmp/mine", isBusy: false)
        let otherExternalDone = makeWorkspace(
            id: "ws-other-done",
            name: "other",
            cwd: "/tmp/other",
            isBusy: false,
            externalTask: ExternalTaskContext(
                issueId: "ext-1",
                identifier: "EXT-1",
                title: "他人任务",
                ownership: .others,
                ownerUserId: "other-user",
                ownerName: "同事"
            )
        )
        store.applySnapshot(sessions: [], workspaces: [mineDone, otherExternalDone])

        XCTAssertEqual(store.displayWorkspaces.map(\.id), ["ws-mine-done"])
        XCTAssertEqual(store.clearableCompletedWorkspaceCount, 1)

        store.clearCompletedWorkspaces()

        XCTAssertEqual(store.clearableCompletedWorkspaceCount, 0)
        XCTAssertFalse(store.workspaces.contains(where: { $0.id == "ws-mine-done" }))
        XCTAssertTrue(store.workspaces.contains(where: { $0.id == "ws-other-done" }))
        XCTAssertEqual(store.toastMessage, "已清理 1 个已完成任务")
    }

    // MARK: - 3. Git Push Target Parsing & Preceding Mutation Detection

    func testExtractInspectableGitRepoParsesPushRefspecFlagsAndPrecedingMutations() {
        let refspecTarget = ApprovalGitDiffInspector.extractInspectableGitRepo(
            command: "cd /tmp/repo && git status && echo \"pushing\" && git push -u --force-with-lease -o ci.skip origin HEAD:feature/UFIIP-2025-foo",
            fallbackCwd: "/tmp/fallback"
        )
        XCTAssertEqual(refspecTarget?.actionKind, .push)
        XCTAssertEqual(refspecTarget?.pushRemote, "origin")
        XCTAssertEqual(refspecTarget?.pushSourceRef, "HEAD")
        XCTAssertEqual(refspecTarget?.pushTargetBranch, "feature/UFIIP-2025-foo")
        XCTAssertFalse(refspecTarget?.hasPrecedingWriteOrCommitSteps ?? true)

        let writePrefixTarget = ApprovalGitDiffInspector.extractInspectableGitRepo(
            command: "echo 'x' > file.txt && git push origin HEAD",
            fallbackCwd: "/tmp/repo"
        )
        XCTAssertEqual(writePrefixTarget?.actionKind, .push)
        XCTAssertTrue(writePrefixTarget?.hasPrecedingWriteOrCommitSteps ?? false)

        let commitPrefixTarget = ApprovalGitDiffInspector.extractInspectableGitRepo(
            command: "git add a.swift && git commit -m 'fix' && git push --push-option=skip origin refs/heads/main",
            fallbackCwd: "/tmp/repo"
        )
        XCTAssertEqual(commitPrefixTarget?.pushRemote, "origin")
        XCTAssertEqual(commitPrefixTarget?.pushSourceRef, "refs/heads/main")
        XCTAssertEqual(commitPrefixTarget?.pushTargetBranch, "main")
        // 纯 `git add && git commit && git push` 只打包磁盘已有改动，审阅窗可直接展示完整 Diff，不误报内嵌改文件脚本。
        XCTAssertFalse(commitPrefixTarget?.hasPrecedingWriteOrCommitSteps ?? true)

        let pythonInlinePushTarget = ApprovalGitDiffInspector.extractInspectableGitRepo(
            command: "cd /tmp/repo && python3 - <<'EOF'\nprint('edit')\nEOF\n&& git add . && git commit -m 'fix' && git push origin HEAD:feature/foo",
            fallbackCwd: "/tmp/repo"
        )
        XCTAssertEqual(pythonInlinePushTarget?.pushTargetBranch, "feature/foo")
        XCTAssertTrue(pythonInlinePushTarget?.hasPrecedingWriteOrCommitSteps ?? false)

        let readOnlyDevNullTarget = ApprovalGitDiffInspector.extractInspectableGitRepo(
            command: "git branch --show-current 2>/dev/null && git diff --stat > /dev/null && git push origin HEAD",
            fallbackCwd: "/tmp/repo"
        )
        XCTAssertFalse(readOnlyDevNullTarget?.hasPrecedingWriteOrCommitSteps ?? true)

        // /tmp / $TMPDIR 临时清理或日志重定向不得误报为「推送前修改仓库文件」
        let tmpOpsPushTarget = ApprovalGitDiffInspector.extractInspectableGitRepo(
            command: "rm -rf /tmp/wt-check && mkdir -p $TMPDIR/push-log && git status > /tmp/status.log && cd /Users/dev/honour && git push origin feature/login",
            fallbackCwd: "/Users/dev/honour"
        )
        XCTAssertEqual(tmpOpsPushTarget?.actionKind, .push)
        XCTAssertFalse(tmpOpsPushTarget?.hasPrecedingWriteOrCommitSteps ?? true)

        // 跨目录对另一个仓库做 git -C merge 不得污染当前仓库的 git push
        let crossRepoTargets = ApprovalGitDiffInspector.extractInspectableGitRepos(
            command: "git -C /Users/dev/other-repo merge origin/feat && git -C /Users/dev/honour push origin feature/login",
            fallbackCwd: "/Users/dev"
        )
        let honourPush = crossRepoTargets.first(where: { $0.repoPath == "/Users/dev/honour" })
        XCTAssertEqual(honourPush?.actionKind, .push)
        XCTAssertFalse(honourPush?.hasPrecedingWriteOrCommitSteps ?? true)

        // InteractionRequest 兼容解码 previousFailureLabel / previousFailureReason
        let reqData = """
        {
          "requestId": "req-retry-1",
          "kind": "permission",
          "agentType": "pi",
          "sessionId": "s1",
          "cwd": "/tmp/honour",
          "projectName": "honour",
          "toolName": "bash",
          "command": "git push origin feature/login",
          "previousFailureLabel": "上次推送失败",
          "previousFailureReason": "pre-receive hook declined: 缺少需求号"
        }
        """.data(using: .utf8)!
        let decodedReq = try? JSONDecoder().decode(InteractionRequest.self, from: reqData)
        XCTAssertEqual(decodedReq?.previousFailureLabel, "上次推送失败")
        XCTAssertEqual(decodedReq?.previousFailureReason, "pre-receive hook declined: 缺少需求号")
    }

    func testLoadRepoChangesDiffsExplicitRemoteBranchAndNewBranchMergeBaseAndWarnsOnPrecedingSteps() async throws {
        let remoteDir = try makeTempDir(prefix: "wave2-push-remote")
        try runGitSync(in: remoteDir, ["init", "--bare"])

        let repoDir = try makeTempDir(prefix: "wave2-push-repo")
        try runGitSync(in: repoDir, ["init", "-b", "main"])
        try runGitSync(in: repoDir, ["config", "user.email", "vigil@example.com"])
        try runGitSync(in: repoDir, ["config", "user.name", "Vigil Test"])

        let baseFile = repoDir.appendingPathComponent("Base.swift")
        try "let v = 1\n".write(to: baseFile, atomically: true, encoding: .utf8)
        try runGitSync(in: repoDir, ["add", "Base.swift"])
        try runGitSync(in: repoDir, ["commit", "-m", "init main"])
        try runGitSync(in: repoDir, ["remote", "add", "origin", remoteDir.path])
        try runGitSync(in: repoDir, ["push", "-u", "origin", "main"])

        // Create a feature branch NOT yet pushed to remote
        try runGitSync(in: repoDir, ["checkout", "-b", "feature/UFIIP-2025-new"])
        let featFile = repoDir.appendingPathComponent("Feature.swift")
        try "let f = 1\n".write(to: featFile, atomically: true, encoding: .utf8)
        try runGitSync(in: repoDir, ["add", "Feature.swift"])
        try runGitSync(in: repoDir, ["commit", "-m", "feat: new branch commit"])

        // Step 3: new branch without remote ref -> merge-base vs origin/main
        let newBranchTarget = try XCTUnwrap(
            ApprovalGitDiffInspector.extractInspectableGitRepo(
                command: "git push origin HEAD:feature/UFIIP-2025-new",
                fallbackCwd: repoDir.path
            )
        )
        let newBranchSnap = await ApprovalGitDiffInspector.loadRepoChanges(target: newBranchTarget)
        XCTAssertEqual(newBranchSnap.files.map(\.relativePath), ["Feature.swift"])
        XCTAssertEqual(newBranchSnap.pushTargetLabel, "origin/feature/UFIIP-2025-new")
        XCTAssertNil(newBranchSnap.prePushWarning)

        // Push feature branch so remote-tracking ref exists, then add another commit locally
        try runGitSync(in: repoDir, ["push", "origin", "HEAD:feature/UFIIP-2025-new"])
        try "let f = 2\n".write(to: featFile, atomically: true, encoding: .utf8)
        try runGitSync(in: repoDir, ["add", "Feature.swift"])
        try runGitSync(in: repoDir, ["commit", "-m", "feat: second commit"])

        // Step 1: explicit remote tracking ref exists
        let existingRemoteSnap = await ApprovalGitDiffInspector.loadRepoChanges(target: newBranchTarget)
        XCTAssertEqual(existingRemoteSnap.files.map(\.relativePath), ["Feature.swift"])
        XCTAssertEqual(existingRemoteSnap.pushTargetLabel, "origin/feature/UFIIP-2025-new")
        XCTAssertTrue(existingRemoteSnap.commitSummary?.contains("second commit") == true)

        // Pure `git add && git commit && git push` with modified file on disk -> full diff visible & NO warning!
        try "let f = 3\n".write(to: featFile, atomically: true, encoding: .utf8)
        let combinedCommitPushTarget = try XCTUnwrap(
            ApprovalGitDiffInspector.extractInspectableGitRepo(
                command: "git add Feature.swift && git commit -m 'feat: third' && git push origin HEAD:feature/UFIIP-2025-new",
                fallbackCwd: repoDir.path
            )
        )
        let combinedCommitPushSnap = await ApprovalGitDiffInspector.loadRepoChanges(target: combinedCommitPushTarget)
        XCTAssertEqual(combinedCommitPushSnap.files.map(\.relativePath), ["Feature.swift"])
        XCTAssertNil(combinedCommitPushSnap.prePushWarning)
        try runGitSync(in: repoDir, ["checkout", "--", "Feature.swift"])

        // Preceding inline file-write step with empty diff -> warning replaces neutral emptyReason
        try runGitSync(in: repoDir, ["push", "origin", "HEAD:feature/UFIIP-2025-new"])
        let compoundEmptyTarget = try XCTUnwrap(
            ApprovalGitDiffInspector.extractInspectableGitRepo(
                command: "echo 'draft' > Draft.swift && git add Draft.swift && git commit -m 'draft' && git push origin HEAD:feature/UFIIP-2025-new",
                fallbackCwd: repoDir.path
            )
        )
        let compoundEmptySnap = await ApprovalGitDiffInspector.loadRepoChanges(target: compoundEmptyTarget)
        XCTAssertTrue(compoundEmptySnap.files.isEmpty)
        XCTAssertNotNil(compoundEmptySnap.prePushWarning)
        XCTAssertEqual(compoundEmptySnap.emptyReason, compoundEmptySnap.prePushWarning)
        XCTAssertFalse(compoundEmptySnap.emptyReason?.contains("暂无待提交或待推送的文件改动") ?? false)
    }

    // MARK: - 4. ApprovalDiffReviewWindowController Pin & Draft Preservation

    @MainActor
    func testApprovalDiffReviewRespectsPinAndPreservesFeedbackDraftWhenRequestDisappears() async {
        let store = PulseStore(
            socketPath: "/tmp/wave2-review-\(UUID().uuidString).sock",
            userDefaults: makeIsolatedDefaults()
        )
        let req = makeApprovalRequest(
            id: "req-draft-preserve",
            cwd: "/tmp/repo",
            command: "git push origin HEAD"
        )
        let target = ApprovalGitDiffTarget(
            repoPath: "/tmp/repo",
            repoDisplayName: "repo",
            actionKind: .push,
            includesWorkingTreeAction: false,
            includesPush: true,
            pushRemote: "origin",
            pushSourceRef: "HEAD"
        )
        store.setPinned(true)
        store.setExpanded(true)
        store.pendingInteractions = [req]

        let controller = ApprovalDiffReviewWindowController.shared
        defer { controller.close() }
        controller.show(request: req, target: target, store: store)

        // Pinned notch must remain expanded when opening review window
        XCTAssertTrue(store.isExpanded)

        // Draft preserved if request disappears from pendingInteractions
        controller.session.feedbackDraft = "请先拆步让我看 Diff"
        controller.session.openFeedbackComposer()
        store.pendingInteractions = []
        await Task.yield()
        try? await Task.sleep(nanoseconds: 50_000_000)

        XCTAssertTrue(controller.session.isWindowVisible)
        XCTAssertTrue(controller.session.isRequestInvalidated)
        XCTAssertEqual(controller.session.feedbackDraft, "请先拆步让我看 Diff")
    }

    func testApprovalCommandFallbackPaneUsesVerticalSoftWrappedTopLeadingLayout() throws {
        let rootURL = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
        let fileURL = rootURL
            .appendingPathComponent("Sources/AgentPulseNotch/Views/ApprovalDiffReviewWindowController.swift")
        let source = try String(contentsOf: fileURL, encoding: .utf8)

        let fnMarker = "private func approvalCommandFallbackPane(rawCommand: String) -> some View {"
        let nextMarker = "private func selectedRepoContext("
        let start = try XCTUnwrap(source.range(of: fnMarker)?.lowerBound)
        let end = try XCTUnwrap(source.range(of: nextMarker, range: start..<source.endIndex)?.lowerBound)
        let fnBody = String(source[start..<end])

        XCTAssertFalse(
            fnBody.contains("ScrollView([.vertical, .horizontal]"),
            "approvalCommandFallbackPane 严禁使用双向 ScrollView，避免超长命令行把前面脚本与行号挤出左边界"
        )
        XCTAssertTrue(fnBody.contains("GeometryReader { proxy in"))
        XCTAssertTrue(fnBody.contains("ScrollView(.vertical, showsIndicators: true)"))
        XCTAssertTrue(fnBody.contains(".fixedSize(horizontal: false, vertical: true)"))
        XCTAssertTrue(fnBody.contains(".frame(width: max(1, proxy.size.width), alignment: .topLeading)"))
        XCTAssertTrue(fnBody.contains(".frame(minHeight: max(1, proxy.size.height), alignment: .topLeading)"))
    }
}
