import SwiftUI

// ============================================================================
// DistilledObservabilityView — 经验沉淀「已启用与审计」面板
//
// 设计与渲染红线：
// 1. 全文件不使用 `.blur(...)`、`.compositingGroup()`、`.transition(.move(edge: .top))` 或 `matchedGeometryEffect`；
// 2. 所有动效响应 `@Environment(\.accessibilityReduceMotion)`；
// 3. 所有自定义交互控件使用 `.focusable(false)` 与 `.focusEffectDisabled()`；
// 4. 界面文案平实无黑话，不出现 L1/L3/Hook/Fingerprint 等内部术语。
// ============================================================================

enum DistilledObservabilityPresentation {
    enum RuleKindFilter: String, CaseIterable, Identifiable {
        case all
        case hardGuard
        case script
        case softRule

        var id: String { rawValue }

        var title: String {
            switch self {
            case .all: return "全部"
            case .hardGuard: return "硬拦截"
            case .script: return "技能"
            case .softRule: return "规矩"
            }
        }
    }

    enum AuditOutcomeFilter: String, CaseIterable, Identifiable {
        case all
        case blockedOrConfirm
        case warned
        case overrideAllow
        case ruleViolated
        case ruleRead

        var id: String { rawValue }

        var title: String {
            switch self {
            case .all: return "全部结果"
            case .blockedOrConfirm: return "拦停与确认"
            case .warned: return "提醒"
            case .overrideAllow: return "人工放行"
            case .ruleViolated: return "未遵守"
            case .ruleRead: return "已查阅"
            }
        }
    }

    static func filterRules(
        _ rules: [DistilledActiveRuleItem],
        kindFilter: RuleKindFilter,
        onlyAttention: Bool
    ) -> [DistilledActiveRuleItem] {
        rules.filter { rule in
            switch kindFilter {
            case .all:
                break
            case .hardGuard:
                guard rule.ruleKind == .hardGuard else { return false }
            case .script:
                guard rule.ruleKind == .script else { return false }
            case .softRule:
                guard rule.ruleKind == .softRule else { return false }
            }

            if onlyAttention {
                let needsAttention = rule.status == .noisy
                    || rule.status == .violated
                    || rule.status == .unnecessary
                guard needsAttention else { return false }
            }
            return true
        }
    }

    static func filterAuditRecords(
        _ records: [DistilledRuleAuditRecord],
        kindFilter: RuleKindFilter,
        outcomeFilter: AuditOutcomeFilter,
        assetIdFilter: String?
    ) -> [DistilledRuleAuditRecord] {
        let normalizedAssetId = assetIdFilter?.trimmingCharacters(in: .whitespacesAndNewlines)

        return records.filter { record in
            switch kindFilter {
            case .all:
                break
            case .hardGuard:
                guard record.ruleKind == .hardGuard else { return false }
            case .script:
                guard record.ruleKind == .script else { return false }
            case .softRule:
                guard record.ruleKind == .softRule else { return false }
            }

            switch outcomeFilter {
            case .all:
                break
            case .blockedOrConfirm:
                guard record.outcome == .blocked || record.outcome == .confirmed else { return false }
            case .warned:
                guard record.outcome == .warned else { return false }
            case .overrideAllow:
                guard record.outcome == .overrideAllow else { return false }
            case .ruleViolated:
                guard record.outcome == .ruleViolated || record.outcome == .skillBypass else { return false }
            case .ruleRead:
                guard record.outcome == .ruleRead else { return false }
            }

            if let normalizedAssetId, !normalizedAssetId.isEmpty {
                guard record.assetId == normalizedAssetId else { return false }
            }
            return true
        }
    }

    static func hitSummaryText(for rule: DistilledActiveRuleItem) -> String {
        switch rule.ruleKind {
        case .hardGuard:
            if rule.totalHits == 0 {
                return "0 命中 · \(rule.activeDays)天"
            }
            var parts: [String] = []
            if rule.denyCount > 0 {
                parts.append("拦停 \(rule.denyCount)")
            }
            if rule.confirmCount > 0 {
                parts.append("确认 \(rule.confirmCount)")
            }
            if rule.warnCount > 0 {
                parts.append("告警 \(rule.warnCount)")
            }
            if rule.overrideAllowCount > 0 {
                parts.append("放行 \(rule.overrideAllowCount)")
            }
            if parts.isEmpty {
                return "命中 \(rule.totalHits) 次"
            }
            return parts.joined(separator: " · ")

        case .softRule:
            if rule.violationCount > 0 {
                return "未遵守 \(rule.violationCount) 次"
            }
            if let before = rule.beforeRecurrenceCount,
               let after = rule.afterRecurrenceCount,
               before > 0 {
                return "复发 \(before)→\(after)"
            }
            if rule.fileHintCount > 0 && rule.handbookReadCount > 0 {
                return "自动提醒 \(rule.fileHintCount) · 查阅 \(rule.handbookReadCount)"
            }
            if rule.fileHintCount > 0 {
                return "自动提醒 \(rule.fileHintCount) 次"
            }
            if rule.handbookReadCount > 0 {
                return "查阅 \(rule.handbookReadCount) 次"
            }
            return "0 触发 · \(rule.activeDays)天"

        case .script:
            if rule.deliveryGateEnabled {
                return "提交前必检 · 已调用 \(rule.totalHits) 次 · 拦停 \(rule.gateBlockCount) 次"
            }
            if rule.bypassCount > 0 {
                return "已调用 \(rule.totalHits) 次 · 被绕过 \(rule.bypassCount) 次"
            }
            return rule.totalHits == 0
                ? "0 调用 · \(rule.activeDays)天"
                : "已调用 \(rule.totalHits) 次 · \(rule.activeDays)天"
        }
    }

    static func fileScopesSummaryText(for rule: DistilledActiveRuleItem) -> String? {
        let scopes = rule.fileScopes
            .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
            .filter { !$0.isEmpty }
        guard !scopes.isEmpty else { return nil }
        return "关联范围：\(scopes.joined(separator: "、"))"
    }

    static func shouldShowSkillGateToggle(for rule: DistilledActiveRuleItem) -> Bool {
        rule.ruleKind == .script && (rule.deliveryGateEligible || rule.deliveryGateEnabled)
    }

    static func evolutionPrimaryButtonTitle(for rule: DistilledActiveRuleItem) -> String {
        rule.deliveryGateEnabled ? "取消提交前验收" : "设为提交前必跑验收"
    }

    static func evolutionPrimaryButtonTooltip(for rule: DistilledActiveRuleItem) -> String {
        rule.deliveryGateEnabled
            ? "取消提交前必跑验收，恢复为按需调用的普通技能脚本"
            : "把这组验证步骤设为提交前验收清单；AI 自己手敲跑完所有步骤同样放行，只有漏跑步骤时才在提交前弹确认"
    }

    static func evolutionPrimaryAction(for rule: DistilledActiveRuleItem) -> DistillSkillEvolutionAction {
        rule.deliveryGateEnabled ? .revokeL3Gate : .escalateL3Gate
    }

