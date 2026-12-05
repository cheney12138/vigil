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

struct ManagedArtifactsView: View {
    let store: PulseStore

    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var expandedItemIds: Set<String> = []
    @State private var showAdvancedPurge: Bool = false

    private var snapshot: ManagedArtifactsSnapshot? {
        store.managedArtifacts
    }

    private var isBusy: Bool {
        store.isManagedArtifactsRefreshing || store.inFlightManagedArtifactAction != nil
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            SettingsPageHeader(
                title: "托管与卸载",
                subtitle: "实时盘点 Vigil 写入本机的全部 Hook、效率策略、规范手册、脚本工具流与物理拦截。所有注入均明文可见、可单条撤回，也支持一键无痕卸载。"
            )

            overviewSection

            inventorySections

            uninstallCenterSection
        }
        .onAppear {
            if store.isConnected && store.managedArtifacts == nil {
                store.refreshManagedArtifacts()
            }
        }
    }

    // MARK: - 分组 1：实时盘点与迁回引导

    private var overviewSection: some View {
        let isRefreshing = store.isManagedArtifactsRefreshing
        let isMigrating = store.inFlightManagedArtifactAction == "migrate"

        return VigilSettingsSection("实时盘点", isFirst: true) {
            HStack(alignment: .center, spacing: 16) {
                VStack(alignment: .leading, spacing: 6) {
                    if let snapshot {
                        overviewMetrics(for: snapshot)
                    } else if isRefreshing {
                        HStack(spacing: 8) {
                            ProgressView()
                                .controlSize(.small)
                            Text("正在扫描本机 Vigil 托管与外部注入状态…")
                                .font(.system(size: 13, weight: .medium))
                                .foregroundStyle(VigilSettingsTheme.rowTitle)
                        }
                    } else if !store.isConnected {
                        Text("尚未连接守护进程")
                            .font(.system(size: 13, weight: .medium))
                            .foregroundStyle(VigilSettingsTheme.rowTitle)
                        Text("连接 Vigil Daemon 后将自动盘点本机全部外部注入、规范手册与物理拦截规则。")
                            .font(.system(size: 12, weight: .regular))
                            .foregroundStyle(VigilSettingsTheme.rowDescription)
                            .lineSpacing(2)
                            .fixedSize(horizontal: false, vertical: true)
                    } else {
                        Text("等待扫描托管清单")
                            .font(.system(size: 13, weight: .medium))
                            .foregroundStyle(VigilSettingsTheme.rowTitle)
                        Text("点击右侧「重新扫描」，实时盘点本机全部 Hook、效率策略与规范手册。")
                            .font(.system(size: 12, weight: .regular))
                            .foregroundStyle(VigilSettingsTheme.rowDescription)
                            .lineSpacing(2)
                            .fixedSize(horizontal: false, vertical: true)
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
            .padding(.vertical, 14)

            if let snapshot, snapshot.summary.legacyCount > 0 {
                VigilSettingsDivider()

                HStack(alignment: .center, spacing: 14) {
                    HStack(alignment: .top, spacing: 10) {
                        Image(systemName: "exclamationmark.triangle.fill")
                            .font(.system(size: 13, weight: .semibold))
                            .foregroundStyle(PulsePalette.amber)
                            .frame(width: 18, alignment: .center)
                            .padding(.top, 2)

                        Text("检测到旧版围栏或直接写在 AGENTS.md 中的历史沉淀，可一键自动迁回 ~/.vigil/handbook/ 并清理原文件（保留手写内容且自动备份）")
                            .font(.system(size: 12, weight: .medium))
                            .foregroundStyle(PulsePalette.warn.opacity(0.95))
                            .lineSpacing(2.5)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)

                    VigilActionButton(
                        title: isMigrating ? "迁回中…" : "一键自动迁回",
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
                    .font(.system(size: 12, weight: .semibold))

                    Text(feedback)
                        .font(.system(size: 12, weight: .medium))
                        .fixedSize(horizontal: false, vertical: true)

                    Spacer(minLength: 0)
                }
                .foregroundStyle(
                    store.managedArtifactsFeedbackIsError
                        ? PulsePalette.warn.opacity(0.95)
                        : PulsePalette.emerald.opacity(0.95)
                )
                .padding(.horizontal, 16)
                .padding(.vertical, 11)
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

        VStack(alignment: .leading, spacing: 5) {
            HStack(alignment: .center, spacing: 6) {
                Circle()
                    .fill(summary.activeCount > 0 ? PulsePalette.emerald : Color.white.opacity(0.45))
                    .frame(width: 6.5, height: 6.5)

                Text("已生效 \(summary.activeCount) 项")
                    .font(.system(size: 13.5, weight: .semibold))
                    .foregroundStyle(VigilSettingsTheme.rowTitle)
                    .lineLimit(1)

                if effectiveCount > 0 {
                    Text("·")
                        .font(.system(size: 12, weight: .regular))
                        .foregroundStyle(VigilSettingsTheme.rowDescription)

                    Text("已验证有效 \(effectiveCount)")
                        .font(.system(size: 12, weight: .semibold))
                        .monospacedDigit()
                        .foregroundStyle(PulsePalette.emerald)
                        .lineLimit(1)
                }

                if attentionCount > 0 {
                    Text("·")
                        .font(.system(size: 12, weight: .regular))
                        .foregroundStyle(VigilSettingsTheme.rowDescription)

                    Text("待优化 \(attentionCount)")
                        .font(.system(size: 12, weight: .semibold))
                        .monospacedDigit()
                        .foregroundStyle(PulsePalette.amber)
                        .lineLimit(1)
                        .help("包含破戒待升格、高误杀或休眠规则，建议查看下方生效成绩单并优化")
                }
            }

            Text("首轮常驻 ~\(summary.totalEstimatedTokens) tok（仅含 L0 效率策略与手册索引）\(scanSuffix)")
                .font(.system(size: 11.5, weight: .regular))
                .foregroundStyle(VigilSettingsTheme.rowDescription)
                .lineSpacing(2)
                .fixedSize(horizontal: false, vertical: true)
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
                let hookAndAgentItems = snapshot.items.filter {
                    $0.category == .hook || $0.category == .launchAgent
                }

                if !legacyItems.isEmpty {
                    artifactSection(
                        title: "历史散落沉淀（建议迁回）",
                        items: legacyItems,
                        actionLabel: "撤回",
                        categoryForBatchClear: .legacyRule
                    )
                }

                if !fenceItems.isEmpty {
                    artifactSection(
                        title: "效率策略（L0 · 首轮常驻）",
                        items: fenceItems,
                        actionLabel: "撤回",
                        categoryForBatchClear: .efficiencyFence
                    )
                }

                if !handbookItems.isEmpty {
                    artifactSection(
                        title: "规范手册（L1 · 按需加载）",
                        items: handbookItems,
                        actionLabel: "移除",
                        categoryForBatchClear: nil
                    )
                }

                if !scriptItems.isEmpty {
                    artifactSection(
                        title: "脚本工具流（L2 · 可执行脚本）",
                        items: scriptItems,
                        actionLabel: "卸载脚本",
                        categoryForBatchClear: nil
                    )
                }

                if !policyItems.isEmpty {
                    artifactSection(
                        title: "物理拦截（L3 · 硬拦截门禁）",
                        items: policyItems,
                        actionLabel: "移除",
                        categoryForBatchClear: .policyGuard
                    )
                }

                if !hookAndAgentItems.isEmpty {
                    artifactSection(
                        title: "审批 Hook 与后台服务",
                        items: hookAndAgentItems,
                        actionLabel: "卸载",
                        categoryForBatchClear: nil
                    )
                }
            }
        }
    }

    private var emptyInventorySection: some View {
        VigilSettingsSection("托管清单") {
            HStack(alignment: .center, spacing: 12) {
                Image(systemName: "checkmark.shield.fill")
                    .font(.system(size: 16, weight: .semibold))
                    .foregroundStyle(PulsePalette.emerald)
                    .frame(width: 22, alignment: .center)

                VStack(alignment: .leading, spacing: 3) {
                    Text("当前无任何外部注入（零残留状态）")
                        .font(.system(size: 13.5, weight: .semibold))
                        .foregroundStyle(PulsePalette.emerald)
                    Text("Vigil 未向任何 Agent 配置文件、规范手册、脚本目录或后台服务写入外部托管项。")
                        .font(.system(size: 12, weight: .regular))
                        .foregroundStyle(VigilSettingsTheme.rowDescription)
                        .fixedSize(horizontal: false, vertical: true)
                }

                Spacer(minLength: 0)
            }
            .padding(.horizontal, 16)
            .padding(.vertical, 14)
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

        return VigilSettingsSection(title) {
            if let categoryForBatchClear, removableItems.count > 1 {
                HStack(spacing: 10) {
                    Text("共 \(items.count) 项托管记录，其中 \(removableItems.count) 项可单条或整类撤回")
                        .font(.system(size: 11.5, weight: .regular))
                        .foregroundStyle(VigilSettingsTheme.rowDescription)

                    Spacer(minLength: 0)

                    VigilActionButton(
                        title: isBatchInFlight ? "清理中…" : "整类\(actionLabel)",
                        icon: isBatchInFlight ? "hourglass" : "trash",
                        tone: .neutral
                    ) {
                        store.uninstallManagedArtifacts(category: categoryForBatchClear)
                    }
                    .disabled(isBusy)
                    .opacity(isBusy ? 0.60 : 1.0)
                }
                .padding(.horizontal, 16)
                .padding(.vertical, 10)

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

    private func artifactRow(_ item: ManagedArtifactItem, actionLabel: String) -> some View {
        let isExpanded = expandedItemIds.contains(item.id)
        let itemActionKey = "item:\(item.id)"
        let isItemInFlight = store.inFlightManagedArtifactAction == itemActionKey
        let shownPath = nonEmpty(item.displayPath) ?? item.targetPath
        let canPreview = nonEmpty(item.preview) != nil || !shownPath.isEmpty
        let isScriptFlow = Self.isExecutableScriptArtifact(item)
        let resolvedActionLabel = isScriptFlow ? "卸载脚本" : actionLabel
        let metaPrefix = metadataPrefix(for: item)

        return VStack(alignment: .leading, spacing: 9) {
            HStack(alignment: .top, spacing: 12) {
                VStack(alignment: .leading, spacing: 6) {
                    HStack(alignment: .center, spacing: 7) {
                        if let sourceId = nonEmpty(item.sourceId) {
                            AgentLogoView(agentType: sourceId, isProcessing: false, size: 16)
                        }

                        Text(item.title.isEmpty ? item.id : item.title)
                            .font(.system(size: 13.5, weight: .semibold))
                            .foregroundStyle(VigilSettingsTheme.rowTitle)
                            .fixedSize(horizontal: false, vertical: true)

                        statusTag(for: item)
                    }

                    if !item.description.isEmpty {
                        Text(item.description)
                            .font(.system(size: 12, weight: .regular))
                            .foregroundStyle(VigilSettingsTheme.rowDescription)
                            .lineSpacing(2)
                            .fixedSize(horizontal: false, vertical: true)
                    }

                    if let eff = item.effectiveness {
                        effectivenessBar(eff)
                    }

                    HStack(alignment: .center, spacing: 6) {
                        if let metaPrefix {
                            Text(metaPrefix)
                                .font(.system(size: 11, weight: .regular))
                                .foregroundStyle(VigilSettingsTheme.rowDescription)
                                .lineLimit(1)
                                .truncationMode(.tail)
                                .layoutPriority(0.4)
                        }

                        if !shownPath.isEmpty {
                            if metaPrefix != nil {
                                Text("·")
                                    .font(.system(size: 11, weight: .regular))
                                    .foregroundStyle(Color.white.opacity(0.36))
                            }

                            Text(shownPath)
                                .font(.system(size: 11, weight: .regular, design: .monospaced))
                                .foregroundStyle(Color.white.opacity(0.56))
                                .lineLimit(1)
                                .truncationMode(.middle)
                                .textSelection(.enabled)
                        }

                        if let tok = item.estimatedTokens, tok > 0 {
                            Text("~\(tok) tok")
                                .font(.system(size: 11, weight: .medium, design: .monospaced))
                                .foregroundStyle(PulsePalette.warn)
                                .fixedSize(horizontal: true, vertical: false)
                                .layoutPriority(1)
                        }

                        if let lines = item.lineCount, lines > 0 {
                            Text("\(lines) 行")
                                .font(.system(size: 11, weight: .regular, design: .monospaced))
                                .foregroundStyle(Color.white.opacity(0.48))
                                .fixedSize(horizontal: true, vertical: false)
                                .layoutPriority(1)
                        }

                        if canPreview {
                            ArtifactDisclosureLink(
                                title: isScriptFlow
                                    ? (isExpanded ? "收起脚本" : "查看脚本")
                                    : (isExpanded ? "收起原文" : "查看原文"),
                                isExpanded: isExpanded
                            ) {
                                togglePreview(item.id)
                            }
                            .layoutPriority(1)
                        }
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)

                if item.removable {
                    VigilActionButton(
                        title: isItemInFlight ? "处理中…" : resolvedActionLabel,
                        icon: isItemInFlight ? "hourglass" : "arrow.uturn.backward",
                        tone: item.category == .legacyRule ? .destructive : .neutral
                    ) {
                        store.uninstallManagedArtifact(id: item.id)
                    }
                    .disabled(isBusy)
                    .opacity(isBusy ? 0.60 : 1.0)
                    .layoutPriority(1)
                } else {
                    Text("只读托管")
                        .font(.system(size: 11.5, weight: .regular))
                        .foregroundStyle(VigilSettingsTheme.rowDescription)
                        .fixedSize(horizontal: true, vertical: false)
                        .layoutPriority(1)
                }
            }

            if isExpanded {
                artifactPreviewBlock(item, shownPath: shownPath)
            }
        }
        .padding(.leading, item.category == .legacyRule ? 12 : 0)
        .overlay(alignment: .leading) {
            if item.category == .legacyRule {
                RoundedRectangle(cornerRadius: 1.5, style: .continuous)
                    .fill(PulsePalette.amber.opacity(0.85))
                    .frame(width: 2.5)
                    .padding(.vertical, 2)
            }
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 13)
    }

    private func artifactPreviewBlock(_ item: ManagedArtifactItem, shownPath: String) -> some View {
        let previewText = nonEmpty(item.preview) ?? "（当前项未附带明文片段）"

        return VStack(alignment: .leading, spacing: 6) {
            HStack(spacing: 8) {
                Text("目标位置")
                    .font(.system(size: 10.5, weight: .medium))
                    .foregroundStyle(Color.white.opacity(0.46))

                Text(shownPath.isEmpty ? "未知路径" : shownPath)
                    .font(.system(size: 11, weight: .regular, design: .monospaced))
                    .foregroundStyle(Color.white.opacity(0.80))
                    .lineLimit(1)
                    .truncationMode(.middle)
                    .textSelection(.enabled)

                Spacer(minLength: 4)

                if let updatedAt = item.updatedAt, updatedAt > 0 {
                    Text("更新于 \(formattedTime(updatedAt))")
                        .font(.system(size: 10.5, weight: .regular, design: .monospaced))
                        .foregroundStyle(Color.white.opacity(0.46))
                }
            }

            Text(previewText)
                .font(.system(size: 11.5, weight: .regular, design: .monospaced))
                .foregroundStyle(Color.white.opacity(0.86))
                .lineSpacing(3)
                .textSelection(.enabled)
                .fixedSize(horizontal: false, vertical: true)
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(10)
                .background(
                    RoundedRectangle(cornerRadius: 8, style: .continuous)
                        .fill(Color.black.opacity(0.30))
                        .overlay(
                            RoundedRectangle(cornerRadius: 8, style: .continuous)
                                .stroke(Color.white.opacity(0.08), lineWidth: 1)
                        )
                )
        }
        .padding(.top, 2)
    }

    @ViewBuilder
    private func effectivenessBar(_ eff: ArtifactEffectivenessReport) -> some View {
        let statusColor = effectivenessStatusColor(eff.status)
        let badgeText = nonEmpty(eff.badgeLabel) ?? defaultEffectivenessBadgeLabel(eff.status)
        let suggestion = suggestedActionMeta(eff.suggestedAction)

        HStack(alignment: .center, spacing: 8) {
            HStack(spacing: 5) {
                Circle()
                    .fill(statusColor)
                    .frame(width: 5.5, height: 5.5)

                Text(badgeText)
                    .font(.system(size: 11, weight: .semibold))
                    .foregroundStyle(statusColor)
                    .lineLimit(1)
                    .fixedSize(horizontal: true, vertical: false)
            }

            if !eff.detail.isEmpty {
                Text(eff.detail)
                    .font(.system(size: 11, weight: .regular))
                    .foregroundStyle(Color.white.opacity(0.76))
                    .lineLimit(2)
                    .fixedSize(horizontal: false, vertical: true)
                    .frame(maxWidth: .infinity, alignment: .leading)
            } else {
                Spacer(minLength: 0)
            }

            if let suggestion {
                Text(suggestion.title)
                    .font(.system(size: 11, weight: .semibold))
                    .foregroundStyle(suggestion.tint)
                    .lineLimit(1)
                    .fixedSize(horizontal: true, vertical: false)
            }
        }
        .padding(.leading, 11)
        .padding(.trailing, 9)
        .padding(.vertical, 6)
        .background(
            RoundedRectangle(cornerRadius: 6, style: .continuous)
                .fill(Color.white.opacity(0.03))
        )
        .overlay(alignment: .leading) {
            RoundedRectangle(cornerRadius: 1, style: .continuous)
                .fill(statusColor.opacity(0.85))
                .frame(width: 2)
                .padding(.vertical, 4)
                .padding(.leading, 1)
        }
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
            return Color.white.opacity(0.55)
        case .observing:
            return PulsePalette.sky
        }
    }

    private func defaultEffectivenessBadgeLabel(_ status: ArtifactEffectivenessStatus) -> String {
        switch status {
        case .effective: return "已验证有效"
        case .violated: return "出现破戒"
        case .highNoise: return "误杀偏高"
        case .dormant: return "长期休眠"
        case .observing: return "观察中"
        }
    }

    private func suggestedActionMeta(_ raw: String?) -> (title: String, tint: Color)? {
        switch nonEmpty(raw) {
        case "upgrade_l3":
            return ("↗ 建议升 L3", PulsePalette.coral)
        case "narrow_or_remove":
            return ("↗ 建议收窄", PulsePalette.amber)
        case "uninstall_dormant":
            return ("可卸载减负", Color.white.opacity(0.62))
        default:
            return nil
        }
    }

    @ViewBuilder
    private func statusTag(for item: ManagedArtifactItem) -> some View {
        switch item.status {
        case .active:
            EmptyView()
        case .legacy:
            VigilStatusBadge(title: "待迁回", tint: PulsePalette.amber)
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

    private var uninstallCenterSection: some View {
        let isExternalUninstalling = store.inFlightManagedArtifactAction == "all:external_only"
        let isPurging = store.inFlightManagedArtifactAction == "all:purge_local_data"

        return VigilSettingsSection("一键卸载") {
            VigilSettingsRow(
                title: "无痕撤回全部外部注入",
                description: "移除所有 Agent Hook、Pi Beacon、开机自启、效率策略、规范手册软链接、脚本工具流与外部登记规则（改动前自动备份到 ~/.vigil/backups/）；保留 ~/.vigil/handbook/ 沉淀手册与历史数据库。"
            ) {
                TwoStepDangerousActionControl(
                    idleTitle: "无痕撤回全部注入",
                    confirmTitle: "确认撤回外部注入",
                    inFlightTitle: "撤回中…",
                    isInFlight: isExternalUninstalling,
                    isDisabled: isBusy
                ) {
                    store.uninstallAllManagedArtifacts(mode: .externalOnly)
                }
            }

            VigilSettingsDivider()

            Button {
                showAdvancedPurge.toggle()
            } label: {
                HStack(spacing: 8) {
                    Image(systemName: "slider.horizontal.3")
                        .font(.system(size: 12, weight: .medium))
                        .foregroundStyle(Color.white.opacity(0.52))

                    Text(showAdvancedPurge ? "收起高级清理选项" : "展开高级清理选项")
                        .font(.system(size: 12, weight: .medium))
                        .foregroundStyle(Color.white.opacity(0.76))

                    Spacer(minLength: 0)

                    Image(systemName: showAdvancedPurge ? "chevron.up" : "chevron.down")
                        .font(.system(size: 10.5, weight: .semibold))
                        .foregroundStyle(Color.white.opacity(0.50))
                }
                .contentShape(Rectangle())
                .padding(.horizontal, 16)
                .padding(.vertical, 11)
            }
            .buttonStyle(.plain)
            .focusable(false)
            .focusEffectDisabled()

            if showAdvancedPurge {
                VigilSettingsDivider()

                VigilSettingsRow(
                    title: "彻底抹除全部 Vigil 本地数据",
                    description: "在完成外部无痕撤回后，进一步永久删除 ~/.vigil/、~/.agentpulse/ 与 ~/.smartflow/trace.db 全部本地历史数据（不可恢复）。"
                ) {
                    TwoStepDangerousActionControl(
                        idleTitle: "彻底抹除本地数据",
                        confirmTitle: "确认永久抹除",
                        inFlightTitle: "抹除中…",
                        isInFlight: isPurging,
                        isDisabled: isBusy
                    ) {
                        store.uninstallAllManagedArtifacts(mode: .purgeLocalData)
                    }
                }
            }
        }
    }

    // MARK: - Helpers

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
            return ("脚本工具流", PulsePalette.violet)
        }
        return ("规范手册", PulsePalette.emerald)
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
        guard rawTimestamp > 0 else { return "--:--" }
        let seconds = rawTimestamp > 1_000_000_000_000 ? rawTimestamp / 1000.0 : rawTimestamp
        let date = Date(timeIntervalSince1970: seconds)
        let formatter = DateFormatter()
        formatter.dateFormat = "HH:mm"
        return formatter.string(from: date)
    }
}

// MARK: - 轻量行内控件

private struct ArtifactDisclosureLink: View {
    let title: String
    let isExpanded: Bool
    let action: () -> Void

    @State private var isHovered = false

    var body: some View {
        Button(action: action) {
            HStack(spacing: 4) {
                Text(title)
                    .font(.system(size: 11.5, weight: .medium))
                Image(systemName: isExpanded ? "chevron.up" : "chevron.down")
                    .font(.system(size: 9.5, weight: .semibold))
            }
            .foregroundStyle(Color.white.opacity(isHovered ? 0.85 : 0.54))
            .fixedSize(horizontal: true, vertical: false)
            .padding(.vertical, 2)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .focusable(false)
        .focusEffectDisabled()
        .onHover { hovering in
            isHovered = hovering
        }
        .animation(.easeOut(duration: 0.14), value: isHovered)
    }
}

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
                ? .easeOut(duration: 0.14)
                : .spring(response: 0.24, dampingFraction: 0.82),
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
