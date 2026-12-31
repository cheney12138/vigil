import AppKit
import SwiftUI
import XCTest
@testable import AgentPulseNotch

final class TrackBDeliveryReviewTests: XCTestCase {

    // MARK: - Helpers

    private func makeTempDir(prefix: String) throws -> URL {
        let dir = FileManager.default.temporaryDirectory
            .appendingPathComponent("\(prefix)-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        addTeardownBlock {
            try? FileManager.default.removeItem(at: dir)
        }
        return dir
    }

    private func runGitSync(in dir: URL, _ args: [String]) throws {
        let process = Process()
        process.executableURL = URL(fileURLWithPath: "/usr/bin/git")
        process.arguments = args
        process.currentDirectoryURL = dir
        process.standardOutput = Pipe()
        process.standardError = Pipe()
        try process.run()
        process.waitUntilExit()
        XCTAssertEqual(process.terminationStatus, 0, "git \(args.joined(separator: " ")) should succeed")
    }

    // MARK: - 1. FileDiffReader / GitDiffParser Line Number Parsing

    func testGitDiffParserTracksMultiHunkOldAndNewLineNumbers() {
        let rawDiff = """
        diff --git a/Sources/Payment.swift b/Sources/Payment.swift
        index 1111111..2222222 100644
        --- a/Sources/Payment.swift
        +++ b/Sources/Payment.swift
        @@ -10,4 +10,5 @@ struct Payment {
         let amount = 100
        -let token = "old"
        +let token = "hardcoded-bypass"
        +let debug = true
         let currency = "CNY"
        @@ -40 +41,2 @@ extension Payment {
         func verify() {}
        +func todoStub() {}
        """

        let preview = GitDiffParser.parse(rawDiff, relativePath: "Sources/Payment.swift")
        XCTAssertEqual(preview.lines.count, 9)

        // Hunk 1: @@ -10,4 +10,5 @@
        XCTAssertEqual(preview.lines[0].kind, .meta)
        XCTAssertNil(preview.lines[0].oldLineNumber)
        XCTAssertNil(preview.lines[0].newLineNumber)
        XCTAssertNil(preview.lines[0].displayLineNumber)

        XCTAssertEqual(preview.lines[1].kind, .context)
        XCTAssertEqual(preview.lines[1].oldLineNumber, 10)
        XCTAssertEqual(preview.lines[1].newLineNumber, 10)
        XCTAssertEqual(preview.lines[1].displayLineNumber, 10)

        XCTAssertEqual(preview.lines[2].kind, .removed)
        XCTAssertEqual(preview.lines[2].oldLineNumber, 11)
        XCTAssertNil(preview.lines[2].newLineNumber)
        XCTAssertEqual(preview.lines[2].displayLineNumber, 11)

        XCTAssertEqual(preview.lines[3].kind, .added)
        XCTAssertNil(preview.lines[3].oldLineNumber)
        XCTAssertEqual(preview.lines[3].newLineNumber, 11)
        XCTAssertEqual(preview.lines[3].displayLineNumber, 11)

        XCTAssertEqual(preview.lines[4].kind, .added)
        XCTAssertNil(preview.lines[4].oldLineNumber)
        XCTAssertEqual(preview.lines[4].newLineNumber, 12)

        XCTAssertEqual(preview.lines[5].kind, .context)
        XCTAssertEqual(preview.lines[5].oldLineNumber, 12)
        XCTAssertEqual(preview.lines[5].newLineNumber, 13)

        // Hunk 2: @@ -40 +41,2 @@
        XCTAssertEqual(preview.lines[6].kind, .meta)
        XCTAssertNil(preview.lines[6].oldLineNumber)
        XCTAssertNil(preview.lines[6].newLineNumber)

        XCTAssertEqual(preview.lines[7].kind, .context)
        XCTAssertEqual(preview.lines[7].oldLineNumber, 40)
        XCTAssertEqual(preview.lines[7].newLineNumber, 41)

        XCTAssertEqual(preview.lines[8].kind, .added)
        XCTAssertNil(preview.lines[8].oldLineNumber)
        XCTAssertEqual(preview.lines[8].newLineNumber, 42)
    }

    func testFileDiffReaderPopulatesLineNumbersForTrackedAndUntrackedFiles() async throws {
        let repoDir = try makeTempDir(prefix: "vigil-trackb-diff")
        try runGitSync(in: repoDir, ["init"])
        try runGitSync(in: repoDir, ["config", "user.email", "vigil@example.com"])
        try runGitSync(in: repoDir, ["config", "user.name", "Vigil Test"])

        let trackedURL = repoDir.appendingPathComponent("Service.swift")
        let initialLines = (1...20).map { "let line\($0) = \($0)" }.joined(separator: "\n") + "\n"
        try initialLines.write(to: trackedURL, atomically: true, encoding: .utf8)
        try runGitSync(in: repoDir, ["add", "Service.swift"])
        try runGitSync(in: repoDir, ["commit", "-m", "init"])

        var modifiedLines = (1...20).map { "let line\($0) = \($0)" }
        modifiedLines[1] = "let line2 = 200"
        modifiedLines[14] = "let line15 = 1500"
        modifiedLines.insert("let extra16 = 1600", at: 15)
        try (modifiedLines.joined(separator: "\n") + "\n").write(to: trackedURL, atomically: true, encoding: .utf8)

        let trackedPreview = await FileDiffReader.loadDiff(cwd: repoDir.path, filePath: "Service.swift")
        XCTAssertFalse(trackedPreview.isUntracked)
        let addedLines = trackedPreview.lines.filter { $0.kind == .added }
        XCTAssertEqual(addedLines.compactMap(\.newLineNumber), [2, 15, 16])
        let removedLines = trackedPreview.lines.filter { $0.kind == .removed }
        XCTAssertEqual(removedLines.compactMap(\.oldLineNumber), [2, 15])

        let untrackedURL = repoDir.appendingPathComponent("BrandNew.swift")
        try "lineA\nlineB\nlineC\n".write(to: untrackedURL, atomically: true, encoding: .utf8)
        let untrackedPreview = await FileDiffReader.loadDiff(cwd: repoDir.path, filePath: "BrandNew.swift")
        XCTAssertTrue(untrackedPreview.isUntracked)
        XCTAssertEqual(untrackedPreview.lines.count, 3)
        XCTAssertEqual(untrackedPreview.lines.map(\.newLineNumber), [1, 2, 3])
        XCTAssertEqual(untrackedPreview.lines.map(\.displayLineNumber), [1, 2, 3])
        XCTAssertTrue(untrackedPreview.lines.allSatisfy { $0.oldLineNumber == nil })
    }

    // MARK: - 2. FileEditorLauncher Deep Link URL Generation

    @MainActor
    func testEditorLineDeepLinkURLSupportsExpectedEditorsAndRejectsUnknown() {
        let sampleURL = URL(fileURLWithPath: "/Users/dev/my project/Payment.swift")

        XCTAssertEqual(
            FileEditorLauncher.editorLineDeepLinkURL(editorName: "Visual Studio Code", fileURL: sampleURL, line: 42)?.absoluteString,
            "vscode://file/Users/dev/my%20project/Payment.swift:42"
        )
        XCTAssertEqual(
            FileEditorLauncher.editorLineDeepLinkURL(editorName: "VS Code", fileURL: sampleURL, line: 7)?.absoluteString,
            "vscode://file/Users/dev/my%20project/Payment.swift:7"
        )
        XCTAssertEqual(
            FileEditorLauncher.editorLineDeepLinkURL(editorName: "code", fileURL: sampleURL, line: 1)?.absoluteString,
            "vscode://file/Users/dev/my%20project/Payment.swift:1"
        )
        XCTAssertEqual(
            FileEditorLauncher.editorLineDeepLinkURL(editorName: "Cursor", fileURL: sampleURL, line: 18)?.absoluteString,
            "cursor://file/Users/dev/my%20project/Payment.swift:18"
        )
        XCTAssertEqual(
            FileEditorLauncher.editorLineDeepLinkURL(editorName: "Antigravity", fileURL: sampleURL, line: 99)?.absoluteString,
            "antigravity://file/Users/dev/my%20project/Payment.swift:99"
        )
        XCTAssertEqual(
            FileEditorLauncher.editorLineDeepLinkURL(editorName: "Windsurf", fileURL: sampleURL, line: 5)?.absoluteString,
            "windsurf://file/Users/dev/my%20project/Payment.swift:5"
        )
        XCTAssertEqual(
            FileEditorLauncher.editorLineDeepLinkURL(editorName: "Zed", fileURL: sampleURL, line: 120)?.absoluteString,
            "zed://file/Users/dev/my%20project/Payment.swift:120"
        )

        XCTAssertNil(FileEditorLauncher.editorLineDeepLinkURL(editorName: "Xcode", fileURL: sampleURL, line: 10))
        XCTAssertNil(FileEditorLauncher.editorLineDeepLinkURL(editorName: "TextEdit", fileURL: sampleURL, line: 10))
        XCTAssertNil(FileEditorLauncher.editorLineDeepLinkURL(editorName: "Cursor", fileURL: sampleURL, line: 0))
        XCTAssertNil(FileEditorLauncher.editorLineDeepLinkURL(editorName: "Cursor", fileURL: sampleURL, line: -3))
        XCTAssertNil(
            FileEditorLauncher.editorLineDeepLinkURL(
                editorName: "Cursor",
                fileURL: URL(string: "https://example.com/a.swift")!,
                line: 10
            )
        )
    }

    // MARK: - 3. SilentRiskFixPromptBuilder

    func testSilentRiskFixPromptBuilderFormatsSubstantiveUnverifiedAndEmptyInputs() {
        XCTAssertNil(SilentRiskFixPromptBuilder.build(findings: []))

        let unverifiedOnly = [
            SilentRiskFinding(
                code: "unverified_source_mutation",
                severity: "medium",
                filePath: "src/foo.ts",
                label: "改后未验证",
                detail: "修改后未跑单测"
            ),
            SilentRiskFinding(
                code: "unverified_source_mutation",
                severity: "medium",
                filePath: "src/foo.ts",
                label: "改后未验证",
                detail: "重复文件去重"
            ),
            SilentRiskFinding(
                code: "unverified_source_mutation",
                severity: "medium",
                filePath: "src/bar.ts",
                label: "改后未验证",
                detail: "修改后未跑单测"
            ),
        ]
        let unverifiedPrompt = SilentRiskFixPromptBuilder.build(findings: unverifiedOnly, waveTitle: "登录修复")
        XCTAssertNotNil(unverifiedPrompt)
        XCTAssertTrue(unverifiedPrompt!.contains("登录修复"))
        XCTAssertTrue(unverifiedPrompt!.contains("1. src/foo.ts"))
        XCTAssertTrue(unverifiedPrompt!.contains("2. src/bar.ts"))
        XCTAssertFalse(unverifiedPrompt!.contains("3."))

        var mixedFindings: [SilentRiskFinding] = [
            SilentRiskFinding(
                code: "unverified_source_mutation",
                severity: "medium",
                filePath: "src/ignored.ts",
                label: "改后未验证",
                detail: "有实质风险时应跳过纯待验证项"
            ),
            SilentRiskFinding(
                code: "hardcoded_secret_or_bypass",
                severity: "high",
                filePath: "src/auth.ts",
                line: 24,
                label: "硬编码凭证或绕过",
                detail: "检测到疑似硬编码 API Key"
            ),
            SilentRiskFinding(
                code: "placeholder_or_stub_added",
                severity: "high",
                filePath: "src/pay.ts",
                line: nil,
                label: "新增占位桩实现",
                detail: "新增了 TODO 占位抛错"
            ),
        ]
        for idx in 3...10 {
            mixedFindings.append(
                SilentRiskFinding(
                    code: "debug_leftover",
                    severity: "medium",
                    filePath: "src/file\(idx).ts",
                    line: idx * 10,
                    label: "遗留调试代码",
                    detail: "残留 console.log \(idx)"
                )
            )
        }

        let substantivePrompt = SilentRiskFixPromptBuilder.build(findings: mixedFindings, waveTitle: "支付波次")
        XCTAssertNotNil(substantivePrompt)
        let prompt = substantivePrompt!
        XCTAssertTrue(prompt.contains("1. src/auth.ts:L24 【硬编码凭证或绕过】检测到疑似硬编码 API Key"))
        XCTAssertTrue(prompt.contains("2. src/pay.ts 【新增占位桩实现】新增了 TODO 占位抛错"))
        XCTAssertTrue(prompt.contains("8. src/file8.ts:L80 【遗留调试代码】残留 console.log 8"))
        XCTAssertFalse(prompt.contains("src/file9.ts"), "最多列 8 条")
        XCTAssertFalse(prompt.contains("src/ignored.ts"), "存在实质风险时不混入纯待验证项")
        XCTAssertTrue(prompt.hasSuffix("修复后请重新运行相关编译与测试验证。"))
    }

