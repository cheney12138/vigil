import AppKit
import SwiftUI
import XCTest
@testable import AgentPulseNotch

final class DeliveryFileCategoryUXTests: XCTestCase {

    // MARK: - 1. ProtocolModels Tolerant Decoding & Category Inference

    func testFileChangeSummaryDecodesExplicitCategoryAndFallsBackGracefullyForLegacyDaemon() throws {
        let newDaemonJSON = """
        [
          { "path": "src/OrderService.java", "addedLines": 12, "removedLines": 3, "fileCategory": "source" },
          { "path": "config/custom.yml", "addedLines": 4, "removedLines": 1, "fileCategory": "config_high_impact" },
          { "path": "fixtures/flow_save_input.json", "addedLines": 20, "removedLines": 3, "fileCategory": "data_or_doc" }
        ]
        """
        let decodedNew = try JSONDecoder().decode([FileChangeSummary].self, from: Data(newDaemonJSON.utf8))
        XCTAssertEqual(decodedNew[0].resolvedFileCategory, "source")
        XCTAssertFalse(decodedNew[0].isDataOrDocCategory)
        XCTAssertFalse(decodedNew[0].isHighImpactConfigCategory)

        XCTAssertEqual(decodedNew[1].resolvedFileCategory, "config_high_impact")
        XCTAssertTrue(decodedNew[1].isHighImpactConfigCategory)
        XCTAssertFalse(decodedNew[1].isDataOrDocCategory)

        XCTAssertEqual(decodedNew[2].resolvedFileCategory, "data_or_doc")
        XCTAssertTrue(decodedNew[2].isDataOrDocCategory)

        // Legacy daemon omits fileCategory -> client infers from filename / extension
        let legacyJSON = """
        [
          { "path": "flow_save_input.json", "addedLines": 20, "removedLines": 3 },
          { "path": "docs/README.md", "addedLines": 5, "removedLines": 1 },
          { "path": "data/export.csv", "addedLines": 10, "removedLines": 0 },
          { "path": "logs/run.jsonl", "addedLines": 8, "removedLines": 2 },
          { "path": "Cargo.lock", "addedLines": 30, "removedLines": 12 },
          { "path": "package.json", "addedLines": 2, "removedLines": 1 },
          { "path": "tsconfig.build.json", "addedLines": 1, "removedLines": 1 },
          { "path": "pom.xml", "addedLines": 4, "removedLines": 0 },
          { "path": "macos/project.yml", "addedLines": 3, "removedLines": 0 },
          { "path": "macos/Info.plist", "addedLines": 2, "removedLines": 0 },
          { "path": ".env.production", "addedLines": 1, "removedLines": 1 },
          { "path": "Dockerfile.prod", "addedLines": 6, "removedLines": 2 },
          { "path": "src/mapper/OrderMapper.xml", "addedLines": 9, "removedLines": 2 },
          { "path": "src/OrderService.java", "addedLines": 14, "removedLines": 4 }
        ]
        """
        let legacy = try JSONDecoder().decode([FileChangeSummary].self, from: Data(legacyJSON.utf8))
        XCTAssertNil(legacy[0].fileCategory)

        XCTAssertEqual(legacy[0].resolvedFileCategory, "data_or_doc")
        XCTAssertEqual(legacy[1].resolvedFileCategory, "data_or_doc")
        XCTAssertEqual(legacy[2].resolvedFileCategory, "data_or_doc")
        XCTAssertEqual(legacy[3].resolvedFileCategory, "data_or_doc")
        XCTAssertEqual(legacy[4].resolvedFileCategory, "data_or_doc")

        XCTAssertEqual(legacy[5].resolvedFileCategory, "config_high_impact")
        XCTAssertEqual(legacy[6].resolvedFileCategory, "config_high_impact")
        XCTAssertEqual(legacy[7].resolvedFileCategory, "config_high_impact")
        XCTAssertEqual(legacy[8].resolvedFileCategory, "config_high_impact")
        XCTAssertEqual(legacy[9].resolvedFileCategory, "config_high_impact")
        XCTAssertEqual(legacy[10].resolvedFileCategory, "config_high_impact")
        XCTAssertEqual(legacy[11].resolvedFileCategory, "config_high_impact")

        XCTAssertEqual(legacy[12].resolvedFileCategory, "source")
        XCTAssertEqual(legacy[13].resolvedFileCategory, "source")
    }

