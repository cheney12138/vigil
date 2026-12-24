import AppKit
import SwiftUI
import XCTest

@testable import AgentPulseNotch

@MainActor
final class DistilledObservabilityViewTests: XCTestCase {
    private var createdSuiteNames: [String] = []

    override func tearDown() {
        for suiteName in createdSuiteNames {
            UserDefaults(suiteName: suiteName)?.removePersistentDomain(forName: suiteName)
        }
        createdSuiteNames.removeAll()
        super.tearDown()
    }

    private final class SentMessageRecorder: @unchecked Sendable {
        private let lock = NSLock()
        private var messages: [IpcClientMessage] = []

        func append(_ message: IpcClientMessage) {
            lock.lock()
            messages.append(message)
            lock.unlock()
        }

        func snapshot() -> [IpcClientMessage] {
            lock.lock()
            defer { lock.unlock() }
            return messages
        }
    }

    private func makeIsolatedStore() -> PulseStore {
        let suiteName = "DistilledObservabilityViewTests.\(UUID().uuidString)"
        createdSuiteNames.append(suiteName)
        let defaults = UserDefaults(suiteName: suiteName)!
        defaults.removePersistentDomain(forName: suiteName)
        return PulseStore(
            socketPath: "/tmp/nonexistent-observability-\(UUID().uuidString).sock",
            userDefaults: defaults
        )
    }

    private func makeConnectedStore() -> (store: PulseStore, recorder: SentMessageRecorder) {
        let suiteName = "DistilledObservabilityViewTests.\(UUID().uuidString)"
        createdSuiteNames.append(suiteName)
        let defaults = UserDefaults(suiteName: suiteName)!
        defaults.removePersistentDomain(forName: suiteName)
        let client = PulseSocketClient(socketPath: "/tmp/nonexistent-observability-\(UUID().uuidString).sock")
        let recorder = SentMessageRecorder()
        client.onSendForTesting = { message in
            recorder.append(message)
        }
        let store = PulseStore(
            socketPath: client.socketPath,
            client: client,
            userDefaults: defaults
        )
        store.setConnectedRunningForTesting(true)
        return (store, recorder)
    }

    func testResolveAiDistillButtonStateAllFourStates() {
        let running = ExperienceDistillView.resolveAiDistillButtonState(
            isRunning: true,
            pendingCount: 12,
            hasMoreAfterLastRun: true
        )
        XCTAssertEqual(running.title, "提取中…")
        XCTAssertFalse(running.highlighted)
        XCTAssertEqual(running.tooltip, "正在分析近 14 天内的新对话纠正记录…")

        let continuePending = ExperienceDistillView.resolveAiDistillButtonState(
            isRunning: false,
            pendingCount: 8,
            hasMoreAfterLastRun: true
        )
        XCTAssertEqual(continuePending.title, "继续提取")
        XCTAssertTrue(continuePending.highlighted)
        XCTAssertEqual(continuePending.tooltip, "近 14 天内还有 8 条新纠正记录待分析")

        let initialPending = ExperienceDistillView.resolveAiDistillButtonState(
            isRunning: false,
            pendingCount: 5,
            hasMoreAfterLastRun: false
        )
        XCTAssertEqual(initialPending.title, "AI 提取")
        XCTAssertTrue(initialPending.highlighted)
        XCTAssertEqual(initialPending.tooltip, "分析近 14 天内 5 条尚未提取的新对话纠正记录")

        let upToDate = ExperienceDistillView.resolveAiDistillButtonState(
            isRunning: false,
            pendingCount: 0,
            hasMoreAfterLastRun: true
        )
        XCTAssertEqual(upToDate.title, "已是最新")
        XCTAssertFalse(upToDate.highlighted)
        XCTAssertEqual(upToDate.tooltip, "近 14 天对话记录已全部提取，点击检查最新对话")

        let noModel = ExperienceDistillView.resolveAiDistillButtonState(
            isRunning: false,
            pendingCount: 0,
            hasMoreAfterLastRun: false,
            isLlmConfigured: false
        )
        XCTAssertEqual(noModel.title, "未配置模型")
        XCTAssertFalse(noModel.highlighted)
    }

    func testUnifiedPendingRuleReviewCountTotalRejectedCountAndThreeSectionFilter() throws {
        let store = makeIsolatedStore()
        let json = """
        {
          "type": "asset_candidates_update",
          "ts": 1760000123000,
          "assetCandidates": [
            {
              "id": "cand-live-1",
              "kind": "command_guard",
              "title": "避免全盘 find",
              "summary": "改用 rg",
              "scope": "global",
              "projectName": "",
              "latestAt": 1760000123000
            }
          ],
          "rejectedCandidates": [],
          "totalRejectedCount": 68
        }
        """
        let message = try JSONDecoder().decode(IpcServerMessage.self, from: Data(json.utf8))
        store.handle(message)
        XCTAssertEqual(store.totalRejectedCandidateCount, 68)

        let retro = ProjectRetrospectiveSnapshot(
            projects: [
                RetrospectiveProjectSummary(
                    projectKey: "/tmp/p1",
                    projectName: "p1",
                    projectCwd: "/tmp/p1",
                    pendingItemCount: 3
                )
            ],
            updatedAt: 1760000123000
        )
        store.handle(.retrospectiveSnapshot(
            snapshot: retro,
            lastActionMessage: nil,
            lastActionOk: nil,
            lastAdoptedAssetId: nil,
            ts: 1760000123000
        ))
        XCTAssertEqual(store.retrospectivePendingItemCount, 3)
        XCTAssertEqual(store.totalPendingRuleReviewCount, 4)
        XCTAssertEqual(store.assetsPendingBadgeCount, 4)

        XCTAssertEqual(RulesCleanupTopFilter.pendingReview.title, "待审建议")
        XCTAssertEqual(RulesCleanupTopFilter.activeRules.title, "生效中规则")

        let pendingView = DistilledObservabilityView(
            store: store,
            initialTopFilter: .pendingReview
        )
        .frame(width: 780, alignment: .topLeading)
        .background(VigilSettingsTheme.contentBackground)
        .environment(\.colorScheme, .dark)
        let pendingRenderer = ImageRenderer(content: pendingView)
        pendingRenderer.scale = 1.0
        XCTAssertNotNil(pendingRenderer.cgImage)

        let cleanupView = DistilledObservabilityView(
            store: store,
            initialTopFilter: .unused
        )
        .frame(width: 780, alignment: .topLeading)
        .background(VigilSettingsTheme.contentBackground)
        .environment(\.colorScheme, .dark)
        let cleanupRenderer = ImageRenderer(content: cleanupView)
        cleanupRenderer.scale = 1.0
        XCTAssertNotNil(cleanupRenderer.cgImage)
    }

    func testFilterRulesByKindAndAttention() {
        XCTAssertEqual(
            DistilledObservabilityPresentation.RuleKindFilter.allCases,
            [.all, .hardGuard, .script, .softRule]
        )
        XCTAssertEqual(DistilledObservabilityPresentation.RuleKindFilter.script.title, "工作流 Skill")

        let scriptBadge = DistilledObservabilityView.kindBadgeMeta(for: .script)
        XCTAssertEqual(scriptBadge.title, "工作流 Skill")
        XCTAssertEqual(scriptBadge.color, PulsePalette.sky)

        let rules: [DistilledActiveRuleItem] = [
            DistilledActiveRuleItem(assetId: "r1", title: "硬拦截-生效", ruleKind: .hardGuard, status: .effective),
            DistilledActiveRuleItem(assetId: "r2", title: "硬拦截-误报高", ruleKind: .hardGuard, status: .noisy),
            DistilledActiveRuleItem(assetId: "r3", title: "规矩-观察中", ruleKind: .softRule, status: .observing),
            DistilledActiveRuleItem(assetId: "r4", title: "规矩-反复破戒", ruleKind: .softRule, status: .violated),
            DistilledActiveRuleItem(assetId: "r5", title: "技能-长期未触发", ruleKind: .script, status: .unnecessary),
        ]

        XCTAssertEqual(
            DistilledObservabilityPresentation.filterRules(rules, kindFilter: .all, onlyAttention: false).map(\.assetId),
            ["r1", "r2", "r3", "r4", "r5"]
        )
        XCTAssertEqual(
            DistilledObservabilityPresentation.filterRules(rules, kindFilter: .hardGuard, onlyAttention: false).map(\.assetId),
            ["r1", "r2"]
        )
        XCTAssertEqual(
            DistilledObservabilityPresentation.filterRules(rules, kindFilter: .script, onlyAttention: false).map(\.assetId),
            ["r5"]
        )
        XCTAssertEqual(
            DistilledObservabilityPresentation.filterRules(rules, kindFilter: .softRule, onlyAttention: false).map(\.assetId),
            ["r3", "r4"]
        )
        XCTAssertEqual(
            DistilledObservabilityPresentation.filterRules(rules, kindFilter: .all, onlyAttention: true).map(\.assetId),
            ["r2", "r4", "r5"]
        )
        XCTAssertEqual(
            DistilledObservabilityPresentation.filterRules(rules, kindFilter: .hardGuard, onlyAttention: true).map(\.assetId),
            ["r2"]
        )
        XCTAssertEqual(
            DistilledObservabilityPresentation.filterRules(rules, kindFilter: .script, onlyAttention: true).map(\.assetId),
            ["r5"]
        )
        XCTAssertEqual(
            DistilledObservabilityPresentation.filterRules(rules, kindFilter: .softRule, onlyAttention: true).map(\.assetId),
            ["r4"]
        )
    }

    func testFilterAuditRecordsByKindOutcomeAndAssetId() {
        let records: [DistilledRuleAuditRecord] = [
            DistilledRuleAuditRecord(id: "a1", assetId: "r1", ruleTitle: "拦截推送", ruleKind: .hardGuard, outcome: .blocked),
            DistilledRuleAuditRecord(id: "a2", assetId: "r1", ruleTitle: "确认删除", ruleKind: .hardGuard, outcome: .confirmed),
            DistilledRuleAuditRecord(id: "a3", assetId: "r2", ruleTitle: "人工放行", ruleKind: .hardGuard, outcome: .overrideAllow),
            DistilledRuleAuditRecord(id: "a4", assetId: "r3", ruleTitle: "查阅手册", ruleKind: .softRule, outcome: .ruleRead),
            DistilledRuleAuditRecord(id: "a5", assetId: "r4", ruleTitle: "再次破戒", ruleKind: .softRule, outcome: .ruleViolated),
            DistilledRuleAuditRecord(id: "a6", assetId: "r2", ruleTitle: "触发告警", ruleKind: .hardGuard, outcome: .warned),
            DistilledRuleAuditRecord(id: "a7", assetId: "r5", ruleTitle: "执行技能", ruleKind: .script, outcome: .ruleRead),
        ]

        XCTAssertEqual(
            DistilledObservabilityPresentation.filterAuditRecords(
                records, kindFilter: .all, outcomeFilter: .all, assetIdFilter: nil
            ).map(\.id),
            ["a1", "a2", "a3", "a4", "a5", "a6", "a7"]
        )
        XCTAssertEqual(
            DistilledObservabilityPresentation.filterAuditRecords(
                records, kindFilter: .hardGuard, outcomeFilter: .blockedOrConfirm, assetIdFilter: nil
            ).map(\.id),
            ["a1", "a2"]
        )
        XCTAssertEqual(
            DistilledObservabilityPresentation.filterAuditRecords(
                records, kindFilter: .all, outcomeFilter: .warned, assetIdFilter: nil
            ).map(\.id),
            ["a6"]
        )
        XCTAssertEqual(
            DistilledObservabilityPresentation.filterAuditRecords(
                records, kindFilter: .all, outcomeFilter: .overrideAllow, assetIdFilter: nil
            ).map(\.id),
            ["a3"]
        )
        XCTAssertEqual(
            DistilledObservabilityPresentation.filterAuditRecords(
                records, kindFilter: .softRule, outcomeFilter: .ruleViolated, assetIdFilter: nil
            ).map(\.id),
            ["a5"]
        )
        XCTAssertEqual(
            DistilledObservabilityPresentation.filterAuditRecords(
                records, kindFilter: .softRule, outcomeFilter: .ruleRead, assetIdFilter: nil
            ).map(\.id),
            ["a4"]
        )
        XCTAssertEqual(
            DistilledObservabilityPresentation.filterAuditRecords(
                records, kindFilter: .script, outcomeFilter: .all, assetIdFilter: nil
            ).map(\.id),
            ["a7"]
        )
        XCTAssertEqual(
            DistilledObservabilityPresentation.filterAuditRecords(
                records, kindFilter: .all, outcomeFilter: .all, assetIdFilter: "r1"
            ).map(\.id),
            ["a1", "a2"]
        )
        XCTAssertEqual(
            DistilledObservabilityPresentation.filterAuditRecords(
                records, kindFilter: .all, outcomeFilter: .all, assetIdFilter: "   "
            ).count,
            7
        )
    }

