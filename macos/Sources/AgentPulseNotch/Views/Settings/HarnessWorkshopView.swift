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

enum UnifiedAuditCategory: String, CaseIterable, Identifiable, Sendable {
    case approvals
    case keepalive
    case autoCompact
    case autoRetry
    case sessionHygiene

    var id: String { rawValue }

    var title: String {
        switch self {
        case .approvals: return "拦截记录"
        case .keepalive: return "缓存保活"
        case .autoCompact: return "自动整理"
        case .autoRetry: return "自动重试"
        case .sessionHygiene: return "换窗记录"
        }
    }
}

struct HarnessWorkshopView: View {
    let store: PulseStore
    let navigation: SettingsNavigationModel

    @State private var initialSoftHabitsExpanded: Bool
    @State private var costAuditDays: Int = 7
    @State private var selectedAuditCategory: UnifiedAuditCategory = .approvals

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
            SettingsPageHeader(
                title: "审计与成效中心",
                subtitle: "集中查看防浪费成效、拦截记录、缓存保活、上下文整理与规则建议。"
            )

            HStack(alignment: .center, spacing: 10) {
                VigilSegmentedPicker(
                    options: HarnessWorkshopSubtab.allCases,
                    selection: navigation.workshopSubtab,
                    titleForOption: { subtab in
                        Self.workshopSubtabTitle(for: subtab)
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
                    if selectedAuditCategory == .sessionHygiene {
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
                    } else {
                        EmptyView()
                    }

                case .rulesAndCleanup, .localCleanup:
                    EmptyView()
                }
            }
            .padding(.top, 16)

            switch navigation.workshopSubtab {
            case .costAndHygiene:
                overviewKpiStrip
                    .padding(.top, 14)

                CostAuditView(
                    store: store,
                    navigation: navigation,
                    showPageHeader: false,
                    embedInWorkshop: true,
                    externalSelectedDays: costAuditDays
                )

            case .hygieneAudit:
                unifiedAuditHubSection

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

    private static func workshopSubtabTitle(for subtab: HarnessWorkshopSubtab) -> String {
        switch subtab {
        case .costAndHygiene: return "成效概览"
        case .hygieneAudit: return "运行审计"
        case .rulesAndCleanup: return "规则与建议"
        case .localCleanup: return "本机清理"
        }
    }

    // MARK: - 成效概览 4 格 KPI 摘要条

    private var overviewKpiStrip: some View {
        let approvalBlockedCount = store.approvalAudit.records.filter { record in
            record.outcome == .deny || record.outcome == .denyAndRule || record.outcome == .policyBlock
        }.count
        let scorecardIntercepts = store.costAudit?.guardrailScorecard?.totalIntercepts ?? 0
        let totalBlocked = max(approvalBlockedCount, scorecardIntercepts)

        let cacheHitPct: Int? = {
            guard let totals = store.costAudit?.totals else { return nil }
            let denom = totals.burnInput + totals.cacheRead + totals.cacheWrite
            guard denom > 0 else { return nil }
            return Int((Double(totals.cacheRead) / Double(denom) * 100).rounded())
        }()
        let keepaliveSaved = store.cacheKeepaliveAudit?.summary.estimatedSavedTokens ?? 0

        let compactSummary = store.autoCompactAudit?.summary
        let compactCount = compactSummary?.succeededCount ?? 0
        let reclaimedTokens = compactSummary?.totalReclaimedTokens ?? 0

        let retrySummary = store.autoRetryAudit
        let retryRecovered = retrySummary.recoveredRoundCount
        let retryTotal = retrySummary.totalTriggeredCount

        return HStack(spacing: 8) {
            overviewKpiTile(
                title: "累计拦截风险",
                value: "\(totalBlocked) 次",
                tint: totalBlocked > 0 ? PulsePalette.coral : VigilSettingsTheme.cardTitle,
                subtitle: approvalBlockedCount > 0 ? "含授权拦截 \(approvalBlockedCount) 次" : "护栏守护中",
                icon: "shield"
            )
            overviewKpiTile(
                title: "缓存命中率",
                value: cacheHitPct.map { "\($0)%" } ?? "—",
                tint: (cacheHitPct ?? 0) >= 70 ? PulsePalette.emerald : VigilSettingsTheme.cardTitle,
                subtitle: keepaliveSaved > 0 ? "保活省 \(VigilSettingsFormat.tokens(keepaliveSaved))" : "近 \(costAuditDays) 天统计",
                icon: "bolt"
            )
            overviewKpiTile(
                title: "自动整理上下文",
                value: "\(compactCount) 次",
                tint: compactCount > 0 ? PulsePalette.sky : VigilSettingsTheme.cardTitle,
                subtitle: reclaimedTokens > 0 ? "释放 \(VigilSettingsFormat.tokens(reclaimedTokens))" : "按水位自动压缩",
                icon: "arrow.down.right.and.arrow.up.left"
            )
            overviewKpiTile(
                title: "自动重试恢复",
                value: "\(retryRecovered) 次",
                tint: retryRecovered > 0 ? PulsePalette.amber : VigilSettingsTheme.cardTitle,
                subtitle: retryTotal > 0 ? "共触发 \(retryTotal) 次" : "异常自动退避",
                icon: "arrow.clockwise"
            )
        }
    }

    private func overviewKpiTile(
        title: String,
        value: String,
        tint: Color,
        subtitle: String,
        icon: String
    ) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack(spacing: 6) {
                Text(title)
                    .font(VigilSettingsTypography.captionMedium)
                    .foregroundStyle(VigilSettingsTheme.rowDescription)
                    .lineLimit(1)
                Spacer(minLength: 4)
                Image(systemName: icon)
                    .font(VigilSettingsTypography.captionMedium)
                    .foregroundStyle(tint.opacity(0.85))
            }

            Text(value)
                .font(VigilSettingsTypography.kpiCompact)
                .monospacedDigit()
                .foregroundStyle(tint)
                .lineLimit(1)
                .minimumScaleFactor(0.85)

            Text(subtitle)
                .font(VigilSettingsTypography.caption)
                .monospacedDigit()
                .foregroundStyle(VigilSettingsTheme.metaText)
                .lineLimit(1)
                .truncationMode(.tail)
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 10)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(
            RoundedRectangle(cornerRadius: VigilSettingsRadius.card, style: .continuous)
                .fill(VigilSettingsTheme.groupBackground)
                .overlay(
                    RoundedRectangle(cornerRadius: VigilSettingsRadius.card, style: .continuous)
                        .stroke(VigilSettingsTheme.groupBorder, lineWidth: 1)
                )
        )
    }

