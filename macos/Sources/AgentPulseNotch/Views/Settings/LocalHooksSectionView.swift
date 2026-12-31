import AppKit
import SwiftUI

// ============================================================================
// LocalHooksSectionView — 本机 Coding Agent Hook 盘点与冲突治理区块
//
// 渲染与文案红线：
// 1. 严禁使用高开销或禁用 SwiftUI 修饰符与动态布局容器；
// 2. 不使用 emoji 图标，统一使用 SF Symbols 与 SettingsComponents 原语；
// 3. 所有动效响应 `@Environment(\.accessibilityReduceMotion)`。
// ============================================================================

enum LocalHooksPresentation {
    enum FilterTab: String, CaseIterable, Identifiable, Sendable {
        case external
        case conflicts
        case muted
        case all

        var id: String { rawValue }

        var title: String {
            switch self {
            case .external:
                return "外部 Hook"
            case .conflicts:
                return "冲突与风险"
            case .muted:
                return "已屏蔽"
            case .all:
                return "全部（含 Vigil）"
            }
        }
    }

    static func filterItems(_ items: [LocalHookItem], tab: FilterTab) -> [LocalHookItem] {
        let filtered: [LocalHookItem]
        switch tab {
        case .external:
            filtered = items.filter { !$0.isVigil }
        case .conflicts:
            filtered = items.filter {
                !$0.isVigil
                    && $0.status == .active
                    && ($0.riskLevel == .high || $0.riskLevel == .warn)
            }
        case .muted:
            filtered = items.filter { $0.status == .muted }
        case .all:
            filtered = items
        }

        return filtered
            .enumerated()
            .sorted { lhs, rhs in
                let lhsRank = sortRank(for: lhs.element)
                let rhsRank = sortRank(for: rhs.element)
                if lhsRank != rhsRank {
                    return lhsRank < rhsRank
                }
                return lhs.offset < rhs.offset
            }
            .map(\.element)
    }

    private static func sortRank(for item: LocalHookItem) -> Int {
        if item.isVigil {
            return 4
        }
        if item.status == .muted {
            return 3
        }
        switch item.riskLevel {
        case .high:
            return 0
        case .warn:
            return 1
        case .info, .none:
            return 2
        }
    }

    static func originLabel(for item: LocalHookItem) -> String {
        switch item.originKind {
        case .vigil:
            return "Vigil 自身"
        case .plugin:
            if let pluginName = item.pluginName?.trimmingCharacters(in: .whitespacesAndNewlines),
               !pluginName.isEmpty {
                return "插件 · \(pluginName)"
            }
            return "插件 Hook"
        case .piExtension:
            return "Pi 扩展"
        case .userConfig:
            return "外部配置"
        }
    }

    static func riskBadgeMeta(for item: LocalHookItem) -> (title: String, tint: Color)? {
        guard item.status != .muted else { return nil }
        if let highConflict = item.conflicts.first(where: { $0.level == .high }) {
            let label = highConflict.label.trimmingCharacters(in: .whitespacesAndNewlines)
            return (label.isEmpty ? "高风险" : label, PulsePalette.coral)
        }
        if let warnConflict = item.conflicts.first(where: { $0.level == .warn }) {
            let label = warnConflict.label.trimmingCharacters(in: .whitespacesAndNewlines)
            return (label.isEmpty ? "存在重叠" : label, PulsePalette.amber)
        }
        return nil
    }

    static func summaryText(for snapshot: LocalHooksSnapshot?) -> String {
        guard let snapshot else {
            return "正在扫描本机各工具 Hook 配置…"
        }
        let summary = snapshot.summary
        if summary.externalCount == 0 && summary.mutedCount == 0 {
            if summary.totalCount == 0 {
                return "暂未在本机探测到已配置的 Hook"
            }
            return "未发现外部 Hook · 当前仅 Vigil 自身 Hook 在运行（\(summary.vigilCount) 个）"
        }

        var parts: [String] = []
        if summary.conflictCount > 0 {
            parts.append("发现 \(summary.externalCount) 个外部 Hook（\(summary.conflictCount) 个存在冲突或阻断风险）")
        } else {
            parts.append("发现 \(summary.externalCount) 个外部 Hook（未发现阻断或重叠风险）")
        }
        if summary.mutedCount > 0 {
            parts.append("已屏蔽 \(summary.mutedCount) 个")
        }
        return parts.joined(separator: " · ")
    }

