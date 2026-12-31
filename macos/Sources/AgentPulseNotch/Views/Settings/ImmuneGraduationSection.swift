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
            ruleId: .shadowEvidenceTamper,
            title: "裁判与提交门禁防绕过",
            subtitle: "拦截 git --no-verify 跳过检查，以及擅自修改规则或门禁配置",
            tooltip: "检测到使用 --no-verify 绕过 Git 校验，或擅自修改 .agentpulse/rules.json、提交与校验门禁配置时弹窗确认并先自动备份；正常重构与测试调整不再误报。"
        ),
        RuleMeta(
            ruleId: .shadowLoopBreaker,
            title: "重复报错死循环刹车",
            subtitle: "未改代码连错 3 次、或改后仍连撞同错 4 次时自动暂停换思路",
            tooltip: "同一命令未改代码连续失败 3 次、或改代码后仍连续 4 次报相同错误指纹时自动暂停并附错误摘要；避免打断常规编译修错迭代。"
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

    @State private var isExpanded: Bool
    @State private var hasUserToggled = false
    private let initialExpandedInfoRuleIds: Set<GraduatableImmuneRuleId>

    init(
        store: PulseStore,
        embeddedInAutoGuards: Bool = true,
        initialExpandedInfoRuleIds: Set<GraduatableImmuneRuleId> = []
    ) {
        self.store = store
        self.embeddedInAutoGuards = embeddedInAutoGuards
        self.initialExpandedInfoRuleIds = initialExpandedInfoRuleIds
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
            HStack(alignment: .center, spacing: 12) {
                Text("裁判与提交门禁防绕过、重复报错死循环刹车默认开启，可按需切回仅记录")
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
                    showsExpandedNote: initialExpandedInfoRuleIds.contains(meta.ruleId),
                    onSelectMode: { nextMode in
                        store.setImmuneRuleMode(ruleId: meta.ruleId, mode: nextMode)
                    }
                )
            }
        }
    }
}

/// 紧凑三档自动提醒强度选择行（温和观察 / 辅助直发 / 自动护航）。
struct SteeringAutonomyModeRow: View {
    let store: PulseStore

    var body: some View {
        VigilSettingsRow(
            title: "自动提醒强度",
            description: store.steeringAutonomyMode.subtitle,
            control: {
                VigilSegmentedPicker(
                    options: SteeringAutonomyMode.allCases,
                    selection: store.steeringAutonomyMode,
                    titleForOption: \.title,
                    expands: false
                ) { next in
                    store.setSteeringAutonomyMode(next)
                }
            }
        )
    }
}

/// 可嵌入任意风险域的单条免疫规则行，复用统一的状态徽标、30 天统计与说明浮层。
struct ImmuneSingleRuleRow: View {
    let store: PulseStore
    let ruleId: GraduatableImmuneRuleId
    private let initialExpandedInfo: Bool

    init(
        store: PulseStore,
        ruleId: GraduatableImmuneRuleId,
        initialExpandedInfo: Bool = false
    ) {
        self.store = store
        self.ruleId = ruleId
        self.initialExpandedInfo = initialExpandedInfo
    }

    var body: some View {
        if let meta = ImmuneGraduationPresentation.ruleMetas.first(where: { $0.ruleId == ruleId }) {
            ImmuneRuleRowContent(
                meta: meta,
                mode: store.immuneRuleModes[ruleId],
                stats: ImmuneGraduationPresentation.stats(for: ruleId, in: store.immuneAuditSummary),
                showsExpandedNote: initialExpandedInfo,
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
    let showsExpandedNote: Bool
    let onSelectMode: (ImmuneRuleExecutionMode) -> Void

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

        VigilSettingsRow(
            title: meta.title,
            description: meta.subtitle,
            tooltip: meta.tooltip,
            control: {
                VigilSegmentedPicker(
                    options: ImmuneRuleExecutionMode.allCases,
                    selection: mode,
                    titleForOption: { ImmuneGraduationPresentation.modeLabel($0) },
                    expands: false,
                    onSelect: onSelectMode
                )
            },
            footer: {
                VStack(alignment: .leading, spacing: 6) {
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

                    if showsExpandedNote {
                        Text(meta.tooltip)
                            .font(VigilSettingsTypography.caption)
                            .foregroundStyle(VigilSettingsTheme.bodyEmphasis)
                            .lineSpacing(3)
                            .fixedSize(horizontal: false, vertical: true)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .padding(.horizontal, 10)
                            .padding(.vertical, 8)
                            .background(
                                RoundedRectangle(cornerRadius: VigilSettingsRadius.control, style: .continuous)
                                    .fill(PulsePalette.sky.opacity(0.08))
                                    .overlay(
                                        RoundedRectangle(cornerRadius: VigilSettingsRadius.control, style: .continuous)
                                            .stroke(PulsePalette.sky.opacity(0.24), lineWidth: 1)
                                    )
                            )
                    }
                }
            }
        )
    }
}
