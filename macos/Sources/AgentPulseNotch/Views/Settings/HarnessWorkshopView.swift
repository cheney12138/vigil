import SwiftUI

// ============================================================================
// HarnessWorkshopView — Vigil「能效工坊」因果流策略工作台
//
// 设计与渲染红线：
// 1. 全文件不使用 `.blur(...)` 与 `.compositingGroup()`；
// 2. 标题上方无英文 eyebrow/kicker 标签，无渐变文字，无 emoji 图标，无嵌套大卡片；
// 3. 所有动画响应 `@Environment(\.accessibilityReduceMotion)`，所有交互控件禁用默认焦点环；
// 4. 正文全面去黑话，按「痛点收益 → 真实项目案例 → 对症推荐 Agent → 人话 A/B 效果」因果流呈现。
// ============================================================================

struct HarnessWorkshopView: View {
    let store: PulseStore
    let navigation: SettingsNavigationModel

    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var expandedPlaybookIds: Set<String> = []
    @State private var expandedOptionalPlaybookIds: Set<String> = []
    @State private var expandedCasesPlaybookIds: Set<String> = []
    @State private var selectedPreviewAgentByPlaybook: [String: String] = [:]
    @State private var showMatrix: Bool = false
    @State private var showBatchWriteConfirm: Bool = false

    init(store: PulseStore, navigation: SettingsNavigationModel) {
        self.store = store
        self.navigation = navigation
    }

    private var workshop: HarnessWorkshopSnapshot? {
        store.harnessWorkshop
    }