    static func emptyStateText(for tab: FilterTab) -> String {
        switch tab {
        case .external:
            return "当前未检测到外部 Hook，仅运行 Vigil 自身观测配置。"
        case .conflicts:
            return "当前没有检测到潜在冲突或可能阻断结束的外部 Hook。"
        case .muted:
            return "当前没有已屏蔽的外部 Hook。"
        case .all:
            return "本机暂未配置任何 Coding Agent Hook。"
        }
    }
}

struct LocalHooksSectionView: View {
    static let defaultVisibleHookLimit = 6
    static let conflictTabVisibleLimit = 12

    let store: PulseStore
    let embeddedInDisclosure: Bool

    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var selectedTab: LocalHooksPresentation.FilterTab
    @State private var expandedHookIds: Set<String>
    @State private var confirmUninstallHookId: String?
    @State private var showAllFilteredHooks: Bool = false

    @MainActor
    static func disclosureSummary(for store: PulseStore) -> (text: String, hasConflicts: Bool) {
        guard let snapshot = store.localHooksSnapshot else {
            return (store.isLocalHooksLoading ? "正在扫描…" : "未扫描", false)
        }
        let externalCount = snapshot.items.isEmpty
            ? snapshot.summary.externalCount
            : snapshot.items.reduce(into: 0) { count, item in
                if !item.isVigil {
                    count += 1
                }
            }
        let conflictCount = snapshot.items.isEmpty
            ? snapshot.summary.conflictCount
            : snapshot.items.reduce(into: 0) { count, item in
                if !item.isVigil
                    && item.status == .active
                    && (item.riskLevel == .high || item.riskLevel == .warn) {
                    count += 1
                }
            }
        if externalCount == 0 {
            return ("未发现外部 Hook", false)
        }
        if conflictCount > 0 {
            return ("\(externalCount) 个外部 · \(conflictCount) 项风险", true)
        }
        return ("\(externalCount) 个外部 · 0 冲突", false)
    }

    init(
        store: PulseStore,
        initialTab: LocalHooksPresentation.FilterTab = .external,
        initialExpandedHookIds: Set<String> = [],
        initialConfirmUninstallHookId: String? = nil,
        embeddedInDisclosure: Bool = false
    ) {
        self.store = store
        self.embeddedInDisclosure = embeddedInDisclosure
        self._selectedTab = State(initialValue: initialTab)
        self._expandedHookIds = State(initialValue: initialExpandedHookIds)
        self._confirmUninstallHookId = State(initialValue: initialConfirmUninstallHookId)
    }

    private struct DerivedListState {
        let totalCount: Int
        let externalCount: Int
        let conflictCount: Int
        let mutedCount: Int
        let conflictDotColor: Color?
        let filteredItems: [LocalHookItem]
    }

    private func computeDerivedState(from snapshot: LocalHooksSnapshot?) -> DerivedListState {
        let items = snapshot?.items ?? []
        var externalCount = 0
        var conflictCount = 0
        var mutedCount = 0
        var hasHighConflict = (snapshot?.summary.blockingStopCount ?? 0) > 0

        for item in items {
            if !item.isVigil {
                externalCount += 1
                if item.status == .active && (item.riskLevel == .high || item.riskLevel == .warn) {
                    conflictCount += 1
                    if item.riskLevel == .high {
                        hasHighConflict = true
                    }
                }
            }
            if item.status == .muted {
                mutedCount += 1
            }
        }

        let dotColor: Color? = conflictCount > 0
            ? (hasHighConflict ? PulsePalette.coral : PulsePalette.amber)
            : nil

        return DerivedListState(
            totalCount: items.count,
            externalCount: externalCount,
            conflictCount: conflictCount,
            mutedCount: mutedCount,
            conflictDotColor: dotColor,
            filteredItems: LocalHooksPresentation.filterItems(items, tab: selectedTab)
        )
    }

