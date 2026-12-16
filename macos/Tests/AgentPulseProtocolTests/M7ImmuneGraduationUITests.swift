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
            [.shadowLoopBreaker, .shadowUnverifiedStop, .shadowEvidenceTamper]
        )

        XCTAssertEqual(metas[0].title, "重复报错拦截")
        XCTAssertEqual(metas[0].subtitle, "同一命令连报相同错误，第 4 次前暂停")

        XCTAssertEqual(metas[1].title, "未测完拦截")
        XCTAssertEqual(metas[1].subtitle, "改完代码没跑编译或测试就结束时，提示补跑一次")

        XCTAssertEqual(metas[2].title, "危险改动确认")
        XCTAssertEqual(metas[2].subtitle, "删测试、跳过检查或大批量改文件前，先备份再确认")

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
            XCTAssertLessThanOrEqual(nonWhitespaceSubtitleCount, 24)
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
        XCTAssertEqual(ImmuneGraduationPresentation.sectionSummary(modes: allShadow), "全部仅记录")
        XCTAssertEqual(ImmuneGraduationPresentation.modeLabel(.shadow), "仅记录")
        XCTAssertEqual(ImmuneGraduationPresentation.modeLabel(.softBlock), "开启拦截")

        var oneSoft = allShadow
        oneSoft.shadowLoopBreaker = .softBlock
        XCTAssertEqual(ImmuneGraduationPresentation.sectionSummary(modes: oneSoft), "1 项已开启 · 2 项仅记录")

        var twoSoft = oneSoft
        twoSoft.shadowEvidenceTamper = .softBlock
        XCTAssertEqual(ImmuneGraduationPresentation.sectionSummary(modes: twoSoft), "2 项已开启 · 1 项仅记录")

        var allSoft = twoSoft
        allSoft.shadowUnverifiedStop = .softBlock
        XCTAssertEqual(ImmuneGraduationPresentation.sectionSummary(modes: allSoft), "3 项已开启")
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

        var oneSoft = allShadow
        oneSoft.shadowUnverifiedStop = .softBlock
        XCTAssertTrue(ImmuneGraduationPresentation.shouldDefaultExpand(modes: oneSoft, summary: nil))
    }

    func testScorecardTextFormatting() {
        XCTAssertEqual(
            ImmuneGraduationPresentation.scorecardText(stats: nil),
            "近 30 天未触发"
        )
        XCTAssertEqual(
            ImmuneGraduationPresentation.scorecardText(
                stats: ImmuneRuleAuditStatsDTO(ruleId: "shadow_loop_breaker", totalHits: 0)
            ),
            "近 30 天未触发"
        )
        XCTAssertEqual(
            ImmuneGraduationPresentation.scorecardText(
                stats: ImmuneRuleAuditStatsDTO(ruleId: "shadow_loop_breaker", totalHits: 4)
            ),
            "近 30 天记录 4 次"
        )
        XCTAssertEqual(
            ImmuneGraduationPresentation.scorecardText(
                stats: ImmuneRuleAuditStatsDTO(
                    ruleId: "shadow_loop_breaker",
                    totalHits: 12,
                    precisionRate: 0.92,
                    falsePositiveRate: 0.01
                )
            ),
            "近 30 天触发 12 次 · 准确 92% · 误报 1%"
        )
        XCTAssertEqual(
            ImmuneGraduationPresentation.scorecardText(
                stats: ImmuneRuleAuditStatsDTO(
                    ruleId: "shadow_loop_breaker",
                    totalHits: 10,
                    precisionRate: nil,
                    falsePositiveRate: nil
                )
            ),
            "近 30 天触发 10 次 · 准确 -- · 误报 --"
        )
    }

    func testStatusBadgeAndEarlyTrialHint() {
        let lowSampleStats = ImmuneRuleAuditStatsDTO(
            ruleId: GraduatableImmuneRuleId.shadowLoopBreaker.rawValue,
            totalHits: 4,
            readyForGraduation: false
        )
        let boundaryLowSampleStats = ImmuneRuleAuditStatsDTO(
            ruleId: GraduatableImmuneRuleId.shadowLoopBreaker.rawValue,
            totalHits: 9,
            readyForGraduation: false
        )
        let tenSampleUnreadyStats = ImmuneRuleAuditStatsDTO(
            ruleId: GraduatableImmuneRuleId.shadowLoopBreaker.rawValue,
            totalHits: 10,
            precisionRate: 0.70,
            falsePositiveRate: 0.10,
            readyForGraduation: false
        )
        let readyStats = ImmuneRuleAuditStatsDTO(
            ruleId: GraduatableImmuneRuleId.shadowLoopBreaker.rawValue,
            totalHits: 14,
            precisionRate: 0.93,
            falsePositiveRate: 0.0,
            readyForGraduation: true
        )

        XCTAssertNil(ImmuneGraduationPresentation.statusBadge(mode: .shadow, stats: lowSampleStats))
        XCTAssertNil(ImmuneGraduationPresentation.earlyTrialHint(mode: .shadow, stats: lowSampleStats))

        XCTAssertEqual(
            ImmuneGraduationPresentation.statusBadge(mode: .shadow, stats: readyStats),
            ImmuneGraduationPresentation.StatusBadge(title: "建议开启", isEarlyTrial: false, isReady: true)
        )
        XCTAssertNil(ImmuneGraduationPresentation.earlyTrialHint(mode: .shadow, stats: readyStats))

        XCTAssertEqual(
            ImmuneGraduationPresentation.statusBadge(mode: .softBlock, stats: nil),
            ImmuneGraduationPresentation.StatusBadge(title: "试用中", isEarlyTrial: true, isReady: false)
        )
        XCTAssertEqual(
            ImmuneGraduationPresentation.earlyTrialHint(mode: .softBlock, stats: nil),
            "记录还少，若误拦可随时切回「仅记录」"
        )
        XCTAssertEqual(
            ImmuneGraduationPresentation.earlyTrialHint(mode: .softBlock, stats: boundaryLowSampleStats),
            "记录还少，若误拦可随时切回「仅记录」"
        )

        XCTAssertNil(ImmuneGraduationPresentation.statusBadge(mode: .softBlock, stats: tenSampleUnreadyStats))
        XCTAssertNil(ImmuneGraduationPresentation.earlyTrialHint(mode: .softBlock, stats: tenSampleUnreadyStats))

        XCTAssertEqual(
            ImmuneGraduationPresentation.statusBadge(mode: .softBlock, stats: readyStats),
            ImmuneGraduationPresentation.StatusBadge(title: "建议开启", isEarlyTrial: false, isReady: true)
        )
        XCTAssertNil(ImmuneGraduationPresentation.earlyTrialHint(mode: .softBlock, stats: readyStats))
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

    func testRulesAndAuditViewEmbedsImmuneGraduationSectionInPreGate() throws {
        let viewURL = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .appendingPathComponent("Sources/AgentPulseNotch/Views/Settings/RulesAndAuditView.swift")
        let source = try String(contentsOf: viewURL, encoding: .utf8)

        XCTAssertTrue(source.contains("builtInPreGateSection\n        ImmuneGraduationSection(store: store)"))
        XCTAssertEqual(ApprovalRulesSubtab.allCases.count, 3)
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
    }
}
