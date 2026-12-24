import AppKit
import SwiftUI
import XCTest

@testable import AgentPulseNotch

@MainActor
final class Phase2ObservabilityAndUiTests: XCTestCase {
    private var createdSuiteNames: [String] = []

    override func tearDown() {
        for suiteName in createdSuiteNames {
            UserDefaults(suiteName: suiteName)?.removePersistentDomain(forName: suiteName)
        }
        createdSuiteNames.removeAll()
        super.tearDown()
    }

    private func makeIsolatedStore() -> PulseStore {
        let suiteName = "Phase2ObservabilityAndUiTests.\(UUID().uuidString)"
        createdSuiteNames.append(suiteName)
        let defaults = UserDefaults(suiteName: suiteName)!
        defaults.removePersistentDomain(forName: suiteName)
        return PulseStore(
            socketPath: "/tmp/nonexistent-phase2-\(UUID().uuidString).sock",
            userDefaults: defaults
        )
    }

    // MARK: - 1. SettingsTab 4 主区标题统一

    func testSettingsTabAssetsTitleUnifiedToExperienceAssetLibrary() {
        XCTAssertEqual(SettingsTab.savingsAndCleanup.title, "省时与规则清理")
        XCTAssertEqual(SettingsTab.toolsAndRuntime.title, "工具与运行")
        XCTAssertEqual(SettingsTab.rulesAndAudit.title, "安全与防浪费拦截")
        XCTAssertEqual(SettingsTab.about.title, "关于与卸载")
    }

    // MARK: - 2. 审计筛选补齐 .warned（「提醒」）

    func testAuditOutcomeFilterIncludesWarnedAndFiltersWarnedRecords() {
        XCTAssertTrue(DistilledObservabilityPresentation.AuditOutcomeFilter.allCases.contains(.warned))
        XCTAssertEqual(DistilledObservabilityPresentation.AuditOutcomeFilter.warned.title, "提醒")

        let records: [DistilledRuleAuditRecord] = [
            DistilledRuleAuditRecord(id: "aud-block", assetId: "r1", ruleTitle: "硬拦截", ruleKind: .hardGuard, outcome: .blocked),
            DistilledRuleAuditRecord(id: "aud-warn-1", assetId: "r2", ruleTitle: "文件避坑提醒", ruleKind: .softRule, outcome: .warned),
            DistilledRuleAuditRecord(id: "aud-warn-2", assetId: "r3", ruleTitle: "代码规范提醒", ruleKind: .hardGuard, outcome: .warned),
            DistilledRuleAuditRecord(id: "aud-allow", assetId: "r1", ruleTitle: "人工放行", ruleKind: .hardGuard, outcome: .overrideAllow),
            DistilledRuleAuditRecord(id: "aud-read", assetId: "r2", ruleTitle: "已查阅", ruleKind: .softRule, outcome: .ruleRead),
            DistilledRuleAuditRecord(id: "aud-bypass", assetId: "r4", ruleTitle: "绕过技能", ruleKind: .script, outcome: .skillBypass),
        ]

        let warnedOnly = DistilledObservabilityPresentation.filterAuditRecords(
            records,
            kindFilter: .all,
            outcomeFilter: .warned,
            assetIdFilter: nil
        )
        XCTAssertEqual(warnedOnly.map(\.id), ["aud-warn-1", "aud-warn-2"])

        let softWarnedOnly = DistilledObservabilityPresentation.filterAuditRecords(
            records,
            kindFilter: .softRule,
            outcomeFilter: .warned,
            assetIdFilter: nil
        )
        XCTAssertEqual(softWarnedOnly.map(\.id), ["aud-warn-1"])
    }

    // MARK: - 3. LlmSettingsView 调用统计聚合 Helper

    func testLlmUsageRemoteCallSummaryAggregatesSuccessAndDegradedCalls() {
        let withDegraded = LlmUsageWindowStats(
            remoteCalls: 7,
            localCacheHits: 2,
            degradedCalls: 3,
            promptTokens: 12_000,
            completionTokens: 4_500,
            totalTokens: 16_500
        )
        let degradedSummary = LlmUsageAuditHelper.remoteCallSummary(for: withDegraded)
        XCTAssertEqual(degradedSummary.totalRemoteCalls, 10)
        XCTAssertEqual(degradedSummary.valueText, "10 次")
        XCTAssertEqual(degradedSummary.subtitleText, "成功 7 · 异常 3")
        XCTAssertTrue(degradedSummary.hasDegraded)

        let allSucceeded = LlmUsageWindowStats(
            remoteCalls: 5,
            localCacheHits: 1,
            degradedCalls: 0
        )
        let successSummary = LlmUsageAuditHelper.remoteCallSummary(for: allSucceeded)
        XCTAssertEqual(successSummary.totalRemoteCalls, 5)
        XCTAssertEqual(successSummary.valueText, "5 次")
        XCTAssertEqual(successSummary.subtitleText, "全部成功")
        XCTAssertFalse(successSummary.hasDegraded)

        let zeroCalls = LlmUsageWindowStats()
        let zeroSummary = LlmUsageAuditHelper.remoteCallSummary(for: zeroCalls)
        XCTAssertEqual(zeroSummary.totalRemoteCalls, 0)
        XCTAssertEqual(zeroSummary.valueText, "0 次")
        XCTAssertEqual(zeroSummary.subtitleText, "全部成功")
        XCTAssertFalse(zeroSummary.hasDegraded)
    }