    private var visibleLimit: Int {
        selectedTab == .conflicts ? Self.conflictTabVisibleLimit : Self.defaultVisibleHookLimit
    }

    var body: some View {
        let snapshot = store.localHooksSnapshot
        let derived = computeDerivedState(from: snapshot)

        Group {
            if embeddedInDisclosure {
                VStack(spacing: 0) {
                    headerAndFilterArea(snapshot: snapshot, derived: derived)

                    VigilSettingsDivider()

                    hooksListArea(snapshot: snapshot, filteredItems: derived.filteredItems)
                }
            } else {
                VigilSettingsSection("本机 Hook 盘点与冲突治理") {
                    headerAndFilterArea(snapshot: snapshot, derived: derived)

                    VigilSettingsDivider()

                    hooksListArea(snapshot: snapshot, filteredItems: derived.filteredItems)
                }
            }
        }
        .onAppear {
            if store.localHooksSnapshot == nil && store.isConnected && !store.isLocalHooksLoading {
                store.refreshLocalHooks()
            }
        }
        .onChange(of: selectedTab) { _, _ in
            showAllFilteredHooks = false
        }
    }

    private func headerAndFilterArea(
        snapshot: LocalHooksSnapshot?,
        derived: DerivedListState
    ) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack(alignment: .center, spacing: 12) {
                Text(LocalHooksPresentation.summaryText(for: snapshot))
                    .font(VigilSettingsTypography.body)
                    .monospacedDigit()
                    .foregroundStyle(
                        snapshot == nil
                            ? VigilSettingsTheme.rowDescription
                            : VigilSettingsTheme.bodyEmphasis
                    )
                    .fixedSize(horizontal: false, vertical: true)
                    .frame(maxWidth: .infinity, alignment: .leading)

                VigilActionButton(
                    title: store.isLocalHooksLoading ? "扫描中…" : "刷新",
                    icon: "arrow.clockwise",
                    tone: .neutral,
                    compact: true
                ) {
                    store.refreshLocalHooks()
                }
                .disabled(store.isLocalHooksLoading)
                .opacity(store.isLocalHooksLoading ? 0.65 : 1.0)
            }

            if let feedback = store.localHooksFeedbackMessage?.trimmingCharacters(in: .whitespacesAndNewlines),
               !feedback.isEmpty {
                feedbackBanner(message: feedback, isError: store.localHooksFeedbackIsError)
            }

