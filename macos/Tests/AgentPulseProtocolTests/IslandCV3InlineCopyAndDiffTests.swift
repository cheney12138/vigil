import AppKit
import SwiftUI
import XCTest
@testable import AgentPulseNotch

final class IslandCV3InlineCopyAndDiffTests: XCTestCase {

    // MARK: - 1. InlineCopyableTextBuilder Matching

    func testFindMatchesDetectsBranchesHashesFilesBackticksAndURLs() {
        let text = "参考 https://example.com/docs/spec.md?v=1。已在 `npm run typecheck` 通过后将 NotchGeometry.swift 和 live-daemon.ts 提交到 feat/island-layout-polish（commit a5fe4773c3），另一分支 feature/foo-123/bar。"
        let matches = InlineCopyableTextBuilder.findMatches(in: text)

        XCTAssertEqual(
            matches.map(\.displayText),
            [
                "https://example.com/docs/spec.md?v=1",
                "npm run typecheck",
                "NotchGeometry.swift",
                "live-daemon.ts",
                "feat/island-layout-polish",
                "a5fe4773c3",
                "feature/foo-123/bar",
            ]
        )
        XCTAssertEqual(
            matches.map(\.copyValue),
            [
                "https://example.com/docs/spec.md?v=1",
                "npm run typecheck",
                "NotchGeometry.swift",
                "live-daemon.ts",
                "feat/island-layout-polish",
                "a5fe4773c3",
                "feature/foo-123/bar",
            ]
        )
        XCTAssertEqual(matches.map(\.isExternalURL), [true, false, false, false, false, false, false])
    }

    func testExternalURLTrimsTrailingChineseAndASCIIPunctuation() {
        let text = "见“https://example.com/a/b。”、以及 (https://example.com/c/d)];"
        let matches = InlineCopyableTextBuilder.findMatches(in: text)
        XCTAssertEqual(
            matches.map(\.copyValue),
            ["https://example.com/a/b", "https://example.com/c/d"]
        )
        XCTAssertTrue(matches.allSatisfy(\.isExternalURL))

        let trailingText = "详情见 https://example.com/guide。下一步继续检查。"
        let trailingMatches = InlineCopyableTextBuilder.findMatches(in: trailingText)
        XCTAssertEqual(trailingMatches.map(\.copyValue), ["https://example.com/guide"])
    }

    func testBranchTrimsTrailingPunctuationAndDoesNotDoubleMatchInsideURLOrBackticks() {
        let text = "分支 feat/island-c-v3/，详见 `fix/nested-hash-a5fe4773c3` 或 https://github.com/org/repo/tree/feat/demo/NotchGeometry.swift。"
        let matches = InlineCopyableTextBuilder.findMatches(in: text)
        XCTAssertEqual(
            matches.map(\.displayText),
            [
                "feat/island-c-v3",
                "fix/nested-hash-a5fe4773c3",
                "https://github.com/org/repo/tree/feat/demo/NotchGeometry.swift",
            ]
        )
        XCTAssertEqual(matches.map(\.isExternalURL), [false, false, true])
    }

    func testNegativeCasesDoNotFalseMatch() {
        let text = "This feature has decimal 1234567 and word deadbeef and version 0.2.5.2 and 123.json and empty `  `."
        let matches = InlineCopyableTextBuilder.findMatches(in: text)
        XCTAssertTrue(matches.isEmpty, "不应误匹配普通词/纯数字/纯字母hex/版本号，实际命中: \(matches.map(\.displayText))")
    }

    func testChineseTextHuggingTokensStillMatches() {
        let text = "修改了NotchGeometry.swift并提交a5fe4773c3到feat/polish-v3完成"
        let matches = InlineCopyableTextBuilder.findMatches(in: text)
        XCTAssertEqual(
            matches.map(\.displayText),
            ["NotchGeometry.swift", "a5fe4773c3", "feat/polish-v3"]
        )
    }

    // MARK: - 2. URL Roundtrip & AttributedString Building

