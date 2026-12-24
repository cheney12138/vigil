import SwiftUI

// ============================================================================
// HarnessWorkshopView — Vigil「省时与规则清理」第 ③ 主区工作台
//
// 设计与渲染红线：
// 1. 全文件不使用 `.blur(...)`、`.compositingGroup()`、`.transition(.move(edge: .top))` 与 `matchedGeometryEffect`；
// 2. 标题上方无英文 eyebrow/kicker 标签，无渐变文字，无 emoji 图标，无嵌套大卡片；
// 3. 所有自定义按钮带 `.buttonStyle(.plain).focusable(false).focusEffectDisabled()`；
// 4. 严禁在 ScrollView 内对展开高度变化包 `withAnimation`，正文全面去黑话。
// ============================================================================

enum HarnessWorkshopRecommendationHelper {
    static func isActionableRecommendation(_ agent: HarnessPlaybookAgentState) -> Bool {
        agent.recommended == true
            && !agent.enabled
            && agent.abVerdict != "rollback_recommended"
    }

    static func pendingRecommendations(from snapshot: HarnessWorkshopSnapshot?) -> [HarnessPlaybookBatchTarget] {
        let playbooks = snapshot?.playbooks ?? []
        var targets: [HarnessPlaybookBatchTarget] = []
        for item in playbooks {
            for agent in item.agents where isActionableRecommendation(agent) {
                targets.append(
                    HarnessPlaybookBatchTarget(
                        sourceId: agent.sourceId,
                        playbookId: item.id,
                        enabled: true
                    )
                )
            }
        }
        return targets
    }
}

struct HarnessWorkshopView: View {
    let store: PulseStore
    let navigation: SettingsNavigationModel

    @State private var initialSoftHabitsExpanded: Bool
    @State private var costAuditDays: Int = 7

    private static let costDayOptions: [Int] = [7, 14, 30]

    init(
        store: PulseStore,
        navigation: SettingsNavigationModel,
        initialSoftHabitsExpanded: Bool = false,
        initialRetrospectiveExpanded: Bool = false
    ) {
        self.store = store
        self.navigation = navigation
        self._initialSoftHabitsExpanded = State(initialValue: initialSoftHabitsExpanded)
        if initialRetrospectiveExpanded {
            navigation.stageRulesCleanupFilter(.pendingReview)
        }
    }

    private var workshop: HarnessWorkshopSnapshot? {
        store.harnessWorkshop
    }

    var body: some View {
        let isCostAnalyzing = store.costAudit?.status == .analyzing

        VStack(alignment: .leading, spacing: 0) {
            SettingsPageHeader(title: "省时与规则清理")

            HStack(alignment: .center, spacing: 10) {
                VigilSegmentedPicker(
                    options: HarnessWorkshopSubtab.allCases,
                    selection: navigation.workshopSubtab,
                    titleForOption: { subtab in
                        subtab.title
                    },
                    badgeForOption: { subtab in
                        switch subtab {
                        case .costAndHygiene, .hygieneAudit:
                            return nil
                        case .rulesAndCleanup:
                            if store.unreadNewlyEnabledAssetCount > 0 {
                                return store.unreadNewlyEnabledAssetCount > 99
                                    ? "+99"
                                    : "+\(store.unreadNewlyEnabledAssetCount)"
                            }
                            let pendingCount = store.totalPendingRuleReviewCount
                            if pendingCount > 0 {
                                return pendingCount > 99 ? "99+" : "\(pendingCount)"
                            }
                            return nil
                        case .localCleanup:
                            let zombieCount = store.contextAblationSnapshot?.zombieCount ?? 0
                            if zombieCount > 0 {
                                return zombieCount > 999 ? "999+" : "\(zombieCount)"
                            }
                            return nil
                        }
                    },
                    badgeTintForOption: { subtab in
                        switch subtab {
                        case .rulesAndCleanup:
                            return store.unreadNewlyEnabledAssetCount > 0 ? PulsePalette.emerald : PulsePalette.sky
                        case .localCleanup:
                            return PulsePalette.amber
                        case .costAndHygiene, .hygieneAudit:
                            return PulsePalette.sky
                        }
                    },
                    expands: false
                ) { subtab in
                    navigation.selectWorkshopSubtab(subtab)
                }

                Spacer(minLength: 8)

                switch navigation.workshopSubtab {
                case .costAndHygiene:
                    VigilSegmentedPicker(
                        options: Self.costDayOptions,
                        selection: costAuditDays,
                        titleForOption: { "\($0) 天" },
                        expands: false
                    ) { days in
                        guard costAuditDays != days else { return }
                        costAuditDays = days
                        store.refreshCostAudit(days: days, sync: false)
                    }

                    VigilActionButton(
                        title: isCostAnalyzing ? "统计中…" : "刷新",
                        icon: isCostAnalyzing ? "hourglass" : "arrow.clockwise",
                        tone: .neutral,
                        compact: true
                    ) {
                        store.refreshCostAudit(days: costAuditDays, sync: true)
                    }
                    .disabled(isCostAnalyzing)
                    .opacity(isCostAnalyzing ? 0.65 : 1.0)
                    .help("刷新近 \(costAuditDays) 天防浪费与消耗统计")

                case .hygieneAudit:
                    VigilSettingsInfoTipButton(
                        text: "按会话追踪每次上下文压缩与开新窗建议的实际效果，校准提醒阈值并识别误报。"
                    )

                    VigilSegmentedPicker(
                        options: SessionHygieneAuditView.windowOptions,
                        selection: store.hygieneSessionAuditWindowDays,
                        titleForOption: { "\($0) 天" },
                        expands: false
                    ) { days in
                        guard store.hygieneSessionAuditWindowDays != days || store.hygieneSessionAudit == nil else { return }
                        store.refreshHygieneSessionAudit(sinceDays: days)
                    }

                    VigilActionButton(
                        title: store.isHygieneSessionAuditLoading ? "刷新中…" : "刷新",
                        icon: store.isHygieneSessionAuditLoading ? "hourglass" : "arrow.clockwise",
                        tone: .neutral,
                        compact: true
                    ) {
                        store.refreshHygieneSessionAudit(sinceDays: store.hygieneSessionAuditWindowDays)
                    }
                    .disabled(store.isHygieneSessionAuditLoading)
                    .opacity(store.isHygieneSessionAuditLoading ? 0.65 : 1.0)
                    .help("刷新近 \(store.hygieneSessionAuditWindowDays) 天会话清理与重开记录")

                case .rulesAndCleanup, .localCleanup:
                    EmptyView()
                }
            }
            .padding(.top, 16)

            switch navigation.workshopSubtab {
            case .costAndHygiene:
                CostAuditView(
                    store: store,
                    navigation: navigation,
                    showPageHeader: false,
                    embedInWorkshop: true,
                    externalSelectedDays: costAuditDays
                )

            case .hygieneAudit:
                SessionHygieneAuditView(store: store, showHeaderControls: false)

            case .rulesAndCleanup:
                DistilledObservabilityView(
                    store: store,
                    navigation: navigation,
                    initialSoftHabitsExpanded: initialSoftHabitsExpanded,
                    workbenchMode: .rules,
                    onJumpToExperience: {
                        openPendingReviewSection()
                    },
                    onOpenPendingCandidates: {
                        openPendingCandidatesSection()
                    }
                )
                .settingsTourAnchor(.workshopSummary)

            case .localCleanup:
                DistilledObservabilityView(
                    store: store,
                    navigation: navigation,
                    initialTopFilter: .unused,
                    workbenchMode: .localCleanup
                )
            }
        }
        .onAppear {
            if store.isConnected && (store.harnessWorkshop == nil || store.harnessWorkshop?.status == .idle) {
                store.refreshHarnessWorkshop()
            }
            consumeRetrospectiveExpandIfNeeded()
            applyFocusedPlaybookIfNeeded()
        }
        .onChange(of: navigation.workshopSubtab) { _, _ in
            consumeRetrospectiveExpandIfNeeded()
        }
        .onChange(of: navigation.expandRetrospectiveNonce) { _, _ in
            consumeRetrospectiveExpandIfNeeded()
        }
        .onChange(of: store.pendingExpandRetrospectiveSection) { _, shouldExpand in
            if shouldExpand {
                consumeRetrospectiveExpandIfNeeded()
            }
        }
        .onChange(of: navigation.focusedPlaybookNonce) { _, _ in
            applyFocusedPlaybookIfNeeded()
        }
    }

