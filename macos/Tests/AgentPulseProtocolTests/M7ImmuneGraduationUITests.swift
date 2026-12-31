import Foundation
import SwiftUI
import XCTest

@testable import AgentPulseNotch

@MainActor
final class M7ImmuneGraduationUITests: XCTestCase {
    func testRuleMetasHaveConciseChineseCopyAndExactOrder() {
        let metas = ImmuneGraduationPresentation.ruleMetas
        XCTAssertEqual(
            metas.map(\.ruleId),
            [.shadowEvidenceTamper, .shadowLoopBreaker]
        )

        XCTAssertEqual(metas[0].title, "裁判与提交门禁防绕过")
        XCTAssertEqual(metas[0].subtitle, "拦截 git --no-verify 跳过检查，以及擅自修改规则或门禁配置")

        XCTAssertEqual(metas[1].title, "重复报错死循环刹车")
        XCTAssertEqual(metas[1].subtitle, "未改代码连错 3 次、或改后仍连撞同错 4 次时自动暂停换思路")

        let forbiddenTerms = [
            "shadow_loop_breaker",
            "shadow_unverified_stop",
            "shadow_evidence_tamper",
            "0-Token",
            "L1–L3",
            "L1-L3",
            "Hook",
            "fileScope",
            "免疫护栏",
            "影子观察",
            "软拦截",
            "止血",
            "熔断",
            "零验真",
            "爆改",
            "拦停",
            "打回",
            "护栏",
        ]

        for meta in metas {
            XCTAssertFalse(meta.title.isEmpty)
            XCTAssertLessThanOrEqual(meta.title.count, 10)
            XCTAssertFalse(meta.subtitle.isEmpty)
            let nonWhitespaceSubtitleCount = meta.subtitle.filter { !$0.isWhitespace }.count
            XCTAssertLessThanOrEqual(nonWhitespaceSubtitleCount, 40)
            XCTAssertFalse(meta.tooltip.isEmpty)

            for term in forbiddenTerms {
                XCTAssertFalse(meta.title.localizedCaseInsensitiveContains(term))
                XCTAssertFalse(meta.subtitle.localizedCaseInsensitiveContains(term))
                XCTAssertFalse(meta.tooltip.localizedCaseInsensitiveContains(term))
            }
        }
    }

    func testDefaultAllShadowContractAndSectionSummary() {
        let allShadow = ImmuneRuleModeMapDTO.allShadow
        XCTAssertEqual(allShadow.shadowLoopBreaker, .shadow)
        XCTAssertEqual(allShadow.shadowUnverifiedStop, .shadow)
        XCTAssertEqual(allShadow.shadowEvidenceTamper, .shadow)
        XCTAssertEqual(allShadow.shadowChecklistIncomplete, .shadow)
        XCTAssertEqual(allShadow.shadowCodeRedlineStop, .shadow)
        XCTAssertEqual(ImmuneRuleModeMapDTO.default.shadowLoopBreaker, .softBlock)
        XCTAssertEqual(ImmuneRuleModeMapDTO.default.shadowUnverifiedStop, .shadow)
        XCTAssertEqual(ImmuneRuleModeMapDTO.default.shadowEvidenceTamper, .softBlock)
        XCTAssertEqual(ImmuneRuleModeMapDTO.default.shadowChecklistIncomplete, .shadow)
        XCTAssertEqual(ImmuneRuleModeMapDTO.default.shadowCodeRedlineStop, .shadow)
        XCTAssertEqual(ImmuneGraduationPresentation.sectionSummary(modes: allShadow), "全部仅记录")
        XCTAssertEqual(ImmuneGraduationPresentation.modeLabel(.shadow), "仅记录")
        XCTAssertEqual(ImmuneGraduationPresentation.modeLabel(.softBlock), "开启拦截")

        var oneSoft = allShadow
        oneSoft.shadowLoopBreaker = .softBlock
        XCTAssertEqual(ImmuneGraduationPresentation.sectionSummary(modes: oneSoft), "1 项已开启 · 1 项仅记录")

        var twoSoft = oneSoft
        twoSoft.shadowEvidenceTamper = .softBlock
        XCTAssertEqual(ImmuneGraduationPresentation.sectionSummary(modes: twoSoft), "2 项已开启")
    }