    // MARK: - 4. 复盘未读/待审计数对齐逻辑

    func testRetrospectivePendingCountAndAssetsBadgeAlignment() {
        let store = makeIsolatedStore()
        XCTAssertEqual(store.retrospectivePendingItemCount, 0)
        XCTAssertEqual(store.assetsPendingBadgeCount, 0)

        // 当深度复盘待审数为 0 时，兼容历史未读零散候选数
        store.applyAssetCandidatesUpdate([], unreadCandidateCount: 4)
        XCTAssertEqual(store.retrospectivePendingItemCount, 0)
        XCTAssertEqual(store.assetsPendingBadgeCount, 4)

        // 当存在项目深度复盘待审建议时，侧边栏角标优先对齐各项目待审总数
        let retroSnapshot = ProjectRetrospectiveSnapshot(
            projects: [
                RetrospectiveProjectSummary(
                    projectKey: "/tmp/proj-a",
                    projectName: "proj-a",
                    projectCwd: "/tmp/proj-a",
                    pendingItemCount: 2
                ),
                RetrospectiveProjectSummary(
                    projectKey: "/tmp/proj-b",
                    projectName: "proj-b",
                    projectCwd: "/tmp/proj-b",
                    pendingItemCount: 3
                ),
                RetrospectiveProjectSummary(
                    projectKey: "/tmp/proj-c",
                    projectName: "proj-c",
                    projectCwd: "/tmp/proj-c",
                    pendingItemCount: 0
                ),
            ],
            updatedAt: 1_765_500_000_000
        )
        store.handle(
            .retrospectiveSnapshot(
                snapshot: retroSnapshot,
                lastActionMessage: nil,
                lastActionOk: nil,
                lastAdoptedAssetId: nil,
                ts: 1_765_500_000_000
            )
        )

        XCTAssertEqual(store.retrospectivePendingItemCount, 5)
        XCTAssertEqual(store.assetsPendingBadgeCount, 5)
        // 「规则与清理」角标优先展示实时新规则（"+4 新"），不再被已冻结的旧项目复盘待审数抢占
        XCTAssertEqual(StatusBarPopoverView.resolveExperienceBadge(for: store).text, "+4 新")

        // 当未读新规则清零但仍有项目复盘待审项时，统一收口到「待审建议」口径（与规则与清理顶栏数字严格一致）
        store.applyAssetCandidatesUpdate([], unreadCandidateCount: 0)
        XCTAssertEqual(store.retrospectivePendingItemCount, 5)
        XCTAssertEqual(store.totalPendingRuleReviewCount, 5)
        XCTAssertEqual(StatusBarPopoverView.resolveExperienceBadge(for: store).text, "5 待审")
        XCTAssertEqual(
            StatusBarPopoverView.resolveExperienceRoute(for: store),
            .unusedRulesCleanup(.pendingReview)
        )
    }

    // MARK: - 5. 「去升为硬拦截」预填与 Token 胶囊直达 AI 用量审计导航

