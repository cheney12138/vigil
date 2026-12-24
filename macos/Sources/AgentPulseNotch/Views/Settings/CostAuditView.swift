import SwiftUI

// ============================================================================
// CostAuditView — 耗能解剖与会话换窗审计数据视图
//
// 设计与渲染红线：
// 1. 全文件严禁使用 `.blur(...)`、`.compositingGroup()`、`.transition(.move(edge: .top))` 与 `matchedGeometryEffect`；
// 2. 零黑话（急诊室心电图原则），无英文 eyebrow 标签，无渐变文字，无 emoji 图标；
// 3. 严格复用 Vigil 设置组件与四色语义体系；
// 4. 所有动效响应 `@Environment(\.accessibilityReduceMotion)`，所有交互控件 `.focusable(false).focusEffectDisabled()`。
// ============================================================================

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
    var embedInWorkshop: Bool = false
    var externalSelectedDays: Int? = nil

    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var selectedDays: Int = 7

    private var effectiveSelectedDays: Int {
        externalSelectedDays ?? selectedDays
    }
    @State private var selectedAgentFilter: String? = nil
    @State private var sortMode: CostAuditSortMode = .wasteFirst
    @State private var activeInsightFilter: ActiveInsightFilter? = nil
    @State private var expandedTaskIds: Set<String> = []
    @State private var expandedDevDetailsTaskIds: Set<String> = []
    @State private var isHistoryDetailsExpanded: Bool = false
    @State private var visibleTaskLimit: Int = 10

    private static let dayOptions: [Int] = [7, 14, 30]

    enum CostFindingActionState: Equatable {
        /// 关联自动护栏尚未开启：可一键跳转「自动护栏」开启。
        case enableGuardrail(buttonTitle: String)
        /// 关联自动护栏已开启：静默说明已生效，不再反复催促开启。
        case guardrailActive(badgeTitle: String)
        /// 关联效率约定（如并行文件互斥）尚未启用：可一键跳转配置。
        case enablePlaybook(playbookId: String, buttonTitle: String)
        /// 关联效率约定已启用：静默标注已配置。
        case playbookActive(badgeTitle: String)
        /// 前往「待审建议」查看或确认。
        case distillAsset
        case none
    }

    static func resolveActionState(
        kind: String,
        actionKind: String?,
        recommendedPlaybookId: String?,
        preventRunawayCommandEnabled: Bool,
        coldCacheAlertEnabled: Bool,
        enabledPlaybookIds: Set<String>
    ) -> CostFindingActionState {
        switch kind {
        case "cache_cliff":
            return coldCacheAlertEnabled
                ? .guardrailActive(badgeTitle: "变冷提醒已开启")
                : .enableGuardrail(buttonTitle: "去「自动护栏」开启提醒")
        case "rework_trap_tax":
            return preventRunawayCommandEnabled
                ? .guardrailActive(badgeTitle: "自动护栏已开启")
                : .enableGuardrail(buttonTitle: "去「自动护栏」开启拦截")
        case "subagent_redundancy", "small_task_overkill":
            if let pid = recommendedPlaybookId?.trimmingCharacters(in: .whitespacesAndNewlines),
               !pid.isEmpty {
                return enabledPlaybookIds.contains(pid)
                    ? .playbookActive(badgeTitle: "效率约定已启用")
                    : .enablePlaybook(playbookId: pid, buttonTitle: "去配置效率约定")
            }
            return .none
        default:
            if actionKind == "distill_asset" {
                return .distillAsset
            }
            return .none
        }
    }

    static func resolveSuggestionText(
        kind: String,
        rawText: String,
        preventRunawayCommandEnabled: Bool,
        coldCacheAlertEnabled: Bool
    ) -> String {
        var text = rawText.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty else { return "" }

        if kind == "subagent_redundancy" {
            // 跨子代理重读无法被单会话「拦截重复通读大文件」拦停，剥除历史缓存里的错配推荐语。
            text = text
                .replacingOccurrences(of: "开启「拦截重复通读大文件」护栏，或在", with: "")
                .replacingOccurrences(of: "开启「拦截重复通读大文件」护栏，或", with: "")
        }

        if kind == "cache_cliff", coldCacheAlertEnabled {
            text = text.replacingOccurrences(
                of: "开启上方提醒后，灵动岛会提示一键复制摘要开新对话。",
                with: "已开启变冷提醒，长停顿后可点灵动岛一键复制摘要开新对话。"
            )
        }

        if kind == "rework_trap_tax", preventRunawayCommandEnabled {
            text = text.replacingOccurrences(
                of: "开启「拦截慢搜索与重复报错空转」护栏自动刹车，并",
                with: "已开启自动护栏，建议"
            )
        }

        return text
    }

    private var enabledPlaybookIds: Set<String> {
        guard let playbooks = store.harnessWorkshop?.playbooks else { return [] }
        return Set(
            playbooks
                .filter { $0.agents.contains(where: \.enabled) }
                .map(\.id)
        )
    }

    private var snapshot: CostAuditSnapshot? {
        store.costAudit
    }

    private var isAnalyzing: Bool {
        snapshot?.status == .analyzing
    }

    private var scorecard: EfficiencyGuardScorecard {
        snapshot?.guardrailScorecard ?? EfficiencyGuardScorecard()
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
        let toggleCount = [
            store.preventInteractiveHangEnabled,
            store.preventRunawayCommandEnabled,
            store.coldCacheAlertEnabled,
            store.secretGuardEnabled,
            store.dangerousCommandGuardEnabled,
            store.headlessGitGuardEnabled,
            store.runtimeGuardrailHintsEnabled,
        ].filter { $0 }.count
        let immuneActiveCount = GraduatableImmuneRuleId.allCases.filter {
            store.immuneRuleModes[$0] == .softBlock
        }.count
        return toggleCount + immuneActiveCount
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
        let rawCliffTokens: Int
        if let exactCliff = snap.totals.cacheCliffBurnTokens {
            rawCliffTokens = exactCliff
        } else {
            rawCliffTokens = snap.behaviorInsights.first(where: { $0.kind == "cache_cliff" })?.estimatedSaveableBurnTokens ?? 0
        }
        let cacheCliffTokens = min(snap.totals.estimatedWastedBurnTokens, max(0, rawCliffTokens))
        let actionableWasteTokens: Int
        if let exactActionable = snap.totals.actionableWastedBurnTokens {
            actionableWasteTokens = max(0, exactActionable)
        } else {
            actionableWasteTokens = max(0, snap.totals.estimatedWastedBurnTokens - cacheCliffTokens)
        }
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
            if let exactActionable = task.actionableWastedBurnTokens,
               let exactCliff = task.cacheCliffBurnTokens {
                totalTaskCliff += max(0, exactCliff)
                totalTaskNonCliff += max(0, exactActionable)
                continue
            }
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
        let metrics = panoramaMetrics
        VStack(alignment: .leading, spacing: 0) {
            if showPageHeader {
                SettingsPageHeader(title: "省时防浪费")
            }

            VStack(alignment: .leading, spacing: 0) {
                if embedInWorkshop {
                    if snapshot?.status == .error {
                        HStack(spacing: 8) {
                            Image(systemName: "exclamationmark.triangle.fill")
                                .font(VigilSettingsTypography.controlStrong)
                                .foregroundStyle(PulsePalette.amber)
                            Text(sanitizeJargon(snapshot?.errorMessage ?? "近期记录统计未完成，请稍后重试。"))
                                .font(VigilSettingsTypography.body)
                                .foregroundStyle(PulsePalette.amber.opacity(0.95))
                                .fixedSize(horizontal: false, vertical: true)
                        }
                        .padding(.top, 12)
                    }
                } else {
                    topToolbarSection
                }

                scorecardSection(metrics: metrics)
            }
            .settingsTourAnchor(.costControls)

            if !scorecard.recentHits.isEmpty {
                VigilCollapsibleSection(
                    "最近拦截记录",
                    summary: "\(scorecard.recentHits.count) 条记录",
                    topPadding: 10
                ) {
                    recentHitsList(Array(scorecard.recentHits.prefix(5)))
                }
            }

            historyDetailsSection(metrics: metrics)
        }
        .onAppear {
            if store.isConnected && (store.costAudit == nil || store.costAudit?.status == .idle) {
                store.refreshCostAudit(days: effectiveSelectedDays, sync: false)
            }
            if store.isConnected && store.contextAblationSnapshot == nil && !store.isContextAblationLoading {
                store.refreshContextAblation()
            }
        }
        .onChange(of: snapshot?.byAgent) { _, newRows in
            if let filter = selectedAgentFilter,
               !(newRows ?? []).contains(where: { $0.agent == filter }) {
                selectedAgentFilter = nil
            }
        }
        .onChange(of: selectedAgentFilter) { _, _ in
            visibleTaskLimit = 10
        }
        .onChange(of: activeInsightFilter) { _, _ in
            visibleTaskLimit = 10
        }
        .onChange(of: effectiveSelectedDays) { _, _ in
            visibleTaskLimit = 10
        }
    }

    // MARK: - 独立挂载时的轻量时间窗工具条

    private var topToolbarSection: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(alignment: .center, spacing: 10) {
                Spacer(minLength: 8)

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
            }

            if snapshot?.status == .error {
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

    // MARK: - 区块一：防浪费实效（顶部 3 列正交真实成绩单）

    enum ScorecardValueTone: Equatable {
        case positive
        case warning
        case neutral

        var color: Color {
            switch self {
            case .positive: return PulsePalette.emerald
            case .warning: return PulsePalette.amber
            case .neutral: return VigilSettingsTheme.rowTitle
            }
        }
    }

    struct ScorecardColumnModel: Equatable {
        let title: String
        let value: String
        let tone: ScorecardValueTone
        let badgeTitle: String?
        let badgeTone: ScorecardValueTone?
        let subtitle: String
        let tooltip: String?
    }

    struct ScorecardPresentation: Equatable {
        let stopLoss: ScorecardColumnModel
        let cacheReuse: ScorecardColumnModel
        let contextSlimming: ScorecardColumnModel
    }

    static func resolveScorecardPresentation(
        scorecard: EfficiencyGuardScorecard,
        cacheHitPct: Int?,
        actionableWasteTokens: Int,
        ablation: ContextAblationSnapshot?,
        activeGuardCount: Int,
        selectedDays: Int
    ) -> ScorecardPresentation {
        let stopLossIntercepts = scorecard.runawayCommandIntercepts
            + scorecard.interactiveHangIntercepts
            + scorecard.errorLoopBrakeIntercepts
            + scorecard.secretGuardIntercepts
            + scorecard.worktreeClobberIntercepts
            + scorecard.repeatLargeReadIntercepts

        let stopLossSubtitle: String = {
            if stopLossIntercepts > 0 {
                var parts: [String] = []
                if scorecard.runawayCommandIntercepts > 0 {
                    parts.append("慢搜 \(scorecard.runawayCommandIntercepts)")
                }
                if scorecard.interactiveHangIntercepts > 0 {
                    parts.append("挂死 \(scorecard.interactiveHangIntercepts)")
                }
                if scorecard.errorLoopBrakeIntercepts > 0 {
                    parts.append("止损 \(scorecard.errorLoopBrakeIntercepts)")
                }
                if scorecard.secretGuardIntercepts > 0 {
                    parts.append("凭据 \(scorecard.secretGuardIntercepts)")
                }
                if scorecard.worktreeClobberIntercepts > 0 {
                    parts.append("并发 \(scorecard.worktreeClobberIntercepts)")
                }
                if scorecard.repeatLargeReadIntercepts > 0 {
                    parts.append("重读 \(scorecard.repeatLargeReadIntercepts)")
                }
                return parts.joined(separator: " · ")
            }
            if activeGuardCount > 0 {
                return "守护中 · 已开启 \(activeGuardCount) 项护栏"
            }
            return "开启自动护栏后实时止损"
        }()

        let stopLossColumn = ScorecardColumnModel(
            title: "自动止损拦截",
            value: "\(stopLossIntercepts) 次",
            tone: stopLossIntercepts > 0 ? .positive : .neutral,
            badgeTitle: nil,
            badgeTone: nil,
            subtitle: stopLossSubtitle,
            tooltip: "统计全盘慢搜、交互挂死、死循环、凭据外发与并发踩踏等真实自动止损拦截次数"
        )

        let cacheValue: String
        let cacheTone: ScorecardValueTone
        if let cacheHitPct {
            cacheValue = "命中 \(cacheHitPct)%"
            cacheTone = cacheHitPct >= 70 ? .positive : .warning
        } else {
            cacheValue = "待统计"
            cacheTone = .neutral
        }
        let cacheSubtitle = actionableWasteTokens > 0
            ? "可优化 \(VigilSettingsFormat.tokens(actionableWasteTokens))"
            : "近 \(max(1, selectedDays)) 天缓存稳定"
        let cacheColumn = ScorecardColumnModel(
            title: "缓存复用效率",
            value: cacheValue,
            tone: cacheTone,
            badgeTitle: scorecard.coldCacheHandoffCount > 0 ? "换窗 \(scorecard.coldCacheHandoffCount) 次" : nil,
            badgeTone: scorecard.coldCacheHandoffCount > 0 ? .positive : nil,
            subtitle: cacheSubtitle,
            tooltip: "输入缓存命中率 = 缓存读取 ÷（新输入 + 缓存读取 + 缓存写入）"
        )

        let contextColumn: ScorecardColumnModel = {
            if let ablation {
                if ablation.archivedCount > 0 {
                    let hasRemaining = ablation.zombieCount > 0
                    let sub = hasRemaining
                        ? "仍有 \(ablation.zombieCount) 份闲置可清理"
                        : "常驻 \(VigilSettingsFormat.tokens(ablation.totalAlwaysInPromptTokens))"
                    return ScorecardColumnModel(
                        title: "常驻上下文瘦身",
                        value: "已归档 \(ablation.archivedCount) 份",
                        tone: hasRemaining ? .warning : .positive,
                        badgeTitle: nil,
                        badgeTone: nil,
                        subtitle: sub,
                        tooltip: "统计常驻系统提示词中的规则与技能体积，点击前往「本机冗余清理」"
                    )
                }
                if ablation.zombieCount > 0 {
                    return ScorecardColumnModel(
                        title: "常驻上下文瘦身",
                        value: "可省 \(VigilSettingsFormat.tokens(ablation.zombieEstimatedTokens))",
                        tone: .warning,
                        badgeTitle: nil,
                        badgeTone: nil,
                        subtitle: "发现 \(ablation.zombieCount) 份闲置文件",
                        tooltip: "统计常驻系统提示词中的规则与技能体积，点击前往「本机冗余清理」"
                    )
                }
                return ScorecardColumnModel(
                    title: "常驻上下文瘦身",
                    value: "状态精简",
                    tone: .positive,
                    badgeTitle: nil,
                    badgeTone: nil,
                    subtitle: "常驻 \(VigilSettingsFormat.tokens(ablation.totalAlwaysInPromptTokens))",
                    tooltip: "统计常驻系统提示词中的规则与技能体积，以及可归档清理的闲置项"
                )
            }
            return ScorecardColumnModel(
                title: "常驻上下文瘦身",
                value: "待扫描",
                tone: .neutral,
                badgeTitle: nil,
                badgeTone: nil,
                subtitle: "扫描闲置规则与技能",
                tooltip: "统计常驻系统提示词中的规则与技能体积，以及可归档清理的闲置项"
            )
        }()

        return ScorecardPresentation(
            stopLoss: stopLossColumn,
            cacheReuse: cacheColumn,
            contextSlimming: contextColumn
        )
    }

    private func scorecardSection(metrics: ResolvedPanoramaMetrics) -> some View {
        let presentation = Self.resolveScorecardPresentation(
            scorecard: scorecard,
            cacheHitPct: metrics.cacheHitPct,
            actionableWasteTokens: metrics.actionableWasteTokens,
            ablation: store.contextAblationSnapshot,
            activeGuardCount: activeGuardCount,
            selectedDays: effectiveSelectedDays
        )

        return VigilSettingsSection("已节省资源", isFirst: true) {
            HStack(alignment: .top, spacing: 0) {
                metricColumn(
                    title: presentation.stopLoss.title,
                    value: presentation.stopLoss.value,
                    valueTint: presentation.stopLoss.tone.color,
                    badge: nil,
                    subtitle: presentation.stopLoss.subtitle,
                    tooltip: presentation.stopLoss.tooltip
                )

                verticalDivider

                metricColumn(
                    title: presentation.cacheReuse.title,
                    value: presentation.cacheReuse.value,
                    valueTint: presentation.cacheReuse.tone.color,
                    badge: presentation.cacheReuse.badgeTitle.map { ($0, (presentation.cacheReuse.badgeTone ?? .positive).color) },
                    subtitle: presentation.cacheReuse.subtitle,
                    tooltip: presentation.cacheReuse.tooltip,
                    badgeAction: scorecard.coldCacheHandoffCount > 0
                        ? { navigation.selectWorkshopSubtab(.hygieneAudit) }
                        : nil
                )

                verticalDivider

                Button {
                    navigation.openRulesCleanup(filter: .unused)
                } label: {
                    metricColumn(
                        title: presentation.contextSlimming.title,
                        value: presentation.contextSlimming.value,
                        valueTint: presentation.contextSlimming.tone.color,
                        badge: nil,
                        subtitle: presentation.contextSlimming.subtitle,
                        tooltip: presentation.contextSlimming.tooltip
                    )
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .focusable(false)
                .focusEffectDisabled()
                .help("前往「省时与规则清理 → 本机清理」查看闲置文件")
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
                        tint: AgentBrand.accentColor(for: hit.agent),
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

    // MARK: - 区块二：历史消耗与任务明细（次级折叠参考）

    private func historyDetailsSection(metrics: ResolvedPanoramaMetrics) -> some View {
        let totalCostTokens = metrics.inputTokens + metrics.outputTokens
        let costSuffix: String = {
            guard let cost = metrics.costUsd, cost > 0 else { return "" }
            return "（约 \(formatCostUsd(cost))）"
        }()
        let wastedSuffix: String = {
            if metrics.actionableWasteTokens > 0 {
                return " · 可省约 \(formatTokens(metrics.actionableWasteTokens))"
            }
            return ""
        }()
        let summaryText = "近 \(effectiveSelectedDays) 天新消耗 \(formatTokens(totalCostTokens))\(costSuffix) · 缓存复用 \(formatTokens(metrics.cacheRead))\(wastedSuffix)"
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
                                dotColor: AgentBrand.accentColor(for: row.agent),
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
        tooltip: String? = nil,
        badgeAction: (() -> Void)? = nil
    ) -> some View {
        VStack(alignment: .leading, spacing: 5) {
            HStack(spacing: 4) {
                Text(title)
                    .font(VigilSettingsTypography.captionMedium)
                    .foregroundStyle(VigilSettingsTheme.rowDescription)
                    .lineLimit(1)

                if let tooltip, !tooltip.isEmpty {
                    VigilSettingsInfoTipButton(text: tooltip, compact: true)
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
                    if let badgeAction {
                        Button(action: badgeAction) {
                            VigilSoftTag(title: badge.text, tint: badge.tint, fillOpacity: 0.14)
                                .monospacedDigit()
                        }
                        .buttonStyle(.plain)
                        .focusable(false)
                        .focusEffectDisabled()
                        .help("点击查看「换窗记录」明细")
                    } else {
                        VigilSoftTag(title: badge.text, tint: badge.tint, fillOpacity: 0.14)
                            .monospacedDigit()
                    }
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
            return "约 \(formatCostUsd(costUsd)) · \(ioText)"
        }
        return ioText
    }

    private func formatCostUsd(_ cost: Double) -> String {
        if cost < 0.05 {
            return "<$0.1"
        }
        return String(format: "$%.1f", cost)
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
                                .fill(AgentBrand.accentColor(for: item.row.agent).opacity(0.86))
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
                            .fill(AgentBrand.accentColor(for: item.row.agent))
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
        let actionState = Self.resolveActionState(
            kind: insight.kind,
            actionKind: insight.actionKind,
            recommendedPlaybookId: insight.recommendedPlaybookId,
            preventRunawayCommandEnabled: store.preventRunawayCommandEnabled,
            coldCacheAlertEnabled: store.coldCacheAlertEnabled,
            enabledPlaybookIds: enabledPlaybookIds
        )
        let resolvedSuggestion = Self.resolveSuggestionText(
            kind: insight.kind,
            rawText: insight.suggestion,
            preventRunawayCommandEnabled: store.preventRunawayCommandEnabled,
            coldCacheAlertEnabled: store.coldCacheAlertEnabled
        )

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

                    switch actionState {
                    case .guardrailActive(let badgeTitle), .playbookActive(let badgeTitle):
                        VigilSoftTag(
                            title: badgeTitle,
                            tint: VigilSettingsTheme.rowDescription,
                            fillOpacity: 0.08
                        )
                    case .enableGuardrail(let title):
                        VigilActionButton(
                            title: title,
                            icon: "shield",
                            tone: .accent,
                            compact: true
                        ) {
                            navigation.selectRulesSubtab(.autoGuards)
                        }
                    case .enablePlaybook(let playbookId, let title):
                        VigilActionButton(
                            title: title,
                            icon: "list.bullet.rectangle",
                            tone: .neutral,
                            compact: true
                        ) {
                            navigation.focusPlaybook(playbookId)
                        }
                    case .distillAsset:
                        VigilActionButton(
                            title: "去待审建议",
                            icon: "square.stack.3d.up",
                            tone: .neutral,
                            compact: true
                        ) {
                            navigation.openRulesCleanup(filter: .pendingReview)
                        }
                    case .none:
                        EmptyView()
                    }

                    Spacer(minLength: 0)
                }

                if !resolvedSuggestion.isEmpty {
                    Text(sanitizeJargon(resolvedSuggestion))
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
                let visibleTasks = Array(tasks.prefix(visibleTaskLimit))
                let remainingCount = max(0, tasks.count - visibleTasks.count)
                VStack(alignment: .leading, spacing: 0) {
                    ForEach(visibleTasks) { task in
                        VigilSettingsDivider()
                        taskRow(task)
                    }

                    if remainingCount > 0 {
                        VigilSettingsDivider()
                        HStack(spacing: 10) {
                            VigilActionButton(
                                title: "展开更多任务（剩余 \(remainingCount) 个）",
                                icon: "chevron.down",
                                tone: .neutral,
                                compact: true
                            ) {
                                visibleTaskLimit += 15
                            }
                            VigilGhostLinkButton(title: "全部展开", icon: nil) {
                                visibleTaskLimit = tasks.count
                            }
                            Spacer(minLength: 0)
                            Text("已显示 \(visibleTasks.count) / \(tasks.count)")
                                .font(VigilSettingsTypography.caption)
                                .monospacedDigit()
                                .foregroundStyle(VigilSettingsTheme.metaText)
                        }
                        .padding(.horizontal, 16)
                        .padding(.vertical, 10)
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

                VStack(alignment: .leading, spacing: 8) {
                    VigilDisclosureLink(
                        title: expandedDevDetailsTaskIds.contains(task.taskId) ? "收起调用明细" : "查看调用明细",
                        isExpanded: expandedDevDetailsTaskIds.contains(task.taskId)
                    ) {
                        if expandedDevDetailsTaskIds.contains(task.taskId) {
                            expandedDevDetailsTaskIds.remove(task.taskId)
                        } else {
                            expandedDevDetailsTaskIds.insert(task.taskId)
                        }
                    }

                    if expandedDevDetailsTaskIds.contains(task.taskId) {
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
                        .padding(.top, 2)
                    }
                }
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
        let actionState = Self.resolveActionState(
            kind: finding.kind,
            actionKind: finding.actionKind,
            recommendedPlaybookId: finding.recommendedPlaybookId,
            preventRunawayCommandEnabled: store.preventRunawayCommandEnabled,
            coldCacheAlertEnabled: store.coldCacheAlertEnabled,
            enabledPlaybookIds: enabledPlaybookIds
        )
        let resolvedTip = nonEmpty(finding.habitTip).map {
            Self.resolveSuggestionText(
                kind: finding.kind,
                rawText: $0,
                preventRunawayCommandEnabled: store.preventRunawayCommandEnabled,
                coldCacheAlertEnabled: store.coldCacheAlertEnabled
            )
        }

        return HStack(alignment: .top, spacing: 12) {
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

                if let tip = resolvedTip, !tip.isEmpty {
                    Text("优化建议：\(sanitizeJargon(tip))")
                        .font(VigilSettingsTypography.body)
                        .foregroundStyle(PulsePalette.emerald.opacity(0.90))
                        .lineSpacing(3)
                        .fixedSize(horizontal: false, vertical: true)
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)

            switch actionState {
            case .enableGuardrail(let title):
                VigilActionButton(
                    title: title,
                    icon: "shield",
                    tone: .neutral,
                    compact: true
                ) {
                    navigation.selectRulesSubtab(.autoGuards)
                }
            case .guardrailActive(let badgeTitle), .playbookActive(let badgeTitle):
                VigilSoftTag(
                    title: badgeTitle,
                    tint: VigilSettingsTheme.rowDescription,
                    fillOpacity: 0.08
                )
            case .enablePlaybook(let playbookId, let title):
                VigilActionButton(
                    title: title,
                    icon: "list.bullet.rectangle",
                    tone: .neutral,
                    compact: true
                ) {
                    navigation.focusPlaybook(playbookId)
                }
            case .distillAsset:
                VigilActionButton(
                    title: "去待审建议",
                    icon: "square.stack.3d.up",
                    tone: .neutral,
                    compact: true
                ) {
                    navigation.openRulesCleanup(filter: .pendingReview)
                }
            case .none:
                EmptyView()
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
