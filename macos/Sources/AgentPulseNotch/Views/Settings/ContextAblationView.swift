import AppKit
import SwiftUI

// ============================================================================
// ContextAblationView — 上下文消融工作台
//
// 设计与渲染红线：
// 1. 全文件严禁 `.blur(...)`、`.compositingGroup()`、`.transition(.move(edge: .top))`、`matchedGeometryEffect` 与 `LazyVStack`；
// 2. 严禁渐变文字、emoji 图标与彩色圆点混乱；所有按钮使用 `.focusable(false).focusEffectDisabled()`；
// 3. 色彩严格配给：`PulsePalette.amber` 仅用于僵尸浪费提示，`PulsePalette.sky` 仅用于主行动与可转门禁入口，其余保持中性灰阶。
// ============================================================================

enum ContextAblationFilter: String, CaseIterable, Identifiable, Hashable {
    case all
    case zombie
    case mechanical
    case deadRef
    case archived

    var id: String { rawValue }

    var title: String {
        switch self {
        case .all: return "全部"
        case .zombie: return "长期未用"
        case .mechanical: return "可转为拦截规则"
        case .deadRef: return "失效引用"
        case .archived: return "已归档"
        }
    }
}

struct ContextAblationView: View {
    let store: PulseStore
    let navigation: SettingsNavigationModel?
    private let embeddedFilter: Binding<ContextAblationFilter>?
    private let hideTopCategoryPills: Bool

    private static let defaultPageSize = 24
    private static let loadMoreStepSize = 30
    private static let initialFastRenderLimit = 8
    private static let currentUserHomePath: String = FileManager.default.homeDirectoryForCurrentUser.path

    static let neutralTagTextColor = Color.white.opacity(0.68)
    static let neutralTagFillColor = Color.white.opacity(0.055)

    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var localSelectedFilter: ContextAblationFilter = .all
    @State private var selectedAgentFilter: String? = nil
    @State private var visibleItemLimit: Int = 24
    @State private var hasCompletedProgressiveMount: Bool = false
    @State private var expandedCandidateItemIds: Set<String> = []
    @State private var expandedCoveredCandidateItemIds: Set<String> = []
    @State private var expandedDeadRefItemIds: Set<String> = []
    @State private var didCopyAblationPrompt: Bool = false
    @State private var copiedCandidateId: String? = nil
    @State private var copiedDocItemId: String? = nil
    @State private var copyResetTask: Task<Void, Never>? = nil
    @State private var candidateCopyResetTask: Task<Void, Never>? = nil
    @State private var docCopyResetTask: Task<Void, Never>? = nil

    init(
        store: PulseStore,
        navigation: SettingsNavigationModel? = nil,
        embeddedFilter: Binding<ContextAblationFilter>? = nil,
        hideTopCategoryPills: Bool = false
    ) {
        self.store = store
        self.navigation = navigation
        self.embeddedFilter = embeddedFilter
        self.hideTopCategoryPills = hideTopCategoryPills
    }

    private var activeFilter: ContextAblationFilter {
        embeddedFilter?.wrappedValue ?? localSelectedFilter
    }

    private var activeFilterBinding: Binding<ContextAblationFilter> {
        embeddedFilter ?? $localSelectedFilter
    }

    private var expandCollapseAnimation: Animation? {
        reduceMotion ? nil : VigilSettingsMotion.hover
    }

    private var effectiveVisibleLimit: Int {
        hasCompletedProgressiveMount
            ? visibleItemLimit
            : min(visibleItemLimit, Self.initialFastRenderLimit)
    }

    private var snapshot: ContextAblationSnapshot? {
        store.contextAblationSnapshot
    }

    private var allItems: [ContextAssetAuditItem] {
        snapshot?.items ?? []
    }

    private var agentScopedItems: [ContextAssetAuditItem] {
        Self.filterItemsByAgent(allItems, agent: selectedAgentFilter)
    }

    private var filteredItems: [ContextAssetAuditItem] {
        Self.filterItems(agentScopedItems, filter: activeFilter)
    }

    private var canCopyGlobalPrompt: Bool {
        guard let prompt = snapshot?.ablationPrompt.trimmingCharacters(in: .whitespacesAndNewlines) else {
            return false
        }
        return !prompt.isEmpty
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            if let bannerMessage = store.contextAblationBannerMessage,
               !bannerMessage.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                feedbackBanner(message: bannerMessage)
            }

            if let snapshot {
                let agentOptions = Self.availableAgentFilters(in: allItems)
                overviewCard(for: snapshot)
                if !hideTopCategoryPills || agentOptions.count > 1 {
                    ContextAblationToolbar(
                        counts: Self.computeFilterCounts(in: agentScopedItems),
                        agentOptions: agentOptions,
                        totalAllCount: allItems.count,
                        defaultPageSize: Self.defaultPageSize,
                        reduceMotion: reduceMotion,
                        hideCategoryPills: hideTopCategoryPills,
                        selectedFilter: activeFilterBinding,
                        selectedAgentFilter: $selectedAgentFilter,
                        visibleItemLimit: $visibleItemLimit
                    )
                }
                assetListSection(snapshot: snapshot)
            } else if store.isContextAblationLoading {
                loadingCard
            } else {
                emptyInitialCard
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(.top, hideTopCategoryPills ? 0 : 16)
        .onChange(of: activeFilter) { _, _ in
            visibleItemLimit = Self.defaultPageSize
        }
        .task {
            await Task.yield()
            if !hasCompletedProgressiveMount {
                hasCompletedProgressiveMount = true
            }
            if store.contextAblationSnapshot == nil && !store.isContextAblationLoading {
                store.refreshContextAblation(windowDays: 30)
            }
            if store.approvalAudit.persistedRules.isEmpty
                && store.approvalAudit.persistedCodeRules.isEmpty
                && store.approvalAudit.persistedDeliveryContracts.isEmpty {
                store.refreshApprovalAudit()
            }
        }
        .onDisappear {
            hasCompletedProgressiveMount = false
            copyResetTask?.cancel()
            copyResetTask = nil
            candidateCopyResetTask?.cancel()
            candidateCopyResetTask = nil
            docCopyResetTask?.cancel()
            docCopyResetTask = nil
        }
    }

    // MARK: - 反馈条