    func testShouldDefaultExpandAndSectionBadge() {
        let allShadow = ImmuneRuleModeMapDTO.allShadow
        XCTAssertFalse(ImmuneGraduationPresentation.shouldDefaultExpand(modes: allShadow, summary: nil))
        XCTAssertNil(ImmuneGraduationPresentation.sectionBadge(modes: allShadow, summary: nil))

        let observingSummary = ImmuneAuditSummarySnapshotDTO(
            rules: [
                ImmuneRuleAuditStatsDTO(
                    ruleId: GraduatableImmuneRuleId.shadowLoopBreaker.rawValue,
                    totalHits: 4,
                    readyForGraduation: false
                )
            ]
        )
        XCTAssertFalse(ImmuneGraduationPresentation.shouldDefaultExpand(modes: allShadow, summary: observingSummary))
        XCTAssertNil(ImmuneGraduationPresentation.sectionBadge(modes: allShadow, summary: observingSummary))

        let readySummary = ImmuneAuditSummarySnapshotDTO(
            rules: [
                ImmuneRuleAuditStatsDTO(
                    ruleId: GraduatableImmuneRuleId.shadowLoopBreaker.rawValue,
                    totalHits: 12,
                    falsePositiveFeedback: 0,
                    precisionRate: 0.95,
                    falsePositiveRate: 0.0,
                    readyForGraduation: true
                )
            ]
        )
        XCTAssertTrue(ImmuneGraduationPresentation.shouldDefaultExpand(modes: allShadow, summary: readySummary))
        XCTAssertEqual(
            ImmuneGraduationPresentation.sectionBadge(modes: allShadow, summary: readySummary)?.title,
            "1 项可开启"
        )

        let nonGraduatableReadySummary = ImmuneAuditSummarySnapshotDTO(
            rules: [
                ImmuneRuleAuditStatsDTO(
                    ruleId: "other_non_graduatable_rule",
                    totalHits: 20,
                    readyForGraduation: true
                )
            ]
        )
        XCTAssertFalse(
            ImmuneGraduationPresentation.shouldDefaultExpand(modes: allShadow, summary: nonGraduatableReadySummary)
        )

        var retiredOnlySoft = allShadow
        retiredOnlySoft.shadowUnverifiedStop = .softBlock
        retiredOnlySoft.shadowChecklistIncomplete = .softBlock
        retiredOnlySoft.shadowCodeRedlineStop = .softBlock
        XCTAssertFalse(
            ImmuneGraduationPresentation.shouldDefaultExpand(modes: retiredOnlySoft, summary: nil),
            "退役的 3 条收尾拦截规则不应再触发前排自动护栏展开"
        )

        var oneActiveSoft = allShadow
        oneActiveSoft.shadowLoopBreaker = .softBlock
        XCTAssertTrue(ImmuneGraduationPresentation.shouldDefaultExpand(modes: oneActiveSoft, summary: nil))
    }

    func testScorecardTextFormatting() {
        XCTAssertEqual(
            ImmuneGraduationPresentation.scorecardText(mode: .shadow, stats: nil),
            "近 30 天记录 0/10 次 · 0 误报"
        )
        XCTAssertEqual(
            ImmuneGraduationPresentation.scorecardText(
                mode: .shadow,
                stats: ImmuneRuleAuditStatsDTO(ruleId: "shadow_loop_breaker", totalHits: 4, falsePositiveFeedback: 1)
            ),
            "近 30 天记录 4/10 次 · 1 误报"
        )
        XCTAssertEqual(
            ImmuneGraduationPresentation.scorecardText(
                mode: .shadow,
                stats: ImmuneRuleAuditStatsDTO(
                    ruleId: "shadow_loop_breaker",
                    totalHits: 12,
                    falsePositiveFeedback: 0,
                    readyForGraduation: true
                )
            ),
            "近 30 天记录 12 次 · 0 误报"
        )
        XCTAssertEqual(
            ImmuneGraduationPresentation.scorecardText(
                mode: .shadow,
                stats: ImmuneRuleAuditStatsDTO(
                    ruleId: "shadow_unverified_stop",
                    totalHits: 14,
                    inconclusive: 14,
                    falsePositiveFeedback: 0,
                    readyForGraduation: false
                )
            ),
            "近 30 天记录 14 次 · 待继续验证"
        )
        XCTAssertEqual(
            ImmuneGraduationPresentation.scorecardText(
                mode: .softBlock,
                stats: nil
            ),
            "守护中 · 近 30 天无触发"
        )
        XCTAssertEqual(
            ImmuneGraduationPresentation.scorecardText(
                mode: .softBlock,
                stats: ImmuneRuleAuditStatsDTO(
                    ruleId: "shadow_loop_breaker",
                    totalHits: 10
                )
            ),
            "近 30 天已拦截/记录 10 次"
        )
    }