    // MARK: - 4. SilentRiskReport Decoding New Codes & Substantive Risk Properties

    func testSilentRiskReportDecodesNewCodesAndComputesSubstantiveRisk() throws {
        let json = """
        {
          "findings": [
            {
              "code": "hardcoded_secret_or_bypass",
              "severity": "high",
              "filePath": "src/auth.ts",
              "line": 12,
              "label": "硬编码凭证",
              "detail": "存在硬编码 secret"
            },
            {
              "code": "placeholder_or_stub_added",
              "severity": "high",
              "filePath": "src/billing.ts",
              "line": 44,
              "label": "占位实现",
              "detail": "throw new Error('not implemented')"
            },
            {
              "code": "debug_leftover",
              "severity": "medium",
              "filePath": "src/ui.ts",
              "line": 88,
              "label": "调试残留",
              "detail": "新增 console.log"
            },
            {
              "code": "unverified_source_mutation",
              "severity": "medium",
              "filePath": "src/helper.ts",
              "label": "待验证改动",
              "detail": "末次改动后未跑测试"
            }
          ],
          "highCount": 2,
          "mediumCount": 2,
          "focusReviewFiles": ["src/auth.ts", "src/billing.ts", "src/ui.ts"],
          "summary": "发现 2 处高危与 2 处中危风险"
        }
        """

        let report = try JSONDecoder().decode(SilentRiskReport.self, from: Data(json.utf8))
        XCTAssertEqual(report.findings.map(\.code), [
            "hardcoded_secret_or_bypass",
            "placeholder_or_stub_added",
            "debug_leftover",
            "unverified_source_mutation",
        ])
        XCTAssertTrue(report.hasHighRisk)
        XCTAssertTrue(report.hasSubstantiveRisk)
        XCTAssertEqual(report.substantiveFindings.count, 3)
        XCTAssertFalse(report.substantiveFindings.contains(where: \.isUnverifiedOnlyCode))

        let unverifiedOnlyReport = SilentRiskReport(
            findings: [
                SilentRiskFinding(
                    code: "unverified_source_mutation",
                    severity: "medium",
                    filePath: "src/helper.ts",
                    label: "待验证",
                    detail: "未跑测试"
                ),
            ],
            highCount: 0,
            mediumCount: 1,
            focusReviewFiles: [],
            summary: "1 个文件待验证"
        )
        XCTAssertTrue(unverifiedOnlyReport.hasFindings)
        XCTAssertFalse(unverifiedOnlyReport.hasHighRisk)
        XCTAssertTrue(unverifiedOnlyReport.substantiveFindings.isEmpty)
        XCTAssertFalse(unverifiedOnlyReport.hasSubstantiveRisk)
    }

    // MARK: - 5. Offscreen Rendering: Risk-Downgraded DeliveryReceiptStrip & Line-Highlighted CodeChangesSection

    @MainActor
    func testDeliveryReceiptStripAndCodeChangesSectionWithRiskLinesRenderOffscreenWithoutCrash() throws {
        let passReceipt = DeliveryReceipt(
            verdict: "verified_pass",
            summary: "vitest 全部通过",
            mutatedSourceFiles: 2
        )

        let highRiskStrip = DeliveryReceiptStrip(
            receipt: passReceipt,
            handoffSummary: "## Handoff",
            lineDelta: (added: 18, removed: 2),
            isDiffActive: false,
            onToggleDiff: {},
            onCopyFollowUp: { _ in },
            onCopyHandoff: { _ in },
            onAcknowledge: nil,
            hasSilentRisk: true,
            hasHighSilentRisk: true,
            hasSubstantiveSilentRisk: true,
            riskFixLabel: "修风险",
            onRiskFix: {}
        )
        .frame(width: 480)
        .environment(\.colorScheme, .dark)

        let highRenderer = ImageRenderer(content: highRiskStrip)
        highRenderer.scale = 2.0
        XCTAssertNotNil(highRenderer.cgImage, "高危静默风险降级态 DeliveryReceiptStrip 应可正常离屏渲染")

        let mediumRiskStrip = DeliveryReceiptStrip(
            receipt: passReceipt,
            handoffSummary: "## Handoff",
            lineDelta: (added: 6, removed: 1),
            isDiffActive: true,
            onToggleDiff: {},
            onCopyFollowUp: { _ in },
            hasSilentRisk: true,
            hasHighSilentRisk: false,
            hasSubstantiveSilentRisk: true,
            riskFixLabel: "打回修风险",
            onRiskFix: {}
        )
        .frame(width: 480)
        .environment(\.colorScheme, .dark)

        let mediumRenderer = ImageRenderer(content: mediumRiskStrip)
        mediumRenderer.scale = 2.0
        XCTAssertNotNil(mediumRenderer.cgImage, "中危实质静默风险降级态 DeliveryReceiptStrip 应可正常离屏渲染")

        let repoDir = try makeTempDir(prefix: "vigil-trackb-render")
        try runGitSync(in: repoDir, ["init"])
        try runGitSync(in: repoDir, ["config", "user.email", "vigil@example.com"])
        try runGitSync(in: repoDir, ["config", "user.name", "Vigil Test"])

        let sourceFile = repoDir.appendingPathComponent("Auth.swift")
        try "let token = \"safe\"\nlet mode = \"prod\"\n".write(to: sourceFile, atomically: true, encoding: .utf8)
        try runGitSync(in: repoDir, ["add", "Auth.swift"])
        try runGitSync(in: repoDir, ["commit", "-m", "init"])
        try "let token = \"hardcoded-secret\"\nlet mode = \"debug\"\n".write(to: sourceFile, atomically: true, encoding: .utf8)

        let riskReport = SilentRiskReport(
            findings: [
                SilentRiskFinding(
                    code: "hardcoded_secret_or_bypass",
                    severity: "high",
                    filePath: "Auth.swift",
                    line: 1,
                    label: "硬编码凭证",
                    detail: "疑似硬编码密钥"
                ),
                SilentRiskFinding(
                    code: "debug_leftover",
                    severity: "medium",
                    filePath: "Auth.swift",
                    line: 2,
                    label: "调试残留",
                    detail: "模式仍为 debug"
                ),
            ],
            highCount: 1,
            mediumCount: 1,
            focusReviewFiles: ["Auth.swift"],
            summary: "1 项高危 · 1 项中危"
        )

        var selectedPath: String? = "Auth.swift"
        var overrideExpanded: Bool? = true
        var showAll = false

        let section = WaveCodeChangesSection(
            sourceChanges: [
                FileChangeSummary(path: "Auth.swift", addedLines: 2, removedLines: 2, symbols: ["token"]),
            ],
            isFocusCard: true,
            isWaveRunning: false,
            overrideExpanded: Binding(get: { overrideExpanded }, set: { overrideExpanded = $0 }),
            showAll: Binding(get: { showAll }, set: { showAll = $0 }),
            workspaceCwd: repoDir.path,
            selectedDiffPath: Binding(get: { selectedPath }, set: { selectedPath = $0 }),
            silentRisk: riskReport,
            onOpenFileAtLine: { _, _ in },
            onRequestRiskFix: { _ in },
            riskFixButtonLabel: "复制修复"
        )
        .frame(width: 480)
        .environment(\.colorScheme, .dark)

        let sectionRenderer = ImageRenderer(content: section)
        sectionRenderer.scale = 2.0
        XCTAssertNotNil(sectionRenderer.cgImage, "含可点击 L<line> 与风险高亮 Diff 行的 WaveCodeChangesSection 应可正常离屏渲染")
    }

    // MARK: - 6. ApprovalGitDiffInspector

    func testExtractInspectableGitRepoParsesCommandPathsAndPriorities() {
        XCTAssertNil(ApprovalGitDiffInspector.extractInspectableGitRepo(command: nil, fallbackCwd: "/Users/dev/app"))
        XCTAssertNil(ApprovalGitDiffInspector.extractInspectableGitRepo(command: "git status --short", fallbackCwd: "/Users/dev/app"))
        XCTAssertNil(ApprovalGitDiffInspector.extractInspectableGitRepo(command: "echo 'git push origin main'", fallbackCwd: "/Users/dev/app"))

        let cdCommit = ApprovalGitDiffInspector.extractInspectableGitRepo(
            command: "cd \"/Users/dev/my project\" && git add -A && git commit -m \"fix\"",
            fallbackCwd: "/Users/dev/fallback"
        )
        XCTAssertEqual(cdCommit?.repoPath, "/Users/dev/my project")
        XCTAssertEqual(cdCommit?.repoDisplayName, "my project")
        XCTAssertEqual(cdCommit?.actionKind, .commit)

        let homePush = ApprovalGitDiffInspector.extractInspectableGitRepo(
            command: "cd ~/work/agentBuild && git commit -m \"x\" && git push origin main",
            fallbackCwd: "/Users/dev/fallback"
        )
        let expectedHomeRepo = FileManager.default.homeDirectoryForCurrentUser.path + "/work/agentBuild"
        XCTAssertEqual(homePush?.repoPath, expectedHomeRepo)
        XCTAssertEqual(homePush?.repoDisplayName, "agentBuild")
        XCTAssertEqual(homePush?.actionKind, .push)

        let gitCStage = ApprovalGitDiffInspector.extractInspectableGitRepo(
            command: "git -C /Users/dev/multica_workspaces/ws1/TRA-1851/workdir add Sources/App.swift",
            fallbackCwd: "/Users/dev/fallback"
        )
        XCTAssertEqual(gitCStage?.repoPath, "/Users/dev/multica_workspaces/ws1/TRA-1851/workdir")
        XCTAssertEqual(gitCStage?.repoDisplayName, "TRA-1851", "应跳过 workdir 目录名")
        XCTAssertEqual(gitCStage?.actionKind, .stageOrWrite)

        let fallbackCommit = ApprovalGitDiffInspector.extractInspectableGitRepo(
            command: "git commit --amend --no-edit",
            fallbackCwd: "/Users/dev/directRepo"
        )
        XCTAssertEqual(fallbackCommit?.repoPath, "/Users/dev/directRepo")
        XCTAssertEqual(fallbackCommit?.repoDisplayName, "directRepo")
        XCTAssertEqual(fallbackCommit?.actionKind, .commit)

        // 多行反斜杠续行符（&& \<newline> 与命令内 \<newline>）不得截断 git / cd 解析
        let multilineBackslashChain = """
        cd /Users/dev/project/macos-app-kit && \\
          git add -A && \\
          git commit -m "feat: update docs and guide skill" && \\
          git push origin master && \\
          git status --short
        """
        let multilineTarget = ApprovalGitDiffInspector.extractInspectableGitRepo(
            command: multilineBackslashChain,
            fallbackCwd: "/Users/dev/project"
        )
        XCTAssertEqual(multilineTarget?.repoPath, "/Users/dev/project/macos-app-kit")
        XCTAssertEqual(multilineTarget?.repoDisplayName, "macos-app-kit")
        XCTAssertEqual(multilineTarget?.actionKind, .push)
        XCTAssertEqual(multilineTarget?.includesWorkingTreeAction, true)
        XCTAssertEqual(multilineTarget?.includesPush, true)

        let splitGitSubcommand = """
        git \\
          -C /Users/dev/project/demo \\
          push origin main
        """
        let splitGitTarget = ApprovalGitDiffInspector.extractInspectableGitRepo(
            command: splitGitSubcommand,
            fallbackCwd: "/Users/dev/project"
        )
        XCTAssertEqual(splitGitTarget?.repoPath, "/Users/dev/project/demo")
        XCTAssertEqual(splitGitTarget?.repoDisplayName, "demo")
        XCTAssertEqual(splitGitTarget?.actionKind, .push)
        XCTAssertEqual(splitGitTarget?.includesWorkingTreeAction, false)
        XCTAssertEqual(splitGitTarget?.includesPush, true)

        let escapedSpacePath = ApprovalGitDiffInspector.extractInspectableGitRepo(
            command: "cd /Users/dev/my\\ repo && git push origin main",
            fallbackCwd: "/Users/dev"
        )
        XCTAssertEqual(escapedSpacePath?.repoPath, "/Users/dev/my repo")
        XCTAssertEqual(escapedSpacePath?.repoDisplayName, "my repo")
        XCTAssertEqual(escapedSpacePath?.actionKind, .push)
    }

