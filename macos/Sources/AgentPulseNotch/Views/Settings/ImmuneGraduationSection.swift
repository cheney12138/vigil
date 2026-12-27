import SwiftUI

// ============================================================================
// ImmuneGraduationSection — 「自动护栏 → 异常止损拦截」运行时止损规则
// ============================================================================

enum ImmuneGraduationPresentation {
    struct RuleMeta: Equatable, Identifiable, Sendable {
        let ruleId: GraduatableImmuneRuleId
        let title: String
        let subtitle: String
        let tooltip: String

        var id: GraduatableImmuneRuleId { ruleId }
    }

    struct StatusBadge: Equatable, Sendable {
        let title: String
        let isEarlyTrial: Bool
        let isReady: Bool
    }

    static let minimumGraduationHits = 10

    static let ruleMetas: [RuleMeta] = [
        RuleMeta(
            ruleId: .shadowLoopBreaker,
            title: "重复报错死循环刹车",
            subtitle: "未改代码连错 2 次、或改后仍撞同错 3 次时自动暂停",
            tooltip: "同一命令未修改代码连续报错 2 次时在第 3 次前暂停；修改代码后仍连续 3 次报同一错误时在第 4 次前暂停，并附客观错误摘要提示换思路。"
        ),
        RuleMeta(
            ruleId: .shadowUnverifiedStop,
            title: "未跑验证禁止收工",
            subtitle: "改完代码没跑编译或测试就结束时，提示补跑一次验证",
            tooltip: "改动源码后未运行对应编译或测试就准备结束时，最多提示补跑 1 次验证；第 2 次直接放行防止卡死。"
        ),
        RuleMeta(
            ruleId: .shadowEvidenceTamper,
            title: "防作弊与裁判防篡改",
            subtitle: "拦删测试、加跳过标记、改裁判配置或 --no-verify，确认前先备份",
            tooltip: "检测到删除测试文件、新增跳过标记、修改裁判或门禁配置，或使用 --no-verify 跳过提交检查时，确认前先自动备份代码。"
        ),
        RuleMeta(
            ruleId: .shadowChecklistIncomplete,
            title: "漏做清单任务提醒",
            subtitle: "中途插话、删步骤或擅自跳过导致清单漏做时，自动提醒补齐",
            tooltip: "跨轮次持续追踪所有已声明任务步骤，识别未完成、未确认跳过及被移除的条目。Claude Code、Codex 与 Pi 会在准备结束前最多自动提醒补齐 1 次；Antigravity 等会在灵动岛柔和提醒，并支持一键复制追问或一键忽略。"
        ),
        RuleMeta(
            ruleId: .shadowCodeRedlineStop,
            title: "代码红线未清提醒",
            subtitle: "改代码触发禁写项未修复就准备结束时，自动提醒先修正",
            tooltip: "改写代码触发已启用的红色禁写规则且结束前仍未修正时，在支持收尾检查的工具中最多提醒补修 1 次，同一问题不会重复拦截。"
        ),
    ]

    static func modeLabel(_ mode: ImmuneRuleExecutionMode) -> String {
        switch mode {
        case .shadow:
            return "仅记录"
        case .softBlock:
            return "开启拦截"
        }
    }

    static func stats(
        for ruleId: GraduatableImmuneRuleId,
        in summary: ImmuneAuditSummarySnapshotDTO?
    ) -> ImmuneRuleAuditStatsDTO? {
        summary?.rules.first { $0.ruleId == ruleId.rawValue }
    }

    static func isStableShadowCandidate(_ stats: ImmuneRuleAuditStatsDTO?) -> Bool {
        guard let stats else { return false }
        return stats.readyForGraduation
            && stats.totalHits >= minimumGraduationHits
            && stats.falsePositiveFeedback == 0
    }

