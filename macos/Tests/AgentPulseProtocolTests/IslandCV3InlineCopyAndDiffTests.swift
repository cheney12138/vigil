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
            VigilDiffActionButton(title: "看 Diff", action: {})
            VigilDiffActionButton(title: "收起 Diff", isActive: true, action: {})
        }
        .padding(8)
        .background(Color.black)
        .environment(\.colorScheme, .dark)

        let controlsHost = NSHostingView(rootView: controlsView)
        controlsHost.frame = NSRect(x: 0, y: 0, width: 360, height: 48)
        controlsHost.layoutSubtreeIfNeeded()
        XCTAssertGreaterThan(controlsHost.fittingSize.width, 0)
        XCTAssertGreaterThan(controlsHost.fittingSize.height, 0)
    }
}