    private func feedbackBanner(message: String) -> some View {
        let isError = message.contains("失败")
            || message.contains("超时")
            || message.contains("存在")
            || message.contains("无法")
        let tint = isError ? PulsePalette.coral : Color.white.opacity(0.76)
        let icon = isError ? "exclamationmark.triangle" : "checkmark.circle"

        return HStack(alignment: .center, spacing: 8) {
            Image(systemName: icon)
                .font(VigilSettingsTypography.control)
                .foregroundStyle(tint)

            Text(message)
                .font(VigilSettingsTypography.captionMedium)
                .foregroundStyle(Color.white.opacity(0.92))
                .fixedSize(horizontal: false, vertical: true)
                .frame(maxWidth: .infinity, alignment: .leading)

            Button {
                store.dismissContextAblationBanner()
            } label: {
                Image(systemName: "xmark")
                    .font(VigilSettingsTypography.captionStrong)
                    .foregroundStyle(Color.white.opacity(0.46))
                    .padding(4)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .fixedSize(horizontal: true, vertical: false)
            .focusable(false)
            .focusEffectDisabled()
            .help("关闭提示")
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 8)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(
            RoundedRectangle(cornerRadius: VigilSettingsRadius.control, style: .continuous)
                .fill(isError ? PulsePalette.coral.opacity(0.08) : Color.white.opacity(0.04))
                .overlay(
                    RoundedRectangle(cornerRadius: VigilSettingsRadius.control, style: .continuous)
                        .stroke(isError ? PulsePalette.coral.opacity(0.24) : VigilSettingsTheme.groupBorder, lineWidth: 1)
                )
        )
    }

    // MARK: - 顶部单一紧凑概览卡

    private func overviewCard(for snapshot: ContextAblationSnapshot) -> some View {
        VStack(alignment: .leading, spacing: 12) {
            // 顶行：Hero 指标 + 操作
            HStack(alignment: .top, spacing: 12) {
                VStack(alignment: .leading, spacing: 4) {
                    HStack(alignment: .firstTextBaseline, spacing: 8) {
                        Text(Self.formatTokenCount(snapshot.totalAlwaysInPromptTokens))
                            .font(.system(size: 22, weight: .semibold))
                            .monospacedDigit()
                            .foregroundStyle(Color.white.opacity(0.96))

                        Text("每次对话固定占用")
                            .font(.system(size: 12, weight: .regular))
                            .foregroundStyle(Color.white.opacity(0.62))
                    }

                    Text("\(snapshot.totalAssets) 份文件 · 近 \(snapshot.windowDays) 天 \(snapshot.scannedSessionsCount) 个会话 · 更新于 \(Self.formatTimestamp(snapshot.scannedAt))")
                        .font(.system(size: 11, weight: .regular))
                        .monospacedDigit()
                        .foregroundStyle(Color.white.opacity(0.46))
                        .lineLimit(1)
                        .truncationMode(.tail)
                }
                .frame(maxWidth: .infinity, alignment: .leading)

                HStack(spacing: 8) {
                    refreshButton

                    Button {
                        if let prompt = snapshot.ablationPrompt.trimmingCharacters(in: .whitespacesAndNewlines) as String?,
                           !prompt.isEmpty {
                            copyGlobalPromptToPasteboard(prompt)
                        }
                    } label: {
                        HStack(spacing: 5) {
                            Image(systemName: didCopyAblationPrompt ? "checkmark" : "doc.on.doc")
                                .font(.system(size: 11, weight: .semibold))
                            Text(didCopyAblationPrompt ? "已复制" : "复制精简指令")
                                .font(.system(size: 12, weight: .semibold))
                                .lineLimit(1)
                        }
                        .foregroundStyle(PulsePalette.sky)
                        .padding(.horizontal, 10)
                        .padding(.vertical, 6)
                        .background(
                            RoundedRectangle(cornerRadius: VigilSettingsRadius.control, style: .continuous)
                                .fill(PulsePalette.sky.opacity(0.14))
                                .overlay(
                                    RoundedRectangle(cornerRadius: VigilSettingsRadius.control, style: .continuous)
                                        .stroke(PulsePalette.sky.opacity(0.32), lineWidth: 1)
                                )
                        )
                    }
                    .buttonStyle(VigilSubtlePressButtonStyle(reduceMotion: reduceMotion))
                    .fixedSize(horizontal: true, vertical: false)
                    .focusable(false)
                    .focusEffectDisabled()
                    .disabled(!canCopyGlobalPrompt)
                    .opacity(canCopyGlobalPrompt ? 1.0 : 0.45)
                    .help("复制包含统计数据的精简指令，交给 AI 清理冗余内容")
                }
            }

            // 中层：4pt 细粒度上下文开销构成条
            if snapshot.totalAlwaysInPromptTokens > 0 {
                overheadBreakdownBar(for: snapshot)
            }

            // 底层：3 列极简行内统计（统一以“份”为文件口径）
            HStack(spacing: 0) {
                overviewStatColumn(
                    label: "长期未用的 Skill",
                    value: "\(snapshot.zombieCount) 份",
                    valueColor: snapshot.zombieCount > 0 ? PulsePalette.amber : Color.white.opacity(0.92),
                    detail: "可省 \(Self.formatTokenCount(snapshot.zombieEstimatedTokens))"
                )

                Rectangle()
                    .fill(VigilSettingsTheme.rowDivider)
                    .frame(width: 1, height: 28)
                    .padding(.horizontal, 12)

                overviewStatColumn(
                    label: "可转为拦截规则",
                    value: "\(snapshot.resolvedMechanicalFileCount) 份",
                    valueColor: Color.white.opacity(0.92),
                    detail: snapshot.mechanicalCandidateCount > 0 ? "\(snapshot.mechanicalCandidateCount) 条可转" : nil
                )

                Rectangle()
                    .fill(VigilSettingsTheme.rowDivider)
                    .frame(width: 1, height: 28)
                    .padding(.horizontal, 12)

                overviewStatColumn(
                    label: "已安全归档",
                    value: "\(snapshot.archivedCount) 份",
                    valueColor: Color.white.opacity(0.80)
                )
            }
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 14)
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

    private var refreshButton: some View {
        Button {
            store.refreshContextAblation(windowDays: 30)
        } label: {
            HStack(spacing: 5) {
                if store.isContextAblationLoading {
                    ProgressView()
                        .controlSize(.small)
                } else {
                    Image(systemName: "arrow.clockwise")
                        .font(.system(size: 11, weight: .medium))
                }
                Text("刷新")
                    .font(.system(size: 12, weight: .medium))
                    .lineLimit(1)
            }
            .foregroundStyle(Color.white.opacity(0.76))
            .padding(.horizontal, 10)
            .padding(.vertical, 6)
            .background(
                RoundedRectangle(cornerRadius: VigilSettingsRadius.control, style: .continuous)
                    .fill(Color.white.opacity(0.04))
                    .overlay(
                        RoundedRectangle(cornerRadius: VigilSettingsRadius.control, style: .continuous)
                            .stroke(VigilSettingsTheme.groupBorder, lineWidth: 1)
                    )
            )
        }
        .buttonStyle(VigilSubtlePressButtonStyle(reduceMotion: reduceMotion))
        .fixedSize(horizontal: true, vertical: false)
        .focusable(false)
        .focusEffectDisabled()
        .disabled(store.isContextAblationLoading)
        .opacity(store.isContextAblationLoading ? 0.60 : 1.0)
        .help("重新扫描本机全局与活跃项目配置文件")
    }

    private func overheadBreakdownBar(for snapshot: ContextAblationSnapshot) -> some View {
        let ratio = Self.zombieOverheadRatio(for: snapshot)
        return Canvas { context, size in
            let totalWidth = max(0, size.width)
            let height = max(0, size.height)
            guard totalWidth > 0, height > 0 else { return }

            let fullRect = CGRect(x: 0, y: 0, width: totalWidth, height: height)
            context.fill(Path(fullRect), with: .color(Color.white.opacity(0.08)))

            let zombieWidth = totalWidth * ratio
            let baselineWidth = max(0, totalWidth - zombieWidth)

            if baselineWidth > 0 {
                let baseRect = CGRect(x: 0, y: 0, width: baselineWidth, height: height)
                context.fill(Path(baseRect), with: .color(Color.white.opacity(0.32)))
            }
            if zombieWidth > 0 {
                let zombieRect = CGRect(x: baselineWidth, y: 0, width: zombieWidth, height: height)
                context.fill(Path(zombieRect), with: .color(PulsePalette.amber.opacity(0.85)))
            }
        }
        .frame(height: 4)
        .clipShape(Capsule(style: .continuous))
    }

    private func overviewStatColumn(
        label: String,
        value: String,
        valueColor: Color,
        detail: String? = nil
    ) -> some View {
        VStack(alignment: .leading, spacing: 3) {
            Text(label)
                .font(.system(size: 11, weight: .regular))
                .foregroundStyle(Color.white.opacity(0.46))
                .lineLimit(1)

            HStack(alignment: .firstTextBaseline, spacing: 6) {
                Text(value)
                    .font(.system(size: 14, weight: .semibold))
                    .monospacedDigit()
                    .foregroundStyle(valueColor)
                    .lineLimit(1)

                if let detail, !detail.isEmpty {
                    Text(detail)
                        .font(.system(size: 11, weight: .regular))
                        .monospacedDigit()
                        .foregroundStyle(Color.white.opacity(0.46))
                        .lineLimit(1)
                        .truncationMode(.tail)
                }
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    // MARK: - 主列表：原生分组细分隔线表格

    private func isActionableAsset(_ item: ContextAssetAuditItem) -> Bool {
        item.verdict == .zombieUnused
            || item.verdict == .mechanicalCandidate
            || !item.mechanicalCandidates.isEmpty
            || !(item.deadReferences ?? []).isEmpty
    }

    @ViewBuilder
    private func assetListSection(snapshot: ContextAblationSnapshot) -> some View {
        if allItems.isEmpty {
            emptySnapshotItemsCard(archivedCount: snapshot.archivedCount)
        } else if filteredItems.isEmpty {
            emptyFilteredCard
        } else if activeFilter == .all {
            let actionableItems = filteredItems.filter(isActionableAsset)
            let routineItems = filteredItems.filter { !isActionableAsset($0) }

            if !actionableItems.isEmpty && !routineItems.isEmpty {
                assetItemsCard(items: actionableItems, snapshot: snapshot)

                VigilCollapsibleSection(
                    "其他配置文件",
                    summary: "\(routineItems.count) 份",
                    topPadding: 0
                ) {
                    let visibleRoutine = Array(routineItems.prefix(effectiveVisibleLimit))
                    ForEach(Array(visibleRoutine.enumerated()), id: \.element.id) { index, item in
                        if index > 0 {
                            rowDivider
                        }
                        assetRow(
                            item: item,
                            windowDays: snapshot.windowDays,
                            globalPrompt: snapshot.ablationPrompt
                        )
                    }

                    if routineItems.count > visibleRoutine.count {
                        rowDivider
                        paginationFooter(
                            visibleCount: visibleRoutine.count,
                            totalCount: routineItems.count
                        )
                    }
                }
            } else {
                assetItemsCard(items: filteredItems, snapshot: snapshot)
            }
        } else {
            assetItemsCard(items: filteredItems, snapshot: snapshot)
        }
    }

    private func assetItemsCard(
        items: [ContextAssetAuditItem],
        snapshot: ContextAblationSnapshot
    ) -> some View {
        let visibleItems = Array(items.prefix(effectiveVisibleLimit))
        return VStack(spacing: 0) {
            ForEach(Array(visibleItems.enumerated()), id: \.element.id) { index, item in
                if index > 0 {
                    rowDivider
                }
                assetRow(
                    item: item,
                    windowDays: snapshot.windowDays,
                    globalPrompt: snapshot.ablationPrompt
                )
            }

            if items.count > visibleItems.count {
                rowDivider
                paginationFooter(
                    visibleCount: visibleItems.count,
                    totalCount: items.count
                )
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(
            RoundedRectangle(cornerRadius: VigilSettingsRadius.card, style: .continuous)
                .fill(VigilSettingsTheme.groupBackground)
        )
        .clipShape(RoundedRectangle(cornerRadius: VigilSettingsRadius.card, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: VigilSettingsRadius.card, style: .continuous)
                .stroke(VigilSettingsTheme.groupBorder, lineWidth: 1)
        )
    }

    private var rowDivider: some View {
        Rectangle()
            .fill(VigilSettingsTheme.rowDivider)
            .frame(height: 1)
            .padding(.leading, 16)
    }

    private func assetRow(
        item: ContextAssetAuditItem,
        windowDays: Int,
        globalPrompt: String
    ) -> some View {
        let isCandidatesExpanded = expandedCandidateItemIds.contains(item.id)
        let isItemInFlight = store.contextAblationActionAssetId == item.id
        let anyActionInFlight = store.contextAblationActionAssetId != nil
        let hostTags = Self.agentHostTags(for: item)
        let showInlineVerdict = item.mechanicalCandidates.isEmpty
            || item.verdict == .zombieUnused
            || item.verdict == .archived
        let verdictMeta = showInlineVerdict ? Self.verdictTextMeta(for: item) : nil
        let hasTrailingActionButton = item.verdict == .archived || item.canArchive

        return VStack(alignment: .leading, spacing: 10) {
            HStack(alignment: .center, spacing: 12) {
                VStack(alignment: .leading, spacing: 5) {
                    // 第一行：资产名 + 中性微标 + 软链 + 唯一状态文字
                    HStack(alignment: .center, spacing: 6) {
                        Text(item.name.isEmpty ? Self.abbreviatedPath(item.path) : item.name)
                            .font(.system(size: 13, weight: .semibold))
                            .foregroundStyle(Color.white.opacity(0.94))
                            .lineLimit(1)
                            .truncationMode(.middle)

                        if item.kind != .skill {
                            neutralTag(
                                item.kind.displayLabel,
                                textColor: Color.white.opacity(0.62),
                                fillColor: Color.white.opacity(0.06)
                            )
                        }

                        ForEach(hostTags, id: \.id) { tag in
                            neutralTag(
                                tag.label,
                                textColor: Self.neutralTagTextColor,
                                fillColor: Self.neutralTagFillColor
                            )
                        }

                        if item.scope == .project,
                           !hostTags.contains(where: { $0.id == "project" }) {
                            neutralTag(
                                "项目",
                                textColor: Self.neutralTagTextColor,
                                fillColor: Self.neutralTagFillColor
                            )
                        }

                        if item.isSymlink == true {
                            HStack(spacing: 3) {
                                Image(systemName: "link")
                                    .font(VigilSettingsTypography.caption)
                                Text("多工具共享")
                                    .font(.system(size: 11, weight: .regular))
                            }
                            .foregroundStyle(Color.white.opacity(0.46))
                            .fixedSize(horizontal: true, vertical: false)
                        }

                        if let deadRefs = item.deadReferences, !deadRefs.isEmpty {
                            neutralTag(
                                "失效引用 \(deadRefs.count)",
                                textColor: PulsePalette.amber.opacity(0.92),
                                fillColor: PulsePalette.amber.opacity(0.14)
                            )
                        }

                        if let verdictMeta {
                            Text(verdictMeta.title)
                                .font(.system(size: 11, weight: .medium))
                                .foregroundStyle(verdictMeta.color)
                                .fixedSize(horizontal: true, vertical: false)
                        }
                    }

                    // 第二行：单行冷静单色元信息
                    HStack(alignment: .center, spacing: 8) {
                        Text(Self.metadataLine(for: item, windowDays: windowDays))
                            .font(.system(size: 11, weight: .regular))
                            .monospacedDigit()
                            .foregroundStyle(Color.white.opacity(0.46))
                            .lineLimit(1)
                            .truncationMode(.middle)
                            .help(Self.pathTooltip(for: item))

                        if hasTrailingActionButton && !item.mechanicalCandidates.isEmpty {
                            Spacer(minLength: 4)
                            candidateToggleButton(for: item, isExpanded: isCandidatesExpanded)
                        } else if let deadRefs = item.deadReferences, !deadRefs.isEmpty {
                            Spacer(minLength: 4)
                            deadRefToggleButton(for: item, count: deadRefs.count)
                        }
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)

                // 右侧单动作区（固定右列宽度，保证按钮对齐不左右跳动）
                if item.verdict == .archived {
                    neutralActionButton(
                        title: isItemInFlight ? "还原中…" : "还原",
                        isInFlight: isItemInFlight,
                        disabled: anyActionInFlight,
                        dimmed: anyActionInFlight && !isItemInFlight
                    ) {
                        store.restoreContextAsset(assetId: item.id)
                    }
                    .frame(minWidth: 92, alignment: .trailing)
                    .help("从 ~/.vigil/ablation-archive/ 一键还原至原位置")
                } else if item.canArchive {
                    neutralActionButton(
                        title: Self.archiveButtonTitle(for: item, isInFlight: isItemInFlight),
                        isInFlight: isItemInFlight,
                        disabled: anyActionInFlight,
                        dimmed: anyActionInFlight && !isItemInFlight
                    ) {
                        store.archiveContextAsset(assetId: item.id)
                    }
                    .frame(minWidth: 92, alignment: .trailing)
                    .help(Self.archiveButtonHelp(for: item))
                } else if !item.mechanicalCandidates.isEmpty {
                    candidateToggleButton(for: item, isExpanded: isCandidatesExpanded)
                        .frame(minWidth: 92, alignment: .trailing)
                }
            }

            if isCandidatesExpanded && !item.mechanicalCandidates.isEmpty {
                mechanicalCandidatesDrawer(for: item, globalPrompt: globalPrompt)
            }

            if expandedDeadRefItemIds.contains(item.id),
               let deadRefs = item.deadReferences,
               !deadRefs.isEmpty {
                deadReferencesDrawer(for: item, deadRefs: deadRefs)
            }
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 12)
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    private func neutralTag(_ title: String, textColor: Color, fillColor: Color) -> some View {
        Text(title)
            .font(.system(size: 11, weight: .medium))
            .foregroundStyle(textColor)
            .lineLimit(1)
            .padding(.horizontal, 6)
            .padding(.vertical, 2)
            .background(
                RoundedRectangle(cornerRadius: VigilSettingsRadius.inset, style: .continuous)
                    .fill(fillColor)
            )
            .fixedSize(horizontal: true, vertical: false)
    }

    private func neutralActionButton(
        title: String,
        isInFlight: Bool,
        disabled: Bool,
        dimmed: Bool,
        action: @escaping () -> Void
    ) -> some View {
        Button(action: action) {
            HStack(spacing: 4) {
                if isInFlight {
                    ProgressView()
                        .controlSize(.small)
                }
                Text(title)
                    .font(.system(size: 11, weight: .medium))
                    .lineLimit(1)
            }
            .foregroundStyle(Color.white.opacity(0.86))
            .padding(.horizontal, 10)
            .padding(.vertical, 5)
            .frame(minWidth: 80)
            .background(
                RoundedRectangle(cornerRadius: 6, style: .continuous)
                    .fill(Color.white.opacity(0.05))
                    .overlay(
                        RoundedRectangle(cornerRadius: 6, style: .continuous)
                            .stroke(Color.white.opacity(0.12), lineWidth: 1)
                    )
            )
        }
        .buttonStyle(VigilSubtlePressButtonStyle(reduceMotion: reduceMotion))
        .fixedSize(horizontal: true, vertical: false)
        .focusable(false)
        .focusEffectDisabled()
        .disabled(disabled)
        .opacity(dimmed ? 0.50 : 1.0)
    }

    private func deadRefToggleButton(for item: ContextAssetAuditItem, count: Int) -> some View {
        let isExpanded = expandedDeadRefItemIds.contains(item.id)
        return Button {
            if isExpanded {
                expandedDeadRefItemIds.remove(item.id)
            } else {
                expandedDeadRefItemIds.insert(item.id)
            }
        } label: {
            HStack(spacing: 4) {
                Text(isExpanded ? "收起失效引用" : "查看 \(count) 处失效引用")
                    .font(VigilSettingsTypography.captionMedium)
                    .monospacedDigit()
                Image(systemName: isExpanded ? "chevron.up" : "chevron.down")
                    .font(VigilSettingsTypography.captionStrong)
            }
            .foregroundStyle(PulsePalette.amber.opacity(0.92))
        }
        .buttonStyle(VigilSubtlePressButtonStyle(reduceMotion: reduceMotion))
        .fixedSize(horizontal: true, vertical: false)
        .focusable(false)
        .focusEffectDisabled()
    }

    private func deadReferencesDrawer(
        for item: ContextAssetAuditItem,
        deadRefs: [DeadContextReference]
    ) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            ForEach(Array(deadRefs.enumerated()), id: \.element.id) { index, ref in
                if index > 0 {
                    Rectangle()
                        .fill(Color.white.opacity(0.05))
                        .frame(height: 1)
                }
                HStack(alignment: .center, spacing: 8) {
                    Text("L\(ref.line)")
                        .font(.system(size: 11, weight: .medium, design: .monospaced))
                        .foregroundStyle(PulsePalette.amber.opacity(0.92))
                        .frame(minWidth: 32, alignment: .leading)

                    VStack(alignment: .leading, spacing: 2) {
                        Text(ref.rawText)
                            .font(.system(size: 11, weight: .medium, design: .monospaced))
                            .foregroundStyle(Color.white.opacity(0.88))
                            .lineLimit(1)
                            .truncationMode(.middle)
                        Text(ref.reason)
                            .font(.system(size: 11, weight: .regular))
                            .foregroundStyle(Color.white.opacity(0.54))
                            .lineLimit(1)
                            .truncationMode(.tail)
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)

                    if !item.path.isEmpty {
                        Button {
                            let url = URL(fileURLWithPath: item.path)
                            _ = FileEditorLauncher.openFile(url, line: ref.line)
                        } label: {
                            HStack(spacing: 3) {
                                Text("定位")
                                Image(systemName: "arrow.up.forward")
                                    .font(VigilSettingsTypography.captionStrong)
                            }
                            .font(.system(size: 11, weight: .medium))
                            .foregroundStyle(PulsePalette.sky)
                            .padding(.horizontal, 8)
                            .padding(.vertical, 4)
                            .background(
                                RoundedRectangle(cornerRadius: 6, style: .continuous)
                                    .fill(PulsePalette.sky.opacity(0.10))
                            )
                        }
                        .buttonStyle(VigilSubtlePressButtonStyle(reduceMotion: reduceMotion))
                        .fixedSize(horizontal: true, vertical: false)
                        .focusable(false)
                        .focusEffectDisabled()
                    }
                }
            }
        }
        .padding(10)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(
            RoundedRectangle(cornerRadius: VigilSettingsRadius.control, style: .continuous)
                .fill(VigilSettingsTheme.insetSurface)
        )
    }

    private func candidateToggleButton(for item: ContextAssetAuditItem, isExpanded: Bool) -> some View {
        Button {
            if isExpanded {
                expandedCandidateItemIds.remove(item.id)
                expandedCoveredCandidateItemIds.remove(item.id)
            } else {
                expandedCandidateItemIds.insert(item.id)
            }
        } label: {
            HStack(spacing: 4) {
                Text("\(item.mechanicalCandidates.count) 条可转为拦截规则")
                    .font(VigilSettingsTypography.captionMedium)
                    .monospacedDigit()
                    .lineLimit(1)
                Image(systemName: "chevron.down")
                    .font(VigilSettingsTypography.captionStrong)
                    .rotationEffect(.degrees(isExpanded ? 180 : 0))
                    .animation(expandCollapseAnimation, value: isExpanded)
            }
            .foregroundStyle(PulsePalette.sky)
            .padding(.horizontal, 8)
            .padding(.vertical, 4)
            .background(
                RoundedRectangle(cornerRadius: 6, style: .continuous)
                    .fill(PulsePalette.sky.opacity(isExpanded ? 0.14 : 0.08))
            )
            .animation(expandCollapseAnimation, value: isExpanded)
        }
        .buttonStyle(VigilSubtlePressButtonStyle(reduceMotion: reduceMotion))
        .fixedSize(horizontal: true, vertical: false)
        .focusable(false)
        .focusEffectDisabled()
    }

    // MARK: - 可转硬门禁展开区

    private func isCandidateFullyCovered(
        _ candidate: MechanicalRuleCandidate,
        item: ContextAssetAuditItem
    ) -> Bool {
        switch candidate.suggestedGuardKind {
        case .commandGuard:
            let report = Self.evaluateCommandGuardCoverage(
                for: candidate,
                item: item,
                persistedRules: store.approvalAudit.persistedRules
            )
            return !report.coveredTargets.isEmpty && report.uncoveredTargets.isEmpty

        case .codeRule:
            return Self.evaluateCodeRuleCoverage(
                for: candidate,
                item: item,
                persistedCodeRules: store.approvalAudit.persistedCodeRules
            ).isCovered

        case .deliveryContract:
            let report = Self.evaluateDeliveryContractCoverage(
                for: candidate,
                item: item,
                persistedContracts: store.approvalAudit.persistedDeliveryContracts
            )
            return !report.coveredTargets.isEmpty && report.uncoveredTargets.isEmpty

        default:
            return false
        }
    }

    private func mechanicalCandidatesDrawer(
        for item: ContextAssetAuditItem,
        globalPrompt: String
    ) -> some View {
        let isDocCopied = copiedDocItemId == item.id
        let pendingCandidates = item.mechanicalCandidates.filter { !isCandidateFullyCovered($0, item: item) }
        let coveredCandidates = item.mechanicalCandidates.filter { isCandidateFullyCovered($0, item: item) }
        let isCoveredExpanded = expandedCoveredCandidateItemIds.contains(item.id)

        return VStack(alignment: .leading, spacing: 10) {
            ForEach(Array(pendingCandidates.enumerated()), id: \.element.id) { index, candidate in
                if index > 0 {
                    Rectangle()
                        .fill(Color.white.opacity(0.05))
                        .frame(height: 1)
                }

                mechanicalCandidateRow(candidate: candidate, item: item)
            }

            if !coveredCandidates.isEmpty {
                if !pendingCandidates.isEmpty {
                    Rectangle()
                        .fill(Color.white.opacity(0.05))
                        .frame(height: 1)
                }

                VigilDisclosureLink(
                    title: isCoveredExpanded
                        ? "收起已覆盖条文（\(coveredCandidates.count)）"
                        : (pendingCandidates.isEmpty
                            ? "全部 \(coveredCandidates.count) 条已由拦截规则覆盖（展开可复制清理指令）"
                            : "另有 \(coveredCandidates.count) 条已由拦截规则覆盖（展开可复制清理指令）"),
                    isExpanded: isCoveredExpanded
                ) {
                    if isCoveredExpanded {
                        expandedCoveredCandidateItemIds.remove(item.id)
                    } else {
                        expandedCoveredCandidateItemIds.insert(item.id)
                    }
                }
                .monospacedDigit()

                if isCoveredExpanded {
                    ForEach(Array(coveredCandidates.enumerated()), id: \.element.id) { index, candidate in
                        if index > 0 {
                            Rectangle()
                                .fill(Color.white.opacity(0.05))
                                .frame(height: 1)
                        }

                        mechanicalCandidateRow(candidate: candidate, item: item)
                    }
                }
            }

            Rectangle()
                .fill(Color.white.opacity(0.05))
                .frame(height: 1)

            HStack {
                Spacer(minLength: 0)
                Button {
                    let docPrompt = Self.fallbackItemPrompt(for: item)
                    let text = docPrompt.isEmpty ? globalPrompt : docPrompt
                    copyDocPromptToPasteboard(text, itemId: item.id)
                } label: {
                    HStack(spacing: 4) {
                        Image(systemName: isDocCopied ? "checkmark" : "doc.on.doc")
                            .font(VigilSettingsTypography.caption)
                        Text(isDocCopied ? "已复制整篇指令" : "复制文档精简指令")
                            .font(.system(size: 11, weight: .regular))
                    }
                    .foregroundStyle(Color.white.opacity(0.62))
                }
                .buttonStyle(VigilSubtlePressButtonStyle(reduceMotion: reduceMotion))
                .fixedSize(horizontal: true, vertical: false)
                .focusable(false)
                .focusEffectDisabled()
            }
        }
        .padding(12)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(
            RoundedRectangle(cornerRadius: VigilSettingsRadius.control, style: .continuous)
                .fill(VigilSettingsTheme.insetSurface)
        )
    }

    @ViewBuilder
    private func mechanicalCandidateRow(
        candidate: MechanicalRuleCandidate,
        item: ContextAssetAuditItem
    ) -> some View {
        let cleanedExcerpt = Self.cleanMarkdownExcerpt(candidate.lineExcerpt)
        let cleanedReason = Self.cleanCandidateReason(candidate.reason)
        let commandCoverage: CommandGuardCoverageReport? = candidate.suggestedGuardKind == .commandGuard
            ? Self.evaluateCommandGuardCoverage(
                for: candidate,
                item: item,
                persistedRules: store.approvalAudit.persistedRules
            )
            : nil
        let codeCoverage: CodeRuleCoverageReport? = candidate.suggestedGuardKind == .codeRule
            ? Self.evaluateCodeRuleCoverage(
                for: candidate,
                item: item,
                persistedCodeRules: store.approvalAudit.persistedCodeRules
            )
            : nil
        let contractCoverage: DeliveryContractCoverageReport? = candidate.suggestedGuardKind == .deliveryContract
            ? Self.evaluateDeliveryContractCoverage(
                for: candidate,
                item: item,
                persistedContracts: store.approvalAudit.persistedDeliveryContracts
            )
            : nil
        let isCandidateCopied = copiedCandidateId == candidate.id

        HStack(alignment: .center, spacing: 12) {
            VStack(alignment: .leading, spacing: 4) {
                neutralTag(
                    candidate.suggestedGuardKind.displayLabel,
                    textColor: Color.white.opacity(0.62),
                    fillColor: Color.white.opacity(0.06)
                )
                .help(cleanedReason)

                if !cleanedExcerpt.isEmpty {
                    Text(cleanedExcerpt)
                        .font(.system(size: 12, weight: .regular))
                        .foregroundStyle(Color.white.opacity(0.86))
                        .lineSpacing(3)
                        .fixedSize(horizontal: false, vertical: true)
                }

                if let report = commandCoverage,
                   !report.coveredTargets.isEmpty,
                   let firstRule = report.matchedRules.first {
                    let scopeLabel = Self.ruleScopeDisplayLabel(firstRule.scope)
                    if report.uncoveredTargets.isEmpty {
                        coverageStatusLine(
                            icon: "checkmark.shield",
                            text: "已有规则覆盖：\(scopeLabel) · \(Self.ruleDisplaySummary(firstRule))",
                            color: PulsePalette.emerald.opacity(0.92)
                        )
                    } else {
                        let coveredNames = report.coveredTargets.map(\.label).joined(separator: "、")
                        let uncoveredNames = report.uncoveredTargets.map(\.label).joined(separator: "、")
                        coverageStatusLine(
                            icon: "checkmark.circle",
                            text: "\(coveredNames) 已有\(scopeLabel)规则，仅缺 \(uncoveredNames)",
                            color: PulsePalette.warn
                        )
                    }
                } else if let codeCoverage,
                          codeCoverage.isCovered,
                          let firstRule = codeCoverage.matchedRules.first {
                    let scopeLabel = Self.ruleScopeDisplayLabel(firstRule.scope)
                    coverageStatusLine(
                        icon: "checkmark.shield",
                        text: "已有代码规则覆盖：\(scopeLabel) · \(Self.codeRuleDisplaySummary(firstRule))",
                        color: PulsePalette.emerald.opacity(0.92)
                    )
                } else if let contractCoverage,
                          !contractCoverage.coveredTargets.isEmpty,
                          let firstContract = contractCoverage.matchedContracts.first {
                    let scopeLabel = Self.ruleScopeDisplayLabel(firstContract.scope)
                    if contractCoverage.uncoveredTargets.isEmpty {
                        coverageStatusLine(
                            icon: "checkmark.shield",
                            text: "已有提交前检查覆盖：\(scopeLabel) · \(Self.deliveryContractDisplaySummary(firstContract))",
                            color: PulsePalette.emerald.opacity(0.92)
                        )
                    } else {
                        let coveredNames = contractCoverage.coveredTargets.map(\.label).joined(separator: "、")
                        let uncoveredNames = contractCoverage.uncoveredTargets.map(\.label).joined(separator: "、")
                        coverageStatusLine(
                            icon: "checkmark.circle",
                            text: "\(coveredNames) 已有\(scopeLabel)契约，仅缺 \(uncoveredNames)",
                            color: PulsePalette.warn
                        )
                    }
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)

            if let report = commandCoverage {
                if !report.coveredTargets.isEmpty && report.uncoveredTargets.isEmpty,
                   let firstRule = report.matchedRules.first {
                    VStack(alignment: .trailing, spacing: 6) {
                        candidatePrimaryLinkButton(
                            title: "查看/修改规则",
                            help: "跳转至「防误操作与规则 → 自定义规则 → 命令拦截」查看或修改该已有规则"
                        ) {
                            navigation?.openPersistedPolicyRule(firstRule.id)
                        }

                        candidateCopySecondaryButton(
                            title: isCandidateCopied ? "已复制" : "复制精简指令",
                            isCopied: isCandidateCopied,
                            help: "复制给项目 Agent 删除这条已由 Vigil 拦截规则覆盖的文档冗余描述"
                        ) {
                            copyCandidatePromptToPasteboard(
                                Self.redundantClauseRemovalPrompt(
                                    for: candidate,
                                    item: item,
                                    matchedRules: report.matchedRules
                                ),
                                candidateId: candidate.id
                            )
                        }
                    }
                } else if !report.coveredTargets.isEmpty && !report.uncoveredTargets.isEmpty,
                          let firstRule = report.matchedRules.first {
                    let uncoveredShortLabel = report.uncoveredTargets.count == 1
                        ? report.uncoveredTargets[0].label
                        : "剩余 \(report.uncoveredTargets.count) 项"
                    VStack(alignment: .trailing, spacing: 6) {
                        candidatePrimaryLinkButton(
                            title: "仅补配 \(uncoveredShortLabel)",
                            help: "仅针对尚未覆盖的目标预填规则草稿，避免与已有规则冲突"
                        ) {
                            let draft = Self.buildPolicyRuleDraft(
                                for: candidate,
                                item: item,
                                persistedRules: store.approvalAudit.persistedRules
                            )
                            navigation?.openPolicyRuleDraft(draft)
                        }

                        candidateSubtleLinkButton(
                            title: "查看已有规则",
                            help: "前往「防误操作与规则 → 自定义规则」查看或编辑已覆盖部分的拦截规则"
                        ) {
                            navigation?.openPersistedPolicyRule(firstRule.id)
                        }
                    }
                } else {
                    candidatePrimaryLinkButton(
                        title: "添加命令拦截",
                        help: "跳转至「防误操作与规则 → 自定义规则 → 命令拦截」并预填规则，保存后可在面板随时查看、修改或关闭"
                    ) {
                        let draft = Self.buildPolicyRuleDraft(
                            for: candidate,
                            item: item,
                            persistedRules: store.approvalAudit.persistedRules
                        )
                        navigation?.openPolicyRuleDraft(draft)
                    }
                }
            } else if let codeCoverage {
                if codeCoverage.isCovered,
                   let firstRule = codeCoverage.matchedRules.first {
                    VStack(alignment: .trailing, spacing: 6) {
                        candidatePrimaryLinkButton(
                            title: "查看/修改红线",
                            help: "跳转至「防误操作与规则 → 自定义规则 → 代码规则」查看或修改该已有规则"
                        ) {
                            navigation?.openPersistedCodeRule(firstRule.id)
                        }

                        candidateCopySecondaryButton(
                            title: isCandidateCopied ? "已复制" : "复制精简指令",
                            isCopied: isCandidateCopied,
                            help: "复制给项目 Agent 删除这条已由 Vigil 代码规则覆盖的文档冗余描述"
                        ) {
                            copyCandidatePromptToPasteboard(
                                Self.redundantCodeRuleRemovalPrompt(
                                    for: candidate,
                                    item: item,
                                    matchedRules: codeCoverage.matchedRules
                                ),
                                candidateId: candidate.id
                            )
                        }
                    }
                } else {
                    VStack(alignment: .trailing, spacing: 6) {
                        candidatePrimaryLinkButton(
                            title: "添加代码规则",
                            help: "跳转至「防误操作与规则 → 自定义规则 → 代码规则」并预填规则，保存后可在面板随时查看、修改或关闭"
                        ) {
                            let draft = Self.buildCodeRuleDraft(for: candidate, item: item)
                            navigation?.openCodeRuleDraft(draft)
                        }

                        candidateCopySecondaryButton(
                            title: isCandidateCopied ? "已复制" : "复制改造指令",
                            isCopied: isCandidateCopied,
                            help: "复制给项目 AI，将该条要求改写为项目代码检查并删掉文档冗余描述"
                        ) {
                            copyCandidatePromptToPasteboard(
                                Self.candidateMigrationPrompt(for: candidate, item: item),
                                candidateId: candidate.id
                            )
                        }
                    }
                }
            } else if let contractCoverage {
                if !contractCoverage.coveredTargets.isEmpty && contractCoverage.uncoveredTargets.isEmpty,
                   let firstContract = contractCoverage.matchedContracts.first {
                    VStack(alignment: .trailing, spacing: 6) {
                        candidatePrimaryLinkButton(
                            title: "查看/修改契约",
                            help: "跳转至「防误操作与规则 → 自定义规则 → 结束前必检」查看或修改该已有契约"
                        ) {
                            navigation?.openPersistedDeliveryContract(firstContract.id)
                        }

                        candidateCopySecondaryButton(
                            title: isCandidateCopied ? "已复制" : "复制精简指令",
                            isCopied: isCandidateCopied,
                            help: "复制给项目 Agent 删除这条已由 Vigil 提交前必检覆盖的文档冗余描述"
                        ) {
                            copyCandidatePromptToPasteboard(
                                Self.redundantDeliveryContractRemovalPrompt(
                                    for: candidate,
                                    item: item,
                                    matchedContracts: contractCoverage.matchedContracts
                                ),
                                candidateId: candidate.id
                            )
                        }
                    }
                } else if !contractCoverage.coveredTargets.isEmpty && !contractCoverage.uncoveredTargets.isEmpty,
                          let firstContract = contractCoverage.matchedContracts.first {
                    let uncoveredShortLabel = contractCoverage.uncoveredTargets.count == 1
                        ? contractCoverage.uncoveredTargets[0].label
                        : "剩余 \(contractCoverage.uncoveredTargets.count) 项"
                    VStack(alignment: .trailing, spacing: 6) {
                        candidatePrimaryLinkButton(
                            title: "仅补配 \(uncoveredShortLabel)",
                            help: "仅针对尚未覆盖的验证命令预填检查项草稿，避免与已有检查重复"
                        ) {
                            let draft = Self.buildDeliveryContractDraft(
                                for: candidate,
                                item: item,
                                persistedContracts: store.approvalAudit.persistedDeliveryContracts
                            )
                            navigation?.openDeliveryContractDraft(draft)
                        }

                        candidateSubtleLinkButton(
                            title: "查看已有检查",
                            help: "前往「防误操作与规则 → 自定义规则」查看或编辑已覆盖部分的结束前必检"
                        ) {
                            navigation?.openPersistedDeliveryContract(firstContract.id)
                        }
                    }
                } else {
                    VStack(alignment: .trailing, spacing: 6) {
                        candidatePrimaryLinkButton(
                            title: "添加提交前检查",
                            help: "跳转至「防误操作与规则 → 自定义规则 → 结束前必检」并预填检查项，保存后可在面板随时查看、修改或关闭"
                        ) {
                            let draft = Self.buildDeliveryContractDraft(
                                for: candidate,
                                item: item,
                                persistedContracts: store.approvalAudit.persistedDeliveryContracts
                            )
                            navigation?.openDeliveryContractDraft(draft)
                        }

                        candidateCopySecondaryButton(
                            title: isCandidateCopied ? "已复制" : "复制改造指令",
                            isCopied: isCandidateCopied,
                            help: "复制给项目 AI，将该条要求改写为自动化测试或校验脚本并删掉文档冗余描述"
                        ) {
                            copyCandidatePromptToPasteboard(
                                Self.candidateMigrationPrompt(for: candidate, item: item),
                                candidateId: candidate.id
                            )
                        }
                    }
                }
            } else {
                VStack(alignment: .trailing, spacing: 6) {
                    candidatePrimaryLinkButton(
                        title: "转为拦截规则",
                        help: "打开规则表单并预填草稿，保存后成为永久拦截规则"
                    ) {
                        let draft = Self.buildCodeRuleDraft(for: candidate, item: item)
                        navigation?.openCodeRuleDraft(draft)
                    }

                    candidateCopySecondaryButton(
                        title: isCandidateCopied ? "已复制" : "复制改造指令",
                        isCopied: isCandidateCopied,
                        help: "复制给项目 AI，将该条要求改写为项目代码检查或测试脚本并精简文档"
                    ) {
                        copyCandidatePromptToPasteboard(
                            Self.candidateMigrationPrompt(for: candidate, item: item),
                            candidateId: candidate.id
                        )
                    }
                }
            }
        }
    }

    private func coverageStatusLine(icon: String, text: String, color: Color) -> some View {
        HStack(spacing: 5) {
            Image(systemName: icon)
                .font(VigilSettingsTypography.captionMedium)
            Text(text)
                .fixedSize(horizontal: false, vertical: true)
        }
        .font(.system(size: 11, weight: .regular))
        .foregroundStyle(color)
        .padding(.top, 2)
    }

    private func candidatePrimaryLinkButton(
        title: String,
        help: String,
        action: @escaping () -> Void
    ) -> some View {
        Button(action: action) {
            HStack(spacing: 4) {
                Text(title)
                    .lineLimit(1)
                Image(systemName: "arrow.up.right")
                    .font(VigilSettingsTypography.captionStrong)
            }
            .font(.system(size: 11, weight: .semibold))
            .foregroundStyle(PulsePalette.sky)
            .padding(.horizontal, 10)
            .padding(.vertical, 5)
            .background(
                RoundedRectangle(cornerRadius: 6, style: .continuous)
                    .fill(PulsePalette.sky.opacity(0.14))
            )
        }
        .buttonStyle(VigilSubtlePressButtonStyle(reduceMotion: reduceMotion))
        .fixedSize(horizontal: true, vertical: false)
        .focusable(false)
        .focusEffectDisabled()
        .help(help)
    }

    private func candidateCopySecondaryButton(
        title: String,
        isCopied: Bool,
        help: String,
        action: @escaping () -> Void
    ) -> some View {
        Button(action: action) {
            HStack(spacing: 4) {
                Image(systemName: isCopied ? "checkmark" : "doc.on.doc")
                    .font(VigilSettingsTypography.caption)
                Text(title)
                    .lineLimit(1)
            }
            .font(.system(size: 11, weight: .medium))
            .foregroundStyle(Color.white.opacity(0.76))
            .padding(.horizontal, 10)
            .padding(.vertical, 5)
            .background(
                RoundedRectangle(cornerRadius: 6, style: .continuous)
                    .fill(Color.white.opacity(0.05))
                    .overlay(
                        RoundedRectangle(cornerRadius: 6, style: .continuous)
                            .stroke(Color.white.opacity(0.12), lineWidth: 1)
                    )
            )
        }
        .buttonStyle(VigilSubtlePressButtonStyle(reduceMotion: reduceMotion))
        .fixedSize(horizontal: true, vertical: false)
        .focusable(false)
        .focusEffectDisabled()
        .help(help)
    }

    private func candidateSubtleLinkButton(
        title: String,
        help: String,
        action: @escaping () -> Void
    ) -> some View {
        Button(action: action) {
            HStack(spacing: 3) {
                Text(title)
                    .lineLimit(1)
                Image(systemName: "arrow.up.right")
                    .font(VigilSettingsTypography.captionMedium)
            }
            .font(.system(size: 11, weight: .regular))
            .foregroundStyle(Color.white.opacity(0.58))
            .padding(.horizontal, 4)
            .padding(.vertical, 2)
        }
        .buttonStyle(VigilSubtlePressButtonStyle(reduceMotion: reduceMotion))
        .fixedSize(horizontal: true, vertical: false)
        .focusable(false)
        .focusEffectDisabled()
        .help(help)
    }

    // MARK: - 分页底栏

    private func paginationFooter(visibleCount: Int, totalCount: Int) -> some View {
        let remainingCount = max(0, totalCount - visibleCount)
        let stepCount = min(Self.loadMoreStepSize, remainingCount)

        return HStack(spacing: 10) {
            Text("已显示前 \(visibleCount) 项，共 \(totalCount) 项")
                .font(.system(size: 11, weight: .regular))
                .monospacedDigit()
                .foregroundStyle(Color.white.opacity(0.46))

            Spacer(minLength: 0)

            Button {
                visibleItemLimit += Self.loadMoreStepSize
            } label: {
                Text("展开更多（+\(stepCount)）")
                    .font(.system(size: 11, weight: .medium))
                    .monospacedDigit()
                    .foregroundStyle(Color.white.opacity(0.86))
                    .lineLimit(1)
                    .padding(.horizontal, 10)
                    .padding(.vertical, 5)
                    .background(
                        RoundedRectangle(cornerRadius: 6, style: .continuous)
                            .fill(Color.white.opacity(0.05))
                            .overlay(
                                RoundedRectangle(cornerRadius: 6, style: .continuous)
                                    .stroke(Color.white.opacity(0.12), lineWidth: 1)
                            )
                    )
            }
            .buttonStyle(VigilSubtlePressButtonStyle(reduceMotion: reduceMotion))
            .fixedSize(horizontal: true, vertical: false)
            .focusable(false)
            .focusEffectDisabled()

            Button {
                visibleItemLimit = totalCount
            } label: {
                Text("显示全部（\(totalCount)）")
                    .font(.system(size: 11, weight: .medium))
                    .monospacedDigit()
                    .foregroundStyle(PulsePalette.sky)
                    .padding(.horizontal, 6)
                    .padding(.vertical, 4)
            }
            .buttonStyle(VigilSubtlePressButtonStyle(reduceMotion: reduceMotion))
            .fixedSize(horizontal: true, vertical: false)
            .focusable(false)
            .focusEffectDisabled()
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 10)
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    // MARK: - 空态与加载态

    private var loadingCard: some View {
        HStack(spacing: 10) {
            ProgressView()
                .controlSize(.small)
            Text("正在扫描本机 Skill、指令文档与规则文件…")
                .font(VigilSettingsTypography.body)
                .foregroundStyle(Color.white.opacity(0.62))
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

    private var emptyInitialCard: some View {
        HStack(alignment: .center, spacing: 12) {
            VStack(alignment: .leading, spacing: 4) {
                Text("尚未扫描冗余提示文件")
                    .font(VigilSettingsTypography.rowTitleStrong)
                    .foregroundStyle(Color.white.opacity(0.94))

                Text("扫描近 30 天内实际打开过的配置文件与可转为拦截规则的条文。")
                    .font(VigilSettingsTypography.body)
                    .foregroundStyle(Color.white.opacity(0.62))
            }
            .frame(maxWidth: .infinity, alignment: .leading)

            Button {
                store.refreshContextAblation(windowDays: 30)
            } label: {
                HStack(spacing: 5) {
                    Image(systemName: "arrow.clockwise")
                        .font(.system(size: 11, weight: .semibold))
                    Text("开始扫描")
                        .font(.system(size: 12, weight: .semibold))
                }
                .foregroundStyle(PulsePalette.sky)
                .padding(.horizontal, 10)
                .padding(.vertical, 6)
                .background(
                    RoundedRectangle(cornerRadius: VigilSettingsRadius.control, style: .continuous)
                        .fill(PulsePalette.sky.opacity(0.14))
                        .overlay(
                            RoundedRectangle(cornerRadius: VigilSettingsRadius.control, style: .continuous)
                                .stroke(PulsePalette.sky.opacity(0.32), lineWidth: 1)
                        )
                )
            }
            .buttonStyle(VigilSubtlePressButtonStyle(reduceMotion: reduceMotion))
            .fixedSize(horizontal: true, vertical: false)
            .focusable(false)
            .focusEffectDisabled()
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 16)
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

    private func emptySnapshotItemsCard(archivedCount: Int) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            Text("未发现配置文件")
                .font(VigilSettingsTypography.rowTitleStrong)
                .foregroundStyle(Color.white.opacity(0.94))

            Text(
                archivedCount > 0
                    ? "当前活跃目录下暂无配置文件，另有 \(archivedCount) 份已归档文件。"
                    : "当前全局与活跃项目下未扫描到 Skill、指令文档或规则文件。"
            )
            .font(VigilSettingsTypography.body)
            .foregroundStyle(Color.white.opacity(0.62))
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 16)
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

    struct EmptyFilteredCopy: Equatable {
        let icon: String
        let title: String
        let subtitle: String?
    }

    static var visibleFilterOptions: [ContextAblationFilter] {
        ContextAblationFilter.allCases
    }

    static func emptyFilteredCopy(for filter: ContextAblationFilter) -> EmptyFilteredCopy {
        if filter == .deadRef {
            return EmptyFilteredCopy(
                icon: "checkmark.circle",
                title: "未发现失效的路径或脚本引用",
                subtitle: "当前规则与 Skill 中的路径和命令引用均有效"
            )
        }
        return EmptyFilteredCopy(
            icon: "tray",
            title: "当前筛选「\(filter.title)」下暂无配置文件",
            subtitle: nil
        )
    }

    private var emptyFilteredCard: some View {
        let copy = Self.emptyFilteredCopy(for: activeFilter)
        return HStack(spacing: 10) {
            Image(systemName: copy.icon)
                .font(VigilSettingsTypography.rowTitle)
                .foregroundStyle(Color.white.opacity(activeFilter == .deadRef ? 0.56 : 0.46))

            VStack(alignment: .leading, spacing: 2) {
                Text(copy.title)
                    .font(VigilSettingsTypography.body)
                    .foregroundStyle(Color.white.opacity(activeFilter == .deadRef ? 0.78 : 0.62))

                if let subtitle = copy.subtitle {
                    Text(subtitle)
                        .font(VigilSettingsTypography.caption)
                        .foregroundStyle(Color.white.opacity(0.48))
                }
            }

            Spacer(minLength: 0)

            if (!hideTopCategoryPills && activeFilter != .all) || selectedAgentFilter != nil {
                Button {
                    visibleItemLimit = Self.defaultPageSize
                    if !hideTopCategoryPills {
                        activeFilterBinding.wrappedValue = .all
                    }
                    selectedAgentFilter = nil
                } label: {
                    Text(hideTopCategoryPills ? "重置 Agent 筛选" : "查看全部")
                        .font(.system(size: 12, weight: .medium))
                        .foregroundStyle(PulsePalette.sky)
                }
                .buttonStyle(.plain)
                .fixedSize(horizontal: true, vertical: false)
                .focusable(false)
                .focusEffectDisabled()
            }
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 16)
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

    // MARK: - 剪贴板与纯函数 Helper

    private func copyGlobalPromptToPasteboard(_ text: String) {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }
        NSPasteboard.general.clearContents()
        NSPasteboard.general.setString(trimmed, forType: .string)
        didCopyAblationPrompt = true
        copyResetTask?.cancel()
        copyResetTask = Task { @MainActor in
            try? await Task.sleep(nanoseconds: 2_000_000_000)
            guard !Task.isCancelled else { return }
            didCopyAblationPrompt = false
        }
    }

    private func copyCandidatePromptToPasteboard(_ text: String, candidateId: String) {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }
        NSPasteboard.general.clearContents()
        NSPasteboard.general.setString(trimmed, forType: .string)
        copiedCandidateId = candidateId
        candidateCopyResetTask?.cancel()
        candidateCopyResetTask = Task { @MainActor in
            try? await Task.sleep(nanoseconds: 2_000_000_000)
            guard !Task.isCancelled else { return }
            if copiedCandidateId == candidateId {
                copiedCandidateId = nil
            }
        }
    }

    private func copyDocPromptToPasteboard(_ text: String, itemId: String) {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }
        NSPasteboard.general.clearContents()
        NSPasteboard.general.setString(trimmed, forType: .string)
        copiedDocItemId = itemId
        docCopyResetTask?.cancel()
        docCopyResetTask = Task { @MainActor in
            try? await Task.sleep(nanoseconds: 2_000_000_000)
            guard !Task.isCancelled else { return }
            if copiedDocItemId == itemId {
                copiedDocItemId = nil
            }
        }
    }

    struct AgentHostTag: Equatable {
        let id: String
        let label: String
        let tint: Color
    }

    struct AgentFilterOption: Equatable {
        let id: String
        let label: String
        let tint: Color
        let count: Int
    }

    private static let preferredAgentOrder: [String] = [
        "antigravity",
        "claude",
        "pi",
        "codex",
        "shared-agents",
        "cursor",
        "copilot",
        "workbuddy",
        "project",
    ]

    static func parseHostIds(from rawHostSource: String) -> [String] {
        var seen: Set<String> = []
        var result: [String] = []
        for rawPart in rawHostSource.components(separatedBy: "·") {
            let clean = rawPart.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            guard !clean.isEmpty, !seen.contains(clean) else { continue }
            seen.insert(clean)
            result.append(clean)
        }
        return result
    }

    static func agentDisplayMeta(for hostId: String) -> (label: String, tint: Color) {
        let label: String
        switch hostId.lowercased() {
        case "antigravity":
            label = "AGY"
        case "claude":
            label = "Claude"
        case "pi":
            label = "Pi"
        case "codex":
            label = "Codex"
        case "shared-agents":
            label = "通用"
        case "cursor":
            label = "Cursor"
        case "copilot":
            label = "Copilot"
        case "workbuddy":
            label = "WorkBuddy"
        case "project":
            label = "项目"
        default:
            label = hostId
        }
        return (label, neutralTagTextColor)
    }

    static func agentHostTags(for item: ContextAssetAuditItem) -> [AgentHostTag] {
        parseHostIds(from: item.hostSource).map { hostId in
            let meta = agentDisplayMeta(for: hostId)
            return AgentHostTag(id: hostId, label: meta.label, tint: meta.tint)
        }
    }

    static func availableAgentFilters(in items: [ContextAssetAuditItem]) -> [AgentFilterOption] {
        var counts: [String: Int] = [:]
        for item in items {
            for hostId in parseHostIds(from: item.hostSource) {
                counts[hostId, default: 0] += 1
            }
        }
        let sortedIds = counts.keys.sorted { lhs, rhs in
            let lIdx = preferredAgentOrder.firstIndex(of: lhs) ?? Int.max
            let rIdx = preferredAgentOrder.firstIndex(of: rhs) ?? Int.max
            if lIdx != rIdx { return lIdx < rIdx }
            return lhs < rhs
        }
        return sortedIds.map { hostId in
            let meta = agentDisplayMeta(for: hostId)
            return AgentFilterOption(
                id: hostId,
                label: meta.label,
                tint: meta.tint,
                count: counts[hostId] ?? 0
            )
        }
    }

    static func filterItemsByAgent(
        _ items: [ContextAssetAuditItem],
        agent: String?
    ) -> [ContextAssetAuditItem] {
        guard let agent, !agent.isEmpty else { return items }
        let target = agent.lowercased()
        return items.filter { parseHostIds(from: $0.hostSource).contains(target) }
    }

    static func filterItems(
        _ items: [ContextAssetAuditItem],
        filter: ContextAblationFilter
    ) -> [ContextAssetAuditItem] {
        switch filter {
        case .all:
            return items
        case .zombie:
            return items.filter { $0.verdict == .zombieUnused }
        case .mechanical:
            return items.filter { $0.verdict == .mechanicalCandidate || !$0.mechanicalCandidates.isEmpty }
        case .deadRef:
            return items.filter { $0.verdict != .archived && !($0.deadReferences ?? []).isEmpty }
        case .archived:
            return items.filter { $0.verdict == .archived }
        }
    }

    static func computeFilterCounts(in items: [ContextAssetAuditItem]) -> [ContextAblationFilter: Int] {
        var zombie = 0
        var mechanical = 0
        var deadRef = 0
        var archived = 0

        for item in items {
            switch item.verdict {
            case .zombieUnused:
                zombie += 1
            case .archived:
                archived += 1
            default:
                break
            }
            if item.verdict == .mechanicalCandidate || !item.mechanicalCandidates.isEmpty {
                mechanical += 1
            }
            if item.verdict != .archived && !(item.deadReferences ?? []).isEmpty {
                deadRef += 1
            }
        }

        return [
            .all: items.count,
            .zombie: zombie,
            .mechanical: mechanical,
            .deadRef: deadRef,
            .archived: archived,
        ]
    }

    static func count(in items: [ContextAssetAuditItem], filter: ContextAblationFilter) -> Int {
        computeFilterCounts(in: items)[filter] ?? 0
    }

    static func displayPathLabel(for item: ContextAssetAuditItem) -> String? {
        let canonical = item.canonicalSourcePath?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        if !canonical.isEmpty {
            return "源文件 \(abbreviatedPath(canonical))"
        }
        let path = item.path.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !path.isEmpty else { return nil }
        return abbreviatedPath(path)
    }

    static func pathTooltip(for item: ContextAssetAuditItem) -> String {
        let canonical = item.canonicalSourcePath?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let mounted = (item.mountedPaths ?? [])
            .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
            .filter { !$0.isEmpty }

        var lines: [String] = []
        if !canonical.isEmpty {
            lines.append("源文件目录：\(abbreviatedPath(canonical))")
        }
        if !mounted.isEmpty {
            lines.append("已挂载路径（\(mounted.count)）：")
            for mountedPath in mounted {
                lines.append("• \(abbreviatedPath(mountedPath))")
            }
        } else if !item.path.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            lines.append(abbreviatedPath(item.path))
        }
        return lines.joined(separator: "\n")
    }

    static func archiveButtonTitle(for item: ContextAssetAuditItem, isInFlight: Bool) -> String {
        if item.isSymlink == true {
            return isInFlight ? "取消中…" : "取消挂载"
        }
        return isInFlight ? "停用中…" : "停用并归档"
    }

    static func archiveButtonHelp(for item: ContextAssetAuditItem) -> String {
        if item.isSymlink == true {
            return "安全取消多工具共享挂载，保留源目录原样，随时可一键还原"
        }
        return "安全移至 ~/.vigil/ablation-archive/，绝不删除，随时可一键还原"
    }

    static func formatTokenCount(_ count: Int) -> String {
        VigilSettingsFormat.tokens(max(0, count))
    }

    static func metadataLine(for item: ContextAssetAuditItem, windowDays: Int) -> String {
        let parts: [String]
        if item.alwaysInPrompt {
            parts = [
                "每轮默认注入 ~\(formatTokenCount(item.estimatedTokens))",
                formatKilobytes(item.byteSize),
            ]
        } else {
            parts = [
                "索引 ~\(formatTokenCount(item.indexEstimatedTokens))",
                "正文 ~\(formatTokenCount(item.estimatedTokens))",
                "近 \(windowDays) 天打开 \(item.openCount30d) 次",
            ]
        }
        return parts.joined(separator: " · ")
    }

    static func zombieOverheadRatio(for snapshot: ContextAblationSnapshot) -> Double {
        guard snapshot.totalAlwaysInPromptTokens > 0, snapshot.zombieEstimatedTokens > 0 else {
            return 0
        }
        return min(
            1.0,
            max(0.0, Double(snapshot.zombieEstimatedTokens) / Double(max(1, snapshot.totalAlwaysInPromptTokens)))
        )
    }

    static func verdictTextMeta(for item: ContextAssetAuditItem) -> (title: String, color: Color)? {
        switch item.verdict {
        case .zombieUnused:
            return ("长期未用", PulsePalette.amber)
        case .mechanicalCandidate:
            return ("可转为拦截规则", PulsePalette.sky)
        case .archived:
            return ("已归档", Color.white.opacity(0.46))
        case .active, .lowUsage, .unknown:
            if !item.mechanicalCandidates.isEmpty {
                return ("含 \(item.mechanicalCandidates.count) 条可转为拦截规则", PulsePalette.sky)
            }
            return nil
        }
    }

    static func cleanMarkdownExcerpt(_ raw: String) -> String {
        var text = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty else { return "" }

        // 剥离行首 Markdown 列表符号、引用符与标题井号
        let prefixPattern = #"^(?:[-*+•·>]+|\d+[.)、]|#{1,6})\s+"#
        while let range = text.range(of: prefixPattern, options: .regularExpression) {
            text.removeSubrange(range)
            text = text.trimmingCharacters(in: .whitespaces)
        }

        // 剥离加粗与行内代码标记
        text = text.replacingOccurrences(of: "**", with: "")
        text = text.replacingOccurrences(of: "__", with: "")
        text = text.replacingOccurrences(of: "`", with: "")

        // 折叠连续空白
        text = text.replacingOccurrences(of: #"\s+"#, with: " ", options: .regularExpression)

        // 去除首尾多余列表符号或分隔标点（保留句末 。 与括号 )）
        let edgePunctuation = CharacterSet.whitespacesAndNewlines
            .union(CharacterSet(charactersIn: "；;，,：:、·•-*"))
        text = text.trimmingCharacters(in: edgePunctuation)
        return text
    }

    static func cleanCandidateReason(_ raw: String) -> String {
        var text = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty else { return "" }
        text = text.replacingOccurrences(
            of: #"(?i)([\p{Han}])\s*(?:0|零)\s*-?\s*token\s*"#,
            with: "$1",
            options: .regularExpression
        )
        text = text.replacingOccurrences(
            of: #"(?i)\s*(?:0|零)\s*-?\s*token\s*"#,
            with: " ",
            options: .regularExpression
        )
        text = text.replacingOccurrences(of: #"\s+"#, with: " ", options: .regularExpression)
        return text.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    static func deriveWorkspaceCwd(from rawPath: String) -> String? {
        let trimmed = rawPath.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return nil }
        let expanded = (trimmed as NSString).expandingTildeInPath
        let fileURL = URL(fileURLWithPath: expanded).standardizedFileURL
        let components = fileURL.pathComponents
        let dotConfigDirs: Set<String> = [
            ".cursor", ".claude", ".agents", ".codex", ".pi", ".copilot", ".workbuddy", ".agent", ".github",
        ]
        if let markerIdx = components.firstIndex(where: { dotConfigDirs.contains($0.lowercased()) }), markerIdx > 1 {
            let rootPath = NSString.path(withComponents: Array(components.prefix(markerIdx)))
            return rootPath.isEmpty ? nil : rootPath
        }
        let parent = fileURL.deletingLastPathComponent().path
        return parent.isEmpty ? nil : parent
    }

    struct CommandGuardTarget: Equatable {
        let label: String
        let sampleCommands: [String]
        let pattern: String
        let action: String
    }

    struct CommandGuardCoverageReport: Equatable {
        let targets: [CommandGuardTarget]
        let coveredTargets: [CommandGuardTarget]
        let uncoveredTargets: [CommandGuardTarget]
        let matchedRules: [PersistedCommandGuardSummary]
    }

    private static func normalizedPath(_ rawPath: String) -> String {
        let trimmed = rawPath.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return "" }
        let expanded = (trimmed as NSString).expandingTildeInPath
        let standardized = URL(fileURLWithPath: expanded).standardizedFileURL.path
        if standardized.count > 1 && standardized.hasSuffix("/") {
            return String(standardized.dropLast())
        }
        return standardized
    }

    private static func ruleScopeDisplayLabel(_ scope: PolicyRuleScope) -> String {
        switch scope {
        case .global:
            return "全局"
        case .privateProject, .repo:
            return "项目"
        }
    }

    private static func ruleDisplaySummary(_ rule: PersistedCommandGuardSummary) -> String {
        let reason = rule.reason.trimmingCharacters(in: .whitespacesAndNewlines)
        return reason.isEmpty ? rule.pattern : reason
    }

    static func extractCommandGuardTargets(from excerpt: String) -> [CommandGuardTarget] {
        let cleaned = cleanMarkdownExcerpt(excerpt)
        let lower = cleaned.lowercased()
        guard !lower.isEmpty else { return [] }

        var targets: [CommandGuardTarget] = []

        let forcePushRegex = #"\bgit\s+push\b(?:\s+(?!git\b)[a-z0-9._/-]+){0,2}\s+(?:--force|-f\b)"#
        let hasForcePush = lower.range(of: forcePushRegex, options: .regularExpression) != nil
            || lower.contains("git push --force")
            || lower.contains("git push -f")

        if hasForcePush {
            targets.append(
                CommandGuardTarget(
                    label: "git push --force",
                    sampleCommands: ["git push --force origin main", "git push -f"],
                    pattern: #"\bgit(?:\s+-C\s+\S+|\s+-c\s+\S+)*\s+push\b[^\n;&|]*(?:--force\b|--force-with-lease\b|-f\b)"#,
                    action: "deny"
                )
            )
        }

        let hasGitCommit = lower.contains("git commit")
        if hasGitCommit {
            targets.append(
                CommandGuardTarget(
                    label: "git commit",
                    sampleCommands: ["git commit -m 'msg'"],
                    pattern: #"\bgit\s+commit\b"#,
                    action: "confirm"
                )
            )
        }

        let strippedForcePush = lower
            .replacingOccurrences(of: forcePushRegex, with: " ", options: .regularExpression)
            .replacingOccurrences(of: "git push --force", with: " ")
            .replacingOccurrences(of: "git push -f", with: " ")
        let hasPlainGitPush = strippedForcePush.contains("git push")
            || (hasGitCommit && lower.range(of: #"git\s+commit\s*/\s*push"#, options: .regularExpression) != nil)
        if hasPlainGitPush {
            targets.append(
                CommandGuardTarget(
                    label: "git push",
                    sampleCommands: ["git push origin main"],
                    pattern: #"\bgit\s+push\b"#,
                    action: "confirm"
                )
            )
        }

        if lower.contains("rm -rf")
            || lower.range(of: #"\brm\s+-[a-z]*[rf]{2}"#, options: .regularExpression) != nil {
            targets.append(
                CommandGuardTarget(
                    label: "rm -rf",
                    sampleCommands: ["rm -rf ./tmp"],
                    pattern: #"\brm\s+-[a-zA-Z]*r[a-zA-Z]*f|\brm\s+-[a-zA-Z]*f[a-zA-Z]*r"#,
                    action: "deny"
                )
            )
        }

        if lower.contains("pkill -9")
            || lower.contains("kill -9")
            || lower.range(of: #"\b(?:pkill|kill)\s*/\s*(?:pkill|kill)\s+-9"#, options: .regularExpression) != nil {
            targets.append(
                CommandGuardTarget(
                    label: "pkill -9 / kill -9",
                    sampleCommands: ["pkill -9 Vigil", "kill -9 12345"],
                    pattern: #"\b(?:pkill|kill)\s+-9\b"#,
                    action: "deny"
                )
            )
        }

        if lower.contains("--no-verify") {
            targets.append(
                CommandGuardTarget(
                    label: "--no-verify",
                    sampleCommands: ["git commit --no-verify -m test"],
                    pattern: #"--no-verify\b"#,
                    action: "deny"
                )
            )
        }

        if lower.contains("git reset --hard") {
            targets.append(
                CommandGuardTarget(
                    label: "git reset --hard",
                    sampleCommands: ["git reset --hard HEAD~1"],
                    pattern: #"\bgit\s+reset\s+--hard\b"#,
                    action: "confirm"
                )
            )
        }

        if lower.contains("drop table") {
            targets.append(
                CommandGuardTarget(
                    label: "DROP TABLE",
                    sampleCommands: ["DROP TABLE users;"],
                    pattern: #"(?i)\bDROP\s+TABLE\b"#,
                    action: "deny"
                )
            )
        }

        return targets
    }

    static func evaluateCommandGuardCoverage(
        for candidate: MechanicalRuleCandidate,
        item: ContextAssetAuditItem,
        persistedRules: [PersistedCommandGuardSummary]
    ) -> CommandGuardCoverageReport {
        let targets = extractCommandGuardTargets(from: candidate.lineExcerpt)
        guard !targets.isEmpty else {
            return CommandGuardCoverageReport(
                targets: [],
                coveredTargets: [],
                uncoveredTargets: [],
                matchedRules: []
            )
        }

        let normalizedItemCwd = item.scope == .project
            ? deriveWorkspaceCwd(from: item.path).map(normalizedPath)
            : nil

        let compiledRules: [(rule: PersistedCommandGuardSummary, regex: NSRegularExpression)] = persistedRules.compactMap { rule in
            guard rule.enabled else { return nil }
            let actionLower = rule.action.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            guard actionLower != "allow" else { return nil }
            let pattern = rule.pattern.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !pattern.isEmpty else { return nil }

            let isApplicable: Bool
            switch rule.scope {
            case .global:
                isApplicable = true
            case .privateProject, .repo:
                if let itemCwd = normalizedItemCwd, !itemCwd.isEmpty,
                   let rawRuleCwd = rule.cwd {
                    let ruleCwd = normalizedPath(rawRuleCwd)
                    isApplicable = !ruleCwd.isEmpty && ruleCwd == itemCwd
                } else {
                    isApplicable = false
                }
            }
            guard isApplicable, let regex = try? NSRegularExpression(pattern: pattern) else {
                return nil
            }
            return (rule, regex)
        }

        var coveredTargets: [CommandGuardTarget] = []
        var uncoveredTargets: [CommandGuardTarget] = []
        var seenRuleIds: Set<String> = []
        var matchedRules: [PersistedCommandGuardSummary] = []

        for target in targets {
            var targetMatched = false
            for (rule, regex) in compiledRules {
                let matchesSample = target.sampleCommands.contains { sample in
                    let range = NSRange(sample.startIndex..., in: sample)
                    return regex.firstMatch(in: sample, range: range) != nil
                }
                if matchesSample {
                    targetMatched = true
                    if seenRuleIds.insert(rule.id).inserted {
                        matchedRules.append(rule)
                    }
                }
            }
            if targetMatched {
                coveredTargets.append(target)
            } else {
                uncoveredTargets.append(target)
            }
        }

        return CommandGuardCoverageReport(
            targets: targets,
            coveredTargets: coveredTargets,
            uncoveredTargets: uncoveredTargets,
            matchedRules: matchedRules
        )
    }

    static func buildPolicyRuleDraft(
        for candidate: MechanicalRuleCandidate,
        item: ContextAssetAuditItem,
        persistedRules: [PersistedCommandGuardSummary] = []
    ) -> PolicyRulePrefillDraft {
        let cleaned = cleanMarkdownExcerpt(candidate.lineExcerpt)
        let report = evaluateCommandGuardCoverage(
            for: candidate,
            item: item,
            persistedRules: persistedRules
        )

        let effectiveTargets = report.uncoveredTargets.isEmpty ? report.targets : report.uncoveredTargets

        let pattern: String
        let action: String
        let sampleCommand: String?

        if effectiveTargets.isEmpty {
            pattern = #"\b(?:git\s+push|rm\s+-rf)\b"#
            action = "confirm"
            sampleCommand = nil
        } else if effectiveTargets.count == 1, let only = effectiveTargets.first {
            pattern = only.pattern
            action = only.action
            sampleCommand = only.sampleCommands.first
        } else if Set(effectiveTargets.map(\.label)) == Set(["git commit", "git push"]) {
            pattern = #"\bgit\s+(?:commit|push)\b"#
            action = "confirm"
            sampleCommand = "git push"
        } else if report.coveredTargets.isEmpty,
                  let forcePushTarget = effectiveTargets.first(where: { $0.label == "git push --force" }) {
            pattern = forcePushTarget.pattern
            action = forcePushTarget.action
            sampleCommand = forcePushTarget.sampleCommands.first
        } else {
            pattern = effectiveTargets.map { "(?:\($0.pattern))" }.joined(separator: "|")
            action = effectiveTargets.contains(where: { $0.action == "deny" }) ? "deny" : "confirm"
            sampleCommand = effectiveTargets.first?.sampleCommands.first
        }

        let workspaceCwd: String? = item.scope == .project ? deriveWorkspaceCwd(from: item.path) : nil
        let scope: PolicyRuleScope = (item.scope == .project && workspaceCwd != nil) ? .privateProject : .global
        let docName = item.name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            ? abbreviatedPath(item.path)
            : item.name.trimmingCharacters(in: .whitespacesAndNewlines)
        let reasonExcerpt = String(cleaned.prefix(80))
        let reason = reasonExcerpt.isEmpty ? "来自 \(docName)" : "来自 \(docName)：\(reasonExcerpt)"

        return PolicyRulePrefillDraft(
            pattern: pattern,
            action: action,
            reason: reason,
            scope: scope,
            workspaceCwd: workspaceCwd,
            sampleCommand: sampleCommand
        )
    }

    // MARK: - 代码红线（.codeRule）双向覆盖与预填

    struct CodeRuleCoverageReport: Equatable {
        let matchedRules: [PersistedCodeRuleSummary]
        var isCovered: Bool { !matchedRules.isEmpty }
    }

    private struct ExtractedCodeRuleSignals {
        let targetFileGlobs: [String]
        let targetPathPrefixes: [String]
        let forbiddenTokens: [String]
        let forbiddenCoreKeywords: [String]
        let suggestedForbidPattern: String
    }

    private static func codeRuleDisplaySummary(_ rule: PersistedCodeRuleSummary) -> String {
        let reason = rule.reason.trimmingCharacters(in: .whitespacesAndNewlines)
        if !reason.isEmpty { return reason }
        if let pattern = rule.forbidPattern?.trimmingCharacters(in: .whitespacesAndNewlines), !pattern.isEmpty {
            return pattern
        }
        return rule.files.joined(separator: ", ")
    }

    private static func isRuleScopeApplicable(
        scope: PolicyRuleScope,
        ruleCwd: String?,
        normalizedItemCwd: String?
    ) -> Bool {
        switch scope {
        case .global:
            return true
        case .privateProject, .repo:
            guard let itemCwd = normalizedItemCwd, !itemCwd.isEmpty,
                  let rawRuleCwd = ruleCwd else {
                return false
            }
            let normalizedRuleCwd = normalizedPath(rawRuleCwd)
            return !normalizedRuleCwd.isEmpty && normalizedRuleCwd == itemCwd
        }
    }

    private static func normalizeGlobPrefix(_ raw: String) -> String {
        var s = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        while s.hasPrefix("./") {
            s = String(s.dropFirst(2))
        }
        if s.hasSuffix("/**") {
            s = String(s.dropLast(3))
        } else if s.hasSuffix("/*") {
            s = String(s.dropLast(2))
        }
        while s.count > 1 && s.hasSuffix("/") {
            s = String(s.dropLast())
        }
        return s
    }

    private static func appendUnique(_ value: String, into list: inout [String], seen: inout Set<String>) {
        let key = value.lowercased()
        guard !key.isEmpty, seen.insert(key).inserted else { return }
        list.append(value)
    }

    private static func regexMatches(pattern: String, in text: String) -> [NSTextCheckingResult] {
        guard let regex = try? NSRegularExpression(pattern: pattern) else { return [] }
        let nsText = text as NSString
        return regex.matches(in: text, range: NSRange(location: 0, length: nsText.length))
    }

    private static func firstCaptureGroup(in match: NSTextCheckingResult, group: Int = 1, text: NSString) -> String? {
        guard group < match.numberOfRanges else { return nil }
        let range = match.range(at: group)
        guard range.location != NSNotFound, range.length > 0 else { return nil }
        return text.substring(with: range)
    }

    private static func extractCodeRuleSignals(from rawExcerpt: String) -> ExtractedCodeRuleSignals {
        let cleaned = cleanMarkdownExcerpt(rawExcerpt)
        let nsRaw = rawExcerpt as NSString
        let nsCleaned = cleaned as NSString

        var targetGlobs: [String] = []
        var seenGlobs: Set<String> = []
        var targetPrefixes: [String] = []
        var seenPrefixes: Set<String> = []

        // 1. 识别扩展名 glob（如 *.java / .java / *.swift / *.ts）
        let extRegex = #"(?:^|[\s(（,，、/])(\*?\.(?:java|swift|tsx?|jsx?|py|go|rs|kt|vue))(?=$|[\s)）,，、。；;：:文件代码])"#
        for match in regexMatches(pattern: extRegex, in: cleaned) {
            if let rawExt = firstCaptureGroup(in: match, text: nsCleaned) {
                let ext = rawExt.hasPrefix("*.") ? String(rawExt.dropFirst(2)) : String(rawExt.dropFirst(1))
                let glob = "**/*.\(ext.lowercased())"
                appendUnique(glob, into: &targetGlobs, seen: &seenGlobs)
                appendUnique("*.\(ext.lowercased())", into: &targetPrefixes, seen: &seenPrefixes)
            }
        }

        // 2. 识别作用域目录路径（在 X 中/内/下/里、X 是/仅/只能/必须、或显式 /** glob）
        let knownFileExtensions: Set<String> = ["ts", "tsx", "js", "jsx", "swift", "java", "py", "go", "rs", "kt", "vue", "md", "json", "yml", "yaml"]
        let locationPatterns = [
            #"(?:在|针对|仅在)\s*`?([A-Za-z0-9_.-]+(?:/[A-Za-z0-9_.*-]+)+/?)`?\s*(?:中|内|下|里|目录|文件)"#,
            #"`?([A-Za-z0-9_.-]+(?:/[A-Za-z0-9_.*-]+)+/\*\*)`?"#,
            #"(?:^|[，,；;。\s])`?([A-Za-z0-9_.-]+(?:/[A-Za-z0-9_.*-]+)+/?)`?\s*(?:是|仅允许|只能|必须|严禁|禁止|不得)"#,
        ]
        for pattern in locationPatterns {
            for match in regexMatches(pattern: pattern, in: rawExcerpt) {
                guard let rawPath = firstCaptureGroup(in: match, text: nsRaw) else { continue }
                let trimmedPath = rawPath.trimmingCharacters(in: CharacterSet(charactersIn: "`\"' "))
                let prefix = normalizeGlobPrefix(trimmedPath)
                guard !prefix.isEmpty else { continue }
                let lastComponentExt = (prefix as NSString).pathExtension.lowercased()
                if !trimmedPath.hasSuffix("/") && !trimmedPath.hasSuffix("/**") && knownFileExtensions.contains(lastComponentExt) {
                    continue
                }
                appendUnique("\(prefix)/**", into: &targetGlobs, seen: &seenGlobs)
                appendUnique(prefix, into: &targetPrefixes, seen: &seenPrefixes)
            }
        }

        let targetGlobsFinal = targetGlobs.isEmpty ? ["**/*"] : targetGlobs

        // 3. 提取被禁止的标识符 / API / 注解 / 模块 / 导入路径
        var forbiddenTokens: [String] = []
        var seenForbidden: Set<String> = []
        let targetPrefixSet = Set(targetPrefixes.map { $0.lowercased() })

        func isTargetScopeToken(_ token: String) -> Bool {
            let norm = normalizeGlobPrefix(token).lowercased()
            if targetPrefixSet.contains(norm) { return true }
            if norm.hasPrefix("*.") && targetPrefixSet.contains(norm) { return true }
            if norm.hasPrefix(".") && targetPrefixSet.contains("*\(norm)") { return true }
            return false
        }

        // 3a. 反引号内的禁止项
        for match in regexMatches(pattern: #"`([^`]+)`"#, in: rawExcerpt) {
            guard let inner = firstCaptureGroup(in: match, text: nsRaw) else { continue }
            let token = inner.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !token.isEmpty, !isTargetScopeToken(token) else { continue }
            // 排除仅允许引用的文件（如「仅允许引用 src/domain/types.ts」）
            let beforeStart = max(0, match.range.location - 12)
            let contextBefore = nsRaw.substring(with: NSRange(location: beforeStart, length: match.range.location - beforeStart))
            if contextBefore.contains("仅允许") || contextBefore.contains("只能引用") || contextBefore.contains("仅可引用") {
                continue
            }
            appendUnique(token, into: &forbiddenTokens, seen: &seenForbidden)
        }

        // 3b. 显式 Node 内置模块（node:fs / node:net / node:child_process）
        for match in regexMatches(pattern: #"\bnode:[A-Za-z0-9_]+\b"#, in: cleaned) {
            let token = nsCleaned.substring(with: match.range)
            appendUnique(token, into: &forbiddenTokens, seen: &seenForbidden)
        }

        // 3c. import / 引用 / 依赖后的模块路径（如 src/adapters/、src/app/）
        let importClauseRegex = #"(?:import|require|from|引用|依赖|使用)\s+([^。；;]+)"#
        for clauseMatch in regexMatches(pattern: importClauseRegex, in: cleaned) {
            guard let clause = firstCaptureGroup(in: clauseMatch, text: nsCleaned) else { continue }
            let nsClause = clause as NSString
            for pathMatch in regexMatches(pattern: #"\b([A-Za-z0-9_.-]+(?:/[A-Za-z0-9_.-]+)+/?)"#, in: clause) {
                let pathToken = nsClause.substring(with: pathMatch.range)
                guard !isTargetScopeToken(pathToken) else { continue }
                appendUnique(pathToken, into: &forbiddenTokens, seen: &seenForbidden)
            }
        }

        // 3d. 注解（@JsonProperty）与链式 API（.blur() / .compositingGroup() / log.warn / System.out.println）
        for match in regexMatches(pattern: #"@[A-Za-z_][A-Za-z0-9_]*"#, in: cleaned) {
            let token = nsCleaned.substring(with: match.range)
            appendUnique(token, into: &forbiddenTokens, seen: &seenForbidden)
        }
        for match in regexMatches(pattern: #"\.[A-Za-z_][A-Za-z0-9_]*\(\)"#, in: cleaned) {
            let token = nsCleaned.substring(with: match.range)
            appendUnique(token, into: &forbiddenTokens, seen: &seenForbidden)
        }
        for match in regexMatches(pattern: #"\b[A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)+"#, in: cleaned) {
            let token = nsCleaned.substring(with: match.range)
            let ext = (token as NSString).pathExtension.lowercased()
            if knownFileExtensions.contains(ext) { continue }
            appendUnique(token, into: &forbiddenTokens, seen: &seenForbidden)
        }

        // 4. 提取核心关键词（供 reason / forbidPattern 辅助匹配）
        var coreKeywords: [String] = []
        var seenKeywords: Set<String> = []
        for token in forbiddenTokens {
            let lower = token.lowercased()
            appendUnique(lower, into: &coreKeywords, seen: &seenKeywords)
            if lower.contains("/") {
                for segment in lower.split(separator: "/").map(String.init) where segment.count >= 4 && segment != "src" && segment != "main" {
                    appendUnique(segment, into: &coreKeywords, seen: &seenKeywords)
                }
            }
        }

        // 5. 生成可编辑的起步正则
        let nodeModules = forbiddenTokens.filter { $0.lowercased().hasPrefix("node:") }
        let nonNodeTokens = forbiddenTokens.filter { !$0.lowercased().hasPrefix("node:") }
        var patternParts: [String] = []

        if nodeModules.count >= 2 {
            let suffixes = nodeModules.map { NSRegularExpression.escapedPattern(for: String($0.dropFirst(5))) }
            patternParts.append("node:(?:\(suffixes.joined(separator: "|")))")
        } else if let singleNode = nodeModules.first {
            patternParts.append(NSRegularExpression.escapedPattern(for: singleNode))
        }

        for token in nonNodeTokens {
            if token.hasSuffix("()") && token.count > 2 {
                let stem = String(token.dropLast(2))
                patternParts.append("\(NSRegularExpression.escapedPattern(for: stem))\\(")
            } else {
                patternParts.append(NSRegularExpression.escapedPattern(for: token))
            }
        }

        let candidatePattern: String
        if patternParts.isEmpty {
            candidatePattern = ""
        } else if patternParts.count == 1 {
            candidatePattern = patternParts[0]
        } else {
            candidatePattern = "(?:\(patternParts.joined(separator: "|")))"
        }

        let validatedPattern: String
        if !candidatePattern.isEmpty, (try? NSRegularExpression(pattern: candidatePattern)) != nil {
            validatedPattern = candidatePattern
        } else {
            validatedPattern = ""
        }

        return ExtractedCodeRuleSignals(
            targetFileGlobs: targetGlobsFinal,
            targetPathPrefixes: targetPrefixes,
            forbiddenTokens: forbiddenTokens,
            forbiddenCoreKeywords: coreKeywords,
            suggestedForbidPattern: validatedPattern
        )
    }

    private static func codeRuleFilesOverlap(
        ruleFiles: [String],
        targetPrefixes: [String]
    ) -> Bool {
        guard !targetPrefixes.isEmpty else { return true }
        guard !ruleFiles.isEmpty else { return true }

        for rawRuleGlob in ruleFiles {
            let trimmed = rawRuleGlob.trimmingCharacters(in: .whitespacesAndNewlines)
            if trimmed == "**/*" || trimmed == "*" || trimmed == "**" {
                return true
            }
            let ruleNorm = normalizeGlobPrefix(trimmed).lowercased()
            guard !ruleNorm.isEmpty else { continue }
            for target in targetPrefixes {
                let targetNorm = target.lowercased()
                if ruleNorm == targetNorm {
                    return true
                }
                if trimmed.lowercased().hasSuffix(".\(targetNorm.replacingOccurrences(of: "*.", with: ""))") && targetNorm.hasPrefix("*.") {
                    return true
                }
                if ruleNorm.hasPrefix(targetNorm + "/") || targetNorm.hasPrefix(ruleNorm + "/") {
                    return true
                }
            }
        }
        return false
    }

    static func evaluateCodeRuleCoverage(
        for candidate: MechanicalRuleCandidate,
        item: ContextAssetAuditItem,
        persistedCodeRules: [PersistedCodeRuleSummary]
    ) -> CodeRuleCoverageReport {
        let signals = extractCodeRuleSignals(from: candidate.lineExcerpt)
        let normalizedItemCwd = item.scope == .project
            ? deriveWorkspaceCwd(from: item.path).map(normalizedPath)
            : nil

        var matchedRules: [PersistedCodeRuleSummary] = []
        var seenIds: Set<String> = []

        for rule in persistedCodeRules {
            guard rule.enabled else { continue }
            guard isRuleScopeApplicable(
                scope: rule.scope,
                ruleCwd: rule.cwd,
                normalizedItemCwd: normalizedItemCwd
            ) else {
                continue
            }
            guard codeRuleFilesOverlap(ruleFiles: rule.files, targetPrefixes: signals.targetPathPrefixes) else {
                continue
            }

            var isMatched = false

            if let rawPattern = rule.forbidPattern?.trimmingCharacters(in: .whitespacesAndNewlines),
               !rawPattern.isEmpty,
               let regex = try? NSRegularExpression(pattern: rawPattern) {
                let patternMatchesToken = signals.forbiddenTokens.contains { token in
                    let samples = [token, "import x from '\(token)'"]
                    return samples.contains { sample in
                        let range = NSRange(sample.startIndex..., in: sample)
                        return regex.firstMatch(in: sample, range: range) != nil
                    }
                }
                if patternMatchesToken {
                    isMatched = true
                }
            }

            if !isMatched && !signals.targetPathPrefixes.isEmpty {
                if rule.protectPath {
                    isMatched = true
                } else if !signals.forbiddenCoreKeywords.isEmpty {
                    let ruleHaystack = "\(rule.forbidPattern ?? "") \(rule.reason)".lowercased()
                    if signals.forbiddenCoreKeywords.contains(where: { ruleHaystack.contains($0) }) {
                        isMatched = true
                    }
                }
            }

            if isMatched && seenIds.insert(rule.id).inserted {
                matchedRules.append(rule)
            }
        }

        return CodeRuleCoverageReport(matchedRules: matchedRules)
    }

    static func buildCodeRuleDraft(
        for candidate: MechanicalRuleCandidate,
        item: ContextAssetAuditItem
    ) -> CodeRulePrefillDraft {
        let cleaned = cleanMarkdownExcerpt(candidate.lineExcerpt)
        let signals = extractCodeRuleSignals(from: candidate.lineExcerpt)
        let lower = cleaned.lowercased()
        let isRed = lower.contains("严禁")
            || lower.contains("禁止")
            || lower.contains("不得")
            || lower.contains("绝不")
            || lower.contains("forbid")
            || lower.contains("never")
        let severity = isRed ? "red" : "amber"

        let workspaceCwd: String? = item.scope == .project ? deriveWorkspaceCwd(from: item.path) : nil
        let scope: PolicyRuleScope = (item.scope == .project && workspaceCwd != nil) ? .privateProject : .global
        let docName = item.name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            ? abbreviatedPath(item.path)
            : item.name.trimmingCharacters(in: .whitespacesAndNewlines)
        let reason = String(cleaned.prefix(120))

        return CodeRulePrefillDraft(
            scope: scope,
            cwd: workspaceCwd,
            files: signals.targetFileGlobs,
            forbidPattern: signals.suggestedForbidPattern,
            severity: severity,
            reason: reason.isEmpty ? "来自 \(docName)" : reason,
            sourceLabel: docName
        )
    }

    static func redundantCodeRuleRemovalPrompt(
        for candidate: MechanicalRuleCandidate,
        item: ContextAssetAuditItem,
        matchedRules: [PersistedCodeRuleSummary]
    ) -> String {
        let docPath = abbreviatedPath(item.path)
        let cleanedRule = cleanMarkdownExcerpt(candidate.lineExcerpt)
        let ruleSummary = matchedRules.first.map(codeRuleDisplaySummary) ?? "代码规则"
        return "请删除 \(docPath) 中「\(cleanedRule)」这条冗余描述——该约束已由 Vigil 代码规则（\(ruleSummary)）在编辑后自动检查拦截，无需每轮重复注入上下文。"
    }

    // MARK: - 提交前必检（.deliveryContract）双向覆盖与预填

    struct DeliveryContractTarget: Equatable {
        let label: String
        let sampleCommand: String
        let pattern: String
    }

    struct DeliveryContractCoverageReport: Equatable {
        let targets: [DeliveryContractTarget]
        let coveredTargets: [DeliveryContractTarget]
        let uncoveredTargets: [DeliveryContractTarget]
        let matchedContracts: [PersistedDeliveryContractSummary]
    }

    private static func deliveryContractDisplaySummary(_ contract: PersistedDeliveryContractSummary) -> String {
        let label = contract.label.trimmingCharacters(in: .whitespacesAndNewlines)
        if !label.isEmpty { return label }
        let hint = contract.verifyHint.trimmingCharacters(in: .whitespacesAndNewlines)
        if !hint.isEmpty { return hint }
        return contract.requireVerify.joined(separator: ", ")
    }

    private static func commandRegexPattern(for command: String) -> String {
        let tokens = command
            .split(whereSeparator: { $0.isWhitespace })
            .map { NSRegularExpression.escapedPattern(for: String($0)) }
        return tokens.joined(separator: #"\s+"#)
    }

    static func extractVerifyCommandTargets(from text: String) -> [DeliveryContractTarget] {
        let cleaned = cleanMarkdownExcerpt(text)
        guard !cleaned.isEmpty else { return [] }

        var matches: [(location: Int, target: DeliveryContractTarget)] = []
        var seenLabels: Set<String> = []

        func addTarget(location: Int, label: String, sampleCommand: String, pattern: String) {
            let key = label.lowercased()
            guard !key.isEmpty, seenLabels.insert(key).inserted else { return }
            matches.append((
                location: location,
                target: DeliveryContractTarget(
                    label: label,
                    sampleCommand: sampleCommand,
                    pattern: pattern
                )
            ))
        }

        // 1. 先匹配常见验证命令（按正则匹配并保留出现位置）
        let knownMatchers: [(regex: String, patternBuilder: (String) -> String)] = [
            (#"(?i)\bnpx\s+vitest\s+run\b"#, { _ in #"vitest\s+run"# }),
            (#"(?i)\bnpm\s+run\s+[A-Za-z0-9:_-]+"#, { cmd in commandRegexPattern(for: cmd) }),
            (#"(?i)\bnpm\s+test\b"#, { _ in #"npm\s+test"# }),
            (#"(?i)\bpnpm\s+(?:run\s+[A-Za-z0-9:_-]+|test|typecheck|build|lint)\b"#, { cmd in commandRegexPattern(for: cmd) }),
            (#"(?i)\byarn\s+(?:run\s+[A-Za-z0-9:_-]+|test|typecheck|build|lint)\b"#, { cmd in commandRegexPattern(for: cmd) }),
            (#"(?i)\bbun\s+(?:run\s+[A-Za-z0-9:_-]+|test)\b"#, { cmd in commandRegexPattern(for: cmd) }),
            (#"(?i)\bswift\s+(?:test|build)\b"#, { cmd in commandRegexPattern(for: cmd) }),
            (#"(?i)\bcargo\s+(?:test|check|clippy)\b"#, { cmd in commandRegexPattern(for: cmd) }),
            (#"(?i)\bgo\s+test\b"#, { _ in #"go\s+test"# }),
            (#"(?i)\bmvn\s+(?:test|verify)\b"#, { cmd in commandRegexPattern(for: cmd) }),
            (#"(?i)\./gradlew\s+(?:test|check)\b"#, { cmd in commandRegexPattern(for: cmd) }),
            (#"(?i)\bgradle\s+(?:test|check)\b"#, { cmd in commandRegexPattern(for: cmd) }),
            (#"(?i)\bpytest\b"#, { _ in #"pytest"# }),
        ]

        let nsCleaned = cleaned as NSString
        for (regexPattern, patternBuilder) in knownMatchers {
            for result in regexMatches(pattern: regexPattern, in: cleaned) {
                let rawMatched = nsCleaned.substring(with: result.range)
                let normalizedCmd = rawMatched
                    .replacingOccurrences(of: #"\s+"#, with: " ", options: .regularExpression)
                    .trimmingCharacters(in: .whitespacesAndNewlines)
                addTarget(
                    location: result.range.location,
                    label: normalizedCmd,
                    sampleCommand: normalizedCmd,
                    pattern: patternBuilder(normalizedCmd)
                )
            }
        }

        // 2. 补充提取独立的反引号命令（排除已被已知命令覆盖的）
        let nsRaw = text as NSString
        let backtickCmdPrefixes = ["npm ", "npx ", "pnpm ", "yarn ", "bun ", "swift ", "pytest", "cargo ", "go ", "mvn ", "./gradlew ", "gradle ", "vitest", "jest", "make "]
        for result in regexMatches(pattern: #"`([^`]+)`"#, in: text) {
            guard let inner = firstCaptureGroup(in: result, text: nsRaw) else { continue }
            let cmd = inner
                .replacingOccurrences(of: #"\s+"#, with: " ", options: .regularExpression)
                .trimmingCharacters(in: .whitespacesAndNewlines)
            let cmdLower = cmd.lowercased()
            guard backtickCmdPrefixes.contains(where: { cmdLower.hasPrefix($0) }) else { continue }
            let alreadyCovered = matches.contains { existing in
                let existingLower = existing.target.label.lowercased()
                return cmdLower == existingLower || cmdLower.contains(existingLower) || existingLower.contains(cmdLower)
            }
            if !alreadyCovered {
                addTarget(
                    location: result.range.location,
                    label: cmd,
                    sampleCommand: cmd,
                    pattern: commandRegexPattern(for: cmd)
                )
            }
        }

        return matches
            .sorted { $0.location < $1.location }
            .map(\.target)
    }

    static func evaluateDeliveryContractCoverage(
        for candidate: MechanicalRuleCandidate,
        item: ContextAssetAuditItem,
        persistedContracts: [PersistedDeliveryContractSummary]
    ) -> DeliveryContractCoverageReport {
        let targets = extractVerifyCommandTargets(from: candidate.lineExcerpt)
        guard !targets.isEmpty else {
            return DeliveryContractCoverageReport(
                targets: [],
                coveredTargets: [],
                uncoveredTargets: [],
                matchedContracts: []
            )
        }

        let normalizedItemCwd = item.scope == .project
            ? deriveWorkspaceCwd(from: item.path).map(normalizedPath)
            : nil

        let applicableContracts: [(contract: PersistedDeliveryContractSummary, regexes: [NSRegularExpression], lowerHint: String)] =
            persistedContracts.compactMap { contract in
                guard contract.enabled else { return nil }
                guard isRuleScopeApplicable(
                    scope: contract.scope,
                    ruleCwd: contract.cwd,
                    normalizedItemCwd: normalizedItemCwd
                ) else {
                    return nil
                }
                let compiled = contract.requireVerify.compactMap { rawPattern -> NSRegularExpression? in
                    let trimmed = rawPattern.trimmingCharacters(in: .whitespacesAndNewlines)
                    guard !trimmed.isEmpty else { return nil }
                    return try? NSRegularExpression(pattern: trimmed)
                }
                let lowerHint = contract.verifyHint.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
                guard !compiled.isEmpty || !lowerHint.isEmpty else { return nil }
                return (contract, compiled, lowerHint)
            }

        var coveredTargets: [DeliveryContractTarget] = []
        var uncoveredTargets: [DeliveryContractTarget] = []
        var matchedContracts: [PersistedDeliveryContractSummary] = []
        var seenContractIds: Set<String> = []

        for target in targets {
            var isCovered = false
            let sampleLower = target.sampleCommand.lowercased()
            let sampleRange = NSRange(target.sampleCommand.startIndex..., in: target.sampleCommand)

            for entry in applicableContracts {
                let matchesRegex = entry.regexes.contains { regex in
                    regex.firstMatch(in: target.sampleCommand, range: sampleRange) != nil
                }
                let matchesHint = !entry.lowerHint.isEmpty && entry.lowerHint.contains(sampleLower)
                if matchesRegex || matchesHint {
                    isCovered = true
                    if seenContractIds.insert(entry.contract.id).inserted {
                        matchedContracts.append(entry.contract)
                    }
                }
            }

            if isCovered {
                coveredTargets.append(target)
            } else {
                uncoveredTargets.append(target)
            }
        }

        return DeliveryContractCoverageReport(
            targets: targets,
            coveredTargets: coveredTargets,
            uncoveredTargets: uncoveredTargets,
            matchedContracts: matchedContracts
        )
    }

    static func buildDeliveryContractDraft(
        for candidate: MechanicalRuleCandidate,
        item: ContextAssetAuditItem,
        persistedContracts: [PersistedDeliveryContractSummary] = []
    ) -> DeliveryContractPrefillDraft {
        let cleaned = cleanMarkdownExcerpt(candidate.lineExcerpt)
        let report = evaluateDeliveryContractCoverage(
            for: candidate,
            item: item,
            persistedContracts: persistedContracts
        )
        let effectiveTargets = report.uncoveredTargets.isEmpty ? report.targets : report.uncoveredTargets

        let requireVerify = effectiveTargets.map(\.pattern)
        let verifyHint = effectiveTargets.map(\.sampleCommand).joined(separator: " && ")

        let inferenceSource = (effectiveTargets.isEmpty ? cleaned : verifyHint).lowercased()
        let whenModified: [String]
        if inferenceSource.contains("swift") {
            whenModified = ["macos/Sources/**/*.swift"]
        } else if inferenceSource.contains("vitest")
            || inferenceSource.contains("typecheck")
            || inferenceSource.contains("npm")
            || inferenceSource.contains("pnpm")
            || inferenceSource.contains("yarn")
            || inferenceSource.contains("tsc") {
            whenModified = ["src/**/*.ts"]
        } else if inferenceSource.contains("mvn") || inferenceSource.contains("gradle") {
            whenModified = ["**/*.java"]
        } else if inferenceSource.contains("pytest") {
            whenModified = ["**/*.py"]
        } else if inferenceSource.contains("cargo") {
            whenModified = ["**/*.rs"]
        } else if inferenceSource.contains("go ") {
            whenModified = ["**/*.go"]
        } else {
            whenModified = ["src/**"]
        }

        let label: String
        if effectiveTargets.isEmpty {
            let shortExcerpt = String(cleaned.prefix(36))
            label = shortExcerpt.isEmpty ? "提交前必检" : "提交前必检：\(shortExcerpt)"
        } else {
            label = "提交前必检：\(effectiveTargets.map(\.label).joined(separator: "、"))"
        }

        let workspaceCwd: String? = item.scope == .project ? deriveWorkspaceCwd(from: item.path) : nil
        let scope: PolicyRuleScope = (item.scope == .project && workspaceCwd != nil) ? .privateProject : .global
        let docName = item.name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            ? abbreviatedPath(item.path)
            : item.name.trimmingCharacters(in: .whitespacesAndNewlines)

        return DeliveryContractPrefillDraft(
            scope: scope,
            cwd: workspaceCwd,
            whenModified: whenModified,
            requireVerify: requireVerify,
            label: label,
            verifyHint: verifyHint,
            sourceLabel: docName
        )
    }

    static func redundantDeliveryContractRemovalPrompt(
        for candidate: MechanicalRuleCandidate,
        item: ContextAssetAuditItem,
        matchedContracts: [PersistedDeliveryContractSummary]
    ) -> String {
        let docPath = abbreviatedPath(item.path)
        let cleanedRule = cleanMarkdownExcerpt(candidate.lineExcerpt)
        let contractSummary = matchedContracts.first.map(deliveryContractDisplaySummary) ?? "提交前检查"
        return "请删除 \(docPath) 中「\(cleanedRule)」这条冗余描述——该验证要求已由 Vigil 提交前检查（\(contractSummary)）在交付前自动校验，无需每轮重复注入上下文。"
    }

    static func redundantClauseRemovalPrompt(
        for candidate: MechanicalRuleCandidate,
        item: ContextAssetAuditItem,
        matchedRules: [PersistedCommandGuardSummary]
    ) -> String {
        let docPath = abbreviatedPath(item.path)
        let cleanedRule = cleanMarkdownExcerpt(candidate.lineExcerpt)
        let ruleSummary = matchedRules.first.map(ruleDisplaySummary) ?? "前置拦截规则"
        return "请删除 \(docPath) 中「\(cleanedRule)」这条冗余描述——该约束已由 Vigil 前置拦截规则（\(ruleSummary)）在执行前自动拦截，无需每轮重复注入上下文。"
    }

    static func candidateMigrationPrompt(
        for candidate: MechanicalRuleCandidate,
        item: ContextAssetAuditItem
    ) -> String {
        let docPath = abbreviatedPath(item.path)
        let cleanedRule = cleanMarkdownExcerpt(candidate.lineExcerpt)
        let targetCheck = candidate.suggestedGuardKind == .deliveryContract
            ? "提交前自动化测试或校验脚本（CI / git hook / package script）"
            : "静态代码检查（lint / 类型检查 / 单元测试）"
        return """
        请把 \(docPath) 中的这条规则迁移为 \(targetCheck)：
        规则内容：\(cleanedRule)
        完成后从 \(docPath) 中删去对应文字描述，避免每轮重复注入上下文。
        """
    }

    static func formatKilobytes(_ byteSize: Int) -> String {
        let bytes = max(0, byteSize)
        if bytes == 0 { return "0 KB" }
        let kb = Double(bytes) / 1024.0
        if kb < 0.1 { return "<0.1 KB" }
        return String(format: "%.1f KB", kb)
    }

    static func abbreviatedPath(_ rawPath: String) -> String {
        let trimmed = rawPath.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return "" }
        let home = currentUserHomePath
        if !home.isEmpty && trimmed == home { return "~" }
        if !home.isEmpty && trimmed.hasPrefix(home + "/") {
            return "~/" + String(trimmed.dropFirst(home.count + 1))
        }
        for prefix in ["/Users/", "/home/"] {
            if trimmed.hasPrefix(prefix) {
                let rest = trimmed.dropFirst(prefix.count)
                if let slashIndex = rest.firstIndex(of: "/") {
                    return "~\(rest[slashIndex...])"
                }
                return "~"
            }
        }
        return trimmed
    }

    private static func formatTimestamp(_ rawTs: Double) -> String {
        guard rawTs > 0, rawTs.isFinite else { return "--" }
        let epochMs = rawTs > 1_000_000_000_000 ? Int64(rawTs) : Int64(rawTs * 1000.0)
        return VigilSettingsFormat.shortDateTime(epochMs)
    }

    private static func fallbackItemPrompt(for item: ContextAssetAuditItem) -> String {
        let excerpts = item.mechanicalCandidates
            .prefix(5)
            .map { "- [\($0.suggestedGuardKind.displayLabel)] \(cleanMarkdownExcerpt($0.lineExcerpt))" }
            .joined(separator: "\n")
        return "请将 \(abbreviatedPath(item.path)) 中以下可转为拦截规则的条文迁移至自动化检查后精简文档：\n\(excerpts)"
    }
}

// MARK: - 独立工具栏（隔离悬停与弹窗状态，避免波及主列表重绘）

private struct ContextAblationToolbar: View {
    let counts: [ContextAblationFilter: Int]
    let agentOptions: [ContextAblationView.AgentFilterOption]
    let totalAllCount: Int
    let defaultPageSize: Int
    let reduceMotion: Bool
    var hideCategoryPills: Bool = false

    @Binding var selectedFilter: ContextAblationFilter
    @Binding var selectedAgentFilter: String?
    @Binding var visibleItemLimit: Int

    @State private var hoveredFilter: ContextAblationFilter? = nil
    @State private var isAgentPopoverPresented: Bool = false
    @State private var isAgentTriggerHovered: Bool = false
    @State private var hoveredAgentOptionId: String? = nil

    var body: some View {
        HStack(alignment: .center, spacing: 10) {
            if !hideCategoryPills {
                HStack(spacing: 2) {
                    ForEach(ContextAblationView.visibleFilterOptions) { option in
                        let count = counts[option] ?? 0
                        let isSelected = selectedFilter == option
                        let isHovered = hoveredFilter == option
                        Button {
                            visibleItemLimit = defaultPageSize
                            selectedFilter = option
                        } label: {
                            Text("\(option.title) \(count)")
                                .font(.system(size: 12, weight: isSelected ? .medium : .regular))
                                .monospacedDigit()
                                .foregroundStyle(Color.white.opacity(isSelected ? 0.94 : (isHovered ? 0.84 : 0.62)))
                                .lineLimit(1)
                                .padding(.horizontal, 10)
                                .padding(.vertical, 5)
                                .background(
                                    RoundedRectangle(cornerRadius: 6, style: .continuous)
                                        .fill(Color.white.opacity(isSelected ? 0.11 : (isHovered ? 0.05 : 0.0)))
                                )
                        }
                        .buttonStyle(VigilSubtlePressButtonStyle(reduceMotion: reduceMotion))
                        .fixedSize(horizontal: true, vertical: false)
                        .focusable(false)
                        .focusEffectDisabled()
                        .onHover { hovering in
                            hoveredFilter = hovering ? option : (hoveredFilter == option ? nil : hoveredFilter)
                        }
                    }
                }
                .padding(3)
                .background(
                    RoundedRectangle(cornerRadius: 8, style: .continuous)
                        .fill(Color.white.opacity(0.04))
                        .overlay(
                            RoundedRectangle(cornerRadius: 8, style: .continuous)
                                .stroke(VigilSettingsTheme.groupBorder, lineWidth: 1)
                        )
                )
                .animation(reduceMotion ? nil : VigilSettingsMotion.stateChange, value: selectedFilter)
                .animation(reduceMotion ? nil : VigilSettingsMotion.hover, value: hoveredFilter)
            }

            Spacer(minLength: 0)

            if agentOptions.count > 1 {
                Button {
                    isAgentPopoverPresented.toggle()
                } label: {
                    HStack(spacing: 6) {
                        Image(systemName: "line.3.horizontal.decrease")
                            .font(.system(size: 11, weight: .regular))
                            .foregroundStyle(Color.white.opacity(0.60))
                        Text(selectedAgentTitle)
                            .font(.system(size: 12, weight: .medium))
                            .foregroundStyle(Color.white.opacity(0.88))
                            .lineLimit(1)
                        Image(systemName: "chevron.down")
                            .font(VigilSettingsTypography.captionMedium)
                            .foregroundStyle(Color.white.opacity(0.48))
                            .rotationEffect(.degrees(isAgentPopoverPresented ? 180 : 0))
                            .animation(reduceMotion ? nil : VigilSettingsMotion.hover, value: isAgentPopoverPresented)
                    }
                    .padding(.horizontal, 10)
                    .padding(.vertical, 6)
                    .background(
                        RoundedRectangle(cornerRadius: 8, style: .continuous)
                            .fill(Color.white.opacity(isAgentPopoverPresented ? 0.09 : (isAgentTriggerHovered ? 0.075 : 0.045)))
                            .overlay(
                                RoundedRectangle(cornerRadius: 8, style: .continuous)
                                    .stroke(
                                        (isAgentTriggerHovered || isAgentPopoverPresented)
                                            ? Color.white.opacity(0.16)
                                            : VigilSettingsTheme.groupBorder,
                                        lineWidth: 1
                                    )
                            )
                    )
                }
                .buttonStyle(VigilSubtlePressButtonStyle(reduceMotion: reduceMotion))
                .fixedSize(horizontal: true, vertical: false)
                .focusable(false)
                .focusEffectDisabled()
                .onHover { hovering in
                    isAgentTriggerHovered = hovering
                }
                .animation(reduceMotion ? nil : VigilSettingsMotion.hover, value: isAgentTriggerHovered)
                .animation(reduceMotion ? nil : VigilSettingsMotion.hover, value: isAgentPopoverPresented)
                .popover(isPresented: $isAgentPopoverPresented, arrowEdge: .bottom) {
                    agentFilterPopoverContent
                }
                .onChange(of: isAgentPopoverPresented) { _, presented in
                    if !presented {
                        hoveredAgentOptionId = nil
                    }
                }
            }
        }
        .onDisappear {
            isAgentPopoverPresented = false
            hoveredFilter = nil
            isAgentTriggerHovered = false
            hoveredAgentOptionId = nil
        }
    }

    private var agentFilterPopoverContent: some View {
        let isAllSelected = selectedAgentFilter == nil
        return VStack(alignment: .leading, spacing: 2) {
            agentFilterPopoverRow(
                optionId: "__all__",
                title: "全部 Agent",
                count: totalAllCount,
                isSelected: isAllSelected
            ) {
                visibleItemLimit = defaultPageSize
                selectedAgentFilter = nil
                isAgentPopoverPresented = false
            }

            Rectangle()
                .fill(VigilSettingsTheme.rowDivider)
                .frame(height: 1)
                .padding(.vertical, 4)

            ForEach(agentOptions, id: \.id) { agentOpt in
                agentFilterPopoverRow(
                    optionId: agentOpt.id,
                    title: agentOpt.label,
                    count: agentOpt.count,
                    isSelected: selectedAgentFilter == agentOpt.id
                ) {
                    visibleItemLimit = defaultPageSize
                    selectedAgentFilter = agentOpt.id
                    isAgentPopoverPresented = false
                }
            }
        }
        .frame(minWidth: 186, alignment: .leading)
        .padding(6)
        .presentationBackground(VigilSettingsTheme.popoverBackground)
    }

    private func agentFilterPopoverRow(
        optionId: String,
        title: String,
        count: Int,
        isSelected: Bool,
        action: @escaping () -> Void
    ) -> some View {
        let isHovered = hoveredAgentOptionId == optionId
        return Button(action: action) {
            HStack(spacing: 8) {
                Text(title)
                    .font(.system(size: 12, weight: isSelected ? .medium : .regular))
                    .foregroundStyle(Color.white.opacity(isSelected ? 0.94 : (isHovered ? 0.88 : 0.78)))
                    .lineLimit(1)

                Spacer(minLength: 8)

                if isSelected {
                    Image(systemName: "checkmark")
                        .font(VigilSettingsTypography.captionStrong)
                        .foregroundStyle(PulsePalette.sky)
                }

                Text("\(count)")
                    .font(.system(size: 11, weight: .regular))
                    .monospacedDigit()
                    .foregroundStyle(Color.white.opacity(0.48))
            }
            .padding(.horizontal, 8)
            .padding(.vertical, 5)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(
                RoundedRectangle(cornerRadius: 6, style: .continuous)
                    .fill(Color.white.opacity(isSelected ? 0.08 : (isHovered ? 0.05 : 0.0)))
            )
            .contentShape(Rectangle())
        }
        .buttonStyle(VigilSubtlePressButtonStyle(reduceMotion: reduceMotion))
        .focusable(false)
        .focusEffectDisabled()
        .onHover { hovering in
            hoveredAgentOptionId = hovering ? optionId : (hoveredAgentOptionId == optionId ? nil : hoveredAgentOptionId)
        }
        .animation(reduceMotion ? nil : VigilSettingsMotion.hover, value: hoveredAgentOptionId)
    }

    private var selectedAgentTitle: String {
        guard let selectedAgentFilter,
              let match = agentOptions.first(where: { $0.id == selectedAgentFilter }) else {
            return "全部 Agent"
        }
        return match.label
    }
}