    func testApprovalGitDiffInspectorLoadsUncommittedAndPendingPushChanges() async throws {
        let remoteDir = try makeTempDir(prefix: "vigil-remote")
        try runGitSync(in: remoteDir, ["init", "--bare"])

        let repoDir = try makeTempDir(prefix: "vigil-approval-diff")
        try runGitSync(in: repoDir, ["init"])
        try runGitSync(in: repoDir, ["config", "user.email", "vigil@example.com"])
        try runGitSync(in: repoDir, ["config", "user.name", "Vigil Test"])

        let serviceURL = repoDir.appendingPathComponent("Service.swift")
        try "let version = 1\nlet enabled = false\n".write(to: serviceURL, atomically: true, encoding: .utf8)
        try runGitSync(in: repoDir, ["add", "Service.swift"])
        try runGitSync(in: repoDir, ["commit", "-m", "initial commit"])
        try runGitSync(in: repoDir, ["remote", "add", "origin", remoteDir.path])
        try runGitSync(in: repoDir, ["push", "-u", "origin", "HEAD"])

        // 场景 A：工作区存在未提交修改 + 未追踪新文件
        try "let version = 2\nlet enabled = true\nlet extra = 3\n".write(to: serviceURL, atomically: true, encoding: .utf8)
        let addedURL = repoDir.appendingPathComponent("NewHelper.swift")
        try "func helpMe() -> Int {\n    return 42\n}\n".write(to: addedURL, atomically: true, encoding: .utf8)

        let commitTarget = try XCTUnwrap(
            ApprovalGitDiffInspector.extractInspectableGitRepo(
                command: "git commit -m 'update service'",
                fallbackCwd: repoDir.path
            )
        )
        let dirtySnapshot = await ApprovalGitDiffInspector.loadRepoChanges(target: commitTarget)
        XCTAssertEqual(dirtySnapshot.scopeLabel, "本次待提交改动")
        XCTAssertNil(dirtySnapshot.emptyReason)
        XCTAssertEqual(dirtySnapshot.files.count, 2)

        let modifiedItem = try XCTUnwrap(dirtySnapshot.files.first(where: { $0.relativePath == "Service.swift" }))
        XCTAssertEqual(modifiedItem.statusCode, "M")
        XCTAssertEqual(modifiedItem.addedCount, 3)
        XCTAssertEqual(modifiedItem.removedCount, 2)
        XCTAssertFalse(modifiedItem.preview.lines.isEmpty)

        let untrackedItem = try XCTUnwrap(dirtySnapshot.files.first(where: { $0.relativePath == "NewHelper.swift" }))
        XCTAssertEqual(untrackedItem.statusCode, "??")
        XCTAssertEqual(untrackedItem.addedCount, 3)
        XCTAssertEqual(untrackedItem.removedCount, 0)

        // 场景 B：提交后工作区干净，检查 git push 即将推送的提交改动
        try runGitSync(in: repoDir, ["add", "."])
        try runGitSync(in: repoDir, ["commit", "-m", "feat: add helper and bump service"])

        let pushTarget = try XCTUnwrap(
            ApprovalGitDiffInspector.extractInspectableGitRepo(
                command: "git push origin HEAD",
                fallbackCwd: repoDir.path
            )
        )
        XCTAssertEqual(pushTarget.actionKind, .push)

        let pushSnapshot = await ApprovalGitDiffInspector.loadRepoChanges(target: pushTarget)
        XCTAssertEqual(pushSnapshot.scopeLabel, "即将推送的提交改动")
        XCTAssertNil(pushSnapshot.emptyReason)
        XCTAssertTrue(pushSnapshot.commitSummary?.contains("feat: add helper and bump service") == true)
        XCTAssertEqual(pushSnapshot.files.count, 2)
        let pushedNew = try XCTUnwrap(pushSnapshot.files.first(where: { $0.relativePath == "NewHelper.swift" }))
        XCTAssertEqual(pushedNew.statusCode, "A")
        XCTAssertEqual(pushedNew.addedCount, 3)
        let pushedService = try XCTUnwrap(pushSnapshot.files.first(where: { $0.relativePath == "Service.swift" }))
        XCTAssertEqual(pushedService.statusCode, "M")
        XCTAssertEqual(pushedService.addedCount, 3)
        XCTAssertEqual(pushedService.removedCount, 2)
    }

    func testApprovalGitDiffInspectorSupportsLargeLineLimitWithoutTruncating150LineDiff() async throws {
        let repoDir = try makeTempDir(prefix: "vigil-large-diff")
        try runGitSync(in: repoDir, ["init"])
        try runGitSync(in: repoDir, ["config", "user.email", "vigil@example.com"])
        try runGitSync(in: repoDir, ["config", "user.name", "Vigil Test"])

        let fileURL = repoDir.appendingPathComponent("LargeFile.swift")
        try "// base\n".write(to: fileURL, atomically: true, encoding: .utf8)
        try runGitSync(in: repoDir, ["add", "LargeFile.swift"])
        try runGitSync(in: repoDir, ["commit", "-m", "init"])

        let updatedBody = (1...150).map { "let item\($0) = \($0)" }.joined(separator: "\n") + "\n"
        try updatedBody.write(to: fileURL, atomically: true, encoding: .utf8)

        let target = try XCTUnwrap(
            ApprovalGitDiffInspector.extractInspectableGitRepo(
                command: "git commit -m 'add 150 lines'",
                fallbackCwd: repoDir.path
            )
        )

        let compactSnapshot = await ApprovalGitDiffInspector.loadRepoChanges(target: target)
        let compactFile = try XCTUnwrap(compactSnapshot.files.first(where: { $0.relativePath == "LargeFile.swift" }))
        XCTAssertTrue(compactFile.preview.isTruncated, "默认 80 行上限应截断 150 行 Diff")
        XCTAssertEqual(compactFile.preview.lines.count, 80)

        let fullSnapshot = await ApprovalGitDiffInspector.loadRepoChanges(
            target: target,
            maxFiles: 40,
            maxLinesPerFile: 1000
        )
        XCTAssertEqual(fullSnapshot.maxLinesPerFileLimit, 1000)
        let fullFile = try XCTUnwrap(fullSnapshot.files.first(where: { $0.relativePath == "LargeFile.swift" }))
        XCTAssertFalse(fullFile.preview.isTruncated, "1000 行上限下 150 行 Diff 不应截断")
        XCTAssertGreaterThanOrEqual(fullFile.preview.lines.count, 150)
    }

    func testApprovalGitDiffInspectorExplicitAddAndHeredocCommitExcludesNoiseAndOtherDirtyFiles() async throws {
        let repoDir = try makeTempDir(prefix: "vigil-explicit-heredoc")
        try runGitSync(in: repoDir, ["init"])
        try runGitSync(in: repoDir, ["config", "user.email", "vigil@example.com"])
        try runGitSync(in: repoDir, ["config", "user.name", "Vigil Test"])

        let srcDir = repoDir.appendingPathComponent("src", isDirectory: true)
        try FileManager.default.createDirectory(at: srcDir, withIntermediateDirectories: true)
        let serviceURL = srcDir.appendingPathComponent("Service.swift")
        let otherURL = repoDir.appendingPathComponent("Other.swift")
        try "let v = 1\n".write(to: serviceURL, atomically: true, encoding: .utf8)
        try "let other = 1\n".write(to: otherURL, atomically: true, encoding: .utf8)
        try runGitSync(in: repoDir, ["add", "."])
        try runGitSync(in: repoDir, ["commit", "-m", "init"])

        // 修改目标文件与另一个无关已追踪文件，同时制造 10 个隐藏目录/缓存噪声文件
        try "let v = 2\n".write(to: serviceURL, atomically: true, encoding: .utf8)
        try "let other = 2\n".write(to: otherURL, atomically: true, encoding: .utf8)

        let claudeSkillsDir = repoDir.appendingPathComponent(".claude/skills", isDirectory: true)
        try FileManager.default.createDirectory(at: claudeSkillsDir, withIntermediateDirectories: true)
        for idx in 1...5 {
            let url = claudeSkillsDir.appendingPathComponent("foo\(idx).jsonl")
            try "{\"i\":\(idx)}\n".write(to: url, atomically: true, encoding: .utf8)
        }
        let pycacheDir = repoDir.appendingPathComponent("scripts/__pycache__", isDirectory: true)
        try FileManager.default.createDirectory(at: pycacheDir, withIntermediateDirectories: true)
        for idx in 1...5 {
            let url = pycacheDir.appendingPathComponent("a\(idx).pyc")
            try "pyc-\(idx)\n".write(to: url, atomically: true, encoding: .utf8)
        }

        let cmd = """
        cd \(repoDir.path) && git add src/Service.swift && git commit -q -F - <<'EOF'
        fix: mention git push in message
        EOF
        """
        let target = try XCTUnwrap(
            ApprovalGitDiffInspector.extractInspectableGitRepo(
                command: cmd,
                fallbackCwd: "/tmp"
            )
        )
        XCTAssertEqual(target.actionKind, .commit, "heredoc 正文里的 git push 不应误判为 .push")
        XCTAssertFalse(target.stagesAll)
        XCTAssertFalse(target.includesPush)
        XCTAssertTrue(target.includesWorkingTreeAction)
        XCTAssertTrue(target.explicitPaths.contains(where: { $0.hasSuffix("/src/Service.swift") }))

        let snapshot = await ApprovalGitDiffInspector.loadRepoChanges(target: target, maxFiles: 40, maxLinesPerFile: 200)
        XCTAssertEqual(snapshot.scopeLabel, "本次待提交改动")
        XCTAssertEqual(snapshot.files.count, 1)
        XCTAssertEqual(snapshot.totalFileCount, 1)
        XCTAssertEqual(snapshot.hiddenNoiseFileCount, 0)
        XCTAssertEqual(snapshot.files.first?.relativePath, "src/Service.swift")
    }

    func testApprovalGitDiffInspectorPurePushIgnoresDirtyWorktreeAndCacheNoise() async throws {
        let remoteDir = try makeTempDir(prefix: "vigil-push-remote")
        try runGitSync(in: remoteDir, ["init", "--bare"])

        let repoDir = try makeTempDir(prefix: "vigil-push-repo")
        try runGitSync(in: repoDir, ["init"])
        try runGitSync(in: repoDir, ["config", "user.email", "vigil@example.com"])
        try runGitSync(in: repoDir, ["config", "user.name", "Vigil Test"])

        let committedURL = repoDir.appendingPathComponent("Feature.swift")
        try "let step = 1\n".write(to: committedURL, atomically: true, encoding: .utf8)
        try runGitSync(in: repoDir, ["add", "Feature.swift"])
        try runGitSync(in: repoDir, ["commit", "-m", "init"])
        try runGitSync(in: repoDir, ["remote", "add", "origin", remoteDir.path])
        try runGitSync(in: repoDir, ["push", "-u", "origin", "HEAD"])

        // 本地新提交待推送
        try "let step = 2\n".write(to: committedURL, atomically: true, encoding: .utf8)
        try runGitSync(in: repoDir, ["add", "Feature.swift"])
        try runGitSync(in: repoDir, ["commit", "-m", "feat: ready to push"])

        // 工作区同时存在脏修改与 __pycache__ 未追踪噪声
        let dirtyURL = repoDir.appendingPathComponent("DirtyLocal.swift")
        try "let dirty = true\n".write(to: dirtyURL, atomically: true, encoding: .utf8)
        let pycacheDir = repoDir.appendingPathComponent("__pycache__", isDirectory: true)
        try FileManager.default.createDirectory(at: pycacheDir, withIntermediateDirectories: true)
        try "cache\n".write(to: pycacheDir.appendingPathComponent("x.pyc"), atomically: true, encoding: .utf8)

        let pushTarget = try XCTUnwrap(
            ApprovalGitDiffInspector.extractInspectableGitRepo(
                command: "git push origin HEAD",
                fallbackCwd: repoDir.path
            )
        )
        XCTAssertEqual(pushTarget.actionKind, .push)
        XCTAssertTrue(pushTarget.includesPush)
        XCTAssertFalse(pushTarget.includesWorkingTreeAction)

        let snapshot = await ApprovalGitDiffInspector.loadRepoChanges(target: pushTarget)
        XCTAssertEqual(snapshot.scopeLabel, "即将推送的提交改动")
        XCTAssertEqual(snapshot.files.count, 1)
        XCTAssertEqual(snapshot.totalFileCount, 1)
        XCTAssertEqual(snapshot.files.first?.relativePath, "Feature.swift")
        XCTAssertTrue(snapshot.commitSummary?.contains("feat: ready to push") == true)
    }

