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

struct ManagedArtifactsView: View {
    let store: PulseStore
    var showPageHeader: Bool = true
    var onUpgradeToL3: ((PolicyRulePrefillDraft) -> Void)? = nil
    var onNarrowPolicyGuard: ((ManagedArtifactItem) -> Void)? = nil

    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var expandedItemIds: Set<String> = []
    @State private var confirmingUninstallItemId: String?
    @State private var showAdvancedPurge: Bool = false
    @State private var dismissedLegacyAuditIds: Set<String> = []

    private var expandCollapseAnimation: Animation {
        reduceMotion
            ? .easeOut(duration: 0.14)
            : .spring(response: 0.24, dampingFraction: 0.84)
    }

    private var snapshot: ManagedArtifactsSnapshot? {
        store.managedArtifacts
    }

    private var isBusy: Bool {
        store.isManagedArtifactsRefreshing || store.inFlightManagedArtifactAction != nil
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            if showPageHeader {
                SettingsPageHeader(
                    title: "托管与卸载",
                    subtitle: "实时盘点 Vigil 写入本机的全部 Hook、系统常驻提示、按需参考手册、自动脚本工具与执行前拦截规则。所有注入均明文可见、可单条撤回，也支持一键无痕卸载。"
                )
            }

            overviewSection

            inventorySections

            uninstallCenterSection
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
                                .font(VigilSettingsTypography.rowTitle)
                                .foregroundStyle(VigilSettingsTheme.rowTitle)
                        }
                    } else if !store.isConnected {
                        Text("尚未连接守护进程")
                            .font(VigilSettingsTypography.rowTitle)
                            .foregroundStyle(VigilSettingsTheme.rowTitle)
                        Text("连接 Vigil Daemon 后将自动盘点本机全部外部注入、规范手册与物理拦截规则。")
                            .font(VigilSettingsTypography.body)
                            .foregroundStyle(VigilSettingsTheme.rowDescription)
                            .lineSpacing(2)
                            .fixedSize(horizontal: false, vertical: true)
                    } else {
                        Text("等待扫描托管清单")
                            .font(VigilSettingsTypography.rowTitle)
                            .foregroundStyle(VigilSettingsTheme.rowTitle)
                        Text("点击右侧「重新扫描」，实时盘点本机全部 Hook、效率策略与规范手册。")
                            .font(VigilSettingsTypography.body)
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
                            .font(VigilSettingsTypography.rowTitleStrong)
                            .foregroundStyle(PulsePalette.amber)
                            .frame(width: 18, alignment: .center)
                            .padding(.top, 2)

                        Text("检测到旧版围栏或直接写在 AGENTS.md 中的历史沉淀，可一键自动迁回 ~/.vigil/handbook/（Vigil 手册目录）并清理原文件（保留手写内容且自动备份）")
                            .font(VigilSettingsTypography.body)
                            .foregroundStyle(VigilSettingsTheme.bodyEmphasis)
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
                        .help("包含破戒待升格、高误杀或休眠规则，建议查看下方生效成绩单并优化")
                }
            }

            Text("首轮常驻 ~\(summary.totalEstimatedTokens) tok（仅含系统常驻提示与手册索引）\(scanSuffix)")
                .font(VigilSettingsTypography.caption)
                .monospacedDigit()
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
                        title: "系统常驻提示（规范策略）",
                        items: fenceItems,
                        actionLabel: "撤回",
                        categoryForBatchClear: .efficiencyFence
                    )
                }

                if !handbookItems.isEmpty {
                    artifactSection(
                        title: "按需参考手册",
                        items: handbookItems,
                        actionLabel: "移除",
                        categoryForBatchClear: nil
                    )
                }

                if !scriptItems.isEmpty {
                    artifactSection(
                        title: "自动脚本工具",
                        items: scriptItems,
                        actionLabel: "卸载脚本",
                        categoryForBatchClear: nil
                    )
                }

                if !policyItems.isEmpty {
                    artifactSection(
                        title: "执行前拦截规则",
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
                    .font(VigilSettingsTypography.cardTitle)
                    .foregroundStyle(PulsePalette.emerald)
                    .frame(width: 22, alignment: .center)

                VStack(alignment: .leading, spacing: 3) {
                    Text("当前无任何外部注入（零残留状态）")
                        .font(VigilSettingsTypography.rowTitleStrong)
                        .foregroundStyle(PulsePalette.emerald)
                    Text("Vigil 未向任何 Agent 配置文件、规范手册、脚本目录或后台服务写入外部托管项。")
                        .font(VigilSettingsTypography.body)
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
                        .font(VigilSettingsTypography.caption)
                        .monospacedDigit()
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
                            .font(VigilSettingsTypography.rowTitleStrong)
                            .foregroundStyle(VigilSettingsTheme.rowTitle)
                            .fixedSize(horizontal: false, vertical: true)

                        statusTag(for: item)
                    }

                    if !item.description.isEmpty {
                        Text(item.description)
                            .font(VigilSettingsTypography.body)
                            .foregroundStyle(VigilSettingsTheme.rowDescription)
                            .lineSpacing(2)
                            .fixedSize(horizontal: false, vertical: true)
                    }

                    if let eff = item.effectiveness {
                        effectivenessBar(eff, item: item)
                    }

                    VStack(alignment: .leading, spacing: 4) {
                        HStack(alignment: .center, spacing: 8) {
                            if let metaPrefix {
                                Text(metaPrefix)
                                    .font(VigilSettingsTypography.caption)
                                    .foregroundStyle(VigilSettingsTheme.rowDescription)
                                    .lineLimit(1)
                                    .truncationMode(.tail)
                            }

                            if let tok = item.estimatedTokens, tok > 0 {
                                Text("~\(tok) tok")
                                    .font(VigilSettingsTypography.codeMedium)
                                    .monospacedDigit()
                                    .foregroundStyle(PulsePalette.warn)
                                    .fixedSize(horizontal: true, vertical: false)
                            }

                            if let lines = item.lineCount, lines > 0 {
                                Text("\(lines) 行")
                                    .font(VigilSettingsTypography.code)
                                    .monospacedDigit()
                                    .foregroundStyle(VigilSettingsTheme.metaText)
                                    .fixedSize(horizontal: true, vertical: false)
                            }

                            if canPreview {
                                VigilDisclosureLink(
                                    title: isScriptFlow
                                        ? (isExpanded ? "收起脚本" : "查看脚本")
                                        : (isExpanded ? "收起原文" : "查看原文"),
                                    isExpanded: isExpanded
                                ) {
                                    togglePreview(item.id)
                                }
                            }
                        }

                        if !shownPath.isEmpty {
                            HStack(spacing: 5) {
                                Text(shownPath)
                                    .font(VigilSettingsTypography.code)
                                    .foregroundStyle(VigilSettingsTheme.metaText)
                                    .lineLimit(1)
                                    .truncationMode(.middle)
                                    .textSelection(.enabled)

                                if let dirNote = Self.directoryRoleAnnotation(for: shownPath) {
                                    Text(dirNote)
                                        .font(VigilSettingsTypography.caption)
                                        .foregroundStyle(VigilSettingsTheme.metaText.opacity(0.88))
                                        .lineLimit(1)
                                        .fixedSize(horizontal: true, vertical: false)
                                }
                            }
                        }
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)

                if item.removable {
                    let isConfirmingThisRow = confirmingUninstallItemId == item.id
                    VigilActionButton(
                        title: isItemInFlight ? "处理中…" : (isConfirmingThisRow ? "收起确认" : resolvedActionLabel),
                        icon: isItemInFlight ? "hourglass" : (isConfirmingThisRow ? "xmark" : "arrow.uturn.backward"),
                        tone: item.category == .legacyRule ? .destructive : .neutral
                    ) {
                        withAnimation(expandCollapseAnimation) {
                            confirmingUninstallItemId = isConfirmingThisRow ? nil : item.id
                        }
                    }
                    .disabled(isBusy)
                    .opacity(isBusy ? 0.60 : 1.0)
                    .layoutPriority(1)
                } else {
                    Text("只读托管")
                        .font(VigilSettingsTypography.caption)
                        .foregroundStyle(VigilSettingsTheme.rowDescription)
                        .fixedSize(horizontal: true, vertical: false)
                        .layoutPriority(1)
                }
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
        .padding(.vertical, 13)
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
                    HStack(spacing: 6) {
                        Text("版本复检提醒")
                            .font(VigilSettingsTypography.captionStrong)
                            .foregroundStyle(accent)

                        Text("该规则当前保持原样生效，由您决定是否调整")
                            .font(VigilSettingsTypography.caption)
                            .foregroundStyle(VigilSettingsTheme.metaText)
                            .fixedSize(horizontal: false, vertical: true)
                    }

                    Text(reasonText)
                        .font(VigilSettingsTypography.caption)
                        .foregroundStyle(VigilSettingsTheme.bodyEmphasis)
                        .fixedSize(horizontal: false, vertical: true)

                    if let narrowPattern {
                        Text("建议收窄参考：\(narrowPattern)")
                            .font(VigilSettingsTypography.code)
                            .foregroundStyle(VigilSettingsTheme.metaText)
                            .lineLimit(2)
                            .truncationMode(.middle)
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
                    withAnimation(expandCollapseAnimation) {
                        _ = dismissedLegacyAuditIds.insert(finding.id)
                    }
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
                    withAnimation(expandCollapseAnimation) {
                        confirmingUninstallItemId = item.id
                    }
                }
                .disabled(isBusy || isAuditInFlight || !item.removable)
                .opacity((isBusy || isAuditInFlight || !item.removable) ? 0.55 : 1.0)
            }
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 9)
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
            withAnimation(expandCollapseAnimation) {
                togglePreview(item.id)
            }
        }
    }

    private func artifactPreviewBlock(_ item: ManagedArtifactItem, shownPath: String) -> some View {
        let previewText = nonEmpty(item.preview) ?? "（当前项未附带明文片段）"

        return VStack(alignment: .leading, spacing: 6) {
            HStack(spacing: 8) {
                Text("目标位置")
                    .font(VigilSettingsTypography.captionMedium)
                    .foregroundStyle(VigilSettingsTheme.metaText)

                Text(shownPath.isEmpty ? "未知路径" : Self.annotatedPath(shownPath))
                    .font(VigilSettingsTypography.code)
                    .foregroundStyle(VigilSettingsTheme.bodyEmphasis)
                    .lineLimit(1)
                    .truncationMode(.middle)
                    .textSelection(.enabled)

                Spacer(minLength: 4)

                if let updatedAt = item.updatedAt, updatedAt > 0 {
                    Text("更新于 \(formattedTime(updatedAt))")
                        .font(VigilSettingsTypography.code)
                        .monospacedDigit()
                        .foregroundStyle(VigilSettingsTheme.metaText)
                }
            }

            Text(previewText)
                .font(VigilSettingsTypography.code)
                .foregroundStyle(VigilSettingsTheme.bodyEmphasis)
                .lineSpacing(3)
                .textSelection(.enabled)
                .fixedSize(horizontal: false, vertical: true)
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(10)
                .background(
                    RoundedRectangle(cornerRadius: VigilSettingsRadius.control, style: .continuous)
                        .fill(VigilSettingsTheme.codeSurface)
                )
        }
        .padding(.top, 2)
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
                        ? "移除前自动备份到 ~/.vigil/backups/（Vigil 备份目录），可在备份目录找回。"
                        : "将从 \(Self.annotatedPath(shownPath)) 安全移除（改动前自动备份到 ~/.vigil/backups/（Vigil 备份目录））。")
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
                        withAnimation(expandCollapseAnimation) {
                            confirmingUninstallItemId = nil
                        }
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
        .padding(.vertical, 9)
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
            HStack(spacing: 5) {
                Circle()
                    .fill(statusColor)
                    .frame(width: 5.5, height: 5.5)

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
                    .fixedSize(horizontal: false, vertical: true)
                    .frame(maxWidth: .infinity, alignment: .leading)
            } else {
                Spacer(minLength: 0)
            }

            if let suggestion {
                EffectivenessSuggestionButton(
                    title: suggestion.title,
                    tint: suggestion.tint,
                    tooltip: suggestion.tooltip(for: item),
                    isDisabled: isActionDisabled
                ) {
                    handleEffectivenessSuggestion(suggestion, for: item)
                }
            }
        }
        .padding(.horizontal, 10)
        .padding(.vertical, 6)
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
            withAnimation(expandCollapseAnimation) {
                confirmingUninstallItemId = item.id
            }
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
        case .violated: return "出现破戒"
        case .highNoise: return "误杀偏高"
        case .dormant: return "长期休眠"
        case .observing: return "观察中"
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
                description: "移除所有 Agent Hook、Pi Beacon、开机自启、规范策略、按需参考手册软链接、自动脚本工具与外部登记规则（改动前自动备份到 ~/.vigil/backups/（Vigil 备份目录））；保留 ~/.vigil/handbook/（Vigil 手册目录）沉淀手册与历史数据库。"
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
                        .font(VigilSettingsTypography.control)
                        .foregroundStyle(VigilSettingsTheme.metaText)

                    Text(showAdvancedPurge ? "收起高级清理选项" : "展开高级清理选项")
                        .font(VigilSettingsTypography.control)
                        .foregroundStyle(VigilSettingsTheme.bodyEmphasis)

                    Spacer(minLength: 0)

                    Image(systemName: showAdvancedPurge ? "chevron.up" : "chevron.down")
                        .font(VigilSettingsTypography.captionStrong)
                        .foregroundStyle(VigilSettingsTheme.metaText)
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
                    description: "在完成外部无痕撤回后，进一步永久删除 ~/.vigil/（Vigil 数据目录）、~/.agentpulse/（旧版数据目录）与 ~/.smartflow/trace.db（旧版规则与轨迹库）全部本地历史数据（不可恢复）。"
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
            return "↗ 转为执行前拦截"
        case .narrowOrRemove:
            return "↗ 建议收窄"
        case .uninstallDormant:
            return "可卸载减负"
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
            return "前往「审批与门禁」并预填执行前拦截规则草稿"
        case .narrowOrRemove:
            if item.category == .policyGuard {
                return "前往「审批与门禁」定位并收窄对应拦截规则"
            }
            return "打开对应托管文件以收窄或精简规则范围"
        case .uninstallDormant:
            return item.removable
                ? "触发单条安全卸载二次确认，移除长期休眠项"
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
    let tint: Color
    let tooltip: String
    let isDisabled: Bool
    let action: () -> Void

    @State private var isHovered = false

    var body: some View {
        Button(action: action) {
            Text(title)
                .font(VigilSettingsTypography.captionStrong)
                .foregroundStyle(tint.opacity(isDisabled ? 0.50 : (isHovered ? 1.0 : 0.92)))
                .lineLimit(1)
                .padding(.horizontal, 9)
                .padding(.vertical, 3.5)
                .background(
                    Capsule(style: .continuous)
                        .fill(tint.opacity(isHovered && !isDisabled ? 0.20 : 0.12))
                        .overlay(
                            Capsule(style: .continuous)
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
            if hovering && !isDisabled {
                NSCursor.pointingHand.set()
            } else {
                NSCursor.arrow.set()
            }
        }
        .onDisappear {
            if isHovered {
                isHovered = false
                NSCursor.arrow.set()
            }
        }
        .animation(.easeOut(duration: 0.12), value: isHovered)
        .help(tooltip)
    }
}