    func testDeliveryReceiptDecodesNonCodeFieldsAndLegacyDefaults() throws {
        let nonCodeJSON = """
        {
          "verdict": "read_only",
          "summary": "改 1 数据/文档 · 无需编译验证",
          "mutatedSourceFiles": 0,
          "mutatedNonCodeFiles": 1,
          "verificationScope": "none"
        }
        """
        let nonCode = try JSONDecoder().decode(DeliveryReceipt.self, from: Data(nonCodeJSON.utf8))
        XCTAssertTrue(nonCode.isReadOnly)
        XCTAssertEqual(nonCode.mutatedSourceFiles, 0)
        XCTAssertEqual(nonCode.mutatedNonCodeFiles, 1)
        XCTAssertEqual(nonCode.verificationScope, "none")
        XCTAssertTrue(nonCode.isNonCodeOnlyMutation)
        XCTAssertFalse(nonCode.isConfigVerificationScope)

        let configScopeJSON = """
        {
          "verdict": "verified_pass",
          "summary": "改 1 源码 · 已实测通过",
          "mutatedSourceFiles": 1,
          "mutatedNonCodeFiles": 2,
          "verificationScope": "config"
        }
        """
        let configReceipt = try JSONDecoder().decode(DeliveryReceipt.self, from: Data(configScopeJSON.utf8))
        XCTAssertFalse(configReceipt.isNonCodeOnlyMutation)
        XCTAssertTrue(configReceipt.isConfigVerificationScope)

        let legacyJSON = """
        {
          "verdict": "read_only",
          "summary": "只读排查完成",
          "mutatedSourceFiles": 0
        }
        """
        let legacy = try JSONDecoder().decode(DeliveryReceipt.self, from: Data(legacyJSON.utf8))
        XCTAssertNil(legacy.mutatedNonCodeFiles)
        XCTAssertNil(legacy.verificationScope)
        XCTAssertFalse(legacy.isNonCodeOnlyMutation)
        XCTAssertFalse(legacy.isConfigVerificationScope)
    }

    // MARK: - 2. SilentRiskReport.hasBlockingSubstantiveRisk(verifiedPass:)

    func testHasBlockingSubstantiveRiskClearsAdvisoryBuildConfigOnVerifiedPassAndKeepsSecurityAndSyntaxBlocking() {
        let buildConfigFinding = SilentRiskFinding(
            code: "config_or_guard_modified",
            severity: "medium",
            filePath: "package.json",
            line: 12,
            label: "修改构建或配置",
            detail: "更新依赖版本"
        )
        XCTAssertTrue(buildConfigFinding.isAdvisoryBuildConfigOnly)
        XCTAssertFalse(buildConfigFinding.isSyntaxOrDowngrade)

        let buildConfigReport = SilentRiskReport(
            findings: [buildConfigFinding],
            highCount: 0,
            mediumCount: 1,
            focusReviewFiles: ["package.json"],
            summary: "修改构建或配置"
        )
        // Verified pass -> package.json advisory build config no longer blocks green checkmark
        XCTAssertFalse(buildConfigReport.hasBlockingSubstantiveRisk(verifiedPass: true))
        // Unverified -> still behaves like hasSubstantiveRisk
        XCTAssertTrue(buildConfigReport.hasBlockingSubstantiveRisk(verifiedPass: false))

        // Security / guard config modification ("修改门禁或环境配置") STILL blocks even on verifiedPass
        let securityGuardFinding = SilentRiskFinding(
            code: "config_or_guard_modified",
            severity: "medium",
            filePath: ".env.production",
            line: 3,
            label: "修改门禁或环境配置",
            detail: "放宽校验开关"
        )
        XCTAssertFalse(securityGuardFinding.isAdvisoryBuildConfigOnly)
        let securityGuardReport = SilentRiskReport(
            findings: [securityGuardFinding],
            highCount: 0,
            mediumCount: 1,
            focusReviewFiles: [".env.production"],
            summary: "修改门禁或环境配置"
        )
        XCTAssertTrue(securityGuardReport.hasBlockingSubstantiveRisk(verifiedPass: true))

        // JSON syntax corruption / downgrade ("config_syntax_or_downgrade") STILL blocks even on verifiedPass
        let syntaxFinding = SilentRiskFinding(
            code: "config_syntax_or_downgrade",
            severity: "high",
            filePath: "flow_save_input.json",
            line: 8,
            label: "配置语法损坏",
            detail: "JSON 解析失败：Unexpected token"
        )
        XCTAssertTrue(syntaxFinding.isSyntaxOrDowngrade)
        XCTAssertFalse(syntaxFinding.isAdvisoryBuildConfigOnly)
        let syntaxReport = SilentRiskReport(
            findings: [syntaxFinding],
            highCount: 1,
            mediumCount: 0,
            focusReviewFiles: ["flow_save_input.json"],
            summary: "JSON 语法损坏"
        )
        XCTAssertTrue(syntaxReport.hasBlockingSubstantiveRisk(verifiedPass: true))
        XCTAssertTrue(syntaxReport.hasBlockingSubstantiveRisk(verifiedPass: false))
    }

