import SwiftUI

// ============================================================================
// CostAuditView — 能效工坊「耗能解剖」工作台
//
// 设计与渲染红线：
// 1. 全文件严禁使用 `.blur(...)` 与 `.compositingGroup()`；
// 2. 无英文 eyebrow/kicker 标签，无渐变文字，无 emoji 图标，无多层嵌套大卡片；
// 3. 严格四色语义：主蓝用于主 CTA/选中态，翡翠绿用于健康/省耗/通过，琥珀金用于浪费/警醒，中性灰用于次级操作；
// 4. 所有动效响应 `@Environment(\.accessibilityReduceMotion)`，所有交互控件禁用默认焦点环。
// ============================================================================

private enum CostAuditSortMode: String, CaseIterable, Hashable {
    case wasteFirst
    case burnFirst

    var title: String {
        switch self {
        case .wasteFirst: return "按浪费优先"
        case .burnFirst: return "按总消耗优先"
        }
    }
}

private struct ActiveInsightFilter: Equatable {
    let kind: String
    let label: String
    let sampleTaskIds: Set<String>
}

private struct ResolvedPanoramaMetrics {
    let burnInput: Int
    let burnOutput: Int
    let cacheRead: Int
    let cacheWrite: Int
    let wastedBurn: Int
    let wasteRatio: Double
    let affectedTaskCount: Int
    let subagentCallCount: Int
    let subagentBurnTokens: Int
    let costUsd: Double?
}

struct CostAuditView: View {
    let store: PulseStore
    let navigation: SettingsNavigationModel
    var showPageHeader: Bool = false

    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @AppStorage(VigilPreferenceKeys.labsEnabled) private var labsEnabled: Bool = false
    @State private var selectedDays: Int = 7
    @State private var selectedAgentFilter: String? = nil
    @State private var sortMode: CostAuditSortMode = .wasteFirst
    @State private var activeInsightFilter: ActiveInsightFilter? = nil
    @State private var expandedTaskIds: Set<String> = []

    private static let dayOptions: [Int] = [7, 14, 30]

    private var snapshot: CostAuditSnapshot? {
        store.costAudit
    }

    private var isAnalyzing: Bool {
        snapshot?.status == .analyzing
    }

    private var allTasks: [TaskCostUnit] {
        snapshot?.topTasks ?? []
    }

    private var agentFilteredTasks: [TaskCostUnit] {
        guard let selectedAgentFilter else { return allTasks }
        return allTasks.filter { $0.agent == selectedAgentFilter }
    }

    private var displayedTasks: [TaskCostUnit] {
        filteredAndSortedTasks(filter: activeInsightFilter)
    }

    private func filteredAndSortedTasks(filter: ActiveInsightFilter?) -> [TaskCostUnit] {
        var list = agentFilteredTasks
        if let filter {
            list = list.filter { task in
                if !filter.sampleTaskIds.isEmpty && filter.sampleTaskIds.contains(task.taskId) {
                    return true
                }
                return task.findings.contains { $0.kind == filter.kind }
            }
        }
        return list.sorted { lhs, rhs in
            switch sortMode {
            case .wasteFirst:
                if lhs.estimatedWastedBurnTokens != rhs.estimatedWastedBurnTokens {
                    return lhs.estimatedWastedBurnTokens > rhs.estimatedWastedBurnTokens
                }
                return (lhs.totalBurnInput + lhs.totalBurnOutput) > (rhs.totalBurnInput + rhs.totalBurnOutput)
            case .burnFirst:
                let lhsBurn = lhs.totalBurnInput + lhs.totalBurnOutput
                let rhsBurn = rhs.totalBurnInput + rhs.totalBurnOutput
                if lhsBurn != rhsBurn {
                    return lhsBurn > rhsBurn
                }
                return lhs.estimatedWastedBurnTokens > rhs.estimatedWastedBurnTokens
            }
        }
    }