    func testDecodeCopyValueRoundtripWithSpecialCharacters() throws {
        let samples = [
            "feat/island-layout-polish",
            "feature/foo-123/bar",
            "a5fe4773c3",
            "NotchGeometry.swift",
            "git diff HEAD~1 --stat",
            "a+b&c=d",
        ]

        for sample in samples {
            let attr = InlineCopyableTextBuilder.buildAttributedString(
                from: "`\(sample)`",
                baseFont: NotchTypography.subagentDetail,
                baseColor: PulsePalette.bodyText,
                monoFont: .system(size: 12, weight: .medium, design: .monospaced)
            )
            let link = attr.runs.compactMap(\.link).first
            let decoded = link.flatMap { InlineCopyableTextBuilder.decodeCopyValue(from: $0) }
            XCTAssertEqual(decoded, sample, "roundtrip 应完整保留特殊字符: \(sample)")
        }

        let httpURL = try XCTUnwrap(URL(string: "https://example.com?v=abc"))
        XCTAssertNil(InlineCopyableTextBuilder.decodeCopyValue(from: httpURL))
    }

    func testBuildAttributedStringHandlesQuotesAndEllipsis() {
        let normal = InlineCopyableTextBuilder.buildAttributedString(
            from: "已更新 WaveCardView.swift",
            baseFont: NotchTypography.subagentDetail,
            baseColor: PulsePalette.bodyText,
            monoFont: .system(size: 12, weight: .medium, design: .monospaced),
            includeQuotes: true
        )
        let normalText = String(normal.characters)
        XCTAssertTrue(normalText.hasPrefix("“"))
        XCTAssertTrue(normalText.hasSuffix("”"))

        let truncated = InlineCopyableTextBuilder.buildAttributedString(
            from: "正在处理 PulseStore.swift…",
            baseFont: NotchTypography.subagentDetail,
            baseColor: PulsePalette.bodyText,
            monoFont: .system(size: 12, weight: .medium, design: .monospaced),
            includeQuotes: true
        )
        let truncatedText = String(truncated.characters)
        XCTAssertTrue(truncatedText.hasPrefix("“"))
        XCTAssertFalse(truncatedText.hasSuffix("”"))
    }

    func testLongIdentifiersInsertSoftBreaksForDisplayWhileKeepingCopyValueClean() throws {
        let sample = "我来核实细节：A7 路由（状态实现 → AbstractBusinessService.payNotify），分支 feature/UFIIP-2025-97063133/add-taxi-coupon-location。"
        let attr = InlineCopyableTextBuilder.buildAttributedString(
            from: sample,
            baseFont: NotchTypography.subagentDetail,
            baseColor: PulsePalette.bodyText,
            monoFont: .system(size: 12, weight: .medium, design: .monospaced),
            includeQuotes: true
        )
        let rendered = String(attr.characters)
        XCTAssertTrue(
            rendered.contains("Abstract\u{200B}Business\u{200B}Service.\u{200B}pay\u{200B}Notify"),
            "超长 Java 类名方法名应插入零宽软断点以避免上一行右侧留白: \(rendered)"
        )
        XCTAssertEqual(
            rendered.replacingOccurrences(of: "\u{200B}", with: ""),
            "“\(sample)”"
        )

        let branchLink = try XCTUnwrap(attr.runs.compactMap(\.link).first)
        let decodedCopy = InlineCopyableTextBuilder.decodeCopyValue(from: branchLink)
        XCTAssertEqual(decodedCopy, "feature/UFIIP-2025-97063133/add-taxi-coupon-location")
        XCTAssertFalse(decodedCopy?.contains("\u{200B}") ?? true, "复制出的分支名绝不能混入零宽字符")
    }

