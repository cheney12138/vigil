import AppKit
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
            case .hardGuard: return "拦截规则"
            case .script: return "工作流 Skill"
            case .softRule: return "文本提示"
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
            case .blockedOrConfirm: return "拦截与确认"
            case .warned: return "提醒"
            case .overrideAllow: return "人工放行"
            case .ruleViolated: return "未遵守"
            case .ruleRead: return "已查阅"
            }
        }
    }

    struct RuleScopeTab: Identifiable, Equatable {
        let id: String
        let label: String
        let count: Int
        let isGlobal: Bool
        let isActiveWorkspace: Bool
    }

    struct RuleProjectGroup: Identifiable, Equatable {
        let id: String
        let title: String
        let isolationHint: String
        let isGlobal: Bool
        let isActiveWorkspace: Bool
        let rules: [DistilledActiveRuleItem]
    }

    static func normalizedScopeId(for rule: DistilledActiveRuleItem) -> String {
        if rule.scope == "global" {
            return "global"
        }
        let trimmedName = rule.projectName.trimmingCharacters(in: .whitespacesAndNewlines)
        if !trimmedName.isEmpty {
            return trimmedName
        }
        if let rawKey = rule.projectKey?.trimmingCharacters(in: .whitespacesAndNewlines),
           !rawKey.isEmpty {
            if rawKey.contains("/") {
                let base = URL(fileURLWithPath: rawKey).lastPathComponent
                if !base.isEmpty && base != "/" {
                    return base
                }
            }
            if rawKey != "/" {
                return rawKey
            }
        }
        return "global"
    }

    static func scopeTabs(
        for rules: [DistilledActiveRuleItem],
        activeProjectName: String? = nil
    ) -> [RuleScopeTab] {
        var tabs: [RuleScopeTab] = [
            RuleScopeTab(
                id: "all",
                label: "全部",
                count: rules.count,
                isGlobal: false,
                isActiveWorkspace: false
            )
        ]

        var globalCount = 0
        var projectCounts: [String: Int] = [:]
        for rule in rules {
            let scopeId = normalizedScopeId(for: rule)
            if scopeId == "global" {
                globalCount += 1
            } else {
                projectCounts[scopeId, default: 0] += 1
            }
        }

        let trimmedActive = activeProjectName?.trimmingCharacters(in: .whitespacesAndNewlines)
        let activeProject = (trimmedActive?.isEmpty == false) ? trimmedActive : nil

        if let activeProject, let activeCount = projectCounts[activeProject], activeCount > 0 {
            tabs.append(
                RuleScopeTab(
                    id: activeProject,
                    label: activeProject,
                    count: activeCount,
                    isGlobal: false,
                    isActiveWorkspace: true
                )
            )
        }

        let remainingProjects = projectCounts
            .filter { $0.key != activeProject && $0.value > 0 }
            .sorted { lhs, rhs in
                if lhs.value == rhs.value { return lhs.key < rhs.key }
                return lhs.value > rhs.value
            }

        for (project, count) in remainingProjects {
            tabs.append(
                RuleScopeTab(
                    id: project,
                    label: project,
                    count: count,
                    isGlobal: false,
                    isActiveWorkspace: false
                )
            )
        }

        if globalCount > 0 {
            tabs.append(
                RuleScopeTab(
                    id: "global",
                    label: "全局通用",
                    count: globalCount,
                    isGlobal: true,
                    isActiveWorkspace: false
                )
            )
        }

        return tabs
    }

    static func groupRulesByProject(
        _ rules: [DistilledActiveRuleItem],
        activeProjectName: String? = nil
    ) -> [RuleProjectGroup] {
        var globalRules: [DistilledActiveRuleItem] = []
        var projectBuckets: [String: [DistilledActiveRuleItem]] = [:]

        for rule in rules {
            let scopeId = normalizedScopeId(for: rule)
            if scopeId == "global" {
                globalRules.append(rule)
            } else {
                projectBuckets[scopeId, default: []].append(rule)
            }
        }

        let trimmedActive = activeProjectName?.trimmingCharacters(in: .whitespacesAndNewlines)
        let activeProject = (trimmedActive?.isEmpty == false) ? trimmedActive : nil

        var groups: [RuleProjectGroup] = []

        if let activeProject, let activeRules = projectBuckets[activeProject], !activeRules.isEmpty {
            groups.append(
                RuleProjectGroup(
                    id: activeProject,
                    title: activeProject,
                    isolationHint: "仅在 \(activeProject) 生效 · 不污染其他项目",
                    isGlobal: false,
                    isActiveWorkspace: true,
                    rules: activeRules
                )
            )
        }

        let remainingProjects = projectBuckets
            .filter { $0.key != activeProject && !$0.value.isEmpty }
            .sorted { lhs, rhs in
                if lhs.value.count == rhs.value.count { return lhs.key < rhs.key }
                return lhs.value.count > rhs.value.count
            }

        for (project, projectRules) in remainingProjects {
            groups.append(
                RuleProjectGroup(
                    id: project,
                    title: project,
                    isolationHint: "仅在 \(project) 生效 · 不污染其他项目",
                    isGlobal: false,
                    isActiveWorkspace: false,
                    rules: projectRules
                )
            )
        }

        if !globalRules.isEmpty {
            groups.append(
                RuleProjectGroup(
                    id: "global",
                    title: "全局通用",
                    isolationHint: "全局生效 · 对本机所有项目生效",
                    isGlobal: true,
                    isActiveWorkspace: false,
                    rules: globalRules
                )
            )
        }

        return groups
    }

    static func scopeCoverageSummary(for rules: [DistilledActiveRuleItem]) -> String? {
        guard !rules.isEmpty else { return nil }
        var projectIds = Set<String>()
        var hasGlobal = false
        for rule in rules {
            let scopeId = normalizedScopeId(for: rule)
            if scopeId == "global" {
                hasGlobal = true
            } else {
                projectIds.insert(scopeId)
            }
        }
        let projectCount = projectIds.count
        if projectCount > 0 && hasGlobal {
            return "覆盖 \(projectCount) 个项目与全局"
        }
        if projectCount > 0 {
            return "覆盖 \(projectCount) 个项目"
        }
        return "全部为全局规则"
    }

    static func pendingCandidatesSummaryText(for candidates: [AssetCandidate]) -> String {
        var projectCounts: [String: Int] = [:]
        for candidate in candidates where candidate.scope != "global" {
            let trimmed = candidate.projectName.trimmingCharacters(in: .whitespacesAndNewlines)
            if !trimmed.isEmpty {
                projectCounts[trimmed, default: 0] += 1
            }
        }
        let sortedProjects = projectCounts.sorted { lhs, rhs in
            if lhs.value == rhs.value { return lhs.key < rhs.key }
            return lhs.value > rhs.value
        }

        switch sortedProjects.count {
        case 0:
            return "新捕捉到 \(candidates.count) 条全局通用待确认建议"
        case 1:
            let project = sortedProjects[0].key
            return "新捕捉到 \(candidates.count) 条待确认建议（\(project) 项目 · 按项目隔离生效）"
        case 2:
            let p1 = sortedProjects[0].key
            let p2 = sortedProjects[1].key
            return "新捕捉到 \(candidates.count) 条待确认建议（覆盖 \(p1)、\(p2) 2 个项目 · 按项目隔离）"
        default:
            let p1 = sortedProjects[0].key
            let p2 = sortedProjects[1].key
            return "新捕捉到 \(candidates.count) 条待确认建议（覆盖 \(p1)、\(p2) 等 \(sortedProjects.count) 个项目 · 按项目隔离）"
        }
    }

    static func expandedScopeExplanation(
        for rule: DistilledActiveRuleItem,
        abbreviatedPath: String?
    ) -> (title: String, detail: String, pathText: String?, isGlobal: Bool) {
        let trimmedPath = abbreviatedPath?.trimmingCharacters(in: .whitespacesAndNewlines)
        let pathText = (trimmedPath?.isEmpty == false) ? trimmedPath : nil
        let scopeId = normalizedScopeId(for: rule)
        if rule.scope == "global" || scopeId == "global" {
            let detail: String
            if let origin = originProjectDisplayName(for: rule) {
                detail = "对本机所有项目生效（原提取自 \(origin)，可在下方一键退回）"
            } else {
                detail = "对本机所有项目生效"
            }
            return (title: "全局生效", detail: detail, pathText: pathText, isGlobal: true)
        }
        return (
            title: "仅在 \(scopeId) 生效",
            detail: "项目隔离 · 不污染其他项目上下文",
            pathText: pathText,
            isGlobal: false
        )
    }

    static func filterRules(
        _ rules: [DistilledActiveRuleItem],
        kindFilter: RuleKindFilter,
        onlyAttention: Bool,
        scopeFilter: String = "all"
    ) -> [DistilledActiveRuleItem] {
        rules.filter { rule in
            if scopeFilter != "all" {
                guard normalizedScopeId(for: rule) == scopeFilter else { return false }
            }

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

    static func normalizedAuditProject(for record: DistilledRuleAuditRecord) -> String {
        let trimmed = record.projectName.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmed.isEmpty || trimmed == "global" || trimmed == "全局" {
            return "global"
        }
        return trimmed
    }

    static func auditProjectOptions(
        for records: [DistilledRuleAuditRecord]
    ) -> [(id: String, label: String, count: Int)] {
        var globalCount = 0
        var projectCounts: [String: Int] = [:]
        for record in records {
            let key = normalizedAuditProject(for: record)
            if key == "global" {
                globalCount += 1
            } else {
                projectCounts[key, default: 0] += 1
            }
        }

        var options: [(id: String, label: String, count: Int)] = [
            (id: "all", label: "全部项目", count: records.count)
        ]

        let sortedProjects = projectCounts.sorted { lhs, rhs in
            if lhs.value == rhs.value { return lhs.key < rhs.key }
            return lhs.value > rhs.value
        }
        for (project, count) in sortedProjects {
            options.append((id: project, label: project, count: count))
        }

        if globalCount > 0 {
            options.append((id: "global", label: "全局通用", count: globalCount))
        }

        return options
    }

    static func filterAuditRecords(
        _ records: [DistilledRuleAuditRecord],
        kindFilter: RuleKindFilter,
        outcomeFilter: AuditOutcomeFilter,
        assetIdFilter: String?,
        projectFilter: String = "all"
    ) -> [DistilledRuleAuditRecord] {
        let normalizedAssetId = assetIdFilter?.trimmingCharacters(in: .whitespacesAndNewlines)

        return records.filter { record in
            if projectFilter != "all" {
                guard normalizedAuditProject(for: record) == projectFilter else { return false }
            }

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
                parts.append("拦截 \(rule.denyCount)")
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
                return "提交前必检 · 已调用 \(rule.totalHits) 次 · 拦截 \(rule.gateBlockCount) 次"
            }
            if rule.bypassCount > 0 {
                return "已调用 \(rule.totalHits) 次 · 未使用 \(rule.bypassCount) 次"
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
        rule.deliveryGateEnabled ? "取消提交前检查" : "设为提交前检查"
    }

    static func evolutionPrimaryButtonTooltip(for rule: DistilledActiveRuleItem) -> String {
        rule.deliveryGateEnabled
            ? "取消提交前检查，恢复为按需复用的普通工作流 Skill"
            : "把这组验证步骤设为提交前检查清单；AI 自己手敲跑完所有步骤同样放行，只有漏跑步骤时才在提交前弹确认"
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
        let plainReason = "升级自反复未遵守的文本提示「\(displayTitle)」：改为执行前拦截规则"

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
            return "已加入提交前检查清单：改过相关代码若漏跑其中步骤就想 git commit / push，会先弹确认防漏测（AI 自己手敲跑完所有步骤同样直接放行）"
        }
        return "把这组步骤作为提交前检查清单：改过相关代码若漏跑其中步骤就想 git commit / push，会先弹确认防漏测（AI 自己手敲跑完所有步骤同样直接放行，不强求必须调用脚本）"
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
            return "将把这条拦截规则从\(scopeText)迁移至全局规则（~/.agentpulse/rules.json），之后对本机所有项目生效。"
        case .softRule:
            return "将把这条文本提示从\(scopeText)迁移至全局规范，之后对所有 AI 工具与项目生效。"
        case .script:
            return "将把这条工作流 Skill 从\(scopeText)迁移至全局目录，之后对本机所有项目生效。"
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
            return "将把这条拦截规则从全局规则移回\(originText)单独生效，不再影响其他项目。"
        case .softRule:
            return "将把这条文本提示从全局规范移回\(originText)单独生效，不再影响其他项目。"
        case .script:
            return "将把这条工作流 Skill 从全局目录移回\(originText)单独生效，不再影响其他项目。"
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
            return ("已拦截", PulsePalette.coral)
        case .confirmed:
            return ("弹出确认", PulsePalette.amber)
        case .overrideAllow:
            return ("人工放行", PulsePalette.sky)
        case .warned:
            return ("触发告警", PulsePalette.amber)
        case .ruleRead:
            return ("已查阅生效", PulsePalette.emerald)
        case .ruleViolated:
            return ("未遵守提示", PulsePalette.coral)
        case .skillBypass:
            return ("未调用 Skill", PulsePalette.amber)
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

    static func loadingSchematicModel(
        activeRules: [DistilledActiveRuleItem],
        pendingCandidates: [AssetCandidate],
        selectedScopeFilter: String,
        activeWorkspaceProjectName: String?
    ) -> ProjectScopedLoadingSchematicModel {
        let trimmedActiveWorkspace = activeWorkspaceProjectName?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        var activeProjectCounts: [String: Int] = [:]
        var globalRuleCount = 0

        for rule in activeRules {
            let scopeId = normalizedScopeId(for: rule)
            if scopeId == "global" {
                globalRuleCount += 1
            } else {
                activeProjectCounts[scopeId, default: 0] += 1
            }
        }

        // 若已启用规则不足 2 个项目，用待审建议中的真实项目名补充对比示例，保持示意图贴近用户真实工作区
        var candidateProjectCounts: [String: Int] = [:]
        for candidate in pendingCandidates where candidate.scope != "global" {
            let name = candidate.projectName.trimmingCharacters(in: .whitespacesAndNewlines)
            if !name.isEmpty {
                candidateProjectCounts[name, default: 0] += 1
            }
        }

        let sortedActiveProjects = activeProjectCounts.keys.sorted { lhs, rhs in
            let lCount = activeProjectCounts[lhs] ?? 0
            let rCount = activeProjectCounts[rhs] ?? 0
            if lCount != rCount { return lCount > rCount }
            return lhs.localizedCaseInsensitiveCompare(rhs) == .orderedAscending
        }

        let sortedCandidateProjects = candidateProjectCounts.keys.sorted { lhs, rhs in
            let lCount = candidateProjectCounts[lhs] ?? 0
            let rCount = candidateProjectCounts[rhs] ?? 0
            if lCount != rCount { return lCount > rCount }
            return lhs.localizedCaseInsensitiveCompare(rhs) == .orderedAscending
        }

        if selectedScopeFilter == "global" {
            let totalProjectRules = activeProjectCounts.values.reduce(0, +)
            return ProjectScopedLoadingSchematicModel(
                focusProjectName: nil,
                isGlobalFocus: true,
                focusRuleCount: globalRuleCount,
                dormantProjectSampleName: sortedActiveProjects.first ?? sortedCandidateProjects.first,
                dormantProjectCount: activeProjectCounts.count,
                dormantRuleCount: totalProjectRules,
                globalRuleCount: globalRuleCount
            )
        }

        let focusProject: String? = {
            if selectedScopeFilter != "all" {
                return selectedScopeFilter
            }
            if !trimmedActiveWorkspace.isEmpty, activeProjectCounts[trimmedActiveWorkspace] != nil {
                return trimmedActiveWorkspace
            }
            if let topActive = sortedActiveProjects.first {
                return topActive
            }
            if !trimmedActiveWorkspace.isEmpty {
                return trimmedActiveWorkspace
            }
            return sortedCandidateProjects.first
        }()

        let focusCount = focusProject.flatMap { activeProjectCounts[$0] } ?? 0
        let otherActiveProjects = sortedActiveProjects.filter { $0 != focusProject }
        let otherActiveRuleCount = otherActiveProjects.reduce(0) { $0 + (activeProjectCounts[$1] ?? 0) }
        let otherSampleName = otherActiveProjects.first
            ?? sortedCandidateProjects.first(where: { $0 != focusProject })
        let dormantProjectsCount = !otherActiveProjects.isEmpty
            ? otherActiveProjects.count
            : (otherSampleName == nil ? 0 : 1)

        return ProjectScopedLoadingSchematicModel(
            focusProjectName: focusProject,
            isGlobalFocus: false,
            focusRuleCount: focusCount,
            dormantProjectSampleName: otherSampleName,
            dormantProjectCount: dormantProjectsCount,
            dormantRuleCount: otherActiveRuleCount,
            globalRuleCount: globalRuleCount
        )
    }
}

enum RulesWorkbenchMode: Equatable, Sendable {
    case rules
    case localCleanup
    case combined
}

struct DistilledObservabilityView: View {
    let store: PulseStore
    var navigation: SettingsNavigationModel? = nil
    var initialSoftHabitsExpanded: Bool = false
    var workbenchMode: RulesWorkbenchMode = .combined
    var onJumpToExperience: () -> Void = {}
    var onOpenPendingCandidates: (() -> Void)? = nil

    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.vigilSettingsNavigation) private var settingsNavigation
    @State private var topFilter: RulesCleanupTopFilter = .activeRules
    @State private var selectedScopeFilter: String = "all"
    @State private var ruleKindFilter: DistilledObservabilityPresentation.RuleKindFilter = .all
    @State private var isRuleKindPopoverPresented: Bool = false
    @State private var showLoadingSchematic: Bool = false
    @State private var onlyAttention: Bool = false
    @State private var expandedAssetIds: Set<String> = []
    @State private var expandedRecentHitsAssetIds: Set<String> = []
    @State private var editingNarrowAssetId: String? = nil
    @State private var narrowPatternDraft: String = ""
    @State private var confirmDisableAssetId: String? = nil
    @State private var confirmPromoteGlobalAssetId: String? = nil
    @State private var confirmDemoteProjectAssetId: String? = nil
    @State private var isSoftHabitsExpanded: Bool = false
    @State private var isManagedInventoryExpanded: Bool = false
    @State private var confirmCustomRulePlaybookKey: String? = nil

    init(
        store: PulseStore,
        navigation: SettingsNavigationModel? = nil,
        initialTopFilter: RulesCleanupTopFilter = .activeRules,
        initialSoftHabitsExpanded: Bool = false,
        workbenchMode: RulesWorkbenchMode = .combined,
        onJumpToExperience: @escaping () -> Void = {},
        onOpenPendingCandidates: (() -> Void)? = nil
    ) {
        self.store = store
        self.navigation = navigation
        self.initialSoftHabitsExpanded = initialSoftHabitsExpanded
        self.workbenchMode = workbenchMode
        self.onJumpToExperience = onJumpToExperience
        self.onOpenPendingCandidates = onOpenPendingCandidates
        let resolvedInitialFilter: RulesCleanupTopFilter = {
            switch workbenchMode {
            case .localCleanup:
                return (initialTopFilter == .unused || initialTopFilter == .convertible || initialTopFilter == .archived)
                    ? initialTopFilter
                    : .unused
            case .rules:
                return (initialTopFilter == .pendingReview || initialTopFilter == .activeRules || initialTopFilter == .audit)
                    ? initialTopFilter
                    : .activeRules
            case .combined:
                return initialTopFilter
            }
        }()
        self._topFilter = State(initialValue: resolvedInitialFilter)
        self._isSoftHabitsExpanded = State(initialValue: initialSoftHabitsExpanded)
    }

    @State private var auditKindFilter: DistilledObservabilityPresentation.RuleKindFilter = .all
    @State private var isAuditKindPopoverPresented: Bool = false
    @State private var auditProjectFilter: String = "all"
    @State private var isAuditProjectPopoverPresented: Bool = false
    @State private var auditOutcomeFilter: DistilledObservabilityPresentation.AuditOutcomeFilter = .all
    @State private var selectedAuditAssetId: String? = nil
    @State private var auditVisibleLimit: Int = 40
    @State private var copiedPreviewAssetId: String? = nil
    @State private var copyPreviewResetTask: Task<Void, Never>? = nil

    private var chevronAnimation: Animation? {
        reduceMotion ? nil : VigilSettingsMotion.hover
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
            onlyAttention: effectiveOnlyAttention,
            scopeFilter: effectiveOnlyAttention ? "all" : selectedScopeFilter
        )
    }

    private var filteredAuditRecords: [DistilledRuleAuditRecord] {
        DistilledObservabilityPresentation.filterAuditRecords(
            auditRecords,
            kindFilter: auditKindFilter,
            outcomeFilter: auditOutcomeFilter,
            assetIdFilter: selectedAuditAssetId,
            projectFilter: auditProjectFilter
        )
    }

    private var resolvedNavigation: SettingsNavigationModel? {
        navigation ?? settingsNavigation
    }

    private var ablationCounts: [ContextAblationFilter: Int] {
        guard let items = store.contextAblationSnapshot?.items else { return [:] }
        return ContextAblationView.computeFilterCounts(in: items)
    }

    private var embeddedAblationFilterBinding: Binding<ContextAblationFilter> {
        Binding(
            get: {
                switch topFilter {
                case .unused: return .zombie
                case .convertible: return .mechanical
                case .archived: return .archived
                default: return .zombie
                }
            },
            set: { next in
                switch next {
                case .zombie: topFilter = .unused
                case .mechanical: topFilter = .convertible
                case .deadRef: topFilter = .unused
                case .archived: topFilter = .archived
                case .all: topFilter = .unused
                }
            }
        )
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            if workbenchMode != .localCleanup {
                topFilterPillBar
            }

            switch effectiveTopFilter {
            case .pendingReview:
                ExperienceDistillView(
                    store: store,
                    onOpenActiveRules: {
                        topFilter = .activeRules
                        resolvedNavigation?.requestScroll(to: "settingsTopAnchor")
                    },
                    onOpenModelSettings: {
                        store.requestOpenSettings(tab: .toolsAndRuntime, dataSourcesSubtab: .models)
                    }
                )
            case .activeRules:
                if let notice = store.distillObservabilityNotice {
                    observabilityNoticeBanner(notice)
                }
                rulesContent
                softHabitsCollapsibleSection
                    .id("vigil-soft-habits-section")
            case .audit:
                if let notice = store.distillObservabilityNotice {
                    observabilityNoticeBanner(notice)
                }
                auditContent
            case .unused, .convertible, .archived:
                localCleanupSection
                    .padding(.top, workbenchMode == .localCleanup ? 14 : 0)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .onAppear {
            if applyPendingCleanupFilterIfNeeded() {
                // Deep-link filter wins over highlighted-asset default.
            } else if !store.highlightedNewlyEnabledAssetIds.isEmpty {
                topFilter = .activeRules
                selectedScopeFilter = "all"
                ruleKindFilter = .all
                onlyAttention = false
            }
            if let focusedId = resolvedNavigation?.focusedPlaybookId, !focusedId.isEmpty {
                isSoftHabitsExpanded = true
            }
            syncManagedInventoryExpansionIfNeeded()
            store.markNewlyEnabledDistilledTabViewed()
        }
        .onChange(of: resolvedNavigation?.rulesCleanupFilterNonce ?? 0) { _, _ in
            _ = applyPendingCleanupFilterIfNeeded()
        }
        .onChange(of: store.managedArtifacts?.summary.legacyCount ?? 0) { _, _ in
            syncManagedInventoryExpansionIfNeeded()
        }
        .onChange(of: resolvedNavigation?.scrollTargetNonce ?? 0) { _, _ in
            syncManagedInventoryExpansionIfNeeded()
        }
        .onChange(of: resolvedNavigation?.focusedPlaybookNonce ?? 0) { _, _ in
            if let focusedId = resolvedNavigation?.focusedPlaybookId, !focusedId.isEmpty {
                topFilter = .activeRules
                isSoftHabitsExpanded = true
            }
        }
        .onChange(of: activeRules.map(\.assetId)) { _, _ in
            if selectedScopeFilter != "all" {
                let hasMatchingScope = activeRules.contains {
                    DistilledObservabilityPresentation.normalizedScopeId(for: $0) == selectedScopeFilter
                }
                if !hasMatchingScope {
                    selectedScopeFilter = "all"
                }
            }
        }
        .onDisappear {
            copyPreviewResetTask?.cancel()
            copyPreviewResetTask = nil
            copiedPreviewAssetId = nil
            store.clearAllHighlightedNewlyEnabledAssets()
        }
    }

    @discardableResult
    private func applyPendingCleanupFilterIfNeeded() -> Bool {
        guard let pending = resolvedNavigation?.consumePendingRulesCleanupFilter() else {
            return false
        }
        topFilter = pending
        return true
    }

    private func syncManagedInventoryExpansionIfNeeded() {
        let hasLegacy = (store.managedArtifacts?.summary.legacyCount ?? 0) > 0
        let isTarget = resolvedNavigation?.scrollTargetId == "vigil-managed-artifacts-inventory"
        if hasLegacy || isTarget {
            isManagedInventoryExpanded = true
        }
    }

    private var managedInventorySummary: String {
        guard let summary = store.managedArtifacts?.summary else {
            return store.isConnected ? "按需展开查看" : "连接后台后查看"
        }
        var parts = ["已生效 \(summary.activeCount) 项"]
        if summary.legacyCount > 0 {
            parts.append("旧版待迁 \(summary.legacyCount) 项")
        }
        return parts.joined(separator: " · ")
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
                    title: "去待审建议查看",
                    icon: "arrow.right",
                    tint: PulsePalette.sky
                ) {
                    store.dismissDistillObservabilityNotice()
                    topFilter = .pendingReview
                }
            }

            Button {
                store.dismissDistillObservabilityNotice()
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
                .overlay(
                    RoundedRectangle(cornerRadius: VigilSettingsRadius.control, style: .continuous)
                        .stroke(tint.opacity(0.24), lineWidth: 1)
                )
        )
    }

    // MARK: - Top 3-Section Peer Bar & Summary

    private var isLocalCleanupSelected: Bool {
        topFilter == .unused || topFilter == .convertible || topFilter == .archived
    }

    private var isActiveOrAuditSelected: Bool {
        topFilter == .activeRules || topFilter == .audit
    }

    private var effectiveTopFilter: RulesCleanupTopFilter {
        switch workbenchMode {
        case .localCleanup:
            return isLocalCleanupSelected ? topFilter : .unused
        case .rules:
            return isLocalCleanupSelected ? .activeRules : topFilter
        case .combined:
            return topFilter
        }
    }

    private var topFilterPillBar: some View {
        let pendingCount = store.totalPendingRuleReviewCount
        let hasAblationSnapshot = store.contextAblationSnapshot != nil
        let zombieCount = store.contextAblationSnapshot?.zombieCount ?? (ablationCounts[.zombie] ?? 0)

        return HStack(alignment: .center, spacing: 6) {
            VigilFilterPill(
                title: RulesCleanupTopFilter.pendingReview.title,
                count: pendingCount > 0 ? pendingCount : nil,
                dotColor: pendingCount > 0 ? PulsePalette.sky : nil,
                isSelected: effectiveTopFilter == .pendingReview
            ) {
                topFilter = .pendingReview
            }

            VigilFilterPill(
                title: RulesCleanupTopFilter.activeRules.title,
                count: activeRules.isEmpty ? nil : activeRules.count,
                isSelected: effectiveTopFilter == .activeRules
            ) {
                topFilter = .activeRules
            }

            VigilFilterPill(
                title: RulesCleanupTopFilter.audit.title,
                count: auditRecords.isEmpty ? nil : auditRecords.count,
                isSelected: effectiveTopFilter == .audit
            ) {
                topFilter = .audit
            }

            Spacer(minLength: 8)

            if effectiveTopFilter == .activeRules || effectiveTopFilter == .audit {
                if effectiveTopFilter == .activeRules {
                    VigilGhostLinkButton(
                        title: showLoadingSchematic ? "收起图解" : "加载原理",
                        icon: showLoadingSchematic ? "chevron.up" : "point.3.connected.trianglepath.dotted"
                    ) {
                        showLoadingSchematic.toggle()
                    }
                    .help(showLoadingSchematic ? "收起按项目按需加载机制示意图" : "查看按项目按需加载机制示意图")
                }

                VigilActionButton(
                    title: store.isLocalDistillRefreshing ? "刷新中…" : "刷新",
                    icon: store.isLocalDistillRefreshing ? "hourglass" : "arrow.clockwise",
                    tone: .neutral,
                    compact: true
                ) {
                    store.triggerDistillScanNow(includeSemanticJudge: false)
                }
                .disabled(store.isDistillScanning)
                .opacity(store.isDistillScanning ? 0.72 : 1.0)
                .help("刷新生效中规则表现与近期触发记录")
            }

            if workbenchMode == .combined {
                VigilFilterPill(
                    title: "本机清理",
                    count: hasAblationSnapshot && zombieCount > 0 ? zombieCount : nil,
                    dotColor: hasAblationSnapshot && zombieCount > 0 ? PulsePalette.amber : nil,
                    isSelected: isLocalCleanupSelected
                ) {
                    if !isLocalCleanupSelected {
                        topFilter = .unused
                    }
                }
            }
        }
        .padding(.top, 16)
    }

    private var localCleanupSection: some View {
        let snapshot = store.contextAblationSnapshot
        let zombieCount = snapshot?.zombieCount ?? (ablationCounts[.zombie] ?? 0)
        let mechFileCount = snapshot?.resolvedMechanicalFileCount ?? (ablationCounts[.mechanical] ?? 0)
        let mechClauseCount = snapshot?.mechanicalCandidateCount ?? 0
        let archivedCount = snapshot?.archivedCount ?? (ablationCounts[.archived] ?? 0)
        let convertibleTitle = mechClauseCount > 0
            ? "可转拦截 (\(mechFileCount) 份 · \(mechClauseCount) 条)"
            : "可转拦截 (\(mechFileCount) 份)"

        return VStack(alignment: .leading, spacing: 10) {
            Text("扫描本机各 AI 工具的 Skill 与指令文档，归档不影响 Vigil 规则。")
                .font(VigilSettingsTypography.caption)
                .foregroundStyle(VigilSettingsTheme.metaText)
                .lineLimit(2)

            HStack(alignment: .center, spacing: 6) {
                VigilFilterPill(
                    title: "闲置未用 (\(zombieCount) 份)",
                    dotColor: zombieCount > 0 ? PulsePalette.amber : nil,
                    isSelected: topFilter == .unused
                ) {
                    topFilter = .unused
                }

                VigilFilterPill(
                    title: convertibleTitle,
                    dotColor: mechFileCount > 0 ? PulsePalette.sky : nil,
                    isSelected: topFilter == .convertible
                ) {
                    topFilter = .convertible
                }

                VigilFilterPill(
                    title: "已归档 (\(archivedCount) 份)",
                    isSelected: topFilter == .archived
                ) {
                    topFilter = .archived
                }

                Spacer(minLength: 0)
            }

            ContextAblationView(
                store: store,
                navigation: resolvedNavigation,
                embeddedFilter: embeddedAblationFilterBinding,
                hideTopCategoryPills: true
            )

            let legacyCount = store.managedArtifacts?.summary.legacyCount ?? 0
            VigilCollapsibleSection(
                "Vigil 写入的文件与旧版迁移盘点",
                summary: managedInventorySummary,
                badge: legacyCount > 0 ? "待迁移 \(legacyCount)" : nil,
                badgeTint: PulsePalette.amber,
                topPadding: 14,
                isExpanded: $isManagedInventoryExpanded
            ) {
                ManagedArtifactsView(
                    store: store,
                    showPageHeader: false,
                    displayMode: .inventoryAndMigration,
                    onUpgradeToL3: { draft in
                        resolvedNavigation?.openPolicyRuleDraft(draft)
                    },
                    onNarrowPolicyGuard: { item in
                        resolvedNavigation?.inspectPolicyGuardArtifact(item)
                    }
                )
                .padding(.horizontal, 12)
                .padding(.bottom, 12)
            }
            .id("vigil-managed-artifacts-inventory")
        }
    }

    private var topSummaryBar: some View {
        HStack(alignment: .center, spacing: 10) {
            HStack(spacing: 6) {
                VigilFilterPill(
                    title: "规则列表",
                    count: activeRules.isEmpty ? nil : activeRules.count,
                    isSelected: topFilter == .activeRules
                ) {
                    topFilter = .activeRules
                }

                VigilFilterPill(
                    title: RulesCleanupTopFilter.audit.title,
                    count: auditRecords.isEmpty ? nil : auditRecords.count,
                    isSelected: topFilter == .audit
                ) {
                    topFilter = .audit
                }
            }

            HStack(spacing: 6) {
                Text("命中 \(summary.hitRuleCount)")
                    .font(VigilSettingsTypography.caption)
                    .monospacedDigit()
                    .lineLimit(1)
                    .fixedSize(horizontal: true, vertical: false)
                    .foregroundStyle(VigilSettingsTheme.rowDescription)

                if let coverageSummary = DistilledObservabilityPresentation.scopeCoverageSummary(for: activeRules) {
                    Text("·")
                        .font(VigilSettingsTypography.caption)
                        .foregroundStyle(VigilSettingsTheme.metaText)

                    Text(coverageSummary)
                        .font(VigilSettingsTypography.caption)
                        .monospacedDigit()
                        .lineLimit(1)
                        .fixedSize(horizontal: true, vertical: false)
                        .foregroundStyle(VigilSettingsTheme.metaText)
                }
            }

            Spacer(minLength: 8)

            if topFilter == .activeRules {
                VigilGhostLinkButton(
                    title: showLoadingSchematic ? "收起图解" : "加载原理",
                    icon: showLoadingSchematic ? "chevron.up" : "point.3.connected.trianglepath.dotted"
                ) {
                    showLoadingSchematic.toggle()
                }
                .help(showLoadingSchematic ? "收起按项目按需加载机制示意图" : "查看按项目按需加载机制示意图")
            }

            VigilActionButton(
                title: store.isLocalDistillRefreshing ? "刷新中…" : "刷新",
                icon: store.isLocalDistillRefreshing ? "hourglass" : "arrow.clockwise",
                tone: .neutral,
                compact: true
            ) {
                store.triggerDistillScanNow(includeSemanticJudge: false)
            }
            .disabled(store.isDistillScanning)
            .opacity(store.isDistillScanning ? 0.72 : 1.0)
            .help("刷新生效中规则表现与近期触发记录")
        }
    }

    // MARK: - Mode: 规则效果

    private var rulesContent: some View {
        let groupedRules = DistilledObservabilityPresentation.groupRulesByProject(
            filteredRules,
            activeProjectName: store.selectedWorkspace?.projectName
        )
        let schematicModel = DistilledObservabilityPresentation.loadingSchematicModel(
            activeRules: activeRules,
            pendingCandidates: store.assetCandidates,
            selectedScopeFilter: effectiveOnlyAttention ? "all" : selectedScopeFilter,
            activeWorkspaceProjectName: store.selectedWorkspace?.projectName
        )

        return VStack(alignment: .leading, spacing: 12) {
            if showLoadingSchematic {
                ProjectScopedLoadingSchematicBanner(model: schematicModel)
            }

            rulesFilterBar

            if activeRules.isEmpty {
                emptyRulesState
            } else if filteredRules.isEmpty {
                emptyFilteredRulesState
            } else {
                VStack(alignment: .leading, spacing: 8) {
                    ForEach(Array(groupedRules.enumerated()), id: \.element.id) { index, group in
                        VStack(alignment: .leading, spacing: 8) {
                            projectGroupHeader(group)
                                .padding(.top, index == 0 ? 2 : 10)

                            VStack(alignment: .leading, spacing: 8) {
                                ForEach(group.rules) { rule in
                                    ruleRowCard(rule)
                                }
                            }
                        }
                        .frame(maxWidth: .infinity, alignment: .leading)
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
            }
        }
    }

    private func projectGroupHeader(_ group: DistilledObservabilityPresentation.RuleProjectGroup) -> some View {
        HStack(alignment: .center, spacing: 8) {
            HStack(alignment: .center, spacing: 6) {
                Image(systemName: group.isGlobal ? "globe" : "folder.fill")
                    .font(.system(size: 11, weight: .medium))
                    .foregroundStyle(group.isGlobal ? VigilSettingsTheme.metaText : PulsePalette.sky.opacity(0.88))

                Text(group.title)
                    .font(VigilSettingsTypography.sectionTitle)
                    .foregroundStyle(VigilSettingsTheme.rowTitle)
                    .lineLimit(1)

                if group.isActiveWorkspace {
                    VigilSoftTag(
                        title: "当前项目",
                        tint: PulsePalette.sky,
                        fillOpacity: 0.14
                    )
                }

                Text("· \(group.rules.count) 条")
                    .font(VigilSettingsTypography.caption)
                    .monospacedDigit()
                    .foregroundStyle(VigilSettingsTheme.metaText)
                    .lineLimit(1)
                    .fixedSize(horizontal: true, vertical: false)
            }

            Spacer(minLength: 8)

            Text(group.isolationHint)
                .font(VigilSettingsTypography.caption)
                .foregroundStyle(VigilSettingsTheme.metaText)
                .lineLimit(1)
                .truncationMode(.tail)
        }
        .padding(.horizontal, 2)
    }

    private var rulesFilterBar: some View {
        let scopeTabs = DistilledObservabilityPresentation.scopeTabs(
            for: activeRules,
            activeProjectName: store.selectedWorkspace?.projectName
        )

        return HStack(alignment: .center, spacing: 8) {
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 6) {
                    if scopeTabs.count > 2 {
                        ForEach(scopeTabs) { tab in
                            let iconName: String? = tab.id == "all" ? nil : (tab.isGlobal ? "globe" : "folder")
                            VigilFilterPill(
                                title: tab.label,
                                count: tab.count,
                                icon: iconName,
                                isSelected: !effectiveOnlyAttention && selectedScopeFilter == tab.id
                            ) {
                                onlyAttention = false
                                selectedScopeFilter = tab.id
                            }
                        }
                    } else if scopeTabs.count == 2, let onlyScopeTab = scopeTabs.last {
                        HStack(spacing: 5) {
                            Image(systemName: onlyScopeTab.isGlobal ? "globe" : "folder")
                                .font(VigilSettingsTypography.captionMedium)
                                .foregroundStyle(VigilSettingsTheme.metaText)
                            Text("\(onlyScopeTab.label) · \(onlyScopeTab.count)")
                                .font(VigilSettingsTypography.captionMedium)
                                .monospacedDigit()
                                .foregroundStyle(VigilSettingsTheme.rowTitleMuted)
                        }
                        .padding(.horizontal, 10)
                        .padding(.vertical, 4)
                        .background(
                            Capsule(style: .continuous)
                                .fill(Color.white.opacity(0.05))
                        )
                    }
                }
            }

            Spacer(minLength: 4)

            if summary.attentionCount > 0 {
                VigilFilterPill(
                    title: "建议处理",
                    count: summary.attentionCount,
                    dotColor: PulsePalette.amber,
                    isSelected: effectiveOnlyAttention
                ) {
                    if effectiveOnlyAttention {
                        onlyAttention = false
                        ruleKindFilter = .all
                    } else {
                        onlyAttention = true
                        selectedScopeFilter = "all"
                        ruleKindFilter = .all
                    }
                }
            }

            ruleKindFilterButton
        }
    }

    private var ruleKindFilterButton: some View {
        let isFiltered = !effectiveOnlyAttention && ruleKindFilter != .all
        let scopeRules = DistilledObservabilityPresentation.filterRules(
            activeRules,
            kindFilter: .all,
            onlyAttention: false,
            scopeFilter: effectiveOnlyAttention ? "all" : selectedScopeFilter
        )

        return Button {
            isRuleKindPopoverPresented.toggle()
        } label: {
            HStack(spacing: 5) {
                Image(systemName: "line.3.horizontal.decrease")
                    .font(VigilSettingsTypography.captionMedium)
                    .foregroundStyle(isFiltered ? PulsePalette.sky : VigilSettingsTheme.metaText)
                Text(isFiltered ? ruleKindFilter.title : "全部类型")
                    .font(VigilSettingsTypography.captionMedium)
                    .foregroundStyle(isFiltered ? PulsePalette.sky : VigilSettingsTheme.rowTitleMuted)
                    .lineLimit(1)
                Image(systemName: "chevron.down")
                    .font(VigilSettingsTypography.captionMedium)
                    .foregroundStyle(isFiltered ? PulsePalette.sky : VigilSettingsTheme.metaText)
                    .rotationEffect(.degrees(isRuleKindPopoverPresented ? 180 : 0))
                    .animation(chevronAnimation, value: isRuleKindPopoverPresented)
            }
            .padding(.horizontal, 10)
            .padding(.vertical, 5)
            .background(
                RoundedRectangle(cornerRadius: VigilSettingsRadius.control, style: .continuous)
                    .fill(isFiltered ? PulsePalette.sky.opacity(0.14) : Color.white.opacity(0.045))
                    .overlay(
                        RoundedRectangle(cornerRadius: VigilSettingsRadius.control, style: .continuous)
                            .stroke(
                                isFiltered ? PulsePalette.sky.opacity(0.30) : VigilSettingsTheme.groupBorder,
                                lineWidth: 1
                            )
                    )
            )
        }
        .buttonStyle(VigilSubtlePressButtonStyle(reduceMotion: reduceMotion))
        .fixedSize(horizontal: true, vertical: false)
        .focusable(false)
        .focusEffectDisabled()
        .popover(isPresented: $isRuleKindPopoverPresented, arrowEdge: .bottom) {
            VStack(alignment: .leading, spacing: 2) {
                ForEach(DistilledObservabilityPresentation.RuleKindFilter.allCases) { option in
                    let isSelected = !effectiveOnlyAttention && ruleKindFilter == option
                    let optionCount = DistilledObservabilityPresentation.filterRules(
                        scopeRules,
                        kindFilter: option,
                        onlyAttention: false
                    ).count
                    Button {
                        onlyAttention = false
                        ruleKindFilter = option
                        isRuleKindPopoverPresented = false
                    } label: {
                        HStack(spacing: 8) {
                            Text(option == .all ? "全部类型" : option.title)
                                .font(.system(size: 12, weight: isSelected ? .medium : .regular))
                                .foregroundStyle(Color.white.opacity(isSelected ? 0.94 : 0.78))
                                .lineLimit(1)
                            Spacer(minLength: 8)
                            Text("\(optionCount)")
                                .font(VigilSettingsTypography.caption)
                                .monospacedDigit()
                                .foregroundStyle(Color.white.opacity(isSelected ? 0.78 : 0.45))
                            if isSelected {
                                Image(systemName: "checkmark")
                                    .font(VigilSettingsTypography.captionStrong)
                                    .foregroundStyle(PulsePalette.sky)
                            }
                        }
                        .padding(.horizontal, 8)
                        .padding(.vertical, 5)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .background(
                            RoundedRectangle(cornerRadius: 6, style: .continuous)
                                .fill(Color.white.opacity(isSelected ? 0.08 : 0.0))
                        )
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .focusable(false)
                    .focusEffectDisabled()
                }
            }
            .frame(minWidth: 164, alignment: .leading)
            .padding(6)
            .presentationBackground(VigilSettingsTheme.popoverBackground)
        }
    }

    private var emptyRulesState: some View {
        VStack(spacing: 10) {
            Image(systemName: "checkmark.shield")
                .font(.system(size: 20, weight: .medium))
                .foregroundStyle(PulsePalette.sky)

            Text("暂无已启用的规则")
                .font(VigilSettingsTypography.rowTitleStrong)
                .foregroundStyle(VigilSettingsTheme.rowTitle)

            Text("在「待审建议」启用规则后，可在此追踪命中与拦截记录。")
                .font(VigilSettingsTypography.body)
                .foregroundStyle(VigilSettingsTheme.rowDescription)
                .multilineTextAlignment(.center)
                .fixedSize(horizontal: false, vertical: true)
                .frame(maxWidth: 420)

            VigilActionButton(
                title: "去待审建议看看",
                icon: "square.stack.3d.up",
                tone: .accent,
                compact: true
            ) {
                topFilter = .pendingReview
            }
            .padding(.top, 4)
        }
        .frame(maxWidth: .infinity)
        .padding(.horizontal, 20)
        .padding(.vertical, 28)
        .background(
            RoundedRectangle(cornerRadius: VigilSettingsRadius.card, style: .continuous)
                .fill(VigilSettingsTheme.groupBackground)
                .overlay(
                    RoundedRectangle(cornerRadius: VigilSettingsRadius.card, style: .continuous)
                        .stroke(VigilSettingsTheme.groupBorder, lineWidth: 1)
                )
        )
    }

    private var emptyFilteredRulesState: some View {
        HStack(spacing: 12) {
            Text("当前筛选条件下没有匹配的已启用规则。")
                .font(VigilSettingsTypography.body)
                .foregroundStyle(VigilSettingsTheme.rowDescription)

            Spacer(minLength: 8)

            VigilActionButton(title: "重置筛选", tone: .neutral, compact: true) {
                selectedScopeFilter = "all"
                ruleKindFilter = .all
                onlyAttention = false
            }
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 12)
        .background(
            RoundedRectangle(cornerRadius: VigilSettingsRadius.card, style: .continuous)
                .fill(VigilSettingsTheme.groupBackground)
                .overlay(
                    RoundedRectangle(cornerRadius: VigilSettingsRadius.card, style: .continuous)
                        .stroke(VigilSettingsTheme.groupBorder, lineWidth: 1)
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
        let matchingAuditRecords: [DistilledRuleAuditRecord] = isExpanded
            ? auditRecords.filter { $0.assetId == rule.assetId }
            : []
        let recentHits = Array(matchingAuditRecords.prefix(3))
        let isAbnormalStatus = (rule.status == .noisy || rule.status == .violated)
        let isRecentHitsExpanded = isAbnormalStatus || expandedRecentHitsAssetIds.contains(rule.assetId)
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
                if isExpanded {
                    expandedAssetIds.remove(rule.assetId)
                    expandedRecentHitsAssetIds.remove(rule.assetId)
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
            } label: {
                HStack(alignment: .center, spacing: 8) {
                    if isNewlyEnabled {
                        NewlyEnabledBreathingDot(reduceMotion: reduceMotion)
                    }

                    VigilSoftTag(
                        title: kindMeta.title,
                        tint: Color.white.opacity(0.62),
                        fillOpacity: 0.06
                    )

                    Text(rule.title.isEmpty ? rule.assetId : rule.title)
                        .font(VigilSettingsTypography.rowTitleStrong)
                        .foregroundStyle(VigilSettingsTheme.rowTitle)
                        .lineLimit(1)
                        .truncationMode(.tail)

                    Spacer(minLength: 8)

                    if rule.scope == "global",
                       let originProject = DistilledObservabilityPresentation.originProjectDisplayName(for: rule) {
                        VigilSoftTag(
                            title: "源自 \(originProject)",
                            tint: PulsePalette.amber,
                            fillOpacity: 0.12
                        )
                        .help("该规则原提取自 \(originProject) 项目，展开后可一键退回原项目单独生效")
                    }

                    VigilSoftTag(
                        title: resolvedStatusLabel,
                        tint: statusTint,
                        fillOpacity: 0.14
                    )

                    Text(hitSummary)
                        .font(VigilSettingsTypography.code)
                        .monospacedDigit()
                        .foregroundStyle(VigilSettingsTheme.rowDescription)
                        .lineLimit(1)

                    Image(systemName: "chevron.right")
                        .font(VigilSettingsTypography.captionStrong)
                        .foregroundStyle(VigilSettingsTheme.metaText)
                        .rotationEffect(.degrees(isExpanded ? 90 : 0))
                        .animation(chevronAnimation, value: isExpanded)
                }
                .padding(.horizontal, 16)
                .padding(.vertical, 12)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .focusable(false)
            .focusEffectDisabled()

            if isExpanded {
                VigilSettingsDivider()

                VStack(alignment: .leading, spacing: 12) {
                    // 效果诊断行（合并精简观察元信息，去除重复 metricsStrip）
                    HStack(alignment: .top, spacing: 8) {
                        VStack(alignment: .leading, spacing: 3) {
                            Text(rule.verdictReason.isEmpty ? "已启用并持续观察触发效果。" : rule.verdictReason)
                                .font(VigilSettingsTypography.body)
                                .foregroundStyle(VigilSettingsTheme.rowTitleMuted)
                                .lineSpacing(3)
                                .fixedSize(horizontal: false, vertical: true)

                            let extraMeta = compactObservationMeta(for: rule)
                            if !extraMeta.isEmpty {
                                Text(extraMeta)
                                    .font(VigilSettingsTypography.caption)
                                    .monospacedDigit()
                                    .foregroundStyle(VigilSettingsTheme.metaText)
                            }
                        }
                        .frame(maxWidth: .infinity, alignment: .leading)

                        let recommendationText = Self.resolvedRecommendationLabel(for: rule)
                        if !recommendationText.isEmpty {
                            VigilSoftTag(
                                title: recommendationText,
                                tint: Self.recommendationColor(for: rule.recommendation),
                                fillOpacity: 0.12
                            )
                        }
                    }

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
                            .help(scopesSummary)
                    }

                    // 生效范围与落盘隔离条
                    ruleScopeIsolationStrip(for: rule)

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

                    // 最近审计记录（正常态默认收起为单行入口，异常态默认展开样本）
                    if !recentHits.isEmpty {
                        VStack(alignment: .leading, spacing: 8) {
                            HStack(spacing: 8) {
                                if isAbnormalStatus {
                                    Text("近期触发记录（\(matchingAuditRecords.count)）")
                                        .font(VigilSettingsTypography.captionMedium)
                                        .monospacedDigit()
                                        .foregroundStyle(VigilSettingsTheme.metaText)
                                } else {
                                    VigilDisclosureLink(
                                        title: isRecentHitsExpanded
                                            ? "收起近期触发记录"
                                            : "近期触发记录（\(matchingAuditRecords.count)）",
                                        isExpanded: isRecentHitsExpanded
                                    ) {
                                        if expandedRecentHitsAssetIds.contains(rule.assetId) {
                                            expandedRecentHitsAssetIds.remove(rule.assetId)
                                        } else {
                                            expandedRecentHitsAssetIds.insert(rule.assetId)
                                        }
                                    }
                                    .monospacedDigit()
                                }

                                Spacer(minLength: 8)

                                VigilGhostLinkButton(
                                    title: "查看全部记录",
                                    icon: "arrow.right",
                                    tint: PulsePalette.sky
                                ) {
                                    selectedAuditAssetId = rule.assetId
                                    auditKindFilter = .all
                                    auditOutcomeFilter = .all
                                    auditProjectFilter = "all"
                                    auditVisibleLimit = 40
                                    topFilter = .audit
                                }
                            }

                            if isRecentHitsExpanded {
                                VStack(alignment: .leading, spacing: 4) {
                                    ForEach(recentHits) { hit in
                                        inlineHitRow(hit)
                                    }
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
                                    if editingNarrowAssetId == rule.assetId {
                                        editingNarrowAssetId = nil
                                    } else {
                                        editingNarrowAssetId = rule.assetId
                                        narrowPatternDraft = rule.pattern ?? ""
                                    }
                                }
                                .disabled(isDisableInFlight || isNarrowInFlight)
                            }

                            if rule.ruleKind == .softRule, rule.status == .violated {
                                VigilActionButton(
                                    title: "转为拦截规则",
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
                                        if confirmPromoteGlobalAssetId == rule.assetId {
                                            confirmPromoteGlobalAssetId = nil
                                        } else {
                                            confirmPromoteGlobalAssetId = rule.assetId
                                            confirmDemoteProjectAssetId = nil
                                            confirmDisableAssetId = nil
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
                                        if confirmDemoteProjectAssetId == rule.assetId {
                                            confirmDemoteProjectAssetId = nil
                                        } else {
                                            confirmDemoteProjectAssetId = rule.assetId
                                            confirmPromoteGlobalAssetId = nil
                                            confirmDisableAssetId = nil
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
                                    title: "停用并退回待审",
                                    icon: "arrow.uturn.backward",
                                    tone: .destructive,
                                    compact: true
                                ) {
                                    if confirmDisableAssetId == rule.assetId {
                                        confirmDisableAssetId = nil
                                    } else {
                                        confirmDisableAssetId = rule.assetId
                                        confirmPromoteGlobalAssetId = nil
                                        confirmDemoteProjectAssetId = nil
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
                                message: "卸载已写入文件并退回「待审建议」列表，可随时重新启用？",
                                borderTint: PulsePalette.coral,
                                confirmTitle: "确认停用",
                                confirmIcon: "arrow.uturn.backward",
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
                .padding(.horizontal, 16)
                .padding(.vertical, 12)
            }
        }
        .background(
            RoundedRectangle(cornerRadius: VigilSettingsRadius.card, style: .continuous)
                .fill(VigilSettingsTheme.groupBackground)
        )
        .overlay(
            RoundedRectangle(cornerRadius: VigilSettingsRadius.card, style: .continuous)
                .stroke(
                    isExpanded
                        ? Color.white.opacity(0.14)
                        : (isNewlyEnabled ? PulsePalette.emerald.opacity(0.28) : VigilSettingsTheme.groupBorder),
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
            VStack(alignment: .leading, spacing: 4) {
                HStack(spacing: 6) {
                    Text("设为提交前检查")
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

                Text("改码漏跑验证步骤时，在 git 提交前弹确认防漏测")
                    .font(VigilSettingsTypography.caption)
                    .foregroundStyle(VigilSettingsTheme.rowDescription)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .help(DistilledObservabilityPresentation.skillGateDescriptionText(for: rule))

            if isEvolutionInFlight {
                ProgressView()
                    .controlSize(.small)
            } else {
                VigilAnimatedToggle(
                    isOn: rule.deliveryGateEnabled,
                    accessibilityTitle: "设为提交前检查",
                    isDisabled: isAnyActionInFlight
                ) { next in
                    guard next != rule.deliveryGateEnabled else { return }
                    store.evolveDistilledSkill(
                        assetId: rule.assetId,
                        action: next ? .escalateL3Gate : .revokeL3Gate
                    )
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
                .lineSpacing(3)
                .fixedSize(horizontal: false, vertical: true)
                .frame(maxWidth: .infinity, alignment: .leading)

            HStack(spacing: 8) {
                VigilActionButton(
                    title: "取消",
                    tone: .neutral,
                    compact: true
                ) {
                    onCancel()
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
        .padding(.horizontal, 12)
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

    private func compactObservationMeta(for rule: DistilledActiveRuleItem) -> String {
        var parts: [String] = []
        if rule.observedSessions > 0 {
            parts.append("观察 \(rule.observedSessions) 个会话")
        }
        if rule.ruleKind == .hardGuard, let rate = rule.precisionRate {
            parts.append("精准度 \(Int((rate * 100).rounded()))%")
        }
        if let lastHitAt = rule.lastHitAt, lastHitAt > 0 {
            parts.append("最近命中 \(Self.formatShortDate(lastHitAt))")
        }
        return parts.joined(separator: " · ")
    }

    private func ruleScopeIsolationStrip(for rule: DistilledActiveRuleItem) -> some View {
        let firstPath = rule.targetPaths.first.map(Self.abbreviatedPath)
        let info = DistilledObservabilityPresentation.expandedScopeExplanation(
            for: rule,
            abbreviatedPath: firstPath
        )
        let fullPaths = rule.targetPaths.isEmpty
            ? ""
            : "写入路径：\n" + rule.targetPaths.map(Self.abbreviatedPath).joined(separator: "\n")

        return HStack(alignment: .center, spacing: 6) {
            Image(systemName: info.isGlobal ? "globe" : "folder.fill")
                .font(.system(size: 11, weight: .medium))
                .foregroundStyle(info.isGlobal ? VigilSettingsTheme.metaText : PulsePalette.sky.opacity(0.88))

            Text(info.title)
                .font(VigilSettingsTypography.captionStrong)
                .foregroundStyle(VigilSettingsTheme.rowTitleMuted)
                .lineLimit(1)
                .fixedSize(horizontal: true, vertical: false)

            Text("· \(info.detail)")
                .font(VigilSettingsTypography.caption)
                .foregroundStyle(VigilSettingsTheme.metaText)
                .lineLimit(1)
                .truncationMode(.tail)

            Spacer(minLength: 8)

            if let pathText = info.pathText {
                Text(pathText)
                    .font(VigilSettingsTypography.code)
                    .foregroundStyle(VigilSettingsTheme.metaText)
                    .lineLimit(1)
                    .truncationMode(.middle)
                    .help(fullPaths)
            }
        }
        .padding(.horizontal, 10)
        .padding(.vertical, 6)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(
            RoundedRectangle(cornerRadius: VigilSettingsRadius.inset, style: .continuous)
                .fill(Color.white.opacity(0.035))
        )
    }

    private func ruleContentPreview(for rule: DistilledActiveRuleItem) -> some View {
        let previewText = (rule.pattern?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty == false)
            ? (rule.pattern ?? "")
            : rule.contentPreview
        let trimmedPreview = previewText.trimmingCharacters(in: .whitespacesAndNewlines)
        let isCopied = copiedPreviewAssetId == rule.assetId
        let pathsTooltip = rule.targetPaths.isEmpty
            ? ""
            : "写入路径：\n" + rule.targetPaths.map(Self.abbreviatedPath).joined(separator: "\n")

        return VStack(alignment: .leading, spacing: 4) {
            if !trimmedPreview.isEmpty {
                HStack(alignment: .top, spacing: 6) {
                    Text(trimmedPreview)
                        .font(VigilSettingsTypography.code)
                        .foregroundStyle(VigilSettingsTheme.rowTitleMuted)
                        .lineLimit(4)
                        .frame(maxWidth: .infinity, alignment: .leading)

                    if !pathsTooltip.isEmpty {
                        Image(systemName: "folder")
                            .font(.system(size: 11, weight: .regular))
                            .foregroundStyle(VigilSettingsTheme.metaText)
                            .frame(width: 22, height: 22)
                            .contentShape(Rectangle())
                            .help(pathsTooltip)
                    }

                    Button {
                        NSPasteboard.general.clearContents()
                        NSPasteboard.general.setString(trimmedPreview, forType: .string)
                        copiedPreviewAssetId = rule.assetId
                        copyPreviewResetTask?.cancel()
                        copyPreviewResetTask = Task { @MainActor in
                            try? await Task.sleep(nanoseconds: 1_800_000_000)
                            guard !Task.isCancelled else { return }
                            if copiedPreviewAssetId == rule.assetId {
                                copiedPreviewAssetId = nil
                            }
                        }
                    } label: {
                        Image(systemName: isCopied ? "checkmark" : "doc.on.doc")
                            .font(.system(size: 11, weight: .medium))
                            .foregroundStyle(isCopied ? PulsePalette.emerald : VigilSettingsTheme.metaText)
                            .frame(width: 22, height: 22)
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(VigilSubtlePressButtonStyle(reduceMotion: reduceMotion))
                    .focusable(false)
                    .focusEffectDisabled()
                    .help(isCopied ? "已复制" : "复制规则内容")
                }
                .padding(.horizontal, 10)
                .padding(.vertical, 8)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(
                    RoundedRectangle(cornerRadius: VigilSettingsRadius.inset, style: .continuous)
                        .fill(VigilSettingsTheme.codeSurface)
                )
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
                .vigilInputSurface(cornerRadius: VigilSettingsRadius.inset)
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
        let projectOptions = DistilledObservabilityPresentation.auditProjectOptions(for: auditRecords)
        let activeRuleTitle = selectedAuditAssetId.flatMap { id in
            activeRules.first(where: { $0.assetId == id })?.title
        }

        return VStack(alignment: .leading, spacing: 12) {
            HStack(alignment: .center, spacing: 8) {
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 6) {
                        ForEach(DistilledObservabilityPresentation.AuditOutcomeFilter.allCases) { option in
                            VigilFilterPill(
                                title: option.title,
                                dotColor: Self.outcomeFilterDotColor(for: option),
                                isSelected: auditOutcomeFilter == option
                            ) {
                                auditOutcomeFilter = option
                                auditVisibleLimit = 40
                            }
                        }
                    }
                }

                Spacer(minLength: 4)

                if selectedAuditAssetId != nil {
                    let pillTitle = (activeRuleTitle?.isEmpty == false)
                        ? "仅看：\(activeRuleTitle ?? "") ×"
                        : "仅看选定规则 ×"
                    Button {
                        selectedAuditAssetId = nil
                        auditVisibleLimit = 40
                    } label: {
                        Text(pillTitle)
                            .font(VigilSettingsTypography.captionMedium)
                            .foregroundStyle(PulsePalette.sky)
                            .lineLimit(1)
                            .padding(.horizontal, 8)
                            .padding(.vertical, 4)
                            .background(
                                RoundedRectangle(cornerRadius: VigilSettingsRadius.inset, style: .continuous)
                                    .fill(PulsePalette.sky.opacity(0.14))
                                    .overlay(
                                        RoundedRectangle(cornerRadius: VigilSettingsRadius.inset, style: .continuous)
                                            .stroke(PulsePalette.sky.opacity(0.30), lineWidth: 1)
                                    )
                            )
                    }
                    .buttonStyle(.plain)
                    .fixedSize(horizontal: true, vertical: false)
                    .focusable(false)
                    .focusEffectDisabled()
                }

                if projectOptions.count > 2 {
                    auditProjectFilterButton(options: projectOptions)
                }

                auditKindFilterButton
            }

            if records.isEmpty {
                emptyAuditState
            } else {
                let visibleRecords = Array(records.prefix(auditVisibleLimit))
                VStack(alignment: .leading, spacing: 0) {
                    ForEach(Array(visibleRecords.enumerated()), id: \.element.id) { index, record in
                        if index > 0 {
                            VigilSettingsDivider()
                        }
                        auditLedgerRow(record)
                    }

                    if records.count > visibleRecords.count {
                        VigilSettingsDivider()
                        HStack {
                            Text("已展示 \(visibleRecords.count) / \(records.count) 条")
                                .font(VigilSettingsTypography.caption)
                                .monospacedDigit()
                                .foregroundStyle(VigilSettingsTheme.metaText)
                            Spacer(minLength: 8)
                            VigilGhostLinkButton(title: "加载更多", icon: "chevron.down", tint: PulsePalette.sky) {
                                auditVisibleLimit += 40
                            }
                        }
                        .padding(.horizontal, 16)
                        .padding(.vertical, 10)
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(
                    RoundedRectangle(cornerRadius: VigilSettingsRadius.card, style: .continuous)
                        .fill(VigilSettingsTheme.groupBackground)
                )
                .overlay(
                    RoundedRectangle(cornerRadius: VigilSettingsRadius.card, style: .continuous)
                        .stroke(VigilSettingsTheme.groupBorder, lineWidth: 1)
                )
            }
        }
    }

    private func auditProjectFilterButton(
        options: [(id: String, label: String, count: Int)]
    ) -> some View {
        let isFiltered = auditProjectFilter != "all"
        let selectedLabel = options.first(where: { $0.id == auditProjectFilter })?.label ?? "全部项目"

        return Button {
            isAuditProjectPopoverPresented.toggle()
        } label: {
            HStack(spacing: 5) {
                Image(systemName: auditProjectFilter == "global" ? "globe" : "folder")
                    .font(VigilSettingsTypography.captionMedium)
                    .foregroundStyle(isFiltered ? PulsePalette.sky : VigilSettingsTheme.metaText)
                Text(isFiltered ? selectedLabel : "全部项目")
                    .font(VigilSettingsTypography.captionMedium)
                    .foregroundStyle(isFiltered ? PulsePalette.sky : VigilSettingsTheme.rowTitleMuted)
                    .lineLimit(1)
                Image(systemName: "chevron.down")
                    .font(VigilSettingsTypography.captionMedium)
                    .foregroundStyle(isFiltered ? PulsePalette.sky : VigilSettingsTheme.metaText)
                    .rotationEffect(.degrees(isAuditProjectPopoverPresented ? 180 : 0))
                    .animation(chevronAnimation, value: isAuditProjectPopoverPresented)
            }
            .padding(.horizontal, 10)
            .padding(.vertical, 5)
            .background(
                RoundedRectangle(cornerRadius: VigilSettingsRadius.control, style: .continuous)
                    .fill(isFiltered ? PulsePalette.sky.opacity(0.14) : Color.white.opacity(0.045))
                    .overlay(
                        RoundedRectangle(cornerRadius: VigilSettingsRadius.control, style: .continuous)
                            .stroke(
                                isFiltered ? PulsePalette.sky.opacity(0.30) : VigilSettingsTheme.groupBorder,
                                lineWidth: 1
                            )
                    )
            )
        }
        .buttonStyle(VigilSubtlePressButtonStyle(reduceMotion: reduceMotion))
        .fixedSize(horizontal: true, vertical: false)
        .focusable(false)
        .focusEffectDisabled()
        .popover(isPresented: $isAuditProjectPopoverPresented, arrowEdge: .bottom) {
            VStack(alignment: .leading, spacing: 2) {
                ForEach(options, id: \.id) { option in
                    let isSelected = auditProjectFilter == option.id
                    Button {
                        auditProjectFilter = option.id
                        auditVisibleLimit = 40
                        isAuditProjectPopoverPresented = false
                    } label: {
                        HStack(spacing: 8) {
                            Text(option.label)
                                .font(.system(size: 12, weight: isSelected ? .medium : .regular))
                                .foregroundStyle(Color.white.opacity(isSelected ? 0.94 : 0.78))
                                .lineLimit(1)
                            Spacer(minLength: 8)
                            Text("\(option.count)")
                                .font(VigilSettingsTypography.caption)
                                .monospacedDigit()
                                .foregroundStyle(Color.white.opacity(isSelected ? 0.78 : 0.45))
                            if isSelected {
                                Image(systemName: "checkmark")
                                    .font(VigilSettingsTypography.captionStrong)
                                    .foregroundStyle(PulsePalette.sky)
                            }
                        }
                        .padding(.horizontal, 8)
                        .padding(.vertical, 5)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .background(
                            RoundedRectangle(cornerRadius: 6, style: .continuous)
                                .fill(Color.white.opacity(isSelected ? 0.08 : 0.0))
                        )
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .focusable(false)
                    .focusEffectDisabled()
                }
            }
            .frame(minWidth: 164, alignment: .leading)
            .padding(6)
            .presentationBackground(VigilSettingsTheme.popoverBackground)
        }
    }

    private var auditKindFilterButton: some View {
        let isFiltered = auditKindFilter != .all
        return Button {
            isAuditKindPopoverPresented.toggle()
        } label: {
            HStack(spacing: 5) {
                Image(systemName: "line.3.horizontal.decrease")
                    .font(VigilSettingsTypography.captionMedium)
                    .foregroundStyle(isFiltered ? PulsePalette.sky : VigilSettingsTheme.metaText)
                Text(isFiltered ? auditKindFilter.title : "全部类型")
                    .font(VigilSettingsTypography.captionMedium)
                    .foregroundStyle(isFiltered ? PulsePalette.sky : VigilSettingsTheme.rowTitleMuted)
                    .lineLimit(1)
                Image(systemName: "chevron.down")
                    .font(VigilSettingsTypography.captionMedium)
                    .foregroundStyle(isFiltered ? PulsePalette.sky : VigilSettingsTheme.metaText)
                    .rotationEffect(.degrees(isAuditKindPopoverPresented ? 180 : 0))
                    .animation(chevronAnimation, value: isAuditKindPopoverPresented)
            }
            .padding(.horizontal, 10)
            .padding(.vertical, 5)
            .background(
                RoundedRectangle(cornerRadius: VigilSettingsRadius.control, style: .continuous)
                    .fill(isFiltered ? PulsePalette.sky.opacity(0.14) : Color.white.opacity(0.045))
                    .overlay(
                        RoundedRectangle(cornerRadius: VigilSettingsRadius.control, style: .continuous)
                            .stroke(
                                isFiltered ? PulsePalette.sky.opacity(0.30) : VigilSettingsTheme.groupBorder,
                                lineWidth: 1
                            )
                    )
            )
        }
        .buttonStyle(VigilSubtlePressButtonStyle(reduceMotion: reduceMotion))
        .fixedSize(horizontal: true, vertical: false)
        .focusable(false)
        .focusEffectDisabled()
        .popover(isPresented: $isAuditKindPopoverPresented, arrowEdge: .bottom) {
            VStack(alignment: .leading, spacing: 2) {
                ForEach(DistilledObservabilityPresentation.RuleKindFilter.allCases) { option in
                    let isSelected = auditKindFilter == option
                    Button {
                        auditKindFilter = option
                        auditVisibleLimit = 40
                        isAuditKindPopoverPresented = false
                    } label: {
                        HStack(spacing: 8) {
                            Text(option == .all ? "全部类型" : option.title)
                                .font(.system(size: 12, weight: isSelected ? .medium : .regular))
                                .foregroundStyle(Color.white.opacity(isSelected ? 0.94 : 0.78))
                                .lineLimit(1)
                            Spacer(minLength: 8)
                            if isSelected {
                                Image(systemName: "checkmark")
                                    .font(VigilSettingsTypography.captionStrong)
                                    .foregroundStyle(PulsePalette.sky)
                            }
                        }
                        .padding(.horizontal, 8)
                        .padding(.vertical, 5)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .background(
                            RoundedRectangle(cornerRadius: 6, style: .continuous)
                                .fill(Color.white.opacity(isSelected ? 0.08 : 0.0))
                        )
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .focusable(false)
                    .focusEffectDisabled()
                }
            }
            .frame(minWidth: 148, alignment: .leading)
            .padding(6)
            .presentationBackground(VigilSettingsTheme.popoverBackground)
        }
    }

    private var emptyAuditState: some View {
        HStack(spacing: 12) {
            Text(
                auditRecords.isEmpty
                    ? "暂无已启用规则的命中或未遵守记录。"
                    : "当前筛选条件下没有匹配的触发记录。"
            )
            .font(VigilSettingsTypography.body)
            .foregroundStyle(VigilSettingsTheme.rowDescription)

            Spacer(minLength: 8)

            if !auditRecords.isEmpty {
                VigilActionButton(title: "重置筛选", tone: .neutral, compact: true) {
                    auditKindFilter = .all
                    auditOutcomeFilter = .all
                    auditProjectFilter = "all"
                    selectedAuditAssetId = nil
                    auditVisibleLimit = 40
                }
            }
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 12)
        .background(
            RoundedRectangle(cornerRadius: VigilSettingsRadius.card, style: .continuous)
                .fill(VigilSettingsTheme.groupBackground)
                .overlay(
                    RoundedRectangle(cornerRadius: VigilSettingsRadius.card, style: .continuous)
                        .stroke(VigilSettingsTheme.groupBorder, lineWidth: 1)
                )
        )
    }

    private func auditLedgerRow(_ record: DistilledRuleAuditRecord) -> some View {
        let outcome = DistilledObservabilityPresentation.outcomeDisplay(for: record.outcome)
        let kindMeta = Self.kindBadgeMeta(for: record.ruleKind)
        let targetText = record.target?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let detailText = record.detail?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let agentDisplay = record.agentType.isEmpty ? "" : AgentBrand.displayName(for: record.agentType)
        let contextMeta = [kindMeta.title, agentDisplay, record.projectName]
            .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
            .filter { !$0.isEmpty }
            .joined(separator: " · ")

        return VStack(alignment: .leading, spacing: 4) {
            HStack(alignment: .center, spacing: 8) {
                Text(Self.formatAuditTimestamp(record.ts))
                    .font(VigilSettingsTypography.code)
                    .monospacedDigit()
                    .foregroundStyle(VigilSettingsTheme.metaText)

                VigilSoftTag(
                    title: outcome.label,
                    tint: outcome.color,
                    fillOpacity: 0.14
                )

                Text(record.ruleTitle.isEmpty ? "未命名规则" : record.ruleTitle)
                    .font(VigilSettingsTypography.controlStrong)
                    .foregroundStyle(VigilSettingsTheme.rowTitle)
                    .lineLimit(1)
                    .truncationMode(.tail)

                Spacer(minLength: 8)

                if let assetId = record.assetId, !assetId.isEmpty {
                    VigilGhostLinkButton(
                        title: "查看规则",
                        icon: nil,
                        tint: PulsePalette.sky
                    ) {
                        onlyAttention = false
                        selectedScopeFilter = "all"
                        ruleKindFilter = .all
                        expandedAssetIds.insert(assetId)
                        topFilter = .activeRules
                    }
                }
            }

            if !contextMeta.isEmpty || !targetText.isEmpty || !detailText.isEmpty {
                HStack(spacing: 8) {
                    if !contextMeta.isEmpty {
                        Text(contextMeta)
                            .font(VigilSettingsTypography.caption)
                            .foregroundStyle(VigilSettingsTheme.metaText)
                            .lineLimit(1)
                            .fixedSize(horizontal: true, vertical: false)
                    }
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
        .padding(.horizontal, 16)
        .padding(.vertical, 12)
    }

    // MARK: - 轻量附注：通用协作习惯（可选，仅挂载在「生效中规则」底部）

    private var softHabitPlaybooks: [HarnessPlaybookItem] {
        store.harnessWorkshop?.playbooks ?? []
    }

    private var softHabitsSummary: String {
        let count = softHabitPlaybooks.count
        if count > 0 {
            return "\(count) 项协作偏好 · 仅在需要时写入指令文件"
        }
        return "按需向各工具指令文件写入通用协作习惯"
    }

    private var softHabitsCollapsibleSection: some View {
        let items = softHabitPlaybooks

        return VigilCollapsibleSection(
            "通用协作习惯（可选）",
            summary: softHabitsSummary,
            topPadding: 14,
            isExpanded: $isSoftHabitsExpanded
        ) {
            if items.isEmpty {
                VStack(alignment: .leading, spacing: 6) {
                    Text(store.isConnected ? "正在等待后台服务同步协作习惯…" : "尚未连接后台服务")
                        .font(VigilSettingsTypography.rowTitle)
                        .foregroundStyle(VigilSettingsTheme.rowTitle)
                    Text("连接后台服务后可按需向各工具指令文件写入或移除通用协作习惯。")
                        .font(VigilSettingsTypography.body)
                        .foregroundStyle(VigilSettingsTheme.rowDescription)
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(.horizontal, 16)
                .padding(.vertical, 12)
            } else {
                ForEach(Array(items.enumerated()), id: \.element.id) { index, item in
                    if index > 0 {
                        VigilSettingsDivider()
                    }
                    softHabitRow(item)
                        .id("playbook-\(item.id)")
                        .background(
                            resolvedNavigation?.focusedPlaybookId == item.id
                                ? PulsePalette.sky.opacity(0.06)
                                : Color.clear
                        )
                }
            }

            if let feedback = store.harnessWorkshopFeedbackMessage, !feedback.isEmpty {
                let isError = store.harnessWorkshop?.status == .error || feedback.contains("失败") || feedback.contains("异常") || feedback.contains("超时")
                VigilSettingsDivider()
                HStack(spacing: 8) {
                    Image(systemName: isError ? "exclamationmark.triangle" : "checkmark.circle.fill")
                        .font(VigilSettingsTypography.controlStrong)
                    Text(feedback)
                        .font(VigilSettingsTypography.control)
                        .fixedSize(horizontal: false, vertical: true)
                    Spacer(minLength: 0)
                }
                .foregroundStyle(
                    isError
                        ? PulsePalette.warn.opacity(0.95)
                        : PulsePalette.emerald.opacity(0.95)
                )
                .padding(.horizontal, 16)
                .padding(.vertical, 12)
            }
        }
    }

    private func softHabitRow(_ item: HarnessPlaybookItem) -> some View {
        let subtitleTrimmed = item.subtitle.trimmingCharacters(in: .whitespacesAndNewlines)
        let painTrimmed = item.painPointHeadline?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let descriptionText = !subtitleTrimmed.isEmpty ? subtitleTrimmed : painTrimmed

        return VStack(alignment: .leading, spacing: 10) {
            VStack(alignment: .leading, spacing: 4) {
                Text(item.title)
                    .font(VigilSettingsTypography.cardTitle)
                    .foregroundStyle(VigilSettingsTheme.cardTitle)
                    .fixedSize(horizontal: false, vertical: true)

                if !descriptionText.isEmpty {
                    Text(descriptionText)
                        .font(VigilSettingsTypography.body)
                        .foregroundStyle(VigilSettingsTheme.rowDescription)
                        .lineSpacing(3)
                        .fixedSize(horizontal: false, vertical: true)
                }
            }

            if !item.agents.isEmpty {
                LazyVGrid(
                    columns: [GridItem(.adaptive(minimum: 156, maximum: 220), spacing: 8)],
                    alignment: .leading,
                    spacing: 8
                ) {
                    ForEach(item.agents) { agent in
                        softHabitAgentButton(agent: agent, playbookId: item.id)
                    }
                }
            }

            if let pendingKey = confirmCustomRulePlaybookKey,
               let matchedAgent = item.agents.first(where: { "\($0.sourceId):\(item.id)" == pendingKey }) {
                let agentName = HarnessWorkshopView.displayAgentName(for: matchedAgent.sourceId)
                inlineActionConfirmationBar(
                    message: "检测到 \(agentName) 指令文件中已有类似自定义约定，仍要追加写入吗？",
                    borderTint: PulsePalette.amber,
                    confirmTitle: "仍要写入",
                    confirmIcon: "square.and.pencil",
                    confirmTone: .accent,
                    isAnyActionInFlight: store.inFlightPlaybookKeys.contains(pendingKey) || store.isBatchApplyingPlaybooks,
                    onCancel: {
                        confirmCustomRulePlaybookKey = nil
                    },
                    onConfirm: {
                        confirmCustomRulePlaybookKey = nil
                        store.setHarnessPlaybook(
                            sourceId: matchedAgent.sourceId,
                            playbookId: item.id,
                            enabled: true
                        )
                    }
                )
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(.horizontal, 16)
        .padding(.vertical, 12)
    }

    private func softHabitAgentButton(agent: HarnessPlaybookAgentState, playbookId: String) -> some View {
        let key = "\(agent.sourceId):\(playbookId)"
        let isInFlight = store.inFlightPlaybookKeys.contains(key)
        let compactName = HarnessWorkshopView.compactAgentName(for: agent.sourceId)
        let displayName = HarnessWorkshopView.displayAgentName(for: agent.sourceId)
        let hasCustomRule = !agent.enabled && (agent.customRuleDetected == true)

        let buttonTooltip: String = {
            let trimmedPath = agent.targetPath.trimmingCharacters(in: .whitespacesAndNewlines)
            if agent.enabled, !trimmedPath.isEmpty {
                return "已写入：\(trimmedPath)"
            }
            if hasCustomRule {
                if let excerpt = agent.customRuleExcerpt?.trimmingCharacters(in: .whitespacesAndNewlines), !excerpt.isEmpty {
                    return "已有自定义约定：\n\(excerpt)"
                }
                return "检测到该工具的指令文件中已有类似自定义约定，点击可二次确认是否仍要写入"
            }
            if !trimmedPath.isEmpty {
                return "目标文件：\(trimmedPath)"
            }
            return ""
        }()

        let fillColor: Color = agent.enabled
            ? PulsePalette.emerald.opacity(0.14)
            : VigilSettingsTheme.insetSurface

        return Button {
            if hasCustomRule {
                confirmCustomRulePlaybookKey = (confirmCustomRulePlaybookKey == key) ? nil : key
            } else {
                confirmCustomRulePlaybookKey = nil
                store.setHarnessPlaybook(
                    sourceId: agent.sourceId,
                    playbookId: playbookId,
                    enabled: !agent.enabled
                )
            }
        } label: {
            HStack(spacing: 6) {
                AgentLogoView(agentType: agent.sourceId, isProcessing: false, size: 14)

                Text(compactName)
                    .font(VigilSettingsTypography.controlStrong)
                    .foregroundStyle(
                        agent.enabled
                            ? VigilSettingsTheme.rowTitle
                            : VigilSettingsTheme.rowTitleMuted
                    )
                    .lineLimit(1)
                    .minimumScaleFactor(0.85)

                Spacer(minLength: 2)

                if isInFlight {
                    ProgressView()
                        .controlSize(.mini)
                } else if agent.enabled {
                    Image(systemName: "checkmark.circle.fill")
                        .font(VigilSettingsTypography.controlStrong)
                        .foregroundStyle(PulsePalette.emerald)
                } else if hasCustomRule {
                    Text("已有自定义约定")
                        .font(VigilSettingsTypography.caption)
                        .foregroundStyle(PulsePalette.amber.opacity(0.90))
                        .lineLimit(1)
                        .fixedSize(horizontal: true, vertical: false)
                } else {
                    Image(systemName: "plus.circle")
                        .font(VigilSettingsTypography.controlStrong)
                        .foregroundStyle(VigilSettingsTheme.metaText)
                }
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 8)
            .background(
                RoundedRectangle(cornerRadius: VigilSettingsRadius.control, style: .continuous)
                    .fill(fillColor)
            )
        }
        .buttonStyle(.plain)
        .help(buttonTooltip)
        .disabled(isInFlight || store.isBatchApplyingPlaybooks)
        .opacity((isInFlight || store.isBatchApplyingPlaybooks) ? 0.65 : 1.0)
        .focusable(false)
        .focusEffectDisabled()
        .accessibilityLabel(
            "\(displayName) \(agent.enabled ? "已开启" : (hasCustomRule ? "已有自定义约定" : "未开启"))"
        )
    }

    // MARK: - Formatting & Visual Helpers

    static func kindBadgeMeta(for kind: DistilledRuleKind) -> (title: String, color: Color) {
        switch kind {
        case .hardGuard:
            return ("拦截规则", PulsePalette.coral)
        case .softRule:
            return ("文本提示", PulsePalette.emerald)
        case .script:
            return ("工作流 Skill", PulsePalette.sky)
        }
    }

    static func resolvedRecommendationLabel(for rule: DistilledActiveRuleItem) -> String {
        if rule.recommendation == .downgradeToL1 {
            return rule.recommendation.displayLabel
        }
        let trimmed = rule.recommendationLabel.trimmingCharacters(in: .whitespacesAndNewlines)
        if !trimmed.isEmpty {
            return trimmed
        }
        if rule.recommendation == .disable {
            return rule.recommendation.displayLabel
        }
        return ""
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

    private static let currentUserHomePath: String = FileManager.default.homeDirectoryForCurrentUser.path

    private static func abbreviatedPath(_ path: String) -> String {
        let home = currentUserHomePath
        if path == home { return "~" }
        if path.hasPrefix(home + "/") {
            return "~/" + String(path.dropFirst(home.count + 1))
        }
        return path
    }

    private static func formatShortDate(_ rawTs: Double) -> String {
        guard rawTs > 0, rawTs.isFinite else { return "--" }
        let epochMs = rawTs > 1_000_000_000_000 ? Int64(rawTs) : Int64(rawTs * 1000.0)
        return String(VigilSettingsFormat.shortDateTime(epochMs).prefix(5))
    }

    private static func formatAuditTimestamp(_ rawTs: Double) -> String {
        guard rawTs > 0, rawTs.isFinite else { return "--" }
        let epochMs = rawTs > 1_000_000_000_000 ? Int64(rawTs) : Int64(rawTs * 1000.0)
        return VigilSettingsFormat.shortDateTime(epochMs)
    }
}

private struct NewlyEnabledBreathingDot: View {
    let reduceMotion: Bool

    var body: some View {
        Circle()
            .fill(PulsePalette.emerald)
            .frame(width: 6, height: 6)
            .frame(width: 12, height: 12)
            .help("新启用的条目")
    }
}