    // MARK: - 3. SilentRiskReviewBucketer 4-Bucket Semantic Partitioning

    func testBucketerFourBucketPartitioningForPureNonCodeMixedAndCorruptJson() {
        // 1) Pure non-code (even if legacy daemon emitted unverified_source_mutation on JSON)
        let pureNonCodeChanges = [
            FileChangeSummary(path: "flow_save_input.json", addedLines: 20, removedLines: 3, fileCategory: "data_or_doc"),
        ]
        let legacyUnverifiedNoise = SilentRiskReport(
            findings: [
                SilentRiskFinding(
                    code: "unverified_source_mutation",
                    severity: "medium",
                    filePath: "flow_save_input.json",
                    label: "改动后未跑测试",
                    detail: "末次改动后未跑测试"
                ),
            ],
            highCount: 0,
            mediumCount: 1,
            focusReviewFiles: ["flow_save_input.json"],
            summary: "1 个文件未跑测试"
        )
        let purePartitioned = SilentRiskReviewBucketer.partition(changes: pureNonCodeChanges, report: legacyUnverifiedNoise)
        XCTAssertTrue(purePartitioned.focusFiles.isEmpty)
        XCTAssertTrue(purePartitioned.unverifiedFiles.isEmpty)
        XCTAssertTrue(purePartitioned.routineFiles.isEmpty)
        XCTAssertEqual(purePartitioned.nonCodeFiles.map(\.path), ["flow_save_input.json"])

        // 2) Mixed wave: OrderService.java (unverified) + flow_save_input.json + README.md
        let mixedChanges = [
            FileChangeSummary(path: "src/OrderService.java", addedLines: 16, removedLines: 4, fileCategory: "source"),
            FileChangeSummary(path: "flow_save_input.json", addedLines: 20, removedLines: 3, fileCategory: "data_or_doc"),
            FileChangeSummary(path: "README.md", addedLines: 6, removedLines: 1, fileCategory: "data_or_doc"),
        ]
        let mixedReport = SilentRiskReport(
            findings: [
                SilentRiskFinding(
                    code: "unverified_source_mutation",
                    severity: "medium",
                    filePath: "src/OrderService.java",
                    label: "改动后未跑测试",
                    detail: "末次改动后未跑测试"
                ),
                SilentRiskFinding(
                    code: "unverified_source_mutation",
                    severity: "medium",
                    filePath: "flow_save_input.json",
                    label: "改动后未跑测试",
                    detail: "末次改动后未跑测试"
                ),
            ],
            highCount: 0,
            mediumCount: 2,
            focusReviewFiles: ["src/OrderService.java", "flow_save_input.json"],
            summary: "1 个源码文件待验证"
        )
        let mixedPartitioned = SilentRiskReviewBucketer.partition(changes: mixedChanges, report: mixedReport)
        XCTAssertTrue(mixedPartitioned.focusFiles.isEmpty)
        XCTAssertEqual(mixedPartitioned.unverifiedFiles.map(\.path), ["src/OrderService.java"])
        XCTAssertTrue(mixedPartitioned.routineFiles.isEmpty)
        XCTAssertEqual(mixedPartitioned.nonCodeFiles.map(\.path), ["flow_save_input.json", "README.md"])

        // 3) Invalid JSON with config_syntax_or_downgrade enters focusFiles!
        let corruptJsonReport = SilentRiskReport(
            findings: [
                SilentRiskFinding(
                    code: "config_syntax_or_downgrade",
                    severity: "high",
                    filePath: "flow_save_input.json",
                    line: 14,
                    label: "配置语法损坏",
                    detail: "缺少闭合括号"
                ),
            ],
            highCount: 1,
            mediumCount: 0,
            focusReviewFiles: ["flow_save_input.json"],
            summary: "1 处高危语法损坏"
        )
        let corruptPartitioned = SilentRiskReviewBucketer.partition(changes: pureNonCodeChanges, report: corruptJsonReport)
        XCTAssertEqual(corruptPartitioned.focusFiles.map(\.path), ["flow_save_input.json"])
        XCTAssertTrue(corruptPartitioned.unverifiedFiles.isEmpty)
        XCTAssertTrue(corruptPartitioned.routineFiles.isEmpty)
        XCTAssertTrue(corruptPartitioned.nonCodeFiles.isEmpty)

        // 4) Verified build config (package.json) + verified code + README.md
        let verifiedMixedChanges = [
            FileChangeSummary(path: "src/App.ts", addedLines: 10, removedLines: 2, fileCategory: "source"),
            FileChangeSummary(path: "package.json", addedLines: 2, removedLines: 1, fileCategory: "config_high_impact"),
            FileChangeSummary(path: "README.md", addedLines: 4, removedLines: 0, fileCategory: "data_or_doc"),
        ]
        let advisoryReport = SilentRiskReport(
            findings: [
                SilentRiskFinding(
                    code: "config_or_guard_modified",
                    severity: "medium",
                    filePath: "package.json",
                    line: 5,
                    label: "修改构建或配置",
                    detail: "新增测试脚本"
                ),
            ],
            highCount: 0,
            mediumCount: 1,
            focusReviewFiles: ["package.json"],
            summary: "修改构建或配置"
        )
        let verifiedPartitioned = SilentRiskReviewBucketer.partition(
            changes: verifiedMixedChanges,
            report: advisoryReport,
            verifiedPass: true
        )
        XCTAssertTrue(verifiedPartitioned.focusFiles.isEmpty)
        XCTAssertTrue(verifiedPartitioned.unverifiedFiles.isEmpty)
        XCTAssertEqual(verifiedPartitioned.routineFiles.map(\.path), ["src/App.ts", "package.json"])
        XCTAssertEqual(verifiedPartitioned.nonCodeFiles.map(\.path), ["README.md"])
    }