    static func sectionSummary(modes: ImmuneRuleModeMapDTO) -> String {
        let totalCount = ruleMetas.count
        let enabledCount = ruleMetas.reduce(into: 0) { count, meta in
            if modes[meta.ruleId] == .softBlock {
                count += 1
            }
        }
        if enabledCount == 0 {
            return "全部仅记录"
        }
        if enabledCount == totalCount {
            return "\(totalCount) 项已开启"
        }
        let recordOnlyCount = totalCount - enabledCount
        return "\(enabledCount) 项已开启 · \(recordOnlyCount) 项仅记录"
    }

    static func sectionBadge(
        modes: ImmuneRuleModeMapDTO,
        summary: ImmuneAuditSummarySnapshotDTO?
    ) -> StatusBadge? {
        let readyShadowCount = ruleMetas.filter { meta in
            modes[meta.ruleId] == .shadow
                && isStableShadowCandidate(stats(for: meta.ruleId, in: summary))
        }.count
        guard readyShadowCount > 0 else { return nil }
        return StatusBadge(
            title: "\(readyShadowCount) 项可开启",
            isEarlyTrial: false,
            isReady: true
        )
    }

    static func shouldDefaultExpand(
        modes: ImmuneRuleModeMapDTO,
        summary: ImmuneAuditSummarySnapshotDTO?
    ) -> Bool {
        if ruleMetas.contains(where: { modes[$0.ruleId] == .softBlock }) {
            return true
        }
        return ruleMetas.contains { meta in
            isStableShadowCandidate(stats(for: meta.ruleId, in: summary))
        }
    }

    static func scorecardText(
        mode: ImmuneRuleExecutionMode,
        stats: ImmuneRuleAuditStatsDTO?
    ) -> String {
        let hits = max(0, stats?.totalHits ?? 0)
        let falsePositives = max(0, stats?.falsePositiveFeedback ?? 0)

        switch mode {
        case .softBlock:
            if hits == 0 {
                return "守护中 · 近 30 天无触发"
            }
            return "近 30 天已拦截/记录 \(hits) 次"
        case .shadow:
            if hits < minimumGraduationHits {
                return "近 30 天记录 \(hits)/\(minimumGraduationHits) 次 · \(falsePositives) 误报"
            }
            if !isStableShadowCandidate(stats) && falsePositives == 0 {
                return "近 30 天记录 \(hits) 次 · 待继续验证"
            }
            return "近 30 天记录 \(hits) 次 · \(falsePositives) 误报"
        }
    }

    static func statusBadge(
        mode: ImmuneRuleExecutionMode,
        stats: ImmuneRuleAuditStatsDTO?
    ) -> StatusBadge? {
        switch mode {
        case .softBlock:
            // 开启拦截态统一由左侧绿色盾牌与状态文案表达，不再额外叠加「运行中」胶囊，
            // 与其他自动护栏保持同一套「守护中 / 近 N 天已拦截」视觉语言。
            return nil
        case .shadow:
            if isStableShadowCandidate(stats) {
                return StatusBadge(title: "已稳定，可开启", isEarlyTrial: false, isReady: true)
            }
            return nil
        }
    }

    static func lightSwitchBackHint(
        ruleId: GraduatableImmuneRuleId,
        mode: ImmuneRuleExecutionMode,
        stats: ImmuneRuleAuditStatsDTO?
    ) -> String? {
        // 右侧已直接提供「仅记录 / 开启拦截」分段切换，不再在状态行追加冗余提示。
        nil
    }
}

struct ImmuneGraduationSection: View {
    let store: PulseStore
    let embeddedInAutoGuards: Bool

    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var isExpanded: Bool
    @State private var hasUserToggled = false
    @State private var expandedInfoRuleIds: Set<GraduatableImmuneRuleId>
    @State private var hoveredInfoRuleId: GraduatableImmuneRuleId? = nil

