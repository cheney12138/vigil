import AppKit
import SwiftUI
import XCTest

@testable import AgentPulseNotch

final class M7FlightRecorderUITests: XCTestCase {

    // MARK: - 1. Plain-Chinese Anchor Titles & Formatting

    func testPlainChineseAnchorTitlesAndZeroJargon() {
        XCTAssertEqual(WaveFlightRecorderPresentation.anchorKindTitle(.waveStart), "本轮动手前")
        XCTAssertEqual(WaveFlightRecorderPresentation.anchorKindTitle(.preCompact), "长对话整理前")
        XCTAssertEqual(WaveFlightRecorderPresentation.anchorKindTitle(.preSubagentMerge), "子任务改动前")
        XCTAssertEqual(WaveFlightRecorderPresentation.anchorKindTitle(.preImmuneAction), "高危拦截前")

        let waveStartEntry = FlightAnchorEntry(
            checkpointId: "cp-start",
            waveId: "w-1",
            anchorKind: .waveStart,
            label: "波次开始 · 旧标签"
        )
        XCTAssertEqual(WaveFlightRecorderPresentation.anchorDisplayTitle(waveStartEntry), "本轮动手前")

        let preCompactWithPercent = FlightAnchorEntry(
            checkpointId: "cp-compact",
            waveId: "w-1",
            anchorKind: .preCompact,
            label: "压缩前 · 上下文 41%"
        )
        XCTAssertEqual(WaveFlightRecorderPresentation.anchorDisplayTitle(preCompactWithPercent), "长对话整理前")

        let subagentWithRole = FlightAnchorEntry(
            checkpointId: "cp-sub-1",
            waveId: "w-1",
            anchorKind: .preSubagentMerge,
            label: "子任务合流前 · ui"
        )
        XCTAssertEqual(WaveFlightRecorderPresentation.anchorDisplayTitle(subagentWithRole), "「ui」改动前")

        let subagentWithHyphenRole = FlightAnchorEntry(
            checkpointId: "cp-sub-2",
            waveId: "w-1",
            anchorKind: .preSubagentMerge,
            label: "子任务合流前 · ui-polish"
        )
        XCTAssertEqual(WaveFlightRecorderPresentation.anchorDisplayTitle(subagentWithHyphenRole), "「ui-polish」改动前")

        let subagentWithoutRole = FlightAnchorEntry(
            checkpointId: "cp-sub-3",
            waveId: "w-1",
            anchorKind: .preSubagentMerge,
            label: "合流前"
        )
        XCTAssertEqual(WaveFlightRecorderPresentation.anchorDisplayTitle(subagentWithoutRole), "子任务改动前")

        let immuneEntry = FlightAnchorEntry(
            checkpointId: "cp-immune",
            waveId: "w-1",
            anchorKind: .preImmuneAction,
            label: "熔断前 · shadow_loop_breaker"
        )
        XCTAssertEqual(WaveFlightRecorderPresentation.anchorDisplayTitle(immuneEntry), "高危拦截前")

        let bannedJargon = [
            "黑匣子",
            "锚点",
            "波次开始",
            "压缩前",
            "合流前",
            "熔断前",
            "条事件",
            "净身续跑包",
            "上下文 41%",
        ]
        let allDisplayedTitles = [
            WaveFlightRecorderPresentation.anchorKindTitle(.waveStart),
            WaveFlightRecorderPresentation.anchorKindTitle(.preCompact),
            WaveFlightRecorderPresentation.anchorKindTitle(.preSubagentMerge),
            WaveFlightRecorderPresentation.anchorKindTitle(.preImmuneAction),
            WaveFlightRecorderPresentation.anchorDisplayTitle(waveStartEntry),
            WaveFlightRecorderPresentation.anchorDisplayTitle(preCompactWithPercent),
            WaveFlightRecorderPresentation.anchorDisplayTitle(subagentWithRole),
            WaveFlightRecorderPresentation.anchorDisplayTitle(subagentWithHyphenRole),
            WaveFlightRecorderPresentation.anchorDisplayTitle(subagentWithoutRole),
            WaveFlightRecorderPresentation.anchorDisplayTitle(immuneEntry),
        ]
        for title in allDisplayedTitles {
            for jargon in bannedJargon {
                XCTAssertFalse(title.contains(jargon), "展示文案不应包含内部术语「\(jargon)」: \(title)")
            }
        }
    }

