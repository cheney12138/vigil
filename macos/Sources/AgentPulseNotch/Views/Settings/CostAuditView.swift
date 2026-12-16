import SwiftUI

// ============================================================================
// CostAuditView — 「省时防浪费」运行时护栏中心与历史消耗参考
//
// 设计与渲染红线：
// 1. 全文件严禁使用 `.blur(...)`、`.compositingGroup()`、`.transition(.move(edge: .top))` 与 `matchedGeometryEffect`；
// 2. 零黑话（急诊室心电图原则），无英文 eyebrow 标签，无渐变文字，无 emoji 图标；
// 3. 严格复用 Vigil 设置组件与四色语义体系；
// 4. 所有动效响应 `@Environment(\.accessibilityReduceMotion)`，所有交互控件 `.focusable(false).focusEffectDisabled()`。
// ============================================================================

private enum CostAuditSubView: String, CaseIterable, Hashable {
    case consumption
    case sessionHygieneAudit

    var title: String {
        switch self {
        case .consumption: return "消耗分析"
        case .sessionHygieneAudit: return "会话清理与重开记录"
        }
    }
}

private enum CostAuditSortMode: String, CaseIterable, Hashable {
    case wasteFirst
    case totalFirst

    var title: String {
        switch self {
        case .wasteFirst: return "按浪费优先"
        case .totalFirst: return "按总消耗优先"
        }
    }
}

private struct ActiveInsightFilter: Equatable {
    let kind: String
    let label: String
    let sampleTaskIds: Set<String>
}

private struct ResolvedPanoramaMetrics {
    let inputTokens: Int
    let outputTokens: Int
    let cacheRead: Int
    let cacheWrite: Int
    let wastedTokens: Int
    let cacheCliffTokens: Int
    let actionableWasteTokens: Int
    let cacheHitPct: Int?
    let wasteRatio: Double
    let affectedTaskCount: Int
    let subagentCallCount: Int
    let subagentTokens: Int
    let costUsd: Double?
}

struct CostAuditView: View {
    let store: PulseStore
    let navigation: SettingsNavigationModel
    var showPageHeader: Bool = false

    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var selectedSubView: CostAuditSubView = .consumption
    @State private var selectedDays: Int = 7
    @State private var selectedAgentFilter: String? = nil
    @State private var sortMode: CostAuditSortMode = .wasteFirst
    @State private var activeInsightFilter: ActiveInsightFilter? = nil
    @State private var expandedTaskIds: Set<String> = []
    @State private var expandedDevDetailsTaskIds: Set<String> = []
    @State private var isHistoryDetailsExpanded: Bool = false

    private static let dayOptions: [Int] = [7, 14, 30]
    private static let guardrailInsightKinds: Set<String> = [
        "cache_cliff",
        "subagent_redundancy",
        "rework_trap_tax",
    ]

    private var snapshot: CostAuditSnapshot? {
        store.costAudit
    }

    private var isAnalyzing: Bool {
        snapshot?.status == .analyzing
    }

    private var scorecard: EfficiencyGuardScorecard {
        snapshot?.guardrailScorecard ?? EfficiencyGuardScorecard()
    }