    func testHitSummaryTextFormatting() {
        let zeroHard = DistilledActiveRuleItem(assetId: "h0", ruleKind: .hardGuard, activeDays: 5, totalHits: 0)
        XCTAssertEqual(DistilledObservabilityPresentation.hitSummaryText(for: zeroHard), "0 命中 · 5天")

        let mixedHard = DistilledActiveRuleItem(
            assetId: "h1",
            ruleKind: .hardGuard,
            totalHits: 9,
            denyCount: 4,
            confirmCount: 3,
            overrideAllowCount: 1,
            warnCount: 1
        )
        XCTAssertEqual(
            DistilledObservabilityPresentation.hitSummaryText(for: mixedHard),
            "拦截 4 · 确认 3 · 告警 1 · 放行 1"
        )

        let violatedSoft = DistilledActiveRuleItem(
            assetId: "s1",
            ruleKind: .softRule,
            beforeRecurrenceCount: 4,
            afterRecurrenceCount: 1,
            violationCount: 2,
            handbookReadCount: 5
        )
        XCTAssertEqual(DistilledObservabilityPresentation.hitSummaryText(for: violatedSoft), "未遵守 2 次")

        let reducedRecurrenceSoft = DistilledActiveRuleItem(
            assetId: "s2",
            ruleKind: .softRule,
            beforeRecurrenceCount: 5,
            afterRecurrenceCount: 0,
            violationCount: 0,
            handbookReadCount: 3
        )
        XCTAssertEqual(DistilledObservabilityPresentation.hitSummaryText(for: reducedRecurrenceSoft), "复发 5→0")

        let readOnlySoft = DistilledActiveRuleItem(
            assetId: "s3",
            ruleKind: .softRule,
            violationCount: 0,
            handbookReadCount: 7
        )
        XCTAssertEqual(DistilledObservabilityPresentation.hitSummaryText(for: readOnlySoft), "查阅 7 次")

        let idleSoft = DistilledActiveRuleItem(
            assetId: "s4",
            ruleKind: .softRule,
            activeDays: 9,
            violationCount: 0,
            handbookReadCount: 0
        )
        XCTAssertEqual(DistilledObservabilityPresentation.hitSummaryText(for: idleSoft), "0 触发 · 9天")

        let zeroScript = DistilledActiveRuleItem(assetId: "sc0", ruleKind: .script, activeDays: 3, totalHits: 0)
        XCTAssertEqual(DistilledObservabilityPresentation.hitSummaryText(for: zeroScript), "0 调用 · 3天")

        let hitScript = DistilledActiveRuleItem(assetId: "sc1", ruleKind: .script, activeDays: 3, totalHits: 6)
        XCTAssertEqual(DistilledObservabilityPresentation.hitSummaryText(for: hitScript), "已调用 6 次 · 3天")
    }

    func testOutcomeDisplayAndStatusColor() {
        XCTAssertEqual(DistilledObservabilityPresentation.outcomeDisplay(for: .blocked).label, "已拦截")
        XCTAssertEqual(DistilledObservabilityPresentation.outcomeDisplay(for: .blocked).color, PulsePalette.coral)

        XCTAssertEqual(DistilledObservabilityPresentation.outcomeDisplay(for: .confirmed).label, "弹出确认")
        XCTAssertEqual(DistilledObservabilityPresentation.outcomeDisplay(for: .confirmed).color, PulsePalette.amber)

        XCTAssertEqual(DistilledObservabilityPresentation.outcomeDisplay(for: .overrideAllow).label, "人工放行")
        XCTAssertEqual(DistilledObservabilityPresentation.outcomeDisplay(for: .overrideAllow).color, PulsePalette.sky)

        XCTAssertEqual(DistilledObservabilityPresentation.outcomeDisplay(for: .warned).label, "触发告警")
        XCTAssertEqual(DistilledObservabilityPresentation.outcomeDisplay(for: .warned).color, PulsePalette.amber)

        XCTAssertEqual(DistilledObservabilityPresentation.outcomeDisplay(for: .ruleRead).label, "已查阅生效")
        XCTAssertEqual(DistilledObservabilityPresentation.outcomeDisplay(for: .ruleRead).color, PulsePalette.emerald)

        XCTAssertEqual(DistilledObservabilityPresentation.outcomeDisplay(for: .ruleViolated).label, "未遵守提示")
        XCTAssertEqual(DistilledObservabilityPresentation.outcomeDisplay(for: .ruleViolated).color, PulsePalette.coral)

        XCTAssertEqual(DistilledObservabilityPresentation.statusColor(for: .effective), PulsePalette.emerald)
        XCTAssertEqual(DistilledObservabilityPresentation.statusColor(for: .observing), VigilSettingsTheme.metaText)
        XCTAssertEqual(DistilledObservabilityPresentation.statusColor(for: .noisy), PulsePalette.amber)
        XCTAssertEqual(DistilledObservabilityPresentation.statusColor(for: .violated), PulsePalette.coral)
        XCTAssertEqual(DistilledObservabilityPresentation.statusColor(for: .unnecessary), PulsePalette.amber)
    }

    func testWorkshopSubtabIncludesActiveRulesAndRendersOffscreen() {
        XCTAssertEqual(HarnessWorkshopSubtab.allCases, [.costAndHygiene, .hygieneAudit, .rulesAndCleanup, .localCleanup])
        XCTAssertEqual(HarnessWorkshopSubtab.costAndHygiene.title, "消耗分析")
        XCTAssertEqual(HarnessWorkshopSubtab.hygieneAudit.title, "换窗记录")
        XCTAssertEqual(HarnessWorkshopSubtab.rulesAndCleanup.title, "规则管理")
        XCTAssertEqual(HarnessWorkshopSubtab.localCleanup.title, "本机清理")

        let store = makeIsolatedStore()
        let emptyView = DistilledObservabilityView(store: store, onJumpToExperience: {})
            .padding(24)
            .frame(width: 780, alignment: .topLeading)
            .background(VigilSettingsTheme.contentBackground)
            .environment(\.colorScheme, .dark)

        let emptyRenderer = ImageRenderer(content: emptyView)
        emptyRenderer.scale = 1.0
        XCTAssertNotNil(emptyRenderer.cgImage)

        let snapshot = DistilledObservabilitySnapshot(
            generatedAt: 1_760_000_000_000,
            summary: DistilledObservabilitySummary(
                totalActive: 2,
                hitRuleCount: 2,
                effectiveCount: 1,
                attentionCount: 1,
                unnecessaryCount: 0,
                totalAuditEvents30d: 3
            ),
            activeRules: [
                DistilledActiveRuleItem(
                    assetId: "asset-1",
                    title: "禁止直接强推主干分支",
                    ruleKind: .hardGuard,
                    level: "L3",
                    scope: "global",
                    projectName: "",
                    activeDays: 12,
                    targetPaths: ["/Users/dev/.agentpulse/rules.json"],
                    contentPreview: "git push --force",
                    pattern: #"git\s+push\s+--force"#,
                    status: .effective,
                    statusLabel: "生效中",
                    verdictReason: "近 12 天拦停 3 次无误报",
                    recommendation: .keep,
                    recommendationLabel: "建议保留",
                    totalHits: 3,
                    denyCount: 3,
                    observedSessions: 8,
                    lastHitAt: 1_760_000_000_000
                ),
                DistilledActiveRuleItem(
                    assetId: "asset-2",
                    title: "不要在前端组件里直接发起 fetch",
                    ruleKind: .softRule,
                    level: "L1",
                    scope: "project",
                    projectName: "agentBuild",
                    activeDays: 7,
                    targetPaths: ["/Users/dev/.vigil/handbook/projects/agentBuild/ui.md"],
                    contentPreview: "请统一使用 apiClient 封装调用",
                    status: .violated,
                    statusLabel: "反复破戒",
                    verdictReason: "近 7 天仍有 2 次破戒未遵守",
                    recommendation: .upgradeToL3,
                    recommendationLabel: "建议升为硬拦截",
                    totalHits: 2,
                    violationCount: 2,
                    handbookReadCount: 4,
                    observedSessions: 5,
                    lastHitAt: 1_760_000_000_000
                ),
                DistilledActiveRuleItem(
                    assetId: "asset-3",
                    title: "一键跑 macOS 单测验证",
                    ruleKind: .script,
                    level: "L2",
                    scope: "project",
                    projectName: "agentBuild",
                    activeDays: 4,
                    targetPaths: ["/Users/dev/.vigil/skills/macos-test/run.sh"],
                    contentPreview: "cd macos && swift test",
                    status: .effective,
                    statusLabel: "生效中",
                    verdictReason: "近 4 天已调用 5 次",
                    recommendation: .keep,
                    recommendationLabel: "建议保留",
                    totalHits: 5,
                    observedSessions: 3,
                    lastHitAt: 1_760_000_000_000
                ),
            ],
            auditRecords: [
                DistilledRuleAuditRecord(
                    id: "aud-1",
                    ts: 1_760_000_000_000,
                    assetId: "asset-1",
                    ruleTitle: "禁止直接强推主干分支",
                    ruleKind: .hardGuard,
                    outcome: .blocked,
                    agentType: "claude-code",
                    projectName: "agentBuild",
                    toolName: "Bash",
                    target: "git push --force origin main",
                    detail: "触发硬拦截规则"
                ),
                DistilledRuleAuditRecord(
                    id: "aud-2",
                    ts: 1_760_000_000_500,
                    assetId: "asset-3",
                    ruleTitle: "一键跑 macOS 单测验证",
                    ruleKind: .script,
                    outcome: .ruleRead,
                    agentType: "claude-code",
                    projectName: "agentBuild",
                    toolName: "Skill",
                    target: "~/.vigil/skills/macos-test/run.sh",
                    detail: "已调用技能"
                ),
            ]
        )

        store.handle(
            .snapshot(
                sessions: [],
                workspaces: [],
                llmUsage: nil,
                pendingInteractions: [],
                notch: nil,
                agentSources: [],
                harnessWorkshop: nil,
                managedArtifacts: nil,
                approvalAudit: nil,
                distilledObservability: snapshot,
                ts: 1_760_000_000_000
            )
        )

        let populatedView = DistilledObservabilityView(store: store, onJumpToExperience: {})
            .padding(24)
            .frame(width: 780, alignment: .topLeading)
            .background(VigilSettingsTheme.contentBackground)
            .environment(\.colorScheme, .dark)

        let populatedRenderer = ImageRenderer(content: populatedView)
        populatedRenderer.scale = 1.0
        XCTAssertNotNil(populatedRenderer.cgImage)
    }

