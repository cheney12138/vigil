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
            externalTask: nil,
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

        // 4) 越界路径与系统敏感路径保护
        let unsafePreview = await FileDiffReader.loadDiff(cwd: repoDir.path, filePath: "../../etc/passwd")
        XCTAssertTrue(unsafePreview.lines.isEmpty)
        XCTAssertEqual(unsafePreview.emptyReason, "文件路径不在当前项目目录内")

        let systemPreview = await FileDiffReader.loadDiff(cwd: repoDir.path, filePath: "/etc/passwd")
        XCTAssertTrue(systemPreview.lines.isEmpty)
        XCTAssertEqual(systemPreview.emptyReason, "系统敏感路径暂不支持直接预览")

        // 5) 跨仓库绝对路径：自动定位该文件所属 Git 仓库并读取 diff
        let siblingRepo = FileManager.default.temporaryDirectory
            .appendingPathComponent("vigil-sibling-repo-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: siblingRepo, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: siblingRepo) }

        try runGitSync(in: siblingRepo, ["init"])
        try runGitSync(in: siblingRepo, ["config", "user.email", "test@vigil.local"])
        try runGitSync(in: siblingRepo, ["config", "user.name", "Vigil Test"])
        let externalFile = siblingRepo.appendingPathComponent("talos_fetch.py")
        try "def fetch():\n    return 1\n".write(to: externalFile, atomically: true, encoding: .utf8)
        try runGitSync(in: siblingRepo, ["add", "talos_fetch.py"])
        try runGitSync(in: siblingRepo, ["commit", "-m", "init sibling"])
        try "def fetch():\n    return 2\n".write(to: externalFile, atomically: true, encoding: .utf8)

        let externalDiff = await FileDiffReader.loadDiff(cwd: repoDir.path, filePath: externalFile.path)
        XCTAssertNil(externalDiff.emptyReason)
        XCTAssertEqual(externalDiff.relativePath, "\(siblingRepo.lastPathComponent)/talos_fetch.py")
        XCTAssertEqual(externalDiff.addedCount, 1)
        XCTAssertEqual(externalDiff.removedCount, 1)
        XCTAssertTrue(externalDiff.lines.contains(where: { $0.kind == .added && $0.text == "+    return 2" }))

        // 6) 非 Git 仓库外部文件：只读内容预览
        let nonGitDir = FileManager.default.temporaryDirectory
            .appendingPathComponent("vigil-nongit-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: nonGitDir, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: nonGitDir) }
        let standalone = nonGitDir.appendingPathComponent("SKILL.md")
        try "---\nname: demo\n---\n".write(to: standalone, atomically: true, encoding: .utf8)

        let nonGitPreview = await FileDiffReader.loadDiff(cwd: repoDir.path, filePath: standalone.path)
        XCTAssertNil(nonGitPreview.emptyReason)
        XCTAssertFalse(nonGitPreview.isUntracked)
        XCTAssertEqual(nonGitPreview.lines.first?.kind, .meta)
        XCTAssertTrue(nonGitPreview.lines.contains(where: { $0.kind == .context && $0.text == " name: demo" }))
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
            externalTaskId: nil,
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
            externalTask: nil,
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

    @MainActor
    func testMulticaCompletionPeekJumpOpensExternalBrowserSubIssueURL() throws {
        let suiteName = "DeliveryHandoffEngineTests.MulticaPeek.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suiteName)!
        defer { defaults.removePersistentDomain(forName: suiteName) }

        let store = PulseStore(
            socketPath: "/tmp/vigil-test-\(UUID().uuidString).sock",
            userDefaults: defaults
        )
        defer { store.dismissCompletionPeek() }
        var openedURLs: [String] = []
        store.externalURLOpener = { url in
            openedURLs.append(url)
            return true
        }

        let multicaJSON = """
        {
          "issueId": "uuid-sub-42",
          "identifier": "TRA-42",
          "title": "修复微展跳浏览器",
          "ownership": "mine",
          "rootIssueId": "uuid-root-10",
          "rootIdentifier": "TRA-10",
          "rootTitle": "主需求",
          "rootIssueUrl": "https://multica.example.com/issues/uuid-root-10",
          "issueTree": [
            {
              "id": "uuid-root-10",
              "identifier": "TRA-10",
              "title": "主需求",
              "status": "in_progress",
              "depth": 0,
              "isRoot": true,
              "ownership": "mine"
            },
            {
              "id": "uuid-sub-42",
              "identifier": "TRA-42",
              "title": "修复微展跳浏览器",
              "status": "done",
              "depth": 1,
              "isRoot": false,
              "ownership": "mine"
            }
          ]
        }
        """
        let runningWsJSON = """
        {
          "id": "multica:TRA-10",
          "cwd": "/Users/dev/multica_workspaces/task-42/workdir",
          "projectName": "agentBuild",
          "primarySessionId": "sess-m-42",
          "agentTypes": ["codex"],
          "isBusy": true,
          "activeWorkerCount": 1,
          "totalSessionCount": 1,
          "health": "healthy",
          "lastActivityAt": 1759260100000,
          "headline": "修复微展跳浏览器",
          "ownership": "mine",
          "multicaRequirement": \(multicaJSON),
          "waves": [
            {
              "id": "wave-m-42",
              "mode": "single_turn",
              "title": "修复微展跳浏览器",
              "summary": "执行中",
              "userPrompt": "修复微展跳浏览器",
              "primarySessionId": "sess-m-42",
              "agentTypes": ["codex"],
              "startedAt": 1759260000000,
              "isRunning": true,
              "runningWorkerCount": 1,
              "totalWorkerCount": 1,
              "health": "healthy",
              "evidenceLevel": "runtime_probed",
              "actionCount": 2,
              "mutationCount": 1,
              "verifyPassCount": 0,
              "verifyFailCount": 0,
              "multicaIssue": {
                "issueId": "uuid-sub-42",
                "identifier": "TRA-42",
                "title": "修复微展跳浏览器",
                "ownership": "mine",
                "rootIssueId": "uuid-root-10",
                "rootIssueUrl": "https://multica.example.com/issues/uuid-root-10"
              },
              "workers": []
            }
          ]
        }
        """
        let finishedWsJSON = runningWsJSON
            .replacingOccurrences(of: "\"isBusy\": true", with: "\"isBusy\": false")
            .replacingOccurrences(of: "\"activeWorkerCount\": 1", with: "\"activeWorkerCount\": 0")
            .replacingOccurrences(of: "\"isRunning\": true", with: "\"isRunning\": false")
            .replacingOccurrences(of: "\"runningWorkerCount\": 1", with: "\"runningWorkerCount\": 0")
            .replacingOccurrences(of: "\"evidenceLevel\": \"runtime_probed\"", with: "\"evidenceLevel\": \"verified_pass\"")
            .replacingOccurrences(of: "\"verifyPassCount\": 0", with: "\"verifyPassCount\": 1")

        let runningWs = try JSONDecoder().decode(WorkspaceSummary.self, from: Data(runningWsJSON.utf8))
        let finishedWs = try JSONDecoder().decode(WorkspaceSummary.self, from: Data(finishedWsJSON.utf8))

        store.applySnapshot(sessions: [], workspaces: [runningWs])
        store.applySnapshot(sessions: [], workspaces: [finishedWs])

        let peek = try XCTUnwrap(store.completionPeek)
        XCTAssertEqual(
            peek.externalUrl,
            "https://multica.example.com/issues/uuid-sub-42",
            "Multica 子任务微展应推导出精确的子单浏览器链接"
        )

        store.jumpFromCompletionPeek()
        XCTAssertNil(store.completionPeek)
        XCTAssertEqual(
            openedURLs,
            ["https://multica.example.com/issues/uuid-sub-42"],
            "点击微展跳转应走浏览器外链打开对应 Multica 任务页"
        )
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
            externalTaskId: nil,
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
            externalTaskId: nil,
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
        XCTAssertEqual(WaveTelemetryFormatter.compactTokenLabel(1_250_000), "1.2M tok")
        XCTAssertEqual(WaveTelemetryFormatter.compactTokenLabel(6_026_700_000), "6.0B tok")

        XCTAssertNil(WaveTelemetryFormatter.compactCostLabel(nil))
        XCTAssertNil(WaveTelemetryFormatter.compactCostLabel(0.004))
        XCTAssertNil(WaveTelemetryFormatter.compactCostLabel(0.04))
        XCTAssertEqual(WaveTelemetryFormatter.compactCostLabel(0.38), "~$0.4")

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
        XCTAssertEqual(WaveTelemetryFormatter.compactSummary(costTelemetry), "42.5K tok · ~$0.4")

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
            "1.2M tok · ~$2.4 · CTX 82%"
        )
        let tooltip = WaveTelemetryFormatter.tooltipText(highCtxTelemetry)
        XCTAssertTrue(tooltip.contains("1.1M tok"))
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

        let workspace = WorkspaceSummary(
            id: "ws-rollover-copy",
            projectName: "Vigil",
            cwd: "/Users/dev/work/agentBuild",
            headline: "重构遥测"
        )
        let cleanHandoff = CrossAgentHandoffBuilder.buildCleanRolloverHandoff(
            wave: wave,
            workspace: workspace
        )

        XCTAssertTrue(cleanHandoff.contains("# 净身换窗交接包 · Vigil (`/Users/dev/work/agentBuild`)"))
        XCTAssertTrue(cleanHandoff.contains("## 换窗原因（已体检）"))
        XCTAssertTrue(cleanHandoff.contains("## 刚完成的已验证进展"))
        XCTAssertTrue(cleanHandoff.contains("42.5K tok · ~$0.4 · CTX 78% · 上下文水位 156K/200K (78%)"))
        XCTAssertTrue(cleanHandoff.contains("`macos/Sources/AgentPulseNotch/Models/ProtocolModels.swift` (+48/-2)"))
        XCTAssertTrue(cleanHandoff.contains("UI 视图尚未补跑单测"))
        XCTAssertTrue(cleanHandoff.contains("运行 swift test --package-path macos"))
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
            externalTask: nil,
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

    // MARK: - 8. AgentSessionLocator & Session Context Handoff

    private func createFile(at url: URL, contents: String = "{}\n", modifiedAt: Date? = nil) throws {
        try FileManager.default.createDirectory(
            at: url.deletingLastPathComponent(),
            withIntermediateDirectories: true
        )
        try Data(contents.utf8).write(to: url)
        if let modifiedAt {
            try FileManager.default.setAttributes(
                [.modificationDate: modifiedAt],
                ofItemAtPath: url.path
            )
        }
    }

    func testAgentSessionLocatorResolvesAllSevenAgentsWithFallbacks() throws {
        let home = try makeTempDir(prefix: "vigil-home")
        let projectCwd = "/Users/dev/work/agentBuild"

        // 1. Antigravity: brain/<id>/.system_generated/logs/transcript.jsonl + artifactDirectoryPath
        let agyId = "agy-uuid-001"
        let agyBrainDir = home.appendingPathComponent(".gemini/antigravity/brain/\(agyId)", isDirectory: true)
        let agyTranscript = agyBrainDir.appendingPathComponent(".system_generated/logs/transcript.jsonl")
        try createFile(at: agyTranscript)
        let agyResolved = try XCTUnwrap(AgentSessionLocator.resolve(
            agentType: "antigravity",
            sessionId: agyId,
            cwd: projectCwd,
            homeDirectory: home.path,
            environment: [:]
        ))
        XCTAssertEqual(agyResolved.displayName, "Antigravity")
        XCTAssertEqual(agyResolved.sessionFilePath, agyTranscript.standardizedFileURL.path)
        XCTAssertEqual(agyResolved.artifactDirectoryPath, agyBrainDir.standardizedFileURL.path)
        XCTAssertTrue(agyResolved.isFileVerifiedOnDisk)
        XCTAssertEqual(agyResolved.source, .diskLocated)

        // 2. Claude Code: direct encoded cwd, moved cross-folder fallback, AND subagent <parent>:<stem>
        let claudeDirectId = "claude-direct-1"
        let claudeDirectFile = home.appendingPathComponent(".claude/projects/-Users-dev-work-agentBuild/\(claudeDirectId).jsonl")
        try createFile(at: claudeDirectFile)
        let claudeDirect = try XCTUnwrap(AgentSessionLocator.resolve(
            agentType: "claude-code",
            sessionId: claudeDirectId,
            cwd: projectCwd,
            homeDirectory: home.path,
            environment: [:]
        ))
        XCTAssertEqual(claudeDirect.sessionFilePath, claudeDirectFile.standardizedFileURL.path)
        XCTAssertEqual(claudeDirect.source, .diskLocated)

        let claudeMovedId = "claude-moved-2"
        let claudeMovedOld = home.appendingPathComponent(".claude/projects/-Users-dev-old-dir/\(claudeMovedId).jsonl")
        let claudeMovedNew = home.appendingPathComponent(".claude/projects/-Users-dev-renamed-dir/\(claudeMovedId).jsonl")
        try createFile(at: claudeMovedOld, modifiedAt: Date(timeIntervalSince1970: 1_000))
        try createFile(at: claudeMovedNew, modifiedAt: Date(timeIntervalSince1970: 2_000))
        let claudeMoved = try XCTUnwrap(AgentSessionLocator.resolve(
            agentType: "claude",
            sessionId: claudeMovedId,
            cwd: projectCwd,
            homeDirectory: home.path,
            environment: [:]
        ))
        XCTAssertEqual(claudeMoved.displayName, "Claude Code")
        XCTAssertEqual(claudeMoved.sessionFilePath, claudeMovedNew.standardizedFileURL.path)

        let claudeSubId = "parent-uuid-9:agent-a1b2"
        let claudeSubFile = home.appendingPathComponent(".claude/projects/-Users-dev-work-agentBuild/parent-uuid-9/subagents/agent-a1b2.jsonl")
        try createFile(at: claudeSubFile)
        let claudeSub = try XCTUnwrap(AgentSessionLocator.resolve(
            agentType: "claude-code",
            sessionId: claudeSubId,
            cwd: projectCwd,
            homeDirectory: home.path,
            environment: [:]
        ))
        XCTAssertEqual(claudeSub.sessionFilePath, claudeSubFile.standardizedFileURL.path)

        // 3. Codex: sessions/YYYY/MM/DD/rollout-*-<id>.jsonl + archived_sessions fallback
        let codexLiveId = "019d5616-codex-live"
        let codexLiveFile = home.appendingPathComponent(".codex/sessions/2026/12/08/rollout-2026-12-08T10-00-00-\(codexLiveId).jsonl")
        try createFile(at: codexLiveFile)
        let codexLive = try XCTUnwrap(AgentSessionLocator.resolve(
            agentType: "codex",
            sessionId: codexLiveId,
            cwd: projectCwd,
            homeDirectory: home.path,
            environment: [:]
        ))
        XCTAssertEqual(codexLive.displayName, "Codex")
        XCTAssertEqual(codexLive.sessionFilePath, codexLiveFile.standardizedFileURL.path)

        let codexArchivedId = "019d5616-codex-archived"
        let codexArchivedFile = home.appendingPathComponent(".codex/archived_sessions/rollout-2026-11-01T09-00-00-\(codexArchivedId).jsonl")
        try createFile(at: codexArchivedFile)
        let codexArchived = try XCTUnwrap(AgentSessionLocator.resolve(
            agentType: "codex",
            sessionId: codexArchivedId,
            cwd: projectCwd,
            homeDirectory: home.path,
            environment: [:]
        ))
        XCTAssertEqual(codexArchived.sessionFilePath, codexArchivedFile.standardizedFileURL.path)

        // 4. Pi & Multica: direct encoded cwd, different cwd fallback, AND multica cross-root fallback
        let piDirectId = "pi-direct-1"
        let piDirectFile = home.appendingPathComponent(".pi/agent/sessions/--Users-dev-work-agentBuild--/2026-12-08T01-00-00Z_\(piDirectId).jsonl")
        try createFile(at: piDirectFile)
        let piDirect = try XCTUnwrap(AgentSessionLocator.resolve(
            agentType: "pi",
            sessionId: piDirectId,
            cwd: projectCwd,
            homeDirectory: home.path,
            environment: [:]
        ))
        XCTAssertEqual(piDirect.displayName, "Pi")
        XCTAssertEqual(piDirect.sessionFilePath, piDirectFile.standardizedFileURL.path)

        let piMovedId = "pi-moved-2"
        let piMovedFile = home.appendingPathComponent(".pi/agent/sessions/--Users-dev-other-repo--/2026-12-08T02-00-00Z_\(piMovedId).jsonl")
        try createFile(at: piMovedFile)
        let piMoved = try XCTUnwrap(AgentSessionLocator.resolve(
            agentType: "pi",
            sessionId: piMovedId,
            cwd: projectCwd,
            homeDirectory: home.path,
            environment: [:]
        ))
        XCTAssertEqual(piMoved.sessionFilePath, piMovedFile.standardizedFileURL.path)

        let multicaId = "multica-cross-3"
        let multicaFile = home.appendingPathComponent(".multica/pi-sessions/--Users-dev-work-agentBuild--/2026-12-08T03-00-00Z_\(multicaId).jsonl")
        try createFile(at: multicaFile)
        let piViaMultica = try XCTUnwrap(AgentSessionLocator.resolve(
            agentType: "pi",
            sessionId: multicaId,
            cwd: projectCwd,
            homeDirectory: home.path,
            environment: [:]
        ))
        XCTAssertEqual(piViaMultica.sessionFilePath, multicaFile.standardizedFileURL.path)

        let multicaExplicit = try XCTUnwrap(AgentSessionLocator.resolve(
            agentType: "multica",
            sessionId: multicaId,
            cwd: projectCwd,
            homeDirectory: home.path,
            environment: [:]
        ))
        XCTAssertEqual(multicaExplicit.displayName, "Multica (Pi)")
        XCTAssertEqual(multicaExplicit.sessionFilePath, multicaFile.standardizedFileURL.path)

        // 5. WorkBuddy: sanitized cwd + cross-folder fallback, ignoring .file-rollback.ndjson
        let wbId = "wb-sess-1"
        let wbRollback = home.appendingPathComponent(".workbuddy/projects/Users-dev-work-agentBuild/\(wbId).file-rollback.ndjson")
        let wbSessionFile = home.appendingPathComponent(".workbuddy/projects/Users-dev-work-agentBuild/\(wbId).jsonl")
        try createFile(at: wbRollback)
        try createFile(at: wbSessionFile)
        let wbDirect = try XCTUnwrap(AgentSessionLocator.resolve(
            agentType: "workbuddy",
            sessionId: wbId,
            cwd: projectCwd,
            homeDirectory: home.path,
            environment: [:]
        ))
        XCTAssertEqual(wbDirect.displayName, "WorkBuddy")
        XCTAssertEqual(wbDirect.sessionFilePath, wbSessionFile.standardizedFileURL.path)

        let wbCrossId = "wb-moved-2"
        let wbCrossFile = home.appendingPathComponent(".workbuddy/projects/Users-dev-other-project/\(wbCrossId).jsonl")
        try createFile(at: wbCrossFile)
        let wbCross = try XCTUnwrap(AgentSessionLocator.resolve(
            agentType: "codebuddy",
            sessionId: wbCrossId,
            cwd: projectCwd,
            homeDirectory: home.path,
            environment: [:]
        ))
        XCTAssertEqual(wbCross.sessionFilePath, wbCrossFile.standardizedFileURL.path)

        // 6. Copilot: session-state/<id>/events.jsonl
        let copilotId = "copilot-uuid-1"
        let copilotEvents = home.appendingPathComponent(".copilot/session-state/\(copilotId)/events.jsonl")
        try createFile(at: copilotEvents)
        let copilotResolved = try XCTUnwrap(AgentSessionLocator.resolve(
            agentType: "copilot",
            sessionId: copilotId,
            cwd: projectCwd,
            homeDirectory: home.path,
            environment: [:]
        ))
        XCTAssertEqual(copilotResolved.displayName, "GitHub Copilot")
        XCTAssertEqual(copilotResolved.sessionFilePath, copilotEvents.standardizedFileURL.path)

        // 7. DSH: sessions/<ws>/<id>/session.jsonl and .jsonl.zstd
        let dshId = "dsh-uuid-1"
        let dshJsonl = home.appendingPathComponent(".dsh/sessions/ws-alpha/\(dshId)/session-01.jsonl")
        let dshZstd = home.appendingPathComponent(".dsh/sessions/ws-alpha/\(dshId)/session-01.jsonl.zstd")
        let equalDate = Date(timeIntervalSince1970: 5_000)
        try createFile(at: dshZstd, modifiedAt: equalDate)
        try createFile(at: dshJsonl, modifiedAt: equalDate)
        let dshResolved = try XCTUnwrap(AgentSessionLocator.resolve(
            agentType: "dsh",
            sessionId: dshId,
            cwd: projectCwd,
            homeDirectory: home.path,
            environment: [:]
        ))
        XCTAssertEqual(dshResolved.displayName, "DeepSeek Harness")
        XCTAssertEqual(dshResolved.sessionFilePath, dshJsonl.standardizedFileURL.path)

        let dshZstdOnlyId = "dsh-zstd-2"
        let dshZstdOnly = home.appendingPathComponent(".dsh/sessions/ws-beta/\(dshZstdOnlyId)/session.jsonl.zstd")
        try createFile(at: dshZstdOnly)
        let dshZstdResolved = try XCTUnwrap(AgentSessionLocator.resolve(
            agentType: "deepseek-harness",
            sessionId: dshZstdOnlyId,
            cwd: projectCwd,
            homeDirectory: home.path,
            environment: [:]
        ))
        XCTAssertEqual(dshZstdResolved.sessionFilePath, dshZstdOnly.standardizedFileURL.path)
    }

    func testAgentSessionLocatorStaleDaemonPathFallsBackAndRejectsUnsafeInputs() throws {
        let home = try makeTempDir(prefix: "vigil-stale")
        let codexId = "019d9999-stale-recovery"
        let realArchived = home.appendingPathComponent(".codex/archived_sessions/rollout-2026-12-08T00-00-00-\(codexId).jsonl")
        try createFile(at: realArchived)

        let staleDaemonPath = home.appendingPathComponent(".codex/sessions/2026/12/08/rollout-missing-\(codexId).jsonl").path
        let recovered = try XCTUnwrap(AgentSessionLocator.resolve(
            agentType: "codex",
            sessionId: codexId,
            cwd: "/Users/dev/work/agentBuild",
            daemonSourcePath: staleDaemonPath,
            homeDirectory: home.path,
            environment: [:]
        ))
        XCTAssertEqual(recovered.source, .diskLocated)
        XCTAssertTrue(recovered.isFileVerifiedOnDisk)
        XCTAssertEqual(recovered.sessionFilePath, realArchived.standardizedFileURL.path)

        // Unsafe / placeholder inputs must be rejected safely
        XCTAssertNil(AgentSessionLocator.normalizedSessionId("../evil"))
        XCTAssertNil(AgentSessionLocator.normalizedSessionId("foo\\bar"))
        XCTAssertNil(AgentSessionLocator.normalizedSessionId("unknown-pi-session"))
        XCTAssertNil(AgentSessionLocator.normalizedSessionId("UNKNOWN-codex-SESSION"))
        XCTAssertNil(AgentSessionLocator.normalizedSourcePath("<memory>"))
        XCTAssertNil(AgentSessionLocator.normalizedSourcePath("../evil"))
        XCTAssertNil(AgentSessionLocator.normalizedSourcePath("/Users/dev/../evil/session.jsonl"))
        XCTAssertNil(AgentSessionLocator.resolve(
            agentType: "pi",
            sessionId: "unknown-pi-session",
            cwd: "/Users/dev/work/agentBuild",
            daemonSourcePath: "<memory>",
            fallbackInspectPath: "../evil",
            homeDirectory: home.path,
            environment: [:]
        ))
    }

    func testCrossAgentHandoffBuildAndStopLossIncludeSessionPathsAndParallelChildren() throws {
        let home = try makeTempDir(prefix: "vigil-handoff-bundle")
        let cwd = "/Users/dev/work/agentBuild"

        let primaryId = "agy-main-001"
        let primaryBrain = home.appendingPathComponent(".gemini/antigravity/brain/\(primaryId)", isDirectory: true)
        let primaryTranscript = primaryBrain.appendingPathComponent(".system_generated/logs/transcript.jsonl")
        try createFile(at: primaryTranscript)

        let child1Id = "pi-worker-1"
        let child1File = home.appendingPathComponent(".pi/agent/sessions/--Users-dev-work-agentBuild--/2026-12-08T01-00-00Z_\(child1Id).jsonl")
        try createFile(at: child1File)

        let child2Id = "codex-worker-2"
        let child2File = home.appendingPathComponent(".codex/sessions/2026/12/08/rollout-2026-12-08T01-00-00-\(child2Id).jsonl")
        try createFile(at: child2File)

        let workers = [
            WaveWorkerSummary(
                sessionId: primaryId,
                agentType: "antigravity",
                role: "orchestrator",
                roleTitle: "主控",
                promptSnippet: "拆解任务",
                liveState: .idle,
                isRunning: false,
                health: .healthy,
                evidenceLevel: .verifiedPass,
                turnId: "t0",
                representativeEpisodeId: nil,
                stageTitle: nil,
                whatChanged: nil,
                decisionNote: nil,
                cacheHit: nil,
                startedAt: 1_759_260_000_000,
                endedAt: 1_759_260_010_000,
                actionCount: 2,
                mutationCount: 0,
                verifyPassCount: 0,
                verifyFailCount: 0,
                microSteps: [],
                touchedFiles: [],
                inspectedFiles: [],
                steeringGuidance: nil,
                externalTask: nil
            ),
            WaveWorkerSummary(
                sessionId: child1Id,
                agentType: "pi",
                role: "worker",
                roleTitle: "Protocol 模型",
                promptSnippet: "补齐字段",
                liveState: .idle,
                isRunning: false,
                health: .healthy,
                evidenceLevel: .verifiedPass,
                turnId: "t1",
                representativeEpisodeId: nil,
                stageTitle: nil,
                whatChanged: nil,
                decisionNote: nil,
                cacheHit: nil,
                startedAt: 1_759_260_001_000,
                endedAt: 1_759_260_020_000,
                actionCount: 4,
                mutationCount: 1,
                verifyPassCount: 1,
                verifyFailCount: 0,
                microSteps: [],
                touchedFiles: ["macos/Sources/AgentPulseNotch/Models/ProtocolModels.swift"],
                inspectedFiles: [],
                steeringGuidance: nil,
                externalTask: nil
            ),
            WaveWorkerSummary(
                sessionId: child2Id,
                agentType: "codex",
                role: "worker",
                roleTitle: "定位引擎",
                promptSnippet: "实现定位",
                liveState: .idle,
                isRunning: false,
                health: .healthy,
                evidenceLevel: .verifiedPass,
                turnId: "t2",
                representativeEpisodeId: nil,
                stageTitle: nil,
                whatChanged: nil,
                decisionNote: nil,
                cacheHit: nil,
                startedAt: 1_759_260_002_000,
                endedAt: 1_759_260_025_000,
                actionCount: 5,
                mutationCount: 1,
                verifyPassCount: 1,
                verifyFailCount: 0,
                microSteps: [],
                touchedFiles: ["macos/Sources/AgentPulseNotch/State/AgentSessionLocator.swift"],
                inspectedFiles: [],
                steeringGuidance: nil,
                externalTask: nil
            ),
        ]

        let wave = WorkWave(
            id: "wave-parallel",
            mode: .parallelWave,
            title: "补齐会话路径定位与交接包上下文",
            summary: "已完成",
            decisionNote: nil,
            userPrompt: "补齐来源会话定位",
            agentTypes: ["antigravity", "pi", "codex"],
            orchestratorAgentType: "antigravity",
            startedAt: 1_759_260_000_000,
            endedAt: 1_759_260_030_000,
            isRunning: false,
            runningWorkerCount: 0,
            totalWorkerCount: 3,
            health: .healthy,
            evidenceLevel: .verifiedPass,
            actionCount: 11,
            mutationCount: 2,
            verifyPassCount: 2,
            verifyFailCount: 0,
            touchedFiles: [],
            inspectedFiles: [],
            primarySessionId: primaryId,
            primaryTurnId: "t0",
            turnNumber: 1,
            dominantPhase: .verifying,
            microSteps: [],
            cacheHit: nil,
            workers: workers,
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
            hasAiNarrative: false,
            liveTelemetry: WaveLiveTelemetry(
                inputTokens: 20_000,
                outputTokens: 2_000,
                totalTokens: 22_000,
                llmCalls: 4,
                estimatedCostUsd: 0.15,
                latestContextTokens: 140_000,
                contextWindowTokens: 200_000,
                contextFillRatio: 0.70,
                model: "gemini-2.5-pro",
                budgetAlert: WaveBudgetAlert(severity: "amber", reason: "上下文较高", suggestion: "建议止损交接")
            )
        )
        let workspace = WorkspaceSummary(id: "ws-1", projectName: "Vigil", cwd: cwd, headline: "会话定位")

        let built = CrossAgentHandoffBuilder.build(
            wave: wave,
            workspace: workspace,
            sessions: [],
            probeDisk: true,
            homeDirectory: home.path,
            environment: [:]
        )
        XCTAssertTrue(built.contains("- **来源会话**：Antigravity · Session ID `\(primaryId)`"))
        XCTAssertTrue(built.contains("- **会话路径**：`\(primaryTranscript.standardizedFileURL.path)`"))
        XCTAssertTrue(built.contains("- **会话产物目录**：`\(primaryBrain.standardizedFileURL.path)`"))
        XCTAssertTrue(built.contains("- **原项目目录**：`\(cwd)`（若当前不在该目录，下文相对路径均以此目录为基准；如需完整历史可直接读取上述会话路径）"))
        XCTAssertTrue(built.contains("- **关联子会话（2 个）**："))
        XCTAssertTrue(built.contains("Protocol 模型（Pi） · `\(child1Id)` · `\(child1File.standardizedFileURL.path)`"))
        XCTAssertTrue(built.contains("定位引擎（Codex） · `\(child2Id)` · `\(child2File.standardizedFileURL.path)`"))

        let cleanHandoffWithPaths = CrossAgentHandoffBuilder.buildCleanRolloverHandoff(
            wave: wave,
            workspace: workspace,
            sessions: [],
            probeDisk: true,
            homeDirectory: home.path,
            environment: [:]
        )
        XCTAssertTrue(cleanHandoffWithPaths.contains("- **来源会话**：Antigravity · Session ID `\(primaryId)`"))
        XCTAssertTrue(cleanHandoffWithPaths.contains("- **会话路径**：`\(primaryTranscript.standardizedFileURL.path)`"))
        XCTAssertTrue(cleanHandoffWithPaths.contains("- **关联子会话（2 个）**："))
    }

    func testWorkWaveAndWorkerTolerantlyDecodeSourcePaths() throws {
        let withPathsJSON = """
        {
          "id": "wave-src-1",
          "mode": "parallel_wave",
          "title": "透传路径",
          "summary": "done",
          "userPrompt": "go",
          "agentTypes": ["antigravity", "pi"],
          "primarySessionId": "agy-1",
          "primarySourcePath": "/Users/dev/.gemini/antigravity/brain/agy-1/.system_generated/logs/transcript.jsonl",
          "workers": [
            {
              "sessionId": "pi-1",
              "agentType": "pi",
              "role": "worker",
              "roleTitle": "实现者",
              "promptSnippet": "edit",
              "liveState": "idle",
              "isRunning": false,
              "health": "healthy",
              "evidenceLevel": "verified_pass",
              "startedAt": 1000,
              "actionCount": 1,
              "mutationCount": 1,
              "verifyPassCount": 1,
              "verifyFailCount": 0,
              "microSteps": [],
              "touchedFiles": [],
              "inspectedFiles": [],
              "sourcePath": "/Users/dev/.pi/agent/sessions/pi-1.jsonl"
            }
          ]
        }
        """
        let decodedWithPaths = try JSONDecoder().decode(WorkWave.self, from: Data(withPathsJSON.utf8))
        XCTAssertEqual(
            decodedWithPaths.primarySourcePath,
            "/Users/dev/.gemini/antigravity/brain/agy-1/.system_generated/logs/transcript.jsonl"
        )
        XCTAssertEqual(decodedWithPaths.workers.first?.sourcePath, "/Users/dev/.pi/agent/sessions/pi-1.jsonl")

        let legacyJSON = """
        {
          "id": "wave-legacy",
          "mode": "single_turn",
          "title": "旧版报文",
          "summary": "done",
          "userPrompt": "go",
          "agentTypes": ["pi"],
          "primarySessionId": "pi-legacy",
          "workers": [
            {
              "sessionId": "pi-legacy",
              "agentType": "pi",
              "roleTitle": "Worker",
              "promptSnippet": "edit",
              "liveState": "idle",
              "isRunning": false,
              "health": "healthy",
              "evidenceLevel": "verified_pass",
              "startedAt": 1000,
              "actionCount": 1,
              "mutationCount": 0,
              "verifyPassCount": 0,
              "verifyFailCount": 0,
              "microSteps": [],
              "touchedFiles": [],
              "inspectedFiles": []
            }
          ]
        }
        """
        let decodedLegacy = try JSONDecoder().decode(WorkWave.self, from: Data(legacyJSON.utf8))
        XCTAssertNil(decodedLegacy.primarySourcePath)
        XCTAssertNil(decodedLegacy.workers.first?.sourcePath)
    }

    // MARK: - 9. Subrepo & Wave Repo Committed Diff Fallback

    private func runGitSyncWithDate(in dir: URL, _ args: [String], isoDate: String) throws {
        let proc = Process()
        proc.executableURL = URL(fileURLWithPath: "/usr/bin/git")
        proc.arguments = ["-C", dir.path] + args
        var env = ProcessInfo.processInfo.environment
        env["GIT_OPTIONAL_LOCKS"] = "0"
        env["GIT_AUTHOR_DATE"] = isoDate
        env["GIT_COMMITTER_DATE"] = isoDate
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

    @MainActor
    func testMulticaSubrepoLoadDiffAndWaveRepoFallbackRecoverCommittedChanges() async throws {
        let workdir = try makeTempDir(prefix: "vigil-multica-workdir")
        let subrepo = workdir.appendingPathComponent("train-server", isDirectory: true)
        try FileManager.default.createDirectory(at: subrepo, withIntermediateDirectories: true)

        try runGitSync(in: subrepo, ["init"])
        try runGitSync(in: subrepo, ["config", "user.email", "vigil@example.com"])
        try runGitSync(in: subrepo, ["config", "user.name", "Vigil Test"])

        let pomURL = subrepo.appendingPathComponent("pom.xml")
        try "<project><version>1.0.0</version></project>\n".write(to: pomURL, atomically: true, encoding: .utf8)
        try runGitSyncWithDate(in: subrepo, ["add", "pom.xml"], isoDate: "2020-01-01T00:00:00Z")
        try runGitSyncWithDate(in: subrepo, ["commit", "-m", "chore: init pom"], isoDate: "2020-01-01T00:00:00Z")

        let waveStartedAt = Date().timeIntervalSince1970 * 1000.0
        try "<project><version>1.0.1</version><artifactId>train-server</artifactId></project>\n".write(
            to: pomURL,
            atomically: true,
            encoding: .utf8
        )
        try runGitSync(in: subrepo, ["add", "pom.xml"])
        try runGitSync(in: subrepo, ["commit", "-m", "fix: bump train-server version"])

        // 1) FileDiffReader.loadDiff 对 workdir/train-server/pom.xml 应探测到子仓库并展示已提交 diff
        let filePreview = await FileDiffReader.loadDiff(
            cwd: workdir.path,
            filePath: "train-server/pom.xml",
            committedAfterEpochMs: waveStartedAt
        )
        XCTAssertNil(filePreview.emptyReason)
        XCTAssertEqual(filePreview.relativePath, "train-server/pom.xml")
        XCTAssertEqual(filePreview.addedCount, 1)
        XCTAssertEqual(filePreview.removedCount, 1)
        XCTAssertEqual(filePreview.lines.first?.kind, .meta)
        XCTAssertTrue(filePreview.lines.first?.text.contains("fix: bump train-server version") == true)
        XCTAssertTrue(filePreview.lines.contains(where: { $0.kind == .added && $0.text.contains("1.0.1") }))

        // 2) 当 codeChanges 只有已被删掉的非 Git 临时文件 reply.md 时，loadWaveRepoDiffFallback 兜底拉出子仓库已提交改动
        let fallbackRaw = await FileDiffReader.loadWaveRepoDiffFallback(
            workspaceCwd: workdir.path,
            targetRepo: "train-server",
            committedAfterEpochMs: waveStartedAt
        )
        let fallback = try XCTUnwrap(fallbackRaw)
        XCTAssertEqual(fallback.repoRoot, subrepo.resolvingSymlinksInPath().path)
        XCTAssertEqual(fallback.scopeLabel, "本轮已提交改动")
        XCTAssertTrue(fallback.commitSummary?.contains("fix: bump train-server version") == true)
        XCTAssertEqual(fallback.files.count, 1)
        let fallbackItem = try XCTUnwrap(fallback.files.first)
        XCTAssertEqual(fallbackItem.relativePath, "train-server/pom.xml")
        XCTAssertEqual(fallbackItem.statusCode, "M")
        XCTAssertEqual(fallbackItem.addedCount, 1)
        XCTAssertEqual(fallbackItem.removedCount, 1)
        XCTAssertEqual(
            fallback.fullPathsByDisplayPath["train-server/pom.xml"],
            pomURL.resolvingSymlinksInPath().path
        )

        // 3) 端到端验证 ApprovalDiffReviewWindowController.showWaveDiff 在 deleted reply.md 场景下不再全空
        let suiteName = "DeliveryHandoffEngineTests.subrepoWindow.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suiteName)!
        defaults.removePersistentDomain(forName: suiteName)
        addTeardownBlock {
            defaults.removePersistentDomain(forName: suiteName)
        }
        let socketPath = "/tmp/agent-pulse-subrepo-\(UUID().uuidString).sock"
        let store = PulseStore(
            socketPath: socketPath,
            client: PulseSocketClient(socketPath: socketPath),
            userDefaults: defaults
        )
        let controller = ApprovalDiffReviewWindowController.shared
        addTeardownBlock {
            Task { @MainActor in
                controller.close()
            }
        }
        controller.showWaveDiff(
            title: "TRA-1847 子仓库提交回退",
            agentType: "pi",
            workspaceCwd: workdir.path,
            changes: [FileChangeSummary(path: "reply.md", addedLines: 5, removedLines: 0)],
            initialSelectedPath: "reply.md",
            waveStartedAt: waveStartedAt,
            targetRepo: "train-server",
            store: store
        )

        for _ in 0..<250 {
            if !controller.session.isLoading && controller.session.snapshot != nil {
                break
            }
            try await Task.sleep(nanoseconds: 20_000_000)
        }

        let snapshot = try XCTUnwrap(controller.session.snapshot)
        XCTAssertEqual(snapshot.scopeLabel, "本轮已提交改动")
        XCTAssertTrue(snapshot.commitSummary?.contains("fix: bump train-server version") == true)
        XCTAssertEqual(snapshot.files.map(\.relativePath), ["train-server/pom.xml"])
        XCTAssertEqual(controller.session.selectedFilePath, "train-server/pom.xml")
        XCTAssertEqual(
            controller.session.originalPathByDisplayPath["train-server/pom.xml"],
            pomURL.resolvingSymlinksInPath().path
        )
        controller.close()
    }

    func testSingleRepoMultiCommitWaveFallbackMergesCommitRangeDiff() async throws {
        let repoDir = try makeTempDir(prefix: "vigil-multicommit-fallback")
        try runGitSync(in: repoDir, ["init"])
        try runGitSync(in: repoDir, ["config", "user.email", "vigil@example.com"])
        try runGitSync(in: repoDir, ["config", "user.name", "Vigil Test"])

        let fileA = repoDir.appendingPathComponent("ServiceA.swift")
        let fileB = repoDir.appendingPathComponent("ServiceB.swift")
        let fileC = repoDir.appendingPathComponent("LegacyC.swift")
        try "let a = 1\n".write(to: fileA, atomically: true, encoding: .utf8)
        try "let c = 1\n".write(to: fileC, atomically: true, encoding: .utf8)
        try runGitSyncWithDate(in: repoDir, ["add", "."], isoDate: "2020-01-01T00:00:00Z")
        try runGitSyncWithDate(in: repoDir, ["commit", "-m", "chore: baseline"], isoDate: "2020-01-01T00:00:00Z")

        let waveStartedAt = Date().timeIntervalSince1970 * 1000.0

        // 第 1 次波次提交：改 ServiceA + 新增 ServiceB
        try "let a = 2\nlet aExtra = true\n".write(to: fileA, atomically: true, encoding: .utf8)
        try "struct ServiceB {\n    let ok = true\n}\n".write(to: fileB, atomically: true, encoding: .utf8)
        try runGitSync(in: repoDir, ["add", "ServiceA.swift", "ServiceB.swift"])
        try runGitSync(in: repoDir, ["commit", "-m", "feat: wave step 1"])

        // 第 2 次波次提交：再改 ServiceA + 删除 LegacyC
        try "let a = 3\nlet aExtra = true\nlet aFinal = 99\n".write(to: fileA, atomically: true, encoding: .utf8)
        try runGitSync(in: repoDir, ["rm", "LegacyC.swift"])
        try runGitSync(in: repoDir, ["add", "ServiceA.swift"])
        try runGitSync(in: repoDir, ["commit", "-m", "feat: wave step 2"])

        let fallbackRaw = await FileDiffReader.loadWaveRepoDiffFallback(
            workspaceCwd: repoDir.path,
            committedAfterEpochMs: waveStartedAt
        )
        let fallback = try XCTUnwrap(fallbackRaw)
        XCTAssertEqual(fallback.repoRoot, repoDir.resolvingSymlinksInPath().path)
        XCTAssertEqual(fallback.scopeLabel, "本轮已提交改动")
        XCTAssertTrue(fallback.commitSummary?.hasPrefix("本轮 2 次提交 · 最新 ") == true)
        XCTAssertTrue(fallback.commitSummary?.contains("feat: wave step 2") == true)

        let byPath = Dictionary(uniqueKeysWithValues: fallback.files.map { ($0.relativePath, $0) })
        XCTAssertEqual(Set(byPath.keys), ["LegacyC.swift", "ServiceA.swift", "ServiceB.swift"])
        XCTAssertEqual(byPath["ServiceA.swift"]?.statusCode, "M")
        XCTAssertEqual(byPath["ServiceB.swift"]?.statusCode, "A")
        XCTAssertEqual(byPath["LegacyC.swift"]?.statusCode, "D")
        XCTAssertEqual(byPath["ServiceA.swift"]?.addedCount, 3)
        XCTAssertEqual(byPath["ServiceA.swift"]?.removedCount, 1)
        XCTAssertTrue(
            byPath["ServiceA.swift"]?.preview.lines.contains(where: { $0.kind == .added && $0.text == "+let a = 3" }) == true
        )
        XCTAssertTrue(
            byPath["ServiceA.swift"]?.preview.lines.contains(where: { $0.kind == .added && $0.text == "+let aFinal = 99" }) == true
        )

        // 单文件 loadDiff 对同一波次内多次修改的 ServiceA.swift 也应展示完整合并范围
        let singleFilePreview = await FileDiffReader.loadDiff(
            cwd: repoDir.path,
            filePath: "ServiceA.swift",
            committedAfterEpochMs: waveStartedAt
        )
        XCTAssertNil(singleFilePreview.emptyReason)
        XCTAssertEqual(singleFilePreview.addedCount, 3)
        XCTAssertEqual(singleFilePreview.removedCount, 1)
        XCTAssertTrue(singleFilePreview.lines.first?.text.contains("本轮 2 次提交") == true)
    }
}