    func testUpgradeToHardGuardDraftAndOpenAiUsageAuditNavigation() {
        let violatedRule = DistilledActiveRuleItem(
            assetId: "rule-violated-1",
            title: "严禁执行 `git push --force` 覆盖远端分支",
            ruleKind: .softRule,
            level: "L1",
            scope: "project",
            projectName: "agentBuild",
            projectKey: "/Users/dev/work/agentBuild",
            contentPreview: "严禁使用 `git push --force` 强制推送",
            status: .violated,
            statusLabel: "多次未遵守",
            verdictReason: "生效后仍多次尝试强制推送",
            recommendation: .upgradeToL3,
            recommendationLabel: "建议升为硬拦截"
        )

        let draft = DistilledObservabilityPresentation.upgradeToHardGuardDraft(for: violatedRule)
        XCTAssertFalse(draft.pattern.isEmpty)
        XCTAssertEqual(draft.action, "deny")
        XCTAssertEqual(draft.scope, .privateProject)
        XCTAssertEqual(draft.workspaceCwd, "/Users/dev/work/agentBuild")
        XCTAssertFalse(draft.reason.isEmpty)

        let nav = SettingsNavigationModel(initialTab: .savingsAndCleanup, initialWorkshopSubtab: .rulesAndCleanup)
        nav.openPolicyRuleDraft(draft)
        XCTAssertEqual(nav.selectedTab, .rulesAndAudit)
        XCTAssertEqual(nav.rulesSubtab, .customRules)
        XCTAssertEqual(nav.scrollTargetId, "vigil-add-rule-form")
        XCTAssertEqual(nav.consumePendingPolicyRuleDraft(), draft)

        // 从项目深度复盘跳转至 AI 用量审计
        let auditNav = SettingsNavigationModel(initialTab: .savingsAndCleanup, initialWorkshopSubtab: .rulesAndCleanup)
        auditNav.openAiUsageAudit()
        XCTAssertEqual(auditNav.selectedTab, .toolsAndRuntime)
        XCTAssertEqual(auditNav.dataSourcesSubtab, .models)
        XCTAssertEqual(auditNav.scrollTargetId, SettingsNavigationModel.aiUsageAuditAnchorId)
        XCTAssertGreaterThan(auditNav.highlightedAiUsageAuditNonce, 0)
    }

    // MARK: - 6. 静态红线：确认降级入口已移除且无 macOS 26 禁用修饰符

    func testDowngradeButtonRemovedAndMacOS26RedlinesPreserved() throws {
        let macosRoot = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()

        let obsPath = macosRoot.appendingPathComponent("Sources/AgentPulseNotch/Views/Settings/DistilledObservabilityView.swift")
        let obsSource = try String(contentsOf: obsPath, encoding: .utf8)
        XCTAssertFalse(obsSource.contains("downgradeL1Rule"), "UI 层必须彻底移除 .downgradeL1Rule 调用")
        XCTAssertFalse(obsSource.contains("降为文字规矩"), "UI 层必须彻底移除不可逆降级按钮")
        XCTAssertFalse(obsSource.contains("降级为规矩"), "UI 层必须彻底移除不可逆降级按钮")

        let viewFiles = [
            "Sources/AgentPulseNotch/Views/Settings/SettingsView.swift",
            "Sources/AgentPulseNotch/Views/Settings/ExperienceDistillView.swift",
            "Sources/AgentPulseNotch/Views/Settings/ProjectRetrospectiveView.swift",
            "Sources/AgentPulseNotch/Views/Settings/DistilledObservabilityView.swift",
            "Sources/AgentPulseNotch/Views/Settings/LlmSettingsView.swift",
            "Sources/AgentPulseNotch/Views/StatusBarPopoverView.swift",
            "Sources/AgentPulseNotch/Views/NotchRootView.swift",
        ]
        let forbidden = [".blur(", ".compositingGroup(", ".transition(.move(edge: .top))", "matchedGeometryEffect", "LazyVStack"]
        for rel in viewFiles {
            let content = try String(contentsOf: macosRoot.appendingPathComponent(rel), encoding: .utf8)
            let codeOnly = content
                .components(separatedBy: .newlines)
                .filter { !$0.trimmingCharacters(in: .whitespaces).hasPrefix("//") }
                .joined(separator: "\n")
            for token in forbidden {
                XCTAssertFalse(codeOnly.contains(token), "\(rel) 不得包含 macOS 26 禁用写法: \(token)")
            }
        }
    }

    func testCompletionPeekBarRemovesExpandButtonAndKeepsJumpToHost() throws {
        let macosRoot = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()

        let notchRootPath = macosRoot.appendingPathComponent("Sources/AgentPulseNotch/Views/NotchRootView.swift")
        let notchRootSource = try String(contentsOf: notchRootPath, encoding: .utf8)
        let peekSectionRange = try XCTUnwrap(
            notchRootSource.range(of: "struct CompletionPeekBarView: View"),
            "NotchRootView.swift 应包含 CompletionPeekBarView"
        )
        let peekSection = String(notchRootSource[peekSectionRange.lowerBound...])
        XCTAssertFalse(peekSection.contains("展开查看"), "CompletionPeekBarView 不得再包含「展开查看」按钮")
        XCTAssertTrue(peekSection.contains("去窗口"), "CompletionPeekBarView 应保留「去窗口」按钮")
    }
}