    // MARK: - 4. Dynamic Section Title, Source Filtering, Mixed Summary & CTA Routing

    func testDynamicSectionTitleMatchesFileCategories() {
        let nonCodeOnly = [
            FileChangeSummary(path: "flow_save_input.json", addedLines: 20, removedLines: 3),
            FileChangeSummary(path: "README.md", addedLines: 5, removedLines: 0),
        ]
        XCTAssertEqual(WaveCodeChangesSection.resolvedSectionTitle(for: nonCodeOnly), "数据与文档改动")

        let mixed = [
            FileChangeSummary(path: "OrderService.java", addedLines: 10, removedLines: 2),
            FileChangeSummary(path: "flow_save_input.json", addedLines: 20, removedLines: 3),
        ]
        XCTAssertEqual(WaveCodeChangesSection.resolvedSectionTitle(for: mixed), "代码与文件改动")

        let codeAndHighConfig = [
            FileChangeSummary(path: "OrderService.java", addedLines: 10, removedLines: 2),
            FileChangeSummary(path: "pom.xml", addedLines: 4, removedLines: 1),
        ]
        XCTAssertEqual(WaveCodeChangesSection.resolvedSectionTitle(for: codeAndHighConfig), "代码改动")
    }

    @MainActor
    func testFilterSourceChangesRetainsNonTemporaryConfigDataAndPolyglotExtensions() {
        let changes = [
            FileChangeSummary(path: "/tmp/noise.png", addedLines: 1, removedLines: 0),
            FileChangeSummary(path: "workdir/reply.md", addedLines: 10, removedLines: 0),
            FileChangeSummary(path: "src/mapper/OrderMapper.xml", addedLines: 8, removedLines: 2),
            FileChangeSummary(path: "macos/Info.plist", addedLines: 3, removedLines: 1),
            FileChangeSummary(path: "fixtures/data.csv", addedLines: 12, removedLines: 0),
            FileChangeSummary(path: "fixtures/events.jsonl", addedLines: 4, removedLines: 0),
            FileChangeSummary(path: "scripts/build.mjs", addedLines: 6, removedLines: 1),
            FileChangeSummary(path: "app/models/order.rb", addedLines: 9, removedLines: 3),
            FileChangeSummary(path: "src/index.php", addedLines: 5, removedLines: 2),
        ]
        let filtered = WaveCard.filterSourceChanges(changes)
        XCTAssertEqual(
            filtered.map(\.path),
            [
                "src/mapper/OrderMapper.xml",
                "macos/Info.plist",
                "fixtures/data.csv",
                "fixtures/events.jsonl",
                "scripts/build.mjs",
                "app/models/order.rb",
                "src/index.php",
            ]
        )
    }