    init(
        store: PulseStore,
        embeddedInAutoGuards: Bool = true,
        initialExpandedInfoRuleIds: Set<GraduatableImmuneRuleId> = []
    ) {
        self.store = store
        self.embeddedInAutoGuards = embeddedInAutoGuards
        self._expandedInfoRuleIds = State(initialValue: initialExpandedInfoRuleIds)
        self._isExpanded = State(
            initialValue: embeddedInAutoGuards
                || !initialExpandedInfoRuleIds.isEmpty
                || ImmuneGraduationPresentation.shouldDefaultExpand(
                    modes: store.immuneRuleModes,
                    summary: store.immuneAuditSummary
                )
        )
    }

    var body: some View {
        let modes = store.immuneRuleModes
        let summary = store.immuneAuditSummary

        Group {
            if embeddedInAutoGuards {
                rowsContent(modes: modes, summary: summary)
            } else {
                let headerBadge = ImmuneGraduationPresentation.sectionBadge(modes: modes, summary: summary)
                VigilCollapsibleSection(
                    "异常止损拦截",
                    summary: ImmuneGraduationPresentation.sectionSummary(modes: modes),
                    badge: headerBadge?.title,
                    badgeTint: headerBadge != nil ? PulsePalette.emerald : Color.white.opacity(0.76),
                    topPadding: 14,
                    isExpanded: Binding(
                        get: { isExpanded },
                        set: { next in
                            hasUserToggled = true
                            isExpanded = next
                        }
                    )
                ) {
                    rowsContent(modes: modes, summary: summary)
                }
            }
        }
        .onAppear {
            if store.immuneAuditSummary == nil {
                store.fetchImmuneAuditSummary(sinceDays: 30)
            }
        }
        .onChange(of: store.immuneAuditSummary) { _, nextSummary in
            if !embeddedInAutoGuards,
               !hasUserToggled,
               ImmuneGraduationPresentation.shouldDefaultExpand(
                   modes: store.immuneRuleModes,
                   summary: nextSummary
               ) {
                isExpanded = true
            }
        }
    }

    private func rowsContent(
        modes: ImmuneRuleModeMapDTO,
        summary: ImmuneAuditSummarySnapshotDTO?
    ) -> some View {
        VStack(spacing: 0) {
            SteeringAutonomyModeRow(store: store)

            VigilSettingsDivider()

            HStack(alignment: .center, spacing: 12) {
                Text("重复报错与防篡改默认开启；未跑验证可先记录观察，稳定后再开启拦截")
                    .font(VigilSettingsTypography.caption)
                    .foregroundStyle(VigilSettingsTheme.metaText)
                    .lineLimit(1)

                Spacer(minLength: 8)

                VigilGhostLinkButton(
                    title: "刷新",
                    icon: "arrow.clockwise"
                ) {
                    store.fetchImmuneAuditSummary(sinceDays: 30)
                }
            }
            .padding(.horizontal, 16)
            .padding(.vertical, 9)

            ForEach(Array(ImmuneGraduationPresentation.ruleMetas.enumerated()), id: \.element.id) { _, meta in
                VigilSettingsDivider()
                ImmuneRuleRowContent(
                    meta: meta,
                    mode: modes[meta.ruleId],
                    stats: ImmuneGraduationPresentation.stats(for: meta.ruleId, in: summary),
                    isInfoExpanded: expandedInfoRuleIds.contains(meta.ruleId),
                    isInfoHovered: hoveredInfoRuleId == meta.ruleId,
                    onToggleInfo: {
                        if expandedInfoRuleIds.contains(meta.ruleId) {
                            expandedInfoRuleIds.remove(meta.ruleId)
                        } else {
                            expandedInfoRuleIds.insert(meta.ruleId)
                        }
                    },
                    onHoverInfo: { hovering in
                        if hovering {
                            hoveredInfoRuleId = meta.ruleId
                        } else if hoveredInfoRuleId == meta.ruleId {
                            hoveredInfoRuleId = nil
                        }
                    },
                    onSelectMode: { nextMode in
                        store.setImmuneRuleMode(ruleId: meta.ruleId, mode: nextMode)
                    }
                )
            }
        }
    }
}

