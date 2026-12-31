import AppKit
import SwiftUI

// ============================================================================
// ManagedArtifactsView — Vigil「托管与卸载」白盒透明管理中心
//
// 设计与渲染红线：
// 1. 全文件不使用 `.blur(...)` 与 `.compositingGroup()`；
// 2. 无英文 eyebrow/kicker 标签、无渐变文字、无 emoji 图标；
// 3. 所有动画遵循 `@Environment(\.accessibilityReduceMotion)`；
// 4. 所有交互控件带 `.focusable(false)` 和 `.focusEffectDisabled()`；
// 5. 四色语义严格对齐：
//    - 高亮蓝（.primary）：仅高优引导（一键自动迁回历史沉淀）；
//    - 翠绿（emerald）：已生效 / 操作成功；
//    - 暖金（warn / amber）：历史散落项 / 上下文 token 估算提示；
//    - 珊瑚红（coral / .destructive）：危险撤回 / 一键卸载；
//    - 中性灰（.neutral）：刷新、查看原文、取消等次级操作。
// ============================================================================

enum ManagedArtifactsDisplayMode: Equatable, Sendable {
    case full
    case inventoryAndMigration
    case uninstallOnly
}

struct ManagedArtifactsView: View {
    let store: PulseStore
    var showPageHeader: Bool = true
    var displayMode: ManagedArtifactsDisplayMode = .full
    var onUpgradeToL3: ((PolicyRulePrefillDraft) -> Void)? = nil
    var onNarrowPolicyGuard: ((ManagedArtifactItem) -> Void)? = nil
    var onOpenInventory: (() -> Void)? = nil

    @State private var expandedItemIds: Set<String> = []
    @State private var confirmingUninstallItemId: String?
    @State private var dismissedLegacyAuditIds: Set<String> = []

    private var snapshot: ManagedArtifactsSnapshot? {
        store.managedArtifacts
    }