    func testInFlightAssetActionDistinguishesDismissFromPromoteAndOptimisticallyRemoves() {
        let store = makeIsolatedStore()
        let candDismiss = AssetCandidate(
            id: "cand-dismiss",
            fingerprint: "fp-dismiss",
            exportKind: .l1Rule,
            scope: "project",
            projectName: "demo",
            categoryLabel: "纠偏",
            title: "忽略测试规则",
            draftContent: "draft",
            targetPath: "/tmp/demo/rule.md",
            displayTargetPath: "~/demo/rule.md",
            hitCount: 1,
            distinctSessionCount: 1,
            confidence: 0.9,
            evidences: []
        )
        let candPromote = AssetCandidate(
            id: "cand-promote",
            fingerprint: "fp-promote",
            exportKind: .l3Hook,
            scope: "project",
            projectName: "demo",
            categoryLabel: "拦截",
            title: "启用测试规则",
            draftContent: "draft",
            targetPath: "/tmp/demo/rules.json",
            displayTargetPath: "~/demo/rules.json",
            hitCount: 2,
            distinctSessionCount: 2,
            confidence: 0.9,
            evidences: []
        )
        store.applyAssetCandidatesUpdate([candDismiss, candPromote])
        XCTAssertEqual(store.assetCandidates.count, 2)

        // Optimistic instant removal on dismiss
        store.submitAssetDecision(candidateId: "cand-dismiss", action: .dismiss)
        XCTAssertTrue(store.inFlightAssetIds.contains("cand-dismiss"))
        XCTAssertEqual(store.inFlightAssetAction(for: "cand-dismiss"), .dismiss)
        XCTAssertEqual(store.assetCandidates.map(\.id), ["cand-promote"])

        // Intermediate unrelated refresh must NOT flash the dismissed candidate back
        store.applyAssetCandidatesUpdate([candDismiss, candPromote])
        XCTAssertEqual(store.assetCandidates.map(\.id), ["cand-promote"])

        // Error ack rolls the candidate cleanly back
        store.handle(.ack(requestType: "asset_decision", ok: false, detail: "忽略失败", ts: 1000))
        XCTAssertFalse(store.inFlightAssetIds.contains("cand-dismiss"))
        XCTAssertNil(store.inFlightAssetAction(for: "cand-dismiss"))
        XCTAssertEqual(store.assetCandidates.map(\.id), ["cand-dismiss", "cand-promote"])

        // Optimistic promote clears cleanly upon successful decision result
        store.submitAssetDecision(candidateId: "cand-promote", action: .promote)
        XCTAssertEqual(store.inFlightAssetAction(for: "cand-promote"), .promote)
        XCTAssertEqual(store.assetCandidates.map(\.id), ["cand-dismiss"])
        store.applyAssetCandidatesUpdate(
            [candDismiss],
            lastDecision: AssetDecisionResult(
                candidateId: "cand-promote",
                action: .promote,
                ok: true,
                targetPath: nil,
                message: "已写入"
            )
        )
        XCTAssertNil(store.inFlightAssetAction(for: "cand-promote"))
        XCTAssertEqual(store.assetCandidates.map(\.id), ["cand-dismiss"])
    }