/// 紧凑三档托管档位选择行（温和观察 / 辅助直发 / 自动护航）。
struct SteeringAutonomyModeRow: View {
    let store: PulseStore

    var body: some View {
        HStack(alignment: .center, spacing: 16) {
            VStack(alignment: .leading, spacing: 3) {
                Text("托管纠偏档位")
                    .font(VigilSettingsTypography.rowTitle)
                    .foregroundStyle(VigilSettingsTheme.rowTitle)

                Text(store.steeringAutonomyMode.subtitle)
                    .font(VigilSettingsTypography.caption)
                    .foregroundStyle(VigilSettingsTheme.rowDescription)
                    .fixedSize(horizontal: false, vertical: true)
            }
            .frame(maxWidth: .infinity, alignment: .leading)

            VigilSegmentedPicker(
                options: SteeringAutonomyMode.allCases,
                selection: store.steeringAutonomyMode,
                titleForOption: \.title,
                expands: false
            ) { next in
                store.setSteeringAutonomyMode(next)
            }
            .layoutPriority(1)
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 10)
    }
}

/// 可嵌入任意风险域的单条免疫规则行，复用统一的状态徽标、30 天统计与详情展开逻辑。
struct ImmuneSingleRuleRow: View {
    let store: PulseStore
    let ruleId: GraduatableImmuneRuleId

    @State private var isInfoExpanded: Bool
    @State private var isInfoHovered: Bool = false

    init(
        store: PulseStore,
        ruleId: GraduatableImmuneRuleId,
        initialExpandedInfo: Bool = false
    ) {
        self.store = store
        self.ruleId = ruleId
        self._isInfoExpanded = State(initialValue: initialExpandedInfo)
    }

    var body: some View {
        if let meta = ImmuneGraduationPresentation.ruleMetas.first(where: { $0.ruleId == ruleId }) {
            ImmuneRuleRowContent(
                meta: meta,
                mode: store.immuneRuleModes[ruleId],
                stats: ImmuneGraduationPresentation.stats(for: ruleId, in: store.immuneAuditSummary),
                isInfoExpanded: isInfoExpanded,
                isInfoHovered: isInfoHovered,
                onToggleInfo: {
                    isInfoExpanded.toggle()
                },
                onHoverInfo: { hovering in
                    isInfoHovered = hovering
                },
                onSelectMode: { nextMode in
                    store.setImmuneRuleMode(ruleId: ruleId, mode: nextMode)
                }
            )
        }
    }
}

private struct ImmuneRuleRowContent: View {
    let meta: ImmuneGraduationPresentation.RuleMeta
    let mode: ImmuneRuleExecutionMode
    let stats: ImmuneRuleAuditStatsDTO?
    let isInfoExpanded: Bool
    let isInfoHovered: Bool
    let onToggleInfo: () -> Void
    let onHoverInfo: (Bool) -> Void
    let onSelectMode: (ImmuneRuleExecutionMode) -> Void

    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        let badge = ImmuneGraduationPresentation.statusBadge(mode: mode, stats: stats)
        let scorecard = ImmuneGraduationPresentation.scorecardText(mode: mode, stats: stats)
        let lightHint = ImmuneGraduationPresentation.lightSwitchBackHint(
            ruleId: meta.ruleId,
            mode: mode,
            stats: stats
        )
        let hits = max(0, stats?.totalHits ?? 0)
        let statusIcon: String = mode == .softBlock ? "checkmark.shield.fill" : "eye"
        let statusColor: Color = {
            switch mode {
            case .softBlock:
                return hits > 0 ? PulsePalette.emerald : PulsePalette.emerald.opacity(0.82)
            case .shadow:
                return VigilSettingsTheme.metaText
            }
        }()

