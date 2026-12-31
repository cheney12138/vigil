import AppKit
import SwiftUI

// ============================================================================
// ProjectRetrospectiveView — 设置大窗口「项目深度复盘」工作台
//
// 渲染与设计红线：
// 1. 全文件严禁 `.blur(...)`、`.compositingGroup()`、`.transition(.move(edge: .top))` 或 `matchedGeometryEffect`；
// 2. 容器与可展开卡片列表一律使用 `VStack`，严禁嵌套 `LazyVStack`；
// 3. 所有按钮与交互控件加 `.buttonStyle(.plain)` 及 `.focusable(false).focusEffectDisabled()`；
// 4. 所有动效响应 `@Environment(\.accessibilityReduceMotion)`；
// 5. 面向用户文案 100% 大白话中文，严禁出现内部层级缩写与技术术语。
// ============================================================================

enum ProjectRetrospectiveViewHelper {
    static let orderedCategories: [RetrospectiveItemCategory] = [
        .troubleshootingPlaybook,
        .engineeringRedline,
        .executableSkill,
        .hardGuard,
    ]

    static func categoryLabel(for category: RetrospectiveItemCategory) -> String {
        switch category {
        case .troubleshootingPlaybook:
            return "常见问题"
        case .engineeringRedline:
            return "项目规范"
        case .executableSkill:
            return "工作流 Skill"
        case .hardGuard:
            return "命令拦截"
        }
    }

    static func categoryTint(for category: RetrospectiveItemCategory) -> Color {
        switch category {
        case .troubleshootingPlaybook:
            return PulsePalette.amber
        case .engineeringRedline:
            return PulsePalette.emerald
        case .executableSkill:
            return PulsePalette.sky
        case .hardGuard:
            return PulsePalette.coral
        }
    }

    static func statusLabel(for status: RetrospectiveItemStatus) -> String {
        switch status {
        case .pending:
            return "待审"
        case .adopted:
            return "已启用"
        case .dismissed:
            return "已忽略"
        }
    }

    static func availableCategories(in items: [RetrospectiveDeliverableItem]) -> [(category: RetrospectiveItemCategory, count: Int)] {
        orderedCategories.compactMap { category in
            let count = items.filter { $0.category == category }.count
            guard count > 0 else { return nil }
            return (category: category, count: count)
        }
    }

    static func sortedDeliverables(
        _ items: [RetrospectiveDeliverableItem],
        filter: RetrospectiveItemCategory? = nil,
        showHandled: Bool = true
    ) -> [RetrospectiveDeliverableItem] {
        let filtered = items.enumerated().filter { _, item in
            if !showHandled && item.status != .pending {
                return false
            }
            if let filter, item.category != filter {
                return false
            }
            return true
        }

        return filtered.sorted { lhs, rhs in
            let leftRank = statusSortRank(lhs.element.status)
            let rightRank = statusSortRank(rhs.element.status)
            if leftRank != rightRank {
                return leftRank < rightRank
            }
            return lhs.offset < rhs.offset
        }
        .map(\.element)
    }

    enum ProjectPickerScope: String, CaseIterable, Identifiable, Hashable {
        case all
        case pendingOnly
        case withReport

        var id: String { rawValue }

        var title: String {
            switch self {
            case .all:
                return "全部"
            case .pendingOnly:
                return "有待审"
            case .withReport:
                return "已复盘"
            }
        }
    }

    static func filterProjects(
        _ projects: [RetrospectiveProjectSummary],
        query: String,
        scope: ProjectPickerScope
    ) -> [RetrospectiveProjectSummary] {
        let trimmedQuery = query.trimmingCharacters(in: .whitespacesAndNewlines)

        return projects.filter { project in
            switch scope {
            case .all:
                break
            case .pendingOnly:
                guard project.pendingItemCount > 0 else { return false }
            case .withReport:
                guard project.lastRetrospectiveAt != nil else { return false }
            }

            if trimmedQuery.isEmpty {
                return true
            }

            return project.projectName.localizedCaseInsensitiveContains(trimmedQuery)
                || (project.projectCwd?.localizedCaseInsensitiveContains(trimmedQuery) ?? false)
                || project.projectKey.localizedCaseInsensitiveContains(trimmedQuery)
        }
    }

    static func formatProjectMetrics(_ project: RetrospectiveProjectSummary) -> String {
        "\(project.sessionCount) 次会话 · \(project.debugEpisodeCount) 条排错记录 · \(project.correctionCount) 次手动纠正"
    }

    static func shortFileLabel(_ path: String) -> String {
        let trimmed = path.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return "" }
        let parts = trimmed.split(separator: "/").map(String.init).filter { !$0.isEmpty }
        if parts.count <= 2 {
            return parts.joined(separator: "/")
        }
        return parts.suffix(2).joined(separator: "/")
    }

    static func displayPath(_ rawPath: String?) -> String {
        let trimmed = rawPath?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        guard !trimmed.isEmpty else { return "" }
        for prefix in ["/Users/", "/home/"] {
            if trimmed.hasPrefix(prefix) {
                let rest = trimmed.dropFirst(prefix.count)
                if let slashIndex = rest.firstIndex(of: "/") {
                    let suffix = rest[slashIndex...]
                    return "~\(suffix)"
                }
                return "~"
            }
        }
        return trimmed
    }

    static func formatReportTimestamp(_ timestamp: Double) -> String {
        guard timestamp > 0 else { return "刚刚" }
        let epochMs = timestamp > 10_000_000_000 ? Int64(timestamp) : Int64(timestamp * 1000.0)
        return VigilSettingsFormat.shortDateTime(epochMs)
    }

    static func formatReportUsage(_ usage: RetrospectiveUsageSummary?) -> String? {
        guard let usage, usage.totalTokens > 0 else { return nil }
        let total = formatCompactTokenCount(usage.totalTokens)
        let input = formatCompactTokenCount(max(0, usage.promptTokens))
        let output = formatCompactTokenCount(max(0, usage.completionTokens))
        return "本次消耗 \(total) Token（输入 \(input) · 输出 \(output)）"
    }

    private static func formatCompactTokenCount(_ count: Int) -> String {
        VigilSettingsFormat.tokens(max(0, count)).replacingOccurrences(of: " tok", with: "")
    }

    static func guardActionLabel(for rawAction: String?) -> String {
        switch (rawAction ?? "").trimmingCharacters(in: .whitespacesAndNewlines).lowercased() {
        case "deny":
            return "直接拦截"
        case "confirm":
            return "二次确认"
        default:
            return "执行前拦截"
        }
    }

    static func fileNudgeHint(for item: RetrospectiveDeliverableItem) -> (text: String, collapsedText: String, icon: String, isAdopted: Bool)? {
        guard item.category == .troubleshootingPlaybook || item.category == .engineeringRedline else {
            return nil
        }
        let count = item.affectedFiles.count
        guard count > 0 else {
            return nil
        }
        switch item.status {
        case .adopted:
            let message = "已生效 · AI 读写这 \(count) 个文件时自动附带提示"
            return (message, message, "bell.badge.fill", true)
        case .pending:
            return (
                "按需触发：启用后，仅在 AI 读写这 \(count) 个文件时自动附带提示（不占全局上下文）",
                "按需触发 · 读写这 \(count) 个文件时自动提醒",
                "bolt.badge.clock.fill",
                false
            )
        case .dismissed:
            return nil
        }
    }

    private static func statusSortRank(_ status: RetrospectiveItemStatus) -> Int {
        switch status {
        case .pending:
            return 0
        case .adopted:
            return 1
        case .dismissed:
            return 2
        }
    }
}