    @MainActor
    func testFollowUpActionLabelSeparatesPureUnverifiedFromRealRework() {
        let unverifiedReceipt = DeliveryReceipt(
            verdict: "unverified_mutation",
            summary: "改 1 源码 · 未跑编译/测试",
            mutatedSourceFiles: 1,
            followUpPrompt: "请运行 swift test"
        )
        XCTAssertEqual(
            WaveCard.resolveFollowUpActionLabel(
                receipt: unverifiedReceipt,
                silentRisk: nil,
                policyViolations: nil,
                useExternalRework: true
            ),
            "写评论补跑…"
        )
        XCTAssertEqual(
            WaveCard.resolveFollowUpActionLabel(
                receipt: unverifiedReceipt,
                silentRisk: nil,
                policyViolations: nil,
                useExternalRework: false
            ),
            "复制补跑验证"
        )

        // Failing exit -> true rework
        let failingReceipt = DeliveryReceipt(
            verdict: "failing_exit",
            summary: "测试失败",
            mutatedSourceFiles: 1,
            followUpPrompt: "修复单测"
        )
        XCTAssertEqual(
            WaveCard.resolveFollowUpActionLabel(
                receipt: failingReceipt,
                silentRisk: nil,
                policyViolations: nil,
                useExternalRework: true
            ),
            "写评论返工…"
        )
        XCTAssertEqual(
            WaveCard.resolveFollowUpActionLabel(
                receipt: failingReceipt,
                silentRisk: nil,
                policyViolations: nil,
                useExternalRework: false
            ),
            "复制追问"
        )

        // Substantive blocking risk on unverified -> true rework
        let substantiveRisk = SilentRiskReport(
            findings: [
                SilentRiskFinding(
                    code: "public_contract_change",
                    severity: "high",
                    filePath: "src/api.ts",
                    line: 10,
                    label: "改公共签名",
                    detail: "新增必填参数"
                ),
            ],
            highCount: 1,
            mediumCount: 0,
            focusReviewFiles: ["src/api.ts"],
            summary: "1 项高危"
        )
        XCTAssertEqual(
            WaveCard.resolveFollowUpActionLabel(
                receipt: unverifiedReceipt,
                silentRisk: substantiveRisk,
                policyViolations: nil,
                useExternalRework: true
            ),
            "写评论返工…"
        )

        // Policy violation -> true rework
        let violation = PolicyViolationItem(
            ruleId: "no-direct-sql",
            kind: "code",
            severity: "red",
            filePath: "OrderMapper.xml",
            reason: "禁止拼接 SQL",
            fixPrompt: "改用 #{} 参数绑定"
        )
        XCTAssertEqual(
            WaveCard.resolveFollowUpActionLabel(
                receipt: unverifiedReceipt,
                silentRisk: nil,
                policyViolations: [violation],
                useExternalRework: false
            ),
            "复制追问"
        )
    }