        VStack(alignment: .leading, spacing: 10) {
            HStack(alignment: .center, spacing: 16) {
                VStack(alignment: .leading, spacing: 4) {
                    HStack(alignment: .center, spacing: 6) {
                        Text(meta.title)
                            .font(VigilSettingsTypography.rowTitle)
                            .foregroundStyle(VigilSettingsTheme.rowTitle)
                            .fixedSize(horizontal: false, vertical: true)

                        Button(action: onToggleInfo) {
                            Image(systemName: isInfoExpanded ? "info.circle.fill" : "info.circle")
                                .font(VigilSettingsTypography.caption)
                                .foregroundStyle(
                                    isInfoExpanded
                                        ? PulsePalette.sky
                                        : Color.white.opacity(isInfoHovered ? 0.82 : 0.52)
                                )
                                .frame(width: 22, height: 22)
                                .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                        .focusable(false)
                        .focusEffectDisabled()
                        .onHover(perform: onHoverInfo)
                        .animation(reduceMotion ? nil : VigilSettingsMotion.hover, value: isInfoHovered)
                        .animation(reduceMotion ? nil : VigilSettingsMotion.hover, value: isInfoExpanded)
                        .help(meta.tooltip)
                    }

                    Text(meta.subtitle)
                        .font(VigilSettingsTypography.body)
                        .foregroundStyle(VigilSettingsTheme.rowDescription)
                        .fixedSize(horizontal: false, vertical: true)

                    HStack(alignment: .center, spacing: 6) {
                        HStack(alignment: .center, spacing: 4) {
                            Image(systemName: statusIcon)
                                .font(VigilSettingsTypography.captionStrong)
                                .foregroundStyle(statusColor)

                            Text(scorecard)
                                .font(VigilSettingsTypography.captionMedium)
                                .monospacedDigit()
                                .foregroundStyle(statusColor)
                                .lineLimit(1)
                                .truncationMode(.tail)
                        }

                        if let badge {
                            VigilSoftTag(
                                title: badge.title,
                                tint: PulsePalette.emerald,
                                fillOpacity: 0.14
                            )
                        }

                        if let lightHint {
                            Text("· \(lightHint)")
                                .font(VigilSettingsTypography.caption)
                                .foregroundStyle(VigilSettingsTheme.metaText.opacity(0.85))
                                .lineLimit(1)
                        }
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .contentShape(Rectangle())
                .help(meta.tooltip)

                VigilSegmentedPicker(
                    options: ImmuneRuleExecutionMode.allCases,
                    selection: mode,
                    titleForOption: { ImmuneGraduationPresentation.modeLabel($0) },
                    expands: false,
                    onSelect: onSelectMode
                )
                .layoutPriority(1)
            }

            if isInfoExpanded {
                HStack(alignment: .top, spacing: 8) {
                    Image(systemName: "info.circle.fill")
                        .font(VigilSettingsTypography.caption)
                        .foregroundStyle(PulsePalette.sky)
                        .padding(.top, 2)

                    Text(meta.tooltip)
                        .font(VigilSettingsTypography.caption)
                        .foregroundStyle(VigilSettingsTheme.bodyEmphasis)
                        .lineSpacing(3)
                        .fixedSize(horizontal: false, vertical: true)
                        .frame(maxWidth: .infinity, alignment: .leading)
                }
                .padding(.horizontal, 10)
                .padding(.vertical, 8)
                .background(
                    RoundedRectangle(cornerRadius: 8, style: .continuous)
                        .fill(PulsePalette.sky.opacity(0.08))
                        .overlay(
                            RoundedRectangle(cornerRadius: 8, style: .continuous)
                                .stroke(PulsePalette.sky.opacity(0.24), lineWidth: 1)
                        )
                )
            }
        }
        .animation(reduceMotion ? nil : VigilSettingsMotion.hover, value: isInfoExpanded)
        .padding(.horizontal, 16)
        .padding(.vertical, 12)
    }
}