    private var pendingRecommendations: [HarnessPlaybookBatchTarget] {
        let playbooks = workshop?.playbooks ?? []
        var targets: [HarnessPlaybookBatchTarget] = []
        for item in playbooks {
            for agent in item.agents where agent.recommended == true && !agent.enabled {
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

    private var priorityPlaybooks: [HarnessPlaybookItem] {
        (workshop?.playbooks ?? []).filter { item in
            item.agents.contains { $0.recommended == true && !$0.enabled }
        }
    }

    private var optionalPlaybooks: [HarnessPlaybookItem] {
        let rest = (workshop?.playbooks ?? []).filter { item in
            !item.agents.contains { $0.recommended == true && !$0.enabled }
        }
        let enabledFirst = rest.filter { $0.agents.contains { $0.enabled } }
        let remaining = rest.filter { !$0.agents.contains { $0.enabled } }
        return enabledFirst + remaining
    }

    var body: some View {
        let abWarnings = (workshop?.insights ?? []).filter { $0.severity == "warning" }

        VStack(alignment: .leading, spacing: 0) {
            SettingsPageHeader(
                title: "经验资产库",
                subtitle: pageSubtitle
            )

            VigilSegmentedPicker(
                options: HarnessWorkshopSubtab.allCases,
                selection: navigation.workshopSubtab,
                titleForOption: { subtab in
                    switch subtab {
                    case .strategies:
                        return "规范策略"
                    case .costAudit:
                        return "用量与费用"
                    case .experience:
                        return store.pendingAssetCount > 0
                            ? "经验沉淀 (\(store.pendingAssetCount))"
                            : "经验沉淀"
                    case .activeRules:
                        return store.activeDistilledRuleCount > 0
                            ? "已启用与审计 (\(store.activeDistilledRuleCount))"
                            : "已启用与审计"
                    }
                },
                badgeForOption: { subtab in
                    switch subtab {
                    case .experience:
                        guard store.unreadDistillCandidateCount > 0 else { return nil }
                        return store.unreadDistillCandidateCount > 99
                            ? "+99 新"
                            : "+\(store.unreadDistillCandidateCount) 新"
                    case .activeRules:
                        guard store.unreadNewlyEnabledAssetCount > 0 else { return nil }
                        return store.unreadNewlyEnabledAssetCount > 99
                            ? "+99"
                            : "+\(store.unreadNewlyEnabledAssetCount)"
                    default:
                        return nil
                    }
                },
                badgeTintForOption: { subtab in
                    subtab == .activeRules ? PulsePalette.emerald : PulsePalette.sky
                },
                expands: false
            ) { subtab in
                navigation.selectWorkshopSubtab(subtab)
            }
            .padding(.top, 14)

            switch navigation.workshopSubtab {
            case .strategies:
                analysisStatusSection
                    .settingsTourAnchor(.workshopSummary)

                if !abWarnings.isEmpty {
                    abWarningsSection(abWarnings)
                }

                playbooksSection

                matrixSection

            case .costAudit:
                EmptyView()

            case .experience:
                ExperienceDistillView(store: store)

            case .activeRules:
                DistilledObservabilityView(
                    store: store,
                    onJumpToExperience: { navigation.selectWorkshopSubtab(.experience) }
                )
            }
        }
        .onAppear {
            if store.isConnected && (store.harnessWorkshop == nil || store.harnessWorkshop?.status == .idle) {
                store.refreshHarnessWorkshop()
            }
            applyFocusedPlaybookIfNeeded()
        }
        .onChange(of: navigation.focusedPlaybookNonce) { _, _ in
            applyFocusedPlaybookIfNeeded()
        }
        .onChange(of: store.isBatchApplyingPlaybooks) { _, inFlight in
            if inFlight {
                showBatchWriteConfirm = false
            }
        }
        .onChange(of: pendingRecommendations.count) { _, count in
            if count == 0 {
                showBatchWriteConfirm = false
            }
        }
    }

    private func applyFocusedPlaybookIfNeeded() {
        guard navigation.workshopSubtab == .strategies,
              let targetId = navigation.focusedPlaybookId,
              !targetId.isEmpty else {
            return
        }
        expandedOptionalPlaybookIds.insert(targetId)
        expandedPlaybookIds.insert(targetId)
        navigation.requestScroll(to: "playbook-\(targetId)")
    }

    private var pageSubtitle: String {
        switch navigation.workshopSubtab {
        case .strategies, .costAudit, .experience:
            return "向各 AI 工具写入可撤回的行为规范，并审阅自动提炼的规则候选。"
        case .activeRules:
            return "查看已启用沉淀规则的命中表现、是否冗余及完整触发审计记录。"
        }
    }

    // MARK: - 分组 1：轻量体检状态条

    private var analysisStatusSection: some View {
        let status = workshop?.status ?? .idle
        let isAnalyzing = status == .analyzing
        let recommendations = pendingRecommendations
        let showBatchCTA = (status == .ready && !recommendations.isEmpty) || store.isBatchApplyingPlaybooks
        let batchStep = min(store.batchPlaybookCompletedCount + 1, max(store.batchPlaybookTotalCount, 1))
        let batchTotal = max(store.batchPlaybookTotalCount, 1)

        return VigilSettingsSection("轨迹体检", isFirst: true) {
            HStack(alignment: .center, spacing: 16) {
                VStack(alignment: .leading, spacing: 6) {
                    switch status {
                    case .analyzing:
                        HStack(spacing: 8) {
                            ProgressView()
                                .controlSize(.small)
                            Text("后台正在分析近 \(workshop?.days ?? 14) 天编码轨迹…")
                                .font(VigilSettingsTypography.rowTitle)
                                .monospacedDigit()
                                .foregroundStyle(VigilSettingsTheme.rowTitle)
                        }

                    case .ready:
                        if let w = workshop {
                            readyStatusContent(for: w, recommendations: recommendations)
                        }

                    case .error:
                        VigilStatusBadge(title: "体检异常", tint: PulsePalette.amber)
                        Text(workshop?.errorMessage ?? "轨迹体检未完成，请稍后重试。")
                            .font(VigilSettingsTypography.body)
                            .foregroundStyle(PulsePalette.warn.opacity(0.94))
                            .lineSpacing(2)
                            .fixedSize(horizontal: false, vertical: true)

                    case .idle:
                        Text("等待后台完成首次轨迹体检，或点击右侧立即扫描近期的编码记录。")
                            .font(VigilSettingsTypography.body)
                            .foregroundStyle(VigilSettingsTheme.rowDescription)
                            .lineSpacing(2)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)

                HStack(spacing: 8) {
                    VigilActionButton(
                        title: isAnalyzing ? "体检中…" : "重新体检",
                        icon: isAnalyzing ? "hourglass" : "arrow.clockwise",
                        tone: .neutral
                    ) {
                        store.refreshHarnessWorkshop()
                    }
                    .disabled(isAnalyzing || store.isBatchApplyingPlaybooks)
                    .opacity((isAnalyzing || store.isBatchApplyingPlaybooks) ? 0.65 : 1.0)

                    if showBatchCTA {
                        VigilActionButton(
                            title: store.isBatchApplyingPlaybooks
                                ? "开启中 (\(batchStep)/\(batchTotal))…"
                                : (showBatchWriteConfirm ? "收起确认" : "一键开启 \(recommendations.count) 项推荐"),
                            icon: store.isBatchApplyingPlaybooks ? "hourglass" : (showBatchWriteConfirm ? "xmark" : "bolt.fill"),
                            tone: .primary
                        ) {
                            withAnimation(reduceMotion ? .easeOut(duration: 0.14) : .spring(response: 0.24, dampingFraction: 0.84)) {
                                showBatchWriteConfirm.toggle()
                            }
                        }
                        .disabled(isAnalyzing || store.isBatchApplyingPlaybooks)
                        .opacity((isAnalyzing || store.isBatchApplyingPlaybooks) ? 0.72 : 1.0)
                    }
                }
                .layoutPriority(1)
            }
            .padding(.horizontal, 16)
            .padding(.vertical, 14)

            if showBatchWriteConfirm && !recommendations.isEmpty && !store.isBatchApplyingPlaybooks {
                VigilSettingsDivider()
                batchWriteConfirmationBar(for: recommendations)
            }
        }
    }

    private func batchWriteConfirmationBar(for recommendations: [HarnessPlaybookBatchTarget]) -> some View {
        let details = resolvedBatchTargetDetails(for: recommendations)

        return VStack(alignment: .leading, spacing: 10) {
            HStack(alignment: .top, spacing: 10) {
                Image(systemName: "doc.badge.gearshape")
                    .font(VigilSettingsTypography.rowTitleStrong)
                    .foregroundStyle(PulsePalette.sky)
                    .padding(.top, 2)

                VStack(alignment: .leading, spacing: 6) {
                    Text("确认向以下 \(recommendations.count) 项配置文件写入规范策略？")
                        .font(VigilSettingsTypography.rowTitleStrong)
                        .foregroundStyle(VigilSettingsTheme.rowTitle)

                    VStack(alignment: .leading, spacing: 4) {
                        ForEach(details) { entry in
                            HStack(alignment: .center, spacing: 6) {
                                AgentLogoView(agentType: entry.sourceId, isProcessing: false, size: 12)
                                Text("\(entry.agentName) · \(entry.playbookTitle)")
                                    .font(VigilSettingsTypography.captionMedium)
                                    .foregroundStyle(VigilSettingsTheme.bodyEmphasis)
                                    .fixedSize(horizontal: true, vertical: false)
                                Image(systemName: "arrow.right")
                                    .font(VigilSettingsTypography.caption)
                                    .foregroundStyle(VigilSettingsTheme.metaText)
                                Text(entry.targetPath.isEmpty ? "默认配置文件" : entry.targetPath)
                                    .font(VigilSettingsTypography.code)
                                    .foregroundStyle(VigilSettingsTheme.rowDescription)
                                    .lineLimit(1)
                                    .truncationMode(.middle)
                                    .textSelection(.enabled)
                            }
                        }
                    }

                    Text("仅写入各工具对应的 Vigil 围栏区间，保留原有手写内容，可随时一键撤回。")
                        .font(VigilSettingsTypography.caption)
                        .foregroundStyle(VigilSettingsTheme.metaText)
                        .fixedSize(horizontal: false, vertical: true)
                }
                .frame(maxWidth: .infinity, alignment: .leading)

                HStack(spacing: 8) {
                    VigilActionButton(
                        title: "取消",
                        tone: .neutral,
                        compact: true
                    ) {
                        withAnimation(reduceMotion ? .easeOut(duration: 0.14) : .spring(response: 0.24, dampingFraction: 0.84)) {
                            showBatchWriteConfirm = false
                        }
                    }

                    VigilActionButton(
                        title: "确认写入",
                        icon: "checkmark.circle.fill",
                        tone: .primary,
                        compact: true
                    ) {
                        showBatchWriteConfirm = false
                        store.applyHarnessPlaybooksBatch(recommendations)
                    }
                }
                .layoutPriority(1)
            }
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 12)
        .background(PulsePalette.sky.opacity(0.06))
    }

    private struct BatchTargetDetail: Identifiable {
        var id: String { "\(sourceId):\(playbookId)" }
        let sourceId: String
        let playbookId: String
        let agentName: String
        let playbookTitle: String
        let targetPath: String
    }

    private func resolvedBatchTargetDetails(for targets: [HarnessPlaybookBatchTarget]) -> [BatchTargetDetail] {
        let playbooks = workshop?.playbooks ?? []
        return targets.map { target in
            let playbook = playbooks.first(where: { $0.id == target.playbookId })
            let agent = playbook?.agents.first(where: { $0.sourceId == target.sourceId })
            return BatchTargetDetail(
                sourceId: target.sourceId,
                playbookId: target.playbookId,
                agentName: displayAgentName(for: target.sourceId),
                playbookTitle: playbook?.title ?? target.playbookId,
                targetPath: agent?.targetPath ?? ""
            )
        }
    }

    @ViewBuilder
    private func readyStatusContent(
        for w: HarnessWorkshopSnapshot,
        recommendations: [HarnessPlaybookBatchTarget]
    ) -> some View {
        if w.mutatingEpisodes == 0 {
            VigilStatusBadge(title: "样本积累中", tint: VigilSettingsTheme.rowDescription)
            Text("暂未采集到足够的代码修改记录，先正常使用 Agent 积累数据，下方基础策略仍可提前预览。")
                .font(VigilSettingsTypography.body)
                .foregroundStyle(VigilSettingsTheme.rowDescription)
                .lineSpacing(2)
                .fixedSize(horizontal: false, vertical: true)
        } else {
            if !recommendations.isEmpty {
                let uniqueAgents = uniqueOrderedAgentNames(from: recommendations)
                HStack(spacing: 8) {
                    Circle()
                        .fill(PulsePalette.sky)
                        .frame(width: 6, height: 6)

                    Text("发现 \(recommendations.count) 项优先优化")
                        .font(VigilSettingsTypography.rowTitleStrong)
                        .monospacedDigit()
                        .foregroundStyle(VigilSettingsTheme.rowTitle)

                    if (1...2).contains(uniqueAgents.count) {
                        Text("建议应用于 \(uniqueAgents.joined(separator: "、"))")
                            .font(VigilSettingsTypography.captionMedium)
                            .foregroundStyle(VigilSettingsTheme.rowDescription)
                            .lineLimit(1)
                    }
                }
            } else {
                let enabledCount = w.playbooks.reduce(0) { partial, item in
                    partial + item.agents.filter(\.enabled).count
                }
                HStack(spacing: 8) {
                    Circle()
                        .fill(PulsePalette.emerald)
                        .frame(width: 6, height: 6)

                    Text("当前规范策略状态良好")
                        .font(VigilSettingsTypography.rowTitleStrong)
                        .foregroundStyle(VigilSettingsTheme.rowTitle)

                    if enabledCount > 0 {
                        Text("已启用 \(enabledCount) 项")
                            .font(VigilSettingsTypography.captionMedium)
                            .monospacedDigit()
                            .foregroundStyle(PulsePalette.emerald.opacity(0.88))
                            .lineLimit(1)
                    }
                }
            }

            Text("上次体检 \(formattedTime(w.lastAnalyzedAt)) · 基于近 \(w.days) 天 \(w.scannedSessions) 次会话、\(w.mutatingEpisodes) 个代码修改任务")
                .font(VigilSettingsTypography.caption)
                .monospacedDigit()
                .foregroundStyle(VigilSettingsTheme.rowDescription)
                .lineSpacing(2)
                .fixedSize(horizontal: false, vertical: true)
        }
    }

    // MARK: - 效果异常提醒（仅在存在 A/B 异常预警时展示）

    private struct WarningActionSpec {
        let sourceId: String
        let playbookId: String
        let enabled: Bool
        let title: String
        let icon: String
        let tint: Color
    }

    private func abWarningsSection(_ warnings: [HarnessWorkshopInsight]) -> some View {
        VigilSettingsSection("效果异常提醒") {
            ForEach(Array(warnings.enumerated()), id: \.element.id) { index, warning in
                if index > 0 {
                    VigilSettingsDivider()
                }

                HStack(alignment: .center, spacing: 12) {
                    HStack(alignment: .top, spacing: 10) {
                        Image(systemName: "exclamationmark.triangle.fill")
                            .font(VigilSettingsTypography.rowTitleStrong)
                            .foregroundStyle(PulsePalette.amber)
                            .frame(width: 18, alignment: .center)
                            .padding(.top, 2)

                        VStack(alignment: .leading, spacing: 4) {
                            HStack(spacing: 6) {
                                if let agent = warning.agent, !agent.isEmpty {
                                    Text(displayAgentName(for: agent))
                                        .font(VigilSettingsTypography.captionStrong)
                                        .foregroundStyle(PulsePalette.amber)
                                }
                                Text(warning.title)
                                    .font(VigilSettingsTypography.rowTitleStrong)
                                    .foregroundStyle(VigilSettingsTheme.rowTitle)
                                    .fixedSize(horizontal: false, vertical: true)
                            }

                            if !warning.summary.isEmpty {
                                Text(warning.summary)
                                    .font(VigilSettingsTypography.body)
                                    .foregroundStyle(VigilSettingsTheme.rowDescription)
                                    .lineSpacing(2)
                                    .fixedSize(horizontal: false, vertical: true)
                            }
                        }
                        .frame(maxWidth: .infinity, alignment: .leading)
                    }

                    if let actionSpec = warningActionSpec(for: warning) {
                        warningActionButton(actionSpec)
                            .layoutPriority(1)
                    }
                }
                .padding(.horizontal, 16)
                .padding(.vertical, 12)
            }
        }
    }

    private func warningActionSpec(for warning: HarnessWorkshopInsight) -> WarningActionSpec? {
        guard let agent = nonEmpty(warning.agent),
              let actionType = nonEmpty(warning.actionType) else {
            return nil
        }

        switch actionType {
        case "rollback_playbook":
            guard let playbookId = nonEmpty(warning.playbookId) else { return nil }
            return WarningActionSpec(
                sourceId: agent,
                playbookId: playbookId,
                enabled: false,
                title: nonEmpty(warning.actionLabel) ?? "一键撤回",
                icon: "arrow.uturn.backward",
                tint: PulsePalette.coral
            )

        case "enable_small_task_guard":
            return WarningActionSpec(
                sourceId: agent,
                playbookId: "small-task-fast-path",
                enabled: true,
                title: nonEmpty(warning.actionLabel) ?? "开启小活护栏",
                icon: "checkmark.shield",
                tint: PulsePalette.emerald
            )

        default:
            return nil
        }
    }

    private func warningActionButton(_ spec: WarningActionSpec) -> some View {
        let key = "\(spec.sourceId):\(spec.playbookId)"
        let isInFlight = store.inFlightPlaybookKeys.contains(key)

        return VigilActionButton(
            title: isInFlight ? "处理中…" : spec.title,
            icon: isInFlight ? "hourglass" : spec.icon,
            tone: spec.enabled ? .emerald : .destructive,
            compact: true
        ) {
            store.setHarnessPlaybook(
                sourceId: spec.sourceId,
                playbookId: spec.playbookId,
                enabled: spec.enabled
            )
        }
        .disabled(isInFlight)
        .opacity(isInFlight ? 0.65 : 1.0)
    }

    // MARK: - 分组 2：证据驱动的策略工作台

    @ViewBuilder
    private var playbooksSection: some View {
        let playbooks = workshop?.playbooks ?? []
        let priorityItems = priorityPlaybooks
        let optionalItems = optionalPlaybooks

        if playbooks.isEmpty {
            VigilSettingsSection("规范策略") {
                VStack(alignment: .leading, spacing: 6) {
                    Text(store.isConnected ? "正在等待守护进程同步策略目录…" : "尚未连接守护进程")
                        .font(VigilSettingsTypography.rowTitle)
                        .foregroundStyle(VigilSettingsTheme.rowTitle)
                    Text("连接 Vigil Daemon 或点击上方「重新体检」后，将加载本地可预览、可启停的规范策略清单。")
                        .font(VigilSettingsTypography.body)
                        .foregroundStyle(VigilSettingsTheme.rowDescription)
                        .lineSpacing(2.5)
                        .fixedSize(horizontal: false, vertical: true)
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(.horizontal, 16)
                .padding(.vertical, 14)

                feedbackBannerIfPresent
            }
        } else {
            if !priorityItems.isEmpty {
                VigilSettingsSection("优先推荐开启") {
                    ForEach(Array(priorityItems.enumerated()), id: \.element.id) { index, item in
                        if index > 0 {
                            VigilSettingsDivider()
                        }
                        priorityPlaybookRow(item, rank: index + 1)
                            .id("playbook-\(item.id)")
                            .background(
                                navigation.focusedPlaybookId == item.id
                                    ? PulsePalette.sky.opacity(0.06)
                                    : Color.clear
                            )
                    }

                    if optionalItems.isEmpty {
                        feedbackBannerIfPresent
                    }
                }
            }

            if !optionalItems.isEmpty {
                VigilSettingsSection(priorityItems.isEmpty ? "规范策略" : "按需可选策略") {
                    ForEach(Array(optionalItems.enumerated()), id: \.element.id) { index, item in
                        if index > 0 {
                            VigilSettingsDivider()
                        }
                        optionalPlaybookRow(item)
                            .id("playbook-\(item.id)")
                            .background(
                                navigation.focusedPlaybookId == item.id
                                    ? PulsePalette.sky.opacity(0.06)
                                    : Color.clear
                            )
                    }

                    feedbackBannerIfPresent
                }
            }
        }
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
            .padding(.vertical, 11)
        }
    }

    private func priorityPlaybookRow(_ item: HarnessPlaybookItem, rank: Int) -> some View {
        let isRuleExpanded = expandedPlaybookIds.contains(item.id)
        let recommendedAgents = item.agents.filter { $0.recommended == true && !$0.enabled }
        let recommendSummary = priorityRecommendSummary(for: recommendedAgents)
        let trackedAgents = item.agents.filter {
            $0.enabled && ($0.abStatus ?? "untracked") != "untracked"
        }
        let painPoint = nonEmpty(item.painPointHeadline) ?? item.subtitle

        return VStack(alignment: .leading, spacing: 11) {
            // 顶部行：序号 + 策略标题 + 极简中性规则链接
            VStack(alignment: .leading, spacing: 5) {
                HStack(alignment: .center, spacing: 8) {
                    VigilSoftTag(
                        title: String(format: "%02d", rank),
                        tint: VigilSettingsTheme.metaText,
                        fillOpacity: 0.05
                    )
                    .monospacedDigit()

                    Text(item.title)
                        .font(VigilSettingsTypography.cardTitle)
                        .foregroundStyle(VigilSettingsTheme.cardTitle)
                        .fixedSize(horizontal: false, vertical: true)

                    Spacer(minLength: 8)

                    VigilDisclosureLink(
                        title: isRuleExpanded ? "收起规则" : "查看规则",
                        isExpanded: isRuleExpanded
                    ) {
                        togglePlaybookPreview(item.id)
                    }
                }

                if !painPoint.isEmpty {
                    Text(painPoint)
                        .font(VigilSettingsTypography.bodyEmphasis)
                        .foregroundStyle(VigilSettingsTheme.bodyEmphasis)
                        .lineSpacing(2)
                        .fixedSize(horizontal: false, vertical: true)
                }
            }

            // 证据与真实项目案例
            evidenceAndCasesBlock(for: item)

            // 统一平铺全部 Agent 胶囊（开关时不跳行或重组）
            if !item.agents.isEmpty {
                VStack(alignment: .leading, spacing: 6) {
                    LazyVGrid(
                        columns: [GridItem(.adaptive(minimum: 132, maximum: 185), spacing: 8)],
                        alignment: .leading,
                        spacing: 8
                    ) {
                        ForEach(item.agents) { agent in
                            agentPlaybookButton(agent: agent, playbookId: item.id)
                        }
                    }

                    playbookTargetPathsBlock(for: item)

                    if let recommendSummary {
                        Text(recommendSummary)
                            .font(VigilSettingsTypography.caption)
                            .foregroundStyle(VigilSettingsTheme.metaText)
                            .lineSpacing(1.5)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                }
            }

            if !trackedAgents.isEmpty {
                VStack(alignment: .leading, spacing: 6) {
                    ForEach(trackedAgents) { agent in
                        abStatusRow(agent: agent, playbookId: item.id)
                    }
                }
                .padding(.top, 2)
            }

            // 展开后的写入规则预览
            if isRuleExpanded && !item.agents.isEmpty {
                playbookRulePreview(item)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(.horizontal, 16)
        .padding(.vertical, 14)
    }

    @ViewBuilder
    private func playbookTargetPathsBlock(for item: HarnessPlaybookItem) -> some View {
        let enabledWithPath = item.agents.filter { $0.enabled && nonEmpty($0.targetPath) != nil }
        if !enabledWithPath.isEmpty {
            VStack(alignment: .leading, spacing: 4) {
                ForEach(enabledWithPath) { agent in
                    HStack(alignment: .center, spacing: 6) {
                        AgentLogoView(agentType: agent.sourceId, isProcessing: false, size: 12)
                        Text("\(Self.compactAgentName(for: agent.sourceId)) 已写入")
                            .font(VigilSettingsTypography.caption)
                            .foregroundStyle(PulsePalette.emerald.opacity(0.92))
                            .fixedSize(horizontal: true, vertical: false)
                        Text(agent.targetPath)
                            .font(VigilSettingsTypography.code)
                            .foregroundStyle(VigilSettingsTheme.bodyEmphasis)
                            .lineLimit(1)
                            .truncationMode(.middle)
                            .textSelection(.enabled)
                        Text("（Vigil 围栏区，可一键撤回）")
                            .font(VigilSettingsTypography.caption)
                            .foregroundStyle(VigilSettingsTheme.metaText)
                            .lineLimit(1)
                            .fixedSize(horizontal: true, vertical: false)
                    }
                    .help("目标文件：\(agent.targetPath)（仅在 Vigil 围栏标记区间内读写，可随时一键撤回）")
                }
            }
            .padding(.horizontal, 10)
            .padding(.vertical, 7)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(
                RoundedRectangle(cornerRadius: VigilSettingsRadius.inset, style: .continuous)
                    .fill(VigilSettingsTheme.insetSurface)
            )
        } else if item.agents.contains(where: { nonEmpty($0.targetPath) != nil }) {
            Text("点击上方工具胶囊写入对应全局规范文件（点右上角「展开详情」可预览写入路径与规则正文）")
                .font(VigilSettingsTypography.caption)
                .foregroundStyle(VigilSettingsTheme.metaText)
                .fixedSize(horizontal: false, vertical: true)
        }
    }

    private func priorityRecommendSummary(for recommendedAgents: [HarnessPlaybookAgentState]) -> String? {
        guard !recommendedAgents.isEmpty else { return nil }
        guard recommendedAgents.contains(where: { nonEmpty($0.recommendReason) != nil }) else {
            return nil
        }
        let parts: [String] = recommendedAgents.map { agent in
            let name = displayAgentName(for: agent.sourceId)
            if let reason = nonEmpty(agent.recommendReason) {
                return "\(name)（\(reason)）"
            }
            return name
        }
        return "建议优先开启：" + parts.joined(separator: "、")
    }

    private func optionalPlaybookRow(_ item: HarnessPlaybookItem) -> some View {
        let isDetailExpanded = expandedOptionalPlaybookIds.contains(item.id)
        let hasAnyEnabled = item.agents.contains { $0.enabled }
        let trackedAgents = item.agents.filter {
            $0.enabled && ($0.abStatus ?? "untracked") != "untracked"
        }
        let painPoint = nonEmpty(item.painPointHeadline) ?? item.subtitle

        return VStack(alignment: .leading, spacing: 10) {
            HStack(alignment: .center, spacing: 8) {
                Text(item.title)
                    .font(VigilSettingsTypography.cardTitle)
                    .foregroundStyle(VigilSettingsTheme.cardTitle)
                    .fixedSize(horizontal: false, vertical: true)

                if hasAnyEnabled {
                    VigilStatusBadge(title: "已启用", tint: PulsePalette.emerald)
                } else {
                    VigilSoftTag(title: "按需", tint: VigilSettingsTheme.metaText, fillOpacity: 0.06)
                }

                Spacer(minLength: 8)

                VigilDisclosureLink(
                    title: isDetailExpanded ? "收起详情" : "依据与规则",
                    isExpanded: isDetailExpanded
                ) {
                    toggleOptionalDetail(item.id)
                }
            }

            if !painPoint.isEmpty {
                Text(painPoint)
                    .font(VigilSettingsTypography.bodyEmphasis)
                    .foregroundStyle(VigilSettingsTheme.bodyEmphasis)
                    .lineSpacing(2)
                    .fixedSize(horizontal: false, vertical: true)
            }

            if !item.agents.isEmpty {
                VStack(alignment: .leading, spacing: 6) {
                    LazyVGrid(
                        columns: [GridItem(.adaptive(minimum: 132, maximum: 185), spacing: 8)],
                        alignment: .leading,
                        spacing: 8
                    ) {
                        ForEach(item.agents) { agent in
                            agentPlaybookButton(agent: agent, playbookId: item.id)
                        }
                    }

                    playbookTargetPathsBlock(for: item)
                }
            }

            if !trackedAgents.isEmpty {
                VStack(alignment: .leading, spacing: 6) {
                    ForEach(trackedAgents) { agent in
                        abStatusRow(agent: agent, playbookId: item.id)
                    }
                }
                .padding(.top, 2)
            }

            if isDetailExpanded {
                VStack(alignment: .leading, spacing: 10) {
                    evidenceAndCasesBlock(for: item)
                    if !item.agents.isEmpty {
                        playbookRulePreview(item)
                    }
                }
            }
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 13)
    }

    // MARK: - 层 2：证据与真实案例块

    private func evidenceAndCasesBlock(for item: HarnessPlaybookItem) -> some View {
        let causalText = nonEmpty(item.whyRecommended) ?? evidenceText(for: item)
        let cases = item.cases ?? []
        let isCasesExpanded = expandedCasesPlaybookIds.contains(item.id)
        let visibleCases = isCasesExpanded ? cases : Array(cases.prefix(1))

        return VStack(alignment: .leading, spacing: 9) {
            VStack(alignment: .leading, spacing: 4) {
                Text("我们怎么发现的")
                    .font(VigilSettingsTypography.subsectionTitle)
                    .tracking(0.3)
                    .foregroundStyle(VigilSettingsTheme.subsectionTitle)

                Text(causalText)
                    .font(VigilSettingsTypography.body)
                    .foregroundStyle(VigilSettingsTheme.rowDescription)
                    .lineSpacing(2.5)
                    .fixedSize(horizontal: false, vertical: true)
            }

            if !visibleCases.isEmpty {
                Rectangle()
                    .fill(Color.white.opacity(0.06))
                    .frame(height: 1)

                VStack(alignment: .leading, spacing: 9) {
                    ForEach(Array(visibleCases.enumerated()), id: \.element.id) { idx, c in
                        if idx > 0 {
                            Rectangle()
                                .fill(Color.white.opacity(0.045))
                                .frame(height: 1)
                        }
                        caseItemRow(c)
                    }

                    if cases.count > 1 {
                        VigilDisclosureLink(
                            title: isCasesExpanded ? "收起案例" : "查看其余 \(cases.count - 1) 个案例",
                            isExpanded: isCasesExpanded
                        ) {
                            togglePlaybookCases(item.id)
                        }
                    }
                }
            }
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 10)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(
            RoundedRectangle(cornerRadius: VigilSettingsRadius.control, style: .continuous)
                .fill(VigilSettingsTheme.insetSurface)
        )
    }

    private func caseItemRow(_ c: HarnessPlaybookCase) -> some View {
        VStack(alignment: .leading, spacing: 5) {
            HStack(alignment: .center, spacing: 6) {
                Circle()
                    .fill(AgentBrand(agentType: c.agent).accentColor.opacity(0.88))
                    .frame(width: 5, height: 5)

                Text(c.projectName.isEmpty ? "本地项目" : c.projectName)
                    .font(VigilSettingsTypography.captionStrong)
                    .foregroundStyle(VigilSettingsTheme.rowTitleMuted)
                    .lineLimit(1)

                let dateLabel = relativeDateLabel(c.occurredAt)
                if !dateLabel.isEmpty {
                    Text(dateLabel)
                        .font(VigilSettingsTypography.caption)
                        .monospacedDigit()
                        .foregroundStyle(VigilSettingsTheme.metaText)
                        .lineLimit(1)
                }

                Spacer(minLength: 6)

                if let saved = nonEmpty(c.estimatedSavedLabel) {
                    VigilSoftTag(
                        title: saved,
                        tint: PulsePalette.emerald,
                        fillOpacity: 0.12,
                        icon: "clock.arrow.2.circlepath"
                    )
                    .monospacedDigit()
                }

                if let tag = c.highlightTag, !tag.isEmpty {
                    let style = caseTagStyle(for: tag)
                    VigilSoftTag(
                        title: tag,
                        tint: style.foreground,
                        fillOpacity: 0.10
                    )
                }
            }

            if !c.summary.isEmpty {
                Text(c.summary)
                    .font(VigilSettingsTypography.caption)
                    .foregroundStyle(VigilSettingsTheme.rowDescription)
                    .lineSpacing(2)
                    .fixedSize(horizontal: false, vertical: true)
            }

            if let groups = c.fileGroups, !groups.isEmpty {
                HStack(alignment: .center, spacing: 6) {
                    Text("彼此无读写交叉")
                        .font(VigilSettingsTypography.captionMedium)
                        .foregroundStyle(VigilSettingsTheme.metaText)
                        .fixedSize(horizontal: true, vertical: false)

                    ScrollView(.horizontal, showsIndicators: false) {
                        HStack(spacing: 6) {
                            ForEach(Array(groups.enumerated()), id: \.offset) { _, group in
                                Text(group.joined(separator: ", "))
                                    .font(VigilSettingsTypography.code)
                                    .foregroundStyle(VigilSettingsTheme.bodyEmphasis)
                                    .padding(.horizontal, 7)
                                    .padding(.vertical, 3)
                                    .background(
                                        RoundedRectangle(cornerRadius: VigilSettingsRadius.inset, style: .continuous)
                                            .fill(VigilSettingsTheme.codeSurface)
                                    )
                                    .lineLimit(1)
                            }
                        }
                    }
                }
                .padding(.top, 1)
            }
        }
    }

    // MARK: - 层 3：Agent 开关与人话 A/B 效果条

    private func agentPlaybookButton(agent: HarnessPlaybookAgentState, playbookId: String) -> some View {
        let key = "\(agent.sourceId):\(playbookId)"
        let isInFlight = store.inFlightPlaybookKeys.contains(key)
        let compactName = Self.compactAgentName(for: agent.sourceId)
        let displayName = displayAgentName(for: agent.sourceId)
        let isRecommended = agent.recommended == true && !agent.enabled
        let recommendHelp = isRecommended ? (nonEmpty(agent.recommendReason) ?? "") : ""

        let fillColor: Color = {
            if agent.enabled {
                return PulsePalette.emerald.opacity(0.14)
            }
            if isRecommended {
                return PulsePalette.sky.opacity(0.10)
            }
            return VigilSettingsTheme.insetSurface
        }()

        let borderColor: Color = isRecommended
            ? PulsePalette.sky.opacity(0.38)
            : Color.clear

        return Button {
            store.setHarnessPlaybook(
                sourceId: agent.sourceId,
                playbookId: playbookId,
                enabled: !agent.enabled
            )
        } label: {
            HStack(spacing: 5) {
                AgentLogoView(agentType: agent.sourceId, isProcessing: false, size: 14)

                Text(compactName)
                    .font(VigilSettingsTypography.controlStrong)
                    .foregroundStyle(
                        agent.enabled
                            ? VigilSettingsTheme.rowTitle
                            : (isRecommended ? VigilSettingsTheme.rowTitle : VigilSettingsTheme.rowTitleMuted)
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
                } else {
                    if isRecommended {
                        Text("推荐")
                            .font(VigilSettingsTypography.captionMedium)
                            .foregroundStyle(PulsePalette.sky.opacity(0.95))
                            .fixedSize(horizontal: true, vertical: false)
                    }

                    Image(systemName: "plus.circle")
                        .font(VigilSettingsTypography.controlStrong)
                        .foregroundStyle(
                            isRecommended
                                ? PulsePalette.sky.opacity(0.90)
                                : VigilSettingsTheme.metaText
                        )
                }
            }
            .padding(.horizontal, 10)
            .padding(.vertical, 7)
            .background(
                Capsule(style: .continuous)
                    .fill(fillColor)
            )
            .overlay(
                Capsule(style: .continuous)
                    .stroke(borderColor, lineWidth: 1)
            )
        }
        .buttonStyle(.plain)
        .help(recommendHelp)
        .disabled(isInFlight || store.isBatchApplyingPlaybooks)
        .opacity((isInFlight || store.isBatchApplyingPlaybooks) ? 0.65 : 1.0)
        .focusable(false)
        .focusEffectDisabled()
        .accessibilityLabel("\(displayName) \(agent.enabled ? "已开启" : (isRecommended ? "推荐开启" : "未开启"))")
    }

    private func abStatusRow(agent: HarnessPlaybookAgentState, playbookId: String) -> some View {
        let displayName = displayAgentName(for: agent.sourceId)
        let presentation = Self.abStatusPresentation(for: agent, playbookId: playbookId)
        let key = "\(agent.sourceId):\(playbookId)"
        let promoteKey = "\(agent.sourceId):\(playbookId):promote"
        let isInFlight = store.inFlightPlaybookKeys.contains(key)
        let isPromoting = store.inFlightPlaybookKeys.contains(promoteKey)

        return HStack(alignment: .center, spacing: 8) {
            VStack(alignment: .leading, spacing: 4) {
                HStack(alignment: .firstTextBaseline, spacing: 6) {
                    Circle()
                        .fill(presentation.barColor)
                        .frame(width: 6, height: 6)
                        .offset(y: -1)

                    Text(displayName)
                        .font(VigilSettingsTypography.captionStrong)
                        .foregroundStyle(VigilSettingsTheme.bodyEmphasis)
                        .fixedSize(horizontal: true, vertical: false)

                    Text(presentation.message)
                        .font(VigilSettingsTypography.caption)
                        .monospacedDigit()
                        .foregroundStyle(presentation.textColor)
                        .lineSpacing(1.5)
                        .fixedSize(horizontal: false, vertical: true)
                }

                if !presentation.metrics.isEmpty {
                    abEvidenceMetricsLine(
                        presentation.metrics,
                        isNegativeVerdict: presentation.isNegativeVerdict
                    )
                    .padding(.leading, 12)
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)

            if presentation.showPromoteButton || presentation.showRollbackButton {
                HStack(spacing: 6) {
                    if presentation.showPromoteButton {
                        VigilActionButton(
                            title: isPromoting ? "置顶中…" : "置顶规则",
                            icon: "arrow.up.to.line",
                            tone: .accent,
                            compact: true
                        ) {
                            store.promoteHarnessPackToTop(
                                sourceId: agent.sourceId,
                                playbookId: playbookId
                            )
                        }
                        .disabled(isPromoting || isInFlight)
                        .opacity((isPromoting || isInFlight) ? 0.65 : 1.0)
                        .focusable(false)
                        .focusEffectDisabled()
                        .help("将 Vigil 规则挪到该工具规则文件最顶部，提高模型遵循权重并重新观察")
                    }

                    if presentation.showRollbackButton {
                        VigilActionButton(
                            title: isInFlight ? "关闭中…" : presentation.rollbackButtonTitle,
                            icon: presentation.rollbackButtonTitle == "一键撤回" ? "arrow.uturn.backward" : "xmark",
                            tone: .destructive,
                            compact: true
                        ) {
                            store.setHarnessPlaybook(
                                sourceId: agent.sourceId,
                                playbookId: playbookId,
                                enabled: false
                            )
                        }
                        .disabled(isInFlight || isPromoting)
                        .opacity((isInFlight || isPromoting) ? 0.65 : 1.0)
                        .focusable(false)
                        .focusEffectDisabled()
                    }
                }
            }
        }
        .padding(.horizontal, 10)
        .padding(.vertical, presentation.metrics.isEmpty ? 6 : 8)
        .background(
            RoundedRectangle(cornerRadius: VigilSettingsRadius.inset, style: .continuous)
                .fill(VigilSettingsTheme.insetSurface)
        )
    }

    private func abEvidenceMetricsLine(
        _ metrics: [ABEvidenceMetric],
        isNegativeVerdict: Bool
    ) -> some View {
        var composed = AttributedString("对比开启前：")
        composed.foregroundColor = VigilSettingsTheme.metaText

        let negativeColor = isNegativeVerdict
            ? PulsePalette.coral.opacity(0.92)
            : PulsePalette.warn.opacity(0.92)

        for (index, metric) in metrics.enumerated() {
            if index > 0 {
                var separator = AttributedString(" · ")
                separator.foregroundColor = VigilSettingsTheme.metaText.opacity(0.6)
                composed.append(separator)
            }
            var segment = AttributedString(metric.text)
            switch metric.polarity {
            case .positive:
                segment.foregroundColor = PulsePalette.emerald.opacity(0.92)
            case .negative:
                segment.foregroundColor = negativeColor
            case .neutral:
                segment.foregroundColor = VigilSettingsTheme.bodyEmphasis
            }
            composed.append(segment)
        }

        return Text(composed)
            .font(VigilSettingsTypography.caption)
            .monospacedDigit()
            .lineSpacing(1.5)
            .fixedSize(horizontal: false, vertical: true)
    }

    enum ABEvidencePolarity: Equatable {
        case positive
        case negative
        case neutral
    }

    struct ABEvidenceMetric: Equatable {
        let text: String
        let polarity: ABEvidencePolarity
    }

    struct ABStatusPresentation {
        let message: String
        let metrics: [ABEvidenceMetric]
        let isNegativeVerdict: Bool
        let barColor: Color
        let textColor: Color
        let showPromoteButton: Bool
        let showRollbackButton: Bool
        let rollbackButtonTitle: String
    }

    static func playbookActionLabel(for playbookId: String) -> String {
        switch playbookId {
        case "checklist-anchoring":
            return "列清单"
        case "disjoint-parallel-subagents":
            return "并行派发"
        case "targeted-verify-first":
            return "先跑验真"
        case "small-task-fast-path":
            return "小活直改"
        default:
            return "按规则执行"
        }
    }

    static func complianceSummary(
        beforeRate: Double?,
        afterRate: Double?,
        playbookId: String
    ) -> String {
        let action = playbookActionLabel(for: playbookId)
        guard let afterRate else {
            return "\(action) --"
        }
        let afterPct = Int((afterRate * 100).rounded())
        guard let beforeRate else {
            return "\(action) \(afterPct)%"
        }
        let beforePct = Int((beforeRate * 100).rounded())
        if afterPct > beforePct {
            return "\(action)从 \(beforePct)% 升到 \(afterPct)%"
        }
        if afterPct < beforePct {
            return "\(action)从 \(beforePct)% 降到 \(afterPct)%"
        }
        return "\(action)保持 \(afterPct)%"
    }

    static func parseEvidenceMetrics(from raw: String?) -> [ABEvidenceMetric] {
        guard let trimmedRaw = raw?.trimmingCharacters(in: .whitespacesAndNewlines),
              !trimmedRaw.isEmpty else {
            return []
        }

        let segments = trimmedRaw
            .split(separator: "·")
            .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
            .filter { !$0.isEmpty }

        var parsed: [ABEvidenceMetric] = []
        for segment in segments {
            guard let match = segment.range(
                of: #"([+-])(\d+%)$"#,
                options: .regularExpression
            ) else {
                parsed.append(ABEvidenceMetric(text: segment, polarity: .neutral))
                continue
            }

            let signedPart = String(segment[match])
            let isIncrease = signedPart.hasPrefix("+")
            let magnitude = String(signedPart.dropFirst())
            let label = segment[..<match.lowerBound]
                .trimmingCharacters(in: .whitespacesAndNewlines)

            switch label {
            case "验证通过率", "测试通过率":
                parsed.append(ABEvidenceMetric(
                    text: isIncrease ? "测试通过提高 \(magnitude)" : "测试通过降低 \(magnitude)",
                    polarity: isIncrease ? .positive : .negative
                ))
            case "返工", "返工率":
                parsed.append(ABEvidenceMetric(
                    text: isIncrease ? "返工增加 \(magnitude)" : "返工减少 \(magnitude)",
                    polarity: isIncrease ? .negative : .positive
                ))
            case "纠偏", "纠偏率":
                parsed.append(ABEvidenceMetric(
                    text: isIncrease ? "纠偏增加 \(magnitude)" : "纠偏减少 \(magnitude)",
                    polarity: isIncrease ? .negative : .positive
                ))
            case "单文件耗时", "耗时":
                parsed.append(ABEvidenceMetric(
                    text: isIncrease ? "单文件变慢 \(magnitude)" : "单文件变快 \(magnitude)",
                    polarity: isIncrease ? .negative : .positive
                ))
            case "Token", "单文件 Token":
                parsed.append(ABEvidenceMetric(
                    text: isIncrease ? "耗 Token 增加 \(magnitude)" : "耗 Token 减少 \(magnitude)",
                    polarity: isIncrease ? .negative : .positive
                ))
            default:
                parsed.append(ABEvidenceMetric(text: segment, polarity: .neutral))
            }
        }

        // 先展示变好项（绿），再展示变差项（橙/红），最后兜底中性项，保持组内顺序
        let positives = parsed.filter { $0.polarity == .positive }
        let negatives = parsed.filter { $0.polarity == .negative }
        let neutrals = parsed.filter { $0.polarity == .neutral }
        return positives + negatives + neutrals
    }

    static func abStatusPresentation(
        for agent: HarnessPlaybookAgentState,
        playbookId: String
    ) -> ABStatusPresentation {
        let abStatus = agent.abStatus ?? "untracked"
        let verdict = agent.abVerdict ?? ""
        let complianceText = complianceSummary(
            beforeRate: agent.abBeforeComplianceRate,
            afterRate: agent.abComplianceRate,
            playbookId: playbookId
        )
        let sampleProgress: String = {
            let trimmed = agent.abSampleProgress?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            return trimmed.isEmpty ? "0/5" : trimmed
        }()

        if abStatus == "insufficient_samples" || verdict == "insufficient_samples" || abStatus == "pending_samples" || verdict == "pending_samples" {
            let insufficientMessage: String
            switch playbookId {
            case "small-task-fast-path":
                insufficientMessage = "观察中 · 已完成 \(sampleProgress) 个小改动（1~2 文件），满 5 个后对比效果"
            case "disjoint-parallel-subagents":
                insufficientMessage = "观察中 · 已完成 \(sampleProgress) 个可并行任务，满 5 个后对比效果"
            default:
                insufficientMessage = "观察中 · 已完成 \(sampleProgress) 个多文件任务（≥3 文件），满 5 个后对比效果"
            }
            return ABStatusPresentation(
                message: insufficientMessage,
                metrics: [],
                isNegativeVerdict: false,
                barColor: Color.white.opacity(0.24),
                textColor: Color.white.opacity(0.66),
                showPromoteButton: false,
                showRollbackButton: false,
                rollbackButtonTitle: ""
            )
        }

        if verdict == "low_compliance" || abStatus == "low_compliance" {
            let isPinned = agent.rulePinnedToTop == true
            return ABStatusPresentation(
                message: isPinned
                    ? "规则已置顶但模型仍很少照做 · \(complianceText)"
                    : "模型很少照做 · \(complianceText)",
                metrics: [],
                isNegativeVerdict: false,
                barColor: PulsePalette.amber,
                textColor: PulsePalette.warn.opacity(0.95),
                showPromoteButton: !isPinned,
                showRollbackButton: true,
                rollbackButtonTitle: isPinned ? "一键关闭" : "关闭"
            )
        }

        if abStatus == "no_baseline" || verdict == "no_baseline" {
            return ABStatusPresentation(
                message: "已启用 · \(complianceText)（暂无开启前对比数据）",
                metrics: [],
                isNegativeVerdict: false,
                barColor: Color.white.opacity(0.32),
                textColor: VigilSettingsTheme.bodyEmphasis,
                showPromoteButton: false,
                showRollbackButton: false,
                rollbackButtonTitle: ""
            )
        }

        let metrics = parseEvidenceMetrics(from: agent.abEvidenceSummary)

        switch verdict {
        case "effective":
            return ABStatusPresentation(
                message: metrics.isEmpty
                    ? "实测有效 · \(complianceText)，返工与纠偏下降"
                    : "实测有效 · \(complianceText)",
                metrics: metrics,
                isNegativeVerdict: false,
                barColor: PulsePalette.emerald,
                textColor: PulsePalette.emerald.opacity(0.95),
                showPromoteButton: false,
                showRollbackButton: false,
                rollbackButtonTitle: ""
            )

        case "tighten_small_task_floor":
            return ABStatusPresentation(
                message: "小活耗时偏高 · 建议配套开启「小活直改防过度仪式感」",
                metrics: metrics,
                isNegativeVerdict: false,
                barColor: PulsePalette.amber,
                textColor: PulsePalette.warn.opacity(0.95),
                showPromoteButton: false,
                showRollbackButton: false,
                rollbackButtonTitle: ""
            )

        case "rollback_recommended":
            return ABStatusPresentation(
                message: metrics.isEmpty
                    ? "效果变差 · \(complianceText)，返工或耗时上升，建议撤回"
                    : "效果变差 · \(complianceText)，建议撤回",
                metrics: metrics,
                isNegativeVerdict: true,
                barColor: PulsePalette.coral,
                textColor: PulsePalette.coral.opacity(0.95),
                showPromoteButton: false,
                showRollbackButton: true,
                rollbackButtonTitle: "一键撤回"
            )

        default:
            return ABStatusPresentation(
                message: metrics.isEmpty
                    ? "效果持平 · \(complianceText)，继续观察"
                    : "效果持平 · \(complianceText)",
                metrics: metrics,
                isNegativeVerdict: false,
                barColor: Color.white.opacity(0.28),
                textColor: VigilSettingsTheme.bodyEmphasis,
                showPromoteButton: false,
                showRollbackButton: false,
                rollbackButtonTitle: ""
            )
        }
    }

    // MARK: - 层 4：写入规则明文预览

    private func playbookRulePreview(_ item: HarnessPlaybookItem) -> some View {
        let selectedSourceId = selectedPreviewAgentByPlaybook[item.id] ?? item.agents.first?.sourceId ?? ""
        let activeAgent = item.agents.first(where: { $0.sourceId == selectedSourceId }) ?? item.agents.first

        return VStack(alignment: .leading, spacing: 8) {
            Rectangle()
                .fill(VigilSettingsTheme.rowDivider)
                .frame(height: 1)

            HStack(spacing: 6) {
                ForEach(item.agents) { agent in
                    VigilFilterPill(
                        title: displayAgentName(for: agent.sourceId),
                        isSelected: agent.sourceId == activeAgent?.sourceId
                    ) {
                        selectedPreviewAgentByPlaybook[item.id] = agent.sourceId
                    }
                }
                Spacer(minLength: 0)
            }

            if let agent = activeAgent {
                HStack(spacing: 6) {
                    Text("写入路径")
                        .font(VigilSettingsTypography.captionMedium)
                        .foregroundStyle(VigilSettingsTheme.metaText)
                    Text(agent.targetPath.isEmpty ? "未配置" : agent.targetPath)
                        .font(VigilSettingsTypography.code)
                        .foregroundStyle(VigilSettingsTheme.bodyEmphasis)
                        .textSelection(.enabled)
                        .lineLimit(1)
                        .truncationMode(.middle)
                    Spacer(minLength: 4)
                    Text("仅管理围栏区间，卸载无痕")
                        .font(VigilSettingsTypography.caption)
                        .foregroundStyle(PulsePalette.emerald.opacity(0.82))
                }

                Text(agent.rulePreview.isEmpty ? "（当前策略暂无预览文本）" : agent.rulePreview)
                    .font(VigilSettingsTypography.code)
                    .foregroundStyle(VigilSettingsTheme.bodyEmphasis)
                    .lineSpacing(3)
                    .textSelection(.enabled)
                    .fixedSize(horizontal: false, vertical: true)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(10)
                    .background(
                        RoundedRectangle(cornerRadius: VigilSettingsRadius.control, style: .continuous)
                            .fill(VigilSettingsTheme.codeSurface)
                    )
            }
        }
        .padding(.top, 2)
    }

    // MARK: - 分组 3：完整原始统计表（默认折叠）

    private var matrixSection: some View {
        let rows = workshop?.matrix ?? []

        return VigilSettingsSection("完整原始统计表（只读核验）") {
            Button {
                showMatrix.toggle()
            } label: {
                HStack(spacing: 10) {
                    Image(systemName: "tablecells")
                        .font(VigilSettingsTypography.control)
                        .foregroundStyle(VigilSettingsTheme.metaText)
                    Text("展开查看各 Agent 按任务规模（1~2 / 3~5 / 6+ 文件）的原始统计明细")
                        .font(VigilSettingsTypography.rowTitle)
                        .foregroundStyle(VigilSettingsTheme.rowTitle)
                        .fixedSize(horizontal: false, vertical: true)
                    Spacer(minLength: 8)
                    if !rows.isEmpty {
                        Text("\(rows.count) 行")
                            .font(VigilSettingsTypography.code)
                            .monospacedDigit()
                            .foregroundStyle(VigilSettingsTheme.metaText)
                    }
                    Image(systemName: showMatrix ? "chevron.up" : "chevron.down")
                        .font(VigilSettingsTypography.captionStrong)
                        .foregroundStyle(VigilSettingsTheme.metaText)
                }
                .contentShape(Rectangle())
                .padding(.horizontal, 16)
                .padding(.vertical, 13)
            }
            .buttonStyle(.plain)
            .focusable(false)
            .focusEffectDisabled()

            if showMatrix {
                VigilSettingsDivider()

                if rows.isEmpty {
                    Text("当前尚未生成原始统计明细（需至少采集到代码修改样本）。")
                        .font(VigilSettingsTypography.body)
                        .foregroundStyle(VigilSettingsTheme.rowDescription)
                        .padding(.horizontal, 16)
                        .padding(.vertical, 13)
                } else {
                    ScrollView(.horizontal, showsIndicators: true) {
                        VStack(alignment: .leading, spacing: 0) {
                            matrixHeaderRow
                            Rectangle()
                                .fill(VigilSettingsTheme.rowDivider)
                                .frame(height: 1)

                            ForEach(Array(rows.enumerated()), id: \.element.id) { index, row in
                                if index > 0 {
                                    Rectangle()
                                        .fill(Color.white.opacity(0.04))
                                        .frame(height: 1)
                                }
                                matrixDataRow(row)
                            }
                        }
                        .padding(.horizontal, 16)
                        .padding(.vertical, 10)
                    }
                }
            }
        }
    }

    private var matrixHeaderRow: some View {
        HStack(spacing: 10) {
            matrixCell("AI 工具", width: 84, alignment: .leading, isHeader: true, tooltip: "已接入的 AI 编码工具")
            matrixCell("规模", width: 34, alignment: .center, isHeader: true, tooltip: "任务改动文件数分档：1~2 / 3~5 / 6+ 文件")
            matrixCell("样本数", width: 48, alignment: .trailing, isHeader: true, tooltip: "统计周期内纳入分析的代码修改任务总数")
            matrixCell("先规划%", width: 56, alignment: .trailing, isHeader: true, tooltip: "动手改代码前先制定计划或拆解步骤的任务占比")
            matrixCell("多任务并发%", width: 78, alignment: .trailing, isHeader: true, tooltip: "实际派发子任务或并发执行工具的任务占比")
            matrixCell("可并发%", width: 60, alignment: .trailing, isHeader: true, tooltip: "经文件读写依赖分析本可拆分并行的任务占比")
            matrixCell("并行提速", width: 60, alignment: .trailing, isHeader: true, tooltip: "串行预估耗时与实际并行耗时的中位加速比")
            matrixCell("返工占比", width: 60, alignment: .trailing, isHeader: true, tooltip: "同一文件被反复修改或回退的任务占比")
            matrixCell("人工纠偏%", width: 68, alignment: .trailing, isHeader: true, tooltip: "执行途中需要你手动打断或纠正方向的任务占比")
            matrixCell("验证通过%", width: 68, alignment: .trailing, isHeader: true, tooltip: "修改后执行构建或测试并验证通过的任务占比")
            matrixCell("单文件耗时", width: 74, alignment: .trailing, isHeader: true, tooltip: "平均每改动一个文件所需的中位耗时")
        }
        .padding(.vertical, 6)
    }

    private func matrixDataRow(_ row: HarnessCohortRow) -> some View {
        let hasSupplementalMetrics = (row.medianTokensPerFile ?? 0) > 0

        return VStack(alignment: .leading, spacing: 4) {
            HStack(spacing: 10) {
                matrixCell(displayAgentName(for: row.agent), width: 84, alignment: .leading)
                matrixCell(row.scale, width: 34, alignment: .center)
                matrixCell("\(row.sampleCount)", width: 48, alignment: .trailing)
                matrixCell(formatPct(row.planUsageRate), width: 56, alignment: .trailing)
                matrixCell(formatPct(row.subagentUsageRate), width: 78, alignment: .trailing)
                matrixCell(formatPct(row.parallelizableRate), width: 60, alignment: .trailing)
                matrixCell(row.medianSpeedup.map { String(format: "%.2fx", $0) } ?? "--", width: 60, alignment: .trailing)
                matrixCell(formatPct(row.reworkRate), width: 60, alignment: .trailing)
                matrixCell(formatPct(row.correctionRate), width: 68, alignment: .trailing)
                matrixCell(row.verifiedPassRate.map { formatPct($0) } ?? "--", width: 68, alignment: .trailing)
                matrixCell(formatDurationMs(row.medianDurationPerFileMs), width: 74, alignment: .trailing)
            }

            if hasSupplementalMetrics, let tok = row.medianTokensPerFile, tok > 0 {
                HStack(spacing: 10) {
                    Text("单文件新消耗 \(formatTokenCount(tok))")
                        .font(VigilSettingsTypography.code)
                        .monospacedDigit()
                        .foregroundStyle(VigilSettingsTheme.rowDescription)
                }
                .padding(.leading, 94)
            }
        }
        .padding(.vertical, 6)
    }

    private func matrixCell(
        _ text: String,
        width: CGFloat,
        alignment: Alignment,
        isHeader: Bool = false,
        tooltip: String? = nil
    ) -> some View {
        Text(text)
            .font(isHeader ? VigilSettingsTypography.captionStrong : VigilSettingsTypography.code)
            .monospacedDigit()
            .foregroundStyle(isHeader ? VigilSettingsTheme.metaText : VigilSettingsTheme.rowTitleMuted)
            .lineLimit(1)
            .frame(width: width, alignment: alignment)
            .help(tooltip ?? "")
    }

    // MARK: - Formatting & Toggle Helpers

    private func togglePlaybookPreview(_ playbookId: String) {
        if expandedPlaybookIds.contains(playbookId) {
            expandedPlaybookIds.remove(playbookId)
        } else {
            expandedPlaybookIds.insert(playbookId)
        }
    }

    private func toggleOptionalDetail(_ playbookId: String) {
        if expandedOptionalPlaybookIds.contains(playbookId) {
            expandedOptionalPlaybookIds.remove(playbookId)
        } else {
            expandedOptionalPlaybookIds.insert(playbookId)
        }
    }

    private struct CaseTagStyle {
        let foreground: Color
        let fill: Color
        let stroke: Color
    }

    private func caseTagStyle(for tag: String) -> CaseTagStyle {
        let problemKeywords = ["返工", "未核验", "耗时", "纠偏", "串行"]
        if problemKeywords.contains(where: { tag.contains($0) }) {
            return CaseTagStyle(
                foreground: PulsePalette.warn,
                fill: PulsePalette.warn.opacity(0.10),
                stroke: PulsePalette.warn.opacity(0.22)
            )
        }
        return CaseTagStyle(
            foreground: VigilSettingsTheme.bodyEmphasis,
            fill: Color.white.opacity(0.06),
            stroke: Color.white.opacity(0.14)
        )
    }

    private func uniqueOrderedAgentNames(from targets: [HarnessPlaybookBatchTarget]) -> [String] {
        var seen: Set<String> = []
        var names: [String] = []
        for target in targets {
            let name = displayAgentName(for: target.sourceId)
            if seen.insert(name).inserted {
                names.append(name)
            }
        }
        return names
    }

    private func togglePlaybookCases(_ playbookId: String) {
        if expandedCasesPlaybookIds.contains(playbookId) {
            expandedCasesPlaybookIds.remove(playbookId)
        } else {
            expandedCasesPlaybookIds.insert(playbookId)
        }
    }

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

    private func displayAgentName(for sourceId: String) -> String {
        Self.displayAgentName(for: sourceId)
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

    private func formattedTime(_ rawTimestamp: Double?) -> String {
        guard let rawTimestamp, rawTimestamp > 0 else { return "--:--" }
        let seconds = rawTimestamp > 1_000_000_000_000 ? rawTimestamp / 1000.0 : rawTimestamp
        let date = Date(timeIntervalSince1970: seconds)
        let formatter = DateFormatter()
        formatter.dateFormat = "HH:mm"
        return formatter.string(from: date)
    }

    private func relativeDateLabel(_ rawTimestamp: Double) -> String {
        guard rawTimestamp > 0 else { return "" }
        let seconds = rawTimestamp > 1_000_000_000_000 ? rawTimestamp / 1000.0 : rawTimestamp
        let date = Date(timeIntervalSince1970: seconds)
        let calendar = Calendar.current
        let startOfCase = calendar.startOfDay(for: date)
        let startOfToday = calendar.startOfDay(for: Date())
        let diffDays = calendar.dateComponents([.day], from: startOfCase, to: startOfToday).day ?? 0
        if diffDays <= 0 { return "今天" }
        if diffDays == 1 { return "昨天" }
        return "\(diffDays) 天前"
    }

    private func evidenceText(for item: HarnessPlaybookItem) -> String {
        let base = item.evidenceSummary.isEmpty
            ? (item.sampleProgress.map { "样本积累中 \($0)" } ?? "暂无样本统计")
            : item.evidenceSummary
        if !item.evidenceReady, let progress = item.sampleProgress, !progress.isEmpty, !base.contains(progress) {
            return "\(base)（\(progress)）"
        }
        return base
    }

    private func formatPct(_ rate: Double) -> String {
        String(format: "%.0f%%", rate * 100)
    }

    private func formatDurationMs(_ ms: Double) -> String {
        if ms <= 0 { return "--" }
        if ms < 1000 { return "<1 秒" }
        let seconds = ms / 1000.0
        if seconds < 60 { return String(format: "%.1f 秒", seconds) }
        let minutes = seconds / 60.0
        if minutes < 60 { return String(format: "%.1f 分钟", minutes) }
        let hours = minutes / 60.0
        return String(format: "%.1f 小时", hours)
    }

    private func formatTokenCount(_ tok: Double) -> String {
        tok >= 1000
            ? String(format: "%.1fk tok", tok / 1000)
            : "\(Int(tok.rounded())) tok"
    }
}