            HStack(spacing: 6) {
                VigilFilterPill(
                    title: LocalHooksPresentation.FilterTab.external.title,
                    count: derived.externalCount,
                    isSelected: selectedTab == .external
                ) {
                    selectedTab = .external
                }

                VigilFilterPill(
                    title: LocalHooksPresentation.FilterTab.conflicts.title,
                    count: derived.conflictCount,
                    dotColor: derived.conflictDotColor,
                    isSelected: selectedTab == .conflicts
                ) {
                    selectedTab = .conflicts
                }

                if derived.mutedCount > 0 || selectedTab == .muted {
                    VigilFilterPill(
                        title: LocalHooksPresentation.FilterTab.muted.title,
                        count: derived.mutedCount,
                        isSelected: selectedTab == .muted
                    ) {
                        selectedTab = .muted
                    }
                }

                VigilFilterPill(
                    title: LocalHooksPresentation.FilterTab.all.title,
                    count: derived.totalCount,
                    isSelected: selectedTab == .all
                ) {
                    selectedTab = .all
                }

                Spacer(minLength: 0)
            }
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 12)
    }

    private func feedbackBanner(message: String, isError: Bool) -> some View {
        let tint = isError ? PulsePalette.coral : PulsePalette.emerald
        return HStack(alignment: .center, spacing: 8) {
            Image(systemName: isError ? "exclamationmark.triangle.fill" : "checkmark.circle.fill")
                .font(VigilSettingsTypography.captionMedium)
                .foregroundStyle(tint)

            Text(message)
                .font(VigilSettingsTypography.caption)
                .foregroundStyle(Color.white.opacity(0.88))
                .fixedSize(horizontal: false, vertical: true)
                .frame(maxWidth: .infinity, alignment: .leading)

            Button {
                store.dismissLocalHooksFeedback()
            } label: {
                Image(systemName: "xmark")
                    .font(VigilSettingsTypography.captionStrong)
                    .foregroundStyle(VigilSettingsTheme.metaText)
                    .frame(width: 18, height: 18)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .focusable(false)
            .focusEffectDisabled()
            .accessibilityLabel("关闭提示")
        }
        .padding(.horizontal, 10)
        .padding(.vertical, 7)
        .background(
            RoundedRectangle(cornerRadius: VigilSettingsRadius.control, style: .continuous)
                .fill(tint.opacity(0.10))
                .overlay(
                    RoundedRectangle(cornerRadius: VigilSettingsRadius.control, style: .continuous)
                        .stroke(tint.opacity(0.24), lineWidth: 1)
                )
        )
    }

    @ViewBuilder
    private func hooksListArea(
        snapshot: LocalHooksSnapshot?,
        filteredItems: [LocalHookItem]
    ) -> some View {
        if snapshot == nil {
            HStack(spacing: 8) {
                if store.isLocalHooksLoading {
                    ProgressView()
                        .controlSize(.small)
                }
                Text(
                    store.isLocalHooksLoading
                        ? "正在扫描本机各工具 Hook 配置…"
                        : "暂未读取本机 Hook 清单，点击右上角「刷新」开始扫描。"
                )
                .font(VigilSettingsTypography.body)
                .foregroundStyle(VigilSettingsTheme.rowDescription)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(.horizontal, 16)
            .padding(.vertical, 16)
        } else if filteredItems.isEmpty {
            Text(LocalHooksPresentation.emptyStateText(for: selectedTab))
                .font(VigilSettingsTypography.body)
                .foregroundStyle(VigilSettingsTheme.rowDescription)
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(.horizontal, 16)
                .padding(.vertical, 16)
        } else {
            let limit = visibleLimit
            let hasOverflow = filteredItems.count > limit
            let visibleItems = (hasOverflow && !showAllFilteredHooks)
                ? Array(filteredItems.prefix(limit))
                : filteredItems
            let remainingCount = max(0, filteredItems.count - visibleItems.count)

            VStack(spacing: 0) {
                ForEach(Array(visibleItems.enumerated()), id: \.element.id) { index, item in
                    if index > 0 {
                        VigilSettingsDivider()
                    }
                    LocalHookRowView(
                        item: item,
                        isExpanded: expandedHookIds.contains(item.id),
                        isConfirmingUninstall: confirmUninstallHookId == item.id,
                        isInFlight: store.inFlightLocalHookIds.contains(item.id),
                        onToggleExpand: {
                            toggleExpanded(item.id)
                        },
                        onMute: {
                            confirmUninstallHookId = nil
                            store.mutateLocalHook(hookId: item.id, action: .mute)
                        },
                        onRestore: {
                            confirmUninstallHookId = nil
                            store.mutateLocalHook(hookId: item.id, action: .restore)
                        },
                        onRequestUninstall: {
                            if confirmUninstallHookId == item.id {
                                confirmUninstallHookId = nil
                            } else {
                                confirmUninstallHookId = item.id
                            }
                        },
                        onCancelUninstall: {
                            confirmUninstallHookId = nil
                        },
                        onConfirmUninstall: {
                            confirmUninstallHookId = nil
                            store.mutateLocalHook(hookId: item.id, action: .uninstall)
                        },
                        onRevealInFinder: {
                            revealInFinder(configPath: item.configPath)
                        }
                    )
                    .equatable()
                }

                if hasOverflow {
                    VigilSettingsDivider()
                    Button {
                        showAllFilteredHooks.toggle()
                    } label: {
                        HStack(spacing: 6) {
                            Image(systemName: showAllFilteredHooks ? "chevron.up" : "chevron.down")
                                .font(VigilSettingsTypography.captionStrong)
                            Text(showAllFilteredHooks ? "收起列表" : "展开其余 \(remainingCount) 个 Hook")
                                .font(VigilSettingsTypography.captionMedium)
                        }
                        .foregroundStyle(VigilSettingsTheme.bodyEmphasis)
                        .frame(maxWidth: .infinity, minHeight: 36, alignment: .center)
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .focusable(false)
                    .focusEffectDisabled()
                }
            }
        }
    }

    private func toggleExpanded(_ hookId: String) {
        if expandedHookIds.contains(hookId) {
            expandedHookIds.remove(hookId)
        } else {
            expandedHookIds.insert(hookId)
        }
    }

    private func revealInFinder(configPath: String) {
        let trimmed = configPath.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }
        let expandedPath = (trimmed as NSString).expandingTildeInPath
        NSWorkspace.shared.activateFileViewerSelecting([URL(fileURLWithPath: expandedPath)])
    }
}

private struct LocalHookRowView: View, Equatable {
    let item: LocalHookItem
    let isExpanded: Bool
    let isConfirmingUninstall: Bool
    let isInFlight: Bool
    let onToggleExpand: () -> Void
    let onMute: () -> Void
    let onRestore: () -> Void
    let onRequestUninstall: () -> Void
    let onCancelUninstall: () -> Void
    let onConfirmUninstall: () -> Void
    let onRevealInFinder: () -> Void

    static func == (lhs: LocalHookRowView, rhs: LocalHookRowView) -> Bool {
        lhs.item == rhs.item
            && lhs.isExpanded == rhs.isExpanded
            && lhs.isConfirmingUninstall == rhs.isConfirmingUninstall
            && lhs.isInFlight == rhs.isInFlight
    }

    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    private var primaryVisibleConflict: LocalHookConflictInfo? {
        guard item.status == .active else { return nil }
        return item.conflicts.first(where: { $0.level == .high })
            ?? item.conflicts.first(where: { $0.level == .warn })
    }

    private var displayPathText: String {
        let display = item.displayConfigPath.trimmingCharacters(in: .whitespacesAndNewlines)
        if !display.isEmpty {
            return display
        }
        return item.configPath.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack(alignment: .top, spacing: 12) {
                Button(action: onToggleExpand) {
                    HStack(alignment: .top, spacing: 10) {
                        AgentLogoView(
                            agentType: item.agentType,
                            isProcessing: false,
                            size: 16,
                            isVisible: false
                        )
                        .padding(.top, 2)

                        VStack(alignment: .leading, spacing: 5) {
                            HStack(alignment: .center, spacing: 6) {
                                Text(item.name)
                                    .font(VigilSettingsTypography.rowTitleStrong)
                                    .foregroundStyle(
                                        item.status == .muted
                                            ? VigilSettingsTheme.rowTitleMuted
                                            : VigilSettingsTheme.rowTitle
                                    )
                                    .lineLimit(1)
                                    .truncationMode(.tail)

                                Text(AgentBrand.displayName(for: item.agentType))
                                    .font(VigilSettingsTypography.caption)
                                    .foregroundStyle(VigilSettingsTheme.metaText)
                                    .lineLimit(1)

                                VigilSoftTag(
                                    title: LocalHooksPresentation.originLabel(for: item),
                                    tint: Color.white.opacity(0.76),
                                    fillOpacity: 0.08
                                )

                                if item.status == .muted {
                                    VigilSoftTag(
                                        title: "已屏蔽",
                                        tint: PulsePalette.sky,
                                        fillOpacity: 0.14
                                    )
                                } else if let riskBadge = LocalHooksPresentation.riskBadgeMeta(for: item) {
                                    VigilSoftTag(
                                        title: riskBadge.title,
                                        tint: riskBadge.tint,
                                        fillOpacity: 0.14
                                    )
                                }
                            }

                            secondaryMetadataLine
                        }
                        .frame(maxWidth: .infinity, alignment: .leading)
                    }
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .focusable(false)
                .focusEffectDisabled()
                .accessibilityLabel("展开或收起 \(item.name) 详情")

                trailingControls
                    .layoutPriority(1)
            }

            if isConfirmingUninstall && !isInFlight {
                uninstallConfirmBar
            }

            if isExpanded {
                expandedDetailsDrawer
            }
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 12)
    }

    @ViewBuilder
    private var secondaryMetadataLine: some View {
        VStack(alignment: .leading, spacing: 3) {
            if !item.events.isEmpty {
                eventTokensRow
            } else if !displayPathText.isEmpty {
                Text(displayPathText)
                    .font(VigilSettingsTypography.code)
                    .foregroundStyle(VigilSettingsTheme.metaText)
                    .lineLimit(1)
                    .truncationMode(.middle)
                    .help(displayPathText)
            }

            if let conflict = primaryVisibleConflict {
                let reason = conflict.reason.trimmingCharacters(in: .whitespacesAndNewlines)
                if !reason.isEmpty {
                    Text(reason)
                        .font(VigilSettingsTypography.caption)
                        .foregroundStyle(
                            conflict.level == .high
                                ? PulsePalette.coral.opacity(0.92)
                                : PulsePalette.amber.opacity(0.92)
                        )
                        .lineLimit(2)
                        .truncationMode(.tail)
                        .fixedSize(horizontal: false, vertical: true)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .help(reason)
                }
            }
        }
    }

    @ViewBuilder
    private var eventTokensRow: some View {
        let visibleEvents = Array(item.events.prefix(4))
        let overflowCount = max(0, item.events.count - visibleEvents.count)
        let hasEmphasizedStop = item.status == .active
            && item.riskLevel == .high
            && visibleEvents.contains(where: { $0.caseInsensitiveCompare("Stop") == .orderedSame })

        if !hasEmphasizedStop {
            let joined = visibleEvents.joined(separator: " · ")
                + (overflowCount > 0 ? " +\(overflowCount)" : "")
            Text(joined)
                .font(VigilSettingsTypography.code)
                .foregroundStyle(VigilSettingsTheme.rowDescription)
                .lineLimit(1)
                .fixedSize(horizontal: true, vertical: false)
        } else {
            HStack(spacing: 4) {
                ForEach(Array(visibleEvents.enumerated()), id: \.offset) { idx, eventName in
                    if idx > 0 {
                        Text("·")
                            .font(VigilSettingsTypography.caption)
                            .foregroundStyle(VigilSettingsTheme.metaText)
                    }
                    let isStopEvent = eventName.caseInsensitiveCompare("Stop") == .orderedSame
                    if isStopEvent {
                        Text(eventName)
                            .font(VigilSettingsTypography.code)
                            .foregroundStyle(PulsePalette.coral)
                            .padding(.horizontal, 5)
                            .padding(.vertical, 1)
                            .background(
                                RoundedRectangle(cornerRadius: VigilSettingsRadius.inset, style: .continuous)
                                    .fill(PulsePalette.coral.opacity(0.14))
                            )
                            .lineLimit(1)
                    } else {
                        Text(eventName)
                            .font(VigilSettingsTypography.code)
                            .foregroundStyle(VigilSettingsTheme.rowDescription)
                            .lineLimit(1)
                    }
                }
                if overflowCount > 0 {
                    Text("+\(overflowCount)")
                        .font(VigilSettingsTypography.caption)
                        .foregroundStyle(VigilSettingsTheme.metaText)
                }
            }
            .fixedSize(horizontal: true, vertical: false)
        }
    }

    @ViewBuilder
    private var trailingControls: some View {
        if isInFlight {
            HStack(spacing: 5) {
                ProgressView()
                    .controlSize(.small)
                Text("处理中…")
                    .font(VigilSettingsTypography.caption)
                    .foregroundStyle(VigilSettingsTheme.metaText)
            }
            .padding(.top, 2)
        } else if item.isVigil {
            HStack(spacing: 6) {
                Text("在上方管理")
                    .font(VigilSettingsTypography.caption)
                    .foregroundStyle(VigilSettingsTheme.metaText)
                expandChevronButton
            }
            .padding(.top, 2)
        } else {
            HStack(spacing: 6) {
                if item.status == .active && item.canMute {
                    VigilActionButton(
                        title: "屏蔽",
                        tone: .neutral,
                        compact: true,
                        hoverEnabled: false,
                        action: onMute
                    )
                } else if item.status == .muted {
                    VigilActionButton(
                        title: "恢复",
                        tone: .emerald,
                        compact: true,
                        hoverEnabled: false,
                        action: onRestore
                    )
                }

                if item.canUninstall {
                    VigilActionButton(
                        title: "卸载",
                        tone: .destructive,
                        compact: true,
                        hoverEnabled: false,
                        action: onRequestUninstall
                    )
                }

                expandChevronButton
            }
        }
    }

    private var expandChevronButton: some View {
        Button(action: onToggleExpand) {
            Image(systemName: "chevron.right")
                .font(VigilSettingsTypography.captionStrong)
                .foregroundStyle(VigilSettingsTheme.metaText)
                .rotationEffect(.degrees(isExpanded ? 90 : 0))
                .frame(width: 20, height: 22)
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .focusable(false)
        .focusEffectDisabled()
        .animation(reduceMotion ? nil : VigilSettingsMotion.hover, value: isExpanded)
        .accessibilityLabel(isExpanded ? "收起详情" : "展开详情")
    }

    private var uninstallConfirmBar: some View {
        let targetPath = displayPathText.isEmpty ? "原配置文件" : displayPathText
        return HStack(alignment: .center, spacing: 10) {
            Image(systemName: "exclamationmark.triangle.fill")
                .font(VigilSettingsTypography.captionMedium)
                .foregroundStyle(PulsePalette.coral)

            Text("将先备份至 ~/.vigil/backups/hooks/ 再从 \(targetPath) 移除此 Hook，确认卸载？")
                .font(VigilSettingsTypography.caption)
                .foregroundStyle(VigilSettingsTheme.rowTitleMuted)
                .fixedSize(horizontal: false, vertical: true)
                .frame(maxWidth: .infinity, alignment: .leading)

            HStack(spacing: 6) {
                VigilActionButton(
                    title: "取消",
                    tone: .neutral,
                    compact: true,
                    action: onCancelUninstall
                )
                VigilActionButton(
                    title: "确认卸载",
                    tone: .destructive,
                    compact: true,
                    action: onConfirmUninstall
                )
            }
            .layoutPriority(1)
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 9)
        .background(
            RoundedRectangle(cornerRadius: VigilSettingsRadius.control, style: .continuous)
                .fill(PulsePalette.coral.opacity(0.08))
                .overlay(
                    RoundedRectangle(cornerRadius: VigilSettingsRadius.control, style: .continuous)
                        .stroke(PulsePalette.coral.opacity(0.28), lineWidth: 1)
                )
        )
    }

    private var expandedDetailsDrawer: some View {
        let trimmedScript = item.scriptPath?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let trimmedCommand = item.commandPreview.trimmingCharacters(in: .whitespacesAndNewlines)
        let trimmedNote = item.note?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""

        return VStack(alignment: .leading, spacing: 10) {
            HStack(alignment: .center, spacing: 8) {
                Text("配置文件")
                    .font(VigilSettingsTypography.captionMedium)
                    .foregroundStyle(VigilSettingsTheme.metaText)

                Text(displayPathText.isEmpty ? "未知路径" : displayPathText)
                    .font(VigilSettingsTypography.code)
                    .foregroundStyle(VigilSettingsTheme.rowTitleMuted)
                    .lineLimit(1)
                    .truncationMode(.middle)
                    .frame(maxWidth: .infinity, alignment: .leading)

                if !item.configPath.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                    VigilGhostLinkButton(
                        title: "在访达中显示",
                        icon: "folder",
                        action: onRevealInFinder
                    )
                }
            }

            if !trimmedScript.isEmpty || !trimmedCommand.isEmpty || !item.matchers.isEmpty {
                VStack(alignment: .leading, spacing: 6) {
                    if !trimmedScript.isEmpty {
                        Text("脚本：\(trimmedScript)")
                            .font(VigilSettingsTypography.code)
                            .foregroundStyle(VigilSettingsTheme.rowDescription)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                    if !trimmedCommand.isEmpty {
                        Text(trimmedCommand)
                            .font(VigilSettingsTypography.code)
                            .foregroundStyle(VigilSettingsTheme.rowTitleMuted)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                    if !item.matchers.isEmpty {
                        Text("匹配器：\(item.matchers.joined(separator: ", "))")
                            .font(VigilSettingsTypography.code)
                            .foregroundStyle(VigilSettingsTheme.metaText)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(10)
                .background(
                    RoundedRectangle(cornerRadius: VigilSettingsRadius.inset, style: .continuous)
                        .fill(VigilSettingsTheme.codeSurface)
                )
            }

            if !item.conflicts.isEmpty {
                VStack(alignment: .leading, spacing: 6) {
                    ForEach(item.conflicts) { conflict in
                        let conflictTint: Color = {
                            switch conflict.level {
                            case .high:
                                return PulsePalette.coral
                            case .warn:
                                return PulsePalette.amber
                            case .info, .none:
                                return VigilSettingsTheme.metaText
                            }
                        }()
                        let conflictIcon = (conflict.level == .high || conflict.level == .warn)
                            ? "exclamationmark.triangle.fill"
                            : "info.circle"

                        HStack(alignment: .top, spacing: 6) {
                            Image(systemName: conflictIcon)
                                .font(VigilSettingsTypography.captionMedium)
                                .foregroundStyle(conflictTint)
                                .padding(.top, 1)

                            VStack(alignment: .leading, spacing: 2) {
                                if !conflict.label.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                                    Text(conflict.label)
                                        .font(VigilSettingsTypography.captionStrong)
                                        .foregroundStyle(conflictTint)
                                }
                                if !conflict.reason.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                                    Text(conflict.reason)
                                        .font(VigilSettingsTypography.caption)
                                        .foregroundStyle(VigilSettingsTheme.rowDescription)
                                        .fixedSize(horizontal: false, vertical: true)
                                }
                            }
                        }
                    }
                }
            }

            if !trimmedNote.isEmpty {
                HStack(alignment: .top, spacing: 6) {
                    Image(systemName: "info.circle")
                        .font(VigilSettingsTypography.captionMedium)
                        .foregroundStyle(VigilSettingsTheme.metaText)
                        .padding(.top, 1)

                    Text(trimmedNote)
                        .font(VigilSettingsTypography.caption)
                        .foregroundStyle(VigilSettingsTheme.metaText)
                        .fixedSize(horizontal: false, vertical: true)
                }
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(12)
        .background(
            RoundedRectangle(cornerRadius: VigilSettingsRadius.control, style: .continuous)
                .fill(VigilSettingsTheme.insetSurface)
        )
    }
}