    func testStatusBadgeAndLightSwitchBackHint() {
        let lowSampleStats = ImmuneRuleAuditStatsDTO(
            ruleId: GraduatableImmuneRuleId.shadowLoopBreaker.rawValue,
            totalHits: 4,
            falsePositiveFeedback: 0
        )
        let tenSampleFalsePositiveStats = ImmuneRuleAuditStatsDTO(
            ruleId: GraduatableImmuneRuleId.shadowLoopBreaker.rawValue,
            totalHits: 10,
            falsePositiveFeedback: 1
        )
        let allInconclusiveStats = ImmuneRuleAuditStatsDTO(
            ruleId: GraduatableImmuneRuleId.shadowUnverifiedStop.rawValue,
            totalHits: 14,
            inconclusive: 14,
            falsePositiveFeedback: 0,
            readyForGraduation: false
        )
        let readyStats = ImmuneRuleAuditStatsDTO(
            ruleId: GraduatableImmuneRuleId.shadowLoopBreaker.rawValue,
            totalHits: 14,
            confirmedWaste: 10,
            falsePositiveFeedback: 0,
            precisionRate: 1.0,
            falsePositiveRate: 0.0,
            readyForGraduation: true
        )

        XCTAssertNil(ImmuneGraduationPresentation.statusBadge(mode: .shadow, stats: lowSampleStats))
        XCTAssertNil(ImmuneGraduationPresentation.statusBadge(mode: .shadow, stats: tenSampleFalsePositiveStats))
        XCTAssertNil(
            ImmuneGraduationPresentation.statusBadge(mode: .shadow, stats: allInconclusiveStats),
            "全 inconclusive 未通过反事实核验时，绝不能误亮「已稳定，可开启」"
        )
        XCTAssertEqual(
            ImmuneGraduationPresentation.statusBadge(mode: .shadow, stats: readyStats),
            ImmuneGraduationPresentation.StatusBadge(title: "已稳定，可开启", isEarlyTrial: false, isReady: true)
        )
        XCTAssertNil(
            ImmuneGraduationPresentation.statusBadge(mode: .softBlock, stats: nil),
            "开启拦截态不再叠出额外的「运行中」胶囊，与「守护中」视觉语言保持一致"
        )

        XCTAssertNil(
            ImmuneGraduationPresentation.lightSwitchBackHint(
                ruleId: .shadowLoopBreaker,
                mode: .softBlock,
                stats: lowSampleStats
            )
        )
        XCTAssertNil(
            ImmuneGraduationPresentation.lightSwitchBackHint(
                ruleId: .shadowUnverifiedStop,
                mode: .softBlock,
                stats: lowSampleStats
            )
        )
        XCTAssertNil(
            ImmuneGraduationPresentation.lightSwitchBackHint(
                ruleId: .shadowUnverifiedStop,
                mode: .softBlock,
                stats: readyStats
            )
        )
    }

