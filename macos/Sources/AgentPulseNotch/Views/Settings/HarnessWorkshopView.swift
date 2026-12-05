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
                title: "能效工坊",
                subtitle: pageSubtitle
            )

            VigilSegmentedPicker(
                options: HarnessWorkshopSubtab.allCases,
                selection: navigation.workshopSubtab,
                titleForOption: { subtab in
                    switch subtab {
                    case .strategies:
                        return "效率策略"
                    case .costAudit:
                        return "耗能解剖"
                    case .experience:
                        return store.pendingAssetCount > 0
                            ? "经验沉淀 (\(store.pendingAssetCount))"
                            : "经验沉淀"
                    }
                },
                expands: false
            ) { subtab in
                if subtab != .strategies {
                    navigation.focusedPlaybookId = nil
                }
                navigation.workshopSubtab = subtab
            }
            .padding(.top, 14)

            switch navigation.workshopSubtab {
            case .strategies:
                analysisStatusSection

                if !abWarnings.isEmpty {
                    abWarningsSection(abWarnings)
                }

                playbooksSection

                matrixSection

            case .costAudit:
                CostAuditView(store: store, navigation: navigation)

            case .experience:
                ExperienceDistillView(store: store)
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
        "基于近期编码轨迹，打通效率策略、任务耗能归因与规则沉淀的闭环工作台。"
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
                                .font(.system(size: 13, weight: .medium))
                                .foregroundStyle(VigilSettingsTheme.rowTitle)
                        }

                    case .ready:
                        if let w = workshop {
                            readyStatusContent(for: w, recommendations: recommendations)
                        }

                    case .error:
                        VigilStatusBadge(title: "体检异常", tint: PulsePalette.amber)
                        Text(workshop?.errorMessage ?? "轨迹体检未完成，请稍后重试。")
                            .font(.system(size: 12, weight: .regular))
                            .foregroundStyle(PulsePalette.warn.opacity(0.94))
                            .lineSpacing(2)
                            .fixedSize(horizontal: false, vertical: true)

                    case .idle:
                        Text("等待后台完成首次轨迹体检，或点击右侧立即扫描近期的编码记录。")
                            .font(.system(size: 12.5, weight: .regular))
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
                                : "一键开启 \(recommendations.count) 项推荐",
                            icon: store.isBatchApplyingPlaybooks ? "hourglass" : "bolt.fill",
                            tone: .primary
                        ) {
                            store.applyHarnessPlaybooksBatch(recommendations)
                        }
                        .disabled(isAnalyzing || store.isBatchApplyingPlaybooks)
                        .opacity((isAnalyzing || store.isBatchApplyingPlaybooks) ? 0.72 : 1.0)
                    }
                }
                .layoutPriority(1)
            }
            .padding(.horizontal, 16)
            .padding(.vertical, 14)
        }
    }

    @ViewBuilder
    private func readyStatusContent(
        for w: HarnessWorkshopSnapshot,
        recommendations: [HarnessPlaybookBatchTarget]
    ) -> some View {
        if w.mutatingEpisodes == 0 {
            VigilStatusBadge(title: "样本积累中", tint: Color.white.opacity(0.56))
            Text("暂未采集到足够的代码修改记录，先正常使用 Agent 积累数据，下方基础策略仍可提前预览。")
                .font(.system(size: 12, weight: .regular))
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
                        .font(.system(size: 13.5, weight: .semibold))
                        .foregroundStyle(VigilSettingsTheme.rowTitle)

                    if (1...2).contains(uniqueAgents.count) {
                        Text("建议应用于 \(uniqueAgents.joined(separator: "、"))")
                            .font(.system(size: 11.5, weight: .medium))
                            .foregroundStyle(Color.white.opacity(0.56))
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

                    Text("当前效率策略状态良好")
                        .font(.system(size: 13.5, weight: .semibold))
                        .foregroundStyle(VigilSettingsTheme.rowTitle)

                    if enabledCount > 0 {
                        Text("已启用 \(enabledCount) 项")
                            .font(.system(size: 11.5, weight: .medium))
                            .foregroundStyle(PulsePalette.emerald.opacity(0.88))
                            .lineLimit(1)
                    }
                }
            }

            Text("上次体检 \(formattedTime(w.lastAnalyzedAt)) · 基于近 \(w.days) 天 \(w.scannedSessions) 次会话、\(w.mutatingEpisodes) 个代码修改任务")
                .font(.system(size: 11.5, weight: .regular))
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
                            .font(.system(size: 13, weight: .semibold))
                            .foregroundStyle(PulsePalette.amber)
                            .frame(width: 18, alignment: .center)
                            .padding(.top, 2)

                        VStack(alignment: .leading, spacing: 4) {
                            HStack(spacing: 6) {
                                if let agent = warning.agent, !agent.isEmpty {
                                    Text(displayAgentName(for: agent))
                                        .font(.system(size: 11.5, weight: .semibold))
                                        .foregroundStyle(PulsePalette.amber)
                                }
                                Text(warning.title)
                                    .font(.system(size: 12.5, weight: .semibold))
                                    .foregroundStyle(VigilSettingsTheme.rowTitle)
                                    .fixedSize(horizontal: false, vertical: true)
                            }

                            if !warning.summary.isEmpty {
                                Text(warning.summary)
                                    .font(.system(size: 12, weight: .regular))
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

        return Button {
            store.setHarnessPlaybook(
                sourceId: spec.sourceId,
                playbookId: spec.playbookId,
                enabled: spec.enabled
            )
        } label: {
            HStack(spacing: 5) {
                if isInFlight {
                    ProgressView()
                        .controlSize(.mini)
                } else {
                    Image(systemName: spec.icon)
                        .font(.system(size: 11, weight: .semibold))
                }
                Text(spec.title)
                    .font(.system(size: 11.5, weight: .semibold))
                    .lineLimit(1)
            }
            .foregroundStyle(spec.tint)
            .padding(.horizontal, 10)
            .padding(.vertical, 5.5)
            .background(
                Capsule(style: .continuous)
                    .fill(spec.tint.opacity(0.13))
                    .overlay(
                        Capsule(style: .continuous)
                            .stroke(spec.tint.opacity(0.36), lineWidth: 1)
                    )
            )
        }
        .buttonStyle(.plain)
        .fixedSize(horizontal: true, vertical: false)
        .disabled(isInFlight)
        .opacity(isInFlight ? 0.65 : 1.0)
        .focusable(false)
        .focusEffectDisabled()
    }

    // MARK: - 分组 2：证据驱动的策略工作台

    @ViewBuilder
    private var playbooksSection: some View {
        let playbooks = workshop?.playbooks ?? []
        let priorityItems = priorityPlaybooks
        let optionalItems = optionalPlaybooks

        if playbooks.isEmpty {
            VigilSettingsSection("效率策略") {
                VStack(alignment: .leading, spacing: 6) {
                    Text(store.isConnected ? "正在等待守护进程同步策略目录…" : "尚未连接守护进程")
                        .font(.system(size: 13, weight: .medium))
                        .foregroundStyle(VigilSettingsTheme.rowTitle)
                    Text("连接 Vigil Daemon 或点击上方「重新体检」后，将加载本地可预览、可启停的效率策略清单。")
                        .font(.system(size: 12, weight: .regular))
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
                VigilSettingsSection(priorityItems.isEmpty ? "效率策略" : "按需可选策略") {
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
                    .font(.system(size: 12, weight: .semibold))
                Text(feedback)
                    .font(.system(size: 12, weight: .medium))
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
        let otherAgents = item.agents.filter { !($0.recommended == true && !$0.enabled) }
        let trackedAgents = item.agents.filter {
            $0.enabled && ($0.abStatus ?? "untracked") != "untracked"
        }
        let painPoint = nonEmpty(item.painPointHeadline) ?? item.subtitle

        return VStack(alignment: .leading, spacing: 11) {
            // 顶部行：序号 + 策略标题 + 极简中性规则链接
            VStack(alignment: .leading, spacing: 5) {
                HStack(alignment: .center, spacing: 8) {
                    Text(String(format: "%02d", rank))
                        .font(.system(size: 10.5, weight: .semibold, design: .monospaced))
                        .foregroundStyle(Color.white.opacity(0.75))
                        .padding(.horizontal, 6)
                        .padding(.vertical, 2)
                        .background(
                            RoundedRectangle(cornerRadius: 5, style: .continuous)
                                .fill(Color.white.opacity(0.08))
                        )

                    Text(item.title)
                        .font(.system(size: 14, weight: .semibold))
                        .foregroundStyle(VigilSettingsTheme.rowTitle)
                        .fixedSize(horizontal: false, vertical: true)

                    Spacer(minLength: 8)

                    NeutralDisclosureLink(
                        title: isRuleExpanded ? "收起规则" : "查看规则",
                        isExpanded: isRuleExpanded
                    ) {
                        togglePlaybookPreview(item.id)
                    }
                }

                if !painPoint.isEmpty {
                    Text(painPoint)
                        .font(.system(size: 12.5, weight: .medium))
                        .foregroundStyle(Color.white.opacity(0.88))
                        .lineSpacing(2)
                        .fixedSize(horizontal: false, vertical: true)
                }
            }

            // 证据与真实项目案例
            evidenceAndCasesBlock(for: item)

            // 优先行动栏（视觉核心落点）
            if !recommendedAgents.isEmpty {
                VStack(alignment: .leading, spacing: 8) {
                    ForEach(recommendedAgents) { agent in
                        priorityAgentActionStrip(agent: agent, playbookId: item.id)
                    }
                }
            }

            // 其他 Agent 紧凑列表
            if !otherAgents.isEmpty {
                HStack(alignment: .top, spacing: 8) {
                    Text("其他 Agent")
                        .font(.system(size: 11, weight: .medium))
                        .foregroundStyle(Color.white.opacity(0.46))
                        .padding(.top, 7)
                        .fixedSize(horizontal: true, vertical: false)

                    LazyVGrid(
                        columns: [GridItem(.adaptive(minimum: 124, maximum: 175), spacing: 6)],
                        alignment: .leading,
                        spacing: 6
                    ) {
                        ForEach(otherAgents) { agent in
                            agentPlaybookButton(agent: agent, playbookId: item.id)
                        }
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
        .padding(.leading, 14)
        .overlay(alignment: .leading) {
            RoundedRectangle(cornerRadius: 1.5, style: .continuous)
                .fill(PulsePalette.sky.opacity(0.82))
                .frame(width: 2.5)
                .padding(.vertical, 2)
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 14)
    }

    private func priorityAgentActionStrip(agent: HarnessPlaybookAgentState, playbookId: String) -> some View {
        let key = "\(agent.sourceId):\(playbookId)"
        let isInFlight = store.inFlightPlaybookKeys.contains(key)
        let displayName = displayAgentName(for: agent.sourceId)

        return HStack(alignment: .center, spacing: 12) {
            HStack(alignment: .center, spacing: 10) {
                AgentLogoView(agentType: agent.sourceId, isProcessing: false, size: 16)

                VStack(alignment: .leading, spacing: 2) {
                    Text("建议优先开启：\(displayName)")
                        .font(.system(size: 12, weight: .semibold))
                        .foregroundStyle(Color.white.opacity(0.95))

                    if let reason = nonEmpty(agent.recommendReason) {
                        Text(reason)
                            .font(.system(size: 11.5, weight: .regular))
                            .foregroundStyle(Color.white.opacity(0.68))
                            .lineSpacing(1.5)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)

            VigilActionButton(
                title: isInFlight ? "开启中…" : "为 \(displayName) 开启",
                icon: isInFlight ? "hourglass" : "plus.circle.fill",
                tone: .primary
            ) {
                store.setHarnessPlaybook(
                    sourceId: agent.sourceId,
                    playbookId: playbookId,
                    enabled: true
                )
            }
            .disabled(isInFlight || store.isBatchApplyingPlaybooks)
            .opacity((isInFlight || store.isBatchApplyingPlaybooks) ? 0.65 : 1.0)
            .layoutPriority(1)
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 9)
        .background(
            RoundedRectangle(cornerRadius: 9, style: .continuous)
                .fill(PulsePalette.sky.opacity(0.07))
                .overlay(
                    RoundedRectangle(cornerRadius: 9, style: .continuous)
                        .stroke(PulsePalette.sky.opacity(0.22), lineWidth: 1)
                )
        )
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
                    .font(.system(size: 13.5, weight: .semibold))
                    .foregroundStyle(VigilSettingsTheme.rowTitle)
                    .fixedSize(horizontal: false, vertical: true)

                if hasAnyEnabled {
                    VigilStatusBadge(title: "已启用", tint: PulsePalette.emerald)
                } else {
                    Text("按需")
                        .font(.system(size: 10.5, weight: .medium))
                        .foregroundStyle(Color.white.opacity(0.48))
                        .padding(.horizontal, 6)
                        .padding(.vertical, 2)
                        .background(
                            Capsule(style: .continuous)
                                .fill(Color.white.opacity(0.06))
                        )
                }

                Spacer(minLength: 8)

                NeutralDisclosureLink(
                    title: isDetailExpanded ? "收起详情" : "依据与规则",
                    isExpanded: isDetailExpanded
                ) {
                    toggleOptionalDetail(item.id)
                }
            }

            if !painPoint.isEmpty {
                Text(painPoint)
                    .font(.system(size: 12, weight: .regular))
                    .foregroundStyle(Color.white.opacity(0.72))
                    .lineSpacing(2)
                    .fixedSize(horizontal: false, vertical: true)
            }

            if !item.agents.isEmpty {
                LazyVGrid(
                    columns: [GridItem(.adaptive(minimum: 132, maximum: 185), spacing: 8)],
                    alignment: .leading,
                    spacing: 8
                ) {
                    ForEach(item.agents) { agent in
                        agentPlaybookButton(agent: agent, playbookId: item.id)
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
                    .font(.system(size: 11, weight: .semibold))
                    .foregroundStyle(Color.white.opacity(0.52))

                Text(causalText)
                    .font(.system(size: 12, weight: .regular))
                    .foregroundStyle(Color.white.opacity(0.78))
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
                        Button {
                            togglePlaybookCases(item.id)
                        } label: {
                            HStack(spacing: 4) {
                                Text(isCasesExpanded ? "收起案例" : "查看其余 \(cases.count - 1) 个案例")
                                    .font(.system(size: 11, weight: .medium))
                                Image(systemName: isCasesExpanded ? "chevron.up" : "chevron.down")
                                    .font(.system(size: 9.5, weight: .semibold))
                            }
                            .foregroundStyle(Color.white.opacity(0.58))
                            .padding(.vertical, 2)
                        }
                        .buttonStyle(.plain)
                        .focusable(false)
                        .focusEffectDisabled()
                    }
                }
            }
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 10)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(
            RoundedRectangle(cornerRadius: 8, style: .continuous)
                .fill(Color.white.opacity(0.032))
        )
    }

    private func caseItemRow(_ c: HarnessPlaybookCase) -> some View {
        VStack(alignment: .leading, spacing: 5) {
            HStack(alignment: .center, spacing: 6) {
                Circle()
                    .fill(AgentBrand(agentType: c.agent).accentColor.opacity(0.88))
                    .frame(width: 5, height: 5)

                Text(c.projectName.isEmpty ? "本地项目" : c.projectName)
                    .font(.system(size: 11.5, weight: .semibold))
                    .foregroundStyle(Color.white.opacity(0.90))
                    .lineLimit(1)

                let dateLabel = relativeDateLabel(c.occurredAt)
                if !dateLabel.isEmpty {
                    Text(dateLabel)
                        .font(.system(size: 11, weight: .regular))
                        .foregroundStyle(Color.white.opacity(0.48))
                        .lineLimit(1)
                }

                Spacer(minLength: 6)

                if let saved = nonEmpty(c.estimatedSavedLabel) {
                    HStack(spacing: 4) {
                        Image(systemName: "clock.arrow.2.circlepath")
                            .font(.system(size: 9.5, weight: .semibold))
                        Text(saved)
                            .font(.system(size: 10.5, weight: .medium))
                    }
                    .foregroundStyle(PulsePalette.emerald)
                    .padding(.horizontal, 7)
                    .padding(.vertical, 2)
                    .background(
                        Capsule(style: .continuous)
                            .fill(PulsePalette.emerald.opacity(0.11))
                            .overlay(
                                Capsule(style: .continuous)
                                    .stroke(PulsePalette.emerald.opacity(0.24), lineWidth: 1)
                            )
                    )
                    .lineLimit(1)
                    .fixedSize(horizontal: true, vertical: false)
                }

                if let tag = c.highlightTag, !tag.isEmpty {
                    let style = caseTagStyle(for: tag)
                    Text(tag)
                        .font(.system(size: 10.5, weight: .medium))
                        .foregroundStyle(style.foreground)
                        .padding(.horizontal, 7)
                        .padding(.vertical, 2)
                        .background(
                            Capsule(style: .continuous)
                                .fill(style.fill)
                                .overlay(
                                    Capsule(style: .continuous)
                                        .stroke(style.stroke, lineWidth: 1)
                                )
                        )
                        .lineLimit(1)
                }
            }

            if !c.summary.isEmpty {
                Text(c.summary)
                    .font(.system(size: 11.5, weight: .regular))
                    .foregroundStyle(Color.white.opacity(0.72))
                    .lineSpacing(2)
                    .fixedSize(horizontal: false, vertical: true)
            }

            if let groups = c.fileGroups, !groups.isEmpty {
                HStack(alignment: .center, spacing: 6) {
                    Text("彼此无读写交叉")
                        .font(.system(size: 10.5, weight: .medium))
                        .foregroundStyle(Color.white.opacity(0.52))
                        .fixedSize(horizontal: true, vertical: false)

                    ScrollView(.horizontal, showsIndicators: false) {
                        HStack(spacing: 6) {
                            ForEach(Array(groups.enumerated()), id: \.offset) { _, group in
                                Text(group.joined(separator: ", "))
                                    .font(.system(size: 10.5, weight: .regular, design: .monospaced))
                                    .foregroundStyle(Color.white.opacity(0.84))
                                    .padding(.horizontal, 7)
                                    .padding(.vertical, 3)
                                    .background(
                                        RoundedRectangle(cornerRadius: 5, style: .continuous)
                                            .fill(Color.white.opacity(0.05))
                                            .overlay(
                                                RoundedRectangle(cornerRadius: 5, style: .continuous)
                                                    .stroke(Color.white.opacity(0.12), lineWidth: 1)
                                            )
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

        let fillColor: Color = agent.enabled
            ? PulsePalette.emerald.opacity(0.13)
            : Color.white.opacity(0.05)
        let strokeColor: Color = agent.enabled
            ? PulsePalette.emerald.opacity(0.36)
            : Color.white.opacity(0.10)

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
                    .font(.system(size: 12, weight: .semibold))
                    .foregroundStyle(
                        agent.enabled
                            ? Color.white.opacity(0.95)
                            : Color.white.opacity(0.76)
                    )
                    .lineLimit(1)
                    .minimumScaleFactor(0.88)

                Spacer(minLength: 2)

                if isInFlight {
                    ProgressView()
                        .controlSize(.mini)
                } else if agent.enabled {
                    Image(systemName: "checkmark.circle.fill")
                        .font(.system(size: 12.5, weight: .semibold))
                        .foregroundStyle(PulsePalette.emerald)
                } else {
                    Image(systemName: "plus.circle")
                        .font(.system(size: 12.5, weight: .semibold))
                        .foregroundStyle(Color.white.opacity(0.48))
                }
            }
            .padding(.horizontal, 9)
            .padding(.vertical, 7)
            .background(
                Capsule(style: .continuous)
                    .fill(fillColor)
                    .overlay(
                        Capsule(style: .continuous)
                            .stroke(strokeColor, lineWidth: 1)
                    )
            )
        }
        .buttonStyle(.plain)
        .disabled(isInFlight || store.isBatchApplyingPlaybooks)
        .opacity((isInFlight || store.isBatchApplyingPlaybooks) ? 0.65 : 1.0)
        .focusable(false)
        .focusEffectDisabled()
        .accessibilityLabel("\(displayName) \(agent.enabled ? "已开启" : "未开启")")
    }

    private func abStatusRow(agent: HarnessPlaybookAgentState, playbookId: String) -> some View {
        let displayName = displayAgentName(for: agent.sourceId)
        let presentation = abStatusPresentation(for: agent)
        let key = "\(agent.sourceId):\(playbookId)"
        let isInFlight = store.inFlightPlaybookKeys.contains(key)

        return HStack(alignment: .center, spacing: 8) {
            Rectangle()
                .fill(presentation.barColor)
                .frame(width: 2)
                .padding(.vertical, 2)

            HStack(spacing: 6) {
                Text(displayName)
                    .font(.system(size: 11.5, weight: .semibold))
                    .foregroundStyle(Color.white.opacity(0.88))
                    .fixedSize(horizontal: true, vertical: false)

                Text(presentation.message)
                    .font(.system(size: 11.5, weight: .regular))
                    .foregroundStyle(presentation.textColor)
                    .lineSpacing(1.5)
                    .fixedSize(horizontal: false, vertical: true)
            }
            .frame(maxWidth: .infinity, alignment: .leading)

            if presentation.showRollbackButton {
                VigilActionButton(
                    title: isInFlight ? "撤回中…" : "一键撤回",
                    icon: "arrow.uturn.backward",
                    tone: .destructive
                ) {
                    store.setHarnessPlaybook(
                        sourceId: agent.sourceId,
                        playbookId: playbookId,
                        enabled: false
                    )
                }
                .disabled(isInFlight)
                .opacity(isInFlight ? 0.65 : 1.0)
            }
        }
        .padding(.leading, 4)
        .padding(.vertical, 2)
    }

    private struct ABStatusPresentation {
        let message: String
        let barColor: Color
        let textColor: Color
        let showRollbackButton: Bool
    }

    private func abStatusPresentation(for agent: HarnessPlaybookAgentState) -> ABStatusPresentation {
        let abStatus = agent.abStatus ?? "untracked"
        let verdict = agent.abVerdict ?? ""
        let pct = agent.abComplianceRate.map { "\(Int(($0 * 100).rounded()))%" } ?? "--"
        let sampleProgress = nonEmpty(agent.abSampleProgress) ?? "0/5"

        if abStatus == "insufficient_samples" || verdict == "insufficient_samples" {
            return ABStatusPresentation(
                message: "观察中 · 已完成 \(sampleProgress) 个中大型任务，满 5 个后自动评估效果",
                barColor: Color.white.opacity(0.24),
                textColor: Color.white.opacity(0.66),
                showRollbackButton: false
            )
        }

        if verdict == "low_compliance" {
            return ABStatusPresentation(
                message: "模型很少遵守（\(pct)）· 建议调整规则位置",
                barColor: PulsePalette.amber,
                textColor: PulsePalette.warn.opacity(0.95),
                showRollbackButton: false
            )
        }

        if abStatus == "no_baseline" || verdict == "no_baseline" {
            return ABStatusPresentation(
                message: "已启用 · 遵循率 \(pct)（暂无开启前对照数据）",
                barColor: Color.white.opacity(0.32),
                textColor: Color.white.opacity(0.74),
                showRollbackButton: false
            )
        }

        switch verdict {
        case "effective":
            return ABStatusPresentation(
                message: "实测有效 · 模型遵循率 \(pct)，返工与纠偏下降",
                barColor: PulsePalette.emerald,
                textColor: PulsePalette.emerald.opacity(0.95),
                showRollbackButton: false
            )

        case "tighten_small_task_floor":
            return ABStatusPresentation(
                message: "小活耗时偏高 · 建议配套开启「小活直改防过度仪式感」",
                barColor: PulsePalette.amber,
                textColor: PulsePalette.warn.opacity(0.95),
                showRollbackButton: false
            )

        case "rollback_recommended":
            return ABStatusPresentation(
                message: "开启后返工或耗时上升 · 建议撤回",
                barColor: PulsePalette.coral,
                textColor: PulsePalette.coral.opacity(0.95),
                showRollbackButton: true
            )

        default:
            return ABStatusPresentation(
                message: "已启用 · 遵循率 \(pct)，效果平稳，继续观察",
                barColor: Color.white.opacity(0.28),
                textColor: Color.white.opacity(0.76),
                showRollbackButton: false
            )
        }
    }

    // MARK: - 层 4：写入规则明文预览

    private func previewAgentTabButton(sourceId: String, playbookId: String, isSelected: Bool) -> some View {
        let textColor = isSelected ? Color.white.opacity(0.95) : Color.white.opacity(0.60)
        let fillColor = isSelected ? Color.white.opacity(0.11) : Color.white.opacity(0.03)
        let strokeColor = isSelected ? Color.white.opacity(0.18) : Color.white.opacity(0.07)

        return Button {
            selectedPreviewAgentByPlaybook[playbookId] = sourceId
        } label: {
            Text(displayAgentName(for: sourceId))
                .font(.system(size: 11.5, weight: isSelected ? .semibold : .medium))
                .foregroundStyle(textColor)
                .padding(.horizontal, 9)
                .padding(.vertical, 4)
                .background(
                    Capsule(style: .continuous)
                        .fill(fillColor)
                        .overlay(
                            Capsule(style: .continuous)
                                .stroke(strokeColor, lineWidth: 1)
                        )
                )
        }
        .buttonStyle(.plain)
        .focusable(false)
        .focusEffectDisabled()
    }

    private func playbookRulePreview(_ item: HarnessPlaybookItem) -> some View {
        let selectedSourceId = selectedPreviewAgentByPlaybook[item.id] ?? item.agents.first?.sourceId ?? ""
        let activeAgent = item.agents.first(where: { $0.sourceId == selectedSourceId }) ?? item.agents.first

        return VStack(alignment: .leading, spacing: 8) {
            Rectangle()
                .fill(VigilSettingsTheme.rowDivider)
                .frame(height: 1)

            HStack(spacing: 6) {
                ForEach(item.agents) { agent in
                    previewAgentTabButton(
                        sourceId: agent.sourceId,
                        playbookId: item.id,
                        isSelected: agent.sourceId == activeAgent?.sourceId
                    )
                }
                Spacer(minLength: 0)
            }

            if let agent = activeAgent {
                HStack(spacing: 6) {
                    Text("写入路径")
                        .font(.system(size: 11, weight: .medium))
                        .foregroundStyle(Color.white.opacity(0.48))
                    Text(agent.targetPath.isEmpty ? "未配置" : agent.targetPath)
                        .font(.system(size: 11, weight: .regular, design: .monospaced))
                        .foregroundStyle(Color.white.opacity(0.82))
                        .textSelection(.enabled)
                        .lineLimit(1)
                        .truncationMode(.middle)
                    Spacer(minLength: 4)
                    Text("仅管理围栏区间，卸载无痕")
                        .font(.system(size: 10.5, weight: .regular))
                        .foregroundStyle(PulsePalette.emerald.opacity(0.82))
                }

                Text(agent.rulePreview.isEmpty ? "（当前策略暂无预览文本）" : agent.rulePreview)
                    .font(.system(size: 11.5, weight: .regular, design: .monospaced))
                    .foregroundStyle(Color.white.opacity(0.84))
                    .lineSpacing(3)
                    .textSelection(.enabled)
                    .fixedSize(horizontal: false, vertical: true)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(10)
                    .background(
                        RoundedRectangle(cornerRadius: 8, style: .continuous)
                            .fill(Color.black.opacity(0.30))
                            .overlay(
                                RoundedRectangle(cornerRadius: 8, style: .continuous)
                                    .stroke(Color.white.opacity(0.08), lineWidth: 1)
                            )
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
                        .font(.system(size: 12.5, weight: .medium))
                        .foregroundStyle(Color.white.opacity(0.56))
                    Text("展开查看各 Agent 按任务规模（1~2 / 3~5 / 6+ 文件）的原始统计明细")
                        .font(.system(size: 12.5, weight: .medium))
                        .foregroundStyle(VigilSettingsTheme.rowTitle)
                        .fixedSize(horizontal: false, vertical: true)
                    Spacer(minLength: 8)
                    if !rows.isEmpty {
                        Text("\(rows.count) 行")
                            .font(.system(size: 11, weight: .regular, design: .monospaced))
                            .foregroundStyle(Color.white.opacity(0.46))
                    }
                    Image(systemName: showMatrix ? "chevron.up" : "chevron.down")
                        .font(.system(size: 11, weight: .semibold))
                        .foregroundStyle(Color.white.opacity(0.56))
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
                        .font(.system(size: 12, weight: .regular))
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
            matrixCell("Agent", width: 84, alignment: .leading, isHeader: true)
            matrixCell("规模", width: 34, alignment: .center, isHeader: true)
            matrixCell("N", width: 34, alignment: .trailing, isHeader: true)
            matrixCell("Plan%", width: 52, alignment: .trailing, isHeader: true)
            matrixCell("并行%", width: 52, alignment: .trailing, isHeader: true)
            matrixCell("可并行%", width: 58, alignment: .trailing, isHeader: true)
            matrixCell("加速比", width: 52, alignment: .trailing, isHeader: true)
            matrixCell("返工率", width: 52, alignment: .trailing, isHeader: true)
            matrixCell("纠偏率", width: 52, alignment: .trailing, isHeader: true)
            matrixCell("单文件耗时", width: 72, alignment: .trailing, isHeader: true)
        }
        .padding(.vertical, 6)
    }

    private func matrixDataRow(_ row: HarnessCohortRow) -> some View {
        let hasSupplementalMetrics = row.verifiedPassRate != nil || (row.medianTokensPerFile ?? 0) > 0

        return VStack(alignment: .leading, spacing: 4) {
            HStack(spacing: 10) {
                matrixCell(displayAgentName(for: row.agent), width: 84, alignment: .leading)
                matrixCell(row.scale, width: 34, alignment: .center)
                matrixCell("\(row.sampleCount)", width: 34, alignment: .trailing)
                matrixCell(formatPct(row.planUsageRate), width: 52, alignment: .trailing)
                matrixCell(formatPct(row.subagentUsageRate), width: 52, alignment: .trailing)
                matrixCell(formatPct(row.parallelizableRate), width: 58, alignment: .trailing)
                matrixCell(row.medianSpeedup.map { String(format: "%.2fx", $0) } ?? "--", width: 52, alignment: .trailing)
                matrixCell(formatPct(row.reworkRate), width: 52, alignment: .trailing)
                matrixCell(formatPct(row.correctionRate), width: 52, alignment: .trailing)
                matrixCell(formatDurationMs(row.medianDurationPerFileMs), width: 72, alignment: .trailing)
            }

            if hasSupplementalMetrics {
                HStack(spacing: 10) {
                    if let passRate = row.verifiedPassRate {
                        Text("验真 \(Int((passRate * 100).rounded()))%")
                            .font(.system(size: 10.5, weight: .medium, design: .monospaced))
                            .foregroundStyle(PulsePalette.emerald.opacity(0.88))
                    }

                    if let tok = row.medianTokensPerFile, tok > 0 {
                        Text("单文件 \(formatTokenCount(tok))")
                            .font(.system(size: 10.5, weight: .regular, design: .monospaced))
                            .foregroundStyle(Color.white.opacity(0.60))
                    }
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
        isHeader: Bool = false
    ) -> some View {
        Text(text)
            .font(.system(size: isHeader ? 11 : 11.5, weight: isHeader ? .semibold : .regular, design: .monospaced))
            .foregroundStyle(isHeader ? Color.white.opacity(0.56) : Color.white.opacity(0.84))
            .lineLimit(1)
            .frame(width: width, alignment: alignment)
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
            foreground: Color.white.opacity(0.76),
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

private struct NeutralDisclosureLink: View {
    let title: String
    let isExpanded: Bool
    let action: () -> Void

    @State private var isHovered = false

    var body: some View {
        Button(action: action) {
            HStack(spacing: 4) {
                Text(title)
                    .font(.system(size: 11.5, weight: .medium))
                Image(systemName: isExpanded ? "chevron.up" : "chevron.down")
                    .font(.system(size: 9.5, weight: .semibold))
            }
            .foregroundStyle(Color.white.opacity(isHovered ? 0.85 : 0.50))
            .padding(.vertical, 2)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .focusable(false)
        .focusEffectDisabled()
        .onHover { hovering in
            isHovered = hovering
        }
        .animation(.easeOut(duration: 0.14), value: isHovered)
    }
}
