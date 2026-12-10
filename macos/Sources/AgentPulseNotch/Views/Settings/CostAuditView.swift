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
    @State private var selectedDays: Int = 7
    @State private var selectedAgentFilter: String? = nil
    @State private var sortMode: CostAuditSortMode = .wasteFirst
    @State private var activeInsightFilter: ActiveInsightFilter? = nil
    @State private var expandedTaskIds: Set<String> = []
    @State private var expandedDevDetailsTaskIds: Set<String> = []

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
                    title: "用量与费用",
                    subtitle: "跨 Agent 新消耗 Token、缓存复用省下与可省浪费透视，0-Token 本地计算。"
                )
            }
            VStack(alignment: .leading, spacing: 0) {
                controlsSection
                panoramaSection
            }
            .settingsTourAnchor(.costControls)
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

    // MARK: - 分组 1：顶部控制条（无边框轻量工具栏）

    private var controlsSection: some View {
        let agents = snapshot?.byAgent ?? []

        return VStack(alignment: .leading, spacing: 10) {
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
                            .font(VigilSettingsTypography.captionMedium)
                            .foregroundStyle(VigilSettingsTheme.rowDescription)
                    }
                } else if let updatedAt = snapshot?.updatedAt, updatedAt > 0 {
                    Text("更新于 \(formattedTime(updatedAt))")
                        .font(VigilSettingsTypography.caption)
                        .monospacedDigit()
                        .foregroundStyle(VigilSettingsTheme.metaText)
                }

                VigilActionButton(
                    title: isAnalyzing ? "分析中…" : "刷新数据",
                    icon: isAnalyzing ? "hourglass" : "arrow.clockwise",
                    tone: .neutral,
                    compact: true
                ) {
                    store.refreshCostAudit(days: selectedDays, sync: true)
                }
                .disabled(isAnalyzing)
                .opacity(isAnalyzing ? 0.65 : 1.0)
            }

            if !agents.isEmpty {
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 6) {
                        VigilFilterPill(
                            title: "全部",
                            isSelected: selectedAgentFilter == nil
                        ) {
                            selectedAgentFilter = nil
                        }

                        ForEach(agents) { row in
                            VigilFilterPill(
                                title: Self.agentDisplayName(for: row.agent),
                                dotColor: AgentBrand(agentType: row.agent).accentColor,
                                isSelected: selectedAgentFilter == row.agent
                            ) {
                                selectedAgentFilter = (selectedAgentFilter == row.agent) ? nil : row.agent
                            }
                        }
                    }
                    .padding(.vertical, 1)
                }
            }

            if snapshot?.status == .error {
                HStack(spacing: 8) {
                    Image(systemName: "exclamationmark.triangle.fill")
                        .font(VigilSettingsTypography.controlStrong)
                        .foregroundStyle(PulsePalette.amber)
                    Text(snapshot?.errorMessage ?? "耗能解剖扫描未完成，请稍后重试。")
                        .font(VigilSettingsTypography.body)
                        .foregroundStyle(PulsePalette.amber.opacity(0.95))
                        .fixedSize(horizontal: false, vertical: true)
                }
                .padding(.top, 2)
            }
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 10)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(
            RoundedRectangle(cornerRadius: VigilSettingsRadius.card, style: .continuous)
                .fill(VigilSettingsTheme.insetSurface)
        )
        .padding(.top, 16)
    }

    // MARK: - 分组 2：全景四口径核心条

    private var primaryWasteCauseLabel: String? {
        var burnByTitle: [String: Int] = [:]
        for task in agentFilteredTasks {
            for finding in task.findings {
                let label = shortFindingLabel(for: finding)
                burnByTitle[label, default: 0] += max(0, finding.wastedBurnTokens)
            }
        }
        if let best = burnByTitle.max(by: { lhs, rhs in
            if lhs.value != rhs.value { return lhs.value < rhs.value }
            return lhs.key > rhs.key
        }) {
            return best.key
        }
        if let topInsight = snapshot?.behaviorInsights.first?.title, !topInsight.isEmpty {
            return topInsight
        }
        return nil
    }

    private var panoramaSection: some View {
        let metrics = panoramaMetrics
        let totalBurn = metrics.burnInput + metrics.burnOutput
        let wastePct = Int((metrics.wasteRatio * 100).rounded())
        let agentRows = snapshot?.byAgent ?? []

        return VigilSettingsSection("用量与费用全景") {
            VStack(spacing: 0) {
                HStack(alignment: .top, spacing: 0) {
                    metricColumn(
                        title: "新消耗 Token",
                        value: formatTokens(totalBurn),
                        valueTint: VigilSettingsTheme.rowTitle,
                        badge: nil,
                        subtitle: newBurnSubtitle(burnInput: metrics.burnInput, burnOutput: metrics.burnOutput, costUsd: metrics.costUsd)
                    )

                    verticalDivider

                    metricColumn(
                        title: "缓存复用省下",
                        value: formatTokens(metrics.cacheRead),
                        valueTint: metrics.cacheRead > 0 ? PulsePalette.emerald : VigilSettingsTheme.rowTitle,
                        badge: nil,
                        subtitle: "缓存写入 \(formatTokens(metrics.cacheWrite)) · 命中复用免重算"
                    )

                    verticalDivider

                    metricColumn(
                        title: "可省浪费估算",
                        value: formatTokens(metrics.wastedBurn),
                        valueTint: metrics.wastedBurn > 0 ? PulsePalette.amber : PulsePalette.emerald,
                        badge: metrics.wastedBurn > 0 ? ("\(wastePct)%", PulsePalette.amber) : nil,
                        subtitle: wasteSubtitle(affectedTaskCount: metrics.affectedTaskCount, primaryCause: primaryWasteCauseLabel)
                    )

                    verticalDivider

                    metricColumn(
                        title: "子任务派发",
                        value: "\(metrics.subagentCallCount) 次",
                        valueTint: VigilSettingsTheme.rowTitle,
                        badge: nil,
                        subtitle: "子任务新消耗 \(formatTokens(metrics.subagentBurnTokens))"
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
                .font(VigilSettingsTypography.captionMedium)
                .foregroundStyle(VigilSettingsTheme.rowDescription)
                .lineLimit(1)

            HStack(alignment: .firstTextBaseline, spacing: 6) {
                Text(value)
                    .font(VigilSettingsTypography.kpi)
                    .monospacedDigit()
                    .foregroundStyle(valueTint)
                    .lineLimit(1)
                    .minimumScaleFactor(0.8)

                if let badge {
                    VigilSoftTag(title: badge.text, tint: badge.tint, fillOpacity: 0.14)
                        .monospacedDigit()
                }
            }

            Text(subtitle)
                .font(VigilSettingsTypography.caption)
                .monospacedDigit()
                .foregroundStyle(VigilSettingsTheme.metaText)
                .lineLimit(2)
                .fixedSize(horizontal: false, vertical: true)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(.horizontal, 14)
    }

    private func newBurnSubtitle(burnInput: Int, burnOutput: Int, costUsd: Double?) -> String {
        let ioText = "输入 \(formatTokens(burnInput)) / 输出 \(formatTokens(burnOutput))"
        if let costUsd, costUsd > 0 {
            return "约 $\(String(format: "%.2f", costUsd)) · \(ioText)"
        }
        return ioText
    }

    private func wasteSubtitle(affectedTaskCount: Int, primaryCause: String?) -> String {
        if let primaryCause, !primaryCause.isEmpty {
            return "覆盖 \(affectedTaskCount) 个任务 · 主因：\(primaryCause)"
        }
        return "覆盖 \(affectedTaskCount) 个任务 · 暂无显著浪费"
    }

    private func agentProportionStrip(rows: [CostAuditAgentRow]) -> some View {
        let items = rows.map { row in
            (row: row, burn: max(0, row.burnInput + row.burnOutput))
        }
        let grandTotal = items.reduce(0) { $0 + $1.burn }
        let percentages = roundedPercentagesSummingTo100(items.map(\.burn))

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
                ForEach(Array(items.enumerated()), id: \.element.row.id) { index, item in
                    let pct = percentages[index]
                    HStack(spacing: 5) {
                        Circle()
                            .fill(AgentBrand(agentType: item.row.agent).accentColor)
                            .frame(width: 6, height: 6)
                        Text("\(Self.agentDisplayName(for: item.row.agent)) \(pct)%")
                            .font(VigilSettingsTypography.captionMedium)
                            .monospacedDigit()
                            .foregroundStyle(VigilSettingsTheme.bodyEmphasis)
                        Text("(\(formatTokens(item.burn)))")
                            .font(VigilSettingsTypography.code)
                            .monospacedDigit()
                            .foregroundStyle(VigilSettingsTheme.metaText)
                    }
                }
                Spacer(minLength: 0)
            }
        }
    }

    /// 最大余数法（Hamilton 方法）确保各 Agent 整数百分比在总消耗 > 0 时严格相加等于 100%。
    private func roundedPercentagesSummingTo100(_ values: [Int]) -> [Int] {
        let total = values.reduce(0) { $0 + max(0, $1) }
        guard total > 0, !values.isEmpty else {
            return Array(repeating: 0, count: values.count)
        }

        var floors = [Int](repeating: 0, count: values.count)
        var remainders: [(index: Int, remainder: Double, value: Int)] = []
        var floorSum = 0

        for (index, raw) in values.enumerated() {
            let value = max(0, raw)
            let exact = Double(value) / Double(total) * 100.0
            let floored = Int(floor(exact))
            floors[index] = floored
            floorSum += floored
            if value > 0 {
                remainders.append((index: index, remainder: exact - Double(floored), value: value))
            }
        }

        let deficit = max(0, 100 - floorSum)
        if deficit > 0 {
            let sorted = remainders.sorted { lhs, rhs in
                if abs(lhs.remainder - rhs.remainder) > 1e-9 {
                    return lhs.remainder > rhs.remainder
                }
                if lhs.value != rhs.value {
                    return lhs.value > rhs.value
                }
                return lhs.index < rhs.index
            }
            for item in sorted.prefix(deficit) {
                floors[item.index] += 1
            }
        }

        return floors
    }

    // MARK: - 分组 3：行为启发卡区

    private var behaviorInsightsSection: some View {
        let insights = snapshot?.behaviorInsights ?? []
        let primaryActionableIndex: Int = insights.firstIndex(where: { insight in
            if insight.actionKind == "enable_playbook",
               let resolved = resolvePlaybookAction(playbookId: insight.recommendedPlaybookId),
               resolved.alreadyEnabledAll {
                return false
            }
            return true
        }) ?? 0

        return VigilSettingsSection("行为启发与省 Token 机会") {
            if insights.isEmpty {
                HStack(alignment: .center, spacing: 10) {
                    Image(systemName: snapshot?.status == .ready ? "checkmark.seal.fill" : "waveform.path.ecg")
                        .font(VigilSettingsTypography.sectionTitle)
                        .foregroundStyle(snapshot?.status == .ready ? PulsePalette.emerald : VigilSettingsTheme.metaText)

                    VStack(alignment: .leading, spacing: 3) {
                        Text(
                            snapshot?.status == .ready
                                ? "当前周期内未发现显著的高耗浪费模式"
                                : (isAnalyzing ? "正在提炼近期高耗行为启发…" : "等待生成行为启发报告")
                        )
                        .font(VigilSettingsTypography.rowTitle)
                        .foregroundStyle(VigilSettingsTheme.rowTitle)

                        Text(
                            snapshot?.status == .ready
                                ? "你的上下文控制、缓存复用与工具调用节奏很稳健。"
                                : "扫描完成后将自动归类可落地的省 Token 策略与个人习惯优化。"
                        )
                        .font(VigilSettingsTypography.body)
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
                    behaviorInsightRow(insight, isPrimaryFocus: index == primaryActionableIndex)
                }
            }
        }
    }

    private func behaviorInsightRow(_ insight: BehaviorInsightCard, isPrimaryFocus: Bool) -> some View {
        let dotColor = severityColor(insight.severity)
        let extraClue = extractExtraEvidenceClue(from: insight.evidence)
        let linkedPlaybook = insight.actionKind == "enable_playbook"
            ? resolvePlaybookAction(playbookId: insight.recommendedPlaybookId)
            : nil

        return HStack(alignment: .center, spacing: 14) {
            VStack(alignment: .leading, spacing: 6) {
                HStack(alignment: .center, spacing: 8) {
                    Circle()
                        .fill(dotColor)
                        .frame(width: 7, height: 7)

                    Text(insight.title)
                        .font(VigilSettingsTypography.cardTitle)
                        .foregroundStyle(VigilSettingsTheme.cardTitle)
                        .lineLimit(1)

                    if insight.affectedTaskCount > 0 {
                        VigilSoftTag(
                            title: "影响 \(insight.affectedTaskCount) 个任务",
                            tint: VigilSettingsTheme.rowDescription,
                            fillOpacity: 0.06
                        )
                        .monospacedDigit()
                    }

                    if insight.estimatedSaveableBurnTokens > 0 {
                        VigilSoftTag(
                            title: "预计可省 \(formatTokens(insight.estimatedSaveableBurnTokens))",
                            tint: PulsePalette.emerald,
                            fillOpacity: 0.14
                        )
                        .monospacedDigit()
                    }

                    Spacer(minLength: 0)
                }

                if !insight.suggestion.isEmpty {
                    Text(humanizeBurnText(insight.suggestion))
                        .font(VigilSettingsTypography.body)
                        .foregroundStyle(VigilSettingsTheme.bodyEmphasis)
                        .lineSpacing(2)
                        .fixedSize(horizontal: false, vertical: true)
                }

                if linkedPlaybook != nil || extraClue != nil {
                    HStack(spacing: 8) {
                        if let linked = linkedPlaybook {
                            Text("关联策略：\(linked.playbookTitle)")
                                .font(VigilSettingsTypography.captionMedium)
                                .foregroundStyle(PulsePalette.sky.opacity(0.88))
                                .lineLimit(1)
                        }
                        if let clue = extraClue {
                            Text(clue)
                                .font(VigilSettingsTypography.code)
                                .monospacedDigit()
                                .foregroundStyle(VigilSettingsTheme.metaText)
                                .lineLimit(1)
                                .truncationMode(.middle)
                        }
                    }
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)

            insightActionButton(for: insight, isPrimaryFocus: isPrimaryFocus)
                .fixedSize()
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
                    .replacingOccurrences(of: "典型工具:", with: "典型工具：")
                    .replacingOccurrences(of: "典型目标:", with: "典型目标：")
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
    private func playbookActionControl(playbookId: String?, isPrimaryFocus: Bool) -> some View {
        if let resolved = resolvePlaybookAction(playbookId: playbookId) {
            if resolved.alreadyEnabledAll {
                HStack(spacing: 6) {
                    VigilStatusBadge(title: "策略已开启", tint: PulsePalette.emerald)
                    VigilGhostLinkButton(
                        title: "去查看",
                        icon: "arrow.right"
                    ) {
                        navigation.focusPlaybook(playbookId)
                    }
                }
            } else {
                VigilActionButton(
                    title: "去配置策略",
                    icon: "slider.horizontal.3",
                    tone: isPrimaryFocus ? .accent : .neutral
                ) {
                    navigation.focusPlaybook(playbookId)
                }
                .help("跳转并展开「\(resolved.playbookTitle)」，查看说明后自行选择要挂载的 Agent")
            }
        } else {
            VigilActionButton(
                title: "去配置策略",
                icon: "slider.horizontal.3",
                tone: isPrimaryFocus ? .accent : .neutral
            ) {
                navigation.focusPlaybook(playbookId)
            }
        }
    }

    @ViewBuilder
    private func insightActionButton(for insight: BehaviorInsightCard, isPrimaryFocus: Bool) -> some View {
        switch insight.actionKind {
        case "enable_playbook":
            playbookActionControl(playbookId: insight.recommendedPlaybookId, isPrimaryFocus: isPrimaryFocus)
        case "distill_asset":
            VigilActionButton(
                title: "去经验沉淀",
                icon: "sparkles",
                tone: isPrimaryFocus ? .accent : .neutral
            ) {
                navigation.openExperienceDistill()
            }
        default:
            viewTypicalTasksButton(for: insight, isPrimaryFocus: isPrimaryFocus)
        }
    }

    private func viewTypicalTasksButton(for insight: BehaviorInsightCard, isPrimaryFocus: Bool) -> some View {
        VigilActionButton(
            title: "查看典型任务",
            icon: "magnifyingglass",
            tone: isPrimaryFocus ? .accent : .neutral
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
                                    .font(VigilSettingsTypography.captionMedium)
                                    .lineLimit(1)
                                Image(systemName: "xmark.circle.fill")
                                    .font(VigilSettingsTypography.captionStrong)
                            }
                            .foregroundStyle(PulsePalette.sky)
                            .padding(.horizontal, 9)
                            .padding(.vertical, 4)
                            .background(
                                Capsule(style: .continuous)
                                    .fill(PulsePalette.sky.opacity(0.14))
                            )
                        }
                        .buttonStyle(.plain)
                        .focusable(false)
                        .focusEffectDisabled()
                    }

                    Spacer(minLength: 8)

                    Text("共 \(tasks.count) 个任务")
                        .font(VigilSettingsTypography.caption)
                        .monospacedDigit()
                        .foregroundStyle(VigilSettingsTheme.metaText)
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
                    .font(VigilSettingsTypography.body)
                    .foregroundStyle(VigilSettingsTheme.rowDescription)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(.horizontal, 16)
                    .padding(.vertical, 16)
                } else {
                    LazyVStack(alignment: .leading, spacing: 0) {
                        ForEach(tasks) { task in
                            VigilSettingsDivider()
                            taskRow(task)
                        }
                    }
                }
            }
        }
    }

    private func taskRow(_ task: TaskCostUnit) -> some View {
        let isExpanded = expandedTaskIds.contains(task.taskId)
        let totalBurn = task.totalBurnInput + task.totalBurnOutput
        let inlineFindings = task.findings.count <= 2 ? task.findings : []
        let overflowFindings = task.findings.count > 2 ? Array(task.findings.prefix(4)) : []

        return VStack(alignment: .leading, spacing: 0) {
            Button {
                toggleTaskExpanded(task.taskId)
            } label: {
                VStack(alignment: .leading, spacing: 6) {
                    // 首行：Agent 品牌小标 + 项目名 + 任务原话 + 规模元信息 + 子代理徽章
                    HStack(alignment: .center, spacing: 7) {
                        AgentLogoView(agentType: task.agent, isProcessing: false, size: 15)

                        Text(projectDisplayName(task.projectKey))
                            .font(VigilSettingsTypography.captionStrong)
                            .foregroundStyle(VigilSettingsTheme.bodyEmphasis)
                            .lineLimit(1)
                            .fixedSize(horizontal: true, vertical: false)

                        Text(task.intentTitle.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? "未命名任务" : task.intentTitle)
                            .font(VigilSettingsTypography.rowTitle)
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
                            .font(VigilSettingsTypography.captionStrong)
                            .foregroundStyle(VigilSettingsTheme.metaText)
                    }

                    // 次行：纯单行指标条 + 至多 2 个内联病灶短标签（保证多数行维持整齐双行高度）
                    HStack(alignment: .center, spacing: 6) {
                        Text("新消耗 \(formatTokens(totalBurn))")
                            .font(VigilSettingsTypography.codeMedium)
                            .monospacedDigit()
                            .foregroundStyle(VigilSettingsTheme.rowTitleMuted)
                            .lineLimit(1)
                            .fixedSize(horizontal: true, vertical: false)

                        Text("(\(formatTokens(task.totalBurnInput)) 入 / \(formatTokens(task.totalBurnOutput)) 出)")
                            .font(VigilSettingsTypography.code)
                            .monospacedDigit()
                            .foregroundStyle(VigilSettingsTheme.metaText)
                            .lineLimit(1)
                            .fixedSize(horizontal: true, vertical: false)

                        Text("·")
                            .foregroundStyle(Color.white.opacity(0.25))

                        Text("缓存省下 \(formatTokens(task.totalCacheRead))")
                            .font(VigilSettingsTypography.code)
                            .monospacedDigit()
                            .foregroundStyle(VigilSettingsTheme.rowDescription)
                            .lineLimit(1)
                            .fixedSize(horizontal: true, vertical: false)

                        if task.estimatedWastedBurnTokens > 0 {
                            Text("·")
                                .foregroundStyle(Color.white.opacity(0.25))
                            Text("可省约 \(formatTokens(task.estimatedWastedBurnTokens))")
                                .font(VigilSettingsTypography.codeMedium)
                                .monospacedDigit()
                                .foregroundStyle(PulsePalette.amber)
                                .lineLimit(1)
                                .fixedSize(horizontal: true, vertical: false)
                        }

                        Text("·")
                            .foregroundStyle(Color.white.opacity(0.25))

                        Text(formatDurationMs(task.durationMs))
                            .font(VigilSettingsTypography.caption)
                            .monospacedDigit()
                            .foregroundStyle(VigilSettingsTheme.metaText)
                            .lineLimit(1)
                            .fixedSize(horizontal: true, vertical: false)

                        Spacer(minLength: 6)

                        if !inlineFindings.isEmpty {
                            HStack(spacing: 5) {
                                ForEach(Array(inlineFindings.enumerated()), id: \.offset) { _, finding in
                                    findingShortTagPill(finding)
                                }
                            }
                        }
                    }

                    // 超过 2 个病灶标签时才折到第 3 行，避免普通行出现孤立 3 行
                    if !overflowFindings.isEmpty {
                        HStack(spacing: 6) {
                            ForEach(Array(overflowFindings.enumerated()), id: \.offset) { _, finding in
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
        let title = task.mutatedFiles.isEmpty
            ? "只读"
            : "改 \(task.mutatedFiles.count) 文件"

        return Text(title)
            .font(VigilSettingsTypography.caption)
            .monospacedDigit()
            .foregroundStyle(VigilSettingsTheme.metaText)
            .fixedSize()
    }

    private func subagentCountBadge(total: Int, failed: Int) -> some View {
        let hasFailure = failed > 0
        let label = hasFailure ? "\(total) 子代理（\(failed) 失败）" : "\(total) 子代理"
        let tint = hasFailure ? PulsePalette.amber : VigilSettingsTheme.bodyEmphasis

        return VigilSoftTag(
            title: label,
            tint: tint,
            fillOpacity: hasFailure ? 0.13 : 0.06
        )
        .monospacedDigit()
    }

    private func findingShortTagPill(_ finding: CostWasteFinding) -> some View {
        let isHigh = finding.severity == "high" || finding.severity == "critical"
        let tint = isHigh ? PulsePalette.amber : VigilSettingsTheme.rowDescription
        return VigilSoftTag(
            title: shortFindingLabel(for: finding),
            tint: tint,
            fillOpacity: isHigh ? 0.12 : 0.06
        )
    }

    // MARK: - 单任务深度解剖展开区（轻分隔线分层，无嵌套大卡片）

    private func taskAnatomyDetails(_ task: TaskCostUnit) -> some View {
        let topTools = Array(task.topTools.prefix(5))
        let keyTurns = selectKeyTurns(from: task.turnTimeline)
        let amplifiedCacheFindings = task.findings.filter { $0.amplifiedCacheTokens > 0 }
        let hasDeveloperDetails = !topTools.isEmpty || !keyTurns.isEmpty || !amplifiedCacheFindings.isEmpty

        return VStack(alignment: .leading, spacing: 12) {
            Rectangle()
                .fill(VigilSettingsTheme.rowDivider)
                .frame(height: 1)

            // 1. 默认高亮展示：浪费主因与改进建议
            if !task.findings.isEmpty {
                VStack(alignment: .leading, spacing: 8) {
                    HStack(spacing: 6) {
                        Image(systemName: "lightbulb.max.fill")
                            .font(VigilSettingsTypography.captionStrong)
                            .foregroundStyle(PulsePalette.amber)
                        Text("浪费主因与改进建议")
                            .font(VigilSettingsTypography.subsectionTitle)
                            .tracking(0.3)
                            .foregroundStyle(PulsePalette.amber)
                    }

                    ForEach(task.findings) { finding in
                        findingDetailRow(finding)
                    }
                }
                .padding(.horizontal, 12)
                .padding(.vertical, 10)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(
                    RoundedRectangle(cornerRadius: VigilSettingsRadius.control, style: .continuous)
                        .fill(PulsePalette.amber.opacity(0.06))
                        .overlay(
                            RoundedRectangle(cornerRadius: VigilSettingsRadius.control, style: .continuous)
                                .stroke(PulsePalette.amber.opacity(0.18), lineWidth: 1)
                        )
                )
            }

            // 2. 子任务调用树（仅 subagents 非空时展示）
            if !task.subagents.isEmpty {
                if !task.findings.isEmpty {
                    lightHairline
                }

                VStack(alignment: .leading, spacing: 7) {
                    anatomySubheader("子任务派发明细（\(task.subagents.count) 次）")

                    ForEach(task.subagents) { node in
                        subagentDetailRow(node)
                    }
                }
            }

            // 3. 偏研发调试明细默认折叠
            if hasDeveloperDetails {
                if !task.findings.isEmpty || !task.subagents.isEmpty {
                    lightHairline
                }

                DisclosureGroup(isExpanded: devDetailsExpandedBinding(for: task.taskId)) {
                    VStack(alignment: .leading, spacing: 10) {
                        if !topTools.isEmpty {
                            VStack(alignment: .leading, spacing: 6) {
                                anatomySubheader("高频工具密度（输出 KB）")

                                ForEach(topTools) { toolRow in
                                    HStack(spacing: 10) {
                                        Text(toolRow.tool)
                                            .font(VigilSettingsTypography.codeMedium)
                                            .foregroundStyle(VigilSettingsTheme.rowTitleMuted)
                                            .frame(minWidth: 110, alignment: .leading)
                                            .lineLimit(1)

                                        Text("\(toolRow.calls) 次")
                                            .font(VigilSettingsTypography.captionMedium)
                                            .monospacedDigit()
                                            .foregroundStyle(VigilSettingsTheme.rowDescription)
                                            .frame(width: 52, alignment: .trailing)

                                        Text("均耗 \(formatTokens(toolRow.avgBurnPerCall))")
                                            .font(VigilSettingsTypography.caption)
                                            .monospacedDigit()
                                            .foregroundStyle(VigilSettingsTheme.rowDescription)
                                            .frame(width: 88, alignment: .trailing)

                                        Text("输出 \(formatBytes(toolRow.totalResultBytes))")
                                            .font(VigilSettingsTypography.caption)
                                            .monospacedDigit()
                                            .foregroundStyle(VigilSettingsTheme.metaText)

                                        Spacer(minLength: 0)
                                    }
                                }
                            }
                        }

                        if !keyTurns.isEmpty {
                            if !topTools.isEmpty {
                                lightHairline
                            }

                            VStack(alignment: .leading, spacing: 6) {
                                anatomySubheader("高耗拐点轮次")

                                ForEach(keyTurns) { turn in
                                    turnDetailRow(turn)
                                }
                            }
                        }

                        if !amplifiedCacheFindings.isEmpty {
                            if !topTools.isEmpty || !keyTurns.isEmpty {
                                lightHairline
                            }

                            VStack(alignment: .leading, spacing: 5) {
                                anatomySubheader("缓存放大细节")

                                ForEach(amplifiedCacheFindings) { finding in
                                    HStack(spacing: 8) {
                                        Text(finding.title)
                                            .font(VigilSettingsTypography.captionMedium)
                                            .foregroundStyle(VigilSettingsTheme.rowTitleMuted)
                                            .lineLimit(1)

                                        Text("缓存放大 \(formatTokens(finding.amplifiedCacheTokens))")
                                            .font(VigilSettingsTypography.code)
                                            .monospacedDigit()
                                            .foregroundStyle(VigilSettingsTheme.metaText)

                                        Spacer(minLength: 0)
                                    }
                                }
                            }
                        }
                    }
                    .padding(.top, 8)
                } label: {
                    Text("查看开发者调用明细")
                        .font(VigilSettingsTypography.captionStrong)
                        .foregroundStyle(VigilSettingsTheme.metaText)
                }
                .focusable(false)
                .focusEffectDisabled()
            }

            if task.findings.isEmpty && task.subagents.isEmpty && !hasDeveloperDetails {
                Text("该任务暂无更多拆解明细。")
                    .font(VigilSettingsTypography.body)
                    .foregroundStyle(VigilSettingsTheme.rowDescription)
            }
        }
        .padding(.horizontal, 16)
        .padding(.bottom, 14)
        .background(VigilSettingsTheme.insetSurface)
    }

    private func devDetailsExpandedBinding(for taskId: String) -> Binding<Bool> {
        Binding(
            get: { expandedDevDetailsTaskIds.contains(taskId) },
            set: { expanded in
                if expanded {
                    expandedDevDetailsTaskIds.insert(taskId)
                } else {
                    expandedDevDetailsTaskIds.remove(taskId)
                }
            }
        )
    }

    private func anatomySubheader(_ title: String) -> some View {
        Text(title)
            .font(VigilSettingsTypography.subsectionTitle)
            .tracking(0.3)
            .foregroundStyle(VigilSettingsTheme.subsectionTitle)
            .padding(.top, 4)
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
                        .font(VigilSettingsTypography.controlStrong)
                        .foregroundStyle(VigilSettingsTheme.rowTitle)

                    if finding.wastedBurnTokens > 0 {
                        Text("约浪费 \(formatTokens(finding.wastedBurnTokens))")
                            .font(VigilSettingsTypography.captionMedium)
                            .monospacedDigit()
                            .foregroundStyle(PulsePalette.amber)
                    }
                }

                if !finding.summary.isEmpty {
                    Text(humanizeBurnText(finding.summary))
                        .font(VigilSettingsTypography.body)
                        .foregroundStyle(VigilSettingsTheme.bodyEmphasis)
                        .lineSpacing(2)
                        .fixedSize(horizontal: false, vertical: true)
                }

                if let tip = nonEmpty(finding.habitTip) {
                    Text("优化建议：\(humanizeBurnText(tip))")
                        .font(VigilSettingsTypography.body)
                        .foregroundStyle(PulsePalette.emerald.opacity(0.90))
                        .lineSpacing(2)
                        .fixedSize(horizontal: false, vertical: true)
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)

            if finding.actionKind == "enable_playbook" {
                playbookActionControl(playbookId: finding.recommendedPlaybookId, isPrimaryFocus: false)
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

    private func subagentDetailRow(_ node: TaskSubagentNode) -> some View {
        let nodeBurn = node.burnInput + node.burnOutput
        let statusTint = node.failed ? PulsePalette.amber : PulsePalette.emerald
        let statusTitle = node.failed ? "失败" : "正常"

        return VStack(alignment: .leading, spacing: 3) {
            HStack(spacing: 8) {
                Text(Self.agentDisplayName(for: node.agent))
                    .font(VigilSettingsTypography.captionStrong)
                    .foregroundStyle(VigilSettingsTheme.rowTitleMuted)

                if !node.sourceKind.isEmpty {
                    Text(localizedSourceKind(node.sourceKind))
                        .font(VigilSettingsTypography.captionMedium)
                        .foregroundStyle(VigilSettingsTheme.metaText)
                }

                if let model = nonEmpty(node.model) {
                    Text(model)
                        .font(VigilSettingsTypography.code)
                        .foregroundStyle(VigilSettingsTheme.metaText)
                        .lineLimit(1)
                        .truncationMode(.middle)
                }

                Spacer(minLength: 6)

                Text("\(node.turns) 轮")
                    .font(VigilSettingsTypography.caption)
                    .monospacedDigit()
                    .foregroundStyle(VigilSettingsTheme.rowDescription)

                Text("消耗 \(formatTokens(nodeBurn))")
                    .font(VigilSettingsTypography.captionMedium)
                    .monospacedDigit()
                    .foregroundStyle(VigilSettingsTheme.bodyEmphasis)

                Text(formatDurationMs(node.durationMs))
                    .font(VigilSettingsTypography.caption)
                    .monospacedDigit()
                    .foregroundStyle(VigilSettingsTheme.metaText)

                VigilSoftTag(
                    title: statusTitle,
                    tint: statusTint,
                    fillOpacity: 0.13
                )
            }

            if !node.duplicateReadFiles.isEmpty {
                let names = node.duplicateReadFiles.map { shortFileName($0) }.joined(separator: "、")
                Text("重复读取文件：\(names)")
                    .font(VigilSettingsTypography.caption)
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
                .font(VigilSettingsTypography.codeMedium)
                .monospacedDigit()
                .foregroundStyle(VigilSettingsTheme.bodyEmphasis)
                .frame(width: 34, alignment: .leading)

            Text("上下文 \(formatTokens(turn.contextSize)) (\(deltaPrefix)\(formatTokens(turn.contextDelta)))")
                .font(VigilSettingsTypography.captionMedium)
                .monospacedDigit()
                .foregroundStyle(turn.contextDelta >= 15_000 ? PulsePalette.amber : VigilSettingsTheme.bodyEmphasis)
                .fixedSize()

            Text("本轮 \(formatTokens(turnBurn))")
                .font(VigilSettingsTypography.caption)
                .monospacedDigit()
                .foregroundStyle(VigilSettingsTheme.rowDescription)
                .fixedSize()

            if !turn.toolNames.isEmpty {
                Text(turn.toolNames.prefix(3).joined(separator: ", "))
                    .font(VigilSettingsTypography.code)
                    .foregroundStyle(VigilSettingsTheme.metaText)
                    .lineLimit(1)
                    .truncationMode(.tail)
            }

            Spacer(minLength: 4)

            if !turn.flags.isEmpty {
                HStack(spacing: 4) {
                    ForEach(Array(turn.flags.prefix(2).enumerated()), id: \.offset) { _, flag in
                        VigilSoftTag(
                            title: localizedTurnFlag(flag),
                            tint: PulsePalette.amber,
                            fillOpacity: 0.12
                        )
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
            return VigilSettingsTheme.metaText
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