    func testCJKParagraphsUseJustifiedAlignmentEliminatingTrailingGapWhileEnglishStaysLeft() throws {
        let cjkMixed = "5 组 TS 测试已全部跑通 (96/96)，com.agentpulse.daemon 已重启生效 (PID 56887)，正等待 mcak dev && mcak doctor 完成 Vigil.app 部署体检"
        let nsAttr = InlineCopyableTextBuilder.buildNSAttributedString(
            from: cjkMixed,
            baseFont: NSFont.systemFont(ofSize: 13.5, weight: .regular),
            baseColor: .white,
            monoFont: NSFont.monospacedSystemFont(ofSize: 12.5, weight: .medium),
            tokenColor: .systemBlue,
            lineSpacing: 3.0,
            includeQuotes: true
        )
        let paraStyle = try XCTUnwrap(nsAttr.attribute(.paragraphStyle, at: 0, effectiveRange: nil) as? NSParagraphStyle)
        XCTAssertEqual(paraStyle.alignment, .justified, "含中文混排段落应启用两端对齐以消除行尾空白")

        // 验证在 530pt 宽度下第一行贴满右边距（无 55pt 锯齿空白）
        let storage = NSTextStorage(attributedString: nsAttr)
        let container = NSTextContainer(size: NSSize(width: 530, height: CGFloat.greatestFiniteMagnitude))
        container.lineFragmentPadding = 0
        container.maximumNumberOfLines = 3
        container.lineBreakMode = .byTruncatingTail
        let lm = NSLayoutManager()
        lm.addTextContainer(container)
        storage.addLayoutManager(lm)
        lm.ensureLayout(for: container)

        var firstLineWidth: CGFloat = 0
        lm.enumerateLineFragments(forGlyphRange: lm.glyphRange(for: container)) { _, usedRect, _, _, stop in
            firstLineWidth = usedRect.width
            stop.pointee = true
        }
        XCTAssertGreaterThanOrEqual(firstLineWidth, 526, "第一行应两端对齐贴满 530pt 容器右边距，实际 \(firstLineWidth)")

        // 纯英文段落应维持左对齐避免拉出大空格河
        let pureEnglish = "Fixed ApprovalDiffReviewWindowController nonactivatingPanel behavior across fullscreen Spaces"
        let engAttr = InlineCopyableTextBuilder.buildNSAttributedString(
            from: pureEnglish,
            baseFont: NSFont.systemFont(ofSize: 13.5, weight: .regular),
            baseColor: .white,
            monoFont: NSFont.monospacedSystemFont(ofSize: 12.5, weight: .medium),
            tokenColor: .systemBlue,
            lineSpacing: 3.0,
            includeQuotes: false
        )
        let engStyle = try XCTUnwrap(engAttr.attribute(.paragraphStyle, at: 0, effectiveRange: nil) as? NSParagraphStyle)
        XCTAssertEqual(engStyle.alignment, .left, "纯英文段落应维持左对齐")
    }

    // MARK: - 3. Offscreen Rendering

    @MainActor
    func testInlineCopyableTextAndDiffActionViewsRenderOffscreen() {
        let inlineView = InlineCopyableText(
            text: "已修改 NotchGeometry.swift，分支 feat/island-layout-polish，提交 a5fe4773c3，参考 https://example.com/spec。",
            includeQuotes: true,
            onCopyToken: { _ in }
        )
        .frame(width: 380)
        .padding(8)
        .background(Color.black)
        .environment(\.colorScheme, .dark)

        let inlineHost = NSHostingView(rootView: inlineView)
        inlineHost.frame = NSRect(x: 0, y: 0, width: 380, height: 120)
        inlineHost.layoutSubtreeIfNeeded()
        XCTAssertGreaterThan(inlineHost.fittingSize.height, 0)

        let controlsView = HStack(spacing: 8) {
            VigilDiffActionBadge(title: "看 Diff")
            VigilDiffActionBadge(title: "看 Diff", isActive: true, isHovered: true)
            VigilDiffActionBadge(title: "看 Diff", isSecondary: true)
            VigilDiffActionBadge(title: "收起 Diff", isActive: true, isHovered: true, isSecondary: true)
            VigilDiffActionButton(title: "看 Diff", action: {})
            VigilDiffActionButton(title: "收起 Diff", isActive: true, action: {})
            VigilDiffActionButton(title: "看 Diff", isSecondary: true, action: {})
        }
        .padding(8)
        .background(Color.black)
        .environment(\.colorScheme, .dark)

        let controlsHost = NSHostingView(rootView: controlsView)
        controlsHost.frame = NSRect(x: 0, y: 0, width: 520, height: 48)
        controlsHost.layoutSubtreeIfNeeded()
        XCTAssertGreaterThan(controlsHost.fittingSize.width, 0)
        XCTAssertGreaterThan(controlsHost.fittingSize.height, 0)
    }