struct ProjectRetrospectiveView: View {
    let store: PulseStore
    var autoCaptureCount: Int = 0
    var onOpenAutoCapture: (() -> Void)? = nil
    var onOpenModelSettings: (() -> Void)? = nil
    var onOpenActiveRules: (() -> Void)? = nil
    var onOpenAiUsageAudit: (() -> Void)? = nil

    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.vigilSettingsNavigation) private var settingsNavigation
    @State private var selectedCategory: RetrospectiveItemCategory? = nil
    @State private var showHandledItems: Bool = false
    @State private var expandedItemIds: Set<String> = []
    @State private var expandedEvidenceItemIds: Set<String> = []
    @State private var showHotspotFiles: Bool = false
    @State private var didCopyReportId: String? = nil
    @State private var copyFeedbackTask: Task<Void, Never>? = nil
    @State private var isProjectPickerPresented: Bool = false
    @State private var projectSearchQuery: String = ""
    @State private var projectPickerScope: ProjectRetrospectiveViewHelper.ProjectPickerScope = .all
    @State private var hoveredPickerScope: ProjectRetrospectiveViewHelper.ProjectPickerScope? = nil
    @State private var hoveredProjectKey: String? = nil
    @State private var isProjectTriggerHovered: Bool = false
    @State private var isPendingShortcutHovered: Bool = false
    @State private var projectListContentHeight: CGFloat = 0

    private var expandAnimation: Animation? {
        reduceMotion ? nil : VigilSettingsMotion.hover
    }

    private var snapshot: ProjectRetrospectiveSnapshot {
        store.projectRetrospective ?? ProjectRetrospectiveSnapshot()
    }

    private var projects: [RetrospectiveProjectSummary] {
        snapshot.projects
    }

    private var selectedProject: RetrospectiveProjectSummary? {
        store.selectedRetrospectiveProject
    }

    private var selectedReport: ProjectRetrospectiveReport? {
        store.selectedRetrospectiveReport
    }

    private var isLlmEnabled: Bool {
        guard store.llmConfig?.enabled == true else { return false }
        return store.llmConfig?.activeAssetReview != nil
            || store.llmConfig?.activeDiagnosis != nil
            || store.distillIdleBudgetStatus?.hasLlmConfigured == true
    }

    private var activeModelDisplayName: String {
        let active = store.llmConfig?.activeAssetReview ?? store.llmConfig?.activeDiagnosis
        let model = active?.model.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        if !model.isEmpty { return model }
        let provider = active?.providerName.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        if !provider.isEmpty { return provider }
        let lastRun = store.distillIdleBudgetStatus?.lastRunModel?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        if !lastRun.isEmpty { return lastRun }
        return "已启用模型"
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            headerSection

            if projects.isEmpty {
                emptyProjectsCard
            } else if let project = selectedProject ?? projects.first {
                projectActionCard(for: project)

                if !project.hotspotFiles.isEmpty {
                    hotspotFilesSection(for: project)
                }
            }

            if let report = selectedReport {
                reportSection(for: report)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .onChange(of: selectedProject?.projectKey) { _, _ in
            selectedCategory = nil
            expandedItemIds.removeAll()
            expandedEvidenceItemIds.removeAll()
            showHotspotFiles = false
        }
        .onChange(of: selectedReport?.reportId) { _, _ in
            if let report = selectedReport,
               let filter = selectedCategory,
               !report.items.contains(where: { $0.category == filter }) {
                selectedCategory = nil
            }
        }
        .onDisappear {
            isProjectPickerPresented = false
            isProjectTriggerHovered = false
            isPendingShortcutHovered = false
            hoveredPickerScope = nil
            hoveredProjectKey = nil
            copyFeedbackTask?.cancel()
            copyFeedbackTask = nil
        }
    }

    // MARK: - 1. 顶部标题区

    private var headerSection: some View {
        HStack(alignment: .center, spacing: 12) {
            Text("项目复盘")
                .font(VigilSettingsTypography.cardTitle)
                .foregroundStyle(VigilSettingsTheme.cardTitle)
                .frame(maxWidth: .infinity, alignment: .leading)

            HStack(spacing: 8) {
                if let onOpenAutoCapture {
                    RetrospectiveAutoCaptureLinkButton(
                        count: autoCaptureCount,
                        unreadCount: store.unreadDistillCandidateCount,
                        reduceMotion: reduceMotion,
                        action: onOpenAutoCapture
                    )
                }

                VigilActionButton(
                    title: store.isRefreshingRetrospectiveProjects ? "刷新中…" : "刷新项目",
                    icon: store.isRefreshingRetrospectiveProjects ? "hourglass" : "arrow.clockwise",
                    tone: .neutral,
                    compact: true
                ) {
                    store.refreshProjectRetrospective()
                }
                .disabled(store.isRefreshingRetrospectiveProjects)
                .opacity(store.isRefreshingRetrospectiveProjects ? 0.72 : 1.0)
                .help("仅刷新本地项目与排错统计，不消耗模型额度")
            }
            .fixedSize(horizontal: true, vertical: false)
        }
        .padding(.top, 16)
    }

    // MARK: - 2. 项目选择器与空态

    private var emptyProjectsCard: some View {
        HStack(spacing: 10) {
            Image(systemName: "folder.badge.questionmark")
                .font(VigilSettingsTypography.rowTitle)
                .foregroundStyle(VigilSettingsTheme.metaText)

            Text("暂无可复盘仓库，使用 Agent 积累会话后自动展示")
                .font(VigilSettingsTypography.caption)
                .foregroundStyle(VigilSettingsTheme.rowDescription)
                .fixedSize(horizontal: false, vertical: true)
        }
        .padding(.horizontal, 16)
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
    }

    private func projectPickerTriggerButton(for project: RetrospectiveProjectSummary) -> some View {
        let isRunning = store.activeRunningRetrospectiveProjectKey == project.projectKey
        let displayName = project.projectName.isEmpty ? "未命名项目" : project.projectName
        let maskedPath = ProjectRetrospectiveViewHelper.displayPath(project.projectCwd)
        let hasReport = selectedReport != nil

        return Button {
            isProjectPickerPresented.toggle()
        } label: {
            HStack(spacing: 8) {
                Image(systemName: "folder")
                    .font(.system(size: 13, weight: .medium))
                    .foregroundStyle(VigilSettingsTheme.metaText)

                Text(displayName)
                    .font(.system(size: 13, weight: .semibold))
                    .foregroundStyle(Color.white.opacity(0.94))
                    .lineLimit(1)

                if isRunning {
                    HStack(spacing: 4) {
                        ProgressView()
                            .controlSize(.mini)
                        Text("分析中…")
                            .font(VigilSettingsTypography.captionStrong)
                            .foregroundStyle(PulsePalette.emerald)
                            .lineLimit(1)
                    }
                    .padding(.horizontal, 6)
                    .padding(.vertical, 2)
                    .background(
                        Capsule(style: .continuous)
                            .fill(PulsePalette.emerald.opacity(0.14))
                    )
                } else if project.pendingItemCount > 0 {
                    Text("待审 \(project.pendingItemCount)")
                        .font(VigilSettingsTypography.captionStrong)
                        .monospacedDigit()
                        .foregroundStyle(PulsePalette.emerald)
                        .lineLimit(1)
                        .padding(.horizontal, 6)
                        .padding(.vertical, 2)
                        .background(
                            Capsule(style: .continuous)
                                .fill(PulsePalette.emerald.opacity(0.14))
                        )
                }

                if project.hasNewActivitySinceLastRun && hasReport {
                    VigilSoftTag(
                        title: "有新动态",
                        tint: PulsePalette.sky,
                        fillOpacity: 0.14
                    )
                }

                if projects.count > 1 {
                    Text("(\(projects.count))")
                        .font(VigilSettingsTypography.caption)
                        .monospacedDigit()
                        .foregroundStyle(VigilSettingsTheme.metaText)
                        .lineLimit(1)
                }

                Image(systemName: "chevron.down")
                    .font(VigilSettingsTypography.captionMedium)
                    .foregroundStyle(Color.white.opacity(0.48))
                    .rotationEffect(.degrees(isProjectPickerPresented ? 180 : 0))
                    .animation(reduceMotion ? nil : VigilSettingsMotion.hover, value: isProjectPickerPresented)
            }
            .padding(.horizontal, 10)
            .frame(height: 32)
            .background(
                RoundedRectangle(cornerRadius: VigilSettingsRadius.control, style: .continuous)
                    .fill(
                        Color.white.opacity(
                            isProjectPickerPresented ? 0.09 : (isProjectTriggerHovered ? 0.06 : 0.035)
                        )
                    )
                    .overlay(
                        RoundedRectangle(cornerRadius: VigilSettingsRadius.control, style: .continuous)
                            .stroke(
                                (isProjectTriggerHovered || isProjectPickerPresented)
                                    ? Color.white.opacity(0.20)
                                    : VigilSettingsTheme.groupBorder,
                                lineWidth: 1
                            )
                    )
            )
            .contentShape(RoundedRectangle(cornerRadius: VigilSettingsRadius.control, style: .continuous))
        }
        .buttonStyle(VigilSubtlePressButtonStyle(reduceMotion: reduceMotion))
        .focusable(false)
        .focusEffectDisabled()
        .help(maskedPath.isEmpty ? "点击切换项目" : "\(maskedPath)（点击切换项目）")
        .onHover { hovering in
            isProjectTriggerHovered = hovering
        }
        .animation(reduceMotion ? nil : VigilSettingsMotion.hover, value: isProjectTriggerHovered)
        .animation(reduceMotion ? nil : VigilSettingsMotion.hover, value: isProjectPickerPresented)
        .onChange(of: isProjectPickerPresented) { _, presented in
            if !presented {
                hoveredPickerScope = nil
                hoveredProjectKey = nil
            }
        }
        .popover(
            isPresented: $isProjectPickerPresented,
            attachmentAnchor: .rect(.bounds),
            arrowEdge: .bottom
        ) {
            projectPickerPopoverContent
                .presentationBackground(VigilSettingsTheme.popoverBackground)
        }
    }

    private func pendingProjectsShortcutButton(count: Int) -> some View {
        Button {
            projectPickerScope = .pendingOnly
            isProjectPickerPresented = true
        } label: {
            Text("待审项目 (\(count))")
                .font(VigilSettingsTypography.captionStrong)
                .monospacedDigit()
                .foregroundStyle(PulsePalette.emerald)
                .lineLimit(1)
                .padding(.horizontal, 10)
                .frame(height: 32)
                .background(
                    RoundedRectangle(cornerRadius: VigilSettingsRadius.control, style: .continuous)
                        .fill(PulsePalette.emerald.opacity(isPendingShortcutHovered ? 0.16 : 0.10))
                        .overlay(
                            RoundedRectangle(cornerRadius: VigilSettingsRadius.control, style: .continuous)
                                .stroke(
                                    PulsePalette.emerald.opacity(isPendingShortcutHovered ? 0.40 : 0.26),
                                    lineWidth: 1
                                )
                        )
                )
                .contentShape(RoundedRectangle(cornerRadius: VigilSettingsRadius.control, style: .continuous))
        }
        .buttonStyle(VigilSubtlePressButtonStyle(reduceMotion: reduceMotion))
        .fixedSize(horizontal: true, vertical: false)
        .focusable(false)
        .focusEffectDisabled()
        .onHover { hovering in
            isPendingShortcutHovered = hovering
        }
        .animation(reduceMotion ? nil : VigilSettingsMotion.hover, value: isPendingShortcutHovered)
        .help("直达有待审项目的筛选列表")
    }

    private var projectPickerPopoverContent: some View {
        let filteredProjects = ProjectRetrospectiveViewHelper.filterProjects(
            projects,
            query: projectSearchQuery,
            scope: projectPickerScope
        )
        let pendingCount = projects.filter { $0.pendingItemCount > 0 }.count
        let reportCount = projects.filter { $0.lastRetrospectiveAt != nil }.count
        let maxListViewportHeight: CGFloat = 264
        let resolvedListHeight: CGFloat = {
            if projectListContentHeight > 0 {
                return min(projectListContentHeight, maxListViewportHeight)
            }
            return min(CGFloat(max(filteredProjects.count, 1)) * 48 + 12, maxListViewportHeight)
        }()
        let isFiltered = !projectSearchQuery.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            || projectPickerScope != .all
        let isScrollable = filteredProjects.count > 5

        return VStack(alignment: .leading, spacing: 0) {
            VStack(alignment: .leading, spacing: 8) {
                HStack(spacing: 6) {
                    Image(systemName: "magnifyingglass")
                        .font(VigilSettingsTypography.caption)
                        .foregroundStyle(VigilSettingsTheme.metaText)

                    TextField("搜索项目名或路径", text: $projectSearchQuery)
                        .textFieldStyle(.plain)
                        .font(VigilSettingsTypography.body)
                        .foregroundStyle(VigilSettingsTheme.rowTitle)

                    if !projectSearchQuery.isEmpty {
                        Button {
                            projectSearchQuery = ""
                        } label: {
                            Image(systemName: "xmark.circle.fill")
                                .font(VigilSettingsTypography.caption)
                                .foregroundStyle(VigilSettingsTheme.metaText)
                        }
                        .buttonStyle(.plain)
                        .focusable(false)
                        .focusEffectDisabled()
                        .help("清空搜索")
                    }
                }
                .padding(.horizontal, 10)
                .padding(.vertical, 7)
                .background(
                    RoundedRectangle(cornerRadius: VigilSettingsRadius.control, style: .continuous)
                        .fill(Color.black.opacity(0.28))
                        .overlay(
                            RoundedRectangle(cornerRadius: VigilSettingsRadius.control, style: .continuous)
                                .stroke(Color.white.opacity(0.11), lineWidth: 1)
                        )
                )

                HStack(spacing: 3) {
                    ForEach(ProjectRetrospectiveViewHelper.ProjectPickerScope.allCases) { scope in
                        let count: Int = {
                            switch scope {
                            case .all:
                                return projects.count
                            case .pendingOnly:
                                return pendingCount
                            case .withReport:
                                return reportCount
                            }
                        }()
                        RetrospectiveProjectPickerScopeButton(
                            title: "\(scope.title) (\(count))",
                            isSelected: projectPickerScope == scope,
                            isHovered: hoveredPickerScope == scope,
                            reduceMotion: reduceMotion,
                            onHoverChanged: { hovering in
                                hoveredPickerScope = hovering ? scope : (hoveredPickerScope == scope ? nil : hoveredPickerScope)
                            }
                        ) {
                            projectPickerScope = scope
                        }
                    }
                }
                .padding(3)
                .background(
                    RoundedRectangle(cornerRadius: VigilSettingsRadius.control, style: .continuous)
                        .fill(Color.black.opacity(0.24))
                        .overlay(
                            RoundedRectangle(cornerRadius: VigilSettingsRadius.control, style: .continuous)
                                .stroke(Color.white.opacity(0.07), lineWidth: 1)
                        )
                )
                .animation(reduceMotion ? nil : VigilSettingsMotion.stateChange, value: projectPickerScope)
                .animation(reduceMotion ? nil : VigilSettingsMotion.hover, value: hoveredPickerScope)
            }
            .padding(.horizontal, 12)
            .padding(.top, 12)
            .padding(.bottom, 10)

            Rectangle()
                .fill(Color.white.opacity(0.08))
                .frame(height: 1)

            if filteredProjects.isEmpty {
                VStack(spacing: 8) {
                    Text("未找到匹配的项目")
                        .font(VigilSettingsTypography.body)
                        .foregroundStyle(VigilSettingsTheme.rowDescription)

                    Button {
                        projectSearchQuery = ""
                        projectPickerScope = .all
                    } label: {
                        Text("清空筛选")
                            .font(VigilSettingsTypography.captionStrong)
                            .foregroundStyle(VigilSettingsTheme.rowTitle)
                            .padding(.horizontal, 10)
                            .padding(.vertical, 5)
                            .background(
                                RoundedRectangle(cornerRadius: VigilSettingsRadius.inset, style: .continuous)
                                    .fill(Color.white.opacity(0.08))
                                    .overlay(
                                        RoundedRectangle(cornerRadius: VigilSettingsRadius.inset, style: .continuous)
                                            .stroke(Color.white.opacity(0.14), lineWidth: 1)
                                    )
                            )
                    }
                    .buttonStyle(.plain)
                    .focusable(false)
                    .focusEffectDisabled()
                }
                .frame(maxWidth: .infinity)
                .padding(.vertical, 26)
            } else {
                ScrollView(.vertical, showsIndicators: true) {
                    VStack(alignment: .leading, spacing: 2) {
                        ForEach(filteredProjects) { project in
                            let isSelected = selectedProject?.projectKey == project.projectKey
                            let isRunning = store.activeRunningRetrospectiveProjectKey == project.projectKey

                            RetrospectiveProjectPickerRow(
                                project: project,
                                isSelected: isSelected,
                                isRunning: isRunning,
                                isHovered: hoveredProjectKey == project.projectKey,
                                reduceMotion: reduceMotion,
                                onHoverChanged: { hovering in
                                    hoveredProjectKey = hovering
                                        ? project.projectKey
                                        : (hoveredProjectKey == project.projectKey ? nil : hoveredProjectKey)
                                }
                            ) {
                                store.selectRetrospectiveProject(project.projectKey)
                                projectSearchQuery = ""
                                isProjectPickerPresented = false
                            }
                        }
                    }
                    .padding(.horizontal, 6)
                    .padding(.vertical, 6)
                    .animation(reduceMotion ? nil : VigilSettingsMotion.hover, value: hoveredProjectKey)
                    .background(
                        GeometryReader { proxy in
                            Color.clear.preference(
                                key: RetrospectiveProjectPickerListHeightKey.self,
                                value: proxy.size.height
                            )
                        }
                    )
                }
                .frame(height: resolvedListHeight)
                .frame(maxHeight: maxListViewportHeight)
                .onPreferenceChange(RetrospectiveProjectPickerListHeightKey.self) { height in
                    guard height > 0, abs(height - projectListContentHeight) >= 0.5 else { return }
                    projectListContentHeight = height
                }
            }

            if !projects.isEmpty {
                Rectangle()
                    .fill(Color.white.opacity(0.08))
                    .frame(height: 1)

                HStack(spacing: 8) {
                    Text(
                        isFiltered
                            ? "筛选出 \(filteredProjects.count) / \(projects.count) 个项目"
                            : "共 \(projects.count) 个项目"
                    )
                    .font(VigilSettingsTypography.caption)
                    .monospacedDigit()
                    .foregroundStyle(VigilSettingsTheme.metaText)

                    Spacer(minLength: 0)

                    if isScrollable {
                        Text("上下滚动查看更多")
                            .font(VigilSettingsTypography.caption)
                            .foregroundStyle(Color.white.opacity(0.42))
                    }
                }
                .padding(.horizontal, 12)
                .padding(.vertical, 8)
                .background(Color.black.opacity(0.16))
            }
        }
        .frame(width: 348)
    }

    // MARK: - 3. 当前项目统一控制卡片

    private func projectActionCard(for project: RetrospectiveProjectSummary) -> some View {
        let runningKey = store.activeRunningRetrospectiveProjectKey
        let isRunning = runningKey == project.projectKey
        let isAnotherProjectRunning = runningKey != nil && !isRunning
        let isCopied = selectedReport.map { didCopyReportId == $0.reportId } ?? false
        let pendingProjectsCount = projects.filter { $0.pendingItemCount > 0 }.count

        return VStack(alignment: .leading, spacing: 10) {
            HStack(alignment: .center, spacing: 10) {
                VStack(alignment: .leading, spacing: 6) {
                    HStack(spacing: 8) {
                        projectPickerTriggerButton(for: project)

                        if pendingProjectsCount > 0 && projects.count > 1 {
                            pendingProjectsShortcutButton(count: pendingProjectsCount)
                        }
                    }

                    HStack(spacing: 8) {
                        Text(ProjectRetrospectiveViewHelper.formatProjectMetrics(project))
                            .font(VigilSettingsTypography.caption)
                            .monospacedDigit()
                            .foregroundStyle(VigilSettingsTheme.bodyEmphasis)

                        Text("·")
                            .font(VigilSettingsTypography.caption)
                            .foregroundStyle(VigilSettingsTheme.metaText)

                        Text(isLlmEnabled ? "模型：\(activeModelDisplayName)" : "未配置外部模型")
                            .font(VigilSettingsTypography.caption)
                            .foregroundStyle(VigilSettingsTheme.metaText)
                            .lineLimit(1)
                            .truncationMode(.tail)
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)

                HStack(spacing: 8) {
                    if isRunning {
                        HStack(spacing: 6) {
                            ProgressView()
                                .controlSize(.small)
                            Text("正在生成复盘…")
                                .font(VigilSettingsTypography.captionMedium)
                                .foregroundStyle(PulsePalette.emerald)
                                .lineLimit(1)
                        }
                        .padding(.horizontal, 12)
                        .padding(.vertical, 8)
                        .background(
                            RoundedRectangle(cornerRadius: VigilSettingsRadius.control, style: .continuous)
                                .fill(PulsePalette.emerald.opacity(0.10))
                        )
                    } else if isAnotherProjectRunning, let runningKey {
                        HStack(spacing: 6) {
                            ProgressView()
                                .controlSize(.small)
                            Text("正在复盘 \(runningKey)…")
                                .font(VigilSettingsTypography.captionMedium)
                                .foregroundStyle(VigilSettingsTheme.metaText)
                                .lineLimit(1)
                        }
                        .padding(.horizontal, 12)
                        .padding(.vertical, 8)
                        .background(
                            RoundedRectangle(cornerRadius: VigilSettingsRadius.control, style: .continuous)
                                .fill(VigilSettingsTheme.insetSurface)
                        )
                    } else if !isLlmEnabled {
                        VigilActionButton(
                            title: "去配置模型",
                            icon: "slider.horizontal.3",
                            tone: .accent
                        ) {
                            if let onOpenModelSettings {
                                onOpenModelSettings()
                            } else {
                                store.requestOpenSettings(tab: .toolsAndRuntime, dataSourcesSubtab: .models)
                            }
                        }
                    } else if let report = selectedReport {
                        VigilActionButton(
                            title: isCopied ? "已复制" : "复制报告",
                            icon: isCopied ? "checkmark" : "doc.on.doc",
                            tone: isCopied ? .emerald : .neutral
                        ) {
                            copyMarkdownReport(report)
                        }

                        VigilActionButton(
                            title: "重新复盘",
                            icon: "arrow.clockwise",
                            tone: .neutral
                        ) {
                            store.runProjectRetrospective(projectKey: project.projectKey, force: true)
                        }
                        .help("按需调用 \(activeModelDisplayName) 重新生成复盘")
                    } else {
                        VigilActionButton(
                            title: "开始复盘",
                            icon: "doc.text.magnifyingglass",
                            tone: .primary
                        ) {
                            store.runProjectRetrospective(projectKey: project.projectKey, force: false)
                        }
                        .help("按需调用 \(activeModelDisplayName) 为当前项目生成复盘")
                    }
                }
                .fixedSize(horizontal: true, vertical: false)
            }

            if let notice = store.retrospectiveNotice {
                retrospectiveNoticeBanner(notice)
            } else if let lastError = snapshot.lastError?.trimmingCharacters(in: .whitespacesAndNewlines),
                      !lastError.isEmpty {
                retrospectiveErrorBanner(lastError)
            }
        }
        .padding(.horizontal, 16)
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
    }

    private func hotspotFilesSection(for project: RetrospectiveProjectSummary) -> some View {
        VigilCollapsibleSection(
            "高频返工文件",
            summary: "\(project.hotspotFiles.count) 个文件",
            topPadding: 0,
            isExpanded: $showHotspotFiles
        ) {
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 6) {
                    ForEach(Array(project.hotspotFiles.prefix(8)), id: \.self) { filePath in
                        Text(ProjectRetrospectiveViewHelper.shortFileLabel(filePath))
                            .font(VigilSettingsTypography.code)
                            .foregroundStyle(VigilSettingsTheme.rowTitleMuted)
                            .lineLimit(1)
                            .truncationMode(.middle)
                            .fixedSize(horizontal: true, vertical: false)
                            .padding(.horizontal, 8)
                            .padding(.vertical, 4)
                            .frame(height: 24)
                            .background(
                                RoundedRectangle(cornerRadius: VigilSettingsRadius.inset, style: .continuous)
                                    .fill(VigilSettingsTheme.insetSurface)
                            )
                            .help(filePath)
                    }
                }
                .padding(.horizontal, 16)
                .padding(.vertical, 10)
            }
        }
    }

    private func retrospectiveNoticeBanner(_ notice: ProjectRetrospectiveNotice) -> some View {
        let tint = notice.isError ? PulsePalette.coral : PulsePalette.emerald
        let iconName = notice.isError ? "exclamationmark.triangle.fill" : "checkmark.circle.fill"

        return HStack(alignment: .center, spacing: 8) {
            Image(systemName: iconName)
                .font(VigilSettingsTypography.control)
                .foregroundStyle(tint)

            Text(notice.message)
                .font(VigilSettingsTypography.captionMedium)
                .foregroundStyle(VigilSettingsTheme.rowTitle)
                .fixedSize(horizontal: false, vertical: true)
                .frame(maxWidth: .infinity, alignment: .leading)

            if notice.showJumpToActiveRules {
                VigilActionButton(
                    title: "查看已启用",
                    tone: .emerald,
                    compact: true
                ) {
                    store.dismissRetrospectiveNotice()
                    onOpenActiveRules?()
                }
            }

            Button {
                store.dismissRetrospectiveNotice()
            } label: {
                Image(systemName: "xmark")
                    .font(VigilSettingsTypography.captionStrong)
                    .foregroundStyle(VigilSettingsTheme.metaText)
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
                .fill(tint.opacity(0.08))
        )
    }

    private func retrospectiveErrorBanner(_ message: String) -> some View {
        HStack(alignment: .center, spacing: 8) {
            Image(systemName: "exclamationmark.triangle.fill")
                .font(VigilSettingsTypography.control)
                .foregroundStyle(PulsePalette.coral)

            Text(message)
                .font(VigilSettingsTypography.captionMedium)
                .foregroundStyle(VigilSettingsTheme.rowTitle)
                .fixedSize(horizontal: false, vertical: true)
                .frame(maxWidth: .infinity, alignment: .leading)
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 8)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(
            RoundedRectangle(cornerRadius: VigilSettingsRadius.control, style: .continuous)
                .fill(PulsePalette.coral.opacity(0.08))
        )
    }

    // MARK: - 4. 复盘报告区

    private func reportSection(for report: ProjectRetrospectiveReport) -> some View {
        let categories = ProjectRetrospectiveViewHelper.availableCategories(in: report.items)
        let handledCount = report.items.filter { $0.status != .pending }.count
        let deliverables = ProjectRetrospectiveViewHelper.sortedDeliverables(
            report.items,
            filter: selectedCategory,
            showHandled: showHandledItems
        )

        return VStack(alignment: .leading, spacing: 12) {
            executiveSummaryCard(report)

            if !report.items.isEmpty {
                categoryFilterBar(
                    totalCount: report.items.count,
                    categories: categories,
                    handledCount: handledCount
                )

                if deliverables.isEmpty {
                    emptyFilteredDeliverablesCard
                } else {
                    VStack(alignment: .leading, spacing: 8) {
                        ForEach(deliverables) { item in
                            deliverableCard(item, projectKey: report.projectKey)
                        }
                    }
                }
            }

            if !report.violatedExistingRules.isEmpty {
                violatedRulesSection(report.violatedExistingRules)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    private func executiveSummaryCard(_ report: ProjectRetrospectiveReport) -> some View {
        let cleanSummary = report.executiveSummary.trimmingCharacters(in: .whitespacesAndNewlines)
        let cleanThemes = report.recurringThemes
            .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
            .filter { !$0.isEmpty }
        let hallucinationSuffix = report.filteredHallucinationCount > 0
            ? " · 已过滤 \(report.filteredHallucinationCount) 条低价值记录"
            : ""
        let formattedTime = ProjectRetrospectiveViewHelper.formatReportTimestamp(report.generatedAt)
        let summaryPreview = "提取 \(report.items.count) 项 · \(formattedTime)"
        let footnote = "生成于 \(formattedTime)\(hallucinationSuffix)"

        return VigilCollapsibleSection(
            "总体诊断",
            summary: summaryPreview,
            topPadding: 0
        ) {
            VStack(alignment: .leading, spacing: 10) {
                if !cleanSummary.isEmpty {
                    Text(cleanSummary)
                        .font(VigilSettingsTypography.body)
                        .foregroundStyle(VigilSettingsTheme.rowTitle)
                        .lineSpacing(3)
                        .fixedSize(horizontal: false, vertical: true)
                }

                if !cleanThemes.isEmpty {
                    ScrollView(.horizontal, showsIndicators: false) {
                        HStack(spacing: 6) {
                            ForEach(cleanThemes, id: \.self) { theme in
                                Text(theme)
                                    .font(VigilSettingsTypography.captionMedium)
                                    .foregroundStyle(VigilSettingsTheme.rowTitleMuted)
                                    .padding(.horizontal, 8)
                                    .padding(.vertical, 3)
                                    .background(
                                        Capsule(style: .continuous)
                                            .fill(Color.white.opacity(0.06))
                                    )
                            }
                        }
                    }
                }

                HStack(alignment: .center, spacing: 8) {
                    Text(footnote)
                        .font(VigilSettingsTypography.caption)
                        .monospacedDigit()
                        .foregroundStyle(VigilSettingsTheme.metaText)

                    Spacer(minLength: 8)

                    if let usageLabel = ProjectRetrospectiveViewHelper.formatReportUsage(report.usage) {
                        RetrospectiveUsageAuditPillButton(
                            usageLabel: usageLabel,
                            reduceMotion: reduceMotion
                        ) {
                            if let onOpenAiUsageAudit {
                                onOpenAiUsageAudit()
                            } else if let settingsNavigation {
                                settingsNavigation.openAiUsageAudit()
                            } else {
                                store.requestOpenAiUsageAudit()
                            }
                        }
                    }
                }
            }
            .padding(.horizontal, 16)
            .padding(.vertical, 12)
            .frame(maxWidth: .infinity, alignment: .leading)
        }
    }

    private func categoryFilterBar(
        totalCount: Int,
        categories: [(category: RetrospectiveItemCategory, count: Int)],
        handledCount: Int
    ) -> some View {
        HStack(alignment: .center, spacing: 8) {
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 6) {
                    VigilFilterPill(
                        title: "全部",
                        count: totalCount,
                        dotColor: nil,
                        isSelected: selectedCategory == nil
                    ) {
                        selectedCategory = nil
                    }

                    ForEach(categories, id: \.category.rawValue) { entry in
                        VigilFilterPill(
                            title: ProjectRetrospectiveViewHelper.categoryLabel(for: entry.category),
                            count: entry.count,
                            dotColor: ProjectRetrospectiveViewHelper.categoryTint(for: entry.category),
                            isSelected: selectedCategory == entry.category
                        ) {
                            selectedCategory = (selectedCategory == entry.category) ? nil : entry.category
                        }
                    }
                }
            }

            Spacer(minLength: 8)

            if handledCount > 0 {
                VigilActionButton(
                    title: showHandledItems ? "隐藏已处理 (\(handledCount))" : "显示已处理 (\(handledCount))",
                    icon: showHandledItems ? "eye.slash" : "eye",
                    tone: .neutral,
                    compact: true
                ) {
                    showHandledItems.toggle()
                }
            }
        }
    }

    private var emptyFilteredDeliverablesCard: some View {
        HStack(spacing: 12) {
            Text("当前筛选条件下的待确认建议均已处理完毕")
                .font(VigilSettingsTypography.caption)
                .foregroundStyle(VigilSettingsTheme.rowDescription)

            Spacer(minLength: 8)

            VigilActionButton(
                title: "显示已处理",
                tone: .accent,
                compact: true
            ) {
                showHandledItems = true
                selectedCategory = nil
            }
        }
        .padding(.horizontal, 16)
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
    }

    // MARK: - 交付物卡片

    private func deliverableCard(_ item: RetrospectiveDeliverableItem, projectKey: String) -> some View {
        let isExpanded = expandedItemIds.contains(item.itemId)
        let isPending = item.status == .pending
        let isInFlight = store.inFlightRetrospectiveItemIds.contains(item.itemId)
        let categoryTint = ProjectRetrospectiveViewHelper.categoryTint(for: item.category)
        let categoryTitle = ProjectRetrospectiveViewHelper.categoryLabel(for: item.category)
        let isDimmed = !isPending && !isExpanded

        return VStack(alignment: .leading, spacing: 0) {
            HStack(alignment: .center, spacing: 10) {
                Button {
                    if isExpanded {
                        expandedItemIds.remove(item.itemId)
                    } else {
                        expandedItemIds.insert(item.itemId)
                    }
                } label: {
                    VStack(alignment: .leading, spacing: 4) {
                        HStack(spacing: 8) {
                            Text(categoryTitle)
                                .font(VigilSettingsTypography.captionMedium)
                                .foregroundStyle(Color.white.opacity(0.62))
                                .padding(.horizontal, 8)
                                .padding(.vertical, 2)
                                .background(
                                    Capsule(style: .continuous)
                                        .fill(Color.white.opacity(0.06))
                                )

                            Text(item.title)
                                .font(VigilSettingsTypography.rowTitleStrong)
                                .foregroundStyle(VigilSettingsTheme.rowTitle)
                                .lineLimit(2)
                                .fixedSize(horizontal: false, vertical: true)

                            if item.status != .pending {
                                let statusTint = item.status == .adopted
                                    ? PulsePalette.emerald
                                    : VigilSettingsTheme.metaText
                                Text(ProjectRetrospectiveViewHelper.statusLabel(for: item.status))
                                    .font(VigilSettingsTypography.captionMedium)
                                    .foregroundStyle(statusTint)
                                    .padding(.horizontal, 8)
                                    .padding(.vertical, 2)
                                    .background(
                                        Capsule(style: .continuous)
                                            .fill(statusTint.opacity(0.14))
                                    )
                            }
                        }

                        if !item.impactSummary.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                            Text(item.impactSummary)
                                .font(VigilSettingsTypography.caption)
                                .foregroundStyle(VigilSettingsTheme.rowDescription)
                                .lineLimit(isExpanded ? nil : 1)
                                .fixedSize(horizontal: false, vertical: true)
                        }

                        if let fileNudge = ProjectRetrospectiveViewHelper.fileNudgeHint(for: item) {
                            let tint = fileNudge.isAdopted ? PulsePalette.emerald : PulsePalette.sky
                            HStack(spacing: 6) {
                                Image(systemName: fileNudge.icon)
                                    .font(VigilSettingsTypography.captionStrong)
                                Text(isExpanded ? fileNudge.text : fileNudge.collapsedText)
                                    .font(VigilSettingsTypography.captionStrong)
                                    .monospacedDigit()
                                    .lineLimit(isExpanded ? 2 : 1)
                                    .truncationMode(.tail)
                                    .fixedSize(horizontal: false, vertical: true)
                            }
                            .foregroundStyle(tint)
                            .padding(.horizontal, 8)
                            .padding(.vertical, 4)
                            .background(
                                RoundedRectangle(cornerRadius: 6, style: .continuous)
                                    .fill(tint.opacity(0.11))
                            )
                            .overlay(
                                RoundedRectangle(cornerRadius: 6, style: .continuous)
                                    .stroke(tint.opacity(0.28), lineWidth: 1)
                            )
                            .padding(.top, 2)
                            .help(fileNudge.text)
                        }
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .focusable(false)
                .focusEffectDisabled()

                HStack(spacing: 8) {
                    if isPending {
                        if isInFlight {
                            ProgressView()
                                .controlSize(.small)
                                .padding(.horizontal, 8)
                        } else {
                            VigilActionButton(
                                title: "启用",
                                tone: .emerald,
                                compact: true
                            ) {
                                store.decideRetrospectiveItem(
                                    projectKey: projectKey,
                                    itemId: item.itemId,
                                    action: .adopt
                                )
                            }

                            VigilGhostLinkButton(
                                title: "忽略",
                                icon: nil
                            ) {
                                store.decideRetrospectiveItem(
                                    projectKey: projectKey,
                                    itemId: item.itemId,
                                    action: .dismiss
                                )
                            }
                        }
                    }

                    Button {
                        if isExpanded {
                            expandedItemIds.remove(item.itemId)
                        } else {
                            expandedItemIds.insert(item.itemId)
                        }
                    } label: {
                        Image(systemName: "chevron.down")
                            .font(VigilSettingsTypography.captionStrong)
                            .foregroundStyle(VigilSettingsTheme.metaText)
                            .rotationEffect(.degrees(isExpanded ? 180 : 0))
                            .animation(expandAnimation, value: isExpanded)
                            .padding(4)
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(VigilSubtlePressButtonStyle(reduceMotion: reduceMotion))
                    .fixedSize(horizontal: true, vertical: false)
                    .focusable(false)
                    .focusEffectDisabled()
                    .help(isExpanded ? "收起详情" : "展开详情")
                }
                .fixedSize(horizontal: true, vertical: false)
            }
            .padding(.horizontal, 16)
            .padding(.vertical, 12)

            if isExpanded {
                VigilSettingsDivider()
                deliverableDetailBody(item)
                    .padding(.horizontal, 16)
                    .padding(.vertical, 12)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(
            RoundedRectangle(cornerRadius: VigilSettingsRadius.card, style: .continuous)
                .fill(VigilSettingsTheme.groupBackground)
                .overlay(
                    RoundedRectangle(cornerRadius: VigilSettingsRadius.card, style: .continuous)
                        .stroke(
                            isExpanded ? categoryTint.opacity(0.28) : VigilSettingsTheme.groupBorder,
                            lineWidth: 1
                        )
                )
        )
        .opacity(isDimmed ? 0.66 : 1.0)
    }

    private func deliverableDetailBody(_ item: RetrospectiveDeliverableItem) -> some View {
        let problem = item.problemStatement.trimmingCharacters(in: .whitespacesAndNewlines)
        let cause = item.rootCause.trimmingCharacters(in: .whitespacesAndNewlines)
        let solution = item.solutionBody.trimmingCharacters(in: .whitespacesAndNewlines)
        let anti = item.antiPattern?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let skillHint = item.skillTriggerHint?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let skillSteps = (item.skillSteps ?? []).map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }.filter { !$0.isEmpty }
        let guardPattern = item.guardPattern?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let blockedEx = item.blockedExample?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let allowedEx = item.allowedExample?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let hasSkillDetails = item.category == .executableSkill || !skillSteps.isEmpty || !skillHint.isEmpty
        let hasGuardDetails = item.category == .hardGuard || !guardPattern.isEmpty
        let hasPrimaryActionBody = !solution.isEmpty || !anti.isEmpty || hasSkillDetails || hasGuardDetails
        let hasFilesOrEvidence = !item.affectedFiles.isEmpty || !item.evidenceRefs.isEmpty
        let hasRootCauseOrEvidence = !problem.isEmpty || !cause.isEmpty || hasFilesOrEvidence
        let isEvidenceExpanded = !hasPrimaryActionBody || expandedEvidenceItemIds.contains(item.itemId)

        return VStack(alignment: .leading, spacing: 12) {
            if !solution.isEmpty || !anti.isEmpty {
                VStack(alignment: .leading, spacing: 6) {
                    Text("落地方案")
                        .font(VigilSettingsTypography.subsectionTitle)
                        .foregroundStyle(VigilSettingsTheme.subsectionTitle)

                    if !solution.isEmpty {
                        Text(solution)
                            .font(VigilSettingsTypography.body)
                            .foregroundStyle(VigilSettingsTheme.rowTitle)
                            .lineSpacing(3)
                            .fixedSize(horizontal: false, vertical: true)
                    }

                    if !anti.isEmpty {
                        VStack(alignment: .leading, spacing: 4) {
                            Text("反例警示")
                                .font(VigilSettingsTypography.captionStrong)
                                .foregroundStyle(PulsePalette.coral)
                            Text(anti)
                                .font(VigilSettingsTypography.caption)
                                .foregroundStyle(VigilSettingsTheme.rowTitleMuted)
                                .fixedSize(horizontal: false, vertical: true)
                        }
                        .padding(.horizontal, 12)
                        .padding(.vertical, 8)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .background(
                            RoundedRectangle(cornerRadius: VigilSettingsRadius.control, style: .continuous)
                                .fill(PulsePalette.coral.opacity(0.08))
                        )
                    }
                }
            }

            if hasSkillDetails || hasGuardDetails {
                VStack(alignment: .leading, spacing: 8) {
                    Text("可执行细节")
                        .font(VigilSettingsTypography.subsectionTitle)
                        .foregroundStyle(VigilSettingsTheme.subsectionTitle)

                    if hasSkillDetails {
                        if !skillHint.isEmpty {
                            HStack(alignment: .top, spacing: 6) {
                                Text("触发时机：")
                                    .font(VigilSettingsTypography.captionMedium)
                                    .foregroundStyle(VigilSettingsTheme.metaText)
                                Text(skillHint)
                                    .font(VigilSettingsTypography.caption)
                                    .foregroundStyle(VigilSettingsTheme.rowTitle)
                                    .fixedSize(horizontal: false, vertical: true)
                            }
                        }

                        if !skillSteps.isEmpty {
                            VStack(alignment: .leading, spacing: 4) {
                                ForEach(Array(skillSteps.enumerated()), id: \.offset) { index, step in
                                    HStack(alignment: .top, spacing: 8) {
                                        Text("\(index + 1).")
                                            .font(VigilSettingsTypography.codeMedium)
                                            .monospacedDigit()
                                            .foregroundStyle(PulsePalette.sky)
                                        Text(step)
                                            .font(VigilSettingsTypography.code)
                                            .foregroundStyle(VigilSettingsTheme.rowTitle)
                                            .fixedSize(horizontal: false, vertical: true)
                                    }
                                }
                            }
                            .padding(12)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .background(
                                RoundedRectangle(cornerRadius: VigilSettingsRadius.control, style: .continuous)
                                    .fill(VigilSettingsTheme.codeSurface)
                            )
                        }
                    }

                    if hasGuardDetails {
                        VStack(alignment: .leading, spacing: 8) {
                            if !guardPattern.isEmpty {
                                HStack(alignment: .center, spacing: 6) {
                                    Text("匹配规则")
                                        .font(VigilSettingsTypography.captionMedium)
                                        .foregroundStyle(VigilSettingsTheme.metaText)
                                    Text(ProjectRetrospectiveViewHelper.guardActionLabel(for: item.guardAction))
                                        .font(VigilSettingsTypography.captionStrong)
                                        .foregroundStyle(PulsePalette.coral)
                                        .padding(.horizontal, 8)
                                        .padding(.vertical, 2)
                                        .background(
                                            Capsule(style: .continuous)
                                                .fill(PulsePalette.coral.opacity(0.14))
                                        )
                                }

                                Text(guardPattern)
                                    .font(VigilSettingsTypography.code)
                                    .foregroundStyle(VigilSettingsTheme.rowTitle)
                                    .fixedSize(horizontal: false, vertical: true)
                                    .padding(12)
                                    .frame(maxWidth: .infinity, alignment: .leading)
                                    .background(
                                        RoundedRectangle(cornerRadius: VigilSettingsRadius.control, style: .continuous)
                                            .fill(VigilSettingsTheme.codeSurface)
                                    )
                            }

                            if !blockedEx.isEmpty {
                                HStack(alignment: .top, spacing: 6) {
                                    Circle()
                                        .fill(PulsePalette.coral)
                                        .frame(width: 6, height: 6)
                                        .padding(.top, 5)
                                    Text("拦截样例：")
                                        .font(VigilSettingsTypography.captionMedium)
                                        .foregroundStyle(PulsePalette.coral)
                                    Text(blockedEx)
                                        .font(VigilSettingsTypography.code)
                                        .foregroundStyle(VigilSettingsTheme.rowTitleMuted)
                                        .fixedSize(horizontal: false, vertical: true)
                                }
                            }

                            if !allowedEx.isEmpty {
                                HStack(alignment: .top, spacing: 6) {
                                    Circle()
                                        .fill(PulsePalette.emerald)
                                        .frame(width: 6, height: 6)
                                        .padding(.top, 5)
                                    Text("放行样例：")
                                        .font(VigilSettingsTypography.captionMedium)
                                        .foregroundStyle(PulsePalette.emerald)
                                    Text(allowedEx)
                                        .font(VigilSettingsTypography.code)
                                        .foregroundStyle(VigilSettingsTheme.rowTitleMuted)
                                        .fixedSize(horizontal: false, vertical: true)
                                }
                            }
                        }
                    }
                }
            }

            if hasRootCauseOrEvidence {
                if hasPrimaryActionBody {
                    VigilDisclosureLink(
                        title: isEvidenceExpanded ? "收起原因与历史记录" : "查看原因与历史记录",
                        isExpanded: isEvidenceExpanded
                    ) {
                        if expandedEvidenceItemIds.contains(item.itemId) {
                            expandedEvidenceItemIds.remove(item.itemId)
                        } else {
                            expandedEvidenceItemIds.insert(item.itemId)
                        }
                    }
                }

                if isEvidenceExpanded {
                    VStack(alignment: .leading, spacing: 10) {
                        if !problem.isEmpty {
                            detailBlock(title: "问题现象", body: problem)
                        }

                        if !cause.isEmpty {
                            detailBlock(title: "根本原因", body: cause)
                        }

                        if hasFilesOrEvidence {
                            VStack(alignment: .leading, spacing: 8) {
                                Text("关联文件与历史记录")
                                    .font(VigilSettingsTypography.subsectionTitle)
                                    .foregroundStyle(VigilSettingsTheme.subsectionTitle)

                                if !item.affectedFiles.isEmpty {
                                    ScrollView(.horizontal, showsIndicators: false) {
                                        HStack(spacing: 6) {
                                            ForEach(item.affectedFiles, id: \.self) { filePath in
                                                Text(ProjectRetrospectiveViewHelper.shortFileLabel(filePath))
                                                    .font(VigilSettingsTypography.code)
                                                    .foregroundStyle(VigilSettingsTheme.rowTitleMuted)
                                                    .padding(.horizontal, 8)
                                                    .padding(.vertical, 4)
                                                    .background(
                                                        RoundedRectangle(cornerRadius: VigilSettingsRadius.inset, style: .continuous)
                                                            .fill(VigilSettingsTheme.insetSurface)
                                                    )
                                                    .help(filePath)
                                            }
                                        }
                                    }
                                }

                                if !item.evidenceRefs.isEmpty {
                                    VStack(alignment: .leading, spacing: 5) {
                                        ForEach(Array(item.evidenceRefs.prefix(4))) { ref in
                                            HStack(alignment: .top, spacing: 8) {
                                                if !ref.date.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                                                    Text(ref.date)
                                                        .font(VigilSettingsTypography.code)
                                                        .monospacedDigit()
                                                        .foregroundStyle(VigilSettingsTheme.metaText)
                                                }
                                                Text(ref.summary)
                                                    .font(VigilSettingsTypography.caption)
                                                    .foregroundStyle(VigilSettingsTheme.rowDescription)
                                                    .fixedSize(horizontal: false, vertical: true)
                                            }
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    private func detailBlock(title: String, body: String) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            Text(title)
                .font(VigilSettingsTypography.subsectionTitle)
                .foregroundStyle(VigilSettingsTheme.subsectionTitle)
            Text(body)
                .font(VigilSettingsTypography.body)
                .foregroundStyle(VigilSettingsTheme.bodyEmphasis)
                .lineSpacing(3)
                .fixedSize(horizontal: false, vertical: true)
        }
    }

    // MARK: - 已有规范破戒提醒

    private func violatedRulesSection(_ notes: [ViolatedExistingRuleNote]) -> some View {
        VigilCollapsibleSection(
            "未遵守的已有规范",
            badge: "\(notes.count) 条",
            badgeTint: PulsePalette.amber,
            topPadding: 0
        ) {
            VStack(alignment: .leading, spacing: 10) {
                ForEach(notes) { note in
                    VStack(alignment: .leading, spacing: 5) {
                        HStack(spacing: 6) {
                            Text("已有规则来源：")
                                .font(VigilSettingsTypography.captionMedium)
                                .foregroundStyle(VigilSettingsTheme.metaText)
                            Text(note.sourceFile)
                                .font(VigilSettingsTypography.code)
                                .foregroundStyle(VigilSettingsTheme.rowTitle)
                        }

                        if !note.ruleExcerpt.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                            inlineMarkdownText(note.ruleExcerpt)
                                .font(VigilSettingsTypography.caption)
                                .foregroundStyle(VigilSettingsTheme.rowTitleMuted)
                                .fixedSize(horizontal: false, vertical: true)
                        }

                        if !note.violationSummary.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                            HStack(alignment: .top, spacing: 6) {
                                Text("违规情况：")
                                    .font(VigilSettingsTypography.captionMedium)
                                    .foregroundStyle(PulsePalette.amber)
                                    .fixedSize(horizontal: true, vertical: false)
                                inlineMarkdownText(note.violationSummary)
                                    .font(VigilSettingsTypography.caption)
                                    .monospacedDigit()
                                    .foregroundStyle(VigilSettingsTheme.rowTitle)
                                    .fixedSize(horizontal: false, vertical: true)
                            }
                        }

                        if !note.suggestion.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                            HStack(alignment: .top, spacing: 6) {
                                Text("改进建议：")
                                    .font(VigilSettingsTypography.captionMedium)
                                    .foregroundStyle(PulsePalette.emerald)
                                    .fixedSize(horizontal: true, vertical: false)
                                inlineMarkdownText(note.suggestion)
                                    .font(VigilSettingsTypography.caption)
                                    .foregroundStyle(VigilSettingsTheme.rowDescription)
                                    .fixedSize(horizontal: false, vertical: true)
                            }
                        }
                    }
                    .padding(12)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(
                        RoundedRectangle(cornerRadius: VigilSettingsRadius.control, style: .continuous)
                            .fill(VigilSettingsTheme.codeSurface)
                    )
                }
            }
            .padding(.horizontal, 16)
            .padding(.vertical, 12)
            .frame(maxWidth: .infinity, alignment: .leading)
        }
    }

    // MARK: - 通用按钮 & 剪贴板

    private func inlineMarkdownText(_ raw: String) -> Text {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        if let attributed = try? AttributedString(
            markdown: trimmed,
            options: AttributedString.MarkdownParsingOptions(
                interpretedSyntax: .inlineOnlyPreservingWhitespace
            )
        ) {
            return Text(attributed)
        }
        return Text(trimmed)
    }

    private func copyMarkdownReport(_ report: ProjectRetrospectiveReport) {
        NSPasteboard.general.clearContents()
        NSPasteboard.general.setString(report.markdownReport, forType: .string)
        didCopyReportId = report.reportId
        copyFeedbackTask?.cancel()
        let reportId = report.reportId
        copyFeedbackTask = Task { @MainActor in
            try? await Task.sleep(nanoseconds: 2_000_000_000)
            guard !Task.isCancelled, didCopyReportId == reportId else { return }
            didCopyReportId = nil
        }
    }
}

private struct RetrospectiveAutoCaptureLinkButton: View {
    let count: Int
    var unreadCount: Int = 0
    let reduceMotion: Bool
    let action: () -> Void

    @State private var isHovered: Bool = false

    var body: some View {
        let hasUnread = unreadCount > 0

        Button(action: action) {
            HStack(spacing: 5) {
                Image(systemName: "chevron.left")
                    .font(VigilSettingsTypography.captionStrong)
                Text("返回待审建议")
                    .font(VigilSettingsTypography.captionStrong)
                    .lineLimit(1)
                if count > 0 {
                    Text("(\(count))")
                        .font(VigilSettingsTypography.caption)
                        .monospacedDigit()
                        .foregroundStyle(VigilSettingsTheme.metaText)
                        .lineLimit(1)
                }
                if hasUnread {
                    Text("+\(unreadCount) 新")
                        .font(VigilSettingsTypography.captionStrong)
                        .monospacedDigit()
                        .foregroundStyle(PulsePalette.sky)
                        .lineLimit(1)
                        .padding(.horizontal, 6)
                        .padding(.vertical, 1)
                        .background(
                            Capsule(style: .continuous)
                                .fill(PulsePalette.sky.opacity(0.16))
                        )
                }
            }
            .foregroundStyle(isHovered ? VigilSettingsTheme.rowTitle : VigilSettingsTheme.rowTitleMuted)
            .padding(.horizontal, 8)
            .padding(.vertical, 4)
            .frame(minHeight: 26)
            .background(
                RoundedRectangle(cornerRadius: VigilSettingsRadius.inset, style: .continuous)
                    .fill(isHovered ? Color.white.opacity(0.06) : VigilSettingsTheme.insetSurface)
                    .overlay(
                        RoundedRectangle(cornerRadius: VigilSettingsRadius.inset, style: .continuous)
                            .stroke(
                                hasUnread
                                    ? PulsePalette.sky.opacity(isHovered ? 0.48 : 0.32)
                                    : Color.white.opacity(isHovered ? 0.14 : 0.08),
                                lineWidth: 1
                            )
                    )
            )
        }
        .buttonStyle(.plain)
        .fixedSize(horizontal: true, vertical: false)
        .focusable(false)
        .focusEffectDisabled()
        .onHover { hovering in
            isHovered = hovering
        }
        .animation(reduceMotion ? nil : VigilSettingsMotion.hover, value: isHovered)
        .help(
            hasUnread
                ? "有 \(unreadCount) 条新沉淀规则待审阅，点击查看全部 \(count) 条建议"
                : "查看并处理历史自动提取的 \(count) 条建议"
        )
    }
}

private struct RetrospectiveProjectPickerListHeightKey: PreferenceKey {
    static let defaultValue: CGFloat = 0

    static func reduce(value: inout CGFloat, nextValue: () -> CGFloat) {
        value = max(value, nextValue())
    }
}

private struct RetrospectiveProjectPickerScopeButton: View {
    let title: String
    let isSelected: Bool
    let isHovered: Bool
    let reduceMotion: Bool
    let onHoverChanged: (Bool) -> Void
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            Text(title)
                .font(isSelected ? VigilSettingsTypography.captionStrong : VigilSettingsTypography.captionMedium)
                .monospacedDigit()
                .foregroundStyle(
                    Color.white.opacity(isSelected ? 0.96 : (isHovered ? 0.84 : 0.58))
                )
                .lineLimit(1)
                .frame(maxWidth: .infinity)
                .padding(.horizontal, 8)
                .padding(.vertical, 5)
                .background(
                    RoundedRectangle(cornerRadius: VigilSettingsRadius.inset, style: .continuous)
                        .fill(Color.white.opacity(isSelected ? 0.14 : (isHovered ? 0.06 : 0.0)))
                )
                .contentShape(RoundedRectangle(cornerRadius: VigilSettingsRadius.inset, style: .continuous))
        }
        .buttonStyle(VigilSubtlePressButtonStyle(reduceMotion: reduceMotion))
        .focusable(false)
        .focusEffectDisabled()
        .onHover(perform: onHoverChanged)
    }
}

private struct RetrospectiveProjectPickerRow: View {
    let project: RetrospectiveProjectSummary
    let isSelected: Bool
    let isRunning: Bool
    let isHovered: Bool
    let reduceMotion: Bool
    let onHoverChanged: (Bool) -> Void
    let action: () -> Void

    var body: some View {
        let displayName = project.projectName.isEmpty ? "未命名项目" : project.projectName
        let maskedPath = ProjectRetrospectiveViewHelper.displayPath(project.projectCwd)

        Button(action: action) {
            HStack(alignment: .center, spacing: 8) {
                Group {
                    if isSelected {
                        Image(systemName: "checkmark")
                            .font(.system(size: 11, weight: .semibold))
                            .foregroundStyle(PulsePalette.emerald)
                    } else {
                        Color.clear
                    }
                }
                .frame(width: 14, height: 14, alignment: .center)

                VStack(alignment: .leading, spacing: 2) {
                    Text(displayName)
                        .font(.system(size: 12, weight: .semibold))
                        .foregroundStyle(isSelected ? VigilSettingsTheme.pageTitle : VigilSettingsTheme.rowTitle)
                        .lineLimit(1)

                    if !maskedPath.isEmpty {
                        Text(maskedPath)
                            .font(VigilSettingsTypography.code)
                            .foregroundStyle(Color.white.opacity(0.48))
                            .lineLimit(1)
                            .truncationMode(.middle)
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)

                HStack(spacing: 6) {
                    Text("\(project.sessionCount) 会话")
                        .font(VigilSettingsTypography.caption)
                        .monospacedDigit()
                        .foregroundStyle(VigilSettingsTheme.metaText)
                        .lineLimit(1)

                    if isRunning {
                        Text("分析中")
                            .font(VigilSettingsTypography.captionStrong)
                            .foregroundStyle(PulsePalette.emerald)
                            .lineLimit(1)
                            .padding(.horizontal, 6)
                            .padding(.vertical, 2)
                            .background(
                                Capsule(style: .continuous)
                                    .fill(PulsePalette.emerald.opacity(0.14))
                            )
                    } else if project.pendingItemCount > 0 {
                        Text("待审 \(project.pendingItemCount)")
                            .font(VigilSettingsTypography.captionStrong)
                            .monospacedDigit()
                            .foregroundStyle(PulsePalette.emerald)
                            .lineLimit(1)
                            .padding(.horizontal, 6)
                            .padding(.vertical, 2)
                            .background(
                                Capsule(style: .continuous)
                                    .fill(PulsePalette.emerald.opacity(0.14))
                            )
                    }
                }
                .fixedSize(horizontal: true, vertical: false)
            }
            .padding(.horizontal, 8)
            .padding(.vertical, 7)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(
                RoundedRectangle(cornerRadius: VigilSettingsRadius.control, style: .continuous)
                    .fill(
                        isSelected
                            ? PulsePalette.emerald.opacity(0.11)
                            : (isHovered ? Color.white.opacity(0.06) : Color.clear)
                    )
                    .overlay(
                        RoundedRectangle(cornerRadius: VigilSettingsRadius.control, style: .continuous)
                            .stroke(
                                isSelected ? PulsePalette.emerald.opacity(0.26) : Color.clear,
                                lineWidth: 1
                            )
                    )
            )
            .contentShape(RoundedRectangle(cornerRadius: VigilSettingsRadius.control, style: .continuous))
        }
        .buttonStyle(VigilSubtlePressButtonStyle(reduceMotion: reduceMotion))
        .focusable(false)
        .focusEffectDisabled()
        .onHover(perform: onHoverChanged)
    }
}

private struct RetrospectiveUsageAuditPillButton: View {
    let usageLabel: String
    let reduceMotion: Bool
    let action: () -> Void

    @State private var isHovered: Bool = false

    var body: some View {
        Button(action: action) {
            HStack(spacing: 6) {
                Image(systemName: "chart.bar.doc.horizontal")
                    .font(VigilSettingsTypography.caption)
                    .foregroundStyle(isHovered ? PulsePalette.sky : VigilSettingsTheme.metaText)
                Text(usageLabel)
                    .font(VigilSettingsTypography.caption)
                    .monospacedDigit()
                    .foregroundStyle(isHovered ? VigilSettingsTheme.rowTitle : VigilSettingsTheme.rowDescription)
                    .lineLimit(1)
                Text("·")
                    .font(VigilSettingsTypography.caption)
                    .foregroundStyle(VigilSettingsTheme.metaText)
                Text("查看全部 AI 用量记录")
                    .font(VigilSettingsTypography.captionMedium)
                    .foregroundStyle(isHovered ? PulsePalette.sky : VigilSettingsTheme.metaText)
                    .lineLimit(1)
                Image(systemName: "arrow.up.right")
                    .font(VigilSettingsTypography.captionStrong)
                    .foregroundStyle(isHovered ? PulsePalette.sky : VigilSettingsTheme.metaText)
            }
            .padding(.horizontal, 8)
            .padding(.vertical, 4)
            .background(
                RoundedRectangle(cornerRadius: VigilSettingsRadius.inset, style: .continuous)
                    .fill(isHovered ? PulsePalette.sky.opacity(0.11) : VigilSettingsTheme.insetSurface)
                    .overlay(
                        RoundedRectangle(cornerRadius: VigilSettingsRadius.inset, style: .continuous)
                            .stroke(
                                isHovered ? PulsePalette.sky.opacity(0.30) : Color.white.opacity(0.08),
                                lineWidth: 1
                            )
                    )
            )
            .contentShape(RoundedRectangle(cornerRadius: VigilSettingsRadius.inset, style: .continuous))
        }
        .buttonStyle(.plain)
        .fixedSize(horizontal: true, vertical: false)
        .focusable(false)
        .focusEffectDisabled()
        .onHover { hovering in
            isHovered = hovering
        }
        .animation(reduceMotion ? nil : VigilSettingsMotion.hover, value: isHovered)
        .help("查看全部 AI 用量记录")
    }
}
