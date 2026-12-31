import SwiftUI

// ============================================================================
// SessionHygieneAuditView — 会话维度换窗与压缩审计面板
//
// 设计与渲染红线：
// 1. 全文件严禁 `.blur(...)`、`.compositingGroup()`、`.transition(.move(edge: .top))`、`matchedGeometryEffect` 与 `LazyVStack`；
// 2. 严禁英文全大写 eyebrow/kicker、渐变文字或 emoji 图标，统一使用 SF Symbols 与 Vigil 设置原语；
// 3. 所有交互控件使用 `.focusable(false).focusEffectDisabled()`，动效响应 `@Environment(\.accessibilityReduceMotion)`。
// ============================================================================

enum SessionHygieneQuickFilter: String, CaseIterable, Identifiable, Hashable {
    case all
    case ignoredDegraded
    case falsePositive
    case adopted

    var id: String { rawValue }

    var title: String {
        switch self {
        case .all: return "全部"
        case .ignoredDegraded: return "忽略后变慢"
        case .falsePositive: return "已标误报"
        case .adopted: return "已采纳"
        }
    }

    func matches(_ row: SessionHygieneAuditRow) -> Bool {
        switch self {
        case .all:
            return true
        case .ignoredDegraded:
            return row.outcome == .ignoredDegraded
        case .falsePositive:
            return row.outcome == .falsePositive
                || row.events.contains(where: { $0.userFeedback == .falsePositive })
        case .adopted:
            return row.outcome == .adoptedCompacted || row.outcome == .adoptedRolledOver
        }
    }
}