    func testShortTimeAndCompactDeltaFormatting() {
        let gmt = TimeZone(secondsFromGMT: 0)!
        XCTAssertEqual(
            WaveFlightRecorderPresentation.formatShortTime(3_661_000, timeZone: gmt),
            "01:01"
        )
        XCTAssertEqual(WaveFlightRecorderPresentation.formatShortTime(0, timeZone: gmt), "--:--")
        XCTAssertEqual(WaveFlightRecorderPresentation.formatShortTime(.nan, timeZone: gmt), "--:--")

        let waveStartWithDiff = FlightAnchorEntry(
            checkpointId: "cp-start",
            waveId: "w-1",
            anchorKind: .waveStart,
            diffFromPrev: FlightAnchorDiffSummary(changedFileCount: 3)
        )
        XCTAssertNil(WaveFlightRecorderPresentation.anchorCompactDeltaText(waveStartWithDiff))

        let noCodeDiffEntry = FlightAnchorEntry(
            checkpointId: "cp-nodiff",
            waveId: "w-1",
            anchorKind: .preCompact,
            noCodeDiff: true,
            diffFromPrev: FlightAnchorDiffSummary(changedFileCount: 2)
        )
        XCTAssertNil(WaveFlightRecorderPresentation.anchorCompactDeltaText(noCodeDiffEntry))

        let zeroChangedEntry = FlightAnchorEntry(
            checkpointId: "cp-zero",
            waveId: "w-1",
            anchorKind: .preCompact,
            noCodeDiff: false,
            diffFromPrev: FlightAnchorDiffSummary(changedFileCount: 0)
        )
        XCTAssertNil(WaveFlightRecorderPresentation.anchorCompactDeltaText(zeroChangedEntry))

        let changedEntry = FlightAnchorEntry(
            checkpointId: "cp-changed",
            waveId: "w-1",
            anchorKind: .preCompact,
            noCodeDiff: false,
            diffFromPrev: FlightAnchorDiffSummary(changedFileCount: 4)
        )
        XCTAssertEqual(WaveFlightRecorderPresentation.anchorCompactDeltaText(changedEntry), "改 4 文件")
    }

    // MARK: - 2. Distinct Selectable Anchors & Deduplication