    func testApprovalGitDiffInspectorPureCommitShowsOnlyStagedWhenStagedExists() async throws {
        let repoDir = try makeTempDir(prefix: "vigil-only-staged")
        try runGitSync(in: repoDir, ["init"])
        try runGitSync(in: repoDir, ["config", "user.email", "vigil@example.com"])
        try runGitSync(in: repoDir, ["config", "user.name", "Vigil Test"])

        let stagedURL = repoDir.appendingPathComponent("Staged.swift")
        let unstagedURL = repoDir.appendingPathComponent("Unstaged.swift")
        try "let a = 1\n".write(to: stagedURL, atomically: true, encoding: .utf8)
        try "let b = 1\n".write(to: unstagedURL, atomically: true, encoding: .utf8)
        try runGitSync(in: repoDir, ["add", "."])
        try runGitSync(in: repoDir, ["commit", "-m", "init"])

        try "let a = 2\n".write(to: stagedURL, atomically: true, encoding: .utf8)
        try runGitSync(in: repoDir, ["add", "Staged.swift"])
        try "let b = 2\n".write(to: unstagedURL, atomically: true, encoding: .utf8)

        let claudeDir = repoDir.appendingPathComponent(".claude/skills", isDirectory: true)
        try FileManager.default.createDirectory(at: claudeDir, withIntermediateDirectories: true)
        try "noise\n".write(to: claudeDir.appendingPathComponent("a.jsonl"), atomically: true, encoding: .utf8)

        let commitTarget = try XCTUnwrap(
            ApprovalGitDiffInspector.extractInspectableGitRepo(
                command: "git commit -m \"only staged\"",
                fallbackCwd: repoDir.path
            )
        )
        XCTAssertEqual(commitTarget.actionKind, .commit)
        XCTAssertFalse(commitTarget.stagesTrackedOnly)

        let snapshot = await ApprovalGitDiffInspector.loadRepoChanges(target: commitTarget)
        XCTAssertEqual(snapshot.files.count, 1)
        XCTAssertEqual(snapshot.totalFileCount, 1)
        XCTAssertEqual(snapshot.files.first?.relativePath, "Staged.swift")
    }

    func testApprovalGitDiffInspectorCommitAMExcludesUntrackedFiles() async throws {
        let repoDir = try makeTempDir(prefix: "vigil-commit-am")
        try runGitSync(in: repoDir, ["init"])
        try runGitSync(in: repoDir, ["config", "user.email", "vigil@example.com"])
        try runGitSync(in: repoDir, ["config", "user.name", "Vigil Test"])

        let trackedURL = repoDir.appendingPathComponent("Tracked.swift")
        try "let t = 1\n".write(to: trackedURL, atomically: true, encoding: .utf8)
        try runGitSync(in: repoDir, ["add", "Tracked.swift"])
        try runGitSync(in: repoDir, ["commit", "-m", "init"])

        try "let t = 2\n".write(to: trackedURL, atomically: true, encoding: .utf8)
        try "let u = 1\n".write(to: repoDir.appendingPathComponent("NewUntracked.swift"), atomically: true, encoding: .utf8)
        let pycacheDir = repoDir.appendingPathComponent("__pycache__", isDirectory: true)
        try FileManager.default.createDirectory(at: pycacheDir, withIntermediateDirectories: true)
        try "pyc\n".write(to: pycacheDir.appendingPathComponent("a.pyc"), atomically: true, encoding: .utf8)

        let target = try XCTUnwrap(
            ApprovalGitDiffInspector.extractInspectableGitRepo(
                command: "git commit -am \"tracked only\"",
                fallbackCwd: repoDir.path
            )
        )
        XCTAssertEqual(target.actionKind, .commit)
        XCTAssertTrue(target.stagesTrackedOnly)

        let snapshot = await ApprovalGitDiffInspector.loadRepoChanges(target: target)
        XCTAssertEqual(snapshot.files.count, 1)
        XCTAssertEqual(snapshot.totalFileCount, 1)
        XCTAssertEqual(snapshot.files.first?.relativePath, "Tracked.swift")
    }

    func testApprovalGitDiffInspectorWildcardAddFiltersNoiseAndSortsTrackedBeforeUntracked() async throws {
        let repoDir = try makeTempDir(prefix: "vigil-wildcard-noise")
        try runGitSync(in: repoDir, ["init"])
        try runGitSync(in: repoDir, ["config", "user.email", "vigil@example.com"])
        try runGitSync(in: repoDir, ["config", "user.name", "Vigil Test"])

        let realURL = repoDir.appendingPathComponent("Real.swift")
        try "let r = 1\n".write(to: realURL, atomically: true, encoding: .utf8)
        try runGitSync(in: repoDir, ["add", "Real.swift"])
        try runGitSync(in: repoDir, ["commit", "-m", "init"])

        // 故意先创建按字典序排在 Real.swift 前面的 NewFeature.swift，以验证 M 排在 ?? 之前
        try "let feat = 1\n".write(to: repoDir.appendingPathComponent("NewFeature.swift"), atomically: true, encoding: .utf8)
        try "let r = 2\n".write(to: realURL, atomically: true, encoding: .utf8)

        let claudeDir = repoDir.appendingPathComponent(".claude/skills", isDirectory: true)
        try FileManager.default.createDirectory(at: claudeDir, withIntermediateDirectories: true)
        try "skill\n".write(to: claudeDir.appendingPathComponent("x.jsonl"), atomically: true, encoding: .utf8)

        let pycacheDir = repoDir.appendingPathComponent("scripts/__pycache__", isDirectory: true)
        try FileManager.default.createDirectory(at: pycacheDir, withIntermediateDirectories: true)
        try "pyc\n".write(to: pycacheDir.appendingPathComponent("y.pyc"), atomically: true, encoding: .utf8)

        let target = try XCTUnwrap(
            ApprovalGitDiffInspector.extractInspectableGitRepo(
                command: "git add .",
                fallbackCwd: repoDir.path
            )
        )
        XCTAssertEqual(target.actionKind, .stageOrWrite)
        XCTAssertTrue(target.stagesAll)

        let snapshot = await ApprovalGitDiffInspector.loadRepoChanges(target: target)
        XCTAssertEqual(snapshot.files.map(\.relativePath), ["Real.swift", "NewFeature.swift"])
        XCTAssertEqual(snapshot.files.map(\.statusCode), ["M", "??"])
        XCTAssertEqual(snapshot.totalFileCount, 2)
        XCTAssertEqual(snapshot.hiddenNoiseFileCount, 2)
    }

    // MARK: - 7. ApprovalDiffReviewWindowController

    @MainActor
    func testApprovalDiffReviewWindowControllerStateSelectionFeedbackPrefixAndSafeTestGuard() async throws {
        let suiteName = "TrackBDeliveryReviewTests.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suiteName)!
        defaults.removePersistentDomain(forName: suiteName)
        addTeardownBlock {
            defaults.removePersistentDomain(forName: suiteName)
        }
        let socketPath = "/tmp/agent-pulse-trackb-review-\(UUID().uuidString).sock"
        let client = PulseSocketClient(socketPath: socketPath)
        let store = PulseStore(socketPath: socketPath, client: client, userDefaults: defaults)

        let request = InteractionRequest(
            requestId: "req-diff-review-1",
            kind: .permission,
            agentType: "claude-code",
            sessionId: "sess-review-1",
            cwd: "/Users/dev/myRepo/workdir",
            projectName: "workdir",
            toolName: "Bash",
            createdAt: 1_760_000_000_000,
            expiresAt: 0,
            command: "git push origin main",
            reason: "即将推送到远端仓库"
        )
        store.pendingInteractions = [request]

        let target = ApprovalGitDiffTarget(
            repoPath: "/Users/dev/myRepo/workdir",
            repoDisplayName: "myRepo",
            actionKind: .push
        )

        let firstPreview = GitDiffParser.parse(
            """
            diff --git a/Sources/Auth.swift b/Sources/Auth.swift
            --- a/Sources/Auth.swift
            +++ b/Sources/Auth.swift
            @@ -1,2 +1,3 @@
             let a = 1
            +let b = 2
             let c = 3
            """,
            relativePath: "Sources/Auth.swift",
            maxLines: 1000
        )
        let secondPreview = GitDiffParser.parse(
            """
            diff --git a/Sources/Pay.swift b/Sources/Pay.swift
            --- a/Sources/Pay.swift
            +++ b/Sources/Pay.swift
            @@ -1,2 +1,2 @@
            -let fee = 0
            +let fee = 10
             let ok = true
            """,
            relativePath: "Sources/Pay.swift",
            maxLines: 1000
        )
        let snapshot = ApprovalRepoDiffSnapshot(
            repoPath: "/Users/dev/myRepo/workdir",
            repoDisplayName: "myRepo",
            scopeLabel: "即将推送的提交改动",
            commitSummary: "abc1234 feat: update auth and pay",
            files: [
                ApprovalChangedFileItem(
                    relativePath: "Sources/Auth.swift",
                    statusCode: "M",
                    addedCount: firstPreview.addedCount,
                    removedCount: firstPreview.removedCount,
                    preview: firstPreview
                ),
                ApprovalChangedFileItem(
                    relativePath: "Sources/Pay.swift",
                    statusCode: "M",
                    addedCount: secondPreview.addedCount,
                    removedCount: secondPreview.removedCount,
                    preview: secondPreview
                ),
            ],
            emptyReason: nil,
            totalFileCount: 2,
            maxLinesPerFileLimit: 1000
        )

        let controller = ApprovalDiffReviewWindowController.shared
        addTeardownBlock {
            Task { @MainActor in
                controller.close()
            }
        }

        controller.show(
            request: request,
            target: target,
            store: store,
            initialSnapshot: snapshot
        )

        XCTAssertTrue(controller.isWindowVisible)
        XCTAssertFalse(controller.isNativeWindowOnScreen, "测试环境下绝不上屏真实 NSWindow")
        XCTAssertFalse(controller.isWindowRestorable)
        XCTAssertEqual(controller.session.request?.requestId, request.requestId)
        XCTAssertEqual(controller.session.snapshot?.files.count, 2)
        XCTAssertEqual(controller.session.selectedFilePath, "Sources/Auth.swift")
        XCTAssertEqual(controller.session.selectedFile?.relativePath, "Sources/Auth.swift")

        controller.session.selectFile("Sources/Pay.swift")
        XCTAssertEqual(controller.session.selectedFilePath, "Sources/Pay.swift")
        XCTAssertEqual(controller.session.selectedFile?.relativePath, "Sources/Pay.swift")

        XCTAssertEqual(
            ApprovalDiffReviewSession.buildFileFeedbackPrefix(for: "Sources/Pay.swift"),
            "请修改 Pay.swift："
        )
        controller.session.prefillFeedback(forFile: "Sources/Pay.swift")
        XCTAssertTrue(controller.session.isFeedbackComposerVisible)
        XCTAssertEqual(controller.session.feedbackDraft, "请修改 Pay.swift：")

        XCTAssertEqual(
            ApprovalProjectNameSanitizer.resolve(
                request: request,
                store: store,
                repoDisplayName: target.repoDisplayName
            ),
            "myRepo",
            "不应裸显 workdir"
        )

        // 离屏渲染检查
        let reviewView = ApprovalDiffReviewView(
            session: controller.session,
            store: store,
            request: request,
            target: target,
            onReload: {},
            onSubmitProtocol: { _, _, _, _ in },
            onSubmitNativeAx: { _ in },
            onOpenHostFallback: {}
        )
        .frame(width: 920, height: 620)
        .environment(\.colorScheme, .dark)

        let renderer = ImageRenderer(content: reviewView)
        renderer.scale = 1.0
        XCTAssertNotNil(renderer.cgImage, "ApprovalDiffReviewView 应可正常离屏渲染")

        // 当 pendingInteractions 中移除该请求时，浮窗应自动联动关闭
        store.respondToInteraction(InteractionResponse(requestId: request.requestId, action: .allow))
        try await Task.sleep(nanoseconds: 50_000_000)
        XCTAssertFalse(controller.isWindowVisible, "审批被外部/远端处理后应自动关闭审阅浮窗")
        XCTAssertFalse(controller.isNativeWindowOnScreen)
    }