    @MainActor
    func testDeliveryReceiptStripFormatsPureNonCodeAndMixedSummariesWithoutMisleadingCodeCopy() {
        let pureNonCodeReceipt = DeliveryReceipt(
            verdict: "read_only",
            summary: "改 1 数据/文档 · 无需编译验证",
            mutatedSourceFiles: 0,
            mutatedNonCodeFiles: 1,
            verificationScope: "none"
        )
        XCTAssertEqual(
            DeliveryReceiptStrip.formatSummaryText(
                receipt: pureNonCodeReceipt,
                changedFileCount: 1,
                isNonCodeOnly: true
            ),
            "改 1 数据/文档 · 无需编译验证"
        )

        // Legacy or empty summary fallback for non-code must never say "已完成本轮代码改动"
        let emptyNonCodeReceipt = DeliveryReceipt(
            verdict: "read_only",
            summary: "",
            mutatedSourceFiles: 0,
            mutatedNonCodeFiles: 2,
            verificationScope: "none"
        )
        let fallbackText = DeliveryReceiptStrip.formatSummaryText(
            receipt: emptyNonCodeReceipt,
            changedFileCount: 2,
            isNonCodeOnly: true
        )
        XCTAssertEqual(fallbackText, "已更新 2 数据/配置文件 · 无需编译验证")
        XCTAssertFalse(fallbackText.contains("代码改动"))

        // Mixed wave accounting conservation
        let mixedReceiptNoAnnotation = DeliveryReceipt(
            verdict: "verified_pass",
            summary: "改 1 文件 · 已实测通过",
            mutatedSourceFiles: 1,
            mutatedNonCodeFiles: 2,
            verificationScope: "code"
        )
        XCTAssertEqual(
            DeliveryReceiptStrip.formatSummaryText(
                receipt: mixedReceiptNoAnnotation,
                changedFileCount: 3,
                isNonCodeOnly: false
            ),
            "改 1 源码（另改 2 数据/文档） · 已实测通过"
        )

        let mixedReceiptAlreadyAnnotated = DeliveryReceipt(
            verdict: "verified_pass",
            summary: "改 1 源码（另改 2 数据/文档）· 已实测通过",
            mutatedSourceFiles: 1,
            mutatedNonCodeFiles: 2,
            verificationScope: "code"
        )
        XCTAssertEqual(
            DeliveryReceiptStrip.formatSummaryText(
                receipt: mixedReceiptAlreadyAnnotated,
                changedFileCount: 3,
                isNonCodeOnly: false
            ),
            "改 1 源码（另改 2 数据/文档）· 已实测通过"
        )

        // Old daemon compatibility for WaveCard.isNonCodeOnlyReceipt
        let legacyReadOnly = DeliveryReceipt(verdict: "read_only", summary: "", mutatedSourceFiles: 0)
        XCTAssertTrue(
            WaveCard.isNonCodeOnlyReceipt(
                legacyReadOnly,
                filteredChanges: [FileChangeSummary(path: "flow_save_input.json", addedLines: 20, removedLines: 3)]
            )
        )
        XCTAssertFalse(WaveCard.isNonCodeOnlyReceipt(legacyReadOnly, filteredChanges: []))
    }

    // MARK: - 5. Offscreen Rendering Smoke Tests

    @MainActor
    func testNonCodeDeliveryStripAndMixedFourBucketSectionRenderOffscreenWithoutCrash() throws {
        let pureNonCodeReceipt = DeliveryReceipt(
            verdict: "read_only",
            summary: "改 1 数据/文档 · 无需编译验证",
            mutatedSourceFiles: 0,
            mutatedNonCodeFiles: 1,
            verificationScope: "none"
        )
        let neutralStrip = DeliveryReceiptStrip(
            receipt: pureNonCodeReceipt,
            handoffSummary: "ready",
            lineDelta: (added: 20, removed: 3),
            changedFileCount: 1,
            isNonCodeOnly: true,
            isDiffActive: false,
            onToggleDiff: {},
            onCopyFollowUp: { _ in },
            onCopyHandoff: { _ in },
            onAcknowledge: {}
        )
        .frame(width: 460)
        .environment(\.colorScheme, .dark)

        let neutralRenderer = ImageRenderer(content: neutralStrip)
        neutralRenderer.scale = 2.0
        XCTAssertNotNil(neutralRenderer.cgImage, "纯非源码中性交付条应可正常离屏渲染")

        let mixedChanges = [
            FileChangeSummary(path: "src/OrderService.java", addedLines: 18, removedLines: 4, fileCategory: "source"),
            FileChangeSummary(path: "package.json", addedLines: 2, removedLines: 1, fileCategory: "config_high_impact"),
            FileChangeSummary(path: "flow_save_input.json", addedLines: 20, removedLines: 3, fileCategory: "data_or_doc"),
            FileChangeSummary(path: "README.md", addedLines: 5, removedLines: 0, fileCategory: "data_or_doc"),
        ]
        let mixedSection = WaveCodeChangesSection(
            sourceChanges: mixedChanges,
            isFocusCard: true,
            isWaveRunning: false,
            overrideExpanded: .constant(true),
            showAll: .constant(false),
            isVerifiedDelivery: true,
            isVerifiedPass: true
        )
        .frame(width: 460)
        .environment(\.colorScheme, .dark)

        let mixedRenderer = ImageRenderer(content: mixedSection)
        mixedRenderer.scale = 2.0
        XCTAssertNotNil(mixedRenderer.cgImage, "混合改动 4 桶分层视图应可正常离屏渲染")
    }
}
