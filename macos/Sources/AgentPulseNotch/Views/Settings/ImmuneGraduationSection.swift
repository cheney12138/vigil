import SwiftUI

// ============================================================================
// ImmuneGraduationSection — 设置页「安全拦截 → Vigil 前置拦截」运行时免疫护栏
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
            title: "重复报错拦截",
            subtitle: "同一命令连报相同错误，第 4 次前暂停",
            tooltip: "同一命令连续 3 次报出相同错误后，第 4 次再次盲目重试时自动暂停，并把错误摘要返给 AI 换排查方式。"
        ),
        RuleMeta(
            ruleId: .shadowUnverifiedStop,
            title: "未测完拦截",
            subtitle: "改完代码没跑编译或测试就结束时，提示补跑一次",
            tooltip: "改动源码后未运行对应编译或测试就准备结束时，最多提示补跑 1 次验证；第 2 次直接放行防止卡死。"
        ),
        RuleMeta(
            ruleId: .shadowEvidenceTamper,
            title: "危险改动确认",
            subtitle: "删测试、跳过检查或大批量改文件前，先备份再确认",
            tooltip: "检测到跳过提交检查、删除测试文件、新增跳过标记或删减断言，或未验证的大范围跨目录修改时，先备份代码并弹窗确认。"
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
                && (stats(for: meta.ruleId, in: summary)?.readyForGraduation == true)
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
        guard let summary else { return false }
        return summary.rules.contains { item in
            item.graduatableRuleId != nil && item.readyForGraduation
        }
    }

    static func scorecardText(stats: ImmuneRuleAuditStatsDTO?) -> String {
        guard let stats, stats.totalHits > 0 else {
            return "近 30 天未触发"
        }
        if stats.totalHits < minimumGraduationHits {
            return "近 30 天记录 \(stats.totalHits) 次"
        }
        let precisionText = formatPercentage(stats.precisionRate)
        let fpText = formatPercentage(stats.falsePositiveRate)
        return "近 30 天触发 \(stats.totalHits) 次 · 准确 \(precisionText) · 误报 \(fpText)"
    }

    static func statusBadge(
        mode: ImmuneRuleExecutionMode,
        stats: ImmuneRuleAuditStatsDTO?
    ) -> StatusBadge? {
        if mode == .softBlock, (stats?.totalHits ?? 0) < minimumGraduationHits {
            return StatusBadge(title: "试用中", isEarlyTrial: true, isReady: false)
        }
        if stats?.readyForGraduation == true {
            return StatusBadge(title: "建议开启", isEarlyTrial: false, isReady: true)
        }
        return nil
    }

    static func earlyTrialHint(
        mode: ImmuneRuleExecutionMode,
        stats: ImmuneRuleAuditStatsDTO?
    ) -> String? {
        guard mode == .softBlock, (stats?.totalHits ?? 0) < minimumGraduationHits else {
            return nil
        }
        return "记录还少，若误拦可随时切回「仅记录」"
    }

    private static func formatPercentage(_ ratio: Double?) -> String {
        guard let ratio, ratio.isFinite else { return "--" }
        let clamped = max(0, min(100, Int((ratio * 100.0).rounded())))
        return "\(clamped)%"
    }
}

struct ImmuneGraduationSection: View {
    let store: PulseStore

    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var isExpanded: Bool
    @State private var hasUserToggled = false
    @State private var expandedInfoRuleIds: Set<GraduatableImmuneRuleId>
    @State private var hoveredInfoRuleId: GraduatableImmuneRuleId? = nil

    init(
        store: PulseStore,
        initialExpandedInfoRuleIds: Set<GraduatableImmuneRuleId> = []
    ) {
        self.store = store
        self._expandedInfoRuleIds = State(initialValue: initialExpandedInfoRuleIds)
        self._isExpanded = State(
            initialValue: !initialExpandedInfoRuleIds.isEmpty
                || ImmuneGraduationPresentation.shouldDefaultExpand(
                    modes: store.immuneRuleModes,
                    summary: store.immuneAuditSummary
                )
        )
    }