    private var panoramaMetrics: ResolvedPanoramaMetrics {
        guard let snap = snapshot else {
            return ResolvedPanoramaMetrics(
                burnInput: 0,
                burnOutput: 0,
                cacheRead: 0,
                cacheWrite: 0,
                wastedBurn: 0,
                wasteRatio: 0,
                affectedTaskCount: 0,
                subagentCallCount: 0,
                subagentBurnTokens: 0,
                costUsd: nil
            )
        }

        if let selectedAgentFilter,
           let row = snap.byAgent.first(where: { $0.agent == selectedAgentFilter }) {
            let tasksForAgent = agentFilteredTasks
            let totalBurn = row.burnInput + row.burnOutput
            let wasteRatio = totalBurn > 0
                ? Double(row.estimatedWastedBurnTokens) / Double(totalBurn)
                : 0
            let affectedCount = tasksForAgent.filter {
                $0.estimatedWastedBurnTokens > 0 || !$0.findings.isEmpty
            }.count
            let subagentBurn = tasksForAgent.reduce(0) { $0 + $1.subagentBurnTokens }
            let costs = tasksForAgent.compactMap(\.costUsd)
            let costUsd: Double? = costs.isEmpty ? nil : costs.reduce(0, +)
            return ResolvedPanoramaMetrics(
                burnInput: row.burnInput,
                burnOutput: row.burnOutput,
                cacheRead: row.cacheRead,
                cacheWrite: row.cacheWrite,
                wastedBurn: row.estimatedWastedBurnTokens,
                wasteRatio: wasteRatio,
                affectedTaskCount: affectedCount > 0 ? affectedCount : row.taskCount,
                subagentCallCount: row.subagentCallCount,
                subagentBurnTokens: subagentBurn,
                costUsd: costUsd
            )
        }

        let affectedCount = allTasks.filter {
            $0.estimatedWastedBurnTokens > 0 || !$0.findings.isEmpty
        }.count
        return ResolvedPanoramaMetrics(
            burnInput: snap.totals.burnInput,
            burnOutput: snap.totals.burnOutput,
            cacheRead: snap.totals.cacheRead,
            cacheWrite: snap.totals.cacheWrite,
            wastedBurn: snap.totals.estimatedWastedBurnTokens,
            wasteRatio: snap.totals.wasteRatio,
            affectedTaskCount: affectedCount > 0 ? affectedCount : snap.totals.taskCount,
            subagentCallCount: snap.totals.subagentCallCount,
            subagentBurnTokens: snap.totals.subagentBurnTokens,
            costUsd: snap.totals.costUsd
        )
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            if showPageHeader {
                SettingsPageHeader(
                    title: "耗能透视",
                    subtitle: "跨 Agent 真实未缓存 Token 消耗、缓存失效与空转浪费透视，0-Token 本地计算。"
                )
            }
            controlsSection
            panoramaSection
            behaviorInsightsSection
            tasksSection
                .id("costAuditTasksAnchor")
        }
        .onAppear {
            if store.isConnected && (store.costAudit == nil || store.costAudit?.status == .idle) {
                store.refreshCostAudit(days: selectedDays, sync: false)
            }
        }
        .onChange(of: snapshot?.byAgent) { _, newRows in
            if let filter = selectedAgentFilter,
               !(newRows ?? []).contains(where: { $0.agent == filter }) {
                selectedAgentFilter = nil
            }
        }
    }

    // MARK: - 分组 1：顶部控制条

    private var controlsSection: some View {
        let agents = snapshot?.byAgent ?? []

        return VigilSettingsSection("耗能范围与体检", isFirst: true) {
            VStack(alignment: .leading, spacing: 10) {
                HStack(alignment: .center, spacing: 12) {
                    VigilSegmentedPicker(
                        options: Self.dayOptions,
                        selection: selectedDays,
                        titleForOption: { "\($0) 天" },
                        expands: false
                    ) { days in
                        guard selectedDays != days else { return }
                        selectedDays = days
                        store.refreshCostAudit(days: days, sync: false)
                    }

                    Spacer(minLength: 8)

                    if isAnalyzing {
                        HStack(spacing: 6) {
                            ProgressView()
                                .controlSize(.small)
                            Text("正在归因扫描…")
                                .font(.system(size: 11.5, weight: .medium))
                                .foregroundStyle(VigilSettingsTheme.rowDescription)
                        }
                    } else if let updatedAt = snapshot?.updatedAt, updatedAt > 0 {
                        Text("更新于 \(formattedTime(updatedAt))")
                            .font(.system(size: 11, weight: .regular))
                            .foregroundStyle(Color.white.opacity(0.45))
                    }

                    VigilActionButton(
                        title: isAnalyzing ? "分析中…" : "刷新数据",
                        icon: isAnalyzing ? "hourglass" : "arrow.clockwise",
                        tone: .neutral
                    ) {
                        store.refreshCostAudit(days: selectedDays, sync: true)
                    }
                    .disabled(isAnalyzing)
                    .opacity(isAnalyzing ? 0.65 : 1.0)
                }

                if !agents.isEmpty {
                    ScrollView(.horizontal, showsIndicators: false) {
                        HStack(spacing: 6) {
                            agentFilterChip(
                                title: "全部",
                                accentColor: PulsePalette.sky,
                                isSelected: selectedAgentFilter == nil
                            ) {
                                selectedAgentFilter = nil
                            }

                            ForEach(agents) { row in
                                agentFilterChip(
                                    title: Self.agentDisplayName(for: row.agent),
                                    accentColor: AgentBrand(agentType: row.agent).accentColor,
                                    isSelected: selectedAgentFilter == row.agent
                                ) {
                                    selectedAgentFilter = (selectedAgentFilter == row.agent) ? nil : row.agent
                                }
                            }
                        }
                    }
                }

                if snapshot?.status == .error {
                    HStack(spacing: 8) {
                        Image(systemName: "exclamationmark.triangle.fill")
                            .font(.system(size: 12, weight: .semibold))
                            .foregroundStyle(PulsePalette.amber)
                        Text(snapshot?.errorMessage ?? "耗能解剖扫描未完成，请稍后重试。")
                            .font(.system(size: 12, weight: .regular))
                            .foregroundStyle(PulsePalette.amber.opacity(0.95))
                            .fixedSize(horizontal: false, vertical: true)
                    }
                    .padding(.top, 2)
                }
            }
            .padding(.horizontal, 16)
            .padding(.vertical, 13)
        }
    }

    private func agentFilterChip(
        title: String,
        accentColor: Color,
        isSelected: Bool,
        action: @escaping () -> Void
    ) -> some View {
        Button(action: action) {
            HStack(spacing: 5) {
                Circle()
                    .fill(isSelected ? PulsePalette.sky : accentColor.opacity(0.85))
                    .frame(width: 6, height: 6)
                Text(title)
                    .font(.system(size: 11.5, weight: isSelected ? .semibold : .medium))
                    .foregroundStyle(
                        isSelected ? Color.white.opacity(0.96) : Color.white.opacity(0.70)
                    )
                    .lineLimit(1)
            }
            .padding(.horizontal, 10)
            .padding(.vertical, 4.5)
            .background(
                Capsule(style: .continuous)
                    .fill(isSelected ? PulsePalette.sky.opacity(0.16) : Color.white.opacity(0.055))
                    .overlay(
                        Capsule(style: .continuous)
                            .stroke(
                                isSelected ? PulsePalette.sky.opacity(0.42) : Color.white.opacity(0.09),
                                lineWidth: 1
                            )
                    )
            )
        }
        .buttonStyle(.plain)
        .focusable(false)
        .focusEffectDisabled()
    }

    // MARK: - 分组 2：全景四口径核心条

    private var panoramaSection: some View {
        let metrics = panoramaMetrics
        let totalBurn = metrics.burnInput + metrics.burnOutput
        let wastePct = Int((metrics.wasteRatio * 100).rounded())
        let agentRows = snapshot?.byAgent ?? []

        return VigilSettingsSection("消耗全景") {
            VStack(spacing: 0) {
                HStack(alignment: .top, spacing: 0) {
                    metricColumn(
                        title: "未缓存消耗",
                        value: formatTokens(totalBurn),
                        valueTint: VigilSettingsTheme.rowTitle,
                        badge: nil,
                        subtitle: "未命中输入 \(formatTokens(metrics.burnInput)) · 输出 \(formatTokens(metrics.burnOutput))"
                    )

                    verticalDivider

                    metricColumn(
                        title: "缓存命中读",
                        value: formatTokens(metrics.cacheRead),
                        valueTint: VigilSettingsTheme.rowTitle,
                        badge: nil,
                        subtitle: cacheSubtitle(cacheWrite: metrics.cacheWrite, costUsd: metrics.costUsd)
                    )

                    verticalDivider

                    metricColumn(
                        title: "未缓存可省估算",
                        value: formatTokens(metrics.wastedBurn),
                        valueTint: metrics.wastedBurn > 0 ? PulsePalette.amber : PulsePalette.emerald,
                        badge: metrics.wastedBurn > 0 ? ("\(wastePct)%", PulsePalette.amber) : nil,
                        subtitle: "仅统计未缓存 · \(metrics.affectedTaskCount) 个任务"
                    )

                    verticalDivider

                    metricColumn(
                        title: "子代理消耗",
                        value: "\(metrics.subagentCallCount) 次派发",
                        valueTint: VigilSettingsTheme.rowTitle,
                        badge: nil,
                        subtitle: "未缓存消耗 \(formatTokens(metrics.subagentBurnTokens))"
                    )
                }
                .padding(.vertical, 14)

                if agentRows.count > 1 {
                    VigilSettingsDivider()
                    agentProportionStrip(rows: agentRows)
                        .padding(.horizontal, 16)
                        .padding(.vertical, 11)
                }
            }
        }
    }

    private var verticalDivider: some View {
        Rectangle()
            .fill(VigilSettingsTheme.rowDivider)
            .frame(width: 1)
            .padding(.vertical, 4)
    }

    private func metricColumn(
        title: String,
        value: String,
        valueTint: Color,
        badge: (text: String, tint: Color)?,
        subtitle: String
    ) -> some View {
        VStack(alignment: .leading, spacing: 5) {
            Text(title)
                .font(.system(size: 11.5, weight: .medium))
                .foregroundStyle(VigilSettingsTheme.rowDescription)
                .lineLimit(1)

            HStack(alignment: .firstTextBaseline, spacing: 6) {
                Text(value)
                    .font(.system(size: 20, weight: .semibold, design: .rounded))
                    .monospacedDigit()
                    .foregroundStyle(valueTint)
                    .lineLimit(1)
                    .minimumScaleFactor(0.8)

                if let badge {
                    Text(badge.text)
                        .font(.system(size: 10.5, weight: .semibold, design: .rounded))
                        .monospacedDigit()
                        .foregroundStyle(badge.tint)
                        .padding(.horizontal, 6)
                        .padding(.vertical, 1.5)
                        .background(
                            Capsule(style: .continuous)
                                .fill(badge.tint.opacity(0.14))
                                .overlay(
                                    Capsule(style: .continuous)
                                        .stroke(badge.tint.opacity(0.30), lineWidth: 1)
                                )
                        )
                }
            }

            Text(subtitle)
                .font(.system(size: 11, weight: .regular))
                .foregroundStyle(Color.white.opacity(0.50))
                .lineLimit(2)
                .fixedSize(horizontal: false, vertical: true)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(.horizontal, 14)
    }

    private func cacheSubtitle(cacheWrite: Int, costUsd: Double?) -> String {
        let base = "写入 \(formatTokens(cacheWrite))"
        if let costUsd, costUsd > 0 {
            return "\(base) · 参考费用 $\(String(format: "%.2f", costUsd))"
        }
        return base
    }

    private func agentProportionStrip(rows: [CostAuditAgentRow]) -> some View {
        let items = rows.map { row in
            (row: row, burn: max(0, row.burnInput + row.burnOutput))
        }
        let grandTotal = items.reduce(0) { $0 + $1.burn }

        return VStack(alignment: .leading, spacing: 7) {
            if grandTotal > 0 {
                GeometryReader { proxy in
                    HStack(spacing: 2) {
                        ForEach(items.filter { $0.burn > 0 }, id: \.row.id) { item in
                            let fraction = CGFloat(item.burn) / CGFloat(grandTotal)
                            let barWidth = max(6, (proxy.size.width - CGFloat(max(0, items.count - 1)) * 2) * fraction)
                            RoundedRectangle(cornerRadius: 2.5, style: .continuous)
                                .fill(AgentBrand(agentType: item.row.agent).accentColor.opacity(0.86))
                                .frame(width: barWidth, height: 5)
                        }
                    }
                }
                .frame(height: 5)
            }

            HStack(spacing: 14) {
                ForEach(items, id: \.row.id) { item in
                    let pct = grandTotal > 0
                        ? Int((Double(item.burn) / Double(grandTotal) * 100).rounded())
                        : 0
                    HStack(spacing: 5) {
                        Circle()
                            .fill(AgentBrand(agentType: item.row.agent).accentColor)
                            .frame(width: 6, height: 6)
                        Text("\(Self.agentDisplayName(for: item.row.agent)) \(pct)%")
                            .font(.system(size: 11, weight: .medium))
                            .foregroundStyle(Color.white.opacity(0.72))
                        Text("(\(formatTokens(item.burn)))")
                            .font(.system(size: 10.5, weight: .regular, design: .monospaced))
                            .foregroundStyle(Color.white.opacity(0.45))
                    }
                }
                Spacer(minLength: 0)
            }
        }
    }

    // MARK: - 分组 3：行为启发卡区

    private var behaviorInsightsSection: some View {
        let insights = snapshot?.behaviorInsights ?? []

        return VigilSettingsSection("行为启发与省 Token 机会") {
            if insights.isEmpty {
                HStack(alignment: .center, spacing: 10) {
                    Image(systemName: snapshot?.status == .ready ? "checkmark.seal.fill" : "waveform.path.ecg")
                        .font(.system(size: 14, weight: .semibold))
                        .foregroundStyle(snapshot?.status == .ready ? PulsePalette.emerald : Color.white.opacity(0.55))

                    VStack(alignment: .leading, spacing: 3) {
                        Text(
                            snapshot?.status == .ready
                                ? "当前周期内未发现显著的高耗浪费模式"
                                : (isAnalyzing ? "正在提炼近期高耗行为启发…" : "等待生成行为启发报告")
                        )
                        .font(.system(size: 13, weight: .medium))
                        .foregroundStyle(VigilSettingsTheme.rowTitle)

                        Text(
                            snapshot?.status == .ready
                                ? "你的上下文控制、缓存复用与工具调用节奏很稳健。"
                                : "扫描完成后将自动归类可落地的省 Token 策略与个人习惯优化。"
                        )
                        .font(.system(size: 12, weight: .regular))
                        .foregroundStyle(VigilSettingsTheme.rowDescription)
                    }
                    Spacer(minLength: 0)
                }
                .padding(.horizontal, 16)
                .padding(.vertical, 14)
            } else {
                ForEach(Array(insights.enumerated()), id: \.element.id) { index, insight in
                    if index > 0 {
                        VigilSettingsDivider()
                    }
                    behaviorInsightRow(insight)
                }
            }
        }
    }

    private func behaviorInsightRow(_ insight: BehaviorInsightCard) -> some View {
        let dotColor = severityColor(insight.severity)
        let extraClue = extractExtraEvidenceClue(from: insight.evidence)
        let linkedPlaybook = insight.actionKind == "enable_playbook"
            ? resolvePlaybookAction(playbookId: insight.recommendedPlaybookId)
            : nil

        return VStack(alignment: .leading, spacing: 7) {
            // 顶行占满整宽：标题 + 影响任务数，右侧对齐「预计可省」胶囊，彻底避免被按钮挤压折行
            HStack(alignment: .center, spacing: 8) {
                Circle()
                    .fill(dotColor)
                    .frame(width: 7, height: 7)

                Text(insight.title)
                    .font(.system(size: 13.5, weight: .semibold))
                    .foregroundStyle(VigilSettingsTheme.rowTitle)
                    .lineLimit(1)

                if insight.affectedTaskCount > 0 {
                    Text("影响 \(insight.affectedTaskCount) 个任务")
                        .font(.system(size: 10.5, weight: .medium))
                        .foregroundStyle(Color.white.opacity(0.58))
                        .padding(.horizontal, 7)
                        .padding(.vertical, 2)
                        .background(
                            Capsule(style: .continuous)
                                .fill(Color.white.opacity(0.06))
                        )
                        .lineLimit(1)
                        .fixedSize()
                }

                Spacer(minLength: 8)

                if insight.estimatedSaveableBurnTokens > 0 {
                    Text("预计可省 \(formatTokens(insight.estimatedSaveableBurnTokens))")
                        .font(.system(size: 10.5, weight: .semibold, design: .monospaced))
                        .foregroundStyle(PulsePalette.emerald)
                        .padding(.horizontal, 8)
                        .padding(.vertical, 2.5)
                        .background(
                            Capsule(style: .continuous)
                                .fill(PulsePalette.emerald.opacity(0.12))
                                .overlay(
                                    Capsule(style: .continuous)
                                        .stroke(PulsePalette.emerald.opacity(0.26), lineWidth: 1)
                                )
                        )
                        .lineLimit(1)
                        .fixedSize()
                }
            }

            // 底行：左侧精炼行动建议 + 关联策略/线索，右侧统一精干按钮
            HStack(alignment: .center, spacing: 14) {
                VStack(alignment: .leading, spacing: 4) {
                    if !insight.suggestion.isEmpty {
                        Text(humanizeBurnText(insight.suggestion))
                            .font(.system(size: 12, weight: .regular))
                            .foregroundStyle(Color.white.opacity(0.76))
                            .lineSpacing(2)
                            .fixedSize(horizontal: false, vertical: true)
                    }

                    if (labsEnabled && linkedPlaybook != nil) || extraClue != nil {
                        HStack(spacing: 8) {
                            if labsEnabled, let linked = linkedPlaybook {
                                Text("关联策略：\(linked.playbookTitle)")
                                    .font(.system(size: 11, weight: .medium))
                                    .foregroundStyle(PulsePalette.sky.opacity(0.88))
                                    .lineLimit(1)
                            }
                            if let clue = extraClue {
                                Text(clue)
                                    .font(.system(size: 11, weight: .regular, design: .monospaced))
                                    .foregroundStyle(Color.white.opacity(0.48))
                                    .lineLimit(1)
                                    .truncationMode(.middle)
                            }
                        }
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)

                insightActionButton(for: insight)
                    .fixedSize()
            }
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 13)
    }

    /// 剥离与顶行徽章重复的「共命中 N 个任务，预计可节省 X 未缓存消耗」，仅保留有价值的典型线索（如典型目标/工具）。
    private func extractExtraEvidenceClue(from raw: String) -> String? {
        let cleaned = humanizeBurnText(raw).trimmingCharacters(in: .whitespacesAndNewlines)
        guard !cleaned.isEmpty else { return nil }
        for marker in ["典型目标", "典型工具"] {
            if let range = cleaned.range(of: marker) {
                let tail = String(cleaned[range.lowerBound...])
                    .trimmingCharacters(in: CharacterSet(charactersIn: "。.,， "))
                if !tail.isEmpty { return tail }
            }
        }
        return nil
    }

    private struct PlaybookActionResolution {
        let playbookTitle: String
        let pendingTargets: [HarnessPlaybookBatchTarget]
        let alreadyEnabledAll: Bool
    }

    private func resolvePlaybookAction(playbookId: String?) -> PlaybookActionResolution? {
        guard let playbookId = nonEmpty(playbookId),
              let playbooks = store.harnessWorkshop?.playbooks,
              let matched = playbooks.first(where: { $0.id == playbookId }) else {
            return nil
        }
        let pending = matched.agents
            .filter { !$0.enabled }
            .map {
                HarnessPlaybookBatchTarget(
                    sourceId: $0.sourceId,
                    playbookId: matched.id,
                    enabled: true
                )
            }
        let hasAnyAgent = !matched.agents.isEmpty
        return PlaybookActionResolution(
            playbookTitle: matched.title,
            pendingTargets: pending,
            alreadyEnabledAll: hasAnyAgent && pending.isEmpty
        )
    }

    @ViewBuilder
    private func playbookActionControl(playbookId: String?) -> some View {
        if labsEnabled {
            if let resolved = resolvePlaybookAction(playbookId: playbookId) {
                if resolved.alreadyEnabledAll {
                    HStack(spacing: 6) {
                        VigilStatusBadge(title: "策略已开启", tint: PulsePalette.emerald)
                        VigilActionButton(
                            title: "去查看",
                            icon: "arrow.right",
                            tone: .neutral
                        ) {
                            navigation.focusPlaybook(playbookId)
                        }
                    }
                } else {
                    VigilActionButton(
                        title: "去配置策略",
                        icon: "slider.horizontal.3",
                        tone: .neutral
                    ) {
                        navigation.focusPlaybook(playbookId)
                    }
                    .help("跳转并展开「\(resolved.playbookTitle)」，查看说明后自行选择要挂载的 Agent")
                }
            } else {
                VigilActionButton(
                    title: "去配置策略",
                    icon: "slider.horizontal.3",
                    tone: .neutral
                ) {
                    navigation.focusPlaybook(playbookId)
                }
            }
        }
    }

    @ViewBuilder
    private func insightActionButton(for insight: BehaviorInsightCard) -> some View {
        switch insight.actionKind {
        case "enable_playbook":
            if labsEnabled {
                playbookActionControl(playbookId: insight.recommendedPlaybookId)
            } else {
                viewTypicalTasksButton(for: insight)
            }
        case "distill_asset":
            if labsEnabled {
                VigilActionButton(
                    title: "去经验沉淀",
                    icon: "sparkles",
                    tone: .neutral
                ) {
                    navigation.openExperienceDistill()
                }
            } else {
                viewTypicalTasksButton(for: insight)
            }
        default:
            viewTypicalTasksButton(for: insight)
        }
    }

    private func viewTypicalTasksButton(for insight: BehaviorInsightCard) -> some View {
        VigilActionButton(
            title: "查看典型任务",
            icon: "magnifyingglass",
            tone: .neutral
        ) {
            focusTypicalTasks(for: insight)
        }
    }

    private func focusTypicalTasks(for insight: BehaviorInsightCard) {
        let sampleSet = Set(insight.sampleTaskIds)
        if let agent = selectedAgentFilter {
            let stillHasMatch = allTasks.contains { task in
                task.agent == agent && (sampleSet.contains(task.taskId) || task.findings.contains { $0.kind == insight.kind })
            }
            if !stillHasMatch {
                selectedAgentFilter = nil
            }
        }

        let newFilter = ActiveInsightFilter(
            kind: insight.kind,
            label: insight.title,
            sampleTaskIds: sampleSet
        )

        activeInsightFilter = newFilter
        if let firstMatch = filteredAndSortedTasks(filter: newFilter).first {
            expandedTaskIds.insert(firstMatch.taskId)
        }
        navigation.requestScroll(to: "costAuditTasksAnchor")
    }

    // MARK: - 分组 4：高耗任务账单区

    private var tasksSection: some View {
        let tasks = displayedTasks

        return VigilSettingsSection("高耗任务解剖") {
            VStack(spacing: 0) {
                HStack(alignment: .center, spacing: 10) {
                    VigilSegmentedPicker(
                        options: CostAuditSortMode.allCases,
                        selection: sortMode,
                        titleForOption: \.title,
                        expands: false
                    ) { mode in
                        sortMode = mode
                    }

                    if let filter = activeInsightFilter {
                        Button {
                            activeInsightFilter = nil
                        } label: {
                            HStack(spacing: 5) {
                                Text("仅看：\(filter.label)")
                                    .font(.system(size: 11, weight: .medium))
                                    .lineLimit(1)
                                Image(systemName: "xmark.circle.fill")
                                    .font(.system(size: 11, weight: .semibold))
                            }
                            .foregroundStyle(PulsePalette.sky)
                            .padding(.horizontal, 9)
                            .padding(.vertical, 4)
                            .background(
                                Capsule(style: .continuous)
                                    .fill(PulsePalette.sky.opacity(0.13))
                                    .overlay(
                                        Capsule(style: .continuous)
                                            .stroke(PulsePalette.sky.opacity(0.32), lineWidth: 1)
                                    )
                            )
                        }
                        .buttonStyle(.plain)
                        .focusable(false)
                        .focusEffectDisabled()
                    }

                    Spacer(minLength: 8)

                    Text("共 \(tasks.count) 个任务")
                        .font(.system(size: 11.5, weight: .regular))
                        .foregroundStyle(Color.white.opacity(0.48))
                }
                .padding(.horizontal, 16)
                .padding(.vertical, 11)

                if tasks.isEmpty {
                    VigilSettingsDivider()
                    Text(
                        activeInsightFilter != nil
                            ? "当前筛选条件下没有命中的任务，可点击上方胶囊清除筛选。"
                            : (isAnalyzing ? "正在扫描任务耗能明细…" : "当前时间窗内暂无高耗任务记录。")
                    )
                    .font(.system(size: 12.5, weight: .regular))
                    .foregroundStyle(VigilSettingsTheme.rowDescription)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(.horizontal, 16)
                    .padding(.vertical, 16)
                } else {
                    ForEach(tasks) { task in
                        VigilSettingsDivider()
                        taskRow(task)
                    }
                }
            }
        }
    }

    private func taskRow(_ task: TaskCostUnit) -> some View {
        let isExpanded = expandedTaskIds.contains(task.taskId)
        let totalBurn = task.totalBurnInput + task.totalBurnOutput

        return VStack(alignment: .leading, spacing: 0) {
            Button {
                toggleTaskExpanded(task.taskId)
            } label: {
                VStack(alignment: .leading, spacing: 6) {
                    // 首行：Agent 品牌小标 + 项目名 + 任务原话 + 规模/验证标签 + 子代理徽章
                    HStack(alignment: .center, spacing: 7) {
                        AgentLogoView(agentType: task.agent, isProcessing: false, size: 15)

                        Text(projectDisplayName(task.projectKey))
                            .font(.system(size: 11.5, weight: .semibold))
                            .foregroundStyle(Color.white.opacity(0.76))
                            .lineLimit(1)
                            .fixedSize(horizontal: true, vertical: false)

                        Text(task.intentTitle.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? "未命名任务" : task.intentTitle)
                            .font(.system(size: 13, weight: .medium))
                            .foregroundStyle(VigilSettingsTheme.rowTitle)
                            .lineLimit(1)
                            .truncationMode(.tail)

                        Spacer(minLength: 8)

                        taskScaleBadge(task)

                        if !task.subagents.isEmpty {
                            subagentCountBadge(
                                total: task.subagents.count,
                                failed: task.failedSubagentCount
                            )
                        }

                        Image(systemName: isExpanded ? "chevron.up" : "chevron.down")
                            .font(.system(size: 10.5, weight: .semibold))
                            .foregroundStyle(Color.white.opacity(0.45))
                    }

                    // 次行：纯单行指标条（强制横向单行，严禁被右侧标签挤压折字）
                    HStack(alignment: .center, spacing: 6) {
                        Text("未缓存 \(formatTokens(totalBurn))")
                            .font(.system(size: 11.5, weight: .medium, design: .monospaced))
                            .foregroundStyle(Color.white.opacity(0.86))
                            .lineLimit(1)
                            .fixedSize(horizontal: true, vertical: false)

                        Text("(\(formatTokens(task.totalBurnInput))入/\(formatTokens(task.totalBurnOutput))出)")
                            .font(.system(size: 10.5, weight: .regular, design: .monospaced))
                            .foregroundStyle(Color.white.opacity(0.46))
                            .lineLimit(1)
                            .fixedSize(horizontal: true, vertical: false)

                        Text("·")
                            .foregroundStyle(Color.white.opacity(0.25))

                        Text("缓存读 \(formatTokens(task.totalCacheRead))")
                            .font(.system(size: 11, weight: .regular, design: .monospaced))
                            .foregroundStyle(Color.white.opacity(0.56))
                            .lineLimit(1)
                            .fixedSize(horizontal: true, vertical: false)

                        if task.estimatedWastedBurnTokens > 0 {
                            Text("·")
                                .foregroundStyle(Color.white.opacity(0.25))
                            Text("可省约 \(formatTokens(task.estimatedWastedBurnTokens))")
                                .font(.system(size: 11, weight: .semibold, design: .monospaced))
                                .foregroundStyle(PulsePalette.amber)
                                .lineLimit(1)
                                .fixedSize(horizontal: true, vertical: false)
                        }

                        Text("·")
                            .foregroundStyle(Color.white.opacity(0.25))

                        Text(formatDurationMs(task.durationMs))
                            .font(.system(size: 11, weight: .regular))
                            .foregroundStyle(Color.white.opacity(0.52))
                            .lineLimit(1)
                            .fixedSize(horizontal: true, vertical: false)

                        Spacer(minLength: 0)
                    }

                    // 第三行：独立一行展示精简病灶短标签，避免挤压数值列
                    if !task.findings.isEmpty {
                        HStack(spacing: 6) {
                            ForEach(Array(task.findings.prefix(4).enumerated()), id: \.offset) { _, finding in
                                findingShortTagPill(finding)
                            }
                            Spacer(minLength: 0)
                        }
                    }
                }
                .padding(.horizontal, 16)
                .padding(.vertical, 12)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .focusable(false)
            .focusEffectDisabled()

            if isExpanded {
                taskAnatomyDetails(task)
            }
        }
    }

    private func toggleTaskExpanded(_ taskId: String) {
        if expandedTaskIds.contains(taskId) {
            expandedTaskIds.remove(taskId)
        } else {
            expandedTaskIds.insert(taskId)
        }
    }

    private func taskScaleBadge(_ task: TaskCostUnit) -> some View {
        let hasMutations = !task.mutatedFiles.isEmpty
        let title: String
        let tint: Color
        if hasMutations {
            title = task.verifiedPass
                ? "改 \(task.mutatedFiles.count) 文件 ✓"
                : "改 \(task.mutatedFiles.count) 文件"
            tint = task.verifiedPass ? PulsePalette.emerald : Color.white.opacity(0.68)
        } else {
            title = "只读"
            tint = Color.white.opacity(0.50)
        }

        return Text(title)
            .font(.system(size: 10.5, weight: .medium))
            .foregroundStyle(tint)
            .padding(.horizontal, 7)
            .padding(.vertical, 2)
            .background(
                Capsule(style: .continuous)
                    .fill(hasMutations && task.verifiedPass ? PulsePalette.emerald.opacity(0.12) : Color.white.opacity(0.06))
            )
            .fixedSize()
    }

    private func subagentCountBadge(total: Int, failed: Int) -> some View {
        let hasFailure = failed > 0
        let label = hasFailure ? "\(total) 子代理（\(failed) 失败）" : "\(total) 子代理"
        let tint = hasFailure ? PulsePalette.amber : Color.white.opacity(0.72)

        return Text(label)
            .font(.system(size: 10.5, weight: hasFailure ? .semibold : .medium))
            .foregroundStyle(tint)
            .padding(.horizontal, 7)
            .padding(.vertical, 2)
            .background(
                Capsule(style: .continuous)
                    .fill(hasFailure ? PulsePalette.amber.opacity(0.13) : Color.white.opacity(0.06))
                    .overlay(
                        Capsule(style: .continuous)
                            .stroke(hasFailure ? PulsePalette.amber.opacity(0.28) : Color.clear, lineWidth: 1)
                    )
            )
            .fixedSize()
    }

    private func findingShortTagPill(_ finding: CostWasteFinding) -> some View {
        let isHigh = finding.severity == "high" || finding.severity == "critical"
        let tint = isHigh ? PulsePalette.amber : Color.white.opacity(0.64)
        return Text(shortFindingLabel(for: finding))
            .font(.system(size: 10, weight: .medium))
            .foregroundStyle(tint)
            .padding(.horizontal, 6)
            .padding(.vertical, 1.5)
            .background(
                Capsule(style: .continuous)
                    .fill(isHigh ? PulsePalette.amber.opacity(0.12) : Color.white.opacity(0.055))
            )
            .lineLimit(1)
            .fixedSize()
    }

    // MARK: - 单任务深度解剖展开区（轻分隔线分层，无嵌套大卡片）

    private func taskAnatomyDetails(_ task: TaskCostUnit) -> some View {
        let topTools = Array(task.topTools.prefix(5))
        let keyTurns = selectKeyTurns(from: task.turnTimeline)

        return VStack(alignment: .leading, spacing: 12) {
            Rectangle()
                .fill(VigilSettingsTheme.rowDivider)
                .frame(height: 1)

            // 1. 病灶因果清单
            if !task.findings.isEmpty {
                VStack(alignment: .leading, spacing: 8) {
                    anatomySubheader("病灶因果清单")

                    ForEach(task.findings) { finding in
                        findingDetailRow(finding)
                    }
                }
            }

            // 2. 子代理调用树（仅 subagents 非空时展示）
            if !task.subagents.isEmpty {
                if !task.findings.isEmpty {
                    lightHairline
                }

                VStack(alignment: .leading, spacing: 7) {
                    anatomySubheader("子代理调用树（\(task.subagents.count) 次）")

                    ForEach(task.subagents) { node in
                        subagentDetailRow(node)
                    }
                }
            }

            // 3. 高频工具密度（前 5 项）
            if !topTools.isEmpty {
                if !task.findings.isEmpty || !task.subagents.isEmpty {
                    lightHairline
                }

                VStack(alignment: .leading, spacing: 6) {
                    anatomySubheader("高频工具密度")

                    ForEach(topTools) { toolRow in
                        HStack(spacing: 10) {
                            Text(toolRow.tool)
                                .font(.system(size: 11.5, weight: .medium, design: .monospaced))
                                .foregroundStyle(Color.white.opacity(0.88))
                                .frame(minWidth: 110, alignment: .leading)
                                .lineLimit(1)

                            Text("\(toolRow.calls) 次")
                                .font(.system(size: 11, weight: .medium))
                                .foregroundStyle(Color.white.opacity(0.66))
                                .frame(width: 52, alignment: .trailing)

                            Text("均耗 \(formatTokens(toolRow.avgBurnPerCall))")
                                .font(.system(size: 11, weight: .regular))
                                .foregroundStyle(Color.white.opacity(0.60))
                                .frame(width: 88, alignment: .trailing)

                            Text("输出 \(formatBytes(toolRow.totalResultBytes))")
                                .font(.system(size: 11, weight: .regular))
                                .foregroundStyle(Color.white.opacity(0.50))

                            Spacer(minLength: 0)
                        }
                    }
                }
            }

            // 4. 高耗拐点轮次（最多 6 个关键轮）
            if !keyTurns.isEmpty {
                if !task.findings.isEmpty || !task.subagents.isEmpty || !topTools.isEmpty {
                    lightHairline
                }

                VStack(alignment: .leading, spacing: 6) {
                    anatomySubheader("高耗拐点轮次")

                    ForEach(keyTurns) { turn in
                        turnDetailRow(turn)
                    }
                }
            }

            if task.findings.isEmpty && task.subagents.isEmpty && topTools.isEmpty && keyTurns.isEmpty {
                Text("该任务暂无更多拆解明细。")
                    .font(.system(size: 11.5, weight: .regular))
                    .foregroundStyle(VigilSettingsTheme.rowDescription)
            }
        }
        .padding(.horizontal, 16)
        .padding(.bottom, 14)
        .background(Color.white.opacity(0.02))
    }

    private func anatomySubheader(_ title: String) -> some View {
        Text(title)
            .font(.system(size: 11.5, weight: .semibold))
            .foregroundStyle(Color.white.opacity(0.56))
    }

    private var lightHairline: some View {
        Rectangle()
            .fill(Color.white.opacity(0.05))
            .frame(height: 1)
    }

    private func findingDetailRow(_ finding: CostWasteFinding) -> some View {
        HStack(alignment: .top, spacing: 12) {
            VStack(alignment: .leading, spacing: 4) {
                HStack(spacing: 6) {
                    Circle()
                        .fill(severityColor(finding.severity))
                        .frame(width: 6, height: 6)

                    Text(finding.title)
                        .font(.system(size: 12.5, weight: .semibold))
                        .foregroundStyle(VigilSettingsTheme.rowTitle)

                    if finding.wastedBurnTokens > 0 {
                        Text("约浪费 \(formatTokens(finding.wastedBurnTokens))")
                            .font(.system(size: 10.5, weight: .medium))
                            .foregroundStyle(PulsePalette.amber)
                    }

                    if finding.amplifiedCacheTokens > 0 {
                        Text("缓存放大 \(formatTokens(finding.amplifiedCacheTokens))")
                            .font(.system(size: 10.5, weight: .regular))
                            .foregroundStyle(Color.white.opacity(0.56))
                    }
                }

                if !finding.summary.isEmpty {
                    Text(humanizeBurnText(finding.summary))
                        .font(.system(size: 11.5, weight: .regular))
                        .foregroundStyle(Color.white.opacity(0.74))
                        .lineSpacing(2)
                        .fixedSize(horizontal: false, vertical: true)
                }

                if let tip = nonEmpty(finding.habitTip) {
                    Text("优化建议：\(humanizeBurnText(tip))")
                        .font(.system(size: 11.5, weight: .regular))
                        .foregroundStyle(PulsePalette.emerald.opacity(0.90))
                        .lineSpacing(2)
                        .fixedSize(horizontal: false, vertical: true)
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)

            if labsEnabled {
                if finding.actionKind == "enable_playbook" {
                    playbookActionControl(playbookId: finding.recommendedPlaybookId)
                } else if finding.actionKind == "distill_asset" {
                    VigilActionButton(
                        title: "去经验沉淀",
                        icon: "sparkles",
                        tone: .neutral
                    ) {
                        navigation.openExperienceDistill()
                    }
                }
            }
        }
    }

    private func subagentDetailRow(_ node: TaskSubagentNode) -> some View {
        let nodeBurn = node.burnInput + node.burnOutput
        let statusTint = node.failed ? PulsePalette.amber : PulsePalette.emerald
        let statusTitle = node.failed ? "失败" : "正常"

        return VStack(alignment: .leading, spacing: 3) {
            HStack(spacing: 8) {
                Text(Self.agentDisplayName(for: node.agent))
                    .font(.system(size: 11.5, weight: .semibold))
                    .foregroundStyle(Color.white.opacity(0.88))

                if !node.sourceKind.isEmpty {
                    Text(localizedSourceKind(node.sourceKind))
                        .font(.system(size: 10.5, weight: .medium))
                        .foregroundStyle(Color.white.opacity(0.55))
                }

                if let model = nonEmpty(node.model) {
                    Text(model)
                        .font(.system(size: 10.5, weight: .regular, design: .monospaced))
                        .foregroundStyle(Color.white.opacity(0.48))
                        .lineLimit(1)
                        .truncationMode(.middle)
                }

                Spacer(minLength: 6)

                Text("\(node.turns) 轮")
                    .font(.system(size: 11, weight: .regular))
                    .foregroundStyle(Color.white.opacity(0.62))

                Text("消耗 \(formatTokens(nodeBurn))")
                    .font(.system(size: 11, weight: .medium))
                    .foregroundStyle(Color.white.opacity(0.78))

                Text(formatDurationMs(node.durationMs))
                    .font(.system(size: 11, weight: .regular))
                    .foregroundStyle(Color.white.opacity(0.52))

                Text(statusTitle)
                    .font(.system(size: 10.5, weight: .semibold))
                    .foregroundStyle(statusTint)
                    .padding(.horizontal, 6)
                    .padding(.vertical, 1.5)
                    .background(
                        Capsule(style: .continuous)
                            .fill(statusTint.opacity(0.13))
                    )
            }

            if !node.duplicateReadFiles.isEmpty {
                let names = node.duplicateReadFiles.map { shortFileName($0) }.joined(separator: "、")
                Text("重复读取文件：\(names)")
                    .font(.system(size: 11, weight: .regular))
                    .foregroundStyle(PulsePalette.amber.opacity(0.90))
                    .lineLimit(2)
            }
        }
    }

    private func turnDetailRow(_ turn: TaskTurnPoint) -> some View {
        let turnBurn = turn.burnInput + turn.burnOutput
        let deltaPrefix = turn.contextDelta >= 0 ? "+" : ""

        return HStack(alignment: .center, spacing: 8) {
            Text("#\(turn.seq)")
                .font(.system(size: 11, weight: .semibold, design: .monospaced))
                .foregroundStyle(Color.white.opacity(0.75))
                .frame(width: 34, alignment: .leading)

            Text("上下文 \(formatTokens(turn.contextSize)) (\(deltaPrefix)\(formatTokens(turn.contextDelta)))")
                .font(.system(size: 11, weight: .medium))
                .foregroundStyle(turn.contextDelta >= 15_000 ? PulsePalette.amber : Color.white.opacity(0.72))
                .fixedSize()

            Text("本轮 \(formatTokens(turnBurn))")
                .font(.system(size: 11, weight: .regular))
                .foregroundStyle(Color.white.opacity(0.60))
                .fixedSize()

            if !turn.toolNames.isEmpty {
                Text(turn.toolNames.prefix(3).joined(separator: ", "))
                    .font(.system(size: 10.5, weight: .regular, design: .monospaced))
                    .foregroundStyle(Color.white.opacity(0.50))
                    .lineLimit(1)
                    .truncationMode(.tail)
            }

            Spacer(minLength: 4)

            if !turn.flags.isEmpty {
                HStack(spacing: 4) {
                    ForEach(Array(turn.flags.prefix(2).enumerated()), id: \.offset) { _, flag in
                        Text(localizedTurnFlag(flag))
                            .font(.system(size: 10, weight: .medium))
                            .foregroundStyle(PulsePalette.amber)
                            .padding(.horizontal, 6)
                            .padding(.vertical, 1.5)
                            .background(
                                Capsule(style: .continuous)
                                    .fill(PulsePalette.amber.opacity(0.12))
                            )
                            .fixedSize()
                    }
                }
            }
        }
    }

    // MARK: - 辅助计算与格式化

    private func selectKeyTurns(from timeline: [TaskTurnPoint]) -> [TaskTurnPoint] {
        guard !timeline.isEmpty else { return [] }
        let flagged = timeline.filter { !$0.flags.isEmpty }
        var pickedIds = Set(flagged.prefix(6).map(\.seq))
        var result = Array(flagged.prefix(6))

        if result.count < 6 {
            let remaining = timeline
                .filter { !pickedIds.contains($0.seq) }
                .sorted { $0.contextDelta > $1.contextDelta }
            for turn in remaining {
                guard result.count < 6 else { break }
                if pickedIds.insert(turn.seq).inserted {
                    result.append(turn)
                }
            }
        }
        return result.sorted { $0.seq < $1.seq }
    }

    private func severityColor(_ severity: String) -> Color {
        switch severity.lowercased() {
        case "high", "critical", "warning":
            return PulsePalette.amber
        default:
            return Color.white.opacity(0.45)
        }
    }

    private func projectDisplayName(_ raw: String?) -> String {
        guard let raw = nonEmpty(raw) else { return "本地项目" }
        let trimmed = raw.hasSuffix("/") ? String(raw.dropLast()) : raw
        let last = (trimmed as NSString).lastPathComponent
        return last.isEmpty ? trimmed : last
    }

    private func shortFileName(_ raw: String) -> String {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return raw }
        let last = (trimmed as NSString).lastPathComponent
        return last.isEmpty ? trimmed : last
    }

    private func humanizeBurnText(_ text: String) -> String {
        text
            .replacingOccurrences(of: " burn", with: " 未缓存")
            .replacingOccurrences(of: "Burn", with: "未缓存消耗")
    }

    private func shortFindingLabel(for finding: CostWasteFinding) -> String {
        switch finding.kind {
        case "giant_tool_snowball", "large_output_snowball", "tool_output_bloat":
            return "大输出"
        case "rework_trap_tax", "rework_loop", "retry_loop":
            return "试错返工"
        case "subagent_redundancy", "duplicate_read", "duplicate_subagent_read", "subagent_failure", "failed_subagent":
            return "子代理重复/失败"
        case "small_task_overkill":
            return "小活拉长"
        case "long_context_drag", "context_bloat", "unbounded_context":
            return "长上下文"
        case "cache_cliff":
            return "缓存断崖失效"
        case "unverified_mutation":
            return "未验证改动"
        default:
            let title = finding.title.trimmingCharacters(in: .whitespacesAndNewlines)
            if title.count <= 6 && !title.isEmpty {
                return title
            }
            return title.isEmpty ? "高耗特征" : String(title.prefix(6))
        }
    }

    private func localizedSourceKind(_ sourceKind: String) -> String {
        switch sourceKind.lowercased() {
        case "child_session", "subagent", "task":
            return "子会话"
        case "meta_run":
            return "独立子代理"
        case "sidecar", "worker":
            return "协作子代理"
        case "explore", "research":
            return "只读探索"
        default:
            return "子任务"
        }
    }

    private func localizedTurnFlag(_ flag: String) -> String {
        switch flag.lowercased() {
        case "giant_tool_snowball", "large_tool_output", "big_output":
            return "大输出"
        case "cache_cliff":
            return "缓存失效"
        case "long_context_drag":
            return "长上下文"
        case "rework_trap_tax", "retry", "rework":
            return "试错返工"
        case "subagent_redundancy", "duplicate_read":
            return "子代理重复"
        case "small_task_overkill":
            return "小活拉长"
        case "context_spike", "snowball":
            return "上下文跃升"
        case "error", "tool_error":
            return "执行报错"
        case "compaction":
            return "触发压缩"
        default:
            return flag
        }
    }

    static func agentDisplayName(for agentType: String) -> String {
        switch AgentBrand(agentType: agentType) {
        case .dsh:
            return "DeepSeek"
        case .copilot:
            return "Copilot"
        default:
            return AgentBrand.displayName(for: agentType)
        }
    }

    private func nonEmpty(_ value: String?) -> String? {
        guard let trimmed = value?.trimmingCharacters(in: .whitespacesAndNewlines), !trimmed.isEmpty else {
            return nil
        }
        return trimmed
    }

    private func formatTokens(_ count: Int) -> String {
        let absVal = abs(count)
        let sign = count < 0 ? "-" : ""
        if absVal >= 1_000_000 {
            return "\(sign)\(String(format: "%.1fM", Double(absVal) / 1_000_000.0))"
        }
        if absVal >= 10_000 {
            return "\(sign)\(Int((Double(absVal) / 1_000.0).rounded()))K"
        }
        if absVal >= 1_000 {
            return "\(sign)\(String(format: "%.1fK", Double(absVal) / 1_000.0))"
        }
        return "\(count)"
    }

    private func formatBytes(_ bytes: Int) -> String {
        guard bytes > 0 else { return "0 B" }
        if bytes >= 1_048_576 {
            return String(format: "%.1f MB", Double(bytes) / 1_048_576.0)
        }
        if bytes >= 1024 {
            return String(format: "%.1f KB", Double(bytes) / 1024.0)
        }
        return "\(bytes) B"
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

    private func formattedTime(_ rawTimestamp: Double) -> String {
        guard rawTimestamp > 0 else { return "--:--" }
        let seconds = rawTimestamp > 1_000_000_000_000 ? rawTimestamp / 1000.0 : rawTimestamp
        let date = Date(timeIntervalSince1970: seconds)
        let formatter = DateFormatter()
        formatter.dateFormat = "HH:mm"
        return formatter.string(from: date)
    }
}