    @MainActor
    func testFindMatchesCacheAndJustifiedInlineTextNSViewHeightMemoization() {
        InlineCopyableTextBuilder.clearFindMatchesCacheForTesting()
        let sample = "已在 `npm run typecheck` 通过后更新 InlineCopyableText.swift，提交 a5fe4773c3。"
        let first = InlineCopyableTextBuilder.findMatches(in: sample)
        let second = InlineCopyableTextBuilder.findMatches(in: sample)
        XCTAssertEqual(first, second)
        XCTAssertEqual(second.map(\.copyValue), ["npm run typecheck", "InlineCopyableText.swift", "a5fe4773c3"])

        let view = JustifiedInlineTextNSView(frame: NSRect(x: 0, y: 0, width: 320, height: 60))
        let baseFont = NSFont.systemFont(ofSize: 12, weight: .regular)
        let monoFont = NSFont.monospacedSystemFont(ofSize: 12, weight: .medium)
        let baseColor = NSColor(srgbRed: 0.8, green: 0.82, blue: 0.86, alpha: 1.0)
        let tokenColor = NSColor(srgbRed: 0.35, green: 0.65, blue: 1.0, alpha: 1.0)

        view.updateContent(
            text: sample,
            baseFont: baseFont,
            baseColor: baseColor,
            monoFont: monoFont,
            tokenColor: tokenColor,
            lineLimit: 3,
            lineSpacing: 3.0,
            includeQuotes: true
        )
        let h1 = view.measureHeight(forWidth: 200.2)
        let h1Quantized = view.measureHeight(forWidth: 200.1)
        XCTAssertEqual(h1, h1Quantized)

        // Repeating updateContent with equivalent color/font instances must stay stable.
        view.updateContent(
            text: sample,
            baseFont: baseFont,
            baseColor: baseColor,
            monoFont: monoFont,
            tokenColor: tokenColor,
            lineLimit: 3,
            lineSpacing: 3.0,
            includeQuotes: true
        )
        XCTAssertEqual(view.measureHeight(forWidth: 200.2), h1)

        // Changing content must invalidate cached height.
        let longer = String(repeating: sample, count: 4)
        view.updateContent(
            text: longer,
            baseFont: baseFont,
            baseColor: baseColor,
            monoFont: monoFont,
            tokenColor: tokenColor,
            lineLimit: 6,
            lineSpacing: 3.0,
            includeQuotes: false
        )
        XCTAssertGreaterThan(view.measureHeight(forWidth: 200.2), h1)
    }

    func testFileDiffReaderPathInspectionCachesHandleHitsAndClearing() throws {
        FileDiffReader.clearPathInspectionCachesForTesting()
        let tempRoot = FileManager.default.temporaryDirectory
            .appendingPathComponent("vigil-cache-test-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: tempRoot, withIntermediateDirectories: true)
        defer {
            try? FileManager.default.removeItem(at: tempRoot)
            FileDiffReader.clearPathInspectionCachesForTesting()
        }

        // Negative miss for .git ancestor is cached until cleared.
        XCTAssertNil(FileDiffReader.nearestGitAncestorDir(for: tempRoot.path))
        let dotGit = tempRoot.appendingPathComponent(".git", isDirectory: true)
        try FileManager.default.createDirectory(at: dotGit, withIntermediateDirectories: true)
        XCTAssertNil(FileDiffReader.nearestGitAncestorDir(for: tempRoot.path))

        FileDiffReader.clearPathInspectionCachesForTesting()
        XCTAssertNotNil(FileDiffReader.nearestGitAncestorDir(for: tempRoot.path))
    }
}