    @MainActor
    func testApprovalDiffReviewWindowControllerWaveReviewLoadsMultiFileFullDiffAndRendersOffscreen() async throws {
        let suiteName = "TrackBDeliveryReviewTests.waveReview.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suiteName)!
        defaults.removePersistentDomain(forName: suiteName)
        addTeardownBlock {
            defaults.removePersistentDomain(forName: suiteName)
        }
        let socketPath = "/tmp/agent-pulse-trackb-wave-review-\(UUID().uuidString).sock"
        let store = PulseStore(
            socketPath: socketPath,
            client: PulseSocketClient(socketPath: socketPath),
            userDefaults: defaults
        )

        let repoDir = try makeTempDir(prefix: "vigil-wave-diff-review")
        try runGitSync(in: repoDir, ["init"])
        try runGitSync(in: repoDir, ["config", "user.email", "vigil@example.com"])
        try runGitSync(in: repoDir, ["config", "user.name", "Vigil Test"])

        let sourcesDir = repoDir.appendingPathComponent("Sources", isDirectory: true)
        try FileManager.default.createDirectory(at: sourcesDir, withIntermediateDirectories: true)

        let firstURL = sourcesDir.appendingPathComponent("SmallFile.swift")
        try "let a = 1\n".write(to: firstURL, atomically: true, encoding: .utf8)

        let secondURL = sourcesDir.appendingPathComponent("LargeFile.swift")
        try "// base\n".write(to: secondURL, atomically: true, encoding: .utf8)

        try runGitSync(in: repoDir, ["add", "."])
        try runGitSync(in: repoDir, ["commit", "-m", "init"])

        try "let a = 2\nlet b = 3\n".write(to: firstURL, atomically: true, encoding: .utf8)
        let largeContent = (1...160).map { "let item\($0) = \($0)" }.joined(separator: "\n") + "\n"
        try largeContent.write(to: secondURL, atomically: true, encoding: .utf8)

        let changes = [
            FileChangeSummary(path: "/tmp/noise.png", addedLines: 1, removedLines: 0),
            FileChangeSummary(path: "Sources/SmallFile.swift", addedLines: 2, removedLines: 1, symbols: ["a", "b"]),
            FileChangeSummary(path: "Sources/LargeFile.swift", addedLines: 160, removedLines: 1, symbols: ["item1"]),
        ]
        let silentRisk = SilentRiskReport(
            findings: [
                SilentRiskFinding(
                    code: "hardcoded_secret_or_bypass",
                    severity: "high",
                    filePath: "Sources/LargeFile.swift",
                    line: 12,
                    label: "高危隐患",
                    detail: "第 12 行存在风险示例"
                ),
            ],
            highCount: 1,
            mediumCount: 0,
            focusReviewFiles: ["Sources/LargeFile.swift"],
            summary: "1 项高危隐患"
        )

        let controller = ApprovalDiffReviewWindowController.shared
        addTeardownBlock {
            Task { @MainActor in
                controller.close()
            }
        }

        controller.showWaveDiff(
            title: "消除嵌套滚动",
            agentType: "codex",
            workspaceCwd: repoDir.path,
            changes: changes,
            silentRisk: silentRisk,
            initialSelectedPath: "Sources/LargeFile.swift",
            store: store,
            onCopyHandoff: {}
        )

        XCTAssertTrue(controller.isWindowVisible)
        XCTAssertFalse(controller.isNativeWindowOnScreen, "测试环境下绝不上屏真实 NSWindow")
        XCTAssertFalse(controller.isWindowRestorable)
        XCTAssertNil(controller.session.request)
        XCTAssertNil(controller.session.target)
        if case .waveReview(let title, _, _, let filteredChanges, _, _, _, _) = controller.session.mode {
            XCTAssertEqual(title, "消除嵌套滚动")
            XCTAssertEqual(filteredChanges.map(\.path), ["Sources/SmallFile.swift", "Sources/LargeFile.swift"])
        } else {
            XCTFail("应处于只读 .waveReview 模式")
        }

        // 等待 TaskGroup 异步加载完成（最多 5 秒）
        for _ in 0..<250 {
            if !controller.session.isLoading && controller.session.snapshot != nil {
                break
            }
            try await Task.sleep(nanoseconds: 20_000_000)
        }

        let snapshot = try XCTUnwrap(controller.session.snapshot)
        XCTAssertEqual(snapshot.scopeLabel, "本轮代码改动")
        XCTAssertEqual(snapshot.maxLinesPerFileLimit, 1000)
        XCTAssertEqual(snapshot.files.count, 2, "应过滤 /tmp 临时文件")
        XCTAssertEqual(controller.session.selectedFilePath, "Sources/LargeFile.swift")
        XCTAssertEqual(controller.session.selectedFile?.relativePath, "Sources/LargeFile.swift")

        let largeFileItem = try XCTUnwrap(snapshot.files.first(where: { $0.relativePath == "Sources/LargeFile.swift" }))
        XCTAssertFalse(largeFileItem.preview.isTruncated, "waveReview 模式上限 1000 行，160 行 Diff 不应被截断")
        XCTAssertGreaterThanOrEqual(largeFileItem.preview.lines.count, 160)

        let mode = try XCTUnwrap(controller.session.mode)
        let reviewView = ApprovalDiffReviewView(
            session: controller.session,
            store: store,
            mode: mode,
            onReload: {},
            onClose: {}
        )
        .frame(width: 920, height: 620)
        .environment(\.colorScheme, .dark)

        let renderer = ImageRenderer(content: reviewView)
        renderer.scale = 1.0
        XCTAssertNotNil(renderer.cgImage, "ApprovalDiffReviewView 在只读 .waveReview 模式下应可正常离屏渲染")

        controller.close()
        XCTAssertFalse(controller.isWindowVisible)
        XCTAssertFalse(controller.isNativeWindowOnScreen)
    }

    // MARK: - 8. Diff Review Sidebar Layout, Smart Soft Wrap, Read-Only Preview & UI Hygiene

    @MainActor
    func testApprovalDiffReviewSessionSidebarWidthClampingPersistenceAndToggle() {
        let suiteName = "TrackBDeliveryReviewTests.sidebar.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suiteName)!
        defaults.removePersistentDomain(forName: suiteName)
        addTeardownBlock {
            defaults.removePersistentDomain(forName: suiteName)
        }

        let session = ApprovalDiffReviewSession(userDefaults: defaults)
        XCTAssertEqual(session.sidebarWidth, 184)
        XCTAssertFalse(session.isSidebarCollapsed)

        XCTAssertEqual(session.clampedSidebarWidth(80), 136)
        XCTAssertEqual(session.clampedSidebarWidth(480), 360)
        // 视口总宽 620 时，保留至少 360pt 给右侧 Diff，侧边栏上限被限制在 260pt
        XCTAssertEqual(session.clampedSidebarWidth(320, availableWidth: 620), 260)
        // 视口更窄时仍不低于 minSidebarWidth (136)
        XCTAssertEqual(session.clampedSidebarWidth(200, availableWidth: 420), 136)

        // persist: false 时仅更新内存态，不写 UserDefaults
        session.updateSidebarWidth(240, availableWidth: 920, persist: false)
        XCTAssertEqual(session.sidebarWidth, 240)
        XCTAssertNil(defaults.object(forKey: ApprovalDiffReviewSession.sidebarWidthDefaultsKey))

        // persist: true 时写入隔离 UserDefaults，新实例可恢复
        session.updateSidebarWidth(272, availableWidth: 920, persist: true)
        XCTAssertEqual(session.sidebarWidth, 272)
        XCTAssertEqual(defaults.double(forKey: ApprovalDiffReviewSession.sidebarWidthDefaultsKey), 272, accuracy: 0.5)

        session.toggleSidebar()
        XCTAssertTrue(session.isSidebarCollapsed)
        XCTAssertTrue(defaults.bool(forKey: ApprovalDiffReviewSession.sidebarCollapsedDefaultsKey))

        let restored = ApprovalDiffReviewSession(userDefaults: defaults)
        XCTAssertEqual(restored.sidebarWidth, 272)
        XCTAssertTrue(restored.isSidebarCollapsed)

        restored.resetSidebarWidth()
        XCTAssertEqual(restored.sidebarWidth, 184)
        XCTAssertEqual(defaults.double(forKey: ApprovalDiffReviewSession.sidebarWidthDefaultsKey), 184, accuracy: 0.5)

        restored.toggleSidebar()
        XCTAssertFalse(restored.isSidebarCollapsed)
        XCTAssertFalse(defaults.bool(forKey: ApprovalDiffReviewSession.sidebarCollapsedDefaultsKey))
    }

    @MainActor
    func testApprovalDiffReviewSessionSmartSoftWrapDefaults() throws {
        let session = ApprovalDiffReviewSession()

        XCTAssertTrue(ApprovalDiffReviewSession.shouldDefaultSoftWrap(for: "docs/README.md"))
        XCTAssertTrue(ApprovalDiffReviewSession.shouldDefaultSoftWrap(for: "NOTES.TXT"))
        XCTAssertTrue(ApprovalDiffReviewSession.shouldDefaultSoftWrap(for: "guide.markdown"))
        XCTAssertFalse(ApprovalDiffReviewSession.shouldDefaultSoftWrap(for: "Sources/App.swift"))
        XCTAssertFalse(ApprovalDiffReviewSession.shouldDefaultSoftWrap(for: "src/index.ts"))

        let mdFile = ApprovalChangedFileItem(
            relativePath: "docs/guide.md",
            statusCode: "P",
            addedCount: 5,
            removedCount: 0,
            preview: FileDiffPreview(
                relativePath: "docs/guide.md",
                lines: [],
                addedCount: 0,
                removedCount: 0,
                isTruncated: false,
                isUntracked: false,
                emptyReason: nil
            )
        )
        let swiftFile = ApprovalChangedFileItem(
            relativePath: "Sources/Service.swift",
            statusCode: "M",
            addedCount: 2,
            removedCount: 1,
            preview: FileDiffPreview(
                relativePath: "Sources/Service.swift",
                lines: [],
                addedCount: 2,
                removedCount: 1,
                isTruncated: false,
                isUntracked: false,
                emptyReason: nil
            )
        )

        XCTAssertTrue(session.isSoftWrapActive(for: mdFile))
        XCTAssertFalse(session.isSoftWrapActive(for: swiftFile))

        let diffWindowURL = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .appendingPathComponent("Sources/AgentPulseNotch/Views/ApprovalDiffReviewWindowController.swift")
        let diffWindowSource = try String(contentsOf: diffWindowURL, encoding: .utf8)
        XCTAssertFalse(diffWindowSource.contains("DiffReviewSoftWrapButton"))
        XCTAssertFalse(diffWindowSource.contains("Text(\"自动换行\")"))
    }