    func testDistinctSelectableAnchorsDeduplicates175257SameTreeShaAndNoCodeDiff() {
        // 复现 17:52:57 同一秒出现 wave_start 与 noCodeDiff=true 的 pre_compact 共享同一 treeSha 的场景
        let duplicateTimestampMs: Double = 1_765_648_377_000 // 17:52:57 UTC
        let sharedSha = "tree-sha-175257"

        let waveStart = FlightAnchorEntry(
            checkpointId: "cp-wave-start",
            waveId: "w-dup",
            anchorKind: .waveStart,
            label: "波次开始",
            capturedAt: duplicateTimestampMs,
            treeSha: sharedSha,
            noCodeDiff: false
        )
        let replayPreCompact = FlightAnchorEntry(
            checkpointId: "cp-compact-replay",
            waveId: "w-dup",
            anchorKind: .preCompact,
            label: "压缩前 · 上下文 41%",
            capturedAt: duplicateTimestampMs,
            treeSha: sharedSha,
            noCodeDiff: true
        )

        // 无论输入顺序如何，都只保留 1 条，且优先保留 .waveStart
        let forwardResult = WaveFlightRecorderPresentation.distinctSelectableAnchors(
            from: [replayPreCompact, waveStart]
        )
        XCTAssertEqual(forwardResult.map(\.checkpointId), ["cp-wave-start"])

        let reverseResult = WaveFlightRecorderPresentation.distinctSelectableAnchors(
            from: [waveStart, replayPreCompact]
        )
        XCTAssertEqual(reverseResult.map(\.checkpointId), ["cp-wave-start"])

        // 同一非空 treeSha 的非 waveStart 条目之间，优先保留非 noCodeDiff 条目
        let realMerge = FlightAnchorEntry(
            checkpointId: "cp-merge-real",
            waveId: "w-dup",
            anchorKind: .preSubagentMerge,
            label: "子任务合流前 · ui",
            capturedAt: duplicateTimestampMs + 60_000,
            treeSha: "tree-sha-merge",
            noCodeDiff: false,
            diffFromPrev: FlightAnchorDiffSummary(changedFileCount: 2)
        )
        let duplicateImmune = FlightAnchorEntry(
            checkpointId: "cp-immune-dup",
            waveId: "w-dup",
            anchorKind: .preImmuneAction,
            label: "熔断前",
            capturedAt: duplicateTimestampMs + 120_000,
            treeSha: "tree-sha-merge",
            noCodeDiff: true
        )
        let dedupedNonStart = WaveFlightRecorderPresentation.distinctSelectableAnchors(
            from: [waveStart, duplicateImmune, realMerge]
        )
        XCTAssertEqual(dedupedNonStart.map(\.checkpointId), ["cp-merge-real", "cp-wave-start"])
    }

    func testDistinctSelectableAnchorsCapsAtThreeAndPreservesWaveStart() {
        let baseStart = FlightAnchorEntry(
            checkpointId: "cp-0-start",
            waveId: "w-cap",
            anchorKind: .waveStart,
            capturedAt: 1_000,
            treeSha: "sha-0"
        )
        let compact1 = FlightAnchorEntry(
            checkpointId: "cp-1-compact",
            waveId: "w-cap",
            anchorKind: .preCompact,
            capturedAt: 2_000,
            treeSha: "sha-1",
            noCodeDiff: false,
            diffFromPrev: FlightAnchorDiffSummary(changedFileCount: 1)
        )
        let merge2 = FlightAnchorEntry(
            checkpointId: "cp-2-merge",
            waveId: "w-cap",
            anchorKind: .preSubagentMerge,
            label: "子任务合流前 · api",
            capturedAt: 3_000,
            treeSha: "sha-2",
            noCodeDiff: false,
            diffFromPrev: FlightAnchorDiffSummary(changedFileCount: 2)
        )
        let immune3 = FlightAnchorEntry(
            checkpointId: "cp-3-immune",
            waveId: "w-cap",
            anchorKind: .preImmuneAction,
            capturedAt: 4_000,
            treeSha: "sha-3",
            noCodeDiff: false,
            diffFromPrev: FlightAnchorDiffSummary(changedFileCount: 3)
        )

        let selected = WaveFlightRecorderPresentation.distinctSelectableAnchors(
            from: [baseStart, compact1, merge2, immune3],
            maxCount: 3
        )
        XCTAssertEqual(selected.count, 3)
        XCTAssertEqual(selected.map(\.checkpointId), ["cp-3-immune", "cp-2-merge", "cp-0-start"])
        XCTAssertEqual(selected.last?.anchorKind, .waveStart)
    }

    // MARK: - 3. Offscreen Render Sanity (Single-Point & Multi-Point DeliveryReceiptStrip)