    static func upgradeToHardGuardDraft(for rule: DistilledActiveRuleItem) -> PolicyRulePrefillDraft {
        let trimmedProjectCwd = rule.projectKey?.trimmingCharacters(in: .whitespacesAndNewlines)
        let resolvedCwd = (trimmedProjectCwd?.isEmpty == false) ? trimmedProjectCwd : nil
        let artifactScope: ManagedArtifactScope = (rule.scope == "global" || resolvedCwd == nil) ? .global : .project
        let previewText = (rule.pattern?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty == false)
            ? (rule.pattern ?? "")
            : rule.contentPreview

        let syntheticArtifact = ManagedArtifactItem(
            id: rule.assetId,
            category: .handbookRule,
            scope: artifactScope,
            title: rule.title,
            description: rule.verdictReason,
            origin: "规范手册",
            targetPath: rule.targetPaths.first ?? "",
            displayPath: rule.targetPaths.first ?? "",
            status: .active,
            removable: true,
            projectName: rule.projectName,
            projectCwd: resolvedCwd,
            preview: previewText,
            effectiveness: ArtifactEffectivenessReport(
                status: .violated,
                badgeLabel: rule.statusLabel,
                detail: rule.verdictReason,
                suggestedAction: "upgrade"
            )
        )

        let displayTitle = rule.title.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            ? rule.assetId
            : rule.title
        let plainReason = "升级自反复破戒的规矩「\(displayTitle)」：改为执行前硬拦截"

        if let built = PolicyRulePrefillBuilder.fromManagedArtifact(syntheticArtifact) {
            return PolicyRulePrefillDraft(
                pattern: built.pattern,
                action: built.action,
                reason: plainReason,
                scope: built.scope,
                workspaceCwd: built.workspaceCwd,
                ruleIdHint: "guard-\(rule.assetId)",
                sampleCommand: built.sampleCommand
            )
        }

        let scope: PolicyRuleScope = (artifactScope == .project && resolvedCwd != nil) ? .privateProject : .global
        return PolicyRulePrefillDraft(
            pattern: rule.pattern?.trimmingCharacters(in: .whitespacesAndNewlines) ?? "",
            action: "confirm",
            reason: plainReason,
            scope: scope,
            workspaceCwd: resolvedCwd,
            ruleIdHint: "guard-\(rule.assetId)",
            sampleCommand: nil
        )
    }

    static func skillGateDescriptionText(for rule: DistilledActiveRuleItem) -> String {
        if rule.deliveryGateEnabled {
            return "已加入提交前验收清单：改过相关代码若漏跑其中步骤就想 git commit / push，会先弹确认防漏测（AI 自己手敲跑完所有步骤同样直接放行）"
        }
        return "把这组步骤作为提交前验收清单：改过相关代码若漏跑其中步骤就想 git commit / push，会先弹确认防漏测（AI 自己手敲跑完所有步骤同样直接放行，不强求必须调用脚本）"
    }

    static func canPromoteToGlobal(for rule: DistilledActiveRuleItem) -> Bool {
        rule.scope != "global" && (rule.ruleKind == .hardGuard || rule.ruleKind == .softRule)
    }

    static func promoteToGlobalConfirmMessage(
        for rule: DistilledActiveRuleItem,
        scopeLabel: String
    ) -> String {
        let trimmedScope = scopeLabel.trimmingCharacters(in: .whitespacesAndNewlines)
        let scopeText = trimmedScope.isEmpty ? "当前项目" : "「\(trimmedScope)」"
        switch rule.ruleKind {
        case .hardGuard:
            return "将把这条硬拦截从\(scopeText)迁移至全局规则（~/.agentpulse/rules.json），之后对本机所有项目生效。"
        case .softRule:
            return "将把这条规矩从\(scopeText)迁移至全局规则手册，之后对所有 AI 工具与项目生效。"
        case .script:
            return "将把这条技能从\(scopeText)迁移至全局目录，之后对本机所有项目生效。"
        }
    }

    static func canDemoteToProject(for rule: DistilledActiveRuleItem) -> Bool {
        guard rule.scope == "global" else { return false }
        guard let origin = rule.originProjectKey?.trimmingCharacters(in: .whitespacesAndNewlines),
              !origin.isEmpty else {
            return false
        }
        return rule.supportsScopeMigration
    }

    static func originProjectDisplayName(for rule: DistilledActiveRuleItem) -> String? {
        guard let raw = rule.originProjectKey?.trimmingCharacters(in: .whitespacesAndNewlines),
              !raw.isEmpty else {
            return nil
        }
        if raw.contains("/") {
            let base = URL(fileURLWithPath: raw).lastPathComponent
            if !base.isEmpty && base != "/" {
                return base
            }
        }
        return raw
    }

    static func demoteToProjectConfirmMessage(
        for rule: DistilledActiveRuleItem,
        originProject: String
    ) -> String {
        let trimmedOrigin = originProject.trimmingCharacters(in: .whitespacesAndNewlines)
        let originText = trimmedOrigin.isEmpty ? "原项目" : "「\(trimmedOrigin)」"
        switch rule.ruleKind {
        case .hardGuard:
            return "将把这条硬拦截从全局规则移回\(originText)单独生效，不再影响其他项目。"
        case .softRule:
            return "将把这条规矩从全局规则手册移回\(originText)单独生效，不再影响其他项目。"
        case .script:
            return "将把这条技能移回\(originText)单独生效，不再影响其他项目。"
        }
    }

    static func outcomeLabel(for outcome: DistilledAuditOutcome) -> String {
        outcomeDisplay(for: outcome).label
    }

    static func outcomeTint(for outcome: DistilledAuditOutcome) -> Color {
        outcomeDisplay(for: outcome).color
    }

    static func outcomeDisplay(for outcome: DistilledAuditOutcome) -> (label: String, color: Color) {
        switch outcome {
        case .blocked:
            return ("已拦停", PulsePalette.coral)
        case .confirmed:
            return ("弹出确认", PulsePalette.amber)
        case .overrideAllow:
            return ("人工放行", PulsePalette.sky)
        case .warned:
            return ("触发告警", PulsePalette.amber)
        case .ruleRead:
            return ("已查阅生效", PulsePalette.emerald)
        case .ruleViolated:
            return ("未遵守规矩", PulsePalette.coral)
        case .skillBypass:
            return ("绕过技能", PulsePalette.amber)
        }
    }

    static func statusColor(for status: DistilledRuleObservabilityStatus) -> Color {
        switch status {
        case .effective:
            return PulsePalette.emerald
        case .observing:
            return VigilSettingsTheme.metaText
        case .noisy:
            return PulsePalette.amber
        case .violated:
            return PulsePalette.coral
        case .unnecessary:
            return PulsePalette.amber
        }
    }
}

struct DistilledObservabilityView: View {
    let store: PulseStore
    var onJumpToExperience: () -> Void

    private enum ViewMode: String, CaseIterable, Identifiable {
        case rules
        case audit