    var body: some View {
        let modes = store.immuneRuleModes
        let summary = store.immuneAuditSummary
        let headerBadge = ImmuneGraduationPresentation.sectionBadge(modes: modes, summary: summary)

        VigilCollapsibleSection(
            "执行异常拦截",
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
            VStack(spacing: 0) {
                HStack(alignment: .center, spacing: 12) {
                    Text("默认仅记录，确认无误报后再开启拦截")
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
                    ruleRow(
                        meta: meta,
                        mode: modes[meta.ruleId],
                        stats: ImmuneGraduationPresentation.stats(for: meta.ruleId, in: summary)
                    )
                }
            }
        }
        .onAppear {
            if store.immuneAuditSummary == nil {
                store.fetchImmuneAuditSummary(sinceDays: 30)
            }
        }
        .onChange(of: store.immuneAuditSummary) { _, nextSummary in
            if !hasUserToggled,
               ImmuneGraduationPresentation.shouldDefaultExpand(
                   modes: store.immuneRuleModes,
                   summary: nextSummary
               ) {
                isExpanded = true
            }
        }
    }

    private func ruleRow(
        meta: ImmuneGraduationPresentation.RuleMeta,
        mode: ImmuneRuleExecutionMode,
        stats: ImmuneRuleAuditStatsDTO?
    ) -> some View {
        let badge = ImmuneGraduationPresentation.statusBadge(mode: mode, stats: stats)
        let scorecard = ImmuneGraduationPresentation.scorecardText(stats: stats)
        let earlyHint = ImmuneGraduationPresentation.earlyTrialHint(mode: mode, stats: stats)
        let isInfoExpanded = expandedInfoRuleIds.contains(meta.ruleId)
        let isInfoHovered = hoveredInfoRuleId == meta.ruleId

        return VStack(alignment: .leading, spacing: 10) {
            HStack(alignment: .center, spacing: 16) {
                VStack(alignment: .leading, spacing: 4) {
                    HStack(alignment: .center, spacing: 6) {
                        Text(meta.title)
                            .font(VigilSettingsTypography.rowTitle)
                            .foregroundStyle(VigilSettingsTheme.rowTitle)
                            .fixedSize(horizontal: false, vertical: true)

                        if let badge {
                            VigilSoftTag(
                                title: badge.title,
                                tint: badge.isEarlyTrial ? PulsePalette.amber : PulsePalette.emerald,
                                fillOpacity: 0.14
                            )
                        }

                        Button {
                            if expandedInfoRuleIds.contains(meta.ruleId) {
                                expandedInfoRuleIds.remove(meta.ruleId)
                            } else {
                                expandedInfoRuleIds.insert(meta.ruleId)
                            }
                        } label: {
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
                        .onHover { hovering in
                            if hovering {
                                hoveredInfoRuleId = meta.ruleId
                            } else if hoveredInfoRuleId == meta.ruleId {
                                hoveredInfoRuleId = nil
                            }
                        }
                        .animation(reduceMotion ? nil : VigilSettingsMotion.hover, value: isInfoHovered)
                        .animation(reduceMotion ? nil : VigilSettingsMotion.hover, value: isInfoExpanded)
                        .help(meta.tooltip)
                    }

                    Text(meta.subtitle)
                        .font(VigilSettingsTypography.body)
                        .foregroundStyle(VigilSettingsTheme.rowDescription)
                        .fixedSize(horizontal: false, vertical: true)

                    Text(scorecard)
                        .font(VigilSettingsTypography.caption)
                        .monospacedDigit()
                        .foregroundStyle(VigilSettingsTheme.metaText)

                    if let earlyHint {
                        Text(earlyHint)
                            .font(VigilSettingsTypography.caption)
                            .foregroundStyle(PulsePalette.amber.opacity(0.88))
                            .fixedSize(horizontal: false, vertical: true)
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .contentShape(Rectangle())
                .help(meta.tooltip)

                VigilSegmentedPicker(
                    options: ImmuneRuleExecutionMode.allCases,
                    selection: mode,
                    titleForOption: { ImmuneGraduationPresentation.modeLabel($0) },
                    expands: false
                ) { nextMode in
                    store.setImmuneRuleMode(ruleId: meta.ruleId, mode: nextMode)
                }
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