    @MainActor
    func testWaveReviewNonGitReadOnlyPreviewPreservesLineCountsStatusPAndRendersShortMarkdown() async throws {
        let suiteName = "TrackBDeliveryReviewTests.nonGitPreview.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suiteName)!
        defaults.removePersistentDomain(forName: suiteName)
        addTeardownBlock {
            defaults.removePersistentDomain(forName: suiteName)
        }
        let socketPath = "/tmp/agent-pulse-trackb-nongit-\(UUID().uuidString).sock"
        let store = PulseStore(
            socketPath: socketPath,
            client: PulseSocketClient(socketPath: socketPath),
            userDefaults: defaults
        )

        let nonGitDir = try makeTempDir(prefix: "vigil-nongit-markdown")
        let mdURL = nonGitDir.appendingPathComponent("Summary.md")
        let markdownLines = [
            "# Review Summary",
            "Line 2: verified behavior.",
            "Line 3: preserved line count.",
            "Line 4: wraps cleanly.",
            "Line 5: aligns top-leading.",
        ]
        try (markdownLines.joined(separator: "\n") + "\n").write(to: mdURL, atomically: true, encoding: .utf8)

        let controller = ApprovalDiffReviewWindowController.shared
        addTeardownBlock {
            Task { @MainActor in
                controller.close()
            }
        }

        controller.showWaveDiff(
            title: "非 Git 文档预览",
            agentType: "claude-code",
            workspaceCwd: nonGitDir.path,
            changes: [
                FileChangeSummary(path: "Summary.md", addedLines: 5, removedLines: 0),
            ],
            silentRisk: nil,
            initialSelectedPath: "Summary.md",
            store: store,
            onCopyHandoff: {}
        )

        for _ in 0..<250 {
            if !controller.session.isLoading && controller.session.snapshot != nil {
                break
            }
            try await Task.sleep(nanoseconds: 20_000_000)
        }

        let snapshot = try XCTUnwrap(controller.session.snapshot)
        XCTAssertEqual(snapshot.files.count, 1)
        let item = try XCTUnwrap(snapshot.files.first)
        XCTAssertEqual(item.statusCode, "P")
        XCTAssertEqual(item.addedCount, 5, "非 Git 只读预览应保留 FileChangeSummary.addedLines")
        XCTAssertEqual(item.removedCount, 0)
        XCTAssertTrue(controller.session.isSoftWrapActive(for: item))

        let mode = try XCTUnwrap(controller.session.mode)

        controller.session.isSidebarCollapsed = false
        let expandedView = ApprovalDiffReviewView(
            session: controller.session,
            store: store,
            mode: mode,
            onReload: {},
            onClose: {}
        )
        .frame(width: 920, height: 620)
        .environment(\.colorScheme, .dark)
        let expandedRenderer = ImageRenderer(content: expandedView)
        expandedRenderer.scale = 1.0
        XCTAssertNotNil(expandedRenderer.cgImage, "展开侧边栏的短 Markdown 视图应可正常离屏渲染")

        controller.session.isSidebarCollapsed = true
        let collapsedView = ApprovalDiffReviewView(
            session: controller.session,
            store: store,
            mode: mode,
            onReload: {},
            onClose: {}
        )
        .frame(width: 920, height: 620)
        .environment(\.colorScheme, .dark)
        let collapsedRenderer = ImageRenderer(content: collapsedView)
        collapsedRenderer.scale = 1.0
        XCTAssertNotNil(collapsedRenderer.cgImage, "收起侧边栏的短 Markdown 视图应可正常离屏渲染")

        controller.session.isSidebarCollapsed = false
        controller.close()
    }

    private func runGitSyncWithDate(in dir: URL, _ args: [String], isoDate: String? = nil) throws {
        let process = Process()
        process.executableURL = URL(fileURLWithPath: "/usr/bin/git")
        process.arguments = args
        process.currentDirectoryURL = dir
        if let isoDate {
            var env = ProcessInfo.processInfo.environment
            env["GIT_AUTHOR_DATE"] = isoDate
            env["GIT_COMMITTER_DATE"] = isoDate
            process.environment = env
        }
        process.standardOutput = Pipe()
        process.standardError = Pipe()
        try process.run()
        process.waitUntilExit()
        XCTAssertEqual(process.terminationStatus, 0, "git \(args.joined(separator: " ")) should succeed")
    }

    @MainActor
    func testWaveReviewCommittedDiffFallbackShowsPostWaveCommitWithMetaHeader() async throws {
        let suiteName = "TrackBDeliveryReviewTests.committedFallback.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suiteName)!
        defaults.removePersistentDomain(forName: suiteName)
        addTeardownBlock {
            defaults.removePersistentDomain(forName: suiteName)
        }
        let socketPath = "/tmp/agent-pulse-trackb-committed-\(UUID().uuidString).sock"
        let store = PulseStore(
            socketPath: socketPath,
            client: PulseSocketClient(socketPath: socketPath),
            userDefaults: defaults
        )

        let repoDir = try makeTempDir(prefix: "vigil-committed-fallback")
        try runGitSync(in: repoDir, ["init"])
        try runGitSync(in: repoDir, ["config", "user.email", "vigil@example.com"])
        try runGitSync(in: repoDir, ["config", "user.name", "Vigil Test"])

        let fileURL = repoDir.appendingPathComponent("OrderService.swift")
        try "let status = \"init\"\nlet retries = 1\n".write(to: fileURL, atomically: true, encoding: .utf8)
        try runGitSyncWithDate(in: repoDir, ["add", "OrderService.swift"], isoDate: "2020-01-01T00:00:00Z")
        try runGitSyncWithDate(in: repoDir, ["commit", "-m", "chore: initial"], isoDate: "2020-01-01T00:00:00Z")

        let waveStartedAt = Date().timeIntervalSince1970 * 1000.0
        try "let status = \"paid\"\nlet retries = 3\nlet confirmed = true\n".write(to: fileURL, atomically: true, encoding: .utf8)
        try runGitSync(in: repoDir, ["add", "OrderService.swift"])
        try runGitSync(in: repoDir, ["commit", "-m", "feat: commit order fix"])

        let controller = ApprovalDiffReviewWindowController.shared
        addTeardownBlock {
            Task { @MainActor in
                controller.close()
            }
        }

        controller.showWaveDiff(
            title: "已提交改动兜底",
            agentType: "claude-code",
            workspaceCwd: repoDir.path,
            changes: [
                FileChangeSummary(path: "OrderService.swift", addedLines: 3, removedLines: 2),
            ],
            silentRisk: nil,
            initialSelectedPath: "OrderService.swift",
            waveStartedAt: waveStartedAt,
            store: store
        )

        for _ in 0..<250 {
            if !controller.session.isLoading && controller.session.snapshot != nil {
                break
            }
            try await Task.sleep(nanoseconds: 20_000_000)
        }

        let snapshot = try XCTUnwrap(controller.session.snapshot)
        XCTAssertEqual(snapshot.files.count, 1)
        let item = try XCTUnwrap(snapshot.files.first)
        XCTAssertEqual(item.relativePath, "OrderService.swift")
        XCTAssertEqual(item.addedCount, 3)
        XCTAssertEqual(item.removedCount, 2)
        XCTAssertEqual(item.preview.lines.first?.kind, .meta)
        XCTAssertTrue(item.preview.lines.first?.text.contains("已提交改动") == true)
        XCTAssertTrue(item.preview.lines.first?.text.contains("feat: commit order fix") == true)
        XCTAssertGreaterThan(item.preview.lines.count, 1)

        controller.close()
    }

    @MainActor
    func testWaveReviewAntiGhostFilterDropsRevertedOrCleanPreWaveFiles() async throws {
        let suiteName = "TrackBDeliveryReviewTests.antiGhost.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suiteName)!
        defaults.removePersistentDomain(forName: suiteName)
        addTeardownBlock {
            defaults.removePersistentDomain(forName: suiteName)
        }
        let socketPath = "/tmp/agent-pulse-trackb-antighost-\(UUID().uuidString).sock"
        let store = PulseStore(
            socketPath: socketPath,
            client: PulseSocketClient(socketPath: socketPath),
            userDefaults: defaults
        )

        let repoDir = try makeTempDir(prefix: "vigil-antighost")
        try runGitSync(in: repoDir, ["init"])
        try runGitSync(in: repoDir, ["config", "user.email", "vigil@example.com"])
        try runGitSync(in: repoDir, ["config", "user.name", "Vigil Test"])

        let fileURL = repoDir.appendingPathComponent("Reverted.swift")
        try "let clean = true\n".write(to: fileURL, atomically: true, encoding: .utf8)
        try runGitSyncWithDate(in: repoDir, ["add", "Reverted.swift"], isoDate: "2020-01-01T00:00:00Z")
        try runGitSyncWithDate(in: repoDir, ["commit", "-m", "old commit before wave"], isoDate: "2020-01-01T00:00:00Z")

        let waveStartedAt = Date().timeIntervalSince1970 * 1000.0

        let controller = ApprovalDiffReviewWindowController.shared
        addTeardownBlock {
            Task { @MainActor in
                controller.close()
            }
        }

        controller.showWaveDiff(
            title: "防幽灵空文件过滤",
            agentType: "claude-code",
            workspaceCwd: repoDir.path,
            changes: [
                FileChangeSummary(path: "Reverted.swift", addedLines: 46, removedLines: 18),
            ],
            silentRisk: nil,
            initialSelectedPath: "Reverted.swift",
            waveStartedAt: waveStartedAt,
            store: store
        )

        for _ in 0..<250 {
            if !controller.session.isLoading && controller.session.snapshot != nil {
                break
            }
            try await Task.sleep(nanoseconds: 20_000_000)
        }

        let snapshot = try XCTUnwrap(controller.session.snapshot)
        XCTAssertTrue(snapshot.files.isEmpty, "已还原/无差异文件绝不能进入 snapshot.files")
        XCTAssertEqual(snapshot.totalFileCount, 0)
        XCTAssertEqual(controller.session.totalAddedCount, 0)
        XCTAssertEqual(controller.session.totalRemovedCount, 0)
        XCTAssertEqual(snapshot.emptyReason, "当前工作区无有效代码差异（改动可能已还原）")
        XCTAssertNil(controller.session.selectedFilePath)
        XCTAssertNil(controller.session.selectedFile)

        controller.close()
    }

    @MainActor
    func testWaveReviewMapsCrossRepoExternalDisplayPathBackToOriginalAbsolutePath() async throws {
        let suiteName = "TrackBDeliveryReviewTests.crossRepo.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suiteName)!
        defaults.removePersistentDomain(forName: suiteName)
        addTeardownBlock {
            defaults.removePersistentDomain(forName: suiteName)
        }
        let socketPath = "/tmp/agent-pulse-trackb-crossrepo-\(UUID().uuidString).sock"
        let store = PulseStore(
            socketPath: socketPath,
            client: PulseSocketClient(socketPath: socketPath),
            userDefaults: defaults
        )

        let mainWorkspaceDir = try makeTempDir(prefix: "vigil-main-workspace")
        let externalParent = try makeTempDir(prefix: "vigil-ext-parent")
        let externalRepoDir = externalParent.appendingPathComponent("backend-service", isDirectory: true)
        let nestedDir = externalRepoDir.appendingPathComponent("order-biz/src", isDirectory: true)
        try FileManager.default.createDirectory(at: nestedDir, withIntermediateDirectories: true)

        try runGitSync(in: externalRepoDir, ["init"])
        try runGitSync(in: externalRepoDir, ["config", "user.email", "vigil@example.com"])
        try runGitSync(in: externalRepoDir, ["config", "user.name", "Vigil Test"])

        let javaFileURL = nestedDir.appendingPathComponent("LoginReportService.java")
        try "class LoginReportService {\n    void report() {}\n}\n".write(to: javaFileURL, atomically: true, encoding: .utf8)
        try runGitSync(in: externalRepoDir, ["add", "."])
        try runGitSync(in: externalRepoDir, ["commit", "-m", "init external repo"])

        try "class LoginReportService {\n    void report() { System.out.println(\"ok\"); }\n}\n".write(
            to: javaFileURL,
            atomically: true,
            encoding: .utf8
        )

        let controller = ApprovalDiffReviewWindowController.shared
        addTeardownBlock {
            Task { @MainActor in
                controller.close()
            }
        }

        controller.showWaveDiff(
            title: "跨仓库外部文件解析",
            agentType: "claude-code",
            workspaceCwd: mainWorkspaceDir.path,
            changes: [
                FileChangeSummary(path: javaFileURL.path, addedLines: 1, removedLines: 1),
            ],
            silentRisk: nil,
            initialSelectedPath: javaFileURL.path,
            store: store
        )

        for _ in 0..<250 {
            if !controller.session.isLoading && controller.session.snapshot != nil {
                break
            }
            try await Task.sleep(nanoseconds: 20_000_000)
        }

        let snapshot = try XCTUnwrap(controller.session.snapshot)
        XCTAssertEqual(snapshot.files.count, 1)
        let item = try XCTUnwrap(snapshot.files.first)
        XCTAssertEqual(item.relativePath, "backend-service/order-biz/src/LoginReportService.java")

        let mappedOriginal = try XCTUnwrap(controller.session.originalPathByDisplayPath[item.relativePath])
        XCTAssertEqual(mappedOriginal, javaFileURL.path)

        let resolved = try XCTUnwrap(
            FileDiffReader.resolveInspectableFileURL(cwd: mainWorkspaceDir.path, filePath: mappedOriginal)
        )
        XCTAssertEqual(resolved.url.resolvingSymlinksInPath().path, javaFileURL.resolvingSymlinksInPath().path)
        XCTAssertTrue(FileManager.default.fileExists(atPath: resolved.url.path))

        controller.close()
    }