    @MainActor
    func testDeliveryReceiptStripRendersOffscreenInSinglePointAndMultiPointModes() {
        let receipt = DeliveryReceipt(
            verdict: "verified_pass",
            summary: "swift test 通过",
            mutatedSourceFiles: 2
        )
        let checkpoint = WaveCheckpointInfo(
            checkpointId: "cp-start",
            waveId: "wave-render",
            status: .ready,
            rollbackFileCount: 2,
            rollbackFiles: ["macos/Sources/A.swift", "macos/Sources/B.swift"],
            anchorCount: 2,
            latestAnchorKind: .preCompact,
            latestAnchorLabel: "压缩前 · 上下文 41%"
        )

        // 单锚点模式（与 M6 完全一致）
        let singlePointStrip = DeliveryReceiptStrip(
            receipt: receipt,
            handoffSummary: "ready",
            lineDelta: (added: 12, removed: 4),
            changedFileCount: 2,
            onToggleDiff: {},
            onCopyFollowUp: { _ in },
            onCopyHandoff: { _ in },
            checkpoint: checkpoint,
            onRollbackCheckpoint: {},
            onUndoRollback: {},
            flightAnchors: [
                FlightAnchorEntry(
                    checkpointId: "cp-start",
                    waveId: "wave-render",
                    anchorKind: .waveStart,
                    capturedAt: 1_765_647_000_000,
                    treeSha: "sha-start"
                ),
            ]
        )
        .frame(width: 480)
        .environment(\.colorScheme, .dark)

        let singleRenderer = ImageRenderer(content: singlePointStrip)
        singleRenderer.scale = 2.0
        XCTAssertNotNil(singleRenderer.cgImage, "单时间点 DeliveryReceiptStrip 应可正常离屏渲染")

        let singleHost = NSHostingView(rootView: singlePointStrip)
        singleHost.frame = NSRect(x: 0, y: 0, width: 480, height: 120)
        singleHost.layoutSubtreeIfNeeded()
        XCTAssertGreaterThan(singleHost.fittingSize.height, 0)

        // 多时间点模式（>= 2 个不同 treeSha 快照）
        let multiPointAnchors = [
            FlightAnchorEntry(
                checkpointId: "cp-compact",
                waveId: "wave-render",
                anchorKind: .preCompact,
                label: "压缩前 · 上下文 41%",
                capturedAt: 1_765_647_720_000,
                treeSha: "sha-compact",
                noCodeDiff: false,
                diffFromPrev: FlightAnchorDiffSummary(changedFileCount: 2)
            ),
            FlightAnchorEntry(
                checkpointId: "cp-start",
                waveId: "wave-render",
                anchorKind: .waveStart,
                label: "波次开始",
                capturedAt: 1_765_647_000_000,
                treeSha: "sha-start",
                noCodeDiff: false
            ),
        ]

        let multiPointStrip = DeliveryReceiptStrip(
            receipt: receipt,
            handoffSummary: "ready",
            lineDelta: (added: 24, removed: 6),
            changedFileCount: 2,
            onToggleDiff: {},
            onCopyFollowUp: { _ in },
            onCopyHandoff: { _ in },
            checkpoint: checkpoint,
            onRollbackCheckpoint: {},
            onUndoRollback: {},
            flightAnchors: multiPointAnchors,
            onOpenRollbackOptions: {},
            onRollbackToAnchor: { _, _ in },
            onPreviewAnchorDiff: { _ in }
        )
        .frame(width: 480)
        .environment(\.colorScheme, .dark)

        let multiRenderer = ImageRenderer(content: multiPointStrip)
        multiRenderer.scale = 2.0
        XCTAssertNotNil(multiRenderer.cgImage, "多时间点 DeliveryReceiptStrip 应可正常离屏渲染")

        let multiHost = NSHostingView(rootView: multiPointStrip)
        multiHost.frame = NSRect(x: 0, y: 0, width: 480, height: 180)
        multiHost.layoutSubtreeIfNeeded()
        XCTAssertGreaterThan(multiHost.fittingSize.height, 0)
    }

    // MARK: - 4. Static Source & macOS 26 Hygiene Scans

