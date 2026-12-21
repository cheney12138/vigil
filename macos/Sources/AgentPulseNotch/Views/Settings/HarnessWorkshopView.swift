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

    @State private var isSoftHabitsExpanded: Bool
    @State private var isRetrospectiveExpanded: Bool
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
        self._isSoftHabitsExpanded = State(initialValue: initialSoftHabitsExpanded)
        self._isRetrospectiveExpanded = State(initialValue: initialRetrospectiveExpanded)
    }

    private var workshop: HarnessWorkshopSnapshot? {
        store.harnessWorkshop
    }

    private var softHabitPlaybooks: [HarnessPlaybookItem] {
        let items = workshop?.playbooks ?? []
        return Array(items.prefix(2))
    }

    private var softHabitsSummary: String {
        let count = softHabitPlaybooks.count
        if count > 0 {
            return "\(count) 项软习惯 · 仅在需要时写入指令文件"
        }
        return "2 项软习惯 · 仅在需要时写入指令文件"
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
                        switch subtab {
                        case .costAndHygiene, .hygieneAudit:
                            return subtab.title
                        case .rulesAndCleanup:
                            return store.activeDistilledRuleCount > 0
                                ? "规则与清理 (\(store.activeDistilledRuleCount))"
                                : "规则与清理"
                        }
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
                            if let zombieCount = store.contextAblationSnapshot?.zombieCount, zombieCount > 0 {
                                return zombieCount > 99 ? "99+" : "\(zombieCount)"
                            }
                            return nil
                        }
                    },
                    badgeTintForOption: { subtab in
                        switch subtab {
                        case .rulesAndCleanup:
                            return store.unreadNewlyEnabledAssetCount > 0 ? PulsePalette.emerald : PulsePalette.amber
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

                case .rulesAndCleanup:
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
                    onJumpToExperience: {
                        expandAndScrollToRetrospective()
                    },
                    onOpenPendingCandidates: {
                        openPendingCandidatesSection()
                    }
                )
                .settingsTourAnchor(.workshopSummary)

                softHabitsCollapsibleSection
                    .id("vigil-soft-habits-section")

                retrospectiveCollapsibleSection
                    .id("vigil-retrospective-section")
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
        if navigation.workshopSubtab != .rulesAndCleanup {
            navigation.selectWorkshopSubtab(.rulesAndCleanup)
        }
        isRetrospectiveExpanded = true
        navigation.requestScroll(to: "vigil-retrospective-section")
    }

    private func expandAndScrollToRetrospective() {
        if navigation.workshopSubtab != .rulesAndCleanup {
            navigation.selectWorkshopSubtab(.rulesAndCleanup)
        }
        isRetrospectiveExpanded = true
        navigation.requestScroll(to: "vigil-retrospective-section")
    }

    private func openPendingCandidatesSection() {
        if navigation.workshopSubtab != .rulesAndCleanup {
            navigation.selectWorkshopSubtab(.rulesAndCleanup)
        }
        store.requestOpenAutoCaptureFeed()
        isRetrospectiveExpanded = true
        navigation.requestScroll(to: Self.retrospectiveAnchorId)
    }

    private func applyFocusedPlaybookIfNeeded() {
        guard let targetId = navigation.focusedPlaybookId,
              !targetId.isEmpty else {
            return
        }
        if navigation.workshopSubtab != .rulesAndCleanup {
            navigation.selectWorkshopSubtab(.rulesAndCleanup)
        }
        isSoftHabitsExpanded = true
        navigation.requestScroll(to: "playbook-\(targetId)")
    }

    // MARK: - 折叠区块 1：通用协作习惯（可选）

    private var softHabitsCollapsibleSection: some View {
        let items = softHabitPlaybooks

        return VigilCollapsibleSection(
            "通用协作习惯（可选）",
            summary: softHabitsSummary,
            topPadding: 20,
            isExpanded: $isSoftHabitsExpanded
        ) {
            if items.isEmpty {
                VStack(alignment: .leading, spacing: 6) {
                    Text(store.isConnected ? "正在等待后台服务同步协作习惯…" : "尚未连接后台服务")
                        .font(VigilSettingsTypography.rowTitle)
                        .foregroundStyle(VigilSettingsTheme.rowTitle)
                    Text("连接后台服务后可按需向各工具指令文件写入或移除通用协作习惯。")
                        .font(VigilSettingsTypography.body)
                        .foregroundStyle(VigilSettingsTheme.rowDescription)
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(.horizontal, 16)
                .padding(.vertical, 12)
            } else {
                ForEach(Array(items.enumerated()), id: \.element.id) { index, item in
                    if index > 0 {
                        VigilSettingsDivider()
                    }
                    softHabitRow(item)
                        .id("playbook-\(item.id)")
                        .background(
                            navigation.focusedPlaybookId == item.id
                                ? PulsePalette.sky.opacity(0.06)
                                : Color.clear
                        )
                }
            }

            feedbackBannerIfPresent
        }
    }

    private func softHabitRow(_ item: HarnessPlaybookItem) -> some View {
        let descriptionText = nonEmpty(item.subtitle) ?? nonEmpty(item.painPointHeadline) ?? ""

        return VStack(alignment: .leading, spacing: 10) {
            VStack(alignment: .leading, spacing: 4) {
                Text(item.title)
                    .font(VigilSettingsTypography.cardTitle)
                    .foregroundStyle(VigilSettingsTheme.cardTitle)
                    .fixedSize(horizontal: false, vertical: true)

                if !descriptionText.isEmpty {
                    Text(descriptionText)
                        .font(VigilSettingsTypography.body)
                        .foregroundStyle(VigilSettingsTheme.rowDescription)
                        .lineSpacing(3)
                        .fixedSize(horizontal: false, vertical: true)
                }
            }

            if !item.agents.isEmpty {
                LazyVGrid(
                    columns: [GridItem(.adaptive(minimum: 156, maximum: 220), spacing: 8)],
                    alignment: .leading,
                    spacing: 8
                ) {
                    ForEach(item.agents) { agent in
                        softHabitAgentButton(agent: agent, playbookId: item.id)
                    }
                }
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(.horizontal, 16)
        .padding(.vertical, 12)
    }

    private func softHabitAgentButton(agent: HarnessPlaybookAgentState, playbookId: String) -> some View {
        let key = "\(agent.sourceId):\(playbookId)"
        let isInFlight = store.inFlightPlaybookKeys.contains(key)
        let compactName = Self.compactAgentName(for: agent.sourceId)
        let displayName = Self.displayAgentName(for: agent.sourceId)
        let hasCustomRule = !agent.enabled && (agent.customRuleDetected == true)

        let buttonTooltip: String = {
            if agent.enabled, let path = nonEmpty(agent.targetPath) {
                return "已写入：\(path)"
            }
            if hasCustomRule {
                if let excerpt = nonEmpty(agent.customRuleExcerpt) {
                    return "已有自定义约定：\n\(excerpt)"
                }
                return "检测到该工具的指令文件中已有类似自定义约定"
            }
            if let path = nonEmpty(agent.targetPath) {
                return "目标文件：\(path)"
            }
            return ""
        }()

        let fillColor: Color = agent.enabled
            ? PulsePalette.emerald.opacity(0.14)
            : VigilSettingsTheme.insetSurface

        return Button {
            store.setHarnessPlaybook(
                sourceId: agent.sourceId,
                playbookId: playbookId,
                enabled: !agent.enabled
            )
        } label: {
            HStack(spacing: 6) {
                AgentLogoView(agentType: agent.sourceId, isProcessing: false, size: 14)

                Text(compactName)
                    .font(VigilSettingsTypography.controlStrong)
                    .foregroundStyle(
                        agent.enabled
                            ? VigilSettingsTheme.rowTitle
                            : VigilSettingsTheme.rowTitleMuted
                    )
                    .lineLimit(1)
                    .minimumScaleFactor(0.85)

                Spacer(minLength: 2)

                if isInFlight {
                    ProgressView()
                        .controlSize(.mini)
                } else if agent.enabled {
                    Image(systemName: "checkmark.circle.fill")
                        .font(VigilSettingsTypography.controlStrong)
                        .foregroundStyle(PulsePalette.emerald)
                } else if hasCustomRule {
                    Text("已有自定义约定")
                        .font(VigilSettingsTypography.caption)
                        .foregroundStyle(VigilSettingsTheme.metaText)
                        .lineLimit(1)
                        .fixedSize(horizontal: true, vertical: false)
                } else {
                    Image(systemName: "plus.circle")
                        .font(VigilSettingsTypography.controlStrong)
                        .foregroundStyle(VigilSettingsTheme.metaText)
                }
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 8)
            .background(
                RoundedRectangle(cornerRadius: VigilSettingsRadius.control, style: .continuous)
                    .fill(fillColor)
            )
        }
        .buttonStyle(.plain)
        .help(buttonTooltip)
        .disabled(isInFlight || store.isBatchApplyingPlaybooks)
        .opacity((isInFlight || store.isBatchApplyingPlaybooks) ? 0.65 : 1.0)
        .focusable(false)
        .focusEffectDisabled()
        .accessibilityLabel(
            "\(displayName) \(agent.enabled ? "已开启" : (hasCustomRule ? "已有自定义约定" : "未开启"))"
        )
    }

    @ViewBuilder
    private var feedbackBannerIfPresent: some View {
        if let feedback = store.harnessWorkshopFeedbackMessage, !feedback.isEmpty {
            let isError = workshop?.status == .error || feedback.contains("失败") || feedback.contains("异常") || feedback.contains("超时")
            VigilSettingsDivider()
            HStack(spacing: 8) {
                Image(systemName: isError ? "exclamationmark.triangle" : "checkmark.circle.fill")
                    .font(VigilSettingsTypography.controlStrong)
                Text(feedback)
                    .font(VigilSettingsTypography.control)
                    .fixedSize(horizontal: false, vertical: true)
                Spacer(minLength: 0)
            }
            .foregroundStyle(
                isError
                    ? PulsePalette.warn.opacity(0.95)
                    : PulsePalette.emerald.opacity(0.95)
            )
            .padding(.horizontal, 16)
            .padding(.vertical, 12)
        }
    }

    // MARK: - 折叠区块 2：从历史对话提取规则与复盘

    static let retrospectiveSectionTitle = "从历史对话提取规则与复盘"
    static let retrospectiveAnchorId = "retrospectiveSectionAnchor"

    static func retrospectiveSectionSummary(pendingCount: Int) -> String {
        if pendingCount > 0 {
            return "有 \(pendingCount) 条新捕捉建议待确认 · 点击展开启用或做项目复盘"
        }
        return "近期自动捕捉的待审建议与按需项目复盘"
    }

    private var retrospectiveCollapsibleSection: some View {
        VigilCollapsibleSection(
            Self.retrospectiveSectionTitle,
            summary: Self.retrospectiveSectionSummary(pendingCount: store.assetCandidates.count),
            topPadding: 14,
            isExpanded: $isRetrospectiveExpanded
        ) {
            ExperienceDistillView(
                store: store,
                onOpenActiveRules: {
                    navigation.requestScroll(to: "settingsTopAnchor")
                },
                onOpenModelSettings: {
                    store.requestOpenSettings(tab: .toolsAndRuntime, dataSourcesSubtab: .models)
                }
            )
            .padding(16)
        }
        .id(Self.retrospectiveAnchorId)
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