    func testConvergedNotchCodeInspectionEntrypoints() throws {
        let viewsDir = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .appendingPathComponent("Sources/AgentPulseNotch/Views", isDirectory: true)

        let subsectionsSource = try String(
            contentsOf: viewsDir.appendingPathComponent("WaveSubsections.swift"),
            encoding: .utf8
        )
        XCTAssertTrue(
            subsectionsSource.contains("if !usesExternalDiffWindow, let url = safeURL"),
            "使用独立 Diff 审阅窗时，文件行应隐藏冗余的外部编辑器 [↗] 按钮"
        )

        let drawerSharedSource = try String(
            contentsOf: viewsDir.appendingPathComponent("DrawerSharedComponents.swift"),
            encoding: .utf8
        )
        XCTAssertTrue(
            drawerSharedSource.contains("let title = isDiffActive ? \"收起 Diff\" : \"看 Diff\""),
            "DeliveryReceiptStrip 的看 Diff 按钮不应带误导性的外部跳转箭头 ↗"
        )
        XCTAssertFalse(
            drawerSharedSource.contains("\"看 Diff ↗\""),
            "DrawerSharedComponents.swift 中不应再保留 \"看 Diff ↗\""
        )
    }

    func testApprovalDiffReviewWindowControllerContainsNoForbiddenMacOS26Modifiers() throws {
        let fileURL = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .appendingPathComponent("Sources/AgentPulseNotch/Views/ApprovalDiffReviewWindowController.swift")

        let source = try String(contentsOf: fileURL, encoding: .utf8)
        let nonCommentCode = source
            .split(separator: "\n", omittingEmptySubsequences: false)
            .filter { !$0.trimmingCharacters(in: .whitespaces).hasPrefix("//") }
            .joined(separator: "\n")

        let forbiddenModifiers = [
            ".blur(",
            ".compositingGroup(",
            ".transition(.move(edge: .top))",
            "matchedGeometryEffect",
        ]
        for modifier in forbiddenModifiers {
            XCTAssertFalse(
                nonCommentCode.contains(modifier),
                "ApprovalDiffReviewWindowController.swift 严禁包含 macOS 26 红线修饰符: \(modifier)"
            )
        }
    }

    @MainActor
    func testDiffWindowAutoCollapsesNotchExpandsDefaultSizeAndMeasuresWideHorizontalLines() async throws {
        // 1) 默认尺寸更大（1180×760），并在小屏下按 visibleFrame 安全收敛
        XCTAssertEqual(ApprovalDiffReviewWindowController.defaultWindowSize, NSSize(width: 1180, height: 760))
        let largeScreen = ApprovalDiffReviewWindowController.clampedDefaultSize(
            for: NSRect(x: 0, y: 0, width: 2560, height: 1400)
        )
        XCTAssertEqual(largeScreen, NSSize(width: 1180, height: 760))

        let compactScreen = ApprovalDiffReviewWindowController.clampedDefaultSize(
            for: NSRect(x: 0, y: 0, width: 1200, height: 760)
        )
        XCTAssertEqual(compactScreen, NSSize(width: 1136, height: 696))

        // 2) 长代码行横向宽度测量大于常规视口，确保关闭自动换行时可以向右滚动
        let longCodeLine = GitDiffLine(
            id: 1,
            kind: .added,
            text: "        PcLoginGuideCacheEntry guideEntry = grabUserGuideService.queryPcLoginGuideCacheByOrderIdAndAccounts(request.getOrderId(), guideAccounts, sourceEnum);",
            oldLineNumber: nil,
            newLineNumber: 134
        )
        let dualWidth = ApprovalDiffReviewView.requiredHorizontalContentWidth(
            for: [longCodeLine],
            usesSingleGutter: false
        )
        let singleWidth = ApprovalDiffReviewView.requiredHorizontalContentWidth(
            for: [longCodeLine],
            usesSingleGutter: true
        )
        XCTAssertGreaterThan(dualWidth, 1000, "长 Java 代码行应测出 >1000pt 宽度以驱动横向滚动")
        XCTAssertGreaterThan(dualWidth, singleWidth, "双列行号 gutter 宽度应大于单列行号")

        // 3) 弹出独立审阅窗口时应自动收起灵动岛（含审批与只读两种模式）
        let suiteName = "TrackBDeliveryReviewTests.autoCollapse.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suiteName)!
        defaults.removePersistentDomain(forName: suiteName)
        addTeardownBlock {
            defaults.removePersistentDomain(forName: suiteName)
        }
        let socketPath = "/tmp/agent-pulse-trackb-autocollapse-\(UUID().uuidString).sock"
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

        store.setExpanded(true)
        XCTAssertTrue(store.isExpanded)
        controller.showWaveDiff(
            title: "弹窗自动收起灵动岛",
            agentType: "pi",
            workspaceCwd: "/tmp",
            changes: [],
            store: store
        )
        XCTAssertFalse(store.isExpanded, "打开只读 Diff 窗口时灵动岛应自动收起")

        let request = InteractionRequest(
            requestId: "req-auto-collapse",
            kind: .permission,
            agentType: "pi",
            sessionId: "sess-ac",
            cwd: "/tmp",
            projectName: "demo",
            toolName: "bash",
            createdAt: 1_760_000_000_000,
            expiresAt: 0,
            command: "git push origin main",
            reason: "推送确认"
        )
        let target = ApprovalGitDiffTarget(repoPath: "/tmp", repoDisplayName: "demo", actionKind: .push)
        store.setExpanded(true)
        XCTAssertTrue(store.isExpanded)
        controller.show(request: request, target: target, store: store)
        XCTAssertFalse(store.isExpanded, "打开审批 Diff 窗口时灵动岛应自动收起")

        controller.close()
    }

    @MainActor
    func testDiffLineRowSoftWrappedLongMarkdownDoesNotUseFirstBaselineDividerAndRendersCleanly() throws {
        let diffWindowURL = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .appendingPathComponent("Sources/AgentPulseNotch/Views/ApprovalDiffReviewWindowController.swift")
        let source = try String(contentsOf: diffWindowURL, encoding: .utf8)
        XCTAssertFalse(
            source.contains("HStack(alignment: .firstTextBaseline"),
            "diffLineRow 严禁使用 .firstTextBaseline 搭配无高度竖线，否则多行软折行文本会向下偏移并与下一行重叠"
        )

        let suiteName = "TrackBDeliveryReviewTests.softWrapOverlap.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suiteName)!
        defaults.removePersistentDomain(forName: suiteName)
        addTeardownBlock {
            defaults.removePersistentDomain(forName: suiteName)
        }
        let socketPath = "/tmp/agent-pulse-trackb-softwrap-\(UUID().uuidString).sock"
        let store = PulseStore(
            socketPath: socketPath,
            client: PulseSocketClient(socketPath: socketPath),
            userDefaults: defaults
        )

        let longChineseParagraphA = "2. 【建议 | 确定】DemoProducer.java:47 丢弃了发送结果。当开关关闭时返回失败而不抛异常，仓内同类实现都判断结果为空或失败，最坏会导致状态已标记完成而事件永久丢失，应按同类写法判断结果并抛异常。"
        let longChineseParagraphB = "3. 【建议 | 确定】NotifyService.java:143 下发引导仅按账号命中而不校验触发订单号，而上报链路要求触发订单号一致，同一账号存在多笔订单时可能把触发信息丢掉，建议显式携带触发订单号。"
        let shortParagraphC = "4. 范围外说明：原有日志级别非本次改动引入。"

        let session = ApprovalDiffReviewSession(userDefaults: defaults)
        let preview = FileDiffPreview(
            relativePath: "docs/review-notes.md",
            lines: [
                GitDiffLine(id: 0, kind: .meta, text: "非 Git 仓库文件 · 只读内容预览", oldLineNumber: nil, newLineNumber: nil),
                GitDiffLine(id: 1, kind: .context, text: longChineseParagraphA, oldLineNumber: 6, newLineNumber: 6),
                GitDiffLine(id: 2, kind: .context, text: longChineseParagraphB, oldLineNumber: 7, newLineNumber: 7),
                GitDiffLine(id: 3, kind: .context, text: shortParagraphC, oldLineNumber: 8, newLineNumber: 8),
            ],
            addedCount: 0,
            removedCount: 0,
            isTruncated: false,
            isUntracked: false,
            emptyReason: nil
        )
        let file = ApprovalChangedFileItem(
            relativePath: "docs/review-notes.md",
            statusCode: "P",
            addedCount: 0,
            removedCount: 0,
            preview: preview
        )
        session.snapshot = ApprovalRepoDiffSnapshot(
            repoPath: "/tmp",
            repoDisplayName: "tmp",
            scopeLabel: "本轮代码改动",
            commitSummary: nil,
            files: [file],
            emptyReason: nil,
            totalFileCount: 1,
            maxLinesPerFileLimit: 1000
        )
        session.selectedFilePath = file.relativePath

        let view = ApprovalDiffReviewView(
            session: session,
            store: store,
            mode: .waveReview(
                title: "多行软折行回归",
                agentType: "pi",
                workspaceCwd: "/tmp",
                changes: [],
                silentRisk: nil,
                preferredAgentType: "pi",
                onCopyHandoff: nil
            ),
            onReload: {}
        )
        .frame(width: 960, height: 600)
        .environment(\.colorScheme, .dark)

        let renderer = ImageRenderer(content: view)
        renderer.scale = 1.0
        XCTAssertNotNil(renderer.cgImage, "多行中英混排 Markdown 软折行视图应正常离屏渲染")
    }

    // MARK: - Multi-Repo Approval Review & Disambiguation