    func testConsolidatedFlightRecorderPassesSourceAndMacOS26HygieneScans() throws {
        let viewsDir = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .appendingPathComponent("Sources")
            .appendingPathComponent("AgentPulseNotch")
            .appendingPathComponent("Views")

        let presentationURL = viewsDir.appendingPathComponent("WaveFlightRecorderSection.swift")
        let presentationSource = try String(contentsOf: presentationURL, encoding: .utf8)
        let presentationCodeOnly = presentationSource
            .components(separatedBy: .newlines)
            .filter { !$0.trimmingCharacters(in: .whitespaces).hasPrefix("//") }
            .joined(separator: "\n")

        XCTAssertTrue(
            presentationCodeOnly.contains("maxCount: Int = 5")
        )

        XCTAssertFalse(
            presentationCodeOnly.contains("struct WaveFlightRecorderSection"),
            "WaveFlightRecorderSection.swift 不应再保留独立视图结构体"
        )

        let waveCardURL = viewsDir.appendingPathComponent("WaveCardView.swift")
        let waveCardSource = try String(contentsOf: waveCardURL, encoding: .utf8)
        XCTAssertFalse(
            waveCardSource.contains("WaveFlightRecorderSection("),
            "WaveCardView.swift 禁止再挂载 WaveFlightRecorderSection("
        )

        let forbiddenModifiersAndViews = [
            ".blur(",
            ".compositingGroup(",
            ".compositingGroup()",
            ".transition(.move(edge: .top))",
            "matchedGeometryEffect",
            "LinearGradient",
            ".textSelection(.enabled)",
            "TimelineView",
            "LazyVStack",
            ".menuStyle(.borderlessButton)",
            "withAnimation",
        ]

        for token in forbiddenModifiersAndViews {
            XCTAssertFalse(
                presentationCodeOnly.contains(token),
                "WaveFlightRecorderSection.swift 禁止出现 macOS 26 高风险或违规修饰符: \(token)"
            )
        }

        let forbiddenJargon = [
            "黑匣子",
            "锚点",
            "波次开始",
            "压缩前",
            "合流前",
            "熔断前",
            "条事件",
            "净身续跑包",
            "上下文 41%",
            "shadow_loop_breaker",
            "shadow_unverified_stop",
            "shadow_evidence_tamper",
            "0-Token",
            "L1-L3",
            "fileScope",
        ]

        for token in forbiddenJargon {
            XCTAssertFalse(
                presentationCodeOnly.contains(token),
                "WaveFlightRecorderSection.swift 非注释代码中禁止出现内部术语或禁用词: \(token)"
            )
        }

        // 检查 DeliveryReceiptStrip 内撤销相关代码不带 withAnimation 且不暴露禁用术语
        let sharedURL = viewsDir.appendingPathComponent("DrawerSharedComponents.swift")
        let sharedSource = try String(contentsOf: sharedURL, encoding: .utf8)
        if let startRange = sharedSource.range(of: "struct DeliveryReceiptStrip: View"),
           let endRange = sharedSource.range(of: "private func diffToggleButton", range: startRange.upperBound..<sharedSource.endIndex) {
            let receiptStripSlice = String(sharedSource[startRange.lowerBound..<endRange.lowerBound])
            let receiptStripCodeOnly = receiptStripSlice
                .components(separatedBy: .newlines)
                .filter { !$0.trimmingCharacters(in: .whitespaces).hasPrefix("//") }
                .joined(separator: "\n")
            XCTAssertFalse(
                receiptStripCodeOnly.contains("withAnimation"),
                "DeliveryReceiptStrip 中禁止使用 withAnimation 包裹高度切换"
            )
            for token in forbiddenJargon {
                XCTAssertFalse(
                    receiptStripCodeOnly.contains(token),
                    "DeliveryReceiptStrip 中禁止出现禁用术语: \(token)"
                )
            }
        } else {
            XCTFail("未能定位 DrawerSharedComponents.swift 中的 DeliveryReceiptStrip")
        }
    }