    private func consumeRetrospectiveExpandIfNeeded() {
        let shouldExpandFromStore = store.consumePendingExpandRetrospectiveSection()
        let shouldExpandFromNav = navigation.consumePendingExpandRetrospective()
        guard shouldExpandFromStore || shouldExpandFromNav else { return }
        openPendingReviewSection()
    }

    private func openPendingReviewSection() {
        if navigation.workshopSubtab != .rulesAndCleanup {
            navigation.selectWorkshopSubtab(.rulesAndCleanup)
        }
        navigation.stageRulesCleanupFilter(.pendingReview)
        navigation.requestScroll(to: "settingsTopAnchor")
    }

    private func openPendingCandidatesSection() {
        if navigation.workshopSubtab != .rulesAndCleanup {
            navigation.selectWorkshopSubtab(.rulesAndCleanup)
        }
        store.requestOpenAutoCaptureFeed()
        navigation.stageRulesCleanupFilter(.pendingReview)
        navigation.requestScroll(to: "settingsTopAnchor")
    }

    private func applyFocusedPlaybookIfNeeded() {
        guard let targetId = navigation.focusedPlaybookId,
              !targetId.isEmpty else {
            return
        }
        if navigation.workshopSubtab != .rulesAndCleanup {
            navigation.selectWorkshopSubtab(.rulesAndCleanup)
        }
        navigation.stageRulesCleanupFilter(.activeRules)
        navigation.requestScroll(to: "playbook-\(targetId)")
    }

    // MARK: - Agent 命名辅助

    static func compactAgentName(for sourceId: String) -> String {
        let lowered = sourceId.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        if lowered == "claude-code" || lowered == "claude" {
            return "Claude"
        }
        if lowered == "dsh" || lowered == "deepseek" || lowered == "deepseek-harness" || lowered == "deepseek_harness" {
            return "DeepSeek"
        }
        if lowered == "copilot" || lowered == "github-copilot" || lowered == "github_copilot" || lowered == "gh-copilot" {
            return "Copilot"
        }
        if lowered == "workbuddy" || lowered == "codebuddy" || lowered == "work-buddy" {
            return "WorkBuddy"
        }
        return Self.displayAgentName(for: sourceId)
    }

    static func displayAgentName(for sourceId: String) -> String {
        let lowered = sourceId.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        if lowered == "claude-code" || lowered == "claude" {
            return "Claude Code"
        }
        if lowered == "copilot" || lowered == "github-copilot" || lowered == "github_copilot" || lowered == "gh-copilot" {
            return "Copilot"
        }
        if lowered == "antigravity" || lowered == "agy" {
            return "Antigravity"
        }
        return AgentBrand.displayName(for: sourceId)
    }

    private func nonEmpty(_ value: String?) -> String? {
        guard let trimmed = value?.trimmingCharacters(in: .whitespacesAndNewlines), !trimmed.isEmpty else {
            return nil
        }
        return trimmed
    }
}