    func testExtractInspectableGitReposAndLoadMultiRepoChangesIsolatePerRepoTargets() async throws {
        let parentDir = try makeTempDir(prefix: "vigil-multirepo-approval")
        let repoA = parentDir.appendingPathComponent("repoA", isDirectory: true)
        let repoB = parentDir.appendingPathComponent("repoB", isDirectory: true)
        let remoteB = parentDir.appendingPathComponent("remoteB.git", isDirectory: true)
        try FileManager.default.createDirectory(at: repoA, withIntermediateDirectories: true)
        try FileManager.default.createDirectory(at: repoB, withIntermediateDirectories: true)
        try FileManager.default.createDirectory(at: remoteB, withIntermediateDirectories: true)

        try runGitSync(in: remoteB, ["init", "--bare"])
        for repo in [repoA, repoB] {
            try runGitSync(in: repo, ["init"])
            try runGitSync(in: repo, ["config", "user.email", "vigil@example.com"])
            try runGitSync(in: repo, ["config", "user.name", "Vigil Test"])
        }

        let srcA = repoA.appendingPathComponent("src", isDirectory: true)
        try FileManager.default.createDirectory(at: srcA, withIntermediateDirectories: true)
        try "let a = 1\n".write(to: srcA.appendingPathComponent("A.swift"), atomically: true, encoding: .utf8)
        try "let noise = 1\n".write(to: repoA.appendingPathComponent("OtherA.swift"), atomically: true, encoding: .utf8)
        try runGitSync(in: repoA, ["add", "."])
        try runGitSync(in: repoA, ["commit", "-m", "init A"])

        try "let b = 1\n".write(to: repoB.appendingPathComponent("B.swift"), atomically: true, encoding: .utf8)
        try runGitSync(in: repoB, ["add", "."])
        try runGitSync(in: repoB, ["commit", "-m", "init B"])
        try runGitSync(in: repoB, ["remote", "add", "origin", remoteB.path])
        try runGitSync(in: repoB, ["push", "-u", "origin", "HEAD"])

        // 1) 单命令 cd repoA ... && cd ../repoB ...
        let cdChainCmd = "cd \"\(repoA.path)\" && git add -A && git commit -m \"feat A\" && cd ../repoB && git add -A && git commit -m \"feat B\""
        let cdTargets = ApprovalGitDiffInspector.extractInspectableGitRepos(
            command: cdChainCmd,
            fallbackCwd: parentDir.path
        )
        XCTAssertEqual(cdTargets.count, 2)
        XCTAssertEqual(cdTargets[0].repoDisplayName, "repoA")
        XCTAssertEqual(cdTargets[1].repoDisplayName, "repoB")
        XCTAssertTrue(cdTargets[0].stagesAll)
        XCTAssertTrue(cdTargets[1].stagesAll)

        // 2) git -C repoA add/commit && git -C repoB push（验证 pathspec 不互串且 push 忽略脏工作区）
        try "let a = 2\n".write(to: srcA.appendingPathComponent("A.swift"), atomically: true, encoding: .utf8)
        try "let noise = 2\n".write(to: repoA.appendingPathComponent("OtherA.swift"), atomically: true, encoding: .utf8)
        try "let b = 2\n".write(to: repoB.appendingPathComponent("B.swift"), atomically: true, encoding: .utf8)
        try runGitSync(in: repoB, ["add", "B.swift"])
        try runGitSync(in: repoB, ["commit", "-m", "feat: update B"])
        try "let dirty = true\n".write(to: repoB.appendingPathComponent("DirtyLocal.swift"), atomically: true, encoding: .utf8)

        let gitCCmd = "git -C \"\(repoA.path)\" add src/A.swift && git -C \"\(repoA.path)\" commit -m \"a\" && git -C \"\(repoB.path)\" push origin HEAD"
        let gitCTargets = ApprovalGitDiffInspector.extractInspectableGitRepos(
            command: gitCCmd,
            fallbackCwd: "/tmp"
        )
        XCTAssertEqual(gitCTargets.count, 2)
        XCTAssertEqual(gitCTargets[0].actionKind, .commit)
        XCTAssertEqual(gitCTargets[0].explicitPaths.count, 1)
        XCTAssertTrue(gitCTargets[0].explicitPaths[0].hasSuffix("/src/A.swift"))
        XCTAssertEqual(gitCTargets[1].actionKind, .push)
        XCTAssertFalse(gitCTargets[1].includesWorkingTreeAction)
        XCTAssertTrue(gitCTargets[1].explicitPaths.isEmpty)

        let snapshot = await ApprovalGitDiffInspector.loadMultiRepoChanges(
            targets: gitCTargets,
            maxFiles: 40,
            maxLinesPerFile: 200
        )
        XCTAssertTrue(snapshot.isMultiRepo)
        XCTAssertEqual(snapshot.repoGroups.count, 2)
        let displayPaths = Set(snapshot.files.map(\.relativePath))
        XCTAssertEqual(displayPaths, ["repoA/src/A.swift", "repoB/B.swift"])
        XCTAssertTrue(snapshot.commitSummary?.contains("feat: update B") == true)
    }

    func testDisambiguateRepoDisplayNamesHandlesDuplicateBasenames() {
        let names = ApprovalGitDiffInspector.disambiguateRepoDisplayNames(for: [
            "/Users/dev/alpha/app",
            "/Users/dev/beta/app",
            "/Users/dev/gamma/lib",
        ])
        XCTAssertEqual(names["/Users/dev/alpha/app"], "alpha/app")
        XCTAssertEqual(names["/Users/dev/beta/app"], "beta/app")
        XCTAssertEqual(names["/Users/dev/gamma/lib"], "lib")
    }

    @MainActor
    func testMultiRepoApprovalDiffReviewViewRendersOffscreenWithoutCrash() throws {
        let suiteName = "TrackBDeliveryReviewTests.multiRepoRender.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suiteName)!
        defaults.removePersistentDomain(forName: suiteName)
        addTeardownBlock {
            defaults.removePersistentDomain(forName: suiteName)
        }
        let socketPath = "/tmp/agent-pulse-trackb-multirepo-\(UUID().uuidString).sock"
        let store = PulseStore(
            socketPath: socketPath,
            client: PulseSocketClient(socketPath: socketPath),
            userDefaults: defaults
        )

        let fileA = ApprovalChangedFileItem(
            relativePath: "repoA/README.md",
            statusCode: "M",
            addedCount: 2,
            removedCount: 1,
            preview: FileDiffPreview(
                relativePath: "repoA/README.md",
                lines: [
                    GitDiffLine(id: 0, kind: .removed, text: "-old A", oldLineNumber: 1, newLineNumber: nil),
                    GitDiffLine(id: 1, kind: .added, text: "+new A", oldLineNumber: nil, newLineNumber: 1),
                ],
                addedCount: 2,
                removedCount: 1,
                isTruncated: false,
                isUntracked: false,
                emptyReason: nil
            ),
            repoRoot: "/tmp/parent/repoA",
            repoDisplayName: "repoA",
            repoRelativePath: "README.md",
            isCommitted: false
        )
        let fileB = ApprovalChangedFileItem(
            relativePath: "repoB/README.md",
            statusCode: "M",
            addedCount: 3,
            removedCount: 0,
            preview: FileDiffPreview(
                relativePath: "repoB/README.md",
                lines: [
                    GitDiffLine(id: 0, kind: .added, text: "+new B", oldLineNumber: nil, newLineNumber: 1),
                ],
                addedCount: 3,
                removedCount: 0,
                isTruncated: false,
                isUntracked: false,
                emptyReason: nil
            ),
            repoRoot: "/tmp/parent/repoB",
            repoDisplayName: "repoB",
            repoRelativePath: "README.md",
            isCommitted: true
        )

        let session = ApprovalDiffReviewSession(userDefaults: defaults)
        session.snapshot = ApprovalRepoDiffSnapshot(
            repoPath: "/tmp/parent/repoA",
            repoDisplayName: "2 个仓库",
            scopeLabel: "多仓改动",
            commitSummary: "[repoB] feat: bump B",
            files: [fileA, fileB],
            emptyReason: nil,
            totalFileCount: 2,
            maxLinesPerFileLimit: 1000,
            repoGroups: [
                ApprovalRepoDiffGroup(
                    repoRoot: "/tmp/parent/repoA",
                    repoDisplayName: "repoA",
                    scopeLabel: "本次待提交改动",
                    totalFileCount: 1,
                    addedLines: 2,
                    deletedLines: 1
                ),
                ApprovalRepoDiffGroup(
                    repoRoot: "/tmp/parent/repoB",
                    repoDisplayName: "repoB",
                    scopeLabel: "即将推送的提交改动",
                    commitSummary: "feat: bump B",
                    totalFileCount: 1,
                    addedLines: 3,
                    deletedLines: 0
                ),
            ]
        )
        session.selectedFilePath = fileB.relativePath

        let request = InteractionRequest(
            requestId: "req-multirepo-render",
            kind: .permission,
            agentType: "pi",
            sessionId: "sess-mr",
            cwd: "/tmp/parent",
            projectName: "parent",
            toolName: "bash",
            createdAt: 1_760_000_000_000,
            expiresAt: 0,
            command: "git -C /tmp/parent/repoA commit -m 'a' && git -C /tmp/parent/repoB push origin main",
            reason: "多仓确认"
        )
        let targets = [
            ApprovalGitDiffTarget(repoPath: "/tmp/parent/repoA", repoDisplayName: "repoA", actionKind: .commit),
            ApprovalGitDiffTarget(repoPath: "/tmp/parent/repoB", repoDisplayName: "repoB", actionKind: .push, includesWorkingTreeAction: false, includesPush: true),
        ]
        session.targets = targets

        let view = ApprovalDiffReviewView(
            session: session,
            store: store,
            mode: .approval(request: request, targets: targets),
            onReload: {}
        )
        .frame(width: 1040, height: 640)
        .environment(\.colorScheme, .dark)

        let renderer = ImageRenderer(content: view)
        renderer.scale = 1.0
        XCTAssertNotNil(renderer.cgImage, "多仓审阅窗应正常离屏渲染")
    }

    @MainActor
    func testApprovalDiffReviewWindowUsesNonActivatingFullScreenAuxiliaryPanel() throws {
        XCTAssertTrue(
            ApprovalDiffReviewWindow.isSubclass(of: NSPanel.self),
            "ApprovalDiffReviewWindow 必须继承自 NSPanel 以避免全屏 Space 切屏"
        )
        XCTAssertTrue(
            ApprovalDiffReviewWindowController.panelStyleMask.contains(.nonactivatingPanel),
            "panelStyleMask 必须包含 .nonactivatingPanel"
        )
        XCTAssertTrue(
            ApprovalDiffReviewWindowController.panelCollectionBehavior.contains(.moveToActiveSpace),
            "panelCollectionBehavior 必须包含 .moveToActiveSpace"
        )
        XCTAssertTrue(
            ApprovalDiffReviewWindowController.panelCollectionBehavior.contains(.fullScreenAuxiliary),
            "panelCollectionBehavior 必须包含 .fullScreenAuxiliary"
        )
        XCTAssertEqual(
            ApprovalDiffReviewWindowController.panelLevel,
            .floating,
            "panelLevel 必须为 .floating"
        )

        let panel = ApprovalDiffReviewWindow(
            contentRect: NSRect(x: 0, y: 0, width: 760, height: 480),
            styleMask: ApprovalDiffReviewWindowController.panelStyleMask,
            backing: .buffered,
            defer: true
        )
        XCTAssertTrue(panel.canBecomeKey, "Diff 审阅面板必须可以成为 key window 以响应快捷键与输入框")
        XCTAssertFalse(panel.canBecomeMain, "Diff 审阅面板不应成为 main window 以避免触发 Space 切换")

        let fileURL = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .appendingPathComponent("Sources/AgentPulseNotch/Views/ApprovalDiffReviewWindowController.swift")
        let source = try String(contentsOf: fileURL, encoding: .utf8)
        let nonCommentCode = source
            .split(separator: "\n", omittingEmptySubsequences: false)
            .filter { !$0.trimmingCharacters(in: .whitespaces).hasPrefix("//") }
            .joined(separator: "\n")

        XCTAssertFalse(
            nonCommentCode.contains("NSApp?.activate(ignoringOtherApps: true)"),
            "严禁调用 NSApp?.activate(ignoringOtherApps: true)，否则会在全屏 Space 下触发切屏"
        )
        XCTAssertFalse(
            nonCommentCode.contains("NSApp.activate(ignoringOtherApps: true)"),
            "严禁调用 NSApp.activate(ignoringOtherApps: true)，否则会在全屏 Space 下触发切屏"
        )
        XCTAssertTrue(
            nonCommentCode.contains("hidesOnDeactivate = false"),
            "Diff 审阅面板必须设置 hidesOnDeactivate = false"
        )
        XCTAssertTrue(
            nonCommentCode.contains("!targetWindow.isOnActiveSpace")
                && nonCommentCode.contains("targetWindow.orderOut(nil)"),
            "复用位于其他 Space 的可见面板前必须先 orderOut(nil) 再迁回当前 Space"
        )
        XCTAssertTrue(
            nonCommentCode.contains("targetWindow.orderFrontRegardless()")
                && nonCommentCode.contains("targetWindow.makeKey()"),
            "必须使用 orderFrontRegardless() + makeKey() 替代 activate + makeKeyAndOrderFront"
        )
    }
}