    // MARK: - 统一运行审计中心（5 类记录单行切换）

    private var unifiedAuditHubSection: some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack(alignment: .center, spacing: 6) {
                ForEach(UnifiedAuditCategory.allCases) { category in
                    VigilFilterPill(
                        title: category.title,
                        count: auditCategoryBadgeCount(for: category),
                        isSelected: selectedAuditCategory == category
                    ) {
                        selectedAuditCategory = category
                    }
                }
                Spacer(minLength: 0)
            }
            .padding(.top, 14)

            switch selectedAuditCategory {
            case .approvals:
                ApprovalAuditLedgerSectionView(store: store, navigation: navigation)
            case .keepalive:
                CacheKeepaliveAuditSection(store: store)
            case .autoCompact:
                AutoCompactAuditSubsection(store: store)
            case .autoRetry:
                AutoRetryAuditSettingsSection(store: store)
            case .sessionHygiene:
                SessionHygieneAuditView(store: store, showHeaderControls: false)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    private func auditCategoryBadgeCount(for category: UnifiedAuditCategory) -> Int? {
        let count: Int
        switch category {
        case .approvals:
            count = store.approvalAudit.records.count
        case .keepalive:
            count = store.cacheKeepaliveAudit?.records.count ?? 0
        case .autoCompact:
            count = store.autoCompactAudit?.records.count ?? 0
        case .autoRetry:
            count = store.autoRetryAudit.totalTriggeredCount
        case .sessionHygiene:
            count = store.hygieneSessionAudit?.totalSessions ?? 0
        }
        return count > 0 ? count : nil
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