    func testDistilledActiveRuleItemAndAuditOutcomeBackwardAndForwardDecoding() throws {
        // 旧版 JSON（缺省技能演化新增字段）应兼容解码
        let legacyJson = """
        {
          "assetId": "legacy-skill-1",
          "title": "旧版技能",
          "ruleKind": "script",
          "level": "L2_SKILL",
          "scope": "project",
          "projectName": "agentBuild",
          "adoptedAt": 1760000000000,
          "activeDays": 5,
          "targetPaths": ["/tmp/skill.sh"],
          "ruleIds": [],
          "contentPreview": "echo ok",
          "status": "effective",
          "statusLabel": "生效中",
          "verdictReason": "正常",
          "recommendation": "keep",
          "recommendationLabel": "继续保留",
          "totalHits": 2,
          "denyCount": 0,
          "confirmCount": 0,
          "overrideAllowCount": 0,
          "warnCount": 0,
          "violationCount": 0,
          "handbookReadCount": 0,
          "observedSessions": 2
        }
        """
        let legacyItem = try JSONDecoder().decode(
            DistilledActiveRuleItem.self,
            from: Data(legacyJson.utf8)
        )
        XCTAssertNil(legacyItem.skillSlug)
        XCTAssertEqual(legacyItem.fileScopes, [])
        XCTAssertFalse(legacyItem.deliveryGateEnabled)
        XCTAssertTrue(legacyItem.deliveryGateEligible)
        XCTAssertEqual(legacyItem.bypassCount, 0)
        XCTAssertEqual(legacyItem.gateBlockCount, 0)
        XCTAssertEqual(legacyItem.recommendation, .keep)

        // 新版 JSON（含 skillSlug / fileScopes / deliveryGateEnabled / bypassCount / gateBlockCount / downgrade_to_l1 / skill_bypass）
        let modernJson = """
        {
          "assetId": "modern-skill-1",
          "title": "跑 macOS 协议单测",
          "ruleKind": "script",
          "level": "L2_SKILL",
          "scope": "project",
          "projectName": "agentBuild",
          "skillSlug": "macos-protocol-test",
          "fileScopes": ["macos/**", "src/**"],
          "deliveryGateEnabled": true,
          "deliveryGateEligible": false,
          "bypassCount": 3,
          "gateBlockCount": 2,
          "adoptedAt": 1760000000000,
          "activeDays": 9,
          "targetPaths": ["~/.vigil/skills/macos-protocol-test/run.sh"],
          "ruleIds": [],
          "contentPreview": "cd macos && swift test",
          "status": "effective",
          "statusLabel": "门禁守护中",
          "verdictReason": "已绑定提交前门禁",
          "recommendation": "downgrade_to_l1",
          "recommendationLabel": "可转为项目规矩",
          "totalHits": 7,
          "denyCount": 0,
          "confirmCount": 0,
          "overrideAllowCount": 0,
          "warnCount": 0,
          "violationCount": 0,
          "handbookReadCount": 0,
          "observedSessions": 6
        }
        """
        let modernItem = try JSONDecoder().decode(
            DistilledActiveRuleItem.self,
            from: Data(modernJson.utf8)
        )
        XCTAssertEqual(modernItem.skillSlug, "macos-protocol-test")
        XCTAssertEqual(modernItem.fileScopes, ["macos/**", "src/**"])
        XCTAssertTrue(modernItem.deliveryGateEnabled)
        XCTAssertFalse(modernItem.deliveryGateEligible)
        XCTAssertEqual(modernItem.bypassCount, 3)
        XCTAssertEqual(modernItem.gateBlockCount, 2)
        XCTAssertEqual(modernItem.recommendation, .downgradeToL1)

        let unknownRec = try JSONDecoder().decode(
            DistilledRuleRecommendation.self,
            from: Data(#""future_action""#.utf8)
        )
        XCTAssertEqual(unknownRec, .keep)

        let skillBypass = try JSONDecoder().decode(
            DistilledAuditOutcome.self,
            from: Data(#""skill_bypass""#.utf8)
        )
        XCTAssertEqual(skillBypass, .skillBypass)

        let unknownOutcome = try JSONDecoder().decode(
            DistilledAuditOutcome.self,
            from: Data(#""future_outcome""#.utf8)
        )
        XCTAssertEqual(unknownOutcome, .warned)
    }

    func testClientMessageDistillEvolveSkillEncodesAllActions() throws {
        let cases: [(DistillSkillEvolutionAction, String)] = [
            (.escalateL3Gate, "escalate_l3_gate"),
            (.revokeL3Gate, "revoke_l3_gate"),
            (.downgradeL1Rule, "downgrade_l1_rule"),
        ]
        for (action, expectedRaw) in cases {
            let data = try JSONEncoder().encode(
                IpcClientMessage.distillEvolveSkill(assetId: "skill-123", action: action)
            )
            let obj = try XCTUnwrap(try JSONSerialization.jsonObject(with: data) as? [String: Any])
            XCTAssertEqual(obj["type"] as? String, "distill_evolve_skill")
            XCTAssertEqual(obj["assetId"] as? String, "skill-123")
            XCTAssertEqual(obj["action"] as? String, expectedRaw)
        }
    }

    func testPulseStoreEvolveDistilledSkillTracksInFlightAndHandlesAck() {
        let (store, recorder) = makeConnectedStore()
        defer { store.setConnectedRunningForTesting(false) }

        // 空白 assetId 不发送消息
        store.evolveDistilledSkill(assetId: "   ", action: .escalateL3Gate)
        XCTAssertTrue(store.inFlightSkillEvolutionAssetIds.isEmpty)
        XCTAssertTrue(recorder.snapshot().isEmpty)

        // 发送绑定提交前门禁
        store.evolveDistilledSkill(assetId: "skill-77", action: .escalateL3Gate)
        XCTAssertTrue(store.inFlightSkillEvolutionAssetIds.contains("skill-77"))
        XCTAssertEqual(recorder.snapshot().count, 1)
        guard case let .distillEvolveSkill(sentAssetId, sentAction)? = recorder.snapshot().last else {
            return XCTFail("Expected .distillEvolveSkill message")
        }
        XCTAssertEqual(sentAssetId, "skill-77")
        XCTAssertEqual(sentAction, .escalateL3Gate)

        // in-flight 期间重复点击被忽略
        store.evolveDistilledSkill(assetId: "skill-77", action: .downgradeL1Rule)
        XCTAssertEqual(recorder.snapshot().count, 1)

        // 收到成功 ack 后清理 in-flight 并更新提示消息
        store.handle(.ack(requestType: "distill_evolve_skill", ok: true, detail: "已绑定提交前门禁", ts: 1000))
        XCTAssertTrue(store.inFlightSkillEvolutionAssetIds.isEmpty)
        XCTAssertEqual(store.toastMessage, "已绑定提交前门禁")

        // 收到失败 ack 同样清理 in-flight 并展示错误提示
        store.evolveDistilledSkill(assetId: "skill-77", action: .revokeL3Gate)
        XCTAssertTrue(store.inFlightSkillEvolutionAssetIds.contains("skill-77"))
        store.handle(.ack(requestType: "distill_evolve_skill", ok: false, detail: "解除门禁失败", ts: 2000))
        XCTAssertTrue(store.inFlightSkillEvolutionAssetIds.isEmpty)
        XCTAssertEqual(store.toastMessage, "解除门禁失败")
    }

    func testSkillPresentationHelpersAndBypassAuditFilter() {
        XCTAssertEqual(DistilledObservabilityPresentation.outcomeLabel(for: .skillBypass), "未调用 Skill")
        XCTAssertEqual(DistilledObservabilityPresentation.outcomeTint(for: .skillBypass), PulsePalette.amber)

        let gatedSkill = DistilledActiveRuleItem(
            assetId: "sk-gated",
            ruleKind: .script,
            totalHits: 4,
            fileScopes: ["macos/**", "src/**"],
            deliveryGateEnabled: true,
            bypassCount: 1,
            gateBlockCount: 2
        )
        XCTAssertEqual(
            DistilledObservabilityPresentation.hitSummaryText(for: gatedSkill),
            "提交前必检 · 已调用 4 次 · 拦截 2 次"
        )
        XCTAssertEqual(
            DistilledObservabilityPresentation.fileScopesSummaryText(for: gatedSkill),
            "关联范围：macos/**、src/**"
        )
        XCTAssertEqual(
            DistilledObservabilityPresentation.evolutionPrimaryButtonTitle(for: gatedSkill),
            "取消提交前检查"
        )
        XCTAssertEqual(
            DistilledObservabilityPresentation.evolutionPrimaryButtonTooltip(for: gatedSkill),
            "取消提交前检查，恢复为按需复用的普通工作流 Skill"
        )
        XCTAssertEqual(
            DistilledObservabilityPresentation.evolutionPrimaryAction(for: gatedSkill),
            .revokeL3Gate
        )
        XCTAssertEqual(
            DistilledObservabilityPresentation.skillGateDescriptionText(for: gatedSkill),
            "已加入提交前检查清单：改过相关代码若漏跑其中步骤就想 git commit / push，会先弹确认防漏测（AI 自己手敲跑完所有步骤同样直接放行）"
        )
        XCTAssertTrue(
            DistilledObservabilityPresentation.skillGateDescriptionText(for: gatedSkill)
                .contains("手敲跑完所有步骤同样直接放行")
        )

        let bypassedSkill = DistilledActiveRuleItem(
            assetId: "sk-bypassed",
            ruleKind: .script,
            recommendation: .upgradeToL3,
            totalHits: 1,
            bypassCount: 3
        )
        XCTAssertEqual(
            DistilledObservabilityPresentation.hitSummaryText(for: bypassedSkill),
            "已调用 1 次 · 未使用 3 次"
        )
        XCTAssertNil(DistilledObservabilityPresentation.fileScopesSummaryText(for: bypassedSkill))
        XCTAssertEqual(
            DistilledObservabilityPresentation.evolutionPrimaryButtonTitle(for: bypassedSkill),
            "设为提交前检查"
        )
        XCTAssertEqual(
            DistilledObservabilityPresentation.evolutionPrimaryButtonTooltip(for: bypassedSkill),
            "把这组验证步骤设为提交前检查清单；AI 自己手敲跑完所有步骤同样放行，只有漏跑步骤时才在提交前弹确认"
        )
        XCTAssertEqual(
            DistilledObservabilityPresentation.evolutionPrimaryAction(for: bypassedSkill),
            .escalateL3Gate
        )
        XCTAssertEqual(
            DistilledObservabilityPresentation.skillGateDescriptionText(for: bypassedSkill),
            "把这组步骤作为提交前检查清单：改过相关代码若漏跑其中步骤就想 git commit / push，会先弹确认防漏测（AI 自己手敲跑完所有步骤同样直接放行，不强求必须调用脚本）"
        )
        XCTAssertTrue(
            DistilledObservabilityPresentation.skillGateDescriptionText(for: bypassedSkill)
                .contains("手敲跑完所有步骤同样直接放行")
        )

        let eligibleDisabledSkill = DistilledActiveRuleItem(
            assetId: "sk-eligible-disabled",
            ruleKind: .script,
            deliveryGateEnabled: false,
            deliveryGateEligible: true
        )
        let ineligibleDisabledSkill = DistilledActiveRuleItem(
            assetId: "sk-ineligible-disabled",
            ruleKind: .script,
            deliveryGateEnabled: false,
            deliveryGateEligible: false
        )
        let ineligibleEnabledSkill = DistilledActiveRuleItem(
            assetId: "sk-ineligible-enabled",
            ruleKind: .script,
            deliveryGateEnabled: true,
            deliveryGateEligible: false
        )
        let softRuleItem = DistilledActiveRuleItem(
            assetId: "rule-soft",
            ruleKind: .softRule,
            deliveryGateEnabled: true,
            deliveryGateEligible: true
        )
        XCTAssertTrue(DistilledObservabilityPresentation.shouldShowSkillGateToggle(for: eligibleDisabledSkill))
        XCTAssertFalse(DistilledObservabilityPresentation.shouldShowSkillGateToggle(for: ineligibleDisabledSkill))
        XCTAssertTrue(DistilledObservabilityPresentation.shouldShowSkillGateToggle(for: ineligibleEnabledSkill))
        XCTAssertFalse(DistilledObservabilityPresentation.shouldShowSkillGateToggle(for: softRuleItem))

        let records: [DistilledRuleAuditRecord] = [
            DistilledRuleAuditRecord(id: "b1", assetId: "sk-bypassed", ruleTitle: "跑单测", ruleKind: .script, outcome: .skillBypass),
            DistilledRuleAuditRecord(id: "v1", assetId: "r1", ruleTitle: "规矩", ruleKind: .softRule, outcome: .ruleViolated),
            DistilledRuleAuditRecord(id: "r1", assetId: "sk-gated", ruleTitle: "跑单测", ruleKind: .script, outcome: .ruleRead),
        ]
        XCTAssertEqual(
            DistilledObservabilityPresentation.filterAuditRecords(
                records, kindFilter: .all, outcomeFilter: .ruleViolated, assetIdFilter: nil
            ).map(\.id),
            ["b1", "v1"]
        )
        XCTAssertEqual(
            DistilledObservabilityPresentation.filterAuditRecords(
                records, kindFilter: .script, outcomeFilter: .ruleViolated, assetIdFilter: nil
            ).map(\.id),
            ["b1"]
        )
    }

    func testSkillEvolutionCardsRenderOffscreenAndObeyMacOS26AndCopyRedlines() throws {
        let store = makeIsolatedStore()
        let snapshot = DistilledObservabilitySnapshot(
            generatedAt: 1_760_000_000_000,
            summary: DistilledObservabilitySummary(
                totalActive: 4,
                hitRuleCount: 3,
                effectiveCount: 2,
                attentionCount: 2,
                unnecessaryCount: 1,
                totalAuditEvents30d: 4
            ),
            activeRules: [
                DistilledActiveRuleItem(
                    assetId: "sk-normal",
                    title: "普通按需技能",
                    ruleKind: .script,
                    level: "L2_SKILL",
                    scope: "project",
                    projectName: "agentBuild",
                    activeDays: 5,
                    targetPaths: ["~/.vigil/skills/normal/run.sh"],
                    contentPreview: "npm run typecheck",
                    status: .effective,
                    statusLabel: "生效中",
                    verdictReason: "已调用 3 次",
                    recommendation: .keep,
                    recommendationLabel: "继续保留",
                    totalHits: 3,
                    skillSlug: "normal-skill",
                    fileScopes: ["src/**"]
                ),
                DistilledActiveRuleItem(
                    assetId: "sk-gated",
                    title: "已绑定门禁技能",
                    ruleKind: .script,
                    level: "L2_SKILL",
                    scope: "project",
                    projectName: "agentBuild",
                    activeDays: 8,
                    targetPaths: ["~/.vigil/skills/gated/run.sh"],
                    contentPreview: "cd macos && swift test",
                    status: .effective,
                    statusLabel: "门禁守护中",
                    verdictReason: "近 8 天门禁拦停 2 次",
                    recommendation: .keep,
                    recommendationLabel: "保持门禁",
                    totalHits: 6,
                    skillSlug: "gated-skill",
                    fileScopes: ["macos/**", "src/**"],
                    deliveryGateEnabled: true,
                    gateBlockCount: 2
                ),
                DistilledActiveRuleItem(
                    assetId: "sk-bypassed",
                    title: "多次绕过建议升格技能",
                    ruleKind: .script,
                    level: "L2_SKILL",
                    scope: "project",
                    projectName: "agentBuild",
                    activeDays: 6,
                    targetPaths: ["~/.vigil/skills/bypassed/run.sh"],
                    contentPreview: "npm test",
                    status: .violated,
                    statusLabel: "多次被绕过",
                    verdictReason: "近 6 天被绕过 4 次，建议绑定提交前门禁",
                    recommendation: .upgradeToL3,
                    recommendationLabel: "建议升格门禁",
                    totalHits: 1,
                    skillSlug: "bypassed-skill",
                    fileScopes: ["src/domain/**"],
                    bypassCount: 4
                ),
                DistilledActiveRuleItem(
                    assetId: "sk-downgrade",
                    title: "长期未用建议退化技能",
                    ruleKind: .script,
                    level: "L2_SKILL",
                    scope: "project",
                    projectName: "agentBuild",
                    activeDays: 20,
                    targetPaths: ["~/.vigil/skills/idle/run.sh"],
                    contentPreview: "scripts/check.sh",
                    status: .unnecessary,
                    statusLabel: "长期未命中",
                    verdictReason: "连续 20 天未调用，可转为项目规矩",
                    recommendation: .downgradeToL1,
                    recommendationLabel: "可转为规矩",
                    totalHits: 0,
                    skillSlug: "idle-skill"
                ),
            ],
            auditRecords: [
                DistilledRuleAuditRecord(
                    id: "aud-bypass-1",
                    ts: 1_760_000_001_000,
                    assetId: "sk-bypassed",
                    ruleTitle: "多次绕过建议升格技能",
                    ruleKind: .script,
                    outcome: .skillBypass,
                    agentType: "claude-code",
                    projectName: "agentBuild",
                    toolName: "Bash",
                    target: "npm test -- --run",
                    detail: "未调用对应技能脚本"
                ),
            ]
        )

        store.handle(
            .snapshot(
                sessions: [],
                workspaces: [],
                llmUsage: nil,
                pendingInteractions: [],
                notch: nil,
                agentSources: [],
                harnessWorkshop: nil,
                managedArtifacts: nil,
                approvalAudit: nil,
                distilledObservability: snapshot,
                ts: 1_760_000_000_000
            )
        )

        let view = DistilledObservabilityView(store: store, onJumpToExperience: {})
            .padding(24)
            .frame(width: 780, alignment: .topLeading)
            .background(VigilSettingsTheme.contentBackground)
            .environment(\.colorScheme, .dark)

        let renderer = ImageRenderer(content: view)
        renderer.scale = 1.0
        XCTAssertNotNil(renderer.cgImage)

        // 静态红线检查：禁止 macOS 26 禁用修饰符与用户不可见内部黑话
        let viewPath = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .appendingPathComponent("Sources/AgentPulseNotch/Views/Settings/DistilledObservabilityView.swift")
        let source = try String(contentsOf: viewPath, encoding: .utf8)
        let codeOnly = source
            .components(separatedBy: .newlines)
            .filter { !$0.trimmingCharacters(in: .whitespaces).hasPrefix("//") }
            .joined(separator: "\n")

        for forbiddenModifier in [".blur(", ".compositingGroup(", ".compositingGroup()", ".transition(.move(edge: .top))", "matchedGeometryEffect"] {
            XCTAssertFalse(
                codeOnly.contains(forbiddenModifier),
                "DistilledObservabilityView.swift 不得包含 macOS 26 禁用修饰符: \(forbiddenModifier)"
            )
        }

        // 检查所有引号内的中文/界面文本不含内部术语黑话
        let stringLiteralsRegex = try NSRegularExpression(pattern: #""([^"\\]|\\.)*""#)
        let matches = stringLiteralsRegex.matches(in: codeOnly, range: NSRange(codeOnly.startIndex..., in: codeOnly))
        for match in matches {
            if let range = Range(match.range, in: codeOnly) {
                let literal = String(codeOnly[range])
                for jargon in ["L1", "L2", "L3", "Hook", "fileScope", "Fingerprint"] {
                    XCTAssertFalse(
                        literal.localizedCaseInsensitiveContains(jargon),
                        "DistilledObservabilityView 界面文案禁止出现内部术语 \(jargon): \(literal)"
                    )
                }
            }
        }
    }

    func testDistillObservabilityNoticeLifecycleAndBannerOffscreenRender() {
        let store = makeIsolatedStore()
        XCTAssertNil(store.distillObservabilityNotice)

        // 1. distill_disable_asset 成功回执（含默认大白话文案与去经验沉淀跳转标记）
        store.handle(.ack(requestType: "distill_disable_asset", ok: true, detail: "", ts: 1000))
        XCTAssertEqual(store.distillObservabilityNotice?.ok, true)
        XCTAssertEqual(
            store.distillObservabilityNotice?.message,
            "已停用并退回「待审建议」，可随时重新启用"
        )
        XCTAssertEqual(store.distillObservabilityNotice?.showJumpToExperience, true)

        // 含跳转按钮的成功通知横幅可正常离屏渲染
        let successNoticeView = DistilledObservabilityView(store: store, onJumpToExperience: {})
            .padding(24)
            .frame(width: 780, alignment: .topLeading)
            .background(VigilSettingsTheme.contentBackground)
            .environment(\.colorScheme, .dark)
        let successRenderer = ImageRenderer(content: successNoticeView)
        successRenderer.scale = 1.0
        XCTAssertNotNil(successRenderer.cgImage)

        // 2. distill_evolve_skill 成功回执（不展示去经验沉淀跳转）
        store.handle(.ack(requestType: "distill_evolve_skill", ok: true, detail: "", ts: 2000))
        XCTAssertEqual(store.distillObservabilityNotice?.ok, true)
        XCTAssertEqual(store.distillObservabilityNotice?.message, "技能保护方式已更新")
        XCTAssertEqual(store.distillObservabilityNotice?.showJumpToExperience, false)

        // 3. distill_disable_asset 失败回执（不展示跳转）与离屏渲染
        store.handle(.ack(requestType: "distill_disable_asset", ok: false, detail: "卸载脚本失败", ts: 3000))
        XCTAssertEqual(store.distillObservabilityNotice?.ok, false)
        XCTAssertEqual(store.distillObservabilityNotice?.message, "卸载脚本失败")
        XCTAssertEqual(store.distillObservabilityNotice?.showJumpToExperience, false)

        let errorNoticeView = DistilledObservabilityView(store: store, onJumpToExperience: {})
            .padding(24)
            .frame(width: 780, alignment: .topLeading)
            .background(VigilSettingsTheme.contentBackground)
            .environment(\.colorScheme, .dark)
        let errorRenderer = ImageRenderer(content: errorNoticeView)
        errorRenderer.scale = 1.0
        XCTAssertNotNil(errorRenderer.cgImage)

        // 4. dismissDistillObservabilityNotice 清空通知
        store.dismissDistillObservabilityNotice()
        XCTAssertNil(store.distillObservabilityNotice)
    }

    func testNewlyEnabledTabBadgeIncrementDismissAndRowBreathingDotLifecycle() {
        let store = makeIsolatedStore()
        XCTAssertEqual(store.unreadNewlyEnabledAssetCount, 0)
        XCTAssertFalse(store.isNewlyEnabledDistilledAssetHighlighted("cand-skill-1"))

        // 1. 启用第 1 条（普通经验沉淀 promote）-> +1 且标记左侧呼吸灯
        store.submitAssetDecision(candidateId: "cand-skill-1", action: .promote)
        XCTAssertEqual(store.unreadNewlyEnabledAssetCount, 1)
        XCTAssertTrue(store.isNewlyEnabledDistilledAssetHighlighted("cand-skill-1"))

        // 2. 启用第 2 条（来自灵动岛实时沉淀 promote）-> +2 且两条均标记呼吸灯
        store.respondToLiveDistillPrompt(promptId: "live:cand-rule-2", action: "promote")
        XCTAssertEqual(store.unreadNewlyEnabledAssetCount, 2)
        XCTAssertTrue(store.isNewlyEnabledDistilledAssetHighlighted("cand-rule-2"))

        // 3. 启用第 3 条若后端返回失败 -> 自动回滚计数与高亮，不影响已成功的 2 条
        store.submitAssetDecision(candidateId: "cand-guard-3", action: .promote)
        XCTAssertEqual(store.unreadNewlyEnabledAssetCount, 3)
        store.applyAssetCandidatesUpdate(
            [],
            lastDecision: AssetDecisionResult(
                candidateId: "cand-guard-3",
                action: .promote,
                ok: false,
                message: "写入失败"
            )
        )
        XCTAssertEqual(store.unreadNewlyEnabledAssetCount, 2)
        XCTAssertFalse(store.isNewlyEnabledDistilledAssetHighlighted("cand-guard-3"))

        // 4. 分段器 +2 气泡离屏渲染
        let nav = SettingsNavigationModel(initialTab: .savingsAndCleanup, initialWorkshopSubtab: .rulesAndCleanup)
        let workshopView = HarnessWorkshopView(store: store, navigation: nav)
            .padding(24)
            .frame(width: 780, alignment: .topLeading)
            .background(VigilSettingsTheme.contentBackground)
            .environment(\.colorScheme, .dark)
        let workshopRenderer = ImageRenderer(content: workshopView)
        workshopRenderer.scale = 1.0
        XCTAssertNotNil(workshopRenderer.cgImage)

        // 5. 切入「已启用与审计」查看 -> +2 气泡消失，但两条的左侧呼吸灯仍保留直到逐条点开或离开
        store.markNewlyEnabledDistilledTabViewed()
        XCTAssertEqual(store.unreadNewlyEnabledAssetCount, 0)
        XCTAssertTrue(store.isNewlyEnabledDistilledAssetHighlighted("cand-skill-1"))
        XCTAssertTrue(store.isNewlyEnabledDistilledAssetHighlighted("cand-rule-2"))

        let snapshot = DistilledObservabilitySnapshot(
            generatedAt: 1_760_000_000_000,
            summary: DistilledObservabilitySummary(
                totalActive: 2,
                hitRuleCount: 0,
                effectiveCount: 0,
                attentionCount: 0,
                unnecessaryCount: 0,
                totalAuditEvents30d: 0
            ),
            activeRules: [
                DistilledActiveRuleItem(
                    assetId: "cand-skill-1",
                    title: "新启用技能",
                    ruleKind: .script,
                    level: "L2_SKILL",
                    scope: "project",
                    projectName: "agentBuild",
                    activeDays: 0,
                    targetPaths: ["~/.vigil/skills/s1/run.sh"],
                    contentPreview: "npm test",
                    status: .observing,
                    statusLabel: "观察中",
                    verdictReason: "刚启用",
                    recommendation: .keep,
                    recommendationLabel: "继续观察",
                    totalHits: 0
                ),
                DistilledActiveRuleItem(
                    assetId: "cand-rule-2",
                    title: "新启用规矩",
                    ruleKind: .softRule,
                    level: "L1_RULE",
                    scope: "project",
                    projectName: "agentBuild",
                    activeDays: 0,
                    targetPaths: ["~/.vigil/handbook/p.md"],
                    contentPreview: "修改代码后先跑测试",
                    status: .observing,
                    statusLabel: "观察中",
                    verdictReason: "刚启用",
                    recommendation: .keep,
                    recommendationLabel: "继续观察",
                    totalHits: 0
                ),
            ],
            auditRecords: []
        )
        store.applyAssetCandidatesUpdate([], distilledObservability: snapshot)

        let obsView = DistilledObservabilityView(store: store, onJumpToExperience: {})
            .padding(24)
            .frame(width: 780, alignment: .topLeading)
            .background(VigilSettingsTheme.contentBackground)
            .environment(\.colorScheme, .dark)
        let obsRenderer = ImageRenderer(content: obsView)
        obsRenderer.scale = 1.0
        XCTAssertNotNil(obsRenderer.cgImage)

        // 6. 点击展开第 1 条 -> 仅熄灭第 1 条呼吸灯；离开页签 -> 清空全部剩余呼吸灯
        store.clearHighlightedNewlyEnabledAsset("cand-skill-1")
        XCTAssertFalse(store.isNewlyEnabledDistilledAssetHighlighted("cand-skill-1"))
        XCTAssertTrue(store.isNewlyEnabledDistilledAssetHighlighted("cand-rule-2"))

        store.clearAllHighlightedNewlyEnabledAssets()
        XCTAssertFalse(store.isNewlyEnabledDistilledAssetHighlighted("cand-rule-2"))
    }

    func testClientMessageDistillPromoteAssetGlobalEncoding() throws {
        let data = try JSONEncoder().encode(
            IpcClientMessage.distillPromoteAssetGlobal(assetId: "rule-promote-1")
        )
        let obj = try XCTUnwrap(try JSONSerialization.jsonObject(with: data) as? [String: Any])
        XCTAssertEqual(obj["type"] as? String, "distill_promote_asset_global")
        XCTAssertEqual(obj["assetId"] as? String, "rule-promote-1")
    }

    func testPromoteToGlobalPresentationEligibilityAndConfirmMessages() {
        let projectHardGuard = DistilledActiveRuleItem(
            assetId: "hg-proj",
            ruleKind: .hardGuard,
            scope: "project",
            projectName: "agentBuild"
        )
        let projectSoftRule = DistilledActiveRuleItem(
            assetId: "sr-proj",
            ruleKind: .softRule,
            scope: "project",
            projectName: "agentBuild"
        )
        let globalHardGuard = DistilledActiveRuleItem(
            assetId: "hg-global",
            ruleKind: .hardGuard,
            scope: "global"
        )
        let globalSoftRule = DistilledActiveRuleItem(
            assetId: "sr-global",
            ruleKind: .softRule,
            scope: "global"
        )
        let projectScript = DistilledActiveRuleItem(
            assetId: "sk-proj",
            ruleKind: .script,
            scope: "project",
            projectName: "agentBuild"
        )

        XCTAssertTrue(DistilledObservabilityPresentation.canPromoteToGlobal(for: projectHardGuard))
        XCTAssertTrue(DistilledObservabilityPresentation.canPromoteToGlobal(for: projectSoftRule))
        XCTAssertFalse(DistilledObservabilityPresentation.canPromoteToGlobal(for: globalHardGuard))
        XCTAssertFalse(DistilledObservabilityPresentation.canPromoteToGlobal(for: globalSoftRule))
        XCTAssertFalse(DistilledObservabilityPresentation.canPromoteToGlobal(for: projectScript))

        XCTAssertEqual(
            DistilledObservabilityPresentation.promoteToGlobalConfirmMessage(
                for: projectHardGuard,
                scopeLabel: "agentBuild"
            ),
            "将把这条拦截规则从「agentBuild」迁移至全局规则（~/.agentpulse/rules.json），之后对本机所有项目生效。"
        )
        XCTAssertEqual(
            DistilledObservabilityPresentation.promoteToGlobalConfirmMessage(
                for: projectHardGuard,
                scopeLabel: ""
            ),
            "将把这条拦截规则从当前项目迁移至全局规则（~/.agentpulse/rules.json），之后对本机所有项目生效。"
        )
        XCTAssertEqual(
            DistilledObservabilityPresentation.promoteToGlobalConfirmMessage(
                for: projectSoftRule,
                scopeLabel: "agentBuild"
            ),
            "将把这条文本提示从「agentBuild」迁移至全局规范，之后对所有 AI 工具与项目生效。"
        )
        XCTAssertEqual(
            DistilledObservabilityPresentation.promoteToGlobalConfirmMessage(
                for: projectSoftRule,
                scopeLabel: ""
            ),
            "将把这条文本提示从当前项目迁移至全局规范，之后对所有 AI 工具与项目生效。"
        )
        XCTAssertEqual(
            DistilledObservabilityPresentation.promoteToGlobalConfirmMessage(
                for: projectScript,
                scopeLabel: "agentBuild"
            ),
            "将把这条工作流 Skill 从「agentBuild」迁移至全局目录，之后对本机所有项目生效。"
        )
    }

    func testPulseStorePromoteDistilledAssetToGlobalTracksInFlightAndHandlesAck() {
        let (store, recorder) = makeConnectedStore()
        defer { store.setConnectedRunningForTesting(false) }

        // 空白 assetId 不发送消息
        store.promoteDistilledAssetToGlobal(assetId: "   ")
        XCTAssertTrue(store.inFlightPromoteGlobalAssetIds.isEmpty)
        XCTAssertTrue(recorder.snapshot().isEmpty)

        // 发送升级为全局规则请求并标记 in-flight
        store.promoteDistilledAssetToGlobal(assetId: "rule-local-1")
        XCTAssertTrue(store.inFlightPromoteGlobalAssetIds.contains("rule-local-1"))
        XCTAssertEqual(recorder.snapshot().count, 1)
        guard case let .distillPromoteAssetGlobal(sentAssetId)? = recorder.snapshot().last else {
            return XCTFail("Expected .distillPromoteAssetGlobal message")
        }
        XCTAssertEqual(sentAssetId, "rule-local-1")

        // in-flight 期间防重入
        store.promoteDistilledAssetToGlobal(assetId: "rule-local-1")
        XCTAssertEqual(recorder.snapshot().count, 1)

        // 收到成功 ack 后清除 in-flight 并展示提示
        store.handle(.ack(requestType: "distill_promote_asset_global", ok: true, detail: "已迁移为全局规则", ts: 1000))
        XCTAssertTrue(store.inFlightPromoteGlobalAssetIds.isEmpty)
        XCTAssertEqual(store.toastMessage, "已迁移为全局规则")
        XCTAssertEqual(store.distillObservabilityNotice?.ok, true)
        XCTAssertEqual(store.distillObservabilityNotice?.message, "已迁移为全局规则")

        // 收到新 assetCandidatesUpdate（该条目 scope 已变为 global）也会同步清理 in-flight
        store.promoteDistilledAssetToGlobal(assetId: "rule-local-2")
        XCTAssertTrue(store.inFlightPromoteGlobalAssetIds.contains("rule-local-2"))
        let updatedSnapshot = DistilledObservabilitySnapshot(
            generatedAt: 2000,
            summary: DistilledObservabilitySummary(
                totalActive: 1,
                hitRuleCount: 0,
                effectiveCount: 1,
                attentionCount: 0,
                unnecessaryCount: 0,
                totalAuditEvents30d: 0
            ),
            activeRules: [
                DistilledActiveRuleItem(
                    assetId: "rule-local-2",
                    title: "已升级全局规矩",
                    ruleKind: .softRule,
                    scope: "global"
                )
            ],
            auditRecords: []
        )
        store.applyAssetCandidatesUpdate([], distilledObservability: updatedSnapshot)
        XCTAssertTrue(store.inFlightPromoteGlobalAssetIds.isEmpty)
    }

    func testDistilledActiveRuleItemDecodesOriginProjectKey() throws {
        let withOriginJSON = """
        {
          "assetId": "global-rule-1",
          "title": "禁止强推主分支",
          "ruleKind": "hard_guard",
          "level": "L3_HOOK",
          "scope": "global",
          "projectName": "全局",
          "originProjectKey": "honour"
        }
        """
        let decodedWithOrigin = try JSONDecoder().decode(
            DistilledActiveRuleItem.self,
            from: Data(withOriginJSON.utf8)
        )
        XCTAssertEqual(decodedWithOrigin.originProjectKey, "honour")
        XCTAssertEqual(decodedWithOrigin.level, "L3_HOOK")
        XCTAssertEqual(decodedWithOrigin.scope, "global")

        let withoutOriginJSON = """
        {
          "assetId": "global-rule-2",
          "title": "默认全局规矩",
          "ruleKind": "soft_rule",
          "level": "L1_RULE",
          "scope": "global",
          "projectName": "全局"
        }
        """
        let decodedWithoutOrigin = try JSONDecoder().decode(
            DistilledActiveRuleItem.self,
            from: Data(withoutOriginJSON.utf8)
        )
        XCTAssertNil(decodedWithoutOrigin.originProjectKey)
    }

    func testClientMessageDistillDemoteAssetProjectEncoding() throws {
        let data = try JSONEncoder().encode(
            IpcClientMessage.distillDemoteAssetProject(assetId: "rule-demote-1")
        )
        let obj = try XCTUnwrap(try JSONSerialization.jsonObject(with: data) as? [String: Any])
        XCTAssertEqual(obj["type"] as? String, "distill_demote_asset_project")
        XCTAssertEqual(obj["assetId"] as? String, "rule-demote-1")
    }

    func testDemoteToProjectPresentationEligibilityAndConfirmMessages() {
        let globalHardGuardWithOrigin = DistilledActiveRuleItem(
            assetId: "hg-global-origin",
            ruleKind: .hardGuard,
            level: "L3_HOOK",
            scope: "global",
            originProjectKey: "honour"
        )
        let globalSoftRuleWithPathOrigin = DistilledActiveRuleItem(
            assetId: "sr-global-origin",
            ruleKind: .softRule,
            level: "L1_RULE",
            scope: "global",
            originProjectKey: "/Users/dev/work/honour"
        )
        let projectHardGuard = DistilledActiveRuleItem(
            assetId: "hg-proj",
            ruleKind: .hardGuard,
            level: "L3_HOOK",
            scope: "project",
            projectName: "honour",
            originProjectKey: "honour"
        )
        let globalHardGuardNoOrigin = DistilledActiveRuleItem(
            assetId: "hg-global-nil",
            ruleKind: .hardGuard,
            level: "L3_HOOK",
            scope: "global",
            originProjectKey: nil
        )
        let globalHardGuardBlankOrigin = DistilledActiveRuleItem(
            assetId: "hg-global-blank",
            ruleKind: .hardGuard,
            level: "L3_HOOK",
            scope: "global",
            originProjectKey: "   "
        )
        let globalL2Skill = DistilledActiveRuleItem(
            assetId: "sk-global",
            ruleKind: .script,
            level: "L2_SKILL",
            scope: "global",
            originProjectKey: "honour"
        )

        XCTAssertTrue(DistilledObservabilityPresentation.canDemoteToProject(for: globalHardGuardWithOrigin))
        XCTAssertTrue(DistilledObservabilityPresentation.canDemoteToProject(for: globalSoftRuleWithPathOrigin))
        XCTAssertFalse(DistilledObservabilityPresentation.canDemoteToProject(for: projectHardGuard))
        XCTAssertFalse(DistilledObservabilityPresentation.canDemoteToProject(for: globalHardGuardNoOrigin))
        XCTAssertFalse(DistilledObservabilityPresentation.canDemoteToProject(for: globalHardGuardBlankOrigin))
        XCTAssertFalse(DistilledObservabilityPresentation.canDemoteToProject(for: globalL2Skill))

        XCTAssertEqual(
            DistilledObservabilityPresentation.originProjectDisplayName(for: globalHardGuardWithOrigin),
            "honour"
        )
        XCTAssertEqual(
            DistilledObservabilityPresentation.originProjectDisplayName(for: globalSoftRuleWithPathOrigin),
            "honour"
        )
        XCTAssertEqual(
            DistilledObservabilityPresentation.demoteToProjectConfirmMessage(
                for: globalHardGuardWithOrigin,
                originProject: "honour"
            ),
            "将把这条拦截规则从全局规则移回「honour」单独生效，不再影响其他项目。"
        )
        XCTAssertEqual(
            DistilledObservabilityPresentation.demoteToProjectConfirmMessage(
                for: globalSoftRuleWithPathOrigin,
                originProject: "honour"
            ),
            "将把这条文本提示从全局规范移回「honour」单独生效，不再影响其他项目。"
        )
        XCTAssertEqual(
            DistilledObservabilityPresentation.demoteToProjectConfirmMessage(
                for: globalL2Skill,
                originProject: "honour"
            ),
            "将把这条工作流 Skill 从全局目录移回「honour」单独生效，不再影响其他项目。"
        )
    }

    func testPulseStoreDemoteActiveAssetToProjectTracksInFlightAndHandlesAck() {
        let (store, recorder) = makeConnectedStore()
        defer { store.setConnectedRunningForTesting(false) }

        // 空白 assetId 不发送消息
        store.demoteActiveAssetToProject(assetId: "   ")
        XCTAssertTrue(store.inFlightDemoteProjectAssetIds.isEmpty)
        XCTAssertTrue(recorder.snapshot().isEmpty)

        // 发送退回原项目请求并标记 in-flight
        store.demoteActiveAssetToProject(assetId: "rule-global-1")
        XCTAssertTrue(store.inFlightDemoteProjectAssetIds.contains("rule-global-1"))
        XCTAssertEqual(recorder.snapshot().count, 1)
        guard case let .distillDemoteAssetProject(sentAssetId)? = recorder.snapshot().last else {
            return XCTFail("Expected .distillDemoteAssetProject message")
        }
        XCTAssertEqual(sentAssetId, "rule-global-1")

        // in-flight 期间防重入
        store.demoteActiveAssetToProject(assetId: "rule-global-1")
        XCTAssertEqual(recorder.snapshot().count, 1)

        // 收到成功 ack 后清除 in-flight 并展示提示
        store.handle(.ack(requestType: "distill_demote_asset_project", ok: true, detail: "已退回原项目", ts: 1000))
        XCTAssertTrue(store.inFlightDemoteProjectAssetIds.isEmpty)
        XCTAssertEqual(store.toastMessage, "已退回原项目")
        XCTAssertEqual(store.distillObservabilityNotice?.ok, true)
        XCTAssertEqual(store.distillObservabilityNotice?.message, "已退回原项目")

        // 收到新 assetCandidatesUpdate（该条目 scope 已变回 project）也会同步清理 in-flight
        store.demoteActiveAssetToProject(assetId: "rule-global-2")
        XCTAssertTrue(store.inFlightDemoteProjectAssetIds.contains("rule-global-2"))
        let updatedSnapshot = DistilledObservabilitySnapshot(
            generatedAt: 2000,
            summary: DistilledObservabilitySummary(
                totalActive: 1,
                hitRuleCount: 0,
                effectiveCount: 1,
                attentionCount: 0,
                unnecessaryCount: 0,
                totalAuditEvents30d: 0
            ),
            activeRules: [
                DistilledActiveRuleItem(
                    assetId: "rule-global-2",
                    title: "已退回原项目规矩",
                    ruleKind: .softRule,
                    level: "L1_RULE",
                    scope: "project",
                    projectName: "honour"
                )
            ],
            auditRecords: []
        )
        store.applyAssetCandidatesUpdate([], distilledObservability: updatedSnapshot)
        XCTAssertTrue(store.inFlightDemoteProjectAssetIds.isEmpty)
    }

    func testNavigationOpenRulesCleanupAndSelectRulesSubtabRouting() {
        let nav = SettingsNavigationModel(initialTab: .islandScreen)
        nav.openRulesCleanup(filter: .unused)
        XCTAssertEqual(nav.selectedTab, .savingsAndCleanup)
        XCTAssertEqual(nav.workshopSubtab, .localCleanup)
        XCTAssertEqual(nav.consumePendingRulesCleanupFilter(), .unused)
        XCTAssertNil(nav.consumePendingRulesCleanupFilter())

        nav.openRulesCleanup(filter: .convertible)
        XCTAssertEqual(nav.selectedTab, .savingsAndCleanup)
        XCTAssertEqual(nav.workshopSubtab, .localCleanup)
        XCTAssertEqual(nav.consumePendingRulesCleanupFilter(), .convertible)

        nav.openRulesCleanup(filter: .pendingReview)
        XCTAssertEqual(nav.selectedTab, .savingsAndCleanup)
        XCTAssertEqual(nav.workshopSubtab, .rulesAndCleanup)
        XCTAssertEqual(nav.consumePendingRulesCleanupFilter(), .pendingReview)

        nav.selectRulesSubtab(.autoGuards)
        XCTAssertEqual(nav.selectedTab, .rulesAndAudit)
        XCTAssertEqual(nav.rulesSubtab, .autoGuards)

        let store = makeIsolatedStore()
        let embeddedView = DistilledObservabilityView(store: store, navigation: nav)
            .padding(24)
            .frame(width: 780, alignment: .topLeading)
            .background(VigilSettingsTheme.contentBackground)
            .environment(\.colorScheme, .dark)
        let renderer = ImageRenderer(content: embeddedView)
        renderer.scale = 1.0
        XCTAssertNotNil(renderer.cgImage)
    }

    func testHarnessWorkshopViewTwoSubtabsSoftHabitsCustomRuleAndRetrospectiveRenderOffscreen() throws {
        let store = makeIsolatedStore()
        let playbooks = [
            HarnessPlaybookItem(
                id: "small-task-fast-path",
                title: "小活直改",
                subtitle: "1~2 个文件的小改动直接原地完成，不额外建清单或派子任务",
                agents: [
                    HarnessPlaybookAgentState(
                        sourceId: "claude-code",
                        enabled: true,
                        targetPath: "~/.claude/CLAUDE.md"
                    ),
                    HarnessPlaybookAgentState(
                        sourceId: "codex",
                        enabled: false,
                        targetPath: "~/.codex/AGENTS.md",
                        recommended: true,
                        customRuleDetected: true,
                        customRuleExcerpt: "1~2 files: edit directly without plans"
                    ),
                    HarnessPlaybookAgentState(
                        sourceId: "pi",
                        enabled: false,
                        targetPath: "~/.pi/agent/AGENTS.md"
                    ),
                ]
            ),
            HarnessPlaybookItem(
                id: "disjoint-parallel-subagents",
                title: "子任务分工",
                subtitle: "多模块独立改动并行派发子任务，各自负责不重叠文件",
                agents: [
                    HarnessPlaybookAgentState(
                        sourceId: "claude-code",
                        enabled: false,
                        targetPath: "~/.claude/CLAUDE.md"
                    ),
                ]
            ),
        ]
        store.handle(.harnessWorkshopUpdate(
            workshop: HarnessWorkshopSnapshot(status: .ready, playbooks: playbooks),
            ts: 1_760_000_000_000
        ))

        let costNav = SettingsNavigationModel(
            initialTab: .savingsAndCleanup,
            initialWorkshopSubtab: .costAndHygiene
        )
        let costView = HarnessWorkshopView(store: store, navigation: costNav)
            .padding(24)
            .frame(width: 780, alignment: .topLeading)
            .background(VigilSettingsTheme.contentBackground)
            .environment(\.colorScheme, .dark)
        let costRenderer = ImageRenderer(content: costView)
        costRenderer.scale = 1.0
        XCTAssertNotNil(costRenderer.cgImage)

        let cleanupNav = SettingsNavigationModel(
            initialTab: .savingsAndCleanup,
            initialWorkshopSubtab: .rulesAndCleanup
        )
        let cleanupView = HarnessWorkshopView(
            store: store,
            navigation: cleanupNav,
            initialSoftHabitsExpanded: true,
            initialRetrospectiveExpanded: true
        )
        .padding(24)
        .frame(width: 780, alignment: .topLeading)
        .background(VigilSettingsTheme.contentBackground)
        .environment(\.colorScheme, .dark)
        let cleanupRenderer = ImageRenderer(content: cleanupView)
        cleanupRenderer.scale = 1.0
        XCTAssertNotNil(cleanupRenderer.cgImage)
    }

    func testPendingCandidatesBannerAndNoisyZeroCallScriptRenderOffscreen() {
        let store = makeIsolatedStore()

        let pendingCandidate = AssetCandidate(
            id: "cand-pending-banner-1",
            fingerprint: "fp-pending-banner-1",
            exportKind: .l1Rule,
            scope: "project",
            projectName: "agentBuild",
            categoryLabel: "文本提示",
            title: "修改设置视图后必须跑 Swift 卫生单测",
            draftContent: "- 改完设置视图运行 P1SwiftUIHygieneTests",
            targetPath: "/tmp/AGENTS.md",
            displayTargetPath: "AGENTS.md",
            canWrite: true,
            hitCount: 2,
            distinctSessionCount: 2,
            confidence: 0.94,
            latestAt: 1_760_000_000_000
        )

        let noisyZeroCallScript = DistilledActiveRuleItem(
            assetId: "sk-noisy-zero-call",
            title: "零调用高频提醒脚本",
            ruleKind: .script,
            level: "L2_SKILL",
            scope: "project",
            projectName: "agentBuild",
            activeDays: 14,
            targetPaths: ["~/.vigil/skills/noisy-script/run.sh"],
            contentPreview: "scripts/noisy.sh",
            status: .noisy,
            statusLabel: "零调用高频告警",
            verdictReason: "近期多次提醒但 0 次实际调用，建议停用归档",
            recommendation: .disable,
            recommendationLabel: "",
            totalHits: 0,
            observedSessions: 8
        )

        XCTAssertEqual(DistilledObservabilityPresentation.statusColor(for: .noisy), PulsePalette.amber)
        XCTAssertEqual(
            DistilledObservabilityView.resolvedRecommendationLabel(for: noisyZeroCallScript),
            "建议停用归档"
        )
        XCTAssertEqual(
            DistilledObservabilityPresentation.filterRules(
                [noisyZeroCallScript],
                kindFilter: .script,
                onlyAttention: true
            ).map(\.assetId),
            ["sk-noisy-zero-call"]
        )

        let snapshot = DistilledObservabilitySnapshot(
            generatedAt: 1_760_000_000_000,
            summary: DistilledObservabilitySummary(
                totalActive: 1,
                hitRuleCount: 0,
                effectiveCount: 0,
                attentionCount: 1,
                unnecessaryCount: 0,
                totalAuditEvents30d: 0
            ),
            activeRules: [noisyZeroCallScript],
            auditRecords: []
        )
        store.applyAssetCandidatesUpdate([pendingCandidate], distilledObservability: snapshot)

        let obsWithPendingBanner = DistilledObservabilityView(
            store: store,
            onJumpToExperience: {},
            onOpenPendingCandidates: {}
        )
        .padding(24)
        .frame(width: 780, alignment: .topLeading)
        .background(VigilSettingsTheme.contentBackground)
        .environment(\.colorScheme, .dark)

        let renderer = ImageRenderer(content: obsWithPendingBanner)
        renderer.scale = 1.0
        XCTAssertNotNil(renderer.cgImage)
    }

    func testByProjectScopeTabsAndGroupingOrder() {
        let rGlance1 = DistilledActiveRuleItem(
            assetId: "g1",
            title: "glance 规则 1",
            ruleKind: .hardGuard,
            scope: "project",
            projectName: "glance"
        )
        let rGlance2 = DistilledActiveRuleItem(
            assetId: "g2",
            title: "glance 规则 2",
            ruleKind: .softRule,
            scope: "project",
            projectName: "glance"
        )
        let rAlpha1 = DistilledActiveRuleItem(
            assetId: "a1",
            title: "alpha 规则 1",
            ruleKind: .softRule,
            scope: "project",
            projectName: "alpha"
        )
        let rBetaFromKey = DistilledActiveRuleItem(
            assetId: "b1",
            title: "beta 规则（来自 projectKey）",
            ruleKind: .script,
            scope: "project",
            projectName: "   ",
            projectKey: "/Users/dev/work/beta"
        )
        let rFallbackGlobal = DistilledActiveRuleItem(
            assetId: "fg1",
            title: "无项目信息回退全局",
            ruleKind: .softRule,
            scope: "project",
            projectName: "",
            projectKey: "   "
        )
        let rGlobal = DistilledActiveRuleItem(
            assetId: "gl1",
            title: "显式全局规则",
            ruleKind: .hardGuard,
            scope: "global",
            projectName: "glance",
            originProjectKey: "glance"
        )

        XCTAssertEqual(DistilledObservabilityPresentation.normalizedScopeId(for: rGlance1), "glance")
        XCTAssertEqual(DistilledObservabilityPresentation.normalizedScopeId(for: rBetaFromKey), "beta")
        XCTAssertEqual(DistilledObservabilityPresentation.normalizedScopeId(for: rFallbackGlobal), "global")
        XCTAssertEqual(DistilledObservabilityPresentation.normalizedScopeId(for: rGlobal), "global")

        let allRules = [rGlance1, rAlpha1, rGlance2, rBetaFromKey, rFallbackGlobal, rGlobal]

        // activeProjectName = "beta" 时：全部 -> beta(活跃置顶) -> glance(2条) -> alpha(1条) -> 全局通用(2条)
        let tabs = DistilledObservabilityPresentation.scopeTabs(for: allRules, activeProjectName: "beta")
        XCTAssertEqual(tabs.map(\.id), ["all", "beta", "glance", "alpha", "global"])
        XCTAssertEqual(tabs.map(\.count), [6, 1, 2, 1, 2])
        XCTAssertEqual(tabs.map(\.label), ["全部", "beta", "glance", "alpha", "全局通用"])
        XCTAssertTrue(tabs[1].isActiveWorkspace)
        XCTAssertFalse(tabs[1].isGlobal)
        XCTAssertTrue(tabs[4].isGlobal)
        XCTAssertFalse(tabs[4].isActiveWorkspace)

        let groups = DistilledObservabilityPresentation.groupRulesByProject(allRules, activeProjectName: "beta")
        XCTAssertEqual(groups.map(\.id), ["beta", "glance", "alpha", "global"])
        XCTAssertEqual(groups[0].isolationHint, "仅在 beta 生效 · 不污染其他项目")
        XCTAssertTrue(groups[0].isActiveWorkspace)
        XCTAssertEqual(groups[1].rules.map(\.assetId), ["g1", "g2"])
        XCTAssertEqual(groups[1].isolationHint, "仅在 glance 生效 · 不污染其他项目")
        XCTAssertEqual(groups[3].title, "全局通用")
        XCTAssertEqual(groups[3].isolationHint, "全局生效 · 对本机所有项目生效")
        XCTAssertTrue(groups[3].isGlobal)
        XCTAssertEqual(groups[3].rules.map(\.assetId), ["fg1", "gl1"])
    }

    func testFilterRulesWithScopeAndKindCombined() {
        let rules: [DistilledActiveRuleItem] = [
            DistilledActiveRuleItem(assetId: "g-hard", ruleKind: .hardGuard, scope: "project", projectName: "glance", status: .effective),
            DistilledActiveRuleItem(assetId: "g-soft", ruleKind: .softRule, scope: "project", projectName: "glance", status: .violated),
            DistilledActiveRuleItem(assetId: "a-hard", ruleKind: .hardGuard, scope: "project", projectName: "agentBuild", status: .noisy),
            DistilledActiveRuleItem(assetId: "gl-hard", ruleKind: .hardGuard, scope: "global", status: .effective),
        ]

        XCTAssertEqual(
            DistilledObservabilityPresentation.filterRules(rules, kindFilter: .all, onlyAttention: false, scopeFilter: "glance").map(\.assetId),
            ["g-hard", "g-soft"]
        )
        XCTAssertEqual(
            DistilledObservabilityPresentation.filterRules(rules, kindFilter: .hardGuard, onlyAttention: false, scopeFilter: "glance").map(\.assetId),
            ["g-hard"]
        )
        XCTAssertEqual(
            DistilledObservabilityPresentation.filterRules(rules, kindFilter: .all, onlyAttention: true, scopeFilter: "glance").map(\.assetId),
            ["g-soft"]
        )
        XCTAssertEqual(
            DistilledObservabilityPresentation.filterRules(rules, kindFilter: .hardGuard, onlyAttention: false, scopeFilter: "global").map(\.assetId),
            ["gl-hard"]
        )
    }

    func testScopeCoveragePendingSummaryAndExpandedExplanation() {
        XCTAssertNil(DistilledObservabilityPresentation.scopeCoverageSummary(for: []))

        let onlyGlobal = [DistilledActiveRuleItem(assetId: "gl1", scope: "global")]
        XCTAssertEqual(DistilledObservabilityPresentation.scopeCoverageSummary(for: onlyGlobal), "全部为全局规则")

        let twoProjects = [
            DistilledActiveRuleItem(assetId: "p1", scope: "project", projectName: "glance"),
            DistilledActiveRuleItem(assetId: "p2", scope: "project", projectName: "agentBuild"),
        ]
        XCTAssertEqual(DistilledObservabilityPresentation.scopeCoverageSummary(for: twoProjects), "覆盖 2 个项目")

        let mixed = twoProjects + onlyGlobal
        XCTAssertEqual(DistilledObservabilityPresentation.scopeCoverageSummary(for: mixed), "覆盖 2 个项目与全局")

        func makeCandidate(id: String, scope: String, projectName: String) -> AssetCandidate {
            AssetCandidate(
                id: id,
                fingerprint: "fp-\(id)",
                scope: scope,
                projectName: projectName,
                title: "建议 \(id)",
                draftContent: "content",
                targetPath: "/tmp/\(id).md",
                displayTargetPath: "\(id).md"
            )
        }

        let globalCands = [makeCandidate(id: "c0", scope: "global", projectName: "")]
        XCTAssertEqual(
            DistilledObservabilityPresentation.pendingCandidatesSummaryText(for: globalCands),
            "新捕捉到 1 条全局通用待确认建议"
        )

        let oneProjectCands = [
            makeCandidate(id: "c1", scope: "project", projectName: "glance"),
            makeCandidate(id: "c2", scope: "project", projectName: "glance"),
        ]
        XCTAssertEqual(
            DistilledObservabilityPresentation.pendingCandidatesSummaryText(for: oneProjectCands),
            "新捕捉到 2 条待确认建议（glance 项目 · 按项目隔离生效）"
        )

        let twoProjectCands = oneProjectCands + [
            makeCandidate(id: "c3", scope: "project", projectName: "agentBuild"),
        ]
        XCTAssertEqual(
            DistilledObservabilityPresentation.pendingCandidatesSummaryText(for: twoProjectCands),
            "新捕捉到 3 条待确认建议（覆盖 glance、agentBuild 2 个项目 · 按项目隔离）"
        )

        let threeProjectCands = twoProjectCands + [
            makeCandidate(id: "c4", scope: "project", projectName: "honour"),
        ]
        XCTAssertEqual(
            DistilledObservabilityPresentation.pendingCandidatesSummaryText(for: threeProjectCands),
            "新捕捉到 4 条待确认建议（覆盖 glance、agentBuild 等 3 个项目 · 按项目隔离）"
        )

        let globalWithOrigin = DistilledActiveRuleItem(
            assetId: "gl-origin",
            scope: "global",
            originProjectKey: "/Users/dev/work/honour"
        )
        let originExplanation = DistilledObservabilityPresentation.expandedScopeExplanation(
            for: globalWithOrigin,
            abbreviatedPath: "~/.agentpulse/rules.json"
        )
        XCTAssertTrue(originExplanation.isGlobal)
        XCTAssertEqual(originExplanation.title, "全局生效")
        XCTAssertEqual(originExplanation.detail, "对本机所有项目生效（原提取自 honour，可在下方一键退回）")
        XCTAssertEqual(originExplanation.pathText, "~/.agentpulse/rules.json")

        let globalPlain = DistilledActiveRuleItem(assetId: "gl-plain", scope: "global")
        let plainExplanation = DistilledObservabilityPresentation.expandedScopeExplanation(
            for: globalPlain,
            abbreviatedPath: "   "
        )
        XCTAssertTrue(plainExplanation.isGlobal)
        XCTAssertEqual(plainExplanation.detail, "对本机所有项目生效")
        XCTAssertNil(plainExplanation.pathText)

        let projectRule = DistilledActiveRuleItem(
            assetId: "proj-1",
            scope: "project",
            projectName: "glance"
        )
        let projectExplanation = DistilledObservabilityPresentation.expandedScopeExplanation(
            for: projectRule,
            abbreviatedPath: "~/work/glance/AGENTS.md"
        )
        XCTAssertFalse(projectExplanation.isGlobal)
        XCTAssertEqual(projectExplanation.title, "仅在 glance 生效")
        XCTAssertEqual(projectExplanation.detail, "项目隔离 · 不污染其他项目上下文")
        XCTAssertEqual(projectExplanation.pathText, "~/work/glance/AGENTS.md")
    }

    func testAuditProjectOptionsAndFilterAuditRecordsByProject() {
        let records: [DistilledRuleAuditRecord] = [
            DistilledRuleAuditRecord(id: "r1", assetId: "a1", ruleKind: .hardGuard, outcome: .blocked, projectName: "glance"),
            DistilledRuleAuditRecord(id: "r2", assetId: "a1", ruleKind: .hardGuard, outcome: .blocked, projectName: "glance"),
            DistilledRuleAuditRecord(id: "r3", assetId: "a2", ruleKind: .softRule, outcome: .ruleRead, projectName: "agentBuild"),
            DistilledRuleAuditRecord(id: "r4", assetId: "a3", ruleKind: .hardGuard, outcome: .warned, projectName: "global"),
            DistilledRuleAuditRecord(id: "r5", assetId: "a4", ruleKind: .softRule, outcome: .ruleViolated, projectName: "全局"),
            DistilledRuleAuditRecord(id: "r6", assetId: "a5", ruleKind: .softRule, outcome: .ruleRead, projectName: "  "),
        ]

        XCTAssertEqual(DistilledObservabilityPresentation.normalizedAuditProject(for: records[0]), "glance")
        XCTAssertEqual(DistilledObservabilityPresentation.normalizedAuditProject(for: records[3]), "global")
        XCTAssertEqual(DistilledObservabilityPresentation.normalizedAuditProject(for: records[4]), "global")
        XCTAssertEqual(DistilledObservabilityPresentation.normalizedAuditProject(for: records[5]), "global")

        let options = DistilledObservabilityPresentation.auditProjectOptions(for: records)
        XCTAssertEqual(options.map(\.id), ["all", "glance", "agentBuild", "global"])
        XCTAssertEqual(options.map(\.label), ["全部项目", "glance", "agentBuild", "全局通用"])
        XCTAssertEqual(options.map(\.count), [6, 2, 1, 3])

        XCTAssertEqual(
            DistilledObservabilityPresentation.filterAuditRecords(
                records, kindFilter: .all, outcomeFilter: .all, assetIdFilter: nil, projectFilter: "glance"
            ).map(\.id),
            ["r1", "r2"]
        )
        XCTAssertEqual(
            DistilledObservabilityPresentation.filterAuditRecords(
                records, kindFilter: .all, outcomeFilter: .all, assetIdFilter: nil, projectFilter: "global"
            ).map(\.id),
            ["r4", "r5", "r6"]
        )
    }

    func testMultiProjectAndGlobalWithOriginRulesRenderOffscreen() {
        let store = makeIsolatedStore()
        let activeWorkspace = WorkspaceSummary(
            id: "ws-glance",
            projectName: "glance",
            cwd: "/Users/dev/work/glance",
            isBusy: true,
            lastActivityAt: 1_760_000_000_000
        )
        let snapshot = DistilledObservabilitySnapshot(
            generatedAt: 1_760_000_000_000,
            summary: DistilledObservabilitySummary(
                totalActive: 4,
                hitRuleCount: 3,
                effectiveCount: 3,
                attentionCount: 1,
                unnecessaryCount: 0,
                totalAuditEvents30d: 4
            ),
            activeRules: [
                DistilledActiveRuleItem(
                    assetId: "gl-rule-1",
                    title: "禁止跳过类型检查",
                    ruleKind: .hardGuard,
                    level: "L3_HOOK",
                    scope: "project",
                    projectName: "glance",
                    projectKey: "/Users/dev/work/glance",
                    targetPaths: ["/Users/dev/work/glance/.claude/rules.json"],
                    contentPreview: "tsc --noEmit",
                    status: .effective,
                    statusLabel: "生效中",
                    totalHits: 4,
                    denyCount: 4
                ),
                DistilledActiveRuleItem(
                    assetId: "ab-rule-1",
                    title: "禁止提交未测试改动",
                    ruleKind: .softRule,
                    level: "L1_RULE",
                    scope: "project",
                    projectName: "agentBuild",
                    projectKey: "/Users/dev/work/agentBuild",
                    targetPaths: ["/Users/dev/work/agentBuild/AGENTS.md"],
                    contentPreview: "先跑测试再提交",
                    status: .violated,
                    statusLabel: "多次未遵守",
                    violationCount: 2
                ),
                DistilledActiveRuleItem(
                    assetId: "global-origin-1",
                    title: "禁止强推 main 分支",
                    ruleKind: .hardGuard,
                    level: "L3_HOOK",
                    scope: "global",
                    projectName: "全局",
                    targetPaths: ["/Users/dev/.agentpulse/rules.json"],
                    contentPreview: "git push --force",
                    status: .effective,
                    statusLabel: "生效中",
                    totalHits: 2,
                    denyCount: 2,
                    originProjectKey: "/Users/dev/work/honour"
                ),
            ],
            auditRecords: [
                DistilledRuleAuditRecord(
                    id: "aud-mp-1",
                    ts: 1_760_000_000_000,
                    assetId: "gl-rule-1",
                    ruleTitle: "禁止跳过类型检查",
                    ruleKind: .hardGuard,
                    outcome: .blocked,
                    agentType: "claude-code",
                    projectName: "glance"
                ),
                DistilledRuleAuditRecord(
                    id: "aud-mp-2",
                    ts: 1_760_000_001_000,
                    assetId: "ab-rule-1",
                    ruleTitle: "禁止提交未测试改动",
                    ruleKind: .softRule,
                    outcome: .ruleViolated,
                    agentType: "codex",
                    projectName: "agentBuild"
                ),
            ]
        )

        store.handle(
            .snapshot(
                sessions: [],
                workspaces: [activeWorkspace],
                llmUsage: nil,
                pendingInteractions: [],
                notch: nil,
                agentSources: [],
                harnessWorkshop: nil,
                managedArtifacts: nil,
                approvalAudit: nil,
                distilledObservability: snapshot,
                ts: 1_760_000_000_000
            )
        )
        store.selectedWorkspaceId = activeWorkspace.id

        let view = DistilledObservabilityView(store: store, onJumpToExperience: {})
            .padding(24)
            .frame(width: 780, alignment: .topLeading)
            .background(VigilSettingsTheme.contentBackground)
            .environment(\.colorScheme, .dark)

        let renderer = ImageRenderer(content: view)
        renderer.scale = 1.0
        XCTAssertNotNil(renderer.cgImage)
    }

    func testProjectScopedLoadingSchematicModelAndOffscreenRender() {
        let activeRules: [DistilledActiveRuleItem] = [
            DistilledActiveRuleItem(assetId: "g1", title: "glance 1", ruleKind: .hardGuard, scope: "project", projectName: "glance"),
            DistilledActiveRuleItem(assetId: "g2", title: "glance 2", ruleKind: .hardGuard, scope: "project", projectName: "glance"),
            DistilledActiveRuleItem(assetId: "h1", title: "honour 1", ruleKind: .hardGuard, scope: "project", projectName: "honour"),
            DistilledActiveRuleItem(assetId: "gl1", title: "global 1", ruleKind: .hardGuard, scope: "global", projectName: ""),
        ]

        let allModel = DistilledObservabilityPresentation.loadingSchematicModel(
            activeRules: activeRules,
            pendingCandidates: [],
            selectedScopeFilter: "all",
            activeWorkspaceProjectName: nil
        )
        XCTAssertFalse(allModel.isGlobalFocus)
        XCTAssertEqual(allModel.focusProjectName, "glance")
        XCTAssertEqual(allModel.focusRuleCount, 2)
        XCTAssertEqual(allModel.dormantProjectSampleName, "honour")
        XCTAssertEqual(allModel.dormantProjectCount, 1)
        XCTAssertEqual(allModel.dormantRuleCount, 1)
        XCTAssertEqual(allModel.globalRuleCount, 1)

        let honourModel = DistilledObservabilityPresentation.loadingSchematicModel(
            activeRules: activeRules,
            pendingCandidates: [],
            selectedScopeFilter: "honour",
            activeWorkspaceProjectName: "glance"
        )
        XCTAssertFalse(honourModel.isGlobalFocus)
        XCTAssertEqual(honourModel.focusProjectName, "honour")
        XCTAssertEqual(honourModel.focusRuleCount, 1)
        XCTAssertEqual(honourModel.dormantProjectSampleName, "glance")
        XCTAssertEqual(honourModel.dormantRuleCount, 2)

        let globalModel = DistilledObservabilityPresentation.loadingSchematicModel(
            activeRules: activeRules,
            pendingCandidates: [],
            selectedScopeFilter: "global",
            activeWorkspaceProjectName: "glance"
        )
        XCTAssertTrue(globalModel.isGlobalFocus)
        XCTAssertNil(globalModel.focusProjectName)
        XCTAssertEqual(globalModel.focusRuleCount, 1)
        XCTAssertEqual(globalModel.dormantProjectCount, 2)
        XCTAssertEqual(globalModel.dormantRuleCount, 3)

        for model in [allModel, honourModel, globalModel] {
            let banner = ProjectScopedLoadingSchematicBanner(model: model)
                .padding(16)
                .frame(width: 740, alignment: .topLeading)
                .background(VigilSettingsTheme.contentBackground)
                .environment(\.colorScheme, .dark)
            let renderer = ImageRenderer(content: banner)
            renderer.scale = 1.0
            XCTAssertNotNil(renderer.cgImage)
        }
    }
}
