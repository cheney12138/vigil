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
}