    // MARK: - 5. Default 5-Anchor Cap & FlightAnchorDiffResult Snapshot Conversion

    func testDistinctSelectableAnchorsDefaultsToFiveAndPreservesWaveStart() {
        let baseStart = FlightAnchorEntry(
            checkpointId: "cp-0-start",
            waveId: "w-5",
            anchorKind: .waveStart,
            capturedAt: 1_000,
            treeSha: "sha-0"
        )
        let anchors: [FlightAnchorEntry] = [baseStart] + (1...5).map { idx in
            FlightAnchorEntry(
                checkpointId: "cp-\(idx)",
                waveId: "w-5",
                anchorKind: .preCompact,
                capturedAt: Double((idx + 1) * 1_000),
                treeSha: "sha-\(idx)",
                noCodeDiff: false,
                diffFromPrev: FlightAnchorDiffSummary(changedFileCount: idx)
            )
        }

        let selected = WaveFlightRecorderPresentation.distinctSelectableAnchors(from: anchors)
        XCTAssertEqual(selected.count, 5)
        XCTAssertEqual(selected.map(\.checkpointId), ["cp-5", "cp-4", "cp-3", "cp-2", "cp-0-start"])
        XCTAssertEqual(selected.last?.anchorKind, .waveStart)
    }

    @MainActor
    func testFlightAnchorDiffResultConvertsToApprovalRepoDiffSnapshot() {
        let diff = FlightAnchorDiffResult(
            ok: true,
            checkpointId: "cp-anchor-1",
            compareTarget: "working_tree",
            totalChangedFiles: 4,
            files: [
                FlightAnchorDiffFile(
                    path: "macos/Sources/Added.swift",
                    changeKind: "added",
                    additions: 2,
                    deletions: 0,
                    patchPreview: "@@ -0,0 +1,2 @@\n+let a = 1\n+let b = 2"
                ),
                FlightAnchorDiffFile(
                    path: "macos/Sources/Modified.swift",
                    changeKind: "modified",
                    additions: 1,
                    deletions: 1,
                    patchPreview: "@@ -10,1 +10,1 @@\n-let x = 1\n+let x = 2"
                ),
                FlightAnchorDiffFile(
                    path: "macos/Sources/Deleted.swift",
                    changeKind: "deleted",
                    additions: 0,
                    deletions: 1,
                    patchPreview: "@@ -1,1 +0,0 @@\n-let old = true"
                ),
            ],
            truncated: true,
            summary: "共 4 个文件将被恢复"
        )

        let snapshot = ApprovalDiffReviewWindowController.makeFlightAnchorSnapshot(
            diff: diff,
            projectName: "Vigil",
            cwd: "/Users/dev/agentBuild",
            anchorTitle: "本轮动手前",
            capturedAt: 1_765_647_000_000
        )

        XCTAssertEqual(snapshot.repoDisplayName, "Vigil")
        XCTAssertTrue(snapshot.scopeLabel.hasPrefix("回退预览 · 本轮动手前"))
        XCTAssertNil(snapshot.commitSummary)
        XCTAssertEqual(snapshot.totalFileCount, 4)
        XCTAssertTrue(snapshot.hasTruncatedFiles)
        XCTAssertEqual(snapshot.files.count, 3)
        XCTAssertEqual(snapshot.files[0].statusCode, "A")
        XCTAssertEqual(snapshot.files[0].addedCount, 2)
        XCTAssertEqual(snapshot.files[0].preview.lines.filter { $0.kind == .added }.count, 2)
        XCTAssertEqual(snapshot.files[1].statusCode, "M")
        XCTAssertEqual(snapshot.files[2].statusCode, "D")
        XCTAssertEqual(snapshot.files[2].removedCount, 1)

        let emptyDiff = FlightAnchorDiffResult(
            ok: true,
            checkpointId: "cp-empty",
            compareTarget: "working_tree",
            totalChangedFiles: 0,
            files: [],
            truncated: false,
            summary: ""
        )
        let emptySnapshot = ApprovalDiffReviewWindowController.makeFlightAnchorSnapshot(
            diff: emptyDiff,
            projectName: "Vigil",
            cwd: "/Users/dev/agentBuild",
            anchorTitle: "本轮动手前",
            capturedAt: 0
        )
        XCTAssertTrue(emptySnapshot.files.isEmpty)
        XCTAssertNotNil(emptySnapshot.emptyReason)

        let errorDiff = FlightAnchorDiffResult(
            ok: false,
            checkpointId: "cp-err",
            error: "锚点快照已被清理"
        )
        let errorSnapshot = ApprovalDiffReviewWindowController.makeFlightAnchorSnapshot(
            diff: errorDiff,
            projectName: "Vigil",
            cwd: "/Users/dev/agentBuild",
            anchorTitle: "本轮动手前",
            capturedAt: 0
        )
        XCTAssertEqual(errorSnapshot.emptyReason, "锚点快照已被清理")
    }