        var id: String { rawValue }
    }

    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.vigilSettingsNavigation) private var settingsNavigation
    @State private var mode: ViewMode = .rules
    @State private var ruleKindFilter: DistilledObservabilityPresentation.RuleKindFilter = .all
    @State private var onlyAttention: Bool = false
    @State private var expandedAssetIds: Set<String> = []
    @State private var editingNarrowAssetId: String? = nil
    @State private var narrowPatternDraft: String = ""
    @State private var confirmDisableAssetId: String? = nil
    @State private var confirmPromoteGlobalAssetId: String? = nil
    @State private var confirmDemoteProjectAssetId: String? = nil

    @State private var auditKindFilter: DistilledObservabilityPresentation.RuleKindFilter = .all
    @State private var auditOutcomeFilter: DistilledObservabilityPresentation.AuditOutcomeFilter = .all
    @State private var selectedAuditAssetId: String? = nil

    private var expandCollapseAnimation: Animation {
        reduceMotion
            ? .easeOut(duration: 0.14)
            : .spring(response: 0.24, dampingFraction: 0.84)
    }

    private var snapshot: DistilledObservabilitySnapshot {
        store.distilledObservability ?? DistilledObservabilitySnapshot()
    }

    private var summary: DistilledObservabilitySummary {
        snapshot.summary
    }

    private var activeRules: [DistilledActiveRuleItem] {
        snapshot.activeRules
    }

    private var auditRecords: [DistilledRuleAuditRecord] {
        snapshot.auditRecords
    }

    private var effectiveOnlyAttention: Bool {
        onlyAttention && summary.attentionCount > 0
    }

    private var filteredRules: [DistilledActiveRuleItem] {
        DistilledObservabilityPresentation.filterRules(
            activeRules,
            kindFilter: effectiveOnlyAttention ? .all : ruleKindFilter,
            onlyAttention: effectiveOnlyAttention
        )
    }

    private var filteredAuditRecords: [DistilledRuleAuditRecord] {
        DistilledObservabilityPresentation.filterAuditRecords(
            auditRecords,
            kindFilter: auditKindFilter,
            outcomeFilter: auditOutcomeFilter,
            assetIdFilter: selectedAuditAssetId
        )
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            topSummaryBar

            if let notice = store.distillObservabilityNotice {
                observabilityNoticeBanner(notice)
            }

            switch mode {
            case .rules:
                rulesContent
            case .audit:
                auditContent
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .onAppear {
            if !store.highlightedNewlyEnabledAssetIds.isEmpty {
                mode = .rules
                ruleKindFilter = .all
                onlyAttention = false
            }
            store.markNewlyEnabledDistilledTabViewed()
        }
        .onDisappear {
            store.clearAllHighlightedNewlyEnabledAssets()
        }
    }

    private func observabilityNoticeBanner(_ notice: DistillObservabilityNotice) -> some View {
        let tint = notice.ok ? PulsePalette.emerald : PulsePalette.coral
        let iconName = notice.ok ? "checkmark.circle.fill" : "exclamationmark.triangle.fill"

        return HStack(alignment: .center, spacing: 8) {
            Image(systemName: iconName)
                .font(VigilSettingsTypography.control)
                .foregroundStyle(tint)

            Text(notice.message)
                .font(VigilSettingsTypography.captionMedium)
                .foregroundStyle(VigilSettingsTheme.rowTitle)
                .fixedSize(horizontal: false, vertical: true)
                .frame(maxWidth: .infinity, alignment: .leading)

            if notice.showJumpToExperience {
                VigilGhostLinkButton(
                    title: "去经验沉淀查看 →",
                    icon: nil,
                    tint: PulsePalette.sky
                ) {
                    store.dismissDistillObservabilityNotice()
                    onJumpToExperience()
                }
            }

            Button {
                store.dismissDistillObservabilityNotice()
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
        .padding(.vertical, 9)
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

    // MARK: - Top Summary & Mode Bar

    private var topSummaryBar: some View {
        HStack(alignment: .center, spacing: 10) {
            HStack(spacing: 8) {
                Text("已启用 \(summary.totalActive)")
                    .font(VigilSettingsTypography.control)
                    .monospacedDigit()
                    .lineLimit(1)
                    .fixedSize(horizontal: true, vertical: false)
                    .foregroundStyle(VigilSettingsTheme.rowTitle)

                Text("·")
                    .font(VigilSettingsTypography.caption)
                    .foregroundStyle(VigilSettingsTheme.metaText)

                Text("已命中 \(summary.hitRuleCount)")
                    .font(VigilSettingsTypography.control)
                    .monospacedDigit()
                    .lineLimit(1)
                    .fixedSize(horizontal: true, vertical: false)
                    .foregroundStyle(VigilSettingsTheme.rowDescription)
            }

            Spacer(minLength: 8)

            HStack(spacing: 8) {
                modeToggle

                Button {
                    store.triggerDistillScanNow(includeSemanticJudge: false)
                } label: {
                    HStack(spacing: 4) {
                        if store.isLocalDistillRefreshing {
                            ProgressView()
                                .controlSize(.small)
                        } else {
                            Image(systemName: "arrow.clockwise")
                                .font(VigilSettingsTypography.captionStrong)
                        }
                        Text(store.isLocalDistillRefreshing ? "刷新中…" : "刷新")
                            .font(VigilSettingsTypography.captionStrong)
                            .lineLimit(1)
                    }
                    .foregroundStyle(VigilSettingsTheme.rowTitleMuted)
                    .padding(.horizontal, 9)
                    .padding(.vertical, 4)
                    .frame(minHeight: 24)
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
                .disabled(store.isDistillScanning)
                .opacity(store.isDistillScanning ? 0.72 : 1.0)
                .help("刷新已启用规则表现与近期触发审计")
            }
        }
        .padding(.top, 14)
    }

    private var modeToggle: some View {
        let auditTitle = auditRecords.isEmpty ? "审计记录" : "审计记录 (\(auditRecords.count))"
        return HStack(spacing: 2) {
            modeToggleButton(title: "规则效果", target: .rules)
            modeToggleButton(title: auditTitle, target: .audit)
        }
        .padding(2)
        .background(
            RoundedRectangle(cornerRadius: VigilSettingsRadius.control, style: .continuous)
                .fill(Color.white.opacity(0.04))
                .overlay(
                    RoundedRectangle(cornerRadius: VigilSettingsRadius.control, style: .continuous)
                        .stroke(Color.white.opacity(0.08), lineWidth: 1)
                )
        )
    }

    private func modeToggleButton(title: String, target: ViewMode) -> some View {
        let isSelected = mode == target
        return Button {
            withAnimation(expandCollapseAnimation) {
                mode = target
            }
        } label: {
            Text(title)
                .font(isSelected ? VigilSettingsTypography.captionStrong : VigilSettingsTypography.captionMedium)
                .monospacedDigit()
                .lineLimit(1)
                .foregroundStyle(isSelected ? VigilSettingsTheme.pageTitle : VigilSettingsTheme.rowDescription)
                .padding(.horizontal, 10)
                .padding(.vertical, 4)
                .background(
                    RoundedRectangle(cornerRadius: VigilSettingsRadius.inset, style: .continuous)
                        .fill(isSelected ? Color.white.opacity(0.12) : Color.clear)
                )
        }
        .buttonStyle(.plain)
        .fixedSize(horizontal: true, vertical: false)
        .focusable(false)
        .focusEffectDisabled()
    }

    // MARK: - Mode: 规则效果

    private var rulesContent: some View {
        VStack(alignment: .leading, spacing: 10) {
            rulesFilterBar

            if activeRules.isEmpty {
                emptyRulesState
            } else if filteredRules.isEmpty {
                emptyFilteredRulesState
            } else {
                VStack(alignment: .leading, spacing: 6) {
                    ForEach(filteredRules) { rule in
                        ruleRowCard(rule)
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
            }
        }
    }

    private var rulesFilterBar: some View {
        HStack(spacing: 6) {
            ForEach(DistilledObservabilityPresentation.RuleKindFilter.allCases) { option in
                VigilFilterPill(
                    title: option.title,
                    isSelected: !effectiveOnlyAttention && ruleKindFilter == option
                ) {
                    withAnimation(expandCollapseAnimation) {
                        onlyAttention = false
                        ruleKindFilter = option
                    }
                }
            }

            if summary.attentionCount > 0 {
                VigilFilterPill(
                    title: "建议处理",
                    count: summary.attentionCount,
                    dotColor: PulsePalette.amber,
                    isSelected: effectiveOnlyAttention
                ) {
                    withAnimation(expandCollapseAnimation) {
                        if effectiveOnlyAttention {
                            onlyAttention = false
                            ruleKindFilter = .all
                        } else {
                            onlyAttention = true
                            ruleKindFilter = .all
                        }
                    }
                }
            }

            Spacer(minLength: 0)
        }
    }

    private var emptyRulesState: some View {
        VStack(spacing: 10) {
            Image(systemName: "checkmark.shield")
                .font(.system(size: 20, weight: .medium))
                .foregroundStyle(PulsePalette.sky)

            Text("暂无通过经验沉淀启用的规则")
                .font(VigilSettingsTypography.rowTitleStrong)
                .foregroundStyle(VigilSettingsTheme.rowTitle)

            Text("在「经验沉淀」中开启硬拦截、启用技能或采纳规矩后，这里会持续追踪它们的命中与调用效果。")
                .font(VigilSettingsTypography.body)
                .foregroundStyle(VigilSettingsTheme.rowDescription)
                .multilineTextAlignment(.center)
                .lineSpacing(2.5)
                .fixedSize(horizontal: false, vertical: true)
                .frame(maxWidth: 440)

            VigilActionButton(
                title: "去经验沉淀看看",
                icon: "sparkles",
                tone: .accent,
                compact: true
            ) {
                onJumpToExperience()
            }
            .padding(.top, 2)
        }
        .frame(maxWidth: .infinity)
        .padding(.horizontal, 20)
        .padding(.vertical, 28)
        .background(
            RoundedRectangle(cornerRadius: VigilSettingsRadius.card, style: .continuous)
                .fill(Color.white.opacity(0.03))
                .overlay(
                    RoundedRectangle(cornerRadius: VigilSettingsRadius.card, style: .continuous)
                        .stroke(Color.white.opacity(0.08), lineWidth: 1)
                )
        )
    }

    private var emptyFilteredRulesState: some View {
        HStack(spacing: 10) {
            Text("当前筛选条件下没有匹配的已启用规则。")
                .font(VigilSettingsTypography.body)
                .foregroundStyle(VigilSettingsTheme.rowDescription)

            Spacer(minLength: 8)

            VigilActionButton(title: "重置筛选", tone: .neutral, compact: true) {
                withAnimation(expandCollapseAnimation) {
                    ruleKindFilter = .all
                    onlyAttention = false
                }
            }
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 12)
        .background(
            RoundedRectangle(cornerRadius: VigilSettingsRadius.card, style: .continuous)
                .fill(Color.white.opacity(0.03))
                .overlay(
                    RoundedRectangle(cornerRadius: VigilSettingsRadius.card, style: .continuous)
                        .stroke(Color.white.opacity(0.08), lineWidth: 1)
                )
        )
    }

    private func ruleRowCard(_ rule: DistilledActiveRuleItem) -> some View {
        let isExpanded = expandedAssetIds.contains(rule.assetId)
        let isNewlyEnabled = store.isNewlyEnabledDistilledAssetHighlighted(rule.assetId)
        let kindMeta = Self.kindBadgeMeta(for: rule.ruleKind)
        let statusTint = DistilledObservabilityPresentation.statusColor(for: rule.status)
        let resolvedStatusLabel = rule.statusLabel.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            ? Self.fallbackStatusLabel(for: rule.status)
            : rule.statusLabel
        let scopeLabel = Self.scopeProjectLabel(for: rule)
        let hitSummary = DistilledObservabilityPresentation.hitSummaryText(for: rule)
        let recentHits = Array(
            auditRecords.filter { $0.assetId == rule.assetId }.prefix(3)
        )
        let isDisableInFlight = store.inFlightDisableAssetIds.contains(rule.assetId)
        let isEvolutionInFlight = store.inFlightSkillEvolutionAssetIds.contains(rule.assetId)
        let isPromoteGlobalInFlight = store.inFlightPromoteGlobalAssetIds.contains(rule.assetId)
        let isDemoteProjectInFlight = store.inFlightDemoteProjectAssetIds.contains(rule.assetId)
        let narrowFindingId = "\(rule.assetId)::high_false_positive"
        let isNarrowInFlight = store.inFlightLegacyAuditIds.contains(narrowFindingId)
        let isAnyActionInFlight = isDisableInFlight
            || isNarrowInFlight
            || isEvolutionInFlight
            || isPromoteGlobalInFlight
            || isDemoteProjectInFlight

        return VStack(alignment: .leading, spacing: 0) {
            Button {
                withAnimation(expandCollapseAnimation) {
                    if isExpanded {
                        expandedAssetIds.remove(rule.assetId)
                        if editingNarrowAssetId == rule.assetId {
                            editingNarrowAssetId = nil
                        }
                        if confirmDisableAssetId == rule.assetId {
                            confirmDisableAssetId = nil
                        }
                        if confirmPromoteGlobalAssetId == rule.assetId {
                            confirmPromoteGlobalAssetId = nil
                        }
                        if confirmDemoteProjectAssetId == rule.assetId {
                            confirmDemoteProjectAssetId = nil
                        }
                    } else {
                        expandedAssetIds.insert(rule.assetId)
                        store.clearHighlightedNewlyEnabledAsset(rule.assetId)
                    }
                }
            } label: {
                HStack(alignment: .center, spacing: 8) {
                    if isNewlyEnabled {
                        NewlyEnabledBreathingDot(reduceMotion: reduceMotion)
                    }

                    VigilSoftTag(
                        title: kindMeta.title,
                        tint: kindMeta.color,
                        fillOpacity: 0.14
                    )

                    Text(rule.title.isEmpty ? rule.assetId : rule.title)
                        .font(VigilSettingsTypography.rowTitleStrong)
                        .foregroundStyle(VigilSettingsTheme.rowTitle)
                        .lineLimit(1)
                        .truncationMode(.tail)

                    if rule.ruleKind == .script, rule.deliveryGateEnabled {
                        VigilSoftTag(
                            title: "提交前必检",
                            tint: PulsePalette.emerald,
                            fillOpacity: 0.14
                        )
                    }

                    if !scopeLabel.isEmpty {
                        Text(scopeLabel)
                            .font(VigilSettingsTypography.caption)
                            .foregroundStyle(VigilSettingsTheme.metaText)
                            .lineLimit(1)
                    }

                    VigilSoftTag(
                        title: resolvedStatusLabel,
                        tint: statusTint,
                        fillOpacity: 0.14
                    )

                    Spacer(minLength: 8)

                    Text(hitSummary)
                        .font(VigilSettingsTypography.code)
                        .monospacedDigit()
                        .foregroundStyle(VigilSettingsTheme.rowDescription)
                        .lineLimit(1)

                    Image(systemName: "chevron.right")
                        .font(.system(size: 10, weight: .semibold))
                        .foregroundStyle(VigilSettingsTheme.metaText)
                        .rotationEffect(.degrees(isExpanded ? 90 : 0))
                }
                .padding(.horizontal, 12)
                .padding(.vertical, 10)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .focusable(false)
            .focusEffectDisabled()

            if isExpanded {
                VigilSettingsDivider()

                VStack(alignment: .leading, spacing: 10) {
                    // 效果诊断行
                    HStack(alignment: .top, spacing: 8) {
                        Text(rule.verdictReason.isEmpty ? "已启用并持续观察触发效果。" : rule.verdictReason)
                            .font(VigilSettingsTypography.body)
                            .foregroundStyle(VigilSettingsTheme.rowTitleMuted)
                            .lineSpacing(2.2)
                            .fixedSize(horizontal: false, vertical: true)
                            .frame(maxWidth: .infinity, alignment: .leading)

                        if !rule.recommendationLabel.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                            VigilSoftTag(
                                title: rule.recommendationLabel,
                                tint: Self.recommendationColor(for: rule.recommendation),
                                fillOpacity: 0.12
                            )
                        }
                    }

                    // 指标概览条
                    metricsStrip(for: rule)

                    // 关联范围说明
                    let cleanSoftRuleScopes = rule.ruleKind == .softRule
                        ? rule.fileScopes
                            .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
                            .filter { !$0.isEmpty }
                        : []
                    if !cleanSoftRuleScopes.isEmpty {
                        HStack(spacing: 6) {
                            Text("绑定文件（触达自动提醒）：")
                                .font(VigilSettingsTypography.caption)
                                .foregroundStyle(VigilSettingsTheme.rowDescription)
                                .fixedSize(horizontal: true, vertical: false)

                            ScrollView(.horizontal, showsIndicators: false) {
                                HStack(spacing: 6) {
                                    ForEach(cleanSoftRuleScopes, id: \.self) { scopePath in
                                        Text(Self.shortScopeLabel(scopePath))
                                            .font(VigilSettingsTypography.code)
                                            .foregroundStyle(VigilSettingsTheme.rowTitleMuted)
                                            .lineLimit(1)
                                            .padding(.horizontal, 6)
                                            .padding(.vertical, 2)
                                            .background(
                                                RoundedRectangle(cornerRadius: VigilSettingsRadius.inset, style: .continuous)
                                                    .fill(Color.white.opacity(0.06))
                                            )
                                            .help(scopePath)
                                    }
                                }
                            }
                        }
                    } else if let scopesSummary = DistilledObservabilityPresentation.fileScopesSummaryText(for: rule) {
                        Text(scopesSummary)
                            .font(VigilSettingsTypography.caption)
                            .foregroundStyle(VigilSettingsTheme.rowDescription)
                            .lineLimit(2)
                            .fixedSize(horizontal: false, vertical: true)
                    }

                    // 规则内容与写入路径预览
                    ruleContentPreview(for: rule)

                    // 技能保护配置块
                    if DistilledObservabilityPresentation.shouldShowSkillGateToggle(for: rule) {
                        skillGateProtectionBlock(
                            for: rule,
                            isEvolutionInFlight: isEvolutionInFlight,
                            isAnyActionInFlight: isAnyActionInFlight
                        )
                    }

                    // 最近审计记录（最多 3 条）
                    if !recentHits.isEmpty {
                        VStack(alignment: .leading, spacing: 5) {
                            HStack(spacing: 8) {
                                Text("近期触发记录")
                                    .font(VigilSettingsTypography.captionMedium)
                                    .foregroundStyle(VigilSettingsTheme.metaText)

                                Spacer(minLength: 8)

                                VigilGhostLinkButton(
                                    title: "查看本条全部审计 →",
                                    icon: nil,
                                    tint: PulsePalette.sky
                                ) {
                                    withAnimation(expandCollapseAnimation) {
                                        selectedAuditAssetId = rule.assetId
                                        auditKindFilter = .all
                                        auditOutcomeFilter = .all
                                        mode = .audit
                                    }
                                }
                            }

                            VStack(alignment: .leading, spacing: 4) {
                                ForEach(recentHits) { hit in
                                    inlineHitRow(hit)
                                }
                            }
                        }
                    }

                    // 底部操作行
                    VStack(alignment: .leading, spacing: 8) {
                        HStack(alignment: .center, spacing: 8) {
                            if rule.status == .noisy, rule.pattern != nil {
                                VigilActionButton(
                                    title: editingNarrowAssetId == rule.assetId ? "收起收窄" : "收窄匹配",
                                    icon: "scope",
                                    tone: .accent,
                                    compact: true
                                ) {
                                    withAnimation(expandCollapseAnimation) {
                                        if editingNarrowAssetId == rule.assetId {
                                            editingNarrowAssetId = nil
                                        } else {
                                            editingNarrowAssetId = rule.assetId
                                            narrowPatternDraft = rule.pattern ?? ""
                                        }
                                    }
                                }
                                .disabled(isDisableInFlight || isNarrowInFlight)
                            }

                            if rule.ruleKind == .softRule, rule.status == .violated {
                                VigilActionButton(
                                    title: "去升为硬拦截",
                                    icon: "shield.lefthalf.filled",
                                    tone: .accent,
                                    compact: true
                                ) {
                                    upgradeSoftRuleToHardGuard(rule)
                                }
                            }

                            Spacer(minLength: 8)

                            if DistilledObservabilityPresentation.canPromoteToGlobal(for: rule) {
                                if isPromoteGlobalInFlight {
                                    HStack(spacing: 6) {
                                        ProgressView()
                                            .controlSize(.small)
                                        Text("升级中…")
                                            .font(VigilSettingsTypography.captionMedium)
                                            .foregroundStyle(VigilSettingsTheme.metaText)
                                    }
                                } else {
                                    VigilActionButton(
                                        title: "升级为全局规则",
                                        icon: "globe",
                                        tone: .neutral,
                                        compact: true
                                    ) {
                                        withAnimation(expandCollapseAnimation) {
                                            if confirmPromoteGlobalAssetId == rule.assetId {
                                                confirmPromoteGlobalAssetId = nil
                                            } else {
                                                confirmPromoteGlobalAssetId = rule.assetId
                                                confirmDemoteProjectAssetId = nil
                                                confirmDisableAssetId = nil
                                            }
                                        }
                                    }
                                    .disabled(isAnyActionInFlight)
                                }
                            }

                            if DistilledObservabilityPresentation.canDemoteToProject(for: rule),
                               let originProject = DistilledObservabilityPresentation.originProjectDisplayName(for: rule) {
                                if isDemoteProjectInFlight {
                                    HStack(spacing: 6) {
                                        ProgressView()
                                            .controlSize(.small)
                                        Text("退回中…")
                                            .font(VigilSettingsTypography.captionMedium)
                                            .foregroundStyle(VigilSettingsTheme.metaText)
                                    }
                                } else {
                                    VigilActionButton(
                                        title: "退回「\(originProject)」",
                                        icon: "arrow.uturn.backward",
                                        tone: .neutral,
                                        compact: true
                                    ) {
                                        withAnimation(expandCollapseAnimation) {
                                            if confirmDemoteProjectAssetId == rule.assetId {
                                                confirmDemoteProjectAssetId = nil
                                            } else {
                                                confirmDemoteProjectAssetId = rule.assetId
                                                confirmPromoteGlobalAssetId = nil
                                                confirmDisableAssetId = nil
                                            }
                                        }
                                    }
                                    .help("将此全局规则移回「\(originProject)」单独生效，不再影响其他项目")
                                    .disabled(isAnyActionInFlight)
                                }
                            }

                            if isDisableInFlight {
                                HStack(spacing: 6) {
                                    ProgressView()
                                        .controlSize(.small)
                                    Text("停用中…")
                                        .font(VigilSettingsTypography.captionMedium)
                                        .foregroundStyle(VigilSettingsTheme.metaText)
                                }
                            } else {
                                VigilActionButton(
                                    title: "停用并移除",
                                    icon: "trash",
                                    tone: .destructive,
                                    compact: true
                                ) {
                                    withAnimation(expandCollapseAnimation) {
                                        if confirmDisableAssetId == rule.assetId {
                                            confirmDisableAssetId = nil
                                        } else {
                                            confirmDisableAssetId = rule.assetId
                                            confirmPromoteGlobalAssetId = nil
                                            confirmDemoteProjectAssetId = nil
                                        }
                                    }
                                }
                                .disabled(isAnyActionInFlight)
                            }
                        }

                        if confirmPromoteGlobalAssetId == rule.assetId {
                            inlineActionConfirmationBar(
                                message: DistilledObservabilityPresentation.promoteToGlobalConfirmMessage(
                                    for: rule,
                                    scopeLabel: scopeLabel
                                ),
                                borderTint: PulsePalette.emerald,
                                confirmTitle: "确认升级为全局",
                                confirmIcon: "globe",
                                confirmTone: .accent,
                                isAnyActionInFlight: isAnyActionInFlight,
                                onCancel: {
                                    confirmPromoteGlobalAssetId = nil
                                },
                                onConfirm: {
                                    confirmPromoteGlobalAssetId = nil
                                    store.promoteDistilledAssetToGlobal(assetId: rule.assetId)
                                }
                            )
                        }

                        if confirmDemoteProjectAssetId == rule.assetId,
                           let originProject = DistilledObservabilityPresentation.originProjectDisplayName(for: rule) {
                            inlineActionConfirmationBar(
                                message: DistilledObservabilityPresentation.demoteToProjectConfirmMessage(
                                    for: rule,
                                    originProject: originProject
                                ),
                                borderTint: PulsePalette.sky,
                                confirmTitle: "确认退回原项目",
                                confirmIcon: "arrow.uturn.backward",
                                confirmTone: .accent,
                                isAnyActionInFlight: isAnyActionInFlight,
                                onCancel: {
                                    confirmDemoteProjectAssetId = nil
                                },
                                onConfirm: {
                                    confirmDemoteProjectAssetId = nil
                                    store.demoteActiveAssetToProject(assetId: rule.assetId)
                                }
                            )
                        }

                        if confirmDisableAssetId == rule.assetId {
                            inlineActionConfirmationBar(
                                message: "将卸载已写入的规则或脚本文件，并把这条经验退回「经验沉淀」待审列表，以后可随时重新启用。",
                                borderTint: PulsePalette.coral,
                                confirmTitle: "确认停用",
                                confirmIcon: "trash",
                                confirmTone: .destructive,
                                isAnyActionInFlight: isAnyActionInFlight,
                                onCancel: {
                                    confirmDisableAssetId = nil
                                },
                                onConfirm: {
                                    confirmDisableAssetId = nil
                                    store.disableDistilledAsset(assetId: rule.assetId)
                                }
                            )
                        }

                        if editingNarrowAssetId == rule.assetId {
                            inlineNarrowEditor(for: rule, isInFlight: isNarrowInFlight)
                        }
                    }
                }
                .padding(.horizontal, 12)
                .padding(.vertical, 10)
            }
        }
        .background(
            RoundedRectangle(cornerRadius: VigilSettingsRadius.card, style: .continuous)
                .fill(Color.white.opacity(0.03))
        )
        .overlay(
            RoundedRectangle(cornerRadius: VigilSettingsRadius.card, style: .continuous)
                .stroke(
                    isExpanded
                        ? Color.white.opacity(0.14)
                        : (isNewlyEnabled ? PulsePalette.emerald.opacity(0.28) : Color.white.opacity(0.08)),
                    lineWidth: 1
                )
        )
    }

    private func upgradeSoftRuleToHardGuard(_ rule: DistilledActiveRuleItem) {
        let draft = DistilledObservabilityPresentation.upgradeToHardGuardDraft(for: rule)
        if let settingsNavigation {
            settingsNavigation.openPolicyRuleDraft(draft)
        } else {
            store.requestOpenPolicyRuleDraft(draft)
        }
    }

    private func skillGateProtectionBlock(
        for rule: DistilledActiveRuleItem,
        isEvolutionInFlight: Bool,
        isAnyActionInFlight: Bool
    ) -> some View {
        HStack(alignment: .center, spacing: 12) {
            VStack(alignment: .leading, spacing: 3) {
                HStack(spacing: 6) {
                    Text("设为提交前必跑验收")
                        .font(VigilSettingsTypography.rowTitleStrong)
                        .foregroundStyle(VigilSettingsTheme.rowTitle)

                    if rule.deliveryGateEnabled {
                        VigilSoftTag(
                            title: "已开启",
                            tint: PulsePalette.emerald,
                            fillOpacity: 0.14
                        )
                    }
                }

                Text(DistilledObservabilityPresentation.skillGateDescriptionText(for: rule))
                    .font(VigilSettingsTypography.caption)
                    .foregroundStyle(VigilSettingsTheme.rowDescription)
                    .lineSpacing(2)
                    .fixedSize(horizontal: false, vertical: true)
            }
            .frame(maxWidth: .infinity, alignment: .leading)

            if isEvolutionInFlight {
                ProgressView()
                    .controlSize(.small)
            } else {
                Toggle(
                    "",
                    isOn: Binding(
                        get: { rule.deliveryGateEnabled },
                        set: { next in
                            guard next != rule.deliveryGateEnabled else { return }
                            store.evolveDistilledSkill(
                                assetId: rule.assetId,
                                action: next ? .escalateL3Gate : .revokeL3Gate
                            )
                        }
                    )
                )
                .labelsHidden()
                .toggleStyle(.switch)
                .controlSize(.small)
                .tint(PulsePalette.emerald)
                .disabled(isAnyActionInFlight)
            }
        }
        .padding(.horizontal, 10)
        .padding(.vertical, 8)
        .background(
            RoundedRectangle(cornerRadius: VigilSettingsRadius.inset, style: .continuous)
                .fill(VigilSettingsTheme.insetSurface)
                .overlay(
                    RoundedRectangle(cornerRadius: VigilSettingsRadius.inset, style: .continuous)
                        .stroke(
                            rule.deliveryGateEnabled
                                ? PulsePalette.emerald.opacity(0.22)
                                : Color.white.opacity(0.08),
                            lineWidth: 1
                        )
                )
        )
    }

    private func inlineActionConfirmationBar(
        message: String,
        borderTint: Color,
        confirmTitle: String,
        confirmIcon: String?,
        confirmTone: VigilButtonTone,
        isAnyActionInFlight: Bool,
        onCancel: @escaping () -> Void,
        onConfirm: @escaping () -> Void
    ) -> some View {
        HStack(alignment: .center, spacing: 10) {
            Text(message)
                .font(VigilSettingsTypography.caption)
                .foregroundStyle(VigilSettingsTheme.rowDescription)
                .lineSpacing(2)
                .fixedSize(horizontal: false, vertical: true)
                .frame(maxWidth: .infinity, alignment: .leading)

            HStack(spacing: 6) {
                VigilActionButton(
                    title: "取消",
                    tone: .neutral,
                    compact: true
                ) {
                    withAnimation(expandCollapseAnimation) {
                        onCancel()
                    }
                }
                .disabled(isAnyActionInFlight)

                VigilActionButton(
                    title: confirmTitle,
                    icon: confirmIcon,
                    tone: confirmTone,
                    compact: true
                ) {
                    onConfirm()
                }
                .disabled(isAnyActionInFlight)
            }
        }
        .padding(.horizontal, 10)
        .padding(.vertical, 8)
        .background(
            RoundedRectangle(cornerRadius: VigilSettingsRadius.inset, style: .continuous)
                .fill(VigilSettingsTheme.insetSurface)
                .overlay(
                    RoundedRectangle(cornerRadius: VigilSettingsRadius.inset, style: .continuous)
                        .stroke(borderTint.opacity(0.24), lineWidth: 1)
                )
        )
    }

    private func metricsStrip(for rule: DistilledActiveRuleItem) -> some View {
        HStack(spacing: 8) {
            Text("启用 \(rule.activeDays) 天")
            Text("·")
            Text("观察 \(rule.observedSessions) 个会话")

            if rule.ruleKind == .hardGuard, let rate = rule.precisionRate {
                Text("·")
                Text("精准度 \(Int((rate * 100).rounded()))%")
            } else if rule.ruleKind == .softRule {
                Text("·")
                if rule.fileHintCount > 0 && rule.handbookReadCount > 0 {
                    Text("自动提醒 \(rule.fileHintCount) 次 · 查阅 \(rule.handbookReadCount) 次")
                } else if rule.fileHintCount > 0 {
                    Text("自动提醒 \(rule.fileHintCount) 次")
                } else {
                    Text("查阅 \(rule.handbookReadCount) 次")
                }
            }

            if let lastHitAt = rule.lastHitAt, lastHitAt > 0 {
                Text("·")
                Text("最近命中 \(Self.formatShortDate(lastHitAt))")
            }

            Spacer(minLength: 0)
        }
        .font(VigilSettingsTypography.caption)
        .monospacedDigit()
        .foregroundStyle(VigilSettingsTheme.metaText)
    }

    private func ruleContentPreview(for rule: DistilledActiveRuleItem) -> some View {
        let previewText = (rule.pattern?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty == false)
            ? (rule.pattern ?? "")
            : rule.contentPreview

        return VStack(alignment: .leading, spacing: 4) {
            if !previewText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                Text(previewText)
                    .font(VigilSettingsTypography.code)
                    .foregroundStyle(VigilSettingsTheme.rowTitleMuted)
                    .lineLimit(4)
                    .textSelection(.enabled)
                    .padding(8)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(
                        RoundedRectangle(cornerRadius: VigilSettingsRadius.inset, style: .continuous)
                            .fill(VigilSettingsTheme.codeSurface)
                    )
            }

            if !rule.targetPaths.isEmpty {
                Text(rule.targetPaths.map(Self.abbreviatedPath).joined(separator: "  ·  "))
                    .font(VigilSettingsTypography.code)
                    .foregroundStyle(VigilSettingsTheme.metaText)
                    .lineLimit(1)
                    .truncationMode(.middle)
            }
        }
    }

    private func inlineHitRow(_ hit: DistilledRuleAuditRecord) -> some View {
        let outcome = DistilledObservabilityPresentation.outcomeDisplay(for: hit.outcome)
        let targetText = hit.target?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let detailText = hit.detail?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let summaryLine = !targetText.isEmpty ? targetText : detailText

        return HStack(spacing: 8) {
            Text(Self.formatAuditTimestamp(hit.ts))
                .font(VigilSettingsTypography.code)
                .monospacedDigit()
                .foregroundStyle(VigilSettingsTheme.metaText)

            VigilSoftTag(
                title: outcome.label,
                tint: outcome.color,
                fillOpacity: 0.14
            )

            if !summaryLine.isEmpty {
                Text(summaryLine)
                    .font(VigilSettingsTypography.code)
                    .foregroundStyle(VigilSettingsTheme.rowDescription)
                    .lineLimit(1)
                    .truncationMode(.middle)
            }

            Spacer(minLength: 0)

            if !hit.agentType.isEmpty {
                Text(AgentBrand.displayName(for: hit.agentType))
                    .font(VigilSettingsTypography.caption)
                    .foregroundStyle(VigilSettingsTheme.metaText)
            }
        }
        .padding(.vertical, 2)
    }

    private func inlineNarrowEditor(for rule: DistilledActiveRuleItem, isInFlight: Bool) -> some View {
        let trimmed = narrowPatternDraft.trimmingCharacters(in: .whitespacesAndNewlines)
        return HStack(spacing: 8) {
            TextField("输入收窄后的匹配规则…", text: $narrowPatternDraft)
                .textFieldStyle(.plain)
                .font(VigilSettingsTypography.code)
                .foregroundStyle(PulsePalette.primaryText)
                .padding(.horizontal, 10)
                .padding(.vertical, 6)
                .background(
                    RoundedRectangle(cornerRadius: VigilSettingsRadius.inset, style: .continuous)
                        .fill(VigilSettingsTheme.codeSurface)
                        .overlay(
                            RoundedRectangle(cornerRadius: VigilSettingsRadius.inset, style: .continuous)
                                .stroke(Color.white.opacity(0.10), lineWidth: 1)
                        )
                )
                .disabled(isInFlight)

            VigilActionButton(
                title: isInFlight ? "保存中…" : "保存收窄",
                icon: isInFlight ? "hourglass" : "checkmark",
                tone: .primary,
                compact: true
            ) {
                let finding = LegacyAssetAuditFinding(
                    assetId: rule.assetId,
                    title: rule.title,
                    targetLayer: rule.level,
                    severity: "warn",
                    code: "high_false_positive",
                    reason: rule.verdictReason,
                    suggestedAction: "narrow",
                    suggestedNarrowPattern: trimmed
                )
                store.narrowLegacyAuditFinding(finding, narrowPattern: trimmed)
                editingNarrowAssetId = nil
            }
            .disabled(trimmed.isEmpty || isInFlight)
            .opacity((trimmed.isEmpty || isInFlight) ? 0.55 : 1.0)
        }
    }

    // MARK: - Mode: 审计记录

    private var auditContent: some View {
        let records = filteredAuditRecords
        let activeRuleTitle = selectedAuditAssetId.flatMap { id in
            activeRules.first(where: { $0.assetId == id })?.title
        }

        return VStack(alignment: .leading, spacing: 10) {
            VStack(alignment: .leading, spacing: 8) {
                HStack(alignment: .center, spacing: 8) {
                    Text("类型")
                        .font(VigilSettingsTypography.captionMedium)
                        .foregroundStyle(VigilSettingsTheme.metaText)
                        .frame(width: 28, alignment: .leading)

                    HStack(spacing: 6) {
                        ForEach(DistilledObservabilityPresentation.RuleKindFilter.allCases) { option in
                            VigilFilterPill(
                                title: option.title,
                                isSelected: auditKindFilter == option
                            ) {
                                withAnimation(expandCollapseAnimation) {
                                    auditKindFilter = option
                                }
                            }
                        }
                    }
                }

                HStack(alignment: .center, spacing: 8) {
                    Text("结果")
                        .font(VigilSettingsTypography.captionMedium)
                        .foregroundStyle(VigilSettingsTheme.metaText)
                        .frame(width: 28, alignment: .leading)

                    ScrollView(.horizontal, showsIndicators: false) {
                        HStack(spacing: 6) {
                            ForEach(DistilledObservabilityPresentation.AuditOutcomeFilter.allCases) { option in
                                VigilFilterPill(
                                    title: option.title,
                                    dotColor: Self.outcomeFilterDotColor(for: option),
                                    isSelected: auditOutcomeFilter == option
                                ) {
                                    withAnimation(expandCollapseAnimation) {
                                        auditOutcomeFilter = option
                                    }
                                }
                            }
                        }
                    }
                }

                if selectedAuditAssetId != nil {
                    let pillTitle = (activeRuleTitle?.isEmpty == false)
                        ? "仅看：\(activeRuleTitle ?? "") ×"
                        : "仅看选定规则 ×"
                    Button {
                        withAnimation(expandCollapseAnimation) {
                            selectedAuditAssetId = nil
                        }
                    } label: {
                        Text(pillTitle)
                            .font(VigilSettingsTypography.captionMedium)
                            .foregroundStyle(PulsePalette.sky)
                            .padding(.horizontal, 9)
                            .padding(.vertical, 4)
                            .background(
                                Capsule(style: .continuous)
                                    .fill(PulsePalette.sky.opacity(0.14))
                                    .overlay(
                                        Capsule(style: .continuous)
                                            .stroke(PulsePalette.sky.opacity(0.30), lineWidth: 1)
                                    )
                            )
                    }
                    .buttonStyle(.plain)
                    .fixedSize(horizontal: true, vertical: false)
                    .focusable(false)
                    .focusEffectDisabled()
                }
            }

            if records.isEmpty {
                emptyAuditState
            } else {
                VStack(alignment: .leading, spacing: 0) {
                    ForEach(Array(records.enumerated()), id: \.element.id) { index, record in
                        if index > 0 {
                            VigilSettingsDivider()
                        }
                        auditLedgerRow(record)
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(
                    RoundedRectangle(cornerRadius: VigilSettingsRadius.card, style: .continuous)
                        .fill(Color.white.opacity(0.03))
                )
                .overlay(
                    RoundedRectangle(cornerRadius: VigilSettingsRadius.card, style: .continuous)
                        .stroke(Color.white.opacity(0.08), lineWidth: 1)
                )
            }
        }
    }

    private var emptyAuditState: some View {
        HStack(spacing: 10) {
            Text(
                auditRecords.isEmpty
                    ? "暂无已启用经验规则的命中或未遵守审计记录。"
                    : "当前筛选条件下没有匹配的审计记录。"
            )
            .font(VigilSettingsTypography.body)
            .foregroundStyle(VigilSettingsTheme.rowDescription)

            Spacer(minLength: 8)

            if !auditRecords.isEmpty {
                VigilActionButton(title: "重置筛选", tone: .neutral, compact: true) {
                    withAnimation(expandCollapseAnimation) {
                        auditKindFilter = .all
                        auditOutcomeFilter = .all
                        selectedAuditAssetId = nil
                    }
                }
            }
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 14)
        .background(
            RoundedRectangle(cornerRadius: VigilSettingsRadius.card, style: .continuous)
                .fill(Color.white.opacity(0.03))
                .overlay(
                    RoundedRectangle(cornerRadius: VigilSettingsRadius.card, style: .continuous)
                        .stroke(Color.white.opacity(0.08), lineWidth: 1)
                )
        )
    }

    private func auditLedgerRow(_ record: DistilledRuleAuditRecord) -> some View {
        let outcome = DistilledObservabilityPresentation.outcomeDisplay(for: record.outcome)
        let kindMeta = Self.kindBadgeMeta(for: record.ruleKind)
        let targetText = record.target?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let detailText = record.detail?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let agentDisplay = record.agentType.isEmpty ? "" : AgentBrand.displayName(for: record.agentType)
        let contextMeta = [agentDisplay, record.projectName]
            .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
            .filter { !$0.isEmpty }
            .joined(separator: " · ")

        return VStack(alignment: .leading, spacing: 5) {
            HStack(alignment: .center, spacing: 7) {
                Text(Self.formatAuditTimestamp(record.ts))
                    .font(VigilSettingsTypography.code)
                    .monospacedDigit()
                    .foregroundStyle(VigilSettingsTheme.metaText)

                VigilSoftTag(
                    title: outcome.label,
                    tint: outcome.color,
                    fillOpacity: 0.14
                )

                VigilSoftTag(
                    title: kindMeta.title,
                    tint: kindMeta.color,
                    fillOpacity: 0.12
                )

                Text(record.ruleTitle.isEmpty ? "未命名规则" : record.ruleTitle)
                    .font(VigilSettingsTypography.controlStrong)
                    .foregroundStyle(VigilSettingsTheme.rowTitle)
                    .lineLimit(1)
                    .truncationMode(.tail)

                Spacer(minLength: 8)

                if !contextMeta.isEmpty {
                    Text(contextMeta)
                        .font(VigilSettingsTypography.caption)
                        .foregroundStyle(VigilSettingsTheme.metaText)
                        .lineLimit(1)
                }

                if let assetId = record.assetId, !assetId.isEmpty {
                    VigilGhostLinkButton(
                        title: "查看规则",
                        icon: nil,
                        tint: PulsePalette.sky
                    ) {
                        withAnimation(expandCollapseAnimation) {
                            onlyAttention = false
                            ruleKindFilter = .all
                            expandedAssetIds.insert(assetId)
                            mode = .rules
                        }
                    }
                }
            }

            if !targetText.isEmpty || !detailText.isEmpty {
                HStack(spacing: 8) {
                    if !targetText.isEmpty {
                        Text(targetText)
                            .font(VigilSettingsTypography.code)
                            .foregroundStyle(VigilSettingsTheme.rowTitleMuted)
                            .lineLimit(1)
                            .truncationMode(.middle)
                    }
                    if !detailText.isEmpty {
                        Text(detailText)
                            .font(VigilSettingsTypography.caption)
                            .foregroundStyle(VigilSettingsTheme.rowDescription)
                            .lineLimit(1)
                            .truncationMode(.tail)
                    }
                }
            }
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 10)
    }

    // MARK: - Formatting & Visual Helpers

    static func kindBadgeMeta(for kind: DistilledRuleKind) -> (title: String, color: Color) {
        switch kind {
        case .hardGuard:
            return ("硬拦截", PulsePalette.coral)
        case .softRule:
            return ("规矩", PulsePalette.emerald)
        case .script:
            return ("技能", PulsePalette.sky)
        }
    }

    private static func fallbackStatusLabel(for status: DistilledRuleObservabilityStatus) -> String {
        switch status {
        case .effective: return "生效中"
        case .observing: return "观察中"
        case .noisy: return "误报偏高"
        case .violated: return "多次未遵守"
        case .unnecessary: return "长期未触发"
        }
    }

    private static func recommendationColor(for recommendation: DistilledRuleRecommendation) -> Color {
        switch recommendation {
        case .keep: return PulsePalette.emerald
        case .narrow: return PulsePalette.amber
        case .upgradeToL3: return PulsePalette.coral
        case .downgradeToL1: return PulsePalette.amber
        case .disable: return PulsePalette.amber
        }
    }

    private static func outcomeFilterDotColor(for filter: DistilledObservabilityPresentation.AuditOutcomeFilter) -> Color? {
        switch filter {
        case .all: return nil
        case .blockedOrConfirm: return PulsePalette.coral
        case .warned: return PulsePalette.amber
        case .overrideAllow: return PulsePalette.sky
        case .ruleViolated: return PulsePalette.coral
        case .ruleRead: return PulsePalette.emerald
        }
    }

    private static func scopeProjectLabel(for rule: DistilledActiveRuleItem) -> String {
        if rule.scope == "global" {
            return "全局"
        }
        let trimmed = rule.projectName.trimmingCharacters(in: .whitespacesAndNewlines)
        return trimmed
    }

    private static func shortScopeLabel(_ path: String) -> String {
        let trimmed = path.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return "" }
        let parts = trimmed.split(separator: "/").map(String.init).filter { !$0.isEmpty }
        if parts.count <= 2 {
            return parts.joined(separator: "/")
        }
        return parts.suffix(2).joined(separator: "/")
    }

    private static func abbreviatedPath(_ path: String) -> String {
        let home = FileManager.default.homeDirectoryForCurrentUser.path
        if path == home { return "~" }
        if path.hasPrefix(home + "/") {
            return "~/" + String(path.dropFirst(home.count + 1))
        }
        return path
    }

    private static func formatShortDate(_ rawTs: Double) -> String {
        guard rawTs > 0, rawTs.isFinite else { return "--" }
        let seconds = rawTs > 1_000_000_000_000 ? rawTs / 1000.0 : rawTs
        let date = Date(timeIntervalSince1970: seconds)
        let components = Calendar.current.dateComponents([.month, .day], from: date)
        guard let month = components.month, let day = components.day else { return "--" }
        return String(format: "%02d-%02d", month, day)
    }

    private static func formatAuditTimestamp(_ rawTs: Double) -> String {
        guard rawTs > 0, rawTs.isFinite else { return "--:--" }
        let seconds = rawTs > 1_000_000_000_000 ? rawTs / 1000.0 : rawTs
        let date = Date(timeIntervalSince1970: seconds)
        let components = Calendar.current.dateComponents([.month, .day, .hour, .minute], from: date)
        guard let month = components.month,
              let day = components.day,
              let hour = components.hour,
              let minute = components.minute else {
            return "--:--"
        }
        return String(format: "%02d-%02d %02d:%02d", month, day, hour, minute)
    }
}

private struct NewlyEnabledBreathingDot: View {
    let reduceMotion: Bool
    @State private var isBreathing: Bool = false

    var body: some View {
        ZStack {
            Circle()
                .fill(PulsePalette.emerald.opacity(reduceMotion ? 0.26 : (isBreathing ? 0.36 : 0.10)))
                .frame(width: 10, height: 10)
                .scaleEffect(reduceMotion ? 1.0 : (isBreathing ? 1.38 : 0.82))

            Circle()
                .fill(PulsePalette.emerald)
                .frame(width: 6, height: 6)
        }
        .frame(width: 12, height: 12)
        .help("新启用的条目")
        .onAppear {
            guard !reduceMotion else { return }
            withAnimation(.easeInOut(duration: 1.5).repeatForever(autoreverses: true)) {
                isBreathing = true
            }
        }
    }
}
