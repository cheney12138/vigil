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
            return "排障避坑"
        case .engineeringRedline:
            return "项目红线"
        case .executableSkill:
            return "专属技能"
        case .hardGuard:
            return "硬拦截"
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

    static func formatProjectMetrics(_ project: RetrospectiveProjectSummary) -> String {
        "\(project.sessionCount) 次会话 · \(project.debugEpisodeCount) 条排障线索 · \(project.correctionCount) 次纠偏"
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
        let seconds = timestamp > 10_000_000_000 ? timestamp / 1000.0 : timestamp
        let date = Date(timeIntervalSince1970: seconds)
        let formatter = DateFormatter()
        formatter.locale = Locale(identifier: "zh_CN")
        formatter.dateFormat = "yyyy-MM-dd HH:mm"
        return formatter.string(from: date)
    }

    static func formatReportUsage(_ usage: RetrospectiveUsageSummary?) -> String? {
        guard let usage, usage.totalTokens > 0 else { return nil }
        let total = formatCompactTokenCount(usage.totalTokens)
        let input = formatCompactTokenCount(max(0, usage.promptTokens))
        let output = formatCompactTokenCount(max(0, usage.completionTokens))
        return "本次消耗 \(total) Token（输入 \(input) · 输出 \(output)）"
    }

    private static func formatCompactTokenCount(_ count: Int) -> String {
        if count <= 0 {
            return "0"
        }
        if count < 1_000 {
            return "\(count)"
        }
        if count < 1_000_000 {
            return String(format: "%.1fk", Double(count) / 1_000.0)
        }
        return String(format: "%.2fM", Double(count) / 1_000_000.0)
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

    static func fileNudgeHint(for item: RetrospectiveDeliverableItem) -> (text: String, icon: String, isAdopted: Bool)? {
        guard item.category == .troubleshootingPlaybook || item.category == .engineeringRedline else {
            return nil
        }
        guard !item.affectedFiles.isEmpty else {
            return nil
        }
        switch item.status {
        case .adopted:
            return ("已绑定 \(item.affectedFiles.count) 个文件 · AI 触达时自动提醒", "bell.badge", true)
        case .pending:
            return ("启用后，AI 读改这 \(item.affectedFiles.count) 个文件时自动递纸条提醒", "bell", false)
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
    @State private var showHandledItems: Bool = true
    @State private var expandedItemIds: Set<String> = []
    @State private var didCopyReportId: String? = nil
    @State private var copyFeedbackTask: Task<Void, Never>? = nil

    private var expandAnimation: Animation {
        reduceMotion
            ? .easeOut(duration: 0.14)
            : .spring(response: 0.24, dampingFraction: 0.84)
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
        VStack(alignment: .leading, spacing: 14) {
            headerSection
            projectSelectorStrip

            if let project = selectedProject {
                projectActionCard(for: project)
            }

            if let report = selectedReport {
                reportSection(for: report)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .onChange(of: selectedProject?.projectKey) { _, _ in
            selectedCategory = nil
            expandedItemIds.removeAll()
        }
        .onChange(of: selectedReport?.reportId) { _, _ in
            if let report = selectedReport,
               let filter = selectedCategory,
               !report.items.contains(where: { $0.category == filter }) {
                selectedCategory = nil
            }
        }
        .onDisappear {
            copyFeedbackTask?.cancel()
            copyFeedbackTask = nil
        }
    }

    // MARK: - 1. 顶部标题区

    private var headerSection: some View {
        HStack(alignment: .center, spacing: 10) {
            VStack(alignment: .leading, spacing: 4) {
                Text("项目深度复盘")
                    .font(VigilSettingsTypography.cardTitle)
                    .foregroundStyle(VigilSettingsTheme.cardTitle)

                Text("按单项目通读完整排障闭环与用户纠偏，提炼高可信工程资产（点击复盘时按需调用模型）")
                    .font(VigilSettingsTypography.caption)
                    .foregroundStyle(VigilSettingsTheme.rowDescription)
                    .fixedSize(horizontal: false, vertical: true)
            }
            .frame(maxWidth: .infinity, alignment: .leading)

            HStack(spacing: 8) {
                if let onOpenAutoCapture, autoCaptureCount > 0 {
                    Button(action: onOpenAutoCapture) {
                        HStack(spacing: 4) {
                            Image(systemName: "tray")
                                .font(VigilSettingsTypography.caption)
                            Text("历史零散捕捉（\(autoCaptureCount)）")
                                .font(VigilSettingsTypography.caption)
                                .monospacedDigit()
                                .lineLimit(1)
                            Image(systemName: "chevron.right")
                                .font(.system(size: 8.5, weight: .semibold))
                        }
                        .foregroundStyle(VigilSettingsTheme.metaText)
                        .padding(.horizontal, 9)
                        .padding(.vertical, 5)
                        .frame(minHeight: 26)
                        .background(
                            RoundedRectangle(cornerRadius: VigilSettingsRadius.inset, style: .continuous)
                                .fill(Color.white.opacity(0.03))
                                .overlay(
                                    RoundedRectangle(cornerRadius: VigilSettingsRadius.inset, style: .continuous)
                                        .stroke(Color.white.opacity(0.07), lineWidth: 1)
                                )
                        )
                    }
                    .buttonStyle(.plain)
                    .fixedSize(horizontal: true, vertical: false)
                    .focusable(false)
                    .focusEffectDisabled()
                    .help("查看并清理历史残留的 \(autoCaptureCount) 条零散捕捉建议")
                }

                Button {
                    store.refreshProjectRetrospective()
                } label: {
                    HStack(spacing: 5) {
                        if store.isRefreshingRetrospectiveProjects {
                            ProgressView()
                                .controlSize(.small)
                        } else {
                            Image(systemName: "arrow.clockwise")
                                .font(VigilSettingsTypography.captionStrong)
                        }
                        Text(store.isRefreshingRetrospectiveProjects ? "刷新中…" : "刷新项目")
                            .font(VigilSettingsTypography.captionStrong)
                            .lineLimit(1)
                    }
                    .foregroundStyle(VigilSettingsTheme.rowTitleMuted)
                    .padding(.horizontal, 10)
                    .padding(.vertical, 5)
                    .frame(minHeight: 26)
                    .background(
                        RoundedRectangle(cornerRadius: VigilSettingsRadius.inset, style: .continuous)
                            .fill(Color.white.opacity(0.06))
                            .overlay(
                                RoundedRectangle(cornerRadius: VigilSettingsRadius.inset, style: .continuous)
                                    .stroke(Color.white.opacity(0.10), lineWidth: 1)
                            )
                    )
                }
                .buttonStyle(.plain)
                .fixedSize(horizontal: true, vertical: false)
                .focusable(false)
                .focusEffectDisabled()
                .disabled(store.isRefreshingRetrospectiveProjects)
                .opacity(store.isRefreshingRetrospectiveProjects ? 0.72 : 1.0)
                .help("仅刷新本地项目与排障统计，不消耗模型额度")
            }
            .fixedSize(horizontal: true, vertical: false)
        }
        .padding(.top, 14)
    }

    // MARK: - 2. 项目选择横条

    @ViewBuilder
    private var projectSelectorStrip: some View {
        if projects.isEmpty {
            HStack(spacing: 10) {
                Image(systemName: "folder.badge.questionmark")
                    .font(VigilSettingsTypography.rowTitle)
                    .foregroundStyle(VigilSettingsTheme.metaText)

                Text("暂未发现可复盘的本地代码仓库，在任意项目中使用 Coding Agent 积累几次会话后即可一键复盘")
                    .font(VigilSettingsTypography.caption)
                    .foregroundStyle(VigilSettingsTheme.rowDescription)
                    .fixedSize(horizontal: false, vertical: true)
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
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 8) {
                    ForEach(projects) { project in
                        projectPill(project)
                    }
                }
                .padding(.vertical, 1)
            }
        }
    }

    private func projectPill(_ project: RetrospectiveProjectSummary) -> some View {
        let isSelected = selectedProject?.projectKey == project.projectKey
        let isRunning = store.activeRunningRetrospectiveProjectKey == project.projectKey

        return Button {
            withAnimation(expandAnimation) {
                store.selectRetrospectiveProject(project.projectKey)
            }
        } label: {
            HStack(spacing: 7) {
                Text(project.projectName.isEmpty ? "未命名项目" : project.projectName)
                    .font(isSelected ? VigilSettingsTypography.controlStrong : VigilSettingsTypography.control)
                    .foregroundStyle(isSelected ? VigilSettingsTheme.pageTitle : VigilSettingsTheme.rowTitleMuted)
                    .lineLimit(1)

                Text("\(project.sessionCount) 会话")
                    .font(VigilSettingsTypography.caption)
                    .monospacedDigit()
                    .foregroundStyle(isSelected ? Color.white.opacity(0.76) : VigilSettingsTheme.metaText)
                    .lineLimit(1)

                if isRunning {
                    ProgressView()
                        .controlSize(.small)
                } else if project.pendingItemCount > 0 {
                    HStack(spacing: 4) {
                        Circle()
                            .fill(PulsePalette.emerald)
                            .frame(width: 5.5, height: 5.5)
                        Text("待审 \(project.pendingItemCount)")
                            .font(VigilSettingsTypography.captionStrong)
                            .monospacedDigit()
                            .foregroundStyle(PulsePalette.emerald)
                            .lineLimit(1)
                    }
                    .padding(.horizontal, 6)
                    .padding(.vertical, 2)
                    .background(
                        Capsule(style: .continuous)
                            .fill(PulsePalette.emerald.opacity(0.14))
                    )
                }
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 7)
            .background(
                RoundedRectangle(cornerRadius: VigilSettingsRadius.control, style: .continuous)
                    .fill(isSelected ? PulsePalette.emerald.opacity(0.12) : VigilSettingsTheme.groupBackground)
                    .overlay(
                        RoundedRectangle(cornerRadius: VigilSettingsRadius.control, style: .continuous)
                            .stroke(
                                isSelected ? PulsePalette.emerald.opacity(0.46) : VigilSettingsTheme.groupBorder,
                                lineWidth: 1
                            )
                    )
            )
        }
        .buttonStyle(.plain)
        .fixedSize(horizontal: true, vertical: false)
        .focusable(false)
        .focusEffectDisabled()
    }

    // MARK: - 3. 当前项目作战卡片

    private func projectActionCard(for project: RetrospectiveProjectSummary) -> some View {
        let runningKey = store.activeRunningRetrospectiveProjectKey
        let isRunning = runningKey == project.projectKey
        let isAnotherProjectRunning = runningKey != nil && !isRunning
        let hasReport = selectedReport != nil
        let maskedPath = ProjectRetrospectiveViewHelper.displayPath(project.projectCwd)
        let isCopied = selectedReport.map { didCopyReportId == $0.reportId } ?? false

        return VStack(alignment: .leading, spacing: 10) {
            HStack(alignment: .center, spacing: 12) {
                VStack(alignment: .leading, spacing: 4) {
                    HStack(spacing: 8) {
                        Text(project.projectName.isEmpty ? "未命名项目" : project.projectName)
                            .font(VigilSettingsTypography.rowTitleStrong)
                            .foregroundStyle(VigilSettingsTheme.cardTitle)
                            .lineLimit(1)

                        if !maskedPath.isEmpty {
                            Text(maskedPath)
                                .font(VigilSettingsTypography.code)
                                .foregroundStyle(VigilSettingsTheme.metaText)
                                .lineLimit(1)
                                .truncationMode(.middle)
                        }

                        if project.hasNewActivitySinceLastRun && hasReport {
                            VigilSoftTag(
                                title: "有新动态",
                                tint: PulsePalette.sky,
                                fillOpacity: 0.14
                            )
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

                        Text(isLlmEnabled ? "使用模型：\(activeModelDisplayName) · 仅点击时调用" : "未配置外部模型")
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
                            Text("正在通读排障闭环并深度复盘…")
                                .font(VigilSettingsTypography.captionMedium)
                                .foregroundStyle(PulsePalette.emerald)
                                .lineLimit(1)
                        }
                        .padding(.horizontal, 10)
                        .padding(.vertical, 6)
                        .background(
                            RoundedRectangle(cornerRadius: VigilSettingsRadius.control, style: .continuous)
                                .fill(PulsePalette.emerald.opacity(0.10))
                                .overlay(
                                    RoundedRectangle(cornerRadius: VigilSettingsRadius.control, style: .continuous)
                                        .stroke(PulsePalette.emerald.opacity(0.24), lineWidth: 1)
                                )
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
                        .padding(.horizontal, 10)
                        .padding(.vertical, 6)
                        .background(
                            RoundedRectangle(cornerRadius: VigilSettingsRadius.control, style: .continuous)
                                .fill(Color.white.opacity(0.05))
                        )
                    } else if !isLlmEnabled {
                        Text("需先配置模型")
                            .font(VigilSettingsTypography.caption)
                            .foregroundStyle(VigilSettingsTheme.metaText)

                        retrospectiveButton(
                            title: "去配置",
                            icon: "slider.horizontal.3",
                            tint: PulsePalette.sky,
                            fillOpacity: 0.14,
                            borderOpacity: 0.34
                        ) {
                            if let onOpenModelSettings {
                                onOpenModelSettings()
                            } else {
                                store.requestOpenSettings(tab: .dataSources, dataSourcesSubtab: .models)
                            }
                        }
                    } else if let report = selectedReport {
                        retrospectiveButton(
                            title: isCopied ? "已复制 ✓" : "复制报告",
                            icon: isCopied ? "checkmark" : "doc.on.doc",
                            tint: isCopied ? PulsePalette.emerald : VigilSettingsTheme.rowTitle,
                            fillOpacity: isCopied ? 0.14 : 0.06,
                            borderOpacity: isCopied ? 0.34 : 0.12
                        ) {
                            copyMarkdownReport(report)
                        }

                        retrospectiveButton(
                            title: "重新复盘",
                            icon: "arrow.clockwise",
                            tint: VigilSettingsTheme.rowTitle,
                            fillOpacity: 0.07,
                            borderOpacity: 0.14
                        ) {
                            store.runProjectRetrospective(projectKey: project.projectKey, force: true)
                        }
                    } else {
                        retrospectiveButton(
                            title: "开始深度复盘",
                            icon: "sparkles",
                            tint: Color(agentPulseHex: 0x06140B),
                            solidFill: PulsePalette.emerald,
                            borderOpacity: 0.25
                        ) {
                            store.runProjectRetrospective(projectKey: project.projectKey, force: false)
                        }
                    }
                }
                .fixedSize(horizontal: true, vertical: false)
            }

            if !project.hotspotFiles.isEmpty {
                HStack(alignment: .center, spacing: 6) {
                    Text("高频返工文件：")
                        .font(VigilSettingsTypography.caption)
                        .foregroundStyle(VigilSettingsTheme.metaText)
                        .lineLimit(1)
                        .fixedSize(horizontal: true, vertical: false)

                    ScrollView(.horizontal, showsIndicators: false) {
                        HStack(spacing: 6) {
                            ForEach(Array(project.hotspotFiles.prefix(3)), id: \.self) { filePath in
                                Text(ProjectRetrospectiveViewHelper.shortFileLabel(filePath))
                                    .font(VigilSettingsTypography.code)
                                    .foregroundStyle(VigilSettingsTheme.rowTitleMuted)
                                    .lineLimit(1)
                                    .truncationMode(.middle)
                                    .fixedSize(horizontal: true, vertical: false)
                                    .padding(.horizontal, 8)
                                    .padding(.vertical, 3)
                                    .frame(height: 22)
                                    .background(
                                        RoundedRectangle(cornerRadius: VigilSettingsRadius.inset, style: .continuous)
                                            .fill(Color.white.opacity(0.05))
                                    )
                                    .help(filePath)
                            }
                        }
                    }
                }
            }

            if let notice = store.retrospectiveNotice {
                retrospectiveNoticeBanner(notice)
            } else if let lastError = snapshot.lastError?.trimmingCharacters(in: .whitespacesAndNewlines),
                      !lastError.isEmpty {
                retrospectiveErrorBanner(lastError)
            }
        }
        .padding(14)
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
                Button {
                    store.dismissRetrospectiveNotice()
                    onOpenActiveRules?()
                } label: {
                    Text("查看已启用")
                        .font(VigilSettingsTypography.captionStrong)
                        .foregroundStyle(PulsePalette.emerald)
                        .padding(.horizontal, 8)
                        .padding(.vertical, 4)
                        .background(
                            Capsule(style: .continuous)
                                .fill(PulsePalette.emerald.opacity(0.14))
                        )
                }
                .buttonStyle(.plain)
                .fixedSize(horizontal: true, vertical: false)
                .focusable(false)
                .focusEffectDisabled()
            }

            Button {
                store.dismissRetrospectiveNotice()
            } label: {
                Image(systemName: "xmark")
                    .font(.system(size: 10, weight: .semibold))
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
                .overlay(
                    RoundedRectangle(cornerRadius: VigilSettingsRadius.control, style: .continuous)
                        .stroke(tint.opacity(0.24), lineWidth: 1)
                )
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
                .overlay(
                    RoundedRectangle(cornerRadius: VigilSettingsRadius.control, style: .continuous)
                        .stroke(PulsePalette.coral.opacity(0.24), lineWidth: 1)
                )
        )
    }

    // MARK: - 4. 复盘报告区

    private func reportSection(for report: ProjectRetrospectiveReport) -> some View {
        let categories = ProjectRetrospectiveViewHelper.availableCategories(in: report.items)
        let hasHandled = report.items.contains { $0.status != .pending }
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
                    hasHandled: hasHandled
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
            ? " · 已拦截 \(report.filteredHallucinationCount) 条无实证噪音"
            : ""
        let stats = report.dossierStats
        let sessionCount = stats.sessionCount
        let debugCount = stats.debugEpisodeCount
        let correctionCount = stats.correctionEpisodeCount
        let formattedTime = ProjectRetrospectiveViewHelper.formatReportTimestamp(report.generatedAt)
        let footnote = "基于 \(sessionCount) 会话 · \(debugCount) 条排障闭环 · \(correctionCount) 次纠偏 · \(formattedTime)\(hallucinationSuffix)"

        return VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 6) {
                Circle()
                    .fill(PulsePalette.emerald)
                    .frame(width: 6, height: 6)
                Text("总体诊断")
                    .font(VigilSettingsTypography.sectionTitle)
                    .foregroundStyle(VigilSettingsTheme.sectionTitle)
            }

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

            VStack(alignment: .leading, spacing: 6) {
                Text(footnote)
                    .font(VigilSettingsTypography.caption)
                    .monospacedDigit()
                    .foregroundStyle(VigilSettingsTheme.metaText)
                    .fixedSize(horizontal: false, vertical: true)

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
        .padding(14)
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

    private func categoryFilterBar(
        totalCount: Int,
        categories: [(category: RetrospectiveItemCategory, count: Int)],
        hasHandled: Bool
    ) -> some View {
        HStack(alignment: .center, spacing: 8) {
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 6) {
                    filterPill(
                        title: "全部",
                        count: totalCount,
                        dotColor: nil,
                        isSelected: selectedCategory == nil
                    ) {
                        withAnimation(expandAnimation) {
                            selectedCategory = nil
                        }
                    }

                    ForEach(categories, id: \.category.rawValue) { entry in
                        filterPill(
                            title: ProjectRetrospectiveViewHelper.categoryLabel(for: entry.category),
                            count: entry.count,
                            dotColor: ProjectRetrospectiveViewHelper.categoryTint(for: entry.category),
                            isSelected: selectedCategory == entry.category
                        ) {
                            withAnimation(expandAnimation) {
                                selectedCategory = (selectedCategory == entry.category) ? nil : entry.category
                            }
                        }
                    }
                }
            }

            Spacer(minLength: 8)

            if hasHandled {
                Button {
                    withAnimation(expandAnimation) {
                        showHandledItems.toggle()
                    }
                } label: {
                    HStack(spacing: 4) {
                        Image(systemName: showHandledItems ? "eye.slash" : "eye")
                            .font(VigilSettingsTypography.captionMedium)
                        Text(showHandledItems ? "隐藏已处理" : "显示已处理")
                            .font(VigilSettingsTypography.captionMedium)
                            .lineLimit(1)
                    }
                    .foregroundStyle(VigilSettingsTheme.metaText)
                    .padding(.horizontal, 8)
                    .padding(.vertical, 4)
                    .background(
                        Capsule(style: .continuous)
                            .fill(Color.white.opacity(0.05))
                    )
                }
                .buttonStyle(.plain)
                .fixedSize(horizontal: true, vertical: false)
                .focusable(false)
                .focusEffectDisabled()
            }
        }
    }

    private func filterPill(
        title: String,
        count: Int,
        dotColor: Color?,
        isSelected: Bool,
        action: @escaping () -> Void
    ) -> some View {
        Button(action: action) {
            HStack(spacing: 5) {
                if let dotColor {
                    Circle()
                        .fill(dotColor.opacity(isSelected ? 1.0 : 0.72))
                        .frame(width: 6, height: 6)
                }
                Text(title)
                    .font(isSelected ? VigilSettingsTypography.captionStrong : VigilSettingsTypography.captionMedium)
                    .lineLimit(1)
                Text("\(count)")
                    .font(isSelected ? VigilSettingsTypography.captionStrong : VigilSettingsTypography.caption)
                    .monospacedDigit()
                    .foregroundStyle(Color.white.opacity(isSelected ? 0.78 : 0.44))
            }
            .foregroundStyle(Color.white.opacity(isSelected ? 0.96 : 0.66))
            .padding(.horizontal, 10)
            .padding(.vertical, 4)
            .frame(minHeight: 24)
            .background(
                Capsule(style: .continuous)
                    .fill(Color.white.opacity(isSelected ? 0.14 : 0.04))
                    .overlay(
                        Capsule(style: .continuous)
                            .stroke(Color.white.opacity(isSelected ? 0.24 : 0.0), lineWidth: 1)
                    )
            )
        }
        .buttonStyle(.plain)
        .fixedSize(horizontal: true, vertical: false)
        .focusable(false)
        .focusEffectDisabled()
    }

    private var emptyFilteredDeliverablesCard: some View {
        HStack(spacing: 10) {
            Text("当前筛选条件下的实战资产均已处理完毕")
                .font(VigilSettingsTypography.caption)
                .foregroundStyle(VigilSettingsTheme.rowDescription)

            Spacer(minLength: 8)

            Button {
                withAnimation(expandAnimation) {
                    showHandledItems = true
                    selectedCategory = nil
                }
            } label: {
                Text("查看全部")
                    .font(VigilSettingsTypography.captionStrong)
                    .foregroundStyle(PulsePalette.sky)
                    .padding(.horizontal, 9)
                    .padding(.vertical, 4)
                    .background(
                        Capsule(style: .continuous)
                            .fill(PulsePalette.sky.opacity(0.12))
                    )
            }
            .buttonStyle(.plain)
            .fixedSize(horizontal: true, vertical: false)
            .focusable(false)
            .focusEffectDisabled()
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
                    withAnimation(expandAnimation) {
                        if isExpanded {
                            expandedItemIds.remove(item.itemId)
                        } else {
                            expandedItemIds.insert(item.itemId)
                        }
                    }
                } label: {
                    VStack(alignment: .leading, spacing: 5) {
                        HStack(spacing: 7) {
                            Text(categoryTitle)
                                .font(VigilSettingsTypography.captionStrong)
                                .foregroundStyle(categoryTint)
                                .padding(.horizontal, 7)
                                .padding(.vertical, 2)
                                .background(
                                    Capsule(style: .continuous)
                                        .fill(categoryTint.opacity(0.15))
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
                                    .padding(.horizontal, 7)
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
                            HStack(spacing: 4) {
                                Image(systemName: fileNudge.icon)
                                    .font(.system(size: 10, weight: .medium))
                                Text(fileNudge.text)
                                    .font(VigilSettingsTypography.caption)
                                    .lineLimit(1)
                                    .truncationMode(.tail)
                            }
                            .foregroundStyle(
                                fileNudge.isAdopted
                                    ? PulsePalette.emerald.opacity(0.9)
                                    : VigilSettingsTheme.metaText
                            )
                        }
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .focusable(false)
                .focusEffectDisabled()

                HStack(spacing: 6) {
                    if isPending {
                        if isInFlight {
                            ProgressView()
                                .controlSize(.small)
                                .padding(.horizontal, 6)
                        } else {
                            retrospectiveButton(
                                title: "启用",
                                icon: nil,
                                tint: PulsePalette.emerald,
                                fillOpacity: 0.14,
                                borderOpacity: 0.34,
                                compact: true
                            ) {
                                store.decideRetrospectiveItem(
                                    projectKey: projectKey,
                                    itemId: item.itemId,
                                    action: .adopt
                                )
                            }

                            Button {
                                store.decideRetrospectiveItem(
                                    projectKey: projectKey,
                                    itemId: item.itemId,
                                    action: .dismiss
                                )
                            } label: {
                                Text("忽略")
                                    .font(VigilSettingsTypography.captionMedium)
                                    .foregroundStyle(VigilSettingsTheme.metaText)
                                    .padding(.horizontal, 7)
                                    .padding(.vertical, 4)
                                    .contentShape(Rectangle())
                            }
                            .buttonStyle(.plain)
                            .fixedSize(horizontal: true, vertical: false)
                            .focusable(false)
                            .focusEffectDisabled()
                        }
                    }

                    Button {
                        withAnimation(expandAnimation) {
                            if isExpanded {
                                expandedItemIds.remove(item.itemId)
                            } else {
                                expandedItemIds.insert(item.itemId)
                            }
                        }
                    } label: {
                        Image(systemName: isExpanded ? "chevron.up" : "chevron.down")
                            .font(.system(size: 11, weight: .semibold))
                            .foregroundStyle(VigilSettingsTheme.metaText)
                            .padding(5)
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .fixedSize(horizontal: true, vertical: false)
                    .focusable(false)
                    .focusEffectDisabled()
                    .help(isExpanded ? "收起详情" : "展开完整复盘剖析")
                }
                .fixedSize(horizontal: true, vertical: false)
            }
            .padding(.horizontal, 14)
            .padding(.vertical, 11)

            if isExpanded {
                VigilSettingsDivider()
                deliverableDetailBody(item)
                    .padding(.horizontal, 14)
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
        let hasFilesOrEvidence = !item.affectedFiles.isEmpty || !item.evidenceRefs.isEmpty

        return VStack(alignment: .leading, spacing: 12) {
            if !problem.isEmpty {
                detailBlock(title: "问题现象", body: problem)
            }

            if !cause.isEmpty {
                detailBlock(title: "根本原因", body: cause)
            }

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
                        VStack(alignment: .leading, spacing: 3) {
                            Text("反例警示")
                                .font(VigilSettingsTypography.captionStrong)
                                .foregroundStyle(PulsePalette.coral)
                            Text(anti)
                                .font(VigilSettingsTypography.caption)
                                .foregroundStyle(VigilSettingsTheme.rowTitleMuted)
                                .fixedSize(horizontal: false, vertical: true)
                        }
                        .padding(.horizontal, 10)
                        .padding(.vertical, 8)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .background(
                            RoundedRectangle(cornerRadius: VigilSettingsRadius.control, style: .continuous)
                                .fill(PulsePalette.coral.opacity(0.08))
                                .overlay(
                                    RoundedRectangle(cornerRadius: VigilSettingsRadius.control, style: .continuous)
                                        .stroke(PulsePalette.coral.opacity(0.20), lineWidth: 1)
                                )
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
                            VStack(alignment: .leading, spacing: 5) {
                                ForEach(Array(skillSteps.enumerated()), id: \.offset) { index, step in
                                    HStack(alignment: .top, spacing: 7) {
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
                            .padding(10)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .background(
                                RoundedRectangle(cornerRadius: VigilSettingsRadius.control, style: .continuous)
                                    .fill(VigilSettingsTheme.codeSurface)
                            )
                        }
                    }

                    if hasGuardDetails {
                        VStack(alignment: .leading, spacing: 7) {
                            if !guardPattern.isEmpty {
                                HStack(alignment: .center, spacing: 6) {
                                    Text("匹配规则")
                                        .font(VigilSettingsTypography.captionMedium)
                                        .foregroundStyle(VigilSettingsTheme.metaText)
                                    Text(ProjectRetrospectiveViewHelper.guardActionLabel(for: item.guardAction))
                                        .font(VigilSettingsTypography.captionStrong)
                                        .foregroundStyle(PulsePalette.coral)
                                        .padding(.horizontal, 6)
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
                                    .padding(9)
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

            if hasFilesOrEvidence {
                VStack(alignment: .leading, spacing: 8) {
                    Text("关联文件与历史实证")
                        .font(VigilSettingsTypography.subsectionTitle)
                        .foregroundStyle(VigilSettingsTheme.subsectionTitle)

                    if !item.affectedFiles.isEmpty {
                        ScrollView(.horizontal, showsIndicators: false) {
                            HStack(spacing: 6) {
                                ForEach(item.affectedFiles, id: \.self) { filePath in
                                    Text(ProjectRetrospectiveViewHelper.shortFileLabel(filePath))
                                        .font(VigilSettingsTypography.code)
                                        .foregroundStyle(VigilSettingsTheme.rowTitleMuted)
                                        .padding(.horizontal, 7)
                                        .padding(.vertical, 3)
                                        .background(
                                            RoundedRectangle(cornerRadius: VigilSettingsRadius.inset, style: .continuous)
                                                .fill(Color.white.opacity(0.06))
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
        VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 6) {
                Image(systemName: "exclamationmark.triangle.fill")
                    .font(VigilSettingsTypography.captionStrong)
                    .foregroundStyle(PulsePalette.amber)
                Text("已有规范破戒提醒")
                    .font(VigilSettingsTypography.controlStrong)
                    .foregroundStyle(PulsePalette.amber)
            }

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
                                Text("AI 破戒情况：")
                                    .font(VigilSettingsTypography.captionMedium)
                                    .foregroundStyle(PulsePalette.amber)
                                    .fixedSize(horizontal: true, vertical: false)
                                inlineMarkdownText(note.violationSummary)
                                    .font(VigilSettingsTypography.caption)
                                    .foregroundStyle(VigilSettingsTheme.rowTitle)
                                    .fixedSize(horizontal: false, vertical: true)
                            }
                        }

                        if !note.suggestion.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                            HStack(alignment: .top, spacing: 6) {
                                Text("加固建议：")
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
                    .padding(10)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(
                        RoundedRectangle(cornerRadius: VigilSettingsRadius.control, style: .continuous)
                            .fill(Color.black.opacity(0.18))
                    )
                }
            }
        }
        .padding(14)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(
            RoundedRectangle(cornerRadius: VigilSettingsRadius.card, style: .continuous)
                .fill(PulsePalette.amber.opacity(0.08))
                .overlay(
                    RoundedRectangle(cornerRadius: VigilSettingsRadius.card, style: .continuous)
                        .stroke(PulsePalette.amber.opacity(0.24), lineWidth: 1)
                )
        )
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

    private func retrospectiveButton(
        title: String,
        icon: String?,
        tint: Color,
        fillOpacity: Double = 0.14,
        solidFill: Color? = nil,
        borderOpacity: Double = 0.30,
        compact: Bool = false,
        action: @escaping () -> Void
    ) -> some View {
        Button(action: action) {
            HStack(spacing: compact ? 4 : 5) {
                if let icon {
                    Image(systemName: icon)
                        .font(VigilSettingsTypography.captionStrong)
                }
                Text(title)
                    .font(compact ? VigilSettingsTypography.captionStrong : VigilSettingsTypography.controlStrong)
                    .lineLimit(1)
            }
            .foregroundStyle(tint)
            .padding(.horizontal, compact ? 9 : 11)
            .padding(.vertical, compact ? 4 : 6)
            .background(
                RoundedRectangle(cornerRadius: compact ? VigilSettingsRadius.inset : VigilSettingsRadius.control, style: .continuous)
                    .fill(solidFill ?? tint.opacity(fillOpacity))
                    .overlay(
                        RoundedRectangle(cornerRadius: compact ? VigilSettingsRadius.inset : VigilSettingsRadius.control, style: .continuous)
                            .stroke(solidFill != nil ? Color.white.opacity(borderOpacity) : tint.opacity(borderOpacity), lineWidth: 1)
                    )
            )
        }
        .buttonStyle(.plain)
        .fixedSize(horizontal: true, vertical: false)
        .focusable(false)
        .focusEffectDisabled()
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

private struct RetrospectiveUsageAuditPillButton: View {
    let usageLabel: String
    let reduceMotion: Bool
    let action: () -> Void

    @State private var isHovered: Bool = false

    var body: some View {
        Button(action: action) {
            HStack(spacing: 5) {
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
                Text("查看全部 AI 用量审计")
                    .font(VigilSettingsTypography.captionMedium)
                    .foregroundStyle(isHovered ? PulsePalette.sky : VigilSettingsTheme.metaText)
                    .lineLimit(1)
                Image(systemName: "arrow.up.right")
                    .font(.system(size: 8.5, weight: .semibold))
                    .foregroundStyle(isHovered ? PulsePalette.sky : VigilSettingsTheme.metaText)
            }
            .padding(.horizontal, 9)
            .padding(.vertical, 3.5)
            .background(
                Capsule(style: .continuous)
                    .fill(isHovered ? PulsePalette.sky.opacity(0.11) : Color.white.opacity(0.05))
                    .overlay(
                        Capsule(style: .continuous)
                            .stroke(
                                isHovered ? PulsePalette.sky.opacity(0.30) : Color.white.opacity(0.08),
                                lineWidth: 1
                            )
                    )
            )
            .contentShape(Capsule(style: .continuous))
        }
        .buttonStyle(.plain)
        .fixedSize(horizontal: true, vertical: false)
        .focusable(false)
        .focusEffectDisabled()
        .onHover { hovering in
            if reduceMotion {
                isHovered = hovering
            } else {
                withAnimation(.easeOut(duration: 0.14)) {
                    isHovered = hovering
                }
            }
        }
        .help("查看全部 AI 用量审计")
    }
}