    func testImmuneGraduationSectionStaticHygieneAndNoJargon() throws {
        let sectionURL = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .appendingPathComponent("Sources/AgentPulseNotch/Views/Settings/ImmuneGraduationSection.swift")
        let source = try String(contentsOf: sectionURL, encoding: .utf8)
        let codeOnly = source
            .components(separatedBy: .newlines)
            .filter { !$0.trimmingCharacters(in: .whitespaces).hasPrefix("//") }
            .joined(separator: "\n")

        let forbiddenSyntax = [
            ".blur(",
            ".compositingGroup(",
            ".compositingGroup()",
            ".transition(.move(edge: .top))",
            "matchedGeometryEffect",
            "LazyVStack",
            "LinearGradient",
            ".textSelection(.enabled)",
            ".menuStyle(.borderlessButton)",
            "withAnimation",
        ]
        for token in forbiddenSyntax {
            XCTAssertFalse(
                codeOnly.contains(token),
                "ImmuneGraduationSection.swift 不得包含禁用写法: \(token)"
            )
        }

        let stringLiteralsRegex = try NSRegularExpression(pattern: #""([^"\\]|\\.)*""#)
        let matches = stringLiteralsRegex.matches(
            in: codeOnly,
            range: NSRange(codeOnly.startIndex..., in: codeOnly)
        )
        let forbiddenJargon = [
            "shadow_loop_breaker",
            "shadow_unverified_stop",
            "shadow_evidence_tamper",
            "0-Token",
            "L1–L3",
            "L1-L3",
            "L1",
            "L2",
            "L3",
            "Hook",
            "fileScope",
        ]
        for match in matches {
            guard let range = Range(match.range, in: codeOnly) else { continue }
            let literal = String(codeOnly[range])
            for jargon in forbiddenJargon {
                XCTAssertFalse(
                    literal.localizedCaseInsensitiveContains(jargon),
                    "ImmuneGraduationSection.swift UI 字符串字面量不得包含内部术语 \(jargon): \(literal)"
                )
            }
        }
    }

    func testRulesAndAuditViewDecluttersAutoGuardsIntoTwoAuthoritativeSections() throws {
        let viewURL = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .appendingPathComponent("Sources/AgentPulseNotch/Views/Settings/RulesAndAuditView.swift")
        let source = try String(contentsOf: viewURL, encoding: .utf8)

        XCTAssertTrue(source.contains("ImmuneSingleRuleRow(store: store, ruleId: .shadowEvidenceTamper)"))
        XCTAssertTrue(source.contains("ImmuneSingleRuleRow(store: store, ruleId: .shadowLoopBreaker)"))
        XCTAssertFalse(source.contains("ImmuneSingleRuleRow(store: store, ruleId: .shadowUnverifiedStop)"))
        XCTAssertFalse(source.contains("ImmuneSingleRuleRow(store: store, ruleId: .shadowChecklistIncomplete)"))
        XCTAssertFalse(source.contains("ImmuneSingleRuleRow(store: store, ruleId: .shadowCodeRedlineStop)"))
        XCTAssertFalse(source.contains("SteeringAutonomyModeRow(store: store)"))

        XCTAssertTrue(source.contains(#"VigilSettingsSection("安全与权限边界", isFirst: false)"#))
        XCTAssertTrue(source.contains(#"VigilSettingsSection("并发与防空转保护")"#))
        XCTAssertFalse(source.contains(#"VigilSettingsSection("结束前必检")"#))
        XCTAssertFalse(source.contains(#"VigilSettingsSection("高危与敏感保护", isFirst: false)"#))
        XCTAssertFalse(source.contains(#"VigilSettingsSection("防空转与重复读写")"#))

        // Accurate 9-item count (7 toggles + 2 active immune rules) and customRules cross-link
        XCTAssertTrue(source.contains("7 + ImmuneGraduationPresentation.ruleMetas.count"))
        XCTAssertTrue(source.contains(#"title: "前往自定义规则""#))
        XCTAssertTrue(source.contains("selectSubtab(.customRules)"))
        XCTAssertTrue(source.contains("仅拦截根目录/重目录裸扫 grep/find 及整份 cat 超大文件，项目子目录与 --include 搜索自动放行"))
        XCTAssertEqual(ApprovalRulesSubtab.allCases, [.autoGuards, .customRules, .auditLedger])
    }

    func testImmuneGraduationSectionExpandedInfoCardRendersOffscreen() throws {
        let suiteName = "M7ImmuneGraduationUITests.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suiteName)!
        defaults.removePersistentDomain(forName: suiteName)
        addTeardownBlock {
            UserDefaults(suiteName: suiteName)?.removePersistentDomain(forName: suiteName)
        }

        let store = PulseStore(
            socketPath: "/tmp/nonexistent-immune-ui-\(UUID().uuidString).sock",
            userDefaults: defaults
        )

        let expandedView = ImmuneGraduationSection(
            store: store,
            initialExpandedInfoRuleIds: [.shadowLoopBreaker, .shadowEvidenceTamper]
        )
        .padding(24)
        .frame(width: 760, alignment: .topLeading)
        .background(VigilSettingsTheme.contentBackground)
        .environment(\.colorScheme, .dark)

        let renderer = ImageRenderer(content: expandedView)
        renderer.scale = 2.0
        let cgImage = try XCTUnwrap(renderer.cgImage)
        XCTAssertEqual(cgImage.width, 760 * 2)
        XCTAssertGreaterThan(cgImage.height, 0)

        let allExpandedView = ImmuneGraduationSection(
            store: store,
            initialExpandedInfoRuleIds: Set(GraduatableImmuneRuleId.allCases)
        )
        .padding(24)
        .frame(width: 760, alignment: .topLeading)
        .background(VigilSettingsTheme.contentBackground)
        .environment(\.colorScheme, .dark)

        let allExpandedRenderer = ImageRenderer(content: allExpandedView)
        allExpandedRenderer.scale = 2.0
        XCTAssertNotNil(allExpandedRenderer.cgImage)

        let singleRowView = ImmuneSingleRuleRow(
            store: store,
            ruleId: .shadowEvidenceTamper,
            initialExpandedInfo: true
        )
        .frame(width: 720, alignment: .topLeading)
        .background(VigilSettingsTheme.groupBackground)
        .environment(\.colorScheme, .dark)

        let singleRowRenderer = ImageRenderer(content: singleRowView)
        singleRowRenderer.scale = 2.0
        XCTAssertNotNil(singleRowRenderer.cgImage)
    }
}