    // MARK: - 6. Action Bar Toolbar Uniformity & Overflow Regression Guard

    func testDeliveryReceiptStripActionBarUsesUniformGeometrySingleAccentAndOverflow() throws {
        let viewsDir = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .appendingPathComponent("Sources/AgentPulseNotch/Views", isDirectory: true)

        let source = try String(
            contentsOf: viewsDir.appendingPathComponent("DrawerSharedComponents.swift"),
            encoding: .utf8
        )
        let stripStart = try XCTUnwrap(source.range(of: "struct DeliveryReceiptStrip: View"))
        let stripEnd = try XCTUnwrap(
            source.range(of: "struct HistoricalTrapStrip: View", range: stripStart.upperBound..<source.endIndex)
        )
        let stripSlice = String(source[stripStart.lowerBound..<stripEnd.lowerBound])

        XCTAssertTrue(stripSlice.contains("isSecondary: hasPrimaryActionButton"))
        XCTAssertTrue(stripSlice.contains("ReceiptMoreActionsButton"))
        XCTAssertTrue(stripSlice.contains("shouldFoldOverflowActions"))
        XCTAssertTrue(stripSlice.contains("\"忽略清单提醒\""))
        XCTAssertFalse(stripSlice.contains("\"忽略提醒\""))
        XCTAssertTrue(stripSlice.contains("isMoreActionsExpanded = false"))
        XCTAssertTrue(stripSlice.contains("frame(height: 24)"))
        XCTAssertTrue(stripSlice.contains("RoundedRectangle(cornerRadius: 7, style: .continuous)"))
        XCTAssertTrue(stripSlice.contains(".font(.system(size: 11.5, weight: .medium))"))
        XCTAssertTrue(stripSlice.contains("var isSecondary: Bool = false"))
        XCTAssertTrue(stripSlice.contains("overflowInlineSeparator"))
        XCTAssertTrue(stripSlice.contains("overflowActionButtons"))
        XCTAssertTrue(stripSlice.contains("ReceiptInlineOverflowDrawer"))
        XCTAssertTrue(source.contains("private struct HorizontalDrawerLayout: Layout"))

        let waveSource = try String(
            contentsOf: viewsDir.appendingPathComponent("WaveCardView.swift"),
            encoding: .utf8
        )
        let headerStart = try XCTUnwrap(waveSource.range(of: "if embedsReceiptInHeader {"))
        let headerEnd = try XCTUnwrap(
            waveSource.range(of: "} else {", range: headerStart.upperBound..<waveSource.endIndex)
        )
        let headerSlice = String(waveSource[headerStart.lowerBound..<headerEnd.lowerBound])
        XCTAssertTrue(
            headerSlice.contains("HStack(alignment: .top, spacing: 8)"),
            "WaveCardView 头部眼眸需顶对齐，展开次级操作或撤销确认条时不得纵向位移"
        )
    }
}