struct SessionHygieneAuditView: View {
    let store: PulseStore
    var showHeaderControls: Bool = true

    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.vigilSettingsNavigation) private var navigation
    @State private var selectedQuickFilter: SessionHygieneQuickFilter = .all
    @State private var expandedSessionIds: Set<String> = []
    @State private var hoveredSessionId: String? = nil
    @State private var isSessionTableExpanded: Bool = false
    @State private var currentPage: Int = 0

    static let windowOptions: [Int] = [7, 14, 30]
    static let pageSize: Int = 15

    static func filterSessions(
        _ sessions: [SessionHygieneAuditRow],
        filter: SessionHygieneQuickFilter
    ) -> [SessionHygieneAuditRow] {
        sessions.filter { filter.matches($0) }
    }

    private var chevronAnimation: Animation? {
        reduceMotion ? nil : VigilSettingsMotion.hover
    }

    private var snapshot: SessionHygieneAuditSnapshot? {
        store.hygieneSessionAudit
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            if showHeaderControls {
                compactControlsRow
            } else {
                embeddedContextPolicyBar
            }

            if let snapshot {
                kpiStrip(for: snapshot)
                sessionListSection(for: snapshot)
            } else if store.isHygieneSessionAuditLoading {
                loadingCard
            } else {
                emptyCard(sinceDays: store.hygieneSessionAuditWindowDays)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(.top, 14)
        .onAppear {
            if store.hygieneSessionAudit == nil && !store.isHygieneSessionAuditLoading {
                store.refreshHygieneSessionAudit(sinceDays: store.hygieneSessionAuditWindowDays)
            }
        }
    }

    // MARK: - 独立挂载时的轻量时间窗工具条（嵌在父级 Tab 栏时隐藏）

    private var contextPolicySettingsLinkButton: some View {
        VigilGhostLinkButton(
            title: "自动整理设置",
            icon: "slider.horizontal.3"
        ) {
            if let navigation {
                navigation.openContextPolicySettings()
            } else {
                store.requestOpenContextPolicySettings()
            }
        }
        .help("前往「AI 工具与运行策略」设置各工具的上下文容量与自动整理")
    }

    private var embeddedContextPolicyBar: some View {
        HStack(alignment: .center, spacing: 8) {
            Text("调整各工具上下文容量与自动整理策略")
                .font(VigilSettingsTypography.caption)
                .foregroundStyle(VigilSettingsTheme.metaText)

            Spacer(minLength: 8)

            contextPolicySettingsLinkButton
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 6)
        .background(
            RoundedRectangle(cornerRadius: VigilSettingsRadius.control, style: .continuous)
                .fill(VigilSettingsTheme.groupBackground)
                .overlay(
                    RoundedRectangle(cornerRadius: VigilSettingsRadius.control, style: .continuous)
                        .stroke(VigilSettingsTheme.groupBorder, lineWidth: 1)
                )
        )
    }

    private var compactControlsRow: some View {
        HStack(alignment: .center, spacing: 8) {
            VigilSettingsInfoTipButton(
                text: "按会话追踪每次上下文压缩与开新窗建议的实际效果，校准提醒阈值并识别误报。"
            )

            contextPolicySettingsLinkButton

            Spacer(minLength: 8)

            VigilSegmentedPicker(
                options: Self.windowOptions,
                selection: store.hygieneSessionAuditWindowDays,
                titleForOption: { "\($0) 天" },
                expands: false
            ) { days in
                guard store.hygieneSessionAuditWindowDays != days || snapshot == nil else { return }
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

    // MARK: - 4 格紧凑汇总卡

    private func kpiStrip(for snapshot: SessionHygieneAuditSnapshot) -> some View {
        HStack(spacing: 8) {
            kpiCard(
                title: "已监控会话",
                value: "\(snapshot.totalSessions)",
                valueTint: VigilSettingsTheme.cardTitle,
                subtitle: "近 \(snapshot.sinceDays) 天",
                tooltip: "近 \(snapshot.sinceDays) 天触发过开新窗或压缩提醒的会话数"
            )

            kpiCard(
                title: "采纳率",
                value: Self.formatRatePercent(snapshot.adoptionRate),
                valueTint: (snapshot.adoptionRate ?? 0) >= 0.5 ? PulsePalette.emerald : VigilSettingsTheme.rowTitle,
                subtitle: "共 \(snapshot.totalAlerts) 次 · 采纳 \(snapshot.adoptedCount)",
                tooltip: "提醒后及时执行压缩或开新窗的比例"
            )

            kpiCard(
                title: "忽略后变慢",
                value: "\(snapshot.ignoredDegradedCount) 次",
                valueTint: snapshot.ignoredDegradedCount > 0 ? PulsePalette.coral : PulsePalette.emerald,
                subtitle: "平稳 \(snapshot.ignoredRecoveredCount) 次",
                tooltip: "忽略提醒后响应明显变慢的会话次数"
            )

            kpiCard(
                title: "误报率",
                value: Self.formatRatePercent(snapshot.falsePositiveRate),
                valueTint: (snapshot.falsePositiveRate ?? 0) > 0.2 ? PulsePalette.amber : VigilSettingsTheme.rowTitle,
                subtitle: "已标 \(snapshot.falsePositiveCount) 次",
                tooltip: "手动标记为误报的占比，用于校准提醒阈值"
            )
        }
    }

    private func kpiCard(
        title: String,
        value: String,
        valueTint: Color,
        subtitle: String?,
        tooltip: String
    ) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            HStack(spacing: 3) {
                Text(title)
                    .font(VigilSettingsTypography.captionMedium)
                    .foregroundStyle(VigilSettingsTheme.rowDescription)
                    .lineLimit(1)

                VigilSettingsInfoTipButton(text: tooltip, compact: true)
            }

            Text(value)
                .font(VigilSettingsTypography.kpiCompact)
                .monospacedDigit()
                .foregroundStyle(valueTint)
                .lineLimit(1)
                .minimumScaleFactor(0.8)

            if let subtitle, !subtitle.isEmpty {
                Text(subtitle)
                    .font(VigilSettingsTypography.caption)
                    .monospacedDigit()
                    .foregroundStyle(VigilSettingsTheme.metaText)
                    .lineLimit(1)
                    .truncationMode(.tail)
            }
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 10)
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
        .background(
            RoundedRectangle(cornerRadius: VigilSettingsRadius.card, style: .continuous)
                .fill(VigilSettingsTheme.groupBackground)
                .overlay(
                    RoundedRectangle(cornerRadius: VigilSettingsRadius.card, style: .continuous)
                        .stroke(VigilSettingsTheme.groupBorder, lineWidth: 1)
                )
        )
        .help(tooltip)
    }

    // MARK: - 会话维度审计列表

    @ViewBuilder
    private func sessionListSection(for snapshot: SessionHygieneAuditSnapshot) -> some View {
        if snapshot.sessions.isEmpty {
            emptyCard(sinceDays: snapshot.sinceDays)
        } else {
            let filteredSessions = Self.filterSessions(snapshot.sessions, filter: selectedQuickFilter)
            let totalPages = max(1, (filteredSessions.count + Self.pageSize - 1) / Self.pageSize)
            let safePage = min(max(0, currentPage), totalPages - 1)
            let pageStart = safePage * Self.pageSize
            let pageEnd = min(filteredSessions.count, pageStart + Self.pageSize)
            let pagedSessions = Array(filteredSessions[pageStart..<pageEnd])

            VigilCollapsibleSection(
                "会话换窗明细",
                summary: "\(snapshot.sessions.count) 个会话",
                topPadding: 6,
                isExpanded: $isSessionTableExpanded
            ) {
                VStack(alignment: .leading, spacing: 8) {
                    HStack(alignment: .center, spacing: 6) {
                        ForEach(SessionHygieneQuickFilter.allCases) { option in
                            let optionCount = Self.filterSessions(snapshot.sessions, filter: option).count
                            let dotColor: Color? = {
                                switch option {
                                case .all: return nil
                                case .ignoredDegraded: return optionCount > 0 ? PulsePalette.coral : nil
                                case .falsePositive: return optionCount > 0 ? PulsePalette.amber : nil
                                case .adopted: return optionCount > 0 ? PulsePalette.emerald : nil
                                }
                            }()
                            VigilFilterPill(
                                title: option.title,
                                count: option == .all ? snapshot.sessions.count : (optionCount > 0 ? optionCount : nil),
                                dotColor: dotColor,
                                isSelected: selectedQuickFilter == option
                            ) {
                                selectedQuickFilter = option
                                currentPage = 0
                            }
                        }

                        Spacer(minLength: 0)
                    }

                    if filteredSessions.isEmpty {
                        HStack(spacing: 10) {
                            Text("当前筛选下暂无匹配的会话记录。")
                                .font(VigilSettingsTypography.body)
                                .foregroundStyle(VigilSettingsTheme.rowDescription)
                            Spacer(minLength: 8)
                            VigilActionButton(title: "查看全部", tone: .neutral, compact: true) {
                                selectedQuickFilter = .all
                                currentPage = 0
                            }
                        }
                        .padding(.horizontal, 14)
                        .padding(.vertical, 12)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .background(
                            RoundedRectangle(cornerRadius: VigilSettingsRadius.card, style: .continuous)
                                .fill(VigilSettingsTheme.groupBackground)
                                .overlay(
                                    RoundedRectangle(cornerRadius: VigilSettingsRadius.card, style: .continuous)
                                        .stroke(VigilSettingsTheme.groupBorder, lineWidth: 1)
                                )
                        )
                    } else {
                        ForEach(pagedSessions) { row in
                            sessionRowCard(row)
                        }

                        if totalPages > 1 {
                            HStack(spacing: 8) {
                                Text("显示第 \(pageStart + 1)–\(pageEnd) 条，共 \(filteredSessions.count) 条")
                                    .font(VigilSettingsTypography.caption)
                                    .monospacedDigit()
                                    .foregroundStyle(VigilSettingsTheme.metaText)

                                Spacer(minLength: 8)

                                VigilActionButton(title: "上一页", tone: .neutral, compact: true) {
                                    currentPage = max(0, safePage - 1)
                                }
                                .disabled(safePage == 0)
                                .opacity(safePage == 0 ? 0.45 : 1.0)

                                Text("\(safePage + 1) / \(totalPages)")
                                    .font(VigilSettingsTypography.captionMedium)
                                    .monospacedDigit()
                                    .foregroundStyle(VigilSettingsTheme.rowTitleMuted)

                                VigilActionButton(title: "下一页", tone: .neutral, compact: true) {
                                    currentPage = min(totalPages - 1, safePage + 1)
                                }
                                .disabled(safePage >= totalPages - 1)
                                .opacity(safePage >= totalPages - 1 ? 0.45 : 1.0)
                            }
                            .padding(.top, 4)
                        }
                    }
                }
                .padding(.horizontal, 12)
                .padding(.bottom, 12)
                .frame(maxWidth: .infinity, alignment: .leading)
            }
        }
    }

    private func sessionRowCard(_ row: SessionHygieneAuditRow) -> some View {
        let isExpanded = expandedSessionIds.contains(row.id)
        let isHovered = hoveredSessionId == row.id
        let projectName = Self.projectDisplayName(for: row)
        let outcomeTint = Self.outcomeTint(for: row.outcome)
        let alertSummary = Self.alertCompositionSummary(for: row)
        let hostName = row.agent.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            ? "未知工具"
            : CostAuditView.agentDisplayName(for: row.agent)

        let trimmedOutcomeSummary = row.outcomeSummary.trimmingCharacters(in: .whitespacesAndNewlines)

        return VStack(alignment: .leading, spacing: 0) {
            Button {
                if isExpanded {
                    expandedSessionIds.remove(row.id)
                } else {
                    expandedSessionIds.insert(row.id)
                }
            } label: {
                VStack(alignment: .leading, spacing: 6) {
                    // 顶部行：项目名 + 宿主微标 + 结论胶囊 + 相对时间 + 展开箭头
                    HStack(alignment: .center, spacing: 8) {
                        Text(projectName)
                            .font(VigilSettingsTypography.rowTitleStrong)
                            .foregroundStyle(VigilSettingsTheme.cardTitle)
                            .lineLimit(1)
                            .truncationMode(.middle)

                        VigilSoftTag(
                            title: hostName,
                            tint: AgentBrand.accentColor(for: row.agent),
                            fillOpacity: 0.12
                        )

                        VigilStatusBadge(title: row.outcome.displayLabel, tint: outcomeTint)
                            .help(trimmedOutcomeSummary.isEmpty ? row.outcome.displayLabel : trimmedOutcomeSummary)

                        Spacer(minLength: 8)

                        Text(Self.relativeTimeLabel(for: row.lastAlertAt))
                            .font(VigilSettingsTypography.caption)
                            .monospacedDigit()
                            .foregroundStyle(VigilSettingsTheme.metaText)

                        Image(systemName: "chevron.down")
                            .font(VigilSettingsTypography.captionMedium)
                            .foregroundStyle(isHovered ? VigilSettingsTheme.rowTitleMuted : VigilSettingsTheme.metaText)
                            .rotationEffect(.degrees(isExpanded ? 180 : 0))
                            .animation(chevronAnimation, value: isExpanded)
                    }

                    // 次行摘要：仅保留硬指标（提醒构成 + 峰值水位 + 峰值响应耗时）
                    HStack(alignment: .center, spacing: 6) {
                        if !alertSummary.isEmpty {
                            Text(alertSummary)
                                .font(VigilSettingsTypography.captionMedium)
                                .monospacedDigit()
                                .foregroundStyle(VigilSettingsTheme.bodyEmphasis)
                        }

                        if let fillRatio = row.peakContextFillRatio {
                            if !alertSummary.isEmpty {
                                Text("·")
                                    .font(VigilSettingsTypography.caption)
                                    .foregroundStyle(VigilSettingsTheme.metaText)
                            }
                            Text("最高上下文占用 \(Int((fillRatio * 100).rounded()))%")
                                .font(VigilSettingsTypography.caption)
                                .monospacedDigit()
                                .foregroundStyle(VigilSettingsTheme.metaText)
                        }

                        if let peakMs = row.peakLatencyMs, peakMs > 0 {
                            Text("·")
                                .font(VigilSettingsTypography.caption)
                                .foregroundStyle(VigilSettingsTheme.metaText)
                            Text("峰值响应 \(Self.formatDurationSeconds(peakMs))")
                                .font(VigilSettingsTypography.caption)
                                .monospacedDigit()
                                .foregroundStyle(VigilSettingsTheme.metaText)
                        }
                    }
                }
                .padding(.horizontal, 14)
                .padding(.vertical, 12)
                .frame(maxWidth: .infinity, alignment: .leading)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .focusable(false)
            .focusEffectDisabled()
            .onHover { hovering in
                hoveredSessionId = hovering ? row.id : (hoveredSessionId == row.id ? nil : hoveredSessionId)
            }

            if isExpanded {
                VigilSettingsDivider()
                VStack(alignment: .leading, spacing: 8) {
                    if !trimmedOutcomeSummary.isEmpty {
                        Text(trimmedOutcomeSummary)
                            .font(VigilSettingsTypography.caption)
                            .foregroundStyle(VigilSettingsTheme.rowDescription)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                    eventTimeline(row.events)
                }
                .padding(.horizontal, 14)
                .padding(.vertical, 10)
            }
        }
        .background(
            RoundedRectangle(cornerRadius: VigilSettingsRadius.card, style: .continuous)
                .fill(VigilSettingsTheme.groupBackground)
                .overlay(
                    RoundedRectangle(cornerRadius: VigilSettingsRadius.card, style: .continuous)
                        .fill(Color.white.opacity(isHovered ? 0.025 : 0.0))
                )
                .overlay(
                    RoundedRectangle(cornerRadius: VigilSettingsRadius.card, style: .continuous)
                        .stroke(
                            Color.white.opacity(isExpanded ? 0.16 : (isHovered ? 0.14 : 0.08)),
                            lineWidth: 1
                        )
                )
        )
        .animation(reduceMotion ? nil : VigilSettingsMotion.hover, value: isHovered)
    }

    private func eventTimeline(_ events: [SessionHygieneAuditEvent]) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            if events.isEmpty {
                Text("暂无单次提醒明细")
                    .font(VigilSettingsTypography.caption)
                    .foregroundStyle(VigilSettingsTheme.metaText)
            } else {
                ForEach(events) { event in
                    eventTimelineRow(event)
                }
            }
        }
    }

    private func eventTimelineRow(_ event: SessionHygieneAuditEvent) -> some View {
        let tierTint = Self.tierTint(for: event.tier)
        let trimmedSummary = event.summary.trimmingCharacters(in: .whitespacesAndNewlines)
        let summaryText = trimmedSummary.isEmpty
            ? Self.localizedReasonLabel(event.primaryReason)
            : trimmedSummary

        return HStack(alignment: .top, spacing: 10) {
            VStack(alignment: .leading, spacing: 5) {
                HStack(alignment: .center, spacing: 6) {
                    Text(Self.formatTimestamp(event.timestamp))
                        .font(VigilSettingsTypography.code)
                        .monospacedDigit()
                        .foregroundStyle(VigilSettingsTheme.metaText)

                    VigilSoftTag(
                        title: event.tier.displayLabel,
                        tint: tierTint,
                        fillOpacity: 0.14
                    )

                    if !summaryText.isEmpty {
                        Text(summaryText)
                            .font(VigilSettingsTypography.control)
                            .foregroundStyle(VigilSettingsTheme.rowTitle)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                }

                // 指标碎片
                let metricFragments = Self.eventMetricFragments(for: event)
                if !metricFragments.isEmpty {
                    HStack(spacing: 6) {
                        ForEach(Array(metricFragments.enumerated()), id: \.offset) { index, fragment in
                            if index > 0 {
                                Text("·")
                                    .font(VigilSettingsTypography.caption)
                                    .foregroundStyle(VigilSettingsTheme.metaText)
                            }
                            Text(fragment)
                                .font(VigilSettingsTypography.caption)
                                .monospacedDigit()
                                .foregroundStyle(VigilSettingsTheme.metaText)
                        }
                    }
                }

                // 反事实备注与额外耗时
                if (event.note?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty == false)
                    || (event.extraWastedMs ?? 0) > 0 {
                    HStack(alignment: .center, spacing: 8) {
                        if let note = event.note,
                           !note.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                            Text(note)
                                .font(VigilSettingsTypography.caption)
                                .foregroundStyle(VigilSettingsTheme.rowDescription)
                                .fixedSize(horizontal: false, vertical: true)
                        }

                        if let wasted = event.extraWastedMs, wasted > 0 {
                            VigilSoftTag(
                                title: "额外耗时 \(Self.formatDurationSeconds(wasted))",
                                tint: PulsePalette.coral,
                                fillOpacity: 0.12
                            )
                            .monospacedDigit()
                        }
                    }
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)

            // 右侧反馈操作
            if event.userFeedback == .falsePositive {
                VigilStatusBadge(title: "已标误报", tint: PulsePalette.amber)
            } else {
                VigilGhostLinkButton(
                    title: "标为误报",
                    icon: "exclamationmark.bubble",
                    tint: PulsePalette.amber
                ) {
                    store.submitImmuneTraceFeedback(
                        traceId: event.traceId,
                        feedback: ImmuneUserFeedback.falsePositive.rawValue
                    )
                }
                .help("标记此次提醒为误报，用于校准后续阈值")
            }
        }
        .padding(10)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(
            RoundedRectangle(cornerRadius: VigilSettingsRadius.inset, style: .continuous)
                .fill(VigilSettingsTheme.insetSurface)
        )
    }

    // MARK: - 空态与加载态

    private var loadingCard: some View {
        HStack(spacing: 10) {
            ProgressView()
                .controlSize(.small)
            Text("正在汇总近 \(store.hygieneSessionAuditWindowDays) 天会话清理与重开记录…")
                .font(VigilSettingsTypography.body)
                .foregroundStyle(VigilSettingsTheme.rowDescription)
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 20)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(
            RoundedRectangle(cornerRadius: VigilSettingsRadius.card, style: .continuous)
                .fill(VigilSettingsTheme.groupBackground)
                .overlay(
                    RoundedRectangle(cornerRadius: VigilSettingsRadius.card, style: .continuous)
                        .stroke(VigilSettingsTheme.groupBorder, lineWidth: 1)
                )
        )
    }

    private func emptyCard(sinceDays: Int) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 8) {
                Image(systemName: "clock.arrow.circlepath")
                    .font(VigilSettingsTypography.rowTitle)
                    .foregroundStyle(PulsePalette.sky)
                Text("近 \(sinceDays) 天暂无压缩或开新窗建议记录")
                    .font(VigilSettingsTypography.rowTitleStrong)
                    .foregroundStyle(VigilSettingsTheme.rowTitle)
            }
            Text("触发压缩或开新窗建议后自动记录")
                .font(VigilSettingsTypography.body)
                .foregroundStyle(VigilSettingsTheme.rowDescription)
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 18)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(
            RoundedRectangle(cornerRadius: VigilSettingsRadius.card, style: .continuous)
                .fill(VigilSettingsTheme.groupBackground)
                .overlay(
                    RoundedRectangle(cornerRadius: VigilSettingsRadius.card, style: .continuous)
                        .stroke(VigilSettingsTheme.groupBorder, lineWidth: 1)
                )
        )
    }

    // MARK: - Pure Formatting Helpers

    static func projectDisplayName(for row: SessionHygieneAuditRow) -> String {
        let trimmed = row.projectKey.trimmingCharacters(in: .whitespacesAndNewlines)
        if !trimmed.isEmpty {
            let lastComponent = URL(fileURLWithPath: trimmed).lastPathComponent
            if !lastComponent.isEmpty && lastComponent != "/" {
                return lastComponent
            }
            return trimmed
        }
        let prefix = String(row.sessionId.prefix(8))
        return prefix.isEmpty ? "未命名会话" : prefix
    }

    static func formatRatePercent(_ rate: Double?) -> String {
        guard let rate, rate.isFinite else { return "—" }
        let clamped = max(0, min(1, rate))
        return "\(Int((clamped * 100).rounded()))%"
    }

    static func formatDurationSeconds(_ ms: Double) -> String {
        guard ms > 0, ms.isFinite else { return "--" }
        if ms < 1000 { return "<1s" }
        let seconds = ms / 1000.0
        if seconds < 60 {
            return String(format: "%.1fs", seconds)
        }
        let minutes = Int(seconds / 60.0)
        let remSeconds = Int(seconds.rounded()) % 60
        return "\(minutes)m\(remSeconds)s"
    }

    static func alertCompositionSummary(for row: SessionHygieneAuditRow) -> String {
        var parts: [String] = []
        if row.compactSuggestedCount > 0 {
            parts.append("建议 /compact \(row.compactSuggestedCount)")
        }
        if row.rolloverSuggestedCount > 0 {
            parts.append("建议开新窗 \(row.rolloverSuggestedCount)")
        }
        if row.urgentRolloverCount > 0 {
            parts.append("立即开新窗 \(row.urgentRolloverCount)")
        }
        if parts.isEmpty && row.totalAlerts > 0 {
            parts.append("共 \(row.totalAlerts) 次提醒")
        }
        return parts.joined(separator: " · ")
    }

    static func eventMetricFragments(for event: SessionHygieneAuditEvent) -> [String] {
        var fragments: [String] = []
        if let fillRatio = event.contextFillRatio {
            fragments.append("占用 \(Int((fillRatio * 100).rounded()))%")
        }
        if let compactions = event.compactionCount, compactions > 0 {
            fragments.append("已压缩 \(compactions) 次")
        }
        if let latencyMs = event.recentMedianLatencyMs, latencyMs > 0 {
            fragments.append("中位响应 \(formatDurationSeconds(latencyMs))")
        }
        if let images = event.activeWindowImageCount, images > 0 {
            fragments.append("图片 \(images) 张")
        }
        return fragments
    }

    static func localizedReasonLabel(_ raw: String) -> String {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return "" }
        switch SessionHygieneReasonCode(rawValue: trimmed) {
        case .compactionFloorHigh: return "压缩底噪过高"
        case .compactionCountHigh: return "连续压缩次数偏多"
        case .contextFillHigh: return "上下文水位偏高"
        case .cacheThrashing: return "缓存持续未命中"
        case .multimodalBloat: return "活跃图片负载偏重"
        case .diskFootprintBloat: return "会话磁盘体积偏大"
        case .latencyDegraded: return "首字响应明显变慢"
        case .memoryDriftCompounded: return "高水位叠加报错循环"
        case .multiWatchCompounded: return "多项对话负载指标超线"
        case .idleCacheCold: return "长对话闲置后缓存过期"
        case .unknown, .none: return trimmed
        }
    }

    static func outcomeTint(for outcome: HygieneSessionOutcome) -> Color {
        switch outcome {
        case .adoptedCompacted, .adoptedRolledOver:
            return PulsePalette.emerald
        case .ignoredDegraded:
            return PulsePalette.coral
        case .ignoredRecovered:
            return PulsePalette.sky
        case .falsePositive:
            return PulsePalette.amber
        case .pending, .unknown:
            return VigilSettingsTheme.metaText
        }
    }

    private static func tierTint(for tier: HygieneGuidanceTier) -> Color {
        switch tier {
        case .compactRecoverable:
            return PulsePalette.sky
        case .rolloverRecommended:
            return PulsePalette.amber
        case .urgentRollover:
            return PulsePalette.coral
        case .unknown:
            return VigilSettingsTheme.metaText
        }
    }

    static func relativeTimeLabel(for rawTs: Double, now: Date = Date()) -> String {
        guard rawTs > 0, rawTs.isFinite else { return "--" }
        let secondsEpoch = rawTs > 1_000_000_000_000 ? rawTs / 1000.0 : rawTs
        let delta = max(0, now.timeIntervalSince1970 - secondsEpoch)
        if delta < 60 { return "刚刚" }
        if delta < 3600 { return "\(Int(delta / 60)) 分钟前" }
        if delta < 86400 { return "\(Int(delta / 3600)) 小时前" }
        let days = Int(delta / 86400)
        if days < 30 { return "\(days) 天前" }
        return formatTimestamp(rawTs)
    }

    private static func formatTimestamp(_ rawTs: Double) -> String {
        guard rawTs > 0, rawTs.isFinite else { return "--" }
        let epochMs = rawTs > 1_000_000_000_000 ? Int64(rawTs) : Int64(rawTs * 1000.0)
        return VigilSettingsFormat.shortDateTime(epochMs)
    }
}