    private var isBusy: Bool {
        store.isManagedArtifactsRefreshing || store.inFlightManagedArtifactAction != nil
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            if showPageHeader {
                SettingsPageHeader(title: "托管与卸载")
            }

            switch displayMode {
            case .full:
                overviewSection

                uninstallCenterSection

                inventorySections
            case .inventoryAndMigration:
                overviewSection

                inventorySections
            case .uninstallOnly:
                uninstallSummarySection

                uninstallCenterSection
            }
        }
        .onAppear {
            if store.isConnected && store.managedArtifacts == nil {
                store.refreshManagedArtifacts()
            }
        }
        .onDisappear {
            confirmingUninstallItemId = nil
        }
        .onChange(of: store.inFlightManagedArtifactAction) { _, next in
            if next != nil {
                confirmingUninstallItemId = nil
            }
        }
    }

    // MARK: - 分组 1：实时盘点与迁回引导

    private var overviewSection: some View {
        let isRefreshing = store.isManagedArtifactsRefreshing
        let isMigrating = store.inFlightManagedArtifactAction == "migrate"

        return VigilSettingsSection("已安装文件", isFirst: true) {
            HStack(alignment: .center, spacing: 16) {
                VStack(alignment: .leading, spacing: 4) {
                    if let snapshot {
                        overviewMetrics(for: snapshot)
                    } else if isRefreshing {
                        HStack(spacing: 8) {
                            ProgressView()
                                .controlSize(.small)
                            Text("正在扫描本机托管状态…")
                                .font(VigilSettingsTypography.rowTitle)
                                .foregroundStyle(VigilSettingsTheme.rowTitle)
                        }
                    } else if !store.isConnected {
                        Text("尚未连接后台服务")
                            .font(VigilSettingsTypography.rowTitle)
                            .foregroundStyle(VigilSettingsTheme.rowTitle)
                        Text("连接后自动盘点本机 Vigil 写入的文件。")
                            .font(VigilSettingsTypography.caption)
                            .foregroundStyle(VigilSettingsTheme.rowDescription)
                    } else {
                        Text("等待扫描 Vigil 写入的文件")
                            .font(VigilSettingsTypography.rowTitle)
                            .foregroundStyle(VigilSettingsTheme.rowTitle)
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)

                VigilActionButton(
                    title: isRefreshing ? "扫描中…" : "重新扫描",
                    icon: isRefreshing ? "hourglass" : "arrow.clockwise",
                    tone: .neutral
                ) {
                    store.refreshManagedArtifacts()
                }
                .disabled(isBusy)
                .opacity(isBusy ? 0.65 : 1.0)
                .layoutPriority(1)
            }
            .padding(.horizontal, 16)
            .padding(.vertical, 12)

            if let snapshot, snapshot.summary.legacyCount > 0 {
                VigilSettingsDivider()

                HStack(alignment: .center, spacing: 12) {
                    HStack(alignment: .top, spacing: 8) {
                        Image(systemName: "exclamationmark.triangle.fill")
                            .font(VigilSettingsTypography.rowTitleStrong)
                            .foregroundStyle(PulsePalette.amber)
                            .frame(width: 18, alignment: .center)
                            .padding(.top, 2)

                        Text("发现旧版本写入的规则或 AGENTS.md 片段，可一键迁移至 ~/.vigil/handbook/（会自动备份）。")
                            .font(VigilSettingsTypography.body)
                            .foregroundStyle(VigilSettingsTheme.bodyEmphasis)
                            .lineSpacing(3)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)

                    VigilActionButton(
                        title: isMigrating ? "迁移中…" : "一键迁移",
                        icon: isMigrating ? "hourglass" : "arrow.uturn.left.circle.fill",
                        tone: .primary
                    ) {
                        store.migrateLegacyManagedArtifacts()
                    }
                    .disabled(isBusy)
                    .opacity(isBusy ? 0.70 : 1.0)
                    .layoutPriority(1)
                }
                .padding(.horizontal, 16)
                .padding(.vertical, 12)
                .background(PulsePalette.amber.opacity(0.06))
            }

            if let feedback = store.managedArtifactsFeedbackMessage, !feedback.isEmpty {
                VigilSettingsDivider()

                HStack(spacing: 8) {
                    Image(
                        systemName: store.managedArtifactsFeedbackIsError
                            ? "exclamationmark.triangle"
                            : "checkmark.circle.fill"
                    )
                    .font(VigilSettingsTypography.controlStrong)

                    Text(feedback)
                        .font(VigilSettingsTypography.control)
                        .fixedSize(horizontal: false, vertical: true)

                    Spacer(minLength: 0)
                }
                .foregroundStyle(
                    store.managedArtifactsFeedbackIsError
                        ? PulsePalette.warn.opacity(0.95)
                        : PulsePalette.emerald.opacity(0.95)
                )
                .padding(.horizontal, 16)
                .padding(.vertical, 12)
            }
        }
    }

    @ViewBuilder
    private func overviewMetrics(for snapshot: ManagedArtifactsSnapshot) -> some View {
        let summary = snapshot.summary
        let effectiveCount = summary.effectiveCount ?? 0
        let attentionCount = summary.attentionCount ?? 0
        let scanSuffix = snapshot.scannedAt > 0
            ? " · 上次扫描 \(formattedTime(snapshot.scannedAt))"
            : ""

        VStack(alignment: .leading, spacing: 4) {
            HStack(alignment: .center, spacing: 6) {
                Circle()
                    .fill(summary.activeCount > 0 ? PulsePalette.emerald : Color.white.opacity(0.45))
                    .frame(width: 6, height: 6)

                Text("已生效 \(summary.activeCount) 项")
                    .font(VigilSettingsTypography.rowTitleStrong)
                    .monospacedDigit()
                    .foregroundStyle(VigilSettingsTheme.rowTitle)
                    .lineLimit(1)

                if effectiveCount > 0 {
                    Text("·")
                        .font(VigilSettingsTypography.body)
                        .foregroundStyle(VigilSettingsTheme.rowDescription)

                    Text("已验证有效 \(effectiveCount)")
                        .font(VigilSettingsTypography.controlStrong)
                        .monospacedDigit()
                        .foregroundStyle(PulsePalette.emerald)
                        .lineLimit(1)
                }

                if attentionCount > 0 {
                    Text("·")
                        .font(VigilSettingsTypography.body)
                        .foregroundStyle(VigilSettingsTheme.rowDescription)

                    Text("待优化 \(attentionCount)")
                        .font(VigilSettingsTypography.controlStrong)
                        .monospacedDigit()
                        .foregroundStyle(PulsePalette.amber)
                        .lineLimit(1)
                        .help("包含规则未生效、误报偏多或长期未触发的规则，建议查看下方统计并调整")
                }
            }

            Text("初始上下文约 \(VigilSettingsFormat.tokens(summary.totalEstimatedTokens, approximate: true))\(scanSuffix)")
                .font(VigilSettingsTypography.caption)
                .monospacedDigit()
                .foregroundStyle(VigilSettingsTheme.rowDescription)
                .help("仅统计每次对话固定加载的规则和文档目录，按需读取的正文不计入。")
        }
    }

    // MARK: - 分组 2：按类型分组的白盒透明清单

    @ViewBuilder
    private var inventorySections: some View {
        if let snapshot {
            if snapshot.items.isEmpty {
                emptyInventorySection
            } else {
                let legacyItems = snapshot.items.filter { $0.category == .legacyRule }
                let fenceItems = snapshot.items.filter { $0.category == .efficiencyFence }
                let scriptItems = snapshot.items.filter {
                    $0.category == .handbookSkill && Self.isExecutableScriptArtifact($0)
                }
                let handbookItems = snapshot.items
                    .filter {
                        ($0.category == .handbookSkill && !Self.isExecutableScriptArtifact($0))
                            || $0.category == .handbookRule
                    }
                    .sorted { lhs, rhs in
                        if lhs.category == rhs.category { return false }
                        return lhs.category == .handbookSkill
                    }
                let policyItems = snapshot.items.filter { $0.category == .policyGuard }
                let contextPolicyItems = snapshot.items.filter { $0.category == .contextPolicy }
                let hookAndAgentItems = snapshot.items.filter {
                    $0.category == .hook || $0.category == .launchAgent
                }

                if !legacyItems.isEmpty {
                    artifactSection(
                        title: "旧位置文件（建议移回统一目录）",
                        items: legacyItems,
                        actionLabel: "撤回",
                        categoryForBatchClear: .legacyRule
                    )
                }

                if !fenceItems.isEmpty {
                    artifactSection(
                        title: "全局规则文件",
                        items: fenceItems,
                        actionLabel: "撤回",
                        categoryForBatchClear: .efficiencyFence
                    )
                }

                if !handbookItems.isEmpty {
                    artifactSection(
                        title: "参考文档",
                        items: handbookItems,
                        actionLabel: "移除",
                        categoryForBatchClear: nil
                    )
                }

                if !scriptItems.isEmpty {
                    artifactSection(
                        title: "工作流 Skill",
                        items: scriptItems,
                        actionLabel: "卸载 Skill",
                        categoryForBatchClear: nil
                    )
                }

                if !policyItems.isEmpty {
                    artifactSection(
                        title: "命令拦截规则",
                        items: policyItems,
                        actionLabel: "移除",
                        categoryForBatchClear: .policyGuard
                    )
                }

                if !contextPolicyItems.isEmpty {
                    artifactSection(
                        title: Self.categoryDisplayName(for: .contextPolicy),
                        items: contextPolicyItems,
                        actionLabel: "还原",
                        categoryForBatchClear: .contextPolicy
                    )
                }

                if !hookAndAgentItems.isEmpty {
                    artifactSection(
                        title: "Hook 与后台服务",
                        items: hookAndAgentItems,
                        actionLabel: "卸载",
                        categoryForBatchClear: nil
                    )
                }
            }
        }
    }

    private var emptyInventorySection: some View {
        VigilSettingsSection("Vigil 写入的文件") {
            HStack(alignment: .center, spacing: 10) {
                Image(systemName: "checkmark.shield.fill")
                    .font(VigilSettingsTypography.cardTitle)
                    .foregroundStyle(PulsePalette.emerald)
                    .frame(width: 20, alignment: .center)

                Text("当前未向其他工具写入任何配置")
                    .font(VigilSettingsTypography.rowTitleStrong)
                    .foregroundStyle(PulsePalette.emerald)

                Spacer(minLength: 0)
            }
            .padding(.horizontal, 16)
            .padding(.vertical, 11)
        }
    }

    private func hasPendingAttention(in items: [ManagedArtifactItem]) -> Bool {
        items.contains { item in
            if item.category == .legacyRule || item.status == .legacy {
                return true
            }
            if let finding = store.legacyAuditFinding(forArtifact: item),
               !dismissedLegacyAuditIds.contains(finding.id) {
                return true
            }
            if let eff = item.effectiveness,
               eff.status == .violated || eff.status == .highNoise {
                return true
            }
            return false
        }
    }

    private func artifactSection(
        title: String,
        items: [ManagedArtifactItem],
        actionLabel: String,
        categoryForBatchClear: ManagedArtifactCategory?
    ) -> some View {
        let removableItems = items.filter(\.removable)
        let batchActionKey = categoryForBatchClear.map { "category:\($0.rawValue)" }
        let isBatchInFlight = batchActionKey != nil && store.inFlightManagedArtifactAction == batchActionKey
        let totalTokens = items.reduce(0) { $0 + max(0, $1.estimatedTokens ?? 0) }
        let summaryText = totalTokens > 0
            ? "\(items.count) 项 · \(VigilSettingsFormat.tokens(totalTokens, approximate: true))"
            : "\(items.count) 项"
        let needsAttention = hasPendingAttention(in: items)

        return VigilCollapsibleSection(
            title,
            summary: summaryText,
            badge: needsAttention ? "待处理" : nil,
            badgeTint: PulsePalette.amber,
            defaultExpanded: needsAttention
        ) {
            if let categoryForBatchClear, removableItems.count > 1 {
                HStack(spacing: 10) {
                    Text("\(removableItems.count) 项支持整类\(actionLabel)")
                        .font(VigilSettingsTypography.caption)
                        .monospacedDigit()
                        .foregroundStyle(VigilSettingsTheme.metaText)

                    Spacer(minLength: 0)

                    VigilActionButton(
                        title: isBatchInFlight ? "清理中…" : "整类\(actionLabel)",
                        icon: isBatchInFlight ? "hourglass" : "trash",
                        tone: .neutral,
                        compact: true
                    ) {
                        store.uninstallManagedArtifacts(category: categoryForBatchClear)
                    }
                    .disabled(isBusy)
                    .opacity(isBusy ? 0.60 : 1.0)
                }
                .padding(.horizontal, 16)
                .padding(.vertical, 8)

                VigilSettingsDivider()
            }

            ForEach(Array(items.enumerated()), id: \.element.id) { index, item in
                if index > 0 {
                    VigilSettingsDivider()
                }
                artifactRow(item, actionLabel: actionLabel)
            }
        }
    }

    private func artifactRowTooltip(for item: ManagedArtifactItem, shownPath: String) -> String {
        var parts: [String] = []
        if let prefix = metadataPrefix(for: item) {
            parts.append(prefix)
        }
        if !item.description.isEmpty {
            parts.append(item.description)
        }
        if !shownPath.isEmpty {
            parts.append("位置：\(Self.annotatedPath(shownPath))")
        }
        if let lines = item.lineCount, lines > 0 {
            parts.append("\(lines) 行")
        }
        return parts.joined(separator: "\n")
    }

    private func artifactRow(_ item: ManagedArtifactItem, actionLabel: String) -> some View {
        let isExpanded = expandedItemIds.contains(item.id)
        let itemActionKey = "item:\(item.id)"
        let isItemInFlight = store.inFlightManagedArtifactAction == itemActionKey
        let shownPath = nonEmpty(item.displayPath) ?? item.targetPath
        let canPreview = nonEmpty(item.preview) != nil || !shownPath.isEmpty
        let isScriptFlow = Self.isExecutableScriptArtifact(item)
        let resolvedActionLabel = isScriptFlow ? "卸载 Skill" : actionLabel
        let rowTooltip = artifactRowTooltip(for: item, shownPath: shownPath)

        return VStack(alignment: .leading, spacing: 7) {
            HStack(alignment: .center, spacing: 10) {
                HStack(alignment: .center, spacing: 7) {
                    if let sourceId = nonEmpty(item.sourceId) {
                        AgentLogoView(agentType: sourceId, isProcessing: false, size: 15)
                    } else if item.category == .contextPolicy {
                        Image(systemName: Self.categoryIcon(for: .contextPolicy))
                            .font(VigilSettingsTypography.captionStrong)
                            .foregroundStyle(PulsePalette.sky)
                            .frame(width: 15, height: 15)
                    }

                    Text(item.title.isEmpty ? item.id : item.title)
                        .font(VigilSettingsTypography.rowTitleStrong)
                        .foregroundStyle(VigilSettingsTheme.rowTitle)
                        .lineLimit(1)
                        .truncationMode(.tail)

                    if item.category == .contextPolicy {
                        VigilSoftTag(
                            title: Self.categoryDisplayName(for: .contextPolicy),
                            tint: PulsePalette.sky,
                            fillOpacity: 0.12,
                            icon: Self.categoryIcon(for: .contextPolicy)
                        )
                    }

                    statusTag(for: item)

                    if item.scope == .project {
                        VigilSoftTag(title: scopeLabel(for: item))
                    }

                    if let tok = item.estimatedTokens, tok > 0 {
                        Text(VigilSettingsFormat.tokens(tok, approximate: true))
                            .font(VigilSettingsTypography.codeMedium)
                            .monospacedDigit()
                            .foregroundStyle(PulsePalette.warn)
                            .fixedSize(horizontal: true, vertical: false)
                    }

                    if canPreview {
                        VigilDisclosureLink(
                            title: isScriptFlow
                                ? (isExpanded ? "收起 Skill" : "查看 Skill")
                                : (isExpanded ? "收起原文" : "查看原文"),
                            isExpanded: isExpanded
                        ) {
                            togglePreview(item.id)
                        }
                        .fixedSize(horizontal: true, vertical: false)
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .contentShape(Rectangle())
                .help(rowTooltip)

                if item.removable {
                    let isConfirmingThisRow = confirmingUninstallItemId == item.id
                    VigilActionButton(
                        title: isItemInFlight ? "处理中…" : (isConfirmingThisRow ? "收起确认" : resolvedActionLabel),
                        icon: isItemInFlight ? "hourglass" : (isConfirmingThisRow ? "xmark" : "arrow.uturn.backward"),
                        tone: item.category == .legacyRule ? .destructive : .neutral,
                        compact: true
                    ) {
                        confirmingUninstallItemId = isConfirmingThisRow ? nil : item.id
                    }
                    .disabled(isBusy)
                    .opacity(isBusy ? 0.60 : 1.0)
                    .layoutPriority(1)
                } else {
                    Text("只读")
                        .font(VigilSettingsTypography.caption)
                        .foregroundStyle(VigilSettingsTheme.metaText)
                        .fixedSize(horizontal: true, vertical: false)
                        .layoutPriority(1)
                }
            }

            if let eff = item.effectiveness {
                effectivenessBar(eff, item: item)
            }

            if let finding = store.legacyAuditFinding(forArtifact: item),
               !dismissedLegacyAuditIds.contains(finding.id) {
                legacyAuditFindingBanner(finding, item: item)
            }

            if item.removable && confirmingUninstallItemId == item.id {
                singleItemUninstallConfirmBanner(item, actionLabel: resolvedActionLabel)
            }

            if isExpanded {
                artifactPreviewBlock(item, shownPath: shownPath)
            }
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 10)
        .background(item.category == .legacyRule ? PulsePalette.amber.opacity(0.035) : Color.clear)
    }

    private func legacyAuditFindingBanner(
        _ finding: LegacyAssetAuditFinding,
        item: ManagedArtifactItem
    ) -> some View {
        let isWarn = finding.severity.lowercased() == "warn"
        let accent: Color = isWarn ? PulsePalette.amber : PulsePalette.sky
        let fillTint: Color = accent.opacity(0.08)
        let strokeTint: Color = accent.opacity(0.24)
        let reasonText = nonEmpty(finding.reason) ?? "该存量规则已纳入 v2 复检关注清单"
        let narrowPattern = nonEmpty(finding.suggestedNarrowPattern)
        let isAuditInFlight = store.inFlightLegacyAuditIds.contains(finding.id)

        return VStack(alignment: .leading, spacing: 8) {
            HStack(alignment: .top, spacing: 8) {
                Image(systemName: isWarn ? "exclamationmark.triangle.fill" : "info.circle.fill")
                    .font(VigilSettingsTypography.controlStrong)
                    .foregroundStyle(accent)
                    .padding(.top, 1)

                VStack(alignment: .leading, spacing: 3) {
                    Text("规则有新版本可复查")
                        .font(VigilSettingsTypography.captionStrong)
                        .foregroundStyle(accent)

                    Text(reasonText)
                        .font(VigilSettingsTypography.caption)
                        .foregroundStyle(VigilSettingsTheme.bodyEmphasis)
                        .fixedSize(horizontal: false, vertical: true)

                    if let narrowPattern {
                        VStack(alignment: .leading, spacing: 4) {
                            Text("建议收窄目标正则：")
                                .font(VigilSettingsTypography.caption)
                                .foregroundStyle(VigilSettingsTheme.metaText)

                            Text(narrowPattern)
                                .font(VigilSettingsTypography.code)
                                .foregroundStyle(VigilSettingsTheme.bodyEmphasis)
                                .lineLimit(nil)
                                .fixedSize(horizontal: false, vertical: true)
                                .textSelection(.enabled)
                                .padding(.horizontal, 8)
                                .padding(.vertical, 6)
                                .frame(maxWidth: .infinity, alignment: .leading)
                                .background(
                                    RoundedRectangle(cornerRadius: VigilSettingsRadius.inset, style: .continuous)
                                        .fill(VigilSettingsTheme.codeSurface)
                                )
                                .overlay(
                                    RoundedRectangle(cornerRadius: VigilSettingsRadius.inset, style: .continuous)
                                        .stroke(VigilSettingsTheme.groupBorder, lineWidth: 0.5)
                                )
                        }
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
            }

            HStack(spacing: 8) {
                Spacer(minLength: 0)

                VigilActionButton(
                    title: "保留不动",
                    tone: .neutral,
                    compact: true
                ) {
                    _ = dismissedLegacyAuditIds.insert(finding.id)
                    store.keepLegacyAuditFinding(finding)
                }
                .disabled(isAuditInFlight)
                .opacity(isAuditInFlight ? 0.6 : 1.0)

                if finding.suggestedAction == "narrow" {
                    if let narrowPattern {
                        VigilActionButton(
                            title: isAuditInFlight ? "收窄中…" : "一键收窄",
                            icon: isAuditInFlight ? "hourglass" : "scope",
                            tone: .accent,
                            compact: true
                        ) {
                            store.narrowLegacyAuditFinding(finding, narrowPattern: narrowPattern)
                        }
                        .disabled(isBusy || isAuditInFlight)
                        .opacity((isBusy || isAuditInFlight) ? 0.6 : 1.0)

                        VigilGhostLinkButton(
                            title: "编辑",
                            icon: "pencil"
                        ) {
                            routeToNarrow(for: item)
                        }
                        .disabled(isBusy || isAuditInFlight)
                        .opacity((isBusy || isAuditInFlight) ? 0.55 : 1.0)
                    } else {
                        VigilActionButton(
                            title: "去收窄",
                            icon: "scope",
                            tone: .accent,
                            compact: true
                        ) {
                            routeToNarrow(for: item)
                        }
                        .disabled(isBusy || isAuditInFlight)
                        .opacity((isBusy || isAuditInFlight) ? 0.6 : 1.0)
                    }
                }

                VigilActionButton(
                    title: "确认卸载",
                    icon: "trash",
                    tone: .destructive,
                    compact: true
                ) {
                    guard item.removable else { return }
                    confirmingUninstallItemId = item.id
                }
                .disabled(isBusy || isAuditInFlight || !item.removable)
                .opacity((isBusy || isAuditInFlight || !item.removable) ? 0.55 : 1.0)
            }
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 8)
        .background(
            RoundedRectangle(cornerRadius: VigilSettingsRadius.inset, style: .continuous)
                .fill(fillTint)
                .overlay(
                    RoundedRectangle(cornerRadius: VigilSettingsRadius.inset, style: .continuous)
                        .stroke(strokeTint, lineWidth: 1)
                )
        )
    }

    private func routeToNarrow(for item: ManagedArtifactItem) {
        let route = Self.narrowActionRoute(
            for: item,
            persistedRules: store.approvalAudit.persistedRules
        )
        switch route {
        case .rulesWorkbench:
            onNarrowPolicyGuard?(item)
        case .openFile(let fileURL):
            AgentInstructionFileResolver.openFileURL(fileURL)
        case .togglePreview:
            togglePreview(item.id)
        }
    }

    private func artifactPreviewBlock(_ item: ManagedArtifactItem, shownPath: String) -> some View {
        let previewText = nonEmpty(item.preview) ?? "（当前项未附带明文片段）"

        return VStack(alignment: .leading, spacing: 6) {
            if !item.description.isEmpty {
                Text(item.description)
                    .font(VigilSettingsTypography.caption)
                    .foregroundStyle(VigilSettingsTheme.rowDescription)
                    .fixedSize(horizontal: false, vertical: true)
            }

            HStack(spacing: 8) {
                Text("目标位置")
                    .font(VigilSettingsTypography.captionMedium)
                    .foregroundStyle(VigilSettingsTheme.metaText)

                Text(shownPath.isEmpty ? "未知路径" : Self.annotatedPath(shownPath))
                    .font(VigilSettingsTypography.code)
                    .foregroundStyle(VigilSettingsTheme.bodyEmphasis)
                    .lineLimit(1)
                    .truncationMode(.middle)

                Spacer(minLength: 4)

                if !shownPath.isEmpty {
                    VigilGhostLinkButton(title: "复制路径", icon: "doc.on.doc") {
                        store.copyToClipboard(shownPath, toast: "路径已复制")
                    }
                }

                if nonEmpty(item.preview) != nil {
                    VigilGhostLinkButton(title: "复制原文", icon: "doc.on.clipboard") {
                        store.copyToClipboard(previewText, toast: "原文已复制")
                    }
                }

                if let updatedAt = item.updatedAt, updatedAt > 0 {
                    Text(formattedTime(updatedAt))
                        .font(VigilSettingsTypography.code)
                        .monospacedDigit()
                        .foregroundStyle(VigilSettingsTheme.metaText)
                }
            }

            Text(previewText)
                .font(VigilSettingsTypography.code)
                .foregroundStyle(VigilSettingsTheme.bodyEmphasis)
                .lineSpacing(3)
                .fixedSize(horizontal: false, vertical: true)
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(10)
                .background(
                    RoundedRectangle(cornerRadius: VigilSettingsRadius.control, style: .continuous)
                        .fill(VigilSettingsTheme.codeSurface)
                )
        }
        .padding(.top, 4)
    }

    private func singleItemUninstallConfirmBanner(
        _ item: ManagedArtifactItem,
        actionLabel: String
    ) -> some View {
        let titleText = nonEmpty(item.title) ?? item.id
        let shownPath = nonEmpty(item.displayPath) ?? item.targetPath

        return VStack(alignment: .leading, spacing: 8) {
            HStack(alignment: .center, spacing: 10) {
                Image(systemName: "exclamationmark.triangle.fill")
                    .font(VigilSettingsTypography.controlStrong)
                    .foregroundStyle(PulsePalette.coral)

                VStack(alignment: .leading, spacing: 2) {
                    Text("确认\(actionLabel)「\(titleText)」？")
                        .font(VigilSettingsTypography.controlStrong)
                        .foregroundStyle(PulsePalette.coral)
                        .lineLimit(1)
                        .truncationMode(.tail)

                    Text(shownPath.isEmpty
                        ? "移除前将自动备份到 ~/.vigil/backups/，可在备份目录找回。"
                        : "将从 \(Self.annotatedPath(shownPath)) 移除，改动前自动备份到 ~/.vigil/backups/。")
                        .font(VigilSettingsTypography.caption)
                        .foregroundStyle(VigilSettingsTheme.rowDescription)
                        .lineLimit(2)
                        .truncationMode(.middle)
                }
                .frame(maxWidth: .infinity, alignment: .leading)

                HStack(spacing: 8) {
                    VigilActionButton(
                        title: "取消",
                        tone: .neutral,
                        compact: true
                    ) {
                        confirmingUninstallItemId = nil
                    }

                    VigilActionButton(
                        title: "确认\(actionLabel)",
                        icon: "trash",
                        tone: .destructive,
                        compact: true
                    ) {
                        confirmingUninstallItemId = nil
                        store.uninstallManagedArtifact(id: item.id)
                    }
                    .disabled(isBusy)
                }
                .layoutPriority(1)
            }
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 8)
        .background(
            RoundedRectangle(cornerRadius: VigilSettingsRadius.inset, style: .continuous)
                .fill(PulsePalette.coral.opacity(0.08))
                .overlay(
                    RoundedRectangle(cornerRadius: VigilSettingsRadius.inset, style: .continuous)
                        .stroke(PulsePalette.coral.opacity(0.28), lineWidth: 1)
                )
        )
    }

    @ViewBuilder
    private func effectivenessBar(
        _ eff: ArtifactEffectivenessReport,
        item: ManagedArtifactItem
    ) -> some View {
        let statusColor = effectivenessStatusColor(eff.status)
        let badgeText = nonEmpty(eff.badgeLabel) ?? defaultEffectivenessBadgeLabel(eff.status)
        let suggestion = ArtifactEffectivenessAction(rawValue: eff.suggestedAction)
        let isActionDisabled = isBusy || (suggestion == .uninstallDormant && !item.removable)

        HStack(alignment: .center, spacing: 8) {
            HStack(spacing: 4) {
                Circle()
                    .fill(statusColor)
                    .frame(width: 6, height: 6)

                Text(badgeText)
                    .font(VigilSettingsTypography.captionStrong)
                    .foregroundStyle(statusColor)
                    .lineLimit(1)
                    .fixedSize(horizontal: true, vertical: false)
            }

            if !eff.detail.isEmpty {
                Text(eff.detail)
                    .font(VigilSettingsTypography.caption)
                    .foregroundStyle(VigilSettingsTheme.rowDescription)
                    .lineLimit(2)
                    .truncationMode(.tail)
                    .fixedSize(horizontal: false, vertical: true)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .help(eff.detail)
            } else {
                Spacer(minLength: 0)
            }

            if let suggestion {
                EffectivenessSuggestionButton(
                    title: suggestion.title,
                    icon: suggestion.icon,
                    tint: suggestion.tint,
                    tooltip: suggestion.tooltip(for: item),
                    isDisabled: isActionDisabled
                ) {
                    handleEffectivenessSuggestion(suggestion, for: item)
                }
            }
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 8)
        .background(
            RoundedRectangle(cornerRadius: VigilSettingsRadius.inset, style: .continuous)
                .fill(VigilSettingsTheme.insetSurface)
        )
    }

    private func handleEffectivenessSuggestion(
        _ suggestion: ArtifactEffectivenessAction,
        for item: ManagedArtifactItem
    ) {
        switch suggestion {
        case .upgradeL3:
            if let draft = PolicyRulePrefillBuilder.fromManagedArtifact(item) {
                onUpgradeToL3?(draft)
            }
        case .narrowOrRemove:
            routeToNarrow(for: item)
        case .uninstallDormant:
            guard item.removable else { return }
            confirmingUninstallItemId = item.id
        }
    }

    static func narrowActionRoute(
        for item: ManagedArtifactItem,
        persistedRules: [PersistedCommandGuardSummary]
    ) -> ArtifactNarrowActionRoute {
        if item.category == .policyGuard
            || PolicyRuleArtifactMatcher.matchRule(for: item, in: persistedRules) != nil {
            return .rulesWorkbench
        }
        let rawPath = (item.targetPath.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            ? item.displayPath
            : item.targetPath).trimmingCharacters(in: .whitespacesAndNewlines)
        if !rawPath.isEmpty {
            let expanded = (rawPath as NSString).expandingTildeInPath
            return .openFile(URL(fileURLWithPath: expanded))
        }
        return .togglePreview
    }

    private func effectivenessStatusColor(_ status: ArtifactEffectivenessStatus) -> Color {
        switch status {
        case .effective:
            return PulsePalette.emerald
        case .violated:
            return PulsePalette.coral
        case .highNoise:
            return PulsePalette.amber
        case .dormant:
            return VigilSettingsTheme.metaText
        case .observing:
            return PulsePalette.sky
        }
    }

    private func defaultEffectivenessBadgeLabel(_ status: ArtifactEffectivenessStatus) -> String {
        switch status {
        case .effective: return "已验证有效"
        case .violated: return "规则未生效"
        case .highNoise: return "误报偏多"
        case .dormant: return "长期未触发"
        case .observing: return "观察中"
        }
    }

    @ViewBuilder
    private func statusTag(for item: ManagedArtifactItem) -> some View {
        switch item.status {
        case .active:
            EmptyView()
        case .legacy:
            VigilStatusBadge(title: "待迁移", tint: PulsePalette.amber)
        case .missing:
            VigilStatusBadge(title: "目标缺失", tint: PulsePalette.warn)
        }
    }

    private func metadataPrefix(for item: ManagedArtifactItem) -> String? {
        var parts: [String] = []
        if let origin = nonEmpty(item.origin) {
            parts.append(origin)
        }
        parts.append(scopeLabel(for: item))
        return parts.isEmpty ? nil : parts.joined(separator: " · ")
    }

    private func scopeLabel(for item: ManagedArtifactItem) -> String {
        if item.scope == .project {
            return nonEmpty(item.projectName).map { "项目 · \($0)" } ?? "项目"
        }
        return "全局"
    }

    // MARK: - 分组 3：安全卸载中心

    private var uninstallSummarySection: some View {
        VigilSettingsSection("Vigil 写入的文件", isFirst: true) {
            HStack(alignment: .center, spacing: 12) {
                VStack(alignment: .leading, spacing: 3) {
                    if let snapshot {
                        let legacyCount = snapshot.summary.legacyCount
                        let summaryText = legacyCount > 0
                            ? "已安装 \(snapshot.summary.activeCount) 项 · 待迁移旧版 \(legacyCount) 项"
                            : "已安装 \(snapshot.summary.activeCount) 项"
                        Text(summaryText)
                            .font(VigilSettingsTypography.rowTitleStrong)
                            .monospacedDigit()
                            .foregroundStyle(VigilSettingsTheme.rowTitle)
                    } else if store.isManagedArtifactsRefreshing {
                        HStack(spacing: 8) {
                            ProgressView()
                                .controlSize(.small)
                            Text("正在扫描本机托管状态…")
                                .font(VigilSettingsTypography.rowTitle)
                                .foregroundStyle(VigilSettingsTheme.rowTitle)
                        }
                    } else if !store.isConnected {
                        Text("连接后查看本机 Vigil 写入的文件明细")
                            .font(VigilSettingsTypography.rowTitle)
                            .foregroundStyle(VigilSettingsTheme.rowTitle)
                    } else {
                        Text("等待扫描 Vigil 写入的文件")
                            .font(VigilSettingsTypography.rowTitle)
                            .foregroundStyle(VigilSettingsTheme.rowTitle)
                    }

                    Text("规则、文档与旧版迁移盘点已移至「审计与成效中心 → 本机清理」。")
                        .font(VigilSettingsTypography.caption)
                        .foregroundStyle(VigilSettingsTheme.rowDescription)
                }
                .frame(maxWidth: .infinity, alignment: .leading)

                if let onOpenInventory {
                    VigilGhostLinkButton(title: "前往本机清理盘点明细 →", icon: nil) {
                        onOpenInventory()
                    }
                    .layoutPriority(1)
                }
            }
            .padding(.horizontal, 16)
            .padding(.vertical, 12)
        }
    }

    @ViewBuilder
    private var uninstallCenterSection: some View {
        let isExternalUninstalling = store.inFlightManagedArtifactAction == "all:external_only"
        let isPurging = store.inFlightManagedArtifactAction == "all:purge_local_data"

        VigilSettingsSection("一键卸载") {
            VigilSettingsRow(
                title: "移除全部 Vigil 写入的配置",
                description: "移除全部 Hook 与写入的规则，保留本地历史与文档",
                tooltip: "移除前自动备份至 ~/.vigil/backups/；保留 ~/.vigil/handbook/ 手册与本地历史数据库。"
            ) {
                TwoStepDangerousActionControl(
                    idleTitle: "移除全部写入配置",
                    confirmTitle: "确认移除配置",
                    inFlightTitle: "移除中…",
                    isInFlight: isExternalUninstalling,
                    isDisabled: isBusy
                ) {
                    store.uninstallAllManagedArtifacts(mode: .externalOnly)
                }
            }
        }

        VigilCollapsibleSection(
            "高级清理：删除全部本地历史数据",
            summary: "永久清空本地数据库与手册",
            topPadding: 10
        ) {
            VigilSettingsRow(
                title: "删除全部 Vigil 本地数据",
                description: "移除全部写入的配置并永久删除本地数据（不可恢复）",
                tooltip: "永久删除 ~/.vigil/、~/.agentpulse/ 与 ~/.smartflow/trace.db 中的全部本地历史数据。"
            ) {
                TwoStepDangerousActionControl(
                    idleTitle: "删除全部本地数据",
                    confirmTitle: "确认永久删除",
                    inFlightTitle: "删除中…",
                    isInFlight: isPurging,
                    isDisabled: isBusy
                ) {
                    store.uninstallAllManagedArtifacts(mode: .purgeLocalData)
                }
            }
        }
    }

    // MARK: - Helpers

    static func categoryDisplayName(for category: ManagedArtifactCategory) -> String {
        switch category {
        case .hook: return "Hook 与后台服务"
        case .efficiencyFence: return "全局规则文件"
        case .handbookSkill: return "工作流 Skill"
        case .handbookRule: return "参考文档"
        case .policyGuard: return "命令拦截规则"
        case .launchAgent: return "后台服务"
        case .contextPolicy: return "自动整理配置"
        case .legacyRule: return "旧位置文件"
        }
    }

    static func categoryIcon(for category: ManagedArtifactCategory) -> String {
        switch category {
        case .hook: return "point.3.connected.trianglepath.dotted"
        case .efficiencyFence: return "doc.text"
        case .handbookSkill: return "terminal"
        case .handbookRule: return "book.closed"
        case .policyGuard: return "shield.lefthalf.filled"
        case .launchAgent: return "gearshape.2"
        case .contextPolicy: return "slider.horizontal.3"
        case .legacyRule: return "exclamationmark.triangle"
        }
    }

    static func directoryRoleAnnotation(for path: String) -> String? {
        let lower = path.lowercased()
        if lower.contains("/.vigil/handbook") || lower.hasPrefix("~/.vigil/handbook") {
            return "（Vigil 手册目录）"
        }
        if lower.contains("/.vigil/backups") || lower.hasPrefix("~/.vigil/backups") {
            return "（Vigil 备份目录）"
        }
        if lower.contains("/.vigil/rules") || lower.contains("/.vigil/policies") || lower.hasPrefix("~/.vigil/rules") {
            return "（Vigil 规则目录）"
        }
        if lower.contains("/.vigil/") || lower == "~/.vigil" || lower.hasPrefix("~/.vigil/") {
            return "（Vigil 数据目录）"
        }
        if lower.contains("/.agentpulse/") || lower == "~/.agentpulse" || lower.hasPrefix("~/.agentpulse/") {
            return "（旧版数据目录）"
        }
        if lower.contains("/.smartflow/") || lower == "~/.smartflow" || lower.hasPrefix("~/.smartflow/") {
            return "（旧版规则目录）"
        }
        return nil
    }

    static func annotatedPath(_ path: String) -> String {
        guard let note = directoryRoleAnnotation(for: path) else { return path }
        return "\(path) \(note)"
    }

    static func isExecutableScriptArtifact(_ item: ManagedArtifactItem) -> Bool {
        if item.id.hasPrefix("managed-skill:") {
            return true
        }
        guard item.category == .handbookSkill else { return false }
        let path = (item.displayPath.isEmpty ? item.targetPath : item.displayPath).lowercased()
        let title = item.title.lowercased()
        if path.contains("vigil-handbook") || title.contains("vigil-handbook") {
            return false
        }
        if path.contains("skills/vigil-") || title.contains("vigil-") {
            return true
        }
        return false
    }

    static func handbookSkillTagMeta(for item: ManagedArtifactItem) -> (title: String, tint: Color)? {
        guard item.category == .handbookSkill else { return nil }
        if isExecutableScriptArtifact(item) {
            return ("工作流 Skill", PulsePalette.violet)
        }
        return ("项目手册", PulsePalette.emerald)
    }

    private func togglePreview(_ itemId: String) {
        if expandedItemIds.contains(itemId) {
            expandedItemIds.remove(itemId)
        } else {
            expandedItemIds.insert(itemId)
        }
    }

    private func nonEmpty(_ value: String?) -> String? {
        guard let trimmed = value?.trimmingCharacters(in: .whitespacesAndNewlines), !trimmed.isEmpty else {
            return nil
        }
        return trimmed
    }

    private func displayRoot(_ raw: String) -> String {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        return trimmed.isEmpty ? "~/.vigil" : trimmed
    }

    private func displayPathOrDefault(_ raw: String, fallback: String) -> String {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        return trimmed.isEmpty ? fallback : trimmed
    }

    private func formattedTime(_ rawTimestamp: Double) -> String {
        guard rawTimestamp > 0 else { return "--" }
        let epochMs = rawTimestamp > 1_000_000_000_000 ? Int64(rawTimestamp) : Int64(rawTimestamp * 1000.0)
        return VigilSettingsFormat.shortDateTime(epochMs)
    }
}

// MARK: - 轻量行内控件

/// 与 `VigilTwoStepResetControl` 同源的两步确认危险操作控件（支持自定义文案与进行中态，统一使用 `VigilSettingsMotion`）。
private struct TwoStepDangerousActionControl: View {
    let idleTitle: String
    let confirmTitle: String
    let inFlightTitle: String
    let isInFlight: Bool
    let isDisabled: Bool
    let onConfirm: () -> Void

    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var isConfirming: Bool = false
    @State private var autoCancelTask: Task<Void, Never>?

    var body: some View {
        HStack(spacing: 8) {
            if isInFlight {
                VigilActionButton(
                    title: inFlightTitle,
                    icon: "hourglass",
                    tone: .destructive
                ) {}
                .disabled(true)
                .opacity(0.75)
            } else if isConfirming {
                VigilActionButton(
                    title: "取消",
                    tone: .neutral
                ) {
                    cancelConfirming()
                }
                .disabled(isDisabled)

                VigilActionButton(
                    title: confirmTitle,
                    icon: "exclamationmark.triangle.fill",
                    tone: .destructive
                ) {
                    performAction()
                }
                .disabled(isDisabled)
                .opacity(isDisabled ? 0.65 : 1.0)
            } else {
                VigilActionButton(
                    title: idleTitle,
                    icon: "trash",
                    tone: .destructive
                ) {
                    enterConfirming()
                }
                .disabled(isDisabled)
                .opacity(isDisabled ? 0.60 : 1.0)
            }
        }
        .animation(
            reduceMotion
                ? VigilSettingsMotion.hover
                : VigilSettingsMotion.stateChange,
            value: isConfirming
        )
        .onDisappear {
            autoCancelTask?.cancel()
            autoCancelTask = nil
        }
    }

    private func enterConfirming() {
        autoCancelTask?.cancel()
        isConfirming = true
        autoCancelTask = Task { @MainActor in
            try? await Task.sleep(nanoseconds: 4_000_000_000)
            guard !Task.isCancelled else { return }
            isConfirming = false
            autoCancelTask = nil
        }
    }

    private func cancelConfirming() {
        autoCancelTask?.cancel()
        autoCancelTask = nil
        isConfirming = false
    }

    private func performAction() {
        autoCancelTask?.cancel()
        autoCancelTask = nil
        isConfirming = false
        onConfirm()
    }
}

enum ArtifactEffectivenessAction: String, Equatable, Sendable {
    case upgradeL3 = "upgrade_l3"
    case narrowOrRemove = "narrow_or_remove"
    case uninstallDormant = "uninstall_dormant"

    init?(rawValue: String?) {
        guard let trimmed = rawValue?.trimmingCharacters(in: .whitespacesAndNewlines),
              !trimmed.isEmpty,
              let resolved = Self(rawValue: trimmed) else {
            return nil
        }
        self = resolved
    }

    var title: String {
        switch self {
        case .upgradeL3:
            return "转为执行前拦截"
        case .narrowOrRemove:
            return "建议收窄"
        case .uninstallDormant:
            return "可卸载减负"
        }
    }

    var icon: String? {
        switch self {
        case .upgradeL3, .narrowOrRemove:
            return "arrow.up.right"
        case .uninstallDormant:
            return nil
        }
    }

    var tint: Color {
        switch self {
        case .upgradeL3:
            return PulsePalette.coral
        case .narrowOrRemove:
            return PulsePalette.amber
        case .uninstallDormant:
            return VigilSettingsTheme.rowDescription
        }
    }

    func tooltip(for item: ManagedArtifactItem) -> String {
        switch self {
        case .upgradeL3:
            return "前往「防误操作与规则 → 自定义规则」并预填命令拦截规则草稿"
        case .narrowOrRemove:
            if item.category == .policyGuard {
                return "前往「防误操作与规则 → 自定义规则」定位并收窄对应拦截规则"
            }
            return "打开对应项目手册以收窄或精简规则范围"
        case .uninstallDormant:
            return item.removable
                ? "触发单条卸载二次确认，移除长期未触发项"
                : "当前项为只读托管，暂不支持卸载"
        }
    }
}

enum ArtifactNarrowActionRoute: Equatable {
    case rulesWorkbench
    case openFile(URL)
    case togglePreview
}

private struct EffectivenessSuggestionButton: View {
    let title: String
    var icon: String? = nil
    let tint: Color
    let tooltip: String
    let isDisabled: Bool
    let action: () -> Void

    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var isHovered = false

    var body: some View {
        Button(action: action) {
            HStack(spacing: 4) {
                if let icon {
                    Image(systemName: icon)
                        .font(VigilSettingsTypography.captionStrong)
                }
                Text(title)
                    .font(VigilSettingsTypography.captionStrong)
                    .lineLimit(1)
            }
            .foregroundStyle(tint.opacity(isDisabled ? 0.50 : (isHovered ? 1.0 : 0.92)))
            .padding(.horizontal, 8)
            .padding(.vertical, 4)
            .background(
                RoundedRectangle(cornerRadius: VigilSettingsRadius.inset, style: .continuous)
                    .fill(tint.opacity(isHovered && !isDisabled ? 0.20 : 0.12))
                    .overlay(
                        RoundedRectangle(cornerRadius: VigilSettingsRadius.inset, style: .continuous)
                            .stroke(tint.opacity(isHovered && !isDisabled ? 0.42 : 0.20), lineWidth: 1)
                    )
            )
        }
        .buttonStyle(.plain)
        .fixedSize(horizontal: true, vertical: false)
        .focusable(false)
        .focusEffectDisabled()
        .disabled(isDisabled)
        .onHover { hovering in
            isHovered = hovering
        }
        .onDisappear {
            isHovered = false
        }
        .animation(reduceMotion ? nil : VigilSettingsMotion.hover, value: isHovered)
        .help(tooltip)
    }
}