    private var opportunities: [EfficiencyGuardOpportunity] {
        snapshot?.guardrailOpportunities ?? []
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

    private var activeGuardCount: Int {
        [
            store.preventRepeatLargeReadEnabled,
            store.preventRunawayCommandEnabled,
            store.coldCacheAlertEnabled,
        ].filter { $0 }.count
    }

    private func opportunity(for guardId: String) -> EfficiencyGuardOpportunity? {
        opportunities.first(where: { $0.guardId == guardId })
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
            case .totalFirst:
                let lhsTotal = lhs.totalBurnInput + lhs.totalBurnOutput
                let rhsTotal = rhs.totalBurnInput + rhs.totalBurnOutput
                if lhsTotal != rhsTotal {
                    return lhsTotal > rhsTotal
                }
                return lhs.estimatedWastedBurnTokens > rhs.estimatedWastedBurnTokens
            }
        }
    }

    private var panoramaMetrics: ResolvedPanoramaMetrics {
        guard let snap = snapshot else {
            return ResolvedPanoramaMetrics(
                inputTokens: 0,
                outputTokens: 0,
                cacheRead: 0,
                cacheWrite: 0,
                wastedTokens: 0,
                cacheCliffTokens: 0,
                actionableWasteTokens: 0,
                cacheHitPct: nil,
                wasteRatio: 0,
                affectedTaskCount: 0,
                subagentCallCount: 0,
                subagentTokens: 0,
                costUsd: nil
            )
        }

        if let selectedAgentFilter,
           let row = snap.byAgent.first(where: { $0.agent == selectedAgentFilter }) {
            let tasksForAgent = agentFilteredTasks
            let totalUsage = row.burnInput + row.burnOutput
            let wasteRatio = totalUsage > 0
                ? Double(row.estimatedWastedBurnTokens) / Double(totalUsage)
                : 0
            let affectedCount = tasksForAgent.filter {
                $0.estimatedWastedBurnTokens > 0 || !$0.findings.isEmpty
            }.count
            let subagentTokens = tasksForAgent.reduce(0) { $0 + $1.subagentBurnTokens }
            let costs = tasksForAgent.compactMap(\.costUsd)
            let costUsd: Double? = costs.isEmpty ? nil : costs.reduce(0, +)
            let totalInput = row.burnInput + row.cacheRead + row.cacheWrite
            let cacheHitPct: Int? = totalInput > 0
                ? Int((Double(row.cacheRead) / Double(totalInput) * 100).rounded())
                : nil
            let (cliffWasted, actionableWasted) = splitAgentTaskWaste(
                tasks: tasksForAgent,
                totalWasted: row.estimatedWastedBurnTokens
            )
            return ResolvedPanoramaMetrics(
                inputTokens: row.burnInput,
                outputTokens: row.burnOutput,
                cacheRead: row.cacheRead,
                cacheWrite: row.cacheWrite,
                wastedTokens: row.estimatedWastedBurnTokens,
                cacheCliffTokens: cliffWasted,
                actionableWasteTokens: actionableWasted,
                cacheHitPct: cacheHitPct,
                wasteRatio: wasteRatio,
                affectedTaskCount: affectedCount > 0 ? affectedCount : row.taskCount,
                subagentCallCount: row.subagentCallCount,
                subagentTokens: subagentTokens,
                costUsd: costUsd
            )
        }

        let affectedCount = allTasks.filter {
            $0.estimatedWastedBurnTokens > 0 || !$0.findings.isEmpty
        }.count
        let totalInput = snap.totals.burnInput + snap.totals.cacheRead + snap.totals.cacheWrite
        let cacheHitPct: Int? = totalInput > 0
            ? Int((Double(snap.totals.cacheRead) / Double(totalInput) * 100).rounded())
            : nil
        let rawCliffTokens = snap.behaviorInsights.first(where: { $0.kind == "cache_cliff" })?.estimatedSaveableBurnTokens ?? 0
        let cacheCliffTokens = min(snap.totals.estimatedWastedBurnTokens, max(0, rawCliffTokens))
        let actionableWasteTokens = max(0, snap.totals.estimatedWastedBurnTokens - cacheCliffTokens)
        return ResolvedPanoramaMetrics(
            inputTokens: snap.totals.burnInput,
            outputTokens: snap.totals.burnOutput,
            cacheRead: snap.totals.cacheRead,
            cacheWrite: snap.totals.cacheWrite,
            wastedTokens: snap.totals.estimatedWastedBurnTokens,
            cacheCliffTokens: cacheCliffTokens,
            actionableWasteTokens: actionableWasteTokens,
            cacheHitPct: cacheHitPct,
            wasteRatio: snap.totals.wasteRatio,
            affectedTaskCount: affectedCount > 0 ? affectedCount : snap.totals.taskCount,
            subagentCallCount: snap.totals.subagentCallCount,
            subagentTokens: snap.totals.subagentBurnTokens,
            costUsd: snap.totals.costUsd
        )
    }

    private func splitAgentTaskWaste(tasks: [TaskCostUnit], totalWasted: Int) -> (cliffWasted: Int, actionableWasted: Int) {
        guard totalWasted > 0 else { return (0, 0) }
        guard !tasks.isEmpty else { return (0, totalWasted) }

        var totalTaskCliff = 0
        var totalTaskNonCliff = 0
        for task in tasks {
            let taskWaste = max(0, task.estimatedWastedBurnTokens)
            guard taskWaste > 0 else { continue }
            let cliffFindings = task.findings
                .filter { $0.kind == "cache_cliff" }
                .reduce(0) { $0 + max(0, $1.wastedBurnTokens) }
            let taskCliff = min(taskWaste, cliffFindings)
            totalTaskCliff += taskCliff
            totalTaskNonCliff += max(0, taskWaste - taskCliff)
        }

        if totalTaskCliff == 0 && totalTaskNonCliff == 0 {
            return (0, totalWasted)
        }
        let cliffWasted = min(totalWasted, totalTaskCliff)
        let actionableWasted = min(max(0, totalWasted - cliffWasted), totalTaskNonCliff)
        return (cliffWasted, actionableWasted)
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            if showPageHeader {
                SettingsPageHeader(title: "省时防浪费")
            }

            VStack(alignment: .leading, spacing: 0) {
                topToolbarSection

                if selectedSubView == .consumption {
                    scorecardSection
                }
            }
            .settingsTourAnchor(.costControls)

            switch selectedSubView {
            case .consumption:
                if !scorecard.recentHits.isEmpty {
                    VigilCollapsibleSection(
                        "最近拦截记录",
                        summary: "\(scorecard.recentHits.count) 条记录",
                        topPadding: 10
                    ) {
                        recentHitsList(Array(scorecard.recentHits.prefix(5)))
                    }
                }

                guardrailsSection
                overloadPeekSettingsSection
                historyDetailsSection

            case .sessionHygieneAudit:
                SessionHygieneAuditView(store: store, showHeaderControls: false)
            }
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

    // MARK: - 顶部合并栏（子 Tab + 时间窗 + 刷新同行）

    private var topToolbarSection: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(alignment: .center, spacing: 10) {
                VigilSegmentedPicker(
                    options: CostAuditSubView.allCases,
                    selection: selectedSubView,
                    titleForOption: \.title,
                    expands: false
                ) { subView in
                    selectedSubView = subView
                }

                Spacer(minLength: 8)

                switch selectedSubView {
                case .consumption:
                    if isAnalyzing {
                        HStack(spacing: 6) {
                            ProgressView()
                                .controlSize(.small)
                            Text("统计中…")
                                .font(VigilSettingsTypography.captionMedium)
                                .foregroundStyle(VigilSettingsTheme.rowDescription)
                        }
                    } else if let updatedAt = snapshot?.updatedAt, updatedAt > 0 {
                        Text("更新于 \(formattedTime(updatedAt))")
                            .font(VigilSettingsTypography.caption)
                            .monospacedDigit()
                            .foregroundStyle(VigilSettingsTheme.metaText)
                            .lineLimit(1)
                    }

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

                    VigilActionButton(
                        title: isAnalyzing ? "统计中…" : "刷新",
                        icon: isAnalyzing ? "hourglass" : "arrow.clockwise",
                        tone: .neutral,
                        compact: true
                    ) {
                        store.refreshCostAudit(days: selectedDays, sync: true)
                    }
                    .disabled(isAnalyzing)
                    .opacity(isAnalyzing ? 0.65 : 1.0)
                    .help("刷新近 \(selectedDays) 天防浪费与消耗统计")

                case .sessionHygieneAudit:
                    Image(systemName: "info.circle")
                        .font(VigilSettingsTypography.caption)
                        .foregroundStyle(Color.white.opacity(0.38))
                        .help("按会话追踪每次上下文压缩与开新窗建议的实际效果，校准提醒阈值并识别误报。")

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
                }
            }

            if selectedSubView == .consumption, snapshot?.status == .error {
                HStack(spacing: 8) {
                    Image(systemName: "exclamationmark.triangle.fill")
                        .font(VigilSettingsTypography.controlStrong)
                        .foregroundStyle(PulsePalette.amber)
                    Text(sanitizeJargon(snapshot?.errorMessage ?? "近期记录统计未完成，请稍后重试。"))
                        .font(VigilSettingsTypography.body)
                        .foregroundStyle(PulsePalette.amber.opacity(0.95))
                        .fixedSize(horizontal: false, vertical: true)
                }
                .padding(.horizontal, 12)
                .padding(.vertical, 8)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(
                    RoundedRectangle(cornerRadius: VigilSettingsRadius.control, style: .continuous)
                        .fill(PulsePalette.amber.opacity(0.08))
                )
            }
        }
        .padding(.top, showPageHeader ? 10 : 0)
    }

    // MARK: - 区块一：防浪费实效（顶部核心成绩单）

    private var scorecardSection: some View {
        let card = scorecard
        let totalOpp = opportunities.reduce(0) { $0 + max(0, $1.historicalCount) }
        let metrics = panoramaMetrics
        let cmdAndLoopCount = card.runawayCommandIntercepts + card.errorLoopBrakeIntercepts

        let interceptSubtitle: String = {
            if card.totalIntercepts > 0 {
                return "少读 \(card.repeatLargeReadIntercepts) 份 · 拦慢命令 \(cmdAndLoopCount) 次"
            }
            if activeGuardCount > 0 {
                return "等待首次拦截"
            }
            if totalOpp > 0 {
                return "近 \(selectedDays) 天发现 \(totalOpp) 处可拦截"
            }
            return "开启规则后自动拦截"
        }()

        let middleColumn: (title: String, value: String, tint: Color, subtitle: String, tooltip: String?) = {
            if card.totalIntercepts > 0 {
                return (
                    title: "预计省下等待",
                    value: "约 \(formattedMinutes(card.estimatedSavedMinutes))",
                    tint: PulsePalette.emerald,
                    subtitle: "拦截冗余上下文 \(formatTokens(card.estimatedSavedTokens))",
                    tooltip: "按已拦截的大文件读取体积与慢命令历史耗时折算"
                )
            }
            if let hitPct = metrics.cacheHitPct {
                if metrics.actionableWasteTokens > 0 {
                    return (
                        title: "可优化空间",
                        value: "可省 \(formatTokens(metrics.actionableWasteTokens))",
                        tint: PulsePalette.amber,
                        subtitle: "来自减少返工与重复读",
                        tooltip: "不含自然停顿导致的缓存过期重算，仅统计可通过规则或使用习惯减少的冗余消耗"
                    )
                }
                return (
                    title: "缓存复用正常",
                    value: "缓存命中 \(hitPct)%",
                    tint: hitPct >= 70 ? PulsePalette.emerald : PulsePalette.amber,
                    subtitle: "近 \(selectedDays) 天复用稳定",
                    tooltip: "输入缓存命中率 = 缓存读取 ÷（新输入 + 缓存读取 + 缓存写入）"
                )
            }
            return (
                title: "预计省下等待",
                value: "待统计",
                tint: VigilSettingsTheme.rowTitle,
                subtitle: "产生记录后自动计算",
                tooltip: nil
            )
        }()

        let savedReadValue: String = card.savedReadBytes > 0
            ? formatBytes(card.savedReadBytes)
            : "\(activeGuardCount)/3 规则启用"
        let savedReadTint: Color = (card.savedReadBytes > 0 || activeGuardCount > 0)
            ? PulsePalette.emerald
            : VigilSettingsTheme.rowTitle
        let savedReadSubtitle: String = card.savedReadBytes > 0
            ? "拦截重复全文读取"
            : "执行前直接拦截"

        return VigilSettingsSection("已节省资源", isFirst: true) {
            HStack(alignment: .top, spacing: 0) {
                metricColumn(
                    title: "已自动拦截",
                    value: "\(card.totalIntercepts) 次",
                    valueTint: PulsePalette.emerald,
                    badge: card.coldCacheHandoffCount > 0 ? ("建议新建会话 \(card.coldCacheHandoffCount) 次", PulsePalette.emerald) : nil,
                    subtitle: interceptSubtitle,
                    tooltip: "包含拦截重复读取大文件、慢搜索命令与连续报错重试的总次数"
                )

                verticalDivider

                metricColumn(
                    title: middleColumn.title,
                    value: middleColumn.value,
                    valueTint: middleColumn.tint,
                    badge: nil,
                    subtitle: middleColumn.subtitle,
                    tooltip: middleColumn.tooltip
                )

                verticalDivider

                metricColumn(
                    title: "少读冗余文件",
                    value: savedReadValue,
                    valueTint: savedReadTint,
                    badge: nil,
                    subtitle: savedReadSubtitle,
                    tooltip: "在工具执行前直接拦截，不改写系统提示词、不增加额外上下文负担"
                )
            }
            .padding(.vertical, 12)
        }
    }

    private func recentHitsList(_ hits: [EfficiencyGuardHitItem]) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            ForEach(hits) { hit in
                HStack(alignment: .center, spacing: 8) {
                    Text(formattedTime(hit.timestamp))
                        .font(VigilSettingsTypography.code)
                        .monospacedDigit()
                        .foregroundStyle(VigilSettingsTheme.metaText)
                        .fixedSize(horizontal: true, vertical: false)

                    VigilSoftTag(
                        title: Self.agentDisplayName(for: hit.agent),
                        tint: AgentBrand(agentType: hit.agent).accentColor,
                        fillOpacity: 0.14
                    )

                    Text(sanitizeJargon(hit.actionLabel))
                        .font(VigilSettingsTypography.captionMedium)
                        .foregroundStyle(VigilSettingsTheme.rowTitle)
                        .lineLimit(1)

                    Text(hit.targetLabel)
                        .font(VigilSettingsTypography.code)
                        .foregroundStyle(VigilSettingsTheme.metaText)
                        .lineLimit(1)
                        .truncationMode(.middle)

                    Spacer(minLength: 6)

                    if let savedBytes = hit.savedBytes, savedBytes > 0 {
                        Text("少读 \(formatBytes(savedBytes))")
                            .font(VigilSettingsTypography.caption)
                            .monospacedDigit()
                            .foregroundStyle(PulsePalette.emerald)
                    } else if hit.estimatedSavedTokens > 0 {
                        Text("省约 \(formatTokens(hit.estimatedSavedTokens))")
                            .font(VigilSettingsTypography.caption)
                            .monospacedDigit()
                            .foregroundStyle(PulsePalette.emerald)
                    }
                }
            }
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 10)
    }

    // MARK: - 区块二：运行中自动护栏

    private var guardrailsSection: some View {
        let card = scorecard
        let repeatOpp = opportunity(for: "repeat_large_read")
        let runawayOpp = opportunity(for: "runaway_command")
        let coldOpp = opportunity(for: "cold_cache_alert")

        let repeatEvidence: String? = {
            if card.repeatLargeReadIntercepts > 0 {
                let bytesPart = card.savedReadBytes > 0 ? "（少读 \(formatBytes(card.savedReadBytes))）" : ""
                return "已拦截 \(card.repeatLargeReadIntercepts) 次\(bytesPart)"
            }
            if let repeatOpp, repeatOpp.historicalCount > 0 {
                let detail = nonEmpty(repeatOpp.sampleDetail).map { " · \(sanitizeJargon($0))" } ?? ""
                return "近 \(selectedDays) 天发现 \(repeatOpp.historicalCount) 次重复读取\(detail)"
            }
            return nil
        }()

        let cmdIntercepts = card.runawayCommandIntercepts + card.errorLoopBrakeIntercepts
        let runawayEvidence: String? = {
            if cmdIntercepts > 0 {
                return "已拦截 \(cmdIntercepts) 次"
            }
            if let runawayOpp, runawayOpp.historicalCount > 0 {
                let detail = nonEmpty(runawayOpp.sampleDetail).map { " · \(sanitizeJargon($0))" } ?? ""
                return "近 \(selectedDays) 天发现 \(runawayOpp.historicalCount) 次慢命令或连续报错\(detail)"
            }
            return nil
        }()

        let coldEvidence: String? = {
            if card.coldCacheHandoffCount > 0 {
                return "已建议新建会话 \(card.coldCacheHandoffCount) 次"
            }
            if let coldOpp, coldOpp.historicalCount > 0 {
                let detail = nonEmpty(coldOpp.sampleDetail).map { " · \(sanitizeJargon($0))" } ?? ""
                return "近 \(selectedDays) 天发生 \(coldOpp.historicalCount) 次闲置续聊变慢\(detail)"
            }
            return nil
        }()

        return VigilSettingsSection("运行中自动拦截") {
            VStack(alignment: .leading, spacing: 0) {
                guardrailToggleRow(
                    title: "拦截重复读取大文件",
                    description: "未修改的大文件禁止重复读全文",
                    tooltip: "同一会话内大文件未修改时，自动拦截再次全文读取并提示只读局部行。\n覆盖：Pi · Claude · Codex · WorkBuddy · DeepSeek · Copilot",
                    evidence: repeatEvidence,
                    evidenceIsActiveHit: card.repeatLargeReadIntercepts > 0,
                    isOn: Binding(
                        get: { store.preventRepeatLargeReadEnabled },
                        set: { store.setPreventRepeatLargeReadEnabled($0) }
                    )
                )

                VigilSettingsDivider()

                guardrailToggleRow(
                    title: "拦截慢搜索与连续报错重试",
                    description: "拦截全目录慢搜与连续报错重试",
                    tooltip: "拦截未忽略大目录的全局 grep / find、整份输出大文件的 cat，以及同一命令连错 2 次后的第 3 次重复重试。\n覆盖：全部已接入工具（含 Antigravity · Pi · Claude · Codex 等）",
                    evidence: runawayEvidence,
                    evidenceIsActiveHit: cmdIntercepts > 0,
                    isOn: Binding(
                        get: { store.preventRunawayCommandEnabled },
                        set: { store.setPreventRunawayCommandEnabled($0) }
                    )
                )

                VigilSettingsDivider()

                guardrailToggleRow(
                    title: "长对话闲置变冷后提醒开新窗",
                    description: "仅在长对话闲置超时导致缓存过期后，在卡片内温和提示",
                    tooltip: "仅当超过 12 万字的对话闲置超过 10 分钟、缓存已失效时，在展开卡片内温和提示一键复制摘要开新对话，不会主动弹窗打断。\n覆盖：全部已接入工具",
                    evidence: coldEvidence,
                    evidenceIsActiveHit: card.coldCacheHandoffCount > 0,
                    isOn: Binding(
                        get: { store.coldCacheAlertEnabled },
                        set: { store.setColdCacheAlertEnabled($0) }
                    )
                )
            }
        }
    }

    private var overloadPeekSettingsSection: some View {
        VigilSettingsSection("顶栏完成条附带提示") {
            guardrailToggleRow(
                title: "上下文过载时附带换窗建议",
                description: "仅在压缩难腾出空间或连续报错时，于任务完成条底部附带建议，每会话最多一次",
                tooltip: "可与「完成后弹出简要提示」独立关闭；关闭后不会在顶栏任务完成条附带换窗建议，展开卡片内仍可按需查看。",
                evidence: nil,
                evidenceIsActiveHit: false,
                isOn: Binding(
                    get: { store.hygieneOverloadPeekEnabled },
                    set: { store.setHygieneOverloadPeekEnabled($0) }
                )
            )
        }
    }

    private func guardrailToggleRow(
        title: String,
        description: String,
        tooltip: String,
        evidence: String?,
        evidenceIsActiveHit: Bool,
        isOn: Binding<Bool>
    ) -> some View {
        let enabled = isOn.wrappedValue
        return HStack(alignment: .center, spacing: 16) {
            VStack(alignment: .leading, spacing: 4) {
                HStack(alignment: .center, spacing: 6) {
                    Text(title)
                        .font(VigilSettingsTypography.rowTitle)
                        .foregroundStyle(VigilSettingsTheme.rowTitle)
                        .lineLimit(1)

                    Image(systemName: "info.circle")
                        .font(.system(size: 11, weight: .regular))
                        .foregroundStyle(Color.white.opacity(0.38))
                }

                HStack(alignment: .center, spacing: 8) {
                    Text(description)
                        .font(VigilSettingsTypography.body)
                        .foregroundStyle(VigilSettingsTheme.rowDescription)
                        .lineLimit(1)

                    if let evidence, !evidence.isEmpty {
                        Text("·")
                            .font(VigilSettingsTypography.caption)
                            .foregroundStyle(VigilSettingsTheme.metaText)

                        HStack(alignment: .center, spacing: 4) {
                            Image(systemName: evidenceIsActiveHit ? "checkmark.shield.fill" : "waveform.path.ecg")
                                .font(VigilSettingsTypography.captionStrong)
                                .foregroundStyle(evidenceIsActiveHit ? PulsePalette.emerald : PulsePalette.amber)

                            Text(evidence)
                                .font(VigilSettingsTypography.captionMedium)
                                .monospacedDigit()
                                .foregroundStyle(evidenceIsActiveHit ? PulsePalette.emerald : VigilSettingsTheme.bodyEmphasis)
                                .lineLimit(1)
                                .truncationMode(.tail)
                        }
                    }
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .help(tooltip)

            VigilAnimatedToggle(
                isOn: enabled,
                accessibilityTitle: title
            ) { next in
                isOn.wrappedValue = next
            }
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 11)
    }

    // MARK: - 区块三：历史消耗与任务明细（次级折叠参考）

    private var historyDetailsSection: some View {
        let metrics = panoramaMetrics
        let totalCostTokens = metrics.inputTokens + metrics.outputTokens
        let costSuffix: String = {
            guard let cost = metrics.costUsd, cost > 0 else { return "" }
            return "（约 $\(String(format: "%.2f", cost))）"
        }()
        let wastedSuffix: String = {
            if metrics.actionableWasteTokens > 0 {
                return " · 可省约 \(formatTokens(metrics.actionableWasteTokens))"
            }
            return ""
        }()
        let summaryText = "近 \(selectedDays) 天新消耗 \(formatTokens(totalCostTokens))\(costSuffix) · 缓存复用 \(formatTokens(metrics.cacheRead))\(wastedSuffix)"
        let agents = snapshot?.byAgent ?? []
        let insights = snapshot?.behaviorInsights ?? []

        return VigilCollapsibleSection(
            "历史消耗与任务明细",
            summary: summaryText,
            isExpanded: $isHistoryDetailsExpanded
        ) {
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
                .padding(.horizontal, 16)
                .padding(.vertical, 8)
                VigilSettingsDivider()
            }

            panoramaBreakdownContent(metrics: metrics, agentRows: agents)

            if !insights.isEmpty {
                VigilSettingsDivider()
                VStack(alignment: .leading, spacing: 0) {
                    Text("历史常见浪费情况")
                        .font(VigilSettingsTypography.captionStrong)
                        .foregroundStyle(VigilSettingsTheme.rowDescription)
                        .padding(.horizontal, 16)
                        .padding(.top, 12)
                        .padding(.bottom, 4)

                    ForEach(Array(insights.enumerated()), id: \.element.id) { index, insight in
                        if index > 0 {
                            VigilSettingsDivider()
                        }
                        behaviorInsightRow(insight)
                    }
                }
            }

            VigilSettingsDivider()
            tasksBreakdownContent
                .id("costAuditTasksAnchor")
        }
    }

    private func panoramaBreakdownContent(metrics: ResolvedPanoramaMetrics, agentRows: [CostAuditAgentRow]) -> some View {
        let totalCostTokens = metrics.inputTokens + metrics.outputTokens
        let cacheBadge: (text: String, tint: Color)? = metrics.cacheHitPct.map { hitPct in
            ("\(hitPct)% 命中", hitPct >= 70 ? PulsePalette.emerald : PulsePalette.amber)
        }
        let actionableValue: String = (metrics.actionableWasteTokens == 0 && metrics.cacheCliffTokens > 0)
            ? "极低"
            : formatTokens(metrics.actionableWasteTokens)
        let actionableTint: Color = metrics.actionableWasteTokens > 0
            ? PulsePalette.amber
            : PulsePalette.emerald
        let actionableSubtitle = wasteSubtitle(affectedTaskCount: metrics.affectedTaskCount, primaryCause: primaryWasteCauseLabel)
        let actionableTooltip: String? = metrics.cacheCliffTokens > 0
            ? "另含停顿后自然缓存过期重算 \(formatTokens(metrics.cacheCliffTokens))，未计入可优化空间"
            : "统计重复读大文件、子任务冗余与反复返工等可通过规则或习惯优化的消耗"

        return VStack(spacing: 0) {
            HStack(alignment: .top, spacing: 0) {
                metricColumn(
                    title: "新消耗",
                    value: formatTokens(totalCostTokens),
                    valueTint: VigilSettingsTheme.rowTitle,
                    badge: nil,
                    subtitle: newUsageSubtitle(inputTokens: metrics.inputTokens, outputTokens: metrics.outputTokens, costUsd: metrics.costUsd),
                    tooltip: "新输入 + 输出 Token 总和（不含缓存读取）"
                )

                verticalDivider

                metricColumn(
                    title: "缓存复用省下",
                    value: formatTokens(metrics.cacheRead),
                    valueTint: metrics.cacheRead > 0 ? PulsePalette.emerald : VigilSettingsTheme.rowTitle,
                    badge: cacheBadge,
                    subtitle: "写入 \(formatTokens(metrics.cacheWrite))",
                    tooltip: "命中前缀缓存直接复用免重算的上下文总量"
                )

                verticalDivider

                metricColumn(
                    title: "可优化估算",
                    value: actionableValue,
                    valueTint: actionableTint,
                    badge: nil,
                    subtitle: actionableSubtitle,
                    tooltip: actionableTooltip
                )

                verticalDivider

                metricColumn(
                    title: "子任务派发",
                    value: "\(metrics.subagentCallCount) 次",
                    valueTint: VigilSettingsTheme.rowTitle,
                    badge: nil,
                    subtitle: "消耗 \(formatTokens(metrics.subagentTokens))",
                    tooltip: "并行或委派子 Agent 产生的独立调用次数与新消耗"
                )
            }
            .padding(.vertical, 12)

            if agentRows.count > 1 {
                VigilSettingsDivider()
                agentProportionStrip(rows: agentRows)
                    .padding(.horizontal, 16)
                    .padding(.vertical, 12)
            }
        }
    }

    private var primaryWasteCauseLabel: String? {
        var tokensByTitle: [String: Int] = [:]
        for task in agentFilteredTasks {
            for finding in task.findings where finding.kind != "cache_cliff" {
                let label = shortFindingLabel(for: finding)
                tokensByTitle[label, default: 0] += max(0, finding.wastedBurnTokens)
            }
        }
        if let best = tokensByTitle.max(by: { lhs, rhs in
            if lhs.value != rhs.value { return lhs.value < rhs.value }
            return lhs.key > rhs.key
        }) {
            return best.key
        }
        if let topInsight = snapshot?.behaviorInsights.first(where: { $0.kind != "cache_cliff" && !$0.title.isEmpty })?.title {
            return sanitizeJargon(topInsight)
        }
        return nil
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
        subtitle: String,
        tooltip: String? = nil
    ) -> some View {
        VStack(alignment: .leading, spacing: 5) {
            HStack(spacing: 4) {
                Text(title)
                    .font(VigilSettingsTypography.captionMedium)
                    .foregroundStyle(VigilSettingsTheme.rowDescription)
                    .lineLimit(1)

                if let tooltip, !tooltip.isEmpty {
                    Image(systemName: "info.circle")
                        .font(.system(size: 10, weight: .regular))
                        .foregroundStyle(Color.white.opacity(0.32))
                }
            }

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
        .padding(.horizontal, 16)
        .help(tooltip ?? "")
    }

    private func newUsageSubtitle(inputTokens: Int, outputTokens: Int, costUsd: Double?) -> String {
        let ioText = "输入 \(formatTokens(inputTokens)) / 输出 \(formatTokens(outputTokens))"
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
            (row: row, usage: max(0, row.burnInput + row.burnOutput))
        }
        let grandTotal = items.reduce(0) { $0 + $1.usage }
        let percentages = roundedPercentagesSummingTo100(items.map(\.usage))

        return VStack(alignment: .leading, spacing: 8) {
            if grandTotal > 0 {
                GeometryReader { proxy in
                    HStack(spacing: 2) {
                        ForEach(items.filter { $0.usage > 0 }, id: \.row.id) { item in
                            let fraction = CGFloat(item.usage) / CGFloat(grandTotal)
                            let barWidth = max(6, (proxy.size.width - CGFloat(max(0, items.count - 1)) * 2) * fraction)
                            RoundedRectangle(cornerRadius: 2, style: .continuous)
                                .fill(AgentBrand(agentType: item.row.agent).accentColor.opacity(0.86))
                                .frame(width: barWidth, height: 5)
                        }
                    }
                }
                .frame(height: 5)
            }

            HStack(spacing: 12) {
                ForEach(Array(items.enumerated()), id: \.element.row.id) { index, item in
                    let pct = percentages[index]
                    HStack(spacing: 4) {
                        Circle()
                            .fill(AgentBrand(agentType: item.row.agent).accentColor)
                            .frame(width: 6, height: 6)
                        Text("\(Self.agentDisplayName(for: item.row.agent)) \(pct)%")
                            .font(VigilSettingsTypography.captionMedium)
                            .monospacedDigit()
                            .foregroundStyle(VigilSettingsTheme.bodyEmphasis)
                        Text("(\(formatTokens(item.usage)))")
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

    // MARK: - 历史浪费模式行（无黑话、可由上方护栏解决的直接导回任务）

    private func behaviorInsightRow(_ insight: BehaviorInsightCard) -> some View {
        let dotColor = severityColor(insight.severity)
        let extraClue = extractExtraEvidenceClue(from: insight.evidence)
        let solvedByGuardrail = Self.guardrailInsightKinds.contains(insight.kind)

        return HStack(alignment: .center, spacing: 12) {
            VStack(alignment: .leading, spacing: 6) {
                HStack(alignment: .center, spacing: 8) {
                    Circle()
                        .fill(dotColor)
                        .frame(width: 6, height: 6)

                    Text(sanitizeJargon(insight.title))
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

                    if solvedByGuardrail {
                        VigilSoftTag(
                            title: "上方规则可自动拦截",
                            tint: PulsePalette.emerald,
                            fillOpacity: 0.14
                        )
                    }

                    Spacer(minLength: 0)
                }

                if !insight.suggestion.isEmpty {
                    Text(sanitizeJargon(insight.suggestion))
                        .font(VigilSettingsTypography.body)
                        .foregroundStyle(VigilSettingsTheme.bodyEmphasis)
                        .lineSpacing(3)
                        .fixedSize(horizontal: false, vertical: true)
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
            .frame(maxWidth: .infinity, alignment: .leading)

            viewInvolvedTasksButton(for: insight)
                .fixedSize()
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 12)
    }

    private func extractExtraEvidenceClue(from raw: String) -> String? {
        let cleaned = sanitizeJargon(raw).trimmingCharacters(in: .whitespacesAndNewlines)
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

    private func viewInvolvedTasksButton(for insight: BehaviorInsightCard) -> some View {
        VigilActionButton(
            title: "查看涉及任务",
            icon: "magnifyingglass",
            tone: .neutral,
            compact: true
        ) {
            focusTypicalTasks(for: insight)
        }
    }

    private func focusTypicalTasks(for insight: BehaviorInsightCard) {
        isHistoryDetailsExpanded = true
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
            label: sanitizeJargon(insight.title),
            sampleTaskIds: sampleSet
        )

        activeInsightFilter = newFilter
        if let firstMatch = filteredAndSortedTasks(filter: newFilter).first {
            expandedTaskIds.insert(firstMatch.taskId)
        }
        navigation.requestScroll(to: "costAuditTasksAnchor")
    }

    // MARK: - 任务明细列表

    private var tasksBreakdownContent: some View {
        let tasks = displayedTasks

        return VStack(spacing: 0) {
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
                        .padding(.horizontal, 8)
                        .padding(.vertical, 4)
                        .background(
                            RoundedRectangle(cornerRadius: VigilSettingsRadius.inset, style: .continuous)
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
            .padding(.vertical, 12)

            if tasks.isEmpty {
                VigilSettingsDivider()
                Text(
                    activeInsightFilter != nil
                        ? "当前筛选条件下没有命中的任务，可点击上方胶囊清除筛选。"
                        : (isAnalyzing ? "正在统计任务消耗明细…" : "当前时间窗内暂无高消耗任务记录。")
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

    private func taskRow(_ task: TaskCostUnit) -> some View {
        let isExpanded = expandedTaskIds.contains(task.taskId)
        let totalUsage = task.totalBurnInput + task.totalBurnOutput
        let inlineFindings = task.findings.count <= 2 ? task.findings : []
        let overflowFindings = task.findings.count > 2 ? Array(task.findings.prefix(4)) : []

        return VStack(alignment: .leading, spacing: 0) {
            Button {
                toggleTaskExpanded(task.taskId)
            } label: {
                VStack(alignment: .leading, spacing: 6) {
                    HStack(alignment: .center, spacing: 8) {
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

                        Image(systemName: "chevron.down")
                            .font(VigilSettingsTypography.captionStrong)
                            .foregroundStyle(VigilSettingsTheme.metaText)
                            .rotationEffect(.degrees(isExpanded ? 180 : 0))
                            .animation(reduceMotion ? nil : VigilSettingsMotion.hover, value: isExpanded)
                    }

                    HStack(alignment: .center, spacing: 8) {
                        Text("新消耗 \(formatTokens(totalUsage))")
                            .font(VigilSettingsTypography.codeMedium)
                            .monospacedDigit()
                            .foregroundStyle(VigilSettingsTheme.rowTitleMuted)
                            .lineLimit(1)
                            .fixedSize(horizontal: true, vertical: false)

                        Text("·")
                            .foregroundStyle(Color.white.opacity(0.25))

                        Text("缓存省 \(formatTokens(task.totalCacheRead))")
                            .font(VigilSettingsTypography.code)
                            .monospacedDigit()
                            .foregroundStyle(VigilSettingsTheme.metaText)
                            .lineLimit(1)
                            .fixedSize(horizontal: true, vertical: false)

                        if task.estimatedWastedBurnTokens > 0 {
                            Text("·")
                                .foregroundStyle(Color.white.opacity(0.25))
                            Text("可省 \(formatTokens(task.estimatedWastedBurnTokens))")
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
                            HStack(spacing: 4) {
                                ForEach(Array(inlineFindings.enumerated()), id: \.offset) { _, finding in
                                    findingShortTagPill(finding)
                                }
                            }
                        }
                    }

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
        let label = hasFailure ? "\(total) 子任务（\(failed) 失败）" : "\(total) 子任务"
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

    // MARK: - 单任务详情展开区

    private func taskAnatomyDetails(_ task: TaskCostUnit) -> some View {
        let topTools = Array(task.topTools.prefix(5))
        let keyTurns = selectKeyTurns(from: task.turnTimeline)
        let amplifiedCacheFindings = task.findings.filter { $0.amplifiedCacheTokens > 0 }
        let hasDeveloperDetails = !topTools.isEmpty || !keyTurns.isEmpty || !amplifiedCacheFindings.isEmpty

        return VStack(alignment: .leading, spacing: 12) {
            Rectangle()
                .fill(VigilSettingsTheme.rowDivider)
                .frame(height: 1)

            if !task.findings.isEmpty {
                VStack(alignment: .leading, spacing: 8) {
                    HStack(spacing: 6) {
                        Image(systemName: "lightbulb.max.fill")
                            .font(VigilSettingsTypography.captionStrong)
                            .foregroundStyle(PulsePalette.amber)
                        Text("浪费主因与改进建议")
                            .font(VigilSettingsTypography.subsectionTitle)
                            .foregroundStyle(PulsePalette.amber)
                    }

                    ForEach(task.findings) { finding in
                        findingDetailRow(finding)
                    }
                }
                .padding(12)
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

            if !task.subagents.isEmpty {
                if !task.findings.isEmpty {
                    lightHairline
                }

                VStack(alignment: .leading, spacing: 8) {
                    anatomySubheader("子任务派发明细（\(task.subagents.count) 次）")

                    ForEach(task.subagents) { node in
                        subagentDetailRow(node)
                    }
                }
            }

            if hasDeveloperDetails {
                if !task.findings.isEmpty || !task.subagents.isEmpty {
                    lightHairline
                }

                DisclosureGroup(isExpanded: devDetailsExpandedBinding(for: task.taskId)) {
                    VStack(alignment: .leading, spacing: 10) {
                        if !topTools.isEmpty {
                            VStack(alignment: .leading, spacing: 6) {
                                anatomySubheader("高频且输出较大的工具")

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
                                anatomySubheader("消耗骤增的对话轮次")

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
                                anatomySubheader("缓存未命中详情")

                                ForEach(amplifiedCacheFindings) { finding in
                                    HStack(spacing: 8) {
                                        Text(sanitizeJargon(finding.title))
                                            .font(VigilSettingsTypography.captionMedium)
                                            .foregroundStyle(VigilSettingsTheme.rowTitleMuted)
                                            .lineLimit(1)

                                        Text("额外缓存消耗 \(formatTokens(finding.amplifiedCacheTokens))")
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
                    Text("查看调用明细")
                        .font(VigilSettingsTypography.captionStrong)
                        .foregroundStyle(VigilSettingsTheme.metaText)
                }
                .focusable(false)
                .focusEffectDisabled()
            }

            if task.findings.isEmpty && task.subagents.isEmpty && !hasDeveloperDetails {
                Text("该任务暂无更多明细。")
                    .font(VigilSettingsTypography.body)
                    .foregroundStyle(VigilSettingsTheme.rowDescription)
            }
        }
        .padding(.horizontal, 16)
        .padding(.bottom, 12)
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
            .monospacedDigit()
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

                    Text(sanitizeJargon(finding.title))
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
                    Text(sanitizeJargon(finding.summary))
                        .font(VigilSettingsTypography.body)
                        .foregroundStyle(VigilSettingsTheme.bodyEmphasis)
                        .lineSpacing(3)
                        .fixedSize(horizontal: false, vertical: true)
                }

                if let tip = nonEmpty(finding.habitTip) {
                    Text("优化建议：\(sanitizeJargon(tip))")
                        .font(VigilSettingsTypography.body)
                        .foregroundStyle(PulsePalette.emerald.opacity(0.90))
                        .lineSpacing(3)
                        .fixedSize(horizontal: false, vertical: true)
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)

            if Self.guardrailInsightKinds.contains(finding.kind) {
                VigilSoftTag(
                    title: "上方规则可自动拦截",
                    tint: PulsePalette.emerald,
                    fillOpacity: 0.14
                )
            } else if finding.actionKind == "distill_asset" {
                VigilActionButton(
                    title: "去经验提取",
                    icon: "square.stack.3d.up",
                    tone: .neutral,
                    compact: true
                ) {
                    navigation.openExperienceDistill()
                }
            }
        }
    }

    private func subagentDetailRow(_ node: TaskSubagentNode) -> some View {
        let nodeUsage = node.burnInput + node.burnOutput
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

                Text("消耗 \(formatTokens(nodeUsage))")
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
        let turnUsage = turn.burnInput + turn.burnOutput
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

            Text("本轮 \(formatTokens(turnUsage))")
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

    /// 过滤历史/远端文本中可能出现的技术黑话，确保用户看到的始终是大白话。
    private func sanitizeJargon(_ text: String) -> String {
        var result = text
        let replacements: [(String, String)] = [
            ("缓存断崖失效", "长对话闲置重算"),
            ("缓存断崖", "闲置重算"),
            ("Cache Cliff", "闲置重算"),
            ("Token 断崖", "重算开销"),
            ("PreToolUse", "执行前"),
            ("Playbook", "拦截规则"),
            ("Harness", "工具规则"),
            ("Hook", "拦截器"),
            ("TTL", "有效时间"),
            ("熔断器", "自动刹车"),
            ("底噪", "基础占用"),
            ("0-Token", "不花额度"),
            ("高耗病灶", "浪费原因"),
            ("子代理冷启动", "子任务重复启动"),
            ("归因扫描", "记录统计"),
            (" burn", " 未缓存消耗"),
            ("Burn", "未缓存消耗"),
        ]
        for (target, replacement) in replacements {
            result = result.replacingOccurrences(of: target, with: replacement)
        }
        return result
    }

    private func shortFindingLabel(for finding: CostWasteFinding) -> String {
        switch finding.kind {
        case "giant_tool_snowball", "large_output_snowball", "tool_output_bloat":
            return "大输出"
        case "rework_trap_tax", "rework_loop", "retry_loop":
            return "试错返工"
        case "subagent_redundancy", "duplicate_read", "duplicate_subagent_read", "subagent_failure", "failed_subagent":
            return "重复读取/失败"
        case "small_task_overkill":
            return "简单任务耗时过长"
        case "long_context_drag", "context_bloat", "unbounded_context":
            return "长上下文"
        case "cache_cliff":
            return "闲置重算"
        case "unverified_mutation":
            return "未验证改动"
        default:
            let title = sanitizeJargon(finding.title).trimmingCharacters(in: .whitespacesAndNewlines)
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
            return "独立子任务"
        case "sidecar", "worker":
            return "协作子任务"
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
            return "重复读取"
        case "small_task_overkill":
            return "简单任务耗时过长"
        case "context_spike", "snowball":
            return "上下文骤增"
        case "error", "tool_error":
            return "执行报错"
        case "compaction":
            return "触发压缩"
        default:
            return sanitizeJargon(flag)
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
        if count < 0 {
            return "-\(VigilSettingsFormat.tokens(-count))"
        }
        return VigilSettingsFormat.tokens(count)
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

    private func formattedMinutes(_ minutes: Double) -> String {
        guard minutes > 0 else { return "0 分钟" }
        if minutes < 1 {
            let secs = max(1, Int((minutes * 60).rounded()))
            return "\(secs) 秒"
        }
        if minutes < 60 {
            let rounded = (minutes * 10).rounded() / 10
            if abs(rounded - rounded.rounded()) < 0.05 {
                return "\(Int(rounded.rounded())) 分钟"
            }
            return String(format: "%.1f 分钟", rounded)
        }
        return String(format: "%.1f 小时", minutes / 60.0)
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
        guard rawTimestamp > 0 else { return "--" }
        let epochMs = rawTimestamp > 1_000_000_000_000 ? Int64(rawTimestamp) : Int64(rawTimestamp * 1000.0)
        return VigilSettingsFormat.shortDateTime(epochMs)
    }
}
