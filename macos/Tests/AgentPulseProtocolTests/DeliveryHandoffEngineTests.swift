import XCTest
import SwiftUI
import AppKit
@testable import AgentPulseNotch

final class DeliveryHandoffEngineTests: XCTestCase {
    private var tempDirs: [URL] = []

    override func tearDownWithError() throws {
        for dir in tempDirs {
            try? FileManager.default.removeItem(at: dir)
        }
        tempDirs.removeAll()
    }

    private func makeTempDir(prefix: String = "vigil-handoff-test") throws -> URL {
        let dir = FileManager.default.temporaryDirectory
            .appendingPathComponent("\(prefix)-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        tempDirs.append(dir)
        return dir
    }

    private func runGitSync(in dir: URL, _ args: [String]) throws {
        let proc = Process()
        proc.executableURL = URL(fileURLWithPath: "/usr/bin/git")
        proc.arguments = ["-C", dir.path] + args
        var env = ProcessInfo.processInfo.environment
        env["GIT_OPTIONAL_LOCKS"] = "0"
        proc.environment = env
        let errPipe = Pipe()
        proc.standardInput = FileHandle.nullDevice
        proc.standardOutput = FileHandle.nullDevice
        proc.standardError = errPipe
        try proc.run()
        proc.waitUntilExit()
        if proc.terminationStatus != 0 {
            let errData = errPipe.fileHandleForReading.readDataToEndOfFile()
            let errText = String(data: errData, encoding: .utf8) ?? ""
            XCTFail("git \(args.joined(separator: " ")) failed (\(proc.terminationStatus)): \(errText)")
        }
    }

    private func makeWorkWave(
        id: String = "wave-1",
        title: String = "实现交付引擎",
        summary: String = "完成代码实现",
        userPrompt: String = "实现 DeliveryHandoffEngine 并补充单测",
        evidenceLevel: EvidenceLevel = .verifiedPass,
        touchedFiles: [String] = [],
        timeline: [TurnTimelineStep]? = nil,
        codeChanges: [FileChangeSummary]? = nil,
        deliveryReceipt: DeliveryReceipt? = nil,
        policyViolations: [PolicyViolationItem]? = nil,
        stopAttribution: StopAttribution? = nil,
        liveTelemetry: WaveLiveTelemetry? = nil
    ) -> WorkWave {
        WorkWave(
            id: id,
            mode: .singleTurn,
            title: title,
            summary: summary,
            decisionNote: nil,
            userPrompt: userPrompt,
            agentTypes: ["pi"],
            orchestratorAgentType: nil,
            startedAt: 1_759_260_000_000,
            endedAt: 1_759_260_030_000,
            isRunning: false,
            runningWorkerCount: 0,
            totalWorkerCount: 1,
            health: .healthy,
            evidenceLevel: evidenceLevel,
            actionCount: 6,
            mutationCount: 2,
            verifyPassCount: 1,
            verifyFailCount: 0,
            touchedFiles: touchedFiles,
            inspectedFiles: [],
            primarySessionId: "sess-1",
            primaryTurnId: "turn-1",
            turnNumber: 1,
            dominantPhase: .verifying,
            microSteps: [],
            cacheHit: nil,
            workers: [],
            steeringGuidance: nil,
            timeline: timeline,
            codeChanges: codeChanges,
            subagents: nil,
            currentStepStartedAt: nil,
            currentStepLabel: nil,
            activeAlertBanner: nil,
            liveProgressNote: nil,
            planSteps: nil,
            deliveryReceipt: deliveryReceipt,
            activeGuardrail: nil,
            fileConflicts: nil,
            handoffSummary: nil,
            policyViolations: policyViolations,
            historicalTrap: nil,
            stopAttribution: stopAttribution,
            multicaIssue: nil,
            hasAiNarrative: false,
            liveTelemetry: liveTelemetry
        )
    }

    // MARK: - 1. GitDiffParser

    func testGitDiffParserParsesMultiHunkAndSkipsMetaHeaders() {
        let rawDiff = """
        diff --git a/Sources/Foo.swift b/Sources/Foo.swift
        index 1111111..2222222 100644
        --- a/Sources/Foo.swift
        +++ b/Sources/Foo.swift
        @@ -1,3 +1,4 @@ struct Foo {
         let a = 1
        -let b = 2
        +let b = 3
        +let c = 4
        @@ -10,2 +11,3 @@ extension Foo {
         func bar() {}
        +func baz() {}
        \\ No newline at end of file
        """

        let preview = GitDiffParser.parse(rawDiff, relativePath: "Sources/Foo.swift")

        XCTAssertEqual(preview.relativePath, "Sources/Foo.swift")
        XCTAssertEqual(preview.addedCount, 3)
        XCTAssertEqual(preview.removedCount, 1)
        XCTAssertFalse(preview.isTruncated)
        XCTAssertFalse(preview.isUntracked)
        XCTAssertNil(preview.emptyReason)

        XCTAssertEqual(preview.lines.count, 8)
        XCTAssertEqual(preview.lines[0].kind, .meta)
        XCTAssertEqual(preview.lines[1].kind, .context)
        XCTAssertEqual(preview.lines[2].kind, .removed)
        XCTAssertEqual(preview.lines[3].kind, .added)
        XCTAssertEqual(preview.lines[4].kind, .added)
        XCTAssertEqual(preview.lines[5].kind, .meta)
        XCTAssertEqual(preview.lines[6].kind, .context)
        XCTAssertEqual(preview.lines[7].kind, .added)
        XCTAssertFalse(preview.lines.contains(where: { $0.text.hasPrefix("diff --git") || $0.text.hasPrefix("index ") || $0.text.hasPrefix("+++ ") || $0.text.hasPrefix("--- ") }))
    }

    func testGitDiffParserTruncatesLinesWhileKeepingExactCounts() {
        let rawDiff = """
        diff --git a/Sources/Big.swift b/Sources/Big.swift
        index aaaaaaa..bbbbbbb 100644
        --- a/Sources/Big.swift
        +++ b/Sources/Big.swift
        @@ -1,2 +1,5 @@
         line0
        -old1
        +new1
        +new2
        +new3
        +new4
        """

        let preview = GitDiffParser.parse(rawDiff, relativePath: "Sources/Big.swift", maxLines: 3)

        XCTAssertEqual(preview.lines.count, 3)
        XCTAssertTrue(preview.isTruncated)
        XCTAssertEqual(preview.addedCount, 4)
        XCTAssertEqual(preview.removedCount, 1)
        XCTAssertNil(preview.emptyReason)
    }

    func testGitDiffParserDetectsBinaryFile() {
        let rawDiff = """
        diff --git a/Assets/logo.png b/Assets/logo.png
        index 0000000..1234567 100644
        Binary files a/Assets/logo.png and b/Assets/logo.png differ
        """

        let preview = GitDiffParser.parse(rawDiff, relativePath: "Assets/logo.png")

        XCTAssertTrue(preview.lines.isEmpty)
        XCTAssertEqual(preview.addedCount, 0)
        XCTAssertEqual(preview.removedCount, 0)
        XCTAssertEqual(preview.emptyReason, "二进制文件，点击右侧在编辑器中查看")
    }

    func testGitDiffParserEmptyInputProvidesFriendlyReason() {
        let preview = GitDiffParser.parse("", relativePath: "Sources/Clean.swift")

        XCTAssertTrue(preview.lines.isEmpty)
        XCTAssertEqual(preview.emptyReason, "当前工作区无未提交的 Git 差异（可能已提交或已还原）")
    }

    // MARK: - 2. FileDiffReader.resolveSafeFileURL

    func testResolveSafeFileURLAllowsRelativeAndAbsoluteInsideCwd() throws {
        let repoDir = try makeTempDir(prefix: "vigil-safe-path")
        let cwd = repoDir.path

        let rel = FileDiffReader.resolveSafeFileURL(cwd: cwd, filePath: "Sources/App.swift")
        XCTAssertNotNil(rel)
        XCTAssertEqual(rel?.relativePath, "Sources/App.swift")
        XCTAssertEqual(rel?.url.standardizedFileURL.path, repoDir.appendingPathComponent("Sources/App.swift").standardizedFileURL.path)

        let absPath = repoDir.appendingPathComponent("Tests/AppTests.swift").path
        let abs = FileDiffReader.resolveSafeFileURL(cwd: cwd, filePath: absPath)
        XCTAssertNotNil(abs)
        XCTAssertEqual(abs?.relativePath, "Tests/AppTests.swift")
    }

    func testResolveSafeFileURLBlocksTraversalAndOutsidePaths() throws {
        let repoDir = try makeTempDir(prefix: "vigil-repo")
        let siblingDir = try makeTempDir(prefix: "vigil-repo-sibling")
        let cwd = repoDir.path

        XCTAssertNil(FileDiffReader.resolveSafeFileURL(cwd: "", filePath: "Sources/App.swift"))
        XCTAssertNil(FileDiffReader.resolveSafeFileURL(cwd: cwd, filePath: ""))
        XCTAssertNil(FileDiffReader.resolveSafeFileURL(cwd: cwd, filePath: "../../etc/passwd"))
        XCTAssertNil(FileDiffReader.resolveSafeFileURL(cwd: cwd, filePath: "Sources/../../../etc/passwd"))
        XCTAssertNil(FileDiffReader.resolveSafeFileURL(cwd: cwd, filePath: "/etc/passwd"))
        XCTAssertNil(FileDiffReader.resolveSafeFileURL(cwd: cwd, filePath: siblingDir.appendingPathComponent("secret.txt").path))

        // 验证符号链接逃逸同样被阻断
        let outsideFile = siblingDir.appendingPathComponent("outside.txt")
        try "secret".write(to: outsideFile, atomically: true, encoding: .utf8)
        let escapeLink = repoDir.appendingPathComponent("escape.txt")
        try FileManager.default.createSymbolicLink(at: escapeLink, withDestinationURL: outsideFile)
        XCTAssertNil(FileDiffReader.resolveSafeFileURL(cwd: cwd, filePath: "escape.txt"))
    }

    // MARK: - 3. FileDiffReader.loadDiff (Real Git Repo)

    func testLoadDiffReadsTrackedModificationUntrackedFileAndCommittedCleanState() async throws {
        let repoDir = try makeTempDir(prefix: "vigil-git-real")
        try runGitSync(in: repoDir, ["init"])
        try runGitSync(in: repoDir, ["config", "user.email", "vigil@example.com"])
        try runGitSync(in: repoDir, ["config", "user.name", "Vigil Test"])

        let trackedFile = repoDir.appendingPathComponent("Hello.swift")
        try "let a = 1\nlet b = 2\n".write(to: trackedFile, atomically: true, encoding: .utf8)
        let cleanFile = repoDir.appendingPathComponent("Clean.swift")
        try "let clean = true\n".write(to: cleanFile, atomically: true, encoding: .utf8)

        try runGitSync(in: repoDir, ["add", "Hello.swift", "Clean.swift"])
        try runGitSync(in: repoDir, ["commit", "-m", "initial commit"])

        // 1) 修改已追踪文件
        try "let a = 1\nlet b = 42\nlet c = 99\n".write(to: trackedFile, atomically: true, encoding: .utf8)
        let trackedPreview = await FileDiffReader.loadDiff(cwd: repoDir.path, filePath: "Hello.swift")
        XCTAssertEqual(trackedPreview.relativePath, "Hello.swift")
        XCTAssertFalse(trackedPreview.isUntracked)
        XCTAssertEqual(trackedPreview.addedCount, 2)
        XCTAssertEqual(trackedPreview.removedCount, 1)
        XCTAssertNil(trackedPreview.emptyReason)
        XCTAssertTrue(trackedPreview.lines.contains(where: { $0.kind == .meta }))
        XCTAssertTrue(trackedPreview.lines.contains(where: { $0.kind == .removed && $0.text == "-let b = 2" }))
        XCTAssertTrue(trackedPreview.lines.contains(where: { $0.kind == .added && $0.text == "+let b = 42" }))

        // 2) 未追踪新文件 ??
        let untrackedFile = repoDir.appendingPathComponent("NewFile.swift")
        try "struct NewFeature {\n    let enabled = true\n}\n".write(to: untrackedFile, atomically: true, encoding: .utf8)
        let untrackedPreview = await FileDiffReader.loadDiff(cwd: repoDir.path, filePath: "NewFile.swift")
        XCTAssertEqual(untrackedPreview.relativePath, "NewFile.swift")
        XCTAssertTrue(untrackedPreview.isUntracked)
        XCTAssertEqual(untrackedPreview.addedCount, 3)
        XCTAssertEqual(untrackedPreview.removedCount, 0)
        XCTAssertNil(untrackedPreview.emptyReason)
        XCTAssertTrue(untrackedPreview.lines.allSatisfy { $0.kind == .added })
        XCTAssertEqual(untrackedPreview.lines.first?.text, "+struct NewFeature {")

        // 3) 已提交无改动文件
        let cleanPreview = await FileDiffReader.loadDiff(cwd: repoDir.path, filePath: "Clean.swift")
        XCTAssertTrue(cleanPreview.lines.isEmpty)
        XCTAssertFalse(cleanPreview.isUntracked)
        XCTAssertEqual(cleanPreview.emptyReason, "当前工作区无未提交的 Git 差异（可能已提交或已还原）")

        // 4) 越界路径保护
        let unsafePreview = await FileDiffReader.loadDiff(cwd: repoDir.path, filePath: "../../etc/passwd")
        XCTAssertTrue(unsafePreview.lines.isEmpty)
        XCTAssertEqual(unsafePreview.emptyReason, "文件路径不在当前项目目录内")
    }

    // MARK: - 4. CompletionPeekFormatter

    func testCompletionPeekFormatterCoversAllVerdictCases() {
        let verifiedWave = makeWorkWave(
            codeChanges: [
                FileChangeSummary(path: "A.swift", addedLines: 100, removedLines: 20),
                FileChangeSummary(path: "B.swift", addedLines: 28, removedLines: 14),
            ],
            deliveryReceipt: DeliveryReceipt(
                verdict: "verified_pass",
                summary: "2 个文件通过校验",
                mutatedSourceFiles: 2
            )
        )
        XCTAssertEqual(
            CompletionPeekFormatter.formatSubtitle(wave: verifiedWave),
            "改 2 文件 +128 -34 · 校验通过"
        )

        let verifiedWithStepWave = makeWorkWave(
            timeline: [
                TurnTimelineStep(id: "t1", ts: 100, kind: "verify", label: "swift test", status: "ok")
            ],
            codeChanges: [
                FileChangeSummary(path: "A.swift", addedLines: 12, removedLines: 0),
            ],
            deliveryReceipt: DeliveryReceipt(
                verdict: "verified_pass",
                summary: "swift test 通过",
                mutatedSourceFiles: 1
            )
        )
        XCTAssertEqual(
            CompletionPeekFormatter.formatSubtitle(wave: verifiedWithStepWave),
            "改 1 文件 +12 · swift test 通过"
        )

        let unverifiedWave = makeWorkWave(
            evidenceLevel: .unverifiedMutation,
            deliveryReceipt: DeliveryReceipt(
                verdict: "unverified_mutation",
                summary: "修改了 3 个文件但未运行测试",
                mutatedSourceFiles: 3
            )
        )
        XCTAssertEqual(
            CompletionPeekFormatter.formatSubtitle(wave: unverifiedWave),
            "改 3 文件 · 改动后未跑校验"
        )

        let failingWave = makeWorkWave(
            evidenceLevel: .failingLoop,
            codeChanges: [
                FileChangeSummary(path: "C.swift", addedLines: 5, removedLines: 3),
            ],
            deliveryReceipt: DeliveryReceipt(
                verdict: "failing_exit",
                summary: "单测失败",
                mutatedSourceFiles: 1
            )
        )
        XCTAssertEqual(
            CompletionPeekFormatter.formatSubtitle(wave: failingWave),
            "改 1 文件 +5 -3 · 末次校验失败"
        )

        let longReadOnlySummary = "这是一段非常长非常长的只读调研总结内容用于验证当摘要长度显著超过四十八个字符限制时会被正确清洗并截断为单行文本"
        let readOnlyWave = makeWorkWave(
            evidenceLevel: .staticOnly,
            deliveryReceipt: DeliveryReceipt(
                verdict: "read_only",
                summary: "\n  \(longReadOnlySummary) \n",
                mutatedSourceFiles: 0
            )
        )
        let readOnlySubtitle = CompletionPeekFormatter.formatSubtitle(wave: readOnlyWave)
        XCTAssertEqual(readOnlySubtitle.count, 48)
        XCTAssertTrue(readOnlySubtitle.hasSuffix("…"))
        XCTAssertFalse(readOnlySubtitle.contains("\n"))
    }

    // MARK: - 5. CrossAgentHandoffBuilder

    func testCrossAgentHandoffBuilderProducesStructuredMarkdown() {
        let workspace = WorkspaceSummary(
            id: "ws-1",
            projectName: "Vigil",
            cwd: "/Users/dev/work/agentBuild",
            headline: "交付引擎重构"
        )
        let changes = (1...14).map { idx in
            FileChangeSummary(
                path: "macos/Sources/File\(idx).swift",
                addedLines: idx,
                removedLines: 1,
                symbols: idx == 1 ? ["GitDiffParser", "FileDiffReader"] : []
            )
        }
        let wave = makeWorkWave(
            title: "补齐 Mac 端交付预览与跨 Agent 交接",
            summary: "已新增引擎与测试",
            userPrompt: "请实现 DeliveryHandoffEngine",
            timeline: [
                TurnTimelineStep(
                    id: "step-1",
                    ts: 1_759_260_020_000,
                    kind: "verify",
                    label: "swift test",
                    detail: "swift test --filter DeliveryHandoffEngineTests",
                    status: "ok"
                )
            ],
            codeChanges: changes,
            deliveryReceipt: DeliveryReceipt(
                verdict: "unverified_mutation",
                summary: "Swift 测试已通过，TS 侧尚未回归",
                mutatedSourceFiles: 14,
                followUpPrompt: "请在根目录运行 npm run typecheck 验证 TS 侧兼容性",
                uncoveredStacks: ["typescript"]
            ),
            policyViolations: [
                PolicyViolationItem(
                    ruleId: "purity-check",
                    kind: "code",
                    severity: "amber",
                    filePath: "src/domain/foo.ts",
                    line: 12,
                    reason: "禁止引用外部模块",
                    fixPrompt: "移除外部依赖"
                )
            ],
            stopAttribution: StopAttribution(
                kind: "max_turns",
                blame: "llm",
                severity: "amber",
                label: "达到轮次上限",
                reason: "仅剩 TS 回归未跑",
                resumePrompt: "继续运行 npm test"
            )
        )

        let markdown = CrossAgentHandoffBuilder.build(wave: wave, workspace: workspace)

        XCTAssertTrue(markdown.contains("## 任务交接：Vigil (`/Users/dev/work/agentBuild`)"))
        XCTAssertTrue(markdown.contains("**上一轮目标**：补齐 Mac 端交付预览与跨 Agent 交接"))
        XCTAssertTrue(markdown.contains("**改动文件（14 个，+105 / -14）**"))
        XCTAssertTrue(markdown.contains("`macos/Sources/File1.swift` (+1/-1) · 符号：GitDiffParser, FileDiffReader"))
        XCTAssertTrue(markdown.contains("其余 2 个文件未展开"))
        XCTAssertTrue(markdown.contains("**当前验收状态**：Swift 测试已通过，TS 侧尚未回归"))
        XCTAssertTrue(markdown.contains("`swift test --filter DeliveryHandoffEngineTests`"))
        XCTAssertTrue(markdown.contains("未校验栈：typescript"))
        XCTAssertTrue(markdown.contains("中断原因：达到轮次上限（仅剩 TS 回归未跑）"))
        XCTAssertTrue(markdown.contains("规则违约：1 项"))
        XCTAssertTrue(markdown.contains("**建议下一步**：请在根目录运行 npm run typecheck 验证 TS 侧兼容性"))
    }

    // MARK: - 6. CompletionPeekState & PulseStore 闭环动作

    @MainActor
    func testCompletionPeekStateDefaultValuesPreserveLegacyInitializerCompatibility() {
        let legacyPeek = PulseStore.CompletionPeekState(
            id: "peek-1",
            workspaceId: "ws-1",
            multicaIssueId: nil,
            agentType: "pi",
            title: "Vigil",
            subtitle: "改 2 文件 +10 -2 · 校验通过",
            completedCount: 1,
            remainingBusyCount: 0,
            tone: .success
        )

        XCTAssertNil(legacyPeek.followUpPrompt)
        XCTAssertFalse(legacyPeek.hasCodeChanges)
        XCTAssertEqual(legacyPeek.cwd, "")
        XCTAssertEqual(legacyPeek.sessionId, "")
        XCTAssertEqual(legacyPeek.projectName, "")
        XCTAssertNil(legacyPeek.terminal)
    }

    @MainActor
    func testPulseStoreCopyFollowUpJumpAndAcknowledgeActions() throws {
        let suiteName = "DeliveryHandoffEngineTests.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suiteName)!
        defer { defaults.removePersistentDomain(forName: suiteName) }

        let store = PulseStore(
            socketPath: "/tmp/vigil-test-\(UUID().uuidString).sock",
            userDefaults: defaults
        )
        defer { store.dismissCompletionPeek() }

        let runningWave = WorkWave(
            id: "wave-run-1",
            mode: .singleTurn,
            title: "补齐验收闭环",
            summary: "",
            decisionNote: nil,
            userPrompt: "补齐验收闭环",
            agentTypes: ["codex"],
            orchestratorAgentType: nil,
            startedAt: 1_759_260_100_000,
            endedAt: nil,
            isRunning: true,
            runningWorkerCount: 1,
            totalWorkerCount: 1,
            health: .healthy,
            evidenceLevel: .staticOnly,
            actionCount: 1,
            mutationCount: 0,
            verifyPassCount: 0,
            verifyFailCount: 0,
            touchedFiles: [],
            inspectedFiles: [],
            primarySessionId: "sess-codex-1",
            primaryTurnId: "turn-1",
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
            multicaIssue: nil,
            hasAiNarrative: false
        )
        let runningWorkspace = WorkspaceSummary(
            id: "ws-1",
            projectName: "Vigil",
            cwd: "/Users/dev/work/agentBuild",
            agentTypes: ["codex"],
            primarySessionId: "sess-codex-1",
            isBusy: true,
            activeWorkerCount: 1,
            totalSessionCount: 1,
            health: .healthy,
            lastActivityAt: 1_759_260_100_000,
            headline: "补齐验收闭环",
            waves: [runningWave]
        )
        store.applySnapshot(sessions: [], workspaces: [runningWorkspace])
        XCTAssertNil(store.completionPeek)

        let unverifiedWave = makeWorkWave(
            id: "wave-done-1",
            title: "补齐验收闭环",
            summary: "已修改核心视图",
            userPrompt: "补齐验收闭环",
            evidenceLevel: .unverifiedMutation,
            codeChanges: [
                FileChangeSummary(path: "macos/Sources/Foo.swift", addedLines: 40, removedLines: 5)
            ],
            deliveryReceipt: DeliveryReceipt(
                verdict: "unverified_mutation",
                summary: "修改了 1 个文件但未跑测试",
                mutatedSourceFiles: 1,
                followUpPrompt: "请运行 swift test --package-path macos"
            )
        )
        let finishedWorkspace = WorkspaceSummary(
            id: "ws-1",
            projectName: "Vigil",
            cwd: "/Users/dev/work/agentBuild",
            agentTypes: ["codex"],
            primarySessionId: "sess-codex-1",
            isBusy: false,
            activeWorkerCount: 0,
            totalSessionCount: 1,
            health: .watch,
            lastActivityAt: 1_759_260_130_000,
            headline: "补齐验收闭环",
            waves: [unverifiedWave]
        )
        store.applySnapshot(sessions: [], workspaces: [finishedWorkspace])

        let peek = try XCTUnwrap(store.completionPeek)
        XCTAssertEqual(peek.tone, .warn)
        XCTAssertEqual(peek.subtitle, "改 1 文件 +40 -5 · 改动后未跑校验")
        XCTAssertEqual(peek.followUpPrompt, "请运行 swift test --package-path macos")
        XCTAssertTrue(peek.hasCodeChanges)
        XCTAssertEqual(peek.cwd, "/Users/dev/work/agentBuild")
        XCTAssertEqual(peek.sessionId, "sess-1")
        XCTAssertEqual(peek.projectName, "Vigil")

        // 复制追问并收起微展条
        store.copyCompletionPeekFollowUp()
        XCTAssertNil(store.completionPeek)
        XCTAssertEqual(store.toastMessage, "追问指令已复制 ✓")
        XCTAssertEqual(NSPasteboard.general.string(forType: .string), "请运行 swift test --package-path macos")

        // 预览条展示后，jumpFromCompletionPeek 立即收起微展条
        store.triggerCompletionPeekPreview()
        let preview = try XCTUnwrap(store.completionPeek)
        XCTAssertEqual(preview.subtitle, "改 3 文件 +84 -19 · 校验通过")
        XCTAssertTrue(preview.hasCodeChanges)
        store.jumpFromCompletionPeek()
        XCTAssertNil(store.completionPeek)

        // acknowledgeCompletedWave：非钉住态自动收起抽屉，钉住态保留抽屉展开
        store.triggerCompletionPeekPreview()
        store.setExpanded(true)
        XCTAssertTrue(store.isExpanded)
        store.setPinned(false, showFeedbackToast: false)
        store.acknowledgeCompletedWave()
        XCTAssertNil(store.completionPeek)
        XCTAssertFalse(store.isExpanded)

        store.setExpanded(true)
        store.setPinned(true, showFeedbackToast: false)
        store.acknowledgeCompletedWave()
        XCTAssertNil(store.completionPeek)
        XCTAssertTrue(store.isExpanded)
    }

    // MARK: - 7. SwiftUI 离屏渲染冒烟测试

    @MainActor
    func testDeliveryViewsRenderOffscreenWithoutCrash() throws {
        let passReceipt = DeliveryReceipt(
            verdict: "verified_pass",
            summary: "swift test 通过",
            mutatedSourceFiles: 2
        )
        let passStrip = DeliveryReceiptStrip(
            receipt: passReceipt,
            handoffSummary: "## 任务交接：Vigil",
            lineDelta: (added: 84, removed: 19),
            isDiffActive: false,
            onToggleDiff: {},
            onCopyFollowUp: { _ in },
            onCopyHandoff: { _ in },
            onAcknowledge: {}
        )
        .frame(width: 460)
        .environment(\.colorScheme, .dark)

        let passRenderer = ImageRenderer(content: passStrip)
        passRenderer.scale = 2.0
        XCTAssertNotNil(passRenderer.cgImage, "DeliveryReceiptStrip (pass) 应可正常离屏渲染")

        let warnReceipt = DeliveryReceipt(
            verdict: "unverified_mutation",
            summary: "修改了 1 个文件但未跑校验",
            mutatedSourceFiles: 1,
            followUpPrompt: "运行 swift test"
        )
        let warnStrip = DeliveryReceiptStrip(
            receipt: warnReceipt,
            handoffSummary: "## 任务交接：Vigil",
            lineDelta: (added: 12, removed: 4),
            isDiffActive: true,
            onToggleDiff: {},
            onCopyFollowUp: { _ in },
            onCopyHandoff: { _ in }
        )
        .frame(width: 460)
        .environment(\.colorScheme, .dark)

        let warnRenderer = ImageRenderer(content: warnStrip)
        warnRenderer.scale = 2.0
        XCTAssertNotNil(warnRenderer.cgImage, "DeliveryReceiptStrip (warn) 应可正常离屏渲染")

        let repoDir = try makeTempDir(prefix: "vigil-ui-diff")
        let sampleFile = repoDir.appendingPathComponent("Sample.swift")
        try "let x = 1\n".write(to: sampleFile, atomically: true, encoding: .utf8)

        var selectedPath: String? = "Sample.swift"
        var overrideExpanded: Bool? = true
        var showAll = false
        let codeChangesSection = WaveCodeChangesSection(
            sourceChanges: [
                FileChangeSummary(path: "Sample.swift", addedLines: 12, removedLines: 3, symbols: ["Sample"]),
            ],
            isFocusCard: true,
            isWaveRunning: false,
            overrideExpanded: Binding(get: { overrideExpanded }, set: { overrideExpanded = $0 }),
            showAll: Binding(get: { showAll }, set: { showAll = $0 }),
            workspaceCwd: repoDir.path,
            selectedDiffPath: Binding(get: { selectedPath }, set: { selectedPath = $0 })
        )
        .frame(width: 460)
        .environment(\.colorScheme, .dark)

        let codeRenderer = ImageRenderer(content: codeChangesSection)
        codeRenderer.scale = 2.0
        XCTAssertNotNil(codeRenderer.cgImage, "WaveCodeChangesSection（含内联 Diff 绑定）应可正常离屏渲染")

        let cleanPeek = PulseStore.CompletionPeekState(
            id: "peek-clean",
            workspaceId: "ws-1",
            multicaIssueId: nil,
            agentType: "codex",
            title: "Vigil",
            subtitle: "改 3 文件 +84 -19 · 校验通过",
            completedCount: 1,
            remainingBusyCount: 0,
            tone: .success,
            hasCodeChanges: true,
            cwd: repoDir.path,
            sessionId: "sess-1",
            projectName: "Vigil"
        )
        let cleanPeekBar = CompletionPeekBarView(
            peek: cleanPeek,
            onTap: {},
            onCopyFollowUp: {},
            onJumpToHost: {}
        )
        .frame(width: 410, height: NotchGeometry.completionPeekShelfHeight)
        .background(Color.black)
        .environment(\.colorScheme, .dark)

        let cleanPeekRenderer = ImageRenderer(content: cleanPeekBar)
        cleanPeekRenderer.scale = 2.0
        XCTAssertNotNil(cleanPeekRenderer.cgImage, "CompletionPeekBarView (clean) 应可正常离屏渲染")

        let warnPeek = PulseStore.CompletionPeekState(
            id: "peek-warn",
            workspaceId: "ws-1",
            multicaIssueId: nil,
            agentType: "claude-code",
            title: "Vigil",
            subtitle: "改 2 文件 +18 -4 · 改动后未跑校验",
            completedCount: 1,
            remainingBusyCount: 2,
            tone: .warn,
            followUpPrompt: "请补跑 swift test",
            hasCodeChanges: true,
            cwd: repoDir.path,
            sessionId: "sess-2",
            projectName: "Vigil"
        )
        let warnPeekBar = CompletionPeekBarView(
            peek: warnPeek,
            onTap: {},
            onCopyFollowUp: {},
            onJumpToHost: {}
        )
        .frame(width: 410, height: NotchGeometry.completionPeekShelfHeight)
        .background(Color.black)
        .environment(\.colorScheme, .dark)

        let warnPeekRenderer = ImageRenderer(content: warnPeekBar)
        warnPeekRenderer.scale = 2.0
        XCTAssertNotNil(warnPeekRenderer.cgImage, "CompletionPeekBarView (followUp) 应可正常离屏渲染")
    }

    // MARK: - 8. 微展条悬停暂停收起 & FileEditorLauncher 解析

    @MainActor
    func testCompletionPeekHoverPausesAndResumesAutoDismiss() async throws {
        let suiteName = "DeliveryHandoffEngineTests.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suiteName)!
        defer { defaults.removePersistentDomain(forName: suiteName) }

        let store = PulseStore(
            socketPath: "/tmp/vigil-test-\(UUID().uuidString).sock",
            userDefaults: defaults
        )
        defer { store.dismissCompletionPeek() }

        store.setCompletionPeekDurationPreset(.brief)
        store.triggerCompletionPeekPreview()
        XCTAssertNotNil(store.completionPeek)

        store.setCompletionPeekHovered(true)
        try await Task.sleep(nanoseconds: 1_500_000_000)
        XCTAssertNotNil(store.completionPeek, "悬停微展条期间应暂停自动收起倒计时")

        store.setCompletionPeekHovered(false)
        try await Task.sleep(nanoseconds: 400_000_000)
        XCTAssertNotNil(store.completionPeek, "刚移开鼠标 0.4s 时应仍在 1.2s 缓冲期内")

        try await Task.sleep(nanoseconds: 1_100_000_000)
        XCTAssertNil(store.completionPeek, "移开鼠标超过 1.2s 后应自动收起微展条")
    }

    @MainActor
    func testFileEditorLauncherResolvesPreferredEditor() throws {
        let repoDir = try makeTempDir(prefix: "vigil-editor-launch")
        let sampleFile = repoDir.appendingPathComponent("Sample.swift")
        try "let value = 1\n".write(to: sampleFile, atomically: true, encoding: .utf8)

        let expectedSystemDefault = NSWorkspace.shared.urlForApplication(toOpen: sampleFile)
        let resolved = FileEditorLauncher.resolvePreferredEditorURL(
            for: sampleFile,
            preferredAgentType: "antigravity"
        )
        if let expectedSystemDefault {
            XCTAssertEqual(resolved, expectedSystemDefault, "应严格优先使用 macOS 系统该文件的默认打开方式")
        } else {
            XCTAssertNotNil(resolved)
        }
    }

    // MARK: - 9. WaveLiveTelemetry 解码、格式化与止损交接包

    func testWorkWaveDecodesLiveTelemetryAndDefaultsNilWhenMissing() throws {
        let fullJson = """
        {
          "id": "wave-telemetry-1",
          "mode": "single_turn",
          "title": "重构支付模块",
          "summary": "正在验证",
          "userPrompt": "重构支付模块并补充测试",
          "agentTypes": ["codex"],
          "startedAt": 1759260000000,
          "isRunning": true,
          "runningWorkerCount": 1,
          "totalWorkerCount": 1,
          "health": "watch",
          "evidenceLevel": "unverified_mutation",
          "actionCount": 5,
          "mutationCount": 2,
          "verifyPassCount": 0,
          "verifyFailCount": 0,
          "touchedFiles": ["Sources/Payment.swift"],
          "inspectedFiles": [],
          "primarySessionId": "sess-1",
          "dominantPhase": "mutating",
          "microSteps": [],
          "workers": [],
          "liveTelemetry": {
            "inputTokens": 38000,
            "outputTokens": 4500,
            "totalTokens": 42500,
            "llmCalls": 7,
            "estimatedCostUsd": 0.38,
            "latestContextTokens": 148000,
            "contextWindowTokens": 200000,
            "contextFillRatio": 0.74,
            "model": "claude-sonnet-4",
            "budgetAlert": {
              "severity": "amber",
              "reason": "上下文填充已达 74%",
              "suggestion": "建议止损交接至新会话"
            }
          }
        }
        """
        let fullData = try XCTUnwrap(fullJson.data(using: .utf8))
        let decodedFull = try JSONDecoder().decode(WorkWave.self, from: fullData)
        let telemetry = try XCTUnwrap(decodedFull.liveTelemetry)
        XCTAssertEqual(telemetry.inputTokens, 38000)
        XCTAssertEqual(telemetry.outputTokens, 4500)
        XCTAssertEqual(telemetry.totalTokens, 42500)
        XCTAssertEqual(telemetry.llmCalls, 7)
        XCTAssertEqual(telemetry.estimatedCostUsd, 0.38)
        XCTAssertEqual(telemetry.latestContextTokens, 148000)
        XCTAssertEqual(telemetry.contextWindowTokens, 200000)
        XCTAssertEqual(telemetry.contextFillRatio, 0.74)
        XCTAssertEqual(telemetry.model, "claude-sonnet-4")
        XCTAssertEqual(telemetry.budgetAlert?.severity, "amber")
        XCTAssertEqual(telemetry.budgetAlert?.isRed, false)
        XCTAssertEqual(telemetry.budgetAlert?.reason, "上下文填充已达 74%")
        XCTAssertEqual(telemetry.budgetAlert?.suggestion, "建议止损交接至新会话")

        let legacyJson = """
        {
          "id": "wave-legacy-1",
          "mode": "single_turn",
          "title": "旧版波次",
          "summary": "无遥测字段",
          "userPrompt": "旧版波次",
          "agentTypes": ["pi"],
          "startedAt": 1759260000000,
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
          "primarySessionId": "sess-legacy",
          "dominantPhase": "verifying",
          "microSteps": [],
          "workers": []
        }
        """
        let legacyData = try XCTUnwrap(legacyJson.data(using: .utf8))
        let decodedLegacy = try JSONDecoder().decode(WorkWave.self, from: legacyData)
        XCTAssertNil(decodedLegacy.liveTelemetry)
    }

    func testWaveTelemetryFormatterCompactSummaryAndLabels() {
        XCTAssertEqual(WaveTelemetryFormatter.compactTokenLabel(850), "850 tok")
        XCTAssertEqual(WaveTelemetryFormatter.compactTokenLabel(42_500), "42.5K tok")
        XCTAssertEqual(WaveTelemetryFormatter.compactTokenLabel(1_250_000), "1.25M tok")

        XCTAssertNil(WaveTelemetryFormatter.compactCostLabel(nil))
        XCTAssertNil(WaveTelemetryFormatter.compactCostLabel(0.004))
        XCTAssertEqual(WaveTelemetryFormatter.compactCostLabel(0.38), "~$0.38")

        let zeroTelemetry = WaveLiveTelemetry(totalTokens: 0, estimatedCostUsd: 0.5)
        XCTAssertNil(WaveTelemetryFormatter.compactSummary(zeroTelemetry))

        let basicTelemetry = WaveLiveTelemetry(
            inputTokens: 700,
            outputTokens: 150,
            totalTokens: 850,
            llmCalls: 1,
            estimatedCostUsd: 0.004,
            contextFillRatio: 0.42
        )
        XCTAssertEqual(WaveTelemetryFormatter.compactSummary(basicTelemetry), "850 tok")

        let costTelemetry = WaveLiveTelemetry(
            inputTokens: 35_000,
            outputTokens: 7_500,
            totalTokens: 42_500,
            llmCalls: 6,
            estimatedCostUsd: 0.38,
            contextFillRatio: 0.50
        )
        XCTAssertEqual(WaveTelemetryFormatter.compactSummary(costTelemetry), "42.5K tok · ~$0.38")

        let highCtxTelemetry = WaveLiveTelemetry(
            inputTokens: 1_100_000,
            outputTokens: 150_000,
            totalTokens: 1_250_000,
            llmCalls: 18,
            estimatedCostUsd: 2.45,
            latestContextTokens: 164_000,
            contextWindowTokens: 200_000,
            contextFillRatio: 0.82,
            model: "claude-opus-4"
        )
        XCTAssertEqual(
            WaveTelemetryFormatter.compactSummary(highCtxTelemetry),
            "1.25M tok · ~$2.45 · CTX 82%"
        )
        let tooltip = WaveTelemetryFormatter.tooltipText(highCtxTelemetry)
        XCTAssertTrue(tooltip.contains("1.10M tok"))
        XCTAssertTrue(tooltip.contains("150.0K tok"))
        XCTAssertTrue(tooltip.contains("claude-opus-4"))
        XCTAssertTrue(tooltip.contains("82%"))
    }

    func testBuildStopLossHandoffPrependsContextAndReusesCoreSections() {
        let telemetry = WaveLiveTelemetry(
            inputTokens: 38_000,
            outputTokens: 4_500,
            totalTokens: 42_500,
            llmCalls: 9,
            estimatedCostUsd: 0.38,
            latestContextTokens: 156_000,
            contextWindowTokens: 200_000,
            contextFillRatio: 0.78,
            model: "claude-sonnet-4",
            budgetAlert: WaveBudgetAlert(
                severity: "red",
                reason: "单波上下文已达 78% 高水位",
                suggestion: "立即止损交接，避免压缩丢上下文"
            )
        )
        let wave = makeWorkWave(
            title: "重构遥测与止损闭环",
            summary: "已完成模型层与格式化器",
            userPrompt: "实现实时开销遥测与止损交接 UI",
            evidenceLevel: .unverifiedMutation,
            timeline: [
                TurnTimelineStep(
                    id: "v1",
                    ts: 1_759_260_020_000,
                    kind: "verify",
                    label: "swift build",
                    detail: "swift build --package-path macos",
                    status: "ok"
                )
            ],
            codeChanges: [
                FileChangeSummary(
                    path: "macos/Sources/AgentPulseNotch/Models/ProtocolModels.swift",
                    addedLines: 48,
                    removedLines: 2,
                    symbols: ["WaveLiveTelemetry", "WaveBudgetAlert"]
                )
            ],
            deliveryReceipt: DeliveryReceipt(
                verdict: "unverified_mutation",
                summary: "UI 视图尚未补跑单测",
                mutatedSourceFiles: 1,
                followUpPrompt: "运行 swift test --package-path macos"
            ),
            liveTelemetry: telemetry
        )

        let stopLoss = CrossAgentHandoffBuilder.buildStopLossHandoff(
            wave: wave,
            workspaceName: "Vigil",
            workspaceCwd: "/Users/dev/work/agentBuild"
        )

        XCTAssertTrue(stopLoss.contains("上下文/预算止损接力说明"))
        XCTAssertTrue(stopLoss.contains("42.5K tok · ~$0.38 · CTX 78%"))
        XCTAssertTrue(stopLoss.contains("单波上下文已达 78% 高水位"))
        XCTAssertTrue(stopLoss.contains("不要重复探索"))
        XCTAssertTrue(stopLoss.contains("## 任务交接：Vigil (`/Users/dev/work/agentBuild`)"))
        XCTAssertTrue(stopLoss.contains("`macos/Sources/AgentPulseNotch/Models/ProtocolModels.swift` (+48/-2)"))
        XCTAssertTrue(stopLoss.contains("UI 视图尚未补跑单测"))
        XCTAssertTrue(stopLoss.contains("运行 swift test --package-path macos"))
    }

    @MainActor
    func testWaveCardWithBudgetAlertRendersOffscreenWithoutCrash() throws {
        let suiteName = "DeliveryHandoffEngineTests.WaveCard.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suiteName)!
        defer { defaults.removePersistentDomain(forName: suiteName) }

        let store = PulseStore(
            socketPath: "/tmp/vigil-test-\(UUID().uuidString).sock",
            userDefaults: defaults
        )

        let runningWave = WorkWave(
            id: "wave-budget-ui",
            mode: .singleTurn,
            title: "验证低干扰遥测条",
            summary: "",
            decisionNote: nil,
            userPrompt: "验证低干扰遥测条与止损护栏条",
            agentTypes: ["codex"],
            orchestratorAgentType: nil,
            startedAt: 1_759_260_000_000,
            endedAt: nil,
            isRunning: true,
            runningWorkerCount: 1,
            totalWorkerCount: 1,
            health: .watch,
            evidenceLevel: .unverifiedMutation,
            actionCount: 8,
            mutationCount: 2,
            verifyPassCount: 0,
            verifyFailCount: 0,
            touchedFiles: ["macos/Sources/AgentPulseNotch/Views/WaveCardView.swift"],
            inspectedFiles: [],
            primarySessionId: "sess-1",
            primaryTurnId: "turn-1",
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
            multicaIssue: nil,
            hasAiNarrative: false,
            liveTelemetry: WaveLiveTelemetry(
                inputTokens: 38_000,
                outputTokens: 4_500,
                totalTokens: 42_500,
                llmCalls: 7,
                estimatedCostUsd: 0.38,
                latestContextTokens: 152_000,
                contextWindowTokens: 200_000,
                contextFillRatio: 0.76,
                model: "claude-sonnet-4",
                budgetAlert: WaveBudgetAlert(
                    severity: "amber",
                    reason: "上下文占用 76%",
                    suggestion: "可点右侧止损交接开启新会话"
                )
            )
        )

        let card = WaveCard(store: store, wave: runningWave, isFocusCard: true)
            .frame(width: 460)
            .background(Color.black)
            .environment(\.colorScheme, .dark)

        let renderer = ImageRenderer(content: card)
        renderer.scale = 2.0
        XCTAssertNotNil(renderer.cgImage, "含实时遥测与止损护栏条的 WaveCard 应可正常离屏渲染")
    }
}
